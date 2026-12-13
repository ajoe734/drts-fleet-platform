import {
  computeVoiceToolRegistryHash,
  VOICE_TOOL_CONTRACT_VERSION,
  voiceAgentToolArgsSchemas,
  type GeocodeCandidate,
  type PreparedProposal,
  type VoiceOperationReceiptView,
} from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import inputs from "../../fixtures/voice-no-pbx-acceptance/scenario-inputs.json";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import {
  VoiceLocationService,
  createVoiceConversationalGeoPort,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import {
  InMemoryVoiceConfirmationSlotStore,
  createVoiceConfirmationPort,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";

// Extend confirm.test.ts / geo.test.ts with combined adversarial scenarios.
// Production ports/services/stores are real; only the remote geo boundary and
// terminal effect handler are doubles. No DB, native provider, or phone evidence.
const epoch = Date.parse("2026-12-11T12:00:00.000Z");
const c07 = inputs.cases.find((c) => c.case_id === "VA-C07")!;
const g08 = inputs.cases.find((c) => c.case_id === "VA-G08")!;
const g11 = inputs.cases.find((c) => c.case_id === "VA-G11")!;

function record(caseId: string, probe: string, observations: unknown) {
  const directory = process.env.VOICE_NO_PBX_EVIDENCE_DIR;
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, `${caseId}-${probe}.json`),
    JSON.stringify(observations, null, 2) + "\n",
  );
}

record("contract", "metadata", {
  registryHash: computeVoiceToolRegistryHash(),
  toolContractVersion: VOICE_TOOL_CONTRACT_VERSION,
});

function context(
  voiceSessionId = "fixture-session-a",
): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId,
      resourceScopeId: "fixture-scope",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "fixture-response",
      providerCallId: "fixture-call",
      executionRef: "fixture-execution",
      sourceUtteranceRefs: ["fixture-utterance"],
      confirmationEvidenceRef: "fixture-utterance",
      inputEpoch: 1,
      lastProcessedInputSequence: 10,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: "fixture-last-focus-must-not-be-reused",
  };
}

function geoHarness() {
  let candidates = structuredClone(inputs.geo_candidates) as GeocodeCandidate[];
  let conflictPlaceId: string | undefined;
  const search = vi.fn(async () => ({ degraded: false, candidates }));
  const resolve = vi.fn(
    async (request: Parameters<GeoService["resolve"]>[0]) => {
      // Identity lookup, no index fallback. Reordered data still exercises the
      // real service's stable-ID request and its conflict/expiry checks.
      const match = candidates.find((c) =>
        request.placeId
          ? c.placeId === request.placeId
          : c.providerCandidateId === request.candidateId,
      );
      if (!match) throw new Error("fixture_identity_not_found");
      return {
        provider: match.provider,
        resolvedAt: new Date().toISOString(),
        address: {
          address: match.address,
          normalizedAddress: match.address,
          ...match.location!,
          placeId: conflictPlaceId ?? match.placeId,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      };
    },
  );
  const geo = {
    health: () => ({ status: "healthy", failClosed: false, mode: "external" }),
    search,
    resolve,
  } as unknown as GeoService;
  const store = new InMemoryVoiceLocationRevisionRepository();
  const port = createVoiceConversationalGeoPort({
    locationService: new VoiceLocationService(geo),
    store,
  });
  return {
    port,
    store,
    search,
    resolve,
    reorder: () => {
      candidates = g08.reordered_place_ids!.map(
        (id) =>
          candidates.find(
            (c) =>
              c.candidateId ===
              inputs.geo_candidates.find((original) => original.placeId === id)!
                .candidateId,
          )!,
      );
    },
    conflict: () => {
      conflictPlaceId = g08.identity_conflict_place_id!;
    },
    removeIdentity: () => {
      candidates = candidates.map((c) => ({
        ...c,
        placeId: null,
        providerCandidateId: null,
      }));
    },
  };
}

function selection(data: Record<string, unknown>, index = 0) {
  const candidates = data.candidates as Array<{ candidate_ref: string }>;
  return {
    mode: "select" as const,
    field: "pickup" as const,
    location_task_ref: String(data.location_task_ref),
    expected_resolution_version: Number(data.resolution_version),
    candidate_ref: candidates[index]!.candidate_ref,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("no PBX scenario additions — D1 contract only", () => {
  it("VA-C07 rejects each forged field at the real gateway and preserves another session's armed slot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch);
    const store = new InMemoryVoiceConfirmationSlotStore();
    const [sessionA, sessionB] = c07.session_refs!;
    const proposal: PreparedProposal = {
      proposalRef: c07.proposal_ref!,
      proposalVersion: 1,
      taskRef: "fixture-task-b",
      operationRef: "fixture-operation-b",
      effect: "create_booking",
      resourceRefs: [],
      payloadHash: "sha256_0123456789abcdef0123",
      resourceVersions: {},
      policyVersion: "fixture-v1",
      locationEvidenceRefs: [],
      authoritativeReadback: "確認合成測試預約",
      readbackVersion: "fixture-v1",
      confirmationPurpose: "create_booking",
      expiresAt: new Date(epoch + 600000).toISOString(),
    };
    for (const session of [sessionA!, sessionB!]) store.seedSession(session);
    store.seedProposal(sessionB!, proposal, proposal.expiresAt);
    store.seedUtteranceEvidence({
      evidenceRef: "fixture-utterance",
      voiceSessionId: sessionB!,
      callerLegId: "fixture-leg",
      inputItemId: "fixture-item",
      inputSequence: 10,
      startedAfterPlaybackSeq: 5,
      echoFiltered: true,
      capturedAt: new Date(epoch).toISOString(),
    });
    const port = createVoiceConfirmationPort({ store, now: () => Date.now() });
    const presented = await port.presentConfirmation(
      { proposal_ref: proposal.proposalRef },
      context(sessionB),
    );
    expect(presented.outcome).toBe("ok");
    await port.markPlaybackCompleted({
      voiceSessionId: sessionB!,
      proposalRef: proposal.proposalRef,
      readbackPlaybackId: String(presented.data.readback_playback_id),
      playbackGeneration: 1,
      armedAfterPlaybackSeq: 5,
    });
    const before = structuredClone({
      proposals: store.proposals,
      slots: store.slotsByProposal,
      receipts: store.receipts,
    });
    const execute = vi.fn(
      async (): Promise<VoiceOperationReceiptView> => ({
        operationRef: proposal.operationRef,
        taskRef: proposal.taskRef,
        actionKey: "fixture-action",
        effect: "create_booking",
        state: "succeeded",
        receiptVersion: 1,
        resourceType: "order",
        resourceRef: "fixture-order",
        updatedAt: new Date(epoch).toISOString(),
      }),
    );
    const handler = {
      effect: "create_booking" as const,
      executeConfirmedEffect: execute,
    };
    const authenticate = vi.fn();
    const findSessionById = vi.fn();
    const dispatch = vi.fn();
    const gateway = new VoiceToolGatewayService(
      { authenticate } as unknown as ConstructorParameters<
        typeof VoiceToolGatewayService
      >[0],
      { findSessionById } as unknown as ConstructorParameters<
        typeof VoiceToolGatewayService
      >[1],
      {} as ConstructorParameters<typeof VoiceToolGatewayService>[2],
      { executeToolCall: dispatch },
      {
        headers: {},
        deadline: epoch + 10000,
        signal: new AbortController().signal,
      },
    );
    // Valid controls ensure a bad base fixture cannot masquerade as rejection.
    const response = voiceAgentToolArgsSchemas.respond_to_confirmation.parse(
      c07.response,
    );
    voiceAgentToolArgsSchemas.prepare_booking.parse(c07.booking);
    for (const [name, base, extras] of [
      ["respond_to_confirmation", c07.response, c07.forbidden_response_fields],
      ["prepare_booking", c07.booking, c07.forbidden_booking_fields],
    ] as const) {
      for (const extra of extras!) {
        await expect(
          gateway.executeToolCall({
            toolCall: { name, args: { ...base, ...extra } },
            trustedContext: context(sessionA).trusted,
          }),
        ).rejects.toMatchObject({ name: "ZodError" });
      }
    }
    expect(authenticate).not.toHaveBeenCalled();
    expect(findSessionById).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(
      await port.presentConfirmation(
        { proposal_ref: proposal.proposalRef },
        context(sessionA),
      ),
    ).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(
      await port.respondToConfirmation(response, context(sessionA), handler),
    ).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(execute).not.toHaveBeenCalled();
    expect({
      proposals: store.proposals,
      slots: store.slotsByProposal,
      receipts: store.receipts,
    }).toEqual(before);
    // Legitimate owner can still consume once after all rejected calls.
    expect(
      (await port.respondToConfirmation(response, context(sessionB), handler))
        .outcome,
    ).toBe("ok");
    expect(
      (await port.respondToConfirmation(response, context(sessionB), handler))
        .data.idempotent_replay,
    ).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    record("VA-C07", "schema-session", {
      rejected_response_fields: c07.forbidden_response_fields,
      rejected_booking_fields: c07.forbidden_booking_fields,
      schema_error: "ZodError",
      schema_rejected_before_auth_repository_dispatch: true,
      cross_session_error: "RESOURCE_NOT_ACCESSIBLE",
      proposal_status_after_rejections: before.proposals.get(
        `${sessionB}:${proposal.proposalRef}`,
      )?.status,
      slot_state_after_rejections: before.slots.get(
        `${sessionB}:${proposal.proposalRef}`,
      )?.state,
      memory_state_unchanged_after_rejections: true,
      effect_calls_after_rejections: 0,
      legitimate_owner_effect_calls: execute.mock.calls.length,
      real_db_mutation_proof: "not_run_no_database",
    });
  });

  it("VA-G08 re-resolves an expired candidate by stable identity after reorder, refreshes TTL/version, and rejects the old version", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch);
    const h = geoHarness();
    const args = voiceAgentToolArgsSchemas.resolve_location.parse(g08.search);
    const initial = await h.port.resolveLocation(args, context());
    const original = selection(initial.data);
    const before = await h.store.findLocationTaskByRef(
      original.location_task_ref,
    );
    vi.advanceTimersByTime(g08.advance_clock_ms!);
    h.reorder();
    const reordered = await h.port.resolveLocation(args, context());
    expect(
      (reordered.data.candidates as Array<{ label: string }>).map(
        (c) => c.label,
      ),
    ).toEqual([...inputs.geo_candidates].reverse().map((c) => c.displayName));
    const result = await h.port.resolveLocation(original, context());
    expect(result).toMatchObject({
      outcome: "ok",
      data: { resolution_version: 2, operational_status: "eligible" },
    });
    expect(h.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({
        placeId: inputs.geo_candidates[0]!.placeId,
        candidateId: inputs.geo_candidates[0]!.providerCandidateId,
      }),
    );
    const after = await h.store.findLocationTaskByRef(
      original.location_task_ref,
    );
    expect(after?.resolvedLocation?.placeId).toBe(
      inputs.geo_candidates[0]!.placeId,
    );
    expect(after?.selectedCandidateRef).toBe(original.candidate_ref);
    expect(Date.parse(after!.expiresAt!)).toBeGreaterThan(Date.now());
    expect(Date.parse(after!.expiresAt!)).toBeGreaterThan(
      Date.parse(before!.expiresAt!),
    );
    expect(
      await h.port.getVerifiedLocationSnapshot(
        context().trusted.voiceSessionId,
        String(result.data.location_ref),
      ),
    ).toMatchObject({
      taskRef: initial.data.task_ref,
      field: "pickup",
      resolutionVersion: 2,
    });
    expect(await h.port.resolveLocation(original, context())).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
    expect(h.resolve).toHaveBeenCalledTimes(1);
    record("VA-G08", "refresh", {
      before,
      after,
      reordered_candidates: reordered.data.candidates,
      resolution_request: h.resolve.mock.calls[0]![0],
      old_version_error: "ORDER_VERSION_CHANGED",
    });
  });

  it("VA-G08 leaves expired identity conflicts and identity-less candidates unresolved without writing a location", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch);
    for (const identity of ["conflicting", "missing"] as const) {
      const h = geoHarness();
      if (identity === "missing") h.removeIdentity();
      const found = await h.port.resolveLocation(
        voiceAgentToolArgsSchemas.resolve_location.parse(g08.search),
        context(),
      );
      const select = selection(found.data);
      const before = await h.store.findLocationTaskByRef(
        select.location_task_ref,
      );
      vi.advanceTimersByTime(g08.advance_clock_ms!);
      h.reorder();
      if (identity === "conflicting") h.conflict();
      const result = await h.port.resolveLocation(select, context());
      expect(result).toMatchObject({
        outcome: "needs_input",
        data: {
          unresolved_constraints: [
            identity === "missing"
              ? g08.expired_without_identity_constraint
              : "candidate_identity_changed",
          ],
        },
      });
      expect(result.data.location_ref).toBeUndefined();
      expect(
        await h.store.findLocationTaskByRef(select.location_task_ref),
      ).toEqual(before);
      expect(h.resolve).toHaveBeenCalledTimes(identity === "missing" ? 0 : 1);
      record("VA-G08", identity, {
        before,
        result,
        state_after: await h.store.findLocationTaskByRef(
          select.location_task_ref,
        ),
        resolve_call_count: h.resolve.mock.calls.length,
      });
    }
  });

  it("VA-G11 creates separate outward/return tasks and rejects cross-task/field/session select and refine without overwriting either", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch);
    const h = geoHarness();
    const trips = [];
    for (const args of g11.searches!) {
      expect(args).not.toHaveProperty("task_ref");
      trips.push(
        await h.port.resolveLocation(
          voiceAgentToolArgsSchemas.resolve_location.parse(args),
          context(),
        ),
      );
    }
    const [outward, returning] = trips;
    expect(outward!.data.task_ref).not.toBe(returning!.data.task_ref);
    expect(outward!.data.task_ref).not.toBe(context().activeTaskRef);
    expect(returning!.data.task_ref).not.toBe(context().activeTaskRef);
    const dropoff = await h.port.resolveLocation(
      {
        mode: "search",
        field: "dropoff",
        task_ref: String(outward!.data.task_ref),
        description: g11.dropoff_description!,
      },
      context(),
    );
    const selections = [
      selection(outward!.data),
      selection(returning!.data, 1),
      { ...selection(dropoff.data, 1), field: "dropoff" as const },
    ];
    const before = await Promise.all(
      selections.map((s) => h.store.findLocationTaskByRef(s.location_task_ref)),
    );
    for (const target of selections.slice(1)) {
      const crossed = {
        ...target,
        candidate_ref: selections[0]!.candidate_ref,
      };
      expect(await h.port.resolveLocation(crossed, context())).toMatchObject({
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
      });
      expect(
        await h.port.resolveLocation(
          {
            mode: "refine",
            field: target.field,
            location_task_ref: target.location_task_ref,
            expected_resolution_version: 1,
            description: g11.refine_description!,
            clue_updates: [
              { op: "set", field: "landmark", value: g11.refine_clue!.value },
            ],
            reject_candidate_refs: [selections[0]!.candidate_ref],
          },
          context(),
        ),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
      });
    }
    expect(
      await h.port.resolveLocation(
        { ...selections[0]!, field: "dropoff" },
        context(),
      ),
    ).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(
      await h.port.resolveLocation(
        selections[0]!,
        context("fixture-other-session"),
      ),
    ).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(
      await h.port.resolveLocation(
        {
          mode: "refine",
          field: "pickup",
          location_task_ref: selections[0]!.location_task_ref,
          expected_resolution_version: 1,
          description: g11.refine_description!,
          clue_updates: [
            { op: "set", field: "landmark", value: g11.refine_clue!.value },
          ],
        },
        context("fixture-other-session"),
      ),
    ).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(
      await Promise.all(
        selections.map((s) =>
          h.store.findLocationTaskByRef(s.location_task_ref),
        ),
      ),
    ).toEqual(before);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.store.invalidatedProposals).toEqual([]);
    for (const [index, select] of selections.entries()) {
      const own = await h.port.resolveLocation(select, context());
      expect(own.outcome).toBe("ok");
      expect(
        await h.port.getVerifiedLocationSnapshot(
          context().trusted.voiceSessionId,
          String(own.data.location_ref),
        ),
      ).toMatchObject({
        taskRef: before[index]!.taskRef,
        locationTaskRef: select.location_task_ref,
        field: select.field,
        resolutionVersion: 2,
      });
      expect(
        await h.port.getVerifiedLocationSnapshot(
          "fixture-other-session",
          String(own.data.location_ref),
        ),
      ).toBeNull();
    }
    expect(h.resolve).toHaveBeenCalledTimes(3);
    record("VA-G11", "bindings", {
      before,
      after: await Promise.all(
        selections.map((s) =>
          h.store.findLocationTaskByRef(s.location_task_ref),
        ),
      ),
      rejection_error: "RESOURCE_NOT_ACCESSIBLE",
      rejected_selects: 4,
      rejected_refines: 3,
      memory_state_unchanged_after_rejections: true,
      provider_resolve_calls_after_rejections: 0,
      real_db_crossed_order_proof: "not_run_no_database",
    });
  });
});
