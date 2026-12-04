#!/usr/bin/env python3
"""Check an Agent revision, package it, or validate a Compose release plan."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


REPO = Path(__file__).resolve().parents[1]
PLATFORM = "linux/amd64"
ARCHIVE = "image.tar"
MANIFEST = "release.json"
REVISION_LABEL = "org.opencontainers.image.revision"


def image_name(revision):
    return f"homeview-agent:{revision}"


def sha256(path):
    with path.open("rb") as stream:
        return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()


def export_source(ref, work):
    revision = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"],
        cwd=REPO, text=True,
    ).strip()
    source = work / "source"
    source.mkdir()
    source_tar = work / "source.tar"
    subprocess.run(
        ["git", "archive", "--format=tar", f"--output={source_tar}", revision],
        cwd=REPO, check=True,
    )
    subprocess.run(["tar", "-xf", source_tar, "-C", source], check=True)
    return revision, source


def check_source(source):
    for npm_args in (
        ("ci",),
        ("run", "check"),
        ("test",),
        ("run", "build"),
        ("--prefix", "web", "ci"),
        ("run", "check:web"),
        ("--prefix", "web", "test"),
        ("run", "build:web"),
    ):
        subprocess.run(["npm", *npm_args], cwd=source, check=True)


def archive_json(archive, member):
    entry = archive.getmember(member)
    if not entry.isfile() or entry.size > 1024 * 1024:
        raise ValueError(f"Invalid image metadata member: {member}")
    with archive.extractfile(entry) as stream:
        content = stream.read()
    return json.loads(content), content


def inspect_image(path, revision):
    with tarfile.open(path, "r:") as archive:
        manifest, _ = archive_json(archive, "manifest.json")
        if not isinstance(manifest, list) or len(manifest) != 1:
            raise ValueError("Expected one image in the Docker archive")
        entry = manifest[0]
        if entry["RepoTags"] != [image_name(revision)]:
            raise ValueError("Image archive tag does not match its source revision")
        config, raw_config = archive_json(archive, entry["Config"])
    if (config["os"], config["architecture"]) != ("linux", "amd64"):
        raise ValueError(f"Expected image platform {PLATFORM}")
    if config["config"]["Labels"][REVISION_LABEL] != revision:
        raise ValueError("Image archive label does not match its source revision")
    return "sha256:" + hashlib.sha256(raw_config).hexdigest()


def verify_bundle(bundle):
    release = json.loads((bundle / MANIFEST).read_text())
    revision = release["source_revision"]
    if release["schema"] != 1 or release["platform"] != PLATFORM:
        raise ValueError("Unsupported release schema or platform")
    if not re.fullmatch(r"[0-9a-f]{40}", revision) or release["image"] != image_name(revision):
        raise ValueError("Invalid source revision or image reference")
    archive = bundle / ARCHIVE
    if sha256(archive) != release["archive_sha256"]:
        raise ValueError("Image archive SHA-256 does not match release.json")
    if inspect_image(archive, revision) != release["image_id"]:
        raise ValueError("Image config digest does not match release.json")
    return {key: release[key] for key in (
        "schema", "source_revision", "platform", "image", "image_id", "archive_sha256",
    )}


def compose_file(directory, name):
    if not isinstance(name, str) or Path(name).name != name or name in {"", ".", ".."}:
        raise ValueError("Site profile filenames must be direct children of the Compose directory")
    path = directory / name
    if not path.is_file():
        raise ValueError(f"Missing deployment input: {name}")
    return path


def compose_command(profile, directory):
    if profile["schema"] != 1:
        raise ValueError("Unsupported site profile schema")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", profile["project"]):
        raise ValueError("Invalid Compose project name")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", profile["service"]):
        raise ValueError("Invalid Compose service name")
    if not re.fullmatch(r"[A-Z_][A-Z0-9_]*", profile["image_variable"]):
        raise ValueError("Invalid image variable name")
    files = profile["compose_files"]
    if not isinstance(files, list) or not files or len(files) != len(set(files)):
        raise ValueError("Specify an ordered list of distinct Compose files")
    for name in profile.get("required_files", []):
        compose_file(directory, name)
    command = [
        "docker", "compose", "--project-name", profile["project"],
        "--project-directory", str(directory),
        "--env-file", str(compose_file(directory, profile["env_file"])),
    ]
    for name in files:
        command.extend(("-f", str(compose_file(directory, name))))
    return command


def compose_config(command, env, *options):
    # Render only the requested selector. Compose can print interpolated values
    # in diagnostics, so leave the raw output out of plan errors.
    result = subprocess.run(
        [*command, "config", *options], env=env, text=True, capture_output=True,
    )
    if result.returncode:
        raise ValueError("Docker Compose rejected the staged configuration")
    return result.stdout.strip()


def plan_release(bundle, profile_path, directory, expected):
    profile = json.loads(profile_path.read_text())
    release = verify_bundle(bundle)
    command = compose_command(profile, directory)
    # Keep the CLI lookup environment and resolve site settings from the supplied
    # files, regardless of variables exported by the invoking shell.
    env = {
        name: os.environ[name]
        for name in ("PATH", "HOME", "DOCKER_CONFIG", "XDG_CONFIG_HOME", "LANG", "LC_ALL")
        if name in os.environ
    }
    current = compose_config(command, env, "--images", profile["service"])
    if current != expected:
        raise ValueError("Stale baseline: configured current image differs from --expect-current")
    env[profile["image_variable"]] = release["image"]
    compose_config(command, env, "--quiet")
    candidate = compose_config(command, env, "--images", profile["service"])
    if candidate != release["image"]:
        raise ValueError("Site image variable did not select the candidate archive")
    return {
        "operation": "plan",
        "project": profile["project"],
        "service": profile["service"],
        "compose_files": profile["compose_files"],
        "configured_current_image": current,
        "candidate": release,
    }


def package_source(revision, source, output):
    with tempfile.TemporaryDirectory(prefix=".release-", dir=output.parent) as temp:
        staged = Path(temp) / "bundle"
        staged.mkdir()
        archive = staged / ARCHIVE
        with archive.open("wb") as stream:
            subprocess.run([
                "docker", "buildx", "build", "--platform", PLATFORM,
                "--tag", image_name(revision), "--label", f"{REVISION_LABEL}={revision}",
                "--output", "type=docker,dest=-", str(source),
            ], stdout=stream, check=True)
        release = {
            "schema": 1,
            "source_revision": revision,
            "platform": PLATFORM,
            "image": image_name(revision),
            "archive_sha256": sha256(archive),
            "image_id": inspect_image(archive, revision),
        }
        (staged / MANIFEST).write_text(json.dumps(release, indent=2) + "\n")
        if output.exists() or output.is_symlink():
            raise ValueError("Release output already exists")
        staged.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check", help="Run checks for a committed revision")
    package = commands.add_parser("package", help="Check and export a Linux amd64 release")
    for command in (check, package):
        command.add_argument("--revision", required=True)
    package.add_argument("--output", type=Path, required=True,
                         help="New bundle directory under an existing parent")
    plan = commands.add_parser("plan", help="Validate a staged Compose deployment without applying")
    plan.add_argument("--bundle", type=Path, required=True)
    plan.add_argument("--profile", type=Path, required=True)
    plan.add_argument("--compose-dir", type=Path, required=True)
    plan.add_argument("--expect-current", required=True)
    args = parser.parse_args()

    try:
        if args.command == "plan":
            summary = plan_release(
                args.bundle, args.profile, args.compose_dir.resolve(), args.expect_current,
            )
            print(json.dumps(summary, indent=2))
            return 0
        if args.command == "package":
            if args.output.exists() or args.output.is_symlink():
                raise ValueError("Release output already exists")
            if not args.output.parent.is_dir():
                raise ValueError("Release output needs an existing parent directory")
        with tempfile.TemporaryDirectory(prefix="personal-agent-source-") as temp:
            revision, source = export_source(args.revision, Path(temp))
            print(f"Checking Personal Agent {revision}", flush=True)
            check_source(source)
            if args.command == "package":
                package_source(revision, source, args.output.absolute())
                print(f"Release exported to {args.output}")
        return 0
    except (OSError, ValueError, TypeError, KeyError, tarfile.TarError,
            subprocess.CalledProcessError) as error:
        print(f"release: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
