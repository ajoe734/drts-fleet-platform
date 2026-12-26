import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  proposalEffectSchema,
  voiceToolExecutionResultSchema,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceCapabilityTokenClaims,
  type VoiceProposalEffect,
} from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

function makeTrustedContext(
  voiceSessionId: string,
  overrides: Partial<TrustedExecutionContext> = {},
): TrustedExecutionContext {
  return {
    voiceSessionId,
    resourceScopeId: "scope-taxi-1",
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 2,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "pcall-1",
    executionRef: "exec-1",
    sourceUtteranceRefs: ["utt-after-readback"],
    inputEpoch: 1,
    lastProcessedInputSequence: 10,
    confirmationEvidenceRef: "utt-after-readback",
    ...overrides,
  };
}

function makeClaims(voiceSessionId: string): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    servicePrincipalId: "voice-worker-principal",
    voiceSessionId,
    resourceScopeId: "scope-taxi-1",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "order_read_bound"],
  };
}

interface FakeProposalSeed {
  proposalRef: string;
  effect: VoiceProposalEffect;
  confirmationPurpose?: string;
  status?: string;
  expiresAt?: string;
  payload?: Record<string, unknown>;
  resourceRefs?: string[];
}

function makeConfirmationSqlHarness(options: {
  voiceSessionId: string;
  conversationMode?: "active" | "handoff_wait";
  proposals: FakeProposalSeed[];
  failNextCommit?: boolean;
}) {
  const sid = options.voiceSessionId;
  const now = "2026-12-08T06:00:00.000Z";
  type Row = Record<string, unknown>;

  let session: Row = {
    voice_session_id: sid,
    call_id: `call_${sid}`,
    provider_account_id: "acct-1",
    resource_scope_id: "scope-taxi-1",
    line_binding_id: "line-1",
    control_owner: "ai",
    dialog_state: "confirming",
    media_state: "active",
    confirmation_state: "none",
    commit_status: "none",
    conversation_mode: options.conversationMode ?? "active",
    active_confirmation_id: null,
    session_version: 2,
    lease_epoch: 1,
    input_epoch: 1,
    last_resolved_input_epoch: 1,
    last_applied_control_sequence: 10,
    pending_input: false,
    created_at: now,
    updated_at: now,
  };

  let intents = new Map<string, Row>();
  let proposals = new Map<string, Row>();
  let confirmations: Row[] = [];
  let receipts = new Map<string, Row>();
  let failNextCommit = options.failNextCommit ?? false;

  for (const seed of options.proposals) {
    const intentId = `intent_${seed.proposalRef}`;
    const operationRef = `op_${seed.proposalRef}`;
    const taskRef = `task_${seed.proposalRef}`;
    intents.set(intentId, {
      intent_id: intentId,
      voice_session_id: sid,
      action: seed.effect,
      task_ref: taskRef,
      operation_ref: operationRef,
      effect: seed.effect,
      target_resource_type:
        seed.effect === "schedule_callback" ? "callback" : "order",
      target_resource_ref: null,
      bound_order_id: null,
      status: "drafting",
      current_draft_version: 0,
      created_at: now,
      updated_at: now,
    });
    proposals.set(seed.proposalRef, {
      proposal_id: `prop_id_${seed.proposalRef}`,
      proposal_ref: seed.proposalRef,
      voice_session_id: sid,
      intent_id: intentId,
      task_ref: taskRef,
      operation_ref: operationRef,
      proposal_version: 1,
      effect: seed.effect,
      resource_refs: seed.resourceRefs ?? [],
      payload: seed.payload ?? {},
      payload_hash: computePayloadHash(seed.payload ?? {}),
      resource_versions: {},
      policy_version: "v2026.12.07",
      identity_grant_ref: null,
      location_evidence_refs: ["locref_1"],
      amount_minor: null,
      currency: null,
      amount_basis: null,
      authoritative_readback: `請確認執行 ${seed.effect}`,
      readback_version: "v1",
      confirmation_purpose: seed.confirmationPurpose ?? seed.effect,
      status: seed.status ?? "prepared",
      expires_at: seed.expiresAt ?? "2099-12-08T06:10:00.000Z",
      created_at: now,
      updated_at: now,
    });
  }

  let txSnapshot: {
    session: Row;
    intents: Map<string, Row>;
    proposals: Map<string, Row>;
    confirmations: Row[];
    receipts: Map<string, Row>;
  } | null = null;
  const txEvents: string[] = [];

  const result = (command: string, rows: Row[]) => ({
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
        txEvents.push("BEGIN");
        txSnapshot = structuredClone({
          session,
          intents,
          proposals,
          confirmations,
          receipts,
        });
        return result("BEGIN", []);
      }
      if (trimmed === "COMMIT") {
        if (failNextCommit) {
          failNextCommit = false;
          throw new Error("simulated commit failure");
        }
        txEvents.push("COMMIT");
        txSnapshot = null;
        return result("COMMIT", []);
      }
      if (trimmed === "ROLLBACK") {
        txEvents.push("ROLLBACK");
        if (txSnapshot) {
          session = txSnapshot.session;
          intents = txSnapshot.intents;
          proposals = txSnapshot.proposals;
          confirmations = txSnapshot.confirmations;
          receipts = txSnapshot.receipts;
          txSnapshot = null;
        }
        return result("ROLLBACK", []);
      }

      if (
        sql.includes(
          "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
        )
      ) {
        return result(
          "SELECT",
          values[0] === sid ? [{ voice_session_id: sid }] : [],
        );
      }
      if (
        sql.includes("FROM voice.session WHERE voice_session_id = $1") &&
        !sql.includes("UPDATE voice.confirmation")
      ) {
        return result("SELECT", values[0] === sid ? [session] : []);
      }
      if (sql.includes("FROM voice.intent WHERE intent_id = $1")) {
        const intent = intents.get(String(values[0]));
        return result("SELECT", intent ? [intent] : []);
      }
      if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
        const p = proposals.get(String(values[0]));
        return result("SELECT", p ? [p] : []);
      }
      if (
        sql.includes("FROM voice.intent AS i") &&
        sql.includes("i.operation_ref = $2")
      ) {
        const opRef = String(values[1]);
        const r = receipts.get(opRef);
        return result("SELECT", r ? [r] : []);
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
        return result("UPDATE", []);
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'invalidated'") &&
        sql.includes("WHERE confirmation_id = $1")
      ) {
        for (const c of confirmations) {
          if (c.confirmation_id === values[0]) {
            c.state = "invalidated";
            c.decision = values[1];
          }
        }
        return result("UPDATE", []);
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
          input_epoch: values[7],
          media_epoch: 0,
          control_sequence: values[8],
          lease_epoch: values[9],
          evidence: JSON.parse(String(values[10])),
          state: "readback_playing",
          expires_at: values[11],
          proposal_id: values[12],
          confirmation_purpose: values[13],
          playback_generation: values[14],
          armed_after_playback_seq: null,
          created_at: now,
        };
        confirmations.push(row);
        return result("INSERT", [row]);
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
        if (!c) return result("UPDATE", []);
        c.state = "awaiting_answer";
        c.armed_after_playback_seq = Number(values[2]);
        c.playback_generation = Number(values[3]);
        c.evidence = {
          ...(c.evidence as Row),
          armedAtInputEpoch: session.input_epoch,
        };
        return result("UPDATE", [{ confirmation_id: c.confirmation_id }]);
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
        return result("UPDATE", []);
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
        return result(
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
        return result("SELECT", active ? [active] : []);
      }
      if (sql.includes("UPDATE voice.proposal SET status = $2")) {
        for (const p of proposals.values()) {
          if (p.proposal_id === values[0]) p.status = String(values[1]);
        }
        return result("UPDATE", []);
      }
      if (sql.includes("UPDATE voice.session")) {
        const stateMatch = sql.match(/confirmation_state = '([a-z_]+)'/);
        if (stateMatch) session.confirmation_state = stateMatch[1];
        if (sql.includes("active_confirmation_id = NULL")) {
          session.active_confirmation_id = null;
        } else if (sql.includes("active_confirmation_id = $2")) {
          session.active_confirmation_id = values[1];
        }
        session.session_version = Number(session.session_version) + 1;
        return result("UPDATE", []);
      }
      if (sql.includes("FROM voice.line_binding")) {
        return result("SELECT", [
          {
            line_binding_id: String(values[0] ?? "line-1"),
            dnis: "0255501001",
            brand_id: "brand-1",
          },
        ]);
      }
      if (sql.includes("FROM admin.feature_flags")) {
        return sql.includes("ANY($1")
          ? result("SELECT", [])
          : result("SELECT", [{ enabled: false }]);
      }
      return result("SELECT", []);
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

  async function presentAndArm(
    proposalRef: string,
    trusted = makeTrustedContext(sid),
  ) {
    const presented = await service.presentProposalConfirmation({
      voiceSessionId: sid,
      proposalRef,
      trustedContext: trusted,
    });
    if (!presented.ok) return presented;
    const confirmationId = presented.confirmationId;
    const callerEvidence = await captureR03CallerEvidence(
      sid,
      confirmationId,
      (meta) =>
        service.markProposalReadbackCompleted({
          voiceSessionId: sid,
          confirmationId,
          ...meta,
        }),
    );
    return {
      ok: true as const,
      confirmationId,
      trustedWithEvidence: makeTrustedContext(sid, callerEvidence),
    };
  }

  return {
    repository,
    service,
    txEvents,
    presentAndArm,
    setFailNextCommit(next: boolean) {
      failNextCommit = next;
    },
    getSession: () => session,
    getProposal: (proposalRef: string) => proposals.get(proposalRef),
    getConfirmations: () => confirmations,
    seedConfirmation(row: Row) {
      confirmations.push(row);
    },
    seedDurableReceipt(
      operationRef: string,
      orderId: string,
      effect = "create_booking",
    ) {
      receipts.set(operationRef, {
        intent_id: `intent_${operationRef}`,
        task_ref: `task_${operationRef}`,
        operation_ref: operationRef,
        action: effect,
        effect,
        target_resource_type: "order",
        target_resource_ref: orderId,
        bound_order_id: orderId,
        intent_status: "committed",
        intent_updated_at: now,
        command_id: `cmd_${operationRef}`,
        brand_id: "brand-1",
        call_id: `call_${sid}`,
        receipt_status: "succeeded",
        order_id: orderId,
        result_version: 1,
        error_code: null,
        receipt_updated_at: now,
      });
    },
  };
}

describe("VCS-CONFIRM-001 VoiceConfirmationService, utterance evidence, and single active slot", () => {
  it("completes present -> playback completed -> confirm once with idempotent replay (VA-C01, VA-C02, VA-R07)", async () => {
    const h = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c1",
      proposals: [
        { proposalRef: "prop_create_booking_1", effect: "create_booking" },
      ],
    });
    const trusted = makeTrustedContext("vs-c1");
    const onConfirmed = vi.fn(async () => {
      h.seedDurableReceipt("op_prop_create_booking_1", "RES-101");
      return { resourceRef: "RES-101" };
    });

    const presented = await h.service.presentProposalConfirmation({
      voiceSessionId: "vs-c1",
      proposalRef: "prop_create_booking_1",
      trustedContext: trusted,
    });
    expect(presented.ok).toBe(true);
    if (!presented.ok) throw new Error("expected present ok");

    // Premature confirmation while readback is still playing must fail closed.
    const premature = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c1",
      proposalRef: "prop_create_booking_1",
      decision: "confirm",
      trustedContext: trusted,
      onConfirmed,
    });
    expect(premature).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_NOT_ARMED",
    });
    expect(onConfirmed).not.toHaveBeenCalled();

    const evidence = await captureR03CallerEvidence(
      "vs-c1",
      presented.confirmationId,
      (meta) =>
        h.service.markProposalReadbackCompleted({
          voiceSessionId: "vs-c1",
          confirmationId: presented.confirmationId,
          ...meta,
        }),
    );
    const armedTrusted = makeTrustedContext("vs-c1", evidence);

    // Unclear utterance leaves confirmation armed without executing effect.
    const unclear = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c1",
      proposalRef: "prop_create_booking_1",
      decision: "unclear",
      trustedContext: armedTrusted,
      onConfirmed,
    });
    expect(unclear).toMatchObject({ ok: true, status: "unclear" });
    expect(onConfirmed).not.toHaveBeenCalled();

    // Confirm executes once and persists receipt.
    const accepted = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c1",
      proposalRef: "prop_create_booking_1",
      decision: "confirm",
      trustedContext: armedTrusted,
      onConfirmed,
    });
    expect(accepted).toMatchObject({
      ok: true,
      status: "accepted",
      executionResult: { resourceRef: "RES-101" },
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);

    // Replay confirm is idempotent without calling onConfirmed a second time.
    const replay = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c1",
      proposalRef: "prop_create_booking_1",
      decision: "confirm",
      trustedContext: armedTrusted,
      onConfirmed,
    });
    expect(replay).toMatchObject({
      ok: true,
      status: "accepted",
      idempotentReplay: true,
      recoveredReceipt: { resourceRef: "RES-101" },
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it("rejects background/unfiltered audio, pre-readback speech, purpose mismatch, and expired proposals (VA-C03..C11)", async () => {
    const h = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c2",
      proposals: [
        { proposalRef: "prop_change_booking_1", effect: "change_booking" },
        {
          proposalRef: "prop_cancel_mismatch_1",
          effect: "cancel_booking",
          confirmationPurpose: "cancel_booking",
        },
        {
          proposalRef: "prop_expired_1",
          effect: "create_booking",
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
      ],
    });
    const onConfirmed = vi.fn();

    const armed = await h.presentAndArm("prop_change_booking_1");
    if (!armed.ok) throw new Error("expected armed");
    const validUtterance = armed.trustedWithEvidence.confirmationUtterance!;

    // 1. Unfiltered background audio -> CONFIRMATION_SOURCE_AMBIGUOUS
    const unfiltered = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c2",
      proposalRef: "prop_change_booking_1",
      decision: "confirm",
      trustedContext: makeTrustedContext("vs-c2", {
        ...armed.trustedWithEvidence,
        confirmationUtterance: { ...validUtterance, echoFiltered: false },
      }),
      onConfirmed,
    });
    expect(unfiltered).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });

    // 2. Pre-readback speech (startedAfterPlaybackSeq !== armedAfterPlaybackSeq) -> CONFIRMATION_SOURCE_AMBIGUOUS
    const preReadback = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c2",
      proposalRef: "prop_change_booking_1",
      decision: "confirm",
      trustedContext: makeTrustedContext("vs-c2", {
        ...armed.trustedWithEvidence,
        confirmationUtterance: {
          ...validUtterance,
          startedAfterPlaybackSeq: 0,
        },
      }),
      onConfirmed,
    });
    expect(preReadback).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_SOURCE_AMBIGUOUS",
    });

    // 3. Purpose mismatch between active confirmation slot and target proposal -> CONFIRMATION_NOT_ARMED
    const mismatch = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c2",
      proposalRef: "prop_cancel_mismatch_1",
      decision: "confirm",
      trustedContext: armed.trustedWithEvidence,
      onConfirmed,
    });
    expect(mismatch).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_NOT_ARMED",
    });

    // 4. Expired proposal -> PROPOSAL_EXPIRED
    const expired = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c2",
      proposalRef: "prop_expired_1",
      decision: "confirm",
      trustedContext: armed.trustedWithEvidence,
      onConfirmed,
    });
    expect(expired).toMatchObject({
      ok: false,
      errorCode: "PROPOSAL_EXPIRED",
    });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it("allows schedule_callback in handoff_wait while blocking non-callback effects, and invalidates on correct (VA-C07, VA-C12, VA-H11)", async () => {
    const h = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c3",
      conversationMode: "handoff_wait",
      proposals: [
        { proposalRef: "prop_change_wait", effect: "change_booking" },
        { proposalRef: "prop_cb_wait", effect: "schedule_callback" },
      ],
    });
    const onConfirmed = vi.fn();

    const blocked = await h.service.presentProposalConfirmation({
      voiceSessionId: "vs-c3",
      proposalRef: "prop_change_wait",
      trustedContext: makeTrustedContext("vs-c3"),
    });
    expect(blocked).toMatchObject({
      ok: false,
      errorCode: "HANDOFF_WAIT_ACTIVE",
    });

    const armedCb = await h.presentAndArm("prop_cb_wait");
    expect(armedCb.ok).toBe(true);
    if (!armedCb.ok) throw new Error("expected armed callback");

    const corrected = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c3",
      proposalRef: "prop_cb_wait",
      decision: "correct",
      trustedContext: armedCb.trustedWithEvidence,
      onConfirmed,
    });
    expect(corrected).toMatchObject({ ok: true, status: "corrected" });
    expect(h.getProposal("prop_cb_wait")?.status).toBe("invalidated");
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it("enforces single active confirmation slot across multiple proposals (VA-C08)", async () => {
    const h = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c4",
      proposals: [
        { proposalRef: "prop_first", effect: "create_booking" },
        { proposalRef: "prop_second", effect: "cancel_booking" },
      ],
    });
    const onConfirmed = vi.fn(async (_tx, proposal) => ({
      effect: proposal.effect,
    }));

    const armedFirst = await h.presentAndArm("prop_first");
    if (!armedFirst.ok) throw new Error("expected armed first");
    const armedSecond = await h.presentAndArm("prop_second");
    if (!armedSecond.ok) throw new Error("expected armed second");

    // First proposal lost the single active slot when second was presented.
    const confirmFirst = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c4",
      proposalRef: "prop_first",
      decision: "confirm",
      trustedContext: armedFirst.trustedWithEvidence,
      onConfirmed,
    });
    expect(confirmFirst).toMatchObject({
      ok: false,
      errorCode: "CONFIRMATION_NOT_ARMED",
    });
    expect(onConfirmed).not.toHaveBeenCalled();

    const confirmSecond = await h.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c4",
      proposalRef: "prop_second",
      decision: "confirm",
      trustedContext: armedSecond.trustedWithEvidence,
      onConfirmed,
    });
    expect(confirmSecond).toMatchObject({
      ok: true,
      status: "accepted",
      executionResult: { effect: "cancel_booking" },
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it("maps domain rejection through VoiceDomainToolPorts with valid tool schema and recovers from transient errors (VA-C09, VA-R07)", async () => {
    const h = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c5",
      proposals: [
        {
          proposalRef: "prop_cancel_c5",
          effect: "cancel_booking",
          payload: {
            bookingRef: "ORD-C5",
            reason: "改搭高鐵",
            expectedAggregateVersion: 3,
          },
        },
      ],
    });
    const armed = await h.presentAndArm("prop_cancel_c5");
    if (!armed.ok) throw new Error("expected armed");

    // 1. Order version mismatch returns valid VoiceToolExecutionResult rejection without cancelling.
    const cancelOwnedOrder = vi.fn(async () => ({
      orderId: "ORD-C5",
      status: "cancelled",
      aggregateVersion: 4,
    }));
    let liveOrder = {
      orderId: "ORD-C5",
      status: "created",
      aggregateVersion: 9,
      runtimeProfileCode: "ordinary_taxi",
      dispatchSemantics: "realtime",
    } as unknown as OwnedOrderRecord;
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(h.repository, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository: h.repository,
        contacts: {} as never,
        drafts: {} as never,
        confirmation: h.service,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        ownedMobility: {
          getOrderForRead: vi.fn(async () => liveOrder),
          cancelOwnedOrder,
        } as unknown as OwnedMobilityService,
      },
    );
    // Stub session authorization lookup methods needed by resolveOrderMutationAuthorization
    h.repository.listSessionIntents = vi.fn(async () => [
      {
        intentId: "intent_prop_cancel_c5",
        action: "create_owned_order",
        boundOrderId: "ORD-C5",
      } as never,
    ]);
    h.repository.findResourceScopeById = vi.fn(
      async () =>
        ({
          scopeId: "scope-taxi-1",
          brandId: "brand-1",
        }) as never,
    );
    h.repository.findReceiptByActionKey = vi.fn(
      async () => ({ status: "succeeded", orderId: "ORD-C5" }) as never,
    );
    h.repository.findOrdersInSessionScope = vi.fn(
      async () => new Map([["ORD-C5", liveOrder]]),
    );
    h.repository.listCallResourceLinks = vi.fn(async () => []);
    h.repository.listActiveIdentityGrants = vi.fn(async () => []);
    h.repository.bindIntentResource = vi.fn(async () => undefined as never);
    h.repository.upsertCallResourceLink = vi.fn(async () => undefined as never);
    h.repository.appendApplicationEvent = vi.fn(async () => undefined as never);

    const rejectedRes = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_cancel_c5", decision: "confirm" },
      },
      {
        claims: makeClaims("vs-c5"),
        trustedContext: armed.trustedWithEvidence,
        authorizedOrderIds: ["ORD-C5"],
        verifiedCallScope: {
          lineBindingId: "line-1",
          resourceScope: { brandId: "brand-1", runtimeMapping: {} },
        },
        signal: new AbortController().signal,
      },
    );
    expect(voiceToolExecutionResultSchema.parse(rejectedRes)).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
    expect(cancelOwnedOrder).not.toHaveBeenCalled();

    // 2. Transient outage throws and rolls back, leaving confirmation retryable once resolved.
    liveOrder = { ...liveOrder, aggregateVersion: 3 } as OwnedOrderRecord;
    cancelOwnedOrder.mockRejectedValueOnce(new Error("DB connection timeout"));
    await expect(
      ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_cancel_c5", decision: "confirm" },
        },
        {
          claims: makeClaims("vs-c5"),
          trustedContext: armed.trustedWithEvidence,
          authorizedOrderIds: ["ORD-C5"],
          verifiedCallScope: {
            lineBindingId: "line-1",
            resourceScope: { brandId: "brand-1", runtimeMapping: {} },
          },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow("DB connection timeout");
    expect(h.getProposal("prop_cancel_c5")?.status).toBe(
      "awaiting_confirmation",
    );

    const retryOk = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_cancel_c5", decision: "confirm" },
      },
      {
        claims: makeClaims("vs-c5"),
        trustedContext: armed.trustedWithEvidence,
        authorizedOrderIds: ["ORD-C5"],
        verifiedCallScope: {
          lineBindingId: "line-1",
          resourceScope: { brandId: "brand-1", runtimeMapping: {} },
        },
        signal: new AbortController().signal,
      },
    );
    expect(retryOk.outcome).toBe("ok");
    expect(cancelOwnedOrder).toHaveBeenCalledTimes(2);
  });

  describe.each(proposalEffectSchema.options)(
    "V16 sealed payload re-check / %s",
    (effect) => {
      const sid = `vs-v16-${effect}`;
      const proposalRef = `prop_v16_${effect}`;

      async function confirmWithStoredPayload(
        stored: Record<string, unknown>,
        domain: Record<string, unknown>,
      ) {
        const h = makeConfirmationSqlHarness({
          voiceSessionId: sid,
          proposals: [
            {
              proposalRef,
              effect,
              payload: { bookingRef: "ORD-V16", detail: { a: 1, b: 2 } },
            },
          ],
        });
        const armed = await h.presentAndArm(proposalRef);
        if (!armed.ok) throw new Error("expected armed");
        h.getProposal(proposalRef)!.payload = stored;
        const bind = vi
          .spyOn(h.repository, "bindIntentResource")
          .mockResolvedValue(undefined as never);
        const link = vi
          .spyOn(h.repository, "upsertCallResourceLink")
          .mockResolvedValue(undefined as never);
        const event = vi
          .spyOn(h.repository, "appendApplicationEvent")
          .mockResolvedValue(undefined as never);
        const ports = new VoiceDomainToolPorts(
          new VoiceHandoffToolPorts(h.repository, {} as never),
          undefined,
          undefined,
          {
            sessions: {} as never,
            repository: h.repository,
            contacts: {} as never,
            drafts: {} as never,
            confirmation: h.service,
            credential: "cred",
          },
          undefined,
          undefined,
          domain,
        );
        const result = await ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: proposalRef, decision: "confirm" },
          },
          {
            claims: makeClaims(sid),
            trustedContext: armed.trustedWithEvidence,
            authorizedOrderIds: ["ORD-V16"],
            verifiedCallScope: {
              lineBindingId: "line-1",
              resourceScope: { brandId: "brand-1", runtimeMapping: {} },
            },
            signal: new AbortController().signal,
          },
        );
        return { h, result, bind, link, event };
      }

      it("rejects a changed payload before any domain work", async () => {
        // Any domain service the effect reaches for is recorded.
        const touched: string[] = [];
        const domain = new Proxy(
          {},
          {
            get(_, key) {
              touched.push(String(key));
              return undefined;
            },
          },
        );
        const { h, result, bind, link, event } = await confirmWithStoredPayload(
          { bookingRef: "ORD-V16", detail: { a: 1, b: 3 } },
          domain,
        );
        expect(voiceToolExecutionResultSchema.parse(result)).toMatchObject({
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
          error_message: expect.stringContaining("雜湊不一致"),
        });
        expect(touched).toEqual([]);
        expect(link).not.toHaveBeenCalled();
        expect(bind.mock.calls.map(([input]) => input.status)).toEqual([
          "failed",
        ]);
        expect(event.mock.calls.map(([input]) => input.eventType)).toEqual([
          `${effect}_failed`,
        ]);
        expect(h.getProposal(proposalRef)?.status).toBe(
          "awaiting_confirmation",
        );
        expect(h.getConfirmations().map((c) => c.state)).toEqual([
          "awaiting_answer",
        ]);
      });

      it("accepts the same payload when storage reorders its keys", async () => {
        // With no domain services, the effect's own unavailable result shows
        // that the hash gate let the proposal through.
        const { result } = await confirmWithStoredPayload(
          { detail: { b: 2, a: 1 }, bookingRef: "ORD-V16" },
          {},
        );
        expect(result.error_message).toMatch(/unavailable/i);
      });
    },
  );

  it("rolls back on commit failure and distinguishes OPERATION_PENDING vs durable receipt recovery on consumed proposals (VA-R07)", async () => {
    // 1. Crash on COMMIT rolls back consumed state so retry succeeds cleanly.
    const h1 = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c6-tx",
      proposals: [{ proposalRef: "prop_c6_tx", effect: "create_booking" }],
    });
    const armed1 = await h1.presentAndArm("prop_c6_tx");
    if (!armed1.ok) throw new Error("expected armed1");
    h1.setFailNextCommit(true);
    const onConfirmed1 = vi.fn(async () => ({ orderId: "ORD-TX-1" }));

    await expect(
      h1.service.respondToProposalConfirmation({
        voiceSessionId: "vs-c6-tx",
        proposalRef: "prop_c6_tx",
        decision: "confirm",
        trustedContext: armed1.trustedWithEvidence,
        onConfirmed: onConfirmed1,
      }),
    ).rejects.toThrow("simulated commit failure");
    expect(h1.getProposal("prop_c6_tx")?.status).toBe("awaiting_confirmation");

    const retry1 = await h1.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c6-tx",
      proposalRef: "prop_c6_tx",
      decision: "confirm",
      trustedContext: armed1.trustedWithEvidence,
      onConfirmed: onConfirmed1,
    });
    expect(retry1).toMatchObject({
      ok: true,
      status: "accepted",
      executionResult: { orderId: "ORD-TX-1" },
    });

    // 2. Pre-existing consumed proposal with NO durable receipt -> OPERATION_PENDING (never CONFIRMATION_NOT_ARMED).
    const h2 = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c6-rec",
      proposals: [
        {
          proposalRef: "prop_c6_consumed",
          effect: "create_booking",
          status: "consumed",
        },
      ],
    });
    h2.seedConfirmation({
      confirmation_id: "conf-c6-1",
      voice_session_id: "vs-c6-rec",
      intent_id: "intent_prop_c6_consumed",
      proposal_id: "prop_id_prop_c6_consumed",
      state: "consumed",
      created_at: "2026-12-08T06:00:00.000Z",
    });
    const onConfirmed2 = vi.fn();

    const pending = await h2.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c6-rec",
      proposalRef: "prop_c6_consumed",
      decision: "confirm",
      trustedContext: makeTrustedContext("vs-c6-rec"),
      onConfirmed: onConfirmed2,
    });
    expect(pending).toMatchObject({
      ok: false,
      errorCode: "OPERATION_PENDING",
    });
    expect(onConfirmed2).not.toHaveBeenCalled();

    // Once durable receipt is visible in repository, replay recovers without re-executing onConfirmed.
    h2.seedDurableReceipt("op_prop_c6_consumed", "ORD-RECOVERED-1");
    const recovered = await h2.service.respondToProposalConfirmation({
      voiceSessionId: "vs-c6-rec",
      proposalRef: "prop_c6_consumed",
      decision: "confirm",
      trustedContext: makeTrustedContext("vs-c6-rec"),
      onConfirmed: onConfirmed2,
    });
    expect(recovered).toMatchObject({
      ok: true,
      status: "accepted",
      idempotentReplay: true,
      confirmationId: "conf-c6-1",
      recoveredReceipt: { resourceRef: "ORD-RECOVERED-1" },
    });
    expect(onConfirmed2).not.toHaveBeenCalled();
  });

  it("recovers committed durable receipt through VoiceDomainToolPorts on post-commit replay with zero double execution (VA-R07)", async () => {
    const h = makeConfirmationSqlHarness({
      voiceSessionId: "vs-c7",
      proposals: [
        {
          proposalRef: "prop_c7",
          effect: "create_booking",
          status: "consumed",
        },
      ],
    });
    h.seedConfirmation({
      confirmation_id: "conf-c7-1",
      voice_session_id: "vs-c7",
      intent_id: "intent_prop_c7",
      proposal_id: "prop_id_prop_c7",
      state: "consumed",
      created_at: "2026-12-08T06:00:00.000Z",
    });
    h.seedDurableReceipt("op_prop_c7", "ORD-777", "create_booking");

    const createVoiceOrder = vi.fn();
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(h.repository, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        repository: h.repository,
        contacts: {} as never,
        drafts: {} as never,
        confirmation: h.service,
        credential: "cred",
      },
      undefined,
      undefined,
      {
        ownedMobility: { createVoiceOrder } as unknown as OwnedMobilityService,
      },
    );

    const replay = await ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop_c7", decision: "confirm" },
      },
      {
        claims: makeClaims("vs-c7"),
        trustedContext: makeTrustedContext("vs-c7"),
        authorizedOrderIds: [],
        verifiedCallScope: {
          lineBindingId: "line-1",
          resourceScope: { brandId: "brand-1", runtimeMapping: {} },
        },
        signal: new AbortController().signal,
      },
    );
    expect(replay.outcome).toBe("ok");
    expect(replay.data).toMatchObject({
      effect: "create_booking",
      booking_ref: "ORD-777",
      idempotent_replay: true,
      receipt_status: "succeeded",
    });
    expect(createVoiceOrder).not.toHaveBeenCalled();
  });

  it("formal VoiceConfirmationService.respondToProposalConfirmation rolls back atomically on onConfirmed throw and recovers receipt on replay (VA-C09, VA-R07)", async () => {
    let confirmationState = "awaiting_answer";
    let proposalStatus = "awaiting_confirmation";
    let activeConfirmationId: string | null = "conf-sql-1";
    let txConfirmationState = confirmationState;
    let txProposalStatus = proposalStatus;
    let txActiveConfirmationId: string | null = activeConfirmationId;
    let receiptCommitted = false;
    const txEvents: string[] = [];

    let playbackMeta = { playbackSequence: 0, playbackGeneration: 0 };
    const client = {
      async query(sql: string, values: readonly unknown[] = []) {
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("awaiting_answer")
        ) {
          playbackMeta = {
            playbackSequence: Number(values[2]),
            playbackGeneration: Number(values[3]),
          };
          txConfirmationState = "awaiting_answer";
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ confirmation_id: "conf-sql-1" }],
          };
        }
        const trimmed = sql.trim();
        if (trimmed === "BEGIN") {
          txEvents.push("BEGIN");
          txConfirmationState = confirmationState;
          txProposalStatus = proposalStatus;
          txActiveConfirmationId = activeConfirmationId;
          return {
            command: "BEGIN",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (trimmed === "COMMIT") {
          txEvents.push("COMMIT");
          confirmationState = txConfirmationState;
          proposalStatus = txProposalStatus;
          activeConfirmationId = txActiveConfirmationId;
          return {
            command: "COMMIT",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (trimmed === "ROLLBACK") {
          txEvents.push("ROLLBACK");
          return {
            command: "ROLLBACK",
            rowCount: 0,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (
          sql.includes(
            "FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          )
        ) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ voice_session_id: values[0] }],
          };
        }
        if (sql.includes("FROM voice.session WHERE voice_session_id = $1")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                voice_session_id: "vs-sql-1",
                call_id: "call-sql-1",
                provider_account_id: "acct-1",
                resource_scope_id: "scope-1",
                line_binding_id: "line-sql-1",
                control_owner: "ai",
                dialog_state: "confirming",
                media_state: "active",
                confirmation_state: txConfirmationState,
                commit_status: "none",
                conversation_mode: "active",
                active_confirmation_id: txActiveConfirmationId,
                session_version: 2,
                lease_epoch: 1,
                input_epoch: 1,
                last_resolved_input_epoch: 1,
                last_applied_control_sequence: 10,
                pending_input: false,
                created_at: "2026-12-08T06:00:00.000Z",
                updated_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("FROM voice.proposal WHERE proposal_ref = $1")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                proposal_id: "prop-id-sql-1",
                proposal_ref: "prop-sql-1",
                voice_session_id: "vs-sql-1",
                intent_id: "intent-sql-1",
                task_ref: "task-sql-1",
                operation_ref: "op-sql-1",
                proposal_version: 1,
                effect: "change_booking",
                resource_refs: ["ORD-1"],
                payload: {},
                payload_hash: "a".repeat(64),
                resource_versions: { "ORD-1": "3" },
                policy_version: "v2026.12.07",
                identity_grant_ref: null,
                location_evidence_refs: [],
                amount_minor: null,
                currency: null,
                amount_basis: null,
                authoritative_readback: "請確認變更訂單 ORD-1",
                readback_version: "v1",
                confirmation_purpose: "change_booking",
                status: txProposalStatus,
                expires_at: "2099-12-08T06:10:00.000Z",
                created_at: "2026-12-08T06:00:00.000Z",
                updated_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (
          sql.includes("FROM voice.intent AS i") &&
          sql.includes("i.operation_ref = $2")
        ) {
          return {
            command: "SELECT",
            rowCount: receiptCommitted ? 1 : 0,
            oid: 0,
            fields: [],
            rows: receiptCommitted
              ? [
                  {
                    intent_id: "intent-sql-1",
                    task_ref: "task-sql-1",
                    operation_ref: "op-sql-1",
                    action: "change_booking",
                    effect: "change_booking",
                    target_resource_type: "order",
                    target_resource_ref: "ORD-1",
                    bound_order_id: "ORD-1",
                    intent_status: "committed",
                    intent_updated_at: "2026-12-08T06:00:05.000Z",
                    command_id: "cmd-sql-1",
                    brand_id: "brand-1",
                    call_id: "call-sql-1",
                    receipt_status: "succeeded",
                    order_id: "ORD-1",
                    result_version: 2,
                    error_code: null,
                    receipt_updated_at: "2026-12-08T06:00:05.000Z",
                  },
                ]
              : [],
          };
        }
        if (
          sql.includes("FROM voice.confirmation") &&
          sql.includes(
            "state IN ('readback_playing', 'awaiting_answer', 'accepted')",
          )
        ) {
          if (
            !["readback_playing", "awaiting_answer", "accepted"].includes(
              txConfirmationState,
            )
          ) {
            return {
              command: "SELECT",
              rowCount: 0,
              oid: 0,
              fields: [],
              rows: [],
            };
          }
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                confirmation_id: "conf-sql-1",
                voice_session_id: "vs-sql-1",
                intent_id: "intent-sql-1",
                draft_version: 0,
                action: "change_booking",
                confirmation_method: "speech_llm",
                snapshot_hash: "a".repeat(64),
                readback_playback_id: "pb-sql-1",
                input_epoch: 1,
                media_epoch: 0,
                control_sequence: 10,
                lease_epoch: 1,
                evidence: { armedAtInputEpoch: 0 },
                state: txConfirmationState,
                expires_at: "2099-12-08T06:10:00.000Z",
                proposal_id: "prop-id-sql-1",
                confirmation_purpose: "change_booking",
                playback_generation: playbackMeta.playbackGeneration,
                armed_after_playback_seq: playbackMeta.playbackSequence,
                created_at: "2026-12-08T06:00:00.000Z",
              },
            ],
          };
        }
        if (
          sql.includes("SELECT confirmation_id") &&
          sql.includes("FROM voice.confirmation") &&
          sql.includes("proposal_id = $2")
        ) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ confirmation_id: "conf-sql-1" }],
          };
        }
        if (
          sql.includes("UPDATE voice.confirmation") &&
          sql.includes("SET state = 'consumed'")
        ) {
          txConfirmationState = "consumed";
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (sql.includes("UPDATE voice.proposal SET status = $2")) {
          txProposalStatus = String(values[1]);
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (
          sql.includes("UPDATE voice.session") &&
          sql.includes("confirmation_state = 'consumed'")
        ) {
          txActiveConfirmationId = null;
          return {
            command: "UPDATE",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [],
          };
        }
        if (sql.includes("FROM voice.line_binding")) {
          return {
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [
              {
                line_binding_id: String(values[0] ?? "line-sql-1"),
                dnis: "0255501001",
                brand_id: "brand-1",
              },
            ],
          };
        }
        if (sql.includes("FROM admin.feature_flags")) {
          return sql.includes("ANY($1")
            ? { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] }
            : {
                command: "SELECT",
                rowCount: 1,
                oid: 0,
                fields: [],
                rows: [{ enabled: false }],
              };
        }
        return { command: "SELECT", rowCount: 0, oid: 0, fields: [], rows: [] };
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

    const callerEvidence = await captureR03CallerEvidence(
      "vs-sql-1",
      "conf-sql-1",
      (meta) =>
        service.markProposalReadbackCompleted({
          voiceSessionId: "vs-sql-1",
          confirmationId: "conf-sql-1",
          ...meta,
        }),
    );
    txEvents.length = 0;
    const trustedContext = {
      ...makeTrustedContext("vs-sql-1"),
      ...callerEvidence,
    };

    // 1. onConfirmed throws (VA-C09 version conflict) -> SQL ROLLBACK restores awaiting_answer / awaiting_confirmation.
    await expect(
      service.respondToProposalConfirmation({
        voiceSessionId: "vs-sql-1",
        proposalRef: "prop-sql-1",
        decision: "confirm",
        trustedContext,
        onConfirmed: async () => {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "Version conflict",
          );
        },
      }),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
    expect(txEvents).toEqual(["BEGIN", "ROLLBACK"]);
    expect(confirmationState).toBe("awaiting_answer");
    expect(proposalStatus).toBe("awaiting_confirmation");
    expect(activeConfirmationId).toBe("conf-sql-1");

    // 2. Retry succeeds and commits atomically inside one SQL transaction.
    const onConfirmedSpy = vi.fn(async () => {
      receiptCommitted = true;
      return { orderId: "ORD-1" };
    });
    const accepted = await service.respondToProposalConfirmation({
      voiceSessionId: "vs-sql-1",
      proposalRef: "prop-sql-1",
      decision: "confirm",
      trustedContext,
      onConfirmed: onConfirmedSpy,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.status).toBe("accepted");
      expect(accepted.executionResult).toEqual({ orderId: "ORD-1" });
    }
    expect(txEvents).toEqual(["BEGIN", "ROLLBACK", "BEGIN", "COMMIT"]);
    expect(confirmationState).toBe("consumed");
    expect(proposalStatus).toBe("consumed");
    expect(onConfirmedSpy).toHaveBeenCalledTimes(1);

    // 3. Replaying confirm recovers existing durable receipt without re-running onConfirmed.
    const replay = await service.respondToProposalConfirmation({
      voiceSessionId: "vs-sql-1",
      proposalRef: "prop-sql-1",
      decision: "confirm",
      trustedContext,
      onConfirmed: onConfirmedSpy,
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.status).toBe("accepted");
      expect(replay.confirmationId).toBe("conf-sql-1");
    }
    expect(onConfirmedSpy).toHaveBeenCalledTimes(1);
  });
});
