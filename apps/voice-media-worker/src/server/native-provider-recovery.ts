import { randomUUID } from "node:crypto";
import {
  VOICE_AGENT_TOOL_REGISTRY,
  voiceDialogueSnapshotContentSchema,
  voiceToolExecutionResultSchema,
  type VoiceAgentToolCall,
  type VoiceDialogueSnapshotContent,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../providers/native-voice/duplex-transport";
import {
  buildTrustedExecutionContext,
  scopeForVoiceTool,
  type GetSessionResult,
  type VoiceApiClient,
} from "./voice-api-client";

type Session = GetSessionResult["session"];
type Task = NonNullable<VoiceDialogueSnapshotContent["tasks"]>[number];

const taskEffects: Record<Task["kind"], readonly string[]> = {
  booking: ["create_booking"],
  booking_change: ["change_booking"],
  booking_cancel: ["cancel_booking"],
  customer_case: ["create_customer_case", "append_customer_case"],
  refund: ["execute_policy_refund", "submit_refund_review"],
  callback: ["schedule_callback"],
  inquiry: [],
};

function matchesEffect(kind: Task["kind"], effect: unknown): effect is string {
  return typeof effect === "string" && taskEffects[kind].includes(effect);
}

export interface NativeProviderRecoveryOptions {
  api: Pick<
    VoiceApiClient,
    | "getSession"
    | "issueCapability"
    | "getDialogueSnapshotRestoration"
    | "executeToolCall"
  >;
  signal: AbortSignal;
  isPbxAttached?: () => boolean;
}

// A lifetime budget also bounds a provider which keeps accepting setup and
// immediately dropping the new connection. Only transport setup is retried.
const BACKOFF_MS = [250, 500];
const ATTEMPT_TIMEOUT_MS = 15_000;

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("voice_provider_recovery_rejected");
}

function validRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 160 &&
    value.trim() === value
  );
}

/** The replacement conversation has no valid confirmation evidence.
 * Re-admit only proposals returned by a fresh prepare on this connection. */
export class RestoredTasks {
  private readonly fresh = new Set<string>();
  private readonly retired = new Set<string>();
  private readonly protectedTasks = new Map<string, string>();

  retire(proposalRef: string) {
    this.retired.add(proposalRef);
  }

  protect(taskRef: string, operationRef: string) {
    this.protectedTasks.set(taskRef, operationRef);
  }

  record(
    call: VoiceAgentToolCall,
    callId: string,
    result: VoiceToolExecutionResult,
  ) {
    const ref = result.data.proposal_ref;
    if (
      result.outcome === "ok" &&
      result.tool === call.name &&
      result.correlation_ref === `exec_${callId}` &&
      VOICE_AGENT_TOOL_REGISTRY[call.name].executionMode === "prepare" &&
      validRef(ref) &&
      !this.retired.has(ref)
    )
      this.fresh.add(ref);
  }

  rejection(
    call: VoiceAgentToolCall,
    callId: string,
  ): VoiceToolExecutionResult | undefined {
    if (
      (call.name === "present_confirmation" ||
        call.name === "respond_to_confirmation") &&
      !this.fresh.has(call.args.proposal_ref)
    ) {
      return {
        tool: call.name,
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
        error_message:
          "Prepare the task again and present a new confirmation after reconnect.",
        data: { revalidation_required: true },
        correlation_ref: callId,
      };
    }
    if (
      VOICE_AGENT_TOOL_REGISTRY[call.name].executionMode === "prepare" &&
      "task_ref" in call.args &&
      call.args.task_ref
    ) {
      const operation = this.protectedTasks.get(call.args.task_ref);
      if (operation)
        return {
          tool: call.name,
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message:
            "Reconcile the existing operation. Do not prepare it again.",
          suggested_next_actions: ["get_operation_status"],
          data: { operation_ref: operation },
          correlation_ref: callId,
        };
    }
  }
}

interface Attempt {
  cancel: AbortController;
  timer: ReturnType<typeof setTimeout>;
  ready?: { resolve: () => void; reject: () => void };
  restoring?: boolean;
}

/** Owned by a single main PBX route. The duplex session owns socket identity,
 * the API owns call authority and receipts. Neither schedules a second retry. */
export class NativeProviderRecovery {
  private attempts = 0;
  private current: Attempt | undefined;

  constructor(
    private readonly options: NativeProviderRecoveryOptions,
    private binding: Session,
    private readonly duplex: NativeAudioDuplexSession,
    private readonly ownsMedia: () => boolean,
    private readonly resume: (generation: number, tasks: RestoredTasks) => void,
    private readonly stop: () => void,
  ) {}

  get pending() {
    return !!this.current;
  }

  cancel() {
    const attempt = this.current;
    if (!attempt) return;
    this.current = undefined;
    clearTimeout(attempt.timer);
    attempt.cancel.abort();
    attempt.ready?.reject();
  }

  handleEvent(event: NativeVoiceDuplexEvent) {
    const attempt = this.current;
    if (!attempt) return;
    if (event.kind === "session_ready") attempt.ready?.resolve();
    if (event.kind === "ended") {
      if (
        attempt.restoring ||
        event.reason === "closed_by_caller" ||
        this.duplex.isTerminated()
      )
        this.stop();
      else attempt.ready?.reject();
    }
  }

  schedule(previous: number) {
    if (this.current) return;
    const delay = BACKOFF_MS[this.attempts++];
    if (!previous || delay === undefined || !this.live()) return this.stop();
    this.duplex.setApplicationEventsPaused?.(true);
    const attempt: Attempt = {
      cancel: new AbortController(),
      timer: setTimeout(() => {
        attempt.timer = setTimeout(this.stop, ATTEMPT_TIMEOUT_MS);
        void this.run(attempt, previous).catch(() => {
          if (this.current === attempt) this.stop();
        });
      }, delay),
    };
    this.current = attempt;
  }

  private live() {
    return (
      !this.options.signal.aborted &&
      !this.duplex.isTerminated() &&
      this.ownsMedia()
    );
  }

  private verifySession(session: Session) {
    const binding = this.binding;
    // V0086 admission leaves media_state at connecting. Only the original
    // admitted lease with a still-attached PBX leg may supply the missing
    // readiness evidence. An observed active -> connecting is a regression.
    const attachedAdmission =
      binding.mediaState === "connecting" &&
      binding.dialogState === "admitted" &&
      binding.leaseEpoch === 0 &&
      session.mediaState === "connecting" &&
      session.dialogState === "admitted" &&
      this.options.isPbxAttached?.() === true;

    requireValid(
      session.voiceSessionId === binding.voiceSessionId &&
        validRef(session.callId) &&
        session.callId === binding.callId &&
        session.providerCallId === binding.providerCallId &&
        session.providerAccountId === binding.providerAccountId &&
        validRef(session.resourceScopeId) &&
        session.resourceScopeId === binding.resourceScopeId &&
        Number.isSafeInteger(session.routeProfileVersion) &&
        session.routeProfileVersion >= 0 &&
        session.routeProfileVersion === binding.routeProfileVersion &&
        Number.isSafeInteger(session.leaseEpoch) &&
        session.leaseEpoch >= 0 &&
        session.leaseEpoch === binding.leaseEpoch &&
        Number.isSafeInteger(session.sessionVersion) &&
        session.sessionVersion > 0 &&
        session.sessionVersion >= binding.sessionVersion &&
        session.controlOwner === "ai" &&
        (session.mediaState === "active" || attachedAdmission) &&
        (session.conversationMode === undefined ||
          session.conversationMode === "active") &&
        session.dialogState &&
        [
          "admitted",
          "greeting",
          "collecting",
          "resolving",
          "confirming",
          "committing",
          "reconciling",
          "awaiting_dispatch",
          "reporting",
        ].includes(session.dialogState),
    );
    this.binding = session;
  }

  private async run(attempt: Attempt, previous: number) {
    const { api } = this.options;
    const { voiceSessionId } = this.binding;
    const signal = attempt.cancel.signal;
    let generation = 0;
    const check = () => {
      signal.throwIfAborted();
      requireValid(
        this.live() &&
          (!generation ||
            (this.duplex.isConnected() &&
              this.duplex.getConnectionGeneration?.() === generation)),
      );
    };
    check();
    const { session: before } = await api.getSession(voiceSessionId, signal);
    check();
    this.verifySession(before);

    // OpenAI resolves on socket open, Gemini after setup (possibly through
    // a token refresh). Register before reconnect so neither ordering loses ready.
    const ready = new Promise<void>((resolve, reject) => {
      attempt.ready = { resolve, reject };
    });
    try {
      await Promise.all([ready, this.duplex.reconnect()]);
    } catch {
      if (this.current === attempt) {
        this.cancel();
        this.schedule(previous);
      }
      return;
    } finally {
      delete attempt.ready;
    }
    attempt.restoring = true;
    generation = this.duplex.getConnectionGeneration?.() ?? 0;
    requireValid(Number.isSafeInteger(generation) && generation > previous);
    check();

    const { session, expiresAt, restored, publicProjection } =
      await this.restore(generation, signal, check);
    check();
    const { session: final } = await api.getSession(voiceSessionId, signal);
    check();
    this.verifySession(final);
    requireValid(
      final.sessionVersion === session.sessionVersion &&
        final.inputEpoch === session.inputEpoch &&
        final.lastAppliedControlSequence ===
          session.lastAppliedControlSequence &&
        expiresAt > Date.now(),
    );
    requireValid(this.duplex.appendApplicationEvent);
    this.duplex.setApplicationEventsPaused?.(false);
    this.duplex.appendApplicationEvent({
      event_ref: `restore_${randomUUID()}`,
      event_sequence: 0,
      session_ref: voiceSessionId,
      event_type: "dialogue_restored",
      occurred_at: new Date().toISOString(),
      public_projection: publicProjection,
    });
    check();
    this.cancel();
    this.resume(generation, restored);
  }

  private async restore(
    generation: number,
    signal: AbortSignal,
    check: () => void,
  ) {
    const { api } = this.options;
    const { voiceSessionId, resourceScopeId, routeProfileVersion, leaseEpoch } =
      this.binding;
    const binding = {
      voiceSessionId,
      resourceScopeId,
      routeProfileVersion,
      leaseEpoch,
    };
    const capability = await api.issueCapability(
      { ...binding, scopes: ["session_execute"] },
      signal,
    );
    check();
    const { session, snapshot } = await api.getDialogueSnapshotRestoration(
      voiceSessionId,
      capability.token,
      signal,
    );
    check();
    this.verifySession(session);
    requireValid(
      snapshot &&
        snapshot.voiceSessionId === voiceSessionId &&
        validRef(snapshot.snapshotId) &&
        validRef(snapshot.turnId) &&
        Number.isSafeInteger(session.inputEpoch) &&
        session.inputEpoch >= 0 &&
        Number.isSafeInteger(session.lastAppliedControlSequence) &&
        session.lastAppliedControlSequence >= 0 &&
        Number.isSafeInteger(snapshot.mediaEpoch) &&
        snapshot.mediaEpoch >= 0 &&
        Number.isSafeInteger(snapshot.sessionVersion) &&
        snapshot.sessionVersion > 0 &&
        snapshot.sessionVersion <= session.sessionVersion &&
        Number.isSafeInteger(snapshot.inputEpoch) &&
        snapshot.inputEpoch >= 0 &&
        snapshot.inputEpoch <= session.inputEpoch &&
        Date.parse(snapshot.retentionExpiresAt) > Date.now(),
    );
    const content = voiceDialogueSnapshotContentSchema.parse(snapshot.content);
    const tasks = content.tasks;
    requireValid(
      !content.handoff &&
        (!content.conversationMode || content.conversationMode === "active") &&
        tasks?.length &&
        (!content.activeTaskRef ||
          tasks.some((task) => task.taskRef === content.activeTaskRef)),
    );
    const restored = new RestoredTasks();
    if (content.activeConfirmationSlot)
      restored.retire(content.activeConfirmationSlot.proposalRef);
    const seenTasks = new Set<string>();
    const seenOperations = new Set<string>();
    const projection = [];
    let readToken: string | undefined;
    for (const task of tasks) {
      const { taskRef, kind, operationRef } = task;
      requireValid(validRef(taskRef) && !seenTasks.has(taskRef));
      seenTasks.add(taskRef);
      if (task.activeProposalRef) restored.retire(task.activeProposalRef);
      const details = {
        task_ref: taskRef,
        kind,
        missing_fields: task.missingFields,
      };
      if (operationRef == null) {
        requireValid(
          task.status === "collecting" || task.status === "abandoned",
        );
        projection.push({ ...details, status: task.status });
        continue;
      }
      requireValid(validRef(operationRef) && !seenOperations.has(operationRef));
      seenOperations.add(operationRef);
      if (!readToken) {
        readToken = (
          await api.issueCapability(
            { ...binding, scopes: [scopeForVoiceTool("get_operation_status")] },
            signal,
          )
        ).token;
        check();
      }
      const trustedContext = buildTrustedExecutionContext({
        ...binding,
        sessionVersion: session.sessionVersion,
        inputEpoch: session.inputEpoch,
        lastProcessedInputSequence: session.lastAppliedControlSequence,
        providerConnectionGeneration: generation,
        providerCallId: `recovery_${randomUUID()}`,
      });
      const result = voiceToolExecutionResultSchema.parse(
        await api.executeToolCall(
          voiceSessionId,
          readToken,
          {
            toolCall: {
              name: "get_operation_status",
              args: { operation_ref: operationRef },
            },
            trustedContext,
          },
          signal,
        ),
      );
      check();
      const { status, resource_ref, draft } = checkOperation(
        task,
        trustedContext.executionRef,
        result,
      );
      if (!draft) restored.protect(taskRef, operationRef);
      projection.push({
        ...details,
        operation_ref: operationRef,
        status,
        resource_ref,
        revalidation_required: draft,
      });
    }

    // Deliberate allowlist. Never pass through slots, caller history,
    // old proposal IDs, readback content or arbitrary tool result data.
    return {
      session,
      expiresAt: Date.parse(snapshot.retentionExpiresAt),
      restored,
      publicProjection: {
        active_task_ref: content.activeTaskRef,
        tasks: projection,
        confirmation_armed: false,
        connection_generation: generation,
      },
    };
  }
}

function checkOperation(
  task: Task,
  executionRef: string,
  result: VoiceToolExecutionResult,
) {
  const { status, resource_ref } = result.data;
  requireValid(
    result.tool === "get_operation_status" &&
      result.outcome === "ok" &&
      result.correlation_ref === executionRef &&
      result.data.operation_ref === task.operationRef &&
      result.data.task_ref === task.taskRef &&
      matchesEffect(task.kind, result.data.effect) &&
      typeof status === "string" &&
      (resource_ref == null || validRef(resource_ref)),
  );
  const draft = [
    "drafting",
    "collecting",
    "qualified",
    "prepared",
    "awaiting_confirmation",
  ].includes(status);
  requireValid(
    draft ||
      [
        "accepted",
        "pending",
        "succeeded",
        "rejected",
        "failed",
        "unknown",
        "abandoned",
      ].includes(status),
  );
  // A newer receipt may advance a task. Never authorize a fresh
  // prepare for work that has already crossed the acceptance boundary.
  if (draft)
    requireValid(
      ["collecting", "prepared", "awaiting_confirmation"].includes(task.status),
    );
  if (task.status === "succeeded") {
    requireValid(status === "succeeded");
    if (task.kind === "booking" && task.resourceRefs?.length)
      requireValid(
        validRef(resource_ref) && task.resourceRefs.includes(resource_ref),
      );
  }
  return { status, resource_ref, draft };
}
