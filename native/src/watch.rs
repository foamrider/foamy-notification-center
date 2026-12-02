//! `watch`: follow the source and the store with `inotifywait` (same argv as
//! before) and stream archived rows and events, one JSON line each.

use std::fs;
use std::io::{self, Read};
use std::os::fd::{AsFd, IntoRawFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::process::Signal;

use crate::store::{Store, print_line};
use crate::{fail, text};

const STORE_CHANGED: &str = r#"{"event":"storeChanged"}"#;

fn epoch_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

fn is_dir(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_dir())
}

/// SIGTERM or SIGINT arrived: the old script's trap stopped inotifywait and
/// let the current step finish, then the stream ended ("notification
/// watcher stopped").
static STOP: AtomicBool = AtomicBool::new(false);
/// The write end of the self-pipe that wakes the event loop's `poll`.
static WAKE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_stop(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
    let fd = WAKE.load(Ordering::SeqCst);
    if fd >= 0 {
        let byte = 1u8;
        // SAFETY: write(2) is async-signal-safe; the descriptor is a
        // non-blocking pipe this process keeps open for its lifetime.
        unsafe {
            libc::write(fd, (&raw const byte).cast(), 1);
        }
    }
}

/// Traps SIGTERM and SIGINT like the old `trap … INT TERM`; returns the
/// self-pipe's read end.
fn trap_stop() -> Option<io::PipeReader> {
    let (reader, writer) = io::pipe().ok()?;
    rustix::fs::fcntl_setfl(&writer, rustix::fs::OFlags::NONBLOCK).ok()?;
    WAKE.store(writer.into_raw_fd(), Ordering::SeqCst);
    // SAFETY: a zeroed sigaction is valid; the handler only touches atomics
    // and calls write(2). No SA_RESTART, so a blocked read or poll returns.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_stop as *const () as libc::sighandler_t;
        libc::sigemptyset(&mut action.sa_mask);
        for signal in [libc::SIGTERM, libc::SIGINT] {
            libc::sigaction(signal, &action, std::ptr::null_mut());
        }
    }
    Some(reader)
}

/// inotifywait's merged output, line by line, with a deadline per read.
struct Events {
    pipe: io::PipeReader,
    wake: Option<io::PipeReader>,
    buffer: Vec<u8>,
    eof: bool,
    ack_removals: bool,
}

enum Next {
    Line(String),
    Timeout,
    /// A stop signal arrived (handled by the caller).
    Wake,
    End,
}

impl Events {
    /// The next line; `wait` None blocks, Some(seconds) times out.
    fn next(&mut self, wait: Option<i64>) -> Next {
        loop {
            if let Some(at) = self.buffer.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=at).collect();
                return Next::Line(String::from_utf8_lossy(&line[..line.len() - 1]).into_owned());
            }
            if self.eof {
                return Next::End;
            }
            let timeout = wait.map(|s| Timespec {
                tv_sec: s.max(0) as _,
                tv_nsec: 0,
            });
            let (woken, readable, ack_ready) = {
                let stdin = io::stdin();
                let mut fds = vec![PollFd::from_borrowed_fd(self.pipe.as_fd(), PollFlags::IN)];
                if let Some(wake) = &self.wake {
                    fds.push(PollFd::from_borrowed_fd(wake.as_fd(), PollFlags::IN));
                }
                if self.ack_removals {
                    fds.push(PollFd::new(&stdin, PollFlags::IN));
                }
                match poll(&mut fds, timeout.as_ref()) {
                    Ok(0) => return Next::Timeout,
                    Ok(_) => {}
                    Err(rustix::io::Errno::INTR) => return Next::Wake,
                    Err(_) => return Next::End,
                }
                let ready = |fd: &PollFd| !fd.revents().is_empty();
                (
                    self.wake.is_some() && ready(&fds[1]),
                    ready(&fds[0]),
                    self.ack_removals && fds.last().is_some_and(ready),
                )
            };
            if woken {
                if let Some(wake) = &mut self.wake {
                    let mut drain = [0u8; 64];
                    let _ = rustix::io::read(&*wake, &mut drain);
                }
                return Next::Wake;
            }
            if ack_ready {
                // Rows are flushed under the archive lock. A request sent after
                // remove succeeds therefore follows every older row on stdout.
                let mut requests = [0u8; 256];
                match rustix::io::read(io::stdin(), &mut requests) {
                    Ok(0) => self.ack_removals = false,
                    Ok(n) => {
                        for byte in &requests[..n] {
                            if *byte == b'r' {
                                print_line(r#"{"event":"removalsDrained"}"#);
                            }
                        }
                    }
                    Err(rustix::io::Errno::INTR) => continue,
                    Err(_) => return Next::End,
                }
            }
            if !readable {
                continue;
            }
            let mut chunk = [0u8; 8192];
            match self.pipe.read(&mut chunk) {
                Ok(0) => self.eof = true,
                Ok(n) => self.buffer.extend_from_slice(&chunk[..n]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => self.eof = true,
            }
        }
    }
}

/// The running inotifywait; killed whenever the watcher ends.
struct Watcher(Child);

impl Watcher {
    /// After a stop signal: end inotifywait so the stream runs dry (once).
    fn interrupt(&mut self, done: &mut bool) {
        if STOP.load(Ordering::SeqCst) && !*done {
            *done = true;
            let _ = self.0.kill();
        }
    }

    fn stop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }

    /// The old script's `die` under `watch`: the watcher goes first.
    fn die(&mut self, message: &str) -> ! {
        self.stop();
        fail(message)
    }
}

/// `[[ $file == "$dir/"*.json ]]`.
fn source_json(file: &str, dir: &str) -> bool {
    let prefix = format!("{dir}/");
    file.len() >= prefix.len() + 5 && file.starts_with(&prefix) && file.ends_with(".json")
}

pub fn run(store: &mut Store, ack_removals: bool) -> ! {
    if let Err(message) = store.ensure() {
        fail(&message);
    }
    store.watching = true;
    let wake = trap_stop();
    // Watch only what exists; never create directories in another plugin's
    // state. A missing source directory is watched through its nearest
    // existing ancestor; when it appears, the watcher syncs and asks to be
    // restarted so the new directory gets its own watch.
    let mut watch_paths = vec![store.dir.clone()];
    let mut missing = Vec::new();
    let mut candidates = vec![
        store.src_dir.clone(),
        store.src_history.clone(),
        store.source_state_dir.clone(),
    ];
    if !store.handled.is_empty() {
        candidates.push(text::dirname(&store.handled));
    }
    candidates.push(text::dirname(&store.dnd_files[0]));
    for path in candidates {
        let mut ancestor = path.clone();
        if !is_dir(&path) {
            missing.push(path.clone());
            while !is_dir(&ancestor) && ancestor.len() > 1 && ancestor.starts_with('/') {
                ancestor = text::dirname(&ancestor);
            }
            if !is_dir(&ancestor) || ancestor == "/" {
                continue;
            }
        }
        if !watch_paths.contains(&ancestor) {
            watch_paths.push(ancestor);
        }
    }
    let (reader, writer) = match io::pipe() {
        Ok(pipe) => pipe,
        Err(_) => fail("notification watcher failed to start"),
    };
    let mut command = Command::new("inotifywait");
    command
        .env("LC_ALL", "C")
        .args([
            "-m",
            "-e",
            "close_write",
            "-e",
            "moved_to",
            "-e",
            "delete",
            "-e",
            "create",
            "-e",
            "delete_self",
            "-e",
            "move_self",
        ])
        .args(["--format", "%e|%w%f"])
        .args(&watch_paths)
        .stdin(Stdio::null());
    match writer.try_clone() {
        Ok(copy) => command.stdout(copy).stderr(writer),
        Err(_) => fail("notification watcher failed to start"),
    };
    // SAFETY: runs in the forked child before exec and only makes the prctl
    // system call (async-signal-safe, no allocation).
    unsafe {
        command.pre_exec(|| {
            rustix::process::set_parent_process_death_signal(Some(Signal::KILL))?;
            Ok(())
        });
    }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fail("inotifywait is not installed")
        }
        Err(_) => fail("notification watcher failed to start"),
    };
    drop(command);
    let mut watcher = Watcher(child);
    let mut interrupted = false;
    let mut events = Events {
        wake,
        pipe: reader,
        buffer: Vec::new(),
        eof: false,
        ack_removals,
    };
    // Establish watches before startup reconciliation so arrivals cannot fall into a gap.
    loop {
        watcher.interrupt(&mut interrupted);
        match events.next(None) {
            Next::Line(line) if line == "Watches established." => break,
            Next::Line(_) | Next::Timeout | Next::Wake => continue,
            Next::End => watcher.die("notification watcher failed to start"),
        }
    }
    if let Err(message) = crate::sync(store) {
        watcher.die(&message);
    }
    print_line(STORE_CHANGED);
    // Retention runs on a wall-clock deadline (hourly by default), not an
    // idle timeout, so steady traffic cannot starve it.
    let interval = std::env::var("NC_RETENTION_INTERVAL")
        .ok()
        .filter(|v| text::all_digits(v))
        .map(|v| text::decimal(&v))
        .filter(|&v| v > 0)
        .map_or(3600, |v| v.min(i64::MAX as i128 / 2) as i64);
    let mut next_retention = epoch_seconds() + interval;
    loop {
        watcher.interrupt(&mut interrupted);
        let wait = next_retention - epoch_seconds();
        if wait <= 0 {
            if store.locked(Store::prune).is_err() {
                watcher.die("cannot apply notification retention");
            }
            print_line(STORE_CHANGED);
            next_retention = epoch_seconds() + interval;
            continue;
        }
        let line = match events.next(Some(wait)) {
            Next::Line(line) => line,
            Next::Timeout | Next::Wake => continue,
            Next::End => break,
        };
        let (event, file) = match line.split_once('|') {
            Some((event, rest)) => (
                event.to_string(),
                rest.strip_suffix('|').unwrap_or(rest).to_string(),
            ),
            None => (line.clone(), String::new()),
        };
        if event.contains("DELETE_SELF") || event.contains("MOVE_SELF") {
            watcher.die("notification source changed; reconnecting");
        } else if event.contains("Q_OVERFLOW") {
            if let Err(message) = crate::sync(store) {
                watcher.die(&message);
            }
            print_line(STORE_CHANGED);
        } else if file == format!("{}/archive.jsonl", store.dir)
            || file == store.cleared_at
            || file == store.dismissed
        {
            print_line(STORE_CHANGED);
        } else if store.dnd_files.contains(&file) {
            print_line(r#"{"event":"dndChanged"}"#);
        } else if !store.handled.is_empty() && file == store.handled {
            if !event.contains("DELETE") && store.locked(Store::apply_handled).is_err() {
                watcher.die("cannot update notification archive");
            }
        } else if event.contains("ISDIR")
            && missing
                .iter()
                .any(|path| *path == file || path.starts_with(&format!("{file}/")))
        {
            // Keep the stream: ingested rows and `pruned` events must reach the service.
            if store.locked(Store::sync_and_prune).is_err() {
                watcher.die("cannot update notification archive");
            }
            print_line(r#"{"event":"rewatch"}"#);
            watcher.stop();
            std::process::exit(0);
        } else if event.starts_with("CREATE") {
            // Ordinary JSON writes are ingested only when complete.
            continue;
        } else if file == store.seen {
            print_line(r#"{"event":"seenChanged"}"#);
        } else if (source_json(&file, &store.src_dir) || source_json(&file, &store.src_history))
            && !event.contains("DELETE")
            && store.locked(|s| s.ingest_one(&file)).is_err()
        {
            watcher.die("cannot update notification archive");
        }
    }
    watcher.die("notification watcher stopped")
}
