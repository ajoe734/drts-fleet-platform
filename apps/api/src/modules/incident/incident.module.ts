import { Module, forwardRef } from "@nestjs/common";

import { DatabaseModule } from "../../common/db";
import { OpsDispatchEventsModule } from "../../common/ops-dispatch-events.module";
import { AuditNotificationModule } from "../audit-notification/audit-notification.module";
import { ComplaintModule } from "../complaint/complaint.module";
import { DriverProfileModule } from "../driver-profile/driver-profile.module";
import { DriverUrgentPushDispatcher } from "./driver-urgent-push.dispatcher";
import { IncidentController } from "./incident.controller";
import { IncidentRepository } from "./incident.repository";
import { IncidentService } from "./incident.service";

@Module({
  imports: [
    DatabaseModule,
    OpsDispatchEventsModule,
    AuditNotificationModule,
    DriverProfileModule,
    forwardRef(() => ComplaintModule),
  ],
  controllers: [IncidentController],
  providers: [IncidentRepository, DriverUrgentPushDispatcher, IncidentService],
  exports: [IncidentService],
})
export class IncidentModule {}
