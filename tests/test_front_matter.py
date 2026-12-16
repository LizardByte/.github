"""Exercise the shared front matter command from a consumer checkout."""

from pathlib import Path
import runpy
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / ".github/scripts/lint_front_matter.py"


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    """Create a caller repository and return a helper for adding tracked site files."""
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    subprocess.run(["git", "init", "-q"], check=True)

    def write(name, content, *, tracked=True):
        path = Path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        if tracked:
            subprocess.run(["git", "-c", "core.autocrlf=false", "add", "--", name], check=True)

    write(".yamllint.yml", (ROOT / ".yamllint.yml").read_bytes())
    return write


def lint(capsys, expected_status):
    """Run the script entry point in the caller checkout and capture its diagnostics."""
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(SCRIPT), run_name="__main__")
    assert result.value.code == expected_status
    return capsys.readouterr().out


def test_ignores_bodies_and_non_metadata(checkout, capsys):
    checkout("blog/index.html", b"---\ntitle: |\n  ---\n  Example\n---\ninvalid: [\n---")
    checkout("assets/style.scss", b"---\n---\nbody {}")
    checkout("feed.xml", b"---\n# comment\n...\ninvalid: [")
    checkout("docs/commands.md", b"---\n\n<details>\nA horizontal rule")
    checkout("docs/link.md", b"---\nSee https://example.org")
    checkout("README.md", b"Intro\n---\ninvalid: [\n---")
    checkout("_site/untracked.md", b"---\ninvalid: [\n---", tracked=False)
    checkout("removed.md", b"---\ninvalid: [\n---")
    Path("removed.md").unlink()
    checkout("workflow.yml", b"---\ninvalid: [\n---")
    assert lint(capsys, 0) == ""


def test_enforces_shared_yaml_style(checkout, capsys):
    checkout("post.md", b"---\ntags:\n- release\nfeatured: yes\ntitle:  Example\n---")
    checkout("layout.html", b"---\ntitle: " + b"x" * 114 + b"\n---")
    checkout("windows.md", b"---\r\ntitle: Example\r\n---")
    output = lint(capsys, 1)
    assert "post.md:3:1: wrong indentation" in output
    assert "post.md:4:11: truthy value" in output
    assert "post.md:5:8: too many spaces after colon" in output
    assert "layout.html:2:121: line too long" in output
    assert "windows.md:1:4: wrong new line character" in output


def test_honors_project_rules_and_ignores_in_strict_mode(checkout, capsys, monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    checkout(".yamllint.yml", b"""---
ignore: |
  generated/
rules:
  line-length:
    max: 12
    level: warning
    ignore: |
      docs/*.md
""")
    checkout("generated/invalid.md", b"---\ntags: [\n---")
    checkout("docs/example.md", b"---\ntitle: A long title\n---")
    checkout("page.md", b"---\ntitle: A long title\ntags:\n- release\n---")
    assert lint(capsys, 1).splitlines() == [
        "::warning file=page.md,line=2,col=13,title=YAML front matter::"
        "line too long (19 > 12 characters) (line-length)",
    ]


def test_reports_all_invalid_files_and_original_positions(checkout, capsys):
    checkout("nested/_posts/a post.md", b"---\ntitle: one\ntitle: two\n---")
    checkout("gh-pages-template/page.html", b"---\ntags: [unfinished\n---")
    checkout("example/site.liquid", b"---\n- item\n---")
    checkout("missing.md", b"---\ntitle: example")
    checkout("encoding.md", b"---\ntitle: \xff\n---")
    checkout("control.md", b"---\ntitle: \x00\n---")
    checkout("alias.md", b"---\ntitle: *undefined\n---")
    output = lint(capsys, 1)
    assert "nested/_posts/a post.md:3:1: duplication of key" in output
    assert "gh-pages-template/page.html:3:1: YAML syntax error" in output
    assert "example/site.liquid:2:1: Front matter must be a YAML mapping" in output
    assert "missing.md:1:1: Missing closing front matter delimiter" in output
    assert "encoding.md:2:8: invalid start byte" in output
    assert "control.md:2:8: special characters" in output
    assert "alias.md:2:8: YAML syntax error: found undefined alias" in output


def test_annotates_nested_duplicate_and_escapes_command_data(checkout, capsys, monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    checkout(".yamllint.yml", b"---\nextends: default\nrules:\n  new-lines: {type: dos}\n")
    checkout("docs/a, 50%.md", b'---\r\nnested:\r\n  "a%\\nb": 1\r\n  "a%\\nb": 2\r\n---')
    assert lint(capsys, 1).splitlines() == [
        '::error file=docs/a%2C 50%25.md,line=4,col=3,title=YAML front matter::'
        'duplication of key "a%25%0Ab" in mapping (key-duplicates)',
    ]
