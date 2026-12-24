import { Injectable, Logger } from "@nestjs/common";

import type { DriverSosStatus } from "@drts/contracts";

import { DriverPushService } from "../driver-profile/driver-push.service";
import { DriverSosRepository } from "./driver-sos.repository";

/** The acknowledgment exactly as its transaction committed it. */
export interface CommittedSosAcknowledgement {
  sosEventId: string;
  driverId: string;
  acknowledgedByActorId: string;
  acknowledgedAt: string;
}

/** Resolved, closed and dismissed events no longer need "help is coming". */
const PUSHABLE_STATUSES = new Set<DriverSosStatus>([
  "acknowledged",
  "investigating",
]);

/**
 * Tells the driver that duty staff took over their SOS
 * (`driver.sos.acknowledged.v1`). Callers invoke it only after the
 * acknowledgment has committed and only when this call won it; delivery is
 * best effort and never alters the acknowledgment response or error.
 */
@Injectable()
export class DriverSosAckPushDispatcher {
  private readonly logger = new Logger(DriverSosAckPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly driverSosRepository: DriverSosRepository,
  ) {}

  dispatchAcknowledged(
    committed: CommittedSosAcknowledgement,
    requestId?: string,
  ): void {
    void this.sendAcknowledged(committed, requestId).catch((error: unknown) => {
      // Transport and SQL errors can echo row or token content; log the type only.
      const errorName = error instanceof Error ? error.name : "UnknownError";
      this.logger.warn(
        `SOS acknowledgment push failed for ${committed.sosEventId}: ${errorName}`,
      );
    });
  }

  private async sendAcknowledged(
    committed: CommittedSosAcknowledgement,
    requestId?: string,
  ) {
    // Checked here so a disabled deployment does not audit every
    // acknowledgment as blocked. Without a database nothing was committed:
    // persistDutyAcknowledgement then reports `accepted` for memory only.
    if (
      !this.driverPushService.isEnabled() ||
      !this.driverSosRepository.isEnabled()
    ) {
      return;
    }
    const { sosEventId, driverId, acknowledgedAt } = committed;

    await this.driverPushService.sendSosAcknowledgement({
      sosEventId,
      driverId,
      acknowledgedAt,
      // Checks only what the push service cannot see; it compares the driver
      // and the acknowledgment time of the returned row itself.
      resolveLatestAcknowledgement: async () => {
        const event = (
          await this.driverSosRepository.reloadEventState(sosEventId)
        )?.event;
        const latest = event?.dutyAcknowledgement;
        if (
          !event ||
          !latest?.acknowledgedAt ||
          latest.acknowledgedByActorId !== committed.acknowledgedByActorId ||
          !PUSHABLE_STATUSES.has(event.status) ||
          event.falseAlarm.dismissed
        ) {
          return null;
        }
        return {
          sosEventId: event.sosEventId,
          driverId: event.driverId,
          acknowledgedAt: latest.acknowledgedAt,
        };
      },
      ...(requestId ? { requestId } : {}),
    });
  }
}
