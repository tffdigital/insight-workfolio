import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Env } from "../config/env.js";
import { LeaveEntitlementService } from "./leave-entitlement.service.js";

const TICK_MS = 3_600_000;

/**
 * Monthly entitlement allocation (source SCHEDULER): on start and hourly, each eligible employee's current
 * month in their own zone gets its record. Idempotent (UNIQUE + ON CONFLICT DO NOTHING), so restarts,
 * overlapping ticks or several instances allocate once; only inserted rows are audited (actor SYSTEM).
 * Not started under NODE_ENV=test (tests call runOnce).
 */
@Injectable()
export class LeaveAllocationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LeaveAllocationService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly entitlements: LeaveEntitlementService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit() {
    if (this.config.get("NODE_ENV", { infer: true }) === "test") return;
    const run = () => void this.runOnce().catch((err: Error) => this.logger.error({ err: err.message }, "Leave allocation failed"));
    setImmediate(run);
    this.timer = setInterval(run, TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** One pass; returns how many records were created. */
  async runOnce(now = Date.now()): Promise<number> {
    const n = await this.entitlements.allocateCurrent(now);
    if (n) this.logger.log({ allocated: n }, "Leave entitlements allocated");
    return n;
  }
}
