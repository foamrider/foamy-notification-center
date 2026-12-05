//! Linux same-directory screenshot publication. The caller owns authorization,
//! the pinned parent, a durable private edited copy and a recovery record.
//! One finite helper invocation owns the filesystem calls and its deadline.

use std::ffi::OsStr;
use std::fs::{File, Metadata, Permissions};
use std::io::{self, Read, Seek, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};

use rustix::fs::{self, AtFlags, Mode, OFlags, RenameFlags};

use crate::{images::MAX_IMAGE_BYTES, text::sha256_hex};

/// The output PNG can be larger than the original accepted by ingest.
const MAX_EDIT_BYTES: usize = 32 * 1024 * 1024;

pub struct OpenedVersion<'a> {
    pub dev: u64,
    pub ino: u64,
    pub ctime: i64,
    pub ctime_nsec: i64,
    pub sha256: &'a str,
}

fn stale() -> io::Error {
    io::Error::from_raw_os_error(libc::ESTALE)
}

fn component(name: &OsStr) -> io::Result<()> {
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || bytes == b"."
        || bytes == b".."
        || bytes.contains(&b'/')
        || bytes.contains(&0)
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(())
}

fn pin(parent: &File, name: &OsStr) -> io::Result<File> {
    component(name)?;
    Ok(fs::openat(
        parent,
        name,
        OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?
    .into())
}

fn fd_path(file: &File) -> String {
    format!("/proc/self/fd/{}", file.as_raw_fd())
}

impl OpenedVersion<'_> {
    fn check(&self, metadata: &Metadata) -> io::Result<()> {
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.len() > MAX_IMAGE_BYTES
            || metadata.dev() != self.dev
            || metadata.ino() != self.ino
            || metadata.ctime() != self.ctime
            || metadata.ctime_nsec() != self.ctime_nsec
        {
            return Err(stale());
        }
        Ok(())
    }
}

fn check_digest(file: &mut File, expected: &str) -> io::Result<()> {
    file.rewind()?;
    let mut bytes = Vec::new();
    Read::by_ref(file)
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES || sha256_hex(&bytes) != expected {
        return Err(stale());
    }
    file.rewind()?;
    Ok(())
}

/// Reopen only the verified regular inode, never a substituted FIFO or device.
/// The returned descriptor is a snapshot of identity, not a lock on the name.
pub fn open_verified(
    parent: &File,
    name: &OsStr,
    expected: &OpenedVersion<'_>,
) -> io::Result<File> {
    let pinned = pin(parent, name)?;
    expected.check(&pinned.metadata()?)?;
    let mut file = File::open(fd_path(&pinned))?;
    check_digest(&mut file, expected.sha256)?;
    expected.check(&pin(parent, name)?.metadata()?)?;
    Ok(file)
}

fn fcntl(file: &File, cmd: libc::c_int, arg: libc::c_int) -> io::Result<libc::c_int> {
    // SAFETY: each command used below accepts an integer and borrows this fd.
    let result = unsafe { libc::fcntl(file.as_raw_fd(), cmd, arg) };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}

pub(super) fn read_lease(file: &File) -> io::Result<()> {
    // Linux F_SETSIG is 10 on the supported x86_64 and aarch64 targets.
    // SIGURG is ignored by default. Poll F_GETLEASE to detect pending breaks
    // without changing signal disposition. Closing the fd releases the lease.
    const F_SETSIG: libc::c_int = 10;
    fcntl(file, F_SETSIG, libc::SIGURG)?;
    fcntl(file, libc::F_SETLEASE, libc::F_RDLCK)?;
    Ok(())
}

pub(super) fn check_lease(file: &File) -> io::Result<()> {
    if fcntl(file, libc::F_GETLEASE, 0)? != libc::F_RDLCK {
        return Err(stale());
    }
    Ok(())
}

fn stage(parent: &File, original: &File, edited: &[u8]) -> io::Result<File> {
    let meta = original.metadata()?;
    // Never grant access via the replacement that the original denied.
    // Preserve ordinary DAC exactly; decline special modes and xattrs (ACLs,
    // security labels, capabilities, etc.) rather than guessing their policy.
    if edited.is_empty() || edited.len() > MAX_EDIT_BYTES {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    if meta.mode() & 0o7000 != 0 || meta.mode() & 0o200 == 0 || fs::flistxattr_query(original)? != 0
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut tmp: File = fs::openat(
        parent,
        ".",
        OFlags::TMPFILE | OFlags::RDWR | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )?
    .into();
    let created = tmp.metadata()?;
    if meta.uid() != created.uid() || meta.gid() != created.gid() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    tmp.write_all(edited)?;
    tmp.set_permissions(Permissions::from_mode(meta.mode() & 0o777))?;
    if fs::flistxattr_query(&tmp)? != 0
        || fs::ioctl_getflags(original)? != fs::ioctl_getflags(&tmp)?
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    tmp.sync_all()?;
    File::open(fd_path(&tmp))
}

struct Prepared<'a> {
    parent: &'a File,
    name: &'a OsStr,
    recovery: &'a OsStr,
    original: File,
    staged: File,
    observed: Metadata,
    parent_path: std::path::PathBuf,
    changes: std::os::fd::OwnedFd,
}

impl Prepared<'_> {
    fn validate_claim(&self, published: bool) -> io::Result<()> {
        let found = pin(self.parent, self.recovery)?.metadata()?;
        let old = &self.observed;
        // Moving into recovery sets ctime. The read lease protects contents.
        // Check identity and access policy on the actual claimed entry.
        if found.dev() != old.dev()
            || found.ino() != old.ino()
            || found.nlink() != 1
            || found.mode() != old.mode()
            || found.uid() != old.uid()
            || found.gid() != old.gid()
            || found.len() != old.len()
            || found.mtime() != old.mtime()
            || found.mtime_nsec() != old.mtime_nsec()
            || std::fs::read_link(fd_path(self.parent))? != self.parent_path
        {
            return Err(stale());
        }
        // Metadata notifications cover e.g. chmod while the lease protects
        // bytes; overflow or a removed watch also means we cannot certify Save.
        let mut buf = [std::mem::MaybeUninit::uninit(); 512];
        let mut events = fs::inotify::Reader::new(&self.changes, &mut buf);
        for _ in 0..256 {
            let event = match events.next() {
                Ok(event) => event,
                Err(rustix::io::Errno::AGAIN) => return check_lease(&self.original),
                Err(error) => return Err(error.into()),
            };
            let Some(name) = event.file_name() else {
                return Err(stale());
            };
            let flags = event.events();
            use fs::inotify::ReadFlags;
            // Our claim moves the target out and the recovery name in. Our
            // publication creates the target. Any other movement of these
            // names can denote a concurrent save followed by a move or delete.
            let own_target_event = if published {
                ReadFlags::CREATE
            } else {
                ReadFlags::MOVED_FROM
            };
            if (name.to_bytes() == self.name.as_bytes() && flags != own_target_event)
                || (name.to_bytes() == self.recovery.as_bytes() && flags != ReadFlags::MOVED_TO)
            {
                return Err(io::Error::from_raw_os_error(libc::ECANCELED));
            }
        }
        Err(io::Error::from_raw_os_error(libc::ECANCELED))
    }

    fn claim(&self, expected: &OpenedVersion<'_>) -> io::Result<()> {
        expected.check(&pin(self.parent, self.name)?.metadata()?)?;
        check_lease(&self.original)?;
        if std::fs::read_link(fd_path(self.parent))? != self.parent_path {
            return Err(stale());
        }
        fs::renameat_with(
            self.parent,
            self.name,
            self.parent,
            self.recovery,
            RenameFlags::NOREPLACE,
        )?;
        Ok(())
    }

    fn install(mut self, expected: &OpenedVersion<'_>) -> io::Result<File> {
        let mut publish = || -> io::Result<()> {
            // Persist the claimed name before making the edit visible. The
            // caller's journal and durable edit also survive a stopped helper.
            self.parent.sync_all()?;
            check_digest(&mut self.original, expected.sha256)?;
            self.validate_claim(false)?;
            fs::linkat(
                fs::CWD,
                fd_path(&self.staged),
                self.parent,
                self.name,
                AtFlags::SYMLINK_FOLLOW,
            )?;
            Ok(())
        };
        if let Err(error) = publish() {
            if error.raw_os_error() == Some(libc::ECANCELED) {
                // The user may have deliberately moved/deleted a later save.
                // Retain the claimed inode without recreating the target.
                return Err(error);
            }
            // Never overwrite a screenshot saved while the name was vacant.
            // If restore fails, both the recovery name and private edit stay.
            match fs::renameat_with(
                self.parent,
                self.recovery,
                self.parent,
                self.name,
                RenameFlags::NOREPLACE,
            ) {
                Ok(()) => self.parent.sync_all()?,
                Err(rustix::io::Errno::EXIST) => (),
                Err(restore) => {
                    return Err(io::Error::other(format!(
                        "publication failed ({error}), recovery failed ({restore})"
                    )));
                }
            }
            return Err(error);
        }
        self.parent.sync_all()?;
        self.validate_claim(true)?;
        let installed = pin(self.parent, self.name)?.metadata()?;
        let staged = self.staged.metadata()?;
        if installed.dev() != staged.dev()
            || installed.ino() != staged.ino()
            || installed.nlink() != 1
            || installed.mode() != self.observed.mode()
            || installed.uid() != self.observed.uid()
            || installed.gid() != self.observed.gid()
        {
            return Err(stale());
        }
        check_lease(&self.staged)?;
        // A separate description releases the staging lease on return.
        File::open(fd_path(&self.staged))
    }
}

fn prepare<'a>(
    parent: &'a File,
    name: &'a OsStr,
    recovery: &'a OsStr,
    expected: &OpenedVersion<'_>,
    edited: &[u8],
) -> io::Result<Prepared<'a>> {
    // The recovery protocol relies on local leases and rename durability.
    // Remote servers may have committed a rename even when the client sees an error.
    let kind = fs::fstatfs(parent)?.f_type as u64;
    if ![
        libc::BTRFS_SUPER_MAGIC as u64,
        libc::EXT4_SUPER_MAGIC as u64,
        libc::XFS_SUPER_MAGIC as u64,
        libc::TMPFS_MAGIC as u64,
    ]
    .contains(&kind)
    {
        return Err(io::ErrorKind::Unsupported.into());
    }
    component(recovery)?;
    if recovery == name {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let parent_path = std::fs::read_link(fd_path(parent))?;
    let original = open_verified(parent, name, expected)?;
    read_lease(&original)?;
    original.sync_all()?;
    let changes =
        fs::inotify::init(fs::inotify::CreateFlags::CLOEXEC | fs::inotify::CreateFlags::NONBLOCK)?;
    use fs::inotify::WatchFlags;
    fs::inotify::add_watch(
        &changes,
        fd_path(&original),
        WatchFlags::ATTRIB | WatchFlags::MODIFY | WatchFlags::DELETE_SELF,
    )?;
    fs::inotify::add_watch(
        &changes,
        fd_path(parent),
        WatchFlags::MOVED_FROM
            | WatchFlags::MOVED_TO
            | WatchFlags::CREATE
            | WatchFlags::DELETE
            | WatchFlags::MOVE_SELF
            | WatchFlags::DELETE_SELF,
    )?;
    let staged = stage(parent, &original, edited)?;
    read_lease(&staged)?;
    let observed = original.metadata()?;
    expected.check(&observed)?;
    Ok(Prepared {
        parent,
        name,
        recovery,
        original,
        staged,
        observed,
        parent_path,
        changes,
    })
}

/// Publish only after the caller has durably recorded the target, the unique
/// sibling recovery name, and the path to its independent edited copy. Never
/// retry with a different recovery name on the same authorization. A returned
/// error can follow publication (e.g. fsync failure); inspect all three paths.
/// Success keeps the previous inode at the recovery name. No path is unlinked.
pub fn publish(
    parent: &File,
    name: &OsStr,
    recovery_name: &OsStr,
    expected: &OpenedVersion<'_>,
    edited: &[u8],
    on_claim: impl FnOnce(),
) -> io::Result<File> {
    let prepared = prepare(parent, name, recovery_name, expected, edited)?;
    prepared.claim(expected)?;
    on_claim();
    prepared.install(expected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs as disk;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, symlink};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    const BEFORE: &[u8] = b"captured fixture";
    const EDIT: &[u8] = b"edited fixture";
    const OTHER: &[u8] = b"separate save";

    struct Fixture {
        home: PathBuf,
        parent: File,
        digest: String,
        opened: Metadata,
    }

    impl Fixture {
        fn new() -> Self {
            static SEQ: AtomicU32 = AtomicU32::new(0);
            let home = std::env::temp_dir().join(format!(
                "nc-shot-test-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            disk::DirBuilder::new().mode(0o700).create(&home).unwrap();
            let parent = File::open(&home).unwrap();
            let path = home.join("shot");
            disk::write(&path, BEFORE).unwrap();
            disk::set_permissions(&path, Permissions::from_mode(0o640)).unwrap();
            let opened = path.metadata().unwrap();
            Self {
                home,
                parent,
                digest: sha256_hex(BEFORE),
                opened,
            }
        }
        fn version(&self) -> OpenedVersion<'_> {
            OpenedVersion {
                dev: self.opened.dev(),
                ino: self.opened.ino(),
                ctime: self.opened.ctime(),
                ctime_nsec: self.opened.ctime_nsec(),
                sha256: &self.digest,
            }
        }
        fn publish(&self) -> io::Result<File> {
            publish(
                &self.parent,
                "shot".as_ref(),
                "previous".as_ref(),
                &self.version(),
                EDIT,
                || (),
            )
        }
        fn prepared(&self) -> Prepared<'_> {
            prepare(
                &self.parent,
                "shot".as_ref(),
                "previous".as_ref(),
                &self.version(),
                EDIT,
            )
            .unwrap()
        }
        fn bytes(&self, name: &str) -> Vec<u8> {
            disk::read(self.home.join(name)).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            disk::remove_dir_all(&self.home).unwrap();
        }
    }

    #[test]
    fn save_updates_the_name_with_the_same_permissions_and_returns_the_published_inode() {
        let f = Fixture::new();
        let mut result = f.publish().unwrap();
        let mut data = Vec::new();
        result.read_to_end(&mut data).unwrap();
        assert_eq!(data, EDIT);
        assert_eq!(f.bytes("shot"), EDIT);
        let installed = f.home.join("shot").metadata().unwrap();
        assert_eq!(result.metadata().unwrap().ino(), installed.ino());
        assert_eq!(installed.mode() & 0o7777, 0o640);
        assert_eq!(f.bytes("previous"), BEFORE);
        assert!(
            f.publish().is_err(),
            "stale retry must not replace the installed file"
        );
    }

    #[test]
    fn verifier_requires_the_opened_identity_ctime_and_bytes() {
        let f = Fixture::new();
        for version in [
            OpenedVersion {
                dev: 0,
                ..f.version()
            },
            OpenedVersion {
                ino: 0,
                ..f.version()
            },
            OpenedVersion {
                ctime: -1,
                ..f.version()
            },
            OpenedVersion {
                ctime_nsec: -1,
                ..f.version()
            },
            OpenedVersion {
                sha256: "changed",
                ..f.version()
            },
        ] {
            assert_eq!(
                open_verified(&f.parent, "shot".as_ref(), &version)
                    .unwrap_err()
                    .raw_os_error(),
                Some(libc::ESTALE)
            );
        }
        disk::rename(f.home.join("shot"), f.home.join("moved")).unwrap();
        symlink("moved", f.home.join("shot")).unwrap();
        assert!(f.publish().is_err());
        assert_eq!(
            disk::read_link(f.home.join("shot")).unwrap(),
            PathBuf::from("moved")
        );
        assert_eq!(f.bytes("moved"), BEFORE);
    }

    #[test]
    fn save_declines_an_open_writer_or_an_occupied_recovery_name() {
        let f = Fixture::new();
        let writer = disk::OpenOptions::new()
            .write(true)
            .open(f.home.join("shot"))
            .unwrap();
        assert!(
            f.publish().is_err(),
            "writer might still update its open inode"
        );
        drop(writer);
        disk::write(f.home.join("previous"), OTHER).unwrap();
        assert!(f.publish().is_err());
        assert_eq!(f.bytes("shot"), BEFORE);
        assert_eq!(f.bytes("previous"), OTHER);
    }

    #[test]
    fn newer_save_between_claim_and_install_keeps_its_name() {
        let f = Fixture::new();
        let edit = f.prepared();
        edit.claim(&f.version()).unwrap();
        disk::write(f.home.join("shot"), OTHER).unwrap();
        assert!(edit.install(&f.version()).is_err());
        assert_eq!(f.bytes("shot"), OTHER);
        assert_eq!(f.bytes("previous"), BEFORE);
    }

    #[test]
    fn pending_writer_at_recovery_restores_original_and_reports_conflict() {
        let f = Fixture::new();
        let edit = f.prepared();
        edit.claim(&f.version()).unwrap();
        let attempt = disk::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(f.home.join("previous"));
        assert_eq!(attempt.unwrap_err().kind(), io::ErrorKind::WouldBlock);
        assert!(edit.install(&f.version()).is_err());
        assert_eq!(f.bytes("shot"), BEFORE);
        assert!(!f.home.join("previous").exists());
    }

    #[test]
    fn if_claim_moved_a_different_entry_it_is_restored_without_following_it() {
        let f = Fixture::new();
        let edit = f.prepared();
        disk::rename(f.home.join("shot"), f.home.join("moved")).unwrap();
        symlink("moved", f.home.join("shot")).unwrap();
        // Model what the kernel moved if a different save won immediately
        // before the claim syscall, after the final name/ctime observation.
        disk::rename(f.home.join("shot"), f.home.join("previous")).unwrap();
        assert!(edit.install(&f.version()).is_err());
        assert_eq!(
            disk::read_link(f.home.join("shot")).unwrap(),
            PathBuf::from("moved")
        );
        assert_eq!(f.bytes("moved"), BEFORE);
    }
    #[test]
    fn an_interruption_after_claim_keeps_both_versions_for_recovery() {
        let f = Fixture::new();
        disk::write(f.home.join("editor-output"), EDIT).unwrap();
        let prepared = f.prepared();
        prepared.claim(&f.version()).unwrap();
        drop(prepared); // A stopped helper cannot run rollback.
        assert!(
            f.publish().is_err(),
            "retry cannot treat a missing target as permission to install"
        );
        assert_eq!(f.bytes("previous"), BEFORE);
        assert_eq!(f.bytes("editor-output"), EDIT);
        assert!(!f.home.join("shot").exists());
    }

    #[test]
    fn a_permission_change_during_claim_is_preserved() {
        let f = Fixture::new();
        let edit = f.prepared();
        edit.claim(&f.version()).unwrap();
        disk::set_permissions(f.home.join("previous"), Permissions::from_mode(0o400)).unwrap();
        assert!(edit.install(&f.version()).is_err());
        assert_eq!(f.bytes("shot"), BEFORE);
        assert_eq!(
            f.home.join("shot").metadata().unwrap().mode() & 0o777,
            0o400
        );
    }

    #[test]
    fn a_parent_move_does_not_redirect_the_edit_into_a_new_directory() {
        let f = Fixture::new();
        let folder = f.home.join("pictures");
        disk::create_dir(&folder).unwrap();
        disk::rename(f.home.join("shot"), folder.join("shot")).unwrap();
        let parent = File::open(&folder).unwrap();
        let metadata = folder.join("shot").metadata().unwrap();
        let version = OpenedVersion {
            ctime: metadata.ctime(),
            ctime_nsec: metadata.ctime_nsec(),
            ..f.version()
        };
        let edit = prepare(
            &parent,
            "shot".as_ref(),
            "previous".as_ref(),
            &version,
            EDIT,
        )
        .unwrap();
        disk::rename(&folder, f.home.join("old")).unwrap();
        disk::create_dir(&folder).unwrap();
        disk::write(folder.join("shot"), OTHER).unwrap();
        assert!(edit.claim(&version).is_err());
        assert_eq!(f.bytes("pictures/shot"), OTHER);
        assert_eq!(f.bytes("old/shot"), BEFORE);
    }
    #[test]
    fn a_newer_save_moved_away_during_claim_is_not_recreated() {
        let f = Fixture::new();
        let edit = f.prepared();
        edit.claim(&f.version()).unwrap();
        disk::write(f.home.join("shot"), OTHER).unwrap();
        disk::rename(f.home.join("shot"), f.home.join("moved")).unwrap();
        assert!(edit.install(&f.version()).is_err());
        assert!(!f.home.join("shot").exists());
        assert_eq!(f.bytes("moved"), OTHER);
        assert_eq!(f.bytes("previous"), BEFORE);
    }
}
