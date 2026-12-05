//! Information captured while preparing a private Omasnap editing session.
//! This records which version was opened. The record alone grants no permission
//! to overwrite the source of a notification.
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use foamy_helper::fs::{ensure_private_dir, read_file_limited};
use rustix::fs::{CWD, RenameFlags, renameat_with};

use crate::json::{self, jq_str};
use crate::replace_screenshot::OpenedVersion;

fn version(meta: &Metadata) -> String {
    format!(
        "{}:{}:{}:{}",
        meta.dev(),
        meta.ino(),
        meta.ctime(),
        meta.ctime_nsec()
    )
}

pub fn prepare(
    store: &Path,
    original: &Path,
    digest: &str,
    original_meta: &Metadata,
    input: &Path,
) -> io::Result<()> {
    let session = input.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let meta = fs::symlink_metadata(session)?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let path = original
        .to_str()
        .filter(|_| original.is_absolute())
        .ok_or(io::ErrorKind::InvalidInput)?;
    if !original_meta.is_file() || original_meta.nlink() != 1 || !crate::valid_revision(digest) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut record = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(session.join("edit.json"))?;
    // Capture identity from the open file, so replacing a name between the
    // bounded image read and session setup cannot point the edit at a new inode.
    writeln!(
        record,
        "{{\"path\":{},\"sha256\":\"{}\",\"dev\":{},\"ino\":{},\"ctime\":{},\"ctimeNsec\":{},\"inputVersion\":{}}}",
        jq_str(path),
        digest,
        original_meta.dev(),
        original_meta.ino(),
        original_meta.ctime(),
        original_meta.ctime_nsec(),
        jq_str(&version(&fs::symlink_metadata(input)?))
    )?;
    record.sync_all()?;
    let retained = retained_session(store, session)?;
    let recovery = retained.parent().ok_or(io::ErrorKind::InvalidInput)?;
    ensure_private_dir(recovery)?;
    fs::DirBuilder::new().mode(0o700).create(&retained)?;
    fs::DirBuilder::new()
        .mode(0o700)
        .create(retained.join("output"))?;
    // Persist both directory trees before Omasnap can Save or hand off.
    for path in [
        session,
        session.parent().ok_or(io::ErrorKind::InvalidInput)?,
        &retained,
        recovery,
        store,
    ] {
        File::open(path)?.sync_all()?;
    }
    Ok(())
}

fn retained_session(store: &Path, session: &Path) -> io::Result<PathBuf> {
    Ok(store
        .join("recovered-edits")
        .join(session.file_name().ok_or(io::ErrorKind::InvalidInput)?))
}

/// Release the active slot as a unit. The editor's exported file already
/// has its permanent pathname, including while Omasnap displays its preview.
pub(crate) fn keep(store: &Path, session: &Path, selected: &Path) -> io::Result<PathBuf> {
    let retained = retained_session(store, session)?;
    let closed = retained.join("session");
    renameat_with(CWD, session, CWD, &closed, RenameFlags::NOREPLACE)?;
    File::open(&retained)?.sync_all()?;
    File::open(session.parent().ok_or(io::ErrorKind::InvalidInput)?)?.sync_all()?;
    Ok(closed.join(selected))
}

pub enum Outcome {
    NoEdit,
    Confirm {
        target: PathBuf,
        token: String,
    },
    Saved {
        target: PathBuf,
        backup: PathBuf,
        kept: Option<PathBuf>,
        renewal_failed: bool,
    },
    Kept {
        path: PathBuf,
        target: Option<PathBuf>,
        recovery: Vec<PathBuf>,
    },
}

impl Outcome {
    pub fn reply(&self) -> String {
        let path = |p: &Path| jq_str(&p.to_string_lossy());
        match self {
            Self::NoEdit => r#"{"ok":true,"saved":false}"#.into(),
            Self::Confirm { target, token } => format!(
                "{{\"ok\":true,\"confirm\":{},\"token\":{}}}",
                path(target),
                jq_str(token)
            ),
            Self::Saved {
                target,
                backup,
                kept,
                renewal_failed,
            } => format!(
                "{{\"ok\":true,\"saved\":true,\"original\":{},\"previous\":{},\"kept\":{},\"receiptWarning\":{}}}",
                path(target),
                path(backup),
                kept.as_deref()
                    .map(path)
                    .unwrap_or_else(|| "null".to_owned()),
                renewal_failed
            ),
            Self::Kept {
                path: kept,
                target,
                recovery,
            } => {
                let target = target
                    .as_deref()
                    .map(path)
                    .unwrap_or_else(|| "null".to_owned());
                let recovery: Vec<_> = recovery.iter().map(|p| path(p)).collect();
                format!(
                    "{{\"ok\":true,\"kept\":{},\"original\":{},\"recovery\":[{}]}}",
                    path(kept),
                    target,
                    recovery.join(",")
                )
            }
        }
    }
}

fn sync_edited_file(path: &Path) -> io::Result<()> {
    let export = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)?;
    let meta = export.metadata()?;
    if !meta.is_file() || meta.uid() != rustix::process::geteuid().as_raw() || meta.nlink() != 1 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    export.sync_all()
}

fn keep_copy(
    store: &Path,
    session: &Path,
    selected: &Path,
    target: Option<&Path>,
    recovery: Vec<PathBuf>,
) -> io::Result<Outcome> {
    // A retained export may be the user's only edited copy.
    let output = retained_session(store, session)?.join("output");
    if selected == output {
        // A second Save before the dialog closes can produce several exports.
        // A failed check leaves the complete session available for recovery.
        for (i, entry) in fs::read_dir(&output)?.enumerate() {
            if i >= 64 {
                return Err(io::Error::other("too many screenshot exports to confirm"));
            }
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            sync_edited_file(&entry.path())?;
        }
        File::open(&output)?.sync_all()?;
    } else if selected.parent() == Some(output.as_path()) {
        sync_edited_file(selected)?;
        File::open(&output)?.sync_all()?;
    }
    Ok(Outcome::Kept {
        path: keep(store, session, selected)?,
        target: target.map(Path::to_owned),
        recovery,
    })
}

fn number<T: std::str::FromStr>(record: &json::Obj, key: &str) -> Option<T> {
    match record.get(key)? {
        json::Value::Num(number) => number.0.parse().ok(),
        _ => None,
    }
}

fn opened_version(record: &json::Obj) -> Option<OpenedVersion<'_>> {
    Some(OpenedVersion {
        dev: number(record, "dev")?,
        ino: number(record, "ino")?,
        ctime: number(record, "ctime")?,
        ctime_nsec: number(record, "ctimeNsec")?,
        sha256: record.get("sha256")?.as_str()?,
    })
}

fn png_export(path: &Path) -> io::Result<(File, Vec<u8>)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)?;
    let meta = file.metadata()?;
    let limit = 32 * 1024 * 1024;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.len() > limit
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = Vec::new();
    (&file).take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit
        || !data.starts_with(b"\x89PNG\r\n\x1a\n")
        || !data.ends_with(b"IEND\xaeB`\x82")
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok((file, data))
}

// Remove disposable inputs only after the session has moved. A replacement or an
// uncommitted editor write remains in recovery alongside the durable export.
fn discard_input(session: &Path, version_at_open: Option<&str>, raw: &[u8]) -> io::Result<bool> {
    use crate::open_cache::remove_verified;
    if !remove_verified(&session.join("input.png"), |_, meta| {
        Ok(Some(version(meta).as_str()) == version_at_open)
    })? {
        return Ok(false);
    }
    remove_verified(&session.join("edit.json"), |file, meta| {
        if meta.len() != raw.len() as u64 {
            return Ok(false);
        }
        let mut content = Vec::with_capacity(raw.len());
        file.take(raw.len() as u64 + 1).read_to_end(&mut content)?;
        Ok(content == raw)
    })
}

// The first pass offers a legacy destination to the user. The second pass
// reopens and verifies both files before acting on that specific decision.
fn save_export(
    store: &Path,
    session: &Path,
    selected: &Path,
    raw: &[u8],
    record: &json::Obj,
    decision: &[String],
) -> io::Result<Outcome> {
    let target = record
        .get("path")
        .and_then(json::Value::as_str)
        .map(Path::new);
    let keep_edit = || keep_copy(store, session, selected, target, vec![]);
    let Some(target) = target else {
        return keep_edit();
    };
    if !target.is_absolute()
        || fs::canonicalize(target).ok().as_deref() != Some(target)
        || !target
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
        || target.starts_with(store)
    {
        return keep_edit();
    }
    let Some(expected) = opened_version(record) else {
        return keep_edit();
    };
    let Some(parent) = target.parent() else {
        return keep_edit();
    };
    let Some(name) = target.file_name() else {
        return keep_edit();
    };
    let Ok(directory) = File::open(parent) else {
        return keep_edit();
    };
    let Ok(original) = crate::replace_screenshot::open_verified(&directory, name, &expected) else {
        return keep_edit();
    };
    let mut header = [0; 8];
    if original.read_exact_at(&mut header, 0).is_err() || &header != b"\x89PNG\r\n\x1a\n" {
        return keep_edit();
    }
    let Ok((export, bytes)) = png_export(selected) else {
        return keep_edit();
    };
    let export_digest = crate::text::sha256_hex(&bytes);
    let token = crate::text::sha256_hex(&[raw, export_digest.as_bytes()].concat());
    // An unavailable or damaged receipt grants no automatic permission.
    let receipt = crate::capture_receipt::verified(store, target, &original, expected.sha256)
        .ok()
        .flatten();
    match decision {
        [] if receipt.is_none() => {
            return Ok(Outcome::Confirm {
                target: target.to_owned(),
                token,
            });
        }
        [] => {}
        [action, confirmed] if action == "replace" && confirmed == &token => {}
        _ => return keep_edit(),
    }
    drop(original);
    // Save promises a durable Copy Path as well as the confirmed edit.
    // Flush the same export descriptor that supplied the confirmed bytes.
    export.sync_all()?;
    File::open(selected.parent().ok_or(io::ErrorKind::InvalidInput)?)?.sync_all()?;
    // Journal both names and flush the export before the first public rename.
    // A killed editor finalizer must leave enough information for recovery.
    let id = session
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let backup_name = format!("Screenshot-before-edit-{id}.png");
    let backup = parent.join(&backup_name);
    let journal = session.join("save.json");
    let mut intent = match OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&journal)
    {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            // An existing intention does not prove we ever claimed a backup.
            return keep_copy(store, session, selected, Some(target), vec![]);
        }
        Err(e) => return Err(e),
    };
    writeln!(
        intent,
        "{{\"original\":{},\"previous\":{},\"export\":{}}}",
        jq_str(&target.to_string_lossy()),
        jq_str(&backup.to_string_lossy()),
        jq_str(&selected.to_string_lossy())
    )?;
    intent.sync_all()?;
    // This independent copy survives replacement of either the public PNG or
    // the editor export. The latter stays at the path Omasnap uses for Reveal.
    let confirmed = Path::new("confirmed.png");
    let mut saved = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(session.join(confirmed))?;
    saved.write_all(&bytes)?;
    saved.sync_all()?;
    File::open(session)?.sync_all()?;
    let mut claimed = false;
    let publication = crate::replace_screenshot::publish(
        &directory,
        name,
        backup_name.as_ref(),
        &expected,
        &bytes,
        || claimed = true,
    );
    // Pinning a directory prevents writes in a replacement directory. Its
    // current path can also identify the backup after another app moves it.
    let actual_parent = fs::read_link(format!("/proc/self/fd/{}", directory.as_raw_fd()))
        .unwrap_or_else(|_| parent.to_owned());
    let actual_target = actual_parent.join(name);
    let actual_backup = actual_parent.join(&backup_name);
    let mut recovery = Vec::new();
    if claimed && actual_backup.symlink_metadata().is_ok() {
        recovery.push(actual_backup.clone());
    }
    if actual_parent != parent && actual_target.symlink_metadata().is_ok() {
        recovery.push(actual_target.clone());
    }
    let Ok(installed) = publication else {
        return keep_copy(store, session, confirmed, Some(target), recovery);
    };
    let actual = installed.metadata()?;
    if actual_target != target
        || !fs::symlink_metadata(target).is_ok_and(|m| version(&m) == version(&actual))
    {
        return keep_copy(store, session, confirmed, Some(target), recovery);
    }
    let renewal_failed = receipt.is_some_and(|r| r.renew(&installed, &export_digest).is_err());
    let closed = keep(store, session, Path::new(""))?;
    if let Err(error) = discard_input(
        &closed,
        record.get("inputVersion").and_then(json::Value::as_str),
        raw,
    ) {
        eprintln!(
            "notification-center: kept screenshot session data at {}: {error}",
            closed.display()
        );
    }
    let kept = Some(closed.join(confirmed));
    Ok(Outcome::Saved {
        target: target.to_owned(),
        backup,
        kept,
        renewal_failed,
    })
}

/// A user-launched editor can exit successfully after Save, Copy or Cancel.
/// Only its session output directory identifies a normal Omasnap export.
pub fn finish(
    store: &Path,
    input: &Path,
    editor_ok: bool,
    decision: &[String],
) -> io::Result<Outcome> {
    let session = input.parent().ok_or(io::ErrorKind::InvalidInput)?;
    // Compare the target and build every recovery path against the same physical store.
    let canonical_store = fs::canonicalize(store)?;
    let store = canonical_store.as_path();
    let root = store.join("opened-images");
    if session.parent() != Some(root.as_path())
        || input != session.join("input.png")
        || fs::canonicalize(session)? != session
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let meta = fs::symlink_metadata(session)?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // A duplicate finalizer cannot move or clean a session while its owner
    // is publishing. The kernel releases this lock if the helper exits.
    let session_lock = File::open(session)?;
    session_lock.try_lock().map_err(io::Error::from)?;
    let manifest = session.join("edit.json");
    let raw = read_file_limited(&manifest, 32 * 1024)?;
    let record = json::parse(&raw, json::Dialect::Jq).ok_or(io::ErrorKind::InvalidData)?;
    let initial = record
        .field("inputVersion")
        .map_err(|_| io::ErrorKind::InvalidData)?;
    let input_meta = fs::symlink_metadata(input)?;
    let same_input = input_meta.is_file() && initial.as_str() == Some(&version(&input_meta));
    if !same_input {
        // Preserve an in-place edit even when the editor also left an export.
        sync_edited_file(input)?;
        session_lock.sync_all()?;
    }
    let retained = retained_session(store, session)?;
    let output = retained.join("output");
    if !fs::symlink_metadata(&output)?.is_dir() {
        return keep_copy(store, session, Path::new(""), None, vec![]);
    }
    let keep_edit = |selected: &Path| keep_copy(store, session, selected, None, vec![]);
    let mut exports = fs::read_dir(&output)?;
    if let Some(entry) = exports.next().transpose()? {
        // If there are several exports or an unexpected item, show their
        // directory, keeping every file for the user.
        let selected = if exports.next().transpose()?.is_none() && entry.file_type()?.is_file() {
            entry.path()
        } else {
            output.clone()
        };
        if editor_ok
            && same_input
            && selected.parent() == Some(output.as_path())
            && let json::Value::Obj(fields) = &record
        {
            return save_export(store, session, &selected, &raw, fields, decision);
        }
        return keep_edit(&selected);
    }
    if !same_input {
        return keep_edit(Path::new("input.png"));
    }
    for entry in fs::read_dir(session)? {
        let name = entry?.file_name();
        if name != "input.png" && name != "edit.json" && name != "output" {
            return keep_copy(store, session, Path::new(""), None, vec![]);
        }
    }
    // Only empty directories can be retired. A late export keeps its
    // stable name even if the editor finishes during this final check.
    match fs::remove_dir(&output) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty => return keep_edit(&output),
        Err(e) => return Err(e),
    }
    let closed = keep(store, session, Path::new(""))?;
    if !discard_input(&closed, initial.as_str(), &raw)? {
        return Ok(Outcome::Kept {
            path: closed,
            target: None,
            recovery: vec![],
        });
    }
    fs::remove_dir(closed)?;
    fs::remove_dir(retained)?;
    Ok(Outcome::NoEdit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn recorded_capture_saves_without_confirmation_and_renews_its_receipt() {
        let root = std::env::temp_dir().join(format!("center-receipt-edit-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                fs::remove_dir_all(&self.0).unwrap();
            }
        }
        let _fixture = Fixture(root.clone());
        let store = root.join("store");
        ensure_private_dir(&store).unwrap();
        let original = root.join("capture.png");
        // Capture and Save consume the PNG the editor exported. The image
        // decoder has its own fixtures; this test exercises authorization.
        let image =
            |label: u8| [b"\x89PNG\r\n\x1a\n".as_slice(), &[label], b"IEND\xaeB`\x82"].concat();
        fs::write(&original, image(0)).unwrap();
        fs::set_permissions(&original, fs::Permissions::from_mode(0o600)).unwrap();
        let digest = crate::text::sha256_hex(&image(0));
        crate::capture_receipt::published(
            &store,
            &original,
            &File::open(&original).unwrap(),
            &digest,
        )
        .unwrap();

        for n in 0..2 {
            let accepted = image(n);
            let edited = image(n + 1);
            let input = crate::images::editor_file(
                &store,
                &accepted,
                &original,
                &crate::text::sha256_hex(&accepted),
                &original.metadata().unwrap(),
            )
            .unwrap();
            let output = retained_session(&store, input.parent().unwrap())
                .unwrap()
                .join("output/edited.png");
            fs::write(output, &edited).unwrap();
            let Outcome::Saved {
                backup,
                renewal_failed,
                ..
            } = finish(&store, &input, true, &[]).unwrap()
            else {
                panic!("the recorded capture should save without asking for legacy confirmation");
            };
            assert!(!renewal_failed);
            assert_eq!(fs::read(&original).unwrap(), edited);
            assert_eq!(fs::read(backup).unwrap(), accepted);
        }
    }
}
