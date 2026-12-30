import { ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { DatabaseClient, Row } from "@workfolio/database";
import {
  addDays,
  DEFAULT_TIMEZONE,
  localDate,
  monthEnd,
  type LeaveActorRole,
  type LeaveAuditAction,
  type LeaveAuditEvent,
  type LeaveCalendarEntry,
  type LeaveCalendarResponse,
  type LeavePortion,
  type LeaveStatus,
  type Paginated,
} from "@workfolio/shared";
import type { AuthContext } from "../auth/auth.service.js";
import { str } from "../attendance/sessions.js";
import { assertTeamReadable, readScope, scopeSql, teamFilterSql } from "../common/scope.js";
import { DATABASE } from "../database/database.module.js";
import { EmployeesService } from "../employees/employees.service.js";

/** ponytail: one month of the whole organisation in one response; paginate if an org ever exceeds this. */
const CALENDAR_MAX_ENTRIES = 5000;

const parse = (v: unknown) => (v === null || v === undefined ? null : (JSON.parse(String(v)) as unknown));
const emp = (r: Row) => (r.employee_id && r.full_name ? { id: String(r.employee_id), fullName: String(r.full_name), employeeCode: String(r.employee_code), timezone: String(r.timezone) } : null);

/** Read-only leave views: the month calendar (every effective status, imported history included) and the leave audit. */
@Injectable()
export class LeaveViewsService {
  constructor(
    @Inject(DATABASE) private readonly db: DatabaseClient,
    private readonly employees: EmployeesService,
  ) {}

  /**
   * Employees: only their own leave (another employeeId or any teamId is a 404). Team heads: themselves and
   * their teams' members. Admins: everyone, optionally one team or employee. `reason` only for the employee
   * themself and admins.
   */
  async calendar(caller: AuthContext, q: { month: string; employeeId?: string; teamId?: string; mine: boolean }): Promise<LeaveCalendarResponse> {
    const own = (await this.db.execute({ sql: "SELECT id, user_id, timezone FROM employee_profiles WHERE user_id = ?", args: [caller.id] })).rows[0];
    const scope = readScope(caller, "leave:read-all");
    const where: string[] = [];
    const args: (string | number)[] = [];
    let audited: { id: string; userId: string } | null = null;
    if (q.mine || scope === "own") {
      if (!own) throw new ForbiddenException("This account has no employee profile; choose an employee");
      if (scope === "own" && q.employeeId && q.employeeId !== own.id) throw new NotFoundException("Employee not found");
      if (scope === "own") await assertTeamReadable(this.db, caller, "leave:read-all", q.teamId);
      where.push("l.employee_id = ?");
      args.push(String(own.id));
    } else if (q.employeeId) {
      const target = await this.employees.attendanceTarget(caller, q.employeeId, "leave:read-all"); // 404 outside scope
      where.push("l.employee_id = ?");
      args.push(target.id);
      audited = target;
    } else {
      await assertTeamReadable(this.db, caller, "leave:read-all", q.teamId);
      const team = teamFilterSql(q.teamId, "l.employee_id");
      const s = scopeSql(caller, "leave:read-all", "l.employee_id");
      if (team.sql) {
        where.push(team.sql.replace(/^ AND /, ""));
        args.push(...team.args);
      }
      if (s.sql) {
        // A head also sees their own leave next to their teams'.
        where.push(`(p.user_id = ? OR (1${s.sql}))`);
        args.push(caller.id, ...s.args);
      }
    }
    const { rows } = await this.db.execute({
      sql: `SELECT l.id, l.source, l.employee_id, p.user_id, p.full_name, p.employee_code, p.timezone, l.start_date, l.end_date, l.portion, l.start_time, l.end_time,
                   l.status, l.leave_type_id, t.name AS type_name, COALESCE(r.reason, h.note) AS reason, r.decided_by, du.email AS decider_email, r.decided_at
            FROM leave_ledger l
            JOIN employee_profiles p ON p.id = l.employee_id
            JOIN leave_types t ON t.id = l.leave_type_id
            LEFT JOIN leave_requests r ON l.source = 'WORKFOLIO' AND r.id = l.id
            LEFT JOIN leave_history_records h ON l.source = 'IMPORT' AND h.id = l.id
            LEFT JOIN users du ON du.id = r.decided_by
            WHERE l.start_date <= ? AND l.end_date >= ?${where.map((w) => ` AND ${w}`).join("")}
            ORDER BY l.start_date, p.full_name COLLATE NOCASE, l.id LIMIT ${CALENDAR_MAX_ENTRIES}`,
      args: [monthEnd(q.month), `${q.month}-01`, ...args],
    });
    if (audited) await this.employees.auditRead(caller, audited, "EMPLOYEE_ATTENDANCE_VIEWED", { view: "leave-calendar", month: q.month });
    const admin = caller.role === "ADMIN";
    const entries = rows.map((r): LeaveCalendarEntry => ({
      id: String(r.id),
      source: r.source as "WORKFOLIO" | "IMPORT",
      employee: emp(r)!,
      startDate: String(r.start_date),
      endDate: String(r.end_date),
      portion: r.portion as LeavePortion,
      startTime: str(r.start_time),
      endTime: str(r.end_time),
      status: r.status as LeaveStatus,
      leaveType: { id: String(r.leave_type_id), name: String(r.type_name) },
      reason: admin || r.user_id === caller.id ? str(r.reason) : null,
      decidedBy: r.decided_by ? { id: String(r.decided_by), email: String(r.decider_email) } : null,
      decidedAt: str(r.decided_at),
    }));
    const days: string[] = [];
    for (let d = `${q.month}-01`; d <= monthEnd(q.month); d = addDays(d, 1)) days.push(d);
    const zone = admin || !own ? DEFAULT_TIMEZONE : String(own.timezone);
    return { month: q.month, days, today: localDate(Date.now(), zone), entries };
  }

  /** Super Admin: the leave audit trail, newest first. `leaveRequestId` also matches a correction's replacement. */
  async audit(q: { employeeId?: string; leaveRequestId?: string; action?: LeaveAuditAction; from?: string; to?: string; page: number; pageSize: number }): Promise<Paginated<LeaveAuditEvent>> {
    const where = `WHERE (?1 IS NULL OR e.employee_id = ?1) AND (?2 IS NULL OR e.leave_request_id = ?2 OR e.related_id = ?2) AND (?3 IS NULL OR e.action = ?3)
                   AND (?4 IS NULL OR e.created_at >= ?4) AND (?5 IS NULL OR e.created_at < ?5)`;
    const args = [q.employeeId ?? null, q.leaveRequestId ?? null, q.action ?? null, q.from ?? null, q.to ? addDays(q.to, 1) : null];
    const [rows, count] = await this.db.batch(
      [
        {
          sql: `SELECT e.*, u.email AS actor_email, p.full_name, p.employee_code, p.timezone FROM leave_audit_events e
                LEFT JOIN users u ON u.id = e.actor_id LEFT JOIN employee_profiles p ON p.id = e.employee_id
                ${where} ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?6 OFFSET ?7`,
          args: [...args, q.pageSize, (q.page - 1) * q.pageSize],
        },
        { sql: `SELECT count(*) AS n FROM leave_audit_events e ${where}`, args },
      ],
      "read",
    );
    const items = rows!.rows.map((r): LeaveAuditEvent => ({
      id: String(r.id),
      action: r.action as LeaveAuditAction,
      actor: r.actor_id ? { id: String(r.actor_id), email: String(r.actor_email) } : null,
      actorRole: r.actor_role as LeaveActorRole,
      employee: emp(r),
      leaveRequestId: str(r.leave_request_id),
      relatedId: str(r.related_id),
      previous: parse(r.previous),
      next: parse(r.next),
      reason: str(r.reason),
      at: String(r.created_at),
    }));
    return { items, total: Number(count!.rows[0]!.n), page: q.page, pageSize: q.pageSize };
  }
}
