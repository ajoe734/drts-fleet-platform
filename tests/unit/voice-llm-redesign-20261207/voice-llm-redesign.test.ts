import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import { verifyCallbackContact } from "../voice-r03-callback-recipient-20261210/verified-callback";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  VOICE_AGENT_TOOL_NAMES,
  VOICE_AGENT_TOOL_REGISTRY,
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
  buildProviderToolCatalog,
  voiceAgentToolCallSchema,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
} from "@drts/contracts";

import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
  type ConversationalLocationTaskState,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { VoiceConfirmationController } from "../../../apps/voice-media-worker/src/dialogue/confirmation/confirmation-controller";
import {
  evaluateLanguageCapabilityEvidence,
  replyLanguagesFromEnv,
  resolveReplyLanguage,
} from "../../../apps/voice-media-worker/src/language/language-router";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  NativeVoiceCallRoute,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";

const WORKTREE_ROOT = path.resolve(__dirname, "../../..");

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";
const CALL_ID = "call-redesign-20261207";
const ORDER_ID = "order-redesign-001";

function createOrder(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  return {
    orderId: ORDER_ID,
    orderNo: "TPE-20261207-001",
    orderSource: "phone",
    orderDomain: "owned",
    tenantId: "tenant-1",
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    serviceProductCode: "taxi_realtime",
    status: "driver_accepted",
    pickup: {
      address: "台北市信義區市府路1號",
      lat: 25.0375,
      lng: 121.5637,
    },
    dropoff: {
      address: "台北市中正區北平西路3號",
      lat: 25.0478,
      lng: 121.5171,
    },
    requiresAccessibleVehicle: false,
    passenger: { name: "陳淑芬", phone: "0912345678" },
    cancelableUntil: null,
    scheduledPickupAt: null,
    assignedVehicleId: "veh-1",
    dispatchTicketId: "disp-1",
    cancelReason: null,
    aggregateVersion: 3,
    runtimeProfileCode: "ordinary_taxi",
    bookingQualification: {
      qualifiedBy: "dispatcher",
      qualifiedAt: "2026-12-07T09:50:00.000Z",
      requestedAt: "2026-12-07T10:00:00.000Z",
      timingMode: "on_demand",
      pickup: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
      dropoff: {
        address: "台北市中正區北平西路3號",
        lat: 25.0478,
        lng: 121.5171,
      },
      serviceAreaDecision: "allow",
      serviceAreaCodes: ["TAIPEI_CORE"],
      serviceAreaReasonCodes: [],
    } as unknown as OwnedOrderRecord["bookingQualification"],
    createdAt: "2026-12-07T09:50:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    ...overrides,
  } as unknown as OwnedOrderRecord;
}

function createClaims(
  overrides: Partial<VoiceCapabilityTokenClaims> = {},
): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    servicePrincipalId: "voice-worker-principal",
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: [
      "address_resolve",
      "knowledge_search",
      "order_read_bound",
      "session_execute",
      "handoff_request",
    ],
    ...overrides,
  };
}

function createTrustedContext(
  overrides: Partial<TrustedExecutionContext> = {},
): TrustedExecutionContext {
  return {
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "resp_test_1",
    providerCallId: "call_tool_1",
    executionRef: "exec-redesign-1",
    sourceUtteranceRefs: ["utt_1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
    ...overrides,
  };
}

function createConversationalHarness() {
  const locationTasks = new Map<string, ConversationalLocationTaskState>();
  const taskIntents = new Map<string, Record<string, unknown>>([
    [
      "task_existing_order",
      {
        intentId: "intent-existing-order",
        taskRef: "task_existing_order",
        voiceSessionId: SESSION_ID,
        orderId: ORDER_ID,
        boundOrderId: ORDER_ID,
        action: "create_owned_order",
        intentType: "lookup",
        status: "committed",
      },
    ],
  ]);
  const proposals = new Map<string, Record<string, unknown>>();
  const links: Array<Record<string, unknown>> = [];
  const receipts: Array<Record<string, unknown>> = [
    {
      receiptId: "rcpt-existing-order",
      brandId: "brand-taipei-taxi",
      callId: CALL_ID,
      intentId: "intent-existing-order",
      action: "create_owned_order",
      status: "succeeded",
      orderId: ORDER_ID,
    },
  ];
  const applicationEvents: Array<Record<string, unknown>> = [];
  const cases = new Map<
    string,
    { caseNo: string; description: string; notes: string[] }
  >();
  const orders = new Map<string, OwnedOrderRecord>([[ORDER_ID, createOrder()]]);

  const identityGrants = new Map<string, Record<string, unknown>>([
    [
      "grant_refund_1",
      {
        grantId: "grant_refund_1",
        grantRef: "grant_refund_1",
        voiceSessionId: SESSION_ID,
        purpose: "refund_access",
        contactRef: "contact_verified_1",
        maskedDestination: "0912-***-678",
        status: "verified",
        createdAt: new Date().toISOString(),
      },
    ],
  ]);

  const sessionState: Record<string, unknown> = {
    voiceSessionId: SESSION_ID,
    callId: CALL_ID,
    resourceScopeId: SCOPE_ID,
    lineBindingId: "line-binding-taipei-1",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    version: 1,
    controlOwner: "ai",
    dialogState: "greeting",
    conversationMode: "active",
    inputEpoch: 1,
    handoffId: null,
    handoffRequestedAt: null,
    bookingDraftId: null,
  };

  let handoffSeq = 0;
  let proposalSeq = 0;

  const repository = {
    findSessionById: vi.fn(async (id: string) =>
      id === SESSION_ID ? { ...sessionState } : null,
    ),
    findResourceScopeById: vi.fn(async (id: string) =>
      id === SCOPE_ID
        ? {
            scopeId: SCOPE_ID,
            version: 1,
            resourceScopeId: SCOPE_ID,
            status: "active",
            brandId: "brand-taipei-taxi",
            runtimeMapping: {
              tenantId: "tenant-1",
              lineId: "line-binding-taipei-1",
              serviceLineCode: "taipei_city_taxi",
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
              approvedAutonomousZoneIds: ["zone_xinyi_av"],
              refundAutoMaxMinor: 500,
            },
          }
        : null,
    ),
    findSessionIntent: vi.fn(async () => ({
      intentId: "intent-existing-order",
      voiceSessionId: SESSION_ID,
      orderId: ORDER_ID,
      intentType: "lookup",
    })),
    listSessionIntents: vi.fn(async () => [...taskIntents.values()]),
    findIntentByOperationRef: vi.fn(async (sid: string, opRef: string) => {
      for (const intent of taskIntents.values()) {
        if (intent.voiceSessionId === sid && intent.operationRef === opRef) {
          return intent;
        }
      }
      return null;
    }),
    findReceiptByActionKey: vi.fn(
      async (_brandId: string, _callId: string, intentId: string) =>
        receipts.find((r) => r.intentId === intentId) ?? null,
    ),
    listCallResourceLinks: vi.fn(async (sid: string) =>
      links.filter((l) => l.voiceSessionId === sid),
    ),
    upsertCallResourceLink: vi.fn(async (input: Record<string, unknown>) => {
      const link = {
        linkId: `link_${links.length + 1}`,
        createdAt: new Date().toISOString(),
        ...input,
      };
      links.push(link);
      return link;
    }),
    bindIntentResource: vi.fn(async (input: Record<string, unknown>) => {
      for (const intent of taskIntents.values()) {
        if (intent.intentId === input.intentId) {
          Object.assign(intent, {
            boundOrderId: input.boundOrderId ?? intent.boundOrderId,
            targetResourceRef:
              input.targetResourceRef ?? intent.targetResourceRef,
            status: input.status ?? intent.status,
          });
          return intent;
        }
      }
      return null;
    }),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => {
      const ref = String(input.taskRef ?? `task_${taskIntents.size + 1}`);
      if (!taskIntents.has(ref)) {
        taskIntents.set(ref, {
          intentId: `intent_${taskIntents.size + 1}`,
          taskRef: ref,
          voiceSessionId: input.voiceSessionId,
          operationRef: input.operationRef,
          action: input.action,
          effect: input.effect,
          targetResourceType: input.targetResourceType ?? null,
          targetResourceRef: input.targetResourceRef ?? null,
          boundOrderId: null,
          status: input.status ?? "open",
          metadata: input.metadata ?? {},
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
      return taskIntents.get(ref);
    }),
    findResolvedLocationByRef: vi.fn(async (sid: string, ref: string) => {
      for (const task of locationTasks.values()) {
        if (task.voiceSessionId === sid && task.locationRef === ref) {
          return task.resolvedLocation;
        }
      }
      return null;
    }),
    upsertLocationTask: vi.fn(
      async (input: {
        locationTaskRef: string;
        voiceSessionId: string;
        taskRef: string;
        field: "pickup" | "dropoff";
        expectedVersion?: number;
        resolutionState: ConversationalLocationTaskState["resolutionState"];
        currentClues: Array<{
          clue_ref: string;
          field: string;
          value: unknown;
        }>;
        rejectedCandidateRefs: string[];
        candidates: Array<Record<string, unknown>>;
        selectedCandidateRef: string | null;
        locationRef: string | null;
        locationKind: string | null;
        resolvedLocation: Record<string, unknown> | null;
        pickupPlan: Record<string, unknown> | null;
        operationalStatus: ConversationalLocationTaskState["operationalStatus"];
        operationalNote?: string | null;
        expiresAt?: string | null;
      }) => {
        const existing = locationTasks.get(input.locationTaskRef);
        if (
          input.expectedVersion !== undefined &&
          existing &&
          existing.resolutionVersion !== input.expectedVersion
        ) {
          return null;
        }
        const nextVersion = existing ? existing.resolutionVersion + 1 : 1;
        const stored: ConversationalLocationTaskState = {
          locationTaskRef: input.locationTaskRef,
          voiceSessionId: input.voiceSessionId,
          taskRef: input.taskRef,
          field: input.field,
          resolutionVersion: nextVersion,
          resolutionState: input.resolutionState,
          currentClues: input.currentClues,
          rejectedCandidateRefs: input.rejectedCandidateRefs,
          candidates: input.candidates,
          selectedCandidateRef: input.selectedCandidateRef,
          locationRef: input.locationRef,
          locationKind: input.locationKind,
          resolvedLocation: input.resolvedLocation,
          pickupPlan: input.pickupPlan,
          operationalStatus: input.operationalStatus,
          expiresAt: input.expiresAt ?? null,
        };
        locationTasks.set(input.locationTaskRef, stored);
        return stored;
      },
    ),
    findLocationTaskByRef: vi.fn(
      async (ref: string) => locationTasks.get(ref) ?? null,
    ),
    createProposal: vi.fn(async (input: Record<string, unknown>) => {
      proposalSeq += 1;
      const proposalRef = String(input.proposalRef ?? `prop_${proposalSeq}`);
      const record = {
        proposalId: `pid_${proposalSeq}`,
        proposalRef,
        status: "draft",
        version: 1,
        confirmationId: null as string | null,
        confirmedAt: null as string | null,
        committedResourceRef: null as string | null,
        committedAt: null as string | null,
        failureReason: null as string | null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...input,
      };
      proposals.set(proposalRef, record);
      return record;
    }),
    findProposalByRef: vi.fn(async (ref: string) => proposals.get(ref) ?? null),
    listProposalsBySession: vi.fn(async (sid: string) =>
      [...proposals.values()].filter((p) => p.voiceSessionId === sid),
    ),
    updateProposalStatus: vi.fn(async (proposalId: string, status: string) => {
      for (const p of proposals.values()) {
        if (p.proposalId === proposalId || p.proposalRef === proposalId) {
          p.status = status;
          p.updatedAt = new Date().toISOString();
          return p;
        }
      }
      return null;
    }),
    appendApplicationEvent: vi.fn(async (event: Record<string, unknown>) => {
      applicationEvents.push(event);
      return event;
    }),
    listActiveIdentityGrants: vi.fn(async (sid: string, purpose?: string) =>
      [...identityGrants.values()].filter(
        (g) =>
          g.voiceSessionId === sid &&
          g.status === "verified" &&
          (!purpose || g.purpose === purpose),
      ),
    ),
    recordReceipt: vi.fn(async (input: Record<string, unknown>) => {
      const receipt = { receiptId: `rcpt_${receipts.length + 1}`, ...input };
      receipts.push(receipt);
      return receipt;
    }),
  } as unknown as VoiceBookingRepository;

  const handoffService = {
    enqueueWaitingHandoff: vi.fn(
      async (cmd: {
        reasonSummary: string;
        initiatedBy: string;
        customerGoal: string;
      }) => {
        handoffSeq += 1;
        const handoffId = `handoff_${handoffSeq}`;
        sessionState.conversationMode = "handoff_wait";
        sessionState.dialogState = "handoff_wait";
        sessionState.handoffId = handoffId;
        sessionState.version = Number(sessionState.version) + 1;
        return {
          handoffRef: handoffId,
          status: "queued",
          handoffVersion: 1,
          conversationMode: "handoff_wait",
          canCancel: true,
          reasonSummary: cmd.reasonSummary,
          customerGoal: cmd.customerGoal,
        };
      },
    ),
    getHandoffStatus: vi.fn(async (_sid: string, handoffRef: string) => {
      if (handoffRef !== sessionState.handoffId && handoffSeq === 0)
        return null;
      return {
        handoffRef,
        status:
          sessionState.conversationMode === "handoff_wait"
            ? "queued"
            : sessionState.conversationMode === "connecting"
              ? "connecting"
              : sessionState.conversationMode === "human"
                ? "connected"
                : "cancelled",
        conversationMode: sessionState.conversationMode,
        canCancel: sessionState.conversationMode === "handoff_wait",
        mediaAcked: sessionState.conversationMode === "human",
        assignedAgentId:
          sessionState.conversationMode === "human" ? "agent-taipei-1" : null,
      };
    }),
    cancelHandoff: vi.fn(async (cmd: { handoffRef: string }) => {
      if (
        sessionState.conversationMode === "connecting" ||
        sessionState.conversationMode === "human"
      ) {
        return {
          ok: false as const,
          errorCode: "TOO_LATE_CONNECTING" as const,
          message: "Agent connection is already in progress.",
        };
      }
      sessionState.conversationMode = "active";
      sessionState.dialogState = "collecting";
      sessionState.handoffId = null;
      sessionState.version = Number(sessionState.version) + 1;
      return {
        ok: true as const,
        handoffRef: cmd.handoffRef,
        status: "cancelled",
        session: { ...sessionState },
      };
    }),
  };

  const handoffPorts = new VoiceHandoffToolPorts(
    repository,
    handoffService as never,
  );

  const geoService = {
    health: () => ({ status: "healthy", failClosed: false, mode: "external" }),
    search: vi.fn(async ({ q }: { q: string }) => {
      if (q.includes("市府路")) {
        return {
          degraded: false,
          candidates: [
            {
              candidateId: "cand_cityhall_east",
              placeId: "place_cityhall_east",
              providerCandidateId: "prov_cityhall_east",
              label: "台北市政府（市府路東門）",
              address: "台北市信義區市府路1號",
              lat: 25.0375,
              lng: 121.5637,
              metadata: {
                region: "信義區",
                types: ["point_of_interest"],
                pickupZoneId: "zone_xinyi_av",
              },
            },
          ],
        };
      }
      if (q.includes("東三門")) {
        return {
          degraded: false,
          candidates: [
            {
              candidateId: "cand_tpe_east3",
              placeId: "place_tpe_east3",
              providerCandidateId: "prov_tpe_east3",
              label: "台北車站東三門計程車招呼站",
              address: "台北市中正區北平西路3號東三門",
              lat: 25.0478,
              lng: 121.5191,
              metadata: {
                region: "中正區",
                types: ["transit_station"],
                pickupZoneId: "zone_zhongzheng_taxi",
              },
            },
          ],
        };
      }
      return {
        degraded: false,
        candidates: [
          {
            candidateId: "cand_tpe_west",
            placeId: "place_tpe_west",
            providerCandidateId: "prov_tpe_west",
            label: "台北車站西一門",
            address: "台北市中正區忠孝西路一段49號",
            lat: 25.0476,
            lng: 121.5151,
            metadata: { region: "中正區", types: ["transit_station"] },
          },
          {
            candidateId: "cand_tpe_east",
            placeId: "place_tpe_east",
            providerCandidateId: "prov_tpe_east",
            label: "台北車站東三門",
            address: "台北市中正區北平西路3號",
            lat: 25.0478,
            lng: 121.5191,
            metadata: { region: "信義／中正交界", types: ["transit_station"] },
          },
        ],
      };
    }),
    resolve: vi.fn(
      async ({
        candidateId,
        addressText,
      }: {
        candidateId: string;
        addressText: string;
      }) => ({
        provider: "google_places",
        resolvedAt: new Date().toISOString(),
        address: {
          normalizedAddress: addressText,
          address: addressText,
          lat: candidateId.includes("cityhall") ? 25.0375 : 25.0478,
          lng: candidateId.includes("cityhall") ? 121.5637 : 121.5191,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      }),
    ),
  } as unknown as GeoService;

  const confirmation = {
    presentProposalConfirmation: vi.fn(
      async (input: { voiceSessionId: string; proposalRef: string }) => {
        const proposal = proposals.get(input.proposalRef);
        if (!proposal || proposal.voiceSessionId !== input.voiceSessionId) {
          return {
            ok: false as const,
            errorCode: "RESOURCE_NOT_ACCESSIBLE" as const,
            message: "Proposal missing.",
          };
        }
        // Single active confirmation slot: invalidate previous active slots
        for (const p of proposals.values()) {
          if (
            p.voiceSessionId === input.voiceSessionId &&
            p.proposalRef !== input.proposalRef &&
            p.status === "awaiting_confirmation"
          ) {
            p.status = "superseded";
          }
        }
        const confirmationId = `conf_${input.proposalRef}`;
        proposal.status = "awaiting_confirmation";
        proposal.confirmationId = confirmationId;
        return {
          ok: true as const,
          confirmationId,
          readbackPlaybackId: `pb_${input.proposalRef}`,
          proposal,
        };
      },
    ),
    respondToProposalConfirmation: vi.fn(
      async (input: {
        voiceSessionId: string;
        proposalRef: string;
        decision: "confirm" | "reject" | "correct" | "unclear";
        onConfirmed?: (
          tx: unknown,
          proposal: Record<string, unknown>,
          confirmationId: string,
        ) => Promise<unknown>;
      }) => {
        const proposal = proposals.get(input.proposalRef);
        if (!proposal || proposal.voiceSessionId !== input.voiceSessionId) {
          return {
            ok: false as const,
            errorCode: "RESOURCE_NOT_ACCESSIBLE" as const,
            message: "Proposal missing.",
          };
        }
        if (proposal.status !== "awaiting_confirmation") {
          return {
            ok: false as const,
            errorCode: "CONFIRMATION_NOT_ARMED" as const,
            message: "No active armed confirmation slot for this proposal.",
          };
        }
        if (input.decision !== "confirm") {
          proposal.status = input.decision === "reject" ? "rejected" : "draft";
          return {
            ok: true as const,
            status: input.decision,
            confirmationId: String(proposal.confirmationId),
            proposal,
          };
        }
        proposal.status = "accepted";
        const confirmationId = String(proposal.confirmationId);
        const executionResult = input.onConfirmed
          ? await input.onConfirmed(fakeTx, proposal, confirmationId)
          : undefined;
        return {
          ok: true as const,
          status: "accepted" as const,
          confirmationId,
          proposal,
          executionResult,
        };
      },
    ),
  };

  const authorization = new VoiceBookingAuthorizationService(repository);

  const guard = {
    authenticate: vi.fn(async () => createClaims()),
  } as unknown as VoiceCapabilityGuard;

  // VOICE-R03-QUALIFICATION-REQUALIFY-20261210: create_booking now runs the
  // formal `qualifyResolved` core (and fails closed instead of silently
  // skipping dispatch enqueue when `tx`/`commands` are unavailable), so
  // this harness needs a working transaction executor, command service,
  // and a resource-scope lookup that actually matches
  // `VoiceResourceScopeRecord`/the strict ordinary-taxi runtime-mapping
  // schema. This is a dedicated fixture for the draft service only -- the
  // pre-existing `repository.findResourceScopeById` mock (used elsewhere in
  // this file for its own, differently-shaped purpose) is untouched.
  const fakeTx = { query: vi.fn(async () => ({ rows: [] })) };
  const commandsService = { enqueue: vi.fn(async () => undefined) };
  const draftsRepository = {
    findSessionById: repository.findSessionById,
    findResourceScopeById: vi.fn(async () => ({
      scopeId: SCOPE_ID,
      status: "active",
      version: 1,
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      },
    })),
  };

  const domainPorts = new VoiceDomainToolPorts(
    handoffPorts,
    geoService,
    undefined,
    {
      sessions: {
        recordAiEvent: vi.fn(async () => undefined),
        advanceConversationState: vi.fn(async () => sessionState),
      } as never,
      sessionRepository: {
        findAssertedCallerPhone: vi.fn(async () => "0912345678"),
      } as never,
      contacts: {} as never,
      repository,
      drafts: new VoiceBookingDraftService(
        draftsRepository as never,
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
      confirmation: confirmation as never,
      credential: "test-confirmation-credential",
      commands: commandsService as never,
    },
    undefined,
    {
      retrieval: {
        search: vi.fn(async (query: string) => ({
          status: "grounded",
          evidence: [
            {
              documentId: "kb_baggage_01",
              version: 1,
              sourceHash: "a".repeat(64),
              effectiveFrom: "2026-01-01T00:00:00Z",
              effectiveTo: null,
              text: `查詢「${query}」：一般計程車後車廂可放置 1 件 29 吋行李或折疊輪椅；大型電動輪椅請預約無障礙計程車。`,
            },
          ],
        })),
      } as never,
      policy: {
        maskSensitiveData: (text: string) => ({
          maskedText: text,
          redactedFields: [],
        }),
      } as never,
    },
    {
      locationService: new VoiceLocationService(geoService),
      ownedMobility: {
        getOrder: vi.fn(async (id: string) => orders.get(id) ?? null),
        getOrderForRead: vi.fn(async (id: string) => orders.get(id) ?? null),
        listOrdersForRead: vi.fn(async (ids?: string[]) =>
          ids
            ? ids.map((id) => orders.get(id)).filter(Boolean)
            : [...orders.values()],
        ),
        listOrdersByPhone: vi.fn(async (phone: string) =>
          [...orders.values()].filter((o) => o.passenger.phone === phone),
        ),
        createVoiceOrder: vi.fn(async (input: Record<string, unknown>) => {
          const created = createOrder({
            orderId: String(input.orderId),
            orderNo: `TPE-NEW-${orders.size + 1}`,
            status: "created",
          });
          orders.set(created.orderId, created);
          return created;
        }),
        commitVoiceOrderMutation: vi.fn(
          async (
            orderId: string,
            _actor: string,
            mutator: (
              cur: OwnedOrderRecord,
              ver: number,
            ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
          ) => {
            const current = orders.get(orderId)!;
            const { order } = mutator(current, current.aggregateVersion ?? 1);
            orders.set(orderId, order);
            return order;
          },
        ),
        cancelOwnedOrder: vi.fn(
          async (orderId: string, input: { reason?: string }) => {
            const current = orders.get(orderId)!;
            const cancelled = {
              ...current,
              status: "cancelled" as const,
              cancelReason: input.reason ?? "caller_requested",
              aggregateVersion: (current.aggregateVersion ?? 1) + 1,
            };
            orders.set(orderId, cancelled);
            return cancelled;
          },
        ),
      } as never,
      complaints: {
        createComplaintCase: vi.fn(async (cmd: Record<string, unknown>) => {
          const caseNo = `CASE-20261207-${cases.size + 1}`;
          const c = {
            caseNo,
            description: String(cmd.description ?? ""),
            notes: [] as string[],
          };
          cases.set(caseNo, c);
          return c;
        }),
        addComplaintCaseNote: vi.fn(
          async (caseNo: string, input: { note: string }) => {
            const existing = cases.get(caseNo)!;
            existing.notes.push(input.note);
            return existing;
          },
        ),
        getComplaintCaseForOps: vi.fn(
          async (caseNo: string) => cases.get(caseNo) ?? null,
        ),
      } as never,
      paymentRefund: {
        evaluateVoiceRefundEligibility: vi.fn(async () => ({
          eligibility: "eligible_auto",
          reason: "司機逾時未到符合自動退費資格",
          refundableAmountMinor: 150,
          currency: "TWD",
          paymentStatus: "paid",
        })),
        executeVoicePolicyRefund: vi.fn(async () => ({
          refundId: "refund_exec_1",
          amountMinor: 150,
        })),
      } as never,
      handoffService: handoffService as never,
    },
  );

  const gateway = new VoiceToolGatewayService(
    guard,
    repository,
    authorization,
    domainPorts,
    {
      headers: { authorization: "Bearer test-voice-capability-token" },
      deadline: Date.now() + 10_000,
      signal: new AbortController().signal,
    },
  );

  return {
    gateway,
    domainPorts,
    geoService,
    locationStore: repository as unknown as ConversationalLocationStore,
    repository,
    sessionState,
    handoffService,
    proposals,
    links,
    cases,
    applicationEvents,
    // Carry the current turn (including handoff_wait) into the durable
    // callback stack. All three calls pass through gateway scope checks.
    async prepareCallback(
      args: Omit<
        Extract<VoiceAgentToolCall, { name: "prepare_callback" }>["args"],
        "contact_ref"
      >,
    ) {
      const callback = await createCallbackFixture({
        claims: createClaims(),
        callId: CALL_ID,
      });
      callback.session.conversation_mode = String(
        sessionState.conversationMode,
      );
      callback.session.dialog_state = String(sessionState.dialogState);
      callback.session.session_version = Number(sessionState.version);
      const callbackGateway = new VoiceToolGatewayService(
        guard,
        callback.repository,
        new VoiceBookingAuthorizationService(callback.repository),
        callback.ports,
        {
          headers: { authorization: "Bearer test-voice-capability-token" },
          deadline: Date.now() + 10_000,
          signal: new AbortController().signal,
        },
      );
      const execute = (toolCall: VoiceAgentToolCall) =>
        callbackGateway.executeToolCall({
          toolCall,
          trustedContext: createTrustedContext({
            executionRef: randomUUID(),
            sessionVersion: Number(sessionState.version),
          }),
        });
      const contact_ref = await verifyCallbackContact(execute);
      return execute({
        name: "prepare_callback",
        args: { ...args, contact_ref },
      });
    },
    runTool: async (
      name: VoiceAgentToolCall["name"],
      args: Record<string, unknown>,
      callId = `call_${Math.random().toString(36).slice(2, 10)}`,
    ) => {
      const parsedCall = voiceAgentToolCallSchema.parse({ name, args });
      return gateway.executeToolCall({
        toolCall: parsedCall,
        trustedContext: createTrustedContext({
          executionRef: callId,
          sessionVersion: Number(sessionState.version),
        }),
      });
    },
  };
}

describe("VOICE-LLM-REDESIGN-20261207 D1 acceptance suite", () => {
  it("VOICE-LLM-01: enforces the single 20-tool catalog and matches models-profiles.json byte-for-byte", () => {
    expect(VOICE_AGENT_TOOL_NAMES).toHaveLength(20);
    expect(Object.keys(VOICE_AGENT_TOOL_REGISTRY)).toHaveLength(20);

    const fixturePath = path.join(
      WORKTREE_ROOT,
      "tests/fixtures/unattended-voice/models-profiles.json",
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      tools_catalog: { tools: unknown[] };
    };
    const generated = buildProviderToolCatalog();
    expect(generated).toEqual(fixture.tools_catalog.tools);

    expect(() =>
      voiceAgentToolCallSchema.parse({
        name: "resolve_location",
        args: {
          mode: "search",
          field: "pickup",
          description: "台北車站",
          unknown_field: 1,
        },
      }),
    ).toThrow();

    const instructionsText = VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n");
    expect(instructionsText).not.toContain("請按 1");
    expect(instructionsText).not.toContain("按 2");
    expect(instructionsText).toContain("定位工具");
    expect(instructionsText).toContain("present_confirmation");
    expect(instructionsText).toContain("respond_to_confirmation");
    expect(instructionsText).toContain("request_handoff");
  });

  it("VOICE-LLM-02: resolves locations conversationally via search -> refine (CAS) -> select and enforces cross-field isolation", async () => {
    const h = createConversationalHarness();
    const locService = new VoiceLocationService(h.geoService);

    const searchRes = await locService.executeConversationalResolve({
      voiceSessionId: SESSION_ID,
      store: h.locationStore,
      input: {
        mode: "search",
        task_ref: "task_booking_out",
        field: "pickup",
        description: "台北車站",
      },
    });
    expect(searchRes.outcome).toBe("needs_input");
    expect(searchRes.data.resolution_state).toBe("selection_required");
    const locTaskRef = String(searchRes.data.location_task_ref);
    expect(searchRes.data.resolution_version).toBe(1);

    // CAS mismatch on refine
    const staleRefine = await locService.executeConversationalResolve({
      voiceSessionId: SESSION_ID,
      store: h.locationStore,
      input: {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 99,
        description: "台北車站東三門",
        clue_updates: [{ op: "set", field: "landmark", value: "東三門" }],
      },
    });
    expect(staleRefine.outcome).toBe("rejected");
    expect(staleRefine.errorCode).toBe("ORDER_VERSION_CHANGED");

    // Valid refine narrows candidates and increments version
    const refined = await locService.executeConversationalResolve({
      voiceSessionId: SESSION_ID,
      store: h.locationStore,
      input: {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        description: "台北車站東三門",
        clue_updates: [{ op: "set", field: "landmark", value: "東三門" }],
      },
    });
    expect(refined.outcome).toBe("needs_input");
    expect(refined.data.resolution_version).toBe(2);
    expect(refined.data.resolution_state).toBe("candidates");
    const refinedCandidates = refined.data.candidates as Array<{
      candidate_ref: string;
    }>;
    expect(refinedCandidates).toHaveLength(1);

    // Cross-field mismatch is rejected
    const crossField = await locService.executeConversationalResolve({
      voiceSessionId: SESSION_ID,
      store: h.locationStore,
      input: {
        mode: "select",
        field: "dropoff",
        location_task_ref: locTaskRef,
        expected_resolution_version: 2,
        candidate_ref: refinedCandidates[0]!.candidate_ref,
      },
    });
    expect(crossField.outcome).toBe("rejected");
    expect(crossField.errorCode).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Valid select succeeds
    const selected = await locService.executeConversationalResolve({
      voiceSessionId: SESSION_ID,
      store: h.locationStore,
      input: {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 2,
        candidate_ref: refinedCandidates[0]!.candidate_ref,
      },
    });
    expect(selected.outcome).toBe("ok");
    expect(selected.data.resolution_state).toBe("operationally_validated");
    expect(typeof selected.data.location_ref).toBe("string");
  });

  it("VOICE-LLM-03 & VOICE-LLM-04: handles multi-task calls in one session and enforces single active confirmation slot + VoiceConfirmationController readiness", async () => {
    const h = createConversationalHarness();

    const loc1 = await h.runTool("resolve_location", {
      mode: "search",
      task_ref: "task_trip_1",
      field: "pickup",
      description: "市府路1號",
    });
    const loc1Cand = (
      loc1.data.candidates as Array<{ candidate_ref: string }>
    )[0]!;
    const loc1Selected = await h.runTool("resolve_location", {
      mode: "select",
      field: "pickup",
      location_task_ref: loc1.data.location_task_ref,
      expected_resolution_version: loc1.data.resolution_version,
      candidate_ref: loc1Cand.candidate_ref,
    });
    expect(loc1Selected.outcome).toBe("ok");

    const drop1 = await h.runTool("resolve_location", {
      mode: "search",
      task_ref: "task_trip_1",
      field: "dropoff",
      description: "台北車站東三門",
    });
    const drop1Selected = await h.runTool("resolve_location", {
      mode: "select",
      field: "dropoff",
      location_task_ref: drop1.data.location_task_ref,
      expected_resolution_version: drop1.data.resolution_version,
      candidate_ref: (
        drop1.data.candidates as Array<{ candidate_ref: string }>
      )[0]!.candidate_ref,
    });
    expect(drop1Selected.outcome).toBe("ok");

    const prop1 = await h.runTool("prepare_booking", {
      task_ref: "task_trip_1",
      pickup_location_ref: loc1Selected.data.location_ref,
      dropoff_location_ref: drop1Selected.data.location_ref,
      timing: { mode: "on_demand" },
      passenger_count: 1,
    });
    expect(prop1.outcome).toBe("ok");

    const scheduledPickupAt = new Date(
      Date.now() + 2 * 3_600_000,
    ).toISOString();
    // VOICE-R03-QUALIFICATION-REQUALIFY-20261210: create_booking's confirm
    // effect now runs the same formal qualification core as `qualify()`
    // (`qualifyResolved` -> `validateBookingRequirements`), which has
    // always required verified vehicle capability / human handling for a
    // `required_capabilities` request (SD §6.4) -- previously
    // create_booking bypassed that validation entirely, so this exact
    // request (old behavior: accepted and silently booked ordinary_taxi
    // despite the wheelchair request) would now be rejected with
    // `BOOKING_REQUIREMENTS_UNSUPPORTED`. Dropped here since this test
    // exercises multi-task confirmation-slot handling, not capability
    // policy; wheelchair-request rejection has its own regression in
    // tests/unit/voice-r03-qualification-20261210/.
    const prop2 = await h.runTool("prepare_booking", {
      task_ref: "task_trip_2",
      pickup_location_ref: drop1Selected.data.location_ref,
      dropoff_location_ref: loc1Selected.data.location_ref,
      timing: {
        mode: "scheduled",
        pickup_at: scheduledPickupAt,
        time_zone: "Asia/Taipei",
      },
      passenger_count: 2,
    });
    expect(prop2.outcome).toBe("ok");
    expect(prop1.data.proposal_ref).not.toBe(prop2.data.proposal_ref);

    // Presenting prop1 then prop2 supersedes prop1's confirmation slot
    const pres1 = await h.runTool("present_confirmation", {
      proposal_ref: prop1.data.proposal_ref,
    });
    expect(pres1.outcome).toBe("ok");
    const pres2 = await h.runTool("present_confirmation", {
      proposal_ref: prop2.data.proposal_ref,
    });
    expect(pres2.outcome).toBe("ok");
    expect(h.proposals.get(String(prop1.data.proposal_ref))?.status).toBe(
      "superseded",
    );

    // Stale confirmation proposal is rejected
    const staleConfirm = await h.runTool("respond_to_confirmation", {
      proposal_ref: prop1.data.proposal_ref,
      decision: "confirm",
    });
    expect(staleConfirm.outcome).toBe("rejected");
    expect(staleConfirm.error_code).toBe("CONFIRMATION_NOT_ARMED");

    // Current confirmation succeeds and creates order
    const validConfirm = await h.runTool("respond_to_confirmation", {
      proposal_ref: prop2.data.proposal_ref,
      decision: "confirm",
    });
    expect(validConfirm.outcome).toBe("ok");
    expect(validConfirm.data.effect).toBe("create_booking");

    // Prepare customer case in the same call session
    const casePrep = await h.runTool("prepare_customer_case", {
      task_ref: "task_case_1",
      mode: "create",
      category: "general_inquiry",
      booking_ref: ORDER_ID,
      description: "乘客同步詢問無障礙車門高度與輪椅協助細節",
    });
    expect(casePrep.outcome).toBe("ok");

    // VoiceConfirmationController tracks awaitingAnswer state cleanly
    const script = "請確認為您預約明天下午兩點的無障礙計程車。";
    const ctrl = new VoiceConfirmationController({
      play: async () => undefined,
      clear: () => undefined,
      invalidate: async () => undefined,
    });
    expect(ctrl.isAwaitingAnswer()).toBe(false);
    await ctrl.readback({
      confirmationId: String(pres2.data.confirmation_id),
      readbackPlaybackId: "rb-play-1",
      snapshotHash: "a".repeat(64),
      script,
      readbackScriptHash: createHash("sha256").update(script).digest("hex"),
      templateVersion: "zh-TW-booking-v1",
      expectedDigit: "1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(
      ctrl.playbackCompleted({
        playbackId: "rb-play-1",
        eventId: "evt-1",
        outcome: "completed",
        source: "provider_playback",
      }),
    ).toBe(true);
    expect(ctrl.isAwaitingAnswer()).toBe(true);
    await ctrl.interrupt("unknown_input");
    expect(ctrl.isAwaitingAnswer()).toBe(false);
  });

  it("VOICE-LLM-05: supports knowledge search, cancellation, refund, case create/append, and callback proposals", async () => {
    const h = createConversationalHarness();

    const kb = await h.runTool("search_service_knowledge", {
      query: "大型行李與輪椅規定",
    });
    expect(kb.outcome).toBe("ok");
    expect(kb.data.status).toBe("grounded");
    expect(Array.isArray(kb.data.evidence)).toBe(true);

    const cancelPrep = await h.runTool("prepare_booking_cancellation", {
      task_ref: "task_cancel_1",
      booking_ref: ORDER_ID,
      reason: "行程改期需要取消",
    });
    expect(cancelPrep.outcome).toBe("ok");

    const cancelPres = await h.runTool("present_confirmation", {
      proposal_ref: cancelPrep.data.proposal_ref,
    });
    expect(cancelPres.outcome).toBe("ok");

    const cancelExec = await h.runTool("respond_to_confirmation", {
      proposal_ref: cancelPrep.data.proposal_ref,
      decision: "confirm",
    });
    expect(cancelExec.outcome).toBe("ok");
    expect(cancelExec.data.status).toBe("cancelled");

    const status = await h.runTool("get_operation_status", {
      operation_ref: cancelPrep.data.operation_ref,
    });
    expect(status.outcome).toBe("ok");

    const refundPrep = await h.runTool("prepare_refund", {
      task_ref: "task_refund_1",
      booking_ref: ORDER_ID,
      reason: "司機未到申請退費",
    });
    expect(refundPrep.outcome).toBe("ok");

    const caseCreate = await h.runTool("prepare_customer_case", {
      task_ref: "task_case_create",
      mode: "create",
      category: "lost_property",
      booking_ref: ORDER_ID,
      description: "黑色雨傘遺留在後座",
    });
    expect(caseCreate.outcome).toBe("ok");
    const casePres = await h.runTool("present_confirmation", {
      proposal_ref: caseCreate.data.proposal_ref,
    });
    expect(casePres.outcome).toBe("ok");
    const caseCommit = await h.runTool("respond_to_confirmation", {
      proposal_ref: caseCreate.data.proposal_ref,
      decision: "confirm",
    });
    expect(caseCommit.outcome).toBe("ok");

    const createdCaseNo = String(caseCommit.data.case_ref);
    const caseAppend = await h.runTool("prepare_customer_case", {
      task_ref: "task_case_append",
      mode: "append",
      category: "lost_property",
      case_ref: createdCaseNo,
      description: "補充：傘柄有金色貼紙",
    });
    expect(caseAppend.outcome).toBe("ok");

    const callbackPrep = await h.prepareCallback({
      task_ref: "task_cb_1",
      callback_window: "今天下午三點後",
      pending_goal: "確認遺失物協尋結果",
    });
    expect(callbackPrep.outcome).toBe("ok");
  });

  it("VOICE-LLM-06: enforces handoff_wait read/mutation rules, cancel_handoff before connecting, TOO_LATE_CONNECTING, and OWNER_CHANGED", async () => {
    const h = createConversationalHarness();

    const enqueued = await h.runTool("request_handoff", {
      initiated_by: "customer_request",
      reason_summary: "乘客要求真人協助對帳",
      customer_goal: "核對車資發票與明細",
    });
    expect(enqueued.outcome).toBe("ok");
    expect(h.sessionState.conversationMode).toBe("handoff_wait");
    const handoffRef = String(enqueued.data.handoff_ref);

    // Reads & callback stay allowed in handoff_wait
    const waitStatus = await h.runTool("get_handoff_status", {
      handoff_ref: handoffRef,
    });
    expect(waitStatus.outcome).toBe("ok");
    const waitBooking = await h.runTool("get_booking", {
      booking_ref: ORDER_ID,
    });
    expect(waitBooking.outcome).toBe("ok");
    const waitCb = await h.prepareCallback({
      task_ref: "task_cb_wait",
      callback_window: "兩小時內",
      pending_goal: "等待太久改約回撥",
      replace_handoff_ref: handoffRef,
    });
    expect(waitCb.outcome).toBe("ok");

    // Mutations are blocked in handoff_wait
    const blockedRefund = await h.runTool("prepare_refund", {
      task_ref: "task_refund_blocked",
      booking_ref: ORDER_ID,
      reason: "退費申請",
    });
    expect(blockedRefund.outcome).toBe("rejected");
    expect(blockedRefund.error_code).toBe("HANDOFF_WAIT_ACTIVE");

    // cancel_handoff while waiting restores active mode
    const cancelled = await h.runTool("cancel_handoff", {
      handoff_ref: handoffRef,
    });
    expect(cancelled.outcome).toBe("ok");
    expect(h.sessionState.conversationMode).toBe("active");

    // Re-enqueue then advance into connecting -> gateway OWNER_CHANGED + service TOO_LATE_CONNECTING
    const enqueued2 = await h.runTool("request_handoff", {
      initiated_by: "assistant_judgment",
      reason_summary: "再次轉接真人",
      customer_goal: "專案異常處理",
    });
    expect(enqueued2.outcome).toBe("ok");
    const handoffRef2 = String(enqueued2.data.handoff_ref);

    h.sessionState.conversationMode = "connecting";
    h.sessionState.dialogState = "connecting";

    const lateCancelDirect = await h.handoffService.cancelHandoff({
      handoffRef: handoffRef2,
    });
    expect(lateCancelDirect.ok).toBe(false);
    if (!lateCancelDirect.ok) {
      expect(lateCancelDirect.errorCode).toBe("TOO_LATE_CONNECTING");
    }

    const lateTool = await h.runTool("get_handoff_status", {
      handoff_ref: handoffRef2,
    });
    expect(lateTool.outcome).toBe("rejected");
    expect(lateTool.error_code).toBe("OWNER_CHANGED");

    h.sessionState.conversationMode = "human";
    h.sessionState.dialogState = "human_controlled";
    const humanModeBlocked = await h.runTool("list_bookings", {});
    expect(humanModeBlocked.outcome).toBe("rejected");
    expect(humanModeBlocked.error_code).toBe("OWNER_CHANGED");

    // Once controlOwner transfers to human, gateway throws voice_session_not_owner
    h.sessionState.controlOwner = "human";
    await expect(h.runTool("list_bookings", {})).rejects.toThrow(
      "voice_session_not_owner",
    );
  });

  it("VOICE-LLM-07: switches verified replies per turn without treating mixed input as proof of output capability", () => {
    const verifiedBoth = replyLanguagesFromEnv({
      VOICE_REPLY_VERIFIED_LANGUAGES: "nan-TW",
    });
    expect(resolveReplyLanguage(undefined, verifiedBoth)).toBe("cmn-TW");
    expect(resolveReplyLanguage("nan-TW", verifiedBoth)).toBe("nan-TW");
    expect(resolveReplyLanguage("cmn-TW", verifiedBoth)).toBe("cmn-TW");
    expect(resolveReplyLanguage("hak-TW", replyLanguagesFromEnv({}))).toBe(
      "cmn-TW",
    );

    const evidence = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: ["cmn-TW", "nan-TW"],
      comprehensionChecksTotal: 0,
      comprehensionChecksCorrect: 0,
      requiredOutputLanguage: "nan-TW",
      verifiedOutputLanguages: replyLanguagesFromEnv({}),
    });
    expect(evidence.find((row) => row.language === "nan-TW")).toMatchObject({
      comprehensionEvidenced: null,
      outputEvidenced: false,
      outputFallbackLanguage: "cmn-TW",
    });
  });

  it("VOICE-LLM-08: schedules parallel reads, serializes mutations, avoids duplicate tool submissions, coalesces requestResponse, and truncates on confirmedAudioMs", async () => {
    let eventListener: ((event: NativeVoiceDuplexEvent) => void) | undefined;
    const submitted: Array<{ callId: string; result: unknown }> = [];
    const requestResponse = vi.fn();
    const truncate = vi.fn(async (itemId: string, audioEndMs: number) => ({
      itemId,
      audioEndMs,
      truncated: true,
      truncatedAt: new Date().toISOString(),
      reason: "caller_barge_in" as const,
      mode: "provider_truncate" as const,
    }));
    const cancelResponse = vi.fn();

    const duplex: NativeAudioDuplexSession = {
      candidateId: "openai_realtime",
      supportsInputTranscript: true,
      isConnected: () => true,
      isTerminated: () => false,
      onEvent(listener) {
        eventListener = listener;
        return () => undefined;
      },
      async connect() {},
      async reconnect() {},
      sendAudioFrame() {},
      commitInput() {},
      clearInput() {},
      cancelResponse,
      truncate,
      terminate() {},
      submitToolResult(callId, result) {
        submitted.push({ callId, result });
      },
      requestResponse,
    };

    const pbx: NativePbxAudioPort = {
      sendAudio: vi.fn((_sid, _chunk, onTransmitted) => {
        onTransmitted?.();
      }),
      flush: vi.fn(),
    };

    const activeOrder: string[] = [];
    let releaseRead1!: () => void;
    const read1Gate = new Promise<void>((resolve) => {
      releaseRead1 = resolve;
    });

    const route = new NativeVoiceCallRoute({
      sessionId: SESSION_ID,
      scopeId: SCOPE_ID,
      principalId: "ai-principal-test",
      pbx,
      outputSampleRateHz: 8000,
      createDuplexSession: () => duplex,
      executeToolCall: async (proposal, callId) => {
        activeOrder.push(`start:${proposal.name}:${callId}`);
        if (callId === "c1") {
          await read1Gate;
        } else {
          await Promise.resolve();
        }
        activeOrder.push(`end:${proposal.name}:${callId}`);
        return {
          tool: proposal.name,
          outcome: "ok",
          data: { callId },
          correlation_ref: callId,
        };
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    // Emit two reads (c1 slow, c2 fast) + duplicate c1 + one mutation (c3)
    eventListener?.({
      kind: "tool_proposal",
      responseId: "resp-tools-1",
      itemId: "item-tools-1",
      callId: "c1",
      proposal: { name: "list_bookings", args: {} },
    });
    eventListener?.({
      kind: "tool_proposal",
      responseId: "resp-tools-1",
      itemId: "item-tools-1",
      callId: "c1",
      proposal: { name: "list_bookings", args: {} },
    });
    eventListener?.({
      kind: "tool_proposal",
      responseId: "resp-tools-1",
      itemId: "item-tools-2",
      callId: "c2",
      proposal: { name: "get_booking", args: { booking_ref: ORDER_ID } },
    });
    eventListener?.({
      kind: "tool_proposal",
      responseId: "resp-tools-1",
      itemId: "item-tools-3",
      callId: "c3",
      proposal: {
        name: "prepare_callback",
        args: {
          task_ref: "t1",
          contact_ref: "contact_verified_1",
          callback_window: "下午",
          pending_goal: "回電追蹤",
        },
      },
    });

    // Wait microtasks so c2 finishes concurrently while c1 blocks c3
    await new Promise((r) => setTimeout(r, 20));
    expect(activeOrder).toContain("start:list_bookings:c1");
    expect(activeOrder).toContain("start:get_booking:c2");
    expect(activeOrder).toContain("end:get_booking:c2");
    expect(activeOrder).not.toContain("start:prepare_callback:c3");

    releaseRead1();
    await new Promise((r) => setTimeout(r, 20));
    expect(activeOrder).toContain("end:list_bookings:c1");
    expect(activeOrder).toContain("start:prepare_callback:c3");
    expect(activeOrder).toContain("end:prepare_callback:c3");
    expect(submitted.map((s) => s.callId).sort()).toEqual(["c1", "c2", "c3"]);
    expect(requestResponse).toHaveBeenCalledTimes(1);

    // Barge-in during active item invokes truncate with confirmed transmitted ms
    eventListener?.({ kind: "response_started", responseId: "resp-1" });
    eventListener?.({
      kind: "audio_output",
      responseId: "resp-1",
      itemId: "item-1",
      outputIndex: 0,
      contentIndex: 0,
      sequence: 1,
      audio: new Uint8Array(320),
    });
    await new Promise((r) => setTimeout(r, 20));
    // 0x00 in G.711 mu-law decodes to high-energy PCM samples exceeding VAD threshold
    route.handleInboundAudio(new Uint8Array(320).fill(0x00));
    await new Promise((r) => setTimeout(r, 30));
    expect(truncate).toHaveBeenCalledWith("item-1", 40);
    route.close();
  });

  it("VOICE-LLM-09: verifies retired legacy layers and duplicate AI entry points stay completely absent from production code", () => {
    const collectSourceFiles = (dir: string): string[] => {
      if (!existsSync(dir)) return [];
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) out.push(...collectSourceFiles(full));
        else if (/\.(ts|tsx|js|mjs)$/.test(entry)) out.push(full);
      }
      return out;
    };

    const stripComments = (source: string): string =>
      source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    expect(
      existsSync(
        path.join(
          WORKTREE_ROOT,
          "apps/voice-media-worker/src/dialogue/intent-routing",
        ),
      ),
    ).toBe(false);

    const sourceFiles = [
      ...collectSourceFiles(path.join(WORKTREE_ROOT, "apps/api/src")),
      ...collectSourceFiles(
        path.join(WORKTREE_ROOT, "apps/voice-media-worker/src"),
      ),
      ...collectSourceFiles(
        path.join(WORKTREE_ROOT, "apps/ops-console-web/src"),
      ),
      ...collectSourceFiles(path.join(WORKTREE_ROOT, "packages/contracts/src")),
    ];

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      {
        label: "dialogue/intent-routing import",
        regex: /dialogue\/intent-routing/,
      },
      {
        label: "VoiceOperationPolicyService",
        regex: /\bVoiceOperationPolicyService\b/,
      },
      { label: "DRTS_REALTIME_TOOLS", regex: /\bDRTS_REALTIME_TOOLS\b/ },
      {
        label: "class VoiceLanguageRouter",
        regex: /\bclass VoiceLanguageRouter\b/,
      },
      {
        label: "class VoiceHandoffOnlyToolPorts",
        regex: /\bclass VoiceHandoffOnlyToolPorts\b/,
      },
      {
        label: "retired POST sessions/:sessionId/handoffs route",
        regex: /@Post\(["']sessions\/:sessionId\/handoffs["']\)/,
      },
    ];

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = stripComments(readFileSync(file, "utf8"));
      for (const rule of forbiddenPatterns) {
        if (rule.regex.test(content)) {
          violations.push(
            `${path.relative(WORKTREE_ROOT, file)}: matched ${rule.label}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
