"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  LEAVE_ADJUSTMENT_CSV_COLUMNS,
  LEAVE_RECORD_CSV_COLUMNS,
  leaveAdjustmentSchema,
  type LeaveAdjustment,
  type LeaveImportResult,
} from "@workfolio/shared";
import { Button, DataTable, EmptyState, ErrorState, SkeletonRows, SuccessNotice } from "@/components/kit";
import { Card, Field, inputClass, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { EmployeePicker } from "../_components/employee-picker";
import { firstIssue } from "./leave-ui";

export type DryRun = { text: string; result: LeaveImportResult } | null;

/** Import is offered only after a clean dry run of exactly this text (B17/B18: dry run first, all or nothing). */
export function importReady(dry: DryRun, text: string): boolean {
  return !!dry && dry.text === text && dry.result.dryRun && dry.result.errors.length === 0 && dry.result.accepted > 0;
}

const KINDS = {
  records: {
    title: "Leave records",
    path: "/leave/import/records",
    columns: LEAVE_RECORD_CSV_COLUMNS,
    note: "Statuses APPROVED, REJECTED or CANCELLED. Approved rows get a paid/unpaid split in date order. Overlaps are refused; the short-leave cap does not apply to history.",
  },
  adjustments: {
    title: "Balance adjustments",
    path: "/leave/import/adjustments",
    columns: LEAVE_ADJUSTMENT_CSV_COLUMNS,
    note: "Signed days in steps of 0.5 (for example 2.5 or -1), never 0, each with a reason. Adjustments are permanent; correct a mistake with an opposite adjustment.",
  },
} as const;

/** CSV paste or upload → Dry run → (clean) Import. */
export function ImportPanel({ kind, onImported }: { kind: keyof typeof KINDS; onImported?: () => void }) {
  const k = KINDS[kind];
  const [text, setText] = useState("");
  const [dry, setDry] = useState<DryRun>(null);
  const [last, setLast] = useState<LeaveImportResult | null>(null);
  const [busy, setBusy] = useState<"dry" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const ready = importReady(dry, text);

  async function run(dryRun: boolean) {
    setBusy(dryRun ? "dry" : "import");
    setError(null);
    setOk(null);
    const sent = text;
    try {
      const result = await api<LeaveImportResult>(k.path, { method: "POST", body: { csv: sent, dryRun } });
      setLast(result);
      if (dryRun) setDry({ text: sent, result });
      else {
        setDry(null);
        if (result.errors.length === 0) {
          setOk(`Imported ${result.accepted} ${result.accepted === 1 ? "row" : "rows"}.`);
          setText("");
          onImported?.();
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const id = `import-${kind}`;
  return (
    <Card title={k.title}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{k.note}</p>
        <p className="text-xs">
          First line (headers, in this order): <code className="break-all font-mono">{k.columns.join(",")}</code>
        </p>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">CSV file</span>
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) f.text().then(setText, (err) => setError(errorMessage(err)));
            }}
            className="text-sm"
          />
        </label>
        <Field label="Or paste the CSV" hint="A change to the text needs a new dry run before it can be imported.">
          <textarea id={id} value={text} rows={6} maxLength={2_000_000} onChange={(e) => setText(e.target.value)} className={`${inputClass} font-mono text-xs`} spellCheck={false} />
        </Field>
        <div className="flex flex-wrap items-start gap-2">
          <Button variant="secondary" disabled={!text.trim() || !!busy} pending={busy === "dry"} pendingLabel="Checking…" onClick={() => void run(true)}>Dry run</Button>
          <Button
            disabled={!!busy}
            pending={busy === "import"}
            pendingLabel="Importing…"
            disabledReason={ready || busy ? null : dry && dry.text === text ? "Fix the errors and run the dry run again." : "Run a clean dry run of this text first."}
            onClick={() => void run(false)}
          >
            Import
          </Button>
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        <SuccessNotice message={ok} onDismiss={() => setOk(null)} timeoutMs={0} />
        {last && <ImportResultView result={last} stale={!!dry && dry.text !== text} />}
      </div>
    </Card>
  );
}

function ImportResultView({ result, stale }: { result: LeaveImportResult; stale: boolean }) {
  return (
    <div className="flex flex-col gap-2" data-testid="import-result">
      <p className="text-sm font-medium" role="status">
        {result.dryRun ? "Dry run: " : "Import: "}
        {result.errors.length ? `${result.errors.length} ${result.errors.length === 1 ? "error" : "errors"}; nothing ${result.dryRun ? "would be" : "was"} written.` : `${result.accepted} ${result.accepted === 1 ? "row" : "rows"} ${result.dryRun ? "would be written" : "written"}.`}
        {stale && " (The text changed since this dry run.)"}
      </p>
      {result.errors.length > 0 && (
        <DataTable label="Import errors" head={["Line", "Problem"]}>
          {result.errors.map((e, i) => (
            <tr key={i}>
              <td className="tabular-nums">{e.line}</td>
              <td>{e.message}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {result.preview.length > 0 && (
        <details open={result.preview.length <= 20}>
          <summary className="cursor-pointer text-sm text-muted">Preview ({result.preview.length})</summary>
          <ol className="mt-1 max-h-64 overflow-y-auto font-mono text-xs">{result.preview.map((p, i) => <li key={i}>{p}</li>)}</ol>
        </details>
      )}
    </div>
  );
}

/** One signed adjustment (B18). */
function AdjustmentForm({ onSaved }: { onSaved: () => void }) {
  const now = new Date();
  const [employeeId, setEmployeeId] = useState("");
  const [year, setYear] = useState(String(now.getFullYear()));
  const [month, setMonth] = useState(String(now.getMonth() + 1));
  const [daysText, setDaysText] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setOk(null);
    if (!employeeId) return setError("Choose an employee.");
    const parsed = leaveAdjustmentSchema.safeParse({ employeeId, year: Number(year), month: Number(month), days: Number(daysText), reason });
    if (!parsed.success) return setError(firstIssue(parsed.error));
    setBusy(true);
    setError(null);
    try {
      await api<LeaveAdjustment>("/leave/adjustments", { method: "POST", body: parsed.data });
      setOk(`Adjustment of ${parsed.data.days > 0 ? "+" : ""}${parsed.data.days} days saved.`);
      setDaysText("");
      setReason("");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Add a balance adjustment" onSubmit={submit} className="flex flex-col gap-3">
      <EmployeePicker value={employeeId} onChange={(id) => setEmployeeId(id)} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Year">
          <input type="number" required min={2000} max={2100} value={year} onChange={(e) => setYear(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Month">
          <select value={month} onChange={(e) => setMonth(e.target.value)} className={inputClass}>
            {Array.from({ length: 12 }, (_, i) => <option key={i} value={i + 1}>{new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2026, i, 1)))}</option>)}
          </select>
        </Field>
        <Field label="Days (signed)" hint="e.g. 2.5 or -1; steps of 0.5">
          <input type="number" required step={0.5} min={-31} max={31} value={daysText} onChange={(e) => setDaysText(e.target.value)} className={inputClass} />
        </Field>
      </div>
      <Field label="Reason (required)" hint="At least 3 characters; kept in the audit log.">
        <textarea required minLength={3} maxLength={500} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass} />
      </Field>
      {error && <Notice tone="error">{error}</Notice>}
      <SuccessNotice message={ok} onDismiss={() => setOk(null)} timeoutMs={0} />
      <div>
        <Button type="submit" pending={busy} pendingLabel="Saving…">Add adjustment</Button>
      </div>
    </form>
  );
}

/** GET /leave/adjustments?year= (append-only list). */
function AdjustmentList({ version }: { version: number }) {
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [rows, setRows] = useState<LeaveAdjustment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    api<LeaveAdjustment[] | { items: LeaveAdjustment[] }>(`/leave/adjustments?year=${year}`).then(
      (r) => live && (setRows(Array.isArray(r) ? r : r.items), setError(null)),
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [year, version, retry]);
  return (
    <div className="flex flex-col gap-3">
      <label className="flex w-40 flex-col gap-1 text-sm">
        <span className="text-xs text-muted">Year</span>
        <input type="number" min={2000} max={2100} value={year} onChange={(e) => Number(e.target.value) >= 2000 && (setRows(null), setYear(Number(e.target.value)))} className={inputClass} />
      </label>
      {error && <ErrorState title="Could not load adjustments" message={error} onRetry={() => setRetry((n) => n + 1)} />}
      {!rows && !error && <SkeletonRows label="adjustments" />}
      {rows?.length === 0 && <EmptyState title={`No adjustments in ${year}.`} />}
      {rows && rows.length > 0 && (
        <DataTable label="Balance adjustments" head={["Employee", "Month", "Days", "Reason", "Source", "By"]} minWidth={720}>
          {rows.map((a) => (
            <tr key={a.id} className="align-top">
              <td>
                {a.employee.fullName} <span className="font-mono text-xs text-muted">{a.employee.employeeCode}</span>
              </td>
              <td className="tabular-nums">{a.year}-{String(a.month).padStart(2, "0")}</td>
              <td className="tabular-nums">{a.days > 0 ? `+${a.days}` : a.days}</td>
              <td className="max-w-xs break-words">{a.reason}</td>
              <td>{a.source === "IMPORT" ? "Import" : "Manual"}</td>
              <td className="text-xs">{a.createdBy.email}</td>
            </tr>
          ))}
        </DataTable>
      )}
    </div>
  );
}

/** Super Admin: history import (records, adjustments) and single adjustments (R6). */
export function LeaveImport() {
  const [version, setVersion] = useState(0);
  const bump = () => setVersion((n) => n + 1);
  return (
    <div className="flex flex-col gap-6">
      <Notice tone="info">
        Every import is all or nothing and needs a clean dry run of the same text first. There are no automatic opening balances and nothing carries
        over between years; use adjustments to bring in a starting position.
      </Notice>
      <ImportPanel kind="records" />
      <ImportPanel kind="adjustments" onImported={bump} />
      <Card title="Add one adjustment">
        <AdjustmentForm onSaved={bump} />
      </Card>
      <Card title="Adjustments">
        <AdjustmentList version={version} />
      </Card>
    </div>
  );
}
