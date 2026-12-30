"""Render the wide LizardByte header at its existing GitHub asset paths."""

import argparse
from pathlib import Path

from PIL import Image

import render
import social


PROFILE = social.Cover((1800, 312), (354, 54, 995, 258), (1255, 156, 277))
COMPACT_SIZE = (840, 146)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args(argv)
    args.output_dir.mkdir(parents=True, exist_ok=True)

    name, style = render.project_style("LizardByte/.github")
    canvas = social.scenery(style, PROFILE)
    canvas.alpha_composite(social.signature(name, style, PROFILE, wordmark=True))
    banner = canvas.convert("RGB")
    banner.save(args.output_dir / "banner.png", optimize=True)
    banner.resize(COMPACT_SIZE, Image.Resampling.LANCZOS).save(args.output_dir / "banner-840x146.png", optimize=True)


if __name__ == "__main__":
    main()
