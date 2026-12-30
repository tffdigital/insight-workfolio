// "Leave" tab: the signed-in employee's own leave requests (F10). The server decides whose requests
// these are and validates everything again; this module only checks the form early and shows results.
// Attendance is not changed by leave; a Super Admin decides every request (B10).
import {
  createLeaveSchema,
  LEAVE_POLICY,
  leaveWhen,
  type LeaveEntitlement,
  type LeaveEntitlementMeResponse,
  type LeaveRequest,
  type LeaveStatus,
  type Paginated,
} from "@workfolio/shared";
import { HttpError, type ApiClient } from "./session.ts";

export interface LeaveContext {
  client: ApiClient;
  timeZone: () => string | null;
  online: () => boolean;
}

/** H-1: always the caller's own requests, even for team heads and administrators. */
export const LEAVE_LIST_PATH = "/leave?mine=true&pageSize=50";
export const LEAVE_BALANCE_PATH = "/leave/balances/me";

/** Same rules the server applies to the form (dates, halves, times incl. the 2-hour cap, reason length); null when fine. */
export const leaveFormError = (v: Record<string, string>) =>
  !v.startDate || (v.portion === "FULL_DAY" && !v.endDate)
    ? "Choose the date(s)."
    : (createLeaveSchema.safeParse(v).error?.issues[0]?.message ?? null);

/** Label and tag colour of every status. */
export const LEAVE_STATUS_LABEL: Record<LeaveStatus, { label: string; tag: string }> = {
  PENDING: { label: "Pending", tag: "pending" },
  APPROVED: { label: "Approved", tag: "approved" },
  REJECTED: { label: "Rejected", tag: "rejected" },
  CANCELLED: { label: "Cancelled", tag: "cancelled" },
  REVOKED: { label: "Revoked", tag: "rejected" },
  SUPERSEDED: { label: "Changed by a Super Admin", tag: "superseded" },
};

export const POLICY_HINT = `Each month adds ${LEAVE_POLICY.monthlyAccrualDays} day, carried forward until 31 December. A full day uses 1 and a half day 0.5; days beyond your balance are recorded as unpaid. Short leave: at most ${LEAVE_POLICY.shortLeavesPerMonth} a month, ${LEAVE_POLICY.shortLeaveMaxMinutes / 60} hours each.`;
export const REASON_HINT = "Super Admins, administrators and your team heads can read it. Please do not include medical or other sensitive details.";

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
/** "2 days available · 1 of 2 short leaves left this month (1 unpaid day so far)". */
export function entitlementLine(e: LeaveEntitlement): string {
  return `${days(e.availableDays)} available · ${e.shortRemaining} of ${LEAVE_POLICY.shortLeavesPerMonth} short leaves left in ${e.month}${e.unpaidDays ? ` (${days(e.unpaidDays)} unpaid so far this year)` : ""}`;
}

/** The time zone hint (L-8): the profile's zone, or no guess when it is not known yet. */
export const timeZoneHint = (tz: string | null) =>
  tz ? `Dates and times are in your time zone (${tz}).` : "Dates and times are in your profile's time zone.";

/** Outcome lines under a request (decision, revoke, supersede, split, projection). */
export function outcomeLines(r: LeaveRequest, when: (iso: string) => string): string[] {
  const out: string[] = [];
  if (r.source === "ADMIN") out.push("Recorded by a Super Admin");
  if (r.source === "IMPORT") out.push("Imported from earlier records");
  if (r.decidedAt && r.status !== "CANCELLED") out.push(`${r.status === "REJECTED" ? "Rejected" : "Approved"} ${when(r.decidedAt)}${r.decisionNote ? `: ${r.decisionNote}` : ""}`);
  if (r.status === "CANCELLED") out.push("Cancelled by you");
  if (r.status === "REVOKED") out.push(`Revoked${r.revokedAt ? ` ${when(r.revokedAt)}` : ""}${r.revokeReason ? `: ${r.revokeReason}` : ""}`);
  if (r.status === "SUPERSEDED") out.push(`Changed${r.supersededAt ? ` ${when(r.supersededAt)}` : ""}${r.supersedeReason ? `: ${r.supersedeReason}` : ""}. The new version is listed separately.`);
  if (r.portion !== "SHORT") {
    if (r.allocation) out.push(`Paid ${days(r.allocation.paidDays)}, unpaid ${days(r.allocation.unpaidDays)}`);
    else if (r.projection) out.push(`If approved now: paid ${days(r.projection.paidDays)}, unpaid ${days(r.projection.unpaidDays)}`);
  }
  return out;
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => {
  const e = document.createElement(tag);
  e.textContent = text;
  if (className) e.className = className;
  return e;
};

export function initLeave(ctx: LeaveContext) {
  let generation = 0;
  const form = $<HTMLFormElement>("#leave-form");
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
  const when = (iso: string) =>
    new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: ctx.timeZone() ?? undefined }).format(new Date(iso));
  const message = (err: unknown) => (!ctx.online() || !(err instanceof HttpError) ? "Connect to the server to see or send leave requests." : err.message);
  const show = (sel: string, text: string) => {
    $(sel).hidden = !text;
    $(sel).textContent = text;
  };

  function syncFields() {
    const portion = field("portion").value;
    for (const label of form.querySelectorAll<HTMLElement>("[data-leave]")) {
      const on = label.dataset.leave === (portion === "FULL_DAY" ? "range" : portion === "SHORT" ? "times" : "");
      label.hidden = !on;
      for (const input of label.querySelectorAll("input")) input.disabled = !on;
    }
    $("#leave-start-label").textContent = portion === "FULL_DAY" ? "From" : "Date";
    $("#leave-tz").textContent = timeZoneHint(ctx.timeZone());
  }
  field("portion").addEventListener("change", syncFields);
  form.addEventListener("input", () => show("#leave-ok", ""));
  $("#leave-policy").textContent = POLICY_HINT;
  $("#leave-reason-hint").textContent = REASON_HINT;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    show("#leave-ok", "");
    const values: Record<string, string> = { portion: field("portion").value, startDate: field("startDate").value };
    values.endDate = values.portion === "FULL_DAY" ? field("endDate").value : values.startDate;
    if (values.portion === "SHORT") Object.assign(values, { startTime: field("startTime").value, endTime: field("endTime").value });
    if (field("reason").value.trim()) values.reason = field("reason").value;
    const invalid = leaveFormError(values);
    show("#leave-error", invalid ?? "");
    if (invalid) return;
    $<HTMLButtonElement>("#leave-submit").disabled = true;
    try {
      const r = await ctx.client.request<LeaveRequest>("POST", "/leave", values);
      form.reset();
      syncFields();
      show("#leave-ok", `Sent: ${leaveWhen(r)}. A Super Admin will approve or reject it; the decision appears below.`);
      await load();
    } catch (err) {
      show("#leave-error", message(err));
    } finally {
      $<HTMLButtonElement>("#leave-submit").disabled = false;
    }
  });

  /** Own entitlement line; a failure only hides it (the list and form keep working). */
  async function loadBalance(mine: number): Promise<void> {
    try {
      const res = await ctx.client.request<LeaveEntitlementMeResponse>("GET", LEAVE_BALANCE_PATH);
      if (mine === generation) show("#leave-balance", entitlementLine(res.row.entitlement));
    } catch {
      if (mine === generation) show("#leave-balance", "");
    }
  }

  async function load(): Promise<void> {
    const mine = ++generation;
    show("#leave-list-error", "");
    $("#leave-status").textContent = "Loading…";
    void loadBalance(mine);
    try {
      const page = await ctx.client.request<Paginated<LeaveRequest>>("GET", LEAVE_LIST_PATH);
      if (mine !== generation) return;
      $("#leave-status").textContent = page.items.length ? (page.total > page.items.length ? `Showing the latest ${page.items.length} of ${page.total}.` : "") : "No leave requests yet.";
      render(page.items);
    } catch (err) {
      if (mine !== generation) return;
      $("#leave-status").textContent = "";
      show("#leave-list-error", message(err));
    }
  }

  function render(items: LeaveRequest[]) {
    $("#leave-list").replaceChildren(
      ...items.map((r) => {
        const li = el("li");
        const head = el("div");
        const s = LEAVE_STATUS_LABEL[r.status] ?? { label: r.status, tag: "" };
        head.append(el("strong", leaveWhen(r)), " ", el("span", s.label, `tag status-${s.tag}`));
        li.append(head);
        if (r.reason) li.append(el("div", `“${r.reason}”`, "muted"));
        li.append(el("div", `Sent ${when(r.requestedAt)}`, "muted"));
        for (const line of outcomeLines(r, when)) li.append(el("div", line));
        if (r.status === "PENDING") {
          const btn = el("button", "Cancel request", "mini secondary");
          btn.type = "button";
          const err = el("p", "", "error");
          err.setAttribute("role", "alert");
          err.hidden = true;
          btn.addEventListener("click", async () => {
            if (!btn.dataset.confirm) {
              btn.dataset.confirm = "1"; // two steps instead of a blocking dialog
              btn.textContent = "Yes, cancel this request";
              return;
            }
            btn.disabled = true;
            try {
              await ctx.client.request<LeaveRequest>("POST", `/leave/${r.id}/cancel`);
              await load();
            } catch (e) {
              err.hidden = false;
              err.textContent = message(e);
              btn.disabled = false;
            }
          });
          li.append(btn, err);
        }
        return li;
      }),
    );
  }

  syncFields();
  return {
    show: () => (syncFields(), load()),
    hide: () => void generation++,
  };
}
