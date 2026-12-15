import { Body, Controller, Get, Put, Query } from "@nestjs/common";
import { shiftNotificationHistoryQuerySchema, shiftNotificationSettingsSchema, type ShiftNotificationHistoryQuery, type ShiftNotificationSettingsInput } from "@workfolio/shared";
import { CurrentUser, RequirePermission } from "../auth/auth.guard.js";
import type { AuthContext } from "../auth/auth.service.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { ShiftNotificationsService } from "./shift-notifications.service.js";

/** Shift email reminders: org-wide switches and the send history. Admin settings only (settings:manage). */
@Controller({ path: "shift-notifications", version: "1" })
export class ShiftNotificationsController {
  constructor(private readonly service: ShiftNotificationsService) {}

  @Get("settings")
  @RequirePermission("settings:manage")
  settings() {
    return this.service.settings();
  }

  @Put("settings")
  @RequirePermission("settings:manage")
  update(@CurrentUser() user: AuthContext, @Body(new ZodPipe(shiftNotificationSettingsSchema)) body: ShiftNotificationSettingsInput) {
    return this.service.updateSettings(user, body);
  }

  @Get()
  @RequirePermission("settings:manage")
  history(@Query(new ZodPipe(shiftNotificationHistoryQuerySchema)) q: ShiftNotificationHistoryQuery) {
    return this.service.history(q);
  }
}
