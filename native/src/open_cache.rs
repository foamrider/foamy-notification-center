//! Lifetimes of the private files a click hands to a viewer or an editor.
//!
//! `viewed-images/` holds read-only PNG snapshots named by their SHA-256.
//! `opened-images/<pid>-<nanos>/` holds one editing session each. Each cache
//! counts only the entries Center made there; anything else is left alone and
//! never blocks an Open. Every writer of `viewed-images/`, and the session
//! allocator, runs under the store lock.
//!
//! A session is active while a finalizer holds the lock on its directory
//! (`finish-edit`), or while the launcher, its editor or anything they started
//! keeps the launcher's descriptor of `edit.json` open ([`hold`]). An unlocked
//! session older than [`GRACE`] was abandoned: the launcher stopped before the
//! session finished. At capacity, the oldest abandoned session moves unchanged
//! to `recovered-edits/<session>/session/`, next to its editor exports.
//! Nothing in it is deleted.

use std::collections::BTreeSet;
use std::fs::{self, File, Metadata, OpenOptions, TryLockError};
use std::io::{self, Read};
use std::os::fd::AsFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use foamy_helper::fs::ensure_private_dir;
use rustix::fs::{FlockOperation, OFlags};

/// Time a newly launched program has to take the path handed to it.
pub const GRACE: Duration = Duration::from_secs(60);
/// Entries read from one cache directory before it counts as full.
const MAX_SCAN: usize = 1024;

/// Entries of `dir` that `owned` accepts, oldest first. A directory with
/// more entries than the scan bound counts as full.
fn scan(
    dir: &Path,
    owned: fn(&str, &Metadata) -> bool,
) -> io::Result<Vec<(SystemTime, PathBuf, Metadata)>> {
    let mut found = Vec::new();
    for (index, entry) in fs::read_dir(dir)?.enumerate() {
        if index == MAX_SCAN {
            return Err(io::ErrorKind::StorageFull.into());
        }
        let path = entry?.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if owned(name, &meta) {
            found.push((meta.modified()?, path, meta));
        }
    }
    found.sort_by_key(|item| item.0);
    Ok(found)
}

/// A clock set back leaves the file in its grace period.
fn past_grace(modified: SystemTime) -> bool {
    modified.elapsed().is_ok_and(|age| age >= GRACE)
}

fn own(meta: &Metadata) -> bool {
    meta.uid() == rustix::process::geteuid().as_raw()
}

/// Preserve the content hash when a viewer's file occupies an earlier slot.
fn snapshot_hash(name: &str) -> Option<&str> {
    let stem = name.strip_suffix(".png")?;
    let hash = match stem.split_once('-') {
        None => stem,
        Some((hash, suffix)) => {
            let slot = suffix.parse::<usize>().ok()?;
            if !(2..=crate::images::MAX_OPEN_FILES).contains(&slot) || slot.to_string() != suffix {
                return None;
            }
            hash
        }
    };
    crate::valid_revision(hash).then_some(hash)
}

fn snapshot(name: &str, meta: &Metadata) -> bool {
    snapshot_hash(name).is_some()
        && meta.is_file()
        && meta.len() <= crate::images::MAX_OPEN_BYTES
        && own(meta)
        && meta.nlink() == 1
        && meta.mode() & 0o7777 == 0o400
}

#[derive(Debug)]
pub(super) struct ViewerLeaseUnavailable;

impl std::fmt::Display for ViewerLeaseUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("image cache leases unavailable")
    }
}

impl std::error::Error for ViewerLeaseUnavailable {}

// A writer makes this slot busy. A disabled or unsupported lease facility
// affects every slot, so allocating another copy would only fill the cache.
pub(super) fn viewer_lease(result: io::Result<()>) -> io::Result<bool> {
    match result {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(e)
            if matches!(
                e.raw_os_error(),
                Some(libc::EINVAL | libc::EOPNOTSUPP | libc::ENOSYS | libc::EPERM | libc::EACCES)
            ) =>
        {
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                ViewerLeaseUnavailable,
            ))
        }
        Err(e) => Err(e),
    }
}

// The private index caches content comparisons for an exact file version.
// Its entries never authorize opening or deleting a file.
fn version_key(path: &Path, meta: &Metadata) -> String {
    crate::text::sha256_hex(
        format!(
            "{}:{}:{}:{}:{}:{}",
            path.display(),
            meta.dev(),
            meta.ino(),
            meta.len(),
            meta.ctime(),
            meta.ctime_nsec()
        )
        .as_bytes(),
    )
}

enum SnapshotCheck {
    Deferred,
    Unverified,
    Original,
    Edited,
    Removed,
}

fn check_snapshot(
    path: &Path,
    listed_key: &str,
    expire: bool,
    byte_budget: &mut u64,
) -> io::Result<SnapshotCheck> {
    let mut checked = SnapshotCheck::Unverified;
    let removed = remove_verified(path, |file, meta| {
        use sha2::{Digest, Sha256};
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if !snapshot(name, meta) || version_key(path, meta) != listed_key {
            return Ok(false);
        }
        if meta.len() > *byte_budget {
            checked = SnapshotCheck::Deferred;
            return Ok(false);
        }
        *byte_budget -= meta.len();
        let mut digest = Sha256::new();
        let mut data = (&mut *file).take(meta.len() + 1);
        let mut buffer = [0u8; 32 * 1024];
        let mut read = 0u64;
        loop {
            let count = data.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            read += count as u64;
            digest.update(&buffer[..count]);
        }
        if read != meta.len() || crate::replace_screenshot::check_lease(file).is_err() {
            return Ok(false);
        }
        let expected = format!("{:x}", digest.finalize());
        let original = snapshot_hash(name) == Some(expected.as_str());
        checked = if original {
            SnapshotCheck::Original
        } else {
            SnapshotCheck::Edited
        };
        Ok(expire && original)
    })?;
    Ok(if removed {
        SnapshotCheck::Removed
    } else {
        checked
    })
}

/// Claim the checked inode before deleting it. A concurrent Save at the
/// well-known path keeps its new name, and an existing writer keeps its file.
pub(super) fn remove_verified(
    path: &Path,
    matches: impl FnOnce(&mut File, &Metadata) -> io::Result<bool>,
) -> io::Result<bool> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path)?;
    if !viewer_lease(crate::replace_screenshot::read_lease(&file))? {
        return Ok(false);
    }
    let meta = file.metadata()?;
    if !meta.is_file() || !own(&meta) || meta.nlink() != 1 || !matches(&mut file, &meta)? {
        return Ok(false);
    }
    // The unguessable claim is private to this operation. On interruption it
    // contains the complete file and is ignored by later eviction passes.
    let temporary = path.with_file_name(format!(
        ".retiring-{}",
        crate::text::sha256_hex(&crate::capture_receipt::random()?)
    ));
    renameat_with(CWD, path, CWD, &temporary, RenameFlags::NOREPLACE)?;
    let claimed = fs::symlink_metadata(&temporary)?;
    if (
        claimed.dev(),
        claimed.ino(),
        claimed.nlink(),
        claimed.mode(),
    ) == (meta.dev(), meta.ino(), 1, meta.mode())
        && crate::replace_screenshot::check_lease(&file).is_ok()
    {
        fs::remove_file(&temporary)?;
        return Ok(true);
    }
    match renameat_with(CWD, &temporary, CWD, path, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(false),
        Err(error) => {
            eprintln!(
                "notification-center: kept the file from {} at {}: {error}",
                path.display(),
                temporary.display()
            );
            Ok(false)
        }
    }
}

/// Removes snapshots that are past their grace period, oldest first, until
/// `keep` remain (all of them when `keep` is 0); says how many remain.
fn expire_snapshots(dir: &Path, keep: usize) -> io::Result<usize> {
    check_room(
        dir,
        keep,
        crate::images::MAX_OPEN_BYTES * crate::images::MAX_OPEN_FILES as u64,
    )
}

fn check_room(dir: &Path, keep: usize, mut byte_budget: u64) -> io::Result<usize> {
    let snapshots = scan(dir, snapshot)?;
    if snapshots.len() <= keep || (keep == 0 && !past_grace(snapshots[0].0)) {
        return Ok(snapshots.len());
    }
    // At most MAX_SCAN version records. Remember completed comparisons so a
    // run that reaches its byte budget can continue on the next request.
    let index = dir.with_file_name("viewer-checks");
    let previous = match foamy_helper::fs::read_file_limited(&index, (66 * MAX_SCAN) as u64) {
        Ok(bytes) => String::from_utf8(bytes).ok().filter(|text| {
            text.lines().all(|line| {
                matches!(line.as_bytes().first(), Some(b'+' | b'-'))
                    && crate::valid_revision(&line[1..])
            })
        }),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(String::new()),
        Err(e) => {
            eprintln!("notification-center: cannot read viewer comparison index: {e}");
            None
        }
    };
    if previous.is_none() {
        eprintln!(
            "notification-center: checking viewer files without updating the comparison index"
        );
    }
    let known: std::collections::BTreeMap<_, _> = previous
        .as_deref()
        .unwrap_or("")
        .lines()
        .map(|line| (&line[1..], line.as_bytes()[0]))
        .collect();
    let mut records = BTreeSet::new();
    let mut candidates = Vec::new();
    for (modified, path, meta) in snapshots {
        let key = version_key(&path, &meta);
        let sign = known.get(key.as_str()).copied();
        if let Some(sign) = sign {
            records.insert(format!("{}{key}", char::from(sign)));
        }
        if sign != Some(b'-') {
            candidates.push((modified, path, key, sign.is_some()));
        }
    }
    let mut left = candidates.len();
    let mut deferred = false;
    for (modified, path, key, counted) in candidates {
        let expired = past_grace(modified);
        if left <= keep || (!expired && keep == 0) {
            break;
        }
        if !expired && counted {
            continue;
        }
        match check_snapshot(&path, &key, expired, &mut byte_budget) {
            Ok(SnapshotCheck::Deferred) => {
                deferred = true;
                continue;
            }
            Ok(SnapshotCheck::Original) => {
                records.insert(format!("+{key}"));
                continue;
            }
            Ok(SnapshotCheck::Unverified) => continue,
            Ok(SnapshotCheck::Edited) => {
                records.insert(format!("-{key}"));
            }
            Ok(SnapshotCheck::Removed) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        records.remove(&format!("+{key}"));
        left -= 1;
    }
    let recorded: String = records.iter().map(|record| format!("{record}\n")).collect();
    if previous.is_some_and(|old| old != recorded) {
        foamy_helper::fs::write_atomic(&index, recorded.as_bytes(), 0o600)?;
    }
    if deferred && left > keep {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(left)
}

/// Room for one more snapshot in `dir` when at most `limit` may exist.
/// Fails with `StorageFull` when every snapshot is still in its grace period.
pub fn viewer_room(dir: &Path, limit: usize) -> io::Result<()> {
    if expire_snapshots(dir, limit.saturating_sub(1))? >= limit {
        return Err(io::ErrorKind::StorageFull.into());
    }
    Ok(())
}

/// Clear and retention: snapshots past their grace period go. A newer one
/// stays for the program it was just handed to; the next clear, retention
/// pass or new snapshot at capacity removes it.
pub fn expire_viewer_snapshots(store: &Path) -> io::Result<()> {
    match expire_snapshots(&store.join("viewed-images"), 0) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result.map(|_| ()),
    }
}

/// An editing session as `editor_file` creates it: `<pid>-<nanos>`, a
/// private directory of this user.
fn session(name: &str, meta: &Metadata) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    name.split_once('-')
        .is_some_and(|(pid, nanos)| digits(pid) && digits(nanos))
        && meta.is_dir()
        && own(meta)
        && meta.mode() & 0o077 == 0
}

fn try_lock(file: &File) -> io::Result<bool> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(TryLockError::WouldBlock) => Ok(false),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// Moves an abandoned session to `recovered-edits/<session>/session/`. None:
/// it is active, or it is no longer the directory `scan` listed.
fn retire(store: &Path, path: &Path, listed: &Metadata) -> io::Result<Option<PathBuf>> {
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::DIRECTORY | OFlags::NOFOLLOW).bits() as i32)
        .open(path)?;
    let meta = directory.metadata()?;
    if (meta.dev(), meta.ino()) != (listed.dev(), listed.ino()) || !try_lock(&directory)? {
        return Ok(None);
    }
    // A session that stopped during setup may have no record, and so no
    // launcher. Any other record, a link included, keeps the session.
    let _record = match OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path.join("edit.json"))
    {
        Ok(record) if record.metadata()?.is_file() && try_lock(&record)? => Some(record),
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let recovered = store.join("recovered-edits");
    ensure_private_dir(&recovered)?;
    let retained = recovered.join(path.file_name().ok_or(io::ErrorKind::InvalidInput)?);
    match fs::DirBuilder::new().mode(0o700).create(&retained) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(&retained)?;
            if !meta.is_dir() || !own(&meta) {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
        }
        Err(error) => return Err(error),
    }
    crate::save_back::keep(store, path, Path::new("")).map(Some)
}

/// Room for one more session in `dir` (`$store/opened-images`) when at most
/// `limit` may exist. Fails with `StorageFull` when every session is active
/// or in its grace period.
pub fn editor_room(store: &Path, dir: &Path, limit: usize) -> io::Result<()> {
    let sessions = scan(dir, session)?;
    let mut left = sessions.len();
    for (modified, path, listed) in &sessions {
        if left < limit || !past_grace(*modified) {
            break;
        }
        match retire(store, path, listed) {
            Ok(Some(kept)) => {
                eprintln!(
                    "notification-center: moved an unfinished screenshot edit to {}",
                    kept.display()
                );
                left -= 1;
            }
            Ok(None) => {}
            // One session that cannot move never blocks the others.
            Err(error) => eprintln!(
                "notification-center: kept unfinished screenshot edit {}: {error}",
                path.display()
            ),
        }
    }
    if left >= limit {
        return Err(io::ErrorKind::StorageFull.into());
    }
    Ok(())
}

/// `hold-edit INPUT`: the launcher's claim on a session. Standard input is
/// the launcher's descriptor of the session's `edit.json`; its lock lasts
/// until the launcher and every process that inherited it have closed it.
pub fn hold(store: &Path, input: &Path) -> io::Result<()> {
    let root = fs::canonicalize(store)?.join("opened-images");
    let session = input.parent().ok_or(io::ErrorKind::InvalidInput)?;
    if session.parent() != Some(root.as_path())
        || input != session.join("input.png")
        || fs::canonicalize(session)? != session
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let record = fs::symlink_metadata(session.join("edit.json"))?;
    let stdin = io::stdin();
    let held = rustix::fs::fstat(stdin.as_fd())?;
    if !record.is_file()
        || !own(&record)
        || (held.st_dev, held.st_ino) != (record.dev(), record.ino())
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    rustix::fs::flock(stdin.as_fd(), FlockOperation::NonBlockingLockExclusive)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fixture(name: &str) -> (Fixture, PathBuf) {
        let root = std::env::temp_dir().join(format!("center-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        let store = root.join("store");
        ensure_private_dir(&store).unwrap();
        (Fixture(root), fs::canonicalize(store).unwrap())
    }

    fn age(path: &Path, seconds: u64) {
        File::open(path)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(seconds))
            .unwrap();
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn png(label: usize) -> Vec<u8> {
        [
            b"\x89PNG\r\n\x1a\n".as_slice(),
            label.to_string().as_bytes(),
            b"IEND\xaeB`\x82",
        ]
        .concat()
    }

    #[test]
    fn failed_viewer_publication_cleans_up_its_private_temporary() {
        let (_fixture, store) = fixture("viewer-temp");
        let too_long = store.join("x".repeat(300));
        let before = names(&store);
        assert!(crate::images::publish_viewer_snapshot(&too_long, &png(1)).is_err());
        assert_eq!(names(&store), before);
    }

    #[test]
    fn publishing_a_snapshot_preserves_a_concurrent_viewer_save() {
        let (_fixture, store) = fixture("viewer-save");
        let dest = store.join("snapshot.png");
        fs::write(&dest, b"viewer edit").unwrap();
        assert!(crate::images::publish_viewer_snapshot(&dest, &png(1)).is_err());
        assert_eq!(fs::read(dest).unwrap(), b"viewer edit");
    }

    #[test]
    fn disabled_leases_do_not_consume_another_slot_on_each_open() {
        let (_fixture, store) = fixture("viewer-without-leases");
        let picture = png(1);
        let open = || {
            crate::images::viewer_file_with_lease(&store, &picture, |_| {
                Err(io::Error::from_raw_os_error(libc::EINVAL))
            })
        };
        let first = open().unwrap();
        for _ in 0..=crate::images::MAX_OPEN_FILES {
            let error = open().expect_err("could not verify the cached file");
            assert!(
                error
                    .get_ref()
                    .is_some_and(|cause| cause.is::<ViewerLeaseUnavailable>())
            );
        }
        assert_eq!(fs::read(first).unwrap(), picture);
        assert_eq!(names(&store.join("viewed-images")).len(), 1);
    }

    #[test]
    fn reopening_a_picture_preserves_viewer_edits_and_reuses_a_private_snapshot() {
        use crate::images::viewer_file;
        let (_fixture, store) = fixture("reopen");
        let picture = png(7);
        let original = viewer_file(&store, &picture).unwrap();
        fs::set_permissions(&original, fs::Permissions::from_mode(0o600)).unwrap();
        let occupied = viewer_file(&store, &picture).unwrap();
        assert_ne!(occupied, original, "a writable file belongs to its viewer");
        fs::write(&original, b"viewer edit").unwrap();
        assert_eq!(viewer_file(&store, &picture).unwrap(), occupied);
        fs::set_permissions(&occupied, fs::Permissions::from_mode(0o600)).unwrap();
        let writer = OpenOptions::new().write(true).open(&occupied).unwrap();
        fs::set_permissions(&occupied, fs::Permissions::from_mode(0o400)).unwrap();
        let fresh = viewer_file(&store, &picture).unwrap();
        assert_ne!(fresh, occupied, "the existing writer still owns its file");
        assert_eq!(fs::read(&fresh).unwrap(), picture);
        age(&fresh, 61);
        expire_viewer_snapshots(&store).unwrap();
        assert!(!fresh.exists(), "the alternate snapshot must also expire");
        assert_eq!(fs::read(&original).unwrap(), b"viewer edit");
        drop(writer);
        // The user moves the edited file away. A full recent cache can still
        // reopen the existing alternate without allocating a new snapshot.
        fs::rename(&original, store.join("my-edit.png")).unwrap();
        for label in 100..115 {
            viewer_file(&store, &png(label)).unwrap();
        }
        assert_eq!(viewer_file(&store, &picture).unwrap(), occupied);
    }

    #[test]
    fn foreign_viewer_entries_never_block_an_open_and_are_kept() {
        let (_fixture, store) = fixture("viewer-foreign");
        let dir = store.join("viewed-images");
        ensure_private_dir(&dir).unwrap();
        // Stray files from an interrupted write, another user's tools or a
        // hand-made copy: more than the cache holds, and old.
        let mut foreign = Vec::new();
        for n in 0..20 {
            let path = dir.join(format!("stray-{n}.png"));
            fs::write(&path, b"not a snapshot").unwrap();
            age(&path, 3600);
            foreign.push(path);
        }
        let writable = dir.join(format!("{}.png", "f".repeat(64)));
        fs::write(&writable, b"user changed this").unwrap();
        age(&writable, 3600);
        std::os::unix::fs::symlink("/etc/hostname", dir.join(format!("{}.png", "e".repeat(64))))
            .unwrap();
        fs::create_dir(dir.join(format!("{}.png", "d".repeat(64)))).unwrap();
        let before = names(&dir);

        let opened = crate::images::viewer_file(&store, &png(1)).unwrap();
        assert_eq!(fs::read(&opened).unwrap(), png(1));
        crate::images::viewer_file(&store, &png(2)).unwrap();
        expire_viewer_snapshots(&store).unwrap();
        let mut after = names(&dir);
        after.retain(|name| before.contains(name));
        assert_eq!(after, before, "a foreign or changed entry was removed");
        assert_eq!(fs::read(&writable).unwrap(), b"user changed this");
    }

    #[test]
    fn read_only_viewer_edits_leave_room_and_do_not_hide_expired_snapshots() {
        let (_fixture, store) = fixture("viewer-edits");
        let mut edited = Vec::new();
        for index in 0..crate::images::MAX_OPEN_FILES {
            let path = crate::images::viewer_file(&store, &png(index)).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            fs::write(&path, png(100 + index)).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
            edited.push(path);
        }
        // The edits still look like fresh, read-only snapshots to a directory scan.
        let new =
            crate::images::viewer_file(&store, &png(500)).expect("room beside saved viewer edits");
        for path in &edited {
            age(path, 180);
        }
        age(&new, 70);
        expire_viewer_snapshots(&store).unwrap();
        assert!(!new.exists(), "the edits hid a later expired snapshot");
        for (index, path) in edited.iter().enumerate() {
            assert_eq!(fs::read(path).unwrap(), png(100 + index));
        }
        // An edited path can later hold an old, unmodified snapshot again.
        let restored = &edited[0];
        fs::set_permissions(restored, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(restored, png(0)).unwrap();
        fs::set_permissions(restored, fs::Permissions::from_mode(0o400)).unwrap();
        age(restored, 90);
        expire_viewer_snapshots(&store).unwrap();
        assert!(!restored.exists());
    }

    #[test]
    fn an_unrecognized_comparison_index_is_preserved_and_does_not_block_open() {
        let (_fixture, store) = fixture("viewer-index");
        let index = store.join("viewer-checks");
        fs::write(&index, b"unrecognized").unwrap();
        let path = crate::images::viewer_file(&store, &png(1)).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&path, png(2)).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
        for label in 10..26 {
            crate::images::viewer_file(&store, &png(label))
                .expect("a damaged comparison index cannot own a viewer slot");
        }
        assert_eq!(fs::read(&index).unwrap(), b"unrecognized");
    }

    #[test]
    fn bounded_checks_make_progress_past_older_viewer_edits() {
        let (_fixture, store) = fixture("viewer-check-budget");
        let dir = store.join("viewed-images");
        let size = png(0).len() as u64;
        for label in 0..3 {
            let path = crate::images::viewer_file(&store, &png(label)).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            fs::write(&path, png(9)).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
            age(&path, 120);
        }
        let path = crate::images::viewer_file(&store, &png(7)).unwrap();
        age(&path, 65);
        for _ in 0..3 {
            assert_eq!(
                check_room(&dir, 0, size).unwrap_err().kind(),
                io::ErrorKind::WouldBlock
            );
        }
        assert_eq!(check_room(&dir, 0, size).unwrap(), 0);
        assert!(!path.exists());
        assert_eq!(names(&dir).len(), 3);
    }

    #[test]
    fn a_full_viewer_cache_evicts_only_snapshots_past_the_grace_period() {
        let (_fixture, store) = fixture("viewer-full");
        let dir = store.join("viewed-images");
        let mut made = Vec::new();
        for n in 0..16 {
            made.push(crate::images::viewer_file(&store, &png(n)).unwrap());
        }
        let full = crate::images::viewer_file(&store, &png(99)).unwrap_err();
        assert_eq!(
            full.kind(),
            io::ErrorKind::StorageFull,
            "a fresh snapshot was evicted"
        );
        assert_eq!(names(&dir).len(), 16);

        // Make the first snapshot writable for the test only to age it.
        let oldest = &made[3];
        fs::set_permissions(oldest, fs::Permissions::from_mode(0o600)).unwrap();
        age(oldest, 61);
        fs::set_permissions(oldest, fs::Permissions::from_mode(0o400)).unwrap();
        let newest = crate::images::viewer_file(&store, &png(99)).unwrap();
        assert!(
            !oldest.exists(),
            "the snapshot past its grace period stayed"
        );
        assert!(newest.exists());
        assert_eq!(names(&dir).len(), 16);
        for kept in made.iter().filter(|p| *p != oldest) {
            assert!(
                kept.exists(),
                "{} was evicted inside its grace period",
                kept.display()
            );
        }
    }

    #[test]
    fn clear_and_retention_expire_old_snapshots_but_keep_new_ones() {
        let (_fixture, store) = fixture("viewer-expire");
        let old = crate::images::viewer_file(&store, &png(1)).unwrap();
        let new = crate::images::viewer_file(&store, &png(2)).unwrap();
        fs::set_permissions(&old, fs::Permissions::from_mode(0o600)).unwrap();
        age(&old, 61);
        fs::set_permissions(&old, fs::Permissions::from_mode(0o400)).unwrap();
        expire_viewer_snapshots(&store).unwrap();
        assert!(!old.exists(), "an old snapshot survived");
        assert!(
            new.exists(),
            "a snapshot inside its grace period was removed"
        );
        // A store whose viewer never ran has nothing to expire.
        let (_other, empty) = fixture("viewer-expire-empty");
        expire_viewer_snapshots(&empty).unwrap();
    }

    /// An original that `editor_file` accepts, and a session from it.
    fn edit(store: &Path, original: &Path, label: usize) -> io::Result<PathBuf> {
        crate::images::editor_file(
            store,
            &png(label),
            original,
            &crate::text::sha256_hex(&png(0)),
            &original.metadata().unwrap(),
        )
    }

    #[test]
    fn abandoned_sessions_move_to_recovery_and_active_ones_stay() {
        let (fixture, store) = fixture("editor-reclaim");
        let original = fixture.0.join("capture.png");
        fs::write(&original, png(0)).unwrap();
        let sessions = store.join("opened-images");
        let mut inputs = Vec::new();
        for n in 0..16 {
            inputs.push(edit(&store, &original, n).unwrap());
        }
        // A user edit and an export in two abandoned sessions.
        fs::write(&inputs[0], b"edited in place").unwrap();
        let export = |input: &Path| {
            store
                .join("recovered-edits")
                .join(input.parent().unwrap().file_name().unwrap())
                .join("output/export.png")
        };
        fs::write(export(&inputs[1]), b"exported edit").unwrap();
        // Foreign entries never count and never move.
        fs::write(sessions.join("notes.txt"), b"user notes").unwrap();
        fs::DirBuilder::new()
            .mode(0o700)
            .create(sessions.join("7-not-ours"))
            .unwrap();

        let full = edit(&store, &original, 99).unwrap_err();
        assert_eq!(
            full.kind(),
            io::ErrorKind::StorageFull,
            "a new session was retired"
        );

        // Sessions 0–3 are past the grace period. The launcher holds 2's
        // record and a finalizer holds 3's directory; 0 and 1 are abandoned.
        for input in &inputs[..4] {
            age(input.parent().unwrap(), 61);
        }
        let launcher = File::open(inputs[2].parent().unwrap().join("edit.json")).unwrap();
        launcher.try_lock().unwrap();
        let finalizer = File::open(inputs[3].parent().unwrap()).unwrap();
        finalizer.try_lock().unwrap();

        let first = edit(&store, &original, 100).unwrap();
        let second = edit(&store, &original, 101).unwrap();
        assert!(first.exists() && second.exists());
        let full = edit(&store, &original, 102).unwrap_err();
        assert_eq!(
            full.kind(),
            io::ErrorKind::StorageFull,
            "an active session was retired"
        );
        for input in &inputs[2..] {
            assert!(
                input.exists(),
                "{} moved while active or new",
                input.display()
            );
        }
        assert!(sessions.join("notes.txt").exists() && sessions.join("7-not-ours").exists());

        let recovered = |input: &Path| {
            store
                .join("recovered-edits")
                .join(input.parent().unwrap().file_name().unwrap())
                .join("session")
        };
        assert!(!inputs[0].exists() && !inputs[1].exists());
        assert_eq!(
            fs::read(recovered(&inputs[0]).join("input.png")).unwrap(),
            b"edited in place"
        );
        assert!(
            recovered(&inputs[0]).join("edit.json").is_file(),
            "the record went"
        );
        assert_eq!(
            fs::read(recovered(&inputs[1]).join("input.png")).unwrap(),
            png(1)
        );
        assert_eq!(fs::read(export(&inputs[1])).unwrap(), b"exported edit");

        drop(launcher);
        drop(finalizer);
        edit(&store, &original, 102).unwrap();
        assert!(!inputs[2].exists(), "a released session stayed active");
    }
}
