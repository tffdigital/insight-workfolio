# P0 pre-merge checklist: PR #14

Prepared 2026-12-16. Merging, deploying the server and releasing the desktop app are **three separate approvals**. Tick a box only with evidence.

## 1. Before merging

- [ ] The latest commit has no failed check. Required by GitHub: "Lint, typecheck, tests, dashboard smoke". Also wait for the macOS, Windows, Docker and Security jobs: GitHub does not require them.
- [ ] The branch is up to date with `main` and every review conversation is resolved (GitHub requires both).
- [ ] One approval from someone with write access who **did not write or push this change**. GitHub blocks only the PR author; independence beyond that is the team's rule. A new push dismisses the approval.
- [ ] Nobody uses an administrator bypass. It is technically possible: "Do not allow bypassing the above settings" is off.
- [ ] The reviewer has read: launch at login for existing installations (`autostart.rs`), lock detection (`collector.rs`, `lock-break.ts`), migration 0039, and this checklist.
- [ ] The owner has given final approval to merge.

The 66 physical tests are **not** a merge condition (owner decision, 2026-12-16). They are mandatory after deployment: [`P0-POST-DEPLOYMENT-VALIDATION.md`](P0-POST-DEPLOYMENT-VALIDATION.md).

**Merging alone deploys nothing.** A merge to `main` runs only CI and Security. Docker images need a `v*` tag or a manual run, desktop publishing needs a `desktop-v*` tag, and the VPS is deployed by hand. Create none of those tags as part of the merge.

## 2. Migration 0039

| | |
|---|---|
| Change | `ALTER TABLE break_sessions ADD COLUMN cause TEXT`, empty or `SCREEN_LOCK` only |
| Existing rows | Not changed. Empty means "started by hand or not known" |
| Number | 0038 is reserved for Leave Management and is filled in later, once |
| Production today | Believed to be at `0036`, so **0037 and 0039 would run together**. Not checked on the server |
| Reversible | **No down-migration.** Every older API build refuses to start once 0039 is recorded |
| Tested | On a populated database at 0037: data, indexes and triggers unchanged, a second run does nothing. On 2026-12-16 also from 0036 with the real scripts and the production commit `91d5e3f` (section 4). Never run on production or a copy of its data |

- [ ] Read the real version first (read only): `sudo -u workfolio sqlite3 /var/lib/workfolio/db/workfolio.db 'SELECT max(id) FROM schema_migrations;'`
- [ ] The reviewer accepts that 0037 (shift reminders, all off) goes live with it if production is still at `0036`.

## 3. Database backup (before the server deployment, not before the merge)

- [ ] Quiet window chosen, with no shift change: everything written after the backup is lost if you go back.
- [ ] Last night's backup exists and `verify-backup.sh` passes on it, passphrase included.
- [ ] A copy of that backup is off the VPS (OneDrive `db-backups`).
- [ ] **Load the backup settings first**, in the same shell, as the `workfolio` user: `set -a; . /etc/workfolio/backup.env; set +a`. Without it, the backup that `deploy.sh` takes is **not encrypted and stays only on the VPS**: only the nightly service loads that file.
- [ ] `deploy.sh <merge commit> --migrate` takes a fresh backup, then migrates at once. Write down the file name.
- [ ] Run `verify-backup.sh <that file>`. After the deployment it must end with `RESTORABLE`. It also lists 0037 and 0039 as `PENDING` and suggests `--migrate-only`: expected, the backup is older than the release. Do **not** run `--migrate-only` when you are rolling back.
- [ ] The line in [`DEPLOY-RECORD-TEMPLATE.md`](DEPLOY-RECORD-TEMPLATE.md) is prepared: commit, migrations, backup file, operator.

## 4. Rollback

| Situation | Action | Data lost |
|---|---|---|
| Merged, not deployed | Revert the merge in a new PR | None |
| Server deployment fails before the migration | Nothing is activated; the current release keeps serving | None |
| Server problem **after** 0039 | Prefer a fix and a new deployment | None |
| Going back is unavoidable after 0039 | The three steps below | **Everything since the backup**, for everyone |
| Desktop defect | Disable the release, then publish a higher version from good code. Do not touch the database | None |

**Going back after 0039:**

1. As **root**: `restore-db.sh <backup taken before>`. An encrypted file needs the passphrase: `BACKUP_GPG_PASSPHRASE_FILE=/var/lib/workfolio/secrets/backup-passphrase sudo -E deploy/scripts/restore-db.sh <file>.gpg`. It ends with exit 3 and the API **stopped**. That is expected.
2. As **`workfolio`** (refused as root):
   - `deploy.sh --rollback`, if the upgrade was the last deployment;
   - `deploy.sh 91d5e3fa32841b9c0254613fdeb2649d5958f05e`, if another release (a fix, a redeployment) came after it. `--rollback` is refused then, because the "previous" release is also newer than the restored database. This builds the old commit first, so the API stays down longer. Use the commit that `/api/v1/health` showed before the upgrade.
3. Check `/api/v1/health`: it must show the old commit.

Rehearsed on 2026-12-16 on a throwaway Linux machine with these scripts, synthetic data and a stand-in for systemd: 0036 → 0037 and 0039 → refused `--rollback` → restore → rollback, with a plain and an encrypted backup, and with a second release in between. The VPS itself was not used.

Full background: [`deployment-hostinger-docker.md`](../deployment-hostinger-docker.md) §9 and `deploy/README.md` "Restore". `deploy.sh --rollback` alone is refused after the migration.

- [ ] One person is named who decides about a rollback, with a time limit (suggested: 30 minutes after the deployment).
- [ ] A restore of an **encrypted** backup has been rehearsed on the VPS. The rehearsals so far (2026-11-20 and section 4) were not on the VPS ([`BACKUP-RESTORE-DRILL.md`](../status/BACKUP-RESTORE-DRILL.md)).

## 5. Deployment risks

| Risk | Effect | What limits it |
|---|---|---|
| Lock, sleep, lid and login behaviour never tried on a real computer | Wrong breaks, so wrong working time | Server first. Desktop stays unpublished until the 66 tests are done, then 10 to 25% of devices |
| A screen locked by hand becomes a break, on Macs and for Windows employees on 0.2.1 | Net time, and any overtime, go down | Employees are told first; corrections work as usual |
| The monitoring notice says a locked screen is idle | Employees have agreed to a wrong description | New wording approved and published first ([steps](P0-EMPLOYEE-CHANGES.md)) |
| Export has a new last column and `draft2` file names | Payroll imports that check names, column count or format can break. **Starts with the server deployment.** The app names its own files, so until it is updated they say `draft1` with the new column inside | Tell whoever imports the files before step 2 |
| Server and desktop of different ages | Old app: breaks without a cause. New app with the old server: cause is dropped | Both work. Deploy the server first |
| No staging server | 54 tests need production with a test employee, whose attendance cannot be deleted | Rules in the validation document |
| The version is still 0.2.1 | The updater offers only higher versions | Version bump in its own PR before the release candidate |
| Dependency advisories in development tools (1 critical, 2 high: `cross-spawn`) | Already on `main`, not in the server or the app | Separate PR |

## 6. Required before the production release of the desktop app

Not merge conditions. **No employee may get the new app until all four are done:**

- [ ] HR/Legal has approved the new monitoring notice, and it is published and set as required.
- [ ] Employees and managers have been told ([`P0-EMPLOYEE-CHANGES.md`](P0-EMPLOYEE-CHANGES.md)).
- [ ] The 66 physical tests are finished.
- [ ] The packages are signed, and the owner approves the rollout.
