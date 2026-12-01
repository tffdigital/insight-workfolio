"use client";

import { useCallback, useEffect, useState } from "react";
import type { ShiftNotificationHistoryResponse, ShiftNotificationSettings, ShiftNotificationSettingsInput, ShiftNotificationStatus, ShiftNotificationType } from "@workfolio/shared";
import { Button, ErrorState, SkeletonRows, StatusBadge, type Tone } from "@/components/kit";
import { Card, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

const SWITCHES: { key: keyof ShiftNotificationSettingsInput; label: string; hint: string }[] = [
  { key: "clockInReminder", label: "Clock-in reminder", hint: "Emailed to the employee 10 minutes before their shift starts, unless already clocked in." },
  { key: "clockOutReminder", label: "Clock-out reminder", hint: "Emailed 10 minutes before the shift ends, while the employee is clocked in." },
  { key: "missedClockOutReminder", label: "Missed clock-out reminder", hint: "Emailed 10 minutes after the shift ended if the employee is still clocked in." },
  {
    key: "adminMissedClockOut",
    label: "Flag missed clock-outs to admins at shift end",
    hint: "Needs the missed clock-out reminder on. Also raises the Missing clock-out notification 10 minutes after a shift ends (not on holidays, leave or for inactive accounts). Who is emailed, and whether at all, is set by the Missing clock-out rule below (Off by default); that rule also fires on its own from the attendance anomaly check.",
  },
];
const TYPE_TEXT: Record<ShiftNotificationType, string> = { CLOCK_IN_REMINDER: "Clock-in", CLOCK_OUT_REMINDER: "Clock-out", MISSED_CLOCK_OUT: "Missed clock-out" };
const STATUS_TONE: Record<ShiftNotificationStatus, Tone> = { PENDING: "info", PROCESSING: "info", SENT: "success", SKIPPED: "neutral", FAILED: "danger" };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Settings → Email & notifications: shift email reminders (docs/features/AUTOMATED-SHIFT-EMAIL-NOTIFICATIONS.md). */
export function ShiftRemindersCard() {
  const [settings, setSettings] = useState<ShiftNotificationSettings | null>(null);
  const [history, setHistory] = useState<ShiftNotificationHistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "error" | "success"; text: string } | null>(null);

  const load = useCallback(() => {
    Promise.all([api<ShiftNotificationSettings>("/shift-notifications/settings"), api<ShiftNotificationHistoryResponse>("/shift-notifications?pageSize=20")]).then(
      ([s, h]) => (setSettings(s), setHistory(h), setError(null)),
      (e) => setError(errorMessage(e)),
    );
  }, []);
  useEffect(load, [load]);

  async function toggle(key: keyof ShiftNotificationSettingsInput, value: boolean) {
    if (!settings) return;
    setBusy(true);
    setStatus(null);
    const { clockInReminder, clockOutReminder, missedClockOutReminder, adminMissedClockOut } = settings;
    try {
      setSettings(await api<ShiftNotificationSettings>("/shift-notifications/settings", { method: "PUT", body: { clockInReminder, clockOutReminder, missedClockOutReminder, adminMissedClockOut, [key]: value } }));
      setStatus({ tone: "success", text: "Saved." });
    } catch (err) {
      setStatus({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  if (error) return <ErrorState title="Could not load shift reminders" message={error} onRetry={load} />;
  return (
    <Card title="Shift email reminders" actions={<Button variant="ghost" onClick={load}>Refresh</Button>}>
      {!settings || !history ? (
        <SkeletonRows label="shift reminders" />
      ) : (
        <div className="flex flex-col gap-4 p-3">
          <p className="text-sm text-muted">Sent to employees with a shift, in the shift&apos;s time zone. Never on non-working days, holidays or approved full-day leave.</p>
          <ul className="flex flex-col gap-3">
            {SWITCHES.map((s) => (
              <li key={s.key}>
                <label className="flex items-start gap-3 text-sm">
                  <input type="checkbox" className="mt-1" checked={settings[s.key]} disabled={busy} onChange={(e) => void toggle(s.key, e.target.checked)} />
                  <span>
                    <span className="font-medium">{s.label}</span>
                    <span className="block text-muted">{s.hint}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {status && <Notice tone={status.tone}>{status.text}</Notice>}
          <p className="text-sm">
            Last 7 days: {history.summary.SENT} sent, {history.summary.SKIPPED} skipped, {history.summary.FAILED} failed, {history.summary.PENDING + history.summary.PROCESSING} waiting.
          </p>
          {history.items.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-muted">
                  <tr><th className="py-1 pr-3 font-medium">Employee</th><th className="py-1 pr-3 font-medium">Reminder</th><th className="py-1 pr-3 font-medium">Scheduled</th><th className="py-1 pr-3 font-medium">Status</th><th className="py-1 font-medium">Details</th></tr>
                </thead>
                <tbody>
                  {history.items.map((n) => (
                    <tr key={n.id} className="border-t border-border">
                      <td className="py-1 pr-3">{n.employee.fullName} <span className="text-muted">({n.employee.employeeCode})</span></td>
                      <td className="py-1 pr-3">{TYPE_TEXT[n.type]}</td>
                      <td className="py-1 pr-3 whitespace-nowrap">{when(n.scheduledAt)}</td>
                      <td className="py-1 pr-3"><StatusBadge tone={STATUS_TONE[n.status]}>{n.status.toLowerCase()}</StatusBadge></td>
                      <td className="py-1 text-muted">
                        {n.skipReason?.toLowerCase().replaceAll("_", " ") ?? n.lastError ?? (n.sentAt ? `sent ${when(n.sentAt)}` : "")}
                        {n.attempts > 1 && ` · ${n.attempts} attempts`}
                        {n.nextAttemptAt && n.attempts > 0 && ` · next try ${when(n.nextAttemptAt)}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
