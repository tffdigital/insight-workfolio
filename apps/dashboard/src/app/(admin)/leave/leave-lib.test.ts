// Run: pnpm --filter @workfolio/dashboard run test:unit
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEAVE_IMPORT_COLUMNS, parseCsv, type LeaveImportPreviewRow } from "@workfolio/shared";
import { auditDiff, csvField, failedRowsCsv, leaveActions, toQuery } from "./leave-lib.ts";

test("toQuery drops empty filters and keeps order", () => {
  assert.equal(toQuery({ status: "PENDING", employeeId: "", teamId: undefined, month: "2026-12", year: null, page: 2, pageSize: 20 }), "?status=PENDING&month=2026-12&page=2&pageSize=20");
  assert.equal(toQuery({ a: undefined }), "");
  assert.equal(toQuery({ q: "a&b c" }), "?q=a%26b+c");
});

test("leaveActions follows status, ownership and permission", () => {
  const sa = { userId: "me", canReview: true, canAdminister: true };
  const admin = { ...sa, canAdminister: false };
  const head = { userId: "me", canReview: true, canAdminister: false };
  const other = { id: "x" };
  assert.deepEqual(leaveActions({ status: "PENDING", requestedBy: other }, sa), { decide: true, correct: true, withdraw: true, revoke: false });
  assert.deepEqual(leaveActions({ status: "APPROVED", requestedBy: other }, sa), { decide: false, correct: true, withdraw: false, revoke: true });
  assert.deepEqual(leaveActions({ status: "PENDING", requestedBy: other }, admin), { decide: true, correct: false, withdraw: false, revoke: false });
  assert.deepEqual(leaveActions({ status: "APPROVED", requestedBy: other }, head), { decide: false, correct: false, withdraw: false, revoke: false });
  // Never decide your own request, but a Super Admin may still close it (the API decides).
  assert.equal(leaveActions({ status: "PENDING", requestedBy: { id: "me" } }, sa).decide, false);
  for (const status of ["REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED"] as const) {
    assert.deepEqual(leaveActions({ status, requestedBy: other }, sa), { decide: false, correct: false, withdraw: false, revoke: false });
  }
});

test("csvField quotes, escapes and neutralises formulas", () => {
  assert.equal(csvField('say "hi", ok'), '"say ""hi"", ok"');
  assert.equal(csvField("a\nb"), '"a\nb"');
  assert.equal(csvField("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvField("-0.5"), "-0.5");
  assert.equal(csvField(null), "");
});

test("failedRowsCsv keeps the raw cells, adds one errors column, and neutralises formulas", () => {
  const raw = ["LEAVE", "EMP-9", "R-1", "Sick", "2026-03-02", "2026-03-02", "full_day", "", "", "APPROVED", "", "", "", "multi\nline, \"quoted\""];
  const rows: LeaveImportPreviewRow[] = [
    { line: 3, recordType: "LEAVE", employee: null, outcome: "ERROR", errors: ["Unknown employee", 'Bad "type", really'], warnings: [], record: null, cells: raw },
    { line: 4, recordType: null, employee: null, outcome: "DUPLICATE", errors: ["Repeats line 3"], warnings: ["Old"], record: null, cells: ["=HYPERLINK(1)", "EMP-1"] },
  ];
  const parsed = parseCsv(failedRowsCsv(rows));
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], [...LEAVE_IMPORT_COLUMNS, "errors"]);
  assert.deepEqual(parsed[1]!.slice(0, LEAVE_IMPORT_COLUMNS.length), raw, "cells exactly as uploaded (portion not re-cased)");
  assert.equal(parsed[1]!.at(-1), 'Line 3 (ERROR); Unknown employee; Bad "type", really');
  assert.equal(parsed[2]![0], "'=HYPERLINK(1)", "formula escaped");
  assert.equal(parsed[2]!.length, LEAVE_IMPORT_COLUMNS.length + 1, "short rows padded");
  assert.equal(parsed[2]!.at(-1), "Line 4 (DUPLICATE); Repeats line 3; Warning: Old");
});

test("auditDiff lists only changed keys", () => {
  assert.deepEqual(auditDiff({ status: "PENDING", a: 1, n: { x: 1 } }, { status: "APPROVED", a: 1, n: { x: 2 } }), ["status: PENDING → APPROVED", 'n: {"x":1} → {"x":2}']);
  assert.deepEqual(auditDiff(null, { enabled: true }), ["enabled: — → true"]);
  assert.deepEqual(auditDiff(null, null), []);
  assert.deepEqual(auditDiff(1, 2), ["1 → 2"]);
});
