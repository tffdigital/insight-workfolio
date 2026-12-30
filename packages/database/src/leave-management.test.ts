// Migration 0038 (leave management): leave_requests is rebuilt with every row preserved; its triggers enforce the
// transition whitelist, immutability, no delete, no self-decision, overlaps (B9) and short-leave caps (B8).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabase, guardViolation, migrate, MIGRATIONS } from "../dist/index.js";

const GENERAL = "00000000-0000-4000-8000-000000000001";
const OLD_COLUMNS = "id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, reason, status, decided_by, decided_at, decision_note, created_at, updated_at, leave_type_id";
const guard = (name: string) => (e: unknown) => guardViolation(e) === name;

async function seeded() {
  const db = createDatabase({ url: ":memory:" });
  await migrate(db);
  await db.execute("INSERT INTO users (id, email, role) VALUES ('u1', 'e1@example.com', 'EMPLOYEE'), ('u2', 'e2@example.com', 'ADMIN'), ('a1', 'a@example.com', 'ADMIN')");
  await db.execute("INSERT INTO employee_profiles (id, user_id, employee_code, full_name) VALUES ('p1', 'u1', 'EMP-1', 'E1'), ('p2', 'u2', 'EMP-2', 'E2')");
  return db;
}
type Db = Awaited<ReturnType<typeof seeded>>;
const insert = (db: Db, id: string, cols: Record<string, string | number | null>) => {
  const row = { employee_id: "p1", requested_by: "u1", portion: "FULL_DAY", ...cols };
  return db.execute({ sql: `INSERT INTO leave_requests (id, ${Object.keys(row).join(", ")}) VALUES (?, ${Object.keys(row).map(() => "?").join(", ")})`, args: [id, ...Object.values(row)] });
};
const day = (d: string) => ({ start_date: d, end_date: d });
const short = (d: string, s: string, e: string, extra: Record<string, string> = {}) => ({ ...day(d), portion: "SHORT", start_time: s, end_time: e, ...extra });
const status = async (db: Db, id: string) => (await db.execute({ sql: "SELECT status FROM leave_requests WHERE id = ?", args: [id] })).rows[0]?.status;

test("0038 keeps every existing request (pending, approved, rejected, cancelled) unchanged", async () => {
  const db = createDatabase({ url: ":memory:" });
  const before0038 = MIGRATIONS.filter((m) => m.id < "0038");
  const rest = MIGRATIONS.splice(before0038.length);
  try {
    await migrate(db);
  } finally {
    MIGRATIONS.push(...rest);
  }
  await db.execute("INSERT INTO users (id, email, role) VALUES ('u1', 'e@example.com', 'EMPLOYEE'), ('a1', 'a@example.com', 'ADMIN')");
  await db.execute("INSERT INTO employee_profiles (id, user_id, employee_code, full_name) VALUES ('p1', 'u1', 'EMP-1', 'E')");
  await db.execute("INSERT INTO leave_types (id, name, paid, yearly_allowance_days) VALUES ('t1', 'Annual', 1, 12)");
  await db.execute(`INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, reason, leave_type_id) VALUES
    ('pending', 'p1', 'u1', '2026-11-02', '2026-11-04', 'FULL_DAY', NULL, NULL, 'Family', 't1'),
    ('approved', 'p1', 'u1', '2026-11-05', '2026-11-05', 'FIRST_HALF', NULL, NULL, NULL, NULL),
    ('rejected', 'p1', 'u1', '2026-11-06', '2026-11-06', 'SHORT', '09:00', '13:30', 'Dentist', NULL),
    ('cancelled', 'p1', 'u1', '2026-11-09', '2026-11-09', 'FULL_DAY', NULL, NULL, NULL, NULL)`);
  await db.execute("UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = '2026-11-01T00:00:00.000Z', decision_note = 'ok' WHERE id = 'approved'");
  await db.execute("UPDATE leave_requests SET status = 'REJECTED', decided_by = 'a1', decided_at = '2026-11-01T01:00:00.000Z' WHERE id = 'rejected'");
  await db.execute("UPDATE leave_requests SET status = 'CANCELLED', decided_by = 'u1', decided_at = '2026-11-01T02:00:00.000Z' WHERE id = 'cancelled'");
  const old = (await db.execute(`SELECT ${OLD_COLUMNS} FROM leave_requests ORDER BY id`)).rows.map((r) => ({ ...r }));
  assert.equal(old.length, 4);

  assert.deepEqual(await migrate(db), ["0038_leave_management"]);
  assert.deepEqual((await db.execute(`SELECT ${OLD_COLUMNS} FROM leave_requests ORDER BY id`)).rows.map((r) => ({ ...r })), old, "every old column, every row");
  const added = (await db.execute("SELECT DISTINCT source, admin_reason, paid_days, unpaid_days, revoked_by, superseded_by, supersedes_id FROM leave_requests")).rows.map((r) => ({ ...r }));
  assert.deepEqual(added, [{ source: "EMPLOYEE", admin_reason: null, paid_days: null, unpaid_days: null, revoked_by: null, superseded_by: null, supersedes_id: null }]);
  const indexes = (await db.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'leave_requests' AND name NOT LIKE 'sqlite_%' ORDER BY name")).rows.map((r) => r.name);
  assert.deepEqual(indexes, ["leave_requests_employee", "leave_requests_status", "leave_requests_supersedes", "leave_requests_type"]);
  assert.equal((await db.execute("PRAGMA foreign_key_check")).rows.length, 0);
  assert.equal(String((await db.execute("PRAGMA integrity_check")).rows[0]!.integrity_check), "ok");
  assert.equal((await db.execute("SELECT count(*) AS n FROM sqlite_master WHERE name = 'leave_requests_v2'")).rows[0]!.n, 0);

  // Legacy rows keep working: the pending one can still be approved (no snapshot needed), the approved one revoked.
  await db.execute(`UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = '2026-12-01T00:00:00.000Z', paid_days = 1, unpaid_days = 2, split_by_month = '{"2026-11":{"paid":1,"unpaid":2}}' WHERE id = 'pending'`);
  await db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = '2026-12-01T00:00:00.000Z', revoke_reason = 'Came to work' WHERE id = 'approved'");
  assert.deepEqual([await status(db, "pending"), await status(db, "approved")], ["APPROVED", "REVOKED"]);
  db.close();
});

test("transitions: only the whitelist; the request and a made decision never change; nothing is deleted", async () => {
  const db = await seeded();
  const already = guard("already_reviewed");
  for (const [id, d] of [["r1", "2026-03-02"], ["r2", "2026-03-03"], ["r3", "2026-03-04"], ["r4", "2026-03-05"]] as const) await insert(db, id, day(d));
  assert.equal((await db.execute("SELECT leave_type_id FROM leave_requests WHERE id = 'r1'")).rows[0]!.leave_type_id, GENERAL, "default type still filled (0021 behaviour)");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x', revoke_reason = 'why' WHERE id = 'r1'"), already, "PENDING -> REVOKED");
  await assert.rejects(db.execute("UPDATE leave_requests SET updated_at = 'x' WHERE id = 'r1'"), already, "no change without a transition");
  await assert.rejects(db.execute("UPDATE leave_requests SET start_date = '2026-03-09', end_date = '2026-03-09' WHERE id = 'r1'"), already);
  await assert.rejects(db.execute("UPDATE leave_requests SET source = 'ADMIN', admin_reason = 'because' WHERE id = 'r1'"), already);

  await db.execute(`UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = 't', paid_days = 1, unpaid_days = 0, split_by_month = '{"2026-03":{"paid":1,"unpaid":0}}' WHERE id = 'r1'`);
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REJECTED' WHERE id = 'r1'"), already, "APPROVED -> REJECTED");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'CANCELLED', decided_by = 'u1' WHERE id = 'r1'"), already);
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x', revoke_reason = 'why', paid_days = 0 WHERE id = 'r1'"), already, "split frozen");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x', revoke_reason = 'why', decision_note = 'later' WHERE id = 'r1'"), already, "decision frozen");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x' WHERE id = 'r1'"), /CHECK constraint/, "revoke needs a reason");
  await db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x', revoke_reason = 'why' WHERE id = 'r1'");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'APPROVED' WHERE id = 'r1'"), already, "REVOKED is final");
  await assert.rejects(db.execute("UPDATE leave_requests SET revoke_reason = 'other' WHERE id = 'r1'"), already);

  await db.execute("UPDATE leave_requests SET status = 'SUPERSEDED', superseded_by = 'a1', superseded_at = 'x', supersede_reason = 'dates' WHERE id = 'r2'");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = 't' WHERE id = 'r2'"), already, "SUPERSEDED is final");
  await db.execute("UPDATE leave_requests SET status = 'REJECTED', decided_by = 'a1', decided_at = 't' WHERE id = 'r3'");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'APPROVED' WHERE id = 'r3'"), already);
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REJECTED', decided_by = 'a1', decided_at = 't', paid_days = 0, unpaid_days = 1 WHERE id = 'r4'"), already, "no split unless approved");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = 't', paid_days = 1 WHERE id = 'r4'"), /CHECK constraint/, "paid and unpaid together");
  await assert.rejects(db.execute("DELETE FROM leave_requests WHERE id = 'r4'"), guard("append_only"));
  await assert.rejects(insert(db, "x1", { ...day("2026-03-10"), source: "ADMIN" }), /CHECK constraint/, "an admin entry needs its reason");
  db.close();
});

test("no self-decision (B11) and only the employee cancels (B12), on insert and update", async () => {
  const db = await seeded();
  const self = guard("self_decision");
  // p2 is an Admin with an employee profile (u2): they never decide their own leave.
  await insert(db, "s1", { employee_id: "p2", requested_by: "u2", ...day("2026-04-01") });
  await assert.rejects(db.execute(`UPDATE leave_requests SET status = 'APPROVED', decided_by = 'u2', decided_at = 't', paid_days = 1, unpaid_days = 0, split_by_month = '{"2026-04":{"paid":1,"unpaid":0}}' WHERE id = 's1'`), self);
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REJECTED', decided_by = 'u2', decided_at = 't' WHERE id = 's1'"), self);
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'SUPERSEDED', superseded_by = 'u2', superseded_at = 't', supersede_reason = 'mine' WHERE id = 's1'"), self);
  await db.execute(`UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = 't', paid_days = 1, unpaid_days = 0, split_by_month = '{"2026-04":{"paid":1,"unpaid":0}}' WHERE id = 's1'`);
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'u2', revoked_at = 't', revoke_reason = 'mine' WHERE id = 's1'"), self);
  // Created on behalf by someone else and approved at once: fine. By themselves: refused.
  await insert(db, "s2", { employee_id: "p2", requested_by: "a1", ...day("2026-04-02"), source: "ADMIN", admin_reason: "phoned in", status: "APPROVED", decided_by: "a1", decided_at: "t", paid_days: 1, unpaid_days: 0, split_by_month: '{"2026-04":{"paid":1,"unpaid":0}}' });
  await assert.rejects(insert(db, "s3", { employee_id: "p2", requested_by: "u2", ...day("2026-04-03"), source: "ADMIN", admin_reason: "own entry", status: "APPROVED", decided_by: "u2", decided_at: "t", paid_days: 1, unpaid_days: 0, split_by_month: '{"2026-04":{"paid":1,"unpaid":0}}' }), self);

  const owner = guard("cancel_owner");
  await insert(db, "c1", { employee_id: "p2", requested_by: "a1", ...day("2026-04-06"), source: "ADMIN", admin_reason: "phoned in" });
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'CANCELLED', decided_by = 'a1', decided_at = 't' WHERE id = 'c1'"), owner, "an admin does not cancel for the employee");
  await db.execute("UPDATE leave_requests SET status = 'CANCELLED', decided_by = 'u2', decided_at = 't' WHERE id = 'c1'");
  await assert.rejects(insert(db, "c2", { ...day("2026-04-07"), status: "CANCELLED", decided_by: "a1", decided_at: "t" }), owner);
  await insert(db, "c3", { ...day("2026-04-08"), source: "IMPORT", admin_reason: "history", requested_by: "a1", status: "CANCELLED", decided_by: "a1", decided_at: "t" });
  db.close();
});

test("overlap guard (B9): active requests of one employee never overlap", async () => {
  const db = await seeded();
  const overlap = guard("leave_overlap");
  await insert(db, "f1", { start_date: "2026-05-04", end_date: "2026-05-06" });
  await assert.rejects(insert(db, "f2", { start_date: "2026-05-06", end_date: "2026-05-08" }), overlap);
  await assert.rejects(insert(db, "f3", { ...day("2026-05-05"), portion: "SECOND_HALF" }), overlap);
  await assert.rejects(insert(db, "f4", short("2026-05-04", "10:00", "11:00")), overlap);
  await insert(db, "f5", { ...day("2026-05-05"), employee_id: "p2", requested_by: "u2" }); // another employee
  await insert(db, "f6", { ...day("2026-05-05"), status: "REJECTED", decided_by: "a1", decided_at: "t" }); // inactive rows never clash

  await insert(db, "h1", { ...day("2026-05-11"), portion: "FIRST_HALF" });
  await insert(db, "h2", { ...day("2026-05-11"), portion: "SECOND_HALF" });
  await assert.rejects(insert(db, "h3", { ...day("2026-05-11"), portion: "FIRST_HALF" }), overlap);
  await assert.rejects(insert(db, "h4", short("2026-05-11", "16:00", "17:00")), overlap, "a half day and a short leave on one date");

  await insert(db, "s1", short("2026-05-12", "10:00", "11:00"));
  await assert.rejects(insert(db, "s3", short("2026-05-12", "10:30", "11:30")), overlap, "short leaves whose times intersect");
  await insert(db, "s2", short("2026-05-12", "11:00", "12:00")); // back to back
  await assert.rejects(insert(db, "s4", { ...day("2026-05-12"), portion: "FIRST_HALF" }), overlap);

  // Superseding frees the dates for the replacement in the same transaction.
  await db.batch([
    "UPDATE leave_requests SET status = 'SUPERSEDED', superseded_by = 'a1', superseded_at = 't', supersede_reason = 'moved' WHERE id = 'f1'",
    "INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, supersedes_id) VALUES ('f7', 'p1', 'u1', '2026-05-05', '2026-05-07', 'FULL_DAY', 'f1')",
  ], "write");
  assert.deepEqual([await status(db, "f1"), await status(db, "f7")], ["SUPERSEDED", "PENDING"]);
  db.close();
});

test("short-leave guards (B8): at most 120 minutes and 2 active per calendar month; imports exempt", async () => {
  const db = await seeded();
  await assert.rejects(insert(db, "l1", short("2026-06-01", "09:00", "11:01")), guard("short_leave_too_long"), "121 minutes");
  await insert(db, "l2", short("2026-06-01", "09:00", "11:00")); // exactly 120
  await insert(db, "l3", short("2026-06-02", "09:00", "10:00"));
  await assert.rejects(insert(db, "l4", short("2026-06-03", "09:00", "10:00")), guard("short_leave_limit"), "third in June");
  await insert(db, "l5", short("2026-07-01", "09:00", "10:00")); // another month
  await insert(db, "l6", short("2026-06-04", "09:00", "10:00", { status: "REJECTED", decided_by: "a1", decided_at: "t" })); // inactive: not counted, not refused
  await db.execute("UPDATE leave_requests SET status = 'CANCELLED', decided_by = 'u1', decided_at = 't' WHERE id = 'l3'");
  await insert(db, "l7", short("2026-06-03", "09:00", "10:00")); // a cancelled one frees its place
  // History is recorded as it happened.
  await insert(db, "i1", short("2026-06-05", "08:00", "12:00", { source: "IMPORT", admin_reason: "history", requested_by: "a1", status: "APPROVED", decided_by: "a1", decided_at: "t", paid_days: 0, unpaid_days: 0, split_by_month: "{}" }));
  await insert(db, "s9", short("2026-06-08", "09:00", "10:00", { employee_id: "p2", requested_by: "u2" })); // another employee
  db.close();
});

test("F-01: split_by_month is stored with the split, well formed, adds up, and is frozen once approved", async () => {
  const db = await seeded();
  const bad = guard("leave_split_invalid");
  const already = guard("already_reviewed");
  await insert(db, "m1", { start_date: "2026-01-30", end_date: "2026-02-03" });
  const approve = (split: string | null, paid = 2, unpaid = 3) =>
    db.execute({ sql: "UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = 't', paid_days = ?, unpaid_days = ?, split_by_month = ? WHERE id = 'm1'", args: [paid, unpaid, split] });
  await assert.rejects(approve(null), /CHECK constraint/, "a split total needs its months");
  await assert.rejects(approve("not json"), (e) => /malformed JSON|CHECK constraint/.test(String(e)) || bad(e));
  await assert.rejects(approve("[1]"), (e) => /CHECK constraint/.test(String(e)) || bad(e), "an object");
  await assert.rejects(approve('{"2026-01":{"paid":1,"unpaid":1},"2026-02":{"paid":1,"unpaid":1}}'), bad, "unpaid does not add up");
  await assert.rejects(approve('{"2026-01":{"paid":2,"unpaid":1},"2026-02":{"paid":1,"unpaid":2}}'), bad, "paid does not add up");
  await assert.rejects(approve('{"2026-01":{"paid":1,"unpaid":1},"2026-03":{"paid":1,"unpaid":2}}'), bad, "a month outside the request");
  await assert.rejects(approve('{"2026-1":{"paid":2,"unpaid":3}}'), bad, "YYYY-MM");
  await assert.rejects(approve('{"2026-01":{"paid":3,"unpaid":-1},"2026-02":{"paid":-1,"unpaid":4}}'), bad, "never negative");
  await assert.rejects(approve('{"2026-01":{"paid":"1","unpaid":1},"2026-02":{"paid":1,"unpaid":2}}'), bad, "numbers only");
  await assert.rejects(approve('{"2026-01":{"paid":1},"2026-02":{"paid":1,"unpaid":3}}'), bad, "both fields");
  await assert.rejects(approve('{"2026-01":{"paid":1,"unpaid":1,"x":0},"2026-02":{"paid":1,"unpaid":2}}'), bad, "nothing else");
  await assert.rejects(approve('{"2026-01":5}'), bad, "an object per month");
  await assert.rejects(approve(null, null as unknown as number, null as unknown as number), bad, "an approval always stores its split (QA-03)");
  // A month 13 sorts between December and the next January, so a cross-year request needs the 01-12 check (QA-04).
  const xy = { start_date: "2026-12-30", end_date: "2027-01-02", source: "ADMIN", admin_reason: "phoned in", requested_by: "a1", status: "APPROVED", decided_by: "a1", decided_at: "t", paid_days: 2, unpaid_days: 2 };
  await assert.rejects(insert(db, "m6", { ...xy, split_by_month: '{"2026-12":{"paid":1,"unpaid":1},"2026-13":{"paid":1,"unpaid":0},"2027-01":{"paid":0,"unpaid":1}}' }), bad, "month 01-12 (QA-04)");
  await assert.rejects(approve('{"2026-01":{"paid":1,"unpaid":1},"2026-01":{"paid":0,"unpaid":0},"2026-02":{"paid":1,"unpaid":2}}'), bad, "no duplicate months (QA-05)");
  await assert.rejects(db.execute(`UPDATE leave_requests SET split_by_month = '{}' WHERE id = 'm1'`), already, "no split while pending");
  const ok = '{"2026-01":{"paid":1,"unpaid":1},"2026-02":{"paid":1,"unpaid":2}}';
  await approve(ok);
  // Frozen: no direct edit (an Admin's holiday or schedule change, or anything else), nor on revoke.
  await assert.rejects(db.execute(`UPDATE leave_requests SET split_by_month = '{"2026-01":{"paid":0,"unpaid":2},"2026-02":{"paid":2,"unpaid":1}}' WHERE id = 'm1'`), already, "same totals, moved");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x', revoke_reason = 'why', split_by_month = '{}', paid_days = 0, unpaid_days = 0 WHERE id = 'm1'"), already);
  await db.execute("UPDATE leave_requests SET status = 'REVOKED', revoked_by = 'a1', revoked_at = 'x', revoke_reason = 'why' WHERE id = 'm1'");
  assert.deepEqual({ ...(await db.execute("SELECT paid_days, unpaid_days, split_by_month FROM leave_requests WHERE id = 'm1'")).rows[0] }, { paid_days: 2, unpaid_days: 3, split_by_month: ok });
  // Insert paths (approve on create, import) are checked the same way; half days and short leave ({}) are fine.
  await assert.rejects(insert(db, "m2", { ...day("2026-02-10"), source: "ADMIN", admin_reason: "phoned in", requested_by: "a1", status: "APPROVED", decided_by: "a1", decided_at: "t", paid_days: 1, unpaid_days: 0, split_by_month: '{"2026-02":{"paid":0,"unpaid":1}}' }), bad);
  await insert(db, "m3", { ...day("2026-02-10"), portion: "FIRST_HALF", source: "ADMIN", admin_reason: "phoned in", requested_by: "a1", status: "APPROVED", decided_by: "a1", decided_at: "t", paid_days: 0.5, unpaid_days: 0, split_by_month: '{"2026-02":{"paid":0.5,"unpaid":0}}' });
  await insert(db, "m4", { ...short("2026-02-11", "09:00", "10:00"), source: "ADMIN", admin_reason: "phoned in", requested_by: "a1", status: "APPROVED", decided_by: "a1", decided_at: "t", paid_days: 0, unpaid_days: 0, split_by_month: "{}" });
  await assert.rejects(insert(db, "m5", { ...day("2026-02-12"), split_by_month: "{}" }), /CHECK constraint/, "no split without the totals");
  db.close();
});

test("adjustments and leave audit are append-only and validated", async () => {
  const db = await seeded();
  const adj = (id: string, days: number, reason = "Opening balance", month = 3) =>
    db.execute({ sql: "INSERT INTO leave_adjustments (id, employee_id, year, month, days, reason, source, created_by) VALUES (?, 'p1', 2026, ?, ?, ?, 'ADMIN', 'a1')", args: [id, month, days, reason] });
  await adj("j1", 2.5);
  await adj("j2", -1);
  for (const [days, reason, month] of [[0, "zero days", 3], [0.25, "quarter", 3], [40, "too many", 3], [1, "no", 3], [1, "bad month", 13]] as const) {
    await assert.rejects(adj(`bad-${days}-${month}`, days, reason, month), /CHECK constraint/, `${days} ${reason}`);
  }
  await assert.rejects(db.execute("UPDATE leave_adjustments SET days = 3 WHERE id = 'j1'"), guard("append_only"));
  await assert.rejects(db.execute("DELETE FROM leave_adjustments WHERE id = 'j1'"), guard("append_only"));

  await db.execute("INSERT INTO leave_audit (id, action, actor_id, employee_id, adjustment_id, after_json, reason) VALUES ('x1', 'ADJUSTMENT_ADDED', 'a1', 'p1', 'j1', '{\"days\":2.5}', 'Opening balance')");
  await assert.rejects(db.execute("INSERT INTO leave_audit (id, action, actor_id) VALUES ('x2', 'DELETED', 'a1')"), /CHECK constraint/);
  await assert.rejects(db.execute("INSERT INTO leave_audit (id, action, actor_id, after_json) VALUES ('x3', 'APPROVED', 'a1', 'not json')"), /CHECK constraint/);
  await assert.rejects(db.execute("UPDATE leave_audit SET reason = 'x' WHERE id = 'x1'"), guard("append_only"));
  await assert.rejects(db.execute("DELETE FROM leave_audit"), guard("append_only"));
  db.close();
});
