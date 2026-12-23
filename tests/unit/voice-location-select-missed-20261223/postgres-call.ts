/**
 * VOICE-LOCATION-SELECT-MISSED-20261223: one simulated call against a real
 * PostgreSQL database.
 *
 * Real: V0147 repositories, VoiceSessionService (encrypted dialogue
 * snapshots), VoiceLocationService, VoiceToolGatewayService,
 * VoiceDomainToolPorts, VoiceConfirmationService, qualification, service area,
 * order creation, and the media worker's own NativeProviderRecovery task
 * bookkeeping (it decides what is persisted after each tool result and which
 * calls it refuses to forward).
 * Synthetic: the external geocoding provider, the capability signature, the
 * model (each test states the tool calls) and the caller's audio.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  voiceAgentToolCallSchema,
  type GeocodeCandidate,
  type GeoPoint,
  type VoiceAgentToolCall,
  type VoiceCapabilityScope,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { NativeProviderRecovery } from "../../../apps/voice-media-worker/src/server/native-provider-recovery";
import {
  buildTrustedExecutionContext,
  scopeForVoiceTool,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { createJourneyHarness } from "../../integration/voice-customer-service/w7-journey-geo/postgres-harness";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

export const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;

type StopField = "pickup" | "dropoff";
type ResolveArgs = Extract<
  VoiceAgentToolCall,
  { name: "resolve_location" }
>["args"];
type BookingArgs = Extract<
  VoiceAgentToolCall,
  { name: "prepare_booking" }
>["args"];

/** Inside the seeded TAIPEI_CORE area and clear of its pickup restriction. */
export const IN_AREA: GeoPoint = { lat: 25.06, lng: 121.52 };
export const OUT_OF_AREA: GeoPoint = { lat: 22.62, lng: 120.3 };

export function place(
  id: string,
  location: GeoPoint = IN_AREA,
  metadata: Record<string, unknown> = { curbsideStopAllowed: true },
): GeocodeCandidate {
  return {
    candidateId: `provider-${id}`,
    providerCandidateId: `provider-${id}`,
    placeId: `stable-${id}`,
    provider: "google",
    displayName: `測試地點${id}`,
    address: `測試市測試路${id}號`,
    location,
    confidence: "exact",
    metadata,
  };
}

/** The only external boundary: what the geocoding provider would answer. */
export class SyntheticGeo {
  readonly answers: Record<StopField, GeocodeCandidate[]> = {
    pickup: [place("P1")],
    dropoff: [place("D1", { lat: 25.062, lng: 121.523 })],
  };
  readonly resolved: string[] = [];
  /** Set to make the next resolve calls fail like the provider would. */
  resolveFailure: Error | undefined;
  /** Runs while a select waits for the provider, before it writes. */
  duringResolve: ((placeId: string) => Promise<void>) | undefined;
  private readonly known = new Map<string, GeocodeCandidate>();

  readonly service = {
    health: () => ({
      status: "healthy",
      failClosed: false,
      mode: "external",
    }),
    search: async ({ q }: { q: string }) => {
      const candidates =
        this.answers[q.includes("上車") ? "pickup" : "dropoff"];
      for (const c of candidates) this.known.set(c.placeId!, c);
      return { degraded: false, candidates };
    },
    resolve: async ({ placeId }: { placeId?: string | null }) => {
      if (this.resolveFailure) throw this.resolveFailure;
      await this.duringResolve?.(String(placeId));
      this.resolved.push(String(placeId));
      const found = this.known.get(String(placeId))!;
      return {
        provider: "google",
        resolvedAt: new Date().toISOString(),
        address: {
          address: found.address,
          normalizedAddress: found.address,
          ...found.location,
          placeId,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      };
    },
  } as unknown as GeoService;
}

export function createCallHarness() {
  const h = createJourneyHarness();
  const savedEnv = { ...process.env };

  async function open() {
    process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "select-missed-k1";
    process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
      randomBytes(32).toString("base64");
    await h.open();
  }

  async function close() {
    for (const key of [
      "VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION",
      "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
    ]) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await h.close();
  }

  async function startCall(
    geo = new SyntheticGeo(),
    runtimeProfile?: Record<string, unknown>,
  ) {
    const seeded = await h.seedSession();
    const { sid } = seeded;
    // A call that has just been admitted, with nothing awaiting an answer.
    await h
      .read()
      .query(
        `UPDATE voice.session SET dialog_state='collecting', confirmation_state='absent' WHERE voice_session_id=$1`,
        [sid],
      );
    if (runtimeProfile)
      await h
        .read()
        .query(
          "UPDATE voice.resource_scope SET runtime_mapping=$2::jsonb WHERE scope_id=$1",
          [seeded.scopeId, JSON.stringify(runtimeProfile)],
        );
    const sessions = new VoiceSessionService(
      h.sessionRepository,
      undefined,
      undefined,
      new VoiceRetentionService(),
    );
    const { booking, domain } = h.ports as unknown as {
      booking: Record<string, unknown>;
      domain: Record<string, unknown>;
    };
    const ports = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(h.repository, {} as never),
      undefined,
      undefined,
      { ...booking, sessions } as never,
      undefined,
      undefined,
      {
        ...domain,
        locationService: new VoiceLocationService(geo.service),
      } as never,
    );

    async function session() {
      const row = await h.repository.findSessionById(sid);
      if (!row) throw new Error("Missing synthetic session");
      return row;
    }

    /** How long the gateway gives one tool call. */
    const turn = { ms: 15_000 };

    async function execute(
      call: VoiceAgentToolCall,
      callId: string,
      extra: Partial<Parameters<typeof buildTrustedExecutionContext>[0]> = {},
    ): Promise<VoiceToolExecutionResult> {
      const live = await session();
      // The same two scopes native-confirmation-wiring.ts asks for. A
      // prepare_booking token therefore never carries address_resolve.
      const scopes: VoiceCapabilityScope[] = [
        "session_execute",
        scopeForVoiceTool(call.name),
      ];
      const claims = {
        iss: "select-missed-test",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 300,
        servicePrincipalId: "svc-voice-media-worker",
        voiceSessionId: sid,
        resourceScopeId: live.resourceScopeId,
        routeProfileVersion: live.routeProfileVersion,
        leaseEpoch: live.leaseEpoch,
        scopes,
      };
      const gateway = new VoiceToolGatewayService(
        { authenticate: async () => claims } as unknown as VoiceCapabilityGuard,
        h.repository,
        new VoiceBookingAuthorizationService(h.repository, h.orders),
        ports,
        {
          headers: {},
          deadline: Date.now() + turn.ms,
          signal: new AbortController().signal,
        },
      );
      return gateway.executeToolCall({
        toolCall: call,
        trustedContext: buildTrustedExecutionContext({
          voiceSessionId: sid,
          resourceScopeId: live.resourceScopeId,
          routeProfileVersion: live.routeProfileVersion,
          leaseEpoch: live.leaseEpoch,
          sessionVersion: live.sessionVersion,
          inputEpoch: live.inputEpoch,
          lastProcessedInputSequence: live.lastAppliedControlSequence,
          sourceUtteranceRefs: ["utt_1"],
          providerConnectionGeneration: 1,
          providerCallId: callId,
          ...extra,
        }),
      });
    }

    const recovery = new NativeProviderRecovery(
      {
        signal: new AbortController().signal,
        api: {
          getSession: async () => ({ session: await session() }),
          issueCapability: async () => ({ token: "synthetic" }),
          getDialogueSnapshotRestoration: () =>
            sessions.getDialogueSnapshotRestoration(sid),
          resolveInput: async (
            _sid: string,
            _token: string,
            input: {
              expectedSessionVersion: number;
              inputEpoch: number;
              resolution: "relevant";
            },
          ) => ({
            session: await sessions.resolveInput(
              sid,
              input.expectedSessionVersion,
              input.inputEpoch,
              input.resolution,
            ),
          }),
          persistDialogueSnapshot: async (
            _sid: string,
            _token: string,
            input: Record<string, unknown>,
          ) => {
            const live = await session();
            return sessions.persistDialogueSnapshot({
              ...input,
              voiceSessionId: sid,
              expectedResourceScopeId: live.resourceScopeId,
              expectedRouteProfileVersion: live.routeProfileVersion,
              expectedLeaseEpoch: live.leaseEpoch,
            } as never);
          },
        } as never,
      },
      (await session()) as never,
      {
        isConnected: () => true,
        isTerminated: () => false,
        getConnectionGeneration: () => 1,
      } as never,
      () => true,
      () => undefined,
      () => undefined,
    );

    /** One tool call in the order native-voice-route.ts runs it. */
    async function tool(raw: {
      name: VoiceAgentToolCall["name"];
      args: Record<string, unknown>;
    }): Promise<VoiceToolExecutionResult & { refusedByWorker?: true }> {
      const call = voiceAgentToolCallSchema.parse(raw);
      const callId = `call_${randomUUID().slice(0, 12)}`;
      const refused = recovery.tasks.rejection(call, callId);
      if (!refused) recovery.trackPreparation(call, callId, 1);
      const result = refused ?? (await execute(call, callId));
      const changed = recovery.recordToolResult(call, callId, result, false);
      if (changed)
        await recovery.persistTask(changed, new AbortController().signal);
      return refused ? { ...result, refusedByWorker: true } : result;
    }

    const resolve = (args: ResolveArgs) =>
      tool({ name: "resolve_location", args });

    async function search(field: StopField, taskRef?: string) {
      const result = await resolve({
        mode: "search",
        field,
        description: field === "pickup" ? "上車地點" : "下車地點",
        ...(taskRef ? { task_ref: taskRef } : {}),
      });
      if (result.outcome !== "needs_input")
        throw new Error(JSON.stringify(result));
      const data = result.data as {
        task_ref: string;
        location_task_ref: string;
        resolution_version: number;
        candidates: { candidate_ref: string; label: string }[];
      };
      return {
        field,
        taskRef: data.task_ref,
        locationTaskRef: data.location_task_ref,
        version: data.resolution_version,
        candidateRefs: data.candidates.map((c) => c.candidate_ref),
      };
    }

    const select = (
      found: Awaited<ReturnType<typeof search>>,
      over: Partial<Extract<ResolveArgs, { mode: "select" }>> = {},
    ) =>
      resolve({
        mode: "select",
        field: found.field,
        location_task_ref: found.locationTaskRef,
        expected_resolution_version: found.version,
        candidate_ref: found.candidateRefs[0]!,
        ...over,
      });

    const book = (
      pickup: string,
      dropoff: string,
      over: Partial<BookingArgs> = {},
    ) =>
      tool({
        name: "prepare_booking",
        args: {
          pickup_location_ref: pickup,
          dropoff_location_ref: dropoff,
          timing: { mode: "on_demand" },
          passenger_count: 1,
          ...over,
        },
      });

    const present = (proposalRef: string) =>
      tool({
        name: "present_confirmation",
        args: { proposal_ref: proposalRef },
      });

    /** The system finishes the readback and the caller answers it. */
    async function answer(
      proposalRef: string,
      confirmationId: string,
      decision: "confirm" | "reject" | "correct",
    ) {
      const evidence = await captureR03CallerEvidence(
        sid,
        confirmationId,
        async (playback) =>
          h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId,
            ...playback,
          }),
      );
      const call = voiceAgentToolCallSchema.parse({
        name: "respond_to_confirmation",
        args: { proposal_ref: proposalRef, decision },
      });
      return execute(call, `call_${randomUUID().slice(0, 12)}`, {
        sourceUtteranceRefs: [...(evidence.sourceUtteranceRefs ?? [])],
        ...(evidence.confirmationUtterance
          ? { confirmationUtterance: evidence.confirmationUtterance }
          : {}),
        ...(evidence.providerCallId
          ? { providerCallId: evidence.providerCallId }
          : {}),
        ...(evidence.providerResponseId
          ? { providerResponseId: evidence.providerResponseId }
          : {}),
      });
    }

    const locationRows = async () =>
      (
        await h.read().query(
          `SELECT location_task_ref, field, resolution_version, resolution_state,
                  selected_candidate_ref, location_ref, operational_status
             FROM voice.location_task WHERE voice_session_id=$1
            ORDER BY created_at`,
          [sid],
        )
      ).rows as {
        location_task_ref: string;
        field: StopField;
        resolution_version: number;
        resolution_state: string;
        selected_candidate_ref: string | null;
        location_ref: string | null;
        operational_status: string;
      }[];

    const counts = async () =>
      (
        await h.read().query(
          `SELECT
             (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE call_id=$2) AS orders,
             (SELECT count(*)::int FROM voice.proposal WHERE voice_session_id=$1) AS proposals`,
          [sid, seeded.callId],
        )
      ).rows[0] as { orders: number; proposals: number };

    const expire = (locationTaskRef: string) =>
      h
        .read()
        .query(
          "UPDATE voice.location_task SET expires_at=now()-interval '1 second' WHERE location_task_ref=$1",
          [locationTaskRef],
        );

    /** A call the API answers without the media worker's bookkeeping. */
    const direct = (raw: {
      name: VoiceAgentToolCall["name"];
      args: Record<string, unknown>;
    }) =>
      execute(
        voiceAgentToolCallSchema.parse(raw),
        `call_${randomUUID().slice(0, 12)}`,
      );

    return {
      ...seeded,
      geo,
      turn,
      tool,
      direct,
      resolve,
      search,
      select,
      book,
      present,
      answer,
      locationRows,
      counts,
      expire,
    };
  }

  return { open, close, startCall, read: h.read, repository: h.repository };
}
