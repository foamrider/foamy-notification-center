//! Omasnap 1.25 implements a mode switch by starting another editor with
//! QProcess::startDetached, then closing the old one. Its --pin, --preview
//! and notification processes have independent lifetimes.
use foamy_helper::fs::read_file_limited;
use rustix::process::{self, Pid, WaitOptions};
use std::fs::{self, Metadata};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

fn handoff(pid: Pid, program: &Metadata) -> io::Result<bool> {
    let proc = PathBuf::from(format!("/proc/{pid}"));
    let exe = match fs::metadata(proc.join("exe")) {
        Ok(exe) => exe,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false), // zombie
        Err(error) => return Err(error),
    };
    if (exe.dev(), exe.ino()) != (program.dev(), program.ino()) {
        return Ok(false);
    }
    let cmd = read_file_limited(&proc.join("cmdline"), 64 * 1024)?;
    // The pin editor has an additional --pin-document. Never extend an edit
    // session to cover a pin, a notification action, or its separate editor.
    let argv: Vec<_> = cmd.splitn(11, |b| *b == 0).collect();
    Ok(matches!(
        argv.as_slice(),
        [_, b"--file", path, b"--editor", b"window" | b"overlay", b"--handoff-monitor", _,
         b"--handoff-token", token, b""]
            if path.starts_with(b"/") && token.len() == 32 && token.iter().all(u8::is_ascii_hexdigit)
    ))
}

fn successor(program: &Metadata, uncertain: &mut bool) -> io::Result<Option<Pid>> {
    // Qt has completed the replacement's exec before the old editor exits.
    // A very fast second switch can retire a child during this snapshot.
    for _ in 0..16 {
        let children = read_file_limited(Path::new("/proc/thread-self/children"), 64 * 1024)?;
        let children = std::str::from_utf8(&children).map_err(io::Error::other)?;
        let mut reaped = false;
        for word in children.split_ascii_whitespace() {
            let pid = word
                .parse()
                .ok()
                .and_then(Pid::from_raw)
                .ok_or(io::ErrorKind::InvalidData)?;
            if handoff(pid, program)? {
                return Ok(Some(pid));
            }
            if let Some((_, status)) = process::waitpid(Some(pid), WaitOptions::NOHANG)? {
                *uncertain |= status.exit_status() != Some(0);
                reaped = true;
            }
        }
        if !reaped {
            return Ok(None);
        }
    }
    Err(io::Error::other("editor descendants kept changing"))
}

fn launch(program: &str, input: &str) -> io::Result<(Metadata, Pid)> {
    let binary = fs::metadata(program)?;
    let child = Command::new(program).args(["--file", input]).spawn()?;
    Ok((binary, Pid::from_child(&child)))
}

pub fn run(program: &str, input: &str) -> io::Result<ExitCode> {
    if Path::new(program).file_name() != Some("omasnap".as_ref()) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    process::set_child_subreaper(Some(Pid::INIT))?;
    let (binary, mut editor) = match launch(program, input) {
        Ok(editor) => editor,
        Err(error) => {
            eprintln!("Could not start Omasnap: {error}");
            return Ok(ExitCode::from(if error.kind() == io::ErrorKind::NotFound {
                127
            } else {
                126
            }));
        }
    };
    // A dead successor has no executable or arguments left to identify it.
    // An unexplained failure keeps an export separate even if its parent exits zero.
    let mut uncertain = false;
    let mut editor_error = None;
    // Reap detached helpers as they exit. Block only while an editor owns
    // the session, and give the editor the full time its user needs.
    loop {
        let (pid, status) = match process::wait(WaitOptions::empty()) {
            Err(rustix::io::Errno::INTR) => continue,
            value => value?.ok_or(io::ErrorKind::InvalidData)?,
        };
        if pid != editor {
            uncertain |= status.exit_status() != Some(0);
            continue;
        }
        let code = status
            .exit_status()
            .unwrap_or_else(|| 128 + status.terminating_signal().unwrap_or(0));
        if code != 0 {
            editor_error.get_or_insert(code as u8);
        }
        match successor(&binary, &mut uncertain)? {
            Some(next) => editor = next,
            None => return Ok(ExitCode::from(editor_error.unwrap_or(u8::from(uncertain)))),
        }
    }
}
