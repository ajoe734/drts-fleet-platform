import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceCapabilityTokenClaims,
  type VoiceProposalEffect,
} from "@drts/contracts";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { fixture as rebookFixture } from "../voice-w7-rebook-preflight-20261212/fixture";

const DEFAULT_SCOPE_ID = "scope-atomic-1";
const DEFAULT_BRAND_ID = "brand-atomic-1";
const DEFAULT_ORDER_ID = "ord_atomic_1";

type Row = Record<string, unknown>;

interface SingleEffectHarnessOptions {
  effect: VoiceProposalEffect;
  payload?: Record<string, unknown>;
  confirmationPurpose?: string;
  identityGrantRef?: string | null;
  finalizeThrows?: string;
  runtimeMapping?: Record<string, unknown>;
}

function makeBaseOrder(orderId = DEFAULT_ORDER_ID): OwnedOrderRecord {
  const now = "2026-12-25T10:00:00.000Z";
  return {
    orderId,
    brandId: DEFAULT_BRAND_ID,
    callId: "call_atomic",
    voiceSessionId: "vs_atomic",
    status: "created",
    aggregateVersion: 1,
    timingMode: "on_demand",
    serviceProductCode: "taxi_realtime",
    cancellationFeeMinor: 0,
    passenger: { name: "Test Passenger", phone: "0912345678" },
    pickup: {
      address: "台北市信義區市府路1號",
      normalizedAddress: "台北市信義區市府路1號",
      lat: 25.0375,
      lng: 121.5637,
    },
    dropoff: {
      address: "台北市中正區北平西路3號",
      normalizedAddress: "台北市中正區北平西路3號",
      lat: 25.0478,
      lng: 121.517,
    },
    bookingQualification: {
      scopeId: DEFAULT_SCOPE_ID,
      scopeVersion: 7,
      brandId: DEFAULT_BRAND_ID,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      timingMode: "on_demand",
      qualifiedAt: now,
    },
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 1,
      luggageSize: "standard",
      requiredCapabilities: [],
      validationReference: "val_atomic_1",
    },
    createdAt: now,
    updatedAt: now,
  } as unknown as OwnedOrderRecord;
}

function makeResolvedStop(
  ref: string,
  address: string,
  lat: number,
  lng: number,
) {
  return {
    rawText: address,
    selectedCandidateId: `cand_${ref}`,
    entranceId: null,
    resolutionVersion: "v1",
    validUntil: new Date(Date.now() + 600_000).toISOString(),
    address: {
      address,
      normalizedAddress: address,
      lat,
      lng,
      geocodeConfidence: "exact" as const,
      resolvedAt: new Date().toISOString(),
      coordinateSource: "provider_candidate" as const,
    },
  };
}

function makeSingleEffectHarness(options: SingleEffectHarnessOptions) {
  const sid = `vs_atomic_${options.effect}_${randomUUID().slice(0, 8)}`;
  const callId = `call_${sid}`;
  const proposalRef = `prop_${options.effect}`;
  const proposalId = `pid_${options.effect}`;
  const intentId = `int_${options.effect}`;
  const taskRef = `task_${options.effect}`;
  const operationRef = `op_${options.effect}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 300_000).toISOString();

  const payload: Record<string, unknown> = {
    ...(options.payload ?? { bookingRef: DEFAULT_ORDER_ID }),
    ...(options.effect === "create_booking"
      ? { scopeOwner: { brandId: DEFAULT_BRAND_ID, operatingUnitId: null } }
      : {}),
  };
  const payloadHash = computePayloadHash(payload);

  const session: Row = {
    voice_session_id: sid,
    call_id: callId,
    provider_account_id: "acct-atomic",
    resource_scope_id: DEFAULT_SCOPE_ID,
    line_binding_id: "line-atomic-1",
    route_profile_version: 1,
    control_owner: "ai",
    dialog_state: "confirming",
    media_state: "active",
    confirmation_state: "none",
    commit_status: "none",
    conversation_mode: "active",
    active_confirmation_id: null,
    session_version: 1,
    lease_epoch: 1,
    input_epoch: 1,
    last_resolved_input_epoch: 1,
    last_applied_control_sequence: 1,
    pending_input: false,
    created_at: now,
    updated_at: now,
  };

  let order = makeBaseOrder(DEFAULT_ORDER_ID);
  const createdOrders: OwnedOrderRecord[] = [];
  const receipts: Row[] = [];
  const audits: Row[] = [];
  const links: Row[] = [];
  const events: Array<{
    eventRef: string;
    voiceSessionId: string;
    eventSequence: number;
    taskRef: string | null;
    operationRef: string | null;
    resourceVersion: string | null;
    causationRef: string | null;
    eventType: string;
    publicProjection: Record<string, unknown>;
    occurredAt: string;
    txPassed: boolean;
    inTransaction: boolean;
  }> = [];
  const intents = new Map<string, Row>([
    [
      intentId,
      {
        intent_id: intentId,
        voice_session_id: sid,
        action:
          options.effect === "create_booking"
            ? "create_owned_order"
            : options.effect,
        task_ref: taskRef,
        operation_ref: operationRef,
        effect: options.effect,
        target_resource_type:
          options.effect === "schedule_callback"
            ? "callback"
            : options.effect === "create_customer_case" ||
                options.effect === "append_customer_case" ||
                options.effect === "submit_refund_review"
              ? "customer_case"
              : options.effect === "execute_policy_refund"
                ? "refund"
                : "order",
        target_resource_ref: null,
        bound_order_id: null,
        status: "drafting",
        current_draft_version: 1,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);
  const proposals = new Map<string, Row>([
    [
      proposalRef,
      {
        proposal_id: proposalId,
        proposal_ref: proposalRef,
        voice_session_id: sid,
        intent_id: intentId,
        task_ref: taskRef,
        operation_ref: operationRef,
        proposal_version: 1,
        effect: options.effect,
        resource_refs: [DEFAULT_ORDER_ID],
        payload,
        payload_hash: payloadHash,
        resource_versions: {},
        policy_version: "v2026.12.25",
        identity_grant_ref: options.identityGrantRef ?? null,
        location_evidence_refs:
          options.effect === "create_booking"
            ? ["loc_pickup", "loc_dropoff"]
            : [],
        amount_minor:
          options.effect === "cancel_booking"
            ? 0
            : options.effect === "execute_policy_refund"
              ? 100
              : null,
        amount_currency:
          options.effect === "execute_policy_refund" ? "TWD" : null,
        amount_basis:
          options.effect === "execute_policy_refund" ? "fixed" : null,
        authoritative_readback: "請確認此操作。",
        readback_version: "v1",
        confirmation_purpose: options.confirmationPurpose ?? options.effect,
        status: "prepared",
        expires_at: expiresAt,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);
  const confirmations = new Map<string, Row>();
  const grants: Row[] = [
    {
      grantId: "grant-order-1",
      grantRef: "grant-order-1",
      voiceSessionId: sid,
      purpose: "order_access",
      actorRole: "passenger",
      allowedResourceRefs: [DEFAULT_ORDER_ID],
      expiresAt,
      revokedAt: null,
    },
    {
      grantId: "grant-refund-1",
      grantRef: "grant-refund-1",
      voiceSessionId: sid,
      purpose: "refund_access",
      actorRole: "passenger",
      allowedResourceRefs: [DEFAULT_ORDER_ID],
      expiresAt,
      revokedAt: null,
    },
    {
      grantId: "grant-cb-1",
      grantRef: "grant-cb-1",
      voiceSessionId: sid,
      purpose: "callback_contact",
      actorRole: "passenger",
      contactRef: "contact_cb_1",
      maskedDestination: "0912****78",
      allowedResourceRefs: ["contact_cb_1"],
      expiresAt,
      revokedAt: null,
    },
  ];
  const callbackEvents = [
    {
      applicationEventId: "evt_cb_seed",
      eventRef: "evt_cb_verified_1",
      voiceSessionId: sid,
      eventSequence: 1,
      taskRef: null,
      operationRef: "contact_cb_1",
      handoffRef: null,
      resourceVersion: null,
      causationRef: null,
      eventType: "callback_contact_verified",
      publicProjection: {
        contact_ref: "contact_cb_1",
        grant_ref: "grant-cb-1",
        sealed_payload: null,
      },
      occurredAt: now,
      createdAt: now,
    },
  ];

  let failCompletionEvent: string | null = null;
  let killSwitchStopped = false;
  let activeTxDepth = 0;
  let activeTxObj: { query: ReturnType<typeof vi.fn> } | null = null;
  const finalizeCalls: string[] = [];

  const finalize = vi.fn(async () => {
    finalizeCalls.push("called");
    if (options.finalizeThrows) {
      throw new Error(options.finalizeThrows);
    }
  });

  const makeTx = () => ({
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (
        /^(RELEASE )?SAVEPOINT voice_kill_switch_check$/.test(sql) ||
        sql === "ROLLBACK TO SAVEPOINT voice_kill_switch_check"
      ) {
        return { rows: [] };
      }
      if (sql.includes("FROM voice.line_binding")) {
        return {
          rows: [
            {
              line_binding_id: String(values[0] ?? "line-atomic-1"),
              dnis: "0255501001",
              brand_id: DEFAULT_BRAND_ID,
            },
          ],
        };
      }
      if (sql.includes("FROM admin.feature_flags")) {
        return {
          rows: sql.includes("ANY($1") ? [] : [{ enabled: killSwitchStopped }],
        };
      }
      if (sql.includes("SELECT voice_session_id FROM voice.session")) {
        return { rows: [{ voice_session_id: sid }] };
      }
      if (sql.includes("INSERT INTO voice.confirmation")) {
        const confirmationId = String(values[0]);
        const row: Row = {
          confirmation_id: confirmationId,
          voice_session_id: sid,
          intent_id: values[2],
          draft_version: values[3],
          action: values[4],
          confirmation_method: "speech_llm",
          snapshot_hash: values[5],
          readback_playback_id: values[6],
          input_epoch: values[7],
          lease_epoch: values[9],
          evidence: JSON.parse(String(values[10] ?? "{}")),
          state: "readback_playing",
          expires_at: values[11],
          proposal_id: values[12],
          confirmation_purpose: values[13],
          playback_generation: values[14],
          created_at: now,
          updated_at: now,
        };
        confirmations.set(confirmationId, row);
        return { rows: [row] };
      }
      if (sql.includes("UPDATE voice.session")) {
        if (sql.includes("active_confirmation_id = NULL")) {
          session.active_confirmation_id = null;
        } else if (sql.includes("active_confirmation_id")) {
          session.active_confirmation_id = String(values[1]);
        }
        if (sql.includes("confirmation_state = 'consumed'")) {
          session.confirmation_state = "consumed";
        } else if (sql.includes("confirmation_state = 'awaiting_answer'")) {
          session.confirmation_state = "awaiting_answer";
        } else if (sql.includes("confirmation_state = 'readback_playing'")) {
          session.confirmation_state = "readback_playing";
        }
        if (sql.includes("session_version = session_version + 1")) {
          session.session_version = Number(session.session_version) + 1;
        }
        return { rows: [session] };
      }
      if (sql.includes("UPDATE voice.confirmation")) {
        const row = confirmations.get(String(values[0]));
        if (!row) return { rows: [] };
        if (sql.includes("SET state = 'awaiting_answer'")) {
          row.state = "awaiting_answer";
          row.armed_after_playback_seq = values[2];
          row.playback_generation = values[3];
          row.evidence = {
            ...(row.evidence as Row),
            armedAtInputEpoch: session.input_epoch,
          };
          return { rows: [row] };
        }
        if (sql.includes("SET state = 'consumed'")) {
          row.state = "consumed";
          row.decision = "confirm";
          row.source_utterance_refs = JSON.parse(String(values[1] ?? "[]"));
          row.confirmed_at = values[2];
          return { rows: [row] };
        }
        return { rows: [row] };
      }
      if (
        sql.includes("SELECT confirmation_id") &&
        sql.includes("FROM voice.confirmation")
      ) {
        const matched = [...confirmations.values()].filter(
          (c) =>
            c.voice_session_id === values[0] &&
            c.proposal_id === values[1] &&
            (sql.includes("state = 'awaiting_answer'")
              ? c.state === "awaiting_answer"
              : true),
        );
        return { rows: matched };
      }
      if (sql.includes("INSERT INTO voice.command_receipt")) {
        const receipt = {
          command_id: values[0],
          intent_id: values[1],
          brand_id: values[2],
          call_id: values[3],
          action: "create_owned_order",
          payload_hash: values[4],
          status: "succeeded",
          order_id: values[5],
        };
        receipts.push(receipt);
        return { rows: [{ command_id: values[0] }] };
      }
      if (sql.includes("SELECT command_id FROM voice.command_receipt")) {
        return { rows: receipts.map((r) => ({ command_id: r.command_id })) };
      }
      if (sql.includes("INSERT INTO voice.booking_audit_intent")) {
        audits.push({
          commandId: values[0],
          orderId: values[1],
          record: values[2],
        });
        return { rows: [] };
      }
      if (sql.includes("SELECT 1 FROM voice.proposal")) {
        return { rows: [] };
      }
      return { rows: [] };
    }),
  });

  const mapSession = (s: Row) => ({
    voiceSessionId: String(s.voice_session_id),
    callId: String(s.call_id),
    providerAccountId: String(s.provider_account_id),
    resourceScopeId: String(s.resource_scope_id),
    lineBindingId: String(s.line_binding_id),
    routeProfileVersion: Number(s.route_profile_version),
    controlOwner: String(s.control_owner),
    dialogState: String(s.dialog_state),
    mediaState: String(s.media_state),
    confirmationState: String(s.confirmation_state),
    commitStatus: String(s.commit_status),
    conversationMode: String(s.conversation_mode),
    activeConfirmationId: s.active_confirmation_id
      ? String(s.active_confirmation_id)
      : null,
    sessionVersion: Number(s.session_version),
    leaseEpoch: Number(s.lease_epoch),
    inputEpoch: Number(s.input_epoch),
    lastResolvedInputEpoch: Number(s.last_resolved_input_epoch),
    lastAppliedControlSequence: Number(s.last_applied_control_sequence),
    pendingInput: Boolean(s.pending_input),
  });

  const mapProposal = (p: Row) => ({
    proposalId: String(p.proposal_id),
    proposalRef: String(p.proposal_ref),
    voiceSessionId: String(p.voice_session_id),
    intentId: String(p.intent_id),
    taskRef: String(p.task_ref),
    operationRef: String(p.operation_ref),
    proposalVersion: Number(p.proposal_version),
    effect: p.effect as VoiceProposalEffect,
    resourceRefs: p.resource_refs as string[],
    payload: p.payload as Record<string, unknown>,
    payloadHash: String(p.payload_hash),
    resourceVersions: p.resource_versions as Record<string, string>,
    policyVersion: String(p.policy_version),
    identityGrantRef: p.identity_grant_ref
      ? String(p.identity_grant_ref)
      : null,
    locationEvidenceRefs: p.location_evidence_refs as string[],
    amountMinor: p.amount_minor === null ? null : Number(p.amount_minor),
    amountCurrency: p.amount_currency ? String(p.amount_currency) : null,
    amountBasis: p.amount_basis ? String(p.amount_basis) : null,
    authoritativeReadback: String(p.authoritative_readback),
    readbackVersion: String(p.readback_version),
    confirmationPurpose: String(p.confirmation_purpose),
    status: String(p.status),
    expiresAt: String(p.expires_at),
  });

  const repo = {
    isEnabled: () => true,
    withTransaction: async <T>(
      work: (tx: unknown) => Promise<T>,
    ): Promise<T> => {
      const snapshot = structuredClone({
        session,
        order,
        createdOrders,
        receipts,
        audits,
        links,
        events,
        intents: [...intents.entries()],
        proposals: [...proposals.entries()],
        confirmations: [...confirmations.entries()],
      });
      const tx = makeTx();
      activeTxDepth += 1;
      activeTxObj = tx;
      try {
        return await work(tx);
      } catch (err) {
        Object.assign(session, snapshot.session);
        order = snapshot.order;
        createdOrders.splice(
          0,
          createdOrders.length,
          ...snapshot.createdOrders,
        );
        receipts.splice(0, receipts.length, ...snapshot.receipts);
        audits.splice(0, audits.length, ...snapshot.audits);
        links.splice(0, links.length, ...snapshot.links);
        events.splice(0, events.length, ...snapshot.events);
        intents.clear();
        for (const [k, v] of snapshot.intents) intents.set(k, v);
        proposals.clear();
        for (const [k, v] of snapshot.proposals) proposals.set(k, v);
        confirmations.clear();
        for (const [k, v] of snapshot.confirmations) confirmations.set(k, v);
        throw err;
      } finally {
        activeTxDepth -= 1;
        activeTxObj = null;
      }
    },
    findSessionById: vi.fn(async () => mapSession(session)),
    findIntentById: vi.fn(async (id: string) => {
      const i = intents.get(id);
      if (!i) return null;
      return {
        intentId: String(i.intent_id),
        voiceSessionId: String(i.voice_session_id),
        action: String(i.action),
        taskRef: String(i.task_ref),
        operationRef: String(i.operation_ref),
        effect: i.effect as VoiceProposalEffect,
        targetResourceType: i.target_resource_type
          ? String(i.target_resource_type)
          : null,
        targetResourceRef: i.target_resource_ref
          ? String(i.target_resource_ref)
          : null,
        boundOrderId: i.bound_order_id ? String(i.bound_order_id) : null,
        status: String(i.status),
        currentDraftVersion: Number(i.current_draft_version),
      };
    }),
    findProposalByRef: vi.fn(async (ref: string) => {
      const p = proposals.get(ref);
      return p ? mapProposal(p) : null;
    }),
    updateProposalStatus: vi.fn(async (id: string, status: string) => {
      for (const p of proposals.values()) {
        if (p.proposal_id === id) p.status = status;
      }
    }),
    findActiveSessionConfirmation: vi.fn(async () => {
      const id = session.active_confirmation_id;
      const c = id ? confirmations.get(String(id)) : undefined;
      if (!c) return null;
      return {
        confirmationId: String(c.confirmation_id),
        proposalId: String(c.proposal_id),
        confirmationPurpose: String(c.confirmation_purpose),
        state: String(c.state),
        evidence: c.evidence,
        armedAfterPlaybackSeq: c.armed_after_playback_seq ?? null,
        playbackGeneration: Number(c.playback_generation ?? 1),
      };
    }),
    findOperationReceiptByExecutionRef: vi.fn(
      async (_sid: string, opRef: string) => {
        const intent = [...intents.values()].find(
          (i) => i.operation_ref === opRef,
        );
        if (!intent) return null;
        const receipt = receipts.find((r) => r.intent_id === intent.intent_id);
        if (!receipt && intent.status !== "committed") return null;
        return {
          operationRef: String(intent.operation_ref),
          taskRef: String(intent.task_ref),
          effect: intent.effect as VoiceProposalEffect,
          state: "succeeded" as const,
          resourceRef: String(
            receipt?.order_id ??
              intent.target_resource_ref ??
              intent.bound_order_id ??
              "",
          ),
          updatedAt: now,
        };
      },
    ),
    findResourceScopeById: vi.fn(async () => ({
      scopeId: DEFAULT_SCOPE_ID,
      brandId: DEFAULT_BRAND_ID,
      version: 7,
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        voiceAutoRefundMaxMinor: 500,
        ...(options.runtimeMapping ?? {}),
      },
    })),
    findResolvedLocationByRef: vi.fn(async (_sid: string, ref: string) =>
      ref === "loc_pickup"
        ? makeResolvedStop("pickup", "台北市信義區市府路1號", 25.0375, 121.5637)
        : ref === "loc_dropoff"
          ? makeResolvedStop(
              "dropoff",
              "台北市中正區北平西路3號",
              25.0478,
              121.517,
            )
          : null,
    ),
    findReceiptByActionKey: vi.fn(async () => ({
      status: "succeeded",
      orderId: DEFAULT_ORDER_ID,
    })),
    listCallResourceLinks: vi.fn(async () =>
      links.map((l) => ({
        resourceType: l.resourceType,
        resourceRef: l.resourceRef,
        callId: l.callId,
        ownershipSource: l.ownershipSource ?? "receipt_bound",
      })),
    ),
    listActiveIdentityGrants: vi.fn(async (_sid: string, purpose?: string) =>
      purpose ? grants.filter((g) => g.purpose === purpose) : grants,
    ),
    bindIntentResource: vi.fn(async (input: Row) => {
      const intent = intents.get(String(input.intentId));
      if (intent) {
        if (input.boundOrderId !== undefined)
          intent.bound_order_id = input.boundOrderId;
        if (input.targetResourceRef !== undefined)
          intent.target_resource_ref = input.targetResourceRef;
        if (input.status !== undefined) intent.status = input.status;
      }
    }),
    upsertCallResourceLink: vi.fn(async (input: Row) => {
      links.push({ ...input });
    }),
    listApplicationEvents: vi.fn(async () => [
      ...callbackEvents,
      ...events.map((e) => ({
        applicationEventId: e.eventRef,
        eventRef: e.eventRef,
        voiceSessionId: e.voiceSessionId,
        eventSequence: e.eventSequence,
        taskRef: e.taskRef,
        operationRef: e.operationRef,
        handoffRef: null,
        resourceVersion: e.resourceVersion,
        causationRef: e.causationRef,
        eventType: e.eventType,
        publicProjection: e.publicProjection,
        occurredAt: e.occurredAt,
        createdAt: e.occurredAt,
      })),
    ]),
    appendApplicationEvent: vi.fn(
      async (
        input: {
          eventRef: string;
          voiceSessionId: string;
          taskRef?: string | null;
          operationRef?: string | null;
          resourceVersion?: string | null;
          causationRef?: string | null;
          eventType: string;
          publicProjection: Record<string, unknown>;
          occurredAt: string;
        },
        executor?: unknown,
      ) => {
        if (failCompletionEvent && input.eventType === failCompletionEvent) {
          throw new Error(`injected event write failure: ${input.eventType}`);
        }
        const record = {
          eventRef: input.eventRef,
          voiceSessionId: input.voiceSessionId,
          eventSequence: events.length + 1,
          taskRef: input.taskRef ?? null,
          operationRef: input.operationRef ?? null,
          resourceVersion: input.resourceVersion ?? null,
          causationRef: input.causationRef ?? null,
          eventType: input.eventType,
          publicProjection: structuredClone(input.publicProjection),
          occurredAt: input.occurredAt,
          txPassed: Boolean(executor) && executor === activeTxObj,
          inTransaction: activeTxDepth > 0,
        };
        events.push(record);
        return record;
      },
    ),
  } as unknown as VoiceBookingRepository;

  const drafts = {
    qualifyResolved: vi.fn(async () => ({
      bookingQualification: {
        ...order.bookingQualification,
        pickup: makeResolvedStop(
          "pickup",
          "台北市信義區市府路1號",
          25.0375,
          121.5637,
        ),
        dropoff: makeResolvedStop(
          "dropoff",
          "台北市中正區北平西路3號",
          25.0478,
          121.517,
        ),
      },
      bookingRequirements: {
        ...order.bookingRequirements,
        passengerContact: { name: "Test Passenger", phone: "0912345678" },
        luggageCount: Number(
          (options.payload?.changes as Row | undefined)?.luggage_count ?? 1,
        ),
      },
    })),
  };

  const confirmation = new VoiceConfirmationService(
    repo,
    {} as never,
    drafts as never,
  );

  const ownedMobility = {
    getOrderForRead: vi.fn(async () => structuredClone(order)),
    createVoiceOrder: vi.fn(async (created: OwnedOrderRecord) => {
      createdOrders.push(structuredClone(created));
      return created;
    }),
    commitVoiceOrderMutation: vi.fn(
      async (
        _orderId: string,
        _reason: string,
        mutator: (
          current: OwnedOrderRecord,
          version: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const { order: next } = mutator(
          structuredClone(order),
          order.aggregateVersion ?? 1,
        );
        order = {
          ...next,
          aggregateVersion: (order.aggregateVersion ?? 1) + 1,
        };
        return { order: structuredClone(order), finalize };
      },
    ),
    cancelOwnedOrder: vi.fn(
      async (
        orderId: string,
        _input: unknown,
        _actor: unknown,
        opts?: { verifyAggregatePrecondition?: (o: OwnedOrderRecord) => void },
      ) => {
        opts?.verifyAggregatePrecondition?.(structuredClone(order));
        order = {
          ...order,
          orderId,
          status: "cancelled",
          aggregateVersion: (order.aggregateVersion ?? 1) + 1,
        };
        return { order: structuredClone(order), finalize };
      },
    ),
  };

  const commands = {
    recordAuditAndEnqueue: vi.fn(
      async (_tx: unknown, commandId: string, orderId: string) => {
        audits.push({ commandId, orderId });
      },
    ),
    enqueue: vi.fn(async () => undefined),
  };

  const complaints = {
    createComplaintCase: vi.fn<
      (
        input: unknown,
        operationRef: string,
        opts?: unknown,
      ) => Promise<{ caseNo: string }>
    >(async () => ({
      caseNo: "CASE-ATOMIC-1",
    })),
    addComplaintCaseNote: vi.fn<
      (
        caseNo: string,
        input: unknown,
        operationRef: string,
        opts?: unknown,
      ) => Promise<{ caseNo: string }>
    >(async (caseNo) => ({ caseNo })),
  };

  const paymentRefund = {
    executeVoicePolicyRefund: vi.fn<
      (input: unknown) => Promise<{ refundId: string; amountMinor: number }>
    >(async () => ({
      refundId: "REF-ATOMIC-1",
      amountMinor: 100,
    })),
  };

  const callbacks = {
    createCallbackDurable: vi.fn(async () => ({
      task: { taskId: "CB-ATOMIC-1" },
    })),
  };

  const contacts = {
    bindConfirmedCallbackRecipient: vi.fn(async () => ({
      contactRef: "contact_cb_1",
      contactVersion: 1,
      maskedDestination: "0912****78",
    })),
  };

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repo, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository: {
        findAssertedCallerPhone: vi.fn(async () => "0912345678"),
      } as never,
      contacts: contacts as never,
      repository: repo,
      drafts: drafts as never,
      confirmation,
      credential: "test-cred",
      commands: commands as never,
    },
    undefined,
    undefined,
    {
      ownedMobility: ownedMobility as never,
      complaints: complaints as never,
      paymentRefund: paymentRefund as never,
      callbacks: callbacks as never,
    },
  );

  // For callback proposals in unit tests without encryption key, seed verified destination map
  if (options.effect === "schedule_callback") {
    vi.spyOn(
      ports as unknown as {
        verifiedCallbackDestination: () => Promise<unknown>;
      },
      "verifiedCallbackDestination",
    ).mockResolvedValue({
      phone: "0912345678",
      grantRef: "grant-cb-1",
      eventRef: "evt_cb_verified_1",
    });
  }
  if (options.effect === "append_customer_case") {
    links.push({
      voiceSessionId: sid,
      callId,
      intentId,
      resourceType: "customer_case",
      resourceRef: "CASE-EXISTING-1",
    });
  }
  if (
    options.effect === "cancel_booking" ||
    options.effect === "change_booking"
  ) {
    links.push({
      voiceSessionId: sid,
      callId,
      intentId: null,
      resourceType: "order",
      resourceRef: DEFAULT_ORDER_ID,
      ownershipSource: "receipt_bound",
    });
  }

  function makeClaims(): VoiceCapabilityTokenClaims {
    return {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: Math.floor(Date.now() / 1000) + 300,
      iat: Math.floor(Date.now() / 1000),
      servicePrincipalId: "voice-worker-principal",
      voiceSessionId: sid,
      resourceScopeId: DEFAULT_SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute", "order_read_bound"],
    };
  }

  async function makeCtx(
    executionRef: string,
    extra: Partial<TrustedExecutionContext> = {},
  ) {
    return {
      claims: makeClaims(),
      trustedContext: {
        voiceSessionId: sid,
        resourceScopeId: DEFAULT_SCOPE_ID,
        routeProfileVersion: 1,
        controlOwner: "ai" as const,
        leaseEpoch: 1,
        sessionVersion: Number(session.session_version),
        providerConnectionGeneration: 1,
        providerResponseId: "resp-1",
        providerCallId: "pcall-1",
        executionRef,
        sourceUtteranceRefs: ["utt-1"],
        inputEpoch: Number(session.input_epoch),
        lastProcessedInputSequence: 1,
        ...extra,
      },
      authorizedOrderIds: [DEFAULT_ORDER_ID],
      verifiedCallScope: {
        lineBindingId: "line-1",
        resourceScope: {
          brandId: DEFAULT_BRAND_ID,
          runtimeMapping: {
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
            voiceAutoRefundMaxMinor: 500,
            ...(options.runtimeMapping ?? {}),
          },
        },
      },
      signal: new AbortController().signal,
    };
  }

  async function arm() {
    const presentRes = await ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: proposalRef } },
      await makeCtx(`present_${randomUUID()}`),
    );
    expect(presentRes.outcome).toBe("ok");
    const confirmationId = String(presentRes.data.confirmation_id);
    const evidence = await captureR03CallerEvidence(
      sid,
      confirmationId,
      async (playback) =>
        confirmation.markProposalReadbackCompleted({
          voiceSessionId: sid,
          confirmationId,
          ...playback,
        }),
    );
    return evidence;
  }

  async function confirm(evidence: Partial<TrustedExecutionContext>) {
    return ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposalRef, decision: "confirm" },
      },
      await makeCtx(`confirm_${randomUUID()}`, evidence),
    );
  }

  return {
    sid,
    proposalRef,
    intentId,
    operationRef,
    repo,
    ports,
    finalize,
    finalizeCalls,
    complaints,
    paymentRefund,
    events,
    receipts,
    audits,
    links,
    createdOrders,
    intents,
    proposals,
    confirmations,
    session,
    getOrder: () => order,
    setFailCompletionEvent: (eventType: string | null) => {
      failCompletionEvent = eventType;
    },
    setKillSwitchStopped: (stopped: boolean) => {
      killSwitchStopped = stopped;
    },
    arm,
    confirm,
  };
}

describe("DEV-FIX-33FB7E2AE661340F completion event atomicity (unit)", () => {
  it("cancel_booking rolls back order, intent, and confirmation when completion event write fails, then retries once and replays cleanly", async () => {
    const h = makeSingleEffectHarness({
      effect: "cancel_booking",
      payload: {
        bookingRef: DEFAULT_ORDER_ID,
        expectedAggregateVersion: 1,
        feeKnown: true,
        reason: "caller_request",
      },
    });
    const evidence = await h.arm();
    h.setFailCompletionEvent("cancel_booking_completed");

    await expect(h.confirm(evidence)).rejects.toThrow(
      "injected event write failure: cancel_booking_completed",
    );
    expect(h.getOrder().status).toBe("created");
    expect(h.getOrder().aggregateVersion).toBe(1);
    expect(h.intents.get(h.intentId)?.status).toBe("drafting");
    expect(h.proposals.get(h.proposalRef)?.status).toBe(
      "awaiting_confirmation",
    );
    expect(h.finalize).not.toHaveBeenCalled();
    expect(h.events).toHaveLength(0);

    h.setFailCompletionEvent(null);
    const retried = await h.confirm(evidence);
    expect(retried).toMatchObject({
      outcome: "ok",
      data: {
        effect: "cancel_booking",
        booking_ref: DEFAULT_ORDER_ID,
        status: "cancelled",
        receipt_status: "succeeded",
      },
    });
    expect(h.getOrder().status).toBe("cancelled");
    expect(h.getOrder().aggregateVersion).toBe(2);
    expect(h.intents.get(h.intentId)?.status).toBe("committed");
    expect(h.finalize).toHaveBeenCalledTimes(1);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      eventType: "cancel_booking_completed",
      operationRef: h.operationRef,
      txPassed: true,
      inTransaction: true,
    });
    expect(h.events[0]?.publicProjection).toEqual(retried.data);

    const replay = await h.confirm(evidence);
    expect(replay).toMatchObject({
      outcome: "ok",
      data: { idempotent_replay: true, receipt_status: "succeeded" },
    });
    expect(h.events).toHaveLength(1);
    expect(h.finalize).toHaveBeenCalledTimes(1);
  });

  it("create_booking rolls back order, receipt, audit, link, and confirmation when completion event write fails, then retries once and replays cleanly", async () => {
    const h = makeSingleEffectHarness({
      effect: "create_booking",
      payload: {
        timing: { mode: "on_demand" },
        passenger_count: 1,
        luggage_count: 1,
        luggage_size: "standard",
        required_capabilities: [],
      },
    });
    const evidence = await h.arm();
    h.setFailCompletionEvent("create_booking_completed");

    await expect(h.confirm(evidence)).rejects.toThrow(
      "injected event write failure: create_booking_completed",
    );
    expect(h.createdOrders).toHaveLength(0);
    expect(h.receipts).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.links).toHaveLength(0);
    expect(h.intents.get(h.intentId)?.status).toBe("drafting");
    expect(h.proposals.get(h.proposalRef)?.status).toBe(
      "awaiting_confirmation",
    );
    expect(h.events).toHaveLength(0);

    h.setFailCompletionEvent(null);
    const retried = await h.confirm(evidence);
    expect(retried).toMatchObject({
      outcome: "ok",
      data: {
        effect: "create_booking",
        status: "created",
        receipt_status: "succeeded",
      },
    });
    expect(h.createdOrders).toHaveLength(1);
    expect(h.receipts).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
    expect(h.links).toHaveLength(1);
    expect(h.intents.get(h.intentId)?.status).toBe("committed");
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      eventType: "create_booking_completed",
      operationRef: h.operationRef,
      txPassed: true,
      inTransaction: true,
    });
    expect(h.events[0]?.publicProjection).toEqual(retried.data);

    const replay = await h.confirm(evidence);
    expect(replay).toMatchObject({
      outcome: "ok",
      data: { idempotent_replay: true, receipt_status: "succeeded" },
    });
    expect(h.createdOrders).toHaveLength(1);
    expect(h.receipts).toHaveLength(1);
    expect(h.events).toHaveLength(1);
  });

  it("change_booking rolls back order mutation, intent, and confirmation when completion event write fails, then retries once and replays cleanly", async () => {
    const h = makeSingleEffectHarness({
      effect: "change_booking",
      payload: {
        bookingRef: DEFAULT_ORDER_ID,
        expectedAggregateVersion: 1,
        changes: { passenger_instructions: "call on arrival" },
      },
    });
    const evidence = await h.arm();
    h.setFailCompletionEvent("change_booking_completed");

    await expect(h.confirm(evidence)).rejects.toThrow(
      "injected event write failure: change_booking_completed",
    );
    expect(h.getOrder().aggregateVersion).toBe(1);
    expect(h.intents.get(h.intentId)?.status).toBe("drafting");
    expect(h.proposals.get(h.proposalRef)?.status).toBe(
      "awaiting_confirmation",
    );
    expect(h.finalize).not.toHaveBeenCalled();
    expect(h.events).toHaveLength(0);

    h.setFailCompletionEvent(null);
    const retried = await h.confirm(evidence);
    expect(retried).toMatchObject({
      outcome: "ok",
      data: {
        effect: "change_booking",
        booking_ref: DEFAULT_ORDER_ID,
        receipt_status: "succeeded",
      },
    });
    expect(h.getOrder().aggregateVersion).toBe(2);
    expect(h.intents.get(h.intentId)?.status).toBe("committed");
    expect(h.finalize).toHaveBeenCalledTimes(1);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      eventType: "change_booking_completed",
      operationRef: h.operationRef,
      txPassed: true,
      inTransaction: true,
    });
    expect(h.events[0]?.publicProjection).toEqual(retried.data);

    const replay = await h.confirm(evidence);
    expect(replay).toMatchObject({
      outcome: "ok",
      data: { idempotent_replay: true },
    });
    expect(h.events).toHaveLength(1);
  });

  it("rebook step 1 (cancel) and step 2 (create) write completion events transactionally and keep tracking fields out of the in-tx event projection", async () => {
    const h = rebookFixture();
    // Mirror workflow.test.ts so rebookFollowup runs cleanly against the in-memory repo.
    const dbService = (h.repo as unknown as Record<string, unknown>)[
      "databaseService"
    ] as Record<string, unknown> | undefined;
    if (dbService) {
      dbService.getActiveTransactionClient = () => undefined;
    }
    const baseTxQuery = h.tx.query;
    h.tx.query = async (sql, params) => {
      if (sql.includes("SET TRANSACTION") && sql.includes("READ ONLY")) {
        return { rows: [] };
      }
      if (
        sql.includes("UPDATE voice.session") &&
        sql.includes("session_version = session_version + 1")
      ) {
        h.session.sessionVersion += 1;
      }
      return baseTxQuery(sql, params);
    };
    const { oldRef, newRef } = await h.pair();
    let rebookSeq = 100;
    const callRebook = (proposalRef: string, utterance: string) =>
      h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        {
          claims: {
            voiceSessionId: h.session.voiceSessionId,
            resourceScopeId: h.scope.scopeId,
            routeProfileVersion: h.session.routeProfileVersion,
            leaseEpoch: h.session.leaseEpoch,
            servicePrincipalId: "voice",
          } as never,
          trustedContext: {
            voiceSessionId: h.session.voiceSessionId,
            executionRef: `rebook_exec_${++rebookSeq}`,
            sourceUtteranceRefs: [utterance],
            controlOwner: "ai",
            leaseEpoch: h.session.leaseEpoch,
            inputEpoch: h.session.inputEpoch,
            resourceScopeId: h.scope.scopeId,
            routeProfileVersion: h.session.routeProfileVersion,
            sessionVersion: h.session.sessionVersion,
            ...h.speech(utterance),
            lastProcessedInputSequence: rebookSeq,
            providerConnectionGeneration: 1,
          } as never,
          authorizedOrderIds: h.authorized,
          verifiedCallScope: {
            lineBindingId: "line-1",
            resourceScope: { brandId: h.scope.brandId, runtimeMapping: {} },
          },
          signal: new AbortController().signal,
        },
      );
    const appendSpy = vi.spyOn(h.repo, "appendApplicationEvent");

    // Step 1: cancel_booking completion event failure rolls back cancellation
    await h.arm(oldRef);
    const originalVersion = h.order.aggregateVersion;
    let failEvent: string | null = "cancel_booking_completed";
    const originalAppend = Object.getPrototypeOf(
      h.repo,
    ).appendApplicationEvent.bind(h.repo);
    const recordedCalls: Array<{ eventType: string; hasTx: boolean }> = [];
    appendSpy.mockImplementation(async (input, executor, verify) => {
      recordedCalls.push({
        eventType: input.eventType,
        hasTx: Boolean(executor),
      });
      if (failEvent && input.eventType === failEvent) {
        throw new Error(`injected rebook event failure: ${input.eventType}`);
      }
      const event = await originalAppend(input, executor, verify);
      h.events.push(event);
      return event;
    });

    await expect(callRebook(oldRef, "utt_call-session_2")).rejects.toThrow(
      "injected rebook event failure: cancel_booking_completed",
    );
    expect(h.order.status).toBe("created");
    expect(h.order.aggregateVersion).toBe(originalVersion);
    expect(h.proposals.get(oldRef)?.status).toBe("awaiting_confirmation");
    expect(
      h.events.filter((e) => e.eventType === "cancel_booking_completed"),
    ).toHaveLength(0);

    failEvent = null;
    const cancelOk = await callRebook(oldRef, "utt_call-session_2");
    expect(cancelOk).toMatchObject({
      outcome: "ok",
      data: { effect: "cancel_booking", status: "cancelled" },
    });
    expect(h.order.status).toBe("cancelled");
    const cancelCompleted = h.events.filter(
      (e) => e.eventType === "cancel_booking_completed",
    );
    expect(cancelCompleted).toHaveLength(1);
    expect(cancelCompleted[0]?.publicProjection).toEqual(cancelOk.data);
    expect(
      recordedCalls
        .filter((c) => c.eventType === "cancel_booking_completed")
        .at(-1)?.hasTx,
    ).toBe(true);

    // Step 2: create_booking completion event failure rolls back replacement & opens followup
    await h.arm(newRef);
    failEvent = "create_booking_completed";
    await expect(callRebook(newRef, "utt_call-session_3")).rejects.toThrow(
      "injected rebook event failure: create_booking_completed",
    );
    expect(h.commands).toHaveLength(0);
    expect(h.proposals.get(newRef)?.status).toBe("awaiting_confirmation");
    expect(
      h.events.filter((e) => e.eventType === "create_booking_completed"),
    ).toHaveLength(0);
    expect(
      h.events.filter((e) => e.eventType === "rebook_followup_pending"),
    ).toHaveLength(1);

    failEvent = null;
    const createOk = await callRebook(newRef, "utt_call-session_3");
    expect(createOk).toMatchObject({
      outcome: "ok",
      data: {
        effect: "create_booking",
        status: "created",
        receipt_status: "succeeded",
        followup_status: "resolved",
      },
    });
    expect(createOk.data.followup_ref).toMatch(/^rebook_followup_/);
    expect(h.commands).toHaveLength(1);
    const completedEvents = h.events.filter(
      (e) => e.eventType === "create_booking_completed",
    );
    expect(completedEvents).toHaveLength(1);
    expect(
      recordedCalls
        .filter((c) => c.eventType === "create_booking_completed")
        .at(-1)?.hasTx,
    ).toBe(true);
    // Post-commit tracking fields remain in the tool reply and rebook_followup_* events,
    // NOT inside the in-transaction create_booking_completed event projection.
    expect(completedEvents[0]?.publicProjection).not.toHaveProperty(
      "followup_status",
    );
    expect(completedEvents[0]?.publicProjection).not.toHaveProperty(
      "followup_ref",
    );
    const rebookTrackingKeys = new Set([
      "original_booking_ref",
      "original_status",
      "cancellation_operation_ref",
      "replacement_operation_ref",
      "replacement_status",
      "followup_ref",
      "followup_status",
      "message",
    ]);
    const createReplyWithoutTracking = Object.fromEntries(
      Object.entries(createOk.data).filter(
        ([key]) => !rebookTrackingKeys.has(key),
      ),
    );
    expect(completedEvents[0]?.publicProjection).toEqual(
      createReplyWithoutTracking,
    );
    expect(
      h.events.filter((e) => e.eventType === "rebook_followup_resolved"),
    ).toHaveLength(1);

    const replay = await callRebook(newRef, "utt_call-session_3");
    expect(replay).toMatchObject({
      outcome: "ok",
      data: { idempotent_replay: true, followup_status: "resolved" },
    });
    expect(
      h.events.filter((e) => e.eventType === "create_booking_completed"),
    ).toHaveLength(1);
  });

  it.each([
    {
      effect: "create_customer_case" as const,
      payload: {
        bookingRef: DEFAULT_ORDER_ID,
        category: "complaint",
        description: "司機態度不佳",
      },
    },
    {
      effect: "append_customer_case" as const,
      payload: {
        caseRef: "CASE-EXISTING-1",
        description: "補充遺失物線索",
      },
    },
    {
      effect: "execute_policy_refund" as const,
      payload: {
        bookingRef: DEFAULT_ORDER_ID,
        grantRef: "grant-refund-1",
        reason: "duplicate_charge",
        refundableAmountMinor: 100,
      },
    },
    {
      effect: "submit_refund_review" as const,
      payload: {
        bookingRef: DEFAULT_ORDER_ID,
        reason: "fare_dispute",
      },
    },
    {
      effect: "schedule_callback" as const,
      confirmationPurpose: "schedule_callback",
      identityGrantRef: "grant-cb-1",
      payload: {
        contactRef: "contact_cb_1",
        contactVersion: 1,
        maskedDestination: "0912***678",
        verificationEventRef: "evt_cb_verified_1",
        pendingGoal: "follow_up",
        callbackWindow: "2026-12-26T10:00:00.000Z",
      },
    },
  ])(
    "$effect writes completion event inside transaction, rolls back on failure, retries once, and does not duplicate on replay",
    async ({ effect, payload, confirmationPurpose, identityGrantRef }) => {
      const h = makeSingleEffectHarness({
        effect,
        payload,
        ...(confirmationPurpose === undefined ? {} : { confirmationPurpose }),
        ...(identityGrantRef === undefined ? {} : { identityGrantRef }),
      });
      const evidence = await h.arm();
      h.setFailCompletionEvent(`${effect}_completed`);

      await expect(h.confirm(evidence)).rejects.toThrow(
        `injected event write failure: ${effect}_completed`,
      );
      expect(h.intents.get(h.intentId)?.status).toBe("drafting");
      expect(h.proposals.get(h.proposalRef)?.status).toBe(
        "awaiting_confirmation",
      );
      expect(h.events).toHaveLength(0);

      h.setFailCompletionEvent(null);
      const retried = await h.confirm(evidence);
      expect(retried).toMatchObject({
        outcome: "ok",
        data: { effect, receipt_status: "succeeded" },
      });
      expect(h.intents.get(h.intentId)?.status).toBe("committed");
      expect(h.events).toHaveLength(1);
      expect(h.events[0]).toMatchObject({
        eventType: `${effect}_completed`,
        operationRef: h.operationRef,
        txPassed: true,
        inTransaction: true,
      });
      expect(h.events[0]?.publicProjection).toEqual(retried.data);

      if (
        effect === "create_customer_case" ||
        effect === "submit_refund_review"
      ) {
        expect(h.complaints.createComplaintCase).toHaveBeenCalledTimes(2);
        const [firstCall, retryCall] =
          h.complaints.createComplaintCase.mock.calls;
        expect(firstCall?.[1]).toBe(h.operationRef);
        expect(retryCall?.[1]).toBe(firstCall?.[1]);
        expect(firstCall?.[2]).toEqual({
          captureAudit: true,
          commandIdentity: {
            scope: "voice_booking_tool",
            key: `${h.sid}:${effect}:${h.operationRef}`,
          },
        });
        expect(retryCall?.[2]).toEqual(firstCall?.[2]);
      } else if (effect === "append_customer_case") {
        expect(h.complaints.addComplaintCaseNote).toHaveBeenCalledTimes(2);
        const [firstCall, retryCall] =
          h.complaints.addComplaintCaseNote.mock.calls;
        expect(firstCall?.[2]).toBe(h.operationRef);
        expect(retryCall?.[2]).toBe(firstCall?.[2]);
        expect(firstCall?.[3]).toEqual({
          captureAudit: true,
          commandIdentity: {
            scope: "voice_booking_tool",
            key: `${h.sid}:${effect}:${h.operationRef}`,
          },
        });
        expect(retryCall?.[3]).toEqual(firstCall?.[3]);
      } else if (effect === "execute_policy_refund") {
        expect(h.paymentRefund.executeVoicePolicyRefund).toHaveBeenCalledTimes(
          2,
        );
        const [firstCall, retryCall] =
          h.paymentRefund.executeVoicePolicyRefund.mock.calls;
        expect(firstCall?.[0]).toEqual({
          voiceSessionId: h.sid,
          grantRef: "grant-refund-1",
          orderId: DEFAULT_ORDER_ID,
          reason: "duplicate_charge",
          policyAutoMaxMinor: 500,
        });
        expect(retryCall?.[0]).toEqual(firstCall?.[0]);
      }

      const replay = await h.confirm(evidence);
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { idempotent_replay: true },
      });
      expect(h.events).toHaveLength(1);
    },
  );

  it("post-commit finalize() failure does NOT lose the cancel_booking_completed event", async () => {
    const h = makeSingleEffectHarness({
      effect: "cancel_booking",
      payload: {
        bookingRef: DEFAULT_ORDER_ID,
        expectedAggregateVersion: 1,
        feeKnown: true,
        reason: "caller_request",
      },
      finalizeThrows: "injected post-commit finalize failure",
    });
    const evidence = await h.arm();

    await expect(h.confirm(evidence)).rejects.toThrow(
      "injected post-commit finalize failure",
    );
    expect(h.getOrder().status).toBe("cancelled");
    expect(h.intents.get(h.intentId)?.status).toBe("committed");
    expect(h.finalize).toHaveBeenCalledTimes(1);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      eventType: "cancel_booking_completed",
      operationRef: h.operationRef,
      txPassed: true,
      inTransaction: true,
    });

    const replay = await h.confirm(evidence);
    expect(replay).toMatchObject({
      outcome: "ok",
      data: { idempotent_replay: true, receipt_status: "succeeded" },
    });
    expect(h.events).toHaveLength(1);
  });

  it("kill-switch rejection writes no completion event, and replaying a committed receipt under stop adds no event", async () => {
    const blocked = makeSingleEffectHarness({
      effect: "create_booking",
      payload: {
        timing: { mode: "on_demand" },
        passenger_count: 1,
        luggage_count: 1,
        luggage_size: "standard",
        required_capabilities: [],
      },
    });
    const blockedEvidence = await blocked.arm();
    blocked.setKillSwitchStopped(true);

    const rejected = await blocked.confirm(blockedEvidence);
    expect(rejected).toMatchObject({
      outcome: "rejected",
      error_code: "CAPABILITY_UNAVAILABLE",
    });
    expect(blocked.events).toHaveLength(0);
    expect(blocked.createdOrders).toHaveLength(0);

    const committed = makeSingleEffectHarness({
      effect: "create_booking",
      payload: {
        timing: { mode: "on_demand" },
        passenger_count: 1,
        luggage_count: 1,
        luggage_size: "standard",
        required_capabilities: [],
      },
    });
    const committedEvidence = await committed.arm();
    const okRes = await committed.confirm(committedEvidence);
    expect(okRes.outcome).toBe("ok");
    expect(committed.events).toHaveLength(1);
    expect(committed.events[0]?.eventType).toBe("create_booking_completed");
    expect(committed.events[0]?.publicProjection).toEqual(okRes.data);

    committed.setKillSwitchStopped(true);
    const replay = await committed.confirm(committedEvidence);
    expect(replay).toMatchObject({
      outcome: "ok",
      data: { idempotent_replay: true, receipt_status: "succeeded" },
    });
    expect(committed.events).toHaveLength(1);
  });
});
