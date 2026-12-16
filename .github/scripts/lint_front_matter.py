"""Check leading YAML metadata in tracked site sources without rendering their bodies."""

import os
from pathlib import Path
import subprocess

import yaml
from yamllint import linter
from yamllint.config import YamlLintConfig

EXTENSIONS = {
    ".md", ".markdown", ".mdx", ".mkd", ".mkdn", ".html", ".htm", ".liquid",
    ".xml", ".svg", ".scss", ".sass", ".css", ".js", ".json", ".txt",
}


def check_header(header, config, filename):
    """Yield one-based positions and messages, retaining the opening delimiter for line numbers."""
    # Compose nodes only. Empty and comment-only blocks are valid Jekyll headers.
    try:
        node = yaml.compose(header, Loader=yaml.BaseLoader)
    except yaml.reader.ReaderError as error:
        # The reader reports a character offset for control characters and a byte offset for invalid UTF-8.
        if error.encoding == "unicode":
            prefix = header.decode("utf-8", errors="replace")[:error.position]
        else:
            prefix = header[:error.position].decode("utf-8")
        yield prefix.count("\n") + 1, len(prefix.rsplit("\n", 1)[-1]) + 1, error.reason
        return
    except yaml.MarkedYAMLError as error:
        mark = error.problem_mark
        yield mark.line + 1, mark.column + 1, f"YAML syntax error: {error.problem}"
        return
    empty = isinstance(node, yaml.ScalarNode) and not node.value and node.style is None
    if not empty and not isinstance(node, yaml.MappingNode):
        yield node.start_mark.line + 1, node.start_mark.column + 1, "Front matter must be a YAML mapping"
        return
    for problem in linter.run(header, config, filepath=filename):
        yield problem.line, problem.column, problem.message, problem.level


def check_file(path, config):
    """Stop at the first unindented closing delimiter and ignore standalone Markdown rules."""
    with path.open("rb") as source:
        header = bytearray(source.readline(256))
        if header.rstrip() != b"---":
            return
        first = b""
        for line in source:
            if line.rstrip() in (b"---", b"..."):
                yield from check_header(bytes(header), config, path.as_posix())
                return
            if not first and line.strip() and not line.lstrip().startswith(b"#"):
                first = line.strip()
            header.extend(line)

    # Markdown documents can start with a horizontal rule followed by ordinary content.
    if b": " in first or first.endswith(b":") or first.startswith((b"{", b"[")):
        yield 1, 1, "Missing closing front matter delimiter"


def escape(value):
    """Escape workflow command data before printing text from the checkout."""
    return value.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def report(filename, line, column, message, level="error"):
    """Annotate the original file in Actions and print a clickable location locally."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        name = escape(filename).replace(":", "%3A").replace(",", "%2C")
        print(f"::{level} file={name},line={line},col={column},title=YAML front matter::{escape(message)}")
    else:
        print(f"{filename}:{line}:{column}: {message}")


def main():
    """Check tracked sources and report all failures before returning a nonzero exit status."""
    config = YamlLintConfig(file=".yamllint.yml")
    failed = False
    for raw in subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0"):
        name = os.fsdecode(raw)
        path = Path(name)
        if path.suffix.lower() not in EXTENSIONS or config.is_file_ignored(name):
            continue
        if path.is_symlink() or not path.is_file():
            continue
        for problem in check_file(path, config):
            report(name, *problem)
            # Match yamllint --strict, which also fails on warnings.
            failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
