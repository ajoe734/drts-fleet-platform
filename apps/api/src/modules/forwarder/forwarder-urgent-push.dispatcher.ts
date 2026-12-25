import { Injectable, Logger } from "@nestjs/common";

import type {
  DriverOpsInstruction,
  ForwardedOrderRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import {
  DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS,
  DriverPushService,
  type DriverTaskOfferSnapshot,
} from "../driver-profile/driver-push.service";
import { deriveDriverOpsInstructions } from "../incident/driver-ops-instruction";
import {
  ForwarderRepository,
  resolveEffectiveForwardedOfferEpoch,
} from "./forwarder.repository";

/**
 * Every write stamps the order at least 1 ms after the previous one, so writes
 * within the same millisecond store it slightly ahead of the clock. A larger
 * lead is not caused by that and stays for the push service to refuse.
 */
const MAX_MONOTONIC_LEAD_MS = 1_000;

export interface ForwardedOrderPush {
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
 * Hands a newly committed broadcast, platform cancellation or lost race to the
 * urgent driver push service. Callers invoke it only after COMMIT; delivery is
 * best effort and never reports back into the write that triggered it.
 */
@Injectable()
export class ForwarderUrgentPushDispatcher {
  private readonly logger = new Logger(ForwarderUrgentPushDispatcher.name);

  constructor(
    private readonly driverPushService: DriverPushService,
    private readonly forwarderRepository: ForwarderRepository,
  ) {}

  dispatchTaskOffered(push: ForwardedOrderPush): void {
    this.dispatch(push, (driverId) => this.sendTaskOffered(driverId, push));
  }

  dispatchTerminalStatus(push: ForwardedOrderPush): void {
    this.dispatch(push, (driverId) => this.sendTerminalStatus(driverId, push));
  }

  private dispatch(
    push: ForwardedOrderPush,
    send: (driverId: string) => Promise<void>,
  ): void {
    const sendIfEnabled = async (driverId: string) => {
      // Checked here so a disabled deployment does not audit every order as
      // blocked. Without a database there is no committed order to re-read.
      if (
        this.driverPushService.isEnabled() &&
        this.forwarderRepository.isEnabled()
      )
        await send(driverId);
    };
    // A broadcast command may name the same driver twice.
    for (const driverId of new Set(push.driverIds)) {
      void sendIfEnabled(driverId).catch((error: unknown) => {
        // Transport and SQL errors can echo row or token content; log the type only.
        const errorName = error instanceof Error ? error.name : "UnknownError";
        this.logger.warn(
          `Forwarded order push failed for ${push.order.mirrorOrderId}: ${errorName}`,
        );
      });
    }
  }

  /**
   * Same `driver.task.offered.v1` event as an owned assignment. Every broadcast
   * opens a new offer epoch, which stands in for the assignment id.
   */
  private async sendTaskOffered(driverId: string, push: ForwardedOrderPush) {
    const { order, requestId } = push;
    const offerEpoch = resolveEffectiveForwardedOfferEpoch(order);
    const assignedAt = this.resolveEffectiveAt(order);
    const offer: DriverTaskOfferSnapshot = {
      driverId,
      taskId: order.mirrorOrderId,
      orderId: order.mirrorOrderId,
      assignmentId: `${order.mirrorOrderId}:${offerEpoch}`,
      assignedAt,
      // Platforms give no acceptance deadline, so the notice expires like any
      // other urgent push. The offer itself stays open.
      acceptanceDeadline: new Date(
        Date.parse(assignedAt) + DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS * 1000,
      ).toISOString(),
    };

    await this.driverPushService.sendTaskOffer({
      ...offer,
      resolveLatestOffer: async () => {
        const stored = await this.forwarderRepository.findOrderByMirrorId(
          order.mirrorOrderId,
        );
        // Another driver's reject rewrites the order without ending this round,
        // so compare the round and what this driver may still do.
        return stored &&
          resolveEffectiveForwardedOfferEpoch(stored) === offerEpoch &&
          push.toTaskView(stored, driverId)?.allowedActions.includes("accept")
          ? offer
          : null;
      },
      ...(requestId ? { requestId } : {}),
    });
  }

  private async sendTerminalStatus(driverId: string, push: ForwardedOrderPush) {
    const { order, requestId } = push;
    // Fixed once per send: the push service refuses a future instruction and
    // requires the re-read one to carry the same effective time.
    const effectiveAt = this.resolveEffectiveAt(order);
    const instruction = this.deriveInstruction(
      driverId,
      order,
      push,
      effectiveAt,
    );
    if (!instruction) return;

    await this.driverPushService.sendUrgentInstruction({
      driverId,
      instruction,
      resolveLatestInstruction: async (query) => {
        const stored = await this.forwarderRepository.findOrderByMirrorId(
          order.mirrorOrderId,
        );
        // Any later write replaces the version this push is about.
        if (stored?.updatedAt !== order.updatedAt) return { instruction: null };
        return {
          instruction: this.deriveInstruction(
            query.driverId,
            stored,
            push,
            effectiveAt,
          ),
        };
      },
      ...(requestId ? { requestId } : {}),
    });
  }

  private resolveEffectiveAt(order: ForwardedOrderRecord): string {
    const nowMs = Date.now();
    const leadMs = Date.parse(order.updatedAt) - nowMs;
    return leadMs > 0 && leadMs <= MAX_MONOTONIC_LEAD_MS
      ? new Date(nowMs).toISOString()
      : order.updatedAt;
  }

  private deriveInstruction(
    driverId: string,
    order: ForwardedOrderRecord,
    push: ForwardedOrderPush,
    effectiveAt: string,
  ): DriverOpsInstruction | null {
    const view = push.toTaskView(order, driverId);
    if (!view) return null;
    return (
      deriveDriverOpsInstructions({
        driverId,
        tasks: [{ ...view, updatedAt: effectiveAt }],
        audience: "driver",
      }).find((instruction) => instruction.kind === push.order.status) ?? null
    );
  }
}
