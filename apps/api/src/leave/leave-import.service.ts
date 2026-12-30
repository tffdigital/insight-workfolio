import { createHash, randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, Inject, Injectable } from "@nestjs/common";
import { isUniqueViolation, type DatabaseClient, type Row } from "@workfolio/database";
import {
  DEFAULT_LEAVE_TYPE_ID,
  LEAVE_IMPORT_COLUMNS,
  LEAVE_IMPORT_ERRORS_COLUMN,
  LEAVE_IMPORT_MAX_ROWS,
  leaveImportAdjustmentRowSchema,
  leaveImportLeaveRowSchema,
  leaveImportNaturalRef,
  leaveOverlaps,
  leaveWhen,
  localDate,
  minutesOf,
  parseCsv,
  SHORT_LEAVE_MAX_MINUTES,
  type EmployeeRef,
  type HistoricalLeaveRecord,
  type LeaveImportAdjustmentRow,
  type LeaveImportBatch,
  type LeaveImportLeaveRow,
  type LeaveImportPreview,
  type LeaveImportPreviewRow,
  type LeaveImportResult,
  type LeavePortion,
  type Paginated,
} from "@workfolio/shared";
import type { z } from "zod";
import type { AuthContext } from "../auth/auth.service.js";
import { str } from "../attendance/sessions.js";
import { readScope, scopeSql } from "../common/scope.js";
import { DATABASE } from "../database/database.module.js";
import { EmployeesService } from "../employees/employees.service.js";
import { leaveAudit, LeaveWriter, type Exec } from "./leave-audit.js";
import { slotOf } from "./leave-entitlement.service.js";

const IDS = "(SELECT value FROM json_each(?))";
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const LEAVE_ONLY = ["leave_type", "start_date", "end_date", "portion", "start_time", "end_time", "status"] as const;
const ADJUSTMENT_ONLY = ["month", "full_days_delta", "short_leaves_delta"] as const;

type Planned = { row: LeaveImportPreviewRow; employeeId: string; ref: string; typeId: string | null };

const toBatch = (r: Row): LeaveImportBatch => ({
  id: String(r.id),
  fileName: String(r.file_name),
  fileSha256: String(r.file_sha256),
  totalRows: Number(r.total_rows),
  importedRows: Number(r.imported_rows),
  duplicateRows: Number(r.duplicate_rows),
  failedRows: Number(r.failed_rows),
  createdBy: { id: String(r.created_by), email: String(r.created_email) },
  createdAt: String(r.created_at),
});

/**
 * Historical leave import (Super Admin): CSV in the LEAVE_IMPORT_COLUMNS template. Preview validates every
 * row (shared row schemas), maps employees by employee_code and types by name (default General), and marks
 * duplicates: the same source_ref (or the natural key of a LEAVE row without one) already imported for that
 * employee or repeated in the file, or a LEAVE row overlapping the employee's pending/approved Workfolio
 * leave. Commit re-runs the same analysis inside its transaction and stores only IMPORT rows; the file hash
 * is UNIQUE per batch, so the same file is never imported twice.
 */
@Injectable()
export class LeaveImportService {
  constructor(
    @Inject(DATABASE) private readonly db: DatabaseClient,
    private readonly writer: LeaveWriter,
    private readonly employees: EmployeesService,
  ) {}

  async preview(input: { fileName: string; csv: string }): Promise<LeaveImportPreview> {
    const fileSha256 = sha256(input.csv);
    const { rows } = await this.analyze(this.db, input.csv);
    const already = (await this.db.execute({ sql: "SELECT 1 FROM leave_import_batches WHERE file_sha256 = ?", args: [fileSha256] })).rows.length > 0;
    return { fileName: input.fileName, fileSha256, alreadyImported: already, totals: totals(rows), rows };
  }

  async commit(caller: AuthContext, input: { fileName: string; csv: string; fileSha256: string }): Promise<LeaveImportResult> {
    if (sha256(input.csv) !== input.fileSha256) throw new BadRequestException("The file changed since the preview; preview it again");
    const batchId = randomUUID();
    const skipped = await this.writer.run(async (tx) => {
      if ((await tx.execute({ sql: "SELECT 1 FROM leave_import_batches WHERE file_sha256 = ?", args: [input.fileSha256] })).rows.length) throw new ConflictException("This file was already imported");
      const { rows, plan } = await this.analyze(tx, input.csv);
      const t = totals(rows);
      try {
        await tx.execute({
          sql: "INSERT INTO leave_import_batches (id, file_sha256, file_name, total_rows, imported_rows, duplicate_rows, failed_rows, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          args: [batchId, input.fileSha256, input.fileName, t.rows, t.import, t.duplicate, t.error, caller.id],
        });
      } catch (err) {
        if (isUniqueViolation(err, "leave_import_batches.file_sha256")) throw new ConflictException("This file was already imported");
        throw err;
      }
      for (const p of plan) {
        if (p.row.recordType === "LEAVE") {
          const r = p.row.record as LeaveImportLeaveRow;
          await tx.execute({
            sql: `INSERT INTO leave_history_records (id, employee_id, import_batch_id, source_ref, leave_type_id, start_date, end_date, portion, start_time, end_time, status, note)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [randomUUID(), p.employeeId, batchId, p.ref, p.typeId, r.startDate, r.endDate, r.portion, r.startTime ?? null, r.endTime ?? null, r.status, r.note ?? null],
          });
        } else {
          const r = p.row.record as LeaveImportAdjustmentRow;
          await tx.execute({
            sql: `INSERT INTO leave_adjustments (id, employee_id, month, full_days_delta, short_leaves_delta, reason, import_batch_id, source_ref, created_by)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [randomUUID(), p.employeeId, r.month, r.fullDaysDelta, r.shortLeavesDelta, r.note, batchId, p.ref, caller.id],
          });
        }
      }
      await leaveAudit(tx, {
        action: "HISTORY_IMPORTED",
        actorId: caller.id,
        actorRole: "SUPER_ADMIN",
        relatedId: batchId,
        next: { fileName: input.fileName, fileSha256: input.fileSha256, totalRows: t.rows, importedRows: t.import, duplicateRows: t.duplicate, failedRows: t.error },
      });
      return rows.filter((r) => r.outcome !== "IMPORT");
    });
    return { batch: (await this.batches({ page: 1, pageSize: 1 }, batchId)).items[0]!, skipped };
  }

  async batches(q: { page: number; pageSize: number }, id?: string): Promise<Paginated<LeaveImportBatch>> {
    const where = id ? "WHERE b.id = ?" : "";
    const [rows, count] = await this.db.batch(
      [
        { sql: `SELECT b.*, u.email AS created_email FROM leave_import_batches b JOIN users u ON u.id = b.created_by ${where} ORDER BY b.created_at DESC, b.id LIMIT ? OFFSET ?`, args: [...(id ? [id] : []), q.pageSize, (q.page - 1) * q.pageSize] },
        { sql: `SELECT count(*) AS n FROM leave_import_batches b ${where}`, args: id ? [id] : [] },
      ],
      "read",
    );
    return { items: rows!.rows.map(toBatch), total: Number(count!.rows[0]!.n), page: q.page, pageSize: q.pageSize };
  }

  /** Imported records. Employees: their own; team heads: their teams; admins: everyone (filters optional). */
  async history(caller: AuthContext, q: { employeeId?: string; mine: boolean; importBatchId?: string; page: number; pageSize: number }): Promise<Paginated<HistoricalLeaveRecord>> {
    const scope = readScope(caller, "leave:read-all");
    const target = q.mine || q.employeeId || scope === "own" ? await this.employees.attendanceTarget(caller, q.mine ? undefined : q.employeeId, "leave:read-all") : null;
    const s = target ? { sql: "", args: [] } : scopeSql(caller, "leave:read-all", "h.employee_id");
    const where = `WHERE (?1 IS NULL OR h.employee_id = ?1) AND (?2 IS NULL OR h.import_batch_id = ?2)${s.sql.replace("?", "?3")}`;
    const args = [target?.id ?? null, q.importBatchId ?? null, s.args[0] ?? null];
    const [rows, count] = await this.db.batch(
      [
        {
          sql: `SELECT h.*, p.full_name, p.employee_code, p.timezone, t.name AS type_name FROM leave_history_records h
                JOIN employee_profiles p ON p.id = h.employee_id JOIN leave_types t ON t.id = h.leave_type_id
                ${where} ORDER BY h.start_date DESC, h.id LIMIT ?4 OFFSET ?5`,
          args: [...args, q.pageSize, (q.page - 1) * q.pageSize],
        },
        { sql: `SELECT count(*) AS n FROM leave_history_records h ${where}`, args },
      ],
      "read",
    );
    if (target && q.employeeId) await this.employees.auditRead(caller, target, "EMPLOYEE_ATTENDANCE_VIEWED", { view: "leave-history" });
    const items = rows!.rows.map((r): HistoricalLeaveRecord => ({
      id: String(r.id),
      employee: { id: String(r.employee_id), fullName: String(r.full_name), employeeCode: String(r.employee_code), timezone: String(r.timezone) },
      importBatchId: String(r.import_batch_id),
      sourceRef: String(r.source_ref),
      leaveType: { id: String(r.leave_type_id), name: String(r.type_name) },
      startDate: String(r.start_date),
      endDate: String(r.end_date),
      portion: r.portion as LeavePortion,
      startTime: str(r.start_time),
      endTime: str(r.end_time),
      status: r.status as HistoricalLeaveRecord["status"],
      note: str(r.note),
      importedAt: String(r.created_at),
    }));
    return { items, total: Number(count!.rows[0]!.n), page: q.page, pageSize: q.pageSize };
  }

  /** Every row's outcome, and the rows to store. Throws 400 for a file that is not the template at all. */
  private async analyze(q: Exec, csv: string): Promise<{ rows: LeaveImportPreviewRow[]; plan: Planned[] }> {
    let table: string[][];
    try {
      table = parseCsv(csv);
    } catch (err) {
      throw new BadRequestException(`The file is not valid CSV: ${(err as Error).message}`);
    }
    const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
    // A failed-row file (failedRowsCsv) carries a trailing "errors" column: ignored, so it can be fixed and re-imported.
    const withErrors = header.at(-1) === LEAVE_IMPORT_ERRORS_COLUMN;
    if (withErrors) header.pop();
    if (header.join(",") !== LEAVE_IMPORT_COLUMNS.join(",")) throw new BadRequestException(`The first line must be the template header: ${LEAVE_IMPORT_COLUMNS.join(",")}`);
    // Record number + 1 = the CSV line (exact unless a quoted field spans lines).
    const body = table.slice(1).map((fields, i) => ({ line: i + 2, fields })).filter((r) => r.fields.some((f) => f.trim() !== ""));
    if (!body.length) throw new BadRequestException("The file has no rows");
    if (body.length > LEAVE_IMPORT_MAX_ROWS) throw new BadRequestException(`A file can have at most ${LEAVE_IMPORT_MAX_ROWS} rows`);

    const col = (fields: string[], name: (typeof LEAVE_IMPORT_COLUMNS)[number]) => (fields[LEAVE_IMPORT_COLUMNS.indexOf(name)] ?? "").trim();
    const codes = [...new Set(body.map((r) => col(r.fields, "employee_code").toUpperCase()).filter(Boolean))];
    const emps = (await q.execute({ sql: `SELECT id, employee_code, full_name, timezone FROM employee_profiles WHERE upper(employee_code) IN ${IDS}`, args: [JSON.stringify(codes)] })).rows;
    const byCode = new Map(emps.map((e) => [String(e.employee_code).toUpperCase(), { id: String(e.id), fullName: String(e.full_name), employeeCode: String(e.employee_code), timezone: String(e.timezone) } satisfies EmployeeRef]));
    const ids = JSON.stringify(emps.map((e) => String(e.id)));
    const types = (await q.execute("SELECT id, name FROM leave_types")).rows;
    const history = (await q.execute({ sql: `SELECT employee_id, source_ref, start_date, end_date, portion, start_time, end_time, status FROM leave_history_records WHERE employee_id IN ${IDS}`, args: [ids] })).rows;
    const historyRefs = new Set(history.map((r) => `${r.employee_id}|${r.source_ref}`));
    const heldHistory = history.filter((r) => r.status === "APPROVED" || r.status === "PENDING");
    /** APPROVED/PENDING LEAVE rows of this file already planned for import (a day must not be counted twice). */
    const planned: { employeeId: string; slot: LeaveImportLeaveRow; line: number; ref: string }[] = [];
    const adjustmentRefs = new Set((await q.execute({ sql: `SELECT employee_id, source_ref FROM leave_adjustments WHERE source_ref IS NOT NULL AND employee_id IN ${IDS}`, args: [ids] })).rows.map((r) => `${r.employee_id}|${r.source_ref}`));
    const live = (await q.execute({ sql: `SELECT employee_id, start_date, end_date, portion, start_time, end_time, status FROM leave_ledger WHERE source = 'WORKFOLIO' AND status IN ('PENDING', 'APPROVED') AND employee_id IN ${IDS}`, args: [ids] })).rows;

    const seen = new Map<string, number>();
    const rows: LeaveImportPreviewRow[] = [];
    const plan: Planned[] = [];
    for (const { line, fields } of body) {
      const errors: string[] = [];
      const warnings: string[] = [];
      const get = (name: (typeof LEAVE_IMPORT_COLUMNS)[number]) => col(fields, name);
      const opt = (name: (typeof LEAVE_IMPORT_COLUMNS)[number]) => get(name) || undefined;
      const kind = get("record_type").toUpperCase();
      const recordType = kind === "LEAVE" || kind === "ADJUSTMENT" ? kind : null;
      const width = LEAVE_IMPORT_COLUMNS.length + (withErrors ? 1 : 0);
      if (fields.length !== width && !(withErrors && fields.length === LEAVE_IMPORT_COLUMNS.length)) errors.push(`Expected ${LEAVE_IMPORT_COLUMNS.length} columns, found ${fields.length}`);
      let parsed: z.ZodSafeParseResult<LeaveImportLeaveRow | LeaveImportAdjustmentRow> | null = null;
      if (recordType === "LEAVE") {
        if (ADJUSTMENT_ONLY.some((c) => get(c))) errors.push("month, full_days_delta and short_leaves_delta are only for ADJUSTMENT rows");
        parsed = leaveImportLeaveRowSchema.safeParse({
          recordType, employeeCode: get("employee_code"), sourceRef: opt("source_ref"), leaveType: opt("leave_type"), startDate: get("start_date"), endDate: get("end_date"),
          portion: get("portion").toUpperCase(), startTime: opt("start_time"), endTime: opt("end_time"), status: get("status").toUpperCase(), note: opt("note"),
        });
      } else if (recordType === "ADJUSTMENT") {
        if (LEAVE_ONLY.some((c) => get(c))) errors.push("Leave columns (leave_type to status) are only for LEAVE rows");
        parsed = leaveImportAdjustmentRowSchema.safeParse({
          recordType, employeeCode: get("employee_code"), sourceRef: get("source_ref"), month: get("month"), fullDaysDelta: opt("full_days_delta"), shortLeavesDelta: opt("short_leaves_delta"), note: get("note"),
        });
      } else errors.push("record_type must be LEAVE or ADJUSTMENT");
      if (parsed && !parsed.success) errors.push(...parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)));
      const record = parsed?.success ? parsed.data : null;
      const employee = byCode.get(get("employee_code").toUpperCase()) ?? null;
      if (!employee && get("employee_code")) errors.push(`No employee has the code ${get("employee_code")}`);

      let duplicate: string | null = null;
      let ref = "";
      let typeId: string | null = null;
      if (record && employee && record.recordType === "LEAVE") {
        const type = record.leaveType ? types.find((t) => String(t.name).toLowerCase() === record.leaveType!.toLowerCase()) : types.find((t) => t.id === DEFAULT_LEAVE_TYPE_ID);
        if (!type) errors.push(`No leave type is named ${record.leaveType}`);
        typeId = type ? String(type.id) : null;
        ref = record.sourceRef ?? leaveImportNaturalRef(record);
        if (record.status === "PENDING") warnings.push("PENDING history is kept as a record only: it uses no entitlement and cannot be decided in Workfolio");
        if (record.portion === "SHORT" && record.startTime && record.endTime && minutesOf(record.endTime) - minutesOf(record.startTime) > SHORT_LEAVE_MAX_MINUTES) {
          warnings.push(`Short leave longer than ${SHORT_LEAVE_MAX_MINUTES / 60} hours (allowed for history only)`);
        }
        if (record.startDate > localDate(Date.now(), employee.timezone)) warnings.push("The leave is in the future: use a leave request instead of history");
        const key = `L|${employee.id}|${ref}`;
        const clash = live.find((w) => w.employee_id === employee.id && leaveOverlaps(record, slotOf(w)));
        const holds = record.status === "APPROVED" || record.status === "PENDING";
        const oldClash = holds ? heldHistory.find((h) => h.employee_id === employee.id && leaveOverlaps(record, slotOf(h))) : undefined;
        const fileClash = holds ? planned.find((p) => p.employeeId === employee.id && leaveOverlaps(record, p.slot)) : undefined;
        if (historyRefs.has(`${employee.id}|${ref}`)) duplicate = `Already imported (source_ref ${ref})`;
        else if (seen.has(key)) duplicate = `Repeats line ${seen.get(key)}`;
        else if (clash) duplicate = `The same leave exists in Workfolio (${String(clash.status).toLowerCase()} request for ${leaveWhen(slotOf(clash))})`;
        else if (oldClash) duplicate = `Overlaps imported history ${String(oldClash.source_ref)} (${leaveWhen(slotOf(oldClash))})`;
        else if (fileClash) duplicate = `Overlaps line ${fileClash.line} (source_ref ${fileClash.ref}) of this file`;
        if (!errors.length && !seen.has(key)) seen.set(key, line);
        if (!errors.length && !duplicate && holds) planned.push({ employeeId: employee.id, slot: record, line, ref });
      } else if (record && employee && record.recordType === "ADJUSTMENT") {
        ref = record.sourceRef;
        const key = `A|${employee.id}|${ref}`;
        if (adjustmentRefs.has(`${employee.id}|${ref}`)) duplicate = `Already imported (source_ref ${ref})`;
        else if (seen.has(key)) duplicate = `Repeats line ${seen.get(key)}`;
        if (!errors.length && !seen.has(key)) seen.set(key, line);
      }
      const outcome = errors.length ? "ERROR" : duplicate ? "DUPLICATE" : "IMPORT";
      if (duplicate && !errors.length) errors.push(duplicate);
      const row: LeaveImportPreviewRow = { line, recordType, employee, outcome, errors, warnings, record, cells: fields };
      rows.push(row);
      if (outcome === "IMPORT") plan.push({ row, employeeId: employee!.id, ref, typeId });
    }
    return { rows, plan };
  }
}

const totals = (rows: LeaveImportPreviewRow[]) => ({
  rows: rows.length,
  import: rows.filter((r) => r.outcome === "IMPORT").length,
  duplicate: rows.filter((r) => r.outcome === "DUPLICATE").length,
  error: rows.filter((r) => r.outcome === "ERROR").length,
});
