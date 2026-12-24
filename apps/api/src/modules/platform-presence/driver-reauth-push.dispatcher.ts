import { Injectable, Logger } from "@nestjs/common";

import type {
  DriverOpsInstruction,
  PlatformPresenceRecord,
} from "@drts/contracts";

import { DriverPushService } from "../driver-profile/driver-push.service";
import { deriveDriverOpsInstructions } from "../incident/driver-ops-instruction";
import { PlatformPresenceRepository } from "./platform-presence.repository";

/**
 * Hands a newly stored re-auth requirement to the urgent driver push service.
 * Callers invoke it only after the write succeeded; delivery is best effort and
 * never reports back into the presence write that triggered it.
 */
@Injectable()
export class DriverReauthPushDispatcher {
  private readonly logger = new Logger(DriverReauthPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly presenceRepository: PlatformPresenceRepository,
  ) {}

  /** `writtenAt` is the application time of the write that returned `saved`. */
  dispatchIfStarted(saved: PlatformPresenceRecord, writtenAt: string): void {
    if (!this.presenceRepository.startedReauthEvent(saved)) return;
    void this.sendReauthRequired(saved, writtenAt).catch((error: unknown) => {
      // Transport and SQL errors can echo row or token content; log the type only.
      const errorName = error instanceof Error ? error.name : "UnknownError";
      this.logger.warn(
        `Reauth push failed for ${saved.platformCode}: ${errorName}`,
      );
    });
  }

  private async sendReauthRequired(
    saved: PlatformPresenceRecord,
    writtenAt: string,
  ) {
    // Checked here so a disabled deployment does not audit every event as blocked.
    if (!this.driverPushService.isEnabled()) return;

    const { driverId, platformCode } = saved;
    const instruction = this.deriveReauthRequired(saved, writtenAt);
    if (!instruction) return;

    await this.driverPushService.sendUrgentInstruction({
      driverId,
      instruction,
      resolveLatestInstruction: async () => {
        const latest = (
          await this.presenceRepository.listByDriver(driverId)
        ).find((presence) => presence.platformCode === platformCode);
        // A renewed token or a new binding resolves this event, even if the
        // account has needed re-auth again since.
        if (
          !latest ||
          !this.presenceRepository.isSameReauthEvent(saved, latest)
        )
          return { instruction: null };
        return {
          instruction: this.deriveReauthRequired(latest, writtenAt),
          presences: [latest],
        };
      },
    });
  }

  /**
   * `updatedAt` moves on every heartbeat and follows the database clock, while
   * the push service matches and expires instructions by `effectiveAt`. The time
   * of the write that started the event keeps both stable.
   */
  private deriveReauthRequired(
    presence: PlatformPresenceRecord,
    startedAt: string,
  ): DriverOpsInstruction | null {
    return (
      deriveDriverOpsInstructions({
        driverId: presence.driverId,
        presences: [{ ...presence, updatedAt: startedAt }],
        audience: "driver",
      }).find((instruction) => instruction.kind === "reauth_required") ?? null
    );
  }
}
