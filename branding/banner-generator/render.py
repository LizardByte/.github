"""Compose release or project banners, or export their text-free layers."""

import argparse
from dataclasses import dataclass
from io import BytesIO
import json
from pathlib import Path
import re
import sys

from markdown_it import MarkdownIt
from markdown_it.tree import SyntaxTreeNode
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps
import resvg_py

ROOT = Path(__file__).resolve().parent
SIZE = (1280, 640)
BRANDS = json.loads((ROOT / "projects.json").read_text(encoding="utf-8"))
MAX_HIGHLIGHTS = 6
HIGHLIGHT_WIDTH = 514
MIN_HIGHLIGHT_SIZE = 24
DEFAULT_HEADLINE = "New release"
DEFAULT_CTA = "Read the release notes"


@dataclass(frozen=True)
class Layout:
    """Share the same coordinates between the independent graphic and text layers."""

    mode: str = "release"
    highlights: tuple[str, ...] = ()

    def __post_init__(self):
        if self.mode not in {"project", "release"}:
            raise ValueError("Expected project or release mode")
        object.__setattr__(self, "highlights", self.highlights[:MAX_HIGHLIGHTS])
        if any(not item.strip() or not item.isprintable() or len(item) > 128 for item in self.highlights):
            raise ValueError("Each highlight must be a non-empty single line")

    @property
    def logo_center(self):
        if self.mode == "project":
            return (150, 128) if self.highlights else (330, 253)
        return (120, 114 - 6 * len(self.highlights))

    @property
    def cta_y(self):
        return 534 + 7 * len(self.highlights) if self.highlights else 512

    @property
    def row_centers(self):
        count = len(self.highlights)
        if not count:
            return ()
        # Give short lists more breathing room. Six rows still have a 40 px pitch.
        center = 430 if self.mode == "project" else 424 - 2 * count
        pitch = min(56, 240 // count)
        return tuple(center + (2 * i - count + 1) * pitch // 2 for i in range(count))


def project_style(repository, variant=None):
    """Accept GitHub owner/name or a short name. Never use input as a file path."""
    repository = repository.strip()
    owner, _, name = repository.rpartition("/")
    if not name or "/" in owner or repository.startswith("/"):
        raise ValueError("Expected a project name or owner/name")
    if not owner:
        matches = [key for key, brand in BRANDS.items() if name.lower() in brand["projects"]]
        if len(matches) > 1:
            raise ValueError("Use owner/name for an ambiguous project")
        owner = next(iter(matches), "LizardByte")
    brand = BRANDS.get(owner.lower(), BRANDS["lizardbyte"])
    style = brand | brand["projects"].get(name.lower(), {})
    del style["projects"]
    if variant:
        options = style.get("variants", {})
        if variant not in options:
            raise ValueError(f"Unknown variant for {repository}. Available options: {', '.join(options) or 'none'}")
        style["art"] = options[variant]
    return style.get("name", owner if name == ".github" else name), style


def load_image(path, width):
    if path.suffix == ".svg":
        # The shared LizardByte mark specifies its physical size in millimeters.
        data = resvg_py.svg_to_bytes(svg_path=str(path), width=width, dpi=96, skip_system_fonts=True)
        return Image.open(BytesIO(data)).convert("RGBA")
    with Image.open(path) as image:
        return image.convert("RGBA")


def background(style):
    # An elliptical pool of light centered behind the illustration.
    mask = Image.radial_gradient("L").point(lambda x: 255 * max(0, 1 - (x / 180) ** 2) ** 2.5)
    mask = mask.resize((1536, 864), Image.Resampling.BICUBIC).crop((-272, 96, 1008, 736))
    return ImageOps.colorize(mask, style.get("base", "#0b0c10"), style["tint"])


def glow_artwork(layer, style, wide_blur=16, tight_blur=5):
    """Add soft light and a tight halo using the illustration's alpha channel."""
    alpha = layer.getchannel("A")
    halo = ImageChops.add(
        alpha.filter(ImageFilter.GaussianBlur(wide_blur)),
        alpha.filter(ImageFilter.GaussianBlur(tight_blur)),
        scale=style.get("diffusion", 1.25),
    )
    glow = Image.new("RGBA", layer.size, style.get("glow", style["accent"]))
    glow.putalpha(halo)
    return Image.alpha_composite(glow, layer)


def artwork(style):
    source = load_image(ROOT / "art" / (style["art"] + ".svg"), 1280)
    lines = source.resize((640, 640), Image.Resampling.LANCZOS)
    layer = Image.new("RGBA", SIZE)
    layer.alpha_composite(lines, (640, 0))
    return glow_artwork(layer, style)


def logo(style, layout=Layout()):
    mark = load_image(ROOT / style["logo"], 320)
    mark = mark.crop(mark.getbbox())
    width = style.get("logo_width", 94)
    bounds = (width, 86)
    if layout.mode == "project":
        bounds = (156, 130) if layout.highlights else (round(width * 2.65), 210)
    mark.thumbnail(bounds, Image.Resampling.LANCZOS)
    layer = Image.new("RGBA", SIZE)
    x, y = layout.logo_center
    layer.alpha_composite(mark, (x - mark.width // 2, y - mark.height // 2))
    return layer


def accents(style, layout=Layout()):
    layer = Image.new("RGBA", SIZE)
    draw = ImageDraw.Draw(layer)
    if layout.mode == "release":
        if not layout.highlights:
            for y in (187, 430):
                draw.rounded_rectangle((73, y, 171, y + 5), radius=3, fill="#898784")
        y = layout.cta_y
        height = 19 if layout.highlights else 24
        draw.rounded_rectangle((74, y - height, 82, y + height), radius=4, fill=style["accent"])
    for y in layout.row_centers:
        draw.ellipse((73, y - 5, 83, y + 5), fill=style["accent"])
    return layer


def layers(style, layout=Layout()):
    return {
        "background": background(style),
        "art": artwork(style),
        "logo": logo(style, layout),
        "accents": accents(style, layout),
    }


def typeface(size, weight):
    font = ImageFont.truetype(ROOT / "fonts/Manrope.ttf", size)
    font.set_variation_by_axes([weight])
    return font


def summary(inline):
    """Prefer the editor's bold lead. Otherwise take the first sentence or short label."""
    first = next((node for node in inline.children if node.type != "text" or node.content.strip()), None)
    lead = first if first and first.type == "strong" else inline
    pieces = []
    for node in lead.walk():
        if node.type in {"hardbreak", "softbreak", "image"}:
            break
        if node.type in {"text", "code_inline"}:
            pieces.append(node.content)
    text = " ".join("".join(pieces).split())
    text = re.split(r" by @|https?://", text, maxsplit=1)[0].rstrip()
    if lead is inline:
        text = re.split(r"(?:[.!?:]|\s[-–—])\s+", text, maxsplit=1)[0]
    # Match each group once, keeping issue references within the label.
    for references in re.finditer(r"\(?#\d+(?:, ?#\d+)*\)?", text):
        if references.end() == len(text):
            text = text[:references.start()]
    return text.strip(" .:;!–—")


def fit_highlight(label, font):
    """Shorten only auto-selected copy, measuring complete words including the ellipsis."""
    if len(label) <= 128 and font.getlength(label) <= HIGHLIGHT_WIDTH:
        return label
    words = []
    for word in label.split():
        candidate = " ".join([*words, word])
        if len(candidate) >= 128 or font.getlength(candidate + "…") > HIGHLIGHT_WIDTH:
            break
        words.append(word)
    # Avoid ending a shortened label with a dangling phrase such as "encoding on…".
    while len(words) > 1 and words[-1] in {"a", "an", "and", "for", "from", "in", "on", "or", "the", "to", "with"}:
        words.pop()
    return " ".join(words) + "…" if words else ""


def highlight_lists(markdown):
    """Yield top-level lists up to the next heading or horizontal rule."""
    document = SyntaxTreeNode(MarkdownIt().parse(markdown))
    in_highlights = False
    for block in document.children:
        if in_highlights and block.type in {"heading", "hr"}:
            break
        if block.type == "heading":
            title = block.children[0].content
            in_highlights = bool(re.fullmatch(r"\W*(?:release\s+)?highlights\W*", title, re.IGNORECASE))
        elif in_highlights and block.type in {"bullet_list", "ordered_list"}:
            yield block


def highlight_labels(markdown):
    """Summarize only the leading paragraph of each curated item."""
    for block in highlight_lists(markdown):
        for item in block.children:
            if not item.children or item.children[0].type != "paragraph":
                continue
            yield summary(item.children[0].children[0])


def release_highlights(markdown):
    """Keep the first six distinct, usable labels in release-note order."""
    font = typeface(MIN_HIGHLIGHT_SIZE, 520)
    labels = []
    for original in highlight_labels(markdown):
        label = fit_highlight(original, font)
        if label.isprintable() and any(c.isalpha() for c in label) and label not in labels:
            labels.append(label)
            if len(labels) == MAX_HIGHLIGHTS:
                break
    return tuple(labels)


def draw_highlights(draw, layout):
    # Fit the whole list together, with a legible lower bound even at six rows.
    items = [item.strip() for item in layout.highlights]
    for size in range(36 - len(items), MIN_HIGHLIGHT_SIZE - 1, -1):
        font = typeface(size, 520)
        longest = max(items, key=font.getlength)
        if font.getlength(longest) <= HIGHLIGHT_WIDTH:
            break
    else:
        raise ValueError(f"Highlight too long for one line. Shorten: {longest}")
    for text, y in zip(items, layout.row_centers, strict=True):
        draw.text((106, y + round(size * .35)), text, fill="#e6e3de", font=font, anchor="ls")


def project_heading(title, width):
    """Wrap long hyphenated repository names without losing any characters."""
    if "-" not in title[:-1] or len(title) > 128:
        return (title,), 76
    font = typeface(34, 800)

    def measure(text):
        return sum(font.getlength(c) for c in text) + (len(text) - 1) * font.size / 9

    if measure(title) <= width:
        return (title,), 76
    splits = [(title[:i], title[i:]) for i in range(1, len(title)) if title[i - 1] == "-"]
    rows = min(splits, key=lambda pair: max(map(measure, pair)))
    size = min(56, int(font.size * width / max(map(measure, rows))))
    return rows, size


def draw_line(draw, text, position, size, weight, width, *, color="#f8f3e9", spaced=False, centered=False):
    """Fit one line to its available width before drawing at the specified baseline."""
    if not text:
        return
    if not text.isprintable() or len(text) > 128:
        raise ValueError("Banner text must fit on a single line")
    runs = text if spaced else [text]
    for points in range(size, 17, -1):
        font = typeface(points, weight)
        tracking = points / 9 if spaced else 0
        advance = sum(font.getlength(run) + tracking for run in runs) - tracking
        if advance <= width:
            break
    else:
        raise ValueError(f"Text too long for the banner: {text}")
    # Keep short lines and scaled-down long labels on the same optical center.
    x, y = position
    y -= (size - points) * .35
    if centered:
        x -= advance / 2
    for run in runs:
        draw.text((x, y), run, fill=color, font=font, anchor="ls")
        x += font.getlength(run) + tracking


def draw_project_name(draw, name, layout):
    """Center a plain project title or reserve room for the feature list below it."""
    if layout.highlights:
        draw_line(draw, name.upper(), (70, 275), 62, 800, 550, spaced=True)
        return
    rows, size = project_heading(name.upper(), 558)
    for i, row in enumerate(rows):
        baseline = 469 if len(rows) == 1 else 436 + i * 65
        draw_line(draw, row, (layout.logo_center[0], baseline), size, 800, 558, spaced=True, centered=True)


def lettering(name, headline=DEFAULT_HEADLINE, version="", cta=DEFAULT_CTA, layout=Layout()):
    ink = Image.new("RGBA", SIZE)
    draw = ImageDraw.Draw(ink)
    if layout.mode == "project":
        draw_project_name(draw, name, layout)
    else:
        draw_line(draw, name.upper(), (201, layout.logo_center[1] + 10), 35, 800, 425, spaced=True)
        if layout.highlights:
            baseline = 290 - 12 * len(layout.highlights)
            draw_line(draw, headline, (68, baseline if version else baseline + 26), 75, 800, 548)
            draw_line(draw, version, (72, baseline + 49), 38, 450, 542, color="#b6b2b0")
            draw_line(draw, cta, (106, layout.cta_y + 11), 31, 500, 508)
        else:
            draw_line(draw, headline, (66, 305 if version else 338), 90, 800, 548)
            draw_line(draw, version, (72, 372), 44, 450, 542, color="#b6b2b0")
            draw_line(draw, cta, (109, layout.cta_y + 13), 36, 480, 505)
    if layout.highlights:
        draw_highlights(draw, layout)
    return ink


def compose(parts, name, headline=DEFAULT_HEADLINE, version="", cta=DEFAULT_CTA, layout=Layout()):
    canvas = parts["background"].convert("RGBA")
    for key in ("art", "logo", "accents"):
        canvas.alpha_composite(parts[key])
    ink = lettering(name, headline, version, cta, layout)
    shadow = Image.new("RGBA", SIZE, "black")
    shadow.putalpha(ink.getchannel("A").filter(ImageFilter.GaussianBlur(5)))
    canvas.alpha_composite(shadow, (1, 4))
    canvas.alpha_composite(ink)
    return canvas.convert("RGB")


def read_release_notes(source):
    """Read piped Markdown or a file within the directory where the CLI was invoked."""
    if source == Path("-"):
        return sys.stdin.read()
    path = source.resolve()
    if not path.is_relative_to(Path.cwd().resolve()):
        raise ValueError("Release notes must be within the working directory. Use --release-notes - to read stdin.")
    return path.read_text(encoding="utf-8")


def render_banner(args):
    """Build the requested banner and export its optional layers."""
    name, style = project_style(args.project, args.variant)
    highlights = tuple(args.highlights)
    if args.release_notes:
        highlights = release_highlights(read_release_notes(args.release_notes))
    layout = Layout(args.mode, highlights)
    parts = layers(style, layout)
    if args.output:
        headline = args.headline if args.headline is not None else DEFAULT_HEADLINE
        cta = args.cta if args.cta is not None else DEFAULT_CTA
        result = compose(parts, args.name or name, headline, args.version or "", cta, layout)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        result.save(args.output, quality=95, subsampling=0)
    if args.layers:
        args.layers.mkdir(parents=True, exist_ok=True)
        for key, layer in parts.items():
            layer.save(args.layers / f"{key}.png")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", help="Project or owner/repository")
    parser.add_argument("--mode", choices=("release", "project"), default="release", help="Default: release")
    parser.add_argument("--highlight", dest="highlights", action="append", default=[], metavar="TEXT",
                        help="One short change or feature. Repeat for multiple items.")
    parser.add_argument("--highlights", action="extend", nargs="+", metavar="TEXT",
                        help=f"Short changes or features, in display order. Only the first {MAX_HIGHLIGHTS} are shown.")
    parser.add_argument("--release-notes", type=Path, metavar="FILE",
                        help="Read Markdown within the working directory or use - for standard input.")
    parser.add_argument("--name", help="Override the project label")
    parser.add_argument("--headline", help=f"Release heading (default: {DEFAULT_HEADLINE})")
    parser.add_argument("--version", help="Exact release version string, including any prefix")
    parser.add_argument("--cta", help=f"Release call to action (default: {DEFAULT_CTA})")
    parser.add_argument("--variant", help="Project-specific artwork option")
    parser.add_argument("--output", type=Path, help="Finished .png or .jpeg file")
    parser.add_argument("--layers", type=Path, help="Directory for four aligned, text-free PNG layers")
    args = parser.parse_args(argv)
    release_options = (args.headline, args.version, args.cta, args.release_notes)
    if args.mode == "project" and any(v is not None for v in release_options):
        parser.error("--headline, --version, --cta and --release-notes are only available in release mode")
    if args.release_notes and args.highlights:
        parser.error("Choose --release-notes or manual highlights")
    if not args.output and not args.layers:
        parser.error("Provide --output, --layers, or both")
    if args.output and args.output.suffix.lower() not in {".png", ".jpg", ".jpeg"}:
        parser.error("Use a PNG or JPEG output filename")
    try:
        render_banner(args)
    except (ValueError, OSError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
