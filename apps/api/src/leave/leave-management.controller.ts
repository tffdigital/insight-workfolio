import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import {
  adminCreateLeaveSchema,
  closeLeaveSchema,
  correctLeaveSchema,
  hasPermission,
  LEAVE_IMPORT_TEMPLATE,
  leaveAdjustmentSchema,
  leaveAllocationRunSchema,
  leaveAuditQuerySchema,
  leaveCalendarQuerySchema,
  leaveEntitlementMeQuerySchema,
  leaveEntitlementQuerySchema,
  leaveHistoryQuerySchema,
  leaveImportCommitSchema,
  leaveImportPreviewSchema,
  leaveMonthSchema,
  updateLeavePolicySchema,
  type AdminCreateLeave,
  type CorrectLeave,
  type LeaveAdjustmentInput,
  type UpdateLeavePolicy,
} from "@workfolio/shared";
import { z } from "zod";
import { CurrentUser, RequirePermission, TeamScoped } from "../auth/auth.guard.js";
import type { AuthContext } from "../auth/auth.service.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { LeaveEntitlementService } from "./leave-entitlement.service.js";
import { LeaveImportService } from "./leave-import.service.js";
import { LeaveViewsService } from "./leave-views.service.js";
import { LeaveService } from "./leave.service.js";

const Id = () => Param("id", new ParseUUIDPipe({ version: "4" }));
const page = { page: z.coerce.number().int().min(1).max(10_000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };
const allocationQuerySchema = z.strictObject({ month: leaveMonthSchema.optional() });
const adjustmentQuerySchema = z.strictObject({ employeeId: z.uuid().optional(), month: leaveMonthSchema.optional(), ...page });
const importsQuerySchema = z.strictObject(page);
type Q<S extends z.ZodType> = z.infer<S>;

/**
 * Leave management v2 (docs/audits/leave-management/IMPLEMENTATION-CONTRACT.md section 4). Registered before
 * LeaveController so these static paths are matched before `GET /leave/:id`. leave:administer is Super
 * Admin only (SUPER_ADMIN_ONLY, enforced by AuthGuard through can()).
 */
@Controller({ path: "leave", version: "1" })
export class LeaveManagementController {
  constructor(
    private readonly leave: LeaveService,
    private readonly entitlements: LeaveEntitlementService,
    private readonly views: LeaveViewsService,
    private readonly imports: LeaveImportService,
  ) {}

  @Get("calendar")
  @RequirePermission("leave:request")
  calendar(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveCalendarQuerySchema)) q: Q<typeof leaveCalendarQuerySchema>) {
    return this.views.calendar(user, q);
  }

  @Get("entitlements/me")
  @RequirePermission("leave:request")
  myEntitlement(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveEntitlementMeQuerySchema)) q: Q<typeof leaveEntitlementMeQuerySchema>) {
    return this.entitlements.me(user, q.month);
  }

  @Get("entitlements")
  @RequirePermission("leave:read-all")
  @TeamScoped()
  entitlementList(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveEntitlementQuerySchema)) q: Q<typeof leaveEntitlementQuerySchema>) {
    return this.entitlements.list(user, q);
  }

  /** Everyone sees the rules; only admins see which Super Admin last changed them. */
  @Get("policy")
  @RequirePermission("leave:request")
  async policy(@CurrentUser() user: AuthContext) {
    const p = await this.entitlements.policy();
    return hasPermission(user.role, "leave:read-all") ? p : { ...p, updatedBy: null };
  }

  @Put("policy")
  @RequirePermission("leave:administer")
  updatePolicy(@CurrentUser() user: AuthContext, @Body(new ZodPipe(updateLeavePolicySchema)) body: UpdateLeavePolicy) {
    return this.entitlements.updatePolicy(user, body);
  }

  @Get("allocations")
  @RequirePermission("leave:administer")
  allocations(@Query(new ZodPipe(allocationQuerySchema)) q: Q<typeof allocationQuerySchema>) {
    return this.entitlements.allocationStatus(q.month);
  }

  @Post("allocations/run")
  @HttpCode(200)
  @RequirePermission("leave:administer")
  runAllocation(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveAllocationRunSchema)) body: { month: string }) {
    return this.entitlements.runAllocation(user, body.month);
  }

  @Get("adjustments")
  @RequirePermission("leave:read-all")
  @TeamScoped()
  adjustments(@CurrentUser() user: AuthContext, @Query(new ZodPipe(adjustmentQuerySchema)) q: Q<typeof adjustmentQuerySchema>) {
    return this.entitlements.adjustments(user, q);
  }

  @Post("adjustments")
  @RequirePermission("leave:administer")
  adjust(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveAdjustmentSchema)) body: LeaveAdjustmentInput) {
    return this.entitlements.adjust(user, body);
  }

  @Get("audit")
  @RequirePermission("leave:administer")
  audit(@Query(new ZodPipe(leaveAuditQuerySchema)) q: Q<typeof leaveAuditQuerySchema>) {
    return this.views.audit(q);
  }

  @Get("imports/template")
  @RequirePermission("leave:administer")
  @Header("content-type", "text/csv; charset=utf-8")
  @Header("content-disposition", 'attachment; filename="leave-import-template.csv"')
  template() {
    return LEAVE_IMPORT_TEMPLATE;
  }

  @Post("imports/preview")
  @HttpCode(200)
  @RequirePermission("leave:administer")
  preview(@Body(new ZodPipe(leaveImportPreviewSchema)) body: Q<typeof leaveImportPreviewSchema>) {
    return this.imports.preview(body);
  }

  @Post("imports")
  @RequirePermission("leave:administer")
  commitImport(@CurrentUser() user: AuthContext, @Body(new ZodPipe(leaveImportCommitSchema)) body: Q<typeof leaveImportCommitSchema>) {
    return this.imports.commit(user, body);
  }

  @Get("imports")
  @RequirePermission("leave:administer")
  importBatches(@Query(new ZodPipe(importsQuerySchema)) q: Q<typeof importsQuerySchema>) {
    return this.imports.batches(q);
  }

  /** Imported history: own via mine=true (or always, for employees); team heads their teams; admins everyone. */
  @Get("history")
  @RequirePermission("leave:request")
  history(@CurrentUser() user: AuthContext, @Query(new ZodPipe(leaveHistoryQuerySchema)) q: Q<typeof leaveHistoryQuerySchema>) {
    return this.imports.history(user, q);
  }

  @Post("admin")
  @RequirePermission("leave:administer")
  adminCreate(@CurrentUser() user: AuthContext, @Body(new ZodPipe(adminCreateLeaveSchema)) body: AdminCreateLeave) {
    return this.leave.adminCreate(user, body);
  }

  @Post(":id/correct")
  @RequirePermission("leave:administer")
  correct(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(correctLeaveSchema)) body: CorrectLeave) {
    return this.leave.correct(user, id, body);
  }

  @Post(":id/revoke")
  @HttpCode(200)
  @RequirePermission("leave:administer")
  revoke(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(closeLeaveSchema)) body: { reason: string }) {
    return this.leave.closeAsAdmin(user, id, "REVOKED", body.reason);
  }

  @Post(":id/withdraw")
  @HttpCode(200)
  @RequirePermission("leave:administer")
  withdraw(@CurrentUser() user: AuthContext, @Id() id: string, @Body(new ZodPipe(closeLeaveSchema)) body: { reason: string }) {
    return this.leave.closeAsAdmin(user, id, "CANCELLED", body.reason);
  }
}
