import { z } from "zod";
import { voiceDatetimeUtcRegex } from "./voice-datetime";
import {
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
  voiceAgentToolCallSchema,
  voiceSessionConversationModeSchema,
  voiceToolExecutionResultSchema,
  type VoiceAgentToolCall,
  type VoiceSessionConversationMode,
} from "./voice-agent-tools";

const text = z.string().min(1).max(500);
export const voiceDialogueSlotFieldSchema = z.enum([
  "pickup",
  "dropoff",
  "bookerContact",
  "passengerContact",
  "time",
  "passengerCount",
  // Structured requirement candidates: integer text, standard/oversized, and
  // a JSON array of wheelchair/child_seat respectively. Domain validation is
  // authoritative; the separate notes field never supplies these constraints.
  "luggageCount",
  "luggageSize",
  "requiredCapabilities",
  "notes",
]);
export type VoiceDialogueSlotField = z.infer<
  typeof voiceDialogueSlotFieldSchema
>;

/**
 * Retained only as a descriptive metadata enum on legacy snapshot / fixture
 * payloads. Runtime routing and tool selection NEVER branch on `intent`.
 */
export const voiceIntentSchema = z.enum([
  "book",
  "status",
  "human",
  "complaint",
  "lost_property",
  "emergency",
  "cancel",
  "amend",
  "reservation",
  "unknown",
]);

/**
 * Single canonical tool proposal schema (19 tools from `./voice-agent-tools`).
 * No second 5-tool or 6-tool schema exists.
 */
export const voiceToolProposalSchema = voiceAgentToolCallSchema;
export type VoiceToolProposal = VoiceAgentToolCall;

/**
 * Baseline spoken/dialogue instructions for the single continuous native LLM
 * (SD-DP-20261207-001, Doc 3 §10). Allows explaining authorized tool-backed
 * facts (fares, ETA, history, case/refund state) while forbidding fabricated
 * promises or unverified claims.
 */
export const VOICE_SPOKEN_REPLY_RULES: readonly string[] =
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS;

export const voiceDialogueOutputSchema = z
  .object({
    intent: voiceIntentSchema.optional(),
    text: z.string().max(1000),
    slots: z
      .array(
        z
          .object({
            field: voiceDialogueSlotFieldSchema,
            rawText: text,
            candidate: text,
            sourceSegmentIds: z.array(text).min(1).max(20),
            providerConfidence: z.number().min(0).max(1).nullable(),
          })
          .strict(),
      )
      .max(12),
    tools: z.array(voiceAgentToolCallSchema).max(6),
    usage: z
      .object({
        inputTokens: z.number().int().nonnegative().nullable(),
        outputTokens: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    terminal: z.enum(["turn_complete", "tool_required", "handoff"]),
  })
  .strict();
export type VoiceDialogueOutput = z.infer<typeof voiceDialogueOutputSchema>;

const label = z.string().min(1).max(500);
const pbxOrSpeechSourceEventId = z
  .string()
  .regex(/^(?:asterisk-dtmf:[a-f0-9]{64}|voice-speech:[A-Za-z0-9_:-]{8,128})$/);

export const voicePbxRecordedDisclosureSchema = z
  .object({
    captureId: z.string().uuid(),
    carrierLegId: z.string().uuid(),
    carrierChannelId: label,
    asteriskId: label,
    markerId: z.string().uuid(),
    consentSourceEventId: pbxOrSpeechSourceEventId,
    audioSha256: z.string().regex(/^[a-f0-9]{64}$/),
    disclosureTextVersion: label,
    mediaEpoch: z.number().int().nonnegative(),
    controlSequence: z.number().int().nonnegative().max(2_147_483_646),
    sessionVersion: z.number().int().nonnegative().max(2_147_483_646),
    captureStartedAt: z.string().regex(voiceDatetimeUtcRegex),
    playbackCompletedAt: z.string().regex(voiceDatetimeUtcRegex),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive().max(900_000),
  })
  .strict();

export type VoicePbxRecordedDisclosure = z.infer<
  typeof voicePbxRecordedDisclosureSchema
>;

export const voicePbxBookingReadbackEvidenceSchema = z
  .object({
    confirmationId: z.string().uuid(),
    readbackPlaybackId: z.string().uuid(),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
    readbackScriptHash: z.string().regex(/^[a-f0-9]{64}$/),
    audioSha256: z.string().regex(/^[a-f0-9]{64}$/),
    mediaEpoch: z.number().int().nonnegative(),
    controlSequence: z.number().int().nonnegative().max(2_147_483_645),
    sessionVersion: z.number().int().nonnegative().max(2_147_483_645),
    inputEpoch: z.number().int().nonnegative(),
    captureId: z.string().uuid(),
    carrierLegId: z.string().uuid(),
    carrierChannelId: label,
    asteriskId: label,
    markerId: z.string().uuid(),
    captureStartedAt: z.string().regex(voiceDatetimeUtcRegex),
    playbackCompletedAt: z.string().regex(voiceDatetimeUtcRegex),
    readbackStartMs: z.number().int().nonnegative(),
    readbackEndMs: z.number().int().positive(),
    recordedThroughMs: z.number().int().positive().max(900_000),
    answer: z
      .object({
        kind: z.enum(["speech", "dtmf"]).optional(),
        sourceEventId: pbxOrSpeechSourceEventId,
        occurredAt: z.string().regex(voiceDatetimeUtcRegex),
        durationMs: z.number().int().positive(),
        digit: z.literal("1").optional(),
        utteranceRef: label.optional(),
      })
      .strict()
      .refine(
        (ans) =>
          (ans.kind === "speech" && Boolean(ans.utteranceRef)) ||
          ans.digit === "1",
        {
          message:
            "Readback answer requires either verified natural speech utteranceRef or optional DTMF digit '1'.",
        },
      ),
  })
  .strict();

export type VoicePbxBookingReadbackEvidence = z.infer<
  typeof voicePbxBookingReadbackEvidenceSchema
>;

export const voiceServiceKnowledgeResultSchema = z
  .object({
    status: z.enum(["grounded", "no_answer", "conflict", "out_of_scope"]),
    evidence: z
      .array(
        z
          .object({
            documentId: label,
            version: z.number().int().nonnegative(),
            sourceHash: label,
            effectiveFrom: z.string().regex(voiceDatetimeUtcRegex),
            effectiveTo: z.string().regex(voiceDatetimeUtcRegex).nullable(),
            facts: z.array(z.string().min(1).max(2000)).min(1).max(5),
          })
          .strict(),
      )
      .max(5),
    reason: z.string().min(1).max(200).optional(),
    correlationId: z.string().min(1).max(200),
  })
  .strict();

export const voiceToolResultSchemas = {
  search_service_knowledge: voiceServiceKnowledgeResultSchema,
  tool_execution: voiceToolExecutionResultSchema,
};

export const voiceDialogueSnapshotSlotEvidenceSchema = z
  .object({
    rawText: z.string().max(2000),
    normalizedValue: z.string().max(2000).nullable(),
    candidate: z.string().max(2000),
    sourceTurnIds: z.array(z.string().max(200)).max(50),
    sourceSegmentIds: z.array(z.string().max(200)).max(50),
    providerConfidence: z.number().min(0).max(1).nullable(),
    validationState: z.enum(["unvalidated", "validated"]),
    confirmedByCustomerAt: z.string().regex(voiceDatetimeUtcRegex).nullable(),
  })
  .strict();
export type VoiceDialogueSnapshotSlotEvidence = z.infer<
  typeof voiceDialogueSnapshotSlotEvidenceSchema
>;

export const voiceDialogueSnapshotAddressCandidateSchema = z
  .object({
    placeId: z.string().max(200),
    label: z.string().max(500),
    region: z.string().max(200),
    entranceId: z.string().max(200).optional(),
  })
  .strict();

export const voiceDialogueTaskSnapshotSchema = z
  .object({
    taskRef: z.string().min(1).max(160),
    kind: z.enum([
      "booking",
      "booking_change",
      "booking_cancel",
      "customer_case",
      "refund",
      "callback",
      "inquiry",
    ]),
    status: z.enum([
      "collecting",
      "prepared",
      "awaiting_confirmation",
      "accepted",
      "pending",
      "succeeded",
      "failed",
      "abandoned",
    ]),
    activeProposalRef: z.string().max(160).nullable().optional(),
    operationRef: z.string().max(160).nullable().optional(),
    resourceRefs: z.array(z.string().max(160)).max(20).optional(),
    missingFields: z.array(z.string().max(80)).max(20).optional(),
    summary: z.string().max(1000).optional(),
  })
  .strict();

export const voiceLanguageProfileSnapshotSchema = z
  .object({
    inputObservations: z
      .array(
        z
          .object({
            utteranceRef: z.string().max(160),
            observedTags: z.array(z.string().max(32)).max(8),
            unclear: z.boolean().optional(),
          })
          .strict(),
      )
      .max(50),
    replyPreference: z.string().max(32).nullable(),
    verifiedReplyCapabilities: z.array(z.string().max(32)).max(16),
  })
  .strict();

export const voiceDialogueSnapshotContentSchema = z
  .object({
    draftVersion: z.number().int().nonnegative(),
    confirmationId: z.string().max(200).nullable(),
    slots: z.record(z.string(), voiceDialogueSnapshotSlotEvidenceSchema),
    slotHistory: z
      .array(
        z
          .object({
            field: voiceDialogueSlotFieldSchema,
            evidence: voiceDialogueSnapshotSlotEvidenceSchema,
          })
          .strict(),
      )
      .max(200),
    addressRepairs: z
      .object({
        pickup: z.number().int().nonnegative(),
        dropoff: z.number().int().nonnegative(),
      })
      .strict(),
    addressHistory: z
      .array(
        z
          .object({
            field: z.enum(["pickup", "dropoff"]),
            rawText: z.string().max(2000),
            candidates: z
              .array(voiceDialogueSnapshotAddressCandidateSchema)
              .max(5),
          })
          .strict(),
      )
      .max(100),
    handoff: z
      .object({ reason: z.string().max(200), intent: z.string().max(100) })
      .strict()
      .nullable(),
    unclearTurns: z.number().int().nonnegative().optional(),
    // Multi-task & continuous LLM state (VOICE-LLM-REDESIGN-20261207)
    conversationMode: voiceSessionConversationModeSchema.optional(),
    activeTaskRef: z.string().max(160).nullable().optional(),
    tasks: z.array(voiceDialogueTaskSnapshotSchema).max(32).optional(),
    locationTaskRefs: z.array(z.string().max(160)).max(64).optional(),
    activeConfirmationSlot: z
      .object({
        proposalRef: z.string().max(160),
        proposalVersion: z.number().int().positive(),
        effect: z.string().max(60),
        purpose: z.string().max(60),
        armed: z.boolean(),
      })
      .strict()
      .nullable()
      .optional(),
    languageProfile: voiceLanguageProfileSnapshotSchema.optional(),
  })
  .strict();
export type VoiceDialogueSnapshotContent = z.infer<
  typeof voiceDialogueSnapshotContentSchema
>;

/**
 * Pure read-time normalizer for historical snapshot rows stored prior to
 * VOICE-LLM-REDESIGN-20261207. Never acts as a second execution engine.
 */
export function normalizeVoiceDialogueSnapshotContent(
  raw: VoiceDialogueSnapshotContent,
  fallbackMode: VoiceSessionConversationMode = "active",
): VoiceDialogueSnapshotContent & {
  conversationMode: VoiceSessionConversationMode;
  tasks: NonNullable<VoiceDialogueSnapshotContent["tasks"]>;
} {
  return {
    ...raw,
    conversationMode:
      raw.conversationMode ?? (raw.handoff ? "handoff_wait" : fallbackMode),
    tasks: raw.tasks ?? [],
  };
}

/** Shared first-party recording continuation metadata. Byte provenance is
 * established by SealedRecorder/object-store readback, never this DTO alone. */
export const voiceRecordingScopeSchema = z
  .object({ brandId: text, callId: text, recordingId: text, legId: text })
  .strict();
export const voiceRecordingManifestRefSchema = z
  .object({
    objectKey: label,
    objectVersion: label,
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
    byteLength: z.number().int().positive(),
    durableAt: z.string().regex(voiceDatetimeUtcRegex),
  })
  .strict();
export const voiceRecordingSegmentSchema = voiceRecordingScopeSchema
  .extend({
    channel: z.enum(["inbound", "outbound"]),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    utcStart: z.string().regex(voiceDatetimeUtcRegex),
    utcEnd: z.string().regex(voiceDatetimeUtcRegex),
    ...voiceRecordingManifestRefSchema.shape,
  })
  .strict();
export const voiceRecordingClosureSchema = z
  .object({
    closedEventId: label,
    endedAt: z.string().regex(voiceDatetimeUtcRegex),
    endMs: z.number().int().positive(),
    checkpointRefs: z.array(voiceRecordingManifestRefSchema),
  })
  .strict();
export const voiceRecordingFinalizationSchema = z
  .object({
    scope: voiceRecordingScopeSchema,
    recordingId: label,
    manifestRef: voiceRecordingManifestRefSchema,
    coverage: z
      .object({
        startMs: z.literal(0),
        endMs: z.number().int().positive(),
        channels: z.tuple([z.literal("inbound"), z.literal("outbound")]),
        closedEventId: label,
        endedAt: z.string().regex(voiceDatetimeUtcRegex),
      })
      .strict(),
    verifiedAt: z.string().regex(voiceDatetimeUtcRegex),
  })
  .strict();
export const voiceRecordingAdmissionSchema = z
  .object({
    admissionId: label,
    principalId: label,
    epoch: z.number().int().nonnegative(),
  })
  .strict();
export type VoiceRecordingAdmission = z.infer<
  typeof voiceRecordingAdmissionSchema
>;
export const voiceRecordingContinuationEventSchema = z.discriminatedUnion(
  "kind",
  [
    z
      .object({
        kind: z.literal("admission"),
        eventKey: label,
        scope: voiceRecordingScopeSchema,
        payload: voiceRecordingAdmissionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("attachment"),
        eventKey: label,
        scope: voiceRecordingScopeSchema,
        payload: voiceRecordingAdmissionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("segment"),
        eventKey: label,
        scope: voiceRecordingScopeSchema,
        payload: voiceRecordingSegmentSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("checkpoint"),
        eventKey: label,
        scope: voiceRecordingScopeSchema,
        payload: voiceRecordingManifestRefSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("closure"),
        eventKey: label,
        scope: voiceRecordingScopeSchema,
        payload: voiceRecordingClosureSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("finalized"),
        eventKey: label,
        scope: voiceRecordingScopeSchema,
        payload: voiceRecordingFinalizationSchema,
        authority: voiceRecordingAdmissionSchema.optional(),
      })
      .strict(),
  ],
);
export type VoiceRecordingContinuationEvent = z.infer<
  typeof voiceRecordingContinuationEventSchema
>;
export type VoiceRecordingFinalization = z.infer<
  typeof voiceRecordingFinalizationSchema
>;

/** Parsed contact proposals carry data only; they never infer consent from ASR.
 * The original asserted caller identity is obtained from durable CRM admission. */
export const voiceDialogueContactCandidateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    phone: z
      .string()
      .trim()
      .regex(/^\+?\d{8,15}$/),
  })
  .strict();
