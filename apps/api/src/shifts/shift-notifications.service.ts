import { Inject, Injectable } from "@nestjs/common";
import type { DatabaseClient, Row } from "@workfolio/database";
import {
  SHIFT_NOTIFICATION_STATUSES,
  type ShiftNotificationHistoryQuery,
  type ShiftNotificationHistoryResponse,
  type ShiftNotificationRecord,
  type ShiftNotificationSettings,
  type ShiftNotificationSettingsInput,
  type ShiftNotificationSkipReason,
  type ShiftNotificationStatus,
  type ShiftNotificationType,
} from "@workfolio/shared";
import { accountAudit } from "../audit/account-audit.js";
import type { AuthContext } from "../auth/auth.service.js";
import { str } from "../attendance/sessions.js";
import { DATABASE } from "../database/database.module.js";

const SETTINGS = `SELECT s.*, u.email AS updated_by_email FROM shift_notification_settings s LEFT JOIN users u ON u.id = s.updated_by WHERE s.id = 1`;

const toSettings = (r: Row): ShiftNotificationSettings => ({
  clockInReminder: Number(r.clock_in_reminder) === 1,
  clockOutReminder: Number(r.clock_out_reminder) === 1,
  missedClockOutReminder: Number(r.missed_clock_out_reminder) === 1,
  adminMissedClockOut: Number(r.admin_missed_clock_out) === 1,
  updatedAt: String(r.updated_at),
  updatedBy: r.updated_by == null ? null : { id: String(r.updated_by), email: String(r.updated_by_email) },
});

const toRecord = (r: Row): ShiftNotificationRecord => ({
  id: String(r.id),
  employee: { id: String(r.employee_id), fullName: String(r.full_name), employeeCode: String(r.employee_code), timezone: String(r.timezone) },
  type: r.type as ShiftNotificationType,
  occurrenceDate: String(r.occurrence_date),
  shiftStartAt: String(r.shift_start_at),
  shiftEndAt: String(r.shift_end_at),
  shiftTimezone: String(r.shift_timezone),
  scheduledAt: String(r.scheduled_at),
  status: r.status as ShiftNotificationStatus,
  skipReason: str(r.skip_reason) as ShiftNotificationSkipReason | null,
  attempts: Number(r.attempts),
  nextAttemptAt: r.status === "PENDING" ? String(r.next_attempt_at) : null,
  sentAt: str(r.sent_at),
  lastError: str(r.last_error),
  updatedAt: String(r.updated_at),
});

/** Admin settings and history of the shift email reminders (the sending is ShiftRemindersService). */
@Injectable()
export class ShiftNotificationsService {
  constructor(@Inject(DATABASE) private readonly db: DatabaseClient) {}

  async settings(): Promise<ShiftNotificationSettings> {
    const row = (await this.db.execute(SETTINGS)).rows[0];
    // The row is created by 0037 and a trigger refuses its deletion; without it the engine sends nothing, so say "off".
    return row ? toSettings(row) : { clockInReminder: false, clockOutReminder: false, missedClockOutReminder: false, adminMissedClockOut: false, updatedAt: new Date(0).toISOString(), updatedBy: null };
  }

  async updateSettings(admin: AuthContext, input: ShiftNotificationSettingsInput): Promise<ShiftNotificationSettings> {
    const flags = [input.clockInReminder, input.clockOutReminder, input.missedClockOutReminder, input.adminMissedClockOut].map((b) => (b ? 1 : 0));
    await this.db.batch(
      [
        {
          sql: `INSERT INTO shift_notification_settings (id, clock_in_reminder, clock_out_reminder, missed_clock_out_reminder, admin_missed_clock_out, updated_by)
                VALUES (1, ?1, ?2, ?3, ?4, ?5)
                ON CONFLICT (id) DO UPDATE SET clock_in_reminder = ?1, clock_out_reminder = ?2, missed_clock_out_reminder = ?3, admin_missed_clock_out = ?4,
                  updated_by = ?5, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
          args: [...flags, admin.id],
        },
        accountAudit({ actorUserId: admin.id, action: "SHIFT_NOTIFICATION_SETTINGS_UPDATED", resourceType: "ACCOUNT", resourceId: admin.id, metadata: { ...input } }),
      ],
      "write",
    );
    return this.settings();
  }

  async history(q: ShiftNotificationHistoryQuery): Promise<ShiftNotificationHistoryResponse> {
    const where = ["(?1 IS NULL OR n.status = ?1)", "(?2 IS NULL OR n.type = ?2)", "(?3 IS NULL OR n.employee_id = ?3)"].join(" AND ");
    const filters = [q.status ?? null, q.type ?? null, q.employeeId ?? null];
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const [page, total, summary] = await this.db.batch(
      [
        {
          sql: `SELECT n.*, p.full_name, p.employee_code, p.timezone FROM shift_notifications n JOIN employee_profiles p ON p.id = n.employee_id
                WHERE ${where} ORDER BY n.scheduled_at DESC, n.id LIMIT ?4 OFFSET ?5`,
          args: [...filters, q.pageSize, (q.page - 1) * q.pageSize],
        },
        { sql: `SELECT count(*) AS n FROM shift_notifications n WHERE ${where}`, args: filters },
        { sql: "SELECT status, count(*) AS n FROM shift_notifications WHERE scheduled_at >= ? GROUP BY status", args: [since] },
      ],
      "read",
    );
    const counts = Object.fromEntries(SHIFT_NOTIFICATION_STATUSES.map((s) => [s, 0])) as Record<ShiftNotificationStatus, number>;
    for (const r of summary!.rows) counts[r.status as ShiftNotificationStatus] = Number(r.n);
    return { items: page!.rows.map(toRecord), total: Number(total!.rows[0]!.n), page: q.page, pageSize: q.pageSize, summary: counts };
  }
}
