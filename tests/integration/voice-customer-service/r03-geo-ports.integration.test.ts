/**
 * R03 F13 / VOICE-R03-GEO-PORTS-WIRING-20261211.
 * DBQA V0147 isolated database + V0148, driven through the real caller
 * VoiceDomainToolPorts.executeToolCall("resolve_location") -- not
 * VoiceGeoCallBudget/GeoCallScope directly. That mechanism's own PG
 * regression (normal grants, concurrency, reconnect, scope/line/owner
 * revalidation) is VOICE-R03-GEO-PORTS-WIRING-20261211-DEV-2's
 * r03-geo-call-budget.integration.test.ts; this file proves handleResolveLocation
 * actually binds that budget to the gateway-verified call before any
 * SearchDestinations request, using only Google's HTTP boundary as a double.
 *
 * A missing UV_BOOKING_TEST_DATABASE_URL skips locally, which is NOT PG
 * evidence; hosted execution/no-skip enforcement belongs to
 * VOICE-R03-PG-REGRESSION-CI-GATE.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type {
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");
type ConnectionPool = InstanceType<typeof Pool>;
const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const migration = (name: string) =>
  readFileSync(
    new URL(`../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );

// Same base dependencies and ordered voice migrations as dbqa-v0147, plus V0148.
async function migrateThroughV0148(pool: ConnectionPool) {
  await pool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
    CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
  await pool.query(migration("V0011__phase1_runtime_snapshots.sql"));
  const runtime = migration("V0056__multi_taxi_runtime_compliance_closure.sql");
  await pool.query(
    runtime.slice(
      runtime.indexOf("ALTER TABLE ops.phase1_owned_orders"),
      runtime.indexOf("CREATE INDEX"),
    ),
  );
  for (const name of [
    "V0014__feature_flags.sql",
    "V0031__feature_flags_tenant_override_constraint_fix.sql",
    "V0086__voice_persistence_domain_schema.sql",
    "V0087__dispatch_resource_reservations.sql",
    "V0088__voice_runtime_identity_linkage.sql",
    "V0089__owned_order_aggregate_version.sql",
    "V0090__dispatch_assignment_reservation_fence.sql",
    "V0091__dispatch_reservation_commit_invariant.sql",
    "V0092__voice_booking_command_proof.sql",
    "V0093__voice_retention_and_legal_hold.sql",
    "V0106__voice_dialogue_snapshot.sql",
    "V0120__voice_callback_attempt_details.sql",
    "V0121__voice_callback_create_receipt.sql",
    "V0122__voice_contact_role_revision.sql",
    "V0125__voice_recording_continuation_event.sql",
    "V0146__voice_pbx_admission_stop.sql",
    "V0147__voice_continuous_llm_multi_task.sql",
    "V0148__voice_geo_call_budget.sql",
  ])
    await pool.query(migration(name));
}

const address = "測試大樓";
const placeId = "r03-ports-place";

function fetchHarness() {
  const posts: string[] = [];
  const http: typeof fetch = async (url, init) => {
    if (
      String(url).startsWith(
        "https://maps.googleapis.com/maps/api/geocode/json?",
      )
    ) {
      return Response.json({
        status: "OK",
        results: [
          {
            place_id: placeId,
            formatted_address: address,
            types: ["premise"],
            geometry: { location: { lat: 25, lng: 121 } },
          },
        ],
      });
    }
    if (
      init?.method !== "POST" ||
      String(url) !== "https://geocode.googleapis.com/v4/geocode/destinations"
    ) {
      throw new Error(`Unexpected geo request ${String(url)}`);
    }
    posts.push(String(url));
    return Response.json({
      destinations: [
        {
          primary: { place: `places/${placeId}` },
          entrances: [{ location: { latitude: 25.1, longitude: 121.1 } }],
        },
      ],
    });
  };
  return { http, posts };
}

describe.skipIf(!connectionString)(
  "R03 resolve_location Google Destinations call budget (PostgreSQL, ports caller)",
  () => {
    const databaseName = `voice_r03_geo_ports_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    let pool: ConnectionPool;
    let created = false;
    const scopeId = randomUUID();
    const brandId = `brand_${scopeId}`;
    const lineId = randomUUID();
    const profileId = randomUUID();
    const runtimeMapping = { runtimeProfileCode: "ordinary_taxi" };

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString(), max: 4 });
      await migrateThroughV0148(pool);
      await pool.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping) VALUES ($1,$2,'test',$3::jsonb)",
        [scopeId, brandId, JSON.stringify(runtimeMapping)],
      );
      await pool.query(
        `INSERT INTO voice.line_binding
       (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
       VALUES ($1,'test','test',$2,'test')`,
        [lineId, brandId],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [profileId],
      );
    }, 60000);

    afterAll(async () => {
      try {
        if (pool) await pool.end();
      } finally {
        try {
          if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
        } finally {
          await admin.end();
        }
      }
    }, 30000);

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;
    const sessionRepository = new VoiceSessionRepository(database);
    const repository = new VoiceBookingRepository(database);
    const audit = new AuditNotificationService(new AuditLogRepository());
    const areas = new ServiceAreaService();
    const products = new ServiceProductService(audit);
    const evidence = new VoiceEvidenceService(
      new VoiceCheckpointRepository(database),
      repository,
    );

    function buildPorts(http: typeof fetch) {
      const geo = new GeoService(
        new GoogleGeoProvider(http, {
          DRTS_ENV: "dev",
          MAP_PROVIDER_MODE: "external",
          MAP_PROVIDER_NAME: "google",
          GOOGLE_MAPS_GEOCODING_API_KEY: "fixture-key",
          GOOGLE_MAPS_ROUTES_API_KEY: "fixture-key",
          GOOGLE_MAPS_DESTINATIONS_ENABLED: "true",
        }),
        new GeoProviderConfigService({
          DRTS_ENV: "dev",
          MAP_PROVIDER_MODE: "external",
          MAP_PROVIDER_NAME: "google",
          GOOGLE_MAPS_GEOCODING_API_KEY: "fixture-key",
          GOOGLE_MAPS_ROUTES_API_KEY: "fixture-key",
        }),
      );
      const locationService = new VoiceLocationService(geo);
      const drafts = new VoiceBookingDraftService(
        repository,
        locationService,
        areas,
        products,
      );
      const confirmation = new VoiceConfirmationService(
        repository,
        evidence,
        drafts,
      );
      return new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repository, {} as never), // No handoff tools are called.
        geo,
        undefined,
        {
          sessions: new VoiceSessionService(sessionRepository),
          sessionRepository,
          contacts: new VoiceContactService(sessionRepository),
          repository,
          drafts,
          confirmation,
          credential: "r03-geo-ports-test",
        },
        undefined,
        undefined,
        { locationService },
      );
    }

    async function seedCall() {
      const callId = `geo-ports-${randomUUID()}`;
      await pool.query(
        `INSERT INTO crm.phase1_call_sessions (call_id,status,started_at,updated_at,record)
       VALUES ($1,'active',now(),now(),$2::jsonb)`,
        [callId, JSON.stringify({ callId, status: "active", endedAt: null })],
      );
      return callId;
    }

    async function addSession(callId: string, leaseEpoch = 1) {
      const voiceSessionId = randomUUID();
      // provider_call_id identifies the provider connection leg, not the
      // business-level call: a reconnect keeps callId but opens a new leg,
      // so it must be distinct per session row (uq_voice_session_provider_call
      // is unique on (provider_account_id, provider_call_id), see
      // V0086__voice_persistence_domain_schema.sql:184).
      const providerCallId = randomUUID();
      await pool.query(
        `INSERT INTO voice.session (voice_session_id,call_id,provider_account_id,provider_call_id,
         resource_scope_id,line_binding_id,route_profile_id,route_profile_version,
         dialog_state,media_state,control_owner,lease_epoch,input_epoch,last_applied_control_sequence)
       VALUES ($1,$2,'test',$3,$4,$5,$6,1,'collecting','active','ai',$7,1,1)`,
        [voiceSessionId, callId, providerCallId, scopeId, lineId, profileId, leaseEpoch],
      );
      return voiceSessionId;
    }

    async function contextFor(
      voiceSessionId: string,
      n: number,
      generation = 1,
    ): Promise<Parameters<VoiceDomainToolPorts["executeToolCall"]>[1]> {
      const session = await repository.findSessionById(voiceSessionId);
      if (!session) throw new Error("Missing synthetic session");
      const claims: VoiceCapabilityTokenClaims = {
        iss: "r03-geo-ports-fixture-gateway",
        aud: "voice-tool-gateway",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        servicePrincipalId: "r03-geo-ports-agent",
        scopes: ["session_execute", "address_resolve"],
      };
      const trustedContext: TrustedExecutionContext = {
        voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        controlOwner: "ai",
        leaseEpoch: session.leaseEpoch,
        sessionVersion: session.sessionVersion,
        providerConnectionGeneration: generation,
        providerResponseId: `resp_${n}`,
        providerCallId: `call_${n}`,
        executionRef: `execution_${n}`,
        sourceUtteranceRefs: ["utt_1"],
        inputEpoch: session.inputEpoch,
        lastProcessedInputSequence: session.lastAppliedControlSequence,
      };
      return {
        claims,
        trustedContext,
        authorizedOrderIds: [],
        verifiedCallScope: {
          lineBindingId: lineId,
          resourceScope: { brandId, runtimeMapping },
        },
        signal: new AbortController().signal,
      };
    }

    async function resolve(
      ports: VoiceDomainToolPorts,
      voiceSessionId: string,
      n: number,
      generation = 1,
    ) {
      const context = await contextFor(voiceSessionId, n, generation);
      return ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "search",
            field: "dropoff",
            description: address,
            task_ref: `task_${n}`,
          },
        },
        context,
      );
    }

    it("caps real SearchDestinations posts at the configured per-call limit while always returning the candidate", async () => {
      const { http, posts } = fetchHarness();
      const ports = buildPorts(http);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);

      for (let n = 1; n <= 4; n++) {
        const result = await resolve(ports, voiceSessionId, n);
        expect(result.data?.candidates).toEqual([
          expect.objectContaining({ label: address }),
        ]);
      }
      expect(posts).toHaveLength(3);
    });

    it("serializes concurrent resolve_location calls on the same call without exceeding the limit", async () => {
      const { http, posts } = fetchHarness();
      const ports = buildPorts(http);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);

      const results = await Promise.all(
        [1, 2, 3, 4].map((n) => resolve(ports, voiceSessionId, n)),
      );
      for (const result of results) {
        expect(result.data?.candidates).toEqual([
          expect.objectContaining({ label: address }),
        ]);
      }
      expect(posts).toHaveLength(3);
    });

    it("keeps the same call's budget charged after a reconnect onto a new voice session", async () => {
      const { http, posts } = fetchHarness();
      const ports = buildPorts(http);
      const callId = await seedCall();
      const firstSession = await addSession(callId);

      await resolve(ports, firstSession, 1);
      await resolve(ports, firstSession, 2);
      expect(posts).toHaveLength(2);

      // Reconnect: a new voice session bound to the same phone call.
      const reconnected = await addSession(callId, 1);
      await resolve(ports, reconnected, 3, 2);
      expect(posts).toHaveLength(3);
      // The limit is already spent; a further call on either session
      // keeps returning the candidate but makes no further request.
      const fourth = await resolve(ports, reconnected, 4, 2);
      expect(fourth.data?.candidates).toEqual([
        expect.objectContaining({ label: address }),
      ]);
      expect(posts).toHaveLength(3);
    });

    it("isolates two different calls: exhausting one leaves the other's budget untouched", async () => {
      const { http, posts } = fetchHarness();
      const ports = buildPorts(http);
      const callA = await seedCall();
      const sessionA = await addSession(callA);
      const callB = await seedCall();
      const sessionB = await addSession(callB);

      for (let n = 1; n <= 3; n++) await resolve(ports, sessionA, n);
      expect(posts).toHaveLength(3);
      await resolve(ports, sessionA, 4);
      expect(posts).toHaveLength(3); // Call A is exhausted.

      await resolve(ports, sessionB, 1);
      expect(posts).toHaveLength(4); // Call B still has its own fresh budget.
    });
  },
);
