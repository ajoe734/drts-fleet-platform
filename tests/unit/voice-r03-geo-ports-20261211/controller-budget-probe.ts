import { randomBytes, randomUUID } from "node:crypto";
import type { VoiceToolExecutionRequest } from "@drts/contracts";
import type { Pool } from "pg";
import { onTestFinished, vi } from "vitest";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import {
  VOICE_CAPABILITY_ISSUE_SCOPE,
  VoiceCapabilityService,
} from "../../../apps/api/src/common/auth/voice-capability.service";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import {
  GeoCallScope,
  withGeoCallScope,
} from "../../../apps/api/src/modules/geo/geo.provider";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceGeoCallBudget } from "../../../apps/api/src/modules/voice-booking/voice-geo-call-budget";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";

const address = "測試大樓";
// All calls in one test file share an issuer, even when a test opens two sessions.
const testKeyRing = JSON.stringify([
  {
    kid: randomUUID(),
    status: "active",
    algorithm: "HS256",
    privateKey: randomBytes(32).toString("hex"),
  },
]);

type Sequence =
  | "sequential"
  | "parallel"
  | "reconnect"
  | "explicit-budget-control";

// Supply raw rows at the PG boundary. The repository, guard, gateway and
// authorization service still resolve the session, scope and order access.
function bookingRepository(voiceSessionId: string, resourceScopeId: string) {
  const now = new Date();
  const session = {
    voice_session_id: voiceSessionId,
    resource_scope_id: resourceScopeId,
    call_id: randomUUID(),
    line_binding_id: randomUUID(),
    route_profile_version: 1,
    lease_epoch: 1,
    session_version: 1,
    dialog_state: "resolving",
    control_owner: "ai",
    media_state: "active",
    conversation_mode: "active",
    created_at: now,
    updated_at: now,
  };
  const scope = {
    scope_id: resourceScopeId,
    brand_id: "demo",
    status: "active",
    runtime_mapping: {},
  };
  const pool = {
    async query(sql: string, [id]: unknown[]) {
      if (sql.includes("FROM voice.session "))
        return { rows: id === voiceSessionId ? [session] : [] };
      if (sql.includes("FROM voice.resource_scope "))
        return { rows: id === resourceScopeId ? [scope] : [] };
      if (/FROM voice\.(intent|identity_grant|call_resource_link)\b/.test(sql))
        return { rows: [] };
      throw new Error(`Unexpected booking query: ${sql}`);
    },
  };
  const booking = new VoiceBookingRepository(new DatabaseService(pool as Pool));
  // Keep the original probe's production in-memory revision store. No PG
  // conflict, lock or transaction semantics are inferred from this fixture.
  const revisions = new InMemoryVoiceLocationRevisionRepository();
  return Object.assign(booking, {
    findLocationTaskByRef: revisions.findLocationTaskByRef.bind(revisions),
    upsertLocationTask: revisions.upsertLocationTask.bind(revisions),
    invalidateProposalsForTask:
      revisions.invalidateProposalsForTask.bind(revisions),
  });
}

function offlineGeo() {
  const env = {
    DRTS_ENV: "dev",
    MAP_PROVIDER_MODE: "external",
    MAP_PROVIDER_NAME: "google",
    GOOGLE_MAPS_GEOCODING_API_KEY: "fixture",
    GOOGLE_MAPS_ROUTES_API_KEY: "fixture",
    GOOGLE_MAPS_DESTINATIONS_ENABLED: "true",
  };
  const config = new GeoProviderConfigService(env);
  const counts = { requests: 0, searches: 0, posts: 0 };
  const http: typeof fetch = async (url, init) => {
    counts.requests++;
    if (
      init?.method === "POST" &&
      String(url) === "https://geocode.googleapis.com/v4/geocode/destinations"
    ) {
      counts.posts++;
      return Response.json({ destinations: [] });
    }
    if (
      init?.method !== "GET" ||
      !String(url).startsWith(
        "https://maps.googleapis.com/maps/api/geocode/json?",
      )
    )
      throw new Error("Unexpected geo request");
    counts.searches++;
    return Response.json({
      status: "OK",
      results: [
        {
          place_id: "sample",
          types: ["premise"],
          formatted_address: address,
          geometry: {
            location: { lat: 25, lng: 121 },
            location_type: "ROOFTOP",
          },
        },
      ],
    });
  };
  return {
    geo: new GeoService(new GoogleGeoProvider(http, env), config),
    counts,
    limit: config.googleDestinations().maxRequestsPerCall,
  };
}

function createCall() {
  const voiceSessionId = randomUUID();
  const resourceScopeId = randomUUID();
  const booking = bookingRepository(voiceSessionId, resourceScopeId);
  const sessions = new VoiceSessionRepository(); // No database for reservations.
  const transactions = vi.spyOn(sessions, "withTransaction");
  onTestFinished(() => {
    transactions.mockRestore();
    vi.unstubAllEnvs();
  });
  vi.stubEnv("JWT_KEY_RING_JSON", testKeyRing);
  const capability = new VoiceCapabilityService();
  const guard = new VoiceCapabilityGuard(capability, booking);
  const { token } = capability.issue(
    {
      authMode: "jwt_bearer",
      actorType: "system",
      actorId: "fixture",
      realm: "system",
      tenantId: null,
      roleFamilies: [],
      roles: [],
      scopes: [VOICE_CAPABILITY_ISSUE_SCOPE],
      requestId: null,
    },
    {
      voiceSessionId,
      resourceScopeId,
      leaseEpoch: 1,
      routeProfileVersion: 1,
      scopes: ["address_resolve"],
    },
  );
  const headers = { authorization: `Bearer ${token}` };
  const { geo, counts, limit } = offlineGeo();
  const locations = new VoiceLocationService(geo);
  const sessionService = new VoiceSessionService(sessions);
  const drafts = new VoiceBookingDraftService(
    booking,
    locations,
    new ServiceAreaService(),
    new ServiceProductService(new AuditNotificationService()),
  );
  const evidence = new VoiceEvidenceService(
    new VoiceCheckpointRepository(),
    booking,
  );
  const controller = new VoiceBookingController(
    new VoiceBookingMetricsService(),
    new VoiceUsageService(),
    undefined,
    capability,
    guard,
    sessionService,
    booking,
    new VoiceBookingAuthorizationService(booking),
    new VoiceHandoffService(
      sessions,
      sessionService,
      booking,
      new VoiceHandoffQueueService(),
    ),
    undefined,
    geo,
    undefined,
    new VoiceContactService(sessions),
    sessions,
    drafts,
    new VoiceConfirmationService(booking, evidence, drafts),
    undefined, // frequent places
    undefined, // PBX admission
    undefined, // knowledge retrieval
    undefined, // policy
    evidence,
    undefined, // booking commands
    locations,
  );

  function observe() {
    return {
      ...counts,
      withTransaction: transactions.mock.calls.length,
      limit,
    };
  }
  return {
    controller,
    voiceSessionId,
    resourceScopeId,
    headers,
    guard,
    booking,
    sessions,
    observe,
  };
}

export function createControllerBudgetProbe() {
  const call = createCall();
  const { voiceSessionId, resourceScopeId, headers } = call;
  const generations: number[] = [];
  async function search(
    n: number,
    options: {
      routeSessionId?: string;
      trustedSessionId?: string;
      generation?: number;
    } = {},
  ) {
    const body: VoiceToolExecutionRequest = {
      toolCall: {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "dropoff",
          description: address,
          task_ref: "task_probe",
        },
      },
      trustedContext: {
        voiceSessionId: options.trustedSessionId ?? voiceSessionId,
        resourceScopeId,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: 1,
        providerConnectionGeneration: options.generation ?? 1,
        providerResponseId: `resp_${n}`,
        providerCallId: `call_${n}`,
        executionRef: `execution_${n}`,
        sourceUtteranceRefs: ["utt_1"],
        inputEpoch: 1,
        lastProcessedInputSequence: 1,
      },
    };
    generations.push(body.trustedContext.providerConnectionGeneration);
    return (
      await call.controller.executeToolCall(
        options.routeSessionId ?? voiceSessionId,
        headers,
        body,
      )
    ).data;
  }

  async function explicitBudgetControl() {
    const claims = await call.guard.authenticate(headers);
    const session = await call.booking.findSessionById(claims.voiceSessionId);
    const resourceScope = await call.booking.findResourceScopeById(
      claims.resourceScopeId,
    );
    if (!session || !resourceScope) throw new Error("Missing control fixture");
    const budget = new VoiceGeoCallBudget(call.sessions, {
      claims,
      verifiedCallScope: {
        lineBindingId: session.lineBindingId,
        resourceScope,
      },
    });
    return withGeoCallScope(new GeoCallScope(budget), parallel);
  }

  function parallel() {
    return Promise.all([1, 2, 3, 4].map((n) => search(n)));
  }

  async function sequence(mode: Sequence) {
    if (mode === "explicit-budget-control") return explicitBudgetControl();
    if (mode === "parallel") return parallel();
    // Reconnect only advances the provider generation on the same voice session.
    const generation = mode === "reconnect" ? 2 : 1;
    return [
      await search(1),
      await search(2),
      await search(3, { generation }),
      await search(4, { generation }),
    ];
  }

  return {
    voiceSessionId,
    search,
    observe: () => ({ ...call.observe(), generations: [...generations] }),
    sequence,
  };
}

/** One independent call per run. The three production sequences rely on
 * handleResolveLocation's own withGeoCallScope binding; the probe itself
 * never wraps a call. */
export async function runControllerBudgetProbe(mode: Sequence) {
  const probe = createControllerBudgetProbe();
  const results = await probe.sequence(mode);
  const candidateCounts = results.map(({ data }) =>
    Array.isArray(data.candidates) ? data.candidates.length : 0,
  );
  return {
    results,
    observation: {
      mode,
      ...probe.observe(),
      candidateCounts,
      candidates: candidateCounts.reduce((sum, count) => sum + count, 0),
    },
  };
}
