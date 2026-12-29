#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Extract transparent Capri poses from docs/readme/capri-poses.webp.

The source sheet has three poses on a blue-grey vignette with labels. This keys
out the background, strips the ledge/label lines, and normalises each pose onto
the same 393x490 canvas as the standing sprite (bottom-anchored, centred) so the
UI can swap sprites seamlessly.

Usage: python lite/tools/build-pose-assets.py
"""
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[2]
POSES = ROOT / "docs/readme/capri-poses.webp"
STANDING = ROOT / "docs/readme/capri-standing.webp"
OUT = ROOT / "lite/web/character"

CANVAS = (393, 490)
CELL = (340, 334)
POSE_NAMES = ["pullup", "sleep", "dance"]
FRAME_MS = 160
FRAME_STEP = 2
CROSS = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]])


def key_cell(cell: np.ndarray) -> np.ndarray:
    rgb = cell[..., :3]
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mean = rgb.mean(axis=2)
    mx = rgb.max(axis=2)
    mn = rgb.min(axis=2)

    # Blue-grey vignette background (character body is neutral black or saturated).
    bg_like = (b - r >= 8) & (g - r >= 4) & (mean < 130) & (r < 115)
    labels, _ = ndimage.label(bg_like, structure=CROSS)
    border = set(np.unique(np.concatenate([labels[0, :], labels[-1, :], labels[:, 0], labels[:, -1]])))
    border.discard(0)
    outside = np.isin(labels, list(border))
    fg = ~outside

    # Remove long horizontal light-neutral lines (frame + ledge lines).
    light = (mn > 110) & ((mx - mn) < 40)
    line_mask = ndimage.binary_opening(light, structure=np.ones((1, 25)))
    fg &= ~line_mask

    # Clear the label strip at the bottom.
    fg[280:, :] = False

    flabel, count = ndimage.label(fg, structure=np.ones((3, 3)))
    components = []
    for index in range(1, count + 1):
        ys, xs = np.where(flabel == index)
        if len(ys):
            components.append((len(ys), ys.min(), ys.max(), xs.min(), xs.max(), index))
    if not components:
        return np.zeros_like(cell)
    components.sort(reverse=True)
    _, main_y0, main_y1, main_x0, main_x1, _ = components[0]

    keep = np.zeros_like(fg)
    for area, y0, y1, x0, x1, index in components:
        h, w = y1 - y0 + 1, x1 - x0 + 1
        if area < 30:
            continue
        if (h <= 5 and w > 40) or (w <= 5 and h > 40):
            continue
        if y0 > 270:
            continue
        if x1 < main_x0 - 60 or x0 > main_x1 + 60 or y1 < main_y0 - 60 or y0 > main_y1 + 60:
            continue
        keep[flabel == index] = True

    out = cell.copy()
    out[..., 3] = np.where(keep, 255, 0)
    return out


def fit_to_canvas(rgba: np.ndarray) -> Image.Image:
    alpha = rgba[..., 3]
    ys, xs = np.where(alpha > 0)
    if not len(ys):
        return Image.new("RGBA", CANVAS, (0, 0, 0, 0))
    crop = rgba[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    image = Image.fromarray(crop.astype("uint8"), "RGBA")
    scale = min(CANVAS[0] / image.width, CANVAS[1] / image.height)
    new_size = (max(1, round(image.width * scale)), max(1, round(image.height * scale)))
    image = image.resize(new_size, Image.LANCZOS)
    canvas = Image.new("RGBA", CANVAS, (0, 0, 0, 0))
    canvas.alpha_composite(image, ((CANVAS[0] - new_size[0]) // 2, CANVAS[1] - new_size[1]))
    return canvas


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    source = Image.open(POSES)
    frame_count = getattr(source, "n_frames", 1)
    cell_w, cell_h = CELL

    frames = {name: [] for name in POSE_NAMES}
    for frame_index in range(frame_count):
        source.seek(frame_index)
        frame = np.asarray(source.convert("RGBA")).astype(int)
        for col, name in enumerate(POSE_NAMES):
            cell = frame[:, col * cell_w : (col + 1) * cell_w]
            keyed = key_cell(cell)
            frames[name].append(fit_to_canvas(keyed))

    for name in POSE_NAMES:
        out = frames[name][::FRAME_STEP]
        out[0].save(
            OUT / f"pose-{name}.webp",
            save_all=True,
            append_images=out[1:],
            duration=FRAME_MS,
            loop=0,
            lossless=False,
            quality=74,
            method=4,
        )
        print(f"wrote pose-{name}.webp ({len(out)} frames)")


if __name__ == "__main__":
    main()
