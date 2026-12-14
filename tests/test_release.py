"""Exercise the read-only planner against the Compose CLI and small image fixtures."""

import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import release


REVISION = "a" * 40
CURRENT = release.image_name("b" * 40)


def add_json(archive, name, value):
    encoded = json.dumps(value).encode()
    entry = tarfile.TarInfo(name)
    entry.size = len(encoded)
    archive.addfile(entry, io.BytesIO(encoded))


class ReleasePlanTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.stage = self.root / "compose"
        self.stage.mkdir()
        self.bundle = self.root / "bundle"
        self.bundle.mkdir()
        self.profile = self.root / "profile.json"
        self.profile.write_text(json.dumps({
            "schema": 1,
            "project": "release-test",
            "service": "agent",
            "image_variable": "AGENT_IMAGE",
            "env_file": "release.env",
            "compose_files": ["compose.yml", "extension.yml"],
            "required_files": ["settings.json"],
        }))
        (self.stage / "compose.yml").write_text(
            "services:\n  agent:\n    image: ${AGENT_IMAGE:?set it}\n"
        )
        (self.stage / "extension.yml").write_text(
            "services:\n  agent:\n    environment:\n      FEATURE_ENABLED: '1'\n"
        )
        (self.stage / "settings.json").write_text("{}")
        (self.stage / "release.env").write_text(f"AGENT_IMAGE={CURRENT}\n")
        self.image = self.bundle / release.ARCHIVE
        with tarfile.open(self.image, "w") as archive:
            add_json(archive, "manifest.json", [{
                "Config": "config.json",
                "RepoTags": [release.image_name(REVISION)],
                "Layers": [],
            }])
            add_json(archive, "config.json", {
                "os": "linux",
                "architecture": "amd64",
                "config": {"Labels": {release.REVISION_LABEL: REVISION}},
            })
        (self.bundle / release.MANIFEST).write_text(json.dumps({
            "schema": 1,
            "source_revision": REVISION,
            "platform": release.PLATFORM,
            "image": release.image_name(REVISION),
            "archive_sha256": release.sha256(self.image),
            "image_id": release.inspect_image(self.image, REVISION),
        }))

    def plan(self, expected=CURRENT):
        return release.plan_release(self.bundle, self.profile, self.stage, expected)

    def test_plan_uses_site_selector_and_preserves_files(self):
        before = {path: path.read_bytes() for path in self.stage.iterdir()}
        with patch.dict(os.environ, {"AGENT_IMAGE": "ambient:ignored"}):
            summary = self.plan()
        self.assertEqual(summary["configured_current_image"], CURRENT)
        self.assertEqual(summary["candidate"]["image"], release.image_name(REVISION))
        self.assertEqual(summary["compose_files"], ["compose.yml", "extension.yml"])
        self.assertEqual(before, {path: path.read_bytes() for path in self.stage.iterdir()})

    def test_missing_overlay_fails_before_compose(self):
        (self.stage / "extension.yml").unlink()
        with self.assertRaisesRegex(ValueError, "Missing deployment input: extension.yml"):
            self.plan()

    def test_stale_baseline_fails(self):
        with self.assertRaisesRegex(ValueError, "Stale baseline"):
            self.plan(release.image_name("c" * 40))

    def test_damaged_image_archive_fails(self):
        with self.image.open("ab") as stream:
            stream.write(b"changed")
        with self.assertRaisesRegex(ValueError, "archive SHA-256"):
            self.plan()

    def test_candidate_must_replace_the_configured_selector(self):
        (self.stage / "compose.yml").write_text(f"services:\n  agent:\n    image: {CURRENT}\n")
        with self.assertRaisesRegex(ValueError, "did not select the candidate"):
            self.plan()


if __name__ == "__main__":
    unittest.main()
