import { Injectable, Logger } from "@nestjs/common";

import type {
  DriverMatchingSuppression,
  DriverOpsInstruction,
  IncidentRecord,
} from "@drts/contracts";

import { DriverPushService } from "../driver-profile/driver-push.service";
import {
  deriveDriverOpsInstructions,
  mapPersistedSuppressionToPublic,
} from "./driver-ops-instruction";
import { IncidentRepository } from "./incident.repository";

/**
 * Hands a newly committed incident hold to the urgent driver push service.
 * Callers invoke it only after COMMIT; delivery is best effort and never
 * reports back into the incident write that triggered it.
 */
@Injectable()
export class DriverUrgentPushDispatcher {
  private readonly logger = new Logger(DriverUrgentPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly incidentRepository: IncidentRepository,
  ) {}

  dispatchIncidentHold(incident: IncidentRecord, requestId?: string): void {
    void this.sendIncidentHold(incident, requestId).catch((error: unknown) => {
      // Transport and SQL errors can echo row or token content; log the type only.
      const errorName = error instanceof Error ? error.name : "UnknownError";
      this.logger.warn(
        `Incident hold push failed for ${incident.incidentId}: ${errorName}`,
      );
    });
  }

  private async sendIncidentHold(incident: IncidentRecord, requestId?: string) {
    // Checked here so a disabled deployment does not audit every incident as blocked.
    if (!this.driverPushService.isEnabled()) return;

    const driverId = incident.relatedDriverId;
    if (!driverId) return;
    const instruction = this.deriveIncidentHold(
      driverId,
      incident.matchingSuppression ?? null,
    );
    if (!instruction) return;

    await this.driverPushService.sendUrgentInstruction({
      driverId,
      instruction,
      resolveLatestInstruction: async (query) => {
        const persisted = await this.incidentRepository.loadSuppression(
          incident.incidentId,
        );
        return {
          instruction: this.deriveIncidentHold(
            query.driverId,
            persisted ? mapPersistedSuppressionToPublic(persisted) : null,
          ),
        };
      },
      ...(requestId ? { requestId } : {}),
    });
  }

  private deriveIncidentHold(
    driverId: string,
    suppression: DriverMatchingSuppression | null,
  ): DriverOpsInstruction | null {
    if (!suppression) return null;
    return (
      deriveDriverOpsInstructions({
        driverId,
        suppressions: [suppression],
        audience: "driver",
      }).find((instruction) => instruction.kind === "incident_hold") ?? null
    );
  }
}
