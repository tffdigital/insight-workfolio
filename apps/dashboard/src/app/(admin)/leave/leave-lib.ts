import { LEAVE_IMPORT_COLUMNS, LEAVE_IMPORT_ERRORS_COLUMN, type LeaveImportPreviewRow, type LeaveStatus } from "@workfolio/shared";
import type { Tone } from "@/components/kit";

/** Pure helpers of the Leave management screens (unit-tested in leave-lib.test.ts). */

export const STATUS_TONE: Record<LeaveStatus, Tone> = {
  PENDING: "warning",
  APPROVED: "success",
  REJECTED: "danger",
  CANCELLED: "neutral",
  REVOKED: "danger",
  SUPERSEDED: "info",
};

/** "?a=1&b=x" from a filter object; undefined, null and "" are left out. "" when nothing is set. */
export function toQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

export interface Viewer {
  userId: string;
  /** Approve / reject (admins with leave:review; team heads for their members). */
  canReview: boolean;
  /** Super Admin leave administration (leave:administer). */
  canAdminister: boolean;
}
/** Which actions a request offers this viewer. The API checks every one again; this only hides buttons. */
export function leaveActions(r: { status: LeaveStatus; requestedBy: { id: string } }, v: Viewer) {
  const own = r.requestedBy.id === v.userId;
  return {
    decide: r.status === "PENDING" && v.canReview && !own,
    correct: v.canAdminister && (r.status === "PENDING" || r.status === "APPROVED"),
    withdraw: v.canAdminister && r.status === "PENDING",
    revoke: v.canAdminister && r.status === "APPROVED",
  };
}

/** One CSV field: quoted when needed ("" escapes), and spreadsheet formulas neutralised with a leading '. */
export function csvField(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The failed-row report of an import: the raw cells of each line as uploaded, plus an "errors" column (the
 * reasons, and the line number). Fix the cells and upload the file again: the import ignores that column.
 */
export function failedRowsCsv(rows: readonly LeaveImportPreviewRow[]): string {
  const head = [...LEAVE_IMPORT_COLUMNS, LEAVE_IMPORT_ERRORS_COLUMN];
  const lines = rows.map((r) => {
    const cells = LEAVE_IMPORT_COLUMNS.map((_, i) => r.cells[i] ?? "");
    const errors = [`Line ${r.line} (${r.outcome})`, ...r.errors, ...r.warnings.map((w) => `Warning: ${w}`)].join("; ");
    return [...cells, errors].map(csvField).join(",");
  });
  return [head.join(","), ...lines].join("\r\n") + "\r\n";
}

const show = (v: unknown) => (v === undefined || v === null ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * Compact previous → next summary of an audit event: one line per changed top-level key ("status: PENDING →
 * APPROVED"); unchanged keys are left out. Non-object values give a single "a → b" line.
 */
export function auditDiff(previous: unknown, next: unknown): string[] {
  if (!isObj(previous) && !isObj(next)) return previous === next || (previous == null && next == null) ? [] : [`${show(previous)} → ${show(next)}`];
  const a = isObj(previous) ? previous : {};
  const b = isObj(next) ? next : {};
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return keys.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => `${k}: ${show(a[k])} → ${show(b[k])}`);
}

/** "2026-12" for a Date (local). */
export const monthOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
/** Accepts either a bare array or a Paginated body (list routes whose shape is not fixed by the contract). */
export const itemsOf = <T,>(r: T[] | { items: T[] }): T[] => (Array.isArray(r) ? r : r.items);
