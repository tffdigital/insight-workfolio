import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { guardViolation, isUniqueViolation, type DatabaseClient, type Row } from "@workfolio/database";
import {
  addDays,
  can,
  DEFAULT_LEAVE_TYPE_ID,
  hasPermission,
  LEAVE_BALANCE_DAY_RULE,
  leaveDaysInYear,
  monthEnd,
  shortHoursInMonth,
  type AdminCreateLeave,
  type CorrectLeave,
  type LeaveBalance,
  type LeaveBalanceMeResponse,
  type LeaveBalanceRow,
  type LeaveBalancesResponse,
  type LeaveType,
  type LeaveTypeInput,
  type UpdateLeaveTypeInput,
  LEAVE_WINDOW_DAYS,
  leaveOverlaps,
  leaveWhen,
  localDate,
  type CreateLeave,
  type LeavePortion,
  type LeaveRequest,
  LEAVE_SUMMARY_DAY_RULE,
  tallyLeave,
  type LeaveStatus,
  type LeaveSummaryMeResponse,
  type LeaveSummaryMeta,
  type LeaveSummaryQuery,
  type LeaveSummaryResponse,
  type LeaveSummaryRow,
  type EmployeeRef,
  type Paginated,
  type Slot,
} from "@workfolio/shared";
import type { AuthContext } from "../auth/auth.service.js";
import { assertTeamReadable, inScope, readScope, scopeSql, teamFilterSql } from "../common/scope.js";
import { DATABASE } from "../database/database.module.js";
import { EmployeesService } from "../employees/employees.service.js";
import { iso, str } from "../attendance/sessions.js";
import { leaveAudit, LeaveWriter, reviewerRole, type Exec } from "./leave-audit.js";
import { LeaveEntitlementService, orgMonth, slotOf, workCalendar } from "./leave-entitlement.service.js";

const SELECT = `
  SELECT r.id, r.employee_id, p.user_id AS employee_user_id, r.start_date, r.end_date, r.portion, r.leave_type_id, t.name AS type_name, t.paid AS type_paid,
         r.start_time, r.end_time, r.reason, r.status AS row_status, COALESCE(v.kind, r.status) AS status,
         r.requested_by, ru.email AS requester_email, r.created_at, r.decided_by, du.email AS decider_email, r.decided_at, r.decision_note,
         r.entered_by, eu.email AS entered_email,
         v.kind AS closure_kind, v.reason AS closure_reason, v.revoked_by, vu.email AS revoker_email, v.revoked_at, v.replaced_by,
         p.full_name, p.employee_code, p.timezone
  FROM leave_requests r
  JOIN employee_profiles p ON p.id = r.employee_id
  JOIN users ru ON ru.id = r.requested_by
  JOIN leave_types t ON t.id = r.leave_type_id
  LEFT JOIN users du ON du.id = r.decided_by
  LEFT JOIN users eu ON eu.id = r.entered_by
  LEFT JOIN leave_revocations v ON v.leave_request_id = r.id
  LEFT JOIN users vu ON vu.id = v.revoked_by`;

const toType = (r: Row): LeaveType => ({
  id: String(r.id),
  name: String(r.name),
  paid: Number(r.paid) === 1,
  yearlyAllowanceDays: r.yearly_allowance_days === null ? null : Number(r.yearly_allowance_days),
  shortHoursPerMonth: r.short_hours_per_month === null ? null : Number(r.short_hours_per_month),
  monthlyEntitlement: Number(r.monthly_entitlement) === 1,
  active: Number(r.active) === 1,
});
const TYPE_COLUMNS = "id, name, paid, yearly_allowance_days, short_hours_per_month, monthly_entitlement, active";
type Usage = Slot & { leaveTypeId: string; status: LeaveStatus };
const round = (n: number) => Math.round(n * 100) / 100;

const SUMMARY_META: LeaveSummaryMeta = { dayRule: LEAVE_SUMMARY_DAY_RULE };

function toRequest(r: Row): LeaveRequest {
  const user = (id: unknown, email: unknown) => (id ? { id: String(id), email: String(email) } : null);
  const requestedBy = user(r.requested_by, r.requester_email)!;
  const decidedBy = user(r.decided_by, r.decider_email);
  const enteredBy = user(r.entered_by, r.entered_email);
  const rowStatus = r.row_status as LeaveStatus;
  const closure = r.closure_kind
    ? { kind: r.closure_kind as "REVOKED" | "CANCELLED" | "SUPERSEDED", reason: String(r.closure_reason), by: user(r.revoked_by, r.revoker_email)!, at: String(r.revoked_at), replacedBy: str(r.replaced_by) }
    : null;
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
    status: r.status as LeaveStatus,
    requestedBy,
    requestedAt: String(r.created_at),
    decidedBy,
    decidedAt: str(r.decided_at),
    decisionNote: str(r.decision_note),
    enteredBy,
    closure,
    history: [
      { action: "SUBMITTED", at: String(r.created_at), by: enteredBy ?? requestedBy, note: null },
      ...(rowStatus !== "PENDING" && decidedBy ? [{ action: rowStatus as Exclude<LeaveStatus, "PENDING">, at: String(r.decided_at), by: decidedBy, note: str(r.decision_note) }] : []),
      ...(closure ? [{ action: closure.kind, at: closure.at, by: closure.by, note: closure.reason }] : []),
    ],
  };
}

/** What the audit trail keeps of a request: never the employee's free-text reason. */
const snapshot = (s: Slot & { leaveTypeId: string; status: LeaveStatus }) => ({
  startDate: s.startDate,
  endDate: s.endDate,
  portion: s.portion,
  startTime: s.startTime ?? null,
  endTime: s.endTime ?? null,
  leaveTypeId: s.leaveTypeId,
  status: s.status,
});

/**
 * Employees request leave for themselves; an administrator other than the requester approves or
 * rejects; the requester may cancel while it is pending. A Super Admin may enter leave for an employee,
 * correct, withdraw (pending) or revoke (approved) it with a reason (append-only closing rows). Creating
 * and approving are refused past the type's yearly allowance / short-hours quota and, when the policy
 * applies, the monthly entitlement. Every write runs in one transaction with its leave_audit_events row
 * (LeaveWriter). Status everywhere is the effective one (leave_ledger). Reasons are never logged.
 */
@Injectable()
export class LeaveService {
  private readonly logger = new Logger(LeaveService.name);

  constructor(
    @Inject(DATABASE) private readonly db: DatabaseClient,
    private readonly employees: EmployeesService,
    private readonly writer: LeaveWriter,
    private readonly entitlements: LeaveEntitlementService,
  ) {}

  async create(caller: AuthContext, input: CreateLeave): Promise<LeaveRequest> {
    const employee = await this.employees.attendanceTarget(caller); // always the caller's own profile
    this.assertWindow(input, employee.timezone);
    const typeId = input.leaveTypeId ?? DEFAULT_LEAVE_TYPE_ID;
    await this.assertActiveType(typeId);
    const id = randomUUID();
    await this.writer.run(async (tx) => {
      await this.assertNoOverlap(tx, employee.id, input, null, "your");
      await this.entitlements.assertFits(tx, employee.id, input, typeId, "create");
      await this.insert(tx, { id, employeeId: employee.id, requestedBy: caller.id, enteredBy: null, slot: input, typeId, reason: input.reason ?? null, approvedBy: null, note: null });
      await leaveAudit(tx, { action: "REQUEST_CREATED", actorId: caller.id, actorRole: "EMPLOYEE", employeeId: employee.id, leaveRequestId: id, next: snapshot({ ...input, leaveTypeId: typeId, status: "PENDING" }) });
    });
    this.logger.log({ leaveId: id, employeeId: employee.id, actorId: caller.id }, "Leave requested");
    return this.get(caller, id);
  }

  /**
   * Employees: their own requests. Admins: everyone's, optionally filtered. Team heads (W41): with no
   * filter, their teams' members' requests; `employeeId` may name a member (else 404); `teamId` only a team
   * they head (else 404). `status` is the effective status; month/year keep requests overlapping them.
   */
  async list(
    caller: AuthContext,
    q: { status?: LeaveStatus; employeeId?: string; teamId?: string; month?: string; year?: number; leaveTypeId?: string; portion?: LeavePortion; mine?: boolean; page: number; pageSize: number },
  ): Promise<Paginated<LeaveRequest>> {
    const team = !q.mine && !q.employeeId && readScope(caller, "leave:read-all") === "team";
    // mine: the caller's own profile from the session (the schema rejects mine together with employeeId).
    const target = !team && (q.mine || q.employeeId || !this.isReviewer(caller)) ? await this.employees.attendanceTarget(caller, q.mine ? undefined : q.employeeId, "leave:read-all") : null;
    await assertTeamReadable(this.db, caller, "leave:read-all", q.teamId);
    const ranges = [q.month && [`${q.month}-01`, monthEnd(q.month)], q.year && [`${q.year}-01-01`, `${q.year}-12-31`]].filter(Boolean) as [string, string][];
    const from = ranges.map((r) => r[0]).sort().at(-1) ?? null;
    const to = ranges.map((r) => r[1]).sort()[0] ?? null;
    const scope = team ? scopeSql(caller, "leave:read-all", "r.employee_id") : { sql: "", args: [] };
    const teamFilter = teamFilterSql(q.teamId, "r.employee_id");
    const where = `WHERE (?1 IS NULL OR r.employee_id = ?1) AND (?2 IS NULL OR COALESCE(v.kind, r.status) = ?2) AND (?3 IS NULL OR r.end_date >= ?3)
      AND (?4 IS NULL OR r.start_date <= ?4) AND (?5 IS NULL OR r.leave_type_id = ?5) AND (?6 IS NULL OR r.portion = ?6)${teamFilter.sql.replace("?", "?7")}${scope.sql.replace("?", "?8")}`;
    const args = [target?.id ?? null, q.status ?? null, from, to, q.leaveTypeId ?? null, q.portion ?? null, teamFilter.args[0] ?? null, scope.args[0] ?? null];
    const [rows, count] = await this.db.batch(
      [
        { sql: `${SELECT} ${where} ORDER BY r.start_date DESC, r.created_at DESC, r.id LIMIT ?9 OFFSET ?10`, args: [...args, q.pageSize, (q.page - 1) * q.pageSize] },
        { sql: `SELECT count(*) AS n FROM leave_requests r LEFT JOIN leave_revocations v ON v.leave_request_id = r.id ${where}`, args },
      ],
      "read",
    );
    if (target && q.employeeId) await this.employees.auditRead(caller, target, "EMPLOYEE_ATTENDANCE_VIEWED", { view: "leave" });
    return { items: rows!.rows.map(toRequest), total: Number(count!.rows[0]!.n), page: q.page, pageSize: q.pageSize };
  }

  /** One request; 404 outside what the caller may read. A served read of someone else's leave is audited. */
  async get(caller: AuthContext, id: string, audit = true): Promise<LeaveRequest> {
    const row = (await this.db.execute({ sql: `${SELECT} WHERE r.id = ?`, args: [id] })).rows[0];
    if (!row) throw new NotFoundException("Leave request not found");
    if (!this.isReviewer(caller)) await this.employees.attendanceTarget(caller, String(row.employee_id), "leave:read-all"); // 404 unless own (or, for a team head, a member)
    if (audit) await this.employees.auditRead(caller, { id: String(row.employee_id), userId: String(row.employee_user_id) }, "EMPLOYEE_ATTENDANCE_VIEWED", { view: "leave", leaveId: id });
    return toRequest(row);
  }

  async decide(caller: AuthContext, id: string, status: "APPROVED" | "REJECTED", note?: string): Promise<LeaveRequest> {
    const request = await this.get(caller, id, false); // 404 outside what the caller may read
    if (request.requestedBy.id === caller.id) throw new ForbiddenException("You cannot review your own leave request");
    // W41 exception, not a role grant: without leave:review only a team head, only for a member of a team
    // they head, and never for their own profile (even when they are a member of their own team).
    if (!hasPermission(caller.role, "leave:review")) {
      const own = (await this.employees.findByUserId(caller.id))?.id === request.employee.id;
      if (!caller.teamHead || own || !(await inScope(this.db, caller, "leave:read-all", request.employee.id))) {
        throw new ForbiddenException("You can only review leave requests of your team members");
      }
    }
    // One transaction, under the writer lock: two approvals cannot both fit the same remaining balance, and
    // only the first of N concurrent decisions finds the request still pending (the trigger backs this up).
    await this.writer.run(async (tx) => {
      await this.assertStatus(tx, id, "PENDING");
      if (status === "APPROVED") {
        await this.assertWithinBalance(tx, request.employee.id, request, request.leaveType.id, null);
        await this.entitlements.assertFits(tx, request.employee.id, request, request.leaveType.id, "approve");
      }
      await this.update(tx, id, status, caller.id, note ?? null);
      await leaveAudit(tx, {
        action: status === "APPROVED" ? "REQUEST_APPROVED" : "REQUEST_REJECTED",
        actorId: caller.id,
        actorRole: reviewerRole(caller),
        employeeId: request.employee.id,
        leaveRequestId: id,
        previous: { status: "PENDING" },
        next: { status },
        reason: note ?? null,
      });
    });
    this.logger.log({ leaveId: id, employeeId: request.employee.id, actorId: caller.id, status }, "Leave request decided");
    return this.get(caller, id, false);
  }

  /** Only the requester, only while pending. Approved leave is revoked by a Super Admin (revoke). */
  async cancel(caller: AuthContext, id: string): Promise<LeaveRequest> {
    const request = await this.get(caller, id, false);
    if (request.requestedBy.id !== caller.id) throw new ForbiddenException("Only the employee who asked can cancel a request");
    await this.writer.run(async (tx) => {
      await this.assertStatus(tx, id, "PENDING");
      await this.update(tx, id, "CANCELLED", caller.id, null);
      await leaveAudit(tx, { action: "REQUEST_CANCELLED", actorId: caller.id, actorRole: "EMPLOYEE", employeeId: request.employee.id, leaveRequestId: id, previous: { status: "PENDING" }, next: { status: "CANCELLED" } });
    });
    return this.get(caller, id, false);
  }

  // ---- Super Admin administration (leave:administer) ----

  /** Enters leave for an employee: requested_by = their account, entered_by = the Super Admin; optionally approved by them. */
  async adminCreate(caller: AuthContext, input: AdminCreateLeave): Promise<LeaveRequest> {
    const emp = (await this.db.execute({ sql: "SELECT id, user_id, timezone FROM employee_profiles WHERE id = ?", args: [input.employeeId] })).rows[0];
    if (!emp) throw new NotFoundException("Employee not found");
    if (input.approve && emp.user_id === caller.id) throw new ForbiddenException("You cannot approve your own leave request");
    this.assertWindow(input, String(emp.timezone));
    const typeId = input.leaveTypeId ?? DEFAULT_LEAVE_TYPE_ID;
    await this.assertActiveType(typeId);
    const id = randomUUID();
    const status = input.approve ? "APPROVED" : "PENDING";
    await this.writer.run(async (tx) => {
      await this.assertNoOverlap(tx, input.employeeId, input, null, "the employee's");
      if (input.approve) await this.assertWithinBalance(tx, input.employeeId, input, typeId, null);
      await this.entitlements.assertFits(tx, input.employeeId, input, typeId, input.approve ? "approve" : "create");
      await this.insert(tx, { id, employeeId: input.employeeId, requestedBy: String(emp.user_id), enteredBy: caller.id, slot: input, typeId, reason: input.reason ?? null, approvedBy: input.approve ? caller.id : null, note: input.approve ? input.adminReason : null });
      await leaveAudit(tx, {
        action: "REQUEST_ENTERED_FOR_EMPLOYEE",
        actorId: caller.id,
        actorRole: "SUPER_ADMIN",
        employeeId: input.employeeId,
        leaveRequestId: id,
        next: snapshot({ ...input, leaveTypeId: typeId, status }),
        reason: input.adminReason,
      });
    });
    return this.get(caller, id, false);
  }

  /**
   * Replaces a pending/approved request: the replacement keeps the requester (entered_by = the Super Admin)
   * and the original's state (approved again by the correcting Super Admin, who therefore must not be the
   * requester); the original becomes SUPERSEDED. One transaction.
   */
  async correct(caller: AuthContext, id: string, input: CorrectLeave): Promise<LeaveRequest> {
    const original = await this.get(caller, id, false);
    this.assertWindow(input, original.employee.timezone);
    const typeId = input.leaveTypeId ?? original.leaveType.id;
    await this.assertActiveType(typeId);
    const newId = randomUUID();
    let status: "PENDING" | "APPROVED" = "PENDING";
    await this.writer.run(async (tx) => {
      const current = await this.status(tx, id);
      if (current !== "PENDING" && current !== "APPROVED") throw new ConflictException(`This request is already ${current.toLowerCase()}`);
      status = current;
      if (status === "APPROVED" && original.requestedBy.id === caller.id) throw new ForbiddenException("You cannot approve your own leave request");
      const employeeId = original.employee.id;
      await this.assertNoOverlap(tx, employeeId, input, id, "the employee's");
      if (status === "APPROVED") await this.assertWithinBalance(tx, employeeId, input, typeId, id);
      await this.entitlements.assertFits(tx, employeeId, input, typeId, status === "APPROVED" ? "approve" : "create", id);
      await this.insert(tx, { id: newId, employeeId, requestedBy: original.requestedBy.id, enteredBy: caller.id, slot: input, typeId, reason: input.reason ?? original.reason, approvedBy: status === "APPROVED" ? caller.id : null, note: status === "APPROVED" ? input.adminReason : null });
      await this.closeRow(tx, id, "SUPERSEDED", input.adminReason, caller.id, newId);
      await leaveAudit(tx, {
        action: "REQUEST_CORRECTED",
        actorId: caller.id,
        actorRole: "SUPER_ADMIN",
        employeeId,
        leaveRequestId: id,
        relatedId: newId,
        previous: snapshot({ ...original, leaveTypeId: original.leaveType.id, status }),
        next: snapshot({ ...input, leaveTypeId: typeId, status }),
        reason: input.adminReason,
      });
    });
    return this.get(caller, newId, false);
  }

  /** REVOKED: approved leave withdrawn (its balance returns). CANCELLED: a pending request withdrawn. Once only. */
  async closeAsAdmin(caller: AuthContext, id: string, kind: "REVOKED" | "CANCELLED", reason: string): Promise<LeaveRequest> {
    const request = await this.get(caller, id, false);
    const from = kind === "REVOKED" ? "APPROVED" : "PENDING";
    await this.writer.run(async (tx) => {
      const current = await this.status(tx, id);
      if (current !== from) {
        throw new ConflictException(
          current === "APPROVED" || current === "PENDING"
            ? kind === "REVOKED" ? "Only approved leave can be revoked; withdraw a pending request instead" : "Only a pending request can be withdrawn; revoke approved leave instead"
            : `This request is already ${current.toLowerCase()}`,
        );
      }
      await this.closeRow(tx, id, kind, reason, caller.id, null);
      await leaveAudit(tx, {
        action: kind === "REVOKED" ? "REQUEST_REVOKED" : "REQUEST_CANCELLED",
        actorId: caller.id,
        actorRole: "SUPER_ADMIN",
        employeeId: request.employee.id,
        leaveRequestId: id,
        previous: { status: from },
        next: { status: kind },
        reason,
      });
    });
    this.logger.log({ leaveId: id, employeeId: request.employee.id, actorId: caller.id, kind }, "Leave request closed by a Super Admin");
    return this.get(caller, id, false);
  }

  // ---- Summary (W37) ----

  /** Admin: per-employee totals of requests overlapping [from, to] (each in the employee's own dates). Two queries per page. */
  async summary(q: LeaveSummaryQuery, caller?: AuthContext): Promise<LeaveSummaryResponse> {
    const page = await this.employees.list(q, caller, "leave:read-all");
    const refs = page.items.map((e) => ({ id: e.id, fullName: e.fullName, employeeCode: e.employeeCode, timezone: e.timezone }));
    return { ...page, items: await this.rows(refs, q.from, q.to), from: q.from, to: q.to, meta: SUMMARY_META };
  }

  /** The caller's own totals (profile from the session). */
  async mySummary(caller: AuthContext, from: string, to: string): Promise<LeaveSummaryMeResponse> {
    const e = await this.employees.attendanceTarget(caller);
    const [row] = await this.rows([{ id: e.id, fullName: e.fullName, employeeCode: e.employeeCode, timezone: e.timezone }], from, to);
    return { from, to, row: row!, meta: SUMMARY_META };
  }

  private async rows(employees: EmployeeRef[], from: string, to: string): Promise<LeaveSummaryRow[]> {
    if (!employees.length) return [];
    const { rows } = await this.db.execute({
      sql: `SELECT employee_id, start_date, end_date, portion, start_time, end_time, status FROM leave_ledger
            WHERE employee_id IN (SELECT value FROM json_each(?)) AND start_date <= ? AND end_date >= ?`,
      args: [JSON.stringify(employees.map((e) => e.id)), to, from],
    });
    return employees.map((employee) => ({
      employee,
      byStatus: tallyLeave(rows.filter((r) => r.employee_id === employee.id).map((r) => ({ ...slotOf(r), status: r.status as LeaveStatus })), from, to),
    }));
  }

  // ---- Leave types and balances (W36 / W35) ----

  async listTypes(caller: AuthContext): Promise<LeaveType[]> {
    const all = hasPermission(caller.role, "leave:manage");
    const { rows } = await this.db.execute(`SELECT ${TYPE_COLUMNS} FROM leave_types ${all ? "" : "WHERE active = 1"} ORDER BY name COLLATE NOCASE`);
    return rows.map(toType);
  }

  /**
   * H1: monthlyEntitlement decides whether a type is bound by the Super Admin's monthly policy, so only a Super
   * Admin may create a type outside it or move a type in or out of it (leave:manage alone would bypass the policy).
   */
  private assertEntitlementChange(caller: AuthContext) {
    if (!can(caller, "leave:administer")) throw new ForbiddenException("Only a Super Admin can take a leave type out of (or put it into) the monthly entitlement");
  }

  async createType(admin: AuthContext, input: LeaveTypeInput): Promise<LeaveType> {
    const monthly = input.monthlyEntitlement ?? true; // omitted = bound by the monthly entitlement
    if (!monthly) this.assertEntitlementChange(admin);
    const id = randomUUID();
    await this.saveType(() =>
      this.writer.run(async (tx) => {
        await tx.execute({
          sql: "INSERT INTO leave_types (id, name, paid, yearly_allowance_days, short_hours_per_month, monthly_entitlement, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
          args: [id, input.name, input.paid ? 1 : 0, input.yearlyAllowanceDays, input.shortHoursPerMonth, monthly ? 1 : 0, admin.id],
        });
        await leaveAudit(tx, { action: "TYPE_CREATED", actorId: admin.id, actorRole: reviewerRole(admin), relatedId: id, next: await this.type(id, tx) });
      }),
    );
    this.logger.log({ leaveTypeId: id, actorId: admin.id }, "Leave type created");
    return this.type(id);
  }

  /** Changes are audited with the previous and next values (M-2). They still apply to past balances (W36 rule). */
  async updateType(admin: AuthContext, id: string, input: UpdateLeaveTypeInput): Promise<LeaveType> {
    if (id === DEFAULT_LEAVE_TYPE_ID && input.active === false) throw new BadRequestException("The default leave type cannot be deactivated (requests that name no type use it)");
    await this.saveType(() =>
      this.writer.run(async (tx) => {
        const current = await this.type(id, tx);
        if (input.monthlyEntitlement !== undefined && input.monthlyEntitlement !== current.monthlyEntitlement) this.assertEntitlementChange(admin);
        const next = { ...current, ...input };
        await tx.execute({
          sql: "UPDATE leave_types SET name = ?, paid = ?, yearly_allowance_days = ?, short_hours_per_month = ?, monthly_entitlement = ?, active = ?, updated_at = ? WHERE id = ?",
          args: [next.name, next.paid ? 1 : 0, next.yearlyAllowanceDays, next.shortHoursPerMonth, next.monthlyEntitlement ? 1 : 0, next.active ? 1 : 0, iso(Date.now()), id],
        });
        await leaveAudit(tx, { action: "TYPE_CHANGED", actorId: admin.id, actorRole: reviewerRole(admin), relatedId: id, previous: current, next: await this.type(id, tx) });
      }),
    );
    this.logger.log({ leaveTypeId: id, actorId: admin.id }, "Leave type changed");
    return this.type(id);
  }

  private async type(id: string, q: Exec = this.db): Promise<LeaveType> {
    const row = (await q.execute({ sql: `SELECT ${TYPE_COLUMNS} FROM leave_types WHERE id = ?`, args: [id] })).rows[0];
    if (!row) throw new NotFoundException("Leave type not found");
    return toType(row);
  }

  private async saveType(write: () => Promise<unknown>) {
    try {
      await write();
    } catch (err) {
      if (isUniqueViolation(err, "leave_types.name")) throw new ConflictException("A leave type with this name already exists");
      throw err;
    }
  }

  /** Admin: balances for a page of employees. Default month: the organisation's zone (L-3), not UTC. */
  async balances(q: { month?: string; q?: string; page: number; pageSize: number }, caller?: AuthContext): Promise<LeaveBalancesResponse> {
    const month = q.month ?? orgMonth();
    const page = await this.employees.list({ q: q.q, page: q.page, pageSize: q.pageSize }, caller, "leave:read-all");
    const refs = page.items.map((e) => ({ id: e.id, fullName: e.fullName, employeeCode: e.employeeCode, timezone: e.timezone }));
    return { ...page, items: await this.balanceRows(refs, month), month, dayRule: LEAVE_BALANCE_DAY_RULE };
  }

  /** The caller's own balances (profile from the session, never from the query). */
  async myBalances(caller: AuthContext, month?: string): Promise<LeaveBalanceMeResponse> {
    const e = await this.employees.attendanceTarget(caller);
    const m = month ?? localDate(Date.now(), e.timezone).slice(0, 7);
    const [row] = await this.balanceRows([{ id: e.id, fullName: e.fullName, employeeCode: e.employeeCode, timezone: e.timezone }], m);
    return { month: m, row: row!, dayRule: LEAVE_BALANCE_DAY_RULE };
  }

  /** Effective APPROVED leave (Workfolio and imported) and pending Workfolio requests overlapping `year`. Imported PENDING never holds anything: it cannot be decided. */
  private async usage(q: Exec, employeeIds: string[], year: number, excludeId: string | null = null): Promise<(Usage & { employeeId: string })[]> {
    if (!employeeIds.length) return [];
    const { rows } = await q.execute({
      sql: `SELECT employee_id, leave_type_id, status, start_date, end_date, portion, start_time, end_time FROM leave_ledger
            WHERE employee_id IN (SELECT value FROM json_each(?)) AND (status = 'APPROVED' OR (status = 'PENDING' AND source = 'WORKFOLIO')) AND start_date <= ? AND end_date >= ? AND id IS NOT ?`,
      args: [JSON.stringify(employeeIds), `${year}-12-31`, `${year}-01-01`, excludeId],
    });
    return rows.map((r) => ({ ...slotOf(r), employeeId: String(r.employee_id), leaveTypeId: String(r.leave_type_id), status: r.status as LeaveStatus }));
  }

  private async balanceRows(employees: EmployeeRef[], month: string): Promise<LeaveBalanceRow[]> {
    const year = Number(month.slice(0, 4));
    const [{ rows: typeRows }, cal, used] = await Promise.all([
      this.db.execute(`SELECT ${TYPE_COLUMNS} FROM leave_types ORDER BY name COLLATE NOCASE`),
      workCalendar(this.db, year, year),
      this.usage(this.db, employees.map((e) => e.id), year),
    ]);
    const types = typeRows.map(toType);
    return employees.map((employee) => {
      const mine = used.filter((u) => u.employeeId === employee.id);
      const balances: LeaveBalance[] = [];
      for (const t of types) {
        const of = mine.filter((u) => u.leaveTypeId === t.id);
        if (!t.active && !of.length) continue; // inactive types appear only while they still have usage
        const sum = (status: LeaveStatus, f: (u: Usage) => number) => round(of.filter((u) => u.status === status).reduce((n, u) => n + f(u), 0));
        const days = (u: Usage) => leaveDaysInYear(u, year, cal.holidays, cal.workdays(employee.id));
        const hours = (u: Usage) => shortHoursInMonth(u, month);
        const approvedDays = sum("APPROVED", days);
        const shortApprovedHours = sum("APPROVED", hours);
        balances.push({
          leaveType: t,
          year,
          allowanceDays: t.yearlyAllowanceDays,
          approvedDays,
          pendingDays: sum("PENDING", days),
          remainingDays: t.yearlyAllowanceDays === null ? null : round(t.yearlyAllowanceDays - approvedDays),
          month,
          shortHoursPerMonth: t.shortHoursPerMonth,
          shortApprovedHours,
          shortPendingHours: sum("PENDING", hours),
          shortRemainingHours: t.shortHoursPerMonth === null ? null : round(t.shortHoursPerMonth - shortApprovedHours),
        });
      }
      return { employee, balances };
    });
  }

  /** Refuses (409) an approval that would take the type's yearly days or monthly short hours past the limit. */
  private async assertWithinBalance(tx: Exec, employeeId: string, slot: Slot, typeId: string, excludeId: string | null) {
    const t = await this.type(typeId, tx);
    if (slot.portion === "SHORT") {
      if (t.shortHoursPerMonth === null) return;
      const month = slot.startDate.slice(0, 7);
      const used = (await this.usage(tx, [employeeId], Number(month.slice(0, 4)), excludeId))
        .filter((u) => u.status === "APPROVED" && u.leaveTypeId === t.id)
        .reduce((n, u) => n + shortHoursInMonth(u, month), 0);
      const need = shortHoursInMonth(slot, month);
      if (used + need > t.shortHoursPerMonth) {
        throw new ConflictException(
          `Approving this would exceed the ${t.name} short-leave limit for ${month}: ${round(Math.max(0, t.shortHoursPerMonth - used))} of ${t.shortHoursPerMonth} hours remain and this request uses ${round(need)}`,
        );
      }
      return;
    }
    if (t.yearlyAllowanceDays === null) return;
    const first = Number(slot.startDate.slice(0, 4));
    const last = Number(slot.endDate.slice(0, 4));
    const cal = await workCalendar(tx, first, last);
    for (let year = first; year <= last; year++) {
      const used = (await this.usage(tx, [employeeId], year, excludeId))
        .filter((u) => u.status === "APPROVED" && u.leaveTypeId === t.id)
        .reduce((n, u) => n + leaveDaysInYear(u, year, cal.holidays, cal.workdays(employeeId)), 0);
      const need = leaveDaysInYear(slot, year, cal.holidays, cal.workdays(employeeId));
      if (need && used + need > t.yearlyAllowanceDays) {
        throw new ConflictException(
          `Approving this would exceed the ${t.name} balance for ${year}: ${round(Math.max(0, t.yearlyAllowanceDays - used))} of ${t.yearlyAllowanceDays} days remain and this request uses ${round(need)}`,
        );
      }
    }
  }

  private isReviewer(caller: AuthContext) {
    return caller.role === "ADMIN";
  }

  private assertWindow(slot: Slot, timeZone: string) {
    const today = localDate(Date.now(), timeZone);
    if (slot.startDate < addDays(today, -LEAVE_WINDOW_DAYS) || slot.endDate > addDays(today, LEAVE_WINDOW_DAYS)) {
      throw new BadRequestException(`Leave dates must be within ${LEAVE_WINDOW_DAYS} days of today (${today}, ${timeZone})`);
    }
  }

  private async assertActiveType(typeId: string) {
    const type = (await this.db.execute({ sql: "SELECT active FROM leave_types WHERE id = ?", args: [typeId] })).rows[0];
    if (!type || Number(type.active) !== 1) throw new BadRequestException("Choose an active leave type");
  }

  /** 409 when `slot` overlaps the employee's effective pending/approved leave (imported history included). */
  private async assertNoOverlap(tx: Exec, employeeId: string, slot: Slot, excludeId: string | null, whose: string) {
    const { rows } = await tx.execute({
      sql: `SELECT start_date, end_date, portion, start_time, end_time, status FROM leave_ledger
            WHERE employee_id = ? AND (status = 'APPROVED' OR (status = 'PENDING' AND source = 'WORKFOLIO')) AND start_date <= ? AND end_date >= ? AND id IS NOT ?`,
      args: [employeeId, slot.endDate, slot.startDate, excludeId],
    });
    const clash = rows.find((r) => leaveOverlaps(slot, slotOf(r)));
    if (clash) throw new ConflictException(`This overlaps ${whose} ${String(clash.status).toLowerCase()} request for ${leaveWhen(slotOf(clash))}`);
  }

  private async insert(
    tx: Exec,
    r: { id: string; employeeId: string; requestedBy: string; enteredBy: string | null; slot: Slot; typeId: string; reason: string | null; approvedBy: string | null; note: string | null },
  ) {
    const now = iso(Date.now());
    try {
      await tx.execute({
        sql: `INSERT INTO leave_requests (id, employee_id, requested_by, entered_by, start_date, end_date, portion, start_time, end_time, reason, leave_type_id, status, decided_by, decided_at, decision_note)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          r.id, r.employeeId, r.requestedBy, r.enteredBy, r.slot.startDate, r.slot.endDate, r.slot.portion, r.slot.startTime ?? null, r.slot.endTime ?? null, r.reason, r.typeId,
          r.approvedBy ? "APPROVED" : "PENDING", r.approvedBy, r.approvedBy ? now : null, r.note,
        ],
      });
    } catch (err) {
      if (guardViolation(err) === "short_leave_too_long") throw new BadRequestException("A short leave is at most 2 hours");
      throw err;
    }
  }

  /** Effective status (leave_ledger) inside the transaction. */
  private async status(tx: Exec, id: string): Promise<LeaveStatus> {
    const row = (await tx.execute({ sql: "SELECT status FROM leave_ledger WHERE id = ? AND source = 'WORKFOLIO'", args: [id] })).rows[0];
    if (!row) throw new NotFoundException("Leave request not found");
    return row.status as LeaveStatus;
  }

  private async assertStatus(tx: Exec, id: string, expected: LeaveStatus) {
    const current = await this.status(tx, id);
    if (current !== expected) throw new ConflictException(`This request is already ${current.toLowerCase()}`);
  }

  private async update(tx: Exec, id: string, status: "APPROVED" | "REJECTED" | "CANCELLED", actorId: string, note: string | null) {
    const now = iso(Date.now());
    try {
      // The schema trigger rejects a second decision (and any change once a closing row exists).
      await tx.execute({ sql: "UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?", args: [status, actorId, now, note, now, id] });
    } catch (err) {
      if (guardViolation(err) === "already_reviewed") throw new ConflictException("This request has already been decided");
      throw err;
    }
  }

  /** The append-only closing row (UNIQUE per request: a repeat is a 409, the balance returns once). */
  private async closeRow(tx: Exec, id: string, kind: "REVOKED" | "CANCELLED" | "SUPERSEDED", reason: string, actorId: string, replacedBy: string | null) {
    try {
      await tx.execute({
        sql: "INSERT INTO leave_revocations (id, leave_request_id, kind, replaced_by, reason, revoked_by) VALUES (?, ?, ?, ?, ?, ?)",
        args: [randomUUID(), id, kind, replacedBy, reason, actorId],
      });
    } catch (err) {
      if (isUniqueViolation(err, "leave_revocations.leave_request_id") || guardViolation(err) === "leave_not_revocable") throw new ConflictException("This request has already been closed");
      throw err;
    }
  }
}
