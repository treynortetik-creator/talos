#!/usr/bin/env python3
"""Before / after previews of the desktop walk and the sleeping loop, at the app's real size (96 x 104 pt = 192 x 208 px at 2x), and the walk numbers.

  python3 tools/preview_walk_sleep.py render <work> [clips]       render the clips through the atlas pipeline (nothing in apps/ is written) -> <work>/cells.pkl
  python3 tools/preview_walk_sleep.py make <work> <out_dir>       numbers + walk-before-after.gif, sleep-before-after.gif, walk-new-strip.png (+1x strips)
"Before" is read from the committed atlases (apps/desktop/Resources/companion), "after" from <work>/cells.pkl, so run `make` against a tree whose atlases
are still the old ones.
"""
import json
import os
import pickle
import sys

import numpy as np
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
import atlas  # noqa: E402
import finish  # noqa: E402
import label_font  # noqa: E402
import talos_clips as TC  # noqa: E402

COMMITTED = atlas.DEFAULT_OUT
LIGHT, DARK = (240, 240, 236), (28, 28, 30)
W, H = 192, 208


def old_cells(sheet, row, cols, scale=2):
    a = Image.open(os.path.join(COMMITTED, '%s-%dx.png' % (sheet, scale))).convert('RGBA')
    w, h = atlas.SCALES[scale]
    return [np.asarray(a.crop((c * w, row * h, (c + 1) * w, (row + 1) * h))) for c in cols]


def head_top(c):
    return int(np.nonzero((c[..., 3] >= 128).any(axis=1))[0].min())


def changed_pct(a, b, thr=24):
    d = np.abs(a.astype(int) - b.astype(int)).max(axis=2) > thr
    return 100.0 * d.sum() / d.size


def foot_x(work, clip, nframes, sup=3):
    # xs.min / xs.max are the foot's left and right edges; the toe side (right for the right walk) is never behind the other foot
    """per frame: (left edge, right edge, bbox centre, area-weighted x) of the foot dome in 2x render-cell px, for foot_R and foot_L, from the ID pass"""
    info = json.load(open(os.path.join(work, 'r2x', 'ids.json')))
    want = {v['name']: int(k) for k, v in info['parts'].items() if v['name'] in ('foot_R', 'foot_L')}
    out = {'R': [], 'L': []}
    for k in range(nframes):
        ids = finish.decode_ids(atlas.load(os.path.join(work, 'r2x', 'raw', clip, 'id', '%04d.png' % (k + 1))))
        for side in 'RL':
            ys, xs = np.nonzero(ids == want['foot_' + side])
            out[side].append((xs.min() / sup, (xs.max() + 1) / sup, (xs.min() + xs.max() + 1) / 2 / sup, xs.mean() / sup + 0.5 / sup)
                             if len(xs) else (float('nan'),) * 4)
    return out


def over(bg, cell, x, y):
    """alpha-composite an RGBA cell onto an RGB PIL image at (x, y); cell may hang over the edge"""
    im = Image.fromarray(cell, 'RGBA')
    bg.paste(im, (int(x), int(y)), im)


def palette_of(frames):
    """one palette for the whole GIF, taken from frames with the figure in them (the first one may be empty)"""
    pick = [frames[len(frames) * k // 8] for k in range(1, 8)]
    sheet = Image.new('RGB', (pick[0].width, pick[0].height * len(pick)))
    for k, f in enumerate(pick):
        sheet.paste(f, (0, k * f.height))
    return sheet.quantize(colors=200, method=Image.Quantize.MEDIANCUT)


def walk_gif(old, new, out, w_pt=300, fps_ms=40):
    """before | after: a strip each, light on top, dark below, the figure at real size crossing it. Before: 8 cells at 140 ms, the window steps 8 pt every
    1/6 s. After: 16 frames at 83 ms, the window moves 48 pt/s continuously."""
    sw = w_pt * 2                                       # strip width in px at 2x
    T = (sw + W) / 96.0                                 # s to cross (96 px/s = 48 pt/s)
    font = label_font.font(16)
    frames = []
    n = int(round(T * 1000 / fps_ms))
    for f in range(n):
        t = f * fps_ms / 1000.0
        canvas = Image.new('RGB', (2 * sw + 24, 2 * (H + 8) + 28), (120, 120, 124))
        for j, (name, ofs) in enumerate((('before: 8 cells, 8 pt steps at 6 Hz', 0), ('after: 16 frames, 48 pt/s continuous', sw + 24))):
            for r, bg in enumerate((LIGHT, DARK)):
                y0 = 28 + r * (H + 8)
                canvas.paste(Image.new('RGB', (sw, H), bg), (ofs, y0))
                d = ImageDraw.Draw(canvas)
                ink = (170, 170, 170) if r == 0 else (90, 90, 94)
                d.line([(ofs, y0 + 200), (ofs + sw, y0 + 200)], fill=ink)
                for tx in range(0, sw, 32):
                    d.line([(ofs + tx, y0 + 200), (ofs + tx, y0 + 206)], fill=ink)
                if j == 0:
                    x = -W + 16 * int(t / (1 / 6.0)) % (sw + W)
                    cell = old[int(t / 0.14) % 8]
                else:
                    x = -W + (96.0 * t) % (sw + W)
                    cell = new[int(t / 0.083) % 16 % 8]
                strip = Image.new('RGB', (sw, H), bg)
                over(strip, cell, x, 0)
                canvas.paste(strip, (ofs, y0))
                d.line([(ofs, y0 + 200), (ofs + sw, y0 + 200)], fill=ink)
            ImageDraw.Draw(canvas).text((ofs + 4, 4), name, font=font, fill=(255, 255, 255))
        frames.append(canvas)
    pal = palette_of(frames)
    q = [fr.quantize(palette=pal, dither=Image.Dither.NONE) for fr in frames]
    q[0].save(out, save_all=True, append_images=q[1:], duration=fps_ms, loop=0, optimize=False, disposal=1)
    return n


def sleep_gif(old_nap, new_nap, loop, out):
    """before: the settle, then cell 5 held. after: the settle, then the loop twice. Event-driven (a frame per change)."""
    seq = TC.ATLAS_ALIASES[0][4]                          # sleep: (col, ms)
    t = 0
    ev_new = []; ev_old = []
    for col, ms in seq:
        ev_new.append((t, new_nap[col])); ev_old.append((t, old_nap[col])); t += ms
    t_loop = t
    total = t_loop + 2 * TC.SLEEP_N * TC.SLEEP_MS
    ev_old.append((t, old_nap[5]))
    for rep in range(2):
        for k in range(TC.SLEEP_N):
            ev_new.append((t, loop[k])); t += TC.SLEEP_MS
    times = sorted({e[0] for e in ev_new} | {e[0] for e in ev_old} | {0})
    # keep the held cell visible as the "before" for the whole run: one change per after-cell is enough
    def at(ev, tt):
        cur = ev[0][1]
        for te, c in ev:
            if te <= tt:
                cur = c
        return cur
    font = label_font.font(16)
    frames = []; durs = []
    for i, tt in enumerate(times):
        nxt = times[i + 1] if i + 1 < len(times) else total
        canvas = Image.new('RGB', (2 * W + 36, 2 * (H + 8) + 28), (120, 120, 124))
        for j, (name, ev) in enumerate((('before: still', ev_old), ('after: loop x2', ev_new))):
            for r, bg in enumerate((LIGHT, DARK)):
                y0 = 28 + r * (H + 8); ofs = 6 + j * (W + 24)
                canvas.paste(Image.new('RGB', (W, H), bg), (ofs, y0))
                over(canvas, at(ev, tt), ofs, y0)
            ImageDraw.Draw(canvas).text((6 + j * (W + 24), 4), name, font=font, fill=(255, 255, 255))
        frames.append(canvas); durs.append(max(20, nxt - tt))
    pal = palette_of(frames)
    q = [fr.quantize(palette=pal, dither=Image.Dither.NONE) for fr in frames]
    q[0].save(out, save_all=True, append_images=q[1:], duration=durs, loop=0, optimize=False, disposal=1)
    return len(frames), total


def strip(cells, out, per=8, marks=None, scale=2):
    w, h = cells[0].shape[1], cells[0].shape[0]
    rows = (len(cells) + per - 1) // per
    S = Image.new('RGB', (per * w, rows * (h + 20)), LIGHT)
    d = ImageDraw.Draw(S)
    font = label_font.font(14)
    ground = atlas.ANCHOR[scale][1]
    for i, c in enumerate(cells):
        x, y = (i % per) * w, (i // per) * (h + 20)
        over(S, c, x, y + 20)
        d.line([(x, y + 20 + ground), (x + w, y + 20 + ground)], fill=(200, 60, 60))
        d.text((x + 4, y + 2), 'cell %d' % i, font=font, fill=(60, 60, 60))
        d.line([(x + w - 1, y + 20), (x + w - 1, y + 20 + h)], fill=(210, 210, 206))
        if marks and marks[i] is not None:
            d.line([(x + marks[i], y + 20 + ground - 14), (x + marks[i], y + 20 + ground + 4)], fill=(30, 90, 220), width=2)
    S.save(out)


def numbers(work, mv=1, clip='d_running_right'):
    """planted foot step per cell, by the toe-side edge (index 1 walking right, 0 walking left), the other edge, and the area-weighted x"""
    ft = foot_x(work, clip, 8)
    steps = {}
    lines = ['planted foot x step per cell at 2x (spec: %+d +-1.5 px):' % (-8 * mv)]
    for idx, label in (((1 if mv > 0 else 0), 'toe edge'), ((0 if mv > 0 else 1), 'heel edge'), (3, 'mean x')):
        row = []
        for side in 'RL':
            cells = [(TC.WALK_START[side] + k) % 8 for k in range(4)]
            for a, b in zip(cells, cells[1:]):
                row.append((side, a, b, ft[side][b][idx] - ft[side][a][idx]))
        steps[label] = row
        v = [r[3] for r in row]
        lines.append('  %-9s %s   min %.2f max %.2f' % (label, ' '.join('%s%d>%d:%.1f' % r for r in row), min(v), max(v)))
    return lines, ft


def main():
    cmd = sys.argv[1]
    if cmd == 'left':          # numbers of the left walk from a `render <work> running-left` run
        print('\n'.join(numbers(os.path.expanduser(sys.argv[2]), -1, 'd_running_left')[0]))
        return
    work = os.path.expanduser(sys.argv[2]) if not os.path.isabs(sys.argv[2]) else sys.argv[2]
    if cmd == 'render':
        names = sys.argv[3].split(',') if len(sys.argv) > 3 else ['running-right', 'sleep-loop', 'nap']
        os.makedirs(work, exist_ok=True)
        out = atlas.cells_for(names, work)
        pickle.dump(out, open(os.path.join(work, 'cells.pkl'), 'wb'))
        print('rendered', {sc: {n: len(c) for n, c in d.items()} for sc, d in out.items()})
        return
    outd = sys.argv[3]
    os.makedirs(outd, exist_ok=True)
    cells = pickle.load(open(os.path.join(work, 'cells.pkl'), 'rb'))
    new, new1 = cells[2]['running-right'], cells[1]['running-right']
    old = old_cells('talos', 1, range(8))
    print('walk-before-after.gif frames:', walk_gif(old, new, os.path.join(outd, 'walk-before-after.gif')))
    old_nap = old_cells('talos-life', 1, range(8))
    print('sleep-before-after.gif frames, ms:', sleep_gif(old_nap, cells[2]['nap'], cells[2]['sleep-loop'], os.path.join(outd, 'sleep-before-after.gif')))
    lines, ft = numbers(work)
    print('\n'.join(lines))
    mk = [None] * 8
    for side in 'RL':
        for k in range(4):
            mk[(TC.WALK_START[side] + k) % 8] = None
    # foot marks: the planted foot's bbox centre in final px (the render cell's x origin differs by the window, so add the constant shift)
    shift = atlas.window_origin(json.load(open(os.path.join(work, 'r2x', 'meta.json'))), atlas.load(atlas.frames_of(os.path.join(work, 'f2x'), 'd_idle')[0]), 2)[0]
    for side in 'RL':
        for k in range(4):
            c = (TC.WALK_START[side] + k) % 8
            mk[c] = ft[side][c][1] - shift
    seq16 = [new[k % 8] for k in range(16)]
    strip(seq16, os.path.join(outd, 'walk-new-strip.png'), per=8, marks=[mk[k % 8] for k in range(16)])
    strip(cells[2]['sleep-loop'], os.path.join(outd, 'sleep-loop-strip.png'), per=10)
    strip(new1 * 2, os.path.join(outd, 'walk-new-strip-1x.png'), per=16, scale=1)
    strip(old, os.path.join(outd, 'walk-old-strip.png'), per=8)
    tops_new = [head_top(c) for c in new]; tops_old = [head_top(c) for c in old]
    print('head-top y (2x px) new:', tops_new, ' old:', tops_old)
    print('head-top y (1x px) new:', [head_top(c) for c in new1])
    for nm, cs in (('new', new), ('old', old), ('new 1x', new1)):
        ch = [changed_pct(cs[k], cs[(k + 1) % 8]) for k in range(8)]
        med = float(np.median(ch))
        print('changed px %% frame-to-frame (%s): %s  median %.2f  max/median %.2f' % (nm, ' '.join('%.2f' % c for c in ch), med, max(ch) / med))


if __name__ == '__main__':
    main()
