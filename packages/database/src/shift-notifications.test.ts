// Migration 0037: shift email reminders. Additive; one settings row (employee reminders on, admin email off);
// the idempotency key is UNIQUE and the row invariants are CHECK constraints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabase, migrate, MIGRATIONS } from "../dist/index.js";

test("0037 creates the settings row with safe defaults and enforces reminder row invariants", async () => {
  const db = createDatabase({ url: ":memory:" });
  await db.execute("PRAGMA foreign_keys = ON");
  for (const m of MIGRATIONS.filter((x) => x.id < "0037")) {
    await db.batch([...m.statements], "write");
    await db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT 'x', checksum TEXT) STRICT");
    await db.execute({ sql: "INSERT INTO schema_migrations (id) VALUES (?)", args: [m.id] });
  }
  await db.execute("INSERT INTO users (id, email, role) VALUES ('u1', 'e@example.com', 'EMPLOYEE')");
  await db.execute("INSERT INTO employee_profiles (id, user_id, employee_code, full_name) VALUES ('p1', 'u1', 'EMP-1', 'E')");
  const profiles = (await db.execute("SELECT * FROM employee_profiles")).rows;

  assert.deepEqual(await migrate(db), MIGRATIONS.filter((x) => x.id >= "0037").map((x) => x.id));
  assert.deepEqual((await db.execute("SELECT * FROM employee_profiles")).rows, profiles, "existing data untouched");

  const s = (await db.execute("SELECT * FROM shift_notification_settings")).rows;
  assert.equal(s.length, 1);
  assert.deepEqual(
    [s[0]!.id, s[0]!.clock_in_reminder, s[0]!.clock_out_reminder, s[0]!.missed_clock_out_reminder, s[0]!.admin_missed_clock_out, s[0]!.updated_by],
    [1, 0, 0, 0, 0, null],
    "everything off until an admin enables it after verifying the mail provider",
  );
  await assert.rejects(db.execute("INSERT INTO shift_notification_settings (id) VALUES (2)"), /CHECK/, "single row");
  await assert.rejects(db.execute("DELETE FROM shift_notification_settings"), /settings_row_required/, "the row cannot be deleted");
  assert.equal((await db.execute("SELECT count(*) AS n FROM shift_notification_settings")).rows[0]!.n, 1);
  await assert.rejects(db.execute("UPDATE shift_notification_settings SET clock_in_reminder = 2"), /CHECK/);
  await assert.rejects(db.execute("UPDATE shift_notification_settings SET updated_by = 'nobody'"), /FOREIGN KEY/);

  const cols = "id, idempotency_key, employee_id, type, occurrence_date, shift_start_at, shift_end_at, shift_timezone, scheduled_at, expires_at, next_attempt_at";
  const row = (o: Record<string, string | null> = {}) => {
    const v = {
      id: `n${Math.random()}`,
      key: `k${Math.random()}`,
      emp: "p1",
      type: "CLOCK_IN_REMINDER",
      sched: "2026-11-23T08:50:00.000Z",
      exp: "2026-11-23T09:15:00.000Z",
      status: "PENDING",
      skip: null,
      sent: null,
      ...o,
    };
    return db.execute({
      sql: `INSERT INTO shift_notifications (${cols}, status, skip_reason, sent_at) VALUES (?, ?, ?, ?, '2026-11-23', '2026-11-23T09:00:00.000Z', '2026-11-23T17:00:00.000Z', 'UTC', ?, ?, ?, ?, ?, ?)`,
      args: [v.id, v.key, v.emp, v.type, v.sched, v.exp, v.sched, v.status, v.skip, v.sent],
    });
  };

  await row({ id: "a", key: "CLOCK_IN_REMINDER:p1:2026-11-23T09:00:00.000Z" });
  const a = (await db.execute("SELECT status, attempts, created_at FROM shift_notifications WHERE id = 'a'")).rows[0]!;
  assert.deepEqual([a.status, a.attempts], ["PENDING", 0], "defaults");
  assert.ok(String(a.created_at).endsWith("Z"));
  await assert.rejects(row({ key: "CLOCK_IN_REMINDER:p1:2026-11-23T09:00:00.000Z" }), /UNIQUE/, "idempotency key");
  await assert.rejects(row({ type: "LUNCH_REMINDER" }), /CHECK/, "bad type");
  await assert.rejects(row({ status: "QUEUED" }), /CHECK/, "bad status");
  await assert.rejects(row({ status: "SENT" }), /CHECK/, "SENT without sent_at");
  await row({ status: "SENT", sent: "2026-11-23T08:50:01.000Z" });
  await assert.rejects(row({ status: "SKIPPED" }), /CHECK/, "SKIPPED without a reason");
  await row({ status: "SKIPPED", skip: "HOLIDAY" });
  await assert.rejects(row({ exp: "2026-11-23T08:50:00.000Z" }), /CHECK/, "expires_at = scheduled_at");
  await assert.rejects(row({ exp: "2026-11-23T08:00:00.000Z" }), /CHECK/, "expires_at before scheduled_at");
  await assert.rejects(row({ emp: "nobody" }), /FOREIGN KEY/);
  await assert.rejects(row({ key: "" }), /CHECK/, "empty key");
  await assert.rejects(db.execute("UPDATE shift_notifications SET attempts = -1 WHERE id = 'a'"), /CHECK/);
  await assert.rejects(db.execute(`UPDATE shift_notifications SET last_error = '${"x".repeat(301)}' WHERE id = 'a'`), /CHECK/);

  const indexes = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'shift_notifications' AND name NOT LIKE 'sqlite_%' ORDER BY name")).rows.map((r) => r.name);
  assert.deepEqual(indexes, ["shift_notifications_due", "shift_notifications_employee", "shift_notifications_scheduled"]);
  assert.deepEqual(await migrate(db), [], "idempotent");
  db.close();
});
