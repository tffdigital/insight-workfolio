import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import {
  adminCreateLeaveSchema,
  createLeaveSchema,
  decideLeaveSchema,
  editLeaveSchema,
  leaveAdjustmentQuerySchema,
  leaveAdjustmentSchema,
  leaveBalanceMeQuerySchema,
  leaveBalanceQuerySchema,
  leaveCalendarMeQuerySchema,
  leaveCalendarQuerySchema,
  leaveImportSchema,
  leaveSummaryMeQuerySchema,
  leaveSummaryQuerySchema,
  leaveTypeSchema,
  listLeaveQuerySchema,
  revokeLeaveSchema,
  updateLeaveTypeSchema,
  type AdminCreateLeave,
  type CreateLeave,
  type EditLeave,
  type LeaveAdjustmentInput,
  type LeaveCalendarQuery,
  type LeaveImportInput,
  type LeaveSummaryQuery,
  type LeaveTypeInput,
  type UpdateLeaveTypeInput,
} from "@workfolio/shared";
import type { z } from "zod";
import { CurrentUser, RequirePermission, TeamScoped } from "../auth/auth.guard.js";
import type { AuthContext } from "../auth/auth.service.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { LeaveService } from "./leave.service.js";

const Id = () => Param("id", new ParseUUIDPipe({ version: "4" }));
type Decision = z.infer<typeof decideLeaveSchema>;

/**
 * Employees request and cancel (pending) their own leave. Only a Super Admin (leave:decide) approves, rejects,
 * revokes, edits, records on behalf, imports and adjusts, never for their own profile (B10/B11). Admins and team
 * heads (their teams) read. Static paths are declared before :id.
 */
@Controller({ path: "leave", version: "1" })
export class LeaveController {
  constructor(private readonly leave: LeaveService) {}

  @Post()
  @RequirePermission("leave:request")
  create(@CurrentUser() user: AuthContext, @Body(new ZodPipe(createLeaveSchema)) body: CreateLeave) {
    return this.leave.create(user, body);
  }

  @Get()
  @RequirePermission("leave:request")
  list(@CurrentUser() user: AuthContext, @Query(new ZodPipe(listLeaveQuerySchema)) q: z.infer<typeof listLeaveQuerySchema>) {
    return this.leave.list(user, q);
  }

  /** B14: record leave for an employee (pending, or approved at once). */
  @Post("admin")
  @RequirePermission("leave:decide")
  adminCreate(@CurrentUser() user: AuthContext, @Body(new ZodPipe(adminCreateLeaveSchema)) body: AdminCreateLeave) {
    return this.leave.adminCreate(user, body);
  }

  /** Admin: requests per employee and status overlapping the range (B4 day rule). Team heads: their teams. */
  @Get("summary")
  @RequirePermission("leave:read-all")
  @TeamScoped()
  summary(@Query(new ZodPipe(leaveSummaryQuerySchema)) q: LeaveSummaryQuery, @CurrentUser() user: AuthContext) {
    return this.leave.summary(q, user);
  }

  /** The caller's own totals; the employee always comes from the session. */
  @Get("summary/me")
  @RequirePermission("leave:request")
  mySummary(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveSummaryMeQuerySchema)) q: { from: string; to: string }) {
    return this.leave.mySummary(user, q.from, q.to);
  }

  /** R7: the month calendar of everyone in scope (team heads: their teams). */
  @Get("calendar")
  @RequirePermission("leave:read-all")
  @TeamScoped()
  calendar(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveCalendarQuerySchema)) q: LeaveCalendarQuery) {
    return this.leave.calendar(q, user);
  }

  @Get("calendar/me")
  @RequirePermission("leave:request")
  myCalendar(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveCalendarMeQuerySchema)) q: { month: string }) {
    return this.leave.myCalendar(user, q.month);
  }

  /** Active types for everyone who requests leave; administrators (leave:manage) also see inactive ones. */
  @Get("types")
  @RequirePermission("leave:request")
  types(@CurrentUser() user: AuthContext) {
    return this.leave.listTypes(user);
  }

  @Post("types")
  @RequirePermission("leave:manage")
  createType(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveTypeSchema)) body: LeaveTypeInput) {
    return this.leave.createType(user, body);
  }

  @Patch("types/:id")
  @RequirePermission("leave:manage")
  updateType(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(updateLeaveTypeSchema)) body: UpdateLeaveTypeInput) {
    return this.leave.updateType(user, id, body);
  }

  /** Admin: entitlement positions (B1–B7). Team heads: their teams. */
  @Get("balances")
  @RequirePermission("leave:read-all")
  @TeamScoped()
  balances(@Query(new ZodPipe(leaveBalanceQuerySchema)) q: z.infer<typeof leaveBalanceQuerySchema>, @CurrentUser() user: AuthContext) {
    return this.leave.balances(q, user);
  }

  /** The caller's own position; the employee always comes from the session. */
  @Get("balances/me")
  @RequirePermission("leave:request")
  myBalances(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveBalanceMeQuerySchema)) q: z.infer<typeof leaveBalanceMeQuerySchema>) {
    return this.leave.myBalances(user, q.month);
  }

  /** B18. Read: admins (not team heads). */
  @Get("adjustments")
  @RequirePermission("leave:read-all")
  adjustments(@Query(new ZodPipe(leaveAdjustmentQuerySchema)) q: z.infer<typeof leaveAdjustmentQuerySchema>) {
    return this.leave.adjustments(q);
  }

  @Post("adjustments")
  @RequirePermission("leave:decide")
  addAdjustment(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveAdjustmentSchema)) body: LeaveAdjustmentInput) {
    return this.leave.addAdjustment(user, body);
  }

  /** B17: history records; `dryRun: true` first. */
  @Post("import/records")
  @HttpCode(200)
  @RequirePermission("leave:decide")
  importRecords(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveImportSchema)) body: LeaveImportInput) {
    return this.leave.importRecords(user, body.csv, body.dryRun);
  }

  @Post("import/adjustments")
  @HttpCode(200)
  @RequirePermission("leave:decide")
  importAdjustments(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveImportSchema)) body: LeaveImportInput) {
    return this.leave.importAdjustments(user, body.csv, body.dryRun);
  }

  @Get(":id")
  @RequirePermission("leave:request")
  get(@CurrentUser() user: AuthContext, @Id() id: string) {
    return this.leave.get(user, id);
  }

  /** The request's leave_audit rows (its edit lineage included). Admins only. */
  @Get(":id/audit")
  @RequirePermission("leave:read-all")
  audit(@CurrentUser() user: AuthContext, @Id() id: string) {
    return this.leave.auditTrail(user, id);
  }

  @Post(":id/approve")
  @HttpCode(200)
  @RequirePermission("leave:decide")
  approve(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(decideLeaveSchema)) body: Decision) {
    return this.leave.decide(user, id, "APPROVED", body.note);
  }

  @Post(":id/reject")
  @HttpCode(200)
  @RequirePermission("leave:decide")
  reject(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(decideLeaveSchema)) body: Decision) {
    return this.leave.decide(user, id, "REJECTED", body.note);
  }

  @Post(":id/revoke")
  @HttpCode(200)
  @RequirePermission("leave:decide")
  revoke(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(revokeLeaveSchema)) body: { reason: string }) {
    return this.leave.revoke(user, id, body.reason);
  }

  @Post(":id/edit")
  @HttpCode(200)
  @RequirePermission("leave:decide")
  edit(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(editLeaveSchema)) body: EditLeave) {
    return this.leave.edit(user, id, body);
  }

  @Post(":id/cancel")
  @HttpCode(200)
  @RequirePermission("leave:request")
  cancel(@CurrentUser() user: AuthContext, @Id() id: string) {
    return this.leave.cancel(user, id);
  }
}
