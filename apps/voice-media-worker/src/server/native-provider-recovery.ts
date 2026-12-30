import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { VoiceDialogueState } from "../dialogue/dialogue-state";
import {
  voiceAgentToolCallSchema,
  voiceLocationCluesSchema,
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
type BookingArgs = Extract<
  VoiceAgentToolCall,
  { name: "prepare_booking" }
>["args"];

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
    | "resolveInput"
    | "persistDialogueSnapshot"
    | "executeToolCall"
  >;
  signal: AbortSignal;
  isPbxAttached?: () => boolean;
}

// A lifetime budget also bounds a provider which keeps accepting setup and
// immediately dropping the new connection. Only transport setup is retried.
const BACKOFF_MS = [250, 500];
const ATTEMPT_TIMEOUT_MS = 15_000;
// As long as the route allows for a tool call. The API may still be storing a
// confirm for that long after its reply was lost.
const SETTLE_TIMEOUT_MS = 10_000;
const LOOK_EVERY_MS = 1_000;
// The prompt after a reconnect calls earlier confirmations void. This one is
// stored, and nobody told the caller.
const REPLACED_WAIT_INSTRUCTION =
  "這筆專人回電已經登記，並已取代原本的真人等候，但確認當時的結果沒有送達。若還沒告知來電者，請立即用語音告知回電已登記，並依本結果說明編號。不要說還沒確認、已失效或仍在等候真人，也不要重新準備或再次確認同一筆需求。";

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

// Both session reads return the full VoiceSessionRecord. Require the fields
// beyond the worker client's narrower type here, never default a missing one.
function isOpeningSession(
  session: Session & {
    activeConfirmationId?: string | null;
    lastResolvedInputEpoch?: number;
    dialogueSnapshotFenceVersion?: number;
    dialogueSnapshotHistoryUnavailableFloor?: number;
    outcome?: string | null;
    replyLanguagePreference?: string | null;
  },
) {
  // V0086 starts at version 1. Before attach the PBX can record the notice
  // and the caller's answer. Paired recording adds a third event,
  // recording_disclosure_completed. Each advances the version once. Both
  // V0106 writers require a separate resolveInput CAS before the first snapshot.
  const sequence = session.lastAppliedControlSequence;
  return (
    validRef(session.voiceSessionId) &&
    validRef(session.providerAccountId) &&
    validRef(session.providerCallId) &&
    session.leaseEpoch === 0 &&
    session.controlOwner === "ai" &&
    session.conversationMode === "active" &&
    session.dialogState === "admitted" &&
    ((sequence === 0 && session.mediaState === "connecting") ||
      ((sequence === 1 || sequence === 2 || sequence === 3) &&
        session.mediaState === "active")) &&
    session.sessionVersion === 1 + sequence &&
    session.inputEpoch === 0 &&
    session.lastResolvedInputEpoch === 0 &&
    session.pendingInput === false &&
    session.commitStatus === "none" &&
    session.confirmationState === "absent" &&
    session.activeConfirmationId === null &&
    session.outcome === null &&
    session.replyLanguagePreference === null &&
    session.dialogueSnapshotFenceVersion === 0 &&
    session.dialogueSnapshotHistoryUnavailableFloor === 0
  );
}

// Lookup hints only. These mirror newTaskSeed and deterministicRef in the
// domain ports. The worker cannot issue a task, proposal or receipt. A change
// to the allocation scheme must fail closed until the API proves the binding.
const preparations: Partial<
  Record<
    VoiceAgentToolCall["name"],
    { kind: Task["kind"]; taskPrefix: string; operationPrefix: string }
  >
> = {
  prepare_booking: {
    kind: "booking",
    taskPrefix: "task",
    operationPrefix: "op_book",
  },
  prepare_booking_change: {
    kind: "booking_change",
    taskPrefix: "task_chg",
    operationPrefix: "op_chg",
  },
  prepare_booking_cancellation: {
    kind: "booking_cancel",
    taskPrefix: "task_cancel",
    operationPrefix: "op_cancel",
  },
  prepare_customer_case: {
    kind: "customer_case",
    taskPrefix: "task_case",
    operationPrefix: "op_case",
  },
  prepare_refund: {
    kind: "refund",
    taskPrefix: "task_refund",
    operationPrefix: "op_refund",
  },
  prepare_callback: {
    kind: "callback",
    taskPrefix: "task_cb",
    operationPrefix: "op_cb",
  },
};

function preparationLookup(
  sid: string,
  call: VoiceAgentToolCall,
  callId: string,
  generation: number,
) {
  const spec = preparations[call.name];
  if (!spec) return;
  const { kind, taskPrefix, operationPrefix } = spec;
  const ref = (prefix: string, seed: string) =>
    prefix +
    "_" +
    createHash("sha256")
      .update(`${sid}:${call.name}:${seed.trim()}`)
      .digest("hex")
      .slice(0, 12);
  const executionRef = `exec_${callId}`;
  const event = JSON.stringify([generation, executionRef]);
  const taskRef =
    ("task_ref" in call.args && call.args.task_ref) ||
    ref(taskPrefix, generation > 1 ? event : executionRef);
  return {
    callId,
    kind,
    taskRef,
    operationRef: ref(operationPrefix, taskRef),
    proposalRef: ref("prop", event),
    target: preparationTarget(call),
  };
}

// Compare the goal of a server-allocated task, never the eventual receipt
// resource (a refund id, for example, is not the original order).
function preparationTarget(call: VoiceAgentToolCall) {
  switch (call.name) {
    case "prepare_booking_change":
    case "prepare_booking_cancellation":
    case "prepare_refund":
      return call.args.booking_ref;
    case "prepare_customer_case":
      return call.args.mode === "append"
        ? "case:" + call.args.case_ref
        : "create:" + (call.args.booking_ref ?? "");
    case "prepare_callback":
      return call.args.contact_ref;
    case "prepare_booking": {
      const { pickup_location_ref, dropoff_location_ref, timing } = call.args;
      return JSON.stringify([
        pickup_location_ref,
        dropoff_location_ref,
        timing.mode === "scheduled"
          ? Date.parse(timing.pickup_at)
          : timing.mode,
      ]);
    }
  }
}

function revalidationTarget(call: VoiceAgentToolCall) {
  if (call.name === "prepare_booking_change") {
    return JSON.stringify([
      call.args.booking_ref,
      call.args.changes.pickup_location_ref ?? null,
      call.args.changes.dropoff_location_ref ?? null,
    ]);
  }
  return preparationTarget(call);
}

function canPrepare(task: Task) {
  return ["collecting", "prepared", "awaiting_confirmation"].includes(
    task.status,
  );
}

// Before its first operation a location search has no business effect.
// Only the API can authorize and bind that placeholder to an order change.
function canBindKind(previous: Task, kind: Task["kind"]) {
  return (
    previous.kind === kind ||
    (kind === "booking_change" &&
      previous.kind === "booking" &&
      previous.status === "collecting" &&
      !previous.operationRef &&
      !previous.activeProposalRef &&
      !previous.resourceRefs?.length)
  );
}

function canLocate(task: Task) {
  return (
    (task.kind === "booking" || task.kind === "booking_change") &&
    canPrepare(task)
  );
}

function completedBooking(task: Task) {
  return (
    task.kind === "booking" &&
    task.status === "succeeded" &&
    validRef(task.operationRef) &&
    task.resourceRefs?.some(validRef)
  );
}

type LocationBinding = {
  taskRef: string;
  field: "pickup" | "dropoff";
  version: number;
  expiresAt: number;
  locationRef?: string;
  unverified?: true;
};

type MergedStop = {
  ref: string;
  use: "followCorrections" | "originalOnly" | "invalidateOnly";
};
type MergedStops = Partial<Record<LocationBinding["field"], MergedStop>>;

type PendingLocationUpdate = {
  callId: string;
  voiceSessionId: string;
  taskRef: string;
  field: "pickup" | "dropoff";
} & (
  | { mode: "search"; locationTaskRef?: never }
  | {
      mode: "search" | "refine" | "select";
      locationTaskRef: string;
      priorVersion: number;
      expectedVersion: number;
    }
);

function locationBinding(
  data: Record<string, unknown>,
): LocationBinding | undefined {
  const { task_ref, field, resolution_version, location_ref, expires_at } =
    data;
  const expiresAt =
    typeof expires_at === "string" ? Date.parse(expires_at) : NaN;
  if (
    !validRef(task_ref) ||
    (field !== "pickup" && field !== "dropoff") ||
    typeof resolution_version !== "number" ||
    !Number.isSafeInteger(resolution_version) ||
    resolution_version < 1 ||
    !(expiresAt > Date.now()) ||
    (location_ref != null && !validRef(location_ref))
  )
    return;
  return {
    taskRef: task_ref,
    field,
    version: resolution_version,
    expiresAt,
    ...(location_ref ? { locationRef: location_ref } : {}),
  };
}

// The caller has matched the execution, row, field and expected version.
// Geo echoes the row on a candidate/clue denial only after its ownership
// and version checks. A pickup clarification returns the unchanged version.
function locationEditDidNotWrite(
  mode: "refine" | "select",
  prior: LocationBinding,
  { outcome, error_code, data }: VoiceToolExecutionResult,
) {
  if (outcome === "rejected")
    return (
      (error_code === "RESOURCE_NOT_ACCESSIBLE" ||
        (mode === "select" && error_code === "LOCATION_AMBIGUOUS")) &&
      Object.keys(data).every(
        (key) => key === "location_task_ref" || key === "reason",
      )
    );
  return (
    mode === "select" &&
    outcome === "needs_input" &&
    error_code === "LOCATION_AMBIGUOUS" &&
    data.task_ref === prior.taskRef &&
    data.field === prior.field &&
    data.resolution_version === prior.version &&
    data.operational_status === "needs_input" &&
    !("location_ref" in data)
  );
}

/** Receipt protection lasts for the call. Only confirmation eligibility
 * is discarded when replacing a provider connection. */
class NativeTasks {
  private readonly fresh = new Map<string, Task>();
  private readonly bookingDrafts = new Map<string, BookingArgs>();
  // The API considers only the latest confirmation on this call. Never
  // restore a caller's decision or transfer it to a new proposal.
  private bookingReadback:
    | {
        proposalRef: string;
        confirmationId: string;
        declined: boolean;
      }
    | undefined;
  private readonly retired = new Set<string>();
  private readonly known = new Map<string, Task>();
  private readonly effects = new Map<string, string>();
  private readonly targets = new Map<string, string>();
  private readonly restoredDrafts = new Map<Task, string>();
  private readonly locations = new Map<string, LocationBinding>();
  private readonly unverifiedSelections = new Set<string>();
  private readonly mergedStops = new Map<string, MergedStops>();
  private readonly pendingLocations = new Map<string, Task>();
  private readonly collectingBookings = new Set<string>();
  private readonly deferredReceipts = new Set<Task>();
  private readonly retiredPreviews = new Map<string, Task>();
  private readonly waitingCallbacks = new Map<
    string,
    {
      replaces: string | undefined;
      previous: Task | undefined;
      previousTarget: string | undefined;
    }
  >();
  private requireFreshConfirmation = false;

  beginRecovery(stored: Task[], interrupted?: PendingLocationUpdate) {
    // Only a verified opening can have no stored tasks. In that case even a
    // deferred receipt or an unbound selection would contradict the opening.
    if (!stored.length)
      requireValid(
        !interrupted &&
          !this.known.size &&
          !this.collectingBookings.size &&
          !this.locations.size &&
          !this.unverifiedSelections.size &&
          !this.retired.size,
      );
    if (interrupted && !interrupted.locationTaskRef) {
      // The first search may already own a row, which rules out merging
      // placeholders. Without its reply there is no row to query. Keep
      // the draft partial across reconnects until both own stops verify.
      this.mergedStops.set(interrupted.taskRef, {});
    }
    const tasks = [...stored];
    this.collectingBookings.clear();
    for (const task of stored) {
      if (
        task.kind === "booking" &&
        task.status === "collecting" &&
        !task.operationRef &&
        !task.activeProposalRef
      )
        this.collectingBookings.add(task.taskRef);
    }
    for (const known of this.known.values()) {
      const saved = stored.find((task) => task.taskRef === known.taskRef);
      if (saved) {
        requireValid(
          saved.kind === known.kind &&
            saved.operationRef === known.operationRef,
        );
        this.deferredReceipts.delete(known);
        continue;
      }
      // A read does not write a turn. Only an outstanding receipt can add
      // an operation to the lookup list. It still needs an authoritative
      // result on every wire, until a normal mutation saves it.
      requireValid(
        this.deferredReceipts.has(known) &&
          !canPrepare(known) &&
          validRef(known.operationRef),
      );
      tasks.push(known);
    }
    if (tasks.length !== stored.length) {
      requireValid(
        voiceDialogueSnapshotContentSchema.shape.tasks.safeParse(tasks).success,
      );
      validateTaskRefs(tasks);
    }
    this.invalidateConfirmations();
    return tasks;
  }

  invalidateConfirmations() {
    this.requireFreshConfirmation = true;
    this.restoredDrafts.clear();
    for (const ref of this.fresh.keys()) this.retire(ref);
  }

  retire(proposalRef: string) {
    if (this.bookingReadback?.proposalRef === proposalRef)
      this.bookingReadback = undefined;
    this.bookingDrafts.delete(proposalRef);
    this.fresh.delete(proposalRef);
    this.retired.add(proposalRef);
  }

  private bind(task: Task, effect: unknown) {
    const previous = this.known.get(task.taskRef);
    const previousEffect = this.effects.get(task.taskRef);
    requireValid(
      matchesEffect(task.kind, effect) &&
        (!previousEffect || previousEffect === effect) &&
        (!previous ||
          (previous.kind === task.kind &&
            previous.operationRef === task.operationRef)) &&
        ![...this.known.values()].some(
          (other) =>
            other.taskRef !== task.taskRef &&
            other.operationRef === task.operationRef,
        ),
    );
    this.effects.set(task.taskRef, effect);
    this.known.set(task.taskRef, task);
    // Reconciliation can bind a placeholder before the repaired snapshot
    // records that it now owns an operation.
    this.collectingBookings.delete(task.taskRef);
  }

  reconcile(
    task: Task,
    executionRef: string,
    result: VoiceToolExecutionResult,
    interrupted?: ReturnType<typeof preparationLookup>,
  ) {
    const receipt = checkOperation(task, executionRef, result);
    if (interrupted) {
      requireValid(
        interrupted.taskRef === task.taskRef &&
          interrupted.kind === task.kind &&
          task.activeProposalRef === interrupted.proposalRef &&
          result.data.reconciled_proposal_ref === interrupted.proposalRef &&
          (!receipt.draft || result.data.revalidation != null),
      );
    }
    const previous = this.known.get(task.taskRef);
    if (previous && previous !== task)
      checkOperation(previous, executionRef, result);
    this.bind(task, result.data.effect);
    const target = result.data.target_booking_ref;
    if (target != null) {
      const previousTarget = this.targets.get(task.taskRef);
      requireValid(
        validRef(target) &&
          ["booking_change", "booking_cancel", "refund"].includes(task.kind) &&
          (!previousTarget || previousTarget === target),
      );
      this.targets.set(task.taskRef, target);
    }
    if (!receipt.draft) {
      const { status, resource_ref } = receipt;
      switch (status) {
        case "succeeded":
        case "abandoned":
        case "accepted":
          task.status = status;
          break;
        case "rejected":
        case "failed":
          task.status = "failed";
          break;
        default:
          task.status = "pending";
      }
      if (validRef(resource_ref)) task.resourceRefs = [resource_ref];
      if (task.activeProposalRef) this.retire(task.activeProposalRef);
      task.activeProposalRef = null;
    }
    // Only a strict public prepare call may be projected for a draft.
    // Do not forward other fields from the status envelope.
    const revalidation =
      receipt.draft &&
      task.activeProposalRef &&
      result.data.revalidation != null
        ? voiceAgentToolCallSchema.parse(result.data.revalidation)
        : undefined;
    this.restoredDrafts.delete(task);
    if (revalidation) {
      const goal = preparationTarget(revalidation);
      // Only an exact, reconciled booking edit may supersede the
      // previous route. A normal status read never grants this exception.
      const known = this.targets.get(task.taskRef);
      const editingTrip = interrupted && task.kind === "booking";
      requireValid(
        preparations[revalidation.name]?.kind === task.kind &&
          "task_ref" in revalidation.args &&
          revalidation.args.task_ref === task.taskRef &&
          goal &&
          (!interrupted || goal === interrupted.target) &&
          (editingTrip || !known || goal === known),
      );
      this.targets.set(task.taskRef, goal);
      if (interrupted || !this.mergedStops.has(task.taskRef))
        this.rememberMergedStops(task.taskRef, revalidation);
      // A later prepare replaces this task object. Its new proposal
      // cannot inherit permission to reuse an older connection's ID.
      if (task.activeProposalRef && this.retired.has(task.activeProposalRef)) {
        const expected = revalidationTarget(revalidation);
        if (expected) this.restoredDrafts.set(task, expected);
      }
    }
    return { ...receipt, revalidation };
  }

  // Every accepted preview has its own Task. A later one retires the terms of
  // this one, also if it kept the operation.
  replacementFor(task: Task) {
    return this.known.get(task.taskRef) === task
      ? this.waitingCallbacks.get(task.taskRef)?.replaces
      : undefined;
  }

  /** The callback that this answer stores in place of the wait, if any. */
  confirmedReplacement(call: VoiceAgentToolCall) {
    if (
      call.name !== "respond_to_confirmation" ||
      call.args.decision !== "confirm"
    )
      return undefined;
    const { proposal_ref: proposalRef } = call.args;
    const task = this.fresh.get(proposalRef);
    return task && this.replacementFor(task)
      ? { proposalRef, task }
      : undefined;
  }

  finishWait() {
    this.invalidateConfirmations();
    let receipt: Task | undefined;
    for (const [ref, { previous, previousTarget }] of this.waitingCallbacks) {
      const task = this.known.get(ref);
      requireValid(task?.kind === "callback");
      if (!canPrepare(task)) {
        // Even a callback that did not replace the wait must survive a
        // subsequent cancellation. Flush all of them in the same write.
        this.deferredReceipts.add(task);
        receipt = task;
        continue;
      }
      // Only the unsubmitted preview belongs to the expired wait. Restore
      // the original binding if the caller edited a pre-existing task.
      if (previous) this.known.set(ref, previous);
      else {
        requireValid(validRef(task.operationRef));
        this.retiredPreviews.set(task.operationRef, task);
        this.known.delete(ref);
        this.effects.delete(ref);
      }
      if (previousTarget) this.targets.set(ref, previousTarget);
      else this.targets.delete(ref);
    }
    this.waitingCallbacks.clear();
    // No turn advances in handoff_wait. persistTask reloads the active
    // session and verifies the lease before merging every deferred field.
    return receipt ?? this.pendingLocations.values().next().value;
  }

  // A booking can combine collecting rows or borrow a bound trip's stop.
  // Track each accepted row even when the other one is not a placeholder.
  private rememberMergedStops(taskRef: string, call: VoiceAgentToolCall) {
    if (call.name !== "prepare_booking") return;
    this.mergedStops.delete(taskRef);
    const selected = (field: LocationBinding["field"]) => {
      const matches = [...this.locations].filter(
        ([, location]) =>
          location.field === field &&
          location.locationRef === call.args[`${field}_location_ref`],
      );
      return matches.length === 1 ? matches[0] : undefined;
    };
    const start = selected("pickup");
    const end = selected("dropoff");
    if (start?.[1].taskRef === taskRef && end?.[1].taskRef === taskRef) {
      // A placeholder now owns a separate booking. Earlier drafts using
      // its row can renew only their original pair, even if the other row
      // is still collecting. Never restore a previously transferred stop.
      for (const earlier of this.mergedStops.values()) {
        if (earlier.pickup?.ref !== start[0] && earlier.dropoff?.ref !== end[0])
          continue;
        for (const stop of Object.values(earlier))
          if (stop.use === "followCorrections") stop.use = "originalOnly";
      }
      return;
    }
    const pickup = start?.[1].taskRef !== taskRef ? start : undefined;
    const dropoff = end?.[1].taskRef !== taskRef ? end : undefined;
    // Only the proposal's own evidence can rule out a draft with no Geo
    // bindings. Unrelated searches on this call must not change it.
    if (
      !pickup &&
      !dropoff &&
      !this.unverifiedSelections.has(call.args.pickup_location_ref) &&
      !this.unverifiedSelections.has(call.args.dropoff_location_ref)
    )
      return;
    // Only a pair of independent placeholders allows edits in place.
    // A distinct trip borrowing a stop can renew only the original pair.
    const followCorrections =
      !!pickup &&
      !!dropoff &&
      pickup[1].taskRef !== dropoff[1].taskRef &&
      this.collectingBookings.has(pickup[1].taskRef) &&
      this.collectingBookings.has(dropoff[1].taskRef);
    const stops: MergedStops = {};
    for (const match of [pickup, dropoff]) {
      if (!match) continue;
      const [ref, { field }] = match;
      // Another trip can share the current selection before the row changes.
      // Stop projecting it on the earlier draft, but keep the dependency so
      // a later write retires every proposal that still uses the old value.
      for (const earlier of this.mergedStops.values()) {
        const stop = earlier[field];
        if (stop?.ref === ref && stop.use === "followCorrections")
          stop.use = "invalidateOnly";
      }
      stops[field] = {
        ref,
        use: followCorrections ? "followCorrections" : "originalOnly",
      };
    }
    this.mergedStops.set(taskRef, stops);
  }

  private invalidateLocation(ref: string, binding: LocationBinding) {
    const invalidate = (taskRef: string) => {
      const task = this.known.get(taskRef);
      if (!task) return;
      this.restoredDrafts.delete(task);
      if (task.activeProposalRef) this.retire(task.activeProposalRef);
    };
    invalidate(binding.taskRef);
    for (const [taskRef, stops] of this.mergedStops)
      if (stops[binding.field]?.ref === ref) invalidate(taskRef);
  }

  private beginLocationEdit(
    ref: string,
    prior: LocationBinding,
    mode: PendingLocationUpdate["mode"],
  ) {
    const task = this.known.get(prior.taskRef);
    if (!task) return this.collectingBookings.has(prior.taskRef);
    if (canLocate(task)) return true;
    // A terminal row cannot be queried on reconnect. Block its borrowers
    // while the edit is in flight. Defer retirement only for a versioned
    // edit of a completed booking, which can prove the selection unchanged.
    if (mode === "search" || !completedBooking(task))
      this.invalidateLocation(ref, prior);
    prior.unverified = true;
    return false;
  }

  // Only search without a task can mint a collecting booking. A supplied
  // string must never turn into a second server-issued task via a geo edit.
  private recordLocation(
    args: Extract<VoiceAgentToolCall, { name: "resolve_location" }>["args"],
    result: VoiceToolExecutionResult,
    executionRef: string,
  ): Task | undefined {
    // A mismatched reply must invalidate the requested row's borrowers.
    const ref =
      args.mode === "search"
        ? result.data.location_task_ref
        : args.location_task_ref;
    if (!validRef(ref)) return;
    const prior = this.locations.get(ref);
    const matched =
      result.tool === "resolve_location" &&
      result.correlation_ref === executionRef &&
      result.data.location_task_ref === ref;
    if (args.mode !== "search" && prior) {
      if (
        prior.field !== args.field ||
        prior.version !== args.expected_resolution_version
      )
        return;
      if (prior.unverified) {
        if (matched && locationEditDidNotWrite(args.mode, prior, result)) {
          // Never recreate freshness lost to another edit or a reconnect.
          delete prior.unverified;
          return;
        }
        this.invalidateLocation(ref, prior);
      }
    }
    if (!matched) return;
    // Geo rejects a prohibited stop after replacing the selection. This
    // write advances an existing row even on an unfinished trip.
    const prohibited =
      !!prior &&
      args.mode === "select" &&
      result.outcome === "rejected" &&
      result.error_code === "PICKUP_NOT_SERVICEABLE" &&
      result.data.operational_status === "ineligible" &&
      validRef(result.data.location_ref) &&
      result.data.location_ref !== prior.locationRef;
    if (
      !prohibited &&
      result.outcome !== "needs_input" &&
      result.outcome !== "ok"
    )
      return;
    const binding = locationBinding(result.data);
    if (!binding) return;
    const { taskRef, version, field } = binding;
    const known = this.known.get(taskRef);
    const issued = !!known || this.collectingBookings.has(taskRef);
    if (
      field !== args.field ||
      (prior &&
        (taskRef !== prior.taskRef ||
          field !== prior.field ||
          version <= prior.version))
    )
      return;
    if (args.mode === "search") {
      if (
        args.task_ref ? args.task_ref !== taskRef || !issued : prior || issued
      )
        return;
    } else if (!issued || version !== args.expected_resolution_version + 1)
      return;
    if (known && !canLocate(known)) {
      // A completed booking stays a receipt. Track edits of its existing
      // rows only as evidence for a later, independently accepted proposal.
      if (!prior || !completedBooking(known)) return;
      if (
        args.mode !== "select" ||
        result.outcome !== "ok" ||
        result.data.operational_status !== "eligible"
      )
        delete binding.locationRef;
      this.locations.set(ref, binding);
      return;
    }
    // Keep the checked version and retire proposals using the old stop.
    // The row is already in the snapshot. A denial grants no selection.
    if (prohibited) delete binding.locationRef;
    this.locations.set(ref, binding);
    this.invalidateLocation(ref, binding);
    if (prohibited) return;
    if (!known) this.collectingBookings.add(taskRef);
    const task: Task = known ?? {
      taskRef,
      kind: "booking",
      status: "collecting",
    };
    this.pendingLocations.set(taskRef, task);
    return task;
  }

  locationUpdateLookup(
    voiceSessionId: string,
    call: VoiceAgentToolCall,
    callId: string,
  ): PendingLocationUpdate | undefined {
    if (call.name !== "resolve_location") return;
    if (call.args.mode === "refine" || call.args.mode === "select") {
      const ref = call.args.location_task_ref;
      const prior = this.locations.get(ref);
      if (
        !prior ||
        prior.field !== call.args.field ||
        prior.version !== call.args.expected_resolution_version
      )
        return;
      if (!this.beginLocationEdit(ref, prior, call.args.mode)) return;
      return {
        callId,
        voiceSessionId,
        locationTaskRef: ref,
        taskRef: prior.taskRef,
        field: prior.field,
        mode: call.args.mode,
        priorVersion: prior.version,
        expectedVersion: prior.version + 1,
      };
    }
    if (call.args.mode !== "search" || !call.args.task_ref) return;
    const taskRef = call.args.task_ref;
    const field = call.args.field;
    const matches = [...this.locations.entries()].filter(
      ([, l]) => l.taskRef === taskRef && l.field === field,
    );
    if (!matches.length && this.mergedStops.has(taskRef)) {
      const task = this.known.get(taskRef);
      if (task && canLocate(task))
        return { callId, voiceSessionId, taskRef, field, mode: "search" };
    }
    if (matches.length !== 1) return;
    const [ref, prior] = matches[0]!;
    if (!this.beginLocationEdit(ref, prior, call.args.mode)) return;
    return {
      callId,
      voiceSessionId,
      locationTaskRef: ref,
      taskRef: prior.taskRef,
      field: prior.field,
      mode: "search",
      priorVersion: prior.version,
      expectedVersion: prior.version + 1,
    };
  }

  restoreLocation(
    ref: string,
    data: Record<string, unknown>,
    tasks: Task[],
    interrupted?: PendingLocationUpdate,
  ) {
    const binding = locationBinding(data);
    const prior = this.locations.get(ref);
    if (
      !binding ||
      data.location_task_ref !== ref ||
      !tasks.some((t) => t.taskRef === binding.taskRef && canLocate(t))
    )
      return;
    if (prior && !isDeepStrictEqual(prior, binding)) {
      const matchesInterrupted =
        !!interrupted &&
        interrupted.locationTaskRef === ref &&
        interrupted.taskRef === prior.taskRef &&
        interrupted.taskRef === binding.taskRef &&
        interrupted.field === prior.field &&
        interrupted.field === binding.field &&
        interrupted.priorVersion === prior.version &&
        binding.version === interrupted.expectedVersion &&
        (interrupted.mode === "select"
          ? validRef(binding.locationRef) &&
            binding.locationRef !== prior.locationRef &&
            (data.operational_status === "eligible" ||
              data.operational_status === "needs_input")
          : !binding.locationRef && data.operational_status === "not_checked");
      if (!matchesInterrupted) return;
      this.invalidateLocation(ref, binding);
    }
    this.locations.set(ref, binding);
    const clues = Array.isArray(data.current_clues)
      ? data.current_clues.flatMap((c) =>
          validRef(c?.clue_ref) &&
          typeof c.field === "string" &&
          Object.hasOwn(voiceLocationCluesSchema.shape, c.field)
            ? [{ clue_ref: c.clue_ref, field: c.field }]
            : [],
        )
      : [];
    const candidates = Array.isArray(data.candidates)
      ? data.candidates.flatMap((c) => {
          if (!validRef(c?.candidate_ref)) return [];
          const points = Array.isArray(c.pickup_point_options)
            ? c.pickup_point_options.flatMap((p: Record<string, unknown>) =>
                validRef(p?.pickup_point_ref)
                  ? [
                      {
                        pickup_point_ref: p.pickup_point_ref,
                        ...(validRef(p.label) ? { label: p.label } : {}),
                      },
                    ]
                  : [],
              )
            : [];
          return [
            {
              candidate_ref: c.candidate_ref,
              ...(validRef(c.label) ? { label: c.label } : {}),
              ...(points.length ? { pickup_point_options: points } : {}),
            },
          ];
        })
      : [];
    return {
      task_ref: binding.taskRef,
      field: binding.field,
      location_task_ref: ref,
      resolution_version: binding.version,
      expires_at: String(data.expires_at),
      ...(clues.length ? { current_clues: clues } : {}),
      ...(binding.locationRef && data.operational_status === "eligible"
        ? { location_ref: binding.locationRef }
        : { candidates }),
    };
  }

  // readCollectingLocation omits rows of already completed bookings. Keep
  // only their snapshot-listed bindings for checking an independently
  // authorized departure. Never expose them as locations on the receipt.
  completedStops(tasks: Task[], refs: string[]) {
    const completed = new Map<string, LocationBinding>();
    for (const ref of refs) {
      const binding = this.locations.get(ref);
      if (
        binding?.locationRef &&
        !binding.unverified &&
        tasks.some((t) => t.taskRef === binding.taskRef && completedBooking(t))
      )
        completed.set(ref, binding);
    }
    return completed;
  }

  // Keep the authorized draft's non-location terms. Only a verified
  // current field may supply a stop. A partial draft is not a tool call.
  projectPreparation(
    task: Task,
    call: VoiceAgentToolCall,
    verified: NonNullable<ReturnType<NativeTasks["restoreLocation"]>>[],
    completed: ReadonlyMap<string, LocationBinding>,
  ) {
    const taskRef = task.taskRef;
    if (
      call.name !== "prepare_booking" &&
      call.name !== "prepare_booking_change"
    )
      return { revalidation: call };
    const locations = verified.filter((l) => l.task_ref === taskRef);
    const merged = this.mergedStops.get(taskRef);
    const ownFields = new Set(
      [...this.locations.values()]
        .filter((l) => l.taskRef === taskRef)
        .map((l) => l.field),
    );
    if (!ownFields.size && !merged) return { revalidation: call };
    const stops: Record<string, unknown> = {
      ...(call.name === "prepare_booking" ? call.args : call.args.changes),
    };
    let complete = true;
    for (const field of ["pickup", "dropoff"] as const) {
      if (!ownFields.has(field) && !merged) continue;
      const key = field + "_location_ref";
      // Resolving another stop does not authorize adding it to a change.
      if (call.name === "prepare_booking_change" && !stops[key]) continue;
      // The receipt and this later draft have both reconciled. Only keep
      // the exact public ref returned for the draft, within its original TTL.
      const stop = !ownFields.size ? merged?.[field] : undefined;
      const saved = stop?.use === "originalOnly" && completed.get(stop.ref);
      if (
        saved &&
        saved.expiresAt > Date.now() &&
        saved.field === field &&
        saved.locationRef === stops[key]
      )
        continue;
      // Once a booking has its own location row, the API requires both
      // stops on that task, even if the new selection is still incomplete.
      const matches =
        merged && !ownFields.size
          ? verified.filter(
              (l) =>
                stop &&
                stop.use !== "invalidateOnly" &&
                l.field === field &&
                l.location_task_ref === stop.ref &&
                (stop.use === "followCorrections"
                  ? this.collectingBookings.has(l.task_ref)
                  : "location_ref" in l && l.location_ref === stops[key]),
            )
          : locations.filter((l) => l.field === field);
      const match = matches.length === 1 ? matches[0] : undefined;
      const current =
        match && "location_ref" in match ? match.location_ref : undefined;
      if (field === "pickup" && current !== stops[key])
        delete stops.pickup_point_ref;
      if (current) stops[key] = current;
      else {
        delete stops[key];
        complete = false;
      }
    }
    const args =
      call.name === "prepare_booking"
        ? stops
        : { ...call.args, changes: stops };
    const updated = { name: call.name, args };
    if (!complete) {
      this.restoredDrafts.delete(task);
      return {
        ...(locations.length ? { locations } : {}),
        partial_preparation: updated,
      };
    }
    const revalidation = voiceAgentToolCallSchema.parse(updated);
    if (this.restoredDrafts.has(task)) {
      const expected = revalidationTarget(revalidation);
      if (expected) this.restoredDrafts.set(task, expected);
      else this.restoredDrafts.delete(task);
    }
    return {
      ...(locations.length ? { locations } : {}),
      revalidation,
    };
  }

  record(
    call: VoiceAgentToolCall,
    callId: string,
    result: VoiceToolExecutionResult,
    waiting: boolean,
  ): Task | undefined {
    const executionRef = `exec_${callId}`;
    if (call.name === "resolve_location") {
      const changed = this.recordLocation(call.args, result, executionRef);
      const { location_ref, location_task_ref } = result.data;
      // A returned selection without a verified row can only suppress
      // fallback, never supply a stop or authorize a task.
      if (
        !changed &&
        result.outcome === "ok" &&
        validRef(location_ref) &&
        (!validRef(location_task_ref) ||
          this.locations.get(location_task_ref)?.locationRef !== location_ref)
      )
        this.unverifiedSelections.add(location_ref);
      return changed;
    }
    const { operation_ref, task_ref, proposal_ref, effect, confirmation_id } =
      result.data;
    if (call.name === "present_confirmation" && result.outcome === "ok") {
      this.bookingReadback =
        result.tool === call.name &&
        !result.error_code &&
        result.correlation_ref === executionRef &&
        (effect == null || effect === "create_booking") &&
        proposal_ref === call.args.proposal_ref &&
        this.bookingDrafts.has(proposal_ref) &&
        validRef(confirmation_id)
          ? {
              proposalRef: proposal_ref,
              confirmationId: confirmation_id,
              declined: false,
            }
          : undefined;
      return;
    }
    if (call.name === "respond_to_confirmation" && this.bookingReadback) {
      const { decision } = call.args;
      const readback = this.bookingReadback;
      const matchesReadback =
        call.args.proposal_ref === readback.proposalRef &&
        result.tool === call.name &&
        result.correlation_ref === executionRef;
      // The main session can repeat an answer already recorded by the
      // isolated session. With no active confirmation the API wrote nothing.
      if (
        matchesReadback &&
        decision !== "confirm" &&
        result.outcome === "rejected" &&
        result.error_code === "CONFIRMATION_NOT_ARMED"
      )
        return;
      // A replacement abandonment or a repeated receipt carries additional
      // fields. Only the ordinary API decision can open a count correction.
      readback.declined =
        matchesReadback &&
        (decision === "reject" || decision === "correct") &&
        result.outcome === "ok" &&
        !result.error_code &&
        isDeepStrictEqual(result.data, {
          proposal_ref: readback.proposalRef,
          confirmation_id: readback.confirmationId,
          decision_status: decision === "reject" ? "rejected" : "corrected",
        });
    }
    if (
      call.name === "respond_to_confirmation" &&
      call.args.decision === "confirm"
    ) {
      const task = this.fresh.get(call.args.proposal_ref);
      if (!task) return;
      if (
        result.outcome === "pending" ||
        result.error_code === "OPERATION_PENDING"
      ) {
        task.status = "pending";
      } else if (result.outcome === "ok") {
        requireValid(
          result.tool === call.name &&
            result.correlation_ref === executionRef &&
            operation_ref === task.operationRef &&
            (task_ref == null || task_ref === task.taskRef) &&
            effect === this.effects.get(task.taskRef),
        );
        task.status =
          result.data.receipt_status === "succeeded" ? "succeeded" : "pending";
        const resource =
          result.data.booking_ref ??
          result.data.case_ref ??
          result.data.refund_ref ??
          result.data.callback_ref;
        if (validRef(resource)) task.resourceRefs = [resource];
      } else return;
      this.retire(call.args.proposal_ref);
      task.activeProposalRef = null;
      return task;
    }
    if (result.outcome !== "ok") return;
    if (call.name === "get_operation_status") {
      // An explicit status lookup can be the first tool result for an
      // existing operation. Bind it only to the server's returned task.
      const kind = (Object.keys(taskEffects) as Task["kind"][]).find((k) =>
        matchesEffect(k, effect),
      );
      requireValid(
        kind && validRef(task_ref) && operation_ref === call.args.operation_ref,
      );
      const known = this.known.get(task_ref);
      // Looking up a cancelled preview can still return its collecting
      // intent. Only an actual receipt can put it back into the snapshot.
      const retired = this.retiredPreviews.get(operation_ref);
      if (
        !known &&
        retired &&
        checkOperation(retired, executionRef, result).draft
      )
        return;
      const task = known ?? {
        taskRef: task_ref,
        operationRef: operation_ref,
        kind,
        status: "collecting",
      };
      this.reconcile(task, executionRef, result);
      if (!known && !canPrepare(task)) this.deferredReceipts.add(task);
      return;
    }
    const kind = preparations[call.name]?.kind;
    if (!kind) return;
    requireValid(
      result.tool === call.name &&
        result.correlation_ref === executionRef &&
        validRef(task_ref) &&
        validRef(operation_ref) &&
        validRef(proposal_ref) &&
        (!("task_ref" in call.args) ||
          !call.args.task_ref ||
          call.args.task_ref === task_ref) &&
        !this.retired.has(proposal_ref) &&
        !this.fresh.has(proposal_ref),
    );
    const previous = this.known.get(task_ref);
    requireValid(!previous || canPrepare(previous));
    if (waiting && call.name === "prepare_callback") {
      const original = this.waitingCallbacks.get(task_ref);
      this.waitingCallbacks.set(task_ref, {
        replaces: call.args.replace_handoff_ref,
        previous: original ? original.previous : previous,
        previousTarget: original
          ? original.previousTarget
          : this.targets.get(task_ref),
      });
    }
    if (previous?.activeProposalRef) this.retire(previous.activeProposalRef);
    const task: Task = {
      taskRef: task_ref,
      kind,
      status: "prepared",
      operationRef: operation_ref,
      activeProposalRef: proposal_ref,
    };
    this.bind(task, effect);
    this.rememberMergedStops(task_ref, call);
    const target = preparationTarget(call);
    if (target) this.targets.set(task.taskRef, target);
    this.fresh.set(proposal_ref, task);
    if (
      call.name === "prepare_booking" &&
      !task_ref.startsWith("task_rebook_") &&
      !proposal_ref.startsWith("prop_new_rebook_") &&
      result.data.booking_ref == null &&
      result.data.replacement_summary == null
    )
      this.bookingDrafts.set(proposal_ref, call.args);
    return task;
  }

  merge(content: VoiceDialogueSnapshotContent, changed: Task) {
    const refs = new Set(content.locationTaskRefs);
    for (const [ref, binding] of this.locations)
      if (this.pendingLocations.has(binding.taskRef)) refs.add(ref);
    const tasks = (content.tasks ?? []).map((stored) => {
      const location = this.pendingLocations.get(stored.taskRef);
      if (location)
        requireValid(
          canLocate(stored) &&
            stored.kind === location.kind &&
            (stored.operationRef ?? null) === (location.operationRef ?? null) &&
            (stored.activeProposalRef ?? null) ===
              (location.activeProposalRef ?? null),
        );
      const current = this.known.get(stored.taskRef);
      if (!current) return stored;
      requireValid(
        canBindKind(stored, current.kind) &&
          (!stored.operationRef ||
            stored.operationRef === current.operationRef) &&
          (canPrepare(stored) || !canPrepare(current)) &&
          (stored.status !== "succeeded" || current.status === "succeeded"),
      );
      if (!location && current === changed && current.activeProposalRef)
        requireValid(stored.activeProposalRef !== current.activeProposalRef);
      // Carry forward late receipts, including those observed by a read
      // which must not itself resolve an input or invalidate a live slot.
      return current === changed || !canPrepare(current)
        ? { ...stored, ...current }
        : stored;
    });
    if (!tasks.some((t) => t.taskRef === changed.taskRef)) tasks.push(changed);
    for (const task of this.pendingLocations.values()) {
      if (!tasks.some((t) => t.taskRef === task.taskRef)) tasks.push(task);
    }
    this.pendingLocations.clear();
    // Neither a read nor an ongoing wait writes a turn. Include only their
    // outstanding receipts, without filling later snapshot gaps.
    for (const receipt of this.deferredReceipts) {
      if (!tasks.some((t) => t.taskRef === receipt.taskRef))
        tasks.push(receipt);
    }
    this.deferredReceipts.clear();
    return voiceDialogueSnapshotContentSchema.parse({
      ...content,
      tasks,
      ...(refs.size ? { locationTaskRefs: [...refs] } : {}),
      activeTaskRef: changed.taskRef,
      activeConfirmationSlot: null,
      confirmationId: null,
    });
  }

  canReusePrepareId(call: VoiceAgentToolCall, priorTaskRef: string) {
    const prior = this.known.get(priorTaskRef);
    if (!prior || prior.kind !== preparations[call.name]?.kind) return false;
    const target = preparationTarget(call);
    const previousTarget = this.targets.get(priorTaskRef);
    if (!target || !previousTarget) return false;
    const restored = this.restoredDrafts.get(prior);
    if ("task_ref" in call.args && call.args.task_ref)
      return (
        call.args.task_ref === priorTaskRef &&
        !!restored &&
        revalidationTarget(call) === restored &&
        canPrepare(prior)
      );
    return target !== previousTarget && revalidationTarget(call) !== restored;
  }

  private hasUnavailableStop(proposalRef: string) {
    const task = this.fresh.get(proposalRef);
    const stops = task && this.mergedStops.get(task.taskRef);
    return (
      stops &&
      Object.values(stops).some(({ ref }) => {
        const row = this.locations.get(ref);
        return (
          !row?.locationRef || row.unverified || row.expiresAt <= Date.now()
        );
      })
    );
  }

  private isPassengerCorrection(task: Task, args: BookingArgs) {
    const ref = task.activeProposalRef;
    if (
      !ref ||
      task.status !== "prepared" ||
      !this.bookingReadback?.declined ||
      this.bookingReadback.proposalRef !== ref ||
      this.fresh.get(ref) !== task ||
      this.hasUnavailableStop(ref)
    )
      return false;
    const previous = this.bookingDrafts.get(ref);
    return (
      !!previous &&
      previous.passenger_count !== args.passenger_count &&
      isDeepStrictEqual(
        {
          ...previous,
          task_ref: undefined,
          passenger_count: args.passenger_count,
        },
        { ...args, task_ref: undefined },
      )
    );
  }

  rejection(
    call: VoiceAgentToolCall,
    callId: string,
  ): VoiceToolExecutionResult | undefined {
    if (
      (call.name === "present_confirmation" ||
        call.name === "respond_to_confirmation") &&
      (this.retired.has(call.args.proposal_ref) ||
        this.hasUnavailableStop(call.args.proposal_ref) ||
        (this.requireFreshConfirmation &&
          !this.fresh.has(call.args.proposal_ref)))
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
    const kind = preparations[call.name]?.kind;
    if (!kind) return;
    const ref = "task_ref" in call.args ? call.args.task_ref : undefined;
    const target = preparationTarget(call);
    const bound = ref ? this.known.get(ref) : undefined;
    if (
      ref &&
      !bound &&
      this.collectingBookings.has(ref) &&
      kind !== "booking" &&
      !(
        call.name === "prepare_booking_change" &&
        (call.args.changes.pickup_location_ref ||
          call.args.changes.dropoff_location_ref)
      )
    )
      return {
        tool: call.name,
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
        error_message:
          "Check the existing operation and reuse its task reference for the same work.",
        suggested_next_actions: ["get_operation_status"],
        data: {},
        correlation_ref: callId,
      };
    const task =
      bound ??
      (ref && kind === "callback"
        ? [...this.retiredPreviews.values()].find((t) => t.taskRef === ref)
        : undefined) ??
      [...this.known.values()].find((t) => {
        if (t.kind !== kind) return false;
        // Another server-issued task can describe the same route. A
        // model-supplied string alone cannot split a draft or a receipt.
        if (ref && kind === "booking" && this.collectingBookings.has(ref))
          return false;
        // Let the API verify ownership under lock. Skip only this draft:
        // a second task or receipt on the same route still blocks the call.
        if (
          !ref &&
          call.name === "prepare_booking" &&
          this.isPassengerCorrection(t, call.args)
        )
          return false;
        const existing = this.targets.get(t.taskRef);
        // A successful receipt identifies the result, not the original
        // trip or case request. Only the API can compare the consumed
        // proposal under lock. Do not disclose its contents to this route.
        if (
          !ref &&
          (kind === "booking" || kind === "customer_case") &&
          target &&
          !existing &&
          t.status === "succeeded" &&
          validRef(t.operationRef) &&
          t.resourceRefs?.some(validRef)
        )
          return false;
        return !target || !existing || target === existing;
      });
    if (task && (!bound || task.kind !== kind || !canPrepare(task)))
      return {
        tool: call.name,
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
        error_message:
          "Check the existing operation and reuse its task reference for the same work.",
        suggested_next_actions: ["get_operation_status"],
        data: { operation_ref: task.operationRef },
        correlation_ref: callId,
      };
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
  readonly tasks = new NativeTasks();
  private persisting = false;
  // prepare_* calls are serialized. Only the admitting generation can
  // acknowledge this event. A disconnected HTTP callback cannot clear it.
  private dispatched: ReturnType<typeof preparationLookup>;
  private dispatchedLocation: PendingLocationUpdate | undefined;

  private snapshotVersion = 0;
  private savedOperations: Pick<Task, "taskRef" | "kind" | "operationRef">[] =
    [];
  private attempts = 0;
  private current: Attempt | undefined;
  private readonly admittedLeg: boolean;
  private untouchedAdmission: boolean;
  private cancelledWaitVersion: number | undefined;
  private waitingRef: string | undefined;
  /** The session version at which an operator was seen taking over. */
  private takeoverVersion = 0;
  // A confirm that replaces the wait with a callback. The API can store it
  // although its reply never arrives, so it stays open until a reply or the
  // API's own records settle it.
  private replacement:
    | {
        readonly callId: string;
        readonly proposalRef: string;
        readonly task: Task;
        reply: "awaited" | "lost" | "checking";
        /** From the first look for the result, how long to go on looking. */
        lookUntil?: number;
        /** The API no longer keeps the caller waiting. Why is not known. */
        waitOver?: boolean;
      }
    | undefined;
  /** The task settled that way, until a new connection is told of it. */
  private settledRef: string | undefined;

  constructor(
    private readonly options: NativeProviderRecoveryOptions,
    private binding: Session,
    private readonly duplex: NativeAudioDuplexSession,
    private readonly ownsMedia: () => boolean,
    private readonly resume: (
      generation: number,
      prepared?: { callId: string; taskRef: string },
    ) => void,
    private readonly stop: () => void,
    /** The callback is proven to have ended the wait. */
    private readonly waitReplaced: () => void = () => undefined,
  ) {
    this.untouchedAdmission = isOpeningSession(binding);
    this.admittedLeg =
      binding.dialogState === "admitted" &&
      binding.mediaState === "connecting" &&
      binding.leaseEpoch === 0;
  }

  trackPreparation(
    call: VoiceAgentToolCall,
    callId: string,
    generation: number,
  ) {
    // onDispatch runs for every tool, including the first location search
    // without a task_ref, confirmations and reads that can reveal a receipt.
    // Neither a lost reply nor a cleared pending lookup restores eligibility.
    this.untouchedAdmission = false;
    if (call.name === "resolve_location") {
      const pendingLocation = this.tasks.locationUpdateLookup(
        this.binding.voiceSessionId,
        call,
        callId,
      );
      if (pendingLocation) {
        requireValid(!this.dispatched && !this.dispatchedLocation);
        this.dispatchedLocation = pendingLocation;
      }
      return;
    }
    const replacing = this.tasks.confirmedReplacement(call);
    // A repeated answer does not show what became of the first one.
    if (replacing && replacing.task !== this.replacement?.task)
      this.replacement = { callId, ...replacing, reply: "awaited" };
    const pending = preparationLookup(
      this.binding.voiceSessionId,
      call,
      callId,
      generation,
    );
    if (pending) {
      requireValid(!this.dispatched && !this.dispatchedLocation);
      this.dispatched = pending;
    }
  }

  get pending() {
    return !!this.current;
  }

  /** Whether to look again for the result of a confirm whose reply was lost.
   * Neither the caller nor the model has a reason to ask for it. */
  get looksForReplacement() {
    const open = this.replacement;
    return (
      open?.reply === "lost" &&
      Date.now() < (open.lookUntil ?? 0) &&
      this.live() &&
      !this.pending
    );
  }

  /** Nobody will answer this caller if the AI stops now. */
  get waitOver() {
    return this.replacement?.waitOver === true;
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
    // A write with no acknowledgement could still land. Never race it
    // with a restore that would expose a stale snapshot.
    if (this.persisting || !previous || delay === undefined || !this.live())
      return this.stop();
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

  // The API authorizes individual tools in handoff_wait (including
  // callback replacement). Keep that decision separate from resumption,
  // but never mint a capability using a different call or lease.
  checkToolSession(session: Session) {
    // Nothing shows yet why the wait ended. No tool may run on that alone.
    const unexplained =
      !!this.replacement && session.conversationMode === "active";
    const takeover = this.takeover(session);
    try {
      requireValid(this.live());
      if (takeover === "pending") {
        this.verifyCall(session);
        requireValid(session.dialogState !== "closed");
        this.takeoverVersion = Math.max(
          this.takeoverVersion,
          session.sessionVersion,
        );
      } else if (session.conversationMode === "handoff_wait") {
        if (takeover === "failed") this.verifyCall(session);
        else this.verifyBinding(session);
        requireValid(
          session.dialogState !== "closed" &&
            (session.mediaState === "active" ||
              this.attachedAdmission(session)),
        );
        this.binding = session;
        this.cancelledWaitVersion = undefined;
      } else if (unexplained) {
        this.noteWaitOver(this.replacement!, session);
      } else {
        this.verifySession(session);
      }
    } catch (error) {
      this.stop();
      throw error;
    }
    if (takeover === "pending")
      throw new Error("A human is taking over this call.");
    // recordToolResult has the records checked if the reply was lost.
    if (unexplained)
      throw new Error("The wait just ended. Retry this request.");
  }

  /** What became of the wait when an operator picked up. The API then moves
   * the call to a new lease. If their media never starts, it gives the caller
   * back to this AI under another one (contract §8.3), which this route then
   * follows. In between no tool may run, but this connection can still be
   * needed. Any other change of lease or owner ends the route. */
  private takeover(session: Session): "pending" | "failed" | undefined {
    const { binding } = this;
    if (
      this.cancelledWaitVersion !== undefined ||
      (!this.waitingRef && binding.conversationMode !== "handoff_wait")
    )
      return;
    // Read before the takeover, but received after it.
    if (session.sessionVersion < this.takeoverVersion) return "pending";
    if (
      !(session.leaseEpoch > binding.leaseEpoch) ||
      !(session.sessionVersion > binding.sessionVersion)
    )
      return;
    if (session.conversationMode === "connecting")
      return session.controlOwner === "coordinator" ||
        session.controlOwner === "human"
        ? "pending"
        : undefined;
    return session.conversationMode === "handoff_wait" &&
      session.controlOwner === "ai"
      ? "failed"
      : undefined;
  }

  private noteWaitOver(
    open: NonNullable<NativeProviderRecovery["replacement"]>,
    session: Session,
  ) {
    open.waitOver = false;
    this.verifyBinding(session);
    requireValid(session.conversationMode === "active");
    open.waitOver = true;
  }

  private endWait() {
    this.cancelledWaitVersion = this.binding.sessionVersion;
    this.waitingRef = undefined;
    this.replacement = undefined;
    return this.tasks.finishWait();
  }

  // Return only work that can be persisted on the active leg. A confirmed
  // callback can itself end the wait within the API transaction.
  recordToolResult(
    call: VoiceAgentToolCall,
    callId: string,
    result: VoiceToolExecutionResult,
    waiting: boolean,
  ) {
    // An executor can also return a result without invoking onDispatch.
    this.untouchedAdmission = false;
    if (this.dispatched?.callId === callId) {
      // A transport failure on the current wire has no authoritative
      // outcome either. Do not let a subsequent prepare overwrite it.
      requireValid(
        result.outcome !== "unavailable" && result.outcome !== "pending",
      );
      this.dispatched = undefined;
    }
    if (this.dispatchedLocation?.callId === callId) {
      requireValid(
        result.outcome !== "pending" &&
          !(
            result.outcome === "unavailable" &&
            result.error_code === "CAPABILITY_UNAVAILABLE"
          ),
      );
      this.dispatchedLocation = undefined;
    }
    if (
      result.outcome === "ok" &&
      (call.name === "request_handoff" || call.name === "cancel_handoff")
    ) {
      const { handoff_ref, status, conversation_mode } = result.data;
      // A request can return a minimal acknowledgement. Forward it, but
      // never treat it as proof that a queued handoff was cancelled.
      const correlated =
        result.tool === call.name &&
        result.correlation_ref === `exec_${callId}`;
      if (call.name === "request_handoff") {
        this.waitingRef =
          correlated &&
          validRef(handoff_ref) &&
          conversation_mode === "handoff_wait" &&
          (status === "requested" ||
            status === "queued" ||
            status === "ringing")
            ? handoff_ref
            : undefined;
        this.cancelledWaitVersion = undefined;
      } else {
        requireValid(
          correlated &&
            handoff_ref === call.args.handoff_ref &&
            status === "cancelled",
        );
        if (waiting && conversation_mode === "active") {
          requireValid(!this.waitingRef || this.waitingRef === handoff_ref);
          return this.endWait();
        }
      }
      this.tasks.invalidateConfirmations();
    }
    const changed = this.tasks.record(call, callId, result, waiting);
    const open = this.replacement;
    if (open) {
      const answer = waiting && call.name === "respond_to_confirmation";
      // A repeated receipt does not name the queue that it replaced.
      const inconclusive =
        result.outcome === "ok"
          ? result.data.idempotent_replay === true
          : result.outcome !== "rejected" ||
            result.error_code === "OPERATION_PENDING";
      if (answer && inconclusive && result.data.replaced_handoff_ref == null) {
        if (open.reply === "awaited") open.reply = "lost";
      } else if (answer && open.callId === callId && open.reply === "awaited")
        this.replacement = undefined;
      // Outside the wait, checkToolSession kept this tool from running.
      if (open.reply === "lost" && (!waiting || (answer && inconclusive)))
        // Never as prepared. The route would let a prepare reuse its call ID.
        return { ...open.task, status: "pending" as const };
    }
    // An active confirmation already has a durable prepare to reconcile.
    // During a wait even that prepare was deferred, so cancellation above
    // must save the operation even if its outcome is still pending.
    if (!waiting) return changed?.status === "pending" ? undefined : changed;
    if (call.name !== "respond_to_confirmation") return;
    if (changed?.kind !== "callback" || result.outcome !== "ok") {
      requireValid(result.data.replaced_handoff_ref == null);
      return;
    }
    // NativeTasks.record has already matched this exact fresh proposal,
    // execution, effect and operation. A non-replacing callback leaves the
    // queue intact, even with a successful receipt.
    const expected = this.tasks.replacementFor(changed);
    const { callback_ref, replaced_handoff_ref } = result.data;
    requireValid(
      changed.status === "succeeded" &&
        validRef(callback_ref) &&
        changed.resourceRefs?.[0] === callback_ref &&
        (replaced_handoff_ref ?? undefined) === expected,
    );
    if (!expected) return;
    requireValid(expected === this.waitingRef);
    this.endWait();
    return changed;
  }

  private verifyBinding(session: Session) {
    this.verifyCall(session);
    requireValid(
      session.leaseEpoch === this.binding.leaseEpoch &&
        session.controlOwner === "ai",
    );
  }

  /** The same call, no older than last seen. Says nothing about who owns it. */
  private verifyCall(session: Session) {
    const binding = this.binding;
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
        Number.isSafeInteger(session.sessionVersion) &&
        session.sessionVersion > 0 &&
        session.sessionVersion >= binding.sessionVersion,
    );
  }

  // Admission saves media_state as connecting. The API changes it to active
  // with the first control event it applies, or with the request for a
  // human, so a first connection can drop and recover before that. A call
  // that began waiting before #4418 stays connecting after the wait is
  // cancelled. Observing active permanently rules out this fallback.
  private attachedAdmission(session: Session) {
    return (
      this.admittedLeg &&
      this.binding.mediaState === "connecting" &&
      session.mediaState === "connecting" &&
      this.options.isPbxAttached?.() === true
    );
  }

  private verifySession(session: Session) {
    this.verifyBinding(session);
    this.untouchedAdmission &&=
      session.sessionVersion === this.binding.sessionVersion &&
      isOpeningSession(session);
    const resumedAfterCancel =
      this.cancelledWaitVersion !== undefined &&
      session.sessionVersion > this.cancelledWaitVersion &&
      session.conversationMode === "active" &&
      session.dialogState === "collecting";
    if (this.binding.conversationMode === "handoff_wait")
      requireValid(resumedAfterCancel);
    requireValid(
      (session.mediaState === "active" ||
        (this.attachedAdmission(session) &&
          (session.dialogState === "admitted" || resumedAfterCancel))) &&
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
    if (this.replacement) {
      await this.settleReplacement(
        this.replacement,
        previous,
        signal,
        check,
        Date.now() + SETTLE_TIMEOUT_MS,
      );
      check();
      // The new connection still gets all of its time.
      clearTimeout(attempt.timer);
      attempt.timer = setTimeout(this.stop, ATTEMPT_TIMEOUT_MS);
    }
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

    const { session, expiresAt, publicProjection, prepared } =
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
        (expiresAt === null ? this.canResumeOpening() : expiresAt > Date.now()),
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
    this.settledRef = undefined;
    check();
    this.cancel();
    this.resume(generation, prepared);
  }

  private rememberSnapshot(version: number, tasks: Task[]) {
    // A first native write can carry forward operations that this worker
    // hasn't looked up yet. They are already durable, even if a subsequent
    // read is the first time NativeTasks sees their receipts.
    this.savedOperations = tasks
      .filter((task) => task.operationRef != null)
      .map(({ taskRef, kind, operationRef }) => ({
        taskRef,
        kind,
        operationRef,
      }));
    this.snapshotVersion = version;
  }

  private async readSnapshot(signal: AbortSignal, check: () => void) {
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
      Number.isSafeInteger(session.inputEpoch) &&
        session.inputEpoch >= 0 &&
        Number.isSafeInteger(session.lastAppliedControlSequence) &&
        session.lastAppliedControlSequence >= 0,
    );
    if (snapshot === null) {
      requireValid(this.snapshotVersion === 0);
      return { session, binding, capability, snapshot, content: null };
    }
    requireValid(
      snapshot.voiceSessionId === voiceSessionId &&
        validRef(snapshot.snapshotId) &&
        validRef(snapshot.turnId) &&
        Number.isSafeInteger(snapshot.mediaEpoch) &&
        snapshot.mediaEpoch >= 0 &&
        Number.isSafeInteger(snapshot.sessionVersion) &&
        snapshot.sessionVersion > 0 &&
        snapshot.sessionVersion >= this.snapshotVersion &&
        snapshot.sessionVersion <= session.sessionVersion &&
        Number.isSafeInteger(snapshot.inputEpoch) &&
        snapshot.inputEpoch >= 0 &&
        snapshot.inputEpoch <= session.inputEpoch &&
        Date.parse(snapshot.retentionExpiresAt) > Date.now(),
    );
    const content = voiceDialogueSnapshotContentSchema.parse(snapshot.content);
    requireValid(
      !content.handoff &&
        (!content.conversationMode || content.conversationMode === "active") &&
        (!content.activeTaskRef ||
          content.tasks?.some((t) => t.taskRef === content.activeTaskRef)),
    );
    const tasks = content.tasks ?? [];
    validateTaskRefs(tasks);
    for (const saved of this.savedOperations) {
      requireValid(
        tasks.some(
          (task) =>
            task.taskRef === saved.taskRef &&
            task.kind === saved.kind &&
            task.operationRef === saved.operationRef,
        ),
      );
    }
    this.rememberSnapshot(snapshot.sessionVersion, tasks);
    return { session, binding, capability, snapshot, content };
  }

  /** Only the serial mutation queue writes. Resolve the native turn and
   * append under its new CAS version with the same capability (V0106).
   * Never acknowledge a proposal if either step is uncertain.
   * Returns the receipt of a callback whose reply was lost, once proven. */
  async persistTask(
    task: Task,
    signal: AbortSignal,
  ): Promise<VoiceToolExecutionResult | undefined> {
    const open = this.replacement;
    // That confirm may only just have been stored, so look more than once.
    if (open?.reply === "lost") return this.lookFor(open, 750);
    const check = this.connectedCheck(signal);
    check();
    await this.saveChange(task, signal, check);
    return undefined;
  }

  /** One more look, also from the mutation queue. */
  async lookAgain() {
    const open = this.replacement;
    return open?.reply === "lost" ? this.lookFor(open, 0) : undefined;
  }

  private connectedCheck(signal: AbortSignal) {
    return () => {
      signal.throwIfAborted();
      requireValid(this.live() && !this.pending && this.duplex.isConnected());
    };
  }

  private async lookFor(
    open: NonNullable<NativeProviderRecovery["replacement"]>,
    ms: number,
  ) {
    // The deadline of that confirm may be what lost its reply.
    const signal = AbortSignal.any([
      this.options.signal,
      AbortSignal.timeout(SETTLE_TIMEOUT_MS),
    ]);
    const lookUntil = (open.lookUntil ??= Date.now() + SETTLE_TIMEOUT_MS);
    open.reply = "checking";
    const receipt = await this.settleReplacement(
      open,
      this.duplex.getConnectionGeneration?.() ?? 0,
      signal,
      this.connectedCheck(signal),
      Date.now() + ms,
    );
    open.reply = "lost";
    // Nobody answers this caller, and the AI may not go on without proof.
    if (!receipt && this.replacement === open)
      requireValid(!open.waitOver || Date.now() < lookUntil);
    return receipt;
  }

  private async saveChange(task: Task, signal: AbortSignal, check: () => void) {
    requireValid(!this.persisting);
    this.persisting = true;
    try {
      const stored = await this.readSnapshot(signal, check);
      await this.saveTask(task, stored, signal, check);
    } finally {
      this.persisting = false;
    }
  }

  /** The reply to a confirm that replaces the wait was lost. An active session
   * does not prove that this callback ended the wait. Go on only if the API's
   * records show the callback as stored and that very queue as cancelled.
   * Only reads, and never repeats the confirm. Without an answer, or while
   * the wait goes on, nothing changes. */
  private async settleReplacement(
    open: NonNullable<NativeProviderRecovery["replacement"]>,
    generation: number,
    signal: AbortSignal,
    check: () => void,
    until: number,
  ): Promise<VoiceToolExecutionResult | undefined> {
    const { task } = open;
    const usable = () => {
      try {
        check();
        // A new connection may have settled it meanwhile.
        return this.replacement === open;
      } catch {
        return false;
      }
    };
    let proof: Awaited<ReturnType<typeof this.proveReplacement>>;
    for (let wait = 250; ; wait = Math.min(2 * wait, LOOK_EVERY_MS)) {
      proof = await this.proveReplacement(open, generation, signal, usable);
      if (proof) break;
      if (!usable() || Date.now() + wait > until) return undefined;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    this.endWait();
    this.settledRef = task.taskRef;
    this.waitReplaced();
    // Verifies the session again, now as one that no longer waits.
    await this.saveChange(task, signal, check);
    // The reply that was lost.
    return {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: {
        proposal_ref: open.proposalRef,
        task_ref: task.taskRef,
        operation_ref: task.operationRef,
        effect: "schedule_callback",
        receipt_status: "succeeded",
        ...proof,
        receipt_instruction: REPLACED_WAIT_INSTRUCTION,
      },
      correlation_ref: `settled_${randomUUID()}`,
    };
  }

  private async proveReplacement(
    open: NonNullable<NativeProviderRecovery["replacement"]>,
    generation: number,
    signal: AbortSignal,
    usable: () => boolean,
  ) {
    const { api } = this.options;
    const { task } = open;
    const ask = async <T>(request: Promise<T>) => {
      const reply = await request.catch(() => undefined);
      return usable() ? reply : undefined;
    };
    const { voiceSessionId, resourceScopeId, routeProfileVersion, leaseEpoch } =
      this.binding;
    const session = (await ask(api.getSession(voiceSessionId, signal)))
      ?.session;
    if (!session || session.conversationMode === "handoff_wait") return;
    this.noteWaitOver(open, session);
    const handoffRef = this.tasks.replacementFor(task);
    requireValid(
      validRef(task.operationRef) &&
        validRef(handoffRef) &&
        handoffRef === this.waitingRef,
    );
    const calls = [
      {
        name: "get_operation_status",
        args: { operation_ref: task.operationRef },
      },
      { name: "get_handoff_status", args: { handoff_ref: handoffRef } },
    ] as const;
    const capability = await ask(
      api.issueCapability(
        {
          voiceSessionId,
          resourceScopeId,
          routeProfileVersion,
          leaseEpoch,
          scopes: [
            "session_execute",
            ...calls.map(({ name }) => scopeForVoiceTool(name)),
          ],
        },
        signal,
      ),
    );
    if (!capability) return;
    const [operation, queue] = await Promise.all(
      calls.map((toolCall) =>
        ask(
          this.readTool(toolCall, session, capability.token, signal, {
            generation,
          }),
        ).then((read) =>
          read?.result.outcome === "unavailable" ? undefined : read,
        ),
      ),
    );
    if (!operation || !queue) return;
    const { data } = queue.result;
    requireValid(
      queue.result.tool === "get_handoff_status" &&
        queue.result.outcome === "ok" &&
        queue.result.correlation_ref === queue.executionRef &&
        data.handoff_ref === handoffRef &&
        data.status === "cancelled" &&
        data.conversation_mode === "active",
    );
    const { status, resource_ref } = this.tasks.reconcile(
      task,
      operation.executionRef,
      operation.result,
    );
    requireValid(status === "succeeded" && validRef(resource_ref));
    return { callback_ref: resource_ref, replaced_handoff_ref: handoffRef };
  }

  /** A read-only tool call of the worker itself. */
  private async readTool(
    toolCall: VoiceAgentToolCall,
    session: Session,
    token: string,
    signal: AbortSignal,
    context: { generation: number; executionRef?: string | undefined },
  ) {
    const { executionRef } = context;
    const trustedContext = buildTrustedExecutionContext({
      voiceSessionId: session.voiceSessionId,
      resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion,
      leaseEpoch: session.leaseEpoch,
      sessionVersion: session.sessionVersion,
      inputEpoch: session.inputEpoch ?? 0,
      lastProcessedInputSequence: session.lastAppliedControlSequence ?? 0,
      providerConnectionGeneration: context.generation,
      providerCallId: `recovery_${randomUUID()}`,
      ...(executionRef ? { executionRef } : {}),
    });
    const result = voiceToolExecutionResultSchema.parse(
      await this.options.api.executeToolCall(
        session.voiceSessionId,
        token,
        { toolCall, trustedContext },
        signal,
      ),
    );
    return { executionRef: trustedContext.executionRef, result };
  }

  private async saveTask(
    task: Task,
    {
      session,
      capability,
      snapshot,
      content,
    }: Awaited<ReturnType<NativeProviderRecovery["readSnapshot"]>>,
    signal: AbortSignal,
    check: () => void,
  ) {
    const { api } = this.options;
    check();
    const { voiceSessionId, inputEpoch, sessionVersion } = session;
    requireValid(
      session.pendingInput === false &&
        session.commitStatus !== "pending" &&
        session.confirmationState !== "accepted",
    );
    const next = this.tasks.merge(
      content ?? new VoiceDialogueState().toSnapshotContent(),
      task,
    );
    validateTaskRefs(next.tasks ?? []);
    const { session: admitted } = await api.resolveInput(
      voiceSessionId,
      capability.token,
      {
        expectedSessionVersion: sessionVersion,
        inputEpoch,
        resolution: "relevant",
      },
      signal,
    );
    check();
    this.verifySession(admitted);
    requireValid(
      admitted.sessionVersion === sessionVersion + 1 &&
        admitted.inputEpoch === inputEpoch &&
        admitted.pendingInput === false &&
        admitted.lastAppliedControlSequence ===
          session.lastAppliedControlSequence,
    );
    const turnId = `native_${randomUUID()}`;
    const mediaEpoch = snapshot?.mediaEpoch ?? 0;
    const { snapshot: saved } = await api.persistDialogueSnapshot(
      voiceSessionId,
      capability.token,
      {
        expectedSessionVersion: admitted.sessionVersion,
        inputEpoch,
        mediaEpoch,
        turnId,
        content: next,
      },
      signal,
    );
    check();
    requireValid(
      saved.voiceSessionId === voiceSessionId &&
        saved.sessionVersion === admitted.sessionVersion &&
        saved.inputEpoch === inputEpoch &&
        saved.mediaEpoch === mediaEpoch &&
        saved.turnId === turnId &&
        validRef(saved.snapshotId) &&
        Date.parse(saved.retentionExpiresAt) > Date.now() &&
        isDeepStrictEqual(saved.content, next),
    );
    this.rememberSnapshot(saved.sessionVersion, next.tasks ?? []);
    return {
      session: admitted,
      expiresAt: Date.parse(saved.retentionExpiresAt),
    };
  }

  private canResumeOpening() {
    return (
      this.untouchedAdmission &&
      this.options.isPbxAttached?.() === true &&
      this.snapshotVersion === 0 &&
      !this.savedOperations.length &&
      !this.persisting &&
      !this.dispatched &&
      !this.dispatchedLocation &&
      !this.waitingRef &&
      !this.replacement &&
      this.cancelledWaitVersion === undefined
    );
  }

  private async restore(
    generation: number,
    signal: AbortSignal,
    check: () => void,
  ) {
    const { api } = this.options;
    const stored = await this.readSnapshot(signal, check);
    const { session, binding, snapshot, content } = stored;
    check();
    const { voiceSessionId } = binding;
    if (snapshot === null) requireValid(this.canResumeOpening());
    else requireValid(content?.tasks?.length);
    const pendingLocation =
      this.dispatchedLocation?.voiceSessionId === voiceSessionId
        ? this.dispatchedLocation
        : undefined;
    const tasks = this.tasks.beginRecovery(
      content?.tasks ?? [],
      pendingLocation,
    );
    const pending = this.dispatched;
    let repair: Task | undefined;
    if (pending) {
      const { taskRef, kind, operationRef, proposalRef } = pending;
      const index = tasks.findIndex((t) => t.taskRef === taskRef);
      const previous = tasks[index];
      requireValid(
        !previous || (canBindKind(previous, kind) && canPrepare(previous)),
      );
      if (previous?.activeProposalRef)
        this.tasks.retire(previous.activeProposalRef);
      repair = {
        taskRef,
        kind,
        status: "prepared",
        operationRef: previous?.operationRef ?? operationRef,
        activeProposalRef: proposalRef,
      };
      if (previous) tasks[index] = repair;
      else tasks.push(repair);
      validateTaskRefs(tasks);
    }
    if (content?.activeConfirmationSlot)
      this.tasks.retire(content.activeConfirmationSlot.proposalRef);
    const locationRefs = tasks.some(canLocate)
      ? [...new Set(content?.locationTaskRefs)]
      : [];
    const completed = this.tasks.completedStops(tasks, locationRefs);
    let readToken: string | undefined;
    const readStatus = async (
      operationRef: string,
      mode: "location" | "interrupted" | "operation",
    ) => {
      const location = mode === "location";
      const interrupted = mode === "interrupted";
      if (!readToken) {
        readToken = (
          await api.issueCapability(
            {
              ...binding,
              scopes: [
                "session_execute",
                scopeForVoiceTool("get_operation_status"),
                ...(locationRefs.length
                  ? [scopeForVoiceTool("resolve_location")]
                  : []),
              ],
            },
            signal,
          )
        ).token;
        check();
      }
      const { executionRef, result } = await this.readTool(
        {
          name: "get_operation_status",
          args: { operation_ref: operationRef },
        },
        session,
        readToken,
        signal,
        {
          generation,
          executionRef: location
            ? `reconcile_location_${randomUUID()}`
            : interrupted && pending
              ? `reconcile_${pending.proposalRef}_${randomUUID()}`
              : undefined,
        },
      );
      check();
      requireValid(
        result.tool === "get_operation_status" &&
          result.correlation_ref === executionRef,
      );
      return { executionRef, result };
    };
    const verified = [];
    for (const ref of locationRefs) {
      if (!validRef(ref)) continue;
      const { result } = await readStatus(ref, "location");
      if (
        result.outcome === "rejected" &&
        result.error_code === "RESOURCE_NOT_ACCESSIBLE"
      )
        continue;
      requireValid(result.outcome === "ok");
      const location = this.tasks.restoreLocation(
        ref,
        result.data,
        tasks,
        pendingLocation?.locationTaskRef === ref ? pendingLocation : undefined,
      );
      if (location) verified.push(location);
    }
    // An interrupted prepare can claim rows from a task earlier in the
    // snapshot. Reconcile all operations before projecting any draft.
    const reconciled = [];
    for (const task of tasks) {
      if (task.activeProposalRef) this.tasks.retire(task.activeProposalRef);
      if (task.operationRef == null) {
        requireValid(
          task.status === "collecting" || task.status === "abandoned",
        );
        reconciled.push({ task });
        continue;
      }
      const { executionRef, result } = await readStatus(
        task.operationRef,
        task === repair ? "interrupted" : "operation",
      );
      const receipt = this.tasks.reconcile(
        task,
        executionRef,
        result,
        task === repair ? pending : undefined,
      );
      reconciled.push({ task, receipt });
    }

    const current = verified.filter(
      (l) => Date.parse(l.expires_at) > Date.now(),
    );
    const projection = reconciled.map(({ task, receipt }) => {
      const details = {
        task_ref: task.taskRef,
        kind: task.kind,
        missing_fields: task.missingFields,
      };
      if (!receipt) {
        const locations = current.filter((l) => l.task_ref === task.taskRef);
        return {
          ...details,
          status: task.status,
          ...(locations.length ? { locations } : {}),
        };
      }
      const { status, resource_ref, draft, revalidation } = receipt;
      return {
        ...details,
        ...(revalidation
          ? this.tasks.projectPreparation(
              task,
              revalidation,
              current,
              completed,
            )
          : {}),
        operation_ref: task.operationRef,
        status,
        resource_ref,
        revalidation_required: draft,
        ...(task.taskRef === this.settledRef
          ? { receipt_instruction: REPLACED_WAIT_INSTRUCTION }
          : {}),
      };
    });

    // Finish only the interrupted mutation's snapshot write. Read-only
    // recovery still cannot advance input. Keep both media and tools paused
    // until the CAS acknowledgement and final session check.
    const expiresAt = snapshot ? Date.parse(snapshot.retentionExpiresAt) : null;
    requireValid(expiresAt === null || expiresAt > Date.now());
    const restored = repair
      ? await this.saveTask(repair, stored, signal, check)
      : { session, expiresAt };
    this.dispatched = undefined;
    this.dispatchedLocation = undefined;
    // Deliberate allowlist. Never pass through slots, caller history,
    // old proposal IDs, readback content or arbitrary tool result data.
    return {
      ...restored,
      prepared:
        pending && repair?.status === "prepared"
          ? { callId: pending.callId, taskRef: repair.taskRef }
          : undefined,
      publicProjection: {
        active_task_ref: repair?.taskRef ?? content?.activeTaskRef,
        tasks: projection,
        confirmation_armed: false,
        connection_generation: generation,
      },
    };
  }
}

function validateTaskRefs(tasks: readonly Task[]) {
  const seenTasks = new Set<string>();
  const seenOperations = new Set<string>();
  for (const { taskRef, operationRef } of tasks) {
    requireValid(validRef(taskRef) && !seenTasks.has(taskRef));
    seenTasks.add(taskRef);
    if (operationRef != null) {
      requireValid(validRef(operationRef) && !seenOperations.has(operationRef));
      seenOperations.add(operationRef);
    }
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
  if (draft) requireValid(canPrepare(task));
  if (task.status === "succeeded") {
    requireValid(status === "succeeded");
    if (
      (task.kind === "booking" ||
        task.kind === "callback" ||
        task.kind === "customer_case" ||
        task.kind === "refund") &&
      task.resourceRefs?.length
    )
      requireValid(
        validRef(resource_ref) && task.resourceRefs.includes(resource_ref),
      );
  }
  return { status, resource_ref, draft };
}
