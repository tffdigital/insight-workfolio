// "Leave" tab: the signed-in employee's own leave requests (F10) and, when the organisation turned it on,
// their monthly entitlement. The server decides whose requests these are and validates everything again;
// this module only checks the form early and shows results. Attendance is not changed here.
import {
  createLeaveSchema,
  LEAVE_STATUS_LABEL,
  leaveWhen,
  type LeaveClosure,
  type LeaveEntitlementMeResponse,
  type LeaveRequest,
  type Paginated,
} from "@workfolio/shared";
import { HttpError, type ApiClient } from "./session.ts";

export interface LeaveContext {
  client: ApiClient;
  timeZone: () => string | null;
  online: () => boolean;
}

/**
 * Always the caller's own requests (H-1): without mine=true the API returns a team head's team and an
 * administrator's whole organisation, which this tab would show (reasons included) as "my" leave.
 */
export const MY_LEAVE_PATH = "/leave?mine=true&pageSize=50";
export const ENTITLEMENT_PATH = "/leave/entitlements/me";
/** The second "Cancel" click must follow within this time, else the button resets (L-10). */
export const CONFIRM_MS = 5000;

/** Same rules the server applies to the form (dates, halves, short leave ≤ 2 h, reason length); null when fine. */
export const leaveFormError = (v: Record<string, string>) =>
  !v.startDate || (v.portion === "FULL_DAY" && !v.endDate)
    ? "Choose the date(s)."
    : (createLeaveSchema.safeParse(v).error?.issues[0]?.message ?? null);

/** L-8: never claim UTC when the profile time zone is unknown; the server uses the profile's. */
export const timeZoneHint = (tz: string | null) => `Dates and times are in ${tz ? `your time zone (${tz})` : "your profile time zone"}.`;

type Client = Pick<ApiClient, "request">;
export const fetchMyLeave = (client: Client) => client.request<Paginated<LeaveRequest>>("GET", MY_LEAVE_PATH);

/** The entitlement for the current month, or null when the policy is off, the API predates it (404) or it is unreachable. */
export async function fetchEntitlement(client: Client): Promise<LeaveEntitlementMeResponse | null> {
  try {
    const r = await client.request<LeaveEntitlementMeResponse>("GET", ENTITLEMENT_PATH);
    return r?.policy?.enabled ? r : null;
  } catch {
    return null; // optional panel: any failure just hides it
  }
}

const n = (x: number, one: string, many = `${one}s`) => `${x} ${x === 1 ? one : many}`;
/** Lines of the entitlement panel. */
export function entitlementLines(r: LeaveEntitlementMeResponse): string[] {
  const b = r.row.balance;
  if (!r.row.eligible) return [`No monthly entitlement for you in ${r.month}.`];
  return [
    `Full days available: ${b.availableDays} (entitlement ${b.entitlementDays}${b.carriedDays ? `, carried ${b.carriedDays}` : ""}${b.adjustmentDays ? `, adjusted ${b.adjustmentDays > 0 ? "+" : ""}${b.adjustmentDays}` : ""})`,
    `Used: ${n(b.fullDaysUsed, "full day")} and ${n(b.halfDaysUsed, "half day")} (${n(b.usedDays, "day")})${b.pendingDays ? `, ${n(b.pendingDays, "day")} pending` : ""}`,
    `Remaining: ${n(b.remainingDays, "day")}`,
    `Short leaves: ${b.shortUsed} of ${b.shortAllowance} used, ${b.shortRemaining} remaining${b.shortPending ? ` (${b.shortPending} pending)` : ""}`,
  ];
}

const CLOSED: Record<LeaveClosure["kind"], string> = {
  REVOKED: "Revoked by an administrator",
  CANCELLED: "Withdrawn by an administrator",
  SUPERSEDED: "Corrected by an administrator (replaced by a new request)",
};
/** What one list row shows. `when` formats an ISO instant. */
export function leaveItemView(r: LeaveRequest, when: (iso: string) => string) {
  // REVOKED/SUPERSEDED requests that carry a decision were approved first.
  const decided = r.status === "CANCELLED" ? "Cancelled by you" : r.status === "REJECTED" ? "Rejected" : "Approved";
  return {
    when: leaveWhen(r),
    status: LEAVE_STATUS_LABEL[r.status] ?? r.status,
    statusClass: `tag status-${r.status.toLowerCase()}`,
    reason: r.reason,
    sent: `Sent ${when(r.requestedAt)}`,
    enteredBy: r.enteredBy ? "Entered by an administrator" : null,
    decision: r.status !== "PENDING" && r.decidedAt ? `${decided} ${when(r.decidedAt)}${r.decisionNote ? `: ${r.decisionNote}` : ""}` : null,
    closure: r.closure ? `${CLOSED[r.closure.kind]} ${when(r.closure.at)}: ${r.closure.reason}` : null,
    // The list holds the caller's own requests only (mine=true), so every PENDING one is theirs to cancel.
    cancellable: r.status === "PENDING",
  };
}

/** Two-step confirm without a blocking dialog. True on the confirming click; the armed state resets after `ms`. */
export function confirmClick(btn: { textContent: string | null; dataset: DOMStringMap }, label: string, armed: string, ms = CONFIRM_MS): boolean {
  if (btn.dataset.confirm) return true;
  btn.dataset.confirm = "1";
  btn.textContent = armed;
  setTimeout(() => {
    delete btn.dataset.confirm;
    btn.textContent = label;
  }, ms);
  return false;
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
      show("#leave-ok", `Sent: ${leaveWhen(r)}. It will be approved or rejected; the decision appears below.`);
      await load();
    } catch (err) {
      show("#leave-error", message(err));
    } finally {
      $<HTMLButtonElement>("#leave-submit").disabled = false;
    }
  });

  async function load(): Promise<void> {
    const mine = ++generation;
    show("#leave-list-error", "");
    $("#leave-status").textContent = "Loading…";
    void fetchEntitlement(ctx.client).then((r) => mine === generation && renderEntitlement(r));
    try {
      const page = await fetchMyLeave(ctx.client);
      if (mine !== generation) return;
      $("#leave-status").textContent = page.items.length ? (page.total > page.items.length ? `Showing the latest ${page.items.length} of ${page.total}.` : "") : "No leave requests yet.";
      render(page.items);
    } catch (err) {
      if (mine !== generation) return;
      $("#leave-status").textContent = "";
      show("#leave-list-error", message(err));
    }
  }

  function renderEntitlement(r: LeaveEntitlementMeResponse | null) {
    $("#leave-entitlement").hidden = !r;
    if (!r) return;
    $("#leave-entitlement-month").textContent = r.month;
    $("#leave-entitlement-list").replaceChildren(...entitlementLines(r).map((t) => el("li", t)));
    $("#leave-entitlement-rule").textContent = r.rule;
  }

  function render(items: LeaveRequest[]) {
    $("#leave-list").replaceChildren(
      ...items.map((r) => {
        const v = leaveItemView(r, when);
        const li = el("li");
        const head = el("div");
        head.append(el("strong", v.when), " ", el("span", v.status, v.statusClass));
        li.append(head);
        if (v.reason) li.append(el("div", `“${v.reason}”`, "muted"));
        li.append(el("div", v.sent, "muted"));
        if (v.enteredBy) li.append(el("div", v.enteredBy, "muted"));
        if (v.decision) li.append(el("div", v.decision));
        if (v.closure) li.append(el("div", v.closure));
        if (v.cancellable) {
          const label = "Cancel request";
          const btn = el("button", label, "mini secondary");
          btn.type = "button";
          const err = el("p", "", "error");
          err.setAttribute("role", "alert");
          err.hidden = true;
          btn.addEventListener("click", async () => {
            if (!confirmClick(btn, label, "Yes, cancel this request")) return;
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
