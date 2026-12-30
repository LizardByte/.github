"""Render LizardByte membership tier covers for Patreon."""

import argparse
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageColor, ImageDraw

import render


SIZE = (460, 200)
RENDER_SIZE = (920, 400)
CHIP_CENTER = (704, 201)


@dataclass(frozen=True)
class Tier:
    """A tier name, a grid of bit cells, and its palette."""

    name: str
    rows: int
    columns: int
    accent: str
    tint: str


TIERS = (
    Tier("Nibble", 1, 4, "#6ef8b1", "#0b3929"),
    Tier("Byte", 2, 4, "#8cf85c", "#193c13"),
    Tier("Word", 2, 8, "#5cf2e0", "#093c3b"),
    Tier("Doubleword", 4, 8, "#80d9ff", "#102f46"),
    Tier("Quadword", 8, 8, "#ffcf72", "#463316"),
)


def circuit_traces(accent):
    """Route PCB traces around the chip, leaving the text column clear."""
    layer = Image.new("RGBA", RENDER_SIZE)
    draw = ImageDraw.Draw(layer)
    for index in range(4):
        x = 560 + 23 * index
        y = 42 + 16 * index
        traces = (
            ((x, y), (797, y), (848, y + 51), (920, y + 51)),
            ((x - 45, 400 - y), (785, 400 - y), (844, 341 - y), (920, 341 - y)),
        )
        for trace in traces:
            draw.line(trace, fill=(*accent, 31), width=2, joint="curve")
            px, py = trace[0]
            draw.ellipse((px - 3, py - 3, px + 3, py + 3), fill=(*accent, 69))
    return layer


def chip_art(tier):
    """Draw a processor package with one illuminated cell per bit."""
    accent = ImageColor.getrgb(tier.accent)
    layer = Image.new("RGBA", RENDER_SIZE)
    draw = ImageDraw.Draw(layer)
    x, y = CHIP_CENTER
    left, top, right, bottom = x - 118, y - 112, x + 118, y + 112
    package = [
        (left + 18, top), (right - 18, top), (right, top + 18), (right, bottom - 18),
        (right - 18, bottom), (left + 18, bottom), (left, bottom - 18), (left, top + 18),
    ]
    pins = (*accent, 144)
    for offset in range(-70, 71, 20):
        draw.line([(left - 21, y + offset), (left, y + offset)], fill=pins, width=5)
        draw.line([(right, y + offset), (right + 21, y + offset)], fill=pins, width=5)
        draw.line([(x + offset, top - 21), (x + offset, top)], fill=pins, width=5)
        draw.line([(x + offset, bottom), (x + offset, bottom + 21)], fill=pins, width=5)
    draw.line([*package, package[0]], fill=(*accent, 238), width=3, joint="curve")
    draw.rounded_rectangle((left + 13, top + 13, right - 13, bottom - 13),
                           radius=12, outline=(*accent, 94), width=2)
    draw.ellipse((left + 24, top + 24, left + 31, top + 31), fill=(*accent, 215))

    pitch = min(43, 168 // tier.columns, 150 // tier.rows)
    cell = round(pitch * .67)
    grid_left = x - ((tier.columns - 1) * pitch + cell) // 2
    grid_top = y - ((tier.rows - 1) * pitch + cell) // 2
    for row in range(tier.rows):
        for column in range(tier.columns):
            cx, cy = grid_left + column * pitch, grid_top + row * pitch
            brightness = 242 - ((column + 2 * row) % 3) * 27
            draw.rounded_rectangle((cx, cy, cx + cell, cy + cell),
                                   radius=max(2, cell // 5), fill=(*accent, brightness))
    return render.glow_artwork(layer, {"accent": tier.accent}, 14, 4)


def tier_cover(tier, wordmark):
    """Compose the brand, tier name, and chip within Patreon's tier image ratio."""
    style = {"base": "#0b0c10", "tint": tier.tint}
    canvas = render.background(style).resize(RENDER_SIZE, Image.Resampling.BICUBIC).convert("RGBA")
    canvas.alpha_composite(circuit_traces(ImageColor.getrgb(tier.accent)))
    canvas.alpha_composite(chip_art(tier))
    canvas.alpha_composite(wordmark, (54, 64))

    draw = ImageDraw.Draw(canvas)
    draw.text((53, 193), tier.name, font=render.typeface(68, 800), fill="#f8f3e9", anchor="lm")
    draw.text((56, 263), f"{tier.rows * tier.columns} bits",
              font=render.typeface(32, 680), fill=tier.accent, anchor="lm")
    return canvas.convert("RGB").resize(SIZE, Image.Resampling.LANCZOS)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args(argv)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    logo_path = render.ROOT.parent / "logos/logo-wordmark-horizontal.svg"
    wordmark = render.load_image(logo_path, 220)
    for tier in TIERS:
        tier_cover(tier, wordmark).save(args.output_dir / f"{tier.name.lower()}.png", optimize=True)


if __name__ == "__main__":
    main()
