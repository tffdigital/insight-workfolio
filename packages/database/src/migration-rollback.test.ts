// Rollback safety of 0037: a build that ends at 0036 (production 91d5e3f) must refuse the migrated database, and the
// only way back is the backup taken before the migration, which loses everything written after it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase, migrate, MIGRATIONS, migrationStatus, schemaVersion } from "../dist/index.js";

/** Runs `fn` as a build whose last migration is 0036. MIGRATIONS is restored afterwards. */
async function asOldBuild<T>(fn: () => Promise<T>): Promise<T> {
  const i = MIGRATIONS.findIndex((m) => m.id === "0037_shift_notifications");
  assert.ok(i > 0);
  const newer = MIGRATIONS.splice(i);
  try {
    return await fn();
  } finally {
    MIGRATIONS.push(...newer);
  }
}

test("0036 build on a 0037 database refuses; the pre-migration backup restores service and loses later writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-rollback-"));
  const live = { url: `file:${join(dir, "live.db")}` };
  const backup = { url: `file:${join(dir, "backup.db")}` };
  const addUser = (db: ReturnType<typeof createDatabase>, id: string) => db.execute({ sql: "INSERT INTO users (id, email, role) VALUES (?, ?, 'EMPLOYEE')", args: [id, `${id}@example.com`] });
  const users = async (db: ReturnType<typeof createDatabase>) => (await db.execute("SELECT id FROM users WHERE id IN ('before', 'after') ORDER BY id")).rows.map((r) => r.id);
  try {
    const db = createDatabase(live);
    await asOldBuild(() => migrate(db));
    assert.equal(await schemaVersion(db), "0036_employee_shifts");
    await addUser(db, "before");
    await db.execute({ sql: "VACUUM INTO ?", args: [join(dir, "backup.db")] });

    const pending = (await migrationStatus(db)).pending;
    assert.equal(pending[0], "0037_shift_notifications");
    assert.deepEqual(await migrate(db), pending);
    await addUser(db, "after");

    await asOldBuild(async () => {
      assert.deepEqual((await migrationStatus(db)).unknown, pending, "what the API's boot check and the dry run report");
      await assert.rejects(migrate(db), /migrations this build does not know \(0037_shift_notifications.*refusing to start/);
    });
    assert.deepEqual(await users(db), ["after", "before"], "the refusal changed nothing");
    db.close();

    const restored = createDatabase(backup);
    await asOldBuild(async () => {
      const s = await migrationStatus(restored);
      assert.deepEqual([s.pending, s.unknown, s.edited], [[], [], []], "the old build accepts the backup");
      assert.deepEqual(await migrate(restored), []);
    });
    assert.deepEqual(await users(restored), ["before"], "written after the backup: lost");
    restored.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
