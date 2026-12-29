#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Build Capri Lite character sprites from the repository's preview art.

Composites the animated face expressions (docs/readme/capri-expressions.webp)
onto the transparent full-body sprite (docs/readme/capri-standing.webp) so the
lite UI has a real character that reacts to moods.

Usage: python lite/tools/build-character-assets.py
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
STANDING = ROOT / "docs/readme/capri-standing.webp"
EXPRESSIONS = ROOT / "docs/readme/capri-expressions.webp"
OUT = ROOT / "lite/web/character"

# Face rectangle inside the 393x490 standing sprite (from green-pixel analysis).
FACE_BOX = (168, 108, 230, 152)
# Face crop inside each 300x238 expression cell (excludes the label bar).
CELL_FACE_CROP = (48, 32, 252, 182)
EXPRESSION_NAMES = ["wink", "surprised", "laughing", "skeptical", "happy", "sleepy", "excited", "sad", "shy"]
FRAME_MS = 100


def green_mask(rgba: np.ndarray) -> np.ndarray:
    r, g, b, a = rgba[..., 0], rgba[..., 1], rgba[..., 2], rgba[..., 3]
    return ((g > 140) & (g > r * 1.35) & (g > b * 1.35) & (a > 128)).astype(np.uint8) * 255


def face_plate(cell: Image.Image) -> Image.Image:
    crop = cell.crop(CELL_FACE_CROP)
    mask = Image.fromarray(green_mask(np.asarray(crop).astype(int)), "L")
    # Close eyes/mouth holes inside the green face, then feather the edge.
    mask = mask.filter(ImageFilter.MaxFilter(15)).filter(ImageFilter.MinFilter(15))
    mask = mask.filter(ImageFilter.GaussianBlur(0.6))
    crop.putalpha(mask)
    bbox = mask.getbbox()
    return crop.crop(bbox) if bbox else crop


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    standing = Image.open(STANDING).convert("RGBA")
    standing.save(OUT / "capri.webp", lossless=True)

    source = Image.open(EXPRESSIONS)
    frame_count = getattr(source, "n_frames", 1)
    width, height = source.size
    cell_w, cell_h = width // 3, height // 3
    target = (FACE_BOX[2] - FACE_BOX[0], FACE_BOX[3] - FACE_BOX[1])

    for index, name in enumerate(EXPRESSION_NAMES):
        col, row = index % 3, index // 3
        frames = []
        for frame_index in range(frame_count):
            source.seek(frame_index)
            frame = source.convert("RGBA")
            cell = frame.crop((col * cell_w, row * cell_h, col * cell_w + cell_w, row * cell_h + cell_h))
            plate = face_plate(cell).resize(target, Image.LANCZOS)
            composited = standing.copy()
            composited.alpha_composite(plate, (FACE_BOX[0], FACE_BOX[1]))
            frames.append(composited)
        frames[0].save(
            OUT / f"capri-{name}.webp",
            save_all=True,
            append_images=frames[1:],
            duration=FRAME_MS,
            loop=0,
            lossless=False,
            quality=88,
            method=4,
        )
        print(f"wrote capri-{name}.webp ({len(frames)} frames)")


if __name__ == "__main__":
    main()
