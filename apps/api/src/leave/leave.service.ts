import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { guardViolation, isUniqueViolation, type DatabaseClient, type InStatement, type Row } from "@workfolio/database";
import {
  addDays,
  allocateLeave,
  DEFAULT_LEAVE_TYPE_ID,
  DEFAULT_TIMEZONE,
  hasPermission,
  LEAVE_ENTITLEMENT_RULE,
  LEAVE_POLICY,
  LEAVE_SUMMARY_DAY_RULE,
  LEAVE_WINDOW_DAYS,
  leaveDaysByMonth,
  leaveOverlaps,
  leaveWhen,
  localDate,
  parseLeaveAdjustmentCsv,
  parseLeaveRecordCsv,
  shortMinutesInMonth,
  tallyLeave,
  type AdminCreateLeave,
  type CreateLeave,
  type EditLeave,
  type EmployeeRef,
  type LeaveAdjustment,
  type LeaveAdjustmentInput,
  type LeaveAuditAction,
  type LeaveAuditEntry,
  type LeaveCalendarDay,
  type LeaveCalendarMeResponse,
  type LeaveCalendarQuery,
  type LeaveCalendarResponse,
  type LeaveCalendarRow,
  type LeaveEntitlementMeResponse,
  type LeaveEntitlementRow,
  type LeaveEntitlementsResponse,
  type LeaveImportResult,
  type LeaveLedger,
  type LeaveLedgerRequest,
  type LeaveMonthSplit,
  type LeavePortion,
  type LeaveRequest,
  type LeaveStatus,
  type LeaveSummaryMeResponse,
  type LeaveSummaryMeta,
  type LeaveSummaryQuery,
  type LeaveSummaryResponse,
  type LeaveSummaryRow,
  type LeaveType,
  type LeaveTypeInput,
  type Paginated,
  type UpdateLeaveTypeInput,
} from "@workfolio/shared";
import type { AuthContext } from "../auth/auth.service.js";
import { iso, str } from "../attendance/sessions.js";
import { EmployeeLocks } from "../common/employee-locks.js";
import { readScope, scopeSql } from "../common/scope.js";
import { DATABASE } from "../database/database.module.js";
import { EmployeesService } from "../employees/employees.service.js";
import { NotificationsService } from "../notifications/notifications.service.js";

const SELECT = `
  SELECT r.*, t.name AS type_name, t.paid AS type_paid, t.active AS type_active,
         ru.email AS requester_email, du.email AS decider_email, vu.email AS revoker_email, su.email AS superseder_email,
         p.full_name, p.employee_code, p.timezone, p.user_id AS employee_user_id, p.employment_status, eu.status AS account_status,
         (SELECT n.id FROM leave_requests n WHERE n.supersedes_id = r.id) AS superseded_by_id
  FROM leave_requests r
  JOIN employee_profiles p ON p.id = r.employee_id
  JOIN users eu ON eu.id = p.user_id
  JOIN users ru ON ru.id = r.requested_by
  JOIN leave_types t ON t.id = r.leave_type_id
  LEFT JOIN users du ON du.id = r.decided_by
  LEFT JOIN users vu ON vu.id = r.revoked_by
  LEFT JOIN users su ON su.id = r.superseded_by`;

const toType = (r: Row): LeaveType => ({
  id: String(r.id),
  name: String(r.name),
  paid: Number(r.paid) === 1,
  yearlyAllowanceDays: r.yearly_allowance_days === null ? null : Number(r.yearly_allowance_days),
  shortHoursPerMonth: r.short_hours_per_month === null ? null : Number(r.short_hours_per_month),
  active: Number(r.active) === 1,
});
const TYPE_COLUMNS = "id, name, paid, yearly_allowance_days, short_hours_per_month, active";
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const SUMMARY_META: LeaveSummaryMeta = { dayRule: LEAVE_SUMMARY_DAY_RULE };
const monthRange = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return { first: `${month}-01`, last: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10) };
};
const PORTION_LABEL: Record<LeavePortion, string> = { FULL_DAY: "full day", FIRST_HALF: "first half", SECOND_HALF: "second half", SHORT: "short" };
const userRef = (id: unknown, email: unknown) => (id ? { id: String(id), email: str(email) ?? "unknown user" } : null);

type Slot = { startDate: string; endDate: string; portion: LeavePortion; startTime?: string | null; endTime?: string | null };
/** A leave_requests row as the allocation needs it. */
interface Held extends Slot {
  id: string;
  employeeId: string;
  status: LeaveStatus;
  paidDays: number | null;
  /** F-01: split_by_month as stored at approval; null while undecided and for legacy approvals. */
  split: Map<string, LeaveMonthSplit> | null;
  decidedAt: string | null;
  revokedAt: string | null;
  supersededAt: string | null;
}
/** What an approval stores (B6, F-01): totals plus the per-month split, written together in one statement. */
type Split = { paidDays: number; unpaidDays: number; splitByMonth: Record<string, LeaveMonthSplit> };
const NO_DAYS: Split = { paidDays: 0, unpaidDays: 0, splitByMonth: {} }; // B8: short leave never uses days, never unpaid
const splitJson = (s: Split | null) => (s ? JSON.stringify(s.splitByMonth) : null);

/** What audit JSON keeps of a request: never the employee's free-text reason. */
const snapshot = (r: Pick<LeaveRequest, "startDate" | "endDate" | "portion" | "startTime" | "endTime" | "status" | "paidDays" | "unpaidDays" | "source"> & { leaveTypeId: string }) => ({
  startDate: r.startDate,
  endDate: r.endDate,
  portion: r.portion,
  startTime: r.startTime,
  endTime: r.endTime,
  leaveTypeId: r.leaveTypeId,
  status: r.status,
  paidDays: r.paidDays,
  unpaidDays: r.unpaidDays,
  source: r.source,
});

function toRequest(r: Row, projection: LeaveRequest["projection"] = null, legacy: LeaveRequest["allocation"] = null): LeaveRequest {
  const status = r.status as LeaveStatus;
  const requestedBy = userRef(r.requested_by, r.requester_email)!;
  const decidedBy = userRef(r.decided_by, r.decider_email);
  const revokedBy = userRef(r.revoked_by, r.revoker_email);
  const supersededBy = userRef(r.superseded_by, r.superseder_email);
  const paidDays = num(r.paid_days);
  const unpaidDays = num(r.unpaid_days);
  const source = r.source as LeaveRequest["source"];
  const history: LeaveRequest["history"] = [
    { action: source === "ADMIN" ? "CREATED_BY_ADMIN" : source === "IMPORT" ? "IMPORTED" : "SUBMITTED", at: String(r.created_at), by: requestedBy, note: source === "EMPLOYEE" ? null : str(r.admin_reason) },
  ];
  // A revoked or superseded-after-approval request was approved first.
  if (decidedBy) history.push({ action: status === "REVOKED" || status === "SUPERSEDED" ? "APPROVED" : (status as Exclude<LeaveStatus, "PENDING">), at: String(r.decided_at), by: decidedBy, note: str(r.decision_note) });
  if (revokedBy) history.push({ action: "REVOKED", at: String(r.revoked_at), by: revokedBy, note: str(r.revoke_reason) });
  if (supersededBy) history.push({ action: "SUPERSEDED", at: String(r.superseded_at), by: supersededBy, note: str(r.supersede_reason) });
  const counted = status === "APPROVED" || status === "REVOKED";
  return {
    id: String(r.id),
    employee: { id: String(r.employee_id), fullName: String(r.full_name), employeeCode: String(r.employee_code), timezone: String(r.timezone) },
    startDate: String(r.start_date),
    endDate: String(r.end_date),
    portion: r.portion as LeavePortion,
    leaveType: { id: String(r.leave_type_id), name: String(r.type_name), paid: Number(r.type_paid) === 1 },
    startTime: str(r.start_time),
    endTime: str(r.end_time),
    reason: str(r.reason),
    status,
    requestedBy,
    requestedAt: String(r.created_at),
    decidedBy,
    decidedAt: str(r.decided_at),
    decisionNote: str(r.decision_note),
    source,
    adminReason: str(r.admin_reason),
    paidDays,
    unpaidDays,
    allocation: counted ? (paidDays !== null ? { paidDays, unpaidDays: unpaidDays ?? 0, legacy: false } : legacy) : null,
    projection: status === "PENDING" ? projection : null,
    revokedBy,
    revokedAt: str(r.revoked_at),
    revokeReason: str(r.revoke_reason),
    supersededBy,
    supersededAt: str(r.superseded_at),
    supersedeReason: str(r.supersede_reason),
    supersedesId: str(r.supersedes_id),
    supersededById: str(r.superseded_by_id),
    history,
  };
}

const heldOf = (r: Row): Held => ({
  id: String(r.id),
  employeeId: String(r.employee_id),
  status: r.status as LeaveStatus,
  startDate: String(r.start_date),
  endDate: String(r.end_date),
  portion: r.portion as LeavePortion,
  startTime: str(r.start_time),
  endTime: str(r.end_time),
  paidDays: num(r.paid_days),
  split: r.split_by_month ? new Map(Object.entries(JSON.parse(String(r.split_by_month)) as Record<string, LeaveMonthSplit>)) : null,
  decidedAt: str(r.decided_at),
  revokedAt: str(r.revoked_at),
  supersededAt: str(r.superseded_at),
});

/** Holidays, workdays and every leave row and adjustment of some employees over some calendar years. */
interface LeaveContext {
  holidays: Set<string>;
  workdays: (employeeId: string) => string | null;
  rows: Held[];
  /** B4 days per month of a slot for this employee. */
  days(slot: Slot, employeeId: string): Map<string, number>;
  /** Approvals the ledger replays (approved, or approved then revoked / superseded). */
  ledgerRequests(employeeId: string): LeaveLedgerRequest[];
  adjustments(employeeId: string): { month: string; days: number }[];
  /** `release`: treat this approval as given back at `at` (an edit re-approving its replacement, B13). */
  ledger(employeeId: string, release?: { id: string; at: string }): LeaveLedger;
}

/**
 * Leave management (docs/leave-management/IMPLEMENTATION-PLAN.md). Employees request for themselves and cancel while
 * pending; only a Super Admin decides, revokes, edits, records on someone's behalf, imports history and adjusts balances
 * (never for their own profile); admins and team heads read. Every write and its leave_audit row share one transaction,
 * and the schema triggers (0038) back up the transition, self-decision, overlap and short-leave rules. Reasons are never
 * logged or emailed.
 */
@Injectable()
export class LeaveService {
  private readonly logger = new Logger(LeaveService.name);

  constructor(
    @Inject(DATABASE) private readonly db: DatabaseClient,
    private readonly employees: EmployeesService,
    private readonly locks: EmployeeLocks,
    private readonly notifications: NotificationsService,
  ) {}

  // ---- Employee requests --------------------------------------------------------------------------

  async create(caller: AuthContext, input: CreateLeave): Promise<LeaveRequest> {
    const employee = await this.employees.attendanceTarget(caller); // always the caller's own profile
    this.assertWindow(input, employee.timezone);
    const typeId = await this.activeType(input.leaveTypeId ?? DEFAULT_LEAVE_TYPE_ID);
    const id = randomUUID();
    await this.locks.run(employee.id, async () => {
      await this.assertFree(employee.id, input, null, "your");
      await this.write([
        {
          sql: `INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, reason, leave_type_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [id, employee.id, caller.id, input.startDate, input.endDate, input.portion, input.startTime ?? null, input.endTime ?? null, input.reason ?? null, typeId],
        },
        this.audit("REQUESTED", caller.id, { employeeId: employee.id, requestId: id, after: this.slotJson(input, typeId, "PENDING", "EMPLOYEE") }),
      ]);
    });
    this.logger.log({ leaveId: id, employeeId: employee.id, actorId: caller.id }, "Leave requested");
    await this.notifyRequested(id, employee, input);
    return this.read(caller, id, false);
  }

  /**
   * Employees: their own requests. Admins: everyone's, optionally filtered. Team heads (W41, read only): with no
   * filter, their teams' members' requests; `employeeId` may name a member (else 404).
   */
  async list(caller: AuthContext, q: { status?: LeaveStatus; employeeId?: string; mine?: boolean; month?: string; page: number; pageSize: number }): Promise<Paginated<LeaveRequest>> {
    const team = !q.mine && !q.employeeId && readScope(caller, "leave:read-all") === "team";
    // mine: the caller's own profile from the session (the schema rejects mine together with employeeId).
    const employeeId = !team && (q.mine || q.employeeId || !this.isReviewer(caller)) ? (await this.employees.attendanceTarget(caller, q.mine ? undefined : q.employeeId, "leave:read-all")).id : null;
    const scope = team ? scopeSql(caller, "leave:read-all", "r.employee_id") : { sql: "", args: [] };
    const range = q.month ? monthRange(q.month) : null;
    const where = `WHERE (?1 IS NULL OR r.employee_id = ?1) AND (?2 IS NULL OR r.status = ?2) AND (?5 IS NULL OR (r.start_date <= ?6 AND r.end_date >= ?5))${scope.sql.replace("?", "?7")}`;
    const args = [employeeId, q.status ?? null, q.pageSize, (q.page - 1) * q.pageSize, range?.first ?? null, range?.last ?? null, ...scope.args];
    const [rows, count] = await this.db.batch(
      [
        { sql: `${SELECT} ${where} ORDER BY r.start_date DESC, r.created_at DESC, r.id LIMIT ?3 OFFSET ?4`, args },
        { sql: `SELECT count(*) AS n FROM leave_requests r ${where}`, args },
      ],
      "read",
    );
    return { items: await this.withLegacy(rows!.rows, await this.projections(rows!.rows)), total: Number(count!.rows[0]!.n), page: q.page, pageSize: q.pageSize };
  }

  /** One request. Reading another employee's (an admin or team head) is audited. Pending: the B5 preview. */
  get(caller: AuthContext, id: string): Promise<LeaveRequest> {
    return this.read(caller, id, true);
  }

  /** `audited`: false for the reads a write does itself (the write has its own leave_audit row). */
  private async read(caller: AuthContext, id: string, audited: boolean): Promise<LeaveRequest> {
    const row = await this.row(id);
    if (!this.isReviewer(caller)) await this.employees.attendanceTarget(caller, String(row.employee_id), "leave:read-all"); // 404 unless own (or, for a team head, a member)
    const [request] = await this.withLegacy([row], await this.projections([row]));
    if (audited) await this.employees.auditRead(caller, { id: String(row.employee_id), userId: String(row.employee_user_id) }, "EMPLOYEE_LEAVE_VIEWED", { leaveRequestId: id });
    return request!;
  }

  /** B12: only the employee, only while pending. Approved leave is ended by a Super Admin revoke. */
  async cancel(caller: AuthContext, id: string): Promise<LeaveRequest> {
    const row = await this.read(caller, id, false);
    const employeeUser = await this.employeeUser(row.employee.id);
    if (employeeUser !== caller.id) throw new ForbiddenException("Only the employee can cancel their request");
    this.assertStatus(row, ["PENDING"], "cancel");
    const now = iso(Date.now());
    await this.write([
      { sql: "UPDATE leave_requests SET status = 'CANCELLED', decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?", args: [caller.id, now, now, id] },
      this.audit("CANCELLED", caller.id, { employeeId: row.employee.id, requestId: id, before: this.json(row), after: { ...this.json(row), status: "CANCELLED" } }),
    ]);
    return this.read(caller, id, false);
  }

  // ---- Super Admin decisions (B10–B14) -----------------------------------------------------------------

  async decide(caller: AuthContext, id: string, status: "APPROVED" | "REJECTED", note?: string): Promise<LeaveRequest> {
    const request = await this.decidable(caller, id, ["PENDING"], status === "APPROVED" ? "approve" : "reject");
    const now = iso(Date.now());
    if (status === "REJECTED") {
      await this.write([
        { sql: "UPDATE leave_requests SET status = 'REJECTED', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?", args: [caller.id, now, note ?? null, now, id] },
        this.audit("REJECTED", caller.id, { employeeId: request.employee.id, requestId: id, before: this.json(request), after: { ...this.json(request), status }, reason: note }),
      ]);
    } else {
      await this.assertApprovable(request);
      await this.locks.run(request.employee.id, async () => {
        const split = await this.split(request);
        await this.write([
          {
            sql: "UPDATE leave_requests SET status = 'APPROVED', decided_by = ?, decided_at = ?, decision_note = ?, paid_days = ?, unpaid_days = ?, split_by_month = ?, updated_at = ? WHERE id = ?",
            args: [caller.id, now, note ?? null, split.paidDays, split.unpaidDays, splitJson(split), now, id],
          },
          this.audit("APPROVED", caller.id, { employeeId: request.employee.id, requestId: id, before: this.json(request), after: { ...this.json(request), status, ...split }, reason: note }),
        ]);
      });
    }
    this.logger.log({ leaveId: id, employeeId: request.employee.id, actorId: caller.id, status }, "Leave request decided");
    await this.notifyDecided(id, request.employee.id, status === "APPROVED" ? "approved" : "rejected");
    return this.read(caller, id, false);
  }

  /** B12: ends approved leave; its paid days return for later approvals (B6). */
  async revoke(caller: AuthContext, id: string, reason: string): Promise<LeaveRequest> {
    const request = await this.decidable(caller, id, ["APPROVED"], "revoke");
    const now = iso(Date.now());
    await this.write([
      { sql: "UPDATE leave_requests SET status = 'REVOKED', revoked_by = ?, revoked_at = ?, revoke_reason = ?, updated_at = ? WHERE id = ?", args: [caller.id, now, reason, now, id] },
      this.audit("REVOKED", caller.id, { employeeId: request.employee.id, requestId: id, before: this.json(request), after: { ...this.json(request), status: "REVOKED" }, reason }),
    ]);
    this.logger.log({ leaveId: id, employeeId: request.employee.id, actorId: caller.id }, "Leave revoked");
    await this.notifyDecided(id, request.employee.id, "revoked");
    return this.read(caller, id, false);
  }

  /**
   * B13: supersedes a pending or approved request in one transaction: the old row becomes SUPERSEDED (editor, time,
   * reason) and a new row linked to it keeps the old status. An approved edit is re-approved with its split
   * recomputed after the old row's paid days are released.
   */
  async edit(caller: AuthContext, id: string, input: EditLeave): Promise<LeaveRequest> {
    const old = await this.decidable(caller, id, ["PENDING", "APPROVED"], "edit");
    this.assertWindow(input, old.employee.timezone);
    const typeId = await this.activeType(input.leaveTypeId ?? old.leaveType.id);
    const newId = randomUUID();
    const now = iso(Date.now());
    const approved = old.status === "APPROVED";
    // The replacement is approved at once, so it must be approvable (its type was checked active above).
    if (approved) await this.assertApprovable({ ...old, startDate: input.startDate, portion: input.portion, leaveType: { ...old.leaveType, id: typeId } }, false);
    let after: Record<string, unknown> = {};
    await this.locks.run(old.employee.id, async () => {
      await this.assertFree(old.employee.id, input, old.id);
      const split = approved ? await this.split({ ...input, employee: old.employee }, { id: old.id, at: now }) : null;
      after = { ...this.slotJson(input, typeId, old.status, old.source), ...(split ?? {}), supersedesId: old.id };
      await this.write([
        { sql: "UPDATE leave_requests SET status = 'SUPERSEDED', superseded_by = ?, superseded_at = ?, supersede_reason = ?, updated_at = ? WHERE id = ?", args: [caller.id, now, input.reason, now, old.id] },
        {
          sql: `INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, reason, leave_type_id, source, admin_reason,
                  status, decided_by, decided_at, decision_note, paid_days, unpaid_days, split_by_month, supersedes_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            newId, old.employee.id, old.requestedBy.id, input.startDate, input.endDate, input.portion, input.startTime ?? null, input.endTime ?? null, old.reason, typeId,
            old.source, old.adminReason, old.status, approved ? caller.id : null, approved ? now : null, approved ? old.decisionNote : null,
            split?.paidDays ?? null, split?.unpaidDays ?? null, splitJson(split), old.id, now, now,
          ],
        },
        this.audit("EDITED", caller.id, { employeeId: old.employee.id, requestId: newId, before: { ...this.json(old), id: old.id }, after, reason: input.reason }),
      ]);
    });
    this.logger.log({ leaveId: newId, supersedes: old.id, employeeId: old.employee.id, actorId: caller.id }, "Leave edited");
    await this.notifyDecided(newId, old.employee.id, "changed");
    return this.read(caller, newId, false);
  }

  /** B14: a Super Admin records leave for an employee, pending or approved at once, with a mandatory reason. */
  async adminCreate(caller: AuthContext, input: AdminCreateLeave): Promise<LeaveRequest> {
    const employee = await this.employees.attendanceTarget(caller, input.employeeId, "leave:read-all");
    if (employee.userId === caller.id) throw new ForbiddenException("You cannot record leave for your own profile; ask another Super Admin");
    this.assertWindow(input, employee.timezone);
    const typeId = await this.activeType(input.leaveTypeId ?? DEFAULT_LEAVE_TYPE_ID);
    if (input.approve) await this.assertEmployeeActive(employee.id);
    const id = randomUUID();
    const now = iso(Date.now());
    await this.locks.run(employee.id, async () => {
      await this.assertFree(employee.id, input);
      const split = input.approve ? await this.split({ ...input, employee }) : null;
      const status = input.approve ? "APPROVED" : "PENDING";
      const after = { ...this.slotJson(input, typeId, status, "ADMIN"), ...(split ?? {}) };
      await this.write([
        {
          sql: `INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, reason, leave_type_id, source, admin_reason,
                  status, decided_by, decided_at, paid_days, unpaid_days, split_by_month, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMIN', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            id, employee.id, caller.id, input.startDate, input.endDate, input.portion, input.startTime ?? null, input.endTime ?? null, input.reason ?? null, typeId,
            input.adminReason, status, split ? caller.id : null, split ? now : null, split?.paidDays ?? null, split?.unpaidDays ?? null, splitJson(split), now, now,
          ],
        },
        this.audit("CREATED_BY_ADMIN", caller.id, { employeeId: employee.id, requestId: id, after, reason: input.adminReason }),
        ...(split ? [this.audit("APPROVED", caller.id, { employeeId: employee.id, requestId: id, after, reason: input.adminReason })] : []),
      ]);
    });
    this.logger.log({ leaveId: id, employeeId: employee.id, actorId: caller.id, approved: input.approve }, "Leave recorded by a Super Admin");
    if (input.approve) await this.notifyDecided(id, employee.id, "approved");
    else await this.notifyRequested(id, employee, input);
    return this.read(caller, id, false);
  }

  /** The request's audit rows, its whole edit lineage included, oldest first. */
  async auditTrail(caller: AuthContext, id: string): Promise<LeaveAuditEntry[]> {
    await this.get(caller, id);
    const { rows } = await this.db.execute({
      sql: `WITH RECURSIVE back(id, prev) AS (SELECT id, supersedes_id FROM leave_requests WHERE id = ?1
              UNION SELECT r.id, r.supersedes_id FROM leave_requests r JOIN back b ON r.id = b.prev),
            fwd(id) AS (SELECT id FROM back UNION SELECT r.id FROM leave_requests r JOIN fwd f ON r.supersedes_id = f.id)
            SELECT a.*, u.email AS actor_email FROM leave_audit a JOIN users u ON u.id = a.actor_id
            WHERE a.leave_request_id IN (SELECT id FROM fwd) ORDER BY a.created_at, a.rowid`,
      args: [id],
    });
    return rows.map((r) => this.toAudit(r));
  }

  // ---- Adjustments and history import (B17, B18) -------------------------------------------------------

  async adjustments(q: { employeeId?: string; year?: number }): Promise<LeaveAdjustment[]> {
    const { rows } = await this.db.execute({
      sql: `SELECT a.*, p.full_name, p.employee_code, p.timezone, u.email AS creator_email FROM leave_adjustments a
            JOIN employee_profiles p ON p.id = a.employee_id JOIN users u ON u.id = a.created_by
            WHERE (?1 IS NULL OR a.employee_id = ?1) AND (?2 IS NULL OR a.year = ?2)
            ORDER BY a.year DESC, a.month DESC, a.created_at DESC, a.id LIMIT 1000`,
      args: [q.employeeId ?? null, q.year ?? null],
    });
    return rows.map((r) => ({
      id: String(r.id),
      employee: { id: String(r.employee_id), fullName: String(r.full_name), employeeCode: String(r.employee_code), timezone: String(r.timezone) },
      year: Number(r.year),
      month: Number(r.month),
      days: Number(r.days),
      reason: String(r.reason),
      source: r.source as LeaveAdjustment["source"],
      createdBy: { id: String(r.created_by), email: String(r.creator_email) },
      createdAt: String(r.created_at),
    }));
  }

  async addAdjustment(caller: AuthContext, input: LeaveAdjustmentInput): Promise<LeaveAdjustment> {
    const employee = await this.employees.attendanceTarget(caller, input.employeeId, "leave:read-all");
    if (employee.userId === caller.id) throw new ForbiddenException("You cannot adjust your own balance; ask another Super Admin");
    const id = randomUUID();
    await this.write(this.adjustmentStatements(caller.id, id, employee.id, input, "ADMIN"));
    this.logger.log({ adjustmentId: id, employeeId: employee.id, actorId: caller.id }, "Leave adjustment added");
    return (await this.adjustments({ employeeId: employee.id })).find((a) => a.id === id)!;
  }

  /** B18: all or nothing; a dry run validates and previews without writing. */
  async importAdjustments(caller: AuthContext, csv: string, dryRun: boolean): Promise<LeaveImportResult> {
    const parsed = parseLeaveAdjustmentCsv(csv);
    const errors = [...parsed.errors];
    const people = await this.byCode(parsed.rows.map((r) => r.employeeCode));
    const rows = parsed.rows.flatMap((r) => {
      const e = people.get(r.employeeCode);
      if (!e) return errors.push({ line: r.line, message: `Unknown employee code ${r.employeeCode}` }), [];
      if (e.userId === caller.id) return errors.push({ line: r.line, message: "You cannot adjust your own balance" }), [];
      return [{ ...r, employeeId: e.id }];
    });
    const preview = rows.map((r) => `${r.employeeCode} ${r.year}-${String(r.month).padStart(2, "0")} ${r.days > 0 ? "+" : ""}${r.days} day${Math.abs(r.days) === 1 ? "" : "s"}`);
    if (errors.length) return { dryRun, accepted: 0, errors: errors.sort((a, b) => a.line - b.line), preview: [] };
    if (!dryRun) {
      await this.write(rows.flatMap((r) => this.adjustmentStatements(caller.id, randomUUID(), r.employeeId, r, "IMPORT")));
      this.logger.log({ actorId: caller.id, rows: rows.length }, "Leave adjustments imported");
    }
    return { dryRun, accepted: rows.length, errors: [], preview };
  }

  /**
   * B17: imports leave history (APPROVED, REJECTED, CANCELLED), all or nothing, after a dry run. Rows are decided by the
   * importer at import time with source IMPORT, skipping the date window and the short-leave caps (B8) but not overlaps.
   * Approved rows get a B3/B5 split in date order, after everything already recorded.
   */
  async importRecords(caller: AuthContext, csv: string, dryRun: boolean): Promise<LeaveImportResult> {
    const parsed = parseLeaveRecordCsv(csv);
    const errors = [...parsed.errors];
    const people = await this.byCode(parsed.rows.map((r) => r.employeeCode));
    const types = new Map((await this.db.execute("SELECT id, name FROM leave_types")).rows.map((t) => [String(t.name).toLowerCase(), String(t.id)]));
    const rows = parsed.rows.flatMap((r) => {
      const e = people.get(r.employeeCode);
      if (!e) return errors.push({ line: r.line, message: `Unknown employee code ${r.employeeCode}` }), [];
      if (e.userId === caller.id) return errors.push({ line: r.line, message: "You cannot import your own leave (ask another Super Admin)" }), [];
      const typeId = r.leaveType === null ? DEFAULT_LEAVE_TYPE_ID : types.get(r.leaveType.toLowerCase());
      if (!typeId) return errors.push({ line: r.line, message: `Unknown leave type ${r.leaveType}` }), [];
      return [{ ...r, id: randomUUID(), employeeId: e.id, typeId }];
    });
    const approved = rows.filter((r) => r.status === "APPROVED").sort((a, b) => a.employeeId.localeCompare(b.employeeId) || a.startDate.localeCompare(b.startDate) || a.line - b.line);
    const years = approved.flatMap((r) => [Number(r.startDate.slice(0, 4)), Number(r.endDate.slice(0, 4))]);
    const ctx = await this.context([...new Set(approved.map((r) => r.employeeId))], Math.min(...years, 9999), Math.max(...years, 0));
    // B9 still applies: approved history may not overlap active requests, recorded or earlier in the file.
    for (const r of approved) {
      const clash =
        ctx.rows.find((o) => o.employeeId === r.employeeId && (o.status === "PENDING" || o.status === "APPROVED") && leaveOverlaps(r, o)) ??
        approved.find((o) => o !== r && o.employeeId === r.employeeId && o.line < r.line && leaveOverlaps(r, o));
      if (clash) errors.push({ line: r.line, message: `Overlaps ${"line" in clash ? `line ${clash.line}` : `a recorded ${clash.status.toLowerCase()} request`} (${leaveWhen(clash)})` });
    }
    if (errors.length) return { dryRun, accepted: 0, errors: errors.sort((a, b) => a.line - b.line), preview: [] };

    // ponytail: replays the employee's ledger once per approved row (quadratic in that employee's rows); fine for one-off imports.
    const now = Date.now();
    const split = new Map<string, Split & { decidedAt: string }>();
    const extra = new Map<string, LeaveLedgerRequest[]>();
    approved.forEach((r, i) => {
      const decidedAt = iso(now + i); // distinct, in date order, so later replays keep that order
      const days = ctx.days(r, r.employeeId);
      const mine = extra.get(r.employeeId) ?? [];
      const s = r.portion === "SHORT" ? NO_DAYS : this.toSplit(allocateLeave({ requests: [...ctx.ledgerRequests(r.employeeId), ...mine], adjustments: ctx.adjustments(r.employeeId) }).project(days));
      mine.push({ id: r.id, days, split: new Map(Object.entries(s.splitByMonth)), approvedAt: decidedAt, releasedAt: null });
      extra.set(r.employeeId, mine);
      split.set(r.id, { ...s, decidedAt });
    });
    const preview = rows.map((r) => {
      const s = split.get(r.id);
      const span = r.endDate === r.startDate ? r.startDate : `${r.startDate}–${r.endDate}`;
      const what = r.portion === "SHORT" ? `${r.startTime}–${r.endTime}` : PORTION_LABEL[r.portion];
      return `${r.employeeCode} ${span} ${what} ${r.status}${s && r.portion !== "SHORT" ? ` (paid ${s.paidDays}, unpaid ${s.unpaidDays})` : ""}`;
    });
    if (!dryRun) {
      const at = iso(now);
      const reason = "History import";
      await this.write(
        rows.flatMap((r) => {
          const s = split.get(r.id);
          return [
            {
              sql: `INSERT INTO leave_requests (id, employee_id, requested_by, start_date, end_date, portion, start_time, end_time, reason, leave_type_id, source, admin_reason,
                      status, decided_by, decided_at, paid_days, unpaid_days, split_by_month, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'IMPORT', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              args: [
                r.id, r.employeeId, caller.id, r.startDate, r.endDate, r.portion, r.startTime ?? null, r.endTime ?? null, r.reason, r.typeId, reason,
                r.status, caller.id, s?.decidedAt ?? at, s?.paidDays ?? null, s?.unpaidDays ?? null, splitJson(s ?? null), at, at,
              ],
            },
            this.audit("IMPORTED", caller.id, {
              employeeId: r.employeeId,
              requestId: r.id,
              after: { ...this.slotJson(r, r.typeId, r.status, "IMPORT"), paidDays: s?.paidDays ?? null, unpaidDays: s?.unpaidDays ?? null, splitByMonth: s?.splitByMonth ?? null, line: r.line },
              reason,
            }),
          ];
        }),
      );
      this.logger.log({ actorId: caller.id, rows: rows.length }, "Leave history imported");
    }
    return { dryRun, accepted: rows.length, errors: [], preview };
  }

  // ---- Summary, balances and calendar --------------------------------------------------------------------

  /** Admin: per-employee totals of requests overlapping [from, to] (each in the employee's own dates). B4 day rule. */
  async summary(q: LeaveSummaryQuery, caller?: AuthContext): Promise<LeaveSummaryResponse> {
    const page = await this.employees.list(q, caller, "leave:read-all");
    return { ...page, items: await this.summaryRows(page.items.map(this.ref), q.from, q.to), from: q.from, to: q.to, meta: SUMMARY_META };
  }

  /** The caller's own totals (profile from the session). */
  async mySummary(caller: AuthContext, from: string, to: string): Promise<LeaveSummaryMeResponse> {
    const e = await this.employees.attendanceTarget(caller);
    const [row] = await this.summaryRows([this.ref(e)], from, to);
    return { from, to, row: row!, meta: SUMMARY_META };
  }

  /** Admin / head: entitlement positions. Without `month`, each employee's own current month (their time zone, L-3). */
  async balances(q: { month?: string; q?: string; page: number; pageSize: number }, caller: AuthContext): Promise<LeaveEntitlementsResponse> {
    const page = await this.employees.list({ q: q.q, page: q.page, pageSize: q.pageSize }, caller, "leave:read-all");
    const month = q.month ?? (await this.callerMonth(caller));
    return { ...page, items: await this.entitlementRows(page.items.map(this.ref), q.month), month, rule: LEAVE_ENTITLEMENT_RULE };
  }

  /** The caller's own position (profile from the session, never from the query). */
  async myBalances(caller: AuthContext, month?: string): Promise<LeaveEntitlementMeResponse> {
    const e = await this.employees.attendanceTarget(caller);
    const [row] = await this.entitlementRows([this.ref(e)], month);
    return { month: row!.entitlement.month, row: row!, rule: LEAVE_ENTITLEMENT_RULE };
  }

  /** R7: one month, one row per employee in the caller's scope (team heads: their teams). */
  async calendar(q: LeaveCalendarQuery, caller: AuthContext): Promise<LeaveCalendarResponse> {
    const page = await this.employees.list({ q: q.q, page: q.page, pageSize: q.pageSize, teamId: q.teamId }, caller, "leave:read-all");
    const { days, rows } = await this.calendarRows(page.items.map(this.ref), q.month, q.status === "APPROVED");
    return { ...page, items: rows, month: q.month, days };
  }

  async myCalendar(caller: AuthContext, month: string): Promise<LeaveCalendarMeResponse> {
    const e = await this.employees.attendanceTarget(caller);
    const { days, rows } = await this.calendarRows([this.ref(e)], month, false);
    return { month, days, row: rows[0]! };
  }

  // ---- Leave types (B16: categories; writes audited, M-2) --------------------------------------------------

  async listTypes(caller: AuthContext): Promise<LeaveType[]> {
    const all = hasPermission(caller.role, "leave:manage");
    const { rows } = await this.db.execute(`SELECT ${TYPE_COLUMNS} FROM leave_types ${all ? "" : "WHERE active = 1"} ORDER BY name COLLATE NOCASE`);
    return rows.map(toType);
  }

  async createType(admin: AuthContext, input: LeaveTypeInput): Promise<LeaveType> {
    const id = randomUUID();
    await this.saveType([
      {
        sql: "INSERT INTO leave_types (id, name, paid, yearly_allowance_days, short_hours_per_month, created_by) VALUES (?, ?, ?, ?, ?, ?)",
        args: [id, input.name, input.paid ? 1 : 0, input.yearlyAllowanceDays, input.shortHoursPerMonth, admin.id],
      },
      this.audit("TYPE_CREATED", admin.id, { typeId: id, after: { ...input, active: true } }),
    ]);
    this.logger.log({ leaveTypeId: id, actorId: admin.id }, "Leave type created");
    return this.type(id);
  }

  async updateType(admin: AuthContext, id: string, input: UpdateLeaveTypeInput): Promise<LeaveType> {
    const current = await this.type(id);
    if (id === DEFAULT_LEAVE_TYPE_ID && input.active === false) throw new BadRequestException("The default leave type cannot be deactivated (requests that name no type use it)");
    const next = { ...current, ...input };
    await this.saveType([
      {
        sql: "UPDATE leave_types SET name = ?, paid = ?, yearly_allowance_days = ?, short_hours_per_month = ?, active = ?, updated_at = ? WHERE id = ?",
        args: [next.name, next.paid ? 1 : 0, next.yearlyAllowanceDays, next.shortHoursPerMonth, next.active ? 1 : 0, iso(Date.now()), id],
      },
      this.audit("TYPE_CHANGED", admin.id, { typeId: id, before: current, after: next }),
    ]);
    this.logger.log({ leaveTypeId: id, actorId: admin.id }, "Leave type changed");
    return this.type(id);
  }

  // ---- Helpers ----------------------------------------------------------------------------------------

  private isReviewer(caller: AuthContext) {
    return caller.role === "ADMIN";
  }

  private ref = (e: EmployeeRef): EmployeeRef => ({ id: e.id, fullName: e.fullName, employeeCode: e.employeeCode, timezone: e.timezone });

  private async row(id: string): Promise<Row> {
    const row = (await this.db.execute({ sql: `${SELECT} WHERE r.id = ?`, args: [id] })).rows[0];
    if (!row) throw new NotFoundException("Leave request not found");
    return row;
  }

  private async employeeUser(employeeId: string): Promise<string> {
    return String((await this.db.execute({ sql: "SELECT user_id FROM employee_profiles WHERE id = ?", args: [employeeId] })).rows[0]?.user_id);
  }

  /** The request, if the caller (a Super Admin, by the route guard) may act on it: not their own (B11), in `allowed` status. */
  private async decidable(caller: AuthContext, id: string, allowed: LeaveStatus[], verb: "approve" | "reject" | "revoke" | "edit"): Promise<LeaveRequest> {
    const request = await this.read(caller, id, false);
    if ((await this.employeeUser(request.employee.id)) === caller.id) throw new ForbiddenException(`You cannot ${verb} your own leave; another Super Admin must`);
    this.assertStatus(request, allowed, verb);
    return request;
  }

  private assertStatus(request: Pick<LeaveRequest, "status">, allowed: LeaveStatus[], verb: "cancel" | "approve" | "reject" | "revoke" | "edit") {
    const done = { cancel: "cancelled", approve: "approved", reject: "rejected", revoke: "revoked", edit: "edited" }[verb];
    if (!allowed.includes(request.status)) throw new ConflictException(`This request is already ${request.status.toLowerCase()}, so it cannot be ${done}`);
  }

  /** L-5: no approval on an inactive type or for a disabled or terminated employee (rejecting still works). */
  private async assertApprovable(request: LeaveRequest, checkType = true) {
    if (checkType && !(await this.isActiveType(request.leaveType.id))) throw new ConflictException(`The leave type ${request.leaveType.name} is inactive; edit the request to an active type or reject it`);
    await this.assertEmployeeActive(request.employee.id);
    if (request.portion === "SHORT") {
      const n = await this.activeShorts(request.employee.id, request.startDate.slice(0, 7), request.id);
      if (n >= LEAVE_POLICY.shortLeavesPerMonth) throw new ConflictException(`The employee already has ${n} short leaves in ${request.startDate.slice(0, 7)} (at most ${LEAVE_POLICY.shortLeavesPerMonth})`);
    }
  }

  private async assertEmployeeActive(employeeId: string) {
    const r = (await this.db.execute({ sql: "SELECT p.employment_status, u.status FROM employee_profiles p JOIN users u ON u.id = p.user_id WHERE p.id = ?", args: [employeeId] })).rows[0];
    if (!r || r.employment_status === "TERMINATED" || r.status !== "ACTIVE") throw new ConflictException("The employee is terminated or their account is disabled; leave can only be rejected");
  }

  private async isActiveType(id: string) {
    return Number((await this.db.execute({ sql: "SELECT active FROM leave_types WHERE id = ?", args: [id] })).rows[0]?.active) === 1;
  }

  private async activeType(id: string): Promise<string> {
    if (!(await this.isActiveType(id))) throw new BadRequestException("Choose an active leave type");
    return id;
  }

  private assertWindow(input: { startDate: string; endDate: string }, timezone: string) {
    const today = localDate(Date.now(), timezone);
    if (input.startDate < addDays(today, -LEAVE_WINDOW_DAYS) || input.endDate > addDays(today, LEAVE_WINDOW_DAYS)) {
      throw new BadRequestException(`Leave dates must be within ${LEAVE_WINDOW_DAYS} days of today (${today}, ${timezone})`);
    }
  }

  private async activeShorts(employeeId: string, month: string, except: string | null = null): Promise<number> {
    const { rows } = await this.db.execute({
      sql: "SELECT count(*) AS n FROM leave_requests WHERE employee_id = ? AND portion = 'SHORT' AND status IN ('PENDING', 'APPROVED') AND substr(start_date, 1, 7) = ? AND id IS NOT ?",
      args: [employeeId, month, except],
    });
    return Number(rows[0]!.n);
  }

  /** B8 + B9 with readable messages (the 0038 triggers are the backstop across processes). `except`: the row being edited. */
  private async assertFree(employeeId: string, input: Slot, except: string | null = null, whose = "the employee's") {
    if (input.portion === "SHORT") {
      const month = input.startDate.slice(0, 7);
      if ((await this.activeShorts(employeeId, month, except)) >= LEAVE_POLICY.shortLeavesPerMonth) {
        throw new ConflictException(`At most ${LEAVE_POLICY.shortLeavesPerMonth} short leaves per month: ${month} already has ${LEAVE_POLICY.shortLeavesPerMonth} pending or approved`);
      }
    }
    const { rows } = await this.db.execute({
      sql: `SELECT start_date, end_date, portion, start_time, end_time, status FROM leave_requests
            WHERE employee_id = ? AND status IN ('PENDING', 'APPROVED') AND start_date <= ? AND end_date >= ? AND id IS NOT ?`,
      args: [employeeId, input.endDate, input.startDate, except],
    });
    const slot = (r: Row): Slot => ({ startDate: String(r.start_date), endDate: String(r.end_date), portion: r.portion as LeavePortion, startTime: str(r.start_time), endTime: str(r.end_time) });
    const clash = rows.find((r) => leaveOverlaps(input, slot(r)));
    if (clash) throw new ConflictException(`This overlaps ${whose} ${String(clash.status).toLowerCase()} request for ${leaveWhen(slot(clash))}`);
  }

  /**
   * B3/B5 split of a request approved now, by today's calendar and ledger; `release`: an approval given back first (B13).
   * Callers hold the employee lock and store exactly this (F-01): it is never recomputed afterwards.
   */
  private async split(request: Slot & { employee: { id: string } }, release?: { id: string; at: string }): Promise<Split> {
    if (request.portion === "SHORT") return NO_DAYS;
    const ctx = await this.context([request.employee.id], Number(request.startDate.slice(0, 4)), Number(request.endDate.slice(0, 4)));
    return this.toSplit(ctx.ledger(request.employee.id, release).project(ctx.days(request, request.employee.id)));
  }

  private toSplit(p: ReturnType<LeaveLedger["project"]>): Split {
    return { paidDays: p.paidDays, unpaidDays: p.unpaidDays, splitByMonth: Object.fromEntries(p.byMonth) };
  }

  private async context(employeeIds: string[], fromYear: number, toYear: number): Promise<LeaveContext> {
    const cal = await this.workCalendar(fromYear, toYear);
    const ids = employeeIds.length ? employeeIds : [""];
    const marks = ids.map(() => "?").join(", ");
    const [rows, adj] = await this.db.batch(
      [
        {
          sql: `SELECT id, employee_id, status, start_date, end_date, portion, start_time, end_time, paid_days, split_by_month, decided_at, revoked_at, superseded_at
                FROM leave_requests WHERE employee_id IN (${marks}) AND start_date <= ? AND end_date >= ?`,
          args: [...ids, `${toYear}-12-31`, `${fromYear}-01-01`],
        },
        { sql: `SELECT employee_id, year, month, days FROM leave_adjustments WHERE employee_id IN (${marks}) AND year BETWEEN ? AND ?`, args: [...ids, fromYear, toYear] },
      ],
      "read",
    );
    const held = rows!.rows.map(heldOf);
    const days = (slot: Slot, employeeId: string) => leaveDaysByMonth(slot, cal.holidays, cal.workdays(employeeId));
    const ledgerRequests = (employeeId: string, release?: { id: string; at: string }): LeaveLedgerRequest[] =>
      held
        .filter((r) => r.employeeId === employeeId && r.decidedAt && (r.status === "APPROVED" || r.status === "REVOKED" || r.status === "SUPERSEDED"))
        .map((r) => ({
          id: r.id,
          days: days(r, employeeId),
          // F-01: a stored split is replayed as approved; only legacy rows (none stored) follow today's calendar.
          split: r.split ?? (r.portion === "SHORT" ? new Map() : null),
          approvedAt: r.decidedAt!,
          releasedAt: release?.id === r.id ? release.at : (r.revokedAt ?? r.supersededAt),
        }));
    const adjustments = (employeeId: string) =>
      adj!.rows.filter((a) => a.employee_id === employeeId).map((a) => ({ month: `${String(a.year)}-${String(a.month).padStart(2, "0")}`, days: Number(a.days) }));
    return {
      holidays: cal.holidays,
      workdays: cal.workdays,
      rows: held,
      days,
      ledgerRequests: (e) => ledgerRequests(e),
      adjustments,
      ledger: (e, release) => allocateLeave({ requests: ledgerRequests(e, release), adjustments: adjustments(e) }),
    };
  }

  /** B5 preview for the pending rows of a page (what approving each now would record); one ledger per employee and year span. */
  private async projections(rows: Row[]): Promise<Map<string, NonNullable<LeaveRequest["projection"]>>> {
    const out = new Map<string, NonNullable<LeaveRequest["projection"]>>();
    const pending = rows.filter((r) => r.status === "PENDING").map(heldOf);
    for (const employeeId of new Set(pending.map((h) => h.employeeId))) {
      const mine = pending.filter((h) => h.employeeId === employeeId);
      const ctx = await this.context([employeeId], Math.min(...mine.map((h) => Number(h.startDate.slice(0, 4)))), Math.max(...mine.map((h) => Number(h.endDate.slice(0, 4)))));
      const ledger = ctx.ledger(employeeId);
      for (const h of mine) {
        const { paidDays, unpaidDays } = h.portion === "SHORT" ? NO_DAYS : ledger.project(ctx.days(h, employeeId));
        out.set(h.id, { paidDays, unpaidDays });
      }
    }
    return out;
  }

  /** Fills `allocation` of legacy approvals (B7) on a page of rows; one ledger per employee and year span. */
  private async withLegacy(rows: Row[], projections: ReadonlyMap<string, NonNullable<LeaveRequest["projection"]>> = new Map()): Promise<LeaveRequest[]> {
    const legacy = rows.filter((r) => (r.status === "APPROVED" || r.status === "REVOKED") && r.paid_days === null);
    const found = new Map<string, LeaveRequest["allocation"]>();
    for (const employeeId of new Set(legacy.map((r) => String(r.employee_id)))) {
      const mine = legacy.filter((r) => r.employee_id === employeeId);
      const ctx = await this.context([employeeId], Math.min(...mine.map((r) => Number(String(r.start_date).slice(0, 4)))), Math.max(...mine.map((r) => Number(String(r.end_date).slice(0, 4)))));
      const ledger = ctx.ledger(employeeId);
      for (const r of mine) {
        const a = r.portion === "SHORT" ? { paidDays: 0, unpaidDays: 0 } : ledger.allocations.get(String(r.id));
        if (a) found.set(String(r.id), { paidDays: a.paidDays, unpaidDays: a.unpaidDays, legacy: true });
      }
    }
    return rows.map((r) => toRequest(r, projections.get(String(r.id)) ?? null, found.get(String(r.id)) ?? null));
  }

  /**
   * Holidays of the given years and each employee's workdays under the enabled schedule: their own workday override
   * (W17) if set, else the organisation's (null = schedule off, every day counts).
   */
  private async workCalendar(fromYear: number, toYear: number): Promise<{ holidays: Set<string>; names: Map<string, string>; workdays: (employeeId: string) => string | null }> {
    const [h, p, o] = await this.db.batch(
      [
        { sql: "SELECT date, name FROM holidays WHERE date >= ? AND date <= ?", args: [`${fromYear}-01-01`, `${toYear}-12-31`] },
        "SELECT enabled, workdays FROM work_schedule_policies ORDER BY effective_at DESC, seq DESC LIMIT 1",
        // Ascending, so the Map below keeps each employee's latest override version.
        "SELECT employee_id, workdays FROM employee_tracking_overrides ORDER BY effective_at, rowid",
      ],
      "read",
    );
    const policy = p!.rows[0];
    const org = policy && Number(policy.enabled) === 1 ? String(policy.workdays) : null;
    const own = new Map(o!.rows.map((r) => [String(r.employee_id), r.workdays === null ? null : String(r.workdays)]));
    const names = new Map(h!.rows.map((r) => [String(r.date), String(r.name)]));
    // ponytail: the current schedule and override apply to the whole year (L-2); per-date versions if that matters.
    return { holidays: new Set(names.keys()), names, workdays: (id) => (org === null ? null : (own.get(id) ?? org)) };
  }

  private async summaryRows(employees: EmployeeRef[], from: string, to: string): Promise<LeaveSummaryRow[]> {
    if (!employees.length) return [];
    const ctx = await this.context(employees.map((e) => e.id), Number(from.slice(0, 4)), Number(to.slice(0, 4)));
    return employees.map((employee) => ({
      employee,
      byStatus: tallyLeave(
        ctx.rows.filter((r) => r.employeeId === employee.id && r.startDate <= to && r.endDate >= from),
        from,
        to,
        { holidays: ctx.holidays, workdays: ctx.workdays(employee.id) },
      ),
    }));
  }

  private async callerMonth(caller: AuthContext): Promise<string> {
    const own = await this.employees.findByUserId(caller.id);
    return localDate(Date.now(), own?.timezone ?? DEFAULT_TIMEZONE).slice(0, 7);
  }

  private async entitlementRows(employees: EmployeeRef[], month?: string): Promise<LeaveEntitlementRow[]> {
    if (!employees.length) return [];
    const monthOf = (e: EmployeeRef) => month ?? localDate(Date.now(), e.timezone).slice(0, 7);
    const years = employees.map((e) => Number(monthOf(e).slice(0, 4)));
    const ctx = await this.context(employees.map((e) => e.id), Math.min(...years), Math.max(...years));
    return employees.map((employee) => {
      const m = monthOf(employee);
      return { employee, entitlement: this.entitlement(ctx, employee.id, m) };
    });
  }

  private entitlement(ctx: LeaveContext, employeeId: string, month: string): LeaveEntitlementRow["entitlement"] {
    const year = Number(month.slice(0, 4));
    const mine = ctx.rows.filter((r) => r.employeeId === employeeId);
    let pendingDays = 0;
    for (const r of mine.filter((x) => x.status === "PENDING")) for (const [m, d] of ctx.days(r, employeeId)) if (m.startsWith(`${year}-`)) pendingDays += d;
    const shorts = mine.filter((r) => r.portion === "SHORT" && (r.status === "PENDING" || r.status === "APPROVED") && r.startDate.startsWith(month));
    const shortUsed = shorts.length;
    return {
      year,
      month,
      ...ctx.ledger(employeeId).position(month),
      pendingDays: Math.round(pendingDays * 100) / 100,
      shortUsed,
      shortMinutes: shorts.reduce((n, r) => n + shortMinutesInMonth(r, month), 0),
      shortRemaining: Math.max(0, LEAVE_POLICY.shortLeavesPerMonth - shortUsed),
    };
  }

  private async calendarRows(employees: EmployeeRef[], month: string, approvedOnly: boolean): Promise<{ days: LeaveCalendarDay[]; rows: LeaveCalendarRow[] }> {
    const year = Number(month.slice(0, 4));
    const { first, last } = monthRange(month);
    const cal = await this.workCalendar(year, year);
    const dates: string[] = [];
    for (let d = first; d <= last; d = addDays(d, 1)) dates.push(d);
    const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay() || 7;
    const days = dates.map((date) => ({ date, weekday: weekday(date), holiday: cal.names.get(date) ?? null }));
    if (!employees.length) return { days, rows: [] };
    const ctx = await this.context(employees.map((e) => e.id), year, year);
    const ids = employees.map((e) => e.id);
    const { rows: entries } = await this.db.execute({
      sql: `SELECT r.id, r.employee_id, r.start_date, r.end_date, r.portion, r.start_time, r.end_time, r.status, r.leave_type_id, t.name AS type_name
            FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
            WHERE r.employee_id IN (${ids.map(() => "?").join(", ")}) AND r.status IN (${approvedOnly ? "'APPROVED'" : "'PENDING', 'APPROVED'"})
              AND r.start_date <= ? AND r.end_date >= ? ORDER BY r.start_date, r.start_time, r.id`,
      args: [...ids, last, first],
    });
    const rows = employees.map((employee): LeaveCalendarRow => {
      const workdays = ctx.workdays(employee.id);
      const e = this.entitlement(ctx, employee.id, month);
      return {
        employee,
        nonWorkdays: workdays === null ? [] : dates.filter((d) => !workdays.includes(String(weekday(d)))),
        entries: entries
          .filter((r) => r.employee_id === employee.id)
          .flatMap((r) =>
            dates
              .filter((d) => d >= String(r.start_date) && d <= String(r.end_date))
              .map((date) => ({
                requestId: String(r.id),
                date,
                portion: r.portion as LeavePortion,
                startTime: str(r.start_time),
                endTime: str(r.end_time),
                status: r.status as "PENDING" | "APPROVED",
                leaveType: { id: String(r.leave_type_id), name: String(r.type_name) },
              })),
          ),
        entitlement: { availableDays: e.availableDays, monthPaidDays: e.monthPaidDays, monthUnpaidDays: e.monthUnpaidDays, shortUsed: e.shortUsed, shortRemaining: e.shortRemaining },
      };
    });
    return { days, rows };
  }

  private async byCode(codes: string[]): Promise<Map<string, { id: string; userId: string }>> {
    const unique = [...new Set(codes)];
    if (!unique.length) return new Map();
    const { rows } = await this.db.execute({ sql: `SELECT id, user_id, employee_code FROM employee_profiles WHERE employee_code IN (${unique.map(() => "?").join(", ")})`, args: unique });
    return new Map(rows.map((r) => [String(r.employee_code), { id: String(r.id), userId: String(r.user_id) }]));
  }

  private adjustmentStatements(actorId: string, id: string, employeeId: string, a: { year: number; month: number; days: number; reason: string }, source: "ADMIN" | "IMPORT"): InStatement[] {
    return [
      { sql: "INSERT INTO leave_adjustments (id, employee_id, year, month, days, reason, source, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: [id, employeeId, a.year, a.month, a.days, a.reason, source, actorId] },
      this.audit("ADJUSTMENT_ADDED", actorId, { employeeId, adjustmentId: id, after: { year: a.year, month: a.month, days: a.days, source }, reason: a.reason }),
    ];
  }

  private slotJson(s: Slot, leaveTypeId: string, status: LeaveStatus, source: LeaveRequest["source"]) {
    return snapshot({ startDate: s.startDate, endDate: s.endDate, portion: s.portion, startTime: s.startTime ?? null, endTime: s.endTime ?? null, status, paidDays: null, unpaidDays: null, source, leaveTypeId });
  }

  private json(r: LeaveRequest) {
    return snapshot({ ...r, leaveTypeId: r.leaveType.id });
  }

  private audit(
    action: LeaveAuditAction,
    actorId: string,
    o: { employeeId?: string; requestId?: string; typeId?: string; adjustmentId?: string; before?: unknown; after?: unknown; reason?: string | null },
  ): InStatement {
    return {
      sql: `INSERT INTO leave_audit (id, action, actor_id, employee_id, leave_request_id, leave_type_id, adjustment_id, before_json, after_json, reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        randomUUID(), action, actorId, o.employeeId ?? null, o.requestId ?? null, o.typeId ?? null, o.adjustmentId ?? null,
        o.before === undefined ? null : JSON.stringify(o.before), o.after === undefined ? null : JSON.stringify(o.after), o.reason ?? null,
      ],
    };
  }

  private toAudit(r: Row): LeaveAuditEntry {
    const parse = (v: unknown) => (v === null || v === undefined ? null : (JSON.parse(String(v)) as unknown));
    return {
      id: String(r.id),
      action: r.action as LeaveAuditAction,
      actor: { id: String(r.actor_id), email: String(r.actor_email) },
      employeeId: str(r.employee_id),
      leaveRequestId: str(r.leave_request_id),
      leaveTypeId: str(r.leave_type_id),
      adjustmentId: str(r.adjustment_id),
      before: parse(r.before_json),
      after: parse(r.after_json),
      reason: str(r.reason),
      at: String(r.created_at),
    };
  }

  /** One transaction; the 0038 guards become clean HTTP errors. */
  private async write(statements: InStatement[]) {
    try {
      await this.db.batch(statements, "write");
    } catch (err) {
      throw this.mapGuard(err);
    }
  }

  private mapGuard(err: unknown): unknown {
    switch (guardViolation(err)) {
      case "already_reviewed":
        return new ConflictException("This request was changed by someone else meanwhile (it is no longer in that state)");
      case "self_decision":
        return new ForbiddenException("Nobody decides, revokes or edits leave of their own profile");
      case "cancel_owner":
        return new ForbiddenException("Only the employee can cancel their request");
      case "leave_overlap":
        return new ConflictException("This overlaps another pending or approved request");
      case "short_leave_limit":
        return new ConflictException(`At most ${LEAVE_POLICY.shortLeavesPerMonth} short leaves per month`);
      case "short_leave_too_long":
        return new BadRequestException(`A short leave is at most ${LEAVE_POLICY.shortLeaveMaxMinutes} minutes`);
      case "append_only":
        return new ConflictException("Leave records are never changed in place");
      default:
        return err;
    }
  }

  private async saveType(statements: InStatement[]) {
    try {
      await this.db.batch(statements, "write");
    } catch (err) {
      if (isUniqueViolation(err, "leave_types.name")) throw new ConflictException("A leave type with this name already exists");
      throw err;
    }
  }

  private async type(id: string): Promise<LeaveType> {
    const row = (await this.db.execute({ sql: `SELECT ${TYPE_COLUMNS} FROM leave_types WHERE id = ?`, args: [id] })).rows[0];
    if (!row) throw new NotFoundException("Leave type not found");
    return toType(row);
  }

  // ---- Notifications (B19): never the reason ----------------------------------------------------------

  private async notifyRequested(id: string, employee: EmployeeRef, slot: Slot) {
    await this.notifications.emit({
      type: "LEAVE_REQUESTED",
      description: `${employee.fullName} (${employee.employeeCode}) asked for leave: ${leaveWhen(slot)}. Decide it in Leave requests.`,
      dedupeKey: `leave-requested:${id}`,
    });
  }

  private async notifyDecided(id: string, employeeId: string, what: "approved" | "rejected" | "revoked" | "changed") {
    await this.notifications.emit({
      type: "LEAVE_DECIDED",
      subjectUserId: await this.employeeUser(employeeId),
      description: `A leave request was ${what}.`,
      dedupeKey: `leave-decided:${id}:${what}`,
    });
  }
}
