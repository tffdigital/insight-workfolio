"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { editLeaveSchema, leaveWhen, type LeaveAuditEntry, type LeaveRequest, type LeaveType } from "@workfolio/shared";
import { Button, ConfirmDialog, ErrorState, SkeletonRows } from "@/components/kit";
import { Field, formatInZone, inputClass, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { firstIssue, RequestFacts, SlotFields, slotBody, slotOf, splitText, StatusTag, type SlotDraft } from "./leave-ui";

export interface LeaveCardProps {
  request: LeaveRequest;
  /** can(user, "leave:decide"): Super Admin only (B10). The API checks again. */
  canDecide: boolean;
  /** The viewer's own employee profile: nobody decides their own leave (B11). */
  ownEmployeeId: string | null;
  /** Admin view: link to the timesheet and the audit log. Team heads get neither. */
  admin: boolean;
  types?: LeaveType[] | null;
  onChanged: () => void;
}

/** One leave request with its facts; Super Admins get approve/reject, revoke, edit. Everyone else reads only. */
export function LeaveCard({ request: r, canDecide, ownEmployeeId, admin, types = null, onChanged }: LeaveCardProps) {
  const tz = r.employee.timezone;
  const own = ownEmployeeId !== null && r.employee.id === ownEmployeeId;
  const actionable = canDecide && !own && (r.status === "PENDING" || r.status === "APPROVED");
  const split = splitText(r);
  return (
    <article className="rounded-lg border border-border bg-surface p-4 text-sm" aria-label={`${r.employee.fullName}: ${leaveWhen(r)}`} data-status={r.status}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {admin ? (
            <Link href={`/timesheets/${r.employee.id}`} className="font-medium text-brand hover:underline">{r.employee.fullName}</Link>
          ) : (
            <span className="font-medium">{r.employee.fullName}</span>
          )}{" "}
          <span className="font-mono text-xs text-muted">{r.employee.employeeCode}</span>
          <span className="ml-2 font-medium">{leaveWhen(r)}</span>
        </div>
        <StatusTag status={r.status} />
      </div>
      {split && <p className="mt-1 text-xs font-medium">{split}</p>}
      <div className="mt-3">
        <RequestFacts r={r} timeZone={tz} />
      </div>
      <p className="mt-2 text-xs text-muted">Dates are in the employee&apos;s time zone ({tz}).</p>

      {canDecide && own && (r.status === "PENDING" || r.status === "APPROVED") && (
        <p className="mt-3 text-xs text-muted">This is your own leave; another Super Admin must decide or change it.</p>
      )}
      {!canDecide && r.status === "PENDING" && <p className="mt-3 text-xs text-muted">Only a Super Admin can approve or reject leave.</p>}
      {actionable && <SuperAdminActions r={r} types={types} onChanged={onChanged} />}
      {admin && <AuditLog requestId={r.id} timeZone={tz} />}
    </article>
  );
}

function SuperAdminActions({ r, types, onChanged }: { r: LeaveRequest; types: LeaveType[] | null; onChanged: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"reject" | "revoke" | null>(null);
  const [editing, setEditing] = useState(false);
  const decide = (action: "approve" | "reject") => api<LeaveRequest>(`/leave/${r.id}/${action}`, { method: "POST", body: note.trim() ? { note: note.trim() } : {} });

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      await decide("approve");
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 flex flex-col gap-2" data-testid="super-admin-actions">
      {r.status === "PENDING" && (
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Note to the employee (optional; kept with the decision)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} className={inputClass} />
        </label>
      )}
      {error && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {r.status === "PENDING" && (
          <>
            <Button pending={busy} pendingLabel="Approving…" onClick={() => void approve()}>Approve</Button>
            <Button variant="secondary" disabled={busy} onClick={() => setDialog("reject")}>Reject</Button>
          </>
        )}
        {r.status === "APPROVED" && <Button variant="danger" onClick={() => setDialog("revoke")}>Revoke</Button>}
        <Button variant="secondary" aria-expanded={editing} onClick={() => setEditing((v) => !v)}>{editing ? "Close edit" : "Edit"}</Button>
      </div>
      <ConfirmDialog
        open={dialog === "reject"}
        title={`Reject ${r.employee.fullName}'s leave request?`}
        tone="danger"
        confirmLabel="Reject request"
        description={<>{leaveWhen(r)}. {note.trim() ? <>Your note is kept with the decision: “{note.trim()}”.</> : "No note will be kept; cancel and add one first if you want."} A rejection cannot be undone.</>}
        onConfirm={async () => {
          try {
            await decide("reject");
          } catch (err) {
            throw new Error(errorMessage(err));
          }
          onChanged();
        }}
        onClose={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog === "revoke"}
        title={`Revoke ${r.employee.fullName}'s approved leave?`}
        tone="danger"
        confirmLabel="Revoke leave"
        reason={{ label: "Reason (required, kept in the audit log and shown to the employee)", minLength: 3, maxLength: 500 }}
        description={<>{leaveWhen(r)}. The request becomes Revoked and its paid days return to the balance for future approvals. This cannot be undone.</>}
        onConfirm={async (reason) => {
          try {
            await api<LeaveRequest>(`/leave/${r.id}/revoke`, { method: "POST", body: { reason } });
          } catch (err) {
            throw new Error(errorMessage(err));
          }
          onChanged();
        }}
        onClose={() => setDialog(null)}
      />
      {editing && <EditForm r={r} types={types} onSaved={() => (setEditing(false), onChanged())} />}
    </div>
  );
}

/** B13: the edit supersedes the request (the old one stays, marked Superseded); a reason is mandatory. */
function EditForm({ r, types, onSaved }: { r: LeaveRequest; types: LeaveType[] | null; onSaved: () => void }) {
  const [slot, setSlot] = useState<SlotDraft>(() => slotOf(r));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = editLeaveSchema.safeParse({ ...slotBody(slot), reason });
    if (!parsed.success) return setError(firstIssue(parsed.error));
    setBusy(true);
    setError(null);
    try {
      await api<LeaveRequest>(`/leave/${r.id}/edit`, { method: "POST", body: parsed.data });
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label={`Edit ${r.employee.fullName}'s leave`} onSubmit={submit} className="flex flex-col gap-3 rounded-md border border-border p-3">
      <p className="text-xs text-muted">
        Saving replaces this request with a new one ({r.status === "APPROVED" ? "approved again, with its paid/unpaid split recomputed" : "still pending"}). The original is kept as Superseded.
      </p>
      <SlotFields value={slot} onChange={(p) => setSlot((s) => ({ ...s, ...p }))} types={types} idPrefix={`edit-${r.id}`} />
      <Field label="Reason for the change (required)" hint="At least 3 characters; kept in the audit log.">
        <textarea required minLength={3} maxLength={500} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} />
      </Field>
      {error && <Notice tone="error">{error}</Notice>}
      <div>
        <Button type="submit" pending={busy} pendingLabel="Saving…">Save edit</Button>
      </div>
    </form>
  );
}

const AUDIT_ACTION: Record<string, string> = { REQUESTED: "Requested", CREATED_BY_ADMIN: "Created by a Super Admin", EDITED: "Edited", IMPORTED: "Imported" };

/** GET /leave/:id/audit on demand (admins and Super Admins). */
function AuditLog({ requestId, timeZone }: { requestId: string; timeZone: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<LeaveAuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setError(null);
    api<LeaveAuditEntry[] | { items: LeaveAuditEntry[] }>(`/leave/${requestId}/audit`).then(
      (r) => setRows(Array.isArray(r) ? r : r.items),
      (e) => setError(errorMessage(e)),
    );
  };
  return (
    <details
      className="mt-3 text-xs"
      onToggle={(e) => {
        const now = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(now);
        if (now && !rows) load();
      }}
    >
      <summary className="cursor-pointer text-muted hover:text-foreground">Audit log</summary>
      {open && (
        <div className="mt-2">
          {error && <ErrorState title="Could not load the audit log" message={error} onRetry={load} />}
          {!rows && !error && <SkeletonRows label="audit log" rows={2} />}
          {rows?.length === 0 && <p className="text-muted">No audit entries.</p>}
          {rows && rows.length > 0 && (
            <ol className="flex flex-col gap-1" aria-label="Audit log entries">
              {rows.map((a) => (
                <li key={a.id}>
                  <span className="font-medium">{AUDIT_ACTION[a.action] ?? a.action.charAt(0) + a.action.slice(1).toLowerCase()}</span> {formatInZone(a.at, timeZone)} by {a.actor.email}
                  {a.reason ? `: ${a.reason}` : ""}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </details>
  );
}
