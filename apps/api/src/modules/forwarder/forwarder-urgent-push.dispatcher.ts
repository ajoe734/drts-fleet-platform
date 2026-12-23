import { Injectable, Logger } from "@nestjs/common";

import type {
  DriverOpsInstruction,
  ForwardedOrderRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import { DriverPushService } from "../driver-profile/driver-push.service";
import { deriveDriverOpsInstructions } from "../incident/driver-ops-instruction";
import { ForwarderRepository } from "./forwarder.repository";

export interface ForwardedOrderTerminalPush {
  /** The order exactly as committed. */
  order: ForwardedOrderRecord;
  driverIds: readonly string[];
  /** The task view this driver's App would pull, or null when it has none. */
  toTaskView: (
    order: ForwardedOrderRecord,
    driverId: string,
  ) => UnifiedDriverTaskView | null;
  requestId?: string | undefined;
}

/**
 * Hands a newly committed platform cancellation or lost race to the urgent
 * driver push service. Callers invoke it only after COMMIT; delivery is best
 * effort and never reports back into the status sync that triggered it.
 */
@Injectable()
export class ForwarderUrgentPushDispatcher {
  private readonly logger = new Logger(ForwarderUrgentPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly forwarderRepository: ForwarderRepository,
  ) {}

  dispatchTerminalStatus(push: ForwardedOrderTerminalPush): void {
    for (const driverId of push.driverIds) {
      void this.sendTerminalStatus(driverId, push).catch((error: unknown) => {
        // Transport and SQL errors can echo row or token content; log the type only.
        const errorName = error instanceof Error ? error.name : "UnknownError";
        this.logger.warn(
          `Forwarded order push failed for ${push.order.mirrorOrderId}: ${errorName}`,
        );
      });
    }
  }

  private async sendTerminalStatus(
    driverId: string,
    push: ForwardedOrderTerminalPush,
  ) {
    // Checked here so a disabled deployment does not audit every order as
    // blocked. Without a database there is no committed order to re-read.
    if (
      !this.driverPushService.isEnabled() ||
      !this.forwarderRepository.isEnabled()
    )
      return;

    const { order, requestId } = push;
    const instruction = this.deriveInstruction(driverId, order, push);
    if (!instruction) return;

    await this.driverPushService.sendUrgentInstruction({
      driverId,
      instruction,
      resolveLatestInstruction: async (query) => {
        const stored = await this.forwarderRepository.findOrderByMirrorId(
          order.mirrorOrderId,
        );
        return {
          instruction: stored
            ? this.deriveInstruction(query.driverId, stored, push)
            : null,
        };
      },
      ...(requestId ? { requestId } : {}),
    });
  }

  private deriveInstruction(
    driverId: string,
    order: ForwardedOrderRecord,
    push: ForwardedOrderTerminalPush,
  ): DriverOpsInstruction | null {
    const view = push.toTaskView(order, driverId);
    if (!view) return null;
    return (
      deriveDriverOpsInstructions({
        driverId,
        tasks: [view],
        audience: "driver",
      }).find((instruction) => instruction.kind === push.order.status) ?? null
    );
  }
}
