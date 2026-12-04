import { z } from "zod";
import { voiceDatetimeUtcRegex } from "./voice-datetime";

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
export const voiceToolProposalSchema = z.discriminatedUnion("name", [
  z
    .object({
      name: z.literal("resolve_location"),
      args: z
        .object({
          query: text,
          field: z.enum(["pickup", "dropoff"]).optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("check_booking_eligibility"),
      args: z.object({}).strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("prepare_booking_readback"),
      args: z.object({}).strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("get_bound_booking_status"),
      args: z.object({}).strict(),
    })
    .strict(),
  /**
   * UV-RAG-002: read-only passenger service-policy lookup. `args` carries
   * only `query` -- `.strict()` rejects any model-supplied tenantId/lineId/
   * orderId or other scope/identity field outright; the trusted scope is
   * always derived server-side from the already-verified call session
   * (see `VoiceDomainToolPorts`'s own doc), never from tool arguments.
   */
  z
    .object({
      name: z.literal("search_service_knowledge"),
      args: z.object({ query: text }).strict(),
    })
    .strict(),
  z
    .object({
      name: z.literal("request_handoff"),
      args: z
        .object({
          reason: z.enum([
            "customer_requested",
            "location_unresolved",
            "service_unsupported",
            "urgent_safety",
            "provider_unavailable",
            // CALLCENTER-AI-ASSIST-20261111: two consecutive turns the AI
            // could not understand hand the caller to a human.
            "speech_not_understood",
          ]),
        })
        .strict(),
    })
    .strict(),
]);
// Mutations are deliberately absent: only the trusted confirmation coordinator
// may submit them with durable proof, versions and an idempotent action key.
/**
 * CALLCENTER-AI-ASSIST-20261111 (owner decision 2026-11-11): the dialogue
 * model's `text` is spoken to the caller in ordinary conversation turns, so
 * every voice model (text LLM or speech-to-speech) gets the same rules.
 * The media worker still checks each reply before speaking it and keeps
 * the verified read-back script for booking confirmation.
 */
export const VOICE_SPOKEN_REPLY_RULES: readonly string[] = [
  "`text` is spoken to the caller as your next turn. Write it in natural Taiwan Mandarin (繁體中文), polite and patient: many callers are elderly.",
  "Keep it short: one or two sentences, under 60 characters, and ask only one thing at a time.",
  "Use context.collected and context.missing to ask for the next missing detail; do not ask again for something already collected unless the caller corrects it.",
  "Never state a fare or price, a driver arrival time, that a booking is made, confirmed or dispatched, a refund, a discount or any promise; the system says those itself.",
  "Never say an address, phone number or number the caller did not say in this call. Do not mention stored or previous trips.",
  "When you propose tools, `text` may be a brief acknowledgement such as 「好的，我幫您查一下。」.",
  "If you did not understand, apologise briefly and ask the caller to repeat or rephrase.",
];

export const voiceDialogueOutputSchema = z
  .object({
    intent: voiceIntentSchema,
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
      .max(7),
    tools: z.array(voiceToolProposalSchema).max(3),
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
export type VoiceToolProposal = z.infer<typeof voiceToolProposalSchema>;

const label = z.string().min(1).max(500);
export const voicePbxRecordedDisclosureSchema = z
  .object({
    captureId: z.string().uuid(),
    carrierLegId: z.string().uuid(),
    carrierChannelId: label,
    asteriskId: label,
    markerId: z.string().uuid(),
    consentSourceEventId: z.string().regex(/^asterisk-dtmf:[a-f0-9]{64}$/),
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
        sourceEventId: z.string().regex(/^asterisk-dtmf:[a-f0-9]{64}$/),
        occurredAt: z.string().regex(voiceDatetimeUtcRegex),
        durationMs: z.number().int().positive(),
        digit: z.literal("1"),
      })
      .strict(),
  })
  .strict();

export type VoicePbxBookingReadbackEvidence = z.infer<
  typeof voicePbxBookingReadbackEvidenceSchema
>;

export const voiceToolResultSchemas = {
  resolve_location: z
    .object({
      candidates: z
        .array(
          z
            .object({
              placeId: label,
              label,
              region: label,
              entranceId: label.optional(),
            })
            .strict(),
        )
        .max(3),
    })
    .strict(),
  check_booking_eligibility: z
    .object({
      status: z.enum(["serviceable", "manual_review", "not_serviceable"]),
      reason: label,
    })
    .strict(),
  prepare_booking_readback: z
    .object({
      script: z.string().min(1).max(4000),
      confirmation: z
        .object({
          confirmationId: label,
          readbackPlaybackId: label,
          snapshotHash: label,
          script: z.string().min(1).max(4000),
          readbackScriptHash: label,
          templateVersion: z.literal("zh-TW-booking-v1"),
          expectedDigit: z.literal("1"),
          expiresAt: z.string().regex(voiceDatetimeUtcRegex),
          sessionVersion: z.number().int().nonnegative().optional(),
          mediaEpoch: z.number().int().nonnegative().optional(),
          controlSequence: z.number().int().nonnegative().optional(),
          preparedAt: z.string().regex(voiceDatetimeUtcRegex).optional(),
        })
        .strict()
        .optional(),
      playbackTaskId: label,
      draftVersion: z.number().int().nonnegative(),
    })
    .strict(),
  get_bound_booking_status: z
    .object({ orderId: label, status: label })
    .strict()
    .nullable(),
  /**
   * SD docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md §5
   * ("新設計示意"). `evidence` never carries a source URI, approver identity
   * or internal management field -- only the bounded id/version/hash/
   * effective-date/fact tuple a passenger-facing answer may cite.
   * `correlationId` lets the audit trail (query/source versions/decision)
   * be matched back to this exact response without exposing anything new.
   */
  search_service_knowledge: z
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
    .strict(),
  request_handoff: z
    .object({
      status: z.enum(["queued", "connected", "unavailable"]),
      handoffId: label.nullable(),
    })
    .strict(),
};

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4: the versioned, encrypted
 * dialogue-snapshot content shape persisted by
 * `apps/api/src/modules/voice-booking/voice-session.service.ts`'s
 * `persistDialogueSnapshot` (behind `infra/migrations/
 * V0106__voice_dialogue_snapshot.sql`'s `voice.dialogue_snapshot`, see that
 * migration's own doc) and produced/consumed by
 * `apps/voice-media-worker/src/dialogue/dialogue-state.ts`'s
 * `VoiceDialogueState.toSnapshotContent`/`restoreFromSnapshotContent`.
 * Mirrors `VoiceDialogueState`'s own serializable fields field-for-field so
 * the API can actually validate submitted content against a real schema
 * (not accept arbitrary `jsonb`) without this worker and apps/api silently
 * drifting apart on shape.
 */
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
              .max(3),
          })
          .strict(),
      )
      .max(100),
    handoff: z
      .object({ reason: z.string().max(200), intent: z.string().max(100) })
      .strict()
      .nullable(),
    /** Consecutive turns with nothing understood (absent in older rows). */
    unclearTurns: z.number().int().nonnegative().optional(),
  })
  .strict();
export type VoiceDialogueSnapshotContent = z.infer<
  typeof voiceDialogueSnapshotContentSchema
>;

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
