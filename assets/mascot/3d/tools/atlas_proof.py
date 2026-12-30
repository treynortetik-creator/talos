#!/usr/bin/env python3
"""Real-size proof of the desktop companion atlases (DESKTOP-COMPANION-SPEC 11.1 acceptance 4).

  python3 tools/atlas_proof.py real <atlas_dir> <out_dir> <photo>    REAL-SIZE proof: real-<2x|1x>-<white|black|photo>.png, one small PNG per
                                                                     backdrop with the density tag set (144 dpi for 2x, 72 dpi for 1x), so a
                                                                     viewer at 100% shows 1 point = 1 point on a Retina panel. Every state's
                                                                     still, the ember layer ON at its resting opacity, and Mini at 44 pt
"""
import json
import os
import sys

from PIL import Image, ImageDraw
import label_font

ORDER = ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review', 'talking', 'statue', 'landed']


def cellimg(m, at, clip, col, scale='2x'):
    w, h = m['cell'][scale]
    c = m['clips'][clip]
    return at[c['atlas']].crop((col * w, c['row'] * h, (col + 1) * w, (c['row'] + 1) * h))


EMBER_REST = 0.6          # the proof shows the ember layer on, at a resting opacity (the real value is C-PANEL's)
REAL_PER_ROW = 6


def _with_ember(base, em, alpha):
    if em is None:
        return base
    a = em.copy()
    px = a.load()
    for y in range(a.height):
        for x in range(a.width):
            r, g, b, al = px[x, y]
            if al:
                px[x, y] = (r, g, b, int(al * alpha))
    out = base.copy()
    out.alpha_composite(a)
    return out


def real_sheet(d, scale, bgname, bg):
    """one real-size sheet: the 12 stills (ember on), then Mini's four states (ember on where there is one)"""
    m = json.load(open(os.path.join(d, 'companion.json')))
    sc = '%dx' % scale
    at = {k: Image.open(os.path.join(d, v['files'][sc])).convert('RGBA') for k, v in m['atlases'].items()}
    w, h = m['cell'][sc]
    ms = m['atlases']['mini']['cell'][sc][0]
    pad = 8
    lab_h = 16
    font = label_font.font(11 if scale == 2 else 9)
    tiles = []
    for name in ORDER:
        c = m['clips'][name]
        body = cellimg(m, at, name, c['still'], sc)
        em = None
        if 'ember' in c:
            k = c['ember']['cell']
            em = at['ember'].crop((k * w, 0, (k + 1) * w, h))
        tiles.append(('%s' % name, _with_ember(body, em, EMBER_REST), w, h))
    mm = m['atlases']['mini']
    for k, state in enumerate(mm['states']):
        body = at['mini'].crop((k * ms, 0, (k + 1) * ms, ms))
        em = at['mini-ember'].crop((k * ms, 0, (k + 1) * ms, ms)) if state in m['atlases']['mini-ember']['states'] else None
        tiles.append(('mini %s' % state, _with_ember(body, em, EMBER_REST), ms, ms))
    W = REAL_PER_ROW * (w + pad) + pad
    rows = []
    cur = []
    for t in tiles:
        cur.append(t)
        if len(cur) == REAL_PER_ROW:
            rows.append(cur); cur = []
    if cur:
        rows.append(cur)
    H = pad + sum(max(t[3] for t in r) + lab_h + pad for r in rows)
    sheet = bg.convert('RGBA').resize((W, H)) if bgname != 'photo' else bg.convert('RGBA').resize((W, int(W * bg.height / bg.width))).crop((0, 0, W, H))
    y = pad
    for r in rows:
        rh = max(t[3] for t in r)
        for i, (lab, img, tw, th) in enumerate(r):
            x = pad + i * (w + pad)
            plate = Image.new('RGBA', (int(ImageDraw.Draw(sheet).textlength(lab, font=font)) + 8, lab_h - 2), (0, 0, 0, 255))
            ImageDraw.Draw(plate).text((4, 1), lab, font=font, fill=(255, 255, 255))
            sheet.alpha_composite(plate, (x, y))
            sheet.alpha_composite(img, (x + (w - tw) // 2, y + lab_h + (rh - th)))
        y += rh + lab_h + pad
    return sheet.convert('RGB')


def cmd_real(d, out, photo):
    os.makedirs(out, exist_ok=True)
    bgs = [('white', Image.new('RGB', (1, 1), (255, 255, 255))), ('black', Image.new('RGB', (1, 1), (0, 0, 0))), ('photo', Image.open(photo).convert('RGB'))]
    for scale, dpi in ((2, 144), (1, 72)):
        for bname, bg in bgs:
            img = real_sheet(d, scale, bname, bg)
            path = os.path.join(out, 'real-%dx-%s.png' % (scale, bname))
            img.save(path, dpi=(dpi, dpi))
            print('real', path, img.size, '%d dpi' % dpi)


if __name__ == '__main__':
    a = sys.argv[1:]
    if a and a[0] == 'real':
        cmd_real(a[1], a[2], a[3])
    else:
        print(__doc__); sys.exit(2)
