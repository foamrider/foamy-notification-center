//! The two screenshot shortcuts start a capture, never an editor or sender action.
use crate::capture_receipt as receipt;
use rustix::fs::{self as rfs, Mode, OFlags};
use std::env;
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const PREFIX: &str = ".foamy-capture-";
const OMARCHY: &str = "/usr/share/omarchy/bin/omarchy-capture-screenshot";
const CAPTURE_TAG: &str = "FOAMY_CAPTURE_TAG";
/// The initiating umask, which the hook gives back to the notification sender.
const UMASK: &str = "FOAMY_CAPTURE_UMASK";

// Identity of the configured output directory is included in the capability. Replacing
// that directory cannot transfer its publication authority to another tree.
fn message(stage: &Path, parent: &File) -> io::Result<Vec<u8>> {
    let m = parent.metadata()?;
    if !m.is_dir() || m.uid() != rustix::process::geteuid().as_raw() || m.mode() & 0o022 != 0 {
        return Err(receipt::invalid());
    }
    let mut bytes = format!("{} {} ", m.dev(), m.ino()).into_bytes();
    bytes.extend(stage.as_os_str().as_encoded_bytes());
    Ok(bytes)
}

fn directory(path: &Path) -> io::Result<File> {
    Ok(File::from(rfs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?))
}

/// Local filesystems whose Linux drivers provide everything publication uses:
/// hard links, `renameat2(RENAME_NOREPLACE)` and `O_TMPFILE`. Any other
/// (FAT, exFAT, NFS, SMB, FUSE, overlay …) keeps the stock capture, decided
/// before Omasnap starts.
fn publishes(f_type: u64) -> bool {
    matches!(
        f_type,
        0xEF53 // ext2, ext3, ext4
            | 0x9123_683E // btrfs
            | 0x5846_5342 // xfs
            | 0x0102_1994 // tmpfs
            | 0xF2F5_2010 // f2fs
    )
}

// Qt's mkdir uses 0777. A POSIX default ACL overrides the process umask.
// Its mask (or group entry for a minimal ACL) becomes the new group mode.
fn private_qt_stage(parent: &File) -> io::Result<bool> {
    let mut acl = [0u8; 4096];
    let n = match rfs::fgetxattr(parent, "system.posix_acl_default", acl.as_mut_slice()) {
        Ok(length) => length,
        Err(rustix::io::Errno::NODATA | rustix::io::Errno::NOTSUP) => return Ok(true),
        Err(error) => return Err(error.into()),
    };
    let Some(entries) = acl[..n].strip_prefix(&2u32.to_le_bytes()) else {
        return Ok(false);
    };
    let (entries, remainder) = entries.as_chunks::<8>();
    let mut owner = None;
    let mut group = None;
    let mut mask = None;
    let mut other = None;
    for entry in entries {
        let perm = u16::from_le_bytes([entry[2], entry[3]]);
        match u16::from_le_bytes([entry[0], entry[1]]) {
            1 => owner = Some(perm),
            4 => group = Some(perm),
            16 => mask = Some(perm),
            32 => other = Some(perm),
            _ => (),
        }
    }
    Ok(remainder.is_empty() && owner == Some(7) && mask.or(group) == Some(0) && other == Some(0))
}

fn setup(store: &Path, output: &Path, hooks: &Path, umask: u32) -> io::Result<Command> {
    if !output.is_absolute() {
        return Err(receipt::invalid());
    }
    // Match QDir::mkpath: mkdir applies either the initiating umask or the parent's default ACL.
    std::fs::create_dir_all(output)?;
    let output = output.canonicalize()?;
    if output
        .to_str()
        .is_none_or(|s| s.chars().any(char::is_control))
    {
        return Err(receipt::invalid());
    }
    let dir = directory(&output)?;
    // The f_type magic numbers are 32-bit; the field is wider on some targets.
    if !publishes(rfs::fstatfs(&dir)?.f_type as u64 & 0xFFFF_FFFF) {
        return Err(io::Error::new(
            ErrorKind::Unsupported,
            "the screenshot directory's filesystem is not supported",
        ));
    }
    if !private_qt_stage(&dir)? {
        return Err(io::Error::new(
            ErrorKind::PermissionDenied,
            "the default ACL cannot create a private writable capture directory",
        ));
    }
    let stage = output.join(format!(
        "{PREFIX}{}",
        crate::text::sha256_hex(&receipt::random()?)
    ));
    let tag = receipt::tag(store, &message(&stage, &dir)?, true)?;
    let old_path = env::var_os("PATH").unwrap_or_default();
    let path =
        env::join_paths(std::iter::once(hooks.to_owned()).chain(env::split_paths(&old_path)))
            .map_err(|_| receipt::invalid())?;
    let mut command = Command::new("/usr/bin/omasnap");
    command
        .arg("--notify")
        .env("PATH", path)
        .env("FOAMY_CAPTURE_PATH", old_path)
        .env("FOAMY_CAPTURE_OUTPUT", &output)
        .env("OMASNAP_SCREENSHOT_DIR", &stage)
        .env(UMASK, format!("{umask:04o}"))
        .env(CAPTURE_TAG, tag);
    Ok(command)
}

/// The command `capture` runs and the umask it runs with. Omasnap keeps the
/// helper's 077, so the hidden directory it creates on Save stays private;
/// the stock command gets the umask the shortcut started with.
fn plan(store: &Path, bin: &Path, output: Option<&OsStr>, umask: u32) -> (Command, u32) {
    let Some(output) = output.filter(|v| !v.is_empty()) else {
        return (Command::new(OMARCHY), umask);
    };
    match setup(store, Path::new(output), &bin.join("capture-hook"), umask) {
        Ok(command) => (command, 0o077),
        Err(e) => {
            eprintln!("capture receipt unavailable: {e}");
            (Command::new(OMARCHY), umask)
        }
    }
}

/// Exact dispatch: capture (no arguments). Preserve native capture when the
/// user leaves destination selection to Omasnap's own Qt settings. `umask`
/// is the one the helper started with.
pub fn command(store: &Path, bin: &Path, umask: u32, output: Option<&OsStr>) -> Command {
    foamy_helper::process::set_umask(umask);
    let (command, mask) = plan(store, bin, output, umask);
    foamy_helper::process::set_umask(mask);
    command
}

/// Points where another writer can still change the private export name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Moment {
    Opened,
    Linked,
    Held,
}

fn publish(
    store: &Path,
    path: &Path,
    tag: &str,
    announce: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    publish_at(store, path, tag, |_| {}, announce)
}

fn publish_at(
    store: &Path,
    path: &Path,
    tag: &str,
    mut moment: impl FnMut(Moment),
    announce: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    let stage = path.parent().ok_or_else(receipt::invalid)?;
    let output = stage.parent().ok_or_else(receipt::invalid)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(receipt::invalid)?;
    if !path.is_absolute()
        || !stage
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix(PREFIX))
            .is_some_and(crate::valid_revision)
        || !name.ends_with(".png")
        || name.chars().any(char::is_control)
        || !crate::valid_revision(tag)
    {
        return Err(receipt::invalid());
    }
    let dest = directory(output)?;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let expected = receipt::tag(store, &message(stage, &dest)?, false)?;
    if expected
        .bytes()
        .zip(tag.bytes())
        .fold(0, |diff, (a, b)| diff | (a ^ b))
        != 0
    {
        return Err(receipt::invalid());
    }
    let stage_name = stage.file_name().ok_or_else(receipt::invalid)?;
    let stage_fd = File::from(rfs::openat(&dest, stage_name, flags, Mode::empty())?);
    let m = stage_fd.metadata()?;
    if m.uid() != rustix::process::geteuid().as_raw() || m.mode() & 0o077 != 0 {
        return Err(receipt::invalid());
    }
    let image = File::from(rfs::openat(
        &stage_fd,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let m = image.metadata()?;
    if !m.is_file() || m.nlink() > 1 || m.uid() != rustix::process::geteuid().as_raw() {
        return Err(receipt::invalid());
    }
    // Keep a durable name under our private stage before trying public names.
    // The editor is free to replace its export even when all public names are taken.
    let (saved, recovery) = match keep_open_export(&stage_fd, &image) {
        Ok(name) => (image, name),
        Err(e) if e.kind() == ErrorKind::NotFound && image.metadata()?.nlink() == 0 => {
            let copy = copy_of(&stage_fd, &image, &m)?;
            let name = keep_open_export(&stage_fd, &copy)?;
            (copy, name)
        }
        Err(e) => return Err(e),
    };
    saved.sync_all()?;
    stage_fd.sync_all()?;
    dest.sync_all()?;
    // Only Center-editable images need a digest. Large captures still publish.
    let limit = crate::images::MAX_IMAGE_BYTES;
    let mut bytes = Vec::new();
    let digest = if m.len() > 0 && m.len() <= limit {
        ReadAt(&saved, 0).take(limit + 1).read_to_end(&mut bytes)?;
        (bytes.len() as u64 == m.len() && bytes.starts_with(b"\x89PNG\r\n\x1a\n"))
            .then(|| crate::text::sha256_hex(&bytes))
    } else {
        None
    };
    moment(Moment::Opened);
    let report = report_candidates();
    let mut confirmed = None;
    for attempt in 0..2 {
        let path = link_free_name(&dest, output, name, &saved, report)?;
        if attempt == 0 {
            moment(Moment::Linked);
        }
        dest.sync_all()?;
        let current = saved.metadata()?;
        if (current.dev(), current.ino()) == (m.dev(), m.ino())
            && (current.len(), current.mtime(), current.mtime_nsec())
                != (m.len(), m.mtime(), m.mtime_nsec())
        {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                format!(
                    "capture changed during publication; inspect {}",
                    path.display()
                ),
            ));
        }
        match std::fs::symlink_metadata(&path) {
            Ok(public) if (public.dev(), public.ino()) == (current.dev(), current.ino()) => {
                confirmed = Some((path, current));
                break;
            }
            Ok(_) => (),
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
    }
    let (path, current) =
        confirmed.ok_or_else(|| io::Error::other("public screenshot kept changing"))?;
    let kept = release(&stage_fd, stage, name, &current, &dest, output, &mut moment)?;
    let public = std::fs::symlink_metadata(&path)?;
    if (public.dev(), public.ino()) != (current.dev(), current.ino()) {
        return Err(io::Error::other(
            "public screenshot changed; private recovery retained",
        ));
    }
    release(
        &stage_fd,
        stage,
        &recovery,
        &current,
        &dest,
        output,
        &mut |_| {},
    )?;
    stage_fd.sync_all()?;
    if let Some(kept) = kept {
        // A third export can require a second public rename during cleanup.
        dest.sync_all()?;
        eprintln!(
            "another export replaced {name} during publication; kept at {}",
            kept.display()
        );
    }
    announce(&path)?;
    if let Some(digest) = digest {
        // The receipt belongs to the pinned object, including its ctime
        // after publication. A pathname reopened later cannot substitute it.
        if let Err(e) = receipt::published(store, &path, &saved, &digest) {
            eprintln!("screenshot saved; capture receipt unavailable: {e}");
        }
    }
    // Omasnap creates the random directory on Save. Copy and Cancel never
    // create one. Nonempty directories retain any other pending export.
    match rfs::unlinkat(&dest, stage_name, rfs::AtFlags::REMOVEDIR) {
        Ok(()) | Err(rustix::io::Errno::NOTEMPTY | rustix::io::Errno::NOENT) => {}
        Err(e) => eprintln!("could not remove empty capture directory: {e}"),
    }
    Ok(path)
}

/// `name`, `name-2.png` … `name-1000.png`.
fn public_name(name: &str, index: u32) -> String {
    if index == 1 {
        name.to_owned()
    } else {
        format!("{}-{index}.png", &name[..name.len() - 4])
    }
}

/// Links the open `file` at the first free public name. The kernel resolves
/// `/proc/self/fd/N` to the open inode, so the result cannot be another file,
/// and linkat never replaces an existing name.
fn link_free_name(
    dest: &File,
    output: &Path,
    name: &str,
    file: &File,
    report: bool,
) -> io::Result<PathBuf> {
    let m = file.metadata()?;
    let source = format!("/proc/self/fd/{}", file.as_raw_fd());
    for index in 1..=1000 {
        let public = public_name(name, index);
        // The hook can locate the pinned image on either side of an interrupted
        // link. Standalone callers still receive only the confirmed public path.
        if report {
            let mut out = io::stdout().lock();
            writeln!(out, "{}:{} {index}", m.dev(), m.ino())?;
            out.flush()?;
        }
        match rfs::linkat(
            rfs::CWD,
            source.as_str(),
            dest,
            public.as_str(),
            rfs::AtFlags::SYMLINK_FOLLOW,
        ) {
            Err(rustix::io::Errno::EXIST) => continue,
            Err(e) => return Err(e.into()),
            Ok(()) => return Ok(output.join(public)),
        }
    }
    Err(io::Error::new(
        ErrorKind::AlreadyExists,
        "no free screenshot name",
    ))
}

/// The hook can find this file from the progress record even when neither
/// the chosen public name nor Omasnap's original name refers to the capture.
fn keep_open_export(stage: &File, file: &File) -> io::Result<String> {
    let stat = file.metadata()?;
    let name = format!(".foamy-saved-{}-{}.png", stat.dev(), stat.ino());
    if report_candidates() {
        let mut out = io::stdout().lock();
        writeln!(out, "{}:{} 1", stat.dev(), stat.ino())?;
        out.flush()?;
    }
    let source = format!("/proc/self/fd/{}", file.as_raw_fd());
    rfs::linkat(
        rfs::CWD,
        source.as_str(),
        stage,
        name.as_str(),
        rfs::AtFlags::SYMLINK_FOLLOW,
    )?;
    Ok(name)
}

/// An ordinary, unlinked inode cannot gain a new hard link. Copy the
/// opened version into a linkable temporary on the same filesystem.
fn copy_of(dest: &File, image: &File, m: &std::fs::Metadata) -> io::Result<File> {
    let mode = Mode::from_raw_mode(m.mode() & 0o777);
    let mut copy = File::from(rfs::openat(
        dest,
        ".",
        OFlags::RDWR | OFlags::TMPFILE | OFlags::CLOEXEC,
        mode,
    )?);
    rfs::fchmod(&copy, mode)?;
    let count = io::copy(&mut ReadAt(image, 0).take(m.len()), &mut copy)?;
    let after = image.metadata()?;
    if count != m.len()
        || (after.len(), after.mtime(), after.mtime_nsec()) != (m.len(), m.mtime(), m.mtime_nsec())
    {
        return Err(io::Error::other(
            "capture changed while making the recovery copy",
        ));
    }
    copy.sync_all()?;
    Ok(copy)
}

/// Reads a file from an offset without moving a shared cursor.
struct ReadAt<'a>(&'a File, u64);
impl Read for ReadAt<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = std::os::unix::fs::FileExt::read_at(self.0, buf, self.1)?;
        self.1 += n as u64;
        Ok(n)
    }
}

/// Removes the private name only while it still names the published inode.
/// Whatever holds the name moves first to a fresh private name, so a newer
/// export there is never deleted: it returns to its name, or, when that is
/// taken again, it is published too and its path returned.
fn release(
    stage: &File,
    stage_dir: &Path,
    name: &str,
    saved: &std::fs::Metadata,
    dest: &File,
    output: &Path,
    moment: &mut impl FnMut(Moment),
) -> io::Result<Option<PathBuf>> {
    let hold = format!(
        ".foamy-release-{}",
        &crate::text::sha256_hex(&receipt::random()?)[..32]
    );
    match rfs::renameat_with(
        stage,
        name,
        stage,
        hold.as_str(),
        rfs::RenameFlags::NOREPLACE,
    ) {
        Err(rustix::io::Errno::NOENT) => return Ok(None),
        Err(e) => return Err(e.into()),
        Ok(()) => {}
    }
    let held = rfs::statat(stage, hold.as_str(), rfs::AtFlags::SYMLINK_NOFOLLOW)?;
    if held.st_dev == saved.dev() && held.st_ino == saved.ino() {
        rfs::unlinkat(stage, hold.as_str(), rfs::AtFlags::empty())?;
        return Ok(None);
    }
    moment(Moment::Held);
    match rfs::renameat_with(
        stage,
        hold.as_str(),
        stage,
        name,
        rfs::RenameFlags::NOREPLACE,
    ) {
        Ok(()) => return Ok(None),
        Err(rustix::io::Errno::EXIST) => {}
        Err(e) => return Err(e.into()),
    }
    for index in 1..=1000 {
        let public = public_name(name, index);
        match rfs::renameat_with(
            stage,
            hold.as_str(),
            dest,
            public.as_str(),
            rfs::RenameFlags::NOREPLACE,
        ) {
            Err(rustix::io::Errno::EXIST) => continue,
            Err(e) => return Err(e.into()),
            Ok(()) => return Ok(Some(output.join(public))),
        }
    }
    Ok(Some(stage_dir.join(hold)))
}

fn report_candidates() -> bool {
    env::var_os("FOAMY_CAPTURE_PROGRESS").as_deref() == Some("1".as_ref())
}

/// Only the capture-local notification hook reaches this command. The export
/// name is data; authorization is the independent tag from launch().
pub fn publish_notification(store: &Path, path: &Path) -> io::Result<()> {
    if env::var_os("OMASNAP_SCREENSHOT_DIR")
        .as_deref()
        .map(Path::new)
        != path.parent()
    {
        return Err(receipt::invalid());
    }
    publish(
        store,
        path,
        &env::var(CAPTURE_TAG).map_err(|_| receipt::invalid())?,
        |public| {
            if report_candidates() {
                return Ok(());
            }
            let mut out = io::stdout().lock();
            writeln!(out, "{}", public.display())?;
            out.flush()
        },
    )
    .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, DirBuilder};
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt, symlink};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static N: AtomicUsize = AtomicUsize::new(0);
            let p = env::temp_dir().join(format!(
                "foamy-capture-test-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            DirBuilder::new().mode(0o700).create(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn settings(command: &Command, key: &str) -> String {
        command
            .get_envs()
            .find(|(k, _)| *k == key)
            .unwrap()
            .1
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn capture_publishes_before_notification_and_receipt_follows_only_the_verified_save() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("Pictures & Screenshots");
        let cmd = setup(
            &store,
            &output,
            Path::new("/plugin/bin/capture-hook"),
            0o022,
        )
        .unwrap();
        assert_eq!(cmd.get_program(), "/usr/bin/omasnap");
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), ["--notify"]);
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        let tag = settings(&cmd, CAPTURE_TAG);
        assert!(!stage.exists(), "cancel and copy need no export or receipt");
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let png = b"\x89PNG\r\n\x1a\nfixture";
        let digest = crate::text::sha256_hex(png);
        let private = stage.join("2026 — picture.png");
        let original = output.join("2026 — picture.png");
        fs::write(&private, png).unwrap();
        fs::write(&original, b"existing photo").unwrap();
        let path = publish(&store, &private, &tag, |_| Ok(())).unwrap();
        assert_eq!(path, output.join("2026 — picture-2.png"));
        assert_eq!(fs::read(&original).unwrap(), b"existing photo");
        assert_eq!(fs::read(&path).unwrap(), png);
        assert!(!stage.exists());
        let saved = File::open(&path).unwrap();
        let one = receipt::verified(&store, &path, &saved, &digest)
            .unwrap()
            .expect("the new published file must have a receipt");
        let two = receipt::verified(&store, &path, &saved, &digest)
            .unwrap()
            .unwrap();
        let other = output.join("other.png");
        fs::write(&other, png).unwrap();
        assert!(
            receipt::verified(&store, &other, &File::open(&other).unwrap(), &digest)
                .unwrap()
                .is_none()
        );
        fs::rename(&other, &path).unwrap();
        let next = File::open(&path).unwrap();
        assert!(
            receipt::verified(&store, &path, &next, &digest)
                .unwrap()
                .is_none(),
            "matching bytes on a different inode need confirmation"
        );
        one.renew(&next, &digest).unwrap();
        assert!(
            two.renew(&next, &digest).is_err(),
            "a stale editor must not replace the newer receipt"
        );
        assert!(
            receipt::verified(&store, &path, &next, &digest)
                .unwrap()
                .is_some()
        );
        fs::write(&path, b"new user content").unwrap();
        assert!(
            receipt::verified(
                &store,
                &path,
                &next,
                &crate::text::sha256_hex(b"new user content")
            )
            .unwrap()
            .is_none()
        );
    }

    fn mode(path: &Path) -> u32 {
        fs::symlink_metadata(path).unwrap().mode() & 0o7777
    }

    #[test]
    fn capture_keeps_the_initiating_umask_outside_private_state() {
        // Give this Linux test thread its own umask. Forking the parallel
        // runner briefly duplicated other tests' writable screenshot fds,
        // making their read-lease checks correctly report a second writer.
        // SAFETY: CLONE_FS copies this thread's filesystem context only.
        assert_eq!(unsafe { libc::unshare(libc::CLONE_FS) }, 0);
        let bin = Path::new("/plugin/bin");
        let tmp = Temp::new();
        for mask in [0o022, 0o027, 0o077] {
            let parent = tmp.0.join(format!("{mask:o}")).join("Pictures");
            let output = parent.join("Screenshots");
            let store = parent.join("state");
            foamy_helper::process::set_umask(0o077);
            let cmd = command(&store, bin, mask, Some(output.as_os_str()));
            assert_eq!(cmd.get_program(), "/usr/bin/omasnap");
            assert_eq!(settings(&cmd, UMASK), format!("{mask:04o}"));
            assert_eq!(foamy_helper::process::set_umask(0o077), 0o077);
            assert_eq!(mode(&parent), 0o777 & !mask);
            assert_eq!(mode(&output), 0o777 & !mask);
            assert_eq!(mode(&parent.join("state")), 0o700);
            assert_eq!(mode(&parent.join("state/capture.key")), 0o600);
        }
        let store = tmp.0.join("state");
        let output = tmp.0.join("writable");
        let (cmd, mask) = plan(&store, bin, None, 0o002);
        assert_eq!((cmd.get_program(), mask), (OsStr::new(OMARCHY), 0o002));
        let (cmd, mask) = plan(&store, bin, Some(OsStr::new("relative")), 0o022);
        assert_eq!((cmd.get_program(), mask), (OsStr::new(OMARCHY), 0o022));
        // A group-writable directory cannot carry publication authority.
        fs::create_dir_all(&output).unwrap();
        rfs::fchmod(directory(&output).unwrap(), Mode::from_raw_mode(0o775)).unwrap();
        let (cmd, mask) = plan(&store, bin, Some(output.as_os_str()), 0o002);
        assert_eq!((cmd.get_program(), mask), (OsStr::new(OMARCHY), 0o002));
        assert_eq!(mode(&output), 0o775);
    }

    #[test]
    fn only_filesystems_with_every_publication_primitive_stage_captures() {
        for (family, f_type, supported) in [
            ("ext4", 0xEF53, true),
            ("btrfs", 0x9123_683E, true),
            ("xfs", 0x5846_5342, true),
            ("tmpfs", 0x0102_1994, true),
            ("f2fs", 0xF2F5_2010, true),
            ("vfat", 0x4d44, false),
            ("exfat", 0x2011_BAB0, false),
            ("nfs", 0x6969, false),
            ("smb2", 0xFE53_4D42, false),
            ("fuse", 0x6573_5546, false),
            ("overlay", 0x794C_7630, false),
        ] {
            assert_eq!(publishes(f_type), supported, "{family}");
        }
        // The test directory itself is on a supported family (CI: ext4).
        let tmp = Temp::new();
        let (cmd, _) = plan(
            &tmp.0.join("state"),
            Path::new("/plugin/bin"),
            Some(tmp.0.join("out").as_os_str()),
            0o022,
        );
        assert_eq!(cmd.get_program(), "/usr/bin/omasnap");
    }

    #[test]
    fn only_private_export_authority_can_publish() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let out = tmp.0.join("pictures");
        let capture = setup(&store, &out, Path::new("/plugin/hooks"), 0o022).unwrap();
        let other = setup(&store, &out, Path::new("/plugin/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&capture, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let path = stage.join("capture.png");
        let public = out.join("capture.png");
        fs::write(&public, b"custom Save As").unwrap();
        fs::write(&path, b"private capture").unwrap();
        assert!(
            publish(&store, &path, &settings(&other, CAPTURE_TAG), |_| Ok(())).is_err(),
            "a different capture cannot authorize this export"
        );
        assert!(
            publish(
                &store,
                &public,
                &settings(&capture, CAPTURE_TAG),
                |_| Ok(())
            )
            .is_err(),
            "a public Save As must remain unreceipted"
        );
        fs::remove_file(&path).unwrap();
        symlink(&public, &path).unwrap();
        assert!(publish(&store, &path, &settings(&capture, CAPTURE_TAG), |_| Ok(())).is_err());
        assert_eq!(fs::read(&public).unwrap(), b"custom Save As");
        assert!(!store.join("capture.receipts").exists());
        fs::set_permissions(&store, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(setup(&store, &out, Path::new("/plugin/hooks"), 0o022).is_err());
    }

    #[test]
    fn simultaneous_captures_keep_both_images_and_receipts() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let ready = std::sync::Barrier::new(2);
        std::thread::scope(|threads| {
            let workers: Vec<_> = b"AB"
                .iter()
                .copied()
                .map(|byte| {
                    let (store, output, ready) = (&store, &output, &ready);
                    threads.spawn(move || {
                        let cmd = setup(store, output, Path::new("/hooks"), 0o022).unwrap();
                        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
                        DirBuilder::new().mode(0o700).create(&stage).unwrap();
                        let private = stage.join("same.png");
                        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
                        png.push(byte);
                        fs::write(&private, &png).unwrap();
                        ready.wait();
                        let public =
                            publish(store, &private, &settings(&cmd, CAPTURE_TAG), |_| Ok(()))
                                .unwrap();
                        assert_eq!(fs::read(&public).unwrap(), png);
                        assert!(
                            receipt::verified(
                                store,
                                &public,
                                &File::open(&public).unwrap(),
                                &crate::text::sha256_hex(&png)
                            )
                            .unwrap()
                            .is_some()
                        );
                        public
                    })
                })
                .collect();
            let mut paths: Vec<_> = workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .collect();
            paths.sort();
            assert_eq!(paths, [output.join("same-2.png"), output.join("same.png")]);
        });
    }

    #[test]
    fn a_new_export_at_the_private_name_survives_publication() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        let first = b"\x89PNG\r\n\x1a\nfirst capture";
        fs::write(&private, first).unwrap();
        let result = publish(&store, &private, &settings(&cmd, CAPTURE_TAG), |public| {
            // Once a public name is reported, Omasnap can reuse its export name.
            assert_eq!(fs::read(public)?, first);
            fs::write(&private, b"next export")
        });
        let saved = result.unwrap();
        assert_eq!(fs::read(saved).unwrap(), first);
        assert_eq!(fs::read(private).unwrap(), b"next export");
    }

    /// Replaces the private export name with another complete export, as a
    /// second save to the same name would (write elsewhere, rename over).
    fn replace_export(private: &Path, bytes: &[u8]) {
        let next = private.with_extension("next");
        fs::write(&next, bytes).unwrap();
        fs::rename(&next, private).unwrap();
    }

    #[test]
    fn a_replaced_private_name_keeps_both_captures_and_receipts_only_the_opened_one() {
        for when in [Moment::Opened, Moment::Linked] {
            let tmp = Temp::new();
            let store = tmp.0.join("state");
            let output = tmp.0.join("pictures");
            let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
            let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
            DirBuilder::new().mode(0o700).create(&stage).unwrap();
            let private = stage.join("shot.png");
            let first = b"\x89PNG\r\n\x1a\nopened capture";
            let second = b"\x89PNG\r\n\x1a\nreplacement export";
            fs::write(&private, first).unwrap();
            let saved = publish_at(
                &store,
                &private,
                &settings(&cmd, CAPTURE_TAG),
                |now| {
                    if now == when {
                        replace_export(&private, second);
                    }
                },
                |_| Ok(()),
            )
            .unwrap_or_else(|e| panic!("{when:?}: {e}"));
            assert_eq!(saved, output.join("shot.png"), "{when:?}");
            assert_eq!(fs::read(&saved).unwrap(), first, "{when:?}: opened bytes");
            assert_eq!(
                fs::read(&private).unwrap(),
                second,
                "{when:?}: the replacement keeps its own name for its own notification"
            );
            let opened = File::open(&saved).unwrap();
            assert!(
                receipt::verified(&store, &saved, &opened, &crate::text::sha256_hex(first))
                    .unwrap()
                    .is_some(),
                "{when:?}"
            );
            let other = File::open(&private).unwrap();
            assert!(
                receipt::verified(&store, &private, &other, &crate::text::sha256_hex(second))
                    .unwrap()
                    .is_none(),
                "{when:?}: the replacement was not verified"
            );
        }
    }

    #[test]
    fn replacing_the_public_name_preserves_both_screenshots() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        let public = output.join("shot.png");
        let first = b"\x89PNG\r\n\x1a\nfirst";
        fs::write(&private, first).unwrap();
        let saved = publish_at(
            &store,
            &private,
            &settings(&cmd, CAPTURE_TAG),
            |now| {
                if now == Moment::Linked {
                    replace_export(&public, b"concurrent save");
                }
            },
            |_| Ok(()),
        )
        .unwrap();
        assert_ne!(saved, public);
        assert_eq!(fs::read(&public).unwrap(), b"concurrent save");
        assert_eq!(fs::read(&saved).unwrap(), first);
        assert!(
            receipt::verified(
                &store,
                &saved,
                &File::open(&saved).unwrap(),
                &crate::text::sha256_hex(first)
            )
            .unwrap()
            .is_some()
        );
    }

    #[test]
    fn an_exhausted_public_directory_keeps_the_interrupted_capture_in_staging() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        fs::write(&private, b"original capture").unwrap();
        for n in 2..=1000 {
            fs::write(output.join(public_name("shot.png", n)), b"another file").unwrap();
        }
        let public = output.join("shot.png");
        let err = publish_at(
            &store,
            &private,
            &settings(&cmd, CAPTURE_TAG),
            |now| {
                if now == Moment::Linked {
                    replace_export(&public, b"newest save");
                }
            },
            |_| panic!("unconfirmed publication"),
        )
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&private).unwrap(), b"original capture");
        assert_eq!(fs::read(public).unwrap(), b"newest save");
    }

    #[test]
    fn private_replacement_with_no_public_name_preserves_the_opened_capture() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        fs::write(&private, b"first screenshot").unwrap();
        for index in 1..=1000 {
            fs::write(output.join(public_name("shot.png", index)), b"occupied").unwrap();
        }
        let err = publish_at(
            &store,
            &private,
            &settings(&cmd, CAPTURE_TAG),
            |moment| {
                if moment == Moment::Opened {
                    replace_export(&private, b"second screenshot");
                }
            },
            |_| panic!("unconfirmed publication"),
        )
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&private).unwrap(), b"second screenshot");
        assert!(
            fs::read_dir(stage)
                .unwrap()
                .flatten()
                .any(|entry| fs::read(entry.path()).unwrap() == b"first screenshot")
        );
    }

    #[test]
    fn a_default_acl_exposing_qt_stage_directories_selects_stock_capture() {
        let tmp = Temp::new();
        let output = tmp.0.join("Pictures");
        fs::create_dir(&output).unwrap();
        for (owner, group, program) in [
            (7u16, 5u16, OMARCHY),
            (5, 0, OMARCHY),
            (7, 0, "/usr/bin/omasnap"),
        ] {
            let mut acl = 2u32.to_le_bytes().to_vec();
            for (tag, permissions) in [(1u16, owner), (4, group), (32, 0)] {
                acl.extend(tag.to_le_bytes());
                acl.extend(permissions.to_le_bytes());
                acl.extend(u32::MAX.to_le_bytes());
            }
            rfs::setxattr(
                &output,
                "system.posix_acl_default",
                &acl,
                rfs::XattrFlags::empty(),
            )
            .unwrap();
            let (cmd, mask) = plan(
                &tmp.0.join("state"),
                Path::new("/plugin/bin"),
                Some(output.as_os_str()),
                0o022,
            );
            assert_eq!(cmd.get_program(), program);
            assert_eq!(mask, if program == OMARCHY { 0o022 } else { 0o077 });
            assert_eq!(fs::read_dir(&output).unwrap().count(), 0);
        }
    }

    #[test]
    fn newly_created_screenshot_folders_keep_inherited_group_write() {
        let tmp = Temp::new();
        let mut acl = 2u32.to_le_bytes().to_vec();
        for (tag, permissions) in [(1u16, 7u16), (4, 7), (32, 0)] {
            acl.extend(tag.to_le_bytes());
            acl.extend(permissions.to_le_bytes());
            acl.extend(u32::MAX.to_le_bytes());
        }
        rfs::setxattr(
            &tmp.0,
            "system.posix_acl_default",
            &acl,
            rfs::XattrFlags::empty(),
        )
        .unwrap();
        let output = tmp.0.join("Pictures/Screenshots");
        let (cmd, _) = plan(
            &tmp.0.join("state"),
            Path::new("/plugin/bin"),
            Some(output.as_os_str()),
            0o022,
        );
        assert_eq!(cmd.get_program(), OMARCHY);
        assert_eq!(mode(&output), 0o770);
        assert_eq!(mode(output.parent().unwrap()), 0o770);
    }

    #[test]
    fn new_screenshot_directories_honor_the_parent_default_acl() {
        let tmp = Temp::new();
        // Linux POSIX default ACL, version 2, with only owner permissions.
        let mut acl = 2u32.to_le_bytes().to_vec();
        for (tag, permissions) in [(1u16, 7u16), (4, 0), (32, 0)] {
            acl.extend(tag.to_le_bytes());
            acl.extend(permissions.to_le_bytes());
            acl.extend(u32::MAX.to_le_bytes());
        }
        rustix::fs::setxattr(
            &tmp.0,
            "system.posix_acl_default",
            &acl,
            rustix::fs::XattrFlags::empty(),
        )
        .unwrap();
        let nested = tmp.0.join("Pictures/shots");
        setup(&tmp.0.join("state"), &nested, Path::new("/hooks"), 0o022).unwrap();
        assert_eq!(mode(&nested), 0o700);
        assert_eq!(mode(nested.parent().unwrap()), 0o700);
    }

    #[test]
    fn a_write_to_the_opened_export_after_reading_gets_no_receipt() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        fs::write(&private, b"\x89PNG\r\n\x1a\nread").unwrap();
        let result = publish_at(
            &store,
            &private,
            &settings(&cmd, CAPTURE_TAG),
            |now| {
                if now == Moment::Opened {
                    let mut file = File::options().write(true).open(&private).unwrap();
                    file.write_all(b"\x89PNG\r\n\x1a\nlate").unwrap();
                    // A fixed time, so coarse timestamps cannot hide the write.
                    file.set_modified(std::time::UNIX_EPOCH).unwrap();
                }
            },
            |_| Ok(()),
        );
        assert!(result.unwrap_err().to_string().contains("inspect"));
        assert_eq!(
            fs::read(output.join("shot.png")).unwrap(),
            b"\x89PNG\r\n\x1a\nlate"
        );
        assert!(!store.join("capture.receipts").exists());
    }

    #[test]
    fn a_name_taken_twice_during_release_publishes_every_version() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        fs::write(&private, b"opened").unwrap();
        let saved = publish_at(
            &store,
            &private,
            &settings(&cmd, CAPTURE_TAG),
            |now| match now {
                Moment::Linked => replace_export(&private, b"second"),
                Moment::Held => replace_export(&private, b"third"),
                Moment::Opened => {}
            },
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(fs::read(saved).unwrap(), b"opened");
        assert_eq!(fs::read(output.join("shot-2.png")).unwrap(), b"second");
        assert_eq!(fs::read(&private).unwrap(), b"third");
    }

    #[test]
    fn interrupted_publication_keeps_recoverable_bytes() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let cmd = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let stage = PathBuf::from(settings(&cmd, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let private = stage.join("shot.png");
        fs::write(&private, b"private image").unwrap();
        let result = publish(&store, &private, &settings(&cmd, CAPTURE_TAG), |_| {
            Err(ErrorKind::BrokenPipe.into())
        });
        assert!(result.is_err());
        assert!(
            !private.exists(),
            "the completed move vacated the private name"
        );
        assert_eq!(fs::read(output.join("shot.png")).unwrap(), b"private image");
        assert!(!store.join("capture.receipts").exists());
    }

    #[test]
    fn reaching_the_receipt_limit_expires_only_the_oldest() {
        let tmp = Temp::new();
        let store = tmp.0.join("state");
        let output = tmp.0.join("pictures");
        let capture = setup(&store, &output, Path::new("/hooks"), 0o022).unwrap();
        let old_path = output.join("old.png");
        fs::write(&old_path, b"old").unwrap();
        let old = File::open(&old_path).unwrap();
        let digest = crate::text::sha256_hex(b"old");
        receipt::published(&store, &old_path, &old, &digest).unwrap();
        let ledger = store.join("capture.receipts");
        let mut state = fs::read_to_string(&ledger).unwrap();
        for i in 1..1000 {
            state.push_str(&format!("{i:064x} 1 1 1 1 {digest}\n"));
        }
        fs::write(&ledger, state).unwrap();
        assert!(
            receipt::verified(&store, &old_path, &old, &digest)
                .unwrap()
                .is_some()
        );
        let stage = PathBuf::from(settings(&capture, "OMASNAP_SCREENSHOT_DIR"));
        DirBuilder::new().mode(0o700).create(&stage).unwrap();
        let shot = stage.join("new.png");
        fs::write(&shot, b"\x89PNG\r\n\x1a\nnew").unwrap();
        publish(&store, &shot, &settings(&capture, CAPTURE_TAG), |_| Ok(())).unwrap();
        assert!(
            receipt::verified(&store, &old_path, &old, &digest)
                .unwrap()
                .is_none()
        );
        assert_eq!(fs::read_to_string(&ledger).unwrap().lines().count(), 1000);
    }
}
