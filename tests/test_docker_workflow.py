"""Exercise the shared Docker job's Bake outputs for one platform at a time."""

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


@pytest.mark.parametrize("runner, arch", [("X64", "amd64"), ("ARM64", "arm64")])
@pytest.mark.parametrize("corrupt", [False, True])
def test_install_dive(tmp_path, runner, arch, corrupt):
    """Install the matching archive from the latest release only after checking its digest."""
    step = next(step for step in STEPS if step.get("name") == "Install Dive")
    release = tmp_path / "release"
    release.mkdir()
    binary = release / "dive"
    binary.write_bytes(b"test binary")
    archive = release / f"dive_1.2.3_linux_{arch}.tar.gz"
    with tarfile.open(archive, "w:gz") as package:
        package.add(binary, arcname="dive")
    checksum = "0" * 64 if corrupt else hashlib.sha256(archive.read_bytes()).hexdigest()
    (release / "dive_1.2.3_checksums.txt").write_text(
        f"{'a' * 64}  another_platform.tar.gz\n{checksum}  {archive.name}\n", encoding="utf-8"
    )
    # Substitute only the network call. An explicit tag or an unexpected asset pattern must fail.
    download = """
    set -e -o pipefail
    gh() {
      [[ "$1 $2 $3 $4" == "release download --repo wagoodman/dive" ]] || return 1
      shift 4
      while (( $# )); do
        [[ "$1" == "--pattern" ]] || return 1
        cp "$RELEASE"/$2 .
        shift 2
      done
    }
    """
    env = {**os.environ, "RELEASE": str(release), "RUNNER_ARCH": runner, "RUNNER_TEMP": str(tmp_path)}
    result = subprocess.run(["bash", "-c", download + step["run"]], cwd=tmp_path, env=env, check=False)
    installed = tmp_path / "dive"
    if corrupt:
        assert result.returncode != 0
        assert not installed.exists()
    else:
        assert result.returncode == 0
        assert installed.read_bytes() == binary.read_bytes()
