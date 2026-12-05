//! Retained copies of sender images, normalized to one PNG before the shell
//! ever decodes them (compressed byte limits alone do not bound a decoder).
//!
//! A copy is at most 5 MiB read from the sender file (5 s), its type comes
//! from `file -bL --mime-type` (2 s), and ImageMagick converts it under the
//! plugin's `bin/policy.xml` (`MAGICK_CONFIGURE_PATH`) with no core dumps,
//! 512 MiB of address space, 10 MiB files, a 5 s deadline and a kill of its
//! whole process group. SVG is rendered by librsvg from standard input in an
//! empty working directory, so it cannot reach neighbouring files.

use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use foamy_helper::child::Bounded;
use foamy_helper::fs::{ensure_private_dir, read_file_limited, write_atomic};
use foamy_helper::process::Resource;
use rustix::fs::OFlags;

use crate::sender::{self, READ_DEADLINE, SenderFiles};
use crate::text;

/// Largest sender file and largest converted PNG.
pub const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const MIME_DEADLINE: Duration = Duration::from_secs(2);
const CONVERT_DEADLINE: Duration = Duration::from_secs(5);
/// Time allowed to read the original for a click.
const CHECK_DEADLINE: Duration = Duration::from_secs(2);
/// `ulimit -v 524288` (KiB) and `ulimit -f 10240` (KiB).
const ADDRESS_SPACE: u64 = 524_288 * 1024;
const FILE_SIZE: u64 = 10_240 * 1024;

pub struct Images<'a> {
    /// `$store/images`.
    pub dir: &'a str,
    /// The plugin's `bin/`, which holds `policy.xml`.
    pub policy_dir: &'a str,
    pub sender: SenderFiles,
}

/// Open and check the descriptor in the sender worker. Ingestion follows links;
/// checking a clicked original also requires NOFOLLOW and a single hard link.
fn read_regular_file(
    path: &str,
    limit: u64,
    flags: OFlags,
    one_link: bool,
) -> io::Result<(Vec<u8>, Metadata)> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags((flags | OFlags::NONBLOCK | OFlags::NOCTTY).bits() as i32)
        .open(path)?;
    let stat = file.metadata()?;
    if !stat.is_file() || (one_link && stat.nlink() != 1) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut data = Vec::new();
    file.take(limit).read_to_end(&mut data)?;
    Ok((data, stat))
}

/// An original a viewer or editor opens exactly as named: absolute, a
/// picture name without control characters (C1 too) or U+FFFD (which
/// the opener refuses: it is what jq reads from bytes that are not
/// UTF-8), no `.` or `..`
/// component (viewers collapse `link/..` by name, the kernel through the
/// link) and no empty one (Qt reads `//host/…` as a host and `///…` as
/// no file), outside this store, whose copies an editor must not change,
/// and not through `/proc` or `/dev` (`/proc/self/cwd/…`, `/dev/fd/…`
/// name another file in each process), also by a link to them: no
/// leading part of the path resolves into either.
fn plain_original(store: &Path, file: &str) -> bool {
    let process_relative = |path: &Path| path.starts_with("/proc") || path.starts_with("/dev");
    file.starts_with('/')
        && !file
            .chars()
            .any(|c| c.is_control() || c == char::REPLACEMENT_CHARACTER)
        && !file[1..]
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        && text::preview_path(file)
        && !Path::new(file).ancestors().any(|part| {
            process_relative(part)
                || fs::canonicalize(part).is_ok_and(|real| process_relative(&real))
        })
        && fs::canonicalize(file).is_ok_and(|real| !real.starts_with(store))
}

/// All sender path checks and the bounded read share the click deadline.
pub fn verified_original(
    store: &Path,
    file: String,
    digest: &str,
) -> Option<(String, Vec<u8>, Metadata)> {
    if digest.len() != 64 {
        return None;
    }
    let store = store.to_owned();
    let (real, bytes, metadata) = sender::run(CHECK_DEADLINE, move || {
        if !fs::symlink_metadata(&file).ok()?.is_file() || !plain_original(&store, &file) {
            return None;
        }
        let real = fs::canonicalize(file)
            .ok()?
            .into_os_string()
            .into_string()
            .ok()?;
        if !plain_original(&store, &real) {
            return None;
        }
        let (bytes, metadata) =
            read_regular_file(&real, MAX_IMAGE_BYTES + 1, OFlags::NOFOLLOW, true).ok()?;
        Some((real, bytes, metadata))
    })??;
    (bytes.len() as u64 <= MAX_IMAGE_BYTES && text::sha256_hex(&bytes) == digest)
        .then_some((real, bytes, metadata))
}

fn write_private(path: &str, data: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(OFlags::NOFOLLOW.bits() as i32)
        .open(path)?;
    file.write_all(data)
}

fn size(path: &str) -> Option<u64> {
    fs::metadata(path).ok().map(|m| m.len())
}

/// An empty private directory for librsvg (`mktemp -d`).
fn scratch_dir() -> Option<String> {
    let base = std::env::temp_dir();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    for attempt in 0..32u32 {
        let name = format!("tmp.nc{}-{:08x}{attempt}", std::process::id(), nanos);
        let path = base.join(name);
        if fs::DirBuilder::new().mode(0o700).create(&path).is_ok() {
            return Some(path.to_string_lossy().into_owned());
        }
    }
    None
}

fn which(program: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|paths| {
        std::env::split_paths(&paths).any(|dir| {
            let candidate = dir.join(program);
            fs::metadata(&candidate).is_ok_and(|m| {
                m.is_file()
                    && std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o111 != 0
            })
        })
    })
}

fn raster_coder(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("PNG"),
        "image/jpeg" => Some("JPEG"),
        "image/gif" => Some("GIF"),
        "image/webp" => Some("WEBP"),
        "image/bmp" | "image/x-ms-bmp" => Some("BMP"),
        "image/vnd.microsoft.icon" | "image/x-icon" => Some("ICO"),
        _ => None,
    }
}

/// The extra pixel-cache budget is for large, 8-bit, non-interlaced truecolor
/// screenshots only. This is an admission check, not validation: the PNG coder
/// must still decode and re-encode the image under the usual process limits.
fn large_screenshot(bytes: &[u8]) -> bool {
    let Some(header) = bytes.get(..29) else {
        return false;
    };
    if &header[..16] != b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"
        || !matches!(&header[24..], [8, 2 | 6, 0, 0, 0])
    {
        return false;
    }
    let width = u32::from_be_bytes([header[16], header[17], header[18], header[19]]);
    let height = u32::from_be_bytes([header[20], header[21], header[22], header[23]]);
    (1..=8192).contains(&width)
        && (1..=8192).contains(&height)
        && (4 * 1024 * 1024..=5120 * 2160).contains(&(width * height))
}

// A full-size PNG may be larger than the 5 MiB compressed sender image.
// Each cache is limited to 16 files (or 16 editor sessions) it made, under
// the store lock; `open_cache` retires old entries.
pub(super) const MAX_OPEN_BYTES: u64 = 32 * 1024 * 1024;
pub(super) const MAX_OPEN_FILES: usize = 16;

pub fn viewer_file(store: &Path, png: &[u8]) -> io::Result<PathBuf> {
    viewer_file_with_lease(store, png, crate::replace_screenshot::read_lease)
}

pub(super) fn viewer_file_with_lease(
    store: &Path,
    png: &[u8],
    read_lease: fn(&File) -> io::Result<()>,
) -> io::Result<PathBuf> {
    let dir = store.join("viewed-images");
    ensure_private_dir(&dir)?;
    let hash = text::sha256_hex(png);
    // A viewer may save back to a path it was handed. Keep that file at its
    // name and look for a separate, verified snapshot of the archived bytes.
    let mut free = Vec::new();
    for slot in 1..=MAX_OPEN_FILES {
        let name = if slot == 1 {
            format!("{hash}.png")
        } else {
            format!("{hash}-{slot}.png")
        };
        let dest = dir.join(name);
        match fs::symlink_metadata(&dest) {
            Ok(meta) => {
                if meta.is_file() && reuse_viewer_snapshot(&dest, png, read_lease)? {
                    return Ok(dest);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => free.push(dest),
            Err(e) => return Err(e),
        }
    }
    // Search all existing slots before allocating space or evicting a snapshot.
    if !free.is_empty() {
        crate::open_cache::viewer_room(&dir, MAX_OPEN_FILES)?;
    }
    for dest in free {
        match publish_viewer_snapshot(&dest, png) {
            Ok(()) => return Ok(dest),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::ErrorKind::StorageFull.into())
}

fn reuse_viewer_snapshot(
    dest: &Path,
    png: &[u8],
    read_lease: fn(&File) -> io::Result<()>,
) -> io::Result<bool> {
    let file = match File::options()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::NOCTTY).bits() as i32)
        .open(dest)
    {
        Ok(file) => file,
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
            ) || e.raw_os_error() == Some(libc::ELOOP) =>
        {
            return Ok(false);
        }
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.len() != png.len() as u64
        || meta.mode() & 0o7777 != 0o400
        || meta.nlink() != 1
        || meta.uid() != rustix::process::geteuid().as_raw()
        || !crate::open_cache::viewer_lease(read_lease(&file))?
    {
        return Ok(false);
    }
    let mut data = Vec::with_capacity(png.len());
    (&file).take(png.len() as u64 + 1).read_to_end(&mut data)?;
    if data != png || crate::replace_screenshot::check_lease(&file).is_err() {
        return Ok(false);
    }
    let current = match fs::symlink_metadata(dest) {
        Ok(current) => current,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    if (
        current.dev(),
        current.ino(),
        current.mode(),
        current.nlink(),
    ) != (meta.dev(), meta.ino(), meta.mode(), 1)
    {
        return Ok(false);
    }
    file.set_modified(SystemTime::now())?;
    Ok(true)
}

pub(super) fn publish_viewer_snapshot(dest: &Path, png: &[u8]) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    let dir = dest.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let temp = dir.join(format!(
        ".snapshot-{}",
        text::sha256_hex(&crate::capture_receipt::random()?)
    ));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o400)
        .open(&temp)?;
    let publication = file
        .write_all(png)
        .and_then(|()| file.sync_all())
        .and_then(|()| {
            renameat_with(CWD, &temp, CWD, dest, RenameFlags::NOREPLACE).map_err(io::Error::from)
        });
    if let Err(error) = publication {
        let original = file.metadata()?;
        drop(file);
        crate::open_cache::remove_verified(&temp, |_, current| {
            Ok((
                current.dev(),
                current.ino(),
                current.ctime(),
                current.ctime_nsec(),
            ) == (
                original.dev(),
                original.ino(),
                original.ctime(),
                original.ctime_nsec(),
            ))
        })?;
        return Err(error);
    }
    File::open(dir)?.sync_all()
}

pub fn editor_file(
    store: &Path,
    png: &[u8],
    original: &Path,
    digest: &str,
    metadata: &Metadata,
) -> io::Result<PathBuf> {
    let dir = store.join("opened-images");
    ensure_private_dir(&dir)?;
    crate::open_cache::editor_room(store, &dir, MAX_OPEN_FILES)?;
    let name = format!(
        "{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let session = dir.join(name);
    fs::DirBuilder::new().mode(0o700).create(&session)?;
    let input = session.join("input.png");
    let ready = write_atomic(&input, png, 0o600)
        .and_then(|()| crate::save_back::prepare(store, original, digest, metadata, &input));
    if let Err(error) = ready {
        // The directory has not been handed to the editor yet.
        fs::remove_dir_all(session)?;
        return Err(error);
    }
    Ok(input)
}

/// ImageMagick's PNG coder accepts bytes after IEND and can ignore APNG frames.
/// Check the single-image envelope so every published pixel belongs to the decode.
fn single_png(bytes: &[u8]) -> bool {
    let Some(mut chunks) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n") else {
        return false;
    };
    while let Some((header, rest)) = chunks.split_first_chunk::<8>() {
        let size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        match &header[4..] {
            b"IEND" => return size == 0 && rest == b"\xaeB`\x82",
            b"acTL" | b"fcTL" | b"fdAT" => return false,
            _ => (),
        }
        // Skip the chunk payload and CRC. The decoder checks the image data.
        let Some(next) = rest.get(size + 4..) else {
            return false;
        };
        chunks = next;
    }
    false
}

pub fn valid_edit_export(policy_dir: &Path, bytes: &[u8]) -> bool {
    if !single_png(bytes) {
        return false;
    }
    // ImageMagick spools PNG stdin to a temporary file, including large editor exports.
    let Some(command) = Images::decoder(
        policy_dir,
        large_screenshot(bytes),
        FILE_SIZE.max(bytes.len() as u64),
    ) else {
        return false;
    };
    // Sampling forces a pixel decode while keeping the validation output small.
    // Some libpng warnings reach stderr even when ImageMagick exits successfully.
    command
        .args([
            "-regard-warnings",
            "PNG:-",
            "-sample",
            "1x1!",
            "-strip",
            "PNG:-",
        ])
        .stdin(bytes)
        .max_output(4096)
        .run()
        .is_ok_and(|out| out.success() && out.stderr.is_empty() && !out.stdout.is_empty())
}

impl Images<'_> {
    fn decoder(base: &Path, large_png: bool, file_limit: u64) -> Option<Bounded> {
        if !which("magick") {
            return None;
        }
        File::open(base.join("policy.xml")).ok()?;
        let mut command = Bounded::new("magick");
        if large_png {
            let screenshot = base.join("screenshot");
            File::open(screenshot.join("policy.xml")).ok()?;
            // Use one complete PNG-only policy. ImageMagick versions differ on
            // which memory limit wins when two configuration directories set it.
            command = command
                .env("MAGICK_CONFIGURE_PATH", screenshot)
                // Strip ancillary metadata, including the PNG timestamp that
                // -strip leaves behind. RGB color-key transparency is pixel data.
                .args([
                    "-regard-warnings",
                    "-define",
                    "png:exclude-chunk=all",
                    "-define",
                    "png:include-chunk=tRNS",
                ]);
        } else {
            command = command.env("MAGICK_CONFIGURE_PATH", base);
        }
        Some(
            command
                .timeout(CONVERT_DEADLINE)
                .rlimit(Resource::Core, 0)
                .rlimit(Resource::As, ADDRESS_SPACE)
                .rlimit(Resource::Fsize, file_limit),
        )
    }

    /// Only these raster coders can read a click. Both identification and
    /// conversion consume the same private bytes taken from the open file.
    pub fn normalize_click(&self, bytes: Vec<u8>, cached: bool) -> Option<Vec<u8>> {
        let coder = if cached {
            "PNG"
        } else {
            let kind = Bounded::new("file")
                .args(["-b", "--mime-type", "-"])
                .stdin(bytes.clone())
                .max_output(256)
                .timeout(MIME_DEADLINE)
                .run()
                .ok()?;
            if !kind.success() {
                return None;
            }
            raster_coder(kind.stdout_lossy().trim())?
        };
        let large_png = !cached && coder == "PNG" && large_screenshot(&bytes);
        let mut command = Self::decoder(Path::new(self.policy_dir), large_png, FILE_SIZE)?.args([
            &format!("{coder}:-[0]"),
            "-auto-orient",
            "-strip",
        ]);
        if large_png {
            // Re-encode with the decoded bit depth and color type. Choosing a
            // palette or adding an alpha channel requires another full-size cache.
            command = command.args(["-define", "png:format=png00"]);
        }
        let converted = command
            .arg("PNG:-")
            .stdin(bytes)
            .max_output(MAX_OPEN_BYTES as usize)
            .run()
            .ok()?;
        (converted.success() && !converted.stdout.is_empty()).then_some(converted.stdout)
    }

    /// `resize_preview`: converts `source` (a private copy) into the PNG `dest`.
    fn convert(&self, coder: &str, source: &str, dest: &str, large_png: bool) -> bool {
        let Some(command) = Self::decoder(Path::new(self.policy_dir), large_png, FILE_SIZE) else {
            return false;
        };
        let output = format!("PNG:{dest}");
        let ran = if coder == "RSVG" {
            let Some(scratch) = scratch_dir() else {
                return false;
            };
            let ran = match fs::read(source) {
                Ok(svg) => command
                    .current_dir(&scratch)
                    .stdin(svg)
                    .args([
                        "-background",
                        "none",
                        "RSVG:-[0]",
                        "-auto-orient",
                        "-resize",
                        "720x720>",
                        "-strip",
                        &output,
                    ])
                    .run(),
                Err(error) => Err(error),
            };
            let _ = fs::remove_dir(&scratch);
            ran
        } else {
            command
                .args([
                    &format!("{coder}:{source}[0]"),
                    "-auto-orient",
                    "-resize",
                    "720x720>",
                    "-strip",
                    &output,
                ])
                .run()
        };
        ran.is_ok_and(|out| out.success())
            && size(dest).is_some_and(|n| n > 0 && n <= MAX_IMAGE_BYTES)
    }

    /// `copy_image`: a normalized private copy of a sender file (a path, or
    /// a `file://` URL: [`text::sender_path`]), as a `file://` URL, or ""
    /// (with a note on standard error when the file exists but cannot be
    /// used).
    pub fn copy(&self, source: &str, key: &str, slot: &str) -> String {
        self.accept(source, key, slot).0
    }

    /// [`Images::copy`], with the SHA-256 of exactly the sender bytes it
    /// read and converted; both "" when the image is not accepted.
    pub fn accept(&self, source: &str, key: &str, slot: &str) -> (String, String, String) {
        let source = text::sender_path(source);
        let bytes = self.sender.read(READ_DEADLINE, move || {
            // Keep the pre-open check for special files and check the opened descriptor too.
            if !fs::metadata(&source).is_ok_and(|m| m.is_file()) {
                return None;
            }
            Some(read_regular_file(
                &source,
                MAX_IMAGE_BYTES + 1,
                OFlags::empty(),
                false,
            ))
        });
        let Some(Some(bytes)) = bytes else {
            return Default::default();
        };
        let dest = format!("{}/{key}-{slot}.png", self.dir);
        let temp = format!("{dest}.tmp");
        let resized = format!("{dest}.resized");
        let mut digest = String::new();
        let mut large_png = false;
        let copied = bytes
            .ok()
            .filter(|(data, _)| data.len() as u64 <= MAX_IMAGE_BYTES)
            .is_some_and(|(data, _)| {
                large_png = slot == "preview" && large_screenshot(&data);
                digest = text::sha256_hex(&data);
                write_private(&temp, &data).is_ok()
            });
        if copied {
            let mime = Bounded::new("file")
                .args(["-bL", "--mime-type", "--", &temp])
                .timeout(MIME_DEADLINE)
                .run()
                .ok()
                .filter(|out| out.success())
                .map(|out| text::cmdsub(&out.stdout_lossy()))
                .unwrap_or_default();
            let coder =
                raster_coder(&mime).unwrap_or(if mime == "image/svg+xml" && slot != "preview" {
                    "RSVG"
                } else {
                    ""
                });
            if !coder.is_empty()
                && self.convert(coder, &temp, &resized, large_png && coder == "PNG")
                && let Ok(preview_digest) = if slot == "preview" {
                    read_file_limited(Path::new(&resized), MAX_IMAGE_BYTES)
                        .map(|png| text::sha256_hex(&png))
                } else {
                    Ok(String::new())
                }
                && fs::rename(&resized, &dest).is_ok()
            {
                let _ = fs::remove_file(&temp);
                return (format!("file://{dest}"), digest, preview_digest);
            }
        }
        eprintln!(
            "notification-center: {slot}_rejected: unsupported image, decoder unavailable, or conversion limit reached; keeping notification text"
        );
        let _ = fs::remove_file(&temp);
        let _ = fs::remove_file(&resized);
        (String::new(), String::new(), String::new())
    }

    /// `archive_image`: sender files are normalized; only plain theme names
    /// pass through, and only for the app icon.
    pub fn archive(&self, source: &str, key: &str, slot: &str) -> String {
        if text::is_path(source) {
            self.copy(source, key, slot)
        } else if slot == "appIcon" && text::theme_name(source) {
            source.to_string()
        } else {
            String::new()
        }
    }
}
