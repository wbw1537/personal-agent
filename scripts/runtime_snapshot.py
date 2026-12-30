"""Private offline snapshots. The caller stops all writers and owns the parent paths."""

from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tarfile
import tempfile


ROOTS = frozenset({"agent", "workspace", "knowledge"})


def _paths(roots, snapshot, saving, legacy=False):
    if not roots or not roots.keys() <= ROOTS or (saving and roots.keys() != ROOTS):
        raise ValueError("Expected agent, workspace and knowledge, or a nonempty subset for restore")
    paths = [snapshot, *roots.values()]
    for path in paths:
        if (path.anchor != "/" or path == path.parent or ".." in path.parts
                or path.parent.resolve(strict=True) != path.parent):
            raise ValueError("Use absolute, canonical directory paths")
        if path.is_symlink() or (path.exists() and not path.is_dir()):
            raise ValueError("Snapshot and storage roots must be real directories")
        nested = [other for other in paths if other != path and other.is_relative_to(path)]
        if nested and not (legacy and path == roots["agent"] and nested == [path / "workspace"]
                           and roots["workspace"] == path / "workspace"):
            raise ValueError("Nested storage and snapshot paths are unsafe")
    if len(set(paths)) != len(paths):
        raise ValueError("Duplicate storage or snapshot path")
    if saving and snapshot.exists():
        raise FileExistsError(snapshot)


def _regular(path):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("Expected a regular file")
    return path


def _digest(path):
    with _regular(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


@contextmanager
def _database_copy(path, work):
    # SQLite can create sidecars, rebuild SHM and recover a journal even on
    # first open. Validate an isolated copy without touching the offline tree.
    with tempfile.TemporaryDirectory(dir=work) as directory:
        copy = Path(directory) / "data.sqlite3"
        shutil.copyfile(_regular(path), copy)
        for suffix in ("-wal", "-journal"):
            sidecar = path.with_name(path.name + suffix)
            if os.path.lexists(sidecar):
                shutil.copyfile(_regular(sidecar), copy.with_name(copy.name + suffix))
        if not copy.stat().st_size:
            raise ValueError("Empty SQLite database")
        yield copy


def _check_database(path, work, retry_json=None):
    try:
        with _database_copy(path, work) as copy:
            with closing(sqlite3.connect(copy)) as db:
                db.execute("PRAGMA trusted_schema = OFF")
                if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise ValueError("SQLite integrity check failed")
    except sqlite3.DatabaseError as exc:
        # Older SQLite builds reject JSON constraints and expression indexes
        # under trusted_schema=OFF. Never relax that setting or ignore damage.
        if retry_json is None or not str(exc).endswith((
                "unsafe use of json_valid()", "unsafe use of json_extract()")):
            raise ValueError("Invalid SQLite database") from exc
        with _database_copy(path, work) as fresh:
            retry_json(fresh)


def _check_links(links):
    # Resolve components against the archive itself. Lexical normalization
    # alone misses paths where an earlier symlink changes the meaning of '..'.
    for link in links:
        parents = list(link[:-1])
        todo = [link[-1]]
        followed = 0
        while todo:
            name = todo.pop()
            if name in ("", "."):
                continue
            if name == "..":
                if not parents:
                    raise ValueError("Symlink leaves its storage root")
                parents.pop()
                continue
            target = links.get((*parents, name))
            if target is None:
                parents.append(name)
                continue
            followed += 1
            if not target or target.startswith("/") or followed > 40:
                raise ValueError("Absolute or cyclic symlink in storage")
            todo.extend(reversed(target.split("/")))


def _database(name, path):
    # Never ask the host SQLite library to open arbitrary sandbox downloads.
    return name != "workspace" and path.suffix.lower() in {".sqlite3", ".sqlite", ".db"}


def _pack(name, root, archive, exclude=None, *, retry_json=None):
    links = {}
    hardlinks = {}
    with tarfile.open(archive, "x:", dereference=False) as tar:
        def visit(path):
            relative = path.relative_to(root)
            member = tar.gettarinfo(path, arcname=str(Path(name) / relative))
            if member is None or not (member.isdir() or member.isreg() or member.issym() or member.islnk()):
                raise ValueError("Unsupported special file in storage")
            if member.issym():
                if _database(name, path):
                    raise ValueError("SQLite database must be a regular file")
                # Translate sandbox-local absolute links without resolving them
                # on the host. Validate the entire link graph before publishing.
                if name == "workspace" and member.linkname.startswith("/workspace/"):
                    target = member.linkname.removeprefix("/workspace/")
                    if not target or target.startswith("/") or ".." in target.split("/"):
                        raise ValueError("Unsafe workspace link")
                    member.linkname = "../" * len(relative.parent.parts) + target
                links[relative.parts] = member.linkname
            if member.isreg() or member.islnk():
                info = path.lstat()
                if info.st_nlink > 1:
                    inode = (info.st_dev, info.st_ino)
                    hardlinks[inode] = hardlinks.get(inode, info.st_nlink) - 1
                if _database(name, path):
                    _check_database(path, archive.parent, retry_json)
            if member.isreg():
                with path.open("rb") as data:
                    tar.addfile(member, data)
            else:
                tar.addfile(member)
            if member.isdir():
                for child in sorted(path.iterdir()):
                    if child != exclude:
                        visit(child)

        visit(root)
        if any(hardlinks.values()):
            raise ValueError("Hardlink leaves its storage root")
        _check_links(links)


def backup(roots: dict[str, Path], destination: Path, *, legacy=False, retry_json=None) -> None:
    """Publish a new private three-root snapshot only after all checks pass."""
    _paths(roots, destination, True, legacy)
    stage = Path(tempfile.mkdtemp(prefix=".snapshot-", dir=destination.parent))
    try:
        hashes = {}
        for name, root in roots.items():
            archive = stage / f"{name}.tar"
            _pack(name, root, archive, roots["workspace"] if legacy and name == "agent" else None,
                  retry_json=retry_json)
            archive.chmod(0o600)
            hashes[name] = _digest(archive)
        manifest = stage / "manifest.json"
        manifest.write_text(json.dumps({"schema": 1, "sha256": hashes}) + "\n")
        manifest.chmod(0o600)
        stage.rename(destination)
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def _metadata(path, member):
    if member.uid < 0 or member.gid < 0 or member.mode & ~0o7777:
        raise ValueError("Invalid archived ownership or permissions")
    current = path.lstat()
    if (current.st_uid, current.st_gid) != (member.uid, member.gid):
        os.chown(path, member.uid, member.gid, follow_symlinks=False)
    if not member.issym():
        path.chmod(member.mode)
    os.utime(path, (member.mtime, member.mtime), follow_symlinks=False)


def _parts(member_name, name):
    head, *rest = member_name.split("/")
    if head != name or any(part in ("", ".", "..") for part in rest):
        raise ValueError("Invalid archive member path")
    return tuple(rest)


def _unpack(name, archive, stage, *, retry_json=None):
    # No extractall. Every parent must be an earlier directory entry.
    # Publish symlinks last, so a descendant cannot be written through one.
    directories = {}
    files = set()
    links = {}
    databases = []
    with tarfile.open(archive, "r:") as tar:
        for member in tar:
            parts = _parts(member.name, name)
            if (not parts and not member.isdir()) or (parts and parts[:-1] not in directories):
                raise ValueError("Invalid archive parent")
            if parts in directories or parts in files or parts in links:
                raise ValueError("Duplicate archive member")
            path = stage.joinpath("new", *parts)
            if member.isdir():
                path.mkdir(mode=0o700)
                directories[parts] = member
            elif member.issym():
                if _database(name, path):
                    raise ValueError("SQLite database must be a regular file")
                links[parts] = member
            elif member.isreg() or member.islnk():
                if member.islnk():
                    target = _parts(member.linkname, name)
                    if target not in files:
                        raise ValueError("Invalid hardlink target")
                    os.link(stage.joinpath("new", *target), path)
                else:
                    with tar.extractfile(member) as content, path.open("xb") as output:
                        shutil.copyfileobj(content, output)
                    _metadata(path, member)
                files.add(parts)
                if _database(name, path):
                    databases.append(path)
            else:
                raise ValueError("Unsupported archive member")
    if () not in directories:
        raise ValueError("Missing storage root in archive")
    _check_links({parts: entry.linkname for parts, entry in links.items()})
    for parts, entry in links.items():
        path = stage.joinpath("new", *parts)
        path.symlink_to(entry.linkname)
        _metadata(path, entry)
    for path in databases:
        _check_database(path, stage, retry_json)
    for parts, entry in reversed(directories.items()):
        _metadata(stage.joinpath("new", *parts), entry)


def restore(roots: dict[str, Path], source: Path, *, retry_json=None) -> None:
    """Verify and stage a selected set of roots before replacing any live data."""
    _paths(roots, source, False)
    manifest = json.loads(_regular(source / "manifest.json").read_text())
    if (not isinstance(manifest, dict) or manifest.get("schema") != 1
            or not isinstance(manifest.get("sha256"), dict) or manifest["sha256"].keys() != ROOTS):
        raise ValueError("Unsupported snapshot manifest")
    stages = {}
    undo = []
    retain = set()
    try:
        for name, root in roots.items():
            archive = source / f"{name}.tar"
            if _digest(archive) != manifest["sha256"][name]:
                raise ValueError(f"Snapshot SHA-256 mismatch for {name}")
            stages[root] = Path(tempfile.mkdtemp(prefix=".restore-", dir=root.parent))
            _unpack(name, archive, stages[root], retry_json=retry_json)

        for root, stage in stages.items():
            if root.exists():
                root.rename(stage / "old")
                undo.append((stage, stage / "old", root))
            (stage / "new").rename(root)
            undo.append((stage, root, stage / "new"))
    except BaseException as error:
        for stage, src, dst in reversed(undo):
            if stage in retain:
                continue
            try:
                src.rename(dst)
            except OSError:
                retain.add(stage)
                error.add_note(f"Rollback failed. Inspect retained data in {stage}")
        raise
    finally:
        for stage in stages.values():
            # A failed rollback must never destroy the only original copy.
            if stage not in retain:
                shutil.rmtree(stage)
