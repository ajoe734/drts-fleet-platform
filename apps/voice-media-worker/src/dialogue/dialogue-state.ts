import type {
  VoiceDialogueOutput,
  VoiceDialogueSnapshotContent,
} from "@drts/contracts";

export interface SlotEvidence {
  rawText: string;
  normalizedValue: string | null;
  candidate: string;
  sourceTurnIds: string[];
  sourceSegmentIds: string[];
  providerConfidence: number | null;
  validationState: "unvalidated" | "validated";
  confirmedByCustomerAt: string | null;
}
/** Two "I did not understand" turns in a row are enough: elderly callers
 * should reach a person rather than repeat themselves a third time. */
export const MAX_UNCLEAR_TURNS = 2;

export interface AddressCandidate {
  placeId: string;
  label: string;
  region: string;
}

export type VoiceDialogueTaskKind =
  | "booking"
  | "booking_change"
  | "booking_cancel"
  | "customer_case"
  | "refund"
  | "callback"
  | "inquiry";

export type VoiceDialogueTaskStatus =
  | "collecting"
  | "prepared"
  | "awaiting_confirmation"
  | "accepted"
  | "pending"
  | "succeeded"
  | "failed"
  | "abandoned";

export interface VoiceDialogueTaskState {
  taskRef: string;
  kind: VoiceDialogueTaskKind;
  status: VoiceDialogueTaskStatus;
  paused: boolean;
  activeProposalRef: string | null;
  operationRef: string | null;
  resourceRefs: string[];
  locationRevisions: Array<{
    field: "pickup" | "dropoff";
    revision: number;
    candidates: AddressCandidate[];
  }>;
  missingFields: string[];
}

/** Session-owned state. Persist snapshots with the session's existing CAS/epoch
 * repository before further action; model proposals never constitute proof. */
export class VoiceDialogueState {
  draftVersion = 0;
  confirmationId: string | null = null;
  readonly slots: Partial<
    Record<VoiceDialogueOutput["slots"][number]["field"], SlotEvidence>
  > = {};
  readonly slotHistory: Array<{
    field: VoiceDialogueOutput["slots"][number]["field"];
    evidence: SlotEvidence;
  }> = [];
  readonly addressRepairs: Record<"pickup" | "dropoff", number> = {
    pickup: 0,
    dropoff: 0,
  };
  readonly addressHistory: Array<{
    field: "pickup" | "dropoff";
    rawText: string;
    candidates: AddressCandidate[];
  }> = [];
  handoff: { reason: string; intent: string } | null = null;
  focusedTaskRef: string | null = null;
  readonly tasks: Record<string, VoiceDialogueTaskState> = {};
  /** CALLCENTER-AI-ASSIST-20261111: consecutive turns in which nothing was
   * understood (no intent, no slot, no tool). Reaching
   * `MAX_UNCLEAR_TURNS` hands the caller to a human instead of asking a
   * third time. Any understood turn resets it. */
  unclearTurns = 0;
  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist (Codex reopen,
   * canonical 2026-10-03T20:13:00Z): the `expectedSnapshotSessionVersion`
   * this attachment's dialogue CONTENT was last durably committed under --
   * deliberately separate from `VoiceSessionBinding.sessionVersion`, which
   * also advances on every authoritative CONTROL event (e.g. a barge-in's
   * `speech.started`, see `VoiceCallTurnCoordinator.
   * recordAuthoritativeControlEvent`) with no dialogue-content write at
   * all. A prior version of `createTrustedDialoguePersistPort`'s late
   * reconciliation fenced against `binding.sessionVersion` itself to avoid
   * regressing a newer turn's already-installed content -- but a barge-in
   * alone bumps that same counter without ever installing anything here,
   * so it incorrectly suppressed recovery of a cancelled turn's genuinely
   * durable commit. `null` means no content has been committed to this
   * attachment yet (fresh session, or restored with no prior snapshot). */
  committedSessionVersion: number | null = null;

  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist (Codex reopen,
   * canonical 2026-10-03T21:09:40Z, "unresolved commit still admits
   * destructive subsequent dialogue"): non-null exactly when a content
   * commit's own HTTP acknowledgement was lost AND the immediate
   * best-effort reconciliation read (`reconcileAmbiguousCommit`) also
   * failed to resolve it -- the server-side outcome of this exact write
   * (landed, or never landed) is genuinely unknown, not merely "failed".
   * Captures the exact identity of the ambiguous write so a later
   * reconciliation attempt (possibly for a completely different,
   * subsequent turn) can still recognize and resolve THIS ONE. Must be
   * cleared only by `reconcileUnresolvedCommit` actually resolving it --
   * never by a later turn's own persist attempt proceeding past it,
   * which is exactly the defect this marker exists to block. */
  unresolvedCommit: {
    expectedSessionVersion: number;
    inputEpoch: number;
    mediaEpoch: number;
    turnId: string;
  } | null = null;
  // AUDIT-VOICE-APPLICATION-WIRING-20261003 R4-persist (Codex reopen,
  // canonical 2026-10-03T21:53:56Z, "new Promise field crashes cloning
  // before the advertised join gate"): the in-flight bounded
  // reconciliation attempting to resolve `unresolvedCommit` used to live
  // right here as a `Promise`-valued instance field -- but
  // `VoiceDialogueEngine.turn` builds every turn's own candidate state via
  // `structuredClone(state)` (see that method's doc), and a `Promise`
  // cannot be structured-cloned: any turn starting while a reconciliation
  // was genuinely in flight crashed with `DataCloneError` before ever
  // reaching `persist()`'s own join gate, silently dropping that turn
  // instead of either joining the recovery or failing it closed on
  // purpose. This asynchronous attachment-lifecycle bookkeeping is kept
  // OFF this cloneable dialogue-content class entirely now -- see
  // `dialogue-persist-port.ts`'s own `unresolvedCommitRecoveries` WeakMap,
  // keyed by the `VoiceDialogueState` instance itself, which is exactly as
  // joinable across concurrent callers without being a property
  // `structuredClone` ever has to look at.

  apply(output: VoiceDialogueOutput, turnId: string): void {
    if (this.handoff) return;
    const requestedHandoff = output.tools.find(
      (tool) => tool.name === "request_handoff",
    );
    if (requestedHandoff || output.terminal === "handoff") {
      this.handoff = {
        reason:
          requestedHandoff?.name === "request_handoff"
            ? requestedHandoff.args.reason_summary
            : "customer_requested",
        intent: output.intent ?? "unknown",
      };
      return;
    }
    const slots = output.slots ?? [];
    if (
      (!output.intent || output.intent === "unknown") &&
      slots.length === 0 &&
      output.tools.length === 0
    ) {
      // Track unclear turns as telemetry only; never force a hard 2-turn handoff cliff.
      this.unclearTurns++;
      return;
    }
    this.unclearTurns = 0;
    for (const slot of slots) {
      const old = this.slots[slot.field];
      if (old?.candidate === slot.candidate && old.rawText === slot.rawText)
        continue;
      if (old)
        this.slotHistory.push({
          field: slot.field,
          evidence: structuredClone(old),
        });
      this.slots[slot.field] = {
        rawText: slot.rawText,
        candidate: slot.candidate,
        normalizedValue: null,
        sourceTurnIds: [turnId],
        sourceSegmentIds: [...slot.sourceSegmentIds],
        providerConfidence: slot.providerConfidence,
        validationState: "unvalidated",
        confirmedByCustomerAt: null,
      };
      this.draftVersion++;
      this.confirmationId = null;
    }
  }

  /** Called only with address-service results. Two failed repair answers after
   * the initial ambiguous query terminate collection with the full history. */
  unresolvedAddress(
    field: "pickup" | "dropoff",
    candidates: AddressCandidate[],
    repairAnswer: boolean,
  ): void {
    this.addressHistory.push({
      field,
      rawText: this.slots[field]?.rawText ?? "",
      candidates: candidates.slice(0, 3).map((c) => ({ ...c })),
    });
    if (repairAnswer) this.addressRepairs[field]++;
    if (this.addressRepairs[field] >= 2) {
      this.handoff = { reason: "location_unresolved", intent: "book" };
      this.confirmationId = null;
    }
  }

  focusTask(taskRef: string, kind: VoiceDialogueTaskKind): VoiceDialogueTaskState {
    if (this.focusedTaskRef && this.focusedTaskRef !== taskRef) {
      const prior = this.tasks[this.focusedTaskRef];
      if (prior) {
        prior.paused = true;
      }
    }
    const existing = this.tasks[taskRef];
    if (existing) {
      existing.paused = false;
      this.focusedTaskRef = taskRef;
      return existing;
    }
    const created: VoiceDialogueTaskState = {
      taskRef,
      kind,
      status: "collecting",
      paused: false,
      activeProposalRef: null,
      operationRef: null,
      resourceRefs: [],
      locationRevisions: [],
      missingFields: [],
    };
    this.tasks[taskRef] = created;
    this.focusedTaskRef = taskRef;
    return created;
  }

  pauseFocusedTask(): void {
    if (!this.focusedTaskRef) return;
    const current = this.tasks[this.focusedTaskRef];
    if (current) current.paused = true;
    this.focusedTaskRef = null;
  }

  resumeTask(taskRef: string): VoiceDialogueTaskState {
    const existing = this.tasks[taskRef];
    if (!existing) {
      throw new Error(`Unknown dialogue task: ${taskRef}`);
    }
    return this.focusTask(taskRef, existing.kind);
  }

  /** Continuous conversational location revisions never impose a 2-turn handoff cliff. */
  recordLocationRevision(
    taskRef: string,
    field: "pickup" | "dropoff",
    revision: number,
    candidates: AddressCandidate[],
  ): void {
    const task = this.tasks[taskRef] ?? this.focusTask(taskRef, "booking");
    task.locationRevisions.push({
      field,
      revision,
      candidates: candidates.map((c) => ({ ...c })),
    });
  }

  recordOperationReceipt(
    taskRef: string,
    operationRef: string,
    resourceRef: string | null,
    status: VoiceDialogueTaskStatus = "succeeded",
  ): void {
    const task = this.tasks[taskRef] ?? this.focusTask(taskRef, "booking");
    task.operationRef = operationRef;
    task.status = status;
    if (resourceRef && !task.resourceRefs.includes(resourceRef)) {
      task.resourceRefs.push(resourceRef);
    }
  }

  /** AUDIT-VOICE-APPLICATION-WIRING-20261003 R4: the plain, JSON-serializable
   * projection persisted via `VoiceApiClient.persistDialogueSnapshot`
   * (encrypted at rest by apps/api, see
   * `infra/migrations/V0106__voice_dialogue_snapshot.sql`) and validated
   * against `voiceDialogueSnapshotContentSchema` field-for-field. */
  toSnapshotContent(): VoiceDialogueSnapshotContent {
    return {
      draftVersion: this.draftVersion,
      confirmationId: this.confirmationId,
      slots: structuredClone(
        this.slots,
      ) as VoiceDialogueSnapshotContent["slots"],
      slotHistory: structuredClone(
        this.slotHistory,
      ) as VoiceDialogueSnapshotContent["slotHistory"],
      addressRepairs: { ...this.addressRepairs },
      addressHistory: structuredClone(
        this.addressHistory,
      ) as VoiceDialogueSnapshotContent["addressHistory"],
      handoff: this.handoff ? { ...this.handoff } : null,
      // Omitted at zero so snapshots written before this field existed and
      // ones with nothing to carry over stay byte-identical.
      ...(this.unclearTurns > 0 ? { unclearTurns: this.unclearTurns } : {}),
      ...(this.focusedTaskRef !== null
        ? { activeTaskRef: this.focusedTaskRef }
        : {}),
      ...(Object.keys(this.tasks).length > 0
        ? {
            tasks: Object.values(this.tasks).map((task) => ({
              taskRef: task.taskRef,
              kind: task.kind,
              status: task.status,
              ...(task.activeProposalRef !== null
                ? { activeProposalRef: task.activeProposalRef }
                : {}),
              ...(task.operationRef !== null
                ? { operationRef: task.operationRef }
                : {}),
              ...(task.resourceRefs.length > 0
                ? { resourceRefs: [...task.resourceRefs] }
                : {}),
              ...(task.missingFields.length > 0
                ? { missingFields: [...task.missingFields] }
                : {}),
            })),
          }
        : {}),
    };
  }

  /** Rehydrates a freshly-constructed (blank) state from a restored
   * snapshot -- call once, immediately after `attach()`, before any turn
   * runs for this attachment (see
   * `VoiceCallTurnCoordinator`'s restoration doc). Never merges into a
   * state that has already processed a turn: a restore is a cold-start
   * seam, not a live reconciliation. */
  restoreFromSnapshotContent(content: VoiceDialogueSnapshotContent): void {
    this.draftVersion = content.draftVersion;
    this.confirmationId = content.confirmationId;
    for (const field of Object.keys(this.slots) as Array<
      keyof typeof this.slots
    >) {
      delete this.slots[field];
    }
    for (const [field, evidence] of Object.entries(content.slots)) {
      (this.slots as Record<string, unknown>)[field] =
        structuredClone(evidence);
    }
    this.slotHistory.length = 0;
    this.slotHistory.push(
      ...(structuredClone(content.slotHistory) as typeof this.slotHistory),
    );
    this.addressRepairs.pickup = content.addressRepairs.pickup;
    this.addressRepairs.dropoff = content.addressRepairs.dropoff;
    this.addressHistory.length = 0;
    this.addressHistory.push(
      ...(structuredClone(
        content.addressHistory,
      ) as typeof this.addressHistory),
    );
    this.handoff = content.handoff ? { ...content.handoff } : null;
    this.unclearTurns = content.unclearTurns ?? 0;
    this.focusedTaskRef = content.activeTaskRef ?? null;
    for (const key of Object.keys(this.tasks)) {
      delete this.tasks[key];
    }
    for (const task of content.tasks ?? []) {
      this.tasks[task.taskRef] = {
        taskRef: task.taskRef,
        kind: task.kind,
        status: task.status,
        paused: task.taskRef !== this.focusedTaskRef,
        activeProposalRef: task.activeProposalRef ?? null,
        operationRef: task.operationRef ?? null,
        resourceRefs: [...(task.resourceRefs ?? [])],
        locationRevisions: [],
        missingFields: [...(task.missingFields ?? [])],
      };
    }
  }

  /**
   * CALLCENTER-AI-ASSIST-20261111: what the dialogue model needs to phrase
   * the next question naturally -- the caller's own values so far and what
   * is still missing. Only data the caller gave in this call; nothing from
   * stored history (the caller ID is not an identity check).
   */
  promptContext(): {
    collected: Record<string, string>;
    missing: string[];
    unclearTurns: number;
  } {
    const collected = Object.fromEntries(
      Object.entries(this.slots).flatMap(([field, slot]) =>
        slot ? [[field, slot.candidate]] : [],
      ),
    );
    return {
      collected,
      missing: (["pickup", "dropoff", "passengerContact"] as const).filter(
        (field) => !this.slots[field],
      ),
      unclearTurns: this.unclearTurns,
    };
  }

  handoffSummary() {
    return structuredClone({
      reason: this.handoff,
      draftVersion: this.draftVersion,
      confirmed: Object.entries(this.slots).filter(
        ([, s]) => s?.confirmedByCustomerAt,
      ),
      unconfirmed: Object.entries(this.slots).filter(
        ([, s]) => !s?.confirmedByCustomerAt,
      ),
      addresses: this.addressHistory,
      revisions: this.slotHistory,
    });
  }
}

/** Digit groups avoid cardinal-number ambiguity. Time input must be the
 * server-normalized UTC instant, rendered with the required Taipei date. */
export function voiceNumericReadback(
  kind: "phone" | "door" | "time",
  value: string,
): string {
  if (kind === "time") {
    if (
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value))
    )
      throw new Error("voice_time_invalid");
    const parts = new Intl.DateTimeFormat("zh-TW", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(value));
    const part = (name: string) =>
      parts
        .find((p) => p.type === name)!
        .value.split("")
        .join(" ");
    return `${part("year")} 年 ${part("month")} 月 ${part("day")} 日 ${part("hour")} 點 ${part("minute")} 分`;
  }
  if (kind === "phone") {
    if (
      !/^\+?[0-9 -]{8,20}$/.test(value) ||
      !/^\+?\d{8,15}$/.test(value.replace(/[ -]/g, ""))
    )
      throw new Error("voice_phone_invalid");
    return value
      .replace(/[ -]/g, "")
      .replace(/\d{1,3}/g, (group) => group.split("").join(" ") + "，")
      .replace(/，$/, "");
  }
  return value.replace(/\d+/g, (digits) => digits.split("").join(" "));
}
