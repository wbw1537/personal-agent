#!/usr/bin/env python3
"""Build, verify and operate a single-host Personal Agent release."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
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
        ("exec", "--offline", "--", "tsx", "--test", "--test-concurrency=1", "tests/*.test.ts"),
        ("run", "build"),
        ("run", "build:fixture"),
        ("--prefix", "web", "ci"),
        ("run", "check:web"),
        ("--prefix", "web", "test"),
        ("run", "build:web"),
    ):
        subprocess.run(["npm", *npm_args], cwd=source, check=True)
    subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests",
                    "-p", "test_*.py"], cwd=source, check=True)
    python = os.environ.get("KNOWLEDGE_PYTHON", sys.executable)
    subprocess.run([python, "-m", "pytest", "-q"], cwd=source / "services/knowledge", check=True)



def archive_json(archive, member):
    entry = archive.getmember(member)
    if not entry.isfile() or entry.size > 1024 * 1024:
        raise ValueError(f"Invalid image metadata member: {member}")
    with archive.extractfile(entry) as stream:
        content = stream.read()
    return json.loads(content), content


def inspect_image(path, revision, tag=None):
    with tarfile.open(path, "r:") as archive:
        manifest, _ = archive_json(archive, "manifest.json")
        if not isinstance(manifest, list) or len(manifest) != 1:
            raise ValueError("Expected one image in the Docker archive")
        entry = manifest[0]
        if entry["RepoTags"] != [tag or image_name(revision)]:
            raise ValueError("Image archive tag does not match its source revision")
        config, raw_config = archive_json(archive, entry["Config"])
    if (config["os"], config["architecture"]) != ("linux", "amd64"):
        raise ValueError(f"Expected image platform {PLATFORM}")
    if config["config"]["Labels"][REVISION_LABEL] != revision:
        raise ValueError("Image archive label does not match its source revision")
    return "sha256:" + hashlib.sha256(raw_config).hexdigest()


def manifest_id(path, image_id):
    # The containerd image store reports the distribution manifest digest,
    # whereas classic Docker reports the digest of its configuration blob.
    with tarfile.open(path, "r:") as archive:
        if "index.json" not in archive.getnames():
            return image_id
        index, _ = archive_json(archive, "index.json")
        descriptors = index["manifests"]
        if len(descriptors) != 1:
            raise ValueError("Expected one distribution manifest")
        digest = descriptors[0]["digest"]
        if not re.fullmatch("sha256:[0-9a-f]{64}", digest):
            raise ValueError("Invalid manifest digest")
        body, raw = archive_json(archive, "blobs/sha256/" + digest[7:])
        if "sha256:" + hashlib.sha256(raw).hexdigest() != digest or body["config"]["digest"] != image_id:
            raise ValueError("Distribution manifest does not reference the verified image")
        return digest


def verify_bundle(bundle):
    release = json.loads((bundle / MANIFEST).read_text())
    revision = release["source_revision"]
    if release["schema"] == 2:
        return verify_runtime(bundle, release)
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
    if release["schema"] == 2:
        release = release["images"]["personal-agent"]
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


# Service name, Compose selector, repository and independent build context.
SERVICES = {
    "personal-agent": ("HOMEVIEW_AGENT_IMAGE", "homeview-agent", "."),
    "agent-sandbox": ("HOMEVIEW_SANDBOX_IMAGE", "homeview-agent-sandbox", "sandbox/agent-sandbox"),
    "egress-proxy": ("HOMEVIEW_EGRESS_PROXY_IMAGE", "homeview-egress-proxy", "sandbox/egress-proxy"),
    "knowledge-service": ("KNOWLEDGE_SERVICE_IMAGE", "knowledge-service", "services/knowledge"),
}
ASSETS = ("compose.yaml", "docs/runtime-release.md", "deploy/site.env.example", "deploy/models.example.json",
          "deploy/networks.example.json", "scripts/release.py", "scripts/runtime_deploy.py",
          "scripts/runtime_snapshot.py", "scripts/chatgpt.mjs")


def selectors(images):
    return "".join(f"{key}={images[name]['image']}\n" for name, (key, _, _) in SERVICES.items())


def verify_runtime(bundle, release):
    if (release["platform"] != PLATFORM or not re.fullmatch(r"[a-f0-9]{40}", release["source_revision"])
            or release["images"].keys() != SERVICES.keys()
            or set(release["files"]) != {*ASSETS, "release.env"}):
        raise ValueError("Invalid runtime release")
    for path, digest in release["files"].items():
        if sha256(bundle / path) != digest:
            raise ValueError(f"Release file SHA-256 mismatch: {path}")
    for name, (_, repo, _) in SERVICES.items():
        item = release["images"][name]
        revision = item["revision"]
        if not re.fullmatch(r"[a-f0-9]{40}", revision) or item["image"] != f"{repo}:{revision}":
            raise ValueError(f"Invalid image reference for {name}")
        archive = bundle / f"{name}.tar"
        if sha256(archive) != item["archive_sha256"]:
            raise ValueError(f"Archive SHA-256 mismatch for {name}")
        if inspect_image(archive, revision, item["image"]) != item["image_id"]:
            raise ValueError(f"Image digest mismatch for {name}")
        if manifest_id(archive, item["image_id"]) != item.get("manifest_id", item["image_id"]):
            raise ValueError(f"Manifest digest mismatch for {name}")
    if (bundle / "release.env").read_text() != selectors(release["images"]):
        raise ValueError("Compose image selectors do not match manifest")
    return release


def package_source(revision, source, output, reuse=None):
    prior = verify_bundle(reuse) if reuse else None
    if prior and prior["schema"] != 2:
        raise ValueError("Image reuse requires a complete runtime bundle")
    with tempfile.TemporaryDirectory(prefix=".release-", dir=output.parent) as temp:
        staged = Path(temp) / "bundle"
        for path in ASSETS:
            (staged / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / path, staged / path)
        images = {}
        for name, (_, repo, context) in SERVICES.items():
            # A change in one component leaves unrelated selectors stable.
            paths = [context] if context != "." else [
                "Dockerfile", ".dockerignore", "scripts/prepare-a2ui.mjs", "src", "web",
                "packages/a2ui-kit", "package.json", "package-lock.json", "tsconfig.json"]
            component = subprocess.check_output(
                ["git", "log", "-1", "--format=%H", revision, "--", *paths], cwd=REPO, text=True,
            ).strip()
            tag = f"{repo}:{component}"
            archive = staged / f"{name}.tar"
            if prior and prior["images"][name]["revision"] == component:
                images[name] = prior["images"][name]
                shutil.copyfile(reuse / archive.name, archive)
                continue
            with archive.open("wb") as stream:
                subprocess.run([
                    "docker", "buildx", "build", "--platform", PLATFORM,
                    "--tag", tag, "--label", f"{REVISION_LABEL}={component}",
                    "--output", "type=docker,dest=-", str(source / context),
                ], stdout=stream, check=True)
            images[name] = dict(revision=component, image=tag, archive_sha256=sha256(archive),
                                image_id=inspect_image(archive, component, tag))
            images[name]["manifest_id"] = manifest_id(archive, images[name]["image_id"])
        (staged / "release.env").write_text(selectors(images))
        release = dict(schema=2, source_revision=revision, platform=PLATFORM, images=images,
                       files={name: sha256(staged / name) for name in (*ASSETS, "release.env")})
        (staged / MANIFEST).write_text(json.dumps(release, indent=2) + "\n")
        verify_bundle(staged)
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
    package.add_argument("--reuse", type=Path, help="Reuse verified unchanged images from a previous bundle")
    package.add_argument("--output", type=Path, required=True,
                         help="New bundle directory under an existing parent")
    import runtime_deploy
    runtime_deploy.add_commands(commands)
    plan = commands.add_parser("plan", help="Validate a staged Compose deployment without applying")
    plan.add_argument("--bundle", type=Path, required=True)
    plan.add_argument("--profile", type=Path)
    plan.add_argument("--site", type=Path)
    plan.add_argument("--compose-dir", type=Path)
    plan.add_argument("--expect-current")
    args = parser.parse_args()

    try:
        if args.command not in ("check", "package") and not getattr(args, "profile", None):
            if args.command != "snapshot-legacy" and not args.site:
                parser.error("--site is required for runtime operations")
            print(json.dumps(runtime_deploy.operate(args, verify_bundle), indent=2))
            return 0
        if args.command == "plan":
            if not (args.compose_dir and args.expect_current):
                parser.error("legacy plan requires --compose-dir and --expect-current")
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
                package_source(revision, source, args.output.absolute(), args.reuse)
                print(f"Release exported to {args.output}")
        return 0
    except (OSError, ValueError, TypeError, KeyError, RuntimeError, tarfile.TarError,
            subprocess.CalledProcessError) as error:
        print(f"release: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
