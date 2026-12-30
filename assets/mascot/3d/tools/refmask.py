"""Figure masks from the 2D reference icons (assets/brand/talos-*-source.png).

The icon is a black-figure robot with cream lines on a flat terracotta field inside a Greek-key frame.
Background = the terracotta region 4-connected to a seed in the open field (flood fill), so the frame and
everything outside it are excluded; the figure = what the flood cannot reach inside the field, holes filled.

  python3 refmask.py <ref.png> <out-mask.png>      prints bbox + area, writes the mask (white = figure)
"""
import sys
import numpy as np
from PIL import Image
from scipy import ndimage

TERRA = np.array([217, 105, 43])


def figure_mask(path, seed=(200, 300), tol=70):
    a = np.asarray(Image.open(path).convert('RGB')).astype(int)
    h, w, _ = a.shape
    near = np.abs(a - TERRA).sum(-1) < tol
    near_lab, _ = ndimage.label(near)
    bg = np.zeros((h, w), bool)
    bg[seed] = True
    if near_lab[seed]:
        bg = near_lab == near_lab[seed]
    # field = bbox of the flooded background; figure = not background inside the field
    ys, xs = np.nonzero(bg)
    field = np.zeros_like(bg); field[ys.min():ys.max() + 1, xs.min():xs.max() + 1] = True
    fig = field & ~bg
    # drop the frame's inner edge: keep the largest connected component of fig
    lab, n = ndimage.label(fig)
    return lab == (int(np.argmax(np.bincount(lab.ravel())[1:])) + 1 if n else 0)


if __name__ == '__main__':
    m = figure_mask(sys.argv[1])
    ys, xs = np.nonzero(m)
    print(f'bbox x {xs.min()}-{xs.max()} y {ys.min()}-{ys.max()}  w {xs.max()-xs.min()+1} h {ys.max()-ys.min()+1}  area {m.sum()}')
    Image.fromarray((m * 255).astype(np.uint8)).save(sys.argv[2])
