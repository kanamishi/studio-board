"""Recolor Microsoft Fluent Emoji 3D PNGs (MIT) into the dark-purple theme.

Usage: python3 scripts/recolor-decor.py <folder with the original *_3d.png files>
Writes 128px PNGs to public/img/decor/. See public/img/decor/CREDITS.md.
"""
import sys, colorsys
from pathlib import Path
import numpy as np
from PIL import Image

SRC = Path(sys.argv[1])
OUT = Path(__file__).resolve().parent.parent / "public/img/decor"

def hue_shift(rgb, deg, sat=1.0, light=0.0):
    a = rgb.astype(np.float32) / 255
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    mx, mn = a.max(-1), a.min(-1)
    d = mx - mn + 1e-6
    h = np.where(mx == r, ((g - b) / d) % 6, np.where(mx == g, (b - r) / d + 2, (r - g) / d + 4)) / 6
    l = (mx + mn) / 2
    s = np.where(d < 2e-6, 0, d / (1 - np.abs(2 * l - 1) + 1e-6))
    h = (h + deg / 360) % 1
    s = np.clip(s * sat, 0, 1)
    l = np.clip(l + light, 0, 1)
    c = (1 - np.abs(2 * l - 1)) * s
    x = c * (1 - np.abs((h * 6) % 2 - 1))
    m = l - c / 2
    i = (h * 6).astype(int) % 6
    z = np.zeros_like(c)
    rr = np.choose(i, [c, x, z, z, x, c]); gg = np.choose(i, [x, c, c, x, z, z]); bb = np.choose(i, [z, z, x, c, c, x])
    return (np.stack([rr + m, gg + m, bb + m], -1) * 255).clip(0, 255).astype(np.uint8)

def tint(rgb, target_hue, sat, light=0.0):
    """Force every pixel to one hue (keeps the 3D shading)."""
    a = rgb.astype(np.float32)
    lum = (a @ np.array([.299, .587, .114], np.float32)) / 255
    r, g, b = colorsys.hls_to_rgb(target_hue / 360, .5, sat)
    base = np.array([r, g, b], np.float32)
    l = np.clip(lum + light, 0, 1)[..., None]
    out = np.where(l < .5, base * 2 * l, base + (1 - base) * (2 * l - 1))
    return (out * 255).clip(0, 255).astype(np.uint8)

JOBS = {
    # name in repo: (source file, transform)
    "bow": ("ribbon_3d.png", lambda c: hue_shift(c, -75, .8, .04)),
    "heart-bow": ("heart_with_ribbon_3d.png", lambda c: hue_shift(c, -75, .85)),
    "heart-purple": ("purple_heart_3d.png", None),
    "heart-black": ("black_heart_3d.png", None),
    "sparkles": ("sparkles_3d.png", lambda c: tint(c, 275, .55, .12)),
    "moon": ("crescent_moon_3d.png", lambda c: tint(c, 270, .35, .1)),
    "butterfly": ("butterfly_3d.png", lambda c: hue_shift(c, -85, .9)),
    "cat": ("black_cat_3d.png", None),
    "bunny": ("rabbit_face_3d.png", None),
    "cupcake": ("cupcake_3d.png", lambda c: hue_shift(c, -50, .9)),
    "teacup": ("teacup_without_handle_3d.png", lambda c: hue_shift(c, 160, .6)),
    "star": ("star_3d.png", lambda c: tint(c, 280, .5, .1)),
    "letter": ("love_letter_3d.png", lambda c: hue_shift(c, -70, .9)),
}

OUT.mkdir(parents=True, exist_ok=True)
for name, (src, fn) in JOBS.items():
    im = Image.open(SRC / src).convert("RGBA")
    a = np.asarray(im).copy()
    if fn:
        a[..., :3] = fn(a[..., :3])
    Image.fromarray(a).resize((128, 128), Image.LANCZOS).save(OUT / f"{name}.png")
    print("wrote", name)
