"""Exercise the shared Docker job's Bake outputs and image scans."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile

import pytest
import yaml


WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/__call-docker.yml"
STEPS = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]["docker_bake"]["steps"]


@pytest.mark.parametrize("publish", [False, True])
@pytest.mark.parametrize("artifacts", [False, True])
def test_bake_outputs(tmp_path, publish, artifacts):
    """Only release jobs may push, and exporting application files must not replace the image."""
    output = tmp_path / "outputs"
    step = next(step for step in STEPS if step.get("id") == "prepare")
    env = {
        **os.environ,
        "GITHUB_OUTPUT": str(output),
        "RUNNER_TEMP": str(tmp_path),
        "GITHUB_EVENT_NAME": "pull_request" if not publish else "push",
        "GITHUB_SHA": "a" * 40,
        "BASE_TAG": "lizardbyte/demo",
        "TARGET": "app",
        "PLATFORM": "linux/arm64/v8",
        "PLATFORM_PAIR": "linux-arm64-v8",
        "PUBLISH_RELEASE": str(publish).lower(),
        "EXPORT_ARTIFACTS": str(artifacts).lower(),
    }
    subprocess.run(["bash", "-c", step["run"]], env=env, check=True)
    lines = output.read_text(encoding="utf-8").splitlines()
    assert "app.platform=linux/arm64/v8" in lines
    if publish:
        expected = ['app.output=type=image,"name=lizardbyte/demo,ghcr.io/lizardbyte/demo",'
                    'push-by-digest=true,name-canonical=true,push=true']
    else:
        expected = [f"app.output=type=docker,dest={tmp_path}/image.tar"]
    if artifacts:
        expected.append("app.output+=type=local,dest=image")
    assert [line for line in lines if ".output" in line] == expected


@pytest.mark.parametrize("digest", ["sha256:" + "a" * 64, "invalid", None])
def test_release_scan_digest(tmp_path, digest):
    """The scan and the manifest job must use the same validated digest for the selected target."""
    output = tmp_path / "outputs"
    step = next(step for step in STEPS if step.get("id") == "digest")
    metadata = {"other": {"containerimage.digest": "sha256:" + "b" * 64}}
    if digest is not None:
        metadata["app"] = {"containerimage.digest": digest}
    env = {**os.environ, "BUILD_METADATA": json.dumps(metadata), "GITHUB_OUTPUT": str(output), "TARGET": "app"}
    result = subprocess.run(["bash", "-c", step["run"]], cwd=tmp_path, env=env, check=False)
    if digest in (None, "invalid"):
        assert result.returncode != 0
        assert not output.exists()
        assert not (tmp_path / "digests").exists()
    else:
        assert result.returncode == 0
        assert output.read_text(encoding="utf-8").strip() == f"digest={digest}"
        assert (tmp_path / "digests" / digest.removeprefix("sha256:")).is_file()


@pytest.mark.parametrize("runner, dive_arch, dockle_arch", [("X64", "amd64", "64bit"), ("ARM64", "arm64", "ARM64")])
@pytest.mark.parametrize("corrupt", [None, "dive", "dockle"])
def test_install_image_scanners(tmp_path, runner, dive_arch, dockle_arch, corrupt):
    """Check each scanner's archive against its own release checksum before extraction."""
    step = next(step for step in STEPS if step.get("name") == "Install image scanners")
    release = tmp_path / "release"
    scanners = [
        ("wagoodman", "dive", f"linux_{dive_arch}"),
        ("goodwithtech", "dockle", f"Linux-{dockle_arch}"),
    ]
    for owner, name, platform in scanners:
        assets = release / owner / name
        assets.mkdir(parents=True)
        binary = assets / name
        binary.write_bytes(name.encode())
        archive = assets / f"{name}_1.2.3_{platform}.tar.gz"
        with tarfile.open(archive, "w:gz") as package:
            package.add(binary, arcname=name)
        checksum = "0" * 64 if corrupt == name else hashlib.sha256(archive.read_bytes()).hexdigest()
        (assets / f"{name}_1.2.3_checksums.txt").write_text(
            f"{'a' * 64}  another_platform.tar.gz\n{checksum}  {archive.name}\n", encoding="utf-8"
        )

    # Substitute only the network call. An explicit tag or unexpected asset pattern must fail.
    download = """
    gh() {
      [[ "$1 $2 $3" == "release download --repo" ]] || return 1
      local assets="$RELEASE/$4"
      shift 4
      while (( $# )); do
        [[ "$1" == "--pattern" ]] || return 1
        cp "$assets"/$2 . || return 1
        shift 2
      done
    }
    """
    env = {**os.environ, "RELEASE": str(release), "RUNNER_ARCH": runner, "RUNNER_TEMP": str(tmp_path)}
    result = subprocess.run(["bash", "-eo", "pipefail", "-c", download + step["run"]],
                            cwd=tmp_path, env=env, check=False)
    if corrupt:
        assert result.returncode != 0
        assert not (tmp_path / corrupt).exists()
    else:
        assert result.returncode == 0
        for _, name, _ in scanners:
            assert (tmp_path / name).read_bytes() == name.encode()


@pytest.mark.parametrize("publish", [False, True])
@pytest.mark.parametrize("fatal", [0, 1])
@pytest.mark.parametrize("ignore_file", [False, True])
def test_scan_image_with_dive_and_dockle(tmp_path, publish, fatal, ignore_file):
    """Dockle reads the caller policy and remaining fatal findings still fail after both reports."""
    step = next(step for step in STEPS if step.get("name") == "Scan image with Dive and Dockle")
    workspace = tmp_path / "consumer checkout"
    workspace.mkdir()
    if ignore_file:
        (workspace / ".dockleignore").write_text("DKL-DI-0005\n", encoding="utf-8", newline="\n")
    dive = {"layer": [{}], "image": {"sizeBytes": 1048576, "efficiencyScore": 0.5, "inefficientBytes": 524288}}
    dockle = {
        "summary": {"fatal": fatal, "warn": 1, "info": 1, "pass": 1},
        "details": [
            {"level": "WARN", "code": "CIS-DI-0006", "title": "Add a health check"},
            {"level": "INFO", "code": "CIS-DI-0008", "title": "Review setuid files"},
            {"level": "PASS", "code": "DKL-DI-0001", "title": "Avoid sudo"},
        ],
    }
    if fatal:
        dockle["details"].append({
            "level": "FATAL", "code": "CIS-DI-0010", "title": "Do not store secret files",
            "alerts": ["sensitive-file-name"],
        })
    commands = [
        ("dive", "--source docker-archive --json dive.json image.tar", dive, tmp_path),
        ("dockle", f'--input {tmp_path}/image.tar --format json --output {tmp_path}/dockle.json --exit-code 0',
         dockle, workspace),
    ]
    for scanner, args, report, directory in commands:
        binary = tmp_path / scanner
        policy_check = ""
        if scanner == "dockle" and ignore_file:
            policy_check = "[[ $(cat .dockleignore) == 'DKL-DI-0005' ]] || exit 2\n"
        binary.write_text(
            f"#!/usr/bin/env bash\n{policy_check}"
            f"[[ \"$PWD\" == '{directory}' ]] || exit 2\n"
            f"[[ \"$*\" == '{args}' ]] || exit 2\n"
            "[[ $(cat \"$RUNNER_TEMP/image.tar\") == 'shared archive' ]] || exit 2\n"
            f"cat > \"$RUNNER_TEMP/{scanner}.json\" <<'EOF'\n{json.dumps(report)}\nEOF\n",
            encoding="utf-8", newline="\n",
        )
        binary.chmod(0o755)

    if not publish:
        (tmp_path / "image.tar").write_bytes(b"shared archive")
    docker = """
    docker() {
      [[ -n "$DIGEST" ]] || return 1
      case "$*" in
        "pull --platform $PLATFORM ghcr.io/$BASE_TAG@$DIGEST") ;;
        "image inspect --format {{.Id}} ghcr.io/$BASE_TAG@$DIGEST") echo 'sha256:image-id' ;;
        'image save --output image.tar sha256:image-id') printf 'shared archive' > image.tar ;;
        *) return 1 ;;
      esac
    }
    """
    env = {
        **os.environ,
        "GITHUB_WORKSPACE": str(workspace),
        "RUNNER_TEMP": str(tmp_path),
        "GITHUB_STEP_SUMMARY": str(tmp_path / "summary"),
        "BASE_TAG": "lizardbyte/demo",
        "DIGEST": "sha256:" + "a" * 64 if publish else "",
        "PLATFORM": "linux/arm64/v8",
        "VARIANT": "default",
    }
    result = subprocess.run(["bash", "-eo", "pipefail", "-c", docker + step["run"]],
                            cwd=tmp_path, env=env, check=False)

    assert result.returncode == fatal
    summary = (tmp_path / "summary").read_text(encoding="utf-8")
    assert "### Dive image analysis for default (linux/arm64/v8)" in summary
    assert "- Efficiency: 50%" in summary
    assert "### Dockle image lint for default (linux/arm64/v8)" in summary
    assert f"- Fatal: {fatal} | Warnings: 1 | Informational: 1" in summary
    assert ("**FATAL** `CIS-DI-0010` Do not store secret files" in summary) == bool(fatal)
    assert "**WARN** `CIS-DI-0006` Add a health check" in summary
    assert "**INFO** `CIS-DI-0008` Review setuid files" in summary
    assert "DKL-DI-0001" not in summary
    assert "sensitive-file-name" not in summary
    assert set(tmp_path.iterdir()) == {tmp_path / "summary", workspace}
    assert {path.name for path in workspace.iterdir()} == ({".dockleignore"} if ignore_file else set())
