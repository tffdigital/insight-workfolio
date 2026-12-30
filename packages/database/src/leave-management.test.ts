// Migration 0038 (leave management v2): short-leave cap, append-only closing rows, the leave_ledger view,
// unique monthly entitlements, append-only adjustments/imports/audit, the single policy row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabase, guardViolation, isUniqueViolation, migrate } from "../dist/index.js";

const GENERAL = "00000000-0000-4000-8000-000000000001";

async function setup() {
  const db = createDatabase({ url: ":memory:" });
  await migrate(db);
  await db.execute("INSERT INTO users (id, email, role) VALUES ('u1', 'e@example.com', 'EMPLOYEE'), ('a1', 'a@example.com', 'ADMIN')");
  await db.execute("INSERT INTO employee_profiles (id, user_id, employee_code, full_name) VALUES ('p1', 'u1', 'EMP-1', 'E')");
  return db;
}
const request = (db: Awaited<ReturnType<typeof setup>>, id: string, date: string, extra = "") =>
  db.execute(`INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion${extra ? ", status, decided_by, decided_at" : ""})
              VALUES ('${id}', 'p1', 'u1', '${date}', '${date}', 'FULL_DAY'${extra})`);
const ledger = async (db: Awaited<ReturnType<typeof setup>>) =>
  Object.fromEntries((await db.execute("SELECT id, source, status FROM leave_ledger ORDER BY id")).rows.map((r) => [r.id, `${r.source}:${r.status}`]));

test("0038: policy row defaults (off), General draws on the entitlement, short leave at most 120 minutes", async () => {
  const db = await setup();
  const p = (await db.execute("SELECT * FROM leave_policy")).rows;
  assert.equal(p.length, 1);
  assert.deepEqual([p[0]!.enabled, p[0]!.effective_month, p[0]!.full_days_per_month, p[0]!.short_leaves_per_month, p[0]!.carry_forward_max_days, p[0]!.joiner_cutoff_day], [0, null, 1, 2, 0, 15]);
  await assert.rejects(db.execute("DELETE FROM leave_policy"), /settings_row_required/);
  await assert.rejects(db.execute("UPDATE leave_policy SET enabled = 1"), /CHECK constraint/, "enabled needs an effective month");
  await assert.rejects(db.execute("UPDATE leave_policy SET effective_month = '2026-13'"), /CHECK constraint/);
  assert.equal((await db.execute(`SELECT monthly_entitlement FROM leave_types WHERE id = '${GENERAL}'`)).rows[0]!.monthly_entitlement, 1);

  const short = (id: string, from: string, to: string) =>
    db.execute(`INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time) VALUES ('${id}', 'p1', 'u1', '2026-12-02', '2026-12-02', 'SHORT', '${from}', '${to}')`);
  await short("s1", "09:00", "11:00");
  await assert.rejects(short("s2", "09:00", "11:01"), (e) => guardViolation(e) === "short_leave_too_long");
  await assert.rejects(short("s3", "00:00", "23:59"), (e) => guardViolation(e) === "short_leave_too_long");
  db.close();
});

test("0038: closing rows: REVOKED needs APPROVED, CANCELLED needs PENDING, once per request, never changed; the ledger shows the effective status", async () => {
  const db = await setup();
  await request(db, "pend", "2026-12-01");
  await request(db, "appr", "2026-12-02", ", 'APPROVED', 'a1', '2026-12-01T00:00:00.000Z'");
  await request(db, "pend2", "2026-12-03");
  const close = (id: string, req: string, kind: string, replaced: string | null = null) =>
    db.execute({ sql: "INSERT INTO leave_revocations (id, leave_request_id, kind, replaced_by, reason, revoked_by) VALUES (?, ?, ?, ?, 'Owner asked', 'a1')", args: [id, req, kind, replaced] });
  await assert.rejects(close("v0", "pend", "REVOKED"), (e) => guardViolation(e) === "leave_not_revocable");
  await assert.rejects(close("v0", "appr", "CANCELLED"), (e) => guardViolation(e) === "leave_not_revocable");
  await assert.rejects(close("v0", "pend", "SUPERSEDED"), /CHECK constraint/, "a correction names its replacement");
  await close("v1", "appr", "REVOKED");
  await assert.rejects(close("v2", "appr", "REVOKED"), (e) => isUniqueViolation(e, "leave_revocations.leave_request_id"), "once only");
  await close("v3", "pend", "CANCELLED");
  await close("v4", "pend2", "SUPERSEDED", "appr");
  await assert.rejects(db.execute("UPDATE leave_revocations SET reason = 'changed' WHERE id = 'v1'"), (e) => guardViolation(e) === "append_only");
  await assert.rejects(db.execute("DELETE FROM leave_revocations"), (e) => guardViolation(e) === "append_only");
  await assert.rejects(db.execute("UPDATE leave_requests SET status = 'APPROVED', decided_by = 'a1', decided_at = 'x' WHERE id = 'pend'"), (e) => guardViolation(e) === "already_reviewed", "a withdrawn request can no longer be decided");
  await assert.rejects(db.execute("UPDATE leave_requests SET entered_by = 'a1' WHERE id = 'appr'"), (e) => guardViolation(e) === "already_reviewed");
  assert.deepEqual(await ledger(db), { appr: "WORKFOLIO:REVOKED", pend: "WORKFOLIO:CANCELLED", pend2: "WORKFOLIO:SUPERSEDED" });
  db.close();
});

test("0038: entitlements unique per employee and month, immutable; adjustments, imports and audit append-only", async () => {
  const db = await setup();
  const ent = (id: string, month: string) =>
    db.execute(`INSERT INTO leave_entitlements (id, employee_id, month, full_days, short_leaves, source) VALUES ('${id}', 'p1', '${month}', 1, 2, 'SCHEDULER') ON CONFLICT (employee_id, month) DO NOTHING`);
  assert.equal((await ent("e1", "2026-12")).rowsAffected, 1);
  assert.equal((await ent("e2", "2026-12")).rowsAffected, 0, "a racing allocation is a no-op");
  await assert.rejects(ent("e3", "2026-00"), /CHECK constraint/);
  await assert.rejects(db.execute("UPDATE leave_entitlements SET full_days = 5"), (e) => guardViolation(e) === "append_only");

  await db.execute("INSERT INTO leave_import_batches (id, file_sha256, file_name, total_rows, imported_rows, duplicate_rows, failed_rows, created_by) VALUES ('b1', '" + "a".repeat(64) + "', 'f.csv', 1, 1, 0, 0, 'a1')");
  await assert.rejects(db.execute("INSERT INTO leave_import_batches (id, file_sha256, file_name, total_rows, imported_rows, duplicate_rows, failed_rows, created_by) VALUES ('b2', '" + "a".repeat(64) + "', 'g.csv', 1, 1, 0, 0, 'a1')"), (e) => isUniqueViolation(e, "file_sha256"));
  const hist = (id: string, ref: string, status = "APPROVED") =>
    db.execute(`INSERT INTO leave_history_records (id, employee_id, import_batch_id, source_ref, leave_type_id, start_date, end_date, portion, status) VALUES ('${id}', 'p1', 'b1', '${ref}', '${GENERAL}', '2026-03-02', '2026-03-02', 'FULL_DAY', '${status}')`);
  await hist("h1", "OLD-1");
  await assert.rejects(hist("h2", "OLD-1"), (e) => isUniqueViolation(e), "one record per employee and source_ref");
  await assert.rejects(hist("h3", "OLD-3", "REVOKED"), /CHECK constraint/);
  assert.deepEqual(await ledger(db), { h1: "IMPORT:APPROVED" });
  await assert.rejects(db.execute("DELETE FROM leave_history_records"), (e) => guardViolation(e) === "append_only");

  const adj = (id: string, delta: number, batch = "NULL", ref = "NULL") =>
    db.execute(`INSERT INTO leave_adjustments (id, employee_id, month, full_days_delta, reason, import_batch_id, source_ref, created_by) VALUES ('${id}', 'p1', '2026-12', ${delta}, 'Correction', ${batch}, ${ref}, 'a1')`);
  await adj("a1", 0.5);
  await assert.rejects(adj("a2", 0.25), /CHECK constraint/, "steps of 0.5");
  await assert.rejects(adj("a3", 0), /CHECK constraint/, "must change something");
  await assert.rejects(adj("a4", 1, "'b1'"), /CHECK constraint/, "an imported adjustment has a source_ref");
  await assert.rejects(db.execute("UPDATE leave_adjustments SET reason = 'x'"), (e) => guardViolation(e) === "append_only");

  const audit = (id: string, actor: string, role: string) =>
    db.execute(`INSERT INTO leave_audit_events (id, action, actor_id, actor_role) VALUES ('${id}', 'POLICY_CHANGED', ${actor}, '${role}')`);
  await audit("x1", "'a1'", "SUPER_ADMIN");
  await audit("x2", "NULL", "SYSTEM");
  await assert.rejects(audit("x3", "NULL", "ADMIN"), /CHECK constraint/, "only the system acts without an actor");
  await assert.rejects(audit("x4", "'a1'", "SYSTEM"), /CHECK constraint/);
  await assert.rejects(db.execute("UPDATE leave_audit_events SET reason = 'x'"), (e) => guardViolation(e) === "append_only");
  await assert.rejects(db.execute("DELETE FROM leave_audit_events"), (e) => guardViolation(e) === "append_only");
  db.close();
});
