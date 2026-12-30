"""Verify social cover sizes, format, and the narrowest visible crop."""

import runpy

from PIL import Image, ImageChops
import pytest

import render
import social


def test_default_social_export(tmp_path, monkeypatch):
    script = str(render.ROOT / "social.py")
    monkeypatch.setattr("sys.argv", [script, "LizardByte/.github", "--output-dir", str(tmp_path)])
    runpy.run_path(script, run_name="__main__")

    expected = {
        "discord.png": (1920, 1080),
        "facebook-group.png": (1920, 1005),
        "facebook-page.jpg": (851, 315),
        "patreon.png": (2500, 625),
        "reddit-mobile.png": (1080, 128),
        "reddit.png": (1080, 128),
        "x.png": (1500, 500),
        "youtube.png": (2560, 1440),
    }
    assert {path.name for path in tmp_path.iterdir()} == set(expected)
    for filename, size in expected.items():
        path = tmp_path / filename
        with Image.open(path) as cover:
            assert cover.size == size, filename
            assert cover.mode == "RGB", filename
            assert cover.format == ("PNG" if filename.endswith(".png") else "JPEG"), filename
            cover.verify()
    assert (tmp_path / "facebook-page.jpg").stat().st_size < 100_000
    assert (tmp_path / "patreon.png").stat().st_size <= 3_000_000
    assert (tmp_path / "youtube.png").stat().st_size <= 6_000_000

    name, style = render.project_style("LizardByte/.github")
    cover = social.COVERS["reddit"]
    expected_reddit = social.scenery(style, cover)
    expected_reddit.alpha_composite(social.signature(name, style, cover, wordmark=True))
    with Image.open(tmp_path / "reddit.png") as image:
        assert ImageChops.difference(image, expected_reddit.convert("RGB")).getbbox() is None
        with Image.open(tmp_path / "reddit-mobile.png") as mobile:
            assert ImageChops.difference(image, mobile).getbbox() is not None


def test_youtube_mobile_crop_contains_mark_and_name():
    name, style = render.project_style("LizardByte/.github")
    brand = social.signature(name, style, social.COVERS["youtube"], wordmark=True)
    crop = (508, 509, 2052, 931)
    assert brand.getbbox() is not None
    outside = brand.copy()
    outside.paste((0, 0, 0, 0), crop)
    assert outside.getbbox() is None


@pytest.mark.parametrize("platform", social.COVERS)
def test_lizardbyte_illustration_has_space_from_visible_edges(platform):
    cover = social.COVERS[platform]
    visible = (508, 509, 2052, 931) if platform == "youtube" else (0, 0, *cover.size)
    x, y, size = cover.art
    path = render.ROOT / "art/lizardbyte.svg"
    left, top, right, bottom = render.load_image(path, size).getbbox()
    dx, dy = x - size // 2, y - size // 2
    margin = min(left + dx - visible[0], top + dy - visible[1],
                 visible[2] - right - dx, visible[3] - bottom - dy)
    assert margin >= (visible[3] - visible[1]) * .06


def test_custom_cover_name_uses_typeset_text(tmp_path):
    social.main(["LizardByte/.github", "--platform", "reddit", "--name", "Community", "--output-dir", str(tmp_path)])
    _, style = render.project_style("LizardByte/.github")
    cover = social.COVERS["reddit"]
    expected = social.scenery(style, cover)
    expected.alpha_composite(social.signature("Community", style, cover))
    with Image.open(tmp_path / "reddit.png") as image:
        assert ImageChops.difference(image, expected.convert("RGB")).getbbox() is None


def test_art_only_uses_the_selected_project_and_platform(tmp_path):
    social.main([
        "libvirtualhid", "--variant", "pixel-fade", "--platform", "reddit", "--art-only",
        "--output-dir", str(tmp_path),
    ])
    _, style = render.project_style("libvirtualhid", "pixel-fade")
    expected = social.scenery(style, social.COVERS["reddit"]).convert("RGB")
    assert {path.name for path in tmp_path.iterdir()} == {"reddit.png"}
    with Image.open(tmp_path / "reddit.png") as image:
        assert ImageChops.difference(image, expected).getbbox() is None


def test_cover_rejects_multiline_name(tmp_path, capsys):
    with pytest.raises(SystemExit) as error:
        social.main(["LizardByte/.github", "--output-dir", str(tmp_path), "--name", "Two\nlines"])
    assert error.value.code == 2
    assert "single line" in capsys.readouterr().err


def test_profile_banner_preserves_both_asset_paths(tmp_path, monkeypatch):
    script = str(render.ROOT / "profile_banner.py")
    monkeypatch.setattr("sys.argv", [script, "--output-dir", str(tmp_path)])
    runpy.run_path(script, run_name="__main__")

    assert {path.name for path in tmp_path.iterdir()} == {"banner.png", "banner-840x146.png"}
    with Image.open(tmp_path / "banner.png") as wide, Image.open(tmp_path / "banner-840x146.png") as compact:
        assert wide.size == (1800, 312)
        assert compact.size == (840, 146)
        assert ImageChops.difference(wide.resize(compact.size, Image.Resampling.LANCZOS), compact).getbbox() is None
