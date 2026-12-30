import { randomUUID } from "node:crypto";
import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { DatabaseClient, Row } from "@workfolio/database";
import {
  DEFAULT_TIMEZONE,
  entitledForMonth,
  LEAVE_ENTITLEMENT_RULE,
  localDate,
  monthEnd,
  monthlyBalances,
  monthlyUnits,
  monthsBetween,
  type EmployeeRef,
  type LeaveAdjustment,
  type LeaveAdjustmentInput,
  type LeaveAllocationStatus,
  type LeaveEntitlementMeResponse,
  type LeaveEntitlementRow,
  type LeaveEntitlementsResponse,
  type LeavePolicy,
  type LeavePortion,
  type LeaveStatus,
  type MonthInput,
  type MonthlyLeaveBalance,
  type Paginated,
  type Slot,
  type UpdateLeavePolicy,
} from "@workfolio/shared";
import type { AuthContext } from "../auth/auth.service.js";
import { iso, str } from "../attendance/sessions.js";
import { scopeSql } from "../common/scope.js";
import { DATABASE } from "../database/database.module.js";
import { EmployeesService } from "../employees/employees.service.js";
import { leaveAudit, LeaveWriter, type Exec } from "./leave-audit.js";

/** ids as one JSON argument: `IN (SELECT value FROM json_each(?))`. */
const IDS = "(SELECT value FROM json_each(?))";

/**
 * Holidays of the given years and each employee's workdays under the enabled schedule: their own
 * workday override (W17) if set, else the organisation's (null = schedule off, every day counts).
 */
export async function workCalendar(q: Exec, fromYear: number, toYear: number): Promise<{ holidays: Set<string>; workdays: (employeeId: string) => string | null }> {
  const h = await q.execute({ sql: "SELECT date FROM holidays WHERE date >= ? AND date <= ?", args: [`${fromYear}-01-01`, `${toYear}-12-31`] });
  const policy = (await q.execute("SELECT enabled, workdays FROM work_schedule_policies ORDER BY effective_at DESC, seq DESC LIMIT 1")).rows[0];
  // Ascending, so the Map below keeps each employee's latest override version.
  const o = await q.execute("SELECT employee_id, workdays FROM employee_tracking_overrides ORDER BY effective_at, rowid");
  const org = policy && Number(policy.enabled) === 1 ? String(policy.workdays) : null;
  const own = new Map(o.rows.map((r) => [String(r.employee_id), r.workdays === null ? null : String(r.workdays)]));
  // ponytail: the current schedule and override apply to the whole range; per-date versions if that matters.
  return { holidays: new Set(h.rows.map((r) => String(r.date))), workdays: (id) => (org === null ? null : (own.get(id) ?? org)) };
}

/** Employee facts that decide eligibility (joined = profile creation, in the employee's own zone). */
interface Fact extends EmployeeRef {
  joined: string;
  terminated: boolean;
  disabled: boolean;
}
const FACTS = `SELECT p.id, p.full_name, p.employee_code, p.timezone, p.created_at, p.employment_status, u.status
               FROM employee_profiles p JOIN users u ON u.id = p.user_id`;
const toFact = (r: Row): Fact => ({
  id: String(r.id),
  fullName: String(r.full_name),
  employeeCode: String(r.employee_code),
  timezone: String(r.timezone),
  joined: localDate(String(r.created_at), String(r.timezone)),
  terminated: r.employment_status === "TERMINATED",
  disabled: r.status !== "ACTIVE",
});
const ref = (f: EmployeeRef): EmployeeRef => ({ id: f.id, fullName: f.fullName, employeeCode: f.employeeCode, timezone: f.timezone });

const toPolicy = (r: Row): LeavePolicy => ({
  enabled: Number(r.enabled) === 1,
  effectiveMonth: str(r.effective_month),
  fullDaysPerMonth: Number(r.full_days_per_month),
  shortLeavesPerMonth: Number(r.short_leaves_per_month),
  carryForwardMaxDays: Number(r.carry_forward_max_days),
  joinerCutoffDay: Number(r.joiner_cutoff_day),
  updatedBy: r.updated_by ? { id: String(r.updated_by), email: String(r.updated_email) } : null,
  updatedAt: String(r.updated_at),
});

const toAdjustment = (r: Row): LeaveAdjustment => ({
  id: String(r.id),
  employee: { id: String(r.employee_id), fullName: String(r.full_name), employeeCode: String(r.employee_code), timezone: String(r.timezone) },
  month: String(r.month),
  fullDaysDelta: Number(r.full_days_delta),
  shortLeavesDelta: Number(r.short_leaves_delta),
  reason: String(r.reason),
  importBatchId: str(r.import_batch_id),
  createdBy: { id: String(r.created_by), email: String(r.created_email) },
  createdAt: String(r.created_at),
});

const r2 = (n: number) => Math.round(n * 100) / 100;
export const applies = (p: LeavePolicy, month: string) => p.enabled && p.effectiveMonth !== null && month >= p.effectiveMonth;
const eligible = (p: LeavePolicy, month: string, f: Fact) => !f.disabled && entitledForMonth(p, month, f.joined, f.terminated);
/** Current month of the organisation's default zone (L-3: admin views default to this, not UTC). */
export const orgMonth = (now = Date.now()) => localDate(now, DEFAULT_TIMEZONE).slice(0, 7);

/**
 * The monthly entitlement (contract sections 1 and 4): policy, allocation records, adjustments, balances and
 * the create/approve check. The calculation itself is the shared one (monthlyUnits / monthlyBalances /
 * entitlementShortfall); this only loads its inputs from leave_ledger and friends.
 */
@Injectable()
export class LeaveEntitlementService {
  constructor(
    @Inject(DATABASE) private readonly db: DatabaseClient,
    private readonly writer: LeaveWriter,
    private readonly employees: EmployeesService,
  ) {}

  async policy(q: Exec = this.db): Promise<LeavePolicy> {
    const { rows } = await q.execute("SELECT l.*, u.email AS updated_email FROM leave_policy l LEFT JOIN users u ON u.id = l.updated_by WHERE l.id = 1");
    return toPolicy(rows[0]!);
  }

  async updatePolicy(caller: AuthContext, input: UpdateLeavePolicy): Promise<LeavePolicy> {
    return this.writer.run(async (tx) => {
      const previous = await this.policy(tx);
      await tx.execute({
        sql: `UPDATE leave_policy SET enabled = ?, effective_month = ?, full_days_per_month = ?, short_leaves_per_month = ?, carry_forward_max_days = ?,
              joiner_cutoff_day = ?, updated_by = ?, updated_at = ? WHERE id = 1`,
        args: [input.enabled ? 1 : 0, input.effectiveMonth, input.fullDaysPerMonth, input.shortLeavesPerMonth, input.carryForwardMaxDays, input.joinerCutoffDay, caller.id, iso(Date.now())],
      });
      const next = await this.policy(tx);
      const strip = ({ updatedBy: _b, updatedAt: _a, ...p }: LeavePolicy) => p;
      await leaveAudit(tx, { action: "POLICY_CHANGED", actorId: caller.id, actorRole: "SUPER_ADMIN", previous: strip(previous), next: strip(next), reason: input.reason });
      return next;
    });
  }

  private async facts(q: Exec, ids?: string[]): Promise<Fact[]> {
    const { rows } = ids ? await q.execute({ sql: `${FACTS} WHERE p.id IN ${IDS}`, args: [JSON.stringify(ids)] }) : await q.execute(`${FACTS} ORDER BY p.full_name COLLATE NOCASE, p.id`);
    return rows.map(toFact);
  }

  /**
   * Creates the month's record for each eligible employee unless one exists (UNIQUE + ON CONFLICT DO NOTHING,
   * so racing runs insert once). Only rows actually inserted are audited. Returns how many were inserted.
   */
  async allocate(tx: Exec, facts: Fact[], monthOf: (f: Fact) => string, source: "SCHEDULER" | "RECONCILE" | "ON_DEMAND", actor: AuthContext | null): Promise<number> {
    const policy = await this.policy(tx);
    let inserted = 0;
    for (const f of facts) {
      const month = monthOf(f);
      if (!eligible(policy, month, f)) continue;
      const id = randomUUID();
      const r = await tx.execute({
        sql: `INSERT INTO leave_entitlements (id, employee_id, month, full_days, short_leaves, source, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (employee_id, month) DO NOTHING`,
        args: [id, f.id, month, policy.fullDaysPerMonth, policy.shortLeavesPerMonth, source, actor?.id ?? null],
      });
      if (!r.rowsAffected) continue;
      inserted++;
      await leaveAudit(tx, {
        action: "ENTITLEMENT_ALLOCATED",
        actorId: actor?.id ?? null,
        actorRole: actor ? "SUPER_ADMIN" : "SYSTEM",
        employeeId: f.id,
        relatedId: id,
        next: { month, fullDays: policy.fullDaysPerMonth, shortLeaves: policy.shortLeavesPerMonth, source },
      });
    }
    return inserted;
  }

  /** The scheduler pass: every employee's current month in their own zone. */
  async allocateCurrent(now: number): Promise<number> {
    return this.writer.run(async (tx) => this.allocate(tx, await this.facts(tx), (f) => localDate(now, f.timezone).slice(0, 7), "SCHEDULER", null));
  }

  /**
   * Balances of `month` for these employees. With carry-forward, every month from the effective month is
   * computed so the carry is complete. `excludeId`: leave not counted (the request a correction replaces).
   */
  async balances(q: Exec, employeeIds: string[], month: string, policy: LeavePolicy, excludeId: string | null = null): Promise<Map<string, MonthlyLeaveBalance>> {
    const series = await this.series(q, employeeIds, month, month, policy, { excludeId });
    return new Map([...series].map(([id, s]) => [id, s.at(-1)!]));
  }

  /**
   * Month-by-month balances from `from` (or the effective month, when carry-forward needs it) through `to`.
   * M6: a future month (after the employee's current local month) without a record uses the entitlement the
   * current policy would give (projected, not stored; shown as allocated: false). `stage` (entitlement checks):
   * "approve" counts approved usage only; "create" counts pending as used too, so it also lowers the carry.
   * `extra`: a not-yet-stored request counted as used (the one being checked).
   */
  private async series(
    q: Exec,
    employeeIds: string[],
    from: string,
    to: string,
    policy: LeavePolicy,
    o: { excludeId?: string | null; stage?: "create" | "approve"; extra?: Slot } = {},
  ): Promise<Map<string, MonthlyLeaveBalance[]>> {
    // ponytail: carry-forward recomputes every month since the effective month on each read; snapshot months if that gets slow.
    const start = policy.carryForwardMaxDays > 0 && policy.effectiveMonth && policy.effectiveMonth < from ? policy.effectiveMonth : from;
    const months = monthsBetween(start, to);
    const ids = JSON.stringify(employeeIds);
    const ent = await q.execute({ sql: `SELECT employee_id, month, full_days, short_leaves FROM leave_entitlements WHERE employee_id IN ${IDS} AND month BETWEEN ? AND ?`, args: [ids, start, to] });
    const adj = await q.execute({ sql: `SELECT employee_id, month, full_days_delta, short_leaves_delta FROM leave_adjustments WHERE employee_id IN ${IDS} AND month BETWEEN ? AND ?`, args: [ids, start, to] });
    const use = await q.execute({
      sql: `SELECT l.employee_id, l.status, l.start_date, l.end_date, l.portion, l.start_time, l.end_time FROM leave_ledger l JOIN leave_types t ON t.id = l.leave_type_id
            WHERE t.monthly_entitlement = 1 AND (l.status = 'APPROVED' OR (l.status = 'PENDING' AND l.source = 'WORKFOLIO')) AND l.employee_id IN ${IDS} AND l.start_date <= ? AND l.end_date >= ? AND l.id IS NOT ?`,
      args: [ids, monthEnd(to), `${start}-01`, o.excludeId ?? null],
    });
    const facts = new Map((await this.facts(q, employeeIds)).map((f) => [f.id, f]));
    const cal = await workCalendar(q, Number(start.slice(0, 4)), Number(to.slice(0, 4)));
    const now = Date.now();
    const out = new Map<string, MonthlyLeaveBalance[]>();
    for (const id of employeeIds) {
      const f = facts.get(id);
      const current = f ? localDate(now, f.timezone).slice(0, 7) : to;
      const projected = new Set<string>();
      const slots: { status: LeaveStatus; slot: Slot }[] = use.rows.filter((r) => r.employee_id === id).map((r) => ({ status: r.status as LeaveStatus, slot: slotOf(r) }));
      if (o.extra) slots.push({ status: "APPROVED", slot: o.extra });
      const counted = slots
        .filter((u) => o.stage !== "approve" || u.status === "APPROVED")
        .map((u) => ({ ...u, status: o.stage === "create" ? ("APPROVED" as const) : u.status }));
      const inputs: MonthInput[] = months.map((m) => {
        const e = ent.rows.find((r) => r.employee_id === id && r.month === m);
        let entitlement = e ? { fullDays: Number(e.full_days), shortLeaves: Number(e.short_leaves) } : null;
        if (!entitlement && f && m > current && applies(policy, m) && eligible(policy, m, f)) {
          entitlement = { fullDays: policy.fullDaysPerMonth, shortLeaves: policy.shortLeavesPerMonth };
          projected.add(m);
        }
        return {
          month: m,
          entitlement,
          adjustments: adj.rows.filter((r) => r.employee_id === id && r.month === m).map((r) => ({ fullDaysDelta: Number(r.full_days_delta), shortLeavesDelta: Number(r.short_leaves_delta) })),
          usage: counted
            .map((u) => ({ status: u.status, portion: u.slot.portion, ...monthlyUnits(u.slot, m, cal.holidays, cal.workdays(id)) }))
            .filter((u) => u.days || u.shorts),
        };
      });
      out.set(id, monthlyBalances(inputs, policy.carryForwardMaxDays).map((b) => (projected.has(b.month) ? { ...b, allocated: false } : b)).filter((b) => b.month >= from));
    }
    return out;
  }

  /**
   * 409 unless `slot` fits the monthly entitlement (only months the policy applies to, types that draw on it).
   * Records are created on demand only up to the employee's current local month (M6; later months are projected).
   * M2: with carry-forward, using days in one month lowers the carry into later months, so every month from the
   * slot's first through the last month with entitlement usage is re-checked; a month may not go (further)
   * negative. "create" counts pending usage, "approve" approved usage only.
   */
  async assertFits(tx: Exec, employeeId: string, slot: Slot, leaveTypeId: string, stage: "create" | "approve", excludeId: string | null = null): Promise<void> {
    const type = (await tx.execute({ sql: "SELECT monthly_entitlement FROM leave_types WHERE id = ?", args: [leaveTypeId] })).rows[0];
    if (!type || Number(type.monthly_entitlement) !== 1) return;
    const policy = await this.policy(tx);
    const months = monthsBetween(slot.startDate.slice(0, 7), slot.endDate.slice(0, 7)).filter((m) => applies(policy, m));
    if (!months.length) return;
    const facts = await this.facts(tx, [employeeId]);
    const current = localDate(Date.now(), facts[0]!.timezone).slice(0, 7);
    for (const m of months) if (m <= current) await this.allocate(tx, facts, () => m, "ON_DEMAND", null);
    let last = months.at(-1)!;
    if (policy.carryForwardMaxDays > 0) {
      const { rows } = await tx.execute({
        sql: `SELECT max(l.end_date) AS last FROM leave_ledger l JOIN leave_types t ON t.id = l.leave_type_id
              WHERE t.monthly_entitlement = 1 AND l.employee_id = ? AND (l.status = 'APPROVED' OR (l.status = 'PENDING' AND l.source = 'WORKFOLIO'))`,
        args: [employeeId],
      });
      const used = rows[0]?.last ? String(rows[0].last).slice(0, 7) : null;
      if (used && used > last) last = used;
    }
    const before = (await this.series(tx, [employeeId], months[0]!, last, policy, { excludeId, stage })).get(employeeId)!;
    const after = (await this.series(tx, [employeeId], months[0]!, last, policy, { excludeId, stage, extra: slot })).get(employeeId)!;
    const pending = stage === "create" ? " (pending requests included)" : "";
    after.forEach((a, i) => {
      const b = before[i]!;
      if (!applies(policy, a.month)) return;
      if (a.remainingDays < 0 && a.remainingDays < b.remainingDays) {
        const need = r2(a.usedDays - b.usedDays);
        throw new ConflictException(
          need > 0
            ? `Not enough leave for ${a.month}: ${r2(Math.max(0, a.availableDays - b.usedDays))} of ${a.availableDays} days remain${pending} and this request uses ${need}`
            : `Not enough leave for ${a.month}: this request lowers the days carried into ${a.month}, which are already ${stage === "create" ? "used or requested" : "used"}`,
        );
      }
      if (a.shortRemaining < 0 && a.shortRemaining < b.shortRemaining) {
        throw new ConflictException(`No short leave left for ${a.month}: ${Math.max(0, b.shortRemaining)} of ${a.shortAllowance} remain${pending}`);
      }
    });
  }

  /** The caller's own month (profile from the session). Allocates the month on demand up to the current one. */
  async me(caller: AuthContext, month?: string): Promise<LeaveEntitlementMeResponse> {
    const e = await this.employees.attendanceTarget(caller);
    const m = month ?? localDate(Date.now(), e.timezone).slice(0, 7);
    let policy = await this.policy();
    if (applies(policy, m) && m <= localDate(Date.now(), e.timezone).slice(0, 7)) {
      await this.writer.run(async (tx) => this.allocate(tx, await this.facts(tx, [e.id]), () => m, "ON_DEMAND", null));
      policy = await this.policy();
    }
    const [row] = await this.rows([e.id], m, policy);
    const { enabled, effectiveMonth, fullDaysPerMonth, shortLeavesPerMonth, carryForwardMaxDays } = policy;
    return { month: m, policy: { enabled, effectiveMonth, fullDaysPerMonth, shortLeavesPerMonth, carryForwardMaxDays }, row: row!, rule: LEAVE_ENTITLEMENT_RULE };
  }

  /** Admins: every employee; team heads: their teams (read only, nothing is allocated here). */
  async list(caller: AuthContext, q: { month?: string; q?: string; teamId?: string; page: number; pageSize: number }): Promise<LeaveEntitlementsResponse> {
    const month = q.month ?? orgMonth();
    const page = await this.employees.list({ q: q.q, teamId: q.teamId, page: q.page, pageSize: q.pageSize }, caller, "leave:read-all");
    return { ...page, items: await this.rows(page.items.map((e) => e.id), month, await this.policy()), month, rule: LEAVE_ENTITLEMENT_RULE };
  }

  private async rows(ids: string[], month: string, policy: LeavePolicy): Promise<LeaveEntitlementRow[]> {
    if (!ids.length) return [];
    const [facts, balances] = [await this.facts(this.db, ids), await this.balances(this.db, ids, month, policy)];
    return ids.map((id) => {
      const f = facts.find((x) => x.id === id)!;
      return { employee: ref(f), eligible: eligible(policy, month, f), balance: balances.get(id)! };
    });
  }

  // ---- Allocation status and reconcile (Super Admin) ----

  async allocationStatus(month = orgMonth(), q: Exec = this.db): Promise<LeaveAllocationStatus> {
    const policy = await this.policy(q);
    const facts = (await this.facts(q)).filter((f) => eligible(policy, month, f));
    const { rows } = await q.execute({ sql: "SELECT employee_id, created_at FROM leave_entitlements WHERE month = ?", args: [month] });
    const have = new Set(rows.map((r) => String(r.employee_id)));
    return {
      month,
      policyEnabled: policy.enabled,
      eligible: facts.length,
      allocated: rows.length,
      missing: facts.filter((f) => !have.has(f.id)).map(ref),
      lastAllocatedAt: rows.reduce<string | null>((a, r) => (a && a > String(r.created_at) ? a : String(r.created_at)), null),
    };
  }

  /** Reconcile: allocates `month` for every eligible employee without a record (idempotent). */
  async runAllocation(caller: AuthContext, month: string): Promise<LeaveAllocationStatus> {
    return this.writer.run(async (tx) => {
      await this.allocate(tx, await this.facts(tx), () => month, "RECONCILE", caller);
      return this.allocationStatus(month, tx);
    });
  }

  // ---- Adjustments ----

  async adjustments(caller: AuthContext, q: { employeeId?: string; month?: string; page: number; pageSize: number }): Promise<Paginated<LeaveAdjustment>> {
    if (q.employeeId) await this.employees.attendanceTarget(caller, q.employeeId, "leave:read-all"); // 404 outside the caller's scope
    const scope = scopeSql(caller, "leave:read-all", "a.employee_id");
    const where = `WHERE (?1 IS NULL OR a.employee_id = ?1) AND (?2 IS NULL OR a.month = ?2)${scope.sql.replace("?", "?5")}`;
    const from = `FROM leave_adjustments a JOIN employee_profiles p ON p.id = a.employee_id JOIN users u ON u.id = a.created_by ${where}`;
    const [rows, count] = await this.db.batch(
      [
        { sql: `SELECT a.*, p.full_name, p.employee_code, p.timezone, u.email AS created_email ${from} ORDER BY a.created_at DESC, a.id LIMIT ?3 OFFSET ?4`, args: [q.employeeId ?? null, q.month ?? null, q.pageSize, (q.page - 1) * q.pageSize, ...scope.args] },
        { sql: `SELECT count(*) AS n ${from}`, args: [q.employeeId ?? null, q.month ?? null, null, null, ...scope.args] },
      ],
      "read",
    );
    return { items: rows!.rows.map(toAdjustment), total: Number(count!.rows[0]!.n), page: q.page, pageSize: q.pageSize };
  }

  async adjust(caller: AuthContext, input: LeaveAdjustmentInput): Promise<LeaveAdjustment> {
    const id = randomUUID();
    await this.writer.run(async (tx) => {
      if (!(await tx.execute({ sql: "SELECT 1 FROM employee_profiles WHERE id = ?", args: [input.employeeId] })).rows.length) throw new NotFoundException("Employee not found");
      await tx.execute({
        sql: "INSERT INTO leave_adjustments (id, employee_id, month, full_days_delta, short_leaves_delta, reason, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
        args: [id, input.employeeId, input.month, input.fullDaysDelta, input.shortLeavesDelta, input.reason, caller.id],
      });
      await leaveAudit(tx, {
        action: "BALANCE_ADJUSTED",
        actorId: caller.id,
        actorRole: "SUPER_ADMIN",
        employeeId: input.employeeId,
        relatedId: id,
        next: { month: input.month, fullDaysDelta: input.fullDaysDelta, shortLeavesDelta: input.shortLeavesDelta },
        reason: input.reason,
      });
    });
    const { rows } = await this.db.execute({
      sql: "SELECT a.*, p.full_name, p.employee_code, p.timezone, u.email AS created_email FROM leave_adjustments a JOIN employee_profiles p ON p.id = a.employee_id JOIN users u ON u.id = a.created_by WHERE a.id = ?",
      args: [id],
    });
    return toAdjustment(rows[0]!);
  }
}

export const slotOf = (r: Row): Slot => ({
  startDate: String(r.start_date),
  endDate: String(r.end_date),
  portion: r.portion as LeavePortion,
  startTime: str(r.start_time),
  endTime: str(r.end_time),
});
