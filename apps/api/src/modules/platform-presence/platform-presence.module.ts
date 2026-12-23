import { Module, forwardRef } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { DriverLeaveModule } from "../driver-leave/driver-leave.module";
import { DriverProfileModule } from "../driver-profile/driver-profile.module";
import { ForwarderModule } from "../forwarder/forwarder.module";
import { DriverReauthPushDispatcher } from "./driver-reauth-push.dispatcher";
import { PlatformPresenceController } from "./platform-presence.controller";
import { PlatformPresenceService } from "./platform-presence.service";
import { PlatformPresenceRepository } from "./platform-presence.repository";

@Module({
  imports: [
    DatabaseModule,
    AuditNotificationModule,
    forwardRef(() => ForwarderModule),
    DriverLeaveModule,
    DriverProfileModule,
  ],
  controllers: [PlatformPresenceController],
  providers: [
    PlatformPresenceRepository,
    DriverReauthPushDispatcher,
    PlatformPresenceService,
  ],
  exports: [PlatformPresenceService],
})
export class PlatformPresenceModule {}
