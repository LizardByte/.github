"""Render profile and community covers from the shared banner artwork."""

import argparse
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageColor, ImageDraw, ImageOps

import render


@dataclass(frozen=True)
class Cover:
    """Canvas size, logo and name bounds, and position and size of the illustration."""

    size: tuple[int, int]
    lockup: tuple[int, int, int, int] | None
    art: tuple[int, int, int]
    extension: str = "png"


COVERS = {
    # The center 1544 × 422 pixels remain visible in YouTube's narrowest crop.
    "youtube": Cover((2560, 1440), (590, 562, 1490, 878), (1800, 720, 405)),
    # Keep the logo and name above and to the right of the profile photo.
    "x": Cover((1500, 500), (222, 103, 859, 356), (1150, 250, 505)),
    "facebook-page": Cover((851, 315), (169, 56, 510, 235), (675, 158, 306), "jpg"),
    "facebook-group": Cover((1920, 1005), (252, 307, 1080, 681), (1465, 512, 875)),
    "patreon": Cover((2500, 625), (606, 99, 1500, 514), (1860, 312, 615)),
    "reddit": Cover((1080, 128), (225, 12, 655, 116), (765, 64, 132)),
    "reddit-mobile": Cover((1080, 128), (288, 15, 638, 113), (730, 64, 119)),
    # Discord puts the server name over the art and recommends leaving its top edge quiet.
    "discord": Cover((1920, 1080), None, (1117, 621, 890)),
}


def scenery(style, cover):
    """Lay the glowing illustration over a dark field with subtle circuit paths."""
    width, height = cover.size
    canvas = render.background(style).resize(cover.size, Image.Resampling.BICUBIC).convert("RGBA")
    traces = Image.new("RGBA", cover.size)
    draw = ImageDraw.Draw(traces)
    accent = ImageColor.getrgb(style["accent"])
    for index, baseline in enumerate((.17, .25, .82, .90)):
        start = width * (.41 + .07 * (index % 2))
        shoulder = width * (.68 + .04 * (index % 2))
        y = height * baseline
        end_y = y + height * (.09 if index < 2 else -.09)
        draw.line(
            [(start, y), (shoulder, y), (shoulder + width * .055, end_y), (width, end_y)],
            fill=(*accent, 26), width=max(1, round(height / 550)),
        )
        radius = max(2, round(height / 270))
        draw.ellipse((start - radius, y - radius, start + radius, y + radius), fill=(*accent, 52))
    canvas.alpha_composite(traces)

    x, y, size = cover.art
    asset = render.ROOT / "art" / f"{style['art']}.svg"
    # Transparent padding lets the halo extend past the illustration's source bounds.
    padding = round(size * .1)
    lines = Image.new("RGBA", (size + 2 * padding,) * 2)
    lines.alpha_composite(render.load_image(asset, size), (padding, padding))
    artwork = render.glow_artwork(lines, style, size * .026, size * .007)
    artwork.putalpha(artwork.getchannel("A").point(lambda value: value * .88))
    canvas.alpha_composite(artwork, (x - lines.width // 2, y - lines.height // 2))
    return canvas


def signature(name, style, cover, *, wordmark=False):
    """Fit the brand artwork or the typeset project name within the platform's crop."""
    layer = Image.new("RGBA", cover.size)
    if cover.lockup is None:
        return layer

    left, top, right, bottom = cover.lockup
    width, height = right - left, bottom - top
    center_y = (top + bottom) // 2
    if wordmark:
        path = render.ROOT.parent / "logos/logo-wordmark-horizontal.svg"
        # Give the lockup a little breathing room on shallow covers.
        lockup_width = round(min(width * .98, height * 3.8))
        mark = render.load_image(path, lockup_width * 2)
        mark = ImageOps.contain(mark.crop(mark.getbbox()), (lockup_width, height), Image.Resampling.LANCZOS)
        layer.alpha_composite(mark, (left, center_y - mark.height // 2))
        return layer

    limit = round(min(width * .23, height * .72))
    logo = render.load_image(render.ROOT / style["logo"], limit * 2)
    logo = ImageOps.contain(logo.crop(logo.getbbox()), (limit, limit), Image.Resampling.LANCZOS)

    gap = round(limit * .23)
    available = width - logo.width - gap
    size = round(height * .57)
    font = render.typeface(size, 800)
    while font.getlength(name) > available - 3:
        size -= 1
        font = render.typeface(size, 800)
    x0, y0, _, y1 = font.getbbox(name)
    layer.alpha_composite(logo, (left, center_y - logo.height // 2))
    label_x = left + logo.width + gap - min(x0, 0)
    label_y = center_y - (y0 + y1) // 2
    ImageDraw.Draw(layer).text((label_x, label_y), name, font=font, fill="#f8f3e9")
    return layer


def export(project, platforms, directory, *, name=None, variant=None, art_only=False):
    """Write the selected cover images using their platform's format and dimensions."""
    label, style = render.project_style(project, variant)
    wordmark = name is None and project.strip().casefold() == "lizardbyte/.github"
    label = label if name is None else name
    if not label.strip() or not label.isprintable() or len(label) > 128:
        raise ValueError("Cover name must be a non-empty single line of at most 128 characters")
    directory.mkdir(parents=True, exist_ok=True)
    for platform in platforms:
        cover = COVERS[platform]
        canvas = scenery(style, cover)
        if not art_only:
            canvas.alpha_composite(signature(label, style, cover, wordmark=wordmark))
        canvas.convert("RGB").save(directory / f"{platform}.{cover.extension}", optimize=True, quality=92)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", help="Project or owner/repository")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--platform", choices=COVERS, action="append", help="Repeat to select specific covers")
    parser.add_argument("--name", help="Override the displayed name")
    parser.add_argument("--variant", help="Project-specific artwork option")
    parser.add_argument("--art-only", action="store_true", help="Omit the mark and text from every cover")
    args = parser.parse_args(argv)
    try:
        export(args.project, args.platform or COVERS, args.output_dir,
               name=args.name, variant=args.variant, art_only=args.art_only)
    except ValueError as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
