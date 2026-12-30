import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { DatabaseClient } from "@workfolio/database";
import type { LeaveActorRole, LeaveAuditAction } from "@workfolio/shared";
import type { AuthContext } from "../auth/auth.service.js";
import { DATABASE } from "../database/database.module.js";

export type Tx = Awaited<ReturnType<DatabaseClient["transaction"]>>;
/** Anything that runs one statement: the client, or the open transaction (inside one, use only the transaction). */
export type Exec = Pick<Tx, "execute">;

export interface LeaveAuditEntry {
  action: LeaveAuditAction;
  /** null = the system (allocation job, on-demand allocation). */
  actorId: string | null;
  actorRole: LeaveActorRole;
  employeeId?: string | null;
  leaveRequestId?: string | null;
  relatedId?: string | null;
  previous?: unknown;
  next?: unknown;
  /** The actor's stated reason (never an employee's private leave reason). */
  reason?: string | null;
}

/** Writes one leave_audit_events row; call it with the transaction that makes the change. */
export async function leaveAudit(q: Exec, e: LeaveAuditEntry): Promise<void> {
  const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
  await q.execute({
    sql: `INSERT INTO leave_audit_events (id, action, actor_id, actor_role, employee_id, leave_request_id, related_id, previous, next, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [randomUUID(), e.action, e.actorId, e.actorRole, e.employeeId ?? null, e.leaveRequestId ?? null, e.relatedId ?? null, json(e.previous), json(e.next), e.reason ?? null],
  });
}

/** The capacity a reviewer/administrator acts in: Super Admin, Admin, else a team head. */
export const reviewerRole = (c: AuthContext): LeaveActorRole => (c.platformRole === "SUPER_ADMIN" ? "SUPER_ADMIN" : c.role === "ADMIN" ? "ADMIN" : "TEAM_HEAD");

/**
 * Every guarded leave write (contract section 3): read-check-write in ONE `transaction("write")` (BEGIN
 * IMMEDIATE, serialized across processes on a file DB) with its audit row, and in-process serialized by
 * one async lock (an in-memory DB has a single connection, so a second open transaction would fail).
 * ponytail: one global lock for all leave writes; per-employee locks if leave write throughput ever matters.
 */
@Injectable()
export class LeaveWriter {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(@Inject(DATABASE) private readonly db: DatabaseClient) {}

  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const run = this.tail.then(() => this.inTransaction(fn));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async inTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = await this.db.transaction("write");
    try {
      const out = await fn(tx);
      await tx.commit();
      return out;
    } catch (err) {
      if (!tx.closed) await tx.rollback();
      throw err;
    } finally {
      tx.close();
    }
  }
}
