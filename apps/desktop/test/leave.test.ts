// F10: the Leave tab checks the form with the server's own schema before sending.
import assert from "node:assert/strict";
import { test } from "node:test";
import { leaveFormError } from "../src/leave.ts";

test("leave form: same rules as the server, with plain messages", () => {
  assert.equal(leaveFormError({ portion: "FULL_DAY", startDate: "2026-11-02", endDate: "2026-11-04" }), null);
  assert.equal(leaveFormError({ portion: "FIRST_HALF", startDate: "2026-11-02", endDate: "2026-11-02" }), null);
  assert.equal(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "14:00", endTime: "15:00" }), null);
  assert.equal(leaveFormError({ portion: "FULL_DAY", startDate: "", endDate: "" }), "Choose the date(s).");
  assert.equal(leaveFormError({ portion: "FULL_DAY", startDate: "2026-11-02", endDate: "" }), "Choose the date(s).");
  assert.match(leaveFormError({ portion: "FULL_DAY", startDate: "2026-11-04", endDate: "2026-11-02" })!, /end date must not be before/);
  assert.match(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "", endTime: "" })!, /24-hour time|start and an end time/);
  assert.match(leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime: "15:00", endTime: "14:00" })!, /after the start time/);
});

test("short leave: at most 2 hours, refused at 2 h 01 with a plain message", () => {
  const short = (startTime: string, endTime: string) => leaveFormError({ portion: "SHORT", startDate: "2026-11-02", endDate: "2026-11-02", startTime, endTime });
  assert.equal(short("14:00", "16:00"), null);
  assert.equal(short("14:00", "16:01"), "A short leave is at most 2 hours");
});

test("time zone hint: the profile zone, never a made-up UTC (L-8)", async () => {
  const { timeZoneHint } = await import("../src/leave.ts");
  assert.equal(timeZoneHint("Asia/Kolkata"), "Dates and times are in your time zone (Asia/Kolkata).");
  assert.equal(timeZoneHint(null), "Dates and times are in your profile time zone.");
  assert.doesNotMatch(timeZoneHint(null), /UTC/);
});

const ref = (id: string) => ({ id, email: `${id}@example.com` });
const req = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    employee: { id: `emp-${id}`, fullName: id, employeeCode: id, timezone: "UTC" },
    startDate: "2026-11-02",
    endDate: "2026-11-02",
    portion: "FULL_DAY",
    leaveType: { id: "t", name: "General", paid: true },
    startTime: null,
    endTime: null,
    reason: `${id} reason`,
    status: "PENDING",
    requestedBy: ref(id),
    requestedAt: "2026-11-01T10:00:00Z",
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    enteredBy: null,
    closure: null,
    history: [],
    ...extra,
  }) as never;

test("H-1: every role lists only its own requests via mine=true, and only returned items render", async () => {
  const { fetchMyLeave, leaveItemView, MY_LEAVE_PATH } = await import("../src/leave.ts");
  assert.match(MY_LEAVE_PATH, /[?&]mine=true(&|$)/);
  // A server that, like the real one, widens the list by role when mine is absent.
  const others = { EMPLOYEE: [], TEAM_HEAD: ["member"], ADMIN: ["member", "other"], SUPER_ADMIN: ["member", "other"] };
  for (const [role, extra] of Object.entries(others)) {
    const paths: string[] = [];
    const client = {
      request: async (method: string, path: string) => {
        paths.push(`${method} ${path}`);
        const ids = new URL(path, "http://x").searchParams.get("mine") === "true" ? [`${role}-own`] : [`${role}-own`, ...extra];
        return { items: ids.map((id) => req(id)), total: ids.length, page: 1, pageSize: 50 };
      },
    } as never;
    const page = await fetchMyLeave(client);
    assert.deepEqual(paths, ["GET /leave?mine=true&pageSize=50"], role);
    const shown = page.items.map((r) => leaveItemView(r, (s) => s));
    assert.deepEqual(shown.map((v) => v.reason), [`${role}-own reason`], `${role}: no other employee's reason`);
  }
});

test("list rows: effective status labels, closure reason, admin entry, cancel only on PENDING", async () => {
  const { leaveItemView } = await import("../src/leave.ts");
  const v = (extra: Record<string, unknown>) => leaveItemView(req("a", extra), (s) => s.slice(0, 10));
  const closure = (kind: string, reason: string) => ({ kind, reason, by: ref("sa"), at: "2026-11-05T09:00:00Z", replacedBy: kind === "SUPERSEDED" ? "b" : null });

  assert.equal(v({}).status, "Pending");
  assert.equal(v({}).cancellable, true);
  for (const status of ["APPROVED", "REJECTED", "CANCELLED", "REVOKED", "SUPERSEDED"]) assert.equal(v({ status }).cancellable, false, status);

  const revoked = v({ status: "REVOKED", decidedAt: "2026-11-03T09:00:00Z", closure: closure("REVOKED", "Plans changed") });
  assert.equal(revoked.status, "Revoked");
  assert.equal(revoked.decision, "Approved 2026-11-03");
  assert.equal(revoked.closure, "Revoked by an administrator 2026-11-05: Plans changed");

  const corrected = v({ status: "SUPERSEDED", closure: closure("SUPERSEDED", "Wrong date") });
  assert.equal(corrected.status, "Corrected");
  assert.match(corrected.closure!, /^Corrected by an administrator .*: Wrong date$/);

  const withdrawn = v({ status: "CANCELLED", closure: closure("CANCELLED", "Duplicate") });
  assert.equal(withdrawn.status, "Cancelled");
  assert.match(withdrawn.closure!, /^Withdrawn by an administrator .*: Duplicate$/);
  assert.equal(v({ status: "CANCELLED", decidedAt: "2026-11-02T08:00:00Z" }).decision, "Cancelled by you 2026-11-02");

  assert.equal(v({}).enteredBy, null);
  assert.equal(v({ enteredBy: ref("sa"), status: "APPROVED" }).enteredBy, "Entered by an administrator");
});

test("cancel confirm: second click within the window confirms; otherwise it resets (L-10)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return import("../src/leave.ts").then(({ confirmClick, CONFIRM_MS }) => {
    const btn = { textContent: "Cancel request" as string | null, dataset: {} as DOMStringMap };
    assert.equal(confirmClick(btn, "Cancel request", "Yes, cancel"), false);
    assert.equal(btn.textContent, "Yes, cancel");
    t.mock.timers.tick(CONFIRM_MS);
    assert.equal(btn.textContent, "Cancel request");
    assert.equal(btn.dataset.confirm, undefined);
    assert.equal(confirmClick(btn, "Cancel request", "Yes, cancel"), false, "armed again, not confirmed");
    assert.equal(confirmClick(btn, "Cancel request", "Yes, cancel"), true);
  });
});

test("entitlement panel: numbers when enabled; hidden when disabled, 404 (older API) or offline", async () => {
  const { fetchEntitlement, entitlementLines, ENTITLEMENT_PATH } = await import("../src/leave.ts");
  const { HttpError } = await import("../src/session.ts");
  const balance = {
    month: "2026-12", allocated: true, entitlementDays: 1, carriedDays: 0, adjustmentDays: 0, availableDays: 1,
    fullDaysUsed: 0, halfDaysUsed: 1, usedDays: 0.5, pendingDays: 0, remainingDays: 0.5,
    shortAllowance: 2, shortUsed: 1, shortPending: 0, shortRemaining: 1,
  };
  const body = (enabled: boolean) => ({
    month: "2026-12",
    policy: { enabled, effectiveMonth: "2026-12", fullDaysPerMonth: 1, shortLeavesPerMonth: 2, carryForwardMaxDays: 0 },
    row: { employee: { id: "e", fullName: "E", employeeCode: "E", timezone: "UTC" }, eligible: true, balance },
    rule: "rule",
  });
  const client = (fn: () => unknown) => ({ request: async (_m: string, path: string) => (assert.equal(path, ENTITLEMENT_PATH), fn()) }) as never;

  const on = await fetchEntitlement(client(() => body(true)));
  assert.deepEqual(entitlementLines(on!), [
    "Full days available: 1 (entitlement 1)",
    "Used: 0 full days and 1 half day (0.5 days)",
    "Remaining: 0.5 days",
    "Short leaves: 1 of 2 used, 1 remaining",
  ]);
  assert.equal(await fetchEntitlement(client(() => body(false))), null, "disabled");
  assert.equal(await fetchEntitlement(client(() => { throw new HttpError(404, "Not Found"); })), null, "older API");
  assert.equal(await fetchEntitlement(client(() => { throw new TypeError("fetch failed"); })), null, "offline");
});
