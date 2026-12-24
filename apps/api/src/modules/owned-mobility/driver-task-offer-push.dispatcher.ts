import { Injectable, Logger } from "@nestjs/common";

import type { DispatchAssignmentRecord, DriverTaskRecord } from "@drts/contracts";

import {
  DriverPushService,
  type DriverTaskOfferSnapshot,
} from "../driver-profile/driver-push.service";
import { OwnedMobilityRepository } from "./owned-mobility.repository";

/**
 * Hands a newly committed owned-order assignment to the urgent driver push
 * service (`driver.task.offered.v1`). Callers invoke it only after COMMIT;
 * delivery is best effort and never alters the assignment response or error.
 */
@Injectable()
export class DriverTaskOfferPushDispatcher {
  private readonly logger = new Logger(DriverTaskOfferPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly ownedMobilityRepository: OwnedMobilityRepository,
  ) {}

  dispatchTaskOffered(
    task: Pick<DriverTaskRecord, "taskId" | "orderId" | "driverId">,
    assignment: Pick<
      DispatchAssignmentRecord,
      "assignmentId" | "createdAt" | "acceptanceDeadline"
    >,
    requestId?: string,
  ): void {
    const offer = {
      driverId: task.driverId,
      taskId: task.taskId,
      orderId: task.orderId,
      assignmentId: assignment.assignmentId,
      assignedAt: assignment.createdAt,
      acceptanceDeadline: assignment.acceptanceDeadline ?? null,
    };
    void this.sendTaskOffered(offer, requestId).catch((error: unknown) => {
      // Transport and SQL errors can echo row or token content; log the type only.
      const errorName = error instanceof Error ? error.name : "UnknownError";
      this.logger.warn(
        `Task offer push failed for ${offer.taskId}: ${errorName}`,
      );
    });
  }

  private async sendTaskOffered(
    offer: Omit<DriverTaskOfferSnapshot, "acceptanceDeadline"> & {
      acceptanceDeadline: string | null;
    },
    requestId?: string,
  ) {
    // Checked here so a disabled deployment does not audit every assignment as
    // blocked. Without a database there is no committed offer to re-read.
    if (
      !this.driverPushService.isEnabled() ||
      !this.ownedMobilityRepository.isEnabled()
    ) {
      return;
    }
    // Legacy offers without a persisted deadline are left to reconciliation.
    if (!offer.driverId || !offer.acceptanceDeadline) return;
    const expected: DriverTaskOfferSnapshot = {
      ...offer,
      acceptanceDeadline: offer.acceptanceDeadline,
    };

    await this.driverPushService.sendTaskOffer({
      ...expected,
      resolveLatestOffer: async () => {
        const [task, assignment] = await Promise.all([
          this.ownedMobilityRepository.findDriverTaskForRead(expected.taskId),
          this.ownedMobilityRepository.findDispatchAssignmentForRead(
            expected.assignmentId,
          ),
        ]);
        if (
          !task ||
          !assignment ||
          task.status !== "pending_acceptance" ||
          task.driverId !== expected.driverId ||
          task.assignmentId !== expected.assignmentId ||
          task.orderId !== expected.orderId ||
          assignment.status !== "assigned" ||
          assignment.driverId !== expected.driverId ||
          assignment.taskId !== expected.taskId ||
          assignment.orderId !== expected.orderId ||
          assignment.createdAt !== expected.assignedAt ||
          !assignment.acceptanceDeadline ||
          !(Date.parse(assignment.acceptanceDeadline) > Date.now())
        ) {
          return null;
        }
        return {
          driverId: assignment.driverId,
          taskId: assignment.taskId,
          orderId: assignment.orderId,
          assignmentId: assignment.assignmentId,
          assignedAt: assignment.createdAt,
          acceptanceDeadline: assignment.acceptanceDeadline,
        };
      },
      ...(requestId ? { requestId } : {}),
    });
  }
}
