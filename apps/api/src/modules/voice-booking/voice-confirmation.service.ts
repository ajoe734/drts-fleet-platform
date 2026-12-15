import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  nativeConfirmationUtteranceSchema,
  bookingRequirementsSchema,
  voiceToolErrorCodeSchema,
  type BookingQualification,
  type PreparedProposal,
  type TrustedExecutionContext,
  type VoiceConfirmationDecision,
  type VoiceConfirmationSlot,
  type VoiceOperationReceiptView,
  type VoiceToolErrorCode,
  type VoiceToolExecutionResult,
  type VoiceUtteranceEvidence,
} from "@drts/contracts";
import type {
  VoiceConfirmationEffectHandler,
  VoiceConfirmationPort,
  VoiceStatePersistencePort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";
import { ApiRequestError } from "../../common/api-envelope";
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
  type VoiceSessionRecord,
  type VoiceIntentRecord,
  type VoiceDraftRevisionRecord,
  type VoiceConfirmationRecord,
  type VoiceProposalRecord,
} from "./voice-booking.repository";
import {
  VoiceBookingDraftService,
  type QualifyVoiceBookingCommand,
} from "./voice-booking-draft.service";
import { assertAutonomousServiceArea } from "../service-area/autonomous-service-area";
import {
  canConfirmRebookStep,
  unsubmittedReplacement,
  abandonReplacement,
  abandonedRebookMessage,
  hasRebookAccess,
} from "./voice-rebook-confirmation";
import { isRebook, type RebookBinding } from "./voice-rebook-preflight";
import { VoiceEvidenceService } from "./voice-evidence.service";

const expiredRebookMessage =
  "原單已取消。重訂方案已過期，新單未提交也未建立。請查詢兩筆操作，並轉人工協助另訂，須重新確認。";

export const VOICE_CONFIRMATION_ACCESS = Symbol("VOICE_CONFIRMATION_ACCESS");
/** Authenticated coordinator capability, not model arguments. Implementations
 * authorize the credential against live brand/session/lease and read immutable
 * adapter observations. Missing deployment wiring fails closed. */
export interface VoiceConfirmationAccess {
  authorize(
    credential: string,
    sessionId: string,
  ): Promise<{
    leaseEpoch: number;
    resourceScopeId: string;
    providerAccountId: string;
  }>;
}
export interface ConfirmationFence {
  voiceSessionId: string;
  intentId: string;
  sessionVersion: number;
  draftVersion: number;
  inputEpoch: number;
  leaseEpoch: number;
  controlCutoff: { mediaEpoch: number; controlSequence: number };
}
export interface ReadbackPlan {
  confirmationId: string;
  readbackPlaybackId: string;
  snapshotHash: string;
  script: string;
  readbackScriptHash: string;
  templateVersion: "zh-TW-booking-v1";
  expectedDigit: "1";
  expiresAt: string;
  /** Older stored plans predate the version bound at canonical preparation. */
  sessionVersion?: number;
  mediaEpoch?: number;
  controlSequence?: number;
  preparedAt?: string;
}
export class VoiceConfirmationError extends ApiRequestError {
  constructor(message: string) {
    super(409, "VOICE_CONFIRMATION_REQUIRED", message);
  }
}
const requireGate: (ok: unknown, message: string) => asserts ok = (
  ok,
  message,
) => {
  if (!ok) throw new VoiceConfirmationError(message);
};
const object = (v: unknown): Record<string, unknown> => {
  requireGate(
    v && typeof v === "object" && !Array.isArray(v),
    "Evidence object missing",
  );
  return v as Record<string, unknown>;
};
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
/** Versioned canonical JSON rejects values JSON would silently drop/coerce. */
export function canonicalVoiceSnapshot(value: unknown): string {
  const encode = (v: unknown): string => {
    if (v === null || typeof v === "string" || typeof v === "boolean")
      return JSON.stringify(v);
    if (typeof v === "number" && Number.isFinite(v)) return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(encode).join(",")}]`;
    requireGate(
      v &&
        typeof v === "object" &&
        Object.getPrototypeOf(v) === Object.prototype,
      "Non-JSON snapshot",
    );
    return `{${Object.keys(v)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${encode((v as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  };
  return `voice-snapshot-v1:${encode(value)}`;
}
export const voiceSnapshotHash = (snapshot: unknown) =>
  hash(canonicalVoiceSnapshot(snapshot));

/** Only the qualified ordinary immediate product is supported. Unknown business
 * fields require a new template rather than silently omitting a commitment. */
export function renderVoiceReadback(
  snapshot: Record<string, unknown>,
  now = Date.now(),
) {
  requireGate(
    Object.keys(snapshot).every((k) =>
      ["bookingRequirements", "bookingQualification", "pickupNotes"].includes(
        k,
      ),
    ),
    "Unsupported snapshot fields",
  );
  const r = bookingRequirementsSchema.parse(snapshot.bookingRequirements);
  const q = object(
    snapshot.bookingQualification,
  ) as unknown as BookingQualification;
  requireGate(
    q.runtimeProfileCode === "ordinary_taxi" &&
      ((q.serviceProductCode === "taxi_realtime" &&
        q.timingMode === "on_demand") ||
        (q.serviceProductCode === "taxi_reservation" &&
          q.timingMode === "scheduled")) &&
      q.timeZone === "Asia/Taipei",
    "Unsupported product",
  );
  requireGate(
    Number.isFinite(Date.parse(q.validUntil)) && Date.parse(q.validUntil) > now,
    "Qualification expired or unavailable",
  );
  assertAutonomousServiceArea(q.serviceArea);
  requireGate(
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(q.requestedAt) &&
      Number.isFinite(Date.parse(q.requestedAt)),
    "UTC time required",
  );
  const text = (v: unknown) => {
    requireGate(
      typeof v === "string" &&
        v.trim() &&
        v.length <= 500 &&
        !/[<>]/.test(v) &&
        Array.from(v).every((c) => c.charCodeAt(0) >= 32),
      "Invalid readback text",
    );
    return v.replace(/\d+/g, (d) => d.split("").join(" "));
  };
  const location = (v: BookingQualification["pickup"]) => {
    requireGate(
      v?.selectedCandidateId &&
        v.resolutionVersion &&
        Date.parse(v.validUntil) > now &&
        v.address?.coordinateSource === "provider_candidate",
      "Unvalidated location",
    );
    return `${text(v.address.normalizedAddress ?? v.address.address)}${v.entranceId ? `，入口 ${text(v.entranceId)}` : ""}`;
  };
  const contact = (v: { name: string; phone: string }) => {
    requireGate(/^\+?\d{8,15}$/.test(v.phone), "Invalid contact phone");
    return `${v.name ? text(v.name) + "，" : ""}${text(v.phone)}`;
  };
  const date = new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(q.requestedAt));
  const bookingKindLabel =
    q.timingMode === "scheduled" ? "一般計程車預約叫車" : "一般計程車即時叫車";
  const script = `請確認本次${bookingKindLabel}：台北時間 ${text(date)}，上車地點 ${location(q.pickup)}，目的地 ${location(q.dropoff)}。乘客 ${r.passengerCount} 位，行李 ${r.luggageCount} 件，${r.luggageSize === "standard" ? "標準" : "超規"}尺寸，特殊需求 ${r.requiredCapabilities.map((c) => (c === "wheelchair" ? "輪椅" : "兒童座椅")).join("、") || "無"}。代叫聯絡人 ${contact(r.bookerContact)}，乘車聯絡人 ${contact(r.passengerContact)}。司機將聯絡${r.driverContactRole === "booker" ? "代叫聯絡人" : "乘車聯絡人"}。上車備註：${snapshot.pickupNotes ? text(snapshot.pickupNotes) : "無"}。若資料正確且要叫車，請直接說好或確認；需要更正請直接說明。`;
  return {
    script,
    readbackScriptHash: hash(script),
    templateVersion: "zh-TW-booking-v1" as const,
    expectedDigit: "1" as const,
  };
}

type Locked = {
  session: VoiceSessionRecord;
  intent: VoiceIntentRecord;
  draft: VoiceDraftRevisionRecord;
  confirmation: VoiceConfirmationRecord | null;
  tx: VoiceQueryExecutor;
};

@Injectable()
export class VoiceConfirmationService {
  constructor(
    private readonly repository: VoiceBookingRepository,
    private readonly evidence: VoiceEvidenceService,
    private readonly drafts: VoiceBookingDraftService,
    @Optional()
    @Inject(VOICE_CONFIRMATION_ACCESS)
    private readonly access?: VoiceConfirmationAccess,
  ) {}

  private async authority(credential: string, fence: ConfirmationFence) {
    requireGate(
      this.access && credential.trim(),
      "Confirmation adapter unavailable",
    );
    return this.access.authorize(credential, fence.voiceSessionId);
  }
  private async locked<T>(
    f: ConfirmationFence,
    authority: Awaited<ReturnType<VoiceConfirmationAccess["authorize"]>>,
    work: (s: Locked) => Promise<T>,
    allowPending = false,
  ) {
    return this.repository.withTransaction(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '2s'");
      await tx.query("SET LOCAL statement_timeout = '5s'");
      await tx.query(
        "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        [f.voiceSessionId],
      );
      const session = await this.repository.findSessionById(
        f.voiceSessionId,
        tx,
      );
      requireGate(
        session &&
          session.sessionVersion === f.sessionVersion &&
          session.leaseEpoch === f.leaseEpoch &&
          session.inputEpoch === f.inputEpoch,
        "Stale session fence",
      );
      requireGate(
        authority.leaseEpoch === session.leaseEpoch &&
          authority.resourceScopeId === session.resourceScopeId &&
          authority.providerAccountId === session.providerAccountId,
        "Unauthorized confirmation scope",
      );
      requireGate(
        session.controlOwner === "ai" &&
          session.dialogState !== "closed" &&
          (session.commitStatus === "none" ||
            (allowPending && session.commitStatus === "pending")),
        "New confirmation unavailable",
      );
      await tx.query(
        "SELECT intent_id FROM voice.intent WHERE intent_id = $1 AND voice_session_id = $2 FOR UPDATE",
        [f.intentId, f.voiceSessionId],
      );
      const intent = await this.repository.findIntentById(f.intentId, tx);
      requireGate(
        intent &&
          intent.voiceSessionId === session.voiceSessionId &&
          intent.currentDraftVersion === f.draftVersion &&
          !intent.boundOrderId &&
          intent.action === "create_owned_order",
        "Stale intent",
      );
      await tx.query(
        "SELECT confirmation_id FROM voice.confirmation WHERE intent_id = $1 ORDER BY confirmation_id FOR UPDATE",
        [f.intentId],
      );
      const draft = await this.repository.findDraftRevision(
        f.intentId,
        f.draftVersion,
        tx,
      );
      requireGate(
        draft &&
          draft.canonicalSnapshot &&
          draft.snapshotHash === voiceSnapshotHash(draft.canonicalSnapshot) &&
          object(draft.canonicalSnapshot.bookingQualification)
            .resourceScopeId === session.resourceScopeId,
        "Snapshot hash mismatch",
      );
      const confirmation = await this.repository.findActiveConfirmation(
        f.intentId,
        f.draftVersion,
        intent.action,
        tx,
      );
      return work({ session, intent, draft, confirmation, tx });
    });
  }

  /** Call only after qualification has durably populated the immutable draft. */
  async beginReadback(
    credential: string,
    input: ConfirmationFence,
  ): Promise<ReadbackPlan> {
    const f = structuredClone(input);
    const authority = await this.authority(credential, f);
    return this.locked(f, authority, async (s) => {
      await this.cutoff(s, f);
      const rendered = renderVoiceReadback(s.draft.canonicalSnapshot!);
      requireGate(!s.confirmation, "An active readback already exists");
      const plan: ReadbackPlan = {
        ...rendered,
        confirmationId: randomUUID(),
        readbackPlaybackId: randomUUID(),
        snapshotHash: s.draft.snapshotHash,
        sessionVersion: s.session.sessionVersion + 1,
        mediaEpoch: f.controlCutoff.mediaEpoch,
        controlSequence: f.controlCutoff.controlSequence,
        preparedAt: new Date().toISOString(),
        expiresAt: new Date(
          Math.min(
            Date.now() + 120_000,
            Date.parse(
              (
                s.draft.canonicalSnapshot!
                  .bookingQualification as BookingQualification
              ).validUntil,
            ),
          ),
        ).toISOString(),
      };
      await s.tx.query(
        `INSERT INTO voice.confirmation
        (confirmation_id, voice_session_id, intent_id, draft_version, action,
         confirmation_method, snapshot_hash, readback_playback_id, input_epoch,
         media_epoch, control_sequence, lease_epoch, evidence, state, expires_at)
        VALUES ($1,$2,$3,$4,$5,'speech',$6,$7,$8,$9,$10,$11,$12::jsonb,'readback_playing',$13)`,
        [
          plan.confirmationId,
          f.voiceSessionId,
          f.intentId,
          f.draftVersion,
          s.intent.action,
          plan.snapshotHash,
          plan.readbackPlaybackId,
          f.inputEpoch,
          f.controlCutoff.mediaEpoch,
          f.controlCutoff.controlSequence,
          f.leaseEpoch,
          JSON.stringify(plan),
          plan.expiresAt,
        ],
      );
      await this.state(s, "readback_playing");
      return plan;
    });
  }

  async acceptRegisteredPbxCheckpoint(
    credential: string,
    voiceSessionId: string,
    input: { confirmationId: string; checkpointId: string },
  ): Promise<{ confirmationId: string; checkpointId: string }> {
    const { confirmationId, checkpointId } = input;
    requireGate(
      this.access && credential.trim(),
      "Confirmation adapter unavailable",
    );
    const authority = await this.access.authorize(credential, voiceSessionId);
    const readFence = async () => {
      const session = await this.repository.findSessionById(voiceSessionId);
      const confirmation =
        await this.repository.findConfirmationById(confirmationId);
      requireGate(
        session &&
          confirmation?.voiceSessionId === voiceSessionId &&
          session.leaseEpoch === authority.leaseEpoch &&
          session.resourceScopeId === authority.resourceScopeId &&
          session.providerAccountId === authority.providerAccountId &&
          confirmation.leaseEpoch === session.leaseEpoch,
        "Confirmation authority is stale",
      );
      const fence: ConfirmationFence = {
        voiceSessionId,
        intentId: confirmation.intentId,
        sessionVersion: session.sessionVersion,
        draftVersion: confirmation.draftVersion,
        inputEpoch: session.inputEpoch,
        leaseEpoch: session.leaseEpoch,
        controlCutoff: {
          mediaEpoch: confirmation.mediaEpoch,
          controlSequence: session.lastAppliedControlSequence,
        },
      };
      return { fence, session, confirmation };
    };
    const requireAccepted = async (
      current: Awaited<ReturnType<typeof readFence>>,
    ) => {
      const checkpoint = await this.evidence.requireCheckpoint(
        credential,
        current.session.callId,
        checkpointId,
      );
      await this.locked(current.fence, authority, async (locked) => {
        const confirmed = locked.confirmation;
        requireGate(
          confirmed?.state === "accepted" &&
            confirmed.confirmationId === confirmationId &&
            checkpoint.checkpointId === checkpointId &&
            confirmed.recordingCheckpointId === checkpoint.checkpointId &&
            confirmed.inputEpoch === current.fence.inputEpoch &&
            confirmed.mediaEpoch === current.fence.controlCutoff.mediaEpoch &&
            confirmed.controlSequence ===
              current.fence.controlCutoff.controlSequence &&
            object(confirmed.evidence).checkpointManifestHash ===
              checkpoint.manifestHash &&
            Date.parse(confirmed.expiresAt) > Date.now(),
          "Accepted checkpoint is no longer current",
        );
        await this.cutoff(locked, current.fence);
      });
    };
    const current = await readFence();
    if (current.confirmation.state === "accepted") {
      await requireAccepted(current);
    } else {
      try {
        await this.accept(credential, {
          ...current.fence,
          confirmationId,
          checkpointId,
        });
      } catch (error) {
        // A lost acknowledgement or concurrent request is recoverable only
        // by reading the same accepted confirmation and immutable checkpoint.
        const observed = await readFence();
        if (
          observed.confirmation.state !== "accepted" ||
          observed.confirmation.recordingCheckpointId !== checkpointId
        )
          throw error;
        await requireAccepted(observed);
      }
    }
    return { confirmationId, checkpointId };
  }

  /** Download/checksum/ledger verification occurs outside the database lock;
   * then all session/draft/event bindings are checked again under the lock. */
  async accept(
    credential: string,
    input: ConfirmationFence & { confirmationId: string; checkpointId: string },
  ) {
    const f = structuredClone(input);
    const authority = await this.authority(credential, f);
    const session = await this.repository.findSessionById(f.voiceSessionId);
    requireGate(
      session && session.resourceScopeId === authority.resourceScopeId,
      "Unknown session",
    );
    const checkpoint = await this.evidence.requireCheckpoint(
      credential,
      session.callId,
      f.checkpointId,
    );
    return this.locked(f, authority, async (s) => {
      const c = s.confirmation;
      requireGate(
        c &&
          c.confirmationId === f.confirmationId &&
          c.state === "readback_playing" &&
          c.leaseEpoch === f.leaseEpoch &&
          c.mediaEpoch === f.controlCutoff.mediaEpoch &&
          c.snapshotHash === s.draft.snapshotHash &&
          Date.parse(c.expiresAt) > Date.now(),
        "Readback is stale or invalidated",
      );
      const plan = object(c.evidence);
      const rendered = renderVoiceReadback(s.draft.canonicalSnapshot!);
      requireGate(
        plan.readbackScriptHash === rendered.readbackScriptHash &&
          plan.templateVersion === rendered.templateVersion,
        "Readback script changed",
      );
      const coverage = object(checkpoint.coverage);
      const receipt = object(coverage.confirmationReceipt);
      const rb = object(receipt.readback);
      const answer = object(receipt.confirmation);
      const scope = object(receipt.scope);
      requireGate(
        scope.callId === s.session.callId &&
          object(coverage.scope).callId === s.session.callId &&
          receipt.snapshotHash === c.snapshotHash &&
          coverage.snapshotHash === c.snapshotHash &&
          receipt.readbackPlaybackId === c.readbackPlaybackId &&
          coverage.readbackPlaybackId === c.readbackPlaybackId &&
          receipt.mediaEpoch === c.mediaEpoch &&
          coverage.mediaEpoch === c.mediaEpoch,
        "Checkpoint scope mismatch",
      );
      const events = await this.cutoff(s, f);
      const playback = events.find((e) => e.eventId === rb.completedEventId);
      const affirmation = events.find((e) => e.eventId === answer.eventId);
      requireGate(
        playback &&
          affirmation &&
          playback.legId === scope.legId &&
          affirmation.legId === scope.legId &&
          playback.sequence === rb.sequence &&
          affirmation.sequence === answer.sequence &&
          playback.sequence > c.controlSequence &&
          affirmation.sequence > playback.sequence &&
          affirmation.sequence <= f.controlCutoff.controlSequence &&
          affirmation.inputEpoch === f.inputEpoch,
        "Missing ordered readback/answer events",
      );
      requireGate(
        playback.eventType === "playback_completed" &&
          rb.outcome === "completed" &&
          rb.completionSource === "provider_playback",
        "Incomplete playback",
      );
      const played = object(playback.payload);
      const spoken = object(affirmation.payload);
      requireGate(
        played.readbackPlaybackId === c.readbackPlaybackId &&
          played.readbackScriptHash === plan.readbackScriptHash &&
          typeof played.audioVersion === "string" &&
          played.audioVersion.length > 0 &&
          played.completionSource === "provider_playback" &&
          played.outcome === "completed",
        "Controlled audio playback not proven",
      );
      requireGate(
        answer.readbackPlaybackId === c.readbackPlaybackId &&
          answer.snapshotHash === c.snapshotHash &&
          answer.mediaEpoch === c.mediaEpoch &&
          spoken.readbackPlaybackId === c.readbackPlaybackId &&
          spoken.snapshotHash === c.snapshotHash &&
          spoken.replay === false,
        "Answer prompt mismatch or replay",
      );
      const intervening = events.filter(
        (e) =>
          e.sequence > c.controlSequence &&
          e.sequence <= f.controlCutoff.controlSequence,
      );
      requireGate(
        !intervening.some((e) =>
          [
            "clear",
            "playback_cleared",
            "material_edit",
            "language_switch",
            "owner_switch",
            "asr_disconnected",
            "input_unknown",
          ].includes(e.eventType),
        ),
        "Readback invalidated by control event",
      );
      requireGate(
        intervening
          .filter((e) => e.sequence > affirmation.sequence)
          .every((e) => e.eventType === "input_resolved_irrelevant"),
        "New input after affirmation",
      );
      let proof: Record<string, unknown>;
      if (answer.method === "speech" || answer.method === "speech_llm") {
        requireGate(
          (affirmation.eventType === "asr_final" ||
            affirmation.eventType === "speech_llm_confirm") &&
            spoken.isFinal === true &&
            spoken.vadPassed === true &&
            spoken.echoDetected === false &&
            spoken.competingSpeech === false &&
            spoken.sourceAttribution === "passenger" &&
            (spoken.intent === "confirm_booking" ||
              spoken.intent === "confirm_proposal") &&
            typeof spoken.turnId === "string" &&
            /^[0-9a-f-]{36}$/i.test(spoken.turnId),
          "Untrusted or ambiguous speech",
        );
        if (spoken.intent === "confirm_booking") {
          requireGate(
            typeof spoken.text === "string" &&
              /^(確認叫車|請幫我叫車|我要叫車|好|好的|對|沒錯|可以|按呢就好|confirm booking|book the taxi)[。.!！]?$/i.test(
                spoken.text.trim(),
              ),
            "Explicit booking consent required",
          );
        }
        proof = { turnId: spoken.turnId, finalEventId: affirmation.eventId };
      } else {
        requireGate(
          answer.method === "dtmf" &&
            affirmation.eventType === "dtmf" &&
            answer.digit === "1" &&
            answer.expectedDigit === "1" &&
            spoken.digit === "1" &&
            spoken.expectedDigit === "1" &&
            spoken.timingSource === "provider",
          "Untrusted DTMF",
        );
        proof = { eventId: affirmation.eventId, digit: "1" };
      }
      const confirmedAt = new Date().toISOString();
      const evidence = {
        ...plan,
        ...proof,
        audioVersion: played.audioVersion,
        checkpointManifestHash: checkpoint.manifestHash,
      };
      await s.tx.query(
        `UPDATE voice.confirmation SET state = 'accepted', confirmation_method = $2,
        readback_completed_event_id = $3, input_epoch = $4, control_sequence = $5,
        recording_checkpoint_id = $6, evidence = $7::jsonb, confirmed_at = $8 WHERE confirmation_id = $1`,
        [
          c.confirmationId,
          answer.method,
          playback.eventId,
          f.inputEpoch,
          f.controlCutoff.controlSequence,
          checkpoint.checkpointId,
          JSON.stringify(evidence),
          confirmedAt,
        ],
      );
      await this.state(s, "accepted");
      return {
        confirmationId: c.confirmationId,
        voiceSessionId: f.voiceSessionId,
        intentId: f.intentId,
        action: c.action,
        draftVersion: f.draftVersion,
        snapshotHash: c.snapshotHash,
        readbackPlaybackId: c.readbackPlaybackId,
        readbackCompletedEventId: playback.eventId,
        inputEpoch: f.inputEpoch,
        controlCutoff: f.controlCutoff,
        leaseEpoch: f.leaseEpoch,
        recordingCheckpointId: checkpoint.checkpointId,
        confirmationMethod: answer.method,
        evidence: proof,
        confirmedAt,
        expiresAt: c.expiresAt,
      };
    });
  }

  /** Unknown input fails closed before the next prompt; ordinary ASR loss must
   * never alter proof already sealed into a pending command. Corrections use
   * replaceDraft, sharing the executor's session -> intent -> confirmation locks. */
  async invalidate(
    credential: string,
    input: ConfirmationFence,
    reason: "unknown_input" | "disconnect",
  ) {
    const f = structuredClone(input);
    const authority = await this.authority(credential, f);
    return this.locked(
      f,
      authority,
      async (s) => {
        if (s.session.commitStatus === "pending") {
          if (reason === "unknown_input")
            await s.tx.query(
              "UPDATE voice.session SET pending_input = true, session_version = session_version + 1 WHERE voice_session_id = $1",
              [f.voiceSessionId],
            );
          return {
            reask: reason === "unknown_input",
            preservedPendingProof: true,
          };
        }
        await s.tx.query(
          "UPDATE voice.confirmation SET state = 'invalidated' WHERE intent_id = $1 AND state IN ('readback_playing','awaiting_answer','accepted')",
          [f.intentId],
        );
        await this.state(s, "invalidated", reason === "unknown_input");
        return { reask: true, preservedPendingProof: false };
      },
      true,
    );
  }

  /** Material edits qualify outside the lock, then append a new immutable
   * revision and invalidate the old proof atomically. Pending receipt/proof
   * payload is never rewritten; its executor observes the changed draft. */
  async replaceDraft(
    credential: string,
    input: ConfirmationFence,
    command: QualifyVoiceBookingCommand,
    pickupNotes = "",
  ) {
    const f = structuredClone(input);
    const nextCommand = structuredClone(command);
    const authority = await this.authority(credential, f);
    const qualified = await this.drafts.qualify(f.voiceSessionId, nextCommand);
    const snapshot = { ...qualified, pickupNotes };
    renderVoiceReadback(snapshot);
    const snapshotHash = voiceSnapshotHash(snapshot);
    return this.locked(
      f,
      authority,
      async (s) => {
        requireGate(
          qualified.bookingQualification.resourceScopeId ===
            s.session.resourceScopeId &&
            Date.parse(qualified.bookingQualification.validUntil) > Date.now(),
          "Stale qualification",
        );
        const version = f.draftVersion + 1;
        await s.tx.query(
          `INSERT INTO voice.draft_revision
        (intent_id, draft_version, slots, validation_refs, canonical_snapshot, snapshot_hash)
        VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6)`,
          [
            f.intentId,
            version,
            JSON.stringify({ qualificationCommand: nextCommand, pickupNotes }),
            JSON.stringify([qualified.bookingRequirements.validationReference]),
            JSON.stringify(snapshot),
            snapshotHash,
          ],
        );
        await s.tx.query(
          "UPDATE voice.intent SET current_draft_version = $2 WHERE intent_id = $1",
          [f.intentId, version],
        );
        await s.tx.query(
          "UPDATE voice.confirmation SET state = 'invalidated' WHERE intent_id = $1 AND state IN ('readback_playing','awaiting_answer','accepted')",
          [f.intentId],
        );
        await s.tx.query(
          `UPDATE voice.session SET confirmation_state = 'invalidated',
        input_epoch = input_epoch + 1, last_resolved_input_epoch = input_epoch + 1,
        pending_input = false, session_version = session_version + 1
        WHERE voice_session_id = $1`,
          [f.voiceSessionId],
        );
        return { draftVersion: version, snapshotHash, reask: true };
      },
      true,
    );
  }

  private async cutoff(s: Locked, f: ConfirmationFence) {
    const cutoff = f.controlCutoff;
    requireGate(
      Number.isSafeInteger(cutoff.controlSequence) &&
        cutoff.controlSequence > 0 &&
        Number.isSafeInteger(cutoff.mediaEpoch) &&
        cutoff.mediaEpoch >= 0 &&
        cutoff.controlSequence === s.session.lastAppliedControlSequence &&
        !s.session.pendingInput &&
        s.session.lastResolvedInputEpoch === s.session.inputEpoch,
      "Control gap or unresolved input",
    );
    const events = await this.repository.listSessionEvents(
      f.voiceSessionId,
      0,
      s.tx,
    );
    const current = events.filter((e) => e.mediaEpoch === cutoff.mediaEpoch);
    requireGate(
      // Sequences restart per media epoch. A durable newer-epoch event is
      // beyond this waterline even when its sequence is only 1; ingestion
      // may have buffered it without advancing pendingInput or the watermark.
      events.every(
        (e) =>
          e.mediaEpoch < cutoff.mediaEpoch ||
          (e.mediaEpoch === cutoff.mediaEpoch &&
            e.sequence <= cutoff.controlSequence),
      ) &&
        current.length >= cutoff.controlSequence &&
        current.every(
          (e, i) =>
            e.sequence === i + 1 &&
            e.sequence <= cutoff.controlSequence &&
            e.leaseEpoch === f.leaseEpoch &&
            e.providerAccountId === s.session.providerAccountId &&
            e.sourceEventId,
        ),
      "Missing, stale, or unapplied control event",
    );
    return current;
  }
  private async state(s: Locked, state: string, pending = false) {
    await s.tx.query(
      "UPDATE voice.session SET confirmation_state = $2, pending_input = $3, session_version = session_version + 1 WHERE voice_session_id = $1",
      [s.session.voiceSessionId, state, pending],
    );
  }

  /**
   * Presents an authoritative proposal summary for natural voice confirmation
   * across all 8 proposal effects. Enforces at most one active confirmation
   * slot per session and rejects waiting-mode non-callback proposals.
   */
  async presentProposalConfirmation(input: {
    voiceSessionId: string;
    proposalRef: string;
    trustedContext: TrustedExecutionContext;
    authorizedOrderIds?: string[];
  }): Promise<
    | {
        ok: true;
        confirmationId: string;
        readbackPlaybackId: string;
        proposal: VoiceProposalRecord;
      }
    | {
        ok: false;
        errorCode: VoiceToolErrorCode;
        message: string;
        expiry?: Record<string, unknown>;
      }
  > {
    return this.repository.withTransaction(async (tx) => {
      await tx.query(
        "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        [input.voiceSessionId],
      );
      const session = await this.repository.findSessionById(
        input.voiceSessionId,
        tx,
      );
      if (
        !session ||
        session.dialogState === "closed" ||
        session.controlOwner !== "ai" ||
        session.leaseEpoch !== input.trustedContext.leaseEpoch
      ) {
        return {
          ok: false,
          errorCode: "OWNER_CHANGED",
          message: "Session owner or lease changed.",
        };
      }
      const proposal = await this.repository.findProposalByRef(
        input.proposalRef,
        tx,
      );
      if (!proposal || proposal.voiceSessionId !== input.voiceSessionId) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Proposal is not accessible in this session.",
        };
      }
      if (
        session.conversationMode === "handoff_wait" &&
        proposal.effect !== "schedule_callback"
      ) {
        return {
          ok: false,
          errorCode: "HANDOFF_WAIT_ACTIVE",
          message:
            "Only callback confirmation is permitted while waiting for a human agent.",
        };
      }
      if (
        proposal.status === "invalidated" ||
        proposal.status === "expired" ||
        proposal.status === "consumed" ||
        Date.parse(proposal.expiresAt) <= Date.now()
      ) {
        const expiry = await unsubmittedReplacement(
          this.repository,
          tx,
          session,
          proposal,
          input,
          "retire",
        );
        return {
          ok: false,
          errorCode: "PROPOSAL_EXPIRED",
          message: expiry
            ? proposal.status === "invalidated"
              ? abandonedRebookMessage
              : expiredRebookMessage
            : "Proposal expired or was superseded; re-prepare before confirming.",
          ...(expiry ? { expiry } : {}),
        };
      }

      if (
        !(await canConfirmRebookStep(
          this.repository,
          tx,
          session,
          proposal,
          input,
        ))
      ) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "無法核對換車方案、授權或原單取消結果，請先查詢訂單狀態。",
        };
      }

      // Invalidate any prior active confirmation slot for a different proposal
      await tx.query(
        `UPDATE voice.confirmation
         SET state = 'invalidated'
         WHERE voice_session_id = $1
           AND state IN ('readback_playing', 'awaiting_answer')`,
        [input.voiceSessionId],
      );

      const confirmationId = randomUUID();
      const readbackPlaybackId = randomUUID();
      const intent = await this.repository.findIntentById(
        proposal.intentId,
        tx,
      );
      const draftVersion = intent?.currentDraftVersion ?? 0;

      // Ensure draft_revision row exists for FK if intent came from non-booking proposal
      if (draftVersion === 0) {
        await tx.query(
          `INSERT INTO voice.draft_revision (
             intent_id, draft_version, slots, validation_refs, canonical_snapshot, snapshot_hash
           ) VALUES ($1, 0, '{}'::jsonb, '[]'::jsonb, $2::jsonb, $3)
           ON CONFLICT (intent_id, draft_version) DO NOTHING`,
          [
            proposal.intentId,
            JSON.stringify({
              proposalRef: proposal.proposalRef,
              effect: proposal.effect,
            }),
            proposal.payloadHash,
          ],
        );
      }

      await tx.query(
        `INSERT INTO voice.confirmation (
           confirmation_id, voice_session_id, intent_id, draft_version, action,
           confirmation_method, snapshot_hash, readback_playback_id, input_epoch,
           media_epoch, control_sequence, lease_epoch, evidence, state, expires_at,
           proposal_id, confirmation_purpose, playback_generation
         ) VALUES (
           $1, $2, $3, $4, $5,
           'speech_llm', $6, $7, $8,
           0, $9, $10, $11::jsonb, 'readback_playing', $12,
           $13, $14, $15
         )`,
        [
          confirmationId,
          input.voiceSessionId,
          proposal.intentId,
          draftVersion,
          proposal.effect,
          proposal.payloadHash,
          readbackPlaybackId,
          input.trustedContext.inputEpoch,
          input.trustedContext.lastProcessedInputSequence,
          input.trustedContext.leaseEpoch,
          JSON.stringify({
            proposalRef: proposal.proposalRef,
            proposalVersion: proposal.proposalVersion,
            effect: proposal.effect,
            readbackVersion: proposal.readbackVersion,
            ...(isRebook(proposal)
              ? { priorUtteranceRefs: input.trustedContext.sourceUtteranceRefs }
              : {}),
            authoritativeReadback: proposal.authoritativeReadback,
          }),
          proposal.expiresAt,
          proposal.proposalId,
          proposal.confirmationPurpose,
          input.trustedContext.providerConnectionGeneration,
        ],
      );

      await this.repository.updateProposalStatus(
        proposal.proposalId,
        "awaiting_confirmation",
        tx,
      );
      await tx.query(
        `UPDATE voice.session
         SET confirmation_state = 'readback_playing',
             active_confirmation_id = $2,
             session_version = session_version + 1
         WHERE voice_session_id = $1`,
        [input.voiceSessionId, confirmationId],
      );

      const updatedProposal =
        (await this.repository.findProposalByRef(input.proposalRef, tx)) ??
        proposal;
      return {
        ok: true,
        confirmationId,
        readbackPlaybackId,
        proposal: updatedProposal,
      };
    });
  }

  async markProposalReadbackCompleted(input: {
    voiceSessionId: string;
    confirmationId: string;
    playbackSequence: number;
    playbackGeneration: number;
  }): Promise<boolean> {
    return this.repository.withTransaction(async (tx) => {
      // Preserve the rollout watermark, including a genuine inputEpoch=0.
      // Native speech confirmation uses the worker's local-VAD playback
      // boundary below: production speech_llm need not advance input_epoch.
      const updated = await tx.query(
        `UPDATE voice.confirmation
         SET state = 'awaiting_answer',
             armed_after_playback_seq = $3,
             playback_generation = $4,
             evidence = COALESCE(evidence, '{}'::jsonb) || jsonb_build_object(
               'armedAtInputEpoch',
               (SELECT input_epoch FROM voice.session WHERE voice_session_id = $2)
             )
         WHERE confirmation_id = $1
           AND voice_session_id = $2
           AND state = 'readback_playing'
         RETURNING confirmation_id`,
        [
          input.confirmationId,
          input.voiceSessionId,
          input.playbackSequence,
          input.playbackGeneration,
        ],
      );
      if (updated.rows.length === 0) return false;
      await tx.query(
        `UPDATE voice.session
         SET confirmation_state = 'awaiting_answer',
             session_version = session_version + 1
         WHERE voice_session_id = $1`,
        [input.voiceSessionId],
      );
      return true;
    });
  }

  /**
   * Adjudicates the model's semantic decision (`confirm`, `reject`, `correct`,
   * `unclear`) against the single active confirmation slot, causal utterance
   * provenance, input epoch freshness, and proposal version/purpose.
   */
  async respondToProposalConfirmation<T = undefined>(input: {
    voiceSessionId: string;
    proposalRef: string;
    decision: VoiceConfirmationDecision;
    trustedContext: TrustedExecutionContext;
    authorizedOrderIds?: string[];
    signal?: AbortSignal;
    onConfirmed?: (
      tx: VoiceQueryExecutor,
      proposal: VoiceProposalRecord,
      confirmationId: string,
    ) => Promise<T>;
  }): Promise<
    | {
        ok: true;
        status: "accepted" | "rejected" | "corrected" | "unclear";
        confirmationId: string;
        proposal: VoiceProposalRecord;
        unsubmitted?: Record<string, unknown>;
        executionResult?: T;
        idempotentReplay?: boolean;
        recoveredReceipt?: VoiceOperationReceiptView;
      }
    | {
        ok: false;
        errorCode: VoiceToolErrorCode;
        message: string;
        expiry?: Record<string, unknown>;
      }
  > {
    return this.repository.withTransaction(async (tx) => {
      await tx.query(
        "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        [input.voiceSessionId],
      );
      const session = await this.repository.findSessionById(
        input.voiceSessionId,
        tx,
      );
      if (
        !session ||
        session.dialogState === "closed" ||
        session.controlOwner !== "ai" ||
        session.leaseEpoch !== input.trustedContext.leaseEpoch
      ) {
        return {
          ok: false,
          errorCode: "OWNER_CHANGED",
          message: "Session control owner or lease changed.",
        };
      }
      const proposal = await this.repository.findProposalByRef(
        input.proposalRef,
        tx,
      );
      if (!proposal || proposal.voiceSessionId !== input.voiceSessionId) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Proposal is not accessible in this session.",
        };
      }
      if (
        session.conversationMode === "handoff_wait" &&
        proposal.effect !== "schedule_callback"
      ) {
        return {
          ok: false,
          errorCode: "HANDOFF_WAIT_ACTIVE",
          message:
            "Waiting for human handoff; cancel handoff before executing non-callback actions.",
        };
      }
      if (
        input.decision === "confirm" &&
        (proposal.status === "consumed" || proposal.status === "executed")
      ) {
        const recoveredReceipt =
          await this.repository.findOperationReceiptByExecutionRef(
            input.voiceSessionId,
            proposal.operationRef,
            tx,
          );
        if (recoveredReceipt && input.onConfirmed) {
          if (isRebook(proposal)) {
            const binding = proposal.payload?.rebook as
              | RebookBinding
              | undefined;
            if (
              !binding ||
              binding.callId !== session.callId ||
              binding.lease !== session.leaseEpoch ||
              binding.identityGrantRef !== proposal.identityGrantRef ||
              !input.authorizedOrderIds?.includes(binding.bookingRef) ||
              !(await hasRebookAccess(
                this.repository,
                tx,
                session,
                binding,
                input.trustedContext,
              )) ||
              recoveredReceipt.operationRef !== proposal.operationRef ||
              recoveredReceipt.taskRef !== proposal.taskRef ||
              recoveredReceipt.effect !== proposal.effect ||
              recoveredReceipt.state !== "succeeded" ||
              !recoveredReceipt.resourceRef ||
              (proposal.effect === "cancel_booking") !==
                (recoveredReceipt.resourceRef === binding.bookingRef)
            ) {
              return {
                ok: false,
                errorCode: "RESOURCE_NOT_ACCESSIBLE",
                message: "無法核對本次換車操作收據。",
              };
            }
          }
          const priorConfirmation = await tx.query<{
            confirmation_id: string;
          }>(
            `SELECT confirmation_id
             FROM voice.confirmation
             WHERE voice_session_id = $1 AND proposal_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [input.voiceSessionId, proposal.proposalId],
          );
          return {
            ok: true,
            status: "accepted",
            confirmationId:
              priorConfirmation.rows[0]?.confirmation_id ?? proposal.proposalId,
            proposal,
            idempotentReplay: true,
            recoveredReceipt,
          };
        }
        return {
          ok: false,
          errorCode: "OPERATION_PENDING",
          message:
            "Proposal was already consumed; reconcile operation status via get_operation_status.",
        };
      }
      const revoked = {
        ok: false,
        errorCode: "NEWER_INPUT_PENDING",
        message:
          "Confirmation decision was revoked before transaction acceptance.",
      } as const;
      if (input.decision === "confirm") {
        if (input.signal?.aborted) return revoked;
        // The session lock serializes presentation, but a separate writer
        // can still hold the answer row. Wait here, before checking expiry
        // and reading the active slot, so the consuming UPDATE cannot be
        // the first attempt to acquire that row after the final abort check.
        await tx.query(
          `SELECT confirmation_id FROM voice.confirmation
           WHERE voice_session_id = $1 AND proposal_id = $2
             AND state = 'awaiting_answer'
           FOR UPDATE`,
          [input.voiceSessionId, proposal.proposalId],
        );
        if (input.signal?.aborted) return revoked;
      }
      if (
        Date.parse(proposal.expiresAt) <= Date.now() ||
        (isRebook(proposal) && proposal.status === "invalidated")
      ) {
        const expiry = await unsubmittedReplacement(
          this.repository,
          tx,
          session,
          proposal,
          input,
          "retire",
        );
        if (!isRebook(proposal))
          await this.repository.updateProposalStatus(
            proposal.proposalId,
            "expired",
            tx,
          );
        return {
          ok: false,
          errorCode: "PROPOSAL_EXPIRED",
          message: expiry
            ? proposal.status === "invalidated"
              ? abandonedRebookMessage
              : expiredRebookMessage
            : "Proposal expired before confirmation.",
          ...(expiry ? { expiry } : {}),
        };
      }

      const active = await this.repository.findActiveSessionConfirmation(
        input.voiceSessionId,
        tx,
      );
      if (
        !active ||
        active.proposalId !== proposal.proposalId ||
        active.confirmationPurpose !== proposal.confirmationPurpose
      ) {
        return {
          ok: false,
          errorCode: "CONFIRMATION_NOT_ARMED",
          message: "This proposal is not the active confirmation target.",
        };
      }

      if (input.decision === "unclear") {
        return {
          ok: true,
          status: "unclear",
          confirmationId: active.confirmationId,
          proposal,
        };
      }

      if (input.decision === "reject" || input.decision === "correct") {
        const endingReplacement =
          proposal.effect === "create_booking" && isRebook(proposal);
        if (endingReplacement) {
          if (input.signal?.aborted || session.pendingInput) return revoked;
          if (
            active.state !== "awaiting_answer" ||
            !(await canConfirmRebookStep(
              this.repository,
              tx,
              session,
              proposal,
              input,
              active,
            ))
          ) {
            return {
              ok: false,
              errorCode: "CONFIRMATION_NOT_ARMED",
              message: "無法核對換車授權、取消收據或本次更正回答。",
            };
          }
          if (input.signal?.aborted) return revoked;
        }
        await tx.query(
          `UPDATE voice.confirmation
           SET state = 'invalidated', decision = $2,
               source_utterance_refs = $3::jsonb
           WHERE confirmation_id = $1`,
          [
            active.confirmationId,
            input.decision,
            JSON.stringify(input.trustedContext.sourceUtteranceRefs),
          ],
        );
        await this.repository.updateProposalStatus(
          proposal.proposalId,
          endingReplacement || input.decision === "correct"
            ? "invalidated"
            : "prepared",
          tx,
        );
        await tx.query(
          `UPDATE voice.session
           SET confirmation_state = 'invalidated',
               active_confirmation_id = NULL,
               session_version = session_version + 1
           WHERE voice_session_id = $1`,
          [input.voiceSessionId],
        );
        return {
          ok: true,
          status: input.decision === "correct" ? "corrected" : "rejected",
          ...(endingReplacement
            ? {
                unsubmitted: await abandonReplacement(
                  this.repository,
                  tx,
                  proposal,
                  input.trustedContext.executionRef,
                  input.decision,
                ),
              }
            : {}),
          confirmationId: active.confirmationId,
          proposal,
        };
      }

      // decision === "confirm": enforce readback completed, causal utterance,
      // and no newer caller input arrived before acceptance.
      if (active.state === "readback_playing") {
        return {
          ok: false,
          errorCode: "CONFIRMATION_NOT_ARMED",
          message: "Authoritative summary playback has not finished yet.",
        };
      }
      if (active.state !== "awaiting_answer") {
        return {
          ok: false,
          errorCode: "CONFIRMATION_NOT_ARMED",
          message: "Confirmation slot is not awaiting an answer.",
        };
      }
      if (input.trustedContext.sourceUtteranceRefs.length === 0) {
        return {
          ok: false,
          errorCode: "CONFIRMATION_SOURCE_AMBIGUOUS",
          message:
            "Caller speech source reference is missing for confirmation.",
        };
      }
      if (
        !(await canConfirmRebookStep(
          this.repository,
          tx,
          session,
          proposal,
          input,
          active,
        ))
      ) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "缺少有效換車方案、授權或本次覆誦後的獨立確認。",
        };
      }

      if (
        session.pendingInput ||
        input.trustedContext.inputEpoch !== session.inputEpoch
      ) {
        return {
          ok: false,
          errorCode: "NEWER_INPUT_PENDING",
          message: "A newer caller utterance arrived before confirmation.",
        };
      }
      // R03 F02: epoch is a concurrency fence, not proof of speech onset.
      // Only the authenticated worker can attest local non-echo caller speech
      // after this exact completed playback. The gateway strips model args
      // from trustedContext; missing/legacy metadata must be replayed.
      const armedAtInputEpoch =
        active.evidence && typeof active.evidence === "object"
          ? (active.evidence as Record<string, unknown>).armedAtInputEpoch
          : undefined;
      const evidence = nativeConfirmationUtteranceSchema.safeParse(
        input.trustedContext.confirmationUtterance,
      );
      if (
        typeof armedAtInputEpoch !== "number" ||
        !Number.isSafeInteger(armedAtInputEpoch) ||
        armedAtInputEpoch < 0 ||
        armedAtInputEpoch > session.inputEpoch ||
        !evidence.success ||
        evidence.data.echoFiltered !== true ||
        evidence.data.callerLegId !== input.voiceSessionId ||
        input.trustedContext.voiceSessionId !== input.voiceSessionId ||
        evidence.data.confirmationId !== active.confirmationId ||
        evidence.data.providerResponseId !==
          input.trustedContext.providerResponseId ||
        evidence.data.providerCallId !== input.trustedContext.providerCallId ||
        input.trustedContext.sourceUtteranceRefs.length !== 1 ||
        input.trustedContext.sourceUtteranceRefs[0] !==
          evidence.data.sourceUtteranceRef ||
        evidence.data.startedAfterPlaybackSeq !==
          active.armedAfterPlaybackSeq ||
        evidence.data.playbackGeneration !== active.playbackGeneration
      ) {
        return {
          ok: false,
          errorCode: "CONFIRMATION_SOURCE_AMBIGUOUS",
          message:
            "Trusted post-readback caller evidence is missing or invalid; replay the confirmation summary before accepting.",
        };
      }

      if (input.signal?.aborted) return revoked;

      const confirmedAt = new Date().toISOString();
      await tx.query(
        `UPDATE voice.confirmation
         SET state = 'consumed',
             decision = 'confirm',
             source_utterance_refs = $2::jsonb,
             evidence = evidence || $4::jsonb,
             confirmed_at = $3
         WHERE confirmation_id = $1`,
        [
          active.confirmationId,
          JSON.stringify(input.trustedContext.sourceUtteranceRefs),
          confirmedAt,
          JSON.stringify(
            isRebook(proposal)
              ? {
                  confirmationUtterance:
                    input.trustedContext.confirmationUtterance,
                }
              : {},
          ),
        ],
      );
      await this.repository.updateProposalStatus(
        proposal.proposalId,
        "consumed",
        tx,
      );
      await tx.query(
        `UPDATE voice.session
         SET confirmation_state = 'consumed',
             active_confirmation_id = NULL,
             session_version = session_version + 1
         WHERE voice_session_id = $1`,
        [input.voiceSessionId],
      );
      const executionResult = input.onConfirmed
        ? await input.onConfirmed(tx, proposal, active.confirmationId)
        : undefined;
      return {
        ok: true,
        status: "accepted",
        confirmationId: active.confirmationId,
        proposal,
        ...(executionResult !== undefined ? { executionResult } : {}),
      };
    });
  }
}

export function assertValidConfirmationUtteranceEvidence(
  slot: VoiceConfirmationSlot,
  evidence: VoiceUtteranceEvidence | null | undefined,
  expectedPurpose: string,
  nowMs = Date.now(),
): void {
  if (
    !Number.isFinite(Date.parse(slot.expiresAt)) ||
    Date.parse(slot.expiresAt) <= nowMs
  ) {
    throw new ApiRequestError(
      409,
      "PROPOSAL_EXPIRED",
      "Confirmation slot or proposal has expired.",
    );
  }
  if (slot.purpose !== expectedPurpose) {
    throw new ApiRequestError(
      403,
      "VOICE_PURPOSE_MISMATCH",
      `Confirmation purpose '${slot.purpose}' cannot authorize '${expectedPurpose}'.`,
    );
  }
  if (slot.state !== "armed" || slot.armedAfterPlaybackSeq === null) {
    throw new ApiRequestError(
      409,
      "CONFIRMATION_NOT_ARMED",
      `Confirmation slot is in '${slot.state}' state, not armed.`,
    );
  }
  if (!evidence || evidence.voiceSessionId !== slot.voiceSessionId) {
    throw new ApiRequestError(
      409,
      "CONFIRMATION_SOURCE_AMBIGUOUS",
      "Valid caller utterance evidence is missing for this session.",
    );
  }
  if (evidence.echoFiltered !== true) {
    throw new ApiRequestError(
      409,
      "CONFIRMATION_SOURCE_AMBIGUOUS",
      "Unfiltered or background/echo audio cannot arm or consume confirmation.",
    );
  }
  if (evidence.startedAfterPlaybackSeq < slot.armedAfterPlaybackSeq) {
    throw new ApiRequestError(
      409,
      "CONFIRMATION_NOT_ARMED",
      "Caller utterance started before authoritative readback completed.",
    );
  }
}

export interface StoredConfirmationProposal {
  readonly voiceSessionId: string;
  readonly proposal: PreparedProposal;
  status:
    | "prepared"
    | "awaiting_confirmation"
    | "consumed"
    | "invalidated"
    | "expired";
  readonly expiresAt: string;
}

export interface VoiceConfirmationSlotStore {
  getSessionLeaseEpoch(voiceSessionId: string): number | null;
  getProposal(
    voiceSessionId: string,
    proposalRef: string,
  ): Promise<StoredConfirmationProposal | null>;
  markProposalStatus(
    voiceSessionId: string,
    proposalRef: string,
    status: StoredConfirmationProposal["status"],
  ): Promise<void>;
  getActiveSlot(voiceSessionId: string): Promise<VoiceConfirmationSlot | null>;
  getSlotByProposal(
    voiceSessionId: string,
    proposalRef: string,
  ): Promise<VoiceConfirmationSlot | null>;
  saveSlot(slot: VoiceConfirmationSlot): Promise<void>;
  getUtteranceEvidence(
    voiceSessionId: string,
    evidenceRef: string,
  ): Promise<VoiceUtteranceEvidence | null>;
  getReceiptByOperation(
    operationRef: string,
  ): Promise<VoiceOperationReceiptView | null>;
  saveReceipt(receipt: VoiceOperationReceiptView): Promise<void>;
  withTransaction?<T>(
    work: (txStore: VoiceConfirmationSlotStore) => Promise<T>,
  ): Promise<T>;
}

export class InMemoryVoiceConfirmationSlotStore implements VoiceConfirmationSlotStore {
  readonly sessionLeases = new Map<string, number>();
  readonly proposals = new Map<string, StoredConfirmationProposal>();
  readonly slotsBySession = new Map<string, VoiceConfirmationSlot>();
  readonly slotsByProposal = new Map<string, VoiceConfirmationSlot>();
  readonly evidences = new Map<string, VoiceUtteranceEvidence>();
  readonly receipts = new Map<string, VoiceOperationReceiptView>();

  seedSession(voiceSessionId: string, leaseEpoch = 1): void {
    this.sessionLeases.set(voiceSessionId, leaseEpoch);
  }

  seedProposal(
    voiceSessionId: string,
    proposal: PreparedProposal,
    expiresAt: string,
  ): void {
    this.proposals.set(`${voiceSessionId}:${proposal.proposalRef}`, {
      voiceSessionId,
      proposal,
      status: "prepared",
      expiresAt,
    });
  }

  seedUtteranceEvidence(evidence: VoiceUtteranceEvidence): void {
    this.evidences.set(
      `${evidence.voiceSessionId}:${evidence.evidenceRef}`,
      evidence,
    );
  }

  getSessionLeaseEpoch(voiceSessionId: string): number | null {
    return this.sessionLeases.get(voiceSessionId) ?? null;
  }

  async getProposal(
    voiceSessionId: string,
    proposalRef: string,
  ): Promise<StoredConfirmationProposal | null> {
    return this.proposals.get(`${voiceSessionId}:${proposalRef}`) ?? null;
  }

  async markProposalStatus(
    voiceSessionId: string,
    proposalRef: string,
    status: StoredConfirmationProposal["status"],
  ): Promise<void> {
    const entry = this.proposals.get(`${voiceSessionId}:${proposalRef}`);
    if (entry) {
      entry.status = status;
    }
  }

  async getActiveSlot(
    voiceSessionId: string,
  ): Promise<VoiceConfirmationSlot | null> {
    const slot = this.slotsBySession.get(voiceSessionId);
    if (!slot) return null;
    if (
      slot.state === "readback_playing" ||
      slot.state === "armed" ||
      slot.state === "prepared"
    ) {
      return { ...slot };
    }
    return null;
  }

  async getSlotByProposal(
    voiceSessionId: string,
    proposalRef: string,
  ): Promise<VoiceConfirmationSlot | null> {
    const slot = this.slotsByProposal.get(`${voiceSessionId}:${proposalRef}`);
    return slot ? { ...slot } : null;
  }

  async saveSlot(slot: VoiceConfirmationSlot): Promise<void> {
    const copy = { ...slot };
    this.slotsBySession.set(slot.voiceSessionId, copy);
    this.slotsByProposal.set(
      `${slot.voiceSessionId}:${slot.proposalRef}`,
      copy,
    );
  }

  async getUtteranceEvidence(
    voiceSessionId: string,
    evidenceRef: string,
  ): Promise<VoiceUtteranceEvidence | null> {
    return this.evidences.get(`${voiceSessionId}:${evidenceRef}`) ?? null;
  }

  async getReceiptByOperation(
    operationRef: string,
  ): Promise<VoiceOperationReceiptView | null> {
    return this.receipts.get(operationRef) ?? null;
  }

  async saveReceipt(receipt: VoiceOperationReceiptView): Promise<void> {
    this.receipts.set(receipt.operationRef, receipt);
  }

  async withTransaction<T>(
    work: (txStore: VoiceConfirmationSlotStore) => Promise<T>,
  ): Promise<T> {
    const proposalsSnapshot = new Map<string, StoredConfirmationProposal>();
    for (const [key, value] of this.proposals.entries()) {
      proposalsSnapshot.set(key, { ...value });
    }
    const slotsBySessionSnapshot = new Map<string, VoiceConfirmationSlot>();
    for (const [key, value] of this.slotsBySession.entries()) {
      slotsBySessionSnapshot.set(key, { ...value });
    }
    const slotsByProposalSnapshot = new Map<string, VoiceConfirmationSlot>();
    for (const [key, value] of this.slotsByProposal.entries()) {
      slotsByProposalSnapshot.set(key, { ...value });
    }
    const receiptsSnapshot = new Map<string, VoiceOperationReceiptView>();
    for (const [key, value] of this.receipts.entries()) {
      receiptsSnapshot.set(key, { ...value });
    }

    try {
      return await work(this);
    } catch (err) {
      this.proposals.clear();
      for (const [key, value] of proposalsSnapshot.entries()) {
        this.proposals.set(key, value);
      }
      this.slotsBySession.clear();
      for (const [key, value] of slotsBySessionSnapshot.entries()) {
        this.slotsBySession.set(key, value);
      }
      this.slotsByProposal.clear();
      for (const [key, value] of slotsByProposalSnapshot.entries()) {
        this.slotsByProposal.set(key, value);
      }
      this.receipts.clear();
      for (const [key, value] of receiptsSnapshot.entries()) {
        this.receipts.set(key, value);
      }
      throw err;
    }
  }
}

export function createVoiceConfirmationPort(options: {
  readonly store: VoiceConfirmationSlotStore;
  readonly statePersistence?: Pick<
    VoiceStatePersistencePort,
    "findOperationByExecutionRef" | "findOperationByActionKey"
  >;
  readonly now?: () => number;
}): VoiceConfirmationPort {
  const nowFn = options.now ?? (() => Date.now());
  const { store, statePersistence } = options;

  const runInStoreTransaction = <T>(
    targetStore: VoiceConfirmationSlotStore,
    work: (txStore: VoiceConfirmationSlotStore) => Promise<T>,
  ): Promise<T> =>
    targetStore.withTransaction
      ? targetStore.withTransaction(work)
      : work(targetStore);

  const findExistingReceipt = async (
    targetStore: VoiceConfirmationSlotStore,
    voiceSessionId: string,
    operationRef: string,
    executionRef?: string,
  ): Promise<VoiceOperationReceiptView | null> => {
    const local = await targetStore.getReceiptByOperation(operationRef);
    if (local) return local;
    if (!statePersistence) return null;

    const byOpRef = await statePersistence.findOperationByExecutionRef(
      voiceSessionId,
      operationRef,
    );
    if (byOpRef && byOpRef.operationRef === operationRef) {
      return byOpRef;
    }

    if (executionRef && executionRef !== operationRef) {
      const byExecRef = await statePersistence.findOperationByExecutionRef(
        voiceSessionId,
        executionRef,
      );
      if (byExecRef && byExecRef.operationRef === operationRef) {
        return byExecRef;
      }
    }

    const byActionKey =
      await statePersistence.findOperationByActionKey(operationRef);
    if (byActionKey && byActionKey.operationRef === operationRef) {
      return byActionKey;
    }

    return null;
  };

  const reconcileConsumedReceipt = async (
    targetStore: VoiceConfirmationSlotStore,
    voiceSessionId: string,
    proposalRef: string,
    slot: VoiceConfirmationSlot,
    receipt: VoiceOperationReceiptView,
  ): Promise<VoiceConfirmationSlot> => {
    const consumedSlot: VoiceConfirmationSlot = {
      ...slot,
      state: "consumed",
    };
    await runInStoreTransaction(targetStore, async (txStore) => {
      await txStore.saveReceipt(receipt);
      await txStore.saveSlot(consumedSlot);
      await txStore.markProposalStatus(voiceSessionId, proposalRef, "consumed");
    });
    return consumedSlot;
  };

  const extractApiErrorMessage = (err: ApiRequestError): string => {
    const response = err.getResponse();
    if (response && typeof response === "object" && "error" in response) {
      const inner = (response as { error?: { message?: unknown } }).error;
      if (typeof inner?.message === "string" && inner.message.trim()) {
        return inner.message;
      }
    }
    return err.message;
  };

  const mapErrorResult = (
    tool: "present_confirmation" | "respond_to_confirmation",
    err: unknown,
    correlationRef: string,
  ): VoiceToolExecutionResult => {
    if (err instanceof ApiRequestError) {
      const parsedCode = voiceToolErrorCodeSchema.safeParse(err.code);
      const code: VoiceToolErrorCode = parsedCode.success
        ? parsedCode.data
        : "CONFIRMATION_NOT_ARMED";
      return {
        tool,
        outcome: "rejected",
        error_code: code,
        error_message: extractApiErrorMessage(err),
        data: {},
        correlation_ref: correlationRef,
      };
    }
    throw err;
  };

  return {
    async presentConfirmation(args, ctx): Promise<VoiceToolExecutionResult> {
      const voiceSessionId = ctx.trusted.voiceSessionId;
      const corr = `conf_${ctx.trusted.executionRef}`;
      const liveLease = store.getSessionLeaseEpoch(voiceSessionId);
      if (liveLease === null || liveLease !== ctx.trusted.leaseEpoch) {
        return {
          tool: "present_confirmation",
          outcome: "rejected",
          error_code: "OWNER_CHANGED",
          error_message: "Session owner or lease epoch changed.",
          data: {},
          correlation_ref: corr,
        };
      }

      const storedProposal = await store.getProposal(
        voiceSessionId,
        args.proposal_ref,
      );
      if (!storedProposal) {
        return {
          tool: "present_confirmation",
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message: "Proposal not found for this voice session.",
          data: {},
          correlation_ref: corr,
        };
      }
      if (
        ctx.conversationMode === "handoff_wait" &&
        storedProposal.proposal.effect !== "schedule_callback"
      ) {
        return {
          tool: "present_confirmation",
          outcome: "rejected",
          error_code: "HANDOFF_WAIT_ACTIVE",
          error_message:
            "Only callback confirmation is permitted while waiting for human handoff.",
          data: {},
          correlation_ref: corr,
        };
      }
      if (
        storedProposal.status === "invalidated" ||
        storedProposal.status === "expired" ||
        storedProposal.status === "consumed" ||
        !Number.isFinite(Date.parse(storedProposal.expiresAt)) ||
        Date.parse(storedProposal.expiresAt) <= nowFn()
      ) {
        if (
          storedProposal.status !== "consumed" &&
          storedProposal.status !== "invalidated" &&
          storedProposal.status !== "expired"
        ) {
          await store.markProposalStatus(
            voiceSessionId,
            args.proposal_ref,
            "expired",
          );
        }
        return {
          tool: "present_confirmation",
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          error_message: "Proposal expired or already finalized.",
          data: {},
          correlation_ref: corr,
        };
      }

      const previousSlot = await store.getActiveSlot(voiceSessionId);
      if (previousSlot && previousSlot.proposalRef !== args.proposal_ref) {
        await store.saveSlot({ ...previousSlot, state: "invalidated" });
      }

      const slot: VoiceConfirmationSlot = {
        slotId: `slot_${randomUUID().slice(0, 12)}`,
        voiceSessionId,
        operationRef: storedProposal.proposal.operationRef,
        proposalRef: storedProposal.proposal.proposalRef,
        proposalVersion: storedProposal.proposal.proposalVersion,
        effect: storedProposal.proposal.effect,
        purpose:
          storedProposal.proposal.confirmationPurpose ||
          storedProposal.proposal.effect,
        readbackPlaybackId: `pb_${randomUUID().slice(0, 12)}`,
        playbackGeneration: ctx.trusted.providerConnectionGeneration,
        leaseEpoch: ctx.trusted.leaseEpoch,
        armedAfterPlaybackSeq: null,
        state: "readback_playing",
        expiresAt: storedProposal.expiresAt,
      };
      await store.saveSlot(slot);
      await store.markProposalStatus(
        voiceSessionId,
        args.proposal_ref,
        "awaiting_confirmation",
      );

      return {
        tool: "present_confirmation",
        outcome: "ok",
        data: {
          slot,
          slot_id: slot.slotId,
          readback_playback_id: slot.readbackPlaybackId,
          authoritative_readback: storedProposal.proposal.authoritativeReadback,
        },
        correlation_ref: corr,
      };
    },

    async markPlaybackCompleted(input): Promise<VoiceConfirmationSlot> {
      const slot = await store.getSlotByProposal(
        input.voiceSessionId,
        input.proposalRef,
      );
      if (
        !slot ||
        slot.state !== "readback_playing" ||
        slot.readbackPlaybackId !== input.readbackPlaybackId ||
        slot.playbackGeneration !== input.playbackGeneration
      ) {
        throw new ApiRequestError(
          409,
          "CONFIRMATION_NOT_ARMED",
          "Readback playback does not match the active readback slot.",
        );
      }
      const armed: VoiceConfirmationSlot = {
        ...slot,
        state: "armed",
        armedAfterPlaybackSeq: input.armedAfterPlaybackSeq,
      };
      await store.saveSlot(armed);
      return armed;
    },

    async respondToConfirmation(
      args,
      ctx: VoiceVerifiedExecutionContext,
      effectHandler: VoiceConfirmationEffectHandler,
    ): Promise<VoiceToolExecutionResult> {
      const voiceSessionId = ctx.trusted.voiceSessionId;
      const corr = `conf_${ctx.trusted.executionRef}`;
      const liveLease = store.getSessionLeaseEpoch(voiceSessionId);
      if (liveLease === null || liveLease !== ctx.trusted.leaseEpoch) {
        return {
          tool: "respond_to_confirmation",
          outcome: "rejected",
          error_code: "OWNER_CHANGED",
          error_message: "Session owner or lease epoch changed.",
          data: {},
          correlation_ref: corr,
        };
      }

      const storedProposal = await store.getProposal(
        voiceSessionId,
        args.proposal_ref,
      );
      if (!storedProposal) {
        return {
          tool: "respond_to_confirmation",
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          error_message: "Proposal not found for this voice session.",
          data: {},
          correlation_ref: corr,
        };
      }

      if (
        ctx.conversationMode === "handoff_wait" &&
        storedProposal.proposal.effect !== "schedule_callback"
      ) {
        return {
          tool: "respond_to_confirmation",
          outcome: "rejected",
          error_code: "HANDOFF_WAIT_ACTIVE",
          error_message:
            "Waiting for human handoff; cancel handoff before executing non-callback effects.",
          data: {},
          correlation_ref: corr,
        };
      }

      const existingSlot = await store.getSlotByProposal(
        voiceSessionId,
        args.proposal_ref,
      );
      if (!existingSlot) {
        return {
          tool: "respond_to_confirmation",
          outcome: "rejected",
          error_code: "CONFIRMATION_NOT_ARMED",
          error_message: "No confirmation slot exists for this proposal.",
          data: {},
          correlation_ref: corr,
        };
      }

      if (args.decision === "confirm") {
        const cachedReceipt = await findExistingReceipt(
          store,
          voiceSessionId,
          existingSlot.operationRef,
          ctx.trusted.executionRef,
        );
        if (cachedReceipt) {
          const settledSlot =
            existingSlot.state === "consumed"
              ? existingSlot
              : await reconcileConsumedReceipt(
                  store,
                  voiceSessionId,
                  args.proposal_ref,
                  existingSlot,
                  cachedReceipt,
                );
          if (existingSlot.state === "consumed") {
            const localReceipt = await store.getReceiptByOperation(
              existingSlot.operationRef,
            );
            if (!localReceipt) {
              await store.saveReceipt(cachedReceipt);
            }
          }
          return {
            tool: "respond_to_confirmation",
            outcome: "ok",
            data: {
              status: "accepted",
              idempotent_replay: true,
              confirmation_id: settledSlot.slotId,
              receipt: cachedReceipt,
            },
            correlation_ref: corr,
          };
        }
        if (existingSlot.state === "consumed") {
          return {
            tool: "respond_to_confirmation",
            outcome: "pending",
            error_code: "OPERATION_PENDING",
            error_message:
              "Confirmation was consumed without a persisted receipt; reconcile operation status via get_operation_status.",
            retryable: true,
            suggested_next_actions: ["get_operation_status"],
            data: {
              status: "unknown",
              recovery_required: true,
              operation_ref: existingSlot.operationRef,
              proposal_ref: existingSlot.proposalRef,
              confirmation_id: existingSlot.slotId,
            },
            correlation_ref: corr,
          };
        }
      }

      const activeSlot = await store.getActiveSlot(voiceSessionId);
      if (!activeSlot || activeSlot.slotId !== existingSlot.slotId) {
        return {
          tool: "respond_to_confirmation",
          outcome: "rejected",
          error_code: "CONFIRMATION_NOT_ARMED",
          error_message:
            "Proposal does not hold the single active confirmation slot.",
          data: {},
          correlation_ref: corr,
        };
      }

      if (args.decision === "unclear") {
        return {
          tool: "respond_to_confirmation",
          outcome: "needs_confirmation",
          data: {
            status: "unclear",
            slot_id: activeSlot.slotId,
            state: activeSlot.state,
          },
          correlation_ref: corr,
        };
      }

      if (args.decision === "reject" || args.decision === "correct") {
        const alreadyAcceptedReceipt = await findExistingReceipt(
          store,
          voiceSessionId,
          activeSlot.operationRef,
          ctx.trusted.executionRef,
        );
        if (alreadyAcceptedReceipt) {
          await reconcileConsumedReceipt(
            store,
            voiceSessionId,
            args.proposal_ref,
            activeSlot,
            alreadyAcceptedReceipt,
          ).catch(() => undefined);
          return {
            tool: "respond_to_confirmation",
            outcome: "rejected",
            error_code: "CONFIRMATION_NOT_ARMED",
            error_message:
              "Operation was already accepted; check its status via get_operation_status rather than rolling back.",
            suggested_next_actions: ["get_operation_status"],
            data: {
              status: "already_accepted",
              receipt: alreadyAcceptedReceipt,
            },
            correlation_ref: corr,
          };
        }
        await runInStoreTransaction(store, async (txStore) => {
          await txStore.saveSlot({ ...activeSlot, state: "invalidated" });
          await txStore.markProposalStatus(
            voiceSessionId,
            args.proposal_ref,
            args.decision === "correct" ? "invalidated" : "prepared",
          );
        });
        return {
          tool: "respond_to_confirmation",
          outcome: "ok",
          data: {
            status: args.decision === "correct" ? "corrected" : "rejected",
            slot_id: activeSlot.slotId,
          },
          correlation_ref: corr,
        };
      }

      const evidenceRef =
        ctx.trusted.confirmationEvidenceRef ??
        ctx.trusted.sourceUtteranceRefs[
          ctx.trusted.sourceUtteranceRefs.length - 1
        ];
      const evidence = evidenceRef
        ? await store.getUtteranceEvidence(voiceSessionId, evidenceRef)
        : null;

      try {
        assertValidConfirmationUtteranceEvidence(
          activeSlot,
          evidence,
          effectHandler.effect,
          nowFn(),
        );
      } catch (err) {
        return mapErrorResult("respond_to_confirmation", err, corr);
      }

      const consumedSlot: VoiceConfirmationSlot = {
        ...activeSlot,
        state: "consumed",
      };
      let receipt: VoiceOperationReceiptView;
      let recoveredAfterError = false;
      try {
        receipt = await runInStoreTransaction(store, async (txStore) => {
          const existingInTx = await findExistingReceipt(
            txStore,
            voiceSessionId,
            activeSlot.operationRef,
            ctx.trusted.executionRef,
          );
          if (existingInTx) {
            await txStore.saveReceipt(existingInTx);
            await txStore.saveSlot(consumedSlot);
            await txStore.markProposalStatus(
              voiceSessionId,
              args.proposal_ref,
              "consumed",
            );
            return existingInTx;
          }

          const executedReceipt = await effectHandler.executeConfirmedEffect({
            voiceSessionId,
            proposal: storedProposal.proposal,
            slot: consumedSlot,
            evidence: evidence!,
            grant: ctx.grant,
          });
          // Persist receipt before marking slot/proposal consumed so neither
          // transactional rollback nor partial non-transactional failures can
          // leave a dead consumed-with-no-receipt state.
          await txStore.saveReceipt(executedReceipt);
          await txStore.saveSlot(consumedSlot);
          await txStore.markProposalStatus(
            voiceSessionId,
            args.proposal_ref,
            "consumed",
          );
          return executedReceipt;
        });
      } catch (err) {
        const recovered = await findExistingReceipt(
          store,
          voiceSessionId,
          activeSlot.operationRef,
          ctx.trusted.executionRef,
        );
        if (recovered) {
          await reconcileConsumedReceipt(
            store,
            voiceSessionId,
            args.proposal_ref,
            activeSlot,
            recovered,
          ).catch(() => undefined);
          receipt = recovered;
          recoveredAfterError = true;
        } else if (err instanceof ApiRequestError) {
          return mapErrorResult("respond_to_confirmation", err, corr);
        } else {
          throw err;
        }
      }

      return {
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: {
          status: "accepted",
          ...(recoveredAfterError ? { recovered: true } : {}),
          confirmation_id: consumedSlot.slotId,
          receipt,
        },
        correlation_ref: corr,
      };
    },
  };
}
