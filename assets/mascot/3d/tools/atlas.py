#!/usr/bin/env python3
"""Little Talos -> the desktop companion's sprite atlases (DESKTOP-COMPANION-SPEC section 9).

  python3 tools/atlas.py measure              render every state once and print the largest even 2x cell the figure fits in
  python3 tools/atlas.py build [--out DIR]    render, finish and pack Resources/companion/* (default: apps/desktop/Resources/companion)
  python3 tools/atlas.py sheet <dir> <out>    one labelled contact sheet of a built atlas dir (for looking at)

Why this file exists: finish.py's sheets are per clip, square and uniform 24 fps, and don't fit. The desktop wants one 8-column
grid per atlas, 192x208 pt cells, a hold table of [column, ms], and 1x cells that are their own render, not a runtime scale.

How a frame is made (the same Talos model and rig, nothing redrawn):
  1. Blender renders the `d_*` clips of talos_clips.py (TALOS_DESKTOP=1) at EXACTLY the final pixel scale, supersampled and
     area-averaged by finish.py (the cream part lines come from the ID pass, as for the web clips). 2x: CELL2 px per 7.2 BU.
     1x: half of that, rendered again, never resized.
  2. One window of the final cell size is cut from every frame, positioned so the lowest planted foot of the idle pose lands on the
     anchor row. One window for every frame of every clip, so clips can be swapped in place.
  3. A separate outer cream stroke is drawn at final cell size: 1.5 px at 2x, 1 px at 1x (0.75 pt and 1 pt; half the first
     version), and the render's own outer line (a part meeting the background, about 1.3 px) is halved too (OUTER_K). The lines between
     parts are not touched.
  4. Mini (the tondo) is cut from separate bust renders with heavier part lines, the gear hidden, clipped to a circle with a cream ring.
Everything is deterministic: same blend, same numbers, same bytes.
"""
import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFont
import label_font
from scipy import ndimage

os.environ['TALOS_DESKTOP'] = '1'
HERE = os.path.dirname(os.path.abspath(__file__))
M3D = os.path.dirname(HERE)
REPO = os.path.abspath(os.path.join(M3D, '..', '..', '..'))
sys.path.insert(0, M3D)
sys.path.insert(0, HERE)
import talos_clips as TC  # noqa: E402
import finish  # noqa: E402

DEFAULT_OUT = os.path.join(REPO, 'apps', 'desktop', 'Resources', 'companion')
CREAM = np.array([0xF3, 0xE6, 0xCF], np.float32)

CELL_PT = (96, 104)                       # the panel, in points
SCALES = {2: (192, 208), 1: (96, 104)}    # cell px per scale
ANCHOR = {2: (96, 200), 1: (48, 100)}     # feet anchor (x centre, y of the sole line) per scale; companion.json carries the 2x one
STROKE = {2: 1.5, 1: 1.0}                 # outer keyline px per scale (0.75 pt and 1 pt): half of the first version (3 and 2)
OUTER_K = 0.5                             # the render's own outer line (part against background) is this fraction of its old width; inner part lines keep theirs
STROKE_ROWS = 1                           # opaque (alpha >= 128) rows the stroke adds below the sole, at both scales
COLS = 8
MINI = {2: 88, 1: 44}
MINI_RING = {2: 3, 1: 2}
CELL2_RENDER = 232                        # px per 7.2 BU at 2x, from `measure`: the largest even cell every pose fits (width and height)
BUST_CENTER_Z = 3.45                      # BU, the bust circle's centre: high enough that the whole crest clears the ring, low enough that the core stays in (was 3.30; core_reach guards that)
BUST_RADIUS_BU = 2.25                     # was 1.86, which cut the crest: it reaches 2.0 BU from the old centre (see crest_reach)
BUST_LINE_K = 2.4                         # part lines of the bust are this many times heavier
SUPER = {2: 3, 1: 4}                      # supersampling per scale (area average back down)

MAIN_CLIPS = [r[3] for r in TC.ATLAS_ROWS] + ['d_ember']
LIFE_ATLAS = 'talos-life'                 # the idle antics: their own sheet, so the 8x9 and 8x3 sheets (and their bytes) stay as they were
LIFE_CLIPS = ['d_idle'] + [r[3] for r in TC.ATLAS_ROWS if r[1] == LIFE_ATLAS]     # d_idle gives the window origin
LOOPS_ATLAS = TC.LOOPS_ATLAS             # the idle life loops: their own sheet, LOOP_COLS wide, so the other sheets (and their bytes) stay as they were
LOOPS_CLIPS = ['d_idle'] + [r[3] for r in TC.ATLAS_ROWS if r[1] == LOOPS_ATLAS]
ACTS_ATLASES = TC.ACTS_ATLASES           # batch 1: the doze, the prop antics and the reactions, on two sheets (a is 32 wide: the doze row is both halves)
TREE_ATLAS = TC.TREE_ATLAS               # December only: the tree beat and the eye twinkle; only the Christmas set carries this sheet
SEASON = None                            # 'christmas' while building the Christmas set (set by main(); the Blender process reads the env instead)
ACTS_CLIPS = ['d_idle'] + [r[3] for r in TC.ATLAS_ROWS if r[1] in ACTS_ATLASES]
TREE_CLIPS = ['d_idle'] + [r[3] for r in TC.SEASON_ROWS]
ATLAS_ROWS_N = {'talos': 9, 'talos-ext': 3, LIFE_ATLAS: 1 + max(r[2] for r in TC.ATLAS_ROWS if r[1] == LIFE_ATLAS),
                LOOPS_ATLAS: 1 + max(r[2] for r in TC.ATLAS_ROWS if r[1] == LOOPS_ATLAS),
                **{a: 1 + max(r[2] for r in TC.ATLAS_ROWS if r[1] == a) for a in ACTS_ATLASES}}
ATLAS_COLS = {'talos': COLS, 'talos-ext': COLS, LIFE_ATLAS: COLS, LOOPS_ATLAS: TC.LOOP_COLS,
              **{a: max(r[4] for r in TC.ATLAS_ROWS if r[1] == a) for a in ACTS_ATLASES}}
SEASON_ATLAS_ROWS_N = {TREE_ATLAS: 1 + max(r[2] for r in TC.SEASON_ROWS)}
SEASON_ATLAS_COLS = {TREE_ATLAS: max(r[4] for r in TC.SEASON_ROWS)}


def atlas_rows():
    """every row this build packs: the normal rows, plus the December rows (the tree sheet) in the Christmas set"""
    return list(TC.ATLAS_ROWS) + (list(TC.SEASON_ROWS) if SEASON == 'christmas' else [])


def atlas_dims():
    """(rows, columns) of every sheet of this build, by sheet name"""
    rows, cols = dict(ATLAS_ROWS_N), dict(ATLAS_COLS)
    if SEASON == 'christmas':
        rows.update(SEASON_ATLAS_ROWS_N); cols.update(SEASON_ATLAS_COLS)
    return rows, cols
BUST_CLIPS = ['d_bust', 'd_bust_ember']
CREST_PARTS = {'crest', 'crest_holder'}   # the part names whose pixels the mini ring must never cut
# the Christmas set hides the crest under the hat (talos_clips.santa): there the hat is what the ring must not cut
if os.environ.get('TALOS_COMPANION_SEASON') == 'christmas':
    CREST_PARTS = {'hat_brim', 'hat_crown', 'hat_pom'}
CORE_PARTS = {'core'}                     # the orange core of the badge: the mini ring must not cut it either (the outer bezel, port_ring, may lose a pixel or two)
# frames with the feet off the ground keep the shared window; every other frame is lifted or dropped (whole pixels) so its
# lowest foot sits on the anchor row. A walking figure turned from the camera has one foot nearer, hence lower, and a squash sinks
# the root: without this the sole wanders by several pixels and he would bob across the desktop.
# The walks keep the shared window for every cell: the gait is authored with its own ground (planted feet on the idle sole row), and the near foot
# lifts, so "lowest foot on the anchor row" would drop the whole figure by the lift on those cells. The sleeping loop keeps the window of its
# own lowest cell (see hold_y0), so the 2 px rise of each breath survives and cell 0 stands within a row of the settle's last cell.
WALKS = ('running-right', 'running-left')
AIRBORNE = {'jumping': {1, 2}, 'running-right': set(range(8)), 'running-left': set(range(8)), **TC.ACTS_AIR}     # + the cheer's hops and the doze's start
# the acts: the cheer and the wake-up hop (their airborne cells keep the shared window, like the jump's); peek leaves the cell on purpose and
# the tree walks in depth, so those two keep the one shared window in every cell
FIXED = TC.ACTS_FIXED
HOLD_ANCHOR = {'sleep-loop'}


def blender():
    return os.environ.get('BLENDER') or shutil.which('blender') or '/opt/homebrew/bin/blender'


def check_hidden(out, clips):
    """a clip's `hide` list must have matched objects ('[talos] hid N objects'): a prefix that matches nothing would ship the parts it
    meant to remove (the bust's rivets) without a word"""
    want = [c for c in clips if TC.DESKTOP_CLIPS.get(c, (0, 0, 0, {}))[3].get('hide')]
    got = [int(n) for n in re.findall(r'\[talos\] hid (\d+) objects', out)]
    if len(want) != len(got) or any(n <= 0 for n in got):
        raise SystemExit('hide matched nothing: clips %s asked to hide objects, the render reported %s' % (want, got))


def render_pass(clips, rdir, cell, sup):
    """Blender -> raw colour + ID passes under rdir/raw/<clip>; returns the meta (origin pixel, cell)"""
    cmd = [blender(), '-b', '--factory-startup', '-P', os.path.join(M3D, 'talos_build.py'), '--',
           '--render', 'clips', '--out', rdir, '--super', str(sup), '--cell', str(cell), '--clip', ','.join(clips)]
    r = subprocess.run(cmd, env=dict(os.environ, TALOS_DESKTOP='1'), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if r.returncode != 0 or '[talos] done' not in r.stdout or 'Traceback' in r.stdout:
        raise SystemExit('blender render failed (exit %s):\n%s' % (r.returncode, r.stdout[-1500:]))
    check_hidden(r.stdout, clips)
    meta = json.load(open(os.path.join(rdir, 'meta.json')))
    missing = [c for c in clips if c not in meta['clips']]
    if missing:
        raise SystemExit('clips not rendered (is TALOS_DESKTOP honoured?): %s' % missing)
    return meta


def compose(rdir, fdir, clips, cell, line_k=1.0, outer_k=1.0):
    """finish.compose, optionally with every part line `line_k` times heavier and the outer line (against the background) `outer_k` times as wide"""
    if line_k != 1.0:
        heavy = rdir + '-heavy'
        shutil.rmtree(heavy, ignore_errors=True)
        os.makedirs(heavy)
        os.symlink(os.path.join(rdir, 'raw'), os.path.join(heavy, 'raw'))
        info = json.load(open(os.path.join(rdir, 'ids.json')))
        for v in info['parts'].values():
            v['lw'] = v['lw'] * line_k
        json.dump(info, open(os.path.join(heavy, 'ids.json'), 'w'))
        rdir = heavy
    os.makedirs(fdir, exist_ok=True)
    finish.cmd_compose(rdir, fdir, clips, cell, outer_k=outer_k)


def load(path):
    return np.asarray(Image.open(path).convert('RGBA'))


def frames_of(fdir, clip):
    d = os.path.join(fdir, clip)
    return [os.path.join(d, f) for f in sorted(os.listdir(d)) if f.endswith('.png')]


def sole_row(a):
    """last opaque row (bottom edge, exclusive) of a straight-alpha frame"""
    ys = np.nonzero((a[..., 3] >= 128).any(axis=1))[0]
    return int(ys.max()) + 1


def cut(a, x0, y0, w, h):
    """cut a w*h window at (x0, y0), padding with transparent where it leaves the frame"""
    out = np.zeros((h, w, 4), np.uint8)
    sx0, sy0 = max(0, x0), max(0, y0)
    sx1, sy1 = min(a.shape[1], x0 + w), min(a.shape[0], y0 + h)
    if sx1 > sx0 and sy1 > sy0:
        out[sy0 - y0:sy1 - y0, sx0 - x0:sx1 - x0] = a[sy0:sy1, sx0:sx1]
    return out


def with_stroke(a, r):
    """add a separate outer cream stroke `r` px wide around the figure (anti-aliased, round)"""
    fa = a[..., 3].astype(np.float32) / 255.0
    inside = a[..., 3] >= 128
    d = ndimage.distance_transform_edt(~inside)
    sa = np.clip(r + 0.5 - d, 0.0, 1.0)
    sa = np.maximum(sa, fa)
    oa = fa + sa * (1 - fa)
    oa = np.maximum(oa, sa)
    rgb = np.where(oa[..., None] > 1e-4,
                   (a[..., :3].astype(np.float32) * fa[..., None] + CREAM * (oa - fa)[..., None]) / np.maximum(oa, 1e-4)[..., None], 0)
    out = np.concatenate([np.clip(np.round(rgb), 0, 255), np.round(oa[..., None] * 255)], -1).astype(np.uint8)
    out[out[..., 3] == 0] = 0
    return out


def tidy(a):
    """transparent pixels carry no colour (so a resize or a premultiply never fringes)"""
    a = a.copy()
    a[a[..., 3] == 0] = 0
    return a


def window_origin(meta, ref_frame, scale):
    """top-left of the one cell window for this scale: x from the model origin, y so the idle sole sits on the anchor row"""
    ox = meta['origin_px'][0]
    ax, ay = ANCHOR[scale]
    return int(round(ox)) - ax, sole_row(ref_frame) - ay


def frame_y0(name, c, full, y0, sc, fy0s):
    """top of the cell window for cell c of clip `name` (fy0s holds the ones already placed; fy0s[(name, 'shift')] the walks' lift)"""
    if c in AIRBORNE.get(name, set()):
        return y0 + fy0s.get((name, 'shift'), 0)
    if name in FIXED or not (full[..., 3] >= 128).any():
        return y0
    if name in HOLD_ANCHOR:
        return fy0s[(name, 'hold')]
    return sole_row(full) - ANCHOR[sc][1]


def hold_y0(frames, sc):
    """one window top for every cell of a clip that keeps its own vertical motion (the sleeping loop): the lowest cell's sole sits 1 row below the
    anchor row at 1x (a whole 2x px lower at 2x, where the keyline border has room) and the highest 1 px above it, so every cell is within a row
    of where `sleep`'s last cell stands"""
    return max(sole_row(load(fp)) for fp in frames) - ANCHOR[sc][1] - (1 if sc == 2 else 0)


def walk_shift(frames, y0, sc):
    """rows the walk's window moves up so its planted (lowest) sole sits on the anchor row: the gait's ground is the idle ground, but the walking
    foot is turned toward the way he goes, so its dome reaches a few px lower than the idle feet do. One constant for the whole clip, so the
    planted feet stay put and the body keeps the bob it was authored with."""
    return max(sole_row(load(fp)) for fp in frames) - (y0 + ANCHOR[sc][1])


def cells_for(names, work, cell2=CELL2_RENDER):
    """a preview: render and finish just these atlas clips (by atlas name, e.g. 'running-right', 'sleep-loop') exactly as build_main would
    (same window, anchoring, stroke) and return {scale: {name: [RGBA cell, ...]}}; nothing is written"""
    rows = {r[0]: r for r in TC.ATLAS_ROWS}
    dclips = ['d_idle'] + [rows[n][3] for n in names]
    out = {}
    for sc in (2, 1):
        cell = cell2 if sc == 2 else cell2 // 2
        rdir = os.path.join(work, 'r%dx' % sc)
        fdir = os.path.join(work, 'f%dx' % sc)
        meta = render_pass(dclips, rdir, cell, SUPER[sc])
        compose(rdir, fdir, dclips, cell, outer_k=OUTER_K)
        w, h = SCALES[sc]
        x0, y0 = window_origin(meta, load(frames_of(fdir, 'd_idle')[0]), sc)
        out[sc] = {}
        fy0s = {}
        for n in names:
            cells = []
            if n in WALKS:
                fy0s[(n, 'shift')] = walk_shift(frames_of(fdir, rows[n][3]), y0, sc)
            if n in HOLD_ANCHOR:
                fy0s[(n, 'hold')] = hold_y0(frames_of(fdir, rows[n][3]), sc)
            for c, fp in enumerate(frames_of(fdir, rows[n][3])):
                full = load(fp)
                fy0s[(n, c)] = frame_y0(n, c, full, y0, sc, fy0s)
                cells.append(tidy(with_stroke(cut(full, x0, fy0s[(n, c)], w, h), STROKE[sc])))
            out[sc][n] = cells
    return out


def build_main(work, out, cell2, only=None):
    """only='life' / 'loops': render just the antics sheet / the idle life loops (d_idle for the window, then those clips) and write only
    that sheet: a preview in a minute instead of the full build"""
    cells = {2: cell2, 1: cell2 // 2}
    only_atlas = {'life': {LIFE_ATLAS}, 'loops': {LOOPS_ATLAS}, 'acts': set(ACTS_ATLASES), 'tree': {TREE_ATLAS}}.get(only)
    if only == 'tree' and SEASON != 'christmas':
        raise SystemExit('--only tree needs --season christmas: the tree sheet exists only in the Christmas set')
    clips_ = {'life': LIFE_CLIPS, 'loops': LOOPS_CLIPS, 'acts': ACTS_CLIPS, 'tree': TREE_CLIPS}.get(only)
    if clips_ is None:
        clips_ = MAIN_CLIPS + ([r[3] for r in TC.SEASON_ROWS] if SEASON == 'christmas' else [])
    rows_ = [r for r in atlas_rows() if only_atlas is None or r[1] in only_atlas]
    dims_rows, dims_cols = atlas_dims()
    sheets = {}
    infos = {}
    for sc in (2, 1):
        rdir = os.path.join(work, 'r%dx' % sc)
        fdir = os.path.join(work, 'f%dx' % sc)
        meta = render_pass(clips_, rdir, cells[sc], SUPER[sc])
        compose(rdir, fdir, clips_, cells[sc], outer_k=OUTER_K)
        w, h = SCALES[sc]
        ref = load(frames_of(fdir, 'd_idle')[0])
        x0, y0 = window_origin(meta, ref, sc)
        infos[sc] = {'cell': cells[sc], 'window': [x0, y0]}
        for atlas, rows_n in dims_rows.items():
            if only_atlas is None or atlas in only_atlas:
                sheets[(atlas, sc)] = np.zeros((rows_n * h, dims_cols[atlas] * w, 4), np.uint8)
        fy0s = {}
        for name, atlas, row, clip, ncols, loop, still, seq in rows_:
            fl = frames_of(fdir, clip)
            if name in WALKS:
                fy0s[(name, 'shift')] = walk_shift(fl, y0, sc)
            if name in HOLD_ANCHOR:
                fy0s[(name, 'hold')] = hold_y0(fl, sc)
            if len(fl) != ncols:
                raise SystemExit('%s: %d frames rendered, table says %d' % (clip, len(fl), ncols))
            for c, fp in enumerate(fl):
                full = load(fp)
                fy0 = frame_y0(name, c, full, y0, sc, fy0s)
                fy0s[(name, c)] = fy0
                fr = tidy(with_stroke(cut(full, x0, fy0, w, h), STROKE[sc]))
                sheets[(atlas, sc)][row * h:(row + 1) * h, c * w:(c + 1) * w] = fr
        # ember: the eye and core glow alone, no stroke. Cell k is the pose of EMBER_ROWS[k]'s `still` column, cut with the SAME window
        # (x0 and the same y shift) as that body frame, so the glow sits on the body's own glow to the pixel
        if only_atlas:
            continue
        efl = frames_of(fdir, 'd_ember-glow')
        if len(efl) != len(TC.EMBER_ROWS):
            raise SystemExit('ember: %d cells rendered, table says %d' % (len(efl), len(TC.EMBER_ROWS)))
        es = np.zeros((h, len(TC.EMBER_ROWS) * w, 4), np.uint8)
        rows = {r[0]: r for r in TC.ATLAS_ROWS}
        for k, name in enumerate(TC.EMBER_ROWS):
            es[:, k * w:(k + 1) * w] = tidy(cut(load(efl[k]), x0, fy0s[(name, rows[name][6])], w, h))
        sheets[('ember', sc)] = es
    seam_sleep_loop(sheets)
    for (atlas, sc), arr in sheets.items():
        save_png(Image.fromarray(arr, 'RGBA'), os.path.join(out, '%s-%dx.png' % (atlas, sc)))
    return infos


def seam_sleep_loop(sheets, scales=(2, 1)):
    """the sleeping loop's cell 0 is a byte-exact copy of the cell `sleep` ends on (nap's still, talos-life), so falling asleep flows into the
    loop with no pop. The Mac app pins sleep's last cell == sleep-loop cell 0 exactly (CompanionRealArtTests). Works on built sheets only, so
    the committed PNGs and a fresh build agree."""
    rows = {r[0]: r for r in TC.ATLAS_ROWS}
    if 'nap' not in rows or 'sleep-loop' not in rows:
        return
    _, la, lr, _, _, _, lstill, _ = rows['nap']
    _, ka, kr, _, _, _, _, _ = rows['sleep-loop']
    for sc in scales:
        if (la, sc) not in sheets or (ka, sc) not in sheets:
            continue
        w, h = SCALES[sc]
        sheets[(ka, sc)][kr * h:(kr + 1) * h, 0:w] = sheets[(la, sc)][lr * h:(lr + 1) * h, lstill * w:(lstill + 1) * w]


def save_png(img, path):
    """write a PNG; when the Python `zopfli` module is installed (pip install --user zopfli) the bytes go through its lossless pass (same pixels,
    about 15-25% smaller, deterministic). Without it the plain PIL optimize=True file is written and the sheets may exceed the size limits
    (tools/check_atlas.py says so)"""
    buf = io.BytesIO()
    img.save(buf, 'PNG', optimize=True)
    data = buf.getvalue()
    try:
        import zopfli.png
        data = zopfli.png.optimize(data)
    except ImportError:
        pass
    with open(path, 'wb') as fh:
        fh.write(data)


def circle_mask(size, r_out, r_in=None):
    yy, xx = np.mgrid[0:size, 0:size]
    d = np.hypot(xx + 0.5 - size / 2, yy + 0.5 - size / 2)
    inner = np.clip(r_in + 0.5 - d, 0, 1) if r_in is not None else None
    outer = np.clip(r_out + 0.5 - d, 0, 1)
    return outer, inner


def part_reach(rdir, clip, x0, y0, size, k, ppb, names, what):
    """per frame of a bust clip: how far (final px) the farthest pixel of the parts called `names` in the ID pass lies from the centre of the
    mini cell, with their own part line (BUST_LINE_K times heavier) added. The ID pass is the figure's own part ids, before any clipping, so a
    part the ring would cut off is still seen here. `x0`, `y0` is the cell window in final px, `k` the supersampling the render came with."""
    info = json.load(open(os.path.join(rdir, 'ids.json')))
    found = {int(i): v['lw'] for i, v in info['parts'].items() if v['name'] in names}
    if len(found) != len(names):
        raise SystemExit('%s guard: parts %s not all in the ID pass (found %s)' % (what, sorted(names), sorted(found)))
    half = max(found.values()) * BUST_LINE_K * ppb / 2
    reach = []
    for fp in sorted(os.path.join(rdir, 'raw', clip, 'id', f) for f in os.listdir(os.path.join(rdir, 'raw', clip, 'id')) if f.endswith('.png')):
        ids = finish.decode_ids(load(fp))
        ys, xs = np.nonzero(np.isin(ids, list(found)))
        if not len(ys):
            raise SystemExit('%s guard: no %s pixels in %s (the ID pass lost them)' % (what, what, fp))
        d = np.hypot((xs + 0.5) / k - x0 - size / 2, (ys + 0.5) / k - y0 - size / 2)
        reach.append(float(d.max()) + half)
    return reach


def crest_reach(rdir, clip, x0, y0, size, k, ppb):
    return part_reach(rdir, clip, x0, y0, size, k, ppb, CREST_PARTS, 'crest')


def core_reach(rdir, clip, x0, y0, size, k, ppb):
    return part_reach(rdir, clip, x0, y0, size, k, ppb, CORE_PARTS, 'core')


def build_mini(work, out, cell2):
    ppb2 = None
    for sc in (2, 1):
        size = MINI[sc]
        ppb = size / (2 * BUST_RADIUS_BU)                 # px per BU
        cell = int(round(ppb * 7.2))
        rdir = os.path.join(work, 'b%dx' % sc)
        fdir = os.path.join(work, 'bf%dx' % sc)
        meta = render_pass(BUST_CLIPS, rdir, cell, SUPER[sc])
        compose(rdir, fdir, BUST_CLIPS, cell, BUST_LINE_K)
        ox, oy = meta['origin_px']
        real_ppb = cell / 7.2
        cy = oy - BUST_CENTER_Z * np.cos(np.radians(meta['elev_deg'])) * real_ppb
        x0 = int(round(ox - size / 2)); y0 = int(round(cy - size / 2))
        ring = MINI_RING[sc]
        r_out = size / 2 - 1.0
        r_in = r_out - ring
        reach = crest_reach(rdir, 'd_bust', x0, y0, size, SUPER[sc], real_ppb)
        print('crest reach %dx (px from the centre, ring starts at %.1f): %s' % (sc, r_in, ' '.join('%.1f' % r for r in reach)))
        if max(reach) > r_in:
            raise SystemExit('crest clipped at %dx: bust %s reaches %.1f px from the centre, the inner ring starts at %.1f' % (
                sc, [i for i, r in enumerate(reach) if r > r_in], max(reach), r_in))
        creach = core_reach(rdir, 'd_bust', x0, y0, size, SUPER[sc], real_ppb)
        print('core reach %dx (px from the centre, ring starts at %.1f): %s' % (sc, r_in, ' '.join('%.1f' % r for r in creach)))
        if max(creach) > r_in:
            raise SystemExit('core clipped at %dx: bust %s reaches %.1f px from the centre, the inner ring starts at %.1f' % (
                sc, [i for i, r in enumerate(creach) if r > r_in], max(creach), r_in))
        outer, inner = circle_mask(size, r_out, r_in)
        sheet = np.zeros((size, 4 * size, 4), np.uint8)
        fl = frames_of(fdir, 'd_bust')
        if len(fl) != 4:
            raise SystemExit('bust: %d frames' % len(fl))
        for c, fp in enumerate(fl):
            fr = cut(load(fp), x0, y0, size, size).astype(np.float32)
            fa = fr[..., 3] / 255.0 * inner                # the figure, clipped inside the ring
            ring_a = np.clip(outer - inner, 0, 1)
            oa = fa + ring_a * (1 - fa)
            rgb = np.where(oa[..., None] > 1e-4, (fr[..., :3] * fa[..., None] + CREAM * (oa - fa)[..., None]) / np.maximum(oa, 1e-4)[..., None], 0)
            cell_img = np.concatenate([np.clip(np.round(rgb), 0, 255), np.round(oa[..., None] * 255)], -1).astype(np.uint8)
            sheet[:, c * size:(c + 1) * size] = tidy(cell_img)
        save_png(Image.fromarray(sheet, 'RGBA'), os.path.join(out, 'mini-%dx.png' % sc))
        # mini-ember: 4 columns like mini, one cell per state in MINI_EMBER_STATES (the statue's column stays empty), clipped to the ring
        efl = frames_of(fdir, 'd_bust_ember-glow')
        if len(efl) != len(TC.MINI_EMBER_STATES):
            raise SystemExit('mini ember: %d cells' % len(efl))
        es = np.zeros((size, 4 * size, 4), np.uint8)
        for k, state in enumerate(TC.MINI_EMBER_STATES):
            gl = cut(load(efl[k]), x0, y0, size, size).astype(np.uint8)
            gl[..., 3] = np.round(gl[..., 3].astype(np.float32) * inner).astype(np.uint8)
            c = TC.MINI_STATES.index(state)
            es[:, c * size:(c + 1) * size] = tidy(gl)
        save_png(Image.fromarray(es, 'RGBA'), os.path.join(out, 'mini-ember-%dx.png' % sc))


def manifest():
    clips = {}
    for name, atlas, row, clip, ncols, loop, still, seq in atlas_rows():
        clips[name] = {'atlas': atlas, 'row': row, 'frames': [[c, ms] for c, ms in seq], 'loop': loop, 'still': still}
        if name in TC.EMBER_ROWS:
            # the ember layer may sit on this clip only while the displayed column is one of `cols`; `cell` is its column in the ember atlas
            clips[name]['ember'] = {'cell': TC.EMBER_ROWS.index(name), 'cols': [still]}
    for name, src, loop, still, seq in TC.ATLAS_ALIASES:
        row = next(r for r in TC.ATLAS_ROWS if r[0] == src)
        clips[name] = {'atlas': row[1], 'row': row[2], 'frames': [[c, ms] for c, ms in seq], 'loop': loop, 'still': still}
    return {
        'v': 1,
        'cell': {'2x': list(SCALES[2]), '1x': list(SCALES[1])},
        'anchor': list(ANCHOR[2]),
        'clips': clips,
        'atlases': {
            'talos': {'grid': [COLS, 9], 'files': {'2x': 'talos-2x.png', '1x': 'talos-1x.png'}},
            'talos-ext': {'grid': [COLS, 3], 'files': {'2x': 'talos-ext-2x.png', '1x': 'talos-ext-1x.png'}},
            LIFE_ATLAS: {'grid': [COLS, ATLAS_ROWS_N[LIFE_ATLAS]], 'files': {'2x': 'talos-life-2x.png', '1x': 'talos-life-1x.png'}},
            LOOPS_ATLAS: {'grid': [TC.LOOP_COLS, ATLAS_ROWS_N[LOOPS_ATLAS]], 'files': {'2x': 'talos-loops-2x.png', '1x': 'talos-loops-1x.png'}},
            **{a: {'grid': [ATLAS_COLS[a], ATLAS_ROWS_N[a]], 'files': {'2x': '%s-2x.png' % a, '1x': '%s-1x.png' % a}} for a in ACTS_ATLASES},
            **({TREE_ATLAS: {'grid': [SEASON_ATLAS_COLS[TREE_ATLAS], SEASON_ATLAS_ROWS_N[TREE_ATLAS]],
                             'files': {'2x': 'talos-tree-2x.png', '1x': 'talos-tree-1x.png'}}} if SEASON == 'christmas' else {}),
            'ember': {'grid': [len(TC.EMBER_ROWS), 1], 'files': {'2x': 'ember-2x.png', '1x': 'ember-1x.png'}},
            'mini': {'grid': [4, 1], 'cell': {'2x': [MINI[2], MINI[2]], '1x': [MINI[1], MINI[1]]},
                     'states': list(TC.MINI_STATES), 'files': {'2x': 'mini-2x.png', '1x': 'mini-1x.png'}},
            'mini-ember': {'grid': [4, 1], 'cell': {'2x': [MINI[2], MINI[2]], '1x': [MINI[1], MINI[1]]},
                           'states': list(TC.MINI_EMBER_STATES),
                           'files': {'2x': 'mini-ember-2x.png', '1x': 'mini-ember-1x.png'}},
        },
    }


def dump_manifest(o, ind=0, lead=0):
    """companion.json as committed (prettier's layout): objects one key per line (2 spaces); an array stays on one line while its line fits
    in 120 columns, else one element per line; so a rebuild changes only what changed. `lead` is the width of the text before the value"""
    if isinstance(o, dict):
        pad = ' ' * (ind + 2)
        parts = []
        for k, v in o.items():
            head = '%s%s: ' % (pad, json.dumps(k))
            parts.append(head + dump_manifest(v, ind + 2, len(head)))
        return '{\n' + ',\n'.join(parts) + '\n' + ' ' * ind + '}'
    flat = json.dumps(o, separators=(', ', ': '))
    if isinstance(o, list) and lead + len(flat) + 1 > 120 and o and isinstance(o[0], list):
        pad = ' ' * (ind + 2)
        return '[\n' + ',\n'.join(pad + json.dumps(e, separators=(', ', ': ')) for e in o) + '\n' + ' ' * ind + ']'
    return flat


def cmd_build(out, cell2, keep=None, only=None):
    os.makedirs(out, exist_ok=True)
    work = keep or tempfile.mkdtemp(prefix='talos-atlas-')
    os.makedirs(work, exist_ok=True)
    try:
        infos = build_main(work, out, cell2, only)
        if only is None:
            build_mini(work, out, cell2)
            with open(os.path.join(out, 'companion.json'), 'w') as fh:
                fh.write(dump_manifest(manifest()) + '\n')
        print('built', out, json.dumps(infos))
    finally:
        if not keep:
            shutil.rmtree(work, ignore_errors=True)


def cmd_measure():
    """largest even 2x cell (px per 7.2 BU) such that every pose of every state fits the cell with 3 px border + the stroke"""
    work = tempfile.mkdtemp(prefix='talos-measure-')
    try:
        cell = 512
        rdir = os.path.join(work, 'r'); fdir = os.path.join(work, 'f')
        meta = render_pass(MAIN_CLIPS, rdir, cell, 2)
        compose(rdir, fdir, MAIN_CLIPS, cell, outer_k=OUTER_K)
        ref = load(frames_of(fdir, 'd_idle')[0])
        sole = sole_row(ref)
        ox = meta['origin_px'][0]
        up = left = right = 0
        for name, atlas, row, clip, ncols, loop, still, seq in TC.ATLAS_ROWS:
            cu = cl = cr = 0
            for fp in frames_of(fdir, clip):
                a = load(fp)
                ys, xs = np.nonzero(a[..., 3] >= 128)
                cu = max(cu, sole - ys.min()); cl = max(cl, ox - xs.min()); cr = max(cr, xs.max() + 1 - ox)
            print('  %-14s up %3d  left %3d  right %3d' % (name, cu, cl, cr))
            up, left, right = max(up, cu), max(left, cl), max(right, cr)
        margin = 3 + STROKE[2]
        ax = ANCHOR[2][0]; ay = ANCHOR[2][1]
        k_up = (ay - margin) / up
        k_x = min((ax - margin) / left, (SCALES[2][0] - ax - margin) / right)
        k = min(k_up, k_x)
        cell2 = int(np.floor(cell * k / 2.0) * 2)
        print('at 512: up %d px, left %d, right %d from the anchor column' % (up, left, right))
        print('fits at %.3f of that: recommended CELL2_RENDER = %d (px/BU %.2f); limiting side: %s' % (k, cell2, cell2 / 7.2, 'height' if k_up <= k_x else 'width'))
    finally:
        shutil.rmtree(work, ignore_errors=True)


def cmd_sheet(src, out, scale=2):
    """a labelled sheet of a built atlas dir on three backdrops, every state once, shown at 1:1 (scale 1) or 2x-pixels"""
    m = json.load(open(os.path.join(src, 'companion.json')))
    sc = '%dx' % scale
    w, h = m['cell'][sc]
    font = label_font.font(14)
    tiles = []
    for name, c in m['clips'].items():
        atlas = Image.open(os.path.join(src, m['atlases'][c['atlas']]['files'][sc]))
        cols = []
        for col, ms in c['frames']:
            cols.append(col)
        seen = []
        for col in cols:
            if col not in seen:
                seen.append(col)
        for col in seen:
            cell = atlas.crop((col * w, c['row'] * h, (col + 1) * w, (c['row'] + 1) * h))
            tiles.append((name, col, cell))
    perrow = 8
    nrows = (len(tiles) + perrow - 1) // perrow
    sheet = Image.new('RGB', (perrow * (w + 8), nrows * (h + 30)), '#7a7f86')
    d = ImageDraw.Draw(sheet)
    for i, (name, col, cell) in enumerate(tiles):
        x = (i % perrow) * (w + 8) + 4; y = (i // perrow) * (h + 30) + 4
        sheet.paste(cell, (x, y + 22), cell)
        d.text((x, y), '%s #%d' % (name, col), font=font, fill='white')
    sheet.save(out)
    print('sheet', out, sheet.size)


def main():
    global SEASON
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest='cmd', required=True)
    sp.add_parser('measure')
    b = sp.add_parser('build'); b.add_argument('--out', default=DEFAULT_OUT); b.add_argument('--cell2', type=int, default=CELL2_RENDER)
    b.add_argument('--keep', default=None, help='keep renders in this dir')
    b.add_argument('--only', default=None, choices=['life', 'loops', 'acts', 'tree'],
                   help='render only the antics sheet, the idle life loops, the acts sheet or (with --season christmas) the tree sheet (a preview; writes that sheet and no manifest)')
    b.add_argument('--season', default=None, choices=['christmas'], help='the seasonal set: every clip with the hat on, written to <out>/christmas')
    s = sp.add_parser('sheet'); s.add_argument('dir'); s.add_argument('out'); s.add_argument('--scale', type=int, default=2)
    a = ap.parse_args()
    if a.cmd == 'measure':
        cmd_measure()
    elif a.cmd == 'build':
        if a.cell2 % 2:
            raise SystemExit('--cell2 must be even (the 1x pass is exactly half)')
        if a.season:
            SEASON = a.season
            os.environ['TALOS_COMPANION_SEASON'] = a.season  # read by talos_clips in the Blender process (render_pass copies os.environ)
        cmd_build(os.path.join(a.out, a.season) if a.season else a.out, a.cell2, a.keep, a.only)
    elif a.cmd == 'sheet':
        cmd_sheet(a.dir, a.out, a.scale)


if __name__ == '__main__':
    main()
