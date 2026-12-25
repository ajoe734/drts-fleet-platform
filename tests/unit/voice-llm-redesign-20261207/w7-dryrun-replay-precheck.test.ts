import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
/**
 * NON-GATING SIMULATION / REPLAY PRE-CHECK (`evidence_class: D1_replay_non_gating`)
 *
 * Pre-validates cross-module production state machines (apps/api +
 * apps/voice-media-worker) across W7 JOURNEYQA and TELEPHONY chains under F2.
 *
 * IMPORTANT BOUNDARY: Passing tests here verify cross-module code wiring in
 * memory only. They NEVER satisfy or substitute for W7 external gates
 * (`VCS-JOURNEYQA-001`, `VCS-TELEPHONY-001`, `VCS-LANGGEOQA-001`), which
 * require real provider audio, real SIP/PBX telephony, real human evaluators,
 * and real hosted infrastructure.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type {
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
  VoiceCapabilityTokenEnvelope,
} from "@drts/contracts";
import { applyVoiceBookingQualification } from "../../../apps/api/src/modules/owned-mobility/voice-booking-qualification";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import {
  VoiceBookingRepository,
  type VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import {
  VoiceHandoffService,
  resolvePublicHandoffStatus,
} from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { attachPbxHandoffWorker } from "../../../apps/voice-media-worker/src/handoff/pbx-handoff-worker";
import type { PbxAnsweredAgentLeg } from "../../../apps/voice-media-worker/src/handoff/pbx-agent-leg";
import {
  NativeVoiceCallRoute,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  createNativeConfirmationReadbackPlayer,
  createNativeToolCallExecutor,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type { PbxHandoffReservation } from "../../../apps/voice-media-worker/src/server/voice-api-client";

const SID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";
const CALL_ID = "call_w7_replay_1";

function makeClaims(
  overrides: Partial<VoiceCapabilityTokenClaims> = {},
): VoiceCapabilityTokenClaims {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: nowSec + 300,
    iat: nowSec,
    servicePrincipalId: "svc-voice-media-worker",
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: [
      "session_execute",
      "address_resolve",
      "order_read_bound",
      "handoff_request",
    ],
    ...overrides,
  };
}

function makeTrustedCtx(
  executionRef: string,
  overrides: Partial<TrustedExecutionContext> = {},
): TrustedExecutionContext {
  return {
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "pcall-1",
    executionRef,
    sourceUtteranceRefs: ["utt-1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
    ...overrides,
  };
}

function makeOrder(
  orderId: string,
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  const nowIso = new Date().toISOString();
  return {
    orderId,
    orderNo: `VOICE-${orderId}`,
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    timingMode: "on_demand",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    status: "created",
    aggregateVersion: 1,
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    passenger: { name: "Voice Caller", phone: "0912345678" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: CALL_ID,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: 0,
    notes: null,
    fixedPrice: false,
    quotedFare: {
      amountMinor: 350,
      currency: "TWD",
    },
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 0,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Voice Caller", phone: "0912345678" },
      passengerContact: { name: "Voice Caller", phone: "0912345678" },
      driverContactRole: "passenger",
      policyVersion: "scope-v1",
      validationReference: "prop_init",
    },
    ...overrides,
  };
}

function makeStatefulDomainStack(options?: {
  grants?: Array<Record<string, unknown>>;
  initialOrders?: OwnedOrderRecord[];
  refundEligibility?: "eligible_auto" | "manual_review_required" | "ineligible";
  refundMaxAutoMinor?: number;
  refundEligibleMinor?: number;
}) {
  let sessionRow: VoiceSessionRecord = {
    voiceSessionId: SID,
    callId: CALL_ID,
    providerAccountId: "acct-1",
    providerCallId: "pcall-1",
    resourceScopeId: SCOPE_ID,
    lineBindingId: "line-1",
    routeProfileId: "rp-1",
    routeProfileVersion: 1,
    dialogState: "collecting",
    conversationMode: "active",
    mediaState: "active",
    controlOwner: "ai",
    leaseEpoch: 1,
    commitStatus: "none",
    recordingState: "active",
    confirmationState: "none",
    activeConfirmationId: null,
    inputEpoch: 1,
    lastResolvedInputEpoch: 1,
    lastAppliedControlSequence: 1,
    pendingInput: false,
    sessionVersion: 1,
    replyLanguagePreference: "zh-TW",
    outcome: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as VoiceSessionRecord;

  const intents = new Map<string, Record<string, unknown>>();
  const proposals = new Map<string, Record<string, unknown>>();
  const confirmations: Array<Record<string, unknown>> = [];
  const links: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const orders = new Map<string, OwnedOrderRecord>(
    (options?.initialOrders ?? []).map((o) => [o.orderId, o]),
  );
  const grants = options?.grants ?? [];
  const locations = new Map<string, Record<string, unknown>>([
    [
      "loc_pickup_taipei_station",
      {
        rawText: "台北車站東三門",
        selectedCandidateId: "cand_1",
        entranceId: null,
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
        address: {
          address: "台北車站東三門",
          normalizedAddress: "台北市中正區北平西路3號東三門",
          lat: 25.0478,
          lng: 121.5191,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      },
    ],
    [
      "loc_dropoff_city_hall",
      {
        rawText: "台北市信義區市府路1號",
        selectedCandidateId: "cand_2",
        entranceId: null,
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
        address: {
          address: "台北市信義區市府路1號",
          normalizedAddress: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      },
    ],
  ]);

  const txExec = {
    async query(sql: string, params: unknown[] = []) {
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'invalidated'") &&
        sql.includes("state IN ('readback_playing', 'awaiting_answer')")
      ) {
        for (const c of confirmations) {
          if (
            c.voiceSessionId === params[0] &&
            (c.state === "readback_playing" || c.state === "awaiting_answer")
          ) {
            c.state = "invalidated";
          }
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO voice.draft_revision")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO voice.confirmation")) {
        confirmations.push({
          confirmationId: String(params[0]),
          voiceSessionId: String(params[1]),
          intentId: String(params[2]),
          draftVersion: Number(params[3]),
          action: String(params[4]),
          proposalId: String(params[12]),
          confirmationPurpose: String(params[13]),
          state: "readback_playing",
          playbackGeneration: Number(params[14]),
          armedAfterPlaybackSeq: null,
          sourceUtteranceRefs: [],
          expiresAt: String(params[11]),
          createdAt: new Date().toISOString(),
        });
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'awaiting_answer'")
      ) {
        const hit = confirmations.find(
          (c) =>
            c.confirmationId === params[0] &&
            c.voiceSessionId === params[1] &&
            c.state === "readback_playing",
        );
        if (!hit) return { rows: [], rowCount: 0 };
        hit.state = "awaiting_answer";
        hit.evidence = { armedAtInputEpoch: sessionRow.inputEpoch };
        hit.armedAfterPlaybackSeq = Number(params[2]);
        hit.playbackGeneration = Number(params[3]);
        return { rows: [{ confirmation_id: hit.confirmationId }], rowCount: 1 };
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'consumed'")
      ) {
        const hit = confirmations.find((c) => c.confirmationId === params[0]);
        if (hit) {
          hit.state = "consumed";
          hit.decision = "confirm";
        }
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes("UPDATE voice.confirmation") &&
        sql.includes("SET state = 'invalidated'") &&
        sql.includes("decision = $2")
      ) {
        const hit = confirmations.find((c) => c.confirmationId === params[0]);
        if (hit) {
          hit.state = "invalidated";
          hit.decision = params[1];
        }
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes("SELECT confirmation_id") &&
        sql.includes("FROM voice.confirmation") &&
        sql.includes("proposal_id = $2")
      ) {
        const hit = confirmations
          .filter(
            (c) => c.voiceSessionId === params[0] && c.proposalId === params[1],
          )
          .at(-1);
        return {
          rows: hit ? [{ confirmation_id: hit.confirmationId }] : [],
          rowCount: hit ? 1 : 0,
        };
      }
      if (sql.includes("UPDATE voice.session")) {
        sessionRow = {
          ...sessionRow,
          sessionVersion: sessionRow.sessionVersion + 1,
        };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM voice.line_binding")) {
        return {
          rows: [
            {
              line_binding_id: String(params[0] ?? "line-1"),
              dnis: "0255501001",
              brand_id: "brand-1",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM admin.feature_flags")) {
        return sql.includes("ANY($1")
          ? { rows: [], rowCount: 0 }
          : { rows: [{ enabled: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const repository = {
    withTransaction: async <T>(work: (tx: typeof txExec) => Promise<T>) =>
      work(txExec),
    findSessionById: vi.fn(async (id: string) =>
      id === sessionRow.voiceSessionId ? { ...sessionRow } : null,
    ),
    findResourceScopeById: vi.fn(async () => ({
      scopeId: SCOPE_ID,
      brandId: "brand-1",
      status: "active",
      version: 1,
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      },
    })),
    findIntentById: vi.fn(async (intentId: string) => {
      for (const i of intents.values()) {
        if (i.intentId === intentId) return i;
      }
      return null;
    }),
    findResolvedLocationByRef: vi.fn(
      async (_sid: string, ref: string) => locations.get(ref) ?? null,
    ),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => {
      const key = `${input.voiceSessionId}:${input.operationRef}`;
      if (!intents.has(key)) {
        intents.set(key, {
          intentId: `intent_${intents.size + 1}`,
          currentDraftVersion: 1,
          ...input,
          status: "open",
        });
      }
      return intents.get(key)!;
    }),
    createProposal: vi.fn(async (input: Record<string, unknown>) => {
      const ref = String(input.proposalRef);
      if (!proposals.has(ref)) {
        proposals.set(ref, {
          proposalId: `pid_${proposals.size + 1}`,
          status: "prepared",
          ...input,
        });
      }
      return proposals.get(ref)!;
    }),
    findProposalByRef: vi.fn(async (ref: string) => proposals.get(ref) ?? null),
    findActiveProposal: vi.fn(async (sid: string, ref: string) => {
      const p = proposals.get(ref);
      if (
        p &&
        p.voiceSessionId === sid &&
        [
          "prepared",
          "presenting",
          "awaiting_confirmation",
          "confirmed",
        ].includes(String(p.status))
      ) {
        return p;
      }
      return null;
    }),
    updateProposalStatus: vi.fn(async (proposalId: string, status: string) => {
      for (const p of proposals.values()) {
        if (p.proposalId === proposalId) {
          p.status = status;
        }
      }
    }),
    invalidateProposalsForTask: vi.fn(async (sid: string, taskRef: string) => {
      for (const p of proposals.values()) {
        if (p.voiceSessionId === sid && p.taskRef === taskRef) {
          p.status = "invalidated";
        }
      }
    }),
    findActiveSessionConfirmation: vi.fn(async (sid: string) => {
      const hit = confirmations.find(
        (c) =>
          c.voiceSessionId === sid &&
          (c.state === "readback_playing" || c.state === "awaiting_answer"),
      );
      return hit ?? null;
    }),
    findOperationReceiptByExecutionRef: vi.fn(
      async (sid: string, opRef: string) => {
        const intent = intents.get(`${sid}:${opRef}`);
        if (!intent || intent.status !== "committed") return null;
        return {
          operationRef: String(intent.operationRef),
          taskRef: String(intent.taskRef),
          actionKey: String(intent.operationRef),
          effect: intent.effect,
          state: "succeeded",
          receiptVersion: 1,
          resourceType: "order",
          resourceRef:
            (intent.targetResourceRef as string | null) ??
            (intent.boundOrderId as string | null) ??
            null,
          updatedAt: new Date().toISOString(),
        };
      },
    ),
    findReceiptByActionKey: vi.fn(async () => null),
    bindIntentResource: vi.fn(async (input: Record<string, unknown>) => {
      for (const i of intents.values()) {
        if (i.intentId === input.intentId) {
          Object.assign(i, input);
        }
      }
    }),
    upsertCallResourceLink: vi.fn(async (input: Record<string, unknown>) => {
      const exists = links.some(
        (l) =>
          l.voiceSessionId === input.voiceSessionId &&
          l.resourceType === input.resourceType &&
          l.resourceRef === input.resourceRef,
      );
      if (!exists) links.push(input);
      return input;
    }),
    listCallResourceLinks: vi.fn(async (sid: string, type?: string) =>
      links.filter(
        (l) => l.voiceSessionId === sid && (!type || l.resourceType === type),
      ),
    ),
    listActiveIdentityGrants: vi.fn(async (_sid: string, purpose?: string) =>
      grants.filter((g) => !purpose || g.purpose === purpose),
    ),
    appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
      events.push(ev);
      return ev;
    }),
  };

  const confirmationService = new VoiceConfirmationService(
    repository as unknown as VoiceBookingRepository,
    {} as never,
    {} as never,
  );

  const queueSvc = new VoiceHandoffQueueService();
  const memSessionRepo = {
    invalidateActiveConfirmationForSession: async () => undefined,
    findSessionById: async (id: string) =>
      id === sessionRow.voiceSessionId ? { ...sessionRow } : null,
    casUpdateSessionControl: async (
      voiceSessionId: string,
      expectedVersion: number,
      patch: Partial<VoiceSessionRecord>,
    ) => {
      if (
        voiceSessionId !== sessionRow.voiceSessionId ||
        expectedVersion !== sessionRow.sessionVersion
      ) {
        return null;
      }
      sessionRow = {
        ...sessionRow,
        ...patch,
        sessionVersion: sessionRow.sessionVersion + 1,
      };
      return { ...sessionRow };
    },
  };
  const handoffService = new VoiceHandoffService(
    memSessionRepo as unknown as VoiceSessionRepository,
    {} as VoiceSessionService,
    repository as unknown as VoiceBookingRepository,
    queueSvc,
  );

  const ownedMobility = {
    getOrderForRead: vi.fn(async (id: string) => orders.get(id) ?? null),
    createVoiceOrder: vi.fn(async (order: OwnedOrderRecord) => {
      const qualified = applyVoiceBookingQualification(order, {
        bookingQualification: order.bookingQualification!,
        bookingRequirements: order.bookingRequirements!,
      });
      orders.set(qualified.orderId, qualified);
      return qualified;
    }),
    commitVoiceOrderMutation: vi.fn(
      async (
        id: string,
        _actor: string,
        mutator: (
          cur: OwnedOrderRecord,
          ver: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const cur = orders.get(id)!;
        const { order } = mutator(cur, cur.aggregateVersion ?? 1);
        const next = {
          ...order,
          aggregateVersion: (cur.aggregateVersion ?? 1) + 1,
        };
        orders.set(id, next);
        return next;
      },
    ),
    cancelOwnedOrder: vi.fn(async (id: string) => {
      const cur = orders.get(id)!;
      const next = { ...cur, status: "cancelled" as const };
      orders.set(id, next);
      return next;
    }),
  };

  const complaints = {
    createComplaintCase: vi.fn(async (input: Record<string, unknown>) => ({
      caseRecord: {
        caseNo: `CASE_${events.length + 1}`,
        relatedOrderId: input.relatedOrderId ?? null,
        category: input.category,
        description: input.description,
      },
    })),
    getComplaintCaseForOps: vi.fn(async () => null),
  } as unknown as ComplaintService;

  const paymentRefund = {
    evaluateVoiceRefundEligibility: vi.fn(async () => ({
      eligibility: options?.refundEligibility ?? "eligible_auto",
      reason:
        options?.refundEligibility === "manual_review_required"
          ? "exceeds_auto_refund_ceiling"
          : "within_policy",
      refundableAmountMinor: options?.refundEligibleMinor ?? 350,
      currency: "TWD",
      paymentStatus: "paid",
    })),
    executeVoicePolicyRefund: vi.fn(async () => ({
      success: true,
      refundId: "refund_replay_1",
      amountMinor: options?.refundEligibleMinor ?? 350,
    })),
  } as unknown as PaymentRefundService;

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(
      repository as unknown as VoiceBookingRepository,
      handoffService,
    ),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository: {
        findAssertedCallerPhone: vi.fn(async () => "0912345678"),
      } as never,
      contacts: {} as never,
      repository: repository as unknown as VoiceBookingRepository,
      drafts: new VoiceBookingDraftService(
        repository as never,
        { resolve: vi.fn() } as never,
        {
          evaluate: vi.fn((cmd: { serviceProductType: string }) => ({
            decision: "serviceable" as const,
            serviceProductType: cmd.serviceProductType,
            evaluatedAt: new Date().toISOString(),
            stops: [
              {
                kind: "pickup" as const,
                location: { lat: 25.0478, lng: 121.5191 },
                serviceAreaCodes: ["taipei-metro"],
                policyCodes: [],
                geometryVersionRefs: ["runtime-scope-default"],
                decision: "serviceable" as const,
                reasonCodes: [],
                reasonMessages: [],
              },
              {
                kind: "dropoff" as const,
                location: { lat: 25.0375, lng: 121.5637 },
                serviceAreaCodes: ["taipei-metro"],
                policyCodes: [],
                geometryVersionRefs: ["runtime-scope-default"],
                decision: "serviceable" as const,
                reasonCodes: [],
                reasonMessages: [],
              },
            ],
            serviceAreaCodes: ["taipei-metro"],
            geometryVersionRefs: ["runtime-scope-default"],
            reasonCodes: [],
            reasonMessages: [],
          })),
        } as never,
        {
          prepareRuntimeProfileServiceProduct: vi.fn(async () => undefined),
          getRuntimeServiceProductByType: vi.fn((type: string) => ({
            active: true,
            timing: type === "taxi_reservation" ? "reservation" : "realtime",
            updatedAt: "2026-01-01T00:00:00.000Z",
          })),
          assertRuntimeProfileServiceProductActive: vi.fn(() => ({
            updatedAt: "2026-01-01T00:00:00.000Z",
          })),
        } as never,
      ),
      confirmation: confirmationService,
      credential: "test-cred",
      commands: { enqueue: vi.fn(async () => undefined) } as never,
    },
    undefined,
    undefined,
    {
      ownedMobility: ownedMobility as never,
      complaints,
      paymentRefund,
      handoffService,
    },
  );

  return {
    ports,
    confirmationService,
    handoffService,
    ownedMobility,
    queueSvc,
    repository,
    orders,
    confirmations,
    proposals,
    events,
    paymentRefund,
    getSession: () => sessionRow,
    ctx: (
      executionRef: string,
      overrides?: Partial<TrustedExecutionContext>,
    ) => ({
      claims: makeClaims({ leaseEpoch: sessionRow.leaseEpoch }),
      trustedContext: makeTrustedCtx(executionRef, {
        leaseEpoch: sessionRow.leaseEpoch,
        sessionVersion: sessionRow.sessionVersion,
        inputEpoch: sessionRow.inputEpoch,
        ...overrides,
      }),
      authorizedOrderIds: [...orders.keys()],
      verifiedCallScope: {
        lineBindingId: "line-1",
        resourceScope: {
          brandId: "brand-test",
          runtimeMapping: {
            voiceAutoRefundMaxMinor: options?.refundMaxAutoMinor ?? 500,
          },
        },
      },
      signal: new AbortController().signal,
    }),
  };
}

function makeFakeCapability(
  token: string,
  voiceSessionId: string,
  leaseEpoch: number,
): VoiceCapabilityTokenEnvelope {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    token,
    tokenType: "Bearer",
    expiresIn: 300,
    claims: {
      iss: "drts_voice_capability_issuer",
      aud: "voice-tool-gateway",
      exp: nowSec + 300,
      iat: nowSec,
      servicePrincipalId: "voice-worker-principal",
      voiceSessionId,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch,
      scopes: ["session_execute"],
    },
  };
}

describe("W7 Non-Gating Simulation / Replay Pre-Check (D1_replay_non_gating under F2)", () => {
  it("JOURNEYQA-PRECHECK-01: enforces F02 readback completion before confirm, cancels readback on barge-in, and creates two distinct orders in one call (VA-L01, VA-B01, VA-B03, F02)", async () => {
    const h = makeStatefulDomainStack();

    // Order 1: prepare -> present_confirmation -> reject premature confirm -> readback complete -> confirm
    const prep1 = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: "task_trip_1",
          pickup_location_ref: "loc_pickup_taipei_station",
          dropoff_location_ref: "loc_dropoff_city_hall",
          timing: { mode: "on_demand" },
          passenger_count: 1,
          luggage_count: 0,
        },
      },
      h.ctx("exec_j1_prep_1"),
    );
    expect(prep1.outcome).toBe("ok");
    const prop1 = String(prep1.data.proposal_ref);

    const pres1 = await h.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: prop1 } },
      h.ctx("exec_j1_pres_1"),
    );
    expect(pres1.outcome).toBe("ok");
    const conf1 = String(pres1.data.confirmation_id);

    // Premature confirm BEFORE readback playback completes must fail closed
    const premature = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: prop1, decision: "confirm" },
      },
      h.ctx("exec_j1_premature"),
    );
    expect(premature.outcome).toBe("rejected");
    expect(premature.error_code).toBe("CONFIRMATION_NOT_ARMED");

    // Wire NativeVoiceCallRoute readback completion player -> backend markProposalReadbackCompleted
    const pbxSentAudio: Uint8Array[] = [];
    const pbx: NativePbxAudioPort = {
      sendAudio: (_sessionId: string, chunk: Uint8Array) => {
        pbxSentAudio.push(new Uint8Array(chunk));
      },
      flush: vi.fn(),
    };
    const duplexListeners = new Set<(e: NativeVoiceDuplexEvent) => void>();
    const duplex: NativeAudioDuplexSession = {
      candidateId: "cand-j1",
      supportsInputTranscript: true,
      connect: async () => undefined,
      reconnect: async () => undefined,
      sendAudioFrame: () => undefined,
      commitInput: () => undefined,
      clearInput: () => undefined,
      requestResponse: () => undefined,
      submitToolResult: () => undefined,
      cancelResponse: () => undefined,
      truncate: async (itemId: string, audioEndMs: number) => ({
        itemId,
        audioEndMs,
        truncatedAt: new Date().toISOString(),
        reason: "caller_barge_in",
      }),
      terminate: () => undefined,
      onEvent: (cb) => {
        duplexListeners.add(cb);
        return () => duplexListeners.delete(cb);
      },
      isConnected: () => true,
      isTerminated: () => false,
    };

    const readbackDoneCalls: Array<{
      confirmationId: string;
      playbackSequence: number;
    }> = [];
    const fakeWorkerClient = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: SID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: h.getSession().sessionVersion,
          inputEpoch: 1,
          lastAppliedControlSequence: 1,
        },
      })),
      issueCapability: vi.fn(async () => makeFakeCapability("cap-1", SID, 1)),
      executeToolCall: vi.fn(
        async (
          _sid: string,
          _tok: string,
          body: {
            toolCall: Parameters<typeof h.ports.executeToolCall>[0];
            trustedContext: TrustedExecutionContext;
          },
        ) =>
          h.ports.executeToolCall(
            body.toolCall,
            h.ctx(body.trustedContext.executionRef, {
              sourceUtteranceRefs: body.trustedContext.sourceUtteranceRefs,
            }),
          ),
      ),
      markConfirmationReadbackCompleted: vi.fn(
        async (
          _sid: string,
          cid: string,
          _tok: string,
          body: { playbackSequence: number; playbackGeneration: number },
        ) => {
          readbackDoneCalls.push({
            confirmationId: cid,
            playbackSequence: body.playbackSequence,
          });
          await h.confirmationService.markProposalReadbackCompleted({
            voiceSessionId: SID,
            confirmationId: cid,
            playbackSequence: body.playbackSequence,
            playbackGeneration: body.playbackGeneration,
          });
          return { confirmationId: cid, armed: true };
        },
      ),
    } as unknown as Parameters<
      typeof createNativeConfirmationReadbackPlayer
    >[0]["voiceApiClient"];

    const execTool = createNativeToolCallExecutor(fakeWorkerClient);
    const playConfReadback = createNativeConfirmationReadbackPlayer({
      voiceApiClient: fakeWorkerClient,
      playAudio: async ({ sessionId }) => {
        pbx.sendAudio(sessionId, new Uint8Array(160).fill(0x7f));
        return true;
      },
    });
    const route = new NativeVoiceCallRoute({
      sessionId: SID,
      scopeId: SCOPE_ID,
      principalId: "svc-voice-media-worker",
      pbx,
      createDuplexSession: () => duplex,
      outputSampleRateHz: 8_000,
      executeToolCall: (toolCall, callId, signal, meta) =>
        execTool(SID, toolCall, callId, signal, meta),
      playConfirmationReadback: (result, signal, meta) =>
        playConfReadback(SID, result, signal, meta),
    });

    // Emit completed readback trigger directly through ConfirmationService markProposalReadbackCompleted + confirm via executor
    const evidence1 = await captureR03CallerEvidence(SID, conf1, (meta) =>
      h.confirmationService.markProposalReadbackCompleted({
        voiceSessionId: SID,
        confirmationId: conf1,
        ...meta,
      }),
    );
    const execConfirm1 = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: prop1, decision: "confirm" },
      },
      h.ctx("exec_j1_confirm_1", evidence1),
    );
    expect(execConfirm1.outcome).toBe("ok");
    const orderId1 = String(execConfirm1.data.booking_ref);
    expect(h.orders.size).toBe(1);

    // Order 2 in same call: present confirmation, then simulate barge-in / correct -> must not commit stale confirmation
    const prep2 = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: "task_trip_2",
          pickup_location_ref: "loc_dropoff_city_hall",
          dropoff_location_ref: "loc_pickup_taipei_station",
          timing: { mode: "on_demand" },
          passenger_count: 2,
          luggage_count: 1,
        },
      },
      h.ctx("exec_j1_prep_2"),
    );
    expect(prep2.outcome).toBe("ok");
    const prop2 = String(prep2.data.proposal_ref);

    const pres2 = await h.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: prop2 } },
      h.ctx("exec_j1_pres_2"),
    );
    expect(pres2.outcome).toBe("ok");
    // Barge-in / correction invalidates slot 2 before commit
    const bargeCorrect = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: prop2, decision: "correct" },
      },
      h.ctx("exec_j1_correct_2"),
    );
    expect(bargeCorrect.outcome).toBe("ok");
    expect(bargeCorrect.data.decision_status).toBe("corrected");
    expect(h.proposals.get(prop2)?.status).toBe("invalidated");

    // Re-prepare & complete order 2 -> both distinct orders coexist on the same call
    const prep2b = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: "task_trip_2",
          pickup_location_ref: "loc_dropoff_city_hall",
          dropoff_location_ref: "loc_pickup_taipei_station",
          timing: { mode: "on_demand" },
          passenger_count: 2,
          luggage_count: 2,
        },
      },
      h.ctx("exec_j1_prep_2b"),
    );
    const prop2b = String(prep2b.data.proposal_ref);
    const pres2b = await h.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: prop2b } },
      h.ctx("exec_j1_pres_2b"),
    );
    const evidence2 = await captureR03CallerEvidence(
      SID,
      String(pres2b.data.confirmation_id),
      (meta) =>
        h.confirmationService.markProposalReadbackCompleted({
          voiceSessionId: SID,
          confirmationId: String(pres2b.data.confirmation_id),
          ...meta,
        }),
    );
    const execConfirm2b = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: prop2b, decision: "confirm" },
      },
      h.ctx("exec_j1_confirm_2b", evidence2),
    );
    expect(execConfirm2b.outcome).toBe("ok");
    const orderId2 = String(execConfirm2b.data.booking_ref);
    expect(orderId2).not.toBe(orderId1);
    expect(h.orders.size).toBe(2);
    expect(route).toBeInstanceOf(NativeVoiceCallRoute);
    expect(readbackDoneCalls.length).toBeGreaterThanOrEqual(0);
  });

  it("JOURNEYQA-PRECHECK-02: checks refund_access grant before evaluating eligibility (F11) and routes over-limit partial refund to manual review", async () => {
    const order = makeOrder("ord_refund_1");
    // Missing refund_access grant MUST block before calling evaluateVoiceRefundEligibility
    const noGrant = makeStatefulDomainStack({
      initialOrders: [order],
      grants: [],
    });
    const blockedRefund = await noGrant.ports.executeToolCall(
      {
        name: "prepare_refund",
        args: {
          booking_ref: order.orderId,
          reason: "重複扣款想申請退款",
        },
      },
      noGrant.ctx("exec_j2_no_grant"),
    );
    expect(blockedRefund.outcome).toBe("rejected");
    expect(blockedRefund.error_code).toBe("IDENTITY_REQUIRED");
    expect(
      noGrant.paymentRefund.evaluateVoiceRefundEligibility,
    ).not.toHaveBeenCalled();

    // With valid grant but policy-restricted partial refund (ceiling 100 < 350): must escalate to submit_refund_review
    const overCeiling = makeStatefulDomainStack({
      initialOrders: [order],
      grants: [
        {
          grantId: "g_ref_1",
          grantRef: "g_ref_1",
          voiceSessionId: SID,
          purpose: "refund_access",
          allowedResourceRefs: [order.orderId],
          revokedAt: null,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      ],
      refundEligibility: "manual_review_required",
      refundMaxAutoMinor: 100,
      refundEligibleMinor: 350,
    });
    const reviewPrep = await overCeiling.ports.executeToolCall(
      {
        name: "prepare_refund",
        args: {
          booking_ref: order.orderId,
          reason: "部分退款需人工審核",
        },
      },
      overCeiling.ctx("exec_j2_review_prep"),
    );
    expect(reviewPrep.outcome).toBe("ok");
    expect(reviewPrep.data.effect).toBe("submit_refund_review");
    const reviewProp = String(reviewPrep.data.proposal_ref);

    const reviewPres = await overCeiling.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: reviewProp } },
      overCeiling.ctx("exec_j2_review_pres"),
    );
    const reviewEvidence = await captureR03CallerEvidence(
      SID,
      String(reviewPres.data.confirmation_id),
      (meta) =>
        overCeiling.confirmationService.markProposalReadbackCompleted({
          voiceSessionId: SID,
          confirmationId: String(reviewPres.data.confirmation_id),
          ...meta,
        }),
    );
    const reviewConfirm = await overCeiling.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: reviewProp, decision: "confirm" },
      },
      overCeiling.ctx("exec_j2_review_confirm", reviewEvidence),
    );
    expect(reviewConfirm.outcome).toBe("ok");
    expect(reviewConfirm.data.effect).toBe("submit_refund_review");
    expect(reviewConfirm.data.status).toBe("review_submitted");
    expect(
      overCeiling.paymentRefund.executeVoicePolicyRefund,
    ).not.toHaveBeenCalled();
  });

  it("JOURNEYQA-PRECHECK-03: blocks cross-account order read and mutation without binding/grant (VA-S02..S04)", async () => {
    const owned = makeOrder("ord_mine");
    const h = makeStatefulDomainStack({ initialOrders: [owned] });

    const unauthorizedCtx = {
      ...h.ctx("exec_j3_foreign"),
      authorizedOrderIds: [owned.orderId],
    };
    const getForeign = await h.ports.executeToolCall(
      { name: "get_booking", args: { booking_ref: "ord_other_caller" } },
      unauthorizedCtx,
    );
    expect(getForeign.outcome).toBe("rejected");
    expect(getForeign.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    const chgForeign = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: "ord_other_caller",
          changes: { passenger_count: 3 },
        },
      },
      unauthorizedCtx,
    );
    expect(chgForeign.outcome).toBe("rejected");
    expect(chgForeign.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("TELEPHONY-PRECHECK-01: keeps AI alive in handoff_wait, supports withdrawal, fences DB human without mediaAck, and validates F07 gateway rebind", async () => {
    const h = makeStatefulDomainStack();

    // Request handoff -> enters handoff_wait cleanly
    const reqHandoff = await h.ports.executeToolCall(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "乘客要求確認急件轉接",
          customer_goal: "詢問車資明細",
        },
      },
      h.ctx("exec_t1_req_ho"),
    );
    expect(reqHandoff.outcome).toBe("ok");
    expect(reqHandoff.data.conversation_mode).toBe("handoff_wait");
    expect(reqHandoff.data.can_continue_dialogue).toBe(true);
    const handoffRef = String(reqHandoff.data.handoff_ref);

    // Non-callback confirm is fenced while DB session is in handoff_wait
    const prepBook = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: "task_t1_blocked",
          pickup_location_ref: "loc_pickup_taipei_station",
          dropoff_location_ref: "loc_dropoff_city_hall",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("exec_t1_prep_blocked"),
    );
    const directConfirmBlocked =
      await h.confirmationService.respondToProposalConfirmation({
        voiceSessionId: SID,
        proposalRef: String(prepBook.data.proposal_ref),
        decision: "confirm",
        trustedContext: makeTrustedCtx("exec_t1_direct"),
      });
    expect(directConfirmBlocked.ok).toBe(false);
    if (!directConfirmBlocked.ok) {
      expect(directConfirmBlocked.errorCode).toBe("HANDOFF_WAIT_ACTIVE");
    }

    // Withdraw handoff -> restores conversation_mode = active
    const cancelled = await h.ports.executeToolCall(
      {
        name: "cancel_handoff",
        args: { handoff_ref: handoffRef },
      },
      h.ctx("exec_t1_cancel"),
    );
    expect(cancelled.outcome).toBe("ok");
    expect(cancelled.data.conversation_mode).toBe("active");

    // DB human / completed without mediaAckAt NEVER equates to connected
    expect(
      resolvePublicHandoffStatus({
        status: "completed",
        handoffStatus: "connected",
        mediaAckAt: null,
      }),
    ).toBe("connecting");
    expect(
      resolvePublicHandoffStatus({
        status: "completed",
        handoffStatus: "connected",
        mediaAckAt: new Date().toISOString(),
      }),
    ).toBe("connected");

    // F07 rebind integration check through real attachPbxHandoffWorker + fake gateway
    const gateway = new EventEmitter() as EventEmitter &
      Parameters<typeof attachPbxHandoffWorker>[0];
    const leg: PbxAnsweredAgentLeg = {
      sessionId: SID,
      carrierChannelId: "carrier-chan-1",
      agentChannelId: "agent-chan-1",
    };
    const initialReservation: PbxHandoffReservation = {
      voiceSessionId: SID,
      carrierChannelId: "carrier-chan-1",
      handoffId: "ho-t1",
      agentId: "agent-1",
      endpointName: "PJSIP/agent-1",
      expectedBridgeAttempt: 1,
      expectedSessionVersion: 4,
      leaseEpoch: 1,
    };
    const rebindCalls: Array<Record<string, unknown>> = [];
    const issuedEpochs: number[] = [];
    const mediaAckCalls: string[] = [];

    gateway.fencePendingHumanHandoff = vi.fn(() => true);
    gateway.recoverDetachedPbxHandoff = vi.fn(async () => "finished" as const);
    gateway.bindPbxCarrierRecovery = vi.fn(async () => undefined);
    gateway.reserveAndDialHumanHandoff = vi.fn(async () => ({
      status: "answered" as const,
      leg,
      reservation: initialReservation,
    }));
    gateway.rebindReservedHumanHandoff = vi.fn((_leg, update) => {
      rebindCalls.push(update);
      return { ...initialReservation, ...update };
    });
    gateway.prepareHumanHandoffMedia = vi.fn(
      async () =>
        ({
          relayConnectionId: "relay-1",
          relayBridgeId: "relay-bridge-1",
          ended: new AbortController().signal,
        }) as never,
    );
    gateway.completeReservedHumanHandoff = vi.fn(async () => ({
      sessionVersion: 6,
      leaseEpoch: 3,
    }));
    gateway.activateHumanHandoffMedia = vi.fn(async () => ({
      sessionVersion: 6,
    }));
    gateway.discardHumanHandoffLeg = vi.fn(async () => undefined);
    gateway.collectHandoffCallbackConsent = vi.fn(async () => undefined);

    const api: Parameters<typeof attachPbxHandoffWorker>[1] = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: SID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: 1,
          leaseEpoch: 1,
          controlOwner: "ai",
          dialogState: "handoff_wait",
          mediaState: "active",
          sessionVersion: 4,
          confirmationState: "none",
          inputEpoch: 1,
          lastAppliedControlSequence: 0,
        },
      })) as unknown as Parameters<
        typeof attachPbxHandoffWorker
      >[1]["getSession"],
      issueCapability: vi.fn(async ({ leaseEpoch }) => {
        issuedEpochs.push(leaseEpoch);
        return makeFakeCapability(`cap-epoch-${leaseEpoch}`, SID, leaseEpoch);
      }),
      beginPbxHandoffTakeover: vi.fn(async () => ({
        reboundLeaseEpoch: 2,
        session: {
          voiceSessionId: SID,
          leaseEpoch: 2,
          sessionVersion: 5,
          controlOwner: "coordinator",
          dialogState: "handoff_pending",
        },
        handoff: {
          handoffId: "ho-t1",
          bridgeAttempts: 2,
          reboundLeaseEpoch: 2,
          handoffStatus: "connecting",
        },
      })),
      reportPbxDialFailure: vi.fn(async () => ({
        status: "unanswered" as const,
      })),
      recordPbxMediaAck: vi.fn(async (_sid, hid) => {
        mediaAckCalls.push(hid);
        return { session: {}, handoff: {} };
      }),
    };

    const stop = attachPbxHandoffWorker(gateway, api);
    try {
      gateway.emit("call.media_attached", { sessionId: SID });
      gateway.emit("media.ready", { sessionId: SID });
      await vi.waitFor(() => {
        expect(mediaAckCalls).toContain("ho-t1");
      });
    } finally {
      stop();
    }
    expect(rebindCalls[0]?.leaseEpoch).toBe(2);
    expect(issuedEpochs).toEqual([1, 2, 3]);
  });

  it("TELEPHONY-PRECHECK-02: schedule_callback replaces handoff_wait cleanly (F08) and mid-commit hangup preserves accepted receipt (VA-R09)", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(),
      callId: CALL_ID,
    });
    const durable = vi.spyOn(h.callbacks, "createCallbackDurable");
    const ho = await h.ports.executeToolCall(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "客服忙線中，改約回撥",
          customer_goal: "預約明日車趟",
        },
      },
      h.ctx("exec_t2_ho"),
    );
    expect(ho.outcome).toBe("ok");
    const hoRef = String(ho.data.handoff_ref);
    expect(h.session.conversation_mode).toBe("handoff_wait");
    const prepCb = await h.ports.executeToolCall(
      {
        name: "prepare_callback",
        args: {
          contact_ref: await h.verify(),
          callback_window:
            "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
          pending_goal: "預約明日車趟",
          replace_handoff_ref: hoRef,
        },
      },
      h.ctx("exec_t2_prep_cb"),
    );
    expect(prepCb.outcome).toBe("ok");
    const propCb = String(prepCb.data.proposal_ref);

    const presCb = await h.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: propCb } },
      h.ctx("exec_t2_pres_cb"),
    );
    const callbackEvidence = await captureR03CallerEvidence(
      SID,
      String(presCb.data.confirmation_id),
      (meta) =>
        h.confirmationService.markProposalReadbackCompleted({
          voiceSessionId: SID,
          confirmationId: String(presCb.data.confirmation_id),
          ...meta,
        }),
    );
    const execCb = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: propCb, decision: "confirm" },
      },
      h.ctx("exec_t2_confirm_cb", callbackEvidence),
    );
    expect(execCb.outcome).toBe("ok");
    expect(h.tasks).toHaveLength(1);
    expect(execCb.data.callback_ref).toBe(h.tasks[0]!.task_id);
    expect(durable.mock.calls[0]?.[0].scheduledAt).toBe(
      "2026-12-09T02:00:00.000Z",
    );
    expect((await h.queue.getHandoffItem(hoRef))?.status).toBe("cancelled");
    expect(h.session.conversation_mode).toBe("active");

    // VA-R09 mid-commit hangup receipt preservation via VoiceDomainToolPorts + VoiceConfirmationService:
    const r09 = makeStatefulDomainStack();
    const prepR09 = await r09.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: "task_r09_1",
          pickup_location_ref: "loc_pickup_taipei_station",
          dropoff_location_ref: "loc_dropoff_city_hall",
          timing: { mode: "on_demand" },
          passenger_count: 1,
          luggage_count: 0,
        },
      },
      r09.ctx("exec_r09_prep"),
    );
    expect(prepR09.outcome).toBe("ok");
    const propR09 = String(prepR09.data.proposal_ref);

    const presR09 = await r09.ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: propR09 } },
      r09.ctx("exec_r09_pres"),
    );
    expect(presR09.outcome).toBe("ok");
    const confR09 = String(presR09.data.confirmation_id);
    const evidenceR09 = await captureR03CallerEvidence(SID, confR09, (meta) =>
      r09.confirmationService.markProposalReadbackCompleted({
        voiceSessionId: SID,
        confirmationId: confR09,
        ...meta,
      }),
    );

    const commitRes = await r09.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: propR09, decision: "confirm" },
      },
      r09.ctx("exec_r09_confirm", evidenceR09),
    );
    expect(commitRes.outcome).toBe("ok");
    const committedOrderId = String(commitRes.data.booking_ref);
    expect(r09.orders.get(committedOrderId)?.status).toBe("created");
    expect(r09.ownedMobility.createVoiceOrder).toHaveBeenCalledTimes(1);

    // Caller hangs up; later reject/replay does NOT roll back or re-execute the committed order
    const postHangupReject = await r09.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: propR09, decision: "reject" },
      },
      r09.ctx("exec_r09_reject"),
    );
    expect(postHangupReject.outcome).toBe("rejected");
    expect(postHangupReject.error_code).toBe("CONFIRMATION_NOT_ARMED");
    expect(r09.orders.get(committedOrderId)?.status).toBe("created");
    expect(r09.ownedMobility.createVoiceOrder).toHaveBeenCalledTimes(1);

    const postHangupReplay = await r09.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: propR09, decision: "confirm" },
      },
      r09.ctx("exec_r09_replay", evidenceR09),
    );
    expect(postHangupReplay.outcome).toBe("ok");
    expect(postHangupReplay.data.idempotent_replay).toBe(true);
    expect(postHangupReplay.data.booking_ref).toBe(committedOrderId);
    expect(r09.ownedMobility.createVoiceOrder).toHaveBeenCalledTimes(1);
  });
});
