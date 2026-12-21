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
import { DriverPushRegistrationController } from "./driver-push-registration.controller";
import { DriverPushRegistrationService } from "./driver-push-registration.service";
import { DriverPushTargetRepository } from "./driver-push-target.repository";
import {
  DRIVER_PUSH_TARGET_RESOLVER,
  DriverPushService,
} from "./driver-push.service";

@Module({
  imports: [DatabaseModule, AuditNotificationModule],
  controllers: [DriverProfileController, DriverPushRegistrationController],
  providers: [
    DriverProfileRepository,
    DriverProfileService,
    DriverPushTargetRepository,
    DriverPushRegistrationService,
    {
      provide: DRIVER_PUSH_TARGET_RESOLVER,
      inject: [DriverPushTargetRepository],
      useFactory: (repository: DriverPushTargetRepository) =>
        repository.isEnabled() ? repository : undefined,
    },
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
    DriverPushTargetRepository,
    DriverPushRegistrationService,
    DRIVER_PUSH_TARGET_RESOLVER,
    FcmDriverPushProvider,
    DRIVER_PUSH_PROVIDER,
    DriverPushService,
  ],
})
export class DriverProfileModule {}
