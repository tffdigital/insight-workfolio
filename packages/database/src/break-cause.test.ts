// Migration 0039: why a break started. Additive and nullable: breaks recorded before it stay valid and read as NULL
// (started by hand), and SQL written by older builds keeps working.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabase, migrate, MIGRATIONS, migrationStatus } from "../dist/index.js";

const ID = "0039_break_cause";

test("0039 on a 0037 database with breaks: rows, indexes and triggers unchanged, cause NULL; applied once", async () => {
  const db = createDatabase({ url: ":memory:" });
  await db.execute("PRAGMA foreign_keys = ON");
  const at = MIGRATIONS.findIndex((m) => m.id === ID);
  const later = MIGRATIONS.splice(at);
  try {
    await migrate(db);
  } finally {
    MIGRATIONS.push(...later);
  }
  await db.execute("INSERT INTO users (id, email, role) VALUES ('u1', 'e@example.com', 'EMPLOYEE')");
  await db.execute("INSERT INTO employee_profiles (id, user_id, employee_code, full_name) VALUES ('p1', 'u1', 'EMP-1', 'E')");
  await db.execute("INSERT INTO devices (id, employee_id, device_name, platform, device_identifier) VALUES ('d1', 'p1', 'Mac', 'macos', 'h')");
  await db.execute("INSERT INTO attendance_sessions (id, employee_id, device_id, clock_in_at, status) VALUES ('s1', 'p1', 'd1', '2026-11-20T09:00:00.000Z', 'OPEN')");
  // As every build before 0039 writes it.
  const old = (id: string, start: string, end: string | null) =>
    db.execute({ sql: "INSERT INTO break_sessions (id, attendance_session_id, started_at, ended_at, status) VALUES (?, 's1', ?, ?, ?)", args: [id, start, end, end ? "CLOSED" : "OPEN"] });
  await old("b1", "2026-11-20T10:00:00.000Z", "2026-11-20T10:15:00.000Z");
  await old("b2", "2026-11-20T11:00:00.000Z", null);
  const breaks = async () => (await db.execute("SELECT * FROM break_sessions ORDER BY id")).rows.map((r) => ({ ...r }));
  const objects = async () => (await db.execute("SELECT type, name FROM sqlite_master WHERE tbl_name = 'break_sessions' AND type <> 'table' ORDER BY name")).rows.map((r) => `${r.type} ${r.name}`);
  const [before, objectsBefore] = [await breaks(), await objects()];

  assert.deepEqual((await migrationStatus(db)).pending, later.map((m) => m.id));
  assert.ok((await migrate(db)).includes(ID));
  assert.deepEqual(await migrate(db), [], "a second run does nothing");
  assert.deepEqual(await breaks(), before.map((b) => ({ ...b, cause: null })), "existing breaks untouched, cause unknown = by hand");
  assert.deepEqual(await objects(), objectsBefore);

  // The open break from before ends normally, and the old INSERT still works.
  await db.execute("UPDATE break_sessions SET ended_at = '2026-11-20T11:10:00.000Z', status = 'CLOSED' WHERE id = 'b2'");
  await old("b3", "2026-11-20T12:00:00.000Z", "2026-11-20T12:05:00.000Z");
  const withCause = (id: string, start: string, end: string, cause: string | null) =>
    db.execute({ sql: "INSERT INTO break_sessions (id, attendance_session_id, started_at, ended_at, status, cause) VALUES (?, 's1', ?, ?, 'CLOSED', ?)", args: [id, start, end, cause] });
  await withCause("b4", "2026-11-20T13:00:00.000Z", "2026-11-20T13:05:00.000Z", "SCREEN_LOCK");
  await withCause("b5", "2026-11-20T14:00:00.000Z", "2026-11-20T14:05:00.000Z", null);
  await assert.rejects(withCause("b6", "2026-11-20T15:00:00.000Z", "2026-11-20T15:05:00.000Z", "SLEEP"), /CHECK/);
  assert.deepEqual((await breaks()).map((b) => b.cause), [null, null, null, "SCREEN_LOCK", null]);
  db.close();
});
