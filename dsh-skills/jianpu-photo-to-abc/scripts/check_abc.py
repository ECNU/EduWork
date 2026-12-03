# -*- coding: utf-8 -*-
"""Standalone sanity check for the YuE2-native two-voice ABC subset.

    py -3 check_abc.py piece.abc

Verifies what the native format requires and what a hand edit usually breaks:
header order, blank T:, two voices, one comment line immediately before a
music block, and every bar adding up to the meter. Prints `ok` and exits 0,
or lists the problems and exits 1. Independent of any other skill.
"""
import io
import re
import sys

TOKEN = re.compile(r'(_?[_^]?[A-Ga-g][,\']*|\[[^\]]*\]|[z])(\d*)')
ORDER = ['X', 'T', 'M', 'L', 'Q', 'V', 'V', 'K']


def bar_units(bar, unit_per_quarter):
    """Length of one bar in L units, or None when an unknown token appears."""
    total = 0
    for m in TOKEN.finditer(bar):
        tok, num = m.group(1), m.group(2)
        if tok.startswith('['):
            return None
        total += int(num) if num else 1
    return total


def check(text):
    problems = []
    head, body, nhead = [], [], 0
    for raw in text.splitlines():
        s = raw.rstrip()
        if not s:
            continue
        if s.startswith('%'):
            body.append(('comment', s))
            continue
        if nhead < len(ORDER) and re.match(r'^[A-Za-z]:', s):
            head.append(s)
            nhead += 1
            continue
        body.append(('music', s))

    keys = [h[0] for h in head]
    if keys[:len(ORDER)] != ORDER:
        problems.append('header must start with %s, found %s' % (' '.join(ORDER), ' '.join(keys[:len(ORDER)])))
    if not any(h.startswith('T:') for h in head):
        problems.append('missing T: header')
    elif any(h.startswith('T:') and h[2:].strip() for h in head):
        problems.append('T: must stay blank (the native format rejects a title there)')
    fields = {}
    for h in head:
        if h[0] != 'V':
            fields[h[0]] = h[2:].strip()
    meter = fields.get('M', '4/4')
    unit = fields.get('L', '1/16')
    try:
        mnum, mden = [int(x) for x in meter.split('/')]
        unum, uden = [int(x) for x in unit.split('/')]
        per_bar = mnum * uden // (mden * unum)     # bar length in L units
    except Exception:
        problems.append('cannot read M:%s L:%s' % (meter, unit))
        per_bar = 16
    if meter not in ('4/4', '3/4', '2/4', '6/8'):
        problems.append('meter %s not in the verified range (4/4 3/4 2/4 6/8)' % meter)

    voices = [h.split()[1] for h in head if h.startswith('V:')]
    if voices != ['Vocal', 'Ins']:
        problems.append('voices must be exactly Vocal then Ins, found %s' % voices)

    for i, (kind, line) in enumerate(body):
        if kind != 'comment':
            continue
        nxt = body[i + 1][0] if i + 1 < len(body) else None
        if nxt != 'music':
            problems.append('comment "%s..." is not immediately followed by music' % line[:28])
        if i and body[i - 1][0] == 'comment':
            problems.append('two comments in a row before "%s..."' % line[:28])

    cur, bars = None, {}
    for kind, line in body:
        if kind != 'music':
            continue
        if line.startswith('V:'):
            cur = line.split()[1]
            bars.setdefault(cur, [])
            continue
        if cur is None:
            problems.append('music before the first V: line: %r' % line[:20])
            continue
        parts = line.split('|')
        if parts and not parts[-1].strip():
            parts.pop()
        for b in parts:
            if b.strip():
                bars[cur].append(b)
    for v, bs in bars.items():
        for n, b in enumerate(bs, start=1):
            got = bar_units(b, per_bar)
            if got is None:
                problems.append('%s bar %d: chord brackets are not supported' % (v, n))
            elif got != per_bar:
                problems.append('%s bar %d: %d units, needs %d' % (v, n, got, per_bar))
    if 'Vocal' in bars and 'Ins' in bars and len(bars['Vocal']) != len(bars['Ins']):
        problems.append('voice bar counts differ: %d vs %d'
                        % (len(bars['Vocal']), len(bars['Ins'])))
    return problems, {v: len(b) for v, b in bars.items()}


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    text = io.open(argv[0], encoding='utf-8').read()
    problems, counts = check(text)
    if problems:
        print('FAILED (%d)' % len(problems))
        for p in problems[:20]:
            print('  -', p)
        return 1
    print('ok  bars %s' % ' '.join('%s=%d' % kv for kv in counts.items()))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
