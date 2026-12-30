"use client";

import { useCallback, useEffect, useState } from "react";
import {
  LEAVE_IMPORT_MAX_BYTES,
  LEAVE_IMPORT_MAX_ROWS,
  LEAVE_IMPORT_TEMPLATE,
  LEAVE_PORTION_LABEL,
  LEAVE_STATUS_LABEL,
  leaveWhen,
  type HistoricalLeaveRecord,
  type LeaveImportBatch,
  type LeaveImportPreview,
  type LeaveImportPreviewRow,
  type LeaveImportResult,
  type Paginated,
} from "@workfolio/shared";
import { Button, DataTable, EmptyState, ErrorState, Pagination, SkeletonRows, StatCard, StatGrid, StatusBadge } from "@/components/kit";
import { Card, formatInZone, inputClass, Notice, secondaryButtonClass } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { failedRowsCsv, toQuery } from "./leave-lib";

const OUTCOME = { IMPORT: "success", DUPLICATE: "neutral", ERROR: "danger" } as const;
const localTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function saveText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function recordText(r: LeaveImportPreviewRow) {
  const rec = r.record;
  if (!rec) return "—";
  if (rec.recordType === "ADJUSTMENT") return `Adjustment ${rec.month}: ${rec.fullDaysDelta} days, ${rec.shortLeavesDelta} short · ${rec.note}`;
  return `${leaveWhen(rec)} · ${rec.leaveType ?? "General"} · ${rec.status.toLowerCase()}`;
}

function RowsTable({ rows, label }: { rows: LeaveImportPreviewRow[]; label: string }) {
  return (
    <DataTable label={label} head={["Line", "Outcome", "Employee", "Record", "Errors / warnings"]} minWidth={860} stickyHeader>
      {rows.map((r) => (
        <tr key={r.line} className="align-top">
          <td className="tabular-nums">{r.line}</td>
          <td><StatusBadge tone={OUTCOME[r.outcome]}>{r.outcome.toLowerCase()}</StatusBadge></td>
          <td>{r.employee ? <>{r.employee.fullName}<div className="font-mono text-xs text-muted">{r.employee.employeeCode}</div></> : <span className="text-muted">Not matched</span>}</td>
          <td>{recordText(r)}</td>
          <td>
            {r.errors.map((e, i) => <div key={`e${i}`} className="text-danger">{e}</div>)}
            {r.warnings.map((w, i) => <div key={`w${i}`} className="text-muted">{w}</div>)}
          </td>
        </tr>
      ))}
    </DataTable>
  );
}

/** Super Admin: historical leave import (preview, then confirm the same file), batches and imported records. */
export function LeaveImport() {
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [preview, setPreview] = useState<LeaveImportPreview | null>(null);
  const [result, setResult] = useState<LeaveImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [batchKey, setBatchKey] = useState(0);
  const [batchId, setBatchId] = useState("");

  async function choose(f: File | undefined) {
    setPreview(null);
    setResult(null);
    setError(null);
    setFile(null);
    if (!f) return;
    if (f.size > LEAVE_IMPORT_MAX_BYTES) return setError(`The file is ${Math.ceil(f.size / 1024)} KB; the limit is ${LEAVE_IMPORT_MAX_BYTES / 1_000_000} MB.`);
    const csv = await f.text();
    if (new TextEncoder().encode(csv).length > LEAVE_IMPORT_MAX_BYTES) return setError(`The file is over the ${LEAVE_IMPORT_MAX_BYTES / 1_000_000} MB limit.`);
    setFile({ name: f.name, csv });
  }

  async function run<T>(fn: () => Promise<T>, then: (r: T) => void) {
    setBusy(true);
    setError(null);
    try {
      then(await fn());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const doPreview = () => file && run(() => api<LeaveImportPreview>("/leave/imports/preview", { method: "POST", body: { fileName: file.name, csv: file.csv } }), setPreview);
  const doImport = () =>
    file && preview &&
    run(
      () => api<LeaveImportResult>("/leave/imports", { method: "POST", body: { fileName: file.name, csv: file.csv, fileSha256: preview.fileSha256 } }),
      (r) => (setResult(r), setPreview(null), setBatchKey((k) => k + 1)),
    );

  return (
    <div className="flex flex-col gap-6">
      <Card title="Import historical leave">
        <div className="flex flex-col gap-4 text-sm">
          <p className="text-muted">
            One CSV row per leave (record_type LEAVE) or opening-balance adjustment (ADJUSTMENT), matched by employee code. Up to {LEAVE_IMPORT_MAX_ROWS} rows and{" "}
            {LEAVE_IMPORT_MAX_BYTES / 1_000_000} MB. Preview first: nothing is stored until you confirm, duplicates are skipped and the same file cannot be imported twice.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <button type="button" className={secondaryButtonClass} onClick={() => saveText("leave-import-template.csv", LEAVE_IMPORT_TEMPLATE)}>Download template</button>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted">CSV file</span>
              <input type="file" accept=".csv,text/csv" onChange={(e) => void choose(e.target.files?.[0])} className={inputClass} />
            </label>
            <Button variant="secondary" disabled={!file} pending={busy && !preview} pendingLabel="Checking…" onClick={() => void doPreview()}>Preview</Button>
          </div>
          {error && <Notice tone="error">{error}</Notice>}
        </div>
      </Card>

      {preview && (
        <section aria-label="Import preview" className="flex flex-col gap-4">
          <StatGrid>
            <StatCard label="Rows" value={preview.totals.rows} />
            <StatCard label="Will import" value={preview.totals.import} tone="success" />
            <StatCard label="Duplicates (skipped)" value={preview.totals.duplicate} />
            <StatCard label="Errors (skipped)" value={preview.totals.error} tone={preview.totals.error ? "danger" : undefined} />
          </StatGrid>
          {preview.alreadyImported && <Notice tone="warning">This exact file was already imported; confirming will be refused.</Notice>}
          <RowsTable rows={preview.rows} label="Import preview rows" />
          <div className="flex flex-wrap gap-2">
            <Button disabled={preview.alreadyImported || preview.totals.import === 0} pending={busy} pendingLabel="Importing…" onClick={() => void doImport()}>
              Confirm import of {preview.totals.import} row{preview.totals.import === 1 ? "" : "s"}
            </Button>
            <Button variant="secondary" onClick={() => setPreview(null)}>Discard</Button>
          </div>
        </section>
      )}

      {result && (
        <section aria-label="Import result" className="flex flex-col gap-4">
          <Notice tone="success">
            Imported {result.batch.importedRows} of {result.batch.totalRows} rows from {result.batch.fileName}; {result.batch.duplicateRows} duplicate and {result.batch.failedRows} failed rows were skipped.
          </Notice>
          {result.skipped.length > 0 && (
            <>
              <div>
                <button type="button" className={secondaryButtonClass} onClick={() => saveText(`${result.batch.fileName.replace(/\.csv$/i, "")}-failed-rows.csv`, failedRowsCsv(result.skipped))}>
                  Download failed rows ({result.skipped.length})
                </button>
              </div>
              <RowsTable rows={result.skipped} label="Skipped import rows" />
            </>
          )}
        </section>
      )}

      <Batches key={batchKey} onPick={setBatchId} />
      <History batchId={batchId} onClear={() => setBatchId("")} />
    </div>
  );
}

function usePage<T>(path: string) {
  const [data, setData] = useState<Paginated<T> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api<Paginated<T>>(path).then((r) => (setData(r), setError(null)), (e) => setError(errorMessage(e)));
  }, [path]);
  useEffect(load, [load]);
  return { data, error, load };
}

function Batches({ onPick }: { onPick: (id: string) => void }) {
  const [page, setPage] = useState(1);
  const { data, error, load } = usePage<LeaveImportBatch>(`/leave/imports?page=${page}&pageSize=20`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <Card title="Import batches">
      {error && <ErrorState message={error} onRetry={load} />}
      {!data && !error && <SkeletonRows label="import batches" />}
      {data?.items.length === 0 && <EmptyState title="Nothing imported yet." />}
      {data && data.items.length > 0 && (
        <DataTable label="Import batches" head={["When", "File", "Rows", "Imported", "Duplicates", "Failed", "By", ""]} minWidth={820}>
          {data.items.map((b) => (
            <tr key={b.id}>
              <td className="whitespace-nowrap">{formatInZone(b.createdAt, localTz())}</td>
              <td>{b.fileName}<div className="font-mono text-xs text-muted" title={b.fileSha256}>{b.fileSha256.slice(0, 12)}…</div></td>
              <td className="tabular-nums">{b.totalRows}</td>
              <td className="tabular-nums">{b.importedRows}</td>
              <td className="tabular-nums">{b.duplicateRows}</td>
              <td className="tabular-nums">{b.failedRows}</td>
              <td>{b.createdBy.email}</td>
              <td><button type="button" className="text-brand hover:underline" onClick={() => onPick(b.id)}>Records</button></td>
            </tr>
          ))}
        </DataTable>
      )}
      {data && pages > 1 && <Pagination page={page} pageCount={pages} onPage={setPage} />}
    </Card>
  );
}

function History({ batchId, onClear }: { batchId: string; onClear: () => void }) {
  const [page, setPage] = useState(1);
  const [prevBatch, setPrevBatch] = useState(batchId);
  if (prevBatch !== batchId) {
    // Reset to page 1 when the batch filter changes (state adjusted during render).
    setPrevBatch(batchId);
    setPage(1);
  }
  const { data, error, load } = usePage<HistoricalLeaveRecord>(`/leave/history${toQuery({ importBatchId: batchId, page, pageSize: 50 })}`);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <Card title="Imported leave records" actions={batchId ? <button type="button" className="text-sm text-brand hover:underline" onClick={onClear}>Show all batches</button> : undefined}>
      {batchId && <p className="mb-2 text-xs text-muted">One batch only.</p>}
      {error && <ErrorState message={error} onRetry={load} />}
      {!data && !error && <SkeletonRows label="imported records" />}
      {data?.items.length === 0 && <EmptyState title="No imported records." />}
      {data && data.items.length > 0 && (
        <DataTable label="Imported leave records" head={["Employee", "When", "Portion", "Type", "Status", "Source ref", "Note"]} minWidth={900}>
          {data.items.map((h) => (
            <tr key={h.id} className="align-top">
              <td>{h.employee.fullName}<div className="font-mono text-xs text-muted">{h.employee.employeeCode}</div></td>
              <td>{leaveWhen(h)}</td>
              <td>{LEAVE_PORTION_LABEL[h.portion]}</td>
              <td>{h.leaveType.name}</td>
              <td>{LEAVE_STATUS_LABEL[h.status]}</td>
              <td className="font-mono text-xs">{h.sourceRef}</td>
              <td>{h.note ?? "—"}</td>
            </tr>
          ))}
        </DataTable>
      )}
      {data && pages > 1 && <Pagination page={page} pageCount={pages} onPage={setPage} />}
    </Card>
  );
}
