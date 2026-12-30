"use client";

import { useState, type FormEvent } from "react";
import { adminCreateLeaveSchema, leaveWhen, type LeaveRequest, type LeaveType } from "@workfolio/shared";
import { Button, SuccessNotice } from "@/components/kit";
import { Field, inputClass, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { EmployeePicker } from "../_components/employee-picker";
import { currentMonth, emptySlot, firstIssue, SlotFields, slotBody, type SlotDraft } from "./leave-ui";

/** B14: a Super Admin records leave for an employee, pending or approved at once, with a mandatory reason. */
export function RecordLeaveForm({ types, ownEmployeeId, onCreated }: { types: LeaveType[] | null; ownEmployeeId: string | null; onCreated: () => void }) {
  const [employeeId, setEmployeeId] = useState("");
  const [slot, setSlot] = useState<SlotDraft>(() => emptySlot(`${currentMonth()}-01`));
  const [approve, setApprove] = useState(true);
  const [reason, setReason] = useState("");
  const [adminReason, setAdminReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setOk(null);
    if (!employeeId) return setError("Choose an employee.");
    if (employeeId === ownEmployeeId) return setError("You cannot record leave for yourself; another Super Admin must do it.");
    const parsed = adminCreateLeaveSchema.safeParse({ ...slotBody(slot), employeeId, approve, reason, adminReason });
    if (!parsed.success) return setError(firstIssue(parsed.error));
    setBusy(true);
    setError(null);
    try {
      const r = await api<LeaveRequest>("/leave/admin", { method: "POST", body: parsed.data });
      setOk(`Recorded for ${r.employee.fullName}: ${leaveWhen(r)} (${r.status === "APPROVED" ? "approved" : "pending"}).`);
      setReason("");
      setAdminReason("");
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Record leave for an employee" onSubmit={submit} className="flex flex-col gap-4">
      <EmployeePicker value={employeeId} onChange={(id) => setEmployeeId(id)} />
      <SlotFields value={slot} onChange={(p) => setSlot((s) => ({ ...s, ...p }))} types={types} idPrefix="record" />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} />
        Approve now (the paid/unpaid split is computed at once)
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Why you are recording it (required)" hint="At least 3 characters; kept in the audit log.">
          <textarea required minLength={3} maxLength={500} rows={2} value={adminReason} onChange={(e) => setAdminReason(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Employee-facing reason (optional)" hint="Shown with the request. No medical details.">
          <textarea maxLength={500} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} />
        </Field>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} timeoutMs={0} />
      <div>
        <Button type="submit" pending={busy} pendingLabel="Recording…">Record leave</Button>
      </div>
    </form>
  );
}
