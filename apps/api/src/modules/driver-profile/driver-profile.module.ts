import { Module } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { DriverProfileController } from "./driver-profile.controller";
import { DriverProfileRepository } from "./driver-profile.repository";
import { DriverProfileService } from "./driver-profile.service";
import {
  DRIVER_PUSH_PROVIDER,
  FcmDriverPushProvider,
} from "./driver-push.provider";
import { DriverPushService } from "./driver-push.service";

@Module({
  imports: [DatabaseModule, AuditNotificationModule],
  controllers: [DriverProfileController],
  providers: [
    DriverProfileRepository,
    DriverProfileService,
    {
      provide: FcmDriverPushProvider,
      useFactory: () => new FcmDriverPushProvider(),
    },
    {
      provide: DRIVER_PUSH_PROVIDER,
      useExisting: FcmDriverPushProvider,
    },
    DriverPushService,
  ],
  exports: [
    DriverProfileService,
    FcmDriverPushProvider,
    DRIVER_PUSH_PROVIDER,
    DriverPushService,
  ],
})
export class DriverProfileModule {}
