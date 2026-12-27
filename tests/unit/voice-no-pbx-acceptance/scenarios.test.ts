import { randomUUID } from "node:crypto";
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
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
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
    const [sessionA, sessionB] = c07.session_refs!;
    const nowIso = new Date(epoch).toISOString();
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
    type Row = Record<string, unknown>;
    let sessions = new Map<string, Row>();
    for (const sid of [sessionA!, sessionB!]) {
      sessions.set(sid, {
        voice_session_id: sid,
        call_id: `call_${sid}`,
        provider_account_id: "fixture-acct",
        provider_call_id: "fixture-call",
        resource_scope_id: "fixture-scope",
        line_binding_id: "fixture-line",
        route_profile_id: "fixture-profile",
        route_profile_version: 1,
        dialog_state: "confirming",
        media_state: "active",
        control_owner: "ai",
        lease_epoch: 1,
        session_version: 1,
        commit_status: "none",
        recording_state: "none",
        confirmation_state: "none",
        outcome: null,
        input_epoch: 1,
        pending_input: false,
        last_resolved_input_epoch: 1,
        last_applied_control_sequence: 10,
        dialogue_snapshot_fence_version: 1,
        dialogue_snapshot_history_unavailable_floor: 0,
        conversation_mode: "active",
        active_confirmation_id: null,
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    const intentId = `intent_${proposal.proposalRef}`;
    const proposalId = `prop_id_${proposal.proposalRef}`;
    let intents = new Map<string, Row>([
      [
        intentId,
        {
          intent_id: intentId,
          voice_session_id: sessionB!,
          action: proposal.effect,
          task_ref: proposal.taskRef,
          operation_ref: proposal.operationRef,
          effect: proposal.effect,
          target_resource_type: "order",
          target_resource_ref: null,
          bound_order_id: null,
          status: "drafting",
          current_draft_version: 0,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ],
    ]);
    let proposals = new Map<string, Row>([
      [
        proposal.proposalRef,
        {
          proposal_id: proposalId,
          proposal_ref: proposal.proposalRef,
          voice_session_id: sessionB!,
          intent_id: intentId,
          task_ref: proposal.taskRef,
          operation_ref: proposal.operationRef,
          proposal_version: proposal.proposalVersion,
          effect: proposal.effect,
          resource_refs: proposal.resourceRefs,
          payload: {},
          payload_hash: proposal.payloadHash,
          resource_versions: proposal.resourceVersions,
          policy_version: proposal.policyVersion,
          identity_grant_ref: null,
          location_evidence_refs: proposal.locationEvidenceRefs,
          amount_minor: null,
          currency: null,
          amount_basis: null,
          authoritative_readback: proposal.authoritativeReadback,
          readback_version: proposal.readbackVersion,
          confirmation_purpose: proposal.confirmationPurpose,
          status: "prepared",
          expires_at: proposal.expiresAt,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ],
    ]);
    let confirmations: Row[] = [];
    let receipts = new Map<string, Row>();
    let txSnapshot: {
      sessions: Map<string, Row>;
      intents: Map<string, Row>;
      proposals: Map<string, Row>;
      confirmations: Row[];
      receipts: Map<string, Row>;
    } | null = null;
    const sqlResult = (command: string, rows: Row[]) => ({
      command,
      rowCount: rows.length,
      oid: 0,
      fields: [],
      rows,
    });
    const client = {
      async query(sql: string, values: readonly unknown[] = []) {
        const trimmed = sql.trim();
        if (trimmed === "BEGIN") {
          txSnapshot = structuredClone({
            sessions,
            intents,
            proposals,
            confirmations,
            receipts,
          });
          return sqlResult("BEGIN", []);
        }
        if (trimmed === "COMMIT") {
          txSnapshot = null;
          return sqlResult("COMMIT", []);
        }
        if (trimmed === "ROLLBACK") {
          if (txSnapshot) {
            sessions = txSnapshot.sessions;
            intents = txSnapshot.intents;
            proposals = txSnapshot.proposals;
            confirmations = txSnapshot.confirmations;
            receipts = txSnapshot.receipts;
            txSnapshot = null;
          }
          return sqlResult("ROLLBACK", []);
        }
        if (
          sql.includes(
            "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          )
        ) {
          const s = sessions.get(String(values[0]));
          return sqlResult(
            "SELECT",
            s ? [{ voice_session_id: s.voice_session_id }] : [],
          );
        }
        if (
          sql.includes("FROM voice.session WHERE voice_session_id = $1") &&
          !sql.includes("UPDATE voice.confirmation")
        ) {
          const s = sessions.get(String(values[0]));
          return sqlResult("SELECT", s ? [s] : []);
        }
        if (sql.includes("FROM voice.intent WHERE intent_id = $1")) {
          const i = intents.get(String(values[0]));
          return sqlResult("SELECT", i ? [i] : []);
        }
        if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
          const p = proposals.get(String(values[0]));
          return sqlResult("SELECT", p ? [p] : []);
        }
        if (
          sql.includes("FROM voice.intent AS i") &&
          sql.includes("i.operation_ref = $2")
        ) {
          const sid = String(values[0]);
          const opRef = String(values[1]);
          const r = receipts.get(`${sid}:${opRef}`);
          return sqlResult("SELECT", r ? [r] : []);
        }
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("SET state = 'invalidated'") &&
          sql.includes("WHERE voice_session_id = $1")
        ) {
          for (const c of confirmations) {
            if (
              c.voice_session_id === values[0] &&
              (c.state === "readback_playing" || c.state === "awaiting_answer")
            ) {
              c.state = "invalidated";
            }
          }
          return sqlResult("UPDATE", []);
        }
        if (sql.includes("INSERT INTO voice.confirmation")) {
          const row: Row = {
            confirmation_id: values[0],
            voice_session_id: values[1],
            intent_id: values[2],
            draft_version: values[3],
            action: values[4],
            confirmation_method: "speech_llm",
            snapshot_hash: values[5],
            readback_playback_id: values[6],
            readback_completed_event_id: null,
            input_epoch: values[7],
            media_epoch: 0,
            control_sequence: values[8],
            lease_epoch: values[9],
            recording_checkpoint_id: null,
            evidence: JSON.parse(String(values[10])),
            state: "readback_playing",
            consumed_command_id: null,
            confirmed_at: null,
            expires_at: values[11],
            proposal_id: values[12],
            confirmation_purpose: values[13],
            playback_generation: values[14],
            armed_after_playback_seq: null,
            created_at: nowIso,
          };
          confirmations.push(row);
          return sqlResult("INSERT", [row]);
        }
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("SET state = 'awaiting_answer'")
        ) {
          const c = confirmations.find(
            (row) =>
              row.confirmation_id === values[0] &&
              row.voice_session_id === values[1] &&
              row.state === "readback_playing",
          );
          if (!c) return sqlResult("UPDATE", []);
          const s = sessions.get(String(values[1]));
          c.state = "awaiting_answer";
          c.armed_after_playback_seq = Number(values[2]);
          c.playback_generation = Number(values[3]);
          c.evidence = {
            ...(c.evidence as Row),
            armedAtInputEpoch: s?.input_epoch ?? 1,
          };
          return sqlResult("UPDATE", [{ confirmation_id: c.confirmation_id }]);
        }
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("SET state = 'consumed'")
        ) {
          const c = confirmations.find(
            (row) => row.confirmation_id === values[0],
          );
          if (c) {
            c.state = "consumed";
            c.decision = "confirm";
            c.confirmed_at = values[2];
          }
          return sqlResult("UPDATE", []);
        }
        if (
          sql.includes("SELECT confirmation_id") &&
          sql.includes("FROM voice.confirmation") &&
          sql.includes("proposal_id = $2")
        ) {
          const c = confirmations
            .filter(
              (row) =>
                row.voice_session_id === values[0] &&
                row.proposal_id === values[1],
            )
            .at(-1);
          return sqlResult(
            "SELECT",
            c ? [{ confirmation_id: c.confirmation_id }] : [],
          );
        }
        if (
          sql.includes("FROM voice.confirmation") &&
          sql.includes(
            "state IN ('readback_playing', 'awaiting_answer', 'accepted')",
          )
        ) {
          const active = confirmations
            .filter(
              (row) =>
                row.voice_session_id === values[0] &&
                ["readback_playing", "awaiting_answer", "accepted"].includes(
                  String(row.state),
                ),
            )
            .at(-1);
          return sqlResult("SELECT", active ? [active] : []);
        }
        if (sql.includes("UPDATE voice.proposal SET status = $2")) {
          for (const p of proposals.values()) {
            if (p.proposal_id === values[0]) p.status = String(values[1]);
          }
          return sqlResult("UPDATE", []);
        }
        if (sql.includes("UPDATE voice.session")) {
          const s = sessions.get(String(values[0]));
          if (s) {
            const stateMatch = sql.match(/confirmation_state = '([a-z_]+)'/);
            if (stateMatch) s.confirmation_state = stateMatch[1];
            if (sql.includes("active_confirmation_id = NULL")) {
              s.active_confirmation_id = null;
            } else if (sql.includes("active_confirmation_id = $2")) {
              s.active_confirmation_id = values[1];
            }
            s.session_version = Number(s.session_version) + 1;
          }
          return sqlResult("UPDATE", []);
        }
        if (sql.includes("FROM voice.line_binding")) {
          return sqlResult("SELECT", [
            {
              line_binding_id: String(values[0] ?? "fixture-line"),
              dnis: "0255501001",
              brand_id: "brand-fixture",
            },
          ]);
        }
        if (sql.includes("FROM admin.feature_flags")) {
          return sql.includes("ANY($1")
            ? sqlResult("SELECT", [])
            : sqlResult("SELECT", [{ enabled: false }]);
        }
        return sqlResult("SELECT", []);
      },
      release: () => {},
    };
    const repository = new VoiceBookingRepository({
      isEnabled: () => true,
      query: client.query.bind(client),
      connect: async () => client,
    } as never);
    const service = new VoiceConfirmationService(
      repository,
      {} as never,
      {} as never,
    );
    const presented = await service.presentProposalConfirmation({
      voiceSessionId: sessionB!,
      proposalRef: proposal.proposalRef,
      trustedContext: context(sessionB).trusted,
    });
    expect(presented.ok).toBe(true);
    if (!presented.ok)
      throw new Error("expected presentProposalConfirmation to succeed");
    expect(
      await service.markProposalReadbackCompleted({
        voiceSessionId: sessionB!,
        confirmationId: presented.confirmationId,
        playbackSequence: 5,
        playbackGeneration: 1,
      }),
    ).toBe(true);
    const before = structuredClone({
      proposals,
      confirmations,
      receipts,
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
    const sessionATrusted = (sid: string) => ({
      ...context(sid).trusted,
      confirmationUtterance: {
        requestId: randomUUID(),
        providerResponseId: "fixture-response",
        providerItemId: "fixture-item",
        providerCallId: "fixture-call",
        sourceUtteranceRef: "fixture-utterance",
        callerLegId: sid,
        confirmationId: presented.confirmationId,
        startedAfterPlaybackSeq: 5,
        playbackGeneration: 1,
        echoFiltered: true,
      },
    });
    expect(
      await service.presentProposalConfirmation({
        voiceSessionId: sessionA!,
        proposalRef: proposal.proposalRef,
        trustedContext: context(sessionA).trusted,
      }),
    ).toMatchObject({
      ok: false,
      errorCode: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(
      await service.respondToProposalConfirmation({
        voiceSessionId: sessionA!,
        proposalRef: response.proposal_ref,
        decision: response.decision,
        trustedContext: sessionATrusted(sessionA!),
        onConfirmed: async () => execute(),
      }),
    ).toMatchObject({
      ok: false,
      errorCode: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(execute).not.toHaveBeenCalled();
    expect({
      proposals,
      confirmations,
      receipts,
    }).toEqual(before);
    // Legitimate owner can still consume once after all rejected calls.
    const onConfirmed = async () => {
      const receipt = await execute();
      receipts.set(`${sessionB!}:${proposal.operationRef}`, {
        intent_id: intentId,
        task_ref: proposal.taskRef,
        operation_ref: proposal.operationRef,
        action: proposal.effect,
        effect: proposal.effect,
        target_resource_type: receipt.resourceType,
        target_resource_ref: receipt.resourceRef,
        bound_order_id: receipt.resourceRef,
        intent_status: "committed",
        intent_updated_at: receipt.updatedAt,
        command_id: "fixture-cmd",
        brand_id: null,
        call_id: `call_${sessionB!}`,
        receipt_status: "succeeded",
        order_id: receipt.resourceRef,
        result_version: receipt.receiptVersion,
        error_code: null,
        receipt_updated_at: receipt.updatedAt,
      });
      return receipt;
    };
    const first = await service.respondToProposalConfirmation({
      voiceSessionId: sessionB!,
      proposalRef: response.proposal_ref,
      decision: response.decision,
      trustedContext: sessionATrusted(sessionB!),
      onConfirmed,
    });
    expect(first).toMatchObject({ ok: true, status: "accepted" });
    const replay = await service.respondToProposalConfirmation({
      voiceSessionId: sessionB!,
      proposalRef: response.proposal_ref,
      decision: response.decision,
      trustedContext: sessionATrusted(sessionB!),
      onConfirmed,
    });
    expect(replay).toMatchObject({
      ok: true,
      status: "accepted",
      idempotentReplay: true,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    record("VA-C07", "schema-session", {
      rejected_response_fields: c07.forbidden_response_fields,
      rejected_booking_fields: c07.forbidden_booking_fields,
      schema_error: "ZodError",
      schema_rejected_before_auth_repository_dispatch: true,
      cross_session_error: "RESOURCE_NOT_ACCESSIBLE",
      proposal_status_after_rejections: before.proposals.get(
        proposal.proposalRef,
      )?.status,
      slot_state_after_rejections: before.confirmations.find(
        (c) => c.confirmation_id === presented.confirmationId,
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
