//! Read-only sender filesystem work. A syscall can outlive its caller's deadline.
use std::cell::Cell;
use std::fs::{self, Metadata};
use std::sync::{Mutex, mpsc};
use std::thread;
use std::time::Duration;

pub const READ_DEADLINE: Duration = Duration::from_secs(5);

type Job = Box<dyn FnOnce() + Send>;
static WORKER: Mutex<Option<Worker>> = Mutex::new(None);

struct Worker {
    jobs: mpsc::SyncSender<Job>,
    // The job drops its sender after the read, even if the caller timed out.
    pending: Option<mpsc::Receiver<()>>,
}

impl Worker {
    fn launch() -> Option<Self> {
        let (jobs, rx) = mpsc::sync_channel::<Job>(1);
        thread::Builder::new()
            .name("sender-image".into())
            .spawn(move || {
                for job in rx {
                    job();
                }
            })
            .ok()?;
        Some(Self {
            jobs,
            pending: None,
        })
    }
}

fn start<T: Send + 'static>(
    slot: &Mutex<Option<Worker>>,
    read: impl FnOnce() -> T + Send + 'static,
) -> Option<mpsc::Receiver<T>> {
    let mut slot = slot.lock().ok()?;
    if slot.is_none() {
        *slot = Worker::launch();
    }
    let worker = slot.as_mut()?;
    if worker
        .pending
        .as_ref()
        .is_some_and(|pending| pending.try_recv() == Err(mpsc::TryRecvError::Empty))
    {
        return None;
    }
    let (active, finished) = mpsc::channel::<()>();
    let (reply, receive) = mpsc::channel();
    let job = Box::new(move || {
        let result = read();
        drop(active);
        let _ = reply.send(result);
    });
    if worker.jobs.try_send(job).is_err() {
        *slot = None;
        return None;
    }
    worker.pending = Some(finished);
    Some(receive)
}

pub fn run<T: Send + 'static>(
    deadline: Duration,
    read: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    start(&WORKER, read)?.recv_timeout(deadline).ok()
}

/// Keep incomplete sender work out of the cache so a later sync retries it.
#[derive(Default)]
pub struct SenderFiles {
    incomplete: Cell<bool>,
}

impl SenderFiles {
    pub fn read<T: Send + 'static>(
        &self,
        deadline: Duration,
        task: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        let result = run(deadline, task);
        if result.is_none() {
            self.incomplete.set(true);
        }
        result
    }

    pub fn metadata(&self, path: String) -> Option<Metadata> {
        self.read(READ_DEADLINE, move || fs::metadata(path).ok())
            .flatten()
    }

    pub fn incomplete(&self) -> bool {
        self.incomplete.get()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_read_holds_capacity_until_it_finishes() {
        let worker = Mutex::new(None);
        let (release, blocked) = mpsc::channel();
        let (started, running) = mpsc::channel();
        let result = start(&worker, move || {
            started.send(()).unwrap();
            blocked.recv().unwrap()
        })
        .unwrap();
        running.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            result.recv_timeout(Duration::ZERO),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        let extra = start(&worker, || ());
        release.send(7).unwrap();
        assert_eq!(result.recv_timeout(Duration::from_secs(5)), Ok(7));
        assert!(
            extra.is_none(),
            "accepted another sender job while a timed-out read was outstanding"
        );
        assert_eq!(
            start(&worker, || 8)
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .ok(),
            Some(8)
        );
    }

    #[test]
    fn stock_text_updates_and_images_retry_after_sender_io_recovers() {
        use crate::json::{self, Dialect, Value};
        use crate::store::Store;
        use std::os::unix::fs::DirBuilderExt;

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("nc-sender-retry-{}-{unique}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let file_name = |name| dir.join(name).to_str().unwrap().to_owned();
        let mut store = Store::from_env(String::new());
        store.archive = file_name("archive");
        store.dismissed = file_name("dismissed");
        store.pruned_through = file_name("pruned");
        store.cleared_at = file_name("cleared");
        store.images = file_name("images");
        store.handled.clear();
        store.keep_days = i128::MAX;
        store.source_kind = "stock".into();
        store.quiet = true;

        let source = file_name("live.json");
        let icon = json::jq_str(&file_name("icon.png"));
        let write = |body| {
            fs::write(&source, format!(r#"[{{"key":"one","ts":1,"app":"App","summary":"Note","body":"{body}","image":{icon},"appIcon":"mail"}}]"#)).unwrap();
        };
        let row = || json::parse(&fs::read(file_name("archive")).unwrap(), Dialect::Jq).unwrap();
        let (release, wait) = mpsc::channel::<()>();
        assert!(
            run(Duration::ZERO, move || wait
                .recv_timeout(Duration::from_secs(5)))
            .is_none()
        );
        for body in ["first", "updated"] {
            write(body);
            store.ingest_file(&source).unwrap();
            let row = row();
            assert_eq!(
                row.field("body").unwrap(),
                Value::str(body),
                "stock text stopped updating while the image worker was busy"
            );
            assert_eq!(row.field("appIcon").unwrap(), Value::str("mail"));
            assert_eq!(row.field("image").unwrap(), Value::str(""));
        }
        // Migration must preserve the only retained copy until the same worker can read it.
        let mut legacy = Store::from_env(file_name("policy"));
        legacy.archive = file_name("legacy-archive");
        legacy.images = file_name("legacy-images");
        fs::create_dir(&legacy.images).unwrap();
        let icon_path = std::path::Path::new(&legacy.images).join("1-41-appIcon");
        let icon_data = b"<svg xmlns='http://www.w3.org/2000/svg' width='4' height='4'><rect width='4' height='4'/></svg>";
        fs::write(&icon_path, icon_data).unwrap();
        let original = format!(
            r#"{{"key":"1-41","timestamp":1,"summary":"legacy","appIcon":"file://{}"}}"#,
            icon_path.display()
        );
        fs::write(&legacy.archive, &original).unwrap();
        assert!(
            legacy.normalize_archive().is_err(),
            "incomplete migration reported success"
        );
        assert_eq!(fs::read_to_string(&legacy.archive).unwrap(), original);
        assert_eq!(fs::read(&icon_path).unwrap(), icon_data);
        release.send(()).unwrap();
        // Wait for the read to finish before asking the store to retry.
        let worker = WORKER.lock().unwrap();
        assert_eq!(
            worker
                .as_ref()
                .unwrap()
                .pending
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_secs(5)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
        drop(worker);
        if std::process::Command::new("magick")
            .arg("-version")
            .output()
            .is_ok_and(|out| out.status.success())
        {
            fs::create_dir(&legacy.policy_dir).unwrap();
            fs::write(
                std::path::Path::new(&legacy.policy_dir).join("policy.xml"),
                "<policymap/>",
            )
            .unwrap();
            legacy.normalize_archive().unwrap();
            let migrated = json::parse(&fs::read(&legacy.archive).unwrap(), Dialect::Jq).unwrap();
            assert_eq!(migrated.field("imageFormat").unwrap(), Value::int(1));
            let retained = std::path::Path::new(&legacy.images).join("1-41-appIcon.png");
            assert_eq!(
                migrated.field("appIcon").unwrap(),
                Value::str(format!("file://{}", retained.display()))
            );
            assert!(fs::read(retained).unwrap().starts_with(b"\x89PNG"));
            assert!(!icon_path.exists());
        }
        store.ingest_file(&source).unwrap();
        let recovered = row();
        for field in ["stockHash", "assetsHash"] {
            assert_eq!(
                recovered.field(field).unwrap().as_str().unwrap().len(),
                64,
                "the next sync did not retry {field}"
            );
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
