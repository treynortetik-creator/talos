"""Web gaze sheets: `pack` lays the composed head-angle frames into the 7x3 sheet; no argument rebuilds the labelled placeholder."""
import sys
from pathlib import Path

from PIL import Image, ImageDraw

BRAND = Path(__file__).resolve().parents[4] / 'apps/web/public/brand/mascot'


def placeholder():
    still = Image.open(BRAND / 'talos-idle.png').convert('RGBA')
    size = still.width
    # Isolate helmet and face along the neckline; the waving claw stays put.
    mask = Image.new('L', still.size)
    ImageDraw.Draw(mask).polygon([(96, 10), (222, 10), (222, 129), (175, 140),
                                  (135, 141), (112, 132), (98, 115)], fill=255)
    head = Image.new('RGBA', still.size)
    head.paste(still, mask=mask)
    body = still.copy()
    body.paste((0, 0, 0, 0), mask=mask)
    sheet = Image.new('RGBA', (7 * size, 3 * size))
    for row in range(3):
        for col in range(7):
            yaw, pitch = col - 3, row - 1
            # Skew about the neck, then tilt the helmet toward the target.
            skew = yaw * 0.032
            moved = head.transform(still.size, Image.Transform.AFFINE,
                                   (1, skew, -138 * skew, 0, 1 + pitch * 0.055, -138 * pitch * 0.055),
                                   Image.Resampling.BICUBIC)
            moved = moved.rotate(-yaw * 1.5, Image.Resampling.BICUBIC, center=(148, 138))
            cell = Image.alpha_composite(body, moved)
            ImageDraw.Draw(cell).text((8, 209), 'PLACEHOLDER', fill='white', stroke_width=1, stroke_fill='black')
            sheet.paste(cell, (col * size, row * size))
    sheet.save(BRAND / 'talos-head-angles.webp', lossless=True)


# The web crop of every shipped clip at --cell 512 (finish.py union_box; its bottom is row 477). Fitted 2026-12-09 against the
# committed plain sheet: a repack of a fresh head-angles render matches it to a mean of 0.002 per channel.
WEB_CROP = (14, 43, 449, 478)


def pack(frames, out):
    """frames: a composed clip folder (0001.png..0021.png, row-major: up, level, down; 0011 faces forward); out: the lossless sheet."""
    sheet = Image.new('RGBA', (7 * 256, 3 * 256))
    for i in range(21):
        cell = Image.open(Path(frames) / f'{i + 1:04d}.png').convert('RGBA').crop(WEB_CROP)
        sheet.paste(cell.resize((256, 256), Image.Resampling.LANCZOS), ((i % 7) * 256, (i // 7) * 256))
    sheet.save(out, lossless=True)


if __name__ == '__main__':
    if sys.argv[1:2] == ['pack']:
        pack(sys.argv[2], sys.argv[3])
    else:
        placeholder()

