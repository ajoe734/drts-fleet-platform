import { randomUUID } from "node:crypto";
import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
  forwardRef,
} from "@nestjs/common";
import type {
  AutonomousDispatchOfferResult,
  AutonomousDispatchTimeoutCommand,
  AutonomousDispatchTimeoutResult,
  ConsumerNotificationOutboxRecord,
  DispatchJobRecord,
  DriverAcceptTaskCommand,
  DriverRejectTaskCommand,
  OwnedOrderRecord,
} from "@drts/contracts";
import { OwnedAutoAcceptCommand } from "../driver-settings/owned-auto-accept";
import { ApiRequestError } from "../../common/api-envelope";
import { OpsDispatchEventsService } from "../../common/ops-dispatch-events.service";
import { IdempotencyService } from "../../common/idempotency";
import {
  DispatchResourceReservationConflictError,
  type DispatchResourceType,
  OwnedMobilityRepository,
} from "./owned-mobility.repository";
import { OwnedMobilityService } from "./owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "./owned-mobility-task-events.service";

export interface AutonomousDispatchReceipt {
  operationKey: string;
  status: "succeeded" | "failed" | "superseded";
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface InMemDispatchReservation {
  reservationId: string;
  resourceType: DispatchResourceType;
  resourceId: string;
  orderId: string;
  assignmentId: string;
  status: "held" | "occupied" | "released";
  expiresAt: string | null;
  version: number;
}

/**
 * SD §7.6: Deterministic Owned Autonomous Dispatch Executor.
 *
 * Implements automated candidate selection, capacity reservation, assignment offer,
 * driver acceptance/rejection, retry rounds, safe timeout fences, and outbox notification.
 *
 * Key guarantees:
 * 1. Generates valid offers/driver tasks without manual ops console dispatch.
 * 2. Distinct operation keys for each stage:
 *    - `order:{orderId}:request_dispatch`
 *    - `job:{jobId}:round:{round}:offer`
 *    - `assignment:{assignmentId}:notify`
 *    - `assignment:{assignmentId}:timeout`
 *    - `assignment:{assignmentId}:reject`
 *    - `assignment:{assignmentId}:accept`
 * 3. Timeout is explicitly bound to target assignmentId, version, and deadline;
 *    late or superseded timeouts are safe no-ops and never release active/new assignments.
 * 4. Two orders competing for the same vehicle/driver are arbitrated by the capacity ledger;
 *    the losing transaction rolls back and deterministically advances to the next candidate.
 */
@Injectable()
export class OwnedAutonomousDispatchExecutorService {
  private readonly logger = new Logger(
    OwnedAutonomousDispatchExecutorService.name,
  );
  private readonly receipts = new Map<string, AutonomousDispatchReceipt>();
  private readonly pendingOperations = new Map<string, Promise<unknown>>();
  private readonly inMemReservations: InMemDispatchReservation[] = [];
  private readonly outboxRecords: ConsumerNotificationOutboxRecord[] = [];

  constructor(
    @Inject(forwardRef(() => OwnedMobilityService))
    private readonly ownedMobilityService: OwnedMobilityService,
    @Optional()
    private readonly ownedMobilityRepository?: OwnedMobilityRepository,
    @Optional()
    private readonly ownedMobilityTaskEventsService?: OwnedMobilityTaskEventsService,
    @Optional()
    private readonly opsDispatchEventsService?: OpsDispatchEventsService,
    @Optional()
    private readonly idempotencyService?: IdempotencyService,
  ) {}

  // A retry can arrive while the next offer is being accepted. Coalesce
  // identical operations until their final receipt is available. Failures
  // without a receipt remain retryable. DB locks still arbitrate other peers.
  private async runOnce<T>(key: string, issue: () => Promise<T>): Promise<T> {
    const receipt = this.getReceipt(key);
    if (receipt) return receipt.result as T;
    const pending = this.pendingOperations.get(key);
    if (pending) return pending as Promise<T>;
    const work = issue();
    this.pendingOperations.set(key, work);
    try {
      return await work;
    } finally {
      this.pendingOperations.delete(key);
    }
  }

  /**
   * SD §7.6 Step 1: Durable order requests dispatch -> creates or retrieves matching job,
   * then immediately triggers the first offer attempt (Round 1).
   */
  async requestDispatch(
    orderId: string,
    options?: { idempotencyKey?: string; requestId?: string },
  ): Promise<AutonomousDispatchOfferResult> {
    const opKey =
      options?.idempotencyKey ?? `order:${orderId}:request_dispatch`;
    return this.runOnce(opKey, () =>
      this.startDispatch(orderId, opKey, options?.requestId),
    );
  }

  private async startDispatch(
    orderId: string,
    opKey: string,
    requestId?: string,
  ) {
    await this.ownedMobilityService.prepareOrderAction({ orderId });
    let job = this.ownedMobilityService.getActiveDispatchJobForOrder(orderId);

    if (!job) {
      const dispatchRes = await this.ownedMobilityService.dispatchOrder(
        orderId,
        { mode: "auto" },
        requestId,
        opKey,
        { required: true, autonomous: true },
      );
      await this.ownedMobilityService.prepareOrderAction({ orderId });
      job = this.ownedMobilityService.requireDispatchJob(
        dispatchRes.dispatchJobId,
      );
    }

    const offerResult = await this.executeOfferRound(orderId, {
      round: 1,
      ...(requestId ? { requestId } : {}),
    });

    this.recordReceipt(
      opKey,
      offerResult.status === "no_supply"
        ? "failed"
        : offerResult.status === "terminal"
          ? "superseded"
          : "succeeded",
      { orderId, mode: "auto" },
      offerResult as unknown as Record<string, unknown>,
    );

    return offerResult;
  }

  /**
   * SD §7.6 Step 2: Executes an offer round. Selects top candidate, acquires capacity
   * reservations (driver + vehicle in fixed order), persists assignment + driver task,
   * writes notification outbox, and returns offer result.
   * If a reservation conflict occurs, rolls back and tries the next candidate.
   */
  async executeOfferRound(
    orderId: string,
    options?: {
      round?: number;
      excludedDriverIds?: string[];
      requestId?: string;
    },
  ): Promise<AutonomousDispatchOfferResult> {
    const round = options?.round ?? 1;
    const order = this.ownedMobilityService.requireOrder(orderId);
    const job =
      this.ownedMobilityService.getActiveDispatchJobForOrder(orderId) ??
      this.ownedMobilityService.getLatestDispatchJobForOrder(orderId);

    if (!job) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "DISPATCH_JOB_NOT_FOUND",
        `Active dispatch job for order ${orderId} was not found.`,
        { orderId },
      );
    }

    const offerOpKey = `job:${job.dispatchJobId}:round:${round}:offer`;
    return this.runOnce(offerOpKey, () =>
      this.issueOffer(order, job, round, offerOpKey, options),
    );
  }

  private async issueOffer(
    order: OwnedOrderRecord,
    job: DispatchJobRecord,
    round: number,
    offerOpKey: string,
    options?: { excludedDriverIds?: string[]; requestId?: string },
  ): Promise<AutonomousDispatchOfferResult> {
    const { orderId } = order;
    // Check if there is already an active assignment
    const activeAssignment =
      this.ownedMobilityService.getActiveDispatchAssignmentForOrder(orderId);

    if (activeAssignment) {
      if (activeAssignment.status === "accepted") {
        const result: AutonomousDispatchOfferResult = {
          status: "already_assigned",
          orderId,
          dispatchJobId: job.dispatchJobId,
          round,
          assignmentId: activeAssignment.assignmentId,
          taskId: activeAssignment.taskId,
          driverId: activeAssignment.driverId,
          vehicleId: activeAssignment.vehicleId,
          acceptanceDeadline: activeAssignment.acceptanceDeadline ?? null,
          operationKey: offerOpKey,
        };
        return result;
      }

      if (activeAssignment.status === "assigned") {
        const task = this.ownedMobilityService.getActiveDriverTaskForAssignment(
          activeAssignment.assignmentId,
        );
        const result: AutonomousDispatchOfferResult = {
          status: "offered",
          orderId,
          dispatchJobId: job.dispatchJobId,
          round,
          assignmentId: activeAssignment.assignmentId,
          taskId: task?.taskId ?? null,
          driverId: activeAssignment.driverId,
          vehicleId: activeAssignment.vehicleId,
          acceptanceDeadline: activeAssignment.acceptanceDeadline ?? null,
          etaMinutes: job.latestEtaMinutes ?? null,
          operationKey: offerOpKey,
        };
        return result;
      }
    }

    const guard = this.ownedMobilityService.dispatchGuard(order, job);
    // List and filter candidates
    const allCandidates = ["no_supply", "failed", "queued"].includes(job.status)
      ? []
      : await this.ownedMobilityService.listEligibleDispatchCandidatesForOrder(
          orderId,
        );
    guard();
    const excluded = new Set(options?.excludedDriverIds ?? []);
    const availableCandidates = allCandidates.filter(
      (c) => !excluded.has(c.driverId),
    );

    if (availableCandidates.length === 0) {
      await this.ownedMobilityService.completeAutonomousNoSupply(
        orderId,
        job.dispatchJobId,
        "no_eligible_candidate",
        options?.requestId,
      );

      const exhaustedResult: AutonomousDispatchOfferResult = {
        status: "no_supply",
        orderId,
        dispatchJobId: job.dispatchJobId,
        round,
        candidateCount: 0,
        operationKey: offerOpKey,
      };

      this.recordReceipt(
        offerOpKey,
        "failed",
        { orderId, round, reason: "candidates_exhausted" },
        exhaustedResult as unknown as Record<string, unknown>,
      );

      return exhaustedResult;
    }

    // Try candidates in order
    let reservationConflict = false;
    for (const candidate of availableCandidates) {
      let provisionalReservation: { reservationId: string } | null = null;
      let createdAssignmentId: string | null = null;
      const previousOrderSnapshot = { ...order };
      const previousJobSnapshot = job ? { ...job } : undefined;

      try {
        // SD §7.6: In non-DB mode, pre-reserve driver and vehicle capacity before creating assignment
        // so that (1) capacity conflict is caught before any mutating side effects, and
        // (2) concurrent requests cannot race to pick the same candidate.
        if (!this.ownedMobilityRepository?.isEnabled()) {
          provisionalReservation = this.preReserveInMem(
            order.orderId,
            candidate.driverId,
            candidate.vehicleId,
          );
        }

        const assignmentResult =
          await this.ownedMobilityService.createDispatchAssignment(
            job,
            order,
            candidate.vehicleId,
            candidate.driverId,
            null,
            options?.requestId,
            { dispatchAttemptSequence: round },
          );

        const assignment = this.ownedMobilityService.requireAssignment(
          assignmentResult.assignmentId,
        );
        const task = this.ownedMobilityService.requireTask(
          assignmentResult.taskId,
        );

        if (
          this.ownedMobilityService.getActiveDispatchAssignmentForOrder(orderId)
            ?.assignmentId !== assignment.assignmentId ||
          assignment.status !== "assigned" ||
          task.status !== "pending_acceptance"
        ) {
          throw new ApiRequestError(
            409,
            "DISPATCH_ROUND_SUPERSEDED",
            "The assignment was closed before notification.",
          );
        }
        createdAssignmentId = assignment.assignmentId;

        // In-memory reservation ledger: bind provisional reservation to actual assignment
        if (
          !this.ownedMobilityRepository?.isEnabled() &&
          provisionalReservation
        ) {
          this.bindProvisionalInMem(
            provisionalReservation.reservationId,
            assignment.assignmentId,
            assignment.acceptanceDeadline,
          );
        }

        // SD §7.6: Outbox record with dedicated notify operation key
        const outboxId = randomUUID();
        const notifyOpKey = `assignment:${assignment.assignmentId}:notify`;
        const outboxRecord: ConsumerNotificationOutboxRecord = {
          outboxId,
          orderId: order.orderId,
          passengerSubjectRef: `driver:${candidate.driverId}`,
          eventType: "assignment_disclosure_ready",
          assignmentVersion: round,
          payload: {
            operationKey: notifyOpKey,
            assignmentId: assignment.assignmentId,
            taskId: task.taskId,
            driverId: candidate.driverId,
            vehicleId: candidate.vehicleId,
            acceptanceDeadline: assignment.acceptanceDeadline ?? null,
            round,
          },
          status: "pending",
          attemptCount: 0,
          nextAttemptAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          deliveredAt: null,
        };

        this.recordOutbox(outboxRecord);
        this.recordReceipt(
          notifyOpKey,
          "succeeded",
          { assignmentId: assignment.assignmentId },
          { outboxId, status: "queued" },
        );

        let offerResult: AutonomousDispatchOfferResult = {
          status: "offered",
          orderId: order.orderId,
          dispatchJobId: job.dispatchJobId,
          round,
          assignmentId: assignment.assignmentId,
          taskId: task.taskId,
          driverId: candidate.driverId,
          vehicleId: candidate.vehicleId,
          acceptanceDeadline: assignment.acceptanceDeadline ?? null,
          etaMinutes: candidate.etaMinutes ?? null,
          candidateCount: availableCandidates.length,
          operationKey: offerOpKey,
          outboxId,
        };

        // Only a new offer may trigger acceptance. Use this executor's
        // reservation ledger and write the final status to both receipts.
        await this.tryAutoAcceptOffer(offerResult, options?.requestId);
        // The assignment has committed. A reconciliation failure must never
        // roll it back in memory or overwrite a newer command's projection.
        createdAssignmentId = null;
        if (this.ownedMobilityRepository?.isEnabled()) {
          await this.ownedMobilityService.prepareOrderAction({ orderId });
        }
        // Only release this attempt's reservation. The response and both
        // receipts must describe the winner, never a closed offer.
        const active =
          this.ownedMobilityService.getActiveDispatchAssignmentForOrder(
            orderId,
          );
        if (active?.assignmentId !== assignment.assignmentId) {
          if (provisionalReservation)
            this.releaseInMem(assignment.assignmentId);
          const current = this.ownedMobilityService.requireOrder(orderId);
          offerResult = active
            ? {
                status:
                  active.status === "accepted" ? "already_assigned" : "offered",
                orderId,
                dispatchJobId: active.dispatchJobId,
                round: active.assignmentVersion ?? round,
                assignmentId: active.assignmentId,
                taskId: active.taskId,
                driverId: active.driverId,
                vehicleId: active.vehicleId,
                acceptanceDeadline: active.acceptanceDeadline ?? null,
                operationKey: offerOpKey,
              }
            : {
                status: ["cancelled", "completed"].includes(current.status)
                  ? "terminal"
                  : "no_supply",
                orderId,
                dispatchJobId: job.dispatchJobId,
                round,
                operationKey: offerOpKey,
              };
        } else if (active.status === "accepted") {
          offerResult.status = "already_assigned";
          if (provisionalReservation) this.occupyInMem(assignment.assignmentId);
        }

        this.recordReceipt(
          offerOpKey,
          active?.assignmentId === assignment.assignmentId
            ? "succeeded"
            : "superseded",
          {
            round,
            driverId: candidate.driverId,
            vehicleId: candidate.vehicleId,
          },
          offerResult as unknown as Record<string, unknown>,
        );

        return offerResult;
      } catch (error) {
        if (provisionalReservation) {
          this.releaseProvisionalInMem(provisionalReservation.reservationId);
        }
        if (createdAssignmentId) {
          this.ownedMobilityService.rollbackDispatchAssignmentInMem?.(
            createdAssignmentId,
            previousOrderSnapshot,
            previousJobSnapshot,
          );
        }
        // The assignment transaction has rolled back (or the provisional
        // pair above was released). Only retry a pre-commit eligibility
        // change, never a failure to read the authoritative settings.
        if (
          !createdAssignmentId &&
          error instanceof ApiRequestError &&
          error.code === "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT"
        ) {
          continue;
        }
        if (
          error instanceof DispatchResourceReservationConflictError ||
          (error as { name?: string })?.name ===
            "DispatchResourceReservationConflictError" ||
          (error as { code?: string })?.code ===
            "DISPATCH_RESOURCE_RESERVATION_CONFLICT"
        ) {
          this.logger.warn(
            `Resource reservation conflict on driver ${candidate.driverId} / vehicle ${candidate.vehicleId}; rolling back and trying next candidate`,
          );
          reservationConflict = true;
          continue;
        }
        throw error;
      }
    }

    // Capacity may have changed after matching; persist the original policy
    // before acknowledging the exhausted round or completing its work item.
    const reason = reservationConflict
      ? "reservation_conflicts_exhausted"
      : "no_eligible_candidate";
    await this.ownedMobilityService.completeAutonomousNoSupply(
      orderId,
      job.dispatchJobId,
      reason,
      options?.requestId,
    );

    const noSupplyResult: AutonomousDispatchOfferResult = {
      status: "no_supply",
      orderId,
      dispatchJobId: job.dispatchJobId,
      round,
      candidateCount: 0,
      operationKey: offerOpKey,
    };

    this.recordReceipt(
      offerOpKey,
      "failed",
      { orderId, round, reason },
      noSupplyResult as unknown as Record<string, unknown>,
    );

    return noSupplyResult;
  }

  private async tryAutoAcceptOffer(
    offer: AutonomousDispatchOfferResult,
    requestId?: string,
  ) {
    const { assignmentId, taskId, driverId } = offer;
    if (!assignmentId || !taskId || !driverId || !offer.outboxId) return;
    const operationKey = `assignment:${assignmentId}:auto_accept`;
    if (
      this.getReceipt(operationKey) ||
      this.getReceipt(`assignment:${assignmentId}:accept`)
    )
      return;
    let accepted = false;
    try {
      if (
        !(await this.ownedMobilityService.hasOwnedAutoAcceptConsent(driverId))
      )
        return;
      await this.handleDriverAccept(
        taskId,
        new OwnedAutoAcceptCommand({ ...offer }),
        requestId ? { requestId } : {},
      );
      accepted = true;
    } catch (error) {
      // A lost race or unavailable authority must not roll back a committed
      // offer, release its capacity or issue another notification.
      if (
        !(
          error instanceof ApiRequestError &&
          error.code === "AUTO_ACCEPT_INELIGIBLE"
        )
      )
        this.logger.warn(
          `Automatic acceptance skipped for ${assignmentId}: ${error instanceof ApiRequestError ? error.code : "authority unavailable"}`,
        );
    } finally {
      this.recordReceipt(
        operationKey,
        accepted ? "succeeded" : "superseded",
        { taskId },
        { status: accepted ? "accepted" : "skipped" },
      );
    }
  }

  /**
   * SD §7.6 Step 3: Driver accepts task.
   * Atomic transition: task accepted, assignment accepted, order driver_accepted,
   * reservation transitions from held -> occupied.
   */
  async handleDriverAccept(
    taskId: string,
    command: DriverAcceptTaskCommand,
    options?: { requestId?: string },
  ): Promise<{
    status: "accepted";
    assignmentId: string;
    taskId: string;
    acceptedAt: string;
  }> {
    const task = this.ownedMobilityService.getDriverTask(taskId);
    const assignment = this.ownedMobilityService.requireAssignment(
      task.assignmentId,
    );
    const acceptOpKey = `assignment:${assignment.assignmentId}:accept`;

    const existingReceipt = this.getReceipt(acceptOpKey);
    if (existingReceipt) {
      return existingReceipt.result as unknown as {
        status: "accepted";
        assignmentId: string;
        taskId: string;
        acceptedAt: string;
      };
    }

    await this.ownedMobilityService.acceptDriverTask(
      taskId,
      command,
      options?.requestId,
    );

    if (!this.ownedMobilityRepository?.isEnabled()) {
      this.occupyInMem(assignment.assignmentId);
    }

    const result = {
      status: "accepted" as const,
      assignmentId: assignment.assignmentId,
      taskId,
      acceptedAt: command.acceptedAt,
    };

    this.recordReceipt(
      acceptOpKey,
      "succeeded",
      { taskId, acceptedAt: command.acceptedAt },
      result,
    );

    return result;
  }

  /**
   * SD §7.6 Step 4: Driver rejects task.
   * Atomically releases reservation, records reject, and automatically retries next offer round.
   */
  async handleDriverReject(
    taskId: string,
    command: DriverRejectTaskCommand,
    options?: { requestId?: string },
  ): Promise<{
    status: "rejected";
    assignmentId: string;
    taskId: string;
    nextRound: number;
    nextOffer: AutonomousDispatchOfferResult;
  }> {
    const task = this.ownedMobilityService.getDriverTask(taskId);
    const assignment = this.ownedMobilityService.requireAssignment(
      task.assignmentId,
    );
    const rejectOpKey = `assignment:${assignment.assignmentId}:reject`;

    return this.runOnce(rejectOpKey, async () => {
      await this.ownedMobilityService.applyDriverRejection(
        taskId,
        command,
        options?.requestId,
      );

      if (!this.ownedMobilityRepository?.isEnabled()) {
        this.releaseInMem(assignment.assignmentId);
      }

      const currentRound = assignment.assignmentVersion ?? 1;
      const nextRound = currentRound + 1;

      // SD §7.6: Accumulate all rejected/cancelled drivers for this job across rounds
      const priorAssignments =
        this.ownedMobilityService.getDispatchAssignmentsForOrder(task.orderId);
      const excludedDriverIds = [
        ...new Set([
          task.driverId,
          ...priorAssignments
            .filter((a) => ["rejected", "cancelled"].includes(a.status))
            .map((a) => a.driverId),
        ]),
      ];

      // Trigger next round with rejected drivers excluded
      const nextOffer = await this.executeOfferRound(task.orderId, {
        round: nextRound,
        excludedDriverIds,
        ...(options?.requestId ? { requestId: options.requestId } : {}),
      });

      const result = {
        status: "rejected" as const,
        assignmentId: assignment.assignmentId,
        taskId,
        nextRound,
        nextOffer,
      };

      this.recordReceipt(
        rejectOpKey,
        "succeeded",
        { taskId, reasonCode: command.reasonCode },
        result as unknown as Record<string, unknown>,
      );

      return result;
    });
  }

  /**
   * SD §7.6 Timeout Fence:
   * "Timeout 必須是具體 offer 的 command，攜 targetJobId、round、assignmentId、assignmentVersion、acceptanceDeadline。
   *  交易內重驗該 offer 仍是目前有效且 pending_acceptance、期限已到；已 accepted／替代／終態則回原 receipt 或 superseded/no_op。
   *  不能直接沿用 handleDispatchTimeout(orderId) 再尋找最新 assignment 取消，因為那會讓 A 的舊 timer 取消 B 或已接單的 A。"
   */
  async handleOfferTimeout(
    command: AutonomousDispatchTimeoutCommand,
  ): Promise<AutonomousDispatchTimeoutResult> {
    const timeoutOpKey = `assignment:${command.targetAssignmentId}:timeout`;
    return this.runOnce(timeoutOpKey, () =>
      this.expireAndRetry(command, timeoutOpKey),
    );
  }

  private async expireAndRetry(
    command: AutonomousDispatchTimeoutCommand,
    timeoutOpKey: string,
  ): Promise<AutonomousDispatchTimeoutResult> {
    const currentAssignment =
      this.ownedMobilityService.getActiveDispatchAssignmentForOrder(
        command.orderId,
      );

    // 1. Check if the target assignment was already superseded by another assignment
    if (
      !currentAssignment ||
      currentAssignment.assignmentId !== command.targetAssignmentId
    ) {
      const result: AutonomousDispatchTimeoutResult = {
        outcome: "superseded_or_no_op",
        reason: "superseded_by_newer_assignment",
        orderId: command.orderId,
        targetAssignmentId: command.targetAssignmentId,
      };
      this.recordReceipt(
        timeoutOpKey,
        "superseded",
        command as unknown as Record<string, unknown>,
        result as unknown as Record<string, unknown>,
      );
      return result;
    }

    // 2. Check if the target assignment was already accepted by the driver
    if (currentAssignment.status === "accepted") {
      const result: AutonomousDispatchTimeoutResult = {
        outcome: "superseded_or_no_op",
        reason: "offer_already_accepted",
        orderId: command.orderId,
        targetAssignmentId: command.targetAssignmentId,
      };
      this.recordReceipt(
        timeoutOpKey,
        "superseded",
        command as unknown as Record<string, unknown>,
        result as unknown as Record<string, unknown>,
      );
      return result;
    }

    // 3. Check if target assignment is no longer in pending 'assigned' state
    if (currentAssignment.status !== "assigned") {
      const result: AutonomousDispatchTimeoutResult = {
        outcome: "superseded_or_no_op",
        reason: "offer_already_closed",
        orderId: command.orderId,
        targetAssignmentId: command.targetAssignmentId,
      };
      this.recordReceipt(
        timeoutOpKey,
        "superseded",
        command as unknown as Record<string, unknown>,
        result as unknown as Record<string, unknown>,
      );
      return result;
    }

    // A malformed timer must not consume the receipt for the actual deadline.
    // The locked transition checks these fields again for other instances.
    if (
      currentAssignment.assignmentVersion != null &&
      (currentAssignment.dispatchJobId !== command.targetJobId ||
        currentAssignment.assignmentVersion !== command.round ||
        currentAssignment.assignmentVersion !==
          (command.assignmentVersion ?? command.round) ||
        currentAssignment.acceptanceDeadline !== command.acceptanceDeadline)
    ) {
      return {
        outcome: "superseded_or_no_op",
        reason: "offer_changed",
        orderId: command.orderId,
        targetAssignmentId: command.targetAssignmentId,
      };
    }
    const deadlineMs = Date.parse(command.acceptanceDeadline);
    if (!Number.isFinite(deadlineMs) || Date.now() < deadlineMs) {
      return {
        outcome: "not_expired",
        orderId: command.orderId,
        targetAssignmentId: command.targetAssignmentId,
      };
    }

    // The transition rechecks the actual job, round, deadline and pending
    // assignment under the same locks used by the driver response.
    const timeoutOutcome =
      await this.ownedMobilityService.handleDispatchTimeout(
        command.orderId,
        "acceptance_timeout",
        command.requestId,
        { targetAssignmentId: command.targetAssignmentId, retryOffer: command },
      );

    if (timeoutOutcome.escalationAction === "superseded") {
      const result: AutonomousDispatchTimeoutResult = {
        outcome: "superseded_or_no_op",
        reason: "offer_already_closed",
        orderId: command.orderId,
        targetAssignmentId: command.targetAssignmentId,
      };
      this.recordReceipt(
        timeoutOpKey,
        "superseded",
        command as unknown as Record<string, unknown>,
        result as unknown as Record<string, unknown>,
      );
      return result;
    }

    if (!this.ownedMobilityRepository?.isEnabled()) {
      this.releaseInMem(command.targetAssignmentId);
    }

    const nextRound = (command.assignmentVersion ?? command.round) + 1;
    const priorAssignments =
      this.ownedMobilityService.getDispatchAssignmentsForOrder(command.orderId);
    const excludedDriverIds = [
      ...new Set([
        currentAssignment.driverId,
        ...priorAssignments
          .filter((a) => ["rejected", "cancelled"].includes(a.status))
          .map((a) => a.driverId),
      ]),
    ];

    const nextOffer = await this.executeOfferRound(command.orderId, {
      round: nextRound,
      excludedDriverIds,
      ...(command.requestId ? { requestId: command.requestId } : {}),
    });

    const result: AutonomousDispatchTimeoutResult = {
      outcome: "timed_out_and_retried",
      orderId: command.orderId,
      targetAssignmentId: command.targetAssignmentId,
      nextRound,
      nextOffer,
    };

    this.recordReceipt(
      timeoutOpKey,
      "succeeded",
      command as unknown as Record<string, unknown>,
      result as unknown as Record<string, unknown>,
    );

    return result;
  }

  // --- Receipts & Operation Keys ---

  getReceipt(operationKey: string): AutonomousDispatchReceipt | null {
    return this.receipts.get(operationKey) ?? null;
  }

  recordReceipt(
    operationKey: string,
    status: "succeeded" | "failed" | "superseded",
    payload: Record<string, unknown>,
    result: Record<string, unknown>,
  ) {
    const now = new Date().toISOString();
    const receipt: AutonomousDispatchReceipt = {
      operationKey,
      status,
      payload,
      result,
      createdAt: now,
      updatedAt: now,
    };
    this.receipts.set(operationKey, receipt);
    return receipt;
  }

  // --- Outbox Management ---

  recordOutbox(record: ConsumerNotificationOutboxRecord) {
    this.outboxRecords.push(record);
  }

  getOutboxRecords(): ConsumerNotificationOutboxRecord[] {
    return [...this.outboxRecords];
  }

  getOutboxRecordByOperationKey(
    operationKey: string,
  ): ConsumerNotificationOutboxRecord | null {
    return (
      this.outboxRecords.find(
        (r) =>
          (r.payload as Record<string, unknown>)?.operationKey === operationKey,
      ) ?? null
    );
  }

  // --- In-Memory Capacity Reservation Ledger (for non-DB/unit modes) ---

  private preReserveInMem(
    orderId: string,
    driverId: string,
    vehicleId: string,
    excludeAssignmentId?: string,
  ): { reservationId: string } {
    const driverConflict = this.inMemReservations.find(
      (r) =>
        r.resourceType === "driver" &&
        r.resourceId === driverId &&
        ["held", "occupied"].includes(r.status) &&
        (!excludeAssignmentId || r.assignmentId !== excludeAssignmentId),
    );
    if (driverConflict) {
      throw new DispatchResourceReservationConflictError("driver", driverId);
    }

    const vehicleConflict = this.inMemReservations.find(
      (r) =>
        r.resourceType === "vehicle" &&
        r.resourceId === vehicleId &&
        ["held", "occupied"].includes(r.status) &&
        (!excludeAssignmentId || r.assignmentId !== excludeAssignmentId),
    );
    if (vehicleConflict) {
      throw new DispatchResourceReservationConflictError("vehicle", vehicleId);
    }

    const reservationGroupId = randomUUID();
    this.inMemReservations.push({
      reservationId: randomUUID(),
      resourceType: "driver",
      resourceId: driverId,
      orderId,
      assignmentId: `provisional:${reservationGroupId}`,
      status: "held",
      expiresAt: null,
      version: 1,
    });
    this.inMemReservations.push({
      reservationId: randomUUID(),
      resourceType: "vehicle",
      resourceId: vehicleId,
      orderId,
      assignmentId: `provisional:${reservationGroupId}`,
      status: "held",
      expiresAt: null,
      version: 1,
    });

    return { reservationId: reservationGroupId };
  }

  private bindProvisionalInMem(
    provisionalId: string,
    assignmentId: string,
    expiresAt?: string | null,
  ) {
    const provisionalKey = `provisional:${provisionalId}`;
    for (const r of this.inMemReservations) {
      if (r.assignmentId === provisionalKey) {
        r.assignmentId = assignmentId;
        r.expiresAt = expiresAt ?? null;
      }
    }
  }

  private releaseProvisionalInMem(provisionalId: string) {
    const provisionalKey = `provisional:${provisionalId}`;
    for (let i = this.inMemReservations.length - 1; i >= 0; i--) {
      if (this.inMemReservations[i]?.assignmentId === provisionalKey) {
        this.inMemReservations.splice(i, 1);
      }
    }
  }

  private reserveInMem(
    orderId: string,
    assignmentId: string,
    driverId: string,
    vehicleId: string,
    expiresAt?: string | null,
  ) {
    const provisional = this.preReserveInMem(
      orderId,
      driverId,
      vehicleId,
      assignmentId,
    );
    this.bindProvisionalInMem(
      provisional.reservationId,
      assignmentId,
      expiresAt,
    );
  }

  private occupyInMem(assignmentId: string) {
    for (const r of this.inMemReservations) {
      if (r.assignmentId === assignmentId && r.status === "held") {
        r.status = "occupied";
        r.version += 1;
      }
    }
  }

  private releaseInMem(assignmentId: string) {
    for (const r of this.inMemReservations) {
      if (
        r.assignmentId === assignmentId &&
        ["held", "occupied"].includes(r.status)
      ) {
        r.status = "released";
        r.version += 1;
      }
    }
  }

  getInMemReservations(): InMemDispatchReservation[] {
    return [...this.inMemReservations];
  }
}
