"""Local Docker Compose operations. Site inputs and release bundles must be trusted."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import time

import runtime_snapshot

MOUNTS = {
    "agent": ("personal-agent", "/var/lib/homeview-agent"),
    "workspace": ("agent-sandbox", "/workspace"),
    "knowledge": ("knowledge-service", "/var/lib/knowledge-service"),
}
WRITERS = [service for service, _ in MOUNTS.values()]
SQLITE_CHECK = """
import sqlite3, sys
with sqlite3.connect('file:/check/data.sqlite3?mode=rw', uri=True) as db:
    db.execute('PRAGMA trusted_schema = OFF')
    if db.execute('PRAGMA trusted_schema').fetchone() != (0,):
        sys.exit(1)
    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
        sys.exit(1)
"""
PROBE = """
import {readFileSync} from 'node:fs';
const token = name => 'Bearer ' + readFileSync('/run/agent-secrets/homeview-' + name + '-token','utf8').trim();
const post = (url, name, body) => fetch(url, {method:'POST', signal:AbortSignal.timeout(10000),
  headers:{Authorization:token(name), 'Content-Type':'application/json', Accept:'application/json, text/event-stream'},
  body:JSON.stringify(body)});
"""
PAUSE = PROBE + """
const r = await post('http://127.0.0.1:4180/internal/v1/quiesce', 'agent', {});
if (!r.ok) process.exit(1);
"""
SMOKE = PROBE + """
const notes = await post(process.env.HOMEVIEW_SANDBOX_URL + '/v1/memory', 'sandbox',
  {op:'search',query:'__personal_agent_release_probe__'});
if (!notes.ok || !Array.isArray((await notes.json()).hits)) process.exit(1);
const graph = await post(process.env.HOMEVIEW_MCP_KNOWLEDGE_URL, 'mcp-knowledge', {
  jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-03-26', capabilities:{},
  clientInfo:{name:'release-check',version:'1'}}});
if (!graph.ok || !(await graph.text()).includes('serverInfo')) process.exit(1);
const session = graph.headers.get('mcp-session-id');
if (session) await fetch(process.env.HOMEVIEW_MCP_KNOWLEDGE_URL, {method:'DELETE',
  signal:AbortSignal.timeout(5000), headers:{Authorization:token('mcp-knowledge'), 'mcp-session-id':session}});
"""


def add_commands(commands):
    legacy = commands.add_parser("snapshot-legacy", help="Export stopped, nested Debian data to a new snapshot")
    for flag in ("agent", "knowledge", "output"):
        legacy.add_argument("--" + flag, type=Path, required=True)
    for name in ("init", "apply", "backup", "restore", "rollback"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--site", type=Path, required=True)
        if name == "init":
            cmd.add_argument("--project", default="homeview-agent")
        if name == "apply":
            cmd.add_argument("--bundle", type=Path, required=True)
            cmd.add_argument("--snapshot", type=Path, help="Restore all data before a first start")
        if name in ("apply", "rollback"):
            cmd.add_argument("--expect-current", required=True, help="Installed revision, or 'none' for first install")
        if name == "restore":
            cmd.add_argument("--snapshot", type=Path, required=True)
            cmd.add_argument("--only", choices=sorted(MOUNTS))


def initialize(site, project):
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", project):
        raise ValueError("Invalid project name")
    if os.geteuid() != 0:
        raise ValueError("Run init as root to provision isolated service ownership")
    site.mkdir(mode=0o700)
    for name in ("data", "secrets", "browser", "releases", "snapshots"):
        (site / name).mkdir(mode=0o700)
    (site / "project").write_text(project + "\n")
    examples = Path(__file__).resolve().parents[1] / "deploy"
    shutil.copyfile(examples / "site.env.example", site / "site.env")
    shutil.copyfile(examples / "models.example.json", site / "models.json")
    (site / "models.json").chmod(0o644)
    for name, uid in (("agent", 10001), ("workspace", 10003), ("knowledge", 10006)):
        for directory in (site / "data" / name, site / "secrets" / ("sandbox" if name == "workspace" else name)):
            directory.mkdir(mode=0o700)
            os.chown(directory, uid, uid)
    for token, peer in (("agent", None), ("sandbox", "sandbox/sandbox-exec-token"),
                        ("mcp-knowledge", "knowledge/http-bearer.token")):
        value = secrets.token_hex(32) + "\n"
        for name in [f"agent/homeview-{token}-token"] + ([peer] if peer else []):
            path = site / "secrets" / name
            path.write_text(value)
            path.chmod(0o400)
            uid = path.parent.stat().st_uid
            os.chown(path, uid, uid)
    return {"site": str(site), "project": project}


def docker(*args):
    # Never inherit image, network or project selectors from the calling shell.
    env = {k: os.environ[k] for k in ("PATH", "HOME", "DOCKER_CONFIG", "LANG") if k in os.environ}
    result = subprocess.run(["docker", *args], env=env, capture_output=True, text=True)
    if result.returncode:
        # Docker diagnostics can contain interpolated credentials.
        raise RuntimeError(f"Docker {args[0]} failed. Check local daemon, configuration and service logs.")
    return result.stdout.strip()


def render(site, bundle, directory):
    # Optional site wiring changes only the internal service network lists.
    # Preserve environment expressions. Never persist interpolated secrets.
    source = (bundle / "compose.yaml").read_text()
    if (site / "networks.json").exists():
        try:
            import yaml
        except ModuleNotFoundError as err:
            raise ValueError("Install PyYAML for optional external network attachments") from err
        doc = yaml.safe_load(source)
        attachments = json.loads((site / "networks.json").read_text())
        for service, networks in attachments.items():
            if service not in ("personal-agent", "agent-sandbox") or not isinstance(networks, list):
                raise ValueError("Invalid external network attachment")
            for name in networks:
                if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", name):
                    raise ValueError("Invalid external network name")
                key = "site-" + name
                doc["networks"][key] = {"external": True, "name": name}
                doc["services"][service]["networks"].append(key)
        source = yaml.safe_dump(doc, sort_keys=False)
    (directory / "compose.yaml").write_text(source)
    for name in ("release.env", "release.json"):
        shutil.copyfile(bundle / name, directory / name)
    shutil.copyfile(site / "site.env", directory / "site.env")


def check_offline(roots):
    # Account for the previous standalone Knowledge project, or another
    # Compose project still writing through a parent or child bind mount.
    ids = docker("ps", "-q").split()
    if ids:
        mounts = docker("inspect", "--format", "{{json .Mounts}}", *ids)
        for line in mounts.splitlines():
            for mount in json.loads(line):
                if mount.get("Type") != "bind" or not mount["RW"]:
                    continue
                src = Path(mount["Source"]).resolve()
                if any(root.is_relative_to(src) or src.is_relative_to(root) for root in roots.values()):
                    raise ValueError("A running container still has writable access to runtime data")


class Stack:
    def __init__(self, site, directory):
        self.project = (site / "project").read_text().strip()
        self.directory = directory
        manifest = json.loads((directory / "release.json").read_text())
        self.revision = manifest["source_revision"]
        self.images = manifest["images"]
        self.command = ("compose", "--project-name", self.project, "--project-directory", str(site),
                        "--env-file", str(directory / "site.env"), "--env-file", str(directory / "release.env"),
                        "-f", str(directory / "compose.yaml"))
        config = json.loads(docker(*self.command, "config", "--format", "json"))
        services = config["services"]
        if {s: v["image"] for s, v in services.items()} != {s: v["image"] for s, v in self.images.items()}:
            raise ValueError("Rendered images differ from the release manifest")
        self.roots = {}
        for name, (service, target) in MOUNTS.items():
            paths = [Path(m["source"]) for m in services[service]["volumes"]
                     if m["target"] == target and m["type"] == "bind" and not m.get("read_only")]
            if len(paths) != 1 or not paths[0].is_dir():
                raise ValueError(f"Missing storage for {service}")
            self.roots[name] = paths[0]
        runtime_snapshot._paths(self.roots, site / "snapshots" / "preflight", False)
        self.fingerprint = hashlib.sha256(json.dumps([config, manifest], sort_keys=True).encode()).hexdigest()

    def inspect(self):
        names = docker("ps", "-aq", "--filter", f"label=com.docker.compose.project={self.project}").split()
        if not names:
            return {}
        live = {}
        for obj in json.loads(docker("inspect", *names)):
            service = obj["Config"]["Labels"]["com.docker.compose.service"]
            if service in live or not obj["State"]["Running"]:
                raise ValueError("Unexpected stopped or duplicate container")
            live[service] = obj["Image"]
            for name, (owner, target) in MOUNTS.items():
                if service == owner and not any(m["Destination"] == target and m["Source"] == str(self.roots[name])
                                                and m["RW"] for m in obj["Mounts"]):
                    raise ValueError("Live data mount differs from site configuration")
        return live

    def check_live(self):
        live = self.inspect()
        if live.keys() != self.images.keys() or any(
            live[name] not in (entry["image_id"], entry.get("manifest_id", entry["image_id"]))
            for name, entry in self.images.items()
        ):
            raise ValueError("Live project differs from the installed release")

    def check_images(self, bundle=None):
        for service, entry in self.images.items():
            tag = entry["image"]
            found = docker("image", "ls", "--no-trunc", "--quiet", tag)
            if not found and bundle:
                docker("load", "--input", str(bundle / f"{service}.tar"))
                found = docker("image", "inspect", "-f", "{{.Id}}", tag)
            if found not in (entry["image_id"], entry.get("manifest_id", entry["image_id"])):
                raise ValueError(f"Missing or conflicting immutable image for {service}")

    def probe(self, script):
        docker(*self.command, "exec", "-T", "personal-agent", "node", "--input-type=module", "-e", script)

    def check_json_database(self, copy):
        # Use the verified Python image offline. Only the disposable SQLite
        # copy and its journal are writable, never a service data root.
        entry = self.images["knowledge-service"]
        image = docker("image", "inspect", "-f", "{{.Id}}", entry["image"])
        if image not in (entry["image_id"], entry.get("manifest_id")):
            raise ValueError("Unexpected SQLite verifier image")
        if not copy.is_absolute() or ":" in str(copy) or copy.name != "data.sqlite3":
            raise ValueError("Invalid SQLite check path")
        docker("run", "--rm", "--pull", "never", "--network", "none", "--read-only",
               "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
               "--user", f"{os.geteuid()}:{os.getegid()}", "--volume", f"{copy.parent}:/check:rw",
               "--entrypoint", "python3", image, "-I", "-B", "-c", SQLITE_CHECK)

    def pause(self):
        try:
            self.probe(PAUSE)
        except RuntimeError as err:
            raise ValueError("Agent busy or maintenance lock unavailable. No services stopped.") from err

    def stop(self):
        docker(*self.command, "stop", *WRITERS)

    def up(self):
        docker(*self.command, "up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120")
        self.check_live()
        self.probe(SMOKE)


def activate(site, stack, previous):
    state = {"current": stack.directory.name, "hash": stack.fingerprint,
             "previous": previous.directory.name if previous else None,
             "previous_hash": previous.fingerprint if previous else None}
    temp = site / ".installed.tmp"
    temp.write_text(json.dumps(state) + "\n")
    temp.replace(site / "installed.json")


def installed(site, state, previous=False):
    key, digest = ("previous", "previous_hash") if previous else ("current", "hash")
    if not state.get(key):
        raise ValueError("No matching installed release")
    directory = site / "releases" / state[key]
    stack = Stack(site, directory)
    if stack.fingerprint != state[digest]:
        raise ValueError("Installed deployment inputs have changed")
    return stack


def switch(site, current, target, action, snapshot=None, only=None):
    if current:
        current.pause()
    safety = site / "snapshots" / f"{time.time_ns()}-{current.revision if current else 'initial'}"
    starting = False
    try:
        if current:
            current.stop()
        check_offline(target.roots)
        runtime_snapshot.backup(target.roots, safety, retry_json=(current or target).check_json_database)
        if snapshot is not None:
            roots = {only: target.roots[only]} if only else target.roots
            runtime_snapshot.restore(roots, snapshot, retry_json=target.check_json_database)
        starting = True
        target.up()
        if action in ("apply", "rollback"):
            activate(site, target, current)
    except BaseException:
        # Preserve state written after start. Never silently rewind messages or OAuth credentials.
        if current:
            current.up()
        elif action == "apply" and starting:
            docker(*target.command, "down")  # First install had no previous containers or named volumes.
        raise
    return {"revision": target.revision, "snapshot": str(safety)}


def operate(args, verify):
    action = args.command
    if action == "snapshot-legacy":
        agent = args.agent.absolute()
        roots = {"agent": agent, "workspace": agent / "workspace", "knowledge": args.knowledge.absolute()}
        if not (roots["knowledge"] / "knowledge.sqlite3").is_file() or not (agent / "memory").is_dir():
            raise ValueError("Missing legacy graph or Agent memory directory")
        check_offline(roots)
        runtime_snapshot.backup(roots, args.output.absolute(), legacy=True)
        return {"snapshot": str(args.output.absolute())}
    site = args.site.resolve()
    if action == "init":
        if args.site.absolute() != site:
            raise ValueError("Use a canonical site path without symlinks")
        return initialize(site, args.project)
    if action == "plan":
        release = verify(args.bundle)
        if release["schema"] != 2:
            raise ValueError("Use a complete runtime bundle")
        with tempfile.TemporaryDirectory() as work:
            render(site, args.bundle, Path(work))
            stack = Stack(site, Path(work))
            return {"operation": "plan", "project": stack.project, "revision": stack.revision,
                    "images": {name: item["image"] for name, item in stack.images.items()}}
    with (site / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = site / "installed.json"
        state = json.loads(path.read_text()) if path.exists() else {}
        current = installed(site, state) if state else None
        if current:
            current.check_live()
            current.check_images()
        if action in ("apply", "rollback"):
            if args.expect_current != (current.revision if current else "none"):
                raise ValueError("Stale --expect-current revision")
        elif not current:
            raise ValueError("No installed runtime")
        target = current
        if action == "apply":
            release = verify(args.bundle)
            if release["schema"] != 2:
                raise ValueError("Use a complete runtime bundle")
            directory = Path(tempfile.mkdtemp(prefix=release["source_revision"] + "-", dir=site / "releases"))
            render(site, args.bundle, directory)
            target = Stack(site, directory)
            if current and getattr(args, "snapshot", None):
                raise ValueError("Use restore for an existing installation")
            if not current and target.inspect():
                raise ValueError("Existing Compose project requires an explicit migration")
            if current and current.fingerprint == target.fingerprint:
                shutil.rmtree(directory)
                return {"revision": current.revision, "unchanged": True}
            target.check_images(args.bundle)
        if action == "rollback":
            target = installed(site, state, True)
            target.check_images()
        if current and current.roots != target.roots:
            raise ValueError("Storage moves require an offline migration")
        snapshot = args.snapshot.absolute() if getattr(args, "snapshot", None) else None
        return switch(site, current, target, action, snapshot, getattr(args, "only", None))
