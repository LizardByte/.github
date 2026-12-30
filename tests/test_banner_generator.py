"""Check project artwork, release note selection and banner composition."""

from io import StringIO
import json
import runpy
from xml.etree import ElementTree

from PIL import Image, ImageChops
import pytest
import yaml

import render


def test_catalog():
    registry = render.ROOT.parents[1] / "organizations.json"
    owners = json.loads(registry.read_text(encoding="utf-8"))
    assert set(render.BRANDS) == {owner.lower() for owner in owners}
    artwork = set()
    logos = set()
    for owner, brand in render.BRANDS.items():
        for project in (".github", *brand["projects"]):
            repository = f"{owner}/{project}"
            name, style = render.project_style(repository)
            artwork.add(style["art"])
            artwork.update(style.get("variants", {}).values())
            logos.add(render.ROOT / style["logo"])
            for mode in ("release", "project"):
                ink = render.lettering(name, version="v2026.1225.42629", layout=render.Layout(mode))
                assert ink.getbbox()[2] < 640, (repository, mode)

    for path in logos:
        assert render.load_image(path, 128).getbbox(), path
    for art in artwork:
        path = render.ROOT / "art" / f"{art}.svg"
        assert ElementTree.parse(path).find(".//{*}text") is None, path
        image = render.load_image(path, 128)
        assert image.size == (128, 128), path
        assert image.getchannel("A").getextrema()[0] == 0, path
        assert image.getbbox(), path


def test_infrastructure_mirrors_are_excluded():
    workflow = render.ROOT.parents[1] / ".github/workflows/__update-mirrors.yml"
    jobs = yaml.safe_load(workflow.read_text(encoding="utf-8"))["jobs"]
    targets = jobs["update-mirrors"]["strategy"]["matrix"]["include"]
    mirrors = {item["target_repo"].rsplit("/", 1)[1].removesuffix(".git").lower() for item in targets}
    assert mirrors
    assert mirrors.isdisjoint(render.BRANDS["lizardbyte-infrastructure"]["projects"])


def test_lookup():
    assert render.project_style("Sunshine")[1] == render.project_style("SunshineStream/SUNSHINE")[1]
    assert render.project_style("Themerr/NewRepo")[1]["art"] == "waveform"
    assert render.project_style("NewRepo")[1]["art"] == "lizardbyte"
    assert render.project_style("LizardByte/.github")[0] == "LizardByte"
    with pytest.raises(ValueError, match="Unknown variant"):
        render.project_style("Sunshine", "dpad")


def test_ambiguous_project_requires_owner(monkeypatch):
    monkeypatch.setitem(render.BRANDS["themerr"]["projects"], "sunshine", {})
    with pytest.raises(ValueError, match="ambiguous"):
        render.project_style("Sunshine")
    assert render.project_style("Themerr/Sunshine")[1]["art"] == "waveform"


def test_controller_options():
    default = render.project_style("LizardByte/libvirtualhid")[1]
    assert default["art"] == "controller-dpad"
    assert default == render.project_style("libvirtualhid", "dpad")[1]
    variants = {"dpad", "pixel-fade", "button-trails", "arrow-keys", "click-ripple"}
    assert set(default["variants"]) == variants
    styles = [render.project_style("libvirtualhid", key)[1] for key in variants]
    assert len({style["art"] for style in styles}) == len(variants)
    assert {style["logo"] for style in styles} == {default["logo"]}


def test_only_the_copy_changes():
    name, style = render.project_style("Themerr")
    parts = render.layers(style)
    for key, image in parts.items():
        assert image.size == (1280, 640)
        assert image.mode == ("RGB" if key == "background" else "RGBA")
    first = render.compose(parts, name, "New release", "v1", "Read the release notes")
    second = render.compose(parts, name, "Release candidate", "v2-rc.1", "See what changed")
    assert first.mode == "RGB"
    difference = ImageChops.difference(first, second).getbbox()
    assert difference is not None
    assert difference[2] < 640


def test_rejects_invalid_layout_and_text():
    with pytest.raises(ValueError, match="project or release"):
        render.Layout("unknown")
    with pytest.raises(ValueError, match="too long"):
        render.lettering("Sunshine", "W" * 100)
    with pytest.raises(ValueError, match="single line"):
        render.lettering("Sunshine", "New\nrelease")
    with pytest.raises(ValueError, match="Highlight too long"):
        render.lettering("Sunshine", layout=render.Layout(highlights=("W" * 70,)))


def test_project_omits_release_copy_and_decorations():
    name, style = render.project_style("Sunshine")
    layout = render.Layout("project")
    assert render.accents(style, layout).getbbox() is None
    assert render.lettering("", version="v1", layout=layout).getbbox() is None
    left, top, right, _ = render.lettering(name, layout=layout).getbbox()
    assert (left + right) / 2 == pytest.approx(layout.logo_center[0], abs=4)
    assert render.logo(style, layout).getbbox()[3] < top


def test_long_project_heading_keeps_the_repository_name():
    rows, size = render.project_heading("VIRTUAL-GAMEPAD-EMULATION-CLIENT", 558)
    assert rows == ("VIRTUAL-GAMEPAD-", "EMULATION-CLIENT")
    assert size > 34
    assert render.project_heading("APP-DIRECTORY", 558) == (("APP-DIRECTORY",), 76)


@pytest.mark.parametrize("mode", ["release", "project"])
@pytest.mark.parametrize("count", range(1, 7))
def test_highlights_fit_in_both_modes(mode, count):
    name, style = render.project_style("Themerr")
    items = tuple(f"Change number {i}" for i in range(count))
    layout = render.Layout(mode, items)
    ink = render.lettering(name, version="v1", layout=layout)
    marks = render.accents(style, layout)
    assert len(layout.row_centers) == count
    assert ink.getbbox()[2] < 640
    for center in layout.row_centers:
        assert marks.getpixel((78, center))[3] == 255
        assert ink.crop((100, center - 15, 620, center + 15)).getbbox()


@pytest.mark.parametrize("mode", ["release", "project"])
def test_manual_highlights_keep_first_six(mode):
    items = tuple(f"Change {i}" for i in range(8)) + (" ",)
    assert render.Layout(mode, items).highlights == items[:6]


@pytest.mark.parametrize("item", [" ", "two\nlines", "W" * 129])
def test_bad_highlights(item):
    with pytest.raises(ValueError, match="non-empty single line"):
        render.Layout(highlights=(item,))


def test_highlight_arguments(tmp_path):
    path = tmp_path / "example.png"
    render.main([
        "Themerr", "--mode", "project", "--highlight", "First", "--highlights", "Second", "Third",
        "--output", str(path), "--layers", str(tmp_path),
    ])
    layout = render.Layout("project", ("First", "Second", "Third"))
    parts = {}
    for key in ("logo", "art", "accents", "background"):
        with Image.open(tmp_path / f"{key}.png") as layer:
            parts[key] = layer.copy()
    expected = render.compose(parts, "Themerr", layout=layout)
    with Image.open(path) as result:
        assert ImageChops.difference(result, expected).getbbox() is None


@pytest.mark.parametrize("flag", ["--headline", "--version", "--cta", "--release-notes"])
def test_project_rejects_release_flags(flag, capsys):
    with pytest.raises(SystemExit) as error:
        render.main(["Themerr", "--mode", "project", flag, "v1", "--output", "invalid.png"])
    assert error.value.code == 2
    assert "only available in release mode" in capsys.readouterr().err


@pytest.mark.parametrize(("args", "message"), [
    (["Themerr"], "Provide --output"),
    (["Themerr", "--output", "bad.gif"], "PNG or JPEG"),
    (["Themerr", "--release-notes", "-", "--highlight", "Change", "--layers", "."], "or manual highlights"),
    (["owner/", "--output", "example.png"], "Expected a project name"),
])
def test_invalid_arguments(args, message, capsys):
    with pytest.raises(SystemExit) as error:
        render.main(args)
    assert error.value.code == 2
    assert message in capsys.readouterr().err


def test_only_curated_summaries():
    notes = """## ⚠️ Breaking changes
- **Do not include.** Migration details.

## ✨ Highlights

- **More reliable Linux capture.** Explanation. ([#123](https://example.org/123))
  - Nested notes should not be counted.
- **Support for `HDR` and [AV1](https://example.org).** More details.
- **More reliable Linux capture.** Duplicate.
- Easier setup. This explanation is too long for the card.

## What's Changed
* fix: internal change by @author
"""
    assert render.release_highlights(notes) == (
        "More reliable Linux capture",
        "Support for HDR and AV1",
        "Easier setup",
    )


@pytest.mark.parametrize("notes", [
    "",
    "## What's Changed\n* fix: wake from sleep\n* chore: update deps",
    "## Highlights\n\n## Contributors\n- Someone",
    "## Highlights\n---\n- Assets",
    "## Highlights\n- [#123](https://example.org)\n- ![image](https://example.org)",
    "## Highlights\n- > Quoted text",
    "```markdown\n## Highlights\n- Example\n```",
    "> ## Highlights\n> * Quoted text",
])
def test_missing_or_empty_section(notes):
    assert render.release_highlights(notes) == ()


def test_highlights_strip_trailing_references_and_credits():
    notes = """## Highlights
- Fix #12 on Linux (#123, #456) by @contributor
- Faster startup #789
- Improved audio https://example.org/release
- Better #42 support
"""
    assert render.release_highlights(notes) == (
        "Fix #12 on Linux", "Faster startup", "Improved audio", "Better #42 support",
    )


def test_first_six_unique_summaries_in_order():
    notes = "### Release highlights:\r\n" + "\r\n".join(
        f"{idx}. **Item {idx}.** Description" for idx in range(1, 10)
    )
    assert render.release_highlights(notes) == tuple(f"Item {i}" for i in range(1, 7))


def test_long_labels_keep_their_place():
    notes = "## Highlights\n- A very long summary " + "with details " * 8
    notes += "\n" + "\n".join(f"- Item {i}" for i in range(6))
    labels = render.release_highlights(notes)
    assert labels[0].endswith("…")
    assert labels[1:] == tuple(f"Item {i}" for i in range(5))


def test_automatic_labels_fit_the_font():
    long_label = "Continued NVENC support for older NVIDIA GPUs on Windows"
    notes = f"## Highlights\n- {'W' * 700}\n- **{long_label}.** Extra detail.\n- Smaller Docker images."
    first, second = render.release_highlights(notes)
    assert first.endswith("…")
    assert long_label.startswith(first[:-1] + " ")
    assert render.typeface(24, 520).getlength(first) <= render.HIGHLIGHT_WIDTH
    assert second == "Smaller Docker images"


def test_shortened_label_omits_trailing_connectors():
    notes = "## Highlights\n- **Hardware encoding on the " + "W" * 70 + ".** Full explanation."
    assert render.release_highlights(notes) == ("Hardware encoding…",)


def test_release_notes_must_stay_in_working_directory(tmp_path, monkeypatch, capsys):
    workspace = tmp_path / "project"
    workspace.mkdir()
    monkeypatch.chdir(workspace)
    outside = tmp_path / "notes.md"
    outside.write_text("## Highlights\n- Private draft", encoding="utf-8")
    for source in ("../notes.md", str(outside)):
        with pytest.raises(SystemExit) as error:
            render.main(["Themerr", "--release-notes", source, "--output", "release.png"])
        assert error.value.code == 2
        assert "within the working directory" in capsys.readouterr().err
    assert not (workspace / "release.png").exists()


@pytest.mark.parametrize("source", ["-", "notes.md"])
def test_release_notes_match_explicit_highlights(source, tmp_path, monkeypatch):
    notes = "## Highlights\n- **Faster startup.** " + "Additional context. " * 30
    monkeypatch.chdir(tmp_path)
    if source == "-":
        monkeypatch.setattr("sys.stdin", StringIO(notes))
    else:
        (tmp_path / source).write_text(notes, encoding="utf-8")
    script = str(render.ROOT / "render.py")
    output = tmp_path / "release.png"
    monkeypatch.setattr("sys.argv", [
        script, "Themerr", "--release-notes", source, "--version", "v1", "--output", str(output),
    ])
    runpy.run_path(script, run_name="__main__")
    name, style = render.project_style("Themerr")
    layout = render.Layout(highlights=("Faster startup",))
    expected = render.compose(render.layers(style, layout), name, version="v1", layout=layout)
    with Image.open(output) as result:
        assert ImageChops.difference(result, expected).getbbox() is None
