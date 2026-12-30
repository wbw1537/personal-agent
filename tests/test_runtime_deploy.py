"""Compose, manifest and cutover checks with no Docker daemon or real credentials."""
import argparse
import io
import json
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import release
import runtime_deploy as deploy


def write_json(archive, name, data):
    raw = json.dumps(data).encode()
    member = tarfile.TarInfo(name)
    member.size = len(raw)
    archive.addfile(member, io.BytesIO(raw))


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.site = root / "site"
        for name in ("agent", "workspace", "knowledge"):
            (self.site / "data" / name).mkdir(parents=True)
        for name in ("releases", "snapshots", "browser", "secrets/agent", "secrets/sandbox", "secrets/knowledge"):
            (self.site / name).mkdir(parents=True)
        (self.site / "site.env").write_text("HOMEVIEW_PORT=55602\n")
        (self.site / "project").write_text("runtime-test")
        (self.site / "models.json").write_text("{}")
        self.bundle = root / "bundle"
        for name in release.ASSETS:
            (self.bundle / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(release.REPO / name, self.bundle / name)
        images = {}
        revision = "d" * 40
        for service, (_, repo, _) in release.SERVICES.items():
            tag = f"{repo}:{revision}"
            path = self.bundle / (service + ".tar")
            with tarfile.open(path, "w") as archive:
                write_json(archive, "manifest.json", [{"RepoTags": [tag], "Config": "config.json", "Layers": []}])
                write_json(archive, "config.json", {"architecture": "amd64", "os": "linux",
                           "config": {"Labels": {release.REVISION_LABEL: revision}}})
            images[service] = dict(revision=revision, image=tag, archive_sha256=release.sha256(path),
                                   image_id=release.inspect_image(path, revision, tag))
        (self.bundle / "release.env").write_text(release.selectors(images))
        manifest = dict(schema=2, source_revision=revision, images=images, platform=release.PLATFORM,
                        files={p: release.sha256(self.bundle / p) for p in (*release.ASSETS, "release.env")})
        (self.bundle / "release.json").write_text(json.dumps(manifest))
        self.args = argparse.Namespace(site=self.site, bundle=self.bundle, command="plan", expect_current="none")

    def render(self):
        stage = self.site / "releases" / "test"
        stage.mkdir()
        deploy.render(self.site, self.bundle, stage)
        return deploy.Stack(self.site, stage)

    def test_isolated_default_and_site_plan(self):
        result = deploy.operate(self.args, release.verify_bundle)
        self.assertEqual(result["images"].keys(), release.SERVICES.keys())
        self.assertFalse((self.site / "installed.json").exists())
        stack = self.render()
        config = json.loads(deploy.docker(*stack.command, "config", "--format", "json"))
        self.assertEqual(list(config["services"]["knowledge-service"]["networks"]), ["knowledge-backend"])
        self.assertTrue(config["networks"]["knowledge-backend"]["internal"])
        self.assertTrue(config["networks"]["sandbox-ipc"]["internal"])
        self.assertFalse(any(net.get("external") for net in config["networks"].values()))
        self.assertEqual({s for s, v in config["services"].items() if v.get("ports")}, {"personal-agent"})
        self.assertEqual(stack.roots, {k: self.site / "data" / k for k in deploy.MOUNTS})

    def test_external_integrations_keep_graph_private(self):
        shutil.copyfile(self.bundle / "deploy/networks.example.json", self.site / "networks.json")
        stack = self.render()
        config = json.loads(deploy.docker(*stack.command, "config", "--format", "json"))
        self.assertEqual(sum(bool(n.get("external")) for n in config["networks"].values()), 5)
        self.assertEqual(list(config["services"]["knowledge-service"]["networks"]), ["knowledge-backend"])
        self.assertNotIn("knowledge-backend", config["services"]["agent-sandbox"]["networks"])

    def test_reject_modified_assets_and_archives(self):
        for name in ("compose.yaml", "release.env", "knowledge-service.tar", "agent-sandbox.tar"):
            path = self.bundle / name
            original = path.read_bytes()
            path.write_bytes(original + b"oops")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                release.verify_bundle(self.bundle)
            path.write_bytes(original)

    def test_existing_unmanaged_project_refused_before_image_load(self):
        self.args.command = "apply"
        with patch.object(deploy.Stack, "inspect", return_value={"personal-agent": "old"}), \
                patch.object(deploy.Stack, "check_images") as load:
            with self.assertRaisesRegex(ValueError, "explicit migration"):
                deploy.operate(self.args, release.verify_bundle)
            load.assert_not_called()

    def test_prevent_stale_release_and_changed_storage(self):
        stack = self.render()
        deploy.activate(self.site, stack, None)
        self.args.command = "apply"
        with patch.object(deploy.Stack, "check_live"), patch.object(deploy.Stack, "check_images"), \
                patch.object(deploy.Stack, "stop") as stop:
            with self.assertRaisesRegex(ValueError, "Stale"):
                deploy.operate(self.args, release.verify_bundle)
            self.args.expect_current = stack.revision
            (self.site / "site.env").write_text("HOMEVIEW_WORKSPACE_PATH=./other\n")
            (self.site / "other").mkdir()
            with self.assertRaisesRegex(ValueError, "Storage moves"):
                deploy.operate(self.args, release.verify_bundle)
            stop.assert_not_called()

    def test_failed_upgrade_keeps_previous_selection_and_snapshot(self):
        current = self.render()
        target = Mock(roots=current.roots)
        target.up.side_effect = RuntimeError("unhealthy")
        with patch.object(current, "pause"), patch.object(current, "stop"), patch.object(current, "up") as recover, \
                patch.object(deploy, "check_offline"):
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                deploy.switch(self.site, current, target, "apply")
            recover.assert_called_once()
            self.assertFalse((self.site / "installed.json").exists())
            self.assertEqual(len(list((self.site / "snapshots").glob("*/manifest.json"))), 1)

    def test_other_project_writing_the_graph_blocks_snapshot(self):
        stack = self.render()
        for source in (stack.roots["knowledge"], self.site / "data", stack.roots["workspace"] / "memory"):
            mounts = json.dumps([{"Type": "bind", "Source": str(source), "RW": True}])
            with patch.object(deploy, "docker", side_effect=["other", mounts]):
                with self.assertRaisesRegex(ValueError, "writable access"):
                    deploy.check_offline(stack.roots)

    def test_sqlite_retry_uses_only_the_pinned_image_and_disposable_copy(self):
        stack = self.render()
        copy = self.bundle / "temporary-copy" / "data.sqlite3"
        image = stack.images["knowledge-service"]["image_id"]
        with patch.object(deploy, "docker", side_effect=[image, ""]) as run:
            stack.check_json_database(copy)
        cmd = run.call_args.args
        self.assertEqual(cmd[0], "run")
        self.assertEqual(cmd[cmd.index("--network") + 1], "none")
        self.assertEqual(cmd[cmd.index("--pull") + 1], "never")
        self.assertIn("--read-only", cmd)
        self.assertIn(image, cmd)
        self.assertEqual(cmd.count("--volume"), 1)
        self.assertEqual(cmd[cmd.index("--volume") + 1], f"{copy.parent}:/check:rw")
        self.assertIn("trusted_schema = OFF", cmd[-1])
        self.assertIn("integrity_check", cmd[-1])
        with patch.object(deploy, "docker", return_value="other-image") as run:
            with self.assertRaisesRegex(ValueError, "verifier image"):
                stack.check_json_database(copy)
            run.assert_called_once()

    def test_refused_pause_leaves_services_running(self):
        stack = self.render()
        with patch.object(stack, "probe", side_effect=RuntimeError()), patch.object(stack, "stop") as stop:
            with self.assertRaisesRegex(ValueError, "busy"):
                deploy.switch(self.site, stack, stack, "backup")
            stop.assert_not_called()

    def test_containerd_and_classic_digests_are_bound_to_the_same_config(self):
        import hashlib
        path = self.bundle / "personal-agent.tar"
        config = json.loads((self.bundle / "release.json").read_text())["images"]["personal-agent"]["image_id"]
        body = {"config": {"digest": config}}
        digest = hashlib.sha256(json.dumps(body).encode()).hexdigest()
        with tarfile.open(path, "a") as archive:
            write_json(archive, "blobs/sha256/" + digest, body)
            write_json(archive, "index.json", {"manifests": [{"digest": "sha256:" + digest}]})
        self.assertEqual(release.manifest_id(path, config), "sha256:" + digest)
        with self.assertRaisesRegex(ValueError, "verified image"):
            release.manifest_id(path, "sha256:" + "0" * 64)

    def test_legacy_workspace_migrates_once_without_modifying_original(self):
        import sqlite3
        import runtime_snapshot
        agent = self.site / "legacy"
        (agent / "memory").mkdir(parents=True)
        (agent / "workspace").mkdir()
        note = agent / "workspace" / "note.md"
        note.write_text("before")
        knowledge = self.site / "old-graph"
        knowledge.mkdir()
        db = sqlite3.connect(knowledge / "knowledge.sqlite3")
        db.execute("create table entities(id)")
        db.close()
        dest = self.site / "snapshots" / "old"
        args = argparse.Namespace(command="snapshot-legacy", agent=agent, knowledge=knowledge, output=dest)
        with patch.object(deploy, "docker", return_value=""):
            deploy.operate(args, release.verify_bundle)
        roots = {key: self.site / "data" / key for key in deploy.MOUNTS}
        runtime_snapshot.restore(roots, dest)
        self.assertFalse((roots["agent"] / "workspace").exists())
        self.assertEqual((roots["workspace"] / "note.md").read_text(), "before")
        self.assertEqual(note.read_text(), "before")
