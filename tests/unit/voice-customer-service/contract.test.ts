import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  VOICE_AGENT_TOOL_NAMES,
  VOICE_AGENT_TOOL_REGISTRY,
  VOICE_TOOL_CONTRACT_VERSION,
  buildProviderToolCatalog,
  computeVoiceToolRegistryHash,
  durableApplicationEventSchema,
  preparedProposalSchema,
  voiceAgentToolArgsSchemas,
  voiceAgentToolCallSchema,
  voiceCallbackContactCandidateSchema,
  voiceConfirmationSlotSchema,
  voiceIdentityGrantSchema,
  voiceLanguageCapabilityEvidenceSchema,
  voiceOperationReceiptViewSchema,
  voiceToolExecutionRequestSchema,
  voiceUtteranceEvidenceSchema,
} from "../../../packages/contracts/src/index";

const CONTRACTS_SRC_DIR = path.resolve(
  __dirname,
  "../../../packages/contracts/src",
);

describe("VCS-CONTRACT-001: single 20-tool registry and typed ports", () => {
  it("keeps packages/contracts/src free of node:* built-in imports for browser compatibility", () => {
    const files = readdirSync(CONTRACTS_SRC_DIR).filter((file) =>
      file.endsWith(".ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(path.join(CONTRACTS_SRC_DIR, file), "utf8");
      expect(content).not.toMatch(/from\s+["']node:/);
    }
  });

  it("registers all 20 tools with argSchema parity and deterministic browser-safe registry hash", () => {
    expect(VOICE_AGENT_TOOL_NAMES).toHaveLength(20);
    expect(Object.keys(VOICE_AGENT_TOOL_REGISTRY)).toHaveLength(20);

    for (const name of VOICE_AGENT_TOOL_NAMES) {
      const spec = VOICE_AGENT_TOOL_REGISTRY[name];
      expect(spec.name).toBe(name);
      expect(spec.argSchema).toBe(voiceAgentToolArgsSchemas[name]);
      expect(spec.parametersJsonSchema.additionalProperties).toBe(false);
    }

    const catalog = buildProviderToolCatalog();
    expect(catalog).toHaveLength(20);
    expect(catalog.map((entry) => entry.name)).toEqual([
      ...VOICE_AGENT_TOOL_NAMES,
    ]);

    const hashA = computeVoiceToolRegistryHash();
    const hashB = computeVoiceToolRegistryHash();
    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);

    const sortValue = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(sortValue);
      if (value !== null && typeof value === "object") {
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(value as Record<string, unknown>).sort()) {
          sorted[k] = sortValue((value as Record<string, unknown>)[k]);
        }
        return sorted;
      }
      return value;
    };
    const expectedNodeSha = createHash("sha256")
      .update(
        JSON.stringify(
          sortValue({
            version: VOICE_TOOL_CONTRACT_VERSION,
            catalog,
          }),
        ),
      )
      .digest("hex");
    expect(hashA).toBe(expectedNodeSha);
  });

  it("rejects model-supplied authority, identity, coordinate, or confirmation-bypass fields", () => {
    expect(
      voiceAgentToolCallSchema.safeParse({
        name: "begin_identity_verification",
        args: {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: "0912345678" },
          verified: true,
        },
      }).success,
    ).toBe(false);

    expect(
      voiceAgentToolCallSchema.safeParse({
        name: "respond_to_confirmation",
        args: {
          proposal_ref: "prop-1",
          decision: "confirm",
          confirmed: true,
        },
      }).success,
    ).toBe(false);

    expect(
      voiceAgentToolCallSchema.safeParse({
        name: "resolve_location",
        args: {
          mode: "search",
          field: "pickup",
          description: "某便當店旁邊",
          clues: {
            locality: "示例市",
            road_names: ["XX路", "YY路"],
            landmark: "便當店",
            relation: "beside",
            lat: 25.0,
          },
        },
      }).success,
    ).toBe(false);

    expect(
      voiceAgentToolCallSchema.safeParse({
        name: "search_service_knowledge",
        args: {
          query: "輪椅可以預約嗎",
          tenantId: "tenant-other",
        },
      }).success,
    ).toBe(false);
  });

  it("validates geo typed clue updates and rejects empty refine calls", () => {
    expect(
      voiceAgentToolCallSchema.safeParse({
        name: "resolve_location",
        args: {
          mode: "refine",
          field: "pickup",
          location_task_ref: "loc-1",
          expected_resolution_version: 2,
          description: "改到後門巷口",
          clue_updates: [],
        },
      }).success,
    ).toBe(false);

    expect(
      voiceAgentToolCallSchema.safeParse({
        name: "resolve_location",
        args: {
          mode: "refine",
          field: "pickup",
          location_task_ref: "loc-1",
          expected_resolution_version: 2,
          description: "改到後門巷口",
          clue_updates: [
            { op: "set", field: "entrance_description", value: "後門巷口" },
          ],
          reject_candidate_refs: ["cand-front"],
        },
      }).success,
    ).toBe(true);
  });

  it("validates frozen inter-module contracts (trusted context, grants, slots, evidence, receipts, proposals, events)", () => {
    expect(
      voiceToolExecutionRequestSchema.safeParse({
        toolCall: {
          name: "prepare_booking",
          args: {
            task_ref: "task-1",
            pickup_location_ref: "loc-p1",
            dropoff_location_ref: "loc-d1",
            timing: {
              mode: "scheduled",
              pickup_at: "2026-12-08T09:00:00+08:00",
              time_zone: "Asia/Taipei",
            },
            passenger_count: 1,
            luggage_count: 1,
            luggage_size: "standard",
            required_capabilities: ["wheelchair"],
          },
        },
        trustedContext: {
          voiceSessionId: "sess-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 3,
          principalGrantRef: "grant-1",
          controlOwner: "ai",
          leaseEpoch: 1,
          sessionVersion: 4,
          providerConnectionGeneration: 1,
          providerResponseId: "resp-1",
          providerCallId: "call-1",
          executionRef: "exec-1",
          sourceUtteranceRefs: ["utt-1"],
          inputEpoch: 2,
          lastProcessedInputSequence: 5,
        },
      }).success,
    ).toBe(true);

    expect(
      voiceIdentityGrantSchema.safeParse({
        grantRef: "grant-1",
        voiceSessionId: "sess-1",
        principalId: "pax-1",
        actorKind: "passenger",
        allowedScopes: ["booking_access", "case_access"],
        boundBookingRefs: ["ord-1"],
        verifiedMethod: "sms_otp",
        issuedAt: "2026-12-08T00:55:00Z",
        expiresAt: "2026-12-08T01:25:00Z",
        revokedAt: null,
      }).success,
    ).toBe(true);

    expect(
      voiceCallbackContactCandidateSchema.safeParse({
        contactRef: "contact-ani-1",
        source: "caller_ani",
        maskedPhone: "0912***678",
        callbackOnly: true,
        identityVerified: false,
        expiresAt: "2026-12-08T01:30:00Z",
      }).success,
    ).toBe(true);

    expect(
      voiceConfirmationSlotSchema.safeParse({
        slotId: "slot-1",
        voiceSessionId: "sess-1",
        operationRef: "op-1",
        proposalRef: "prop-1",
        proposalVersion: 1,
        effect: "create_booking",
        purpose: "order_execution",
        readbackPlaybackId: "pb-1",
        playbackGeneration: 2,
        leaseEpoch: 1,
        armedAfterPlaybackSeq: 12,
        state: "armed",
        expiresAt: "2026-12-08T01:05:00Z",
      }).success,
    ).toBe(true);

    expect(
      voiceUtteranceEvidenceSchema.safeParse({
        evidenceRef: "ev-1",
        voiceSessionId: "sess-1",
        callerLegId: "leg-1",
        inputItemId: "item-1",
        inputSequence: 6,
        startedAfterPlaybackSeq: 12,
        echoFiltered: true,
        capturedAt: "2026-12-08T01:00:05Z",
      }).success,
    ).toBe(true);

    expect(
      voiceOperationReceiptViewSchema.safeParse({
        operationRef: "op-1",
        taskRef: "task-1",
        actionKey: "act-1",
        effect: "create_booking",
        state: "succeeded",
        receiptVersion: 1,
        resourceType: "booking",
        resourceRef: "ord-1",
        updatedAt: "2026-12-08T01:00:15Z",
      }).success,
    ).toBe(true);

    expect(
      voiceLanguageCapabilityEvidenceSchema.safeParse({
        provider: "openai_realtime",
        profileId: "tw-mandarin-nan-v1",
        taiwaneseUnderstandingVerified: false,
        mixedLanguageUnderstandingVerified: false,
        taiwaneseSpeechOutputVerified: false,
        mandarinSpeechOutputVerified: true,
        evidenceVersion: "2026-12-08.1",
      }).success,
    ).toBe(true);

    expect(
      preparedProposalSchema.safeParse({
        proposalRef: "prop-1",
        proposalVersion: 1,
        taskRef: "task-1",
        operationRef: "op-1",
        effect: "create_booking",
        resourceRefs: ["loc-p1", "loc-d1"],
        payloadHash: "a".repeat(64),
        resourceVersions: { pickup: "v1" },
        policyVersion: "pol-1",
        locationEvidenceRefs: ["loc-p1"],
        authoritativeReadback: "從示例路口到車站，預計費用 250 元，可以嗎？",
        readbackVersion: "rb-1",
        confirmationPurpose: "order_execution",
        expiresAt: "2026-12-08T01:05:00Z",
      }).success,
    ).toBe(true);

    expect(
      durableApplicationEventSchema.safeParse({
        event_ref: "evt-1",
        event_sequence: 1,
        session_ref: "sess-1",
        task_ref: "task-1",
        operation_ref: "op-1",
        occurred_at: "2026-12-08T01:00:20Z",
        event_type: "operation.succeeded",
        public_projection: { bookingRef: "ord-1" },
      }).success,
    ).toBe(true);
  });
});
