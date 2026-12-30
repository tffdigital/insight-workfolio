import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { DatabaseClient, InStatement, Row } from "@workfolio/database";
import {
  addDays,
  autoClockOutPlan,
  emailSchema,
  leaveAdjustedDay,
  leaveCover,
  localDate,
  occurrenceOn,
  reminderPlan,
  shiftOccurrence,
  shiftReminderKey,
  type LeaveCover,
  type ShiftNotificationSkipReason,
  type ShiftNotificationType,
  type ShiftOccurrence,
  type ShiftReminderPlan,
} from "@workfolio/shared";
import { iso } from "../attendance/sessions.js";
import type { Env } from "../config/env.js";
import { DATABASE } from "../database/database.module.js";
import { EmailService } from "../notifications/email.service.js";
import { NotificationRulesService } from "../notifications/notification-rules.service.js";
import { NOTIFICATION_MAX_ATTEMPTS, NOTIFICATION_RETRY, sanitize } from "../notifications/notifications.service.js";
import { APPROVED_LEAVE_SQL, slotOf } from "../schedule/schedule.service.js";
import { renderShiftReminder, type ShiftReminderEmailInput } from "../notifications/templates.js";
import { MailError } from "../reports/mail.js";
import { shiftOf } from "./auto-clock-out.service.js";

const TICK_MS = 60_000;
/** A row left PROCESSING this long was interrupted mid-send (crash/restart). */
const STALE_MS = 10 * 60_000;
const BATCH = 50;
/** ponytail: fixed retention, like the notification log; make it a setting if a policy asks for another period. */
const RETENTION_MS = 365 * 86_400_000;
const LOOKBACK_MS = 36 * 3_600_000;
/** ponytail: fixed; a clock-in this long before the shift start counts as clocked in for it. */
const CLOCK_IN_EARLY_MS = 2 * 3_600_000;

const SETTING: Record<ShiftNotificationType, string> = {
  CLOCK_IN_REMINDER: "clock_in_reminder",
  CLOCK_OUT_REMINDER: "clock_out_reminder",
  MISSED_CLOCK_OUT: "missed_clock_out_reminder",
};

const SHIFT_COLUMNS = "sh.employee_id, sh.start_time, sh.end_time, sh.timezone, sh.grace_minutes, sh.auto_clock_out, sh.workdays, sh.updated_at";

/**
 * The occurrence as one reminder type sees it after approved leave (null = full-day leave: no reminder), by the
 * same rule as attendance (leaveAdjustedDay on the shift's own window, mid-point = half the shift):
 * - CLOCK_IN_REMINDER: first-half leave moves the start to mid-shift; a short leave covering the start moves it
 *   to the short leave's end (no grace: a short leave must start at or before the shift start to cover it).
 * - CLOCK_OUT_REMINDER: second-half leave moves the end to mid-shift.
 * - MISSED_CLOCK_OUT stays at the scheduled shift end (it follows automatic clock-out, which leave does not change).
 * Short-leave times are wall-clock times in the employee's profile zone.
 */
export function leaveShapedOccurrence(type: ShiftNotificationType, o: ShiftOccurrence, cover: readonly LeaveCover[], timeZone: string): ShiftOccurrence | null {
  if (!cover.length) return o;
  const [start, end] = [Date.parse(o.startAt), Date.parse(o.endAt)];
  const w = leaveAdjustedDay({ startMs: start, midMs: start + (end - start) / 2, endMs: end }, cover, o.date, timeZone, 0);
  if (!w) return null;
  if (type === "CLOCK_IN_REMINDER") return { ...o, startAt: iso(w.startMs) };
  if (type === "CLOCK_OUT_REMINDER") return { ...o, endAt: iso(w.endMs) };
  return o;
}

type Check =
  | { skip: ShiftNotificationSkipReason }
  | { skip: null; input: Omit<ShiftReminderEmailInput, "sender">; openClockInAt: string | null; adminMissedClockOut: boolean };

/**
 * Automated shift email reminders (docs/features/AUTOMATED-SHIFT-EMAIL-NOTIFICATIONS.md). Lifecycle of a row in
 * shift_notifications: `plan` queues PENDING once a reminder is due (dueShiftReminders) -> `process` claims it
 * (PROCESSING) -> re-checks everything against fresh state (`revalidate`) -> SENT, SKIPPED (with the reason) or
 * FAILED; a transient mail error goes back to PENDING with backoff (NOTIFICATION_RETRY).
 *
 * Dedupe: the idempotency key (type, employee, anchor instant) is UNIQUE, so repeated scans, restarts or several
 * API instances queue a reminder once; the claim UPDATE (`WHERE status = 'PENDING'`, rowsAffected = 1) lets one
 * worker send it. At-most-once: a row found PROCESSING after STALE_MS (the API died mid-send) is marked FAILED,
 * never re-sent, because the email may already have gone out. A missed reminder beats a duplicate one.
 * Restart recovery: rows live in the database, and a catch-up tick runs at start; reminders whose window has
 * passed are not queued (plan) or are SKIPPED as EXPIRED (process), so an outage never floods inboxes.
 */
@Injectable()
export class ShiftRemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ShiftRemindersService.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private ticks = 0;

  constructor(
    @Inject(DATABASE) private readonly db: DatabaseClient,
    private readonly email: EmailService,
    private readonly rules: NotificationRulesService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit() {
    if (this.config.get("NODE_ENV", { infer: true }) === "test") return;
    const run = () => void this.tick();
    setImmediate(run); // catch-up after a restart
    this.timer = setInterval(run, TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** One pass: queue what is due, then send it. Never throws (each step's error is logged). */
  async tick(now = Date.now()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const step = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (err) {
        this.logger.error({ err: (err as Error).message }, `Shift reminder ${name} failed`);
      }
    };
    try {
      await step("planning", () => this.plan(now));
      await step("processing", () => this.process(now));
      if (this.ticks++ % 60 === 0) await step("retention", () => this.db.execute({ sql: "DELETE FROM shift_notifications WHERE created_at < ?", args: [iso(now - RETENTION_MS)] }));
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Queues a PENDING row for every reminder due now (enabled types, active employees with a shift). Returns how many
   * rows were queued. A key already present is left alone, except one SKIPPED only because the shift had changed or
   * been removed: the same occurrence is valid again (shift changed and changed back), so it is re-armed. Such a row
   * was never sent (the skip happens before any send), and `attempts` is kept, so the send cap still holds.
   */
  async plan(now = Date.now()): Promise<number> {
    const settings = (await this.db.execute("SELECT * FROM shift_notification_settings WHERE id = 1")).rows[0];
    const types = (Object.keys(SETTING) as ShiftNotificationType[]).filter((t) => settings && Number(settings[SETTING[t]]) === 1);
    if (!types.length) return 0;
    const today = new Date(now).toISOString().slice(0, 10);
    const [shifts, leave] = await this.db.batch(
      [
        `SELECT ${SHIFT_COLUMNS}, p.timezone AS profile_timezone FROM employee_shifts sh JOIN employee_profiles p ON p.id = sh.employee_id JOIN users u ON u.id = p.user_id
         WHERE u.status = 'ACTIVE' AND p.employment_status = 'ACTIVE'`,
        // Occurrences planned below start on local dates within a day of today in any zone.
        { sql: `${APPROVED_LEAVE_SQL} AND start_date <= ? AND end_date >= ?`, args: [addDays(today, 2), addDays(today, -2)] },
      ],
      "read",
    );
    const leaveOf = new Map<string, ReturnType<typeof slotOf>[]>();
    for (const l of leave!.rows) leaveOf.set(String(l.employee_id), [...(leaveOf.get(String(l.employee_id)) ?? []), slotOf(l)]);
    const at = iso(now);
    const statements: InStatement[] = [];
    for (const r of shifts!.rows) {
      const shift = shiftOf(r);
      const employeeId = String(r.employee_id);
      // As dueShiftReminders, with each occurrence shaped by approved leave (moved anchor = a new idempotency key).
      const due: ShiftReminderPlan[] = [];
      for (const d of [-1, 0, 1]) {
        const o = occurrenceOn(shift, addDays(localDate(now, shift.timezone), d));
        if (!o.workday) continue;
        const cover = leaveCover(leaveOf.get(employeeId) ?? [], o.date);
        for (const type of types) {
          const shaped = leaveShapedOccurrence(type, o, cover, String(r.profile_timezone));
          // Full-day leave still queues at the plain time, so the row records SKIPPED / ON_LEAVE (revalidate).
          const p = reminderPlan(type, shaped ?? o);
          if (Date.parse(p.scheduledAt) <= now && now < Date.parse(p.expiresAt)) due.push(p);
        }
      }
      for (const p of due) {
        statements.push({
          sql: `INSERT INTO shift_notifications (id, idempotency_key, employee_id, type, occurrence_date, shift_start_at, shift_end_at, shift_timezone,
                  scheduled_at, expires_at, next_attempt_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (idempotency_key) DO UPDATE SET status = 'PENDING', skip_reason = NULL, occurrence_date = excluded.occurrence_date,
                  shift_start_at = excluded.shift_start_at, shift_end_at = excluded.shift_end_at, shift_timezone = excluded.shift_timezone,
                  next_attempt_at = excluded.created_at, updated_at = excluded.created_at
                WHERE shift_notifications.status = 'SKIPPED' AND shift_notifications.skip_reason IN ('SHIFT_CHANGED', 'NO_SHIFT')`,
          args: [randomUUID(), shiftReminderKey(employeeId, p), employeeId, p.type, p.occurrence.date, p.occurrence.startAt, p.occurrence.endAt, shift.timezone, p.scheduledAt, p.expiresAt, p.scheduledAt, at, at],
        });
      }
    }
    if (!statements.length) return 0;
    return (await this.db.batch(statements, "write")).reduce((n, r) => n + r.rowsAffected, 0);
  }

  /** Sends (or skips) what is due. Each row is claimed, checked, sent and recorded on its own. */
  async process(now = Date.now()): Promise<void> {
    const at = iso(now);
    // At-most-once: an interrupted send may have reached the provider, so it is not retried.
    await this.db.execute({
      sql: "UPDATE shift_notifications SET status = 'FAILED', last_error = 'Interrupted while sending; not retried to avoid a duplicate email', updated_at = ? WHERE status = 'PROCESSING' AND updated_at < ?",
      args: [at, iso(now - STALE_MS)],
    });
    const { rows } = await this.db.execute({
      sql: `SELECT * FROM shift_notifications WHERE status = 'PENDING' AND next_attempt_at <= ? ORDER BY scheduled_at, id LIMIT ${BATCH}`,
      args: [at],
    });
    for (const row of rows) {
      const id = String(row.id);
      const claimed = await this.db.execute({ sql: "UPDATE shift_notifications SET status = 'PROCESSING', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'PENDING'", args: [iso(Math.max(now, Date.now())), id] });
      if (claimed.rowsAffected !== 1) continue; // another worker has it
      const attempts = Number(row.attempts) + 1;
      const ids = { notificationId: id, employeeId: String(row.employee_id), type: String(row.type) };
      let check: Check | undefined;
      let messageId: string | undefined;
      try {
        check = await this.revalidate(row, now);
        if (check.skip) {
          // attempts counts send attempts only: a skip gives the claim back. A reminder that ran out of time while
          // retrying a send error is FAILED (reason EXPIRED, last_error kept), not "skipped": it never went out.
          const failed = check.skip === "EXPIRED" && row.last_error != null;
          await this.db.execute({ sql: "UPDATE shift_notifications SET status = ?, skip_reason = ?, attempts = attempts - 1, updated_at = ? WHERE id = ?", args: [failed ? "FAILED" : "SKIPPED", check.skip, iso(Date.now()), id] });
          this.logger.log({ ...ids, skipReason: check.skip, failed }, "Shift reminder not sent");
          continue;
        }
        const sender = this.email.sender;
        if (!sender) throw new MailError("No email provider is configured", true);
        ({ messageId } = await this.email.send(renderShiftReminder({ ...check.input, sender })));
      } catch (err) {
        // Mail errors say whether they are permanent; anything else (e.g. a busy database before the send) is retried
        // within the same bounded attempts.
        const permanent = err instanceof MailError && err.permanent;
        const reason = sanitize(err instanceof MailError ? err.message : "Unexpected error while sending").slice(0, 300);
        const delay = NOTIFICATION_RETRY.backoffMs[attempts - 1];
        const retry = !permanent && attempts < NOTIFICATION_MAX_ATTEMPTS && delay !== undefined;
        // A retry past expires_at is still queued: revalidation then records it SKIPPED/EXPIRED with this error.
        await this.db
          .execute({ sql: "UPDATE shift_notifications SET status = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?", args: [retry ? "PENDING" : "FAILED", reason, iso(now + (retry ? delay : 0)), iso(Date.now()), id] })
          .catch((e: Error) => this.logger.error({ ...ids, err: e.message }, "Recording the shift reminder failure failed"));
        this.logger.warn({ ...ids, attempts, retry }, "Shift reminder email not sent");
      }
      if (messageId !== undefined) {
        // Outside the catch: an email the provider accepted is never recorded as failed or retried. If this write
        // fails the row stays PROCESSING and the stale sweep closes it without re-sending (at-most-once).
        const done = iso(Date.now());
        await this.db
          .execute({ sql: "UPDATE shift_notifications SET status = 'SENT', sent_at = ?, provider_message_id = ?, last_error = NULL, updated_at = ? WHERE id = ?", args: [done, messageId.slice(0, 200), done, id] })
          .then(() => this.logger.log(ids, "Shift reminder sent"))
          .catch((e: Error) => this.logger.error({ ...ids, err: e.message }, "Shift reminder sent but not recorded"));
      }
      // Admin/HR: the employee is still clocked in after the shift (sent or not). Reuses the MISSING_CLOCK_OUT rule
      // (its recipients, its per-employee-and-date dedupe); nothing is recorded without such a rule.
      if (row.type === "MISSED_CLOCK_OUT" && check && !check.skip && check.adminMissedClockOut && check.openClockInAt) {
        await this.rules
          .recordMissingClockOut({ employeeId: ids.employeeId, clockInAt: check.openClockInAt }, now)
          .catch((e: Error) => this.logger.error({ ...ids, err: e.message }, "Admin missed clock-out notification failed"));
      }
    }
  }

  /** Fresh state at send time: a skip reason, or the email to send. Checks run in a fixed order (first match wins). */
  async revalidate(row: Row, now = Date.now()): Promise<Check> {
    const type = row.type as ShiftNotificationType;
    const employeeId = String(row.employee_id);
    const date = String(row.occurrence_date);
    if (now >= Date.parse(String(row.expires_at))) return { skip: "EXPIRED" };
    const r = (
      await this.db.execute({
        sql: `SELECT ${SHIFT_COLUMNS}, u.status AS user_status, u.email, p.employment_status, p.full_name,
                p.timezone AS profile_timezone, st.clock_in_reminder, st.clock_out_reminder, st.missed_clock_out_reminder, st.admin_missed_clock_out,
                EXISTS (SELECT 1 FROM holidays WHERE date = ?2) AS holiday
              FROM employee_profiles p JOIN users u ON u.id = p.user_id LEFT JOIN employee_shifts sh ON sh.employee_id = p.id
                LEFT JOIN shift_notification_settings st ON st.id = 1
              WHERE p.id = ?1`,
        args: [employeeId, date],
      })
    ).rows[0];
    if (!r) return { skip: "EMPLOYEE_INACTIVE" }; // unreachable (profiles are never deleted); kept total
    if (Number(r[SETTING[type]]) !== 1) return { skip: "DISABLED" }; // also when the settings row is missing (NULL)
    if (r.employee_id === null) return { skip: "NO_SHIFT" };
    const shift = shiftOf(r);
    const occ = occurrenceOn(shift, date);
    const leave = (await this.db.execute({ sql: `${APPROVED_LEAVE_SQL} AND employee_id = ?1 AND start_date <= ?2 AND end_date >= ?2`, args: [employeeId, date] })).rows;
    const shaped = leaveShapedOccurrence(type, occ, leaveCover(leave.map(slotOf), date), String(r.profile_timezone));
    const anchor = String(type === "CLOCK_IN_REMINDER" ? row.shift_start_at : row.shift_end_at);
    const moved = shaped && reminderPlan(type, shaped).anchorAt;
    if (!occ.workday || (anchor !== reminderPlan(type, occ).anchorAt && anchor !== moved)) return { skip: "SHIFT_CHANGED" };
    // Queued at the plain shift time before half-day/short leave moved it: the moved reminder replaces this one.
    if (moved && anchor !== moved) return { skip: "ON_LEAVE" };
    if (r.user_status !== "ACTIVE" || r.employment_status !== "ACTIVE") return { skip: "EMPLOYEE_INACTIVE" };
    const rawEmail = String(r.email);
    const email = emailSchema.safeParse(rawEmail);
    if (!email.success || /[\s,;<>]/.test(rawEmail)) return { skip: "INVALID_EMAIL" };
    if (Number(r.holiday)) return { skip: "HOLIDAY" };
    if (!shaped) return { skip: "ON_LEAVE" }; // full-day leave (or both halves)

    // Attendance, with the existing attribution rule: a session belongs to the occurrence its clock-in falls in.
    const sessions = (
      await this.db.execute({
        sql: `SELECT s.clock_in_at, s.status,
                (SELECT max(max(b.started_at, coalesce(b.ended_at, b.started_at))) FROM break_sessions b WHERE b.attendance_session_id = s.id) AS last_break
              FROM attendance_sessions s WHERE s.employee_id = ? AND (s.clock_in_at >= ? OR s.status = 'OPEN')`,
        args: [employeeId, iso(Date.parse(String(row.shift_start_at)) - LOOKBACK_MS)],
      })
    ).rows;
    const mine = sessions.filter((s) => shiftOccurrence(shift, Date.parse(String(s.clock_in_at))).date === date);
    const open = sessions.find((s) => s.status === "OPEN");
    let openClockInAt: string | null = null;
    let autoAt: string | null = null;
    if (type === "CLOCK_IN_REMINDER") {
      // Not occurrence attribution here: a short overtime session after yesterday's end attributes to today's
      // occurrence. Only an open session, or a clock-in from 2 h before the start on, means "already clocked in".
      const from = iso(Date.parse(String(row.shift_start_at)) - CLOCK_IN_EARLY_MS); // the leave-moved start, if any
      if (open || sessions.some((s) => String(s.clock_in_at) >= from)) return { skip: "ALREADY_CLOCKED_IN" };
    } else {
      const openMine = mine.find((s) => s.status === "OPEN");
      if (!openMine) return { skip: mine.length ? "ALREADY_CLOCKED_OUT" : "NOT_CLOCKED_IN" };
      openClockInAt = String(openMine.clock_in_at);
      // The same automatic clock-out time AutoClockOutService uses (latest break boundary included). Once it has
      // passed, the session is being closed at that time (the worker may just not have run yet): not "still in".
      const lastBreak = openMine.last_break == null ? null : String(openMine.last_break);
      autoAt = autoClockOutPlan(shift, { clockInAt: openClockInAt, lastChangeAt: lastBreak && lastBreak > openClockInAt ? lastBreak : openClockInAt })?.clockOutAt ?? null;
      if (autoAt && Date.parse(autoAt) <= now) return { skip: "ALREADY_CLOCKED_OUT" };
    }
    return {
      skip: null,
      openClockInAt,
      adminMissedClockOut: Number(r.admin_missed_clock_out) === 1,
      input: {
        type,
        to: email.data,
        employeeName: String(r.full_name),
        occurrenceDate: date,
        // The current shift, not the queued copy: only the anchor must match, the other end may have changed.
        // A leave-moved start (clock-in reminder) or end (clock-out reminder) is what the email shows.
        shiftStartAt: shaped.startAt,
        shiftEndAt: shaped.endAt,
        timezone: shift.timezone,
        autoClockOutAt: autoAt,
        dashboardUrl: this.config.get("DASHBOARD_URL", { infer: true }),
      },
    };
  }
}
