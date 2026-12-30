"""Check the Patreon cover set and the bit counts represented by its artwork."""

import runpy

from PIL import Image

import patreon_tiers
import render


def test_patreon_tier_export(tmp_path, monkeypatch):
    script = str(render.ROOT / "patreon_tiers.py")
    monkeypatch.setattr("sys.argv", [script, "--output-dir", str(tmp_path)])
    runpy.run_path(script, run_name="__main__")
    expected = {"Nibble": 4, "Byte": 8, "Word": 16, "Doubleword": 32, "Quadword": 64}
    assert {tier.name: tier.rows * tier.columns for tier in patreon_tiers.TIERS} == expected
    assert {path.name for path in tmp_path.iterdir()} == {f"{name.lower()}.png" for name in expected}
    for path in tmp_path.iterdir():
        with Image.open(path) as image:
            assert image.size == (460, 200), path
            assert image.format == "PNG", path
            image.verify()
