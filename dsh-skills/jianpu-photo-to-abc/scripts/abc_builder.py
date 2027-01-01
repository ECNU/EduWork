# -*- coding: utf-8 -*-
"""Build a YuE2-native two-voice ABC score from a numbered-notation transcription DSL.

Usage
-----
    py -3 abc_builder.py piece.bars piece.abc

Input (.bars) — header lines, a `---` separator, then one bar per line:

    @title       月光沙滩
    @en          Moonlight Beach
    @composer    陶子
    @instrument  D Kurd 17 音手碟
    @key         Dm                  # ABC key, e.g. Dm / C / Am
    @meter       4/4
    @tempo       72                  # quarter-note bpm
    @scale       D E F G A _B c      # ABC pitches of scale degrees 1..7 (middle octave)
    @rows        上行=右手(Vocal) 下行=左手(Ins)
    ---
    U1+/L6- L3 0 U1+ U1+/L6- L3 0 U1+
    ...

Slot tokens (one printed eighth-column each, 4 per half-bar, 8 per bar):

    U1+     degree 1, one octave up      L6-   degree 6, one octave down
    3       no U/L prefix -> upper voice (single-line scores can omit every prefix)
    U1+/L6- two notes struck together
    L5~L7   two sixteenths inside one eighth slot; the second inherits the first's row
    !U7-    dotted eighth; the following slot becomes its sixteenth
    0       rest        S  slap (unpitched)      x  mute (unpitched)

A bar written as a single token is a whole-bar note (whole note / held chord).
Use `|` to spell the two printed halves, e.g. `U6/L4- L4~U6 0 L4~U6 | U1+/L4- U1+`.
"""
import io
import os
import sys

HEADER_KEYS = ('title', 'en', 'composer', 'instrument', 'key', 'meter', 'tempo', 'scale', 'rows')
NAT = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}


def shift_pitch(tok, k):
    """Shift an ABC pitch token by k octaves."""
    acc = ''
    while tok and tok[0] in '_^':
        acc += tok[0]
        tok = tok[1:]
    if not tok:
        raise ValueError('empty pitch token')
    letter = tok[0]
    rest = tok[1:]
    octv = (5 if letter.islower() else 4) + rest.count("'") - rest.count(',')
    octv += k
    if octv >= 5:
        return acc + letter.lower() + "'" * (octv - 5)
    return acc + letter.upper() + ',' * (4 - octv)


def scale_map(scale_tokens):
    """{degree: ABC pitch} for degrees 1..7 at their written octave."""
    if len(scale_tokens) != 7:
        raise ValueError('@scale needs exactly 7 pitches, got %d' % len(scale_tokens))
    return {str(i + 1): t for i, t in enumerate(scale_tokens)}


def parse_note(tok):
    """'U1+' -> ('U','1',1,0);  '3' -> ('U','3',0,0);  'L6--' -> ('L','6',-2,0);  'U4#' -> ('U','4',0,1)."""
    row = 'U'
    if tok and tok[0] in 'UL':
        row, tok = tok[0], tok[1:]
    if not tok or not tok[0].isdigit():
        raise ValueError('bad note token %r' % tok)
    deg = tok[0]
    rest = tok[1:]
    acc = rest.count('#') - rest.count('b')
    mod = rest.replace('#', '').replace('b', '')
    if set(mod) - set('+-'):
        raise ValueError('bad octave marks in %r' % tok)
    return row, deg, mod.count('+') - mod.count('-'), acc


def slot_events(slot, dur16, smap):
    """Return (vocal, ins, extras) ABC text for one slot lasting dur16 sixteenths."""

    def fmt(pitch, d):
        if pitch is None:
            return 'z' if d == 1 else 'z%d' % d
        return pitch if d == 1 else pitch + str(d)

    def spell(n):
        """degree + octave + chromatic alteration -> ABC pitch token."""
        tok = shift_pitch(smap[n[1]], n[2])
        delta = (n[3] if len(n) > 3 else 0)
        if not delta:
            return tok
        base = 0
        while tok and tok[0] in '_^':
            base += -1 if tok[0] == '_' else 1
            tok = tok[1:]
        acc = base + delta
        return ('^' * max(0, acc)) + ('_' * max(0, -acc)) + tok

    def pick(notes):
        if len(notes) <= 2:                    # one note per hand: keep the printed row
            up = [n for n in notes if n[0] == 'U']
            lo = [n for n in notes if n[0] == 'L']
            v = spell(up[0]) if up else None
            i = spell(lo[0]) if lo else None
            return v, i, up[1:] + lo[1:]
        # a printed stack of 3+ notes: highest -> vocal, lowest -> ins, middle -> extras
        def midi(n):
            tok = spell(n)
            acc = 0
            while tok and tok[0] in '_^':
                acc += -1 if tok[0] == '_' else 1
                tok = tok[1:]
            l = tok[0]
            octv = (5 if l.islower() else 4) + tok[1:].count("'") - tok[1:].count(',')
            return 12 * octv + NAT[l.upper()] + acc
        ordered = sorted(notes, key=midi)
        top, bottom, middle = ordered[-1], ordered[0], ordered[1:-1]
        return spell(top), spell(bottom), middle

    if slot in ('0', 'S', 'x'):
        z = fmt(None, dur16)
        return z, z, []

    if '~' in slot:
        a, b = slot.split('~')
        na = [parse_note(x) for x in a.split('/')]
        nb = [parse_note(x) for x in b.split('/')]
        if len(na) == 1:                       # sequential pair stays on its printed row
            nb = [(na[0][0], n[1], n[2], n[3]) for n in nb]
        va, ia, ea = pick(na)
        vb, ib, eb = pick(nb)
        return fmt(va, 1) + fmt(vb, 1), fmt(ia, 1) + fmt(ib, 1), ea + eb

    v, i, e = pick([parse_note(x) for x in slot.split('/')])
    return fmt(v, dur16), fmt(i, dur16), e


def bar_durations(slots, unit=4.0):
    """Eighth-note durations for one group of slots (`unit` eighths wide)."""
    durs = [None] * len(slots)
    i = 0
    while i < len(slots):
        if slots[i].startswith('!'):
            durs[i] = 1.5
            if i + 1 < len(slots):
                durs[i + 1] = 0.5
            i += 2
        else:
            i += 1
    rest = [j for j in range(len(slots)) if durs[j] is None]
    used = sum(d for d in durs if d is not None)
    n = len(rest)
    if n:
        if used > 0:
            shape = [(unit - used) / n] * n
        elif n == 1:
            shape = [unit]
        elif n == 2:
            shape = [unit / 2] * 2
        elif n == 3:
            shape = [unit / 2, unit / 4, unit / 4]
        elif n == 4:
            shape = [unit / 4] * 4
        else:
            raise ValueError('%d slots in one group' % n)
        for j, d in zip(rest, shape):
            durs[j] = d
    for d in durs:
        if d * 2 != int(d * 2):
            raise ValueError('unsupported duration %s' % d)
    return durs


def parse_dsl(text):
    head, bars, in_body = {}, [], False
    for raw in text.splitlines():
        line = raw.rstrip()
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        if line.strip() == '---':
            in_body = True
            continue
        if not in_body:
            if not line.startswith('@'):
                raise ValueError('header line must start with @: %r' % line)
            k, _, v = line[1:].partition(' ')
            head[k.strip().lower()] = v.strip()
        else:
            bars.append(line.strip())
    if not bars:
        raise ValueError('no bars after ---')
    return head, bars


def build(text):
    head, bars = parse_dsl(text)
    smap = scale_map(head.get('scale', 'D E F G A _B c').split())
    meter = head.get('meter', '4/4')
    tempo = head.get('tempo', '72')
    key = head.get('key', 'Dm')
    nbeats = int(meter.split('/')[0])

    vocal, ins = [], []
    slap, mute, extras = [], [], []
    for bi, bar in enumerate(bars, start=1):
        slots_all = bar.split()
        if len(slots_all) == 1:                       # whole-bar note
            halves = [[bar.strip()]]
            unit = nbeats * 2.0
        else:
            parts = [p for p in bar.split('|')]
            if len(parts) == 1:
                mid = len(slots_all) // 2
                parts = [' '.join(slots_all[:mid]), ' '.join(slots_all[mid:])]
            halves = [[x for x in p.split()] for p in parts]
            unit = nbeats
        vb, ib = [], []
        for ha in halves:
            durs = bar_durations(ha, unit)
            span = sum(durs)
            if abs(span - unit) > 1e-9:
                raise ValueError('bar %d: half holds %.2f eighths, expected %.1f' % (bi, span, unit))
            for s, d in zip(ha, durs):
                slot = s[1:] if s.startswith('!') else s
                v, i, ex = slot_events(slot, int(round(d * 2)), smap)
                vb.append(v)
                ib.append(i)
                for n in ex:
                    extras.append((bi, len(vb), n[1], n[2]))
                if slot == 'S':
                    slap.append((bi, len(vb)))
                if slot == 'x':
                    mute.append((bi, len(vb)))
        vocal.append(''.join(vb))
        ins.append(''.join(ib))

    meta = ['title=%s' % head.get('title', 'Untitled')]
    for k in ('en', 'composer', 'instrument'):
        if head.get(k):
            meta.append('%s=%s' % (k, head[k]))
    meta += ['key=%s' % key, 'meter=%s' % meter, 'tempo=%s' % tempo,
             'scale=%s' % head.get('scale', ''), 'rows=%s' % head.get('rows', ''),
             'bars=%d' % len(bars)]
    info = '% META ' + '; '.join(meta)

    marks = []
    for bi, slot, deg, octv in extras:
        marks.append('%d.%d:%s%s' % (bi, slot, deg, '+' * octv if octv > 0 else '-' * -octv))
    parts = []
    if marks:
        parts.append('extra ' + ' '.join(marks))
    if slap:
        parts.append('slap(拍击) ' + ' '.join('%d.%d' % x for x in slap))
    if mute:
        parts.append('mute(闷音) ' + ' '.join('%d.%d' % x for x in mute))
    if head.get('rit'):
        parts.append('rit. ' + head['rit'])
    parts.append('记号位置=小节.第几列(1-%d)' % (len(bars) and 8))
    mark_line = '% MARK ' + ' ; '.join(parts)

    body = []
    for b0 in range(0, len(vocal), 2):
        body.append('V: Vocal')
        body.append('|'.join(vocal[b0:b0 + 2]) + '|')
        body.append('V: Ins')
        body.append('|'.join(ins[b0:b0 + 2]) + '|')
    nblocks = max(1, len(body) // 4)
    if nblocks == 1:
        body.insert(0, info + ' ; ' + mark_line[len('% MARK '):])
    else:
        body.insert(0, info)
        last_v = max(i for i, ln in enumerate(body) if ln == 'V: Vocal')
        body.insert(last_v, mark_line)

    header = ['X:1', 'T:', 'M:%s' % meter, 'L:1/16', 'Q:1/4=%s' % tempo,
              'V: Vocal clef=treble name="Vocal Melody" snm="Vocal"',
              'V: Ins clef=treble name="Ins Melody" snm="Inst."',
              'K:%s' % key]
    return '\n'.join(header) + '\n' + '\n'.join(body) + '\n'


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    src = argv[0]
    dst = argv[1] if len(argv) > 1 else os.path.splitext(src)[0] + '.abc'
    text = io.open(src, encoding='utf-8').read()
    abc = build(text)
    io.open(dst, 'w', encoding='utf-8', newline='\n').write(abc)
    print('written %s (%d chars)' % (dst, len(abc)))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
