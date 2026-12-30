"""Offline recovery with independent, private storage trees."""

from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import runtime_snapshot as snapshot


class RuntimeSnapshotTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.roots = {name: self.base / name for name in ("agent", "workspace", "knowledge")}
        self.snapshot = self.base / "snapshot"
        for name, root in self.roots.items():
            root.mkdir(mode=0o700)
            (root / "data").write_text(name)
            (root / "data").chmod(0o600)
        self.db = self.roots["knowledge"] / "knowledge.sqlite3"
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("CREATE TABLE entities(name)")
            db.execute("INSERT INTO entities VALUES ('camera')")
            db.commit()
        self.db.chmod(0o600)

    def verify_originals(self):
        for name, root in self.roots.items():
            self.assertEqual((root / "data").read_text(), name)

    def refresh_hash(self, name):
        manifest = self.snapshot / "manifest.json"
        value = json.loads(manifest.read_text())
        archive = self.snapshot / (name + ".tar")
        value["sha256"][name] = hashlib.sha256(archive.read_bytes()).hexdigest()
        manifest.write_text(json.dumps(value))

    def test_roundtrip_preserves_permissions_ownership_links_and_replaces_removed_content(self):
        workspace = self.roots["workspace"]
        folder = workspace / "bin"
        folder.mkdir(mode=0o750)
        (folder / "helper").symlink_to("../data")
        (workspace / "data").chmod(0o755)
        os.link(workspace / "data", workspace / "second")
        (workspace / "arbitrary.db").write_bytes(b"download")
        metadata = {p: p.lstat() for p in (workspace, folder, workspace / "data", self.db)}
        snapshot.backup(self.roots, self.snapshot)
        self.assertEqual(stat.S_IMODE(self.snapshot.stat().st_mode), 0o700)
        for path in self.snapshot.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        for root in self.roots.values():
            (root / "data").write_text("changed")
        (workspace / "extra").write_text("extra")
        shutil.rmtree(self.roots["knowledge"])
        snapshot.restore(self.roots, self.snapshot)
        self.verify_originals()
        self.assertFalse((workspace / "extra").exists())
        self.assertTrue((folder / "helper").is_symlink())
        self.assertEqual((folder / "helper").read_text(), "workspace")
        self.assertTrue((workspace / "second").samefile(workspace / "data"))
        for path, before in metadata.items():
            after = path.lstat()
            self.assertEqual((after.st_mode, after.st_uid, after.st_gid),
                             (before.st_mode, before.st_uid, before.st_gid))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT name FROM entities").fetchone(), ("camera",))
        self.assertFalse(list(self.base.glob(".restore-*")))

    def test_subset_does_not_read_or_replace_unselected_data(self):
        snapshot.backup(self.roots, self.snapshot)
        (self.snapshot / "agent.tar").unlink()
        for root in self.roots.values():
            (root / "data").write_text("changed")
        snapshot.restore({"workspace": self.roots["workspace"]}, self.snapshot)
        for name, root in self.roots.items():
            self.assertEqual((root / "data").read_text(), "workspace" if name == "workspace" else "changed")

    def test_older_sqlite_retries_on_a_fresh_copy_for_backup_and_restore(self):
        sqlite_connect = sqlite3.connect
        seen = []

        def incompatible(path):
            # Simulate the first open recovering a journal before parsing the schema.
            path.write_bytes(b"discard this recovery attempt")
            function = "json_valid" if not seen else "json_extract"
            raise sqlite3.DatabaseError(f"malformed database schema (t) - unsafe use of {function}()")

        def verify(copy):
            self.assertNotEqual(copy, self.db)
            self.assertEqual(copy.read_bytes(), self.db.read_bytes())
            with closing(sqlite_connect(copy)) as db:
                db.execute("PRAGMA trusted_schema = OFF")
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
            seen.append(copy)

        with patch.object(snapshot.sqlite3, "connect", side_effect=incompatible):
            snapshot.backup(self.roots, self.snapshot, retry_json=verify)
            snapshot.restore(self.roots, self.snapshot, retry_json=verify)
        self.assertEqual(len(seen), 2)
        self.assertFalse(any(copy.exists() for copy in seen))
        self.verify_originals()

    def test_json_retry_failure_blocks_publication_and_replacement(self):
        error = sqlite3.DatabaseError("unsafe use of json_valid()")
        with patch.object(snapshot.sqlite3, "connect", side_effect=error):
            with self.assertRaisesRegex(ValueError, "Invalid SQLite"):
                snapshot.backup(self.roots, self.snapshot)
            with self.assertRaisesRegex(RuntimeError, "verifier failed"):
                snapshot.backup(self.roots, self.snapshot, retry_json=self.failed_verifier)
        self.assertFalse(self.snapshot.exists())
        snapshot.backup(self.roots, self.snapshot)
        note = self.roots["agent"] / "data"
        note.write_text("newer data")
        with patch.object(snapshot.sqlite3, "connect", side_effect=error):
            with self.assertRaisesRegex(RuntimeError, "verifier failed"):
                snapshot.restore(self.roots, self.snapshot, retry_json=self.failed_verifier)
        self.assertEqual(note.read_text(), "newer data")

    @staticmethod
    def failed_verifier(copy):
        raise RuntimeError("verifier failed")

    def test_malformed_state_database_aborts_before_publication(self):
        (self.roots["agent"] / "memory.sqlite3").write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "SQLite"):
            snapshot.backup(self.roots, self.snapshot, retry_json=self.failed_verifier)
        self.assertFalse(self.snapshot.exists())
        self.assertFalse(list(self.base.glob(".snapshot-*")))
        self.verify_originals()

    def test_wal_is_preserved_and_integrity_check_does_not_open_live_database(self):
        wal = self.base / "source.sqlite3"
        with closing(sqlite3.connect(wal)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE records(title)")
            db.execute("INSERT INTO records VALUES ('photography')")
            db.commit()
            for source in (wal, self.base / "source.sqlite3-wal"):
                shutil.copyfile(source, self.roots["agent"] / source.name)
        original = {p.name: p.read_bytes() for p in self.roots["agent"].iterdir()}
        snapshot.backup(self.roots, self.snapshot)
        self.assertEqual({p.name: p.read_bytes() for p in self.roots["agent"].iterdir()}, original)
        snapshot.restore(self.roots, self.snapshot)
        self.assertEqual({p.name: p.read_bytes() for p in self.roots["agent"].iterdir()}, original)
        with closing(sqlite3.connect(self.roots["agent"] / wal.name)) as db:
            self.assertEqual(db.execute("SELECT title FROM records").fetchone(), ("photography",))

    def test_sandbox_absolute_link_is_stored_as_a_portable_relative_link(self):
        root = self.roots["workspace"]
        (root / "bin").mkdir()
        link = root / "bin" / "pwtool"
        link.symlink_to("/workspace/bin/pwtool.mjs")
        (root / "bin" / "pwtool.mjs").write_text("tool")
        snapshot.backup(self.roots, self.snapshot)
        self.assertEqual(str(link.readlink()), "/workspace/bin/pwtool.mjs")
        snapshot.restore(self.roots, self.snapshot)
        self.assertFalse(link.readlink().is_absolute())
        self.assertEqual(link.read_text(), "tool")

    def test_absolute_or_indirect_escaping_links_and_special_files_abort(self):
        root = self.roots["workspace"]
        (root / "inside").mkdir()
        (root / "inside" / "up").symlink_to("..")
        bad = root / "bad"
        for target in ["/etc/passwd", "../agent", "inside/up/../agent", "bad",
                       "/workspace/../agent", "/workspace//etc/passwd", "/workspace/bad"]:
            with self.subTest(target=target):
                bad.symlink_to(target)
                with self.assertRaises(ValueError):
                    snapshot.backup(self.roots, self.snapshot)
                self.assertFalse(self.snapshot.exists())
                bad.unlink()
        os.link(self.roots["agent"] / "data", bad)
        with self.assertRaisesRegex(ValueError, "Hardlink"):
            snapshot.backup(self.roots, self.snapshot)
        bad.unlink()
        os.mkfifo(bad)
        with self.assertRaises(ValueError):
            snapshot.backup(self.roots, self.snapshot)

    def test_rejects_incomplete_aliased_and_nested_paths(self):
        alias = self.base / "alias"
        alias.symlink_to(self.roots["agent"])
        for bad in [Path("relative"), self.roots["agent"], self.roots["agent"] / "..", alias,
                    self.roots["agent"] / "workspace", self.base]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                snapshot.backup({**self.roots, "workspace": bad}, self.snapshot)
        with self.assertRaises(ValueError):
            snapshot.backup({"agent": self.roots["agent"]}, self.snapshot)
        with self.assertRaises(ValueError):
            snapshot.backup(self.roots, self.roots["agent"] / "backup")
        snapshot.backup(self.roots, self.snapshot)
        with self.assertRaises(FileExistsError):
            snapshot.backup(self.roots, self.snapshot)
        with self.assertRaises(ValueError):
            snapshot.restore({}, self.snapshot)
        with self.assertRaises(ValueError):
            snapshot.restore({"../agent": self.roots["agent"]}, self.snapshot)
        with self.assertRaises(ValueError):
            snapshot.restore({"workspace": alias}, self.snapshot)

    def test_last_archive_corruption_does_not_touch_earlier_roots(self):
        snapshot.backup(self.roots, self.snapshot)
        (self.roots["agent"] / "data").write_text("newer")
        with (self.snapshot / "knowledge.tar").open("ab") as out:
            out.write(b"damaged")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            snapshot.restore(self.roots, self.snapshot)
        self.assertEqual((self.roots["agent"] / "data").read_text(), "newer")
        self.assertFalse(list(self.base.glob(".restore-*")))

    def test_failed_rollback_retains_the_original_and_attempts_other_roots(self):
        snapshot.backup(self.roots, self.snapshot)
        for root in self.roots.values():
            (root / "data").write_text("newer")
        rename = Path.rename

        def fail_publish(src, dst):
            if src.name == "new" and dst == self.roots["knowledge"]:
                raise OSError("mount busy")
            if src == self.roots["workspace"] and dst.name == "new":
                raise OSError("rollback denied")
            return rename(src, dst)

        with patch.object(Path, "rename", fail_publish), self.assertRaisesRegex(OSError, "mount busy") as failure:
            snapshot.restore(self.roots, self.snapshot)
        saved, = self.base.glob(".restore-*")
        self.assertIn(str(saved), failure.exception.__notes__[0])
        self.assertEqual((saved / "old" / "data").read_text(), "newer")
        self.assertEqual((self.roots["agent"] / "data").read_text(), "newer")
        self.assertEqual((self.roots["knowledge"] / "data").read_text(), "newer")

    def test_restore_checks_sqlite_even_with_matching_hash(self):
        snapshot.backup(self.roots, self.snapshot)
        archive = self.snapshot / "knowledge.tar"
        with tarfile.open(archive, "w:") as tar:
            directory = tarfile.TarInfo("knowledge")
            directory.type = tarfile.DIRTYPE
            tar.addfile(directory)
            member = tarfile.TarInfo("knowledge/knowledge.sqlite3")
            member.uid, member.gid = os.getuid(), os.getgid()
            member.size = 3
            tar.addfile(member, io.BytesIO(b"bad"))
        self.refresh_hash("knowledge")
        with self.assertRaisesRegex(ValueError, "SQLite"):
            snapshot.restore(self.roots, self.snapshot)
        self.verify_originals()

    def test_restore_never_writes_through_archive_links_or_traversal(self):
        snapshot.backup(self.roots, self.snapshot)
        outside = self.base / "outside"
        outside.mkdir()
        for name in ("workspace/../escape", str(outside / "escape"), "workspace/via/escape"):
            with self.subTest(member=name):
                with tarfile.open(self.snapshot / "workspace.tar", "w:") as tar:
                    root = tarfile.TarInfo("workspace")
                    root.type = tarfile.DIRTYPE
                    tar.addfile(root)
                    link = tarfile.TarInfo("workspace/via")
                    link.type = tarfile.SYMTYPE
                    link.linkname = str(outside)
                    tar.addfile(link)
                    tar.addfile(tarfile.TarInfo(name), io.BytesIO())
                self.refresh_hash("workspace")
                with self.assertRaises(ValueError):
                    snapshot.restore(self.roots, self.snapshot)
                self.assertFalse(list(outside.iterdir()))
                self.verify_originals()

    def test_middle_rename_failure_rolls_back_even_when_one_target_was_missing(self):
        snapshot.backup(self.roots, self.snapshot)
        shutil.rmtree(self.roots["agent"])
        (self.roots["workspace"] / "data").write_text("newer")
        (self.roots["knowledge"] / "data").write_text("other")
        rename = Path.rename

        def fail_publish(src, dst):
            if src.name == "new" and dst == self.roots["knowledge"]:
                raise OSError("mount busy")
            return rename(src, dst)

        with patch.object(Path, "rename", fail_publish), self.assertRaisesRegex(OSError, "mount busy"):
            snapshot.restore(self.roots, self.snapshot)
        self.assertFalse(self.roots["agent"].exists())
        self.assertEqual((self.roots["workspace"] / "data").read_text(), "newer")
        self.assertEqual((self.roots["knowledge"] / "data").read_text(), "other")
        self.assertFalse(list(self.base.glob(".restore-*")))


if __name__ == "__main__":
    unittest.main()
