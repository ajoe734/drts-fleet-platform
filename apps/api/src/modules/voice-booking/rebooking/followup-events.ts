import { isDeepStrictEqual } from "node:util";
import {
  voiceOperationReceiptViewSchema,
  type VoiceOperationReceiptView,
} from "@drts/contracts";
import type {
  VoiceApplicationEventRecord,
  VoiceBookingRepository,
  VoiceQueryExecutor,
} from "../voice-booking.repository";
import { assessRebookFollowup, type RebookAttempt } from "./followup-policy";
import {
  readRebookFollowup,
  type VerifiedRebookPreflight,
} from "./followup-readback";

/**
 * Partial-success rebooking follow-up persistence and restart recovery built on
 * `voice.application_event` (`V0147__voice_continuous_llm_multi_task.sql`).
 *
 * Handback notes for parent task `VOICE-W7-REBOOK-FOLLOWUP-20261212`:
 * - Exported entrypoints: `buildRebookFollowupEventRefs`,
 *   `readRebookFollowupProgress`, and `syncRebookFollowupEvents`.
 * - Transaction boundary: callers must run `syncRebookFollowupEvents` inside an
 *   independent `repo.withTransaction((tx) => ...)` outside any rolled-back
 *   create-order transaction so pending follow-up tracking survives creation
 *   rollback.
 * - Boundary on formal case acceptance: these events record public follow-up
 *   progress only (`formalCaseAccepted: false`, `caseIntakeStatus: "not_created"`).
 *   They do NOT prove formal customer-case intake/acceptance and do NOT replace
 *   the parent task's formal business entry wiring, customer-case/tracking
 *   workflow, or isolated PostgreSQL acceptance.
 */

export const REBOOK_FOLLOWUP_PENDING_EVENT_TYPE = "rebook_followup_pending";
export const REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE = "rebook_followup_resolved";
export const REBOOK_FOLLOWUP_PROJECTION_VERSION = 1;

const V0147_REF_MAX_LENGTH = 120;
const FOLLOWUP_KEY_REGEX = /^rebook_followup_[a-f0-9]{64}$/;
const UTC_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

const PENDING_PROJECTION_KEYS = [
  "schemaVersion",
  "followupKey",
  "followupStatus",
  "formalCaseAccepted",
  "caseIntakeStatus",
  "brandId",
  "attemptRef",
  "bookingRef",
  "replacementOrderId",
  "cancelOperationRef",
  "createOperationRef",
  "cancellation",
  "creation",
] as const;

const RESOLVED_PROJECTION_KEYS = [
  ...PENDING_PROJECTION_KEYS,
  "resolvedFromEventRef",
] as const;

type VerifiedReadback = Extract<
  Awaited<ReturnType<typeof readRebookFollowup>>,
  { kind: "assessed" }
>;
type AttemptWithVersion = VerifiedReadback["attempt"];

export type RebookFollowupEventRefs = {
  pendingEventRef: string;
  resolvedEventRef: string;
};

export type RebookFollowupPendingProjection = {
  schemaVersion: typeof REBOOK_FOLLOWUP_PROJECTION_VERSION;
  followupKey: string;
  followupStatus: "pending";
  formalCaseAccepted: false;
  caseIntakeStatus: "not_created";
  brandId: string;
  attemptRef: string;
  bookingRef: string;
  replacementOrderId: string | null;
  cancelOperationRef: string;
  createOperationRef: string;
  cancellation: VoiceOperationReceiptView;
  creation: VoiceOperationReceiptView | null;
};

export type RebookFollowupResolvedProjection = {
  schemaVersion: typeof REBOOK_FOLLOWUP_PROJECTION_VERSION;
  followupKey: string;
  followupStatus: "resolved";
  formalCaseAccepted: false;
  caseIntakeStatus: "not_created";
  brandId: string;
  attemptRef: string;
  bookingRef: string;
  replacementOrderId: string;
  cancelOperationRef: string;
  createOperationRef: string;
  resolvedFromEventRef: string;
  cancellation: VoiceOperationReceiptView;
  creation: VoiceOperationReceiptView;
};

export type RebookFollowupPublicProjection =
  | RebookFollowupPendingProjection
  | RebookFollowupResolvedProjection;

export type RebookFollowupEventOptions = {
  previous?: VerifiedReadback | undefined;
  causationRef?: string | null | undefined;
  occurredAt?: string | undefined;
};

export type RebookFollowupUndeterminedResult = {
  kind: "undetermined";
  reason: string;
  followupKey: null;
  needsFollowup: null;
  formalCaseAccepted: false;
  caseIntakeStatus: "not_created";
  cancellation: VoiceOperationReceiptView | null;
  creation: null;
  pendingEvent: null;
  resolvedEvent: null;
  eventAction: "none";
};

export type RebookFollowupEventResult =
  | {
      kind: "pending";
      followupKey: string;
      needsFollowup: true;
      formalCaseAccepted: false;
      caseIntakeStatus: "not_created";
      attempt: AttemptWithVersion;
      cancellation: VoiceOperationReceiptView;
      creation: VoiceOperationReceiptView | null;
      pendingEvent: VoiceApplicationEventRecord;
      resolvedEvent: null;
      eventAction: "recorded" | "reused";
    }
  | {
      kind: "resolved";
      followupKey: string;
      needsFollowup: false;
      formalCaseAccepted: false;
      caseIntakeStatus: "not_created";
      attempt: AttemptWithVersion;
      cancellation: VoiceOperationReceiptView;
      creation: VoiceOperationReceiptView;
      pendingEvent: VoiceApplicationEventRecord;
      resolvedEvent: VoiceApplicationEventRecord;
      eventAction: "recorded" | "reused";
    }
  | {
      kind: "not_needed";
      followupKey: string;
      needsFollowup: false;
      formalCaseAccepted: false;
      caseIntakeStatus: "not_created";
      attempt: AttemptWithVersion;
      cancellation: VoiceOperationReceiptView;
      creation: VoiceOperationReceiptView;
      pendingEvent: null;
      resolvedEvent: null;
      eventAction: "none";
    }
  | RebookFollowupUndeterminedResult;

export type RebookFollowupProgressResult =
  | {
      kind: "pending";
      followupKey: string;
      needsFollowup: true;
      formalCaseAccepted: false;
      caseIntakeStatus: "not_created";
      attempt: AttemptWithVersion;
      cancellation: VoiceOperationReceiptView;
      creation: VoiceOperationReceiptView | null;
      pendingEvent: VoiceApplicationEventRecord | null;
      resolvedEvent: null;
      eventAction: "none";
    }
  | {
      kind: "resolved";
      followupKey: string;
      needsFollowup: false;
      formalCaseAccepted: false;
      caseIntakeStatus: "not_created";
      attempt: AttemptWithVersion;
      cancellation: VoiceOperationReceiptView;
      creation: VoiceOperationReceiptView;
      pendingEvent: VoiceApplicationEventRecord;
      resolvedEvent: VoiceApplicationEventRecord | null;
      eventAction: "none";
    }
  | {
      kind: "not_needed";
      followupKey: string;
      needsFollowup: false;
      formalCaseAccepted: false;
      caseIntakeStatus: "not_created";
      attempt: AttemptWithVersion;
      cancellation: VoiceOperationReceiptView;
      creation: VoiceOperationReceiptView;
      pendingEvent: null;
      resolvedEvent: null;
      eventAction: "none";
    }
  | RebookFollowupUndeterminedResult;

type ParsedPendingEvent = {
  kind: "pending";
  event: VoiceApplicationEventRecord;
  projection: RebookFollowupPendingProjection;
  followupKey: string;
  attempt: AttemptWithVersion;
  readback: VerifiedReadback;
};

type ParsedResolvedEvent = {
  kind: "resolved";
  event: VoiceApplicationEventRecord;
  projection: RebookFollowupResolvedProjection;
  followupKey: string;
  attempt: AttemptWithVersion;
  readback: VerifiedReadback;
};

type ValidatedInput = {
  verified: VerifiedRebookPreflight;
  causationRef: string | null;
  occurredAt: string;
  callerPrevious: VerifiedReadback | undefined;
};

type InspectSuccess = {
  kind: "inspected";
  readback: VerifiedReadback;
  refs: RebookFollowupEventRefs;
  parsedPending: ParsedPendingEvent | null;
  parsedResolved: ParsedResolvedEvent | null;
  causationRef: string | null;
  occurredAt: string;
};

function validRef(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.trim() === value
  );
}

function validV0147Ref(value: unknown): value is string {
  return validRef(value) && value.length <= V0147_REF_MAX_LENGTH;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  record: Record<string, unknown>,
  expectedKeys: readonly string[],
): boolean {
  const actualKeys = Object.keys(record);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key) => Object.hasOwn(record, key));
}

function readProjectionString(
  event: VoiceApplicationEventRecord,
  key: string,
): string | null {
  if (!isPlainRecord(event.publicProjection)) return null;
  const val = event.publicProjection[key];
  return typeof val === "string" ? val : null;
}

function isValidUtcTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    UTC_ISO_REGEX.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function undeterminedResult(
  reason: string,
  cancellation: VoiceOperationReceiptView | null = null,
): RebookFollowupUndeterminedResult {
  return {
    kind: "undetermined",
    reason,
    followupKey: null,
    needsFollowup: null,
    formalCaseAccepted: false,
    caseIntakeStatus: "not_created",
    cancellation,
    creation: null,
    pendingEvent: null,
    resolvedEvent: null,
    eventAction: "none",
  };
}

/**
 * Derives deterministic V0147-compliant (`varchar(120)`) event references from
 * `assessRebookFollowup` / `readRebookFollowup`'s `followupKey`, keeping
 * initial follow-up opening and delayed-success resolution distinct.
 */
export function buildRebookFollowupEventRefs(
  followupKey: string,
): RebookFollowupEventRefs | null {
  if (!FOLLOWUP_KEY_REGEX.test(followupKey)) return null;
  const pendingEventRef = `${followupKey}_opened`;
  const resolvedEventRef = `${followupKey}_resolved`;
  if (
    pendingEventRef.length > V0147_REF_MAX_LENGTH ||
    resolvedEventRef.length > V0147_REF_MAX_LENGTH
  ) {
    return null;
  }
  return { pendingEventRef, resolvedEventRef };
}

function validateInput(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
  verified: VerifiedRebookPreflight | null,
  options?: RebookFollowupEventOptions,
): ValidatedInput | RebookFollowupUndeterminedResult {
  if (
    !repo ||
    !tx ||
    typeof tx.query !== "function" ||
    !validRef(voiceSessionId) ||
    !verified?.binding ||
    !verified.cancellation ||
    !verified.creation
  ) {
    return undeterminedResult("unverified_attempt");
  }

  const { binding, cancellation, creation } = verified;
  const { callId, attemptRef, bookingRef, originalVersion } = binding;
  const { taskRef } = cancellation;
  const cancelOp = `op_cancel_${attemptRef}`;
  const createOp = `op_new_${attemptRef}`;

  if (
    !validRef(callId) ||
    !validRef(bookingRef) ||
    !/^task_rebook_\S+$/.test(taskRef) ||
    !/^rebook_\S+$/.test(attemptRef) ||
    !Number.isSafeInteger(originalVersion) ||
    originalVersion < 1 ||
    String(originalVersion).length > V0147_REF_MAX_LENGTH ||
    taskRef.length > V0147_REF_MAX_LENGTH ||
    cancelOp.length > V0147_REF_MAX_LENGTH ||
    createOp.length > V0147_REF_MAX_LENGTH ||
    cancellation.voiceSessionId !== voiceSessionId ||
    creation.voiceSessionId !== voiceSessionId ||
    creation.taskRef !== taskRef ||
    cancellation.effect !== "cancel_booking" ||
    creation.effect !== "create_booking" ||
    cancellation.operationRef !== cancelOp ||
    creation.operationRef !== createOp ||
    !validRef(cancellation.intentId) ||
    !validRef(creation.intentId) ||
    cancellation.intentId === creation.intentId
  ) {
    return undeterminedResult("unverified_attempt");
  }

  let causationRef: string | null = null;
  if (options?.causationRef !== undefined && options.causationRef !== null) {
    if (!validV0147Ref(options.causationRef)) {
      return undeterminedResult("invalid_event_options");
    }
    causationRef = options.causationRef;
  }

  let occurredAt: string;
  if (options?.occurredAt !== undefined) {
    if (!isValidUtcTimestamp(options.occurredAt)) {
      return undeterminedResult("invalid_event_options");
    }
    occurredAt = options.occurredAt;
  } else {
    occurredAt = new Date().toISOString();
  }

  return {
    verified,
    causationRef,
    occurredAt,
    callerPrevious: options?.previous,
  };
}

function parsePersistedFollowupEvent<K extends "pending" | "resolved">(
  event: VoiceApplicationEventRecord,
  verified: VerifiedRebookPreflight,
  voiceSessionId: string,
  expectedKind: K,
): (K extends "pending" ? ParsedPendingEvent : ParsedResolvedEvent) | null {
  const expectedEventType =
    expectedKind === "pending"
      ? REBOOK_FOLLOWUP_PENDING_EVENT_TYPE
      : REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE;
  const expectedKeys =
    expectedKind === "pending"
      ? PENDING_PROJECTION_KEYS
      : RESOLVED_PROJECTION_KEYS;

  if (
    !validV0147Ref(event.eventRef) ||
    !validRef(event.applicationEventId) ||
    event.voiceSessionId !== voiceSessionId ||
    !Number.isSafeInteger(event.eventSequence) ||
    event.eventSequence < 1 ||
    event.taskRef !== verified.cancellation.taskRef ||
    event.operationRef !== verified.creation.operationRef ||
    event.handoffRef !== null ||
    event.resourceVersion !== String(verified.binding.originalVersion) ||
    event.eventType !== expectedEventType ||
    !isValidUtcTimestamp(event.occurredAt) ||
    !isPlainRecord(event.publicProjection) ||
    !hasExactKeys(event.publicProjection, expectedKeys)
  ) {
    return null;
  }

  const proj = event.publicProjection;
  const brandId = proj.brandId;
  const replacementOrderId = proj.replacementOrderId;
  if (
    proj.schemaVersion !== REBOOK_FOLLOWUP_PROJECTION_VERSION ||
    proj.followupStatus !== expectedKind ||
    proj.formalCaseAccepted !== false ||
    proj.caseIntakeStatus !== "not_created" ||
    !validRef(brandId) ||
    proj.attemptRef !== verified.binding.attemptRef ||
    proj.bookingRef !== verified.binding.bookingRef ||
    proj.cancelOperationRef !== verified.cancellation.operationRef ||
    proj.createOperationRef !== verified.creation.operationRef ||
    typeof proj.followupKey !== "string"
  ) {
    return null;
  }

  if (expectedKind === "pending") {
    if (
      replacementOrderId !== null &&
      (!validRef(replacementOrderId) ||
        replacementOrderId === verified.binding.bookingRef)
    ) {
      return null;
    }
  } else {
    if (
      !validRef(replacementOrderId) ||
      replacementOrderId === verified.binding.bookingRef
    ) {
      return null;
    }
  }

  const parsedCancellation = voiceOperationReceiptViewSchema.safeParse(
    proj.cancellation,
  );
  if (!parsedCancellation.success) return null;

  let parsedCreation: VoiceOperationReceiptView | null = null;
  if (proj.creation === null) {
    if (expectedKind === "resolved") return null;
  } else {
    const check = voiceOperationReceiptViewSchema.safeParse(proj.creation);
    if (!check.success) return null;
    parsedCreation = check.data;
  }

  const baseAttempt: RebookAttempt = {
    voiceSessionId,
    brandId,
    callId: verified.binding.callId,
    taskRef: verified.cancellation.taskRef,
    attemptRef: verified.binding.attemptRef,
    bookingRef: verified.binding.bookingRef,
    cancelIntentId: verified.cancellation.intentId,
    createIntentId: verified.creation.intentId,
    replacementOrderId: replacementOrderId as string | null,
  };
  const attempt: AttemptWithVersion = {
    ...baseAttempt,
    originalVersion: verified.binding.originalVersion,
  };

  const assessed = assessRebookFollowup(baseAttempt, {
    cancellation: parsedCancellation.data,
    creation: parsedCreation,
  });
  if (
    assessed.kind !== "assessed" ||
    assessed.followupKey !== proj.followupKey
  ) {
    return null;
  }

  const refs = buildRebookFollowupEventRefs(assessed.followupKey);
  if (!refs) return null;

  if (expectedKind === "pending") {
    if (
      !assessed.needsFollowup ||
      event.eventRef !== refs.pendingEventRef ||
      (event.causationRef !== null && !validV0147Ref(event.causationRef))
    ) {
      return null;
    }
    const readback: VerifiedReadback = { ...assessed, attempt };
    const projection: RebookFollowupPendingProjection = {
      schemaVersion: REBOOK_FOLLOWUP_PROJECTION_VERSION,
      followupKey: assessed.followupKey,
      followupStatus: "pending",
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      brandId,
      attemptRef: verified.binding.attemptRef,
      bookingRef: verified.binding.bookingRef,
      replacementOrderId: replacementOrderId as string | null,
      cancelOperationRef: verified.cancellation.operationRef,
      createOperationRef: verified.creation.operationRef,
      cancellation: parsedCancellation.data,
      creation: parsedCreation,
    };
    return {
      kind: "pending",
      event,
      projection,
      followupKey: assessed.followupKey,
      attempt,
      readback,
    } as K extends "pending" ? ParsedPendingEvent : ParsedResolvedEvent;
  }

  if (
    assessed.needsFollowup ||
    assessed.creation === null ||
    assessed.creation.state !== "succeeded" ||
    event.eventRef !== refs.resolvedEventRef ||
    event.causationRef !== refs.pendingEventRef ||
    proj.resolvedFromEventRef !== refs.pendingEventRef
  ) {
    return null;
  }

  const readback: VerifiedReadback = { ...assessed, attempt };
  const projection: RebookFollowupResolvedProjection = {
    schemaVersion: REBOOK_FOLLOWUP_PROJECTION_VERSION,
    followupKey: assessed.followupKey,
    followupStatus: "resolved",
    formalCaseAccepted: false,
    caseIntakeStatus: "not_created",
    brandId,
    attemptRef: verified.binding.attemptRef,
    bookingRef: verified.binding.bookingRef,
    replacementOrderId: replacementOrderId as string,
    cancelOperationRef: verified.cancellation.operationRef,
    createOperationRef: verified.creation.operationRef,
    resolvedFromEventRef: refs.pendingEventRef,
    cancellation: parsedCancellation.data,
    creation: parsedCreation!,
  };
  return {
    kind: "resolved",
    event,
    projection,
    followupKey: assessed.followupKey,
    attempt,
    readback,
  } as K extends "pending" ? ParsedPendingEvent : ParsedResolvedEvent;
}

function isCandidateFollowupEvent(
  event: VoiceApplicationEventRecord,
  verified: VerifiedRebookPreflight,
): boolean {
  const { taskRef } = verified.cancellation;
  const { attemptRef } = verified.binding;
  const cancelOp = verified.cancellation.operationRef;
  const createOp = verified.creation.operationRef;
  const isFollowupType =
    event.eventType === REBOOK_FOLLOWUP_PENDING_EVENT_TYPE ||
    event.eventType === REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE;

  if (isFollowupType) {
    return (
      event.operationRef === createOp ||
      event.operationRef === cancelOp ||
      (event.taskRef === taskRef &&
        readProjectionString(event, "attemptRef") === attemptRef) ||
      readProjectionString(event, "createOperationRef") === createOp ||
      readProjectionString(event, "cancelOperationRef") === cancelOp
    );
  }

  return (
    event.operationRef === createOp &&
    (event.eventRef.startsWith("rebook_followup_") ||
      readProjectionString(event, "followupKey") !== null)
  );
}

function combinePreviousReadback(
  persistedPrior: ParsedPendingEvent | ParsedResolvedEvent | null,
  callerPrevious: VerifiedReadback | undefined,
):
  | { kind: "ok"; previous: VerifiedReadback | undefined }
  | { kind: "error"; failure: RebookFollowupUndeterminedResult } {
  if (!callerPrevious) {
    return { kind: "ok", previous: persistedPrior?.readback };
  }
  if (!persistedPrior) {
    return { kind: "ok", previous: callerPrevious };
  }

  if (
    callerPrevious.kind !== "assessed" ||
    !callerPrevious.attempt ||
    (callerPrevious.attempt.replacementOrderId !== null &&
      persistedPrior.attempt.replacementOrderId !== null &&
      callerPrevious.attempt.replacementOrderId !==
        persistedPrior.attempt.replacementOrderId)
  ) {
    return { kind: "error", failure: undeterminedResult("unverified_attempt") };
  }

  const mergedOrderId =
    persistedPrior.attempt.replacementOrderId ??
    callerPrevious.attempt.replacementOrderId;
  if (
    !isDeepStrictEqual(
      { ...callerPrevious.attempt, replacementOrderId: mergedOrderId },
      { ...persistedPrior.attempt, replacementOrderId: mergedOrderId },
    )
  ) {
    return { kind: "error", failure: undeterminedResult("unverified_attempt") };
  }

  const mergedAttempt: AttemptWithVersion = {
    ...persistedPrior.attempt,
    replacementOrderId: mergedOrderId,
  };
  const merged = assessRebookFollowup(
    mergedAttempt,
    {
      cancellation: callerPrevious.cancellation,
      creation: callerPrevious.creation,
    },
    {
      cancellation: persistedPrior.readback.cancellation,
      creation: persistedPrior.readback.creation,
    },
  );
  if (merged.kind !== "assessed") {
    return {
      kind: "error",
      failure: undeterminedResult(merged.reason, merged.cancellation),
    };
  }
  return { kind: "ok", previous: { ...merged, attempt: mergedAttempt } };
}

async function inspectRebookFollowupEvents(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
  verified: VerifiedRebookPreflight | null,
  options?: RebookFollowupEventOptions,
): Promise<InspectSuccess | RebookFollowupUndeterminedResult> {
  const input = validateInput(repo, tx, voiceSessionId, verified, options);
  if ("kind" in input) return input;

  const events = await repo.listApplicationEvents(voiceSessionId, 0, tx);
  const candidates = events.filter((event) =>
    isCandidateFollowupEvent(event, input.verified),
  );

  const pendingCandidates: VoiceApplicationEventRecord[] = [];
  const resolvedCandidates: VoiceApplicationEventRecord[] = [];
  for (const event of candidates) {
    if (event.eventType === REBOOK_FOLLOWUP_PENDING_EVENT_TYPE) {
      pendingCandidates.push(event);
    } else if (event.eventType === REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE) {
      resolvedCandidates.push(event);
    } else {
      return undeterminedResult("invalid_followup_event");
    }
  }

  if (pendingCandidates.length > 1 || resolvedCandidates.length > 1) {
    return undeterminedResult("duplicate_followup_event");
  }

  const parsedPending = pendingCandidates[0]
    ? parsePersistedFollowupEvent(
        pendingCandidates[0],
        input.verified,
        voiceSessionId,
        "pending",
      )
    : null;
  if (pendingCandidates[0] && !parsedPending) {
    return undeterminedResult("invalid_followup_event");
  }

  const parsedResolved = resolvedCandidates[0]
    ? parsePersistedFollowupEvent(
        resolvedCandidates[0],
        input.verified,
        voiceSessionId,
        "resolved",
      )
    : null;
  if (resolvedCandidates[0] && !parsedResolved) {
    return undeterminedResult("invalid_followup_event");
  }

  if (parsedResolved && !parsedPending) {
    return undeterminedResult("orphan_resolved_followup_event");
  }

  if (parsedPending && parsedResolved) {
    if (
      parsedPending.attempt.brandId !== parsedResolved.attempt.brandId ||
      parsedPending.followupKey !== parsedResolved.followupKey ||
      parsedResolved.event.eventSequence <= parsedPending.event.eventSequence ||
      parsedResolved.event.causationRef !== parsedPending.event.eventRef ||
      parsedResolved.projection.resolvedFromEventRef !==
        parsedPending.event.eventRef
    ) {
      return undeterminedResult("conflicting_followup_event");
    }
    const progression = assessRebookFollowup(
      parsedResolved.attempt,
      {
        cancellation: parsedResolved.projection.cancellation,
        creation: parsedResolved.projection.creation,
      },
      {
        cancellation: parsedPending.projection.cancellation,
        creation: parsedPending.projection.creation,
      },
    );
    if (
      progression.kind !== "assessed" ||
      progression.needsFollowup ||
      progression.creation?.state !== "succeeded"
    ) {
      return undeterminedResult("conflicting_followup_event");
    }
  }

  const persistedPrior = parsedResolved ?? parsedPending ?? null;
  const combined = combinePreviousReadback(
    persistedPrior,
    input.callerPrevious,
  );
  if (combined.kind === "error") {
    return combined.failure;
  }

  const readback = await readRebookFollowup(
    repo,
    tx,
    voiceSessionId,
    input.verified,
    combined.previous,
  );
  if (readback.kind !== "assessed") {
    return undeterminedResult(readback.reason, readback.cancellation);
  }

  const refs = buildRebookFollowupEventRefs(readback.followupKey);
  if (!refs) {
    return undeterminedResult("invalid_followup_key", readback.cancellation);
  }

  for (const event of events) {
    const sharesRef =
      event.eventRef === refs.pendingEventRef ||
      event.eventRef === refs.resolvedEventRef;
    const sharesKey =
      readProjectionString(event, "followupKey") === readback.followupKey;
    if (
      (sharesRef || sharesKey) &&
      event !== parsedPending?.event &&
      event !== parsedResolved?.event
    ) {
      return undeterminedResult(
        "conflicting_followup_event",
        readback.cancellation,
      );
    }
  }

  if (
    parsedPending &&
    (parsedPending.followupKey !== readback.followupKey ||
      parsedPending.attempt.brandId !== readback.attempt.brandId)
  ) {
    return undeterminedResult(
      "conflicting_followup_event",
      readback.cancellation,
    );
  }

  if (parsedResolved) {
    if (
      parsedResolved.followupKey !== readback.followupKey ||
      parsedResolved.attempt.brandId !== readback.attempt.brandId
    ) {
      return undeterminedResult(
        "conflicting_followup_event",
        readback.cancellation,
      );
    }
    if (readback.needsFollowup) {
      return undeterminedResult(
        "resolved_followup_contradiction",
        readback.cancellation,
      );
    }
  }

  return {
    kind: "inspected",
    readback,
    refs,
    parsedPending,
    parsedResolved,
    causationRef: input.causationRef,
    occurredAt: input.occurredAt,
  };
}

function buildPendingProjection(
  readback: VerifiedReadback,
): RebookFollowupPendingProjection {
  return {
    schemaVersion: REBOOK_FOLLOWUP_PROJECTION_VERSION,
    followupKey: readback.followupKey,
    followupStatus: "pending",
    formalCaseAccepted: false,
    caseIntakeStatus: "not_created",
    brandId: readback.attempt.brandId,
    attemptRef: readback.attempt.attemptRef,
    bookingRef: readback.attempt.bookingRef,
    replacementOrderId: readback.attempt.replacementOrderId,
    cancelOperationRef: `op_cancel_${readback.attempt.attemptRef}`,
    createOperationRef: `op_new_${readback.attempt.attemptRef}`,
    cancellation: readback.cancellation,
    creation: readback.creation,
  };
}

function buildResolvedProjection(
  readback: VerifiedReadback,
  pendingEventRef: string,
): RebookFollowupResolvedProjection {
  return {
    schemaVersion: REBOOK_FOLLOWUP_PROJECTION_VERSION,
    followupKey: readback.followupKey,
    followupStatus: "resolved",
    formalCaseAccepted: false,
    caseIntakeStatus: "not_created",
    brandId: readback.attempt.brandId,
    attemptRef: readback.attempt.attemptRef,
    bookingRef: readback.attempt.bookingRef,
    replacementOrderId: readback.attempt.replacementOrderId!,
    cancelOperationRef: `op_cancel_${readback.attempt.attemptRef}`,
    createOperationRef: `op_new_${readback.attempt.attemptRef}`,
    resolvedFromEventRef: pendingEventRef,
    cancellation: readback.cancellation,
    creation: readback.creation!,
  };
}

/**
 * Read-only session recovery helper: reconstructs the latest verified
 * follow-up progress for a rebooking attempt from `voice.application_event`
 * and `readRebookFollowup` without writing any events or resending commands.
 */
export async function readRebookFollowupProgress(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
  verified: VerifiedRebookPreflight | null,
  options?: RebookFollowupEventOptions,
): Promise<RebookFollowupProgressResult> {
  const inspected = await inspectRebookFollowupEvents(
    repo,
    tx,
    voiceSessionId,
    verified,
    options,
  );
  if (inspected.kind === "undetermined") return inspected;

  const { readback, parsedPending, parsedResolved } = inspected;
  if (readback.needsFollowup) {
    return {
      kind: "pending",
      followupKey: readback.followupKey,
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      attempt: readback.attempt,
      cancellation: readback.cancellation,
      creation: readback.creation,
      pendingEvent: parsedPending?.event ?? null,
      resolvedEvent: null,
      eventAction: "none",
    };
  }

  if (!parsedPending) {
    return {
      kind: "not_needed",
      followupKey: readback.followupKey,
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      attempt: readback.attempt,
      cancellation: readback.cancellation,
      creation: readback.creation!,
      pendingEvent: null,
      resolvedEvent: null,
      eventAction: "none",
    };
  }

  return {
    kind: "resolved",
    followupKey: readback.followupKey,
    needsFollowup: false,
    formalCaseAccepted: false,
    caseIntakeStatus: "not_created",
    attempt: readback.attempt,
    cancellation: readback.cancellation,
    creation: readback.creation!,
    pendingEvent: parsedPending.event,
    resolvedEvent: parsedResolved?.event ?? null,
    eventAction: "none",
  };
}

/**
 * Persists or reuses durable `voice.application_event` records for a verified
 * partial-success rebooking attempt inside the caller's transaction executor.
 *
 * - Never writes on unverified preflight, failed cancellation, happy-path
 *   success with no prior follow-up, or conflicting event state.
 * - Verifies `ON CONFLICT` returned rows belong to the same session, task,
 *   operation, brand, and attempt before reporting tracking success.
 * - Retains `formalCaseAccepted: false` and `caseIntakeStatus: "not_created"`
 *   because `voice.application_event` does not prove formal case acceptance.
 */
export async function syncRebookFollowupEvents(
  repo: VoiceBookingRepository,
  tx: VoiceQueryExecutor,
  voiceSessionId: string,
  verified: VerifiedRebookPreflight | null,
  options?: RebookFollowupEventOptions,
): Promise<RebookFollowupEventResult> {
  const inspected = await inspectRebookFollowupEvents(
    repo,
    tx,
    voiceSessionId,
    verified,
    options,
  );
  if (inspected.kind === "undetermined") return inspected;

  const {
    readback,
    refs,
    parsedPending,
    parsedResolved,
    causationRef,
    occurredAt,
  } = inspected;

  if (readback.needsFollowup) {
    if (parsedPending) {
      return {
        kind: "pending",
        followupKey: readback.followupKey,
        needsFollowup: true,
        formalCaseAccepted: false,
        caseIntakeStatus: "not_created",
        attempt: readback.attempt,
        cancellation: readback.cancellation,
        creation: readback.creation,
        pendingEvent: parsedPending.event,
        resolvedEvent: null,
        eventAction: "reused",
      };
    }

    const pendingProjection = buildPendingProjection(readback);
    const appended = await repo.appendApplicationEvent(
      {
        eventRef: refs.pendingEventRef,
        voiceSessionId,
        taskRef: readback.attempt.taskRef,
        operationRef: verified!.creation.operationRef,
        handoffRef: null,
        resourceVersion: String(readback.attempt.originalVersion),
        causationRef,
        eventType: REBOOK_FOLLOWUP_PENDING_EVENT_TYPE,
        publicProjection: pendingProjection,
        occurredAt,
      },
      tx,
    );

    const parsedAppended = parsePersistedFollowupEvent(
      appended,
      verified!,
      voiceSessionId,
      "pending",
    );
    if (
      !parsedAppended ||
      appended.eventRef !== refs.pendingEventRef ||
      parsedAppended.followupKey !== readback.followupKey ||
      parsedAppended.attempt.brandId !== readback.attempt.brandId ||
      (parsedAppended.attempt.replacementOrderId !== null &&
        readback.attempt.replacementOrderId !== null &&
        parsedAppended.attempt.replacementOrderId !==
          readback.attempt.replacementOrderId)
    ) {
      return undeterminedResult(
        "conflicting_followup_event",
        readback.cancellation,
      );
    }

    const reconciled = assessRebookFollowup(
      readback.attempt,
      { cancellation: readback.cancellation, creation: readback.creation },
      {
        cancellation: parsedAppended.projection.cancellation,
        creation: parsedAppended.projection.creation,
      },
    );
    if (reconciled.kind !== "assessed" || !reconciled.needsFollowup) {
      return undeterminedResult(
        "conflicting_followup_event",
        readback.cancellation,
      );
    }

    const eventAction =
      isDeepStrictEqual(appended.publicProjection, pendingProjection) &&
      appended.occurredAt === occurredAt &&
      appended.causationRef === causationRef
        ? "recorded"
        : "reused";

    return {
      kind: "pending",
      followupKey: readback.followupKey,
      needsFollowup: true,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      attempt: readback.attempt,
      cancellation: reconciled.cancellation,
      creation: reconciled.creation,
      pendingEvent: appended,
      resolvedEvent: null,
      eventAction,
    };
  }

  if (!parsedPending) {
    return {
      kind: "not_needed",
      followupKey: readback.followupKey,
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      attempt: readback.attempt,
      cancellation: readback.cancellation,
      creation: readback.creation!,
      pendingEvent: null,
      resolvedEvent: null,
      eventAction: "none",
    };
  }

  if (parsedResolved) {
    return {
      kind: "resolved",
      followupKey: readback.followupKey,
      needsFollowup: false,
      formalCaseAccepted: false,
      caseIntakeStatus: "not_created",
      attempt: readback.attempt,
      cancellation: readback.cancellation,
      creation: readback.creation!,
      pendingEvent: parsedPending.event,
      resolvedEvent: parsedResolved.event,
      eventAction: "reused",
    };
  }

  if (
    !readback.creation ||
    readback.creation.state !== "succeeded" ||
    !readback.attempt.replacementOrderId
  ) {
    return undeterminedResult("unverified_creation", readback.cancellation);
  }

  const resolvedProjection = buildResolvedProjection(
    readback,
    parsedPending.event.eventRef,
  );
  const appended = await repo.appendApplicationEvent(
    {
      eventRef: refs.resolvedEventRef,
      voiceSessionId,
      taskRef: readback.attempt.taskRef,
      operationRef: verified!.creation.operationRef,
      handoffRef: null,
      resourceVersion: String(readback.attempt.originalVersion),
      causationRef: parsedPending.event.eventRef,
      eventType: REBOOK_FOLLOWUP_RESOLVED_EVENT_TYPE,
      publicProjection: resolvedProjection,
      occurredAt,
    },
    tx,
  );

  const parsedAppended = parsePersistedFollowupEvent(
    appended,
    verified!,
    voiceSessionId,
    "resolved",
  );
  if (
    !parsedAppended ||
    appended.eventRef !== refs.resolvedEventRef ||
    appended.eventSequence <= parsedPending.event.eventSequence ||
    appended.causationRef !== parsedPending.event.eventRef ||
    parsedAppended.followupKey !== readback.followupKey ||
    parsedAppended.attempt.brandId !== readback.attempt.brandId ||
    parsedAppended.projection.replacementOrderId !==
      readback.attempt.replacementOrderId
  ) {
    return undeterminedResult(
      "conflicting_followup_event",
      readback.cancellation,
    );
  }

  const reconciled = assessRebookFollowup(
    readback.attempt,
    { cancellation: readback.cancellation, creation: readback.creation },
    {
      cancellation: parsedAppended.projection.cancellation,
      creation: parsedAppended.projection.creation,
    },
  );
  if (
    reconciled.kind !== "assessed" ||
    reconciled.needsFollowup ||
    reconciled.creation?.state !== "succeeded"
  ) {
    return undeterminedResult(
      "conflicting_followup_event",
      readback.cancellation,
    );
  }

  const eventAction =
    isDeepStrictEqual(appended.publicProjection, resolvedProjection) &&
    appended.occurredAt === occurredAt &&
    appended.causationRef === parsedPending.event.eventRef
      ? "recorded"
      : "reused";

  return {
    kind: "resolved",
    followupKey: readback.followupKey,
    needsFollowup: false,
    formalCaseAccepted: false,
    caseIntakeStatus: "not_created",
    attempt: readback.attempt,
    cancellation: reconciled.cancellation,
    creation: reconciled.creation,
    pendingEvent: parsedPending.event,
    resolvedEvent: appended,
    eventAction,
  };
}
