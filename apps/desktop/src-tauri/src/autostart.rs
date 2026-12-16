//! The launch-at-login DEFAULT: on for a genuinely new installation, never for an existing one.
//!
//! A missing `prefs.json` proves nothing: it is written only when the employee changes a preference, so most
//! existing installations have none. What every released version does leave behind is the attendance queue
//! (`attendance-queue.db`), created on its first start. So the decision is made once, BEFORE this start opens the
//! queue, and recorded in `autostart-default.json` (same folder):
//!
//! | `state`    | meaning                                                                                   |
//! |------------|-------------------------------------------------------------------------------------------|
//! | `EXISTING` | the app had run here before this feature: launch at login is left exactly as it is, forever |
//! | `PENDING`  | new installation, default not applied yet (interrupted or failed start: tried again)       |
//! | `DONE`     | applied, or the employee / OS already decided, or given up: never touched again            |
//!
//! Every doubt (unreadable folder, damaged record, record that cannot be written) ends as "leave it alone".
//! The OS registration itself stays the only source of truth for whether launch at login is on (prefs.rs).

use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;

const RECORD: &str = "autostart-default.json";
/// `attendance-queue.db`, its -wal/-shm, and `attendance-queue.damaged-*` (queue::open_or_recover).
const QUEUE_PREFIX: &str = "attendance-queue.";
/// Starts on which a failing registration is tried, so a Mac or PC that refuses it is not asked forever.
const MAX_ATTEMPTS: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "UPPERCASE")]
pub enum Install {
    Existing,
    Pending { attempts: u32 },
    Done,
}

/// The OS registration (prefs::login_item), replaceable in tests.
pub trait LoginItem {
    /// No registration and no switch-off recorded by the OS: nobody has decided anything there.
    fn never_set(&self) -> bool;
    fn register(&self) -> Result<(), String>;
}

/// Whether any earlier version ran here. Unreadable = assume yes.
fn ran_before(dir: &Path, prefs: &Path) -> bool {
    if prefs.exists() {
        return true;
    }
    match std::fs::read_dir(dir) {
        Ok(mut entries) => entries.any(|e| e.map_or(true, |e| e.file_name().to_string_lossy().starts_with(QUEUE_PREFIX))),
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
    }
}

/// macOS only: the app was opened from a disk image, or Gatekeeper runs it from a randomised read-only copy. The OS
/// would register a place that is gone later, so the default waits (still PENDING, no attempt counted) for a start
/// from where the app is kept. An app kept on another volume never gets the default: doubt, so hands off.
pub fn temporary_location(exe: &Path) -> bool {
    exe.starts_with("/Volumes") || exe.components().any(|c| c.as_os_str() == "AppTranslocation")
}

/// Replaced as a whole and flushed, so an interrupted write leaves the old record or none, never half of one.
fn write(dir: &Path, d: Install) -> std::io::Result<()> {
    let tmp = dir.join(format!("{RECORD}.tmp"));
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(serde_json::to_string(&d)?.as_bytes())?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(tmp, dir.join(RECORD))
}

/// `None` = no record yet. A damaged record counts as EXISTING.
fn read(dir: &Path) -> Option<Install> {
    match std::fs::read(dir.join(RECORD)) {
        Ok(b) => Some(serde_json::from_slice(&b).unwrap_or(Install::Existing)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => Some(Install::Existing),
    }
}

/// Classifies this installation on the first start that has this feature; later starts read the record. MUST run
/// before the attendance queue is opened. If a new installation's record cannot be written, the default is dropped
/// (the next start sees the queue and treats the installation as existing).
pub fn classify(dir: &Path, prefs: &Path) -> Install {
    if let Some(d) = read(dir) {
        return d;
    }
    let d = if ran_before(dir, prefs) { Install::Existing } else { Install::Pending { attempts: 0 } };
    match write(dir, d) {
        Ok(()) => d,
        Err(e) => {
            eprintln!("[autostart] install state not recorded, launch at login left as it is: {e}");
            Install::Existing
        }
    }
}

/// Applies the default if it is still due. Safe to repeat after a crash at any point.
pub fn apply(dir: &Path, d: Install, os: &impl LoginItem) -> Install {
    let Install::Pending { attempts } = d else { return d };
    // Registered just before a crash, or switched off in System Settings / Task Manager: decided.
    if !os.never_set() {
        return finish(dir);
    }
    if attempts >= MAX_ATTEMPTS {
        eprintln!("[autostart] giving up on the launch-at-login default after {attempts} attempts");
        return finish(dir);
    }
    // Counted before trying: a start that dies inside the registration cannot repeat it without limit.
    let tried = Install::Pending { attempts: attempts + 1 };
    if let Err(e) = write(dir, tried) {
        eprintln!("[autostart] attempt not recorded, launch at login left as it is: {e}");
        return d;
    }
    match os.register() {
        Ok(()) => finish(dir),
        Err(e) => {
            eprintln!("[autostart] launch at login not turned on (attempt {}): {e}", attempts + 1);
            tried
        }
    }
}

fn finish(dir: &Path) -> Install {
    if let Err(e) = write(dir, Install::Done) {
        eprintln!("[autostart] finished state not recorded: {e}"); // the next start finds the OS state decided
    }
    Install::Done
}

/// The employee is about to use the app's own switch: their choice stands, the default is never applied after it.
/// An error means a pending default could still override the choice, so the caller must not go on.
pub fn employee_decides(dir: &Path) -> std::io::Result<()> {
    match read(dir) {
        Some(Install::Pending { .. }) => write(dir, Install::Done),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::path::PathBuf;

    /// One computer: the app's folders plus the OS registration.
    struct Pc {
        root: PathBuf,
        registered: Cell<bool>,
        switched_off: Cell<bool>,
        fail: RefCell<Option<&'static str>>,
        calls: Cell<u32>,
    }

    impl LoginItem for Pc {
        fn never_set(&self) -> bool {
            !self.registered.get() && !self.switched_off.get()
        }
        fn register(&self) -> Result<(), String> {
            self.calls.set(self.calls.get() + 1);
            if let Some(e) = *self.fail.borrow() {
                return Err(e.into());
            }
            self.registered.set(true);
            Ok(())
        }
    }

    impl Pc {
        fn new() -> Pc {
            let root = std::env::temp_dir().join(format!("wf-autostart-{}", uuid::Uuid::new_v4()));
            // macOS uses one folder for both, Windows two; two is the harder case.
            for d in ["local", "roaming"] {
                std::fs::create_dir_all(root.join(d)).unwrap();
            }
            Pc { root, registered: Cell::new(false), switched_off: Cell::new(false), fail: RefCell::new(None), calls: Cell::new(0) }
        }
        fn dir(&self) -> PathBuf {
            self.root.join("local")
        }
        fn prefs(&self) -> PathBuf {
            self.root.join("roaming").join("prefs.json")
        }
        /// What every released version (0.1.0 to 0.2.1) does on its first start.
        fn old_version_ran(&self) {
            drop(crate::queue::open(&self.dir().join("attendance-queue.db")).unwrap());
        }
        /// One start of this version, in the order of lib.rs `setup`.
        fn start(&self) -> Install {
            let d = classify(&self.dir(), &self.prefs());
            self.old_version_ran(); // the queue is opened right after the classification
            apply(&self.dir(), d, self)
        }
    }

    impl Drop for Pc {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.root).ok();
        }
    }

    #[test]
    fn fresh_installation_gets_it_once_and_a_later_switch_off_stands() {
        let pc = Pc::new();
        assert_eq!(pc.start(), Install::Done);
        assert!(pc.registered.get());
        // Switched off in System Settings / Task Manager, then removed there altogether.
        pc.registered.set(false);
        pc.switched_off.set(true);
        assert_eq!(pc.start(), Install::Done);
        pc.switched_off.set(false);
        assert_eq!(pc.start(), Install::Done);
        assert_eq!(pc.calls.get(), 1, "registered once, never again");
        assert!(!pc.registered.get());
    }

    #[test]
    fn first_start_ever_before_the_data_folder_exists() {
        let pc = Pc::new();
        std::fs::remove_dir_all(pc.dir()).unwrap();
        assert!(!ran_before(&pc.dir(), &pc.prefs()));
    }

    #[test]
    fn upgrade_without_prefs_json_is_never_switched_on() {
        // The audited bug: an employee who never changed a preference has no prefs.json.
        let pc = Pc::new();
        pc.old_version_ran();
        assert!(!pc.prefs().exists());
        for _ in 0..3 {
            assert_eq!(pc.start(), Install::Existing);
        }
        assert_eq!((pc.calls.get(), pc.registered.get()), (0, false));
    }

    #[test]
    fn upgrade_with_prefs_json_is_never_switched_on_even_if_the_queue_is_gone() {
        let pc = Pc::new();
        std::fs::write(pc.prefs(), r#"{"showSeconds":true,"hideDockIcon":false}"#).unwrap();
        assert_eq!(pc.start(), Install::Existing);
        assert_eq!(pc.calls.get(), 0);
    }

    #[test]
    fn upgrade_from_an_old_version_with_a_damaged_or_set_aside_queue_is_still_an_upgrade() {
        for left in ["attendance-queue.db", "attendance-queue.db-wal", "attendance-queue.damaged-1763000000"] {
            let pc = Pc::new();
            std::fs::write(pc.dir().join(left), "not a database").unwrap();
            assert_eq!(classify(&pc.dir(), &pc.prefs()), Install::Existing, "{left}");
        }
        // Files that do not prove an earlier run: the single-instance lock is made by this very start.
        let pc = Pc::new();
        std::fs::write(pc.dir().join("instance.lock"), "").unwrap();
        assert_eq!(classify(&pc.dir(), &pc.prefs()), Install::Pending { attempts: 0 });
    }

    #[test]
    fn existing_installation_keeps_launch_at_login_on_or_off() {
        for (registered, switched_off) in [(true, false), (false, true), (false, false)] {
            let pc = Pc::new();
            pc.old_version_ran();
            pc.registered.set(registered);
            pc.switched_off.set(switched_off);
            assert_eq!(pc.start(), Install::Existing);
            assert_eq!((pc.registered.get(), pc.switched_off.get(), pc.calls.get()), (registered, switched_off, 0));
        }
    }

    #[test]
    fn a_failed_registration_is_retried_on_later_starts_then_given_up() {
        let pc = Pc::new();
        *pc.fail.borrow_mut() = Some("denied");
        assert_eq!(pc.start(), Install::Pending { attempts: 1 });
        // Fixed before the next start: the new installation still gets its default, although the queue exists now.
        *pc.fail.borrow_mut() = None;
        assert_eq!(pc.start(), Install::Done);
        assert!(pc.registered.get());

        let pc = Pc::new();
        *pc.fail.borrow_mut() = Some("denied");
        for _ in 0..10 {
            pc.start();
        }
        assert_eq!(pc.calls.get(), MAX_ATTEMPTS, "bounded");
        assert_eq!(read(&pc.dir()), Some(Install::Done));
    }

    #[test]
    fn an_interrupted_first_start_resumes_at_every_point() {
        // Killed after the classification, before the queue existed.
        let pc = Pc::new();
        assert_eq!(classify(&pc.dir(), &pc.prefs()), Install::Pending { attempts: 0 });
        assert_eq!(pc.start(), Install::Done);
        assert!(pc.registered.get());
        // Killed after the queue was created, before the registration: still a new installation.
        let pc = Pc::new();
        classify(&pc.dir(), &pc.prefs());
        pc.old_version_ran();
        assert_eq!(pc.start(), Install::Done);
        assert!(pc.registered.get());
        // Killed after the registration, before DONE was recorded: not registered a second time.
        let pc = Pc::new();
        classify(&pc.dir(), &pc.prefs());
        write(&pc.dir(), Install::Pending { attempts: 1 }).unwrap();
        pc.registered.set(true);
        assert_eq!(pc.start(), Install::Done);
        assert_eq!(pc.calls.get(), 0);
        // Killed while the record was being written: only the temporary file exists, no queue yet.
        let pc = Pc::new();
        std::fs::write(pc.dir().join(format!("{RECORD}.tmp")), r#"{"sta"#).unwrap();
        assert_eq!(pc.start(), Install::Done);
        assert!(pc.registered.get());
    }

    #[test]
    fn a_start_from_the_disk_image_waits_for_the_installed_app() {
        for exe in [
            "/Volumes/Insight Workfolio/Insight Workfolio.app/Contents/MacOS/insight-workfolio-desktop",
            "/private/var/folders/ab/xyz/T/AppTranslocation/0F-1/d/Insight Workfolio.app/Contents/MacOS/insight-workfolio-desktop",
        ] {
            assert!(temporary_location(Path::new(exe)), "{exe}");
        }
        for exe in [
            "/Applications/Insight Workfolio.app/Contents/MacOS/insight-workfolio-desktop",
            "/Users/ana/Applications/Insight Workfolio.app/Contents/MacOS/insight-workfolio-desktop",
            r"C:\Users\ana\AppData\Local\Insight Workfolio\insight-workfolio-desktop.exe",
        ] {
            assert!(!temporary_location(Path::new(exe)), "{exe}");
        }
        // Opened from the disk image: classified, the queue is created, the default is not applied.
        let pc = Pc::new();
        assert_eq!(classify(&pc.dir(), &pc.prefs()), Install::Pending { attempts: 0 });
        pc.old_version_ran();
        // Then dragged to Applications and opened there: still a new installation.
        assert_eq!(pc.start(), Install::Done);
        assert_eq!(pc.calls.get(), 1);
    }

    #[test]
    fn the_employees_own_switch_ends_a_pending_default() {
        let pc = Pc::new();
        *pc.fail.borrow_mut() = Some("denied");
        pc.start();
        employee_decides(&pc.dir()).unwrap(); // they used the switch in Settings
        *pc.fail.borrow_mut() = None;
        assert_eq!(pc.start(), Install::Done);
        assert_eq!((pc.calls.get(), pc.registered.get()), (1, false), "not switched on behind their back");
        // An existing installation's record is not changed by it.
        let pc = Pc::new();
        pc.old_version_ran();
        pc.start();
        employee_decides(&pc.dir()).unwrap();
        assert_eq!(read(&pc.dir()), Some(Install::Existing));
    }

    #[test]
    fn doubt_means_hands_off() {
        // A damaged or unknown record.
        for bad in ["", "{not json", r#"{"state":"LATER"}"#] {
            let pc = Pc::new();
            std::fs::write(pc.dir().join(RECORD), bad).unwrap();
            assert_eq!(pc.start(), Install::Existing, "{bad:?}");
            assert_eq!(pc.calls.get(), 0);
        }
        // The record cannot be written (a folder is in the way): no registration now or later.
        let pc = Pc::new();
        std::fs::create_dir(pc.dir().join(format!("{RECORD}.tmp"))).unwrap();
        assert_eq!(pc.start(), Install::Existing);
        std::fs::remove_dir(pc.dir().join(format!("{RECORD}.tmp"))).unwrap();
        assert_eq!(pc.start(), Install::Existing);
        assert_eq!(pc.calls.get(), 0);
    }
}
