//! Private capture receipts. The archive and notification sender never write here.
use foamy_helper::{fs as private, lock::FileLock};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, ErrorKind, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

const LIMIT: usize = 1000;
const ROW_BYTES: usize = 224;

pub(super) fn invalid() -> io::Error {
    io::Error::new(ErrorKind::InvalidData, "invalid capture record")
}

fn lock(store: &Path) -> io::Result<FileLock> {
    private::ensure_private_dir(store)?;
    FileLock::exclusive_within(&store.join("capture.lock"), Duration::from_secs(2))?
        .ok_or_else(|| io::Error::new(ErrorKind::WouldBlock, "capture receipts are busy"))
}

fn read_private(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    use rustix::fs::{Mode, OFlags};
    let file = File::from(rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )?);
    let m = file.metadata()?;
    if !m.is_file()
        || m.uid() != rustix::process::geteuid().as_raw()
        || m.mode() & 0o077 != 0
        || m.nlink() != 1
    {
        return Err(invalid());
    }
    foamy_helper::io::read_limited(file, limit as u64)
}

fn rows(store: &Path) -> io::Result<Vec<String>> {
    let data = match read_private(&store.join("capture.receipts"), ROW_BYTES * LIMIT) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        other => other?,
    };
    let data = std::str::from_utf8(&data).map_err(|_| invalid())?;
    if !(data.is_empty() || data.ends_with('\n'))
        || data.lines().count() > LIMIT
        || data.lines().any(|r| r.len() >= ROW_BYTES)
    {
        return Err(invalid());
    }
    Ok(data.lines().map(str::to_owned).collect())
}

fn record(path: &Path, file: &File, digest: &str) -> io::Result<String> {
    let m = file.metadata()?;
    if !crate::valid_revision(digest)
        || !path.is_absolute()
        || !m.is_file()
        || m.uid() != rustix::process::geteuid().as_raw()
        || m.nlink() != 1
    {
        return Err(invalid());
    }
    // ctime also invalidates a later file that reuses the device and inode.
    Ok(format!(
        "{} {} {} {} {} {digest}",
        crate::text::sha256_hex(path.as_os_str().as_encoded_bytes()),
        m.dev(),
        m.ino(),
        m.ctime(),
        m.ctime_nsec()
    ))
}

fn replace(
    store: &Path,
    expected: Option<&str>,
    path: &Path,
    file: &File,
    digest: &str,
) -> io::Result<()> {
    let _guard = lock(store)?;
    let named = fs::symlink_metadata(path)?;
    let pinned = file.metadata()?;
    if named.dev() != pinned.dev() || named.ino() != pinned.ino() {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "published screenshot has changed",
        ));
    }
    let row = record(path, file, digest)?;
    let mut all = rows(store)?;
    if expected.is_some_and(|r| !all.iter().any(|s| s == r)) {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "capture receipt has changed",
        ));
    }
    let key = row.split_once(' ').ok_or_else(invalid)?.0;
    all.retain(|r| r.split_once(' ').is_none_or(|(other, _)| other != key));
    if all.len() == LIMIT {
        all.remove(0);
    }
    all.push(row);
    private::write_atomic(
        &store.join("capture.receipts"),
        (all.join("\n") + "\n").as_bytes(),
        0o600,
    )
}

pub(super) fn published(store: &Path, path: &Path, file: &File, digest: &str) -> io::Result<()> {
    replace(store, None, path, file, digest)
}

#[derive(Debug)]
pub struct VerifiedCapture {
    store: PathBuf,
    path: PathBuf,
    row: String,
}

/// Check the open original whose bytes supplied the caller's digest.
pub fn verified(
    store: &Path,
    path: &Path,
    original: &File,
    digest: &str,
) -> io::Result<Option<VerifiedCapture>> {
    let row = record(path, original, digest)?;
    let _guard = lock(store)?;
    Ok(rows(store)?.contains(&row).then(|| VerifiedCapture {
        store: store.to_owned(),
        path: path.to_owned(),
        row,
    }))
}

impl VerifiedCapture {
    /// Renew only the receipt this edit verified. A stale editor cannot bless
    /// its result over a newer capture or save.
    pub fn renew(self, replacement: &File, digest: &str) -> io::Result<()> {
        replace(
            &self.store,
            Some(&self.row),
            &self.path,
            replacement,
            digest,
        )
    }
}

pub(super) fn random() -> io::Result<[u8; 32]> {
    let mut bytes = [0; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes)
}

// RFC 2104 HMAC-SHA-256. Only this helper holds the persistent 32-byte key.
// Qt's detached notification child receives a tag for one fresh export path.
fn hmac(key: &[u8; 32], message: &[u8]) -> String {
    let mut inner = [0x36u8; 64];
    let mut outer = [0x5cu8; 64];
    for (i, byte) in key.iter().enumerate() {
        inner[i] ^= byte;
        outer[i] ^= byte;
    }
    let digest = Sha256::new()
        .chain_update(inner)
        .chain_update(message)
        .finalize();
    format!(
        "{:x}",
        Sha256::new()
            .chain_update(outer)
            .chain_update(digest)
            .finalize()
    )
}

pub(super) fn tag(store: &Path, message: &[u8], create: bool) -> io::Result<String> {
    let _guard = lock(store)?;
    let path = store.join("capture.key");
    let key = match read_private(&path, 32) {
        Ok(bytes) => bytes.try_into().map_err(|_| invalid())?,
        Err(e) if create && e.kind() == ErrorKind::NotFound => {
            let bytes = random()?;
            private::write_atomic(&path, &bytes, 0o600)?;
            bytes
        }
        Err(e) => return Err(e),
    };
    Ok(hmac(&key, message))
}

#[cfg(test)]
mod tests {
    #[test]
    fn capture_ticket_matches_rfc4231_case_1() {
        let mut key = [0; 32];
        key[..20].fill(0x0b);
        assert_eq!(
            super::hmac(&key, b"Hi There"),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }
}
