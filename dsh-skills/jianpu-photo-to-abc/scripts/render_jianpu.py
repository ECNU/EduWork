# -*- coding: utf-8 -*-
"""Render a numbered-notation (简谱) sheet from a finished two-voice ABC file.

    py -3 render_jianpu.py piece.abc [out.html] [--per-page 8] [--margin 29] [--pdf]

The ABC file is the single source of truth: pitches, rhythms, slap/mute
markers, extra middle notes (`% MARK extra`) and the title block (`% META`)
are all read from it.  Rows are drawn per voice; an empty voice is omitted.
"""
import io
import os
import re
import subprocess
import sys

PC2DEG = {'C': 7, 'D': 1, 'E': 2, 'F': 3, 'G': 4, 'A': 5, 'B': 6}
TOKEN = re.compile(r'(_?[_^]?[A-Ga-g][,\']*|[z])(\d*)')

CSS = """
@page { size: A4 portrait; margin: 12mm 10mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background:#fff; }
body { font-family: "Songti SC", "SimSun", "Times New Roman", serif; color:#16323f; }
.page { width: 186mm; margin: 0 auto; padding: 3mm 0 0; }
h1 { font-size: 25px; letter-spacing: 7px; margin: 0 0 4px; font-weight: 700; }
.sub { font-size: 13px; color:#2b414c; line-height: 1.9; margin-top: 3px; letter-spacing: 0.5px; }
.meta { font-size: 12.5px; color:#2b414c; margin-top: 1px; line-height: 1.9; letter-spacing: 0.2px; }
.rule { border-top: 1.6px solid #16323f; margin: 8px 0 12px; }
.pg { page-break-after: always; break-after: page; }
.pg:last-child { page-break-after: auto; break-after: auto; }
.rh2 { display: flex; justify-content: space-between; font-size: 11px; color: #6b8391;
       border-bottom: 0.6px solid #b8c9d2; padding-bottom: 3px; margin-bottom: 10px; }
.sys { display: flex; margin-bottom: @@MARGIN@@px; page-break-inside: avoid; }
.lbl { width: 8mm; flex: 0 0 8mm; font-size: 12.5px; color:#2b414c; padding-top: 15px; }
.grid { flex: 1; display: grid; align-items: end;
        border-left: 1.2px solid #16323f; border-right: 1.2px solid #16323f; }
.s { text-align: center; position: relative; font-size: 23px; font-weight: 700; line-height: 1;
     padding: 9px 0 3px; font-family: "Segoe UI", "Microsoft YaHei", sans-serif; }
.s.iw { padding-bottom: 8px; }
.s.mid { font-size: 21px; padding: 7px 0 1px; }
.bl { grid-column: 9; border-left: 1.2px solid #16323f; align-self: stretch; height: auto; }
.g { border-top: 1.3px solid #16323f; margin: 0 3px; align-self: start; height: 7px; }
.n { position: relative; display: inline-block; }
.sm { font-size: 19.5px; }
.up, .dn { position:absolute; left:50%; width:4.6px; height:4.6px; border-radius:50%;
           background:currentColor; margin-left:-2.3px; }
.up { top:-8px; }
.dn { bottom:-8px; }
.rh { position:absolute; right:-7px; top:9px; width:4.2px; height:4.2px; border-radius:50%;
      background:currentColor; }
.rest { opacity: .55; font-weight: 400; }
.hold { opacity: .55; font-size: 18px; font-weight: 400; }
.mk { font-family: "Segoe UI", sans-serif; font-weight: 700; font-size: 21px; }
.p16 { display:inline-flex; border-bottom:1.3px solid #16323f; padding-bottom:4px; }
.p16 .n { margin: 0 2.6px; }
.ac { font-size: 12px; vertical-align: 12px; margin-right: 1px; font-weight: 400; }
.legend { margin-top: 14px; padding-top: 8px; border-top: 1px dashed #a9bcc7;
          font-size: 11.5px; line-height: 1.8; color:#3d5560; }
.foot { margin-top: 6px; font-size: 11px; color:#75909c; }
"""


NAT = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}


def abc_pitch(tok):
    """ABC token -> (letter, accidental, octave)."""
    acc = 0
    while tok and tok[0] in '_^':
        acc += -1 if tok[0] == '_' else 1
        tok = tok[1:]
    letter = tok[0]
    octv = (5 if letter.islower() else 4) + tok[1:].count("'") - tok[1:].count(',')
    return letter.upper(), acc, octv


def scale_table(tokens):
    """Degrees 1..7 as (letter, accidental, octave, pitch-class)."""
    table = []
    for t in tokens[:7]:
        l, a, o = abc_pitch(t)
        table.append((l, a, o, (NAT[l] + a) % 12))
    return table


def classify(tok, table):
    """ABC token -> (degree, octave offset, displayed accidental).

    The written letter decides the degree, so E# stays "sharp 3" and Bb in a
    scale whose 7th is B stays "flat 7"; the accidental is then the difference
    from that degree's own scale pitch.
    """
    letter, acc, octv = abc_pitch(tok)
    mod = (NAT[letter] + acc) % 12
    if table:
        for i, (l, a, o, m) in enumerate(table):
            if l == letter:
                return i + 1, octv - o, acc - a
        for i, (l, a, o, m) in enumerate(table):
            if m == mod:
                return i + 1, octv - o, 0
        for i, (l, a, o, m) in enumerate(table):
            d = (mod - m) % 12
            if d == 1:
                return i + 1, octv - o, 1
            if d == 11:
                return i + 1, octv - o, -1
    return PC2DEG[letter], octv - (5 if letter == 'C' else 4), acc


def read_abc(path):
    head, meta, marks = {}, {}, {'slap': set(), 'mute': set(), 'extra': {}}
    voices, cur, started = {}, None, False
    for raw in io.open(path, encoding='utf-8').read().splitlines():
        s = raw.rstrip()
        if not s:
            continue
        if s.startswith('%'):
            body = s.lstrip('%').strip()
            if body.startswith('META '):
                for piece in body[5:].split(';'):
                    k, _, v = piece.strip().partition('=')
                    if k:
                        meta[k.strip().lower()] = v.strip()
            elif body.startswith('MARK '):
                for piece in body[5:].split(';'):
                    if 'extra' in piece:
                        for m in re.finditer(r'(\d+)\.(\d+):(\d+)([+-]*)', piece):
                            octv = m.group(4).count('+') - m.group(4).count('-')
                            marks['extra'][(int(m.group(1)), int(m.group(2)))] = (int(m.group(3)), octv)
                    elif 'mute' in piece:
                        marks['mute'] |= {(int(a), int(b)) for a, b in
                                          (x.split('.') for x in re.findall(r'\d+\.\d+', piece))}
                    elif 'slap' in piece:
                        marks['slap'] |= {(int(a), int(b)) for a, b in
                                          (x.split('.') for x in re.findall(r'\d+\.\d+', piece))}
            continue
        if re.match(r'^[A-Za-z]:', s):
            k, v = s[0], s[2:].strip()
            if k == 'V':
                started = True
                cur = v.split()[0]
                voices.setdefault(cur, [])
            else:
                head[k] = v
            continue
        if started and cur:
            voices[cur].append(s)
    return head, meta, voices, marks


TABLE = []


def bars_of(lines):
    text = ''.join(lines)
    bars = [b for b in text.split('|')]
    if bars and not bars[-1].strip():
        bars.pop()
    out = []
    for b in bars:
        ev, pos = [], 0
        for m in TOKEN.finditer(b):
            tok, num = m.group(1), m.group(2)
            dur = int(num) if num else 1
            if tok != 'z':
                deg, rel, acc = classify(tok, TABLE)
                ev.append((pos, dur, deg, rel, acc))
            pos += dur
        out.append(ev)
    return out


def sounding(events):
    return any(True for e in events)


def slot_notes(events, slot):
    lo = slot * 2
    return [(d, r, a) for (s, dur, d, r, a) in events if lo <= s < lo + 2]


def holds(events, slot):
    lo = slot * 2
    for (st, dur, d, r, a) in events:
        if st < lo < st + dur and (lo - st) % 4 == 0:
            return True
    return False


def sustained(events, slot):
    lo = slot * 2
    return any(st < lo < st + dur for (st, dur, d, r, a) in events)


def note_html(deg, rel, acc=0, dotted=False, small=False):
    cls = 'n' + (' sm' if small else '')
    pre = '<sup class="ac">%s</sup>' % ('♯' if acc > 0 else '♭') if acc else ''
    up = '<i class="up"></i>' if rel > 0 else ''
    dn = '<i class="dn"></i>' if rel < 0 else ''
    rh = '<i class="rh"></i>' if dotted else ''
    return '<span class="%s">%s%s%d%s%s</span>' % (cls, pre, up, deg, rh, dn)


def cell(notes, mark, dash, held, is_last_row):
    if mark and not notes:
        return '<span class="mk">%s</span>' % mark
    if not notes:
        if dash:
            return '<span class="hold">–</span>'
        if held:
            return ''
        return '' if not is_last_row else '<span class="rest">0</span>'
    if len(notes) == 1:
        return note_html(*notes[0])
    return '<span class="p16">%s</span>' % ''.join(note_html(d, r, a, small=True) for d, r, a in notes)


def extra_events(extras, bar_no):
    return [(s2 * 2 - 2, 16, d, o, 0) for (b, s2), (d, o) in extras.items() if b == bar_no]


def system_html(bars_v, bars_i, first, slap, mute, extra, rows_key):
    idx = [b for b in (first, first + 1) if b < max(len(bars_v), len(bars_i))]
    has_mid = any((b + 1, s) in extra for b in idx for s in range(1, 9))
    keys = []
    if 'v' in rows_key:
        keys.append('v')
    if has_mid:
        keys.append('mid')
    if 'i' in rows_key:
        keys.append('i')
    row_of = {k: n + 1 for n, k in enumerate(keys)}
    beam = len(keys) + 1
    last_key = keys[-1]
    out = []
    for n, bi in enumerate(idx):
        base = 0 if n == 0 else 9
        bar_no = bi + 1
        ev_v = bars_v[bi] if 'v' in rows_key else []
        ev_i = bars_i[bi] if 'i' in rows_key else []
        ev_m = extra_events(extra, bar_no) if has_mid else []
        for slot in range(8):
            col = base + slot + 1
            mark = 'S' if (bar_no, slot + 1) in slap else ('×' if (bar_no, slot + 1) in mute else '')
            for key in keys:
                if key == 'v':
                    html = cell(slot_notes(ev_v, slot), '', holds(ev_v, slot),
                                sustained(ev_v, slot), last_key == 'v')
                    cls = ''
                elif key == 'i':
                    html = cell(slot_notes(ev_i, slot), mark, holds(ev_i, slot),
                                sustained(ev_i, slot), True)
                    cls = ' iw'
                else:
                    html = cell(slot_notes(ev_m, slot), '', holds(ev_m, slot),
                                sustained(ev_m, slot), False)
                    cls = ' mid'
                if html:
                    out.append('<div class="s%s" style="grid-row:%d;grid-column:%d">%s</div>'
                               % (cls, row_of[key], col, html))
        for beat in range(4):
            out.append('<div class="g" style="grid-row:%d;grid-column:%d / span 2"></div>'
                       % (beam, base + beat * 2 + 1))
    cols = ['1fr'] * 8 + ['5px'] + ['1fr'] * 8
    bl = '<div class="bl" style="grid-row:1 / span %d"></div>' % beam
    return ('<div class="sys"><div class="lbl">%d</div><div class="grid" '
            'style="grid-template-columns:%s">%s%s</div></div>'
            % (first + 1, ' '.join(cols), ''.join(out), bl))


def build_html(head, meta, voices, marks, per_page=8, margin=29):
    global TABLE
    TABLE = scale_table(meta.get('scale', 'D E F G A _B c').split())
    bars_v = bars_of(voices.get('Vocal', []))
    bars_i = bars_of(voices.get('Ins', []))
    if not bars_v and not bars_i:
        other = [k for k in voices if k not in ('Vocal', 'Ins')]
        if other:
            bars_v = bars_of(voices[other[0]])
    total = max(len(bars_v), len(bars_i))
    while len(bars_v) < total:
        bars_v.append([])
    while len(bars_i) < total:
        bars_i.append([])
    rows_key = ''
    if any(sounding(b) for b in bars_v):
        rows_key += 'v'
    if any(sounding(b) for b in bars_i) and len(bars_i) and rows_key:
        rows_key += 'i'
    elif not rows_key:
        rows_key = 'v'

    systems = [system_html(bars_v, bars_i, b, marks['slap'], marks['mute'], marks['extra'], rows_key)
               for b in range(0, total, 2)]
    pages = []
    for i in range(0, len(systems), per_page):
        chunk = systems[i:i + per_page]
        first_bar = i * 2 + 1
        last_bar = min(first_bar + len(chunk) * 2 - 1, total)
        ranhead = ('' if i == 0 else
                   '<div class="rh2"><span>%s　简谱</span><span>%d–%d</span></div>'
                   % (meta.get('title', ''), first_bar, last_bar))
        tail = ''
        if i + per_page >= len(systems):
            tail = '<div class="legend">%s</div><div class="foot">%s</div>' % (legend_html(meta), foot_html(meta))
        pages.append('<div class="pg">%s%s%s</div>' % (ranhead, ''.join(chunk), tail))

    title = meta.get('title', '未命名')
    comp = meta.get('composer', '')
    tail_bits = [meta.get('en', ''), (comp + ' 曲/谱') if comp else '']
    sub = '　·　'.join(x for x in tail_bits if x)
    meter = head.get('M', meta.get('meter', '4/4'))
    tempo = meta.get('tempo') or re.sub(r'.*=', '', head.get('Q', ''))
    key = head.get('K', meta.get('key', ''))
    bits = [meta.get('instrument', ''), '1 = %s' % key if key else '',
            meter, '♩= %s' % tempo if tempo else '', '全曲 %d 小节' % total, '简谱（数字谱）']
    meta_line = '　'.join(b for b in bits if b)
    tpl = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>@@TITLE@@ 简谱</title>
<style>@@CSS@@</style></head><body><div class="page">
<h1>@@TITLE@@</h1>
<div class="sub">@@SUB@@</div>
<div class="meta">@@META@@</div>
<div class="rule"></div>
@@SYS@@
</div></body></html>"""
    return (tpl.replace('@@CSS@@', CSS.replace('@@MARGIN@@', str(margin)))
            .replace('@@TITLE@@', title).replace('@@SUB@@', sub).replace('@@META@@', meta_line)
            .replace('@@SYS@@', '\n'.join(pages)))


def legend_html(meta):
    rows = meta.get('rows', '上行数字＝右手/高音声部，下行数字＝左手/低音声部，同一竖列即同时弹击')
    return ('<b>记号</b>　S = 拍击（slap）　× = 闷音（闭音）　数字上方圆点 = 高八度　'
            '数字下方圆点 = 低八度　数字右侧圆点 = 附点　– = 延长；%s。' % rows)


def foot_html(meta):
    scale = meta.get('scale', '')
    bits = ['本谱由同名 .abc 文件自动生成']
    if scale:
        bits.append('音阶 %s' % scale)
    return '　·　'.join(bits)


def find_chrome():
    cands = [
        r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
        r'C:\Program Files\Google\Chrome\Application\chrome.exe',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ]
    for c in cands:
        if os.path.exists(c):
            return c
    return None


def print_pdf(html_path, pdf_path):
    chrome = find_chrome()
    if not chrome:
        print('no Chrome found; open %s and print to PDF' % html_path)
        return False
    url = 'file:///' + os.path.abspath(html_path).replace('\\', '/').replace(' ', '%20')
    subprocess.run([chrome, '--headless=new', '--disable-gpu', '--no-pdf-header-footer',
                    '--print-to-pdf=' + pdf_path, '--virtual-time-budget=6000', url],
                   check=False, capture_output=True)
    ok = os.path.exists(pdf_path) and os.path.getsize(pdf_path) > 0
    print(('PDF written %s (%d bytes)' % (pdf_path, os.path.getsize(pdf_path)))
          if ok else 'PDF not produced')
    return ok


def main(argv):
    args = [a for a in argv if not a.startswith('--')]
    opts = dict(per_page=8, margin=29, pdf=False)
    for a in argv:
        if a.startswith('--per-page'):
            opts['per_page'] = int(a.split('=')[1] if '=' in a else 8)
        elif a.startswith('--margin'):
            opts['margin'] = int(a.split('=')[1] if '=' in a else 29)
        elif a == '--pdf':
            opts['pdf'] = True
    if not args:
        print(__doc__)
        return 2
    abc = args[0]
    out = args[1] if len(args) > 1 else os.path.splitext(abc)[0] + '_简谱.html'
    head, meta, voices, marks = read_abc(abc)
    html = build_html(head, meta, voices, marks, opts['per_page'], opts['margin'])
    io.open(out, 'w', encoding='utf-8', newline='\n').write(html)
    print('written %s (%d chars)' % (out, len(html)))
    print('slap %d, mute %d, extra %d' % (len(marks['slap']), len(marks['mute']), len(marks['extra'])))
    if opts['pdf']:
        print_pdf(out, os.path.splitext(out)[0] + '.pdf')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
