/**
 * Off-site copy of a database backup into the connected OneDrive (the IT storage account), run by
 * deploy/scripts/backup-db.sh through BACKUP_UPLOAD_CMD after each nightly backup:
 *
 *   node --env-file=/etc/workfolio/api.env dist/cli/backup-upload.js upload <file.db.gz.gpg>
 *   node --env-file=/etc/workfolio/api.env dist/cli/backup-upload.js check     connection + folder only
 *   node --env-file=/etc/workfolio/api.env dist/cli/backup-upload.js list      what is off-site
 *
 * - Reuses the API's OneDrive connection (same encrypted ONEDRIVE_TOKEN_FILE, delegated Files.ReadWrite on
 *   that account's own OneDrive, docs/onedrive.md): no second app registration, no second credential.
 *   Both processes re-read the file before refreshing, so the token Microsoft rotates for one is followed
 *   by the other.
 * - Destination: <ONEDRIVE_ROOT_FOLDER>/<ONEDRIVE_BACKUP_FOLDER> (default InsightWorkfolio/db-backups), created
 *   when missing. A dedicated folder beside screenshots/ and timelapses/, never inside them; nothing else in
 *   the OneDrive is listed, read or written.
 * - Refuses anything that is not a gpg-encrypted backup (name workfolio-<ts>.db.gz.gpg and an OpenPGP
 *   symmetric-key packet as the first byte): the database holds personal data and never leaves the VPS in
 *   the clear.
 * - The size (and QuickXorHash, when reported) Graph confirms must equal the local file's, else the remote item is
 *   deleted and the command fails (backup-db.sh then fails the run: visible in `systemctl status workfolio-backup`
 *   and to monitor.sh).
 * - Safe to repeat: a file already off-site with the same size and hash is not sent again.
 * - Temporary failures (no answer, throttling, 5xx) are retried with growing, jittered waits for at most
 *   RETRY_BUDGET_MS, never sooner than Retry-After asks (after GraphStorage's own two short retries). Permanent ones (revoked sign-in, no permission, storage full)
 *   fail at once.
 * - Off-site retention only when ONEDRIVE_BACKUP_KEEP_DAYS is set: older workfolio-*.db.gz.gpg items in that
 *   folder are moved to the OneDrive recycle bin after a successful upload. Unset: nothing is ever deleted.
 * Exit codes: 0 done, 1 failed, 2 refused (not configured, not connected, not an encrypted backup).
 * Output never contains a token, the client secret or the key file's content.
 */
import { existsSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConfigService } from "@nestjs/config";
import { type Env, validateEnv } from "../config/env.js";
import { GraphStorage, quickXorHash, StorageError } from "../screenshots/storage.js";
import { OneDriveService } from "../storage/onedrive.js";

const BACKUP_NAME = /^workfolio-(\d{4})(\d{2})(\d{2})T\d{6}Z\.db\.gz\.gpg$/;
const DAY_MS = 86_400_000;
/** No new attempt starts after this. workfolio-backup.service's TimeoutStartSec leaves room for it. */
const RETRY_BUDGET_MS = 20 * 60_000;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 5 * 60_000;

/** Replaced in tests. */
export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
const realClock: Clock = { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Repeats `op` while it fails with a transient StorageError and the budget lasts; any other error is final. */
async function withRetry<T>(op: () => Promise<T>, out: (line: string) => void, clock: Clock): Promise<T> {
  const deadline = clock.now() + RETRY_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (!(err instanceof StorageError) || !err.transient) throw err;
      const backoff = Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (attempt - 1));
      const wait = Math.round(Math.max(backoff / 2, err.retryAfterMs) + (Math.random() * backoff) / 2);
      if (clock.now() + wait > deadline) {
        out(`giving up after ${attempt} attempt(s)`);
        throw err;
      }
      out(`attempt ${attempt}: ${err.message}; next try in ${Math.ceil(wait / 1000)} s`);
      await clock.sleep(wait);
    }
  }
}

/** OpenPGP packet tag 3 (symmetric-key encrypted session key): old format 0x8c–0x8f, new format 0xc3. */
async function looksEncrypted(file: string): Promise<boolean> {
  const fh = await open(file);
  try {
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(1), 0, 1, 0);
    return bytesRead === 1 && ((buffer[0]! & 0xfc) === 0x8c || buffer[0] === 0xc3);
  } finally {
    await fh.close();
  }
}

/** The backup's own timestamp (from its name), as a UTC date. */
const backupDate = (name: string) => {
  const m = BACKUP_NAME.exec(name);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};

export async function run(argv: string[], rawEnv: NodeJS.ProcessEnv, out: (line: string) => void = (l) => process.stdout.write(`${l}\n`), clock: Clock = realClock): Promise<number> {
  const [command, file] = argv;
  if (!["upload", "check", "list"].includes(command ?? "")) {
    out("usage: backup-upload.js upload <file.db.gz.gpg> | check | list");
    return 2;
  }
  const env = validateEnv(rawEnv);
  if (!env.ONEDRIVE_CLIENT_ID) {
    out("REFUSED: OneDrive is not configured (ONEDRIVE_* in the API environment)");
    return 2;
  }
  const folder = `${env.ONEDRIVE_ROOT_FOLDER}/${env.ONEDRIVE_BACKUP_FOLDER}`;
  let size = 0;
  if (command === "upload") {
    if (!file || !existsSync(file)) {
      out("REFUSED: no such file");
      return 2;
    }
    if (!BACKUP_NAME.test(basename(file)) || !(await looksEncrypted(file))) {
      out(`REFUSED: ${basename(file)} is not a gpg-encrypted backup (workfolio-<ts>.db.gz.gpg from backup-db.sh with BACKUP_GPG_PASSPHRASE_FILE set); unencrypted backups never leave the VPS`);
      return 2;
    }
    size = (await stat(file)).size;
  }

  // The API's own OneDrive connection, from the same env and token file; no Nest container needed.
  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  const onedrive = new OneDriveService(config);
  if (command !== "upload") return attempt(command!, "", 0, env, onedrive, folder, out);
  return withRetry(() => attempt(command, file!, size, env, onedrive, folder, out), out, clock);
}

/** One attempt, start to finish; repeating it is safe. */
async function attempt(command: string, file: string, size: number, env: Env, onedrive: OneDriveService, folder: string, out: (line: string) => void): Promise<number> {
  const target = await onedrive.ensureSubfolder(env.ONEDRIVE_BACKUP_FOLDER);
  const { tenantId, clientId } = onedrive.cfg!;
  const storage = new GraphStorage({ tenantId, clientId, driveId: target.driveId, folderId: target.folderId, folder, permanentDelete: false }, undefined, undefined, undefined, {
    token: (fresh) => onedrive.token(fresh),
    target: async () => target,
  });
  out(`OneDrive: ${onedrive.cfg!.account}, folder ${folder}`);
  if (command === "check") return 0;

  const items = await listBackups(storage, target);
  if (command === "list") {
    for (const i of items) out(`${i.name}  ${i.size} bytes`);
    out(`${items.length} off-site backup(s)`);
    return 0;
  }

  const name = basename(file);
  const hash = quickXorHash(await readFile(file));
  const same = (s: { size: number; quickXorHash?: string } | null) => s?.size === size && (s.quickXorHash === undefined || s.quickXorHash === hash);
  if (items.some((i) => i.name === name) && same(await storage.stat(name))) {
    out(`already off-site: ${name} (${size} bytes) in ${folder}`);
  } else {
    const stored = await storage.putFile(name, file);
    if (!same(stored)) {
      await storage.delete(name).catch(() => {});
      out(`FAILED: OneDrive confirmed ${stored.size} bytes for ${name}, local file is ${size}${stored.size === size ? ", content hash differs" : ""}; remote copy removed`);
      return 1;
    }
    out(`uploaded ${name} (${size} bytes) to ${folder}`);
  }

  const keep = env.ONEDRIVE_BACKUP_KEEP_DAYS;
  if (keep) {
    const cutoff = Date.now() - keep * DAY_MS;
    for (const i of items) {
      const at = backupDate(i.name);
      if (at === null || at >= cutoff || i.name === name) continue;
      await storage.delete(i.name);
      out(`removed off-site backup older than ${keep} days: ${i.name} (OneDrive recycle bin)`);
    }
  }
  return 0;
}

/** Children of the backup folder named like a backup (paged); nothing outside that folder is listed. */
async function listBackups(storage: GraphStorage, target: { driveId: string; folderId: string }): Promise<{ name: string; size: number }[]> {
  const found: { name: string; size: number }[] = [];
  let url: string | undefined = `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(target.driveId)}/items/${encodeURIComponent(target.folderId)}/children?$select=name,size,folder&$top=200`;
  while (url) {
    const res = await storage.call("list", url);
    const page = (await res.json().catch(() => null)) as { value?: { name?: unknown; size?: unknown; folder?: unknown }[]; "@odata.nextLink"?: unknown } | null;
    if (!page || !Array.isArray(page.value)) throw new StorageError("Microsoft Graph list failed (invalid response)", true);
    for (const v of page.value) if (typeof v.name === "string" && BACKUP_NAME.test(v.name) && !v.folder) found.push({ name: v.name, size: typeof v.size === "number" ? v.size : 0 });
    url = typeof page["@odata.nextLink"] === "string" ? page["@odata.nextLink"] : undefined;
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  try {
    process.exitCode = await run(process.argv.slice(2), process.env);
  } catch (err) {
    // StorageError messages carry Microsoft's error code only; anything else is reduced to its message.
    console.error(`Backup upload failed: ${String((err as Error).message ?? err)}`);
    process.exitCode = 1;
  }
}
