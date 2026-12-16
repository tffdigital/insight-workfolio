# Launch at login: who gets it, and what an upgrade does

Launch at login (macOS *Open at login*, Windows *Open at sign-in*) starts the app when the employee signs in. It never clocks them in.

**Rule (owner, December 2026): on by default for new installations only. An existing installation is never changed by an upgrade.**

| Situation at the first start of a version with this default | Result |
|---|---|
| New installation | Turned on once |
| Existing installation, with or without `prefs.json` | Left exactly as it is |
| Existing installation, launch at login already on | Stays on |
| Existing installation, launch at login off (never used, switched off in the app, System Settings or Task Manager) | Stays off |
| Employee switches it off later, anywhere | Stays off, also after upgrades |

## How a new installation is recognised

Not by a missing `prefs.json`: that file is written only when the employee changes a preference, so most existing installations have none. Every released version creates the attendance queue, `attendance-queue.db`, on its first start. So the app looks for it (and for `prefs.json`) **before** it creates its own, and records the answer once in `autostart-default.json`, next to the queue:

- macOS: `~/Library/Application Support/com.insightworkfolio.desktop/`
- Windows: `%LOCALAPPDATA%\com.insightworkfolio.desktop\`

| `state` | Meaning |
|---|---|
| `EXISTING` | Installed before this feature. Never touched |
| `PENDING` (`attempts`) | New, default not applied yet |
| `DONE` | Applied, or already decided by the employee or the OS, or given up |

Code and tests: `apps/desktop/src-tauri/src/autostart.rs`.

## Failures and interruptions

- **App killed during the first start:** the record is written before the queue exists, so the next start continues. It does not register twice.
- **Registration fails:** tried again on the next starts, three at most, then given up. The employee can still use the switch in Settings.
- **Mac app opened straight from the disk image** (`/Volumes/…`) or from Gatekeeper's temporary copy: nothing is registered, because that place disappears. The default waits for the first start of the installed app. An app kept permanently on another volume does not get the default.
- **The employee uses the switch while the default is pending:** their choice ends it.
- **Any doubt** (unreadable folder, damaged record, record that cannot be written): launch at login is left alone.
- Failures are logged (`[autostart]`) and never block the start.

## Worth knowing

- **Reinstalling:** deleting the macOS app, or uninstalling on Windows without *Delete the application data*, keeps the data folder, so a reinstall counts as existing. With the data deleted it counts as new.
- **macOS** shows its own "Login item added" notification, and may ask for approval in System Settings › General › Login Items. The default never opens System Settings by itself.
- Debug builds never apply the default.
- A tester can repeat a first start by quitting the app, switching launch at login off, and removing the data folder **of the test identity** (`…desktop.test`). Never do this on an employee's computer: the folder holds attendance not uploaded yet.

**Verification:** the rules above are covered by automated tests against a simulated OS registration. Real registration, sign-in and upgrade on macOS and Windows are **pending**: rows AM-1 to AM-8 and AW-1 to AW-8 of the [physical checklist](../audits/priority-p0/SCREEN-LOCK-BREAK-PHYSICAL-TEST-CHECKLIST.md).
