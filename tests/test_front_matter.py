"""Exercise the shared front matter command from a consumer checkout."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / ".github/scripts/lint_front_matter.py"


class FrontMatterTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)

    def write(self, name, content, *, tracked=True):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        if tracked:
            subprocess.run(["git", "-c", "core.autocrlf=false", "add", "--", name], cwd=self.root, check=True)

    def lint(self, *, actions=False):
        return subprocess.run(
            [sys.executable, "-I", SCRIPT], cwd=self.root, capture_output=True, text=True,
            env={**os.environ, "GITHUB_ACTIONS": "true" if actions else "false"},
        )

    def test_ignores_bodies_and_non_metadata(self):
        self.write("blog/index.html", b"---\r\ntitle: |\r\n  ---\r\n  Example\r\n---\r\ninvalid: [\r\n---")
        self.write("assets/style.scss", b"---\n---\nbody {}")
        self.write("feed.xml", b"---\n# comment\n...\ninvalid: [")
        self.write("docs/commands.md", b"---\n\n<details>\nA horizontal rule")
        self.write("docs/link.md", b"---\nSee https://example.org")
        self.write("README.md", b"Intro\n---\ninvalid: [\n---")
        self.write("_site/untracked.md", b"---\ninvalid: [\n---", tracked=False)
        self.write("workflow.yml", b"---\ninvalid: [\n---")
        result = self.lint()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_reports_all_invalid_files_and_original_positions(self):
        self.write("nested/_posts/a post.md", b"---\ntitle: one\ntitle: two\n---")
        self.write("gh-pages-template/page.html", b"---\ntags: [unfinished\n---")
        self.write("example/site.liquid", b"---\n- item\n---")
        self.write("missing.md", b"---\ntitle: example")
        self.write("encoding.md", b"---\ntitle: \xff\n---")
        self.write("control.md", b"---\ntitle: \x00\n---")
        self.write("alias.md", b"---\ntitle: *undefined\n---")
        result = self.lint()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("nested/_posts/a post.md:3:1: duplication of key", result.stdout)
        self.assertIn("gh-pages-template/page.html:3:1: YAML syntax error", result.stdout)
        self.assertIn("example/site.liquid:2:1: Front matter must be a YAML mapping", result.stdout)
        self.assertIn("missing.md:1:1: Missing closing front matter delimiter", result.stdout)
        self.assertIn("encoding.md:2:8: invalid start byte", result.stdout)
        self.assertIn("control.md:2:8: special characters", result.stdout)
        self.assertIn("alias.md:2:8: YAML syntax error: found undefined alias", result.stdout)

    def test_annotates_nested_duplicate_and_escapes_command_data(self):
        self.write("docs/a, 50%.md", b'---\r\nnested:\r\n  "a%\\nb": 1\r\n  "a%\\nb": 2\r\n---')
        result = self.lint(actions=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            '::error file=docs/a%2C 50%25.md,line=4,col=3,title=YAML front matter::'
            'duplication of key "a%25%0Ab" in mapping (key-duplicates)',
        ])
