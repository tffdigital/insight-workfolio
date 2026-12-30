"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { DEFAULT_LEAVE_TYPE_ID, LEAVE_ENTITLEMENT_RULE, leaveTypeSchema, updateLeaveTypeSchema, type LeaveType } from "@workfolio/shared";
import { Button, DataTable, ErrorState, SkeletonRows, StatusBadge, SuccessNotice } from "@/components/kit";
import { Card, Field, inputClass, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

/**
 * Admin: leave types are categories only (B16). Per-type yearly allowances and short-leave quotas are
 * retired by the organisation policy, so they are neither shown nor edited here; stored values stay for history.
 */
export function LeaveTypes() {
  const [types, setTypes] = useState<LeaveType[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [editing, setEditing] = useState<LeaveType | null>(null);

  const load = useCallback(() => {
    api<LeaveType[]>("/leave/types").then((r) => (setTypes(r), setError(null)), (e) => setError(errorMessage(e)));
  }, []);
  useEffect(load, [load]);

  async function toggle(t: LeaveType) {
    try {
      await api(`/leave/types/${t.id}`, { method: "PATCH", body: { active: !t.active } });
      setOk(`${t.name} is now ${t.active ? "inactive (employees can no longer choose it)" : "active"}.`);
      load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} />
      <Notice tone="info">
        <strong>Organisation leave policy.</strong> {LEAVE_ENTITLEMENT_RULE} The policy applies to every type alike: a type is a label on the request (for
        example &ldquo;Sick&rdquo; or &ldquo;Personal&rdquo;) and does not decide pay or limits. Per-type allowances and short-leave quotas are retired.
      </Notice>
      <p className="text-sm text-muted">Types are deactivated, never deleted. Every change is kept in the audit log.</p>
      {error && <ErrorState title="Could not load leave types" message={error} onRetry={load} />}
      {!types && !error && <SkeletonRows label="leave types" />}
      {types && (
        <DataTable label="Leave types" head={["Name", "Status", "Actions"]}>
          {types.map((t) => (
            <tr key={t.id}>
              <td className="font-medium">{t.name}{t.id === DEFAULT_LEAVE_TYPE_ID && <span className="block text-xs text-muted">Default (requests that name no type)</span>}</td>
              <td><StatusBadge tone={t.active ? "success" : "neutral"}>{t.active ? "Active" : "Inactive"}</StatusBadge></td>
              <td className="flex gap-2">
                <Button variant="secondary" className="px-3 py-1" onClick={() => setEditing(t)} aria-label={`Rename ${t.name}`}>Rename</Button>
                {t.id !== DEFAULT_LEAVE_TYPE_ID && (
                  <Button variant="secondary" className="px-3 py-1" onClick={() => void toggle(t)}>{t.active ? "Deactivate" : "Activate"}</Button>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
      )}
      <Card title={editing ? `Rename ${editing.name}` : "New leave type"}>
        <TypeForm
          key={editing?.id ?? "new"}
          type={editing}
          onSaved={(t) => (setOk(`Saved ${t.name}.`), setEditing(null), load())}
          onCancel={editing ? () => setEditing(null) : undefined}
        />
      </Card>
    </div>
  );
}

function TypeForm({ type, onSaved, onCancel }: { type: LeaveType | null; onSaved: (t: LeaveType) => void; onCancel?: () => void }) {
  const [name, setName] = useState(type?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    // New types store no (retired) limits; an edit changes the name only.
    const parsed = type ? updateLeaveTypeSchema.safeParse({ name }) : leaveTypeSchema.safeParse({ name, paid: true, yearlyAllowanceDays: null, shortHoursPerMonth: null });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? "Check the name.");
    setBusy(true);
    setError(null);
    try {
      onSaved(await api<LeaveType>(type ? `/leave/types/${type.id}` : "/leave/types", { method: type ? "PATCH" : "POST", body: parsed.data }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label={type ? "Rename leave type" : "New leave type"} onSubmit={submit} className="flex flex-col gap-4">
      <Field label="Name">
        <input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} placeholder="e.g. Personal" />
      </Field>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex gap-2">
        <Button type="submit" pending={busy} pendingLabel="Saving…">{type ? "Save name" : "Add leave type"}</Button>
        {onCancel && <Button variant="secondary" onClick={onCancel}>Cancel</Button>}
      </div>
    </form>
  );
}
