"""Bake four cumulus volumes into a lighting/opacity atlas for the sky shader.

Authoring only (NumPy, SciPy, Pillow). The site loads the exported WebP.
"""
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import map_coordinates, shift


def cloud(seed, width=320, height=160, slices=32):
    rng = np.random.default_rng(seed)
    z, y, x = np.ogrid[-1:1:complex(slices), 1:-1:complex(height), -2:2:complex(width)]
    density = np.full((slices, height, width), -2.0, dtype=np.float32)
    for cx in np.linspace(-1.42, 1.42, 11):
        central = 1 - (abs(cx) / 1.65) ** 1.65
        radius = (0.32 + 0.31 * central) * rng.uniform(0.76, 1.13)
        cy = -0.36 + central * rng.uniform(0.20, 0.66)
        cz = rng.uniform(-0.18, 0.18)
        distance = np.sqrt(((x - cx) * 0.85) ** 2 + (y - cy) ** 2 + ((z - cz) * 0.82) ** 2)
        np.maximum(density, radius - distance, out=density)
    # World-space noise erodes the contour and also casts shadows inside each lobe.
    for frequency, amplitude in [(2.3, 0.20), (5.2, 0.115), (11, 0.058), (23, 0.028)]:
        coordinates = np.broadcast_arrays((z + 1) * frequency, (y + 1) * frequency, (x + 2) * frequency)
        lattice = rng.normal(size=(int(2 * frequency) + 5, int(2 * frequency) + 5, int(4 * frequency) + 5))
        density += amplitude * map_coordinates(lattice, coordinates, order=1, mode='nearest')
    # Fade out wisps before the atlas cell boundary, including the flat cloud base.
    envelope = np.clip((1.93 - abs(x)) / 0.26, 0, 1) * np.clip((0.94 - abs(y)) / 0.22, 0, 1)
    density = np.clip(density + 0.07, 0, 0.67) * envelope * np.clip((y + 0.85) / 0.36, 0, 1)
    transmission = np.exp(-0.65 * density)
    front = np.concatenate((np.ones_like(transmission[:1]), np.cumprod(transmission[:-1], axis=0)))
    weights = front * (1 - transmission)
    opacity = weights.sum(axis=0)
    channels = []
    for side in [-1, 1]:
        shadow = np.zeros_like(density)
        for step in range(1, 8):
            shadow += shift(density, (0.75 * step, 3.1 * step, side * 3.8 * step), order=1, prefilter=False)
        light = (weights * np.exp(-0.51 * shadow)).sum(axis=0) / np.maximum(0.001, opacity)
        channels.append(light)
    rgba = np.stack([*channels, opacity, opacity], axis=-1)
    return Image.fromarray(np.uint8(np.clip(rgba, 0, 1) * 255))


if __name__ == '__main__':
    atlas = Image.new('RGBA', (640, 320))
    for index, seed in enumerate([18, 47, 83, 152]):
        atlas.paste(cloud(seed), (320 * (index % 2), 160 * (index // 2)))
    target = Path(__file__).resolve().parents[1] / 'src/assets/cloud-lighting.webp'
    atlas.save(target, quality=90, method=6)
