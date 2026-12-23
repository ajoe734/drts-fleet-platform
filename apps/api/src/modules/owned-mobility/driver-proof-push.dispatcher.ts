import { Injectable, Logger } from "@nestjs/common";

import type { DriverOpsInstruction, DriverTaskRecord } from "@drts/contracts";

import { DriverPushService } from "../driver-profile/driver-push.service";
import { deriveDriverOpsInstructions } from "../incident/driver-ops-instruction";
import { OwnedMobilityRepository } from "./owned-mobility.repository";

/**
 * Keeps a task started within the same second slightly ahead of the clock
 * deliverable; a larger lead stays for the push service to refuse.
 */
const MAX_MONOTONIC_LEAD_MS = 1_000;

/**
 * Hands a newly committed proof_pending transition to the urgent driver push
 * service. Callers invoke it only after COMMIT; delivery is best effort and
 * never alters the completion response or error that triggered it.
 */
@Injectable()
export class DriverProofPushDispatcher {
  private readonly logger = new Logger(DriverProofPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly ownedMobilityRepository: OwnedMobilityRepository,
  ) {}

  dispatchProofRequired(
    task: DriverTaskRecord,
    eventOccurredAt: string,
    requestId?: string,
  ): void {
    const snapshot = { ...task };
    void this.sendProofRequired(snapshot, eventOccurredAt, requestId).catch(
      (error: unknown) => {
        // Transport and SQL errors can echo row or token content; log the type only.
        const errorName = error instanceof Error ? error.name : "UnknownError";
        this.logger.warn(
          `Proof required push failed for ${snapshot.taskId}: ${errorName}`,
        );
      },
    );
  }

  private async sendProofRequired(
    task: DriverTaskRecord,
    eventOccurredAt: string,
    requestId?: string,
  ) {
    // Checked here so a disabled deployment does not audit every transition as
    // blocked. Without a database there is no committed task to re-read.
    if (
      !this.driverPushService.isEnabled() ||
      !this.ownedMobilityRepository.isEnabled()
    ) {
      return;
    }

    const driverId = task.driverId;
    if (!driverId || task.status !== "proof_pending") return;

    const rawEffectiveAt = task.startedAt ?? task.acceptedAt ?? eventOccurredAt;
    // Fixed once per send: the push service refuses a future instruction and
    // requires the re-read one to carry the same effective time.
    const effectiveAt = this.resolveEffectiveAt(rawEffectiveAt);
    const instruction = this.deriveProofRequired(
      driverId,
      task,
      rawEffectiveAt,
      effectiveAt,
      eventOccurredAt,
    );
    if (!instruction) return;

    await this.driverPushService.sendUrgentInstruction({
      driverId,
      instruction,
      resolveLatestInstruction: async (query) => {
        const stored = await this.ownedMobilityRepository.findDriverTaskForRead(
          task.taskId,
        );
        if (
          !stored ||
          stored.status !== "proof_pending" ||
          stored.driverId !== driverId
        ) {
          return { instruction: null };
        }
        return {
          instruction: this.deriveProofRequired(
            query.driverId,
            stored,
            rawEffectiveAt,
            effectiveAt,
            eventOccurredAt,
          ),
          eventOccurredAt,
        };
      },
      ...(requestId ? { requestId } : {}),
    });
  }

  private resolveEffectiveAt(rawEffectiveAt: string): string {
    const nowMs = Date.now();
    const leadMs = Date.parse(rawEffectiveAt) - nowMs;
    return leadMs > 0 && leadMs <= MAX_MONOTONIC_LEAD_MS
      ? new Date(nowMs).toISOString()
      : rawEffectiveAt;
  }

  private deriveProofRequired(
    driverId: string,
    task: DriverTaskRecord,
    rawEffectiveAt: string,
    effectiveAt: string,
    eventOccurredAt: string,
  ): DriverOpsInstruction | null {
    const targetRawEffectiveAt =
      task.startedAt ?? task.acceptedAt ?? eventOccurredAt;
    const effectiveTask =
      effectiveAt !== rawEffectiveAt && targetRawEffectiveAt === rawEffectiveAt
        ? { ...task, startedAt: effectiveAt }
        : task;
    return (
      deriveDriverOpsInstructions({
        driverId,
        ownedTasks: [effectiveTask],
        nowIso: eventOccurredAt,
        audience: "driver",
      }).find((instruction) => instruction.kind === "proof_required") ?? null
    );
  }
}
