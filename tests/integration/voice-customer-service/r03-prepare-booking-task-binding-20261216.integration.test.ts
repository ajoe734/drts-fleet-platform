/**
 * VOICE-PREPARE-BOOKING-TASK-BINDING-20261216.
 *
 * Reproduces and verifies the fix for hosted run 49733750833 (candidate
 * c634bfb8cf, B01-reject): a model that never sends `task_ref` gets a
 * different random task per `resolve_location(search)` call (pickup,
 * dropoff, and a dropoff re-search all land on different tasks), so
 * `prepare_booking` -- itself minting yet another task when `task_ref` is
 * omitted -- always fails `RESOURCE_NOT_ACCESSIBLE` ("Cannot bind the
 * proposal to an unsubmitted action in this session.") in
 * voice-domain-tool-ports.ts's `savePreparedProposal`, at the
 * `!sameTask && !orphanSeededStops && !owners.some(...)` check (around
 * line 2358 as of this fix). `orphanSeededStops` never applies here because
 * a real call always has a dialogue snapshot by the time `prepare_booking`
 * runs, so this suite persists one through the real
 * `VoiceSessionService.persistDialogueSnapshot` write path (never hand-
 * writes snapshot rows/fields).
 *
 * Driven through the real caller `VoiceDomainToolPorts.executeToolCall`,
 * official V0147 repositories, and `VoiceLocationService`, against an
 * isolated real PostgreSQL database. Only the external geo HTTP boundary is
 * synthetic (same convention as w7-r03-journey-geo.integration.test.ts's
 * `geoHarness`); nothing being verified here is mocked.
 *
 * A missing UV_BOOKING_TEST_DATABASE_URL skips locally, which is NOT PG
 * evidence; hosted execution/no-skip enforcement belongs to
 * VOICE-R03-PG-REGRESSION-CI-GATE.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { PoolClient } from "pg";
import type {
  GeocodeCandidate,
  GeoPoint,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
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
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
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

// Same base dependencies and ordered voice migrations as r03-geo-ports and
// w7-journey-geo/postgres-harness.ts (minus V0148, this suite never touches
// the geo call budget).
async function applyMigrations(pool: ConnectionPool) {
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
  ])
    await pool.query(migration(name));
}

describe.skipIf(!connectionString)(
  "VOICE-PREPARE-BOOKING-TASK-BINDING-20261216 (PostgreSQL, ports caller)",
  () => {
    const databaseName = `voice_r03_task_bind_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    let pool: ConnectionPool;
    let created = false;
    const scopeId = randomUUID();
    const brandId = `brand_${scopeId}`;
    const lineId = randomUUID();
    const profileId = randomUUID();
    const runtimeMapping = { runtimeProfileCode: "ordinary_taxi" };

    const savedEnv = {
      VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION:
        process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION,
      VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY:
        process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY,
    };

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "task-bind-test-k1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
        randomBytes(32).toString("base64");
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString(), max: 4 });
      await applyMigrations(pool);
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
          if (created)
            await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
        } finally {
          await admin.end();
          if (savedEnv.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION === undefined)
            delete process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
          else
            process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION =
              savedEnv.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
          if (savedEnv.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY === undefined)
            delete process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
          else
            process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
              savedEnv.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
        }
      }
    }, 30000);

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
      withTransaction: async <T>(run: (client: PoolClient) => Promise<T>) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await run(client);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },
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
    const retentionService = new VoiceRetentionService();
    const sessionService = new VoiceSessionService(
      sessionRepository,
      undefined,
      undefined,
      retentionService,
    );

    // Only the external geo HTTP boundary is synthetic. `req.q` carries the
    // `description` the test passes to `resolve_location`, which this fake
    // uses (never real geography/provider semantics) to hand back the
    // pickup or dropoff candidate set -- same scoping convention as
    // w7-r03-journey-geo.integration.test.ts's `geoHarness`.
    function candidate(id: string, location: GeoPoint): GeocodeCandidate {
      return {
        candidateId: `provider-${id}`,
        providerCandidateId: `provider-${id}`,
        placeId: `stable-${id}`,
        provider: "google",
        displayName: `synthetic-${id}`,
        address: `synthetic-${id}`,
        location,
        confidence: "exact",
        metadata: { curbsideStopAllowed: true },
      };
    }

    function buildFakeGeo() {
      let dropoffCandidates = [
        candidate("dropoff-1", { lat: 25.03, lng: 121.5 }),
      ];
      const geo = {
        health: () => ({
          status: "healthy" as const,
          failClosed: false,
          mode: "external" as const,
        }),
        search: async (req: { q: string }) => ({
          degraded: false,
          candidates: req.q.includes("PICKUP_MARKER")
            ? [candidate("pickup-1", { lat: 25.04, lng: 121.51 })]
            : dropoffCandidates,
        }),
        resolve: async (req: { placeId?: string | null }) => ({
          provider: "google",
          resolvedAt: new Date().toISOString(),
          address: {
            address: `synthetic-${req.placeId}`,
            normalizedAddress: `synthetic-${req.placeId}`,
            lat: 25.04,
            lng: 121.51,
            placeId: req.placeId,
            coordinateSource: "provider_candidate" as const,
            geocodeConfidence: "exact" as const,
          },
        }),
      } as unknown as GeoService;
      return {
        geo,
        requeryDropoff() {
          dropoffCandidates = [
            candidate("dropoff-2", { lat: 25.05, lng: 121.52 }),
          ];
        },
      };
    }

    function buildPorts(geo: GeoService) {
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
        undefined,
        undefined,
        {
          sessions: sessionService,
          sessionRepository,
          contacts: new VoiceContactService(sessionRepository),
          repository,
          drafts,
          confirmation,
          credential: "task-bind-test",
        },
        undefined,
        undefined,
        { locationService },
      );
    }

    async function seedCall() {
      const callId = `task-bind-${randomUUID()}`;
      await pool.query(
        `INSERT INTO crm.phase1_call_sessions (call_id,status,started_at,updated_at,record)
       VALUES ($1,'active',now(),now(),$2::jsonb)`,
        [callId, JSON.stringify({ callId, status: "active", endedAt: null })],
      );
      return callId;
    }

    async function addSession(callId: string) {
      const voiceSessionId = randomUUID();
      const providerCallId = randomUUID();
      await pool.query(
        `INSERT INTO voice.session (voice_session_id,call_id,provider_account_id,provider_call_id,
         resource_scope_id,line_binding_id,route_profile_id,route_profile_version,
         dialog_state,media_state,control_owner,lease_epoch,input_epoch,last_applied_control_sequence)
       VALUES ($1,$2,'test',$3,$4,$5,$6,1,'collecting','active','ai',1,0,1)`,
        [voiceSessionId, callId, providerCallId, scopeId, lineId, profileId],
      );
      return voiceSessionId;
    }

    // The real worker persists an encrypted dialogue-snapshot checkpoint
    // mid-call; a hand-written snapshot row would not exercise the real
    // decrypt/restore path this fix's rejection branch depends on. One
    // filler "inquiry" task (kind != "booking", no operationRef) keeps
    // `content.tasks` non-empty -- an empty array makes
    // `readSessionTasks` take an earlier, different short-circuit
    // (`needsSnapshot && !restored`) than the one this bug actually hits.
    async function seedNonEmptyDialogueSnapshot(voiceSessionId: string) {
      const session = await repository.findSessionById(voiceSessionId);
      if (!session) throw new Error("Missing synthetic session");
      await sessionService.persistDialogueSnapshot({
        voiceSessionId,
        expectedSessionVersion: session.sessionVersion,
        expectedResourceScopeId: scopeId,
        expectedRouteProfileVersion: 1,
        expectedLeaseEpoch: session.leaseEpoch,
        inputEpoch: session.inputEpoch,
        mediaEpoch: 0,
        turnId: "turn-1",
        content: {
          draftVersion: 1,
          confirmationId: null,
          slots: {},
          slotHistory: [],
          addressRepairs: { pickup: 0, dropoff: 0 },
          addressHistory: [],
          handoff: null,
          conversationMode: "active",
          tasks: [
            {
              taskRef: `task_prior_inquiry_${randomUUID().slice(0, 8)}`,
              kind: "inquiry",
              status: "succeeded",
            },
          ],
        },
      });
    }

    let execCounter = 0;
    async function contextFor(
      voiceSessionId: string,
    ): Promise<Parameters<VoiceDomainToolPorts["executeToolCall"]>[1]> {
      const session = await repository.findSessionById(voiceSessionId);
      if (!session) throw new Error("Missing synthetic session");
      execCounter += 1;
      const n = execCounter;
      const claims: VoiceCapabilityTokenClaims = {
        iss: "task-bind-test-gateway",
        aud: "voice-tool-gateway",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        leaseEpoch: session.leaseEpoch,
        servicePrincipalId: "task-bind-test-agent",
        scopes: ["session_execute", "address_resolve", "order_create_bound"],
      };
      const trustedContext: TrustedExecutionContext = {
        voiceSessionId,
        resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion,
        controlOwner: "ai",
        leaseEpoch: session.leaseEpoch,
        sessionVersion: session.sessionVersion,
        providerConnectionGeneration: 1,
        providerResponseId: `resp_${n}`,
        providerCallId: `call_${n}`,
        executionRef: `execution_${n}_${randomUUID().slice(0, 8)}`,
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

    async function searchAndSelect(
      ports: VoiceDomainToolPorts,
      voiceSessionId: string,
      field: "pickup" | "dropoff",
    ) {
      const marker = field === "pickup" ? "PICKUP_MARKER" : "DROPOFF_MARKER";
      const searchResult = await ports.executeToolCall(
        {
          name: "resolve_location",
          args: { mode: "search", field, description: marker },
        },
        await contextFor(voiceSessionId),
      );
      expect(searchResult.outcome, JSON.stringify(searchResult)).toBe(
        "needs_input",
      );
      const data = searchResult.data as Record<string, unknown>;
      expect(data.candidates).toHaveLength(1);
      // Search alone must never auto-select a winner.
      expect(data.location_ref).toBeUndefined();
      const locationTaskRef = String(data.location_task_ref);
      const resolutionVersion = Number(data.resolution_version);
      const candidateRef = String(
        (data.candidates as Array<Record<string, unknown>>)[0]!.candidate_ref,
      );
      const selectResult = await ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "select",
            field,
            location_task_ref: locationTaskRef,
            expected_resolution_version: resolutionVersion,
            candidate_ref: candidateRef,
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(selectResult.outcome, JSON.stringify(selectResult)).toBe("ok");
      return {
        locationRef: String(
          (selectResult.data as Record<string, unknown>).location_ref,
        ),
        locationTaskRef,
      };
    }

    async function taskRefFor(locationRef: string) {
      const { rows } = await pool.query<{ task_ref: string }>(
        "SELECT task_ref FROM voice.location_task WHERE location_ref = $1",
        [locationRef],
      );
      return rows[0]?.task_ref;
    }

    async function taskRefByLocationTaskRef(locationTaskRef: string) {
      const { rows } = await pool.query<{ task_ref: string }>(
        "SELECT task_ref FROM voice.location_task WHERE location_task_ref = $1",
        [locationTaskRef],
      );
      return rows[0]?.task_ref;
    }

    it("VOICE-PREPARE-BOOKING-TASK-BINDING-20261216: pickup/dropoff search+select, a dropoff re-search+re-select, and prepare_booking with task_ref omitted everywhere still books on one task", async () => {
      const { geo, requeryDropoff } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(voiceSessionId);

      const pickup = await searchAndSelect(ports, voiceSessionId, "pickup");
      await searchAndSelect(ports, voiceSessionId, "dropoff");
      // The caller re-queries the dropoff (e.g. the first candidate did not
      // match) and selects again, still without ever sending task_ref.
      requeryDropoff();
      const dropoff = await searchAndSelect(ports, voiceSessionId, "dropoff");

      const pickupTaskRef = await taskRefFor(pickup.locationRef);
      const dropoffTaskRef = await taskRefFor(dropoff.locationRef);
      expect(pickupTaskRef).toBeTruthy();
      // Fix: both stops land on the same session trip task without the
      // model ever echoing task_ref back.
      expect(dropoffTaskRef).toBe(pickupTaskRef);

      const prepareResult = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickup.locationRef,
            dropoff_location_ref: dropoff.locationRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(prepareResult.outcome, JSON.stringify(prepareResult)).toBe("ok");
      const bookingTaskRef = String(
        (prepareResult.data as Record<string, unknown>).task_ref,
      );
      expect(bookingTaskRef).toBe(pickupTaskRef);

      const { rows: intentRows } = await pool.query(
        `SELECT task_ref, effect FROM voice.intent WHERE voice_session_id = $1`,
        [voiceSessionId],
      );
      expect(intentRows).toEqual([
        { task_ref: bookingTaskRef, effect: "create_booking" },
      ]);
    });

    it("does not reuse a task that already has a bound intent for a later, unrelated search", async () => {
      const { geo } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(voiceSessionId);

      const pickup = await searchAndSelect(ports, voiceSessionId, "pickup");
      const dropoff = await searchAndSelect(ports, voiceSessionId, "dropoff");
      const firstTaskRef = await taskRefFor(pickup.locationRef);

      const prepareResult = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickup.locationRef,
            dropoff_location_ref: dropoff.locationRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(prepareResult.outcome, JSON.stringify(prepareResult)).toBe("ok");

      // A further pickup search for what would be a second trip, still
      // without task_ref, must mint a fresh task, not fold onto the
      // first trip's now-bound task (which would corrupt VA-G11-style
      // multi-trip isolation).
      const secondPickup = await searchAndSelect(
        ports,
        voiceSessionId,
        "pickup",
      );
      const secondTaskRef = await taskRefFor(secondPickup.locationRef);
      expect(secondTaskRef).toBeTruthy();
      expect(secondTaskRef).not.toBe(firstTaskRef);
    });

    it("does not merge stops the caller explicitly resolved under two different task_refs", async () => {
      const { geo } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(voiceSessionId);

      const explicitPickupTask = `task_pickup_${randomUUID().slice(0, 8)}`;
      const explicitDropoffTask = `task_dropoff_${randomUUID().slice(0, 8)}`;

      async function searchAndSelectWithTask(
        field: "pickup" | "dropoff",
        taskRef: string,
      ) {
        const marker = field === "pickup" ? "PICKUP_MARKER" : "DROPOFF_MARKER";
        const searchResult = await ports.executeToolCall(
          {
            name: "resolve_location",
            args: {
              mode: "search",
              field,
              description: marker,
              task_ref: taskRef,
            },
          },
          await contextFor(voiceSessionId),
        );
        expect(searchResult.outcome, JSON.stringify(searchResult)).toBe(
          "needs_input",
        );
        const data = searchResult.data as Record<string, unknown>;
        const selectResult = await ports.executeToolCall(
          {
            name: "resolve_location",
            args: {
              mode: "select",
              field,
              location_task_ref: String(data.location_task_ref),
              expected_resolution_version: Number(data.resolution_version),
              candidate_ref: String(
                (data.candidates as Array<Record<string, unknown>>)[0]!
                  .candidate_ref,
              ),
            },
          },
          await contextFor(voiceSessionId),
        );
        expect(selectResult.outcome, JSON.stringify(selectResult)).toBe("ok");
        return String(
          (selectResult.data as Record<string, unknown>).location_ref,
        );
      }

      const pickupRef = await searchAndSelectWithTask(
        "pickup",
        explicitPickupTask,
      );
      const dropoffRef = await searchAndSelectWithTask(
        "dropoff",
        explicitDropoffTask,
      );

      const prepareResult = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickupRef,
            dropoff_location_ref: dropoffRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(prepareResult.outcome).toBe("rejected");
      expect(prepareResult.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      // Fixed, actionable next step -- no PII/address/phone/internal ref or
      // exception detail, so a retry with the same arguments does not loop.
      expect(prepareResult.error_message).toBe(
        "Cannot bind the proposal to an unsubmitted action in this session. Call resolve_location again for pickup and dropoff (omit task_ref so both land on the same trip), then retry prepare_booking without task_ref.",
      );
      expect(prepareResult.suggested_next_actions).toEqual([
        "resolve_location",
      ]);
      const { rows: intentRows } = await pool.query(
        `SELECT 1 FROM voice.intent WHERE voice_session_id = $1`,
        [voiceSessionId],
      );
      expect(intentRows).toHaveLength(0);
    });

    it("mints two separate tasks for two same-field, task_ref-omitted searches in one call (VA-G11 outward/return) without overwriting the first", async () => {
      const { geo } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(voiceSessionId);

      const outward = await ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "search",
            field: "pickup",
            description: "PICKUP_MARKER",
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(outward.outcome, JSON.stringify(outward)).toBe("needs_input");
      const outwardRef = String(
        (outward.data as Record<string, unknown>).location_task_ref,
      );

      const returning = await ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "search",
            field: "pickup",
            description: "PICKUP_MARKER",
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(returning.outcome, JSON.stringify(returning)).toBe("needs_input");
      const returningRef = String(
        (returning.data as Record<string, unknown>).location_task_ref,
      );

      const [outwardTaskRef, returningTaskRef] = await Promise.all([
        taskRefByLocationTaskRef(outwardRef),
        taskRefByLocationTaskRef(returningRef),
      ]);
      expect(outwardTaskRef).toBeTruthy();
      expect(returningTaskRef).toBeTruthy();
      // Both omit task_ref and search the same field; they must never
      // collide onto one task, matching VA-G11's existing in-memory-store
      // isolation guarantee under the real PG-backed port.
      expect(returningTaskRef).not.toBe(outwardTaskRef);
      const { rows: firstRows } = await pool.query(
        "SELECT field, resolution_version FROM voice.location_task WHERE location_task_ref = $1",
        [outwardRef],
      );
      // The first search's own row is untouched -- no silent ON CONFLICT
      // overwrite from the second, unrelated search.
      expect(firstRows).toEqual([{ field: "pickup", resolution_version: 1 }]);
    });

    it("prepare_booking omitting task_ref never re-binds stops a prior intent already owns", async () => {
      const { geo } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(voiceSessionId);

      const pickup = await searchAndSelect(ports, voiceSessionId, "pickup");
      const dropoff = await searchAndSelect(ports, voiceSessionId, "dropoff");
      const firstPrepare = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickup.locationRef,
            dropoff_location_ref: dropoff.locationRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(firstPrepare.outcome, JSON.stringify(firstPrepare)).toBe("ok");

      // Same two stops, same already-bound task, task_ref omitted again:
      // must not mint a second intent for stops a prior intent already owns.
      const secondPrepare = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickup.locationRef,
            dropoff_location_ref: dropoff.locationRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(secondPrepare.outcome).toBe("rejected");
      const { rows: intentRows } = await pool.query(
        `SELECT task_ref FROM voice.intent WHERE voice_session_id = $1`,
        [voiceSessionId],
      );
      expect(intentRows).toHaveLength(1);
    });

    it("rejects a location_ref from a different voice session even with task_ref omitted", async () => {
      const { geo } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const sessionA = await addSession(callId);
      const sessionB = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(sessionA);
      await seedNonEmptyDialogueSnapshot(sessionB);

      const pickupA = await searchAndSelect(ports, sessionA, "pickup");
      const dropoffB = await searchAndSelect(ports, sessionB, "dropoff");

      const prepareResult = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickupA.locationRef,
            dropoff_location_ref: dropoffB.locationRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        await contextFor(sessionB),
      );
      expect(prepareResult.outcome).toBe("rejected");
      const { rows: intentRowsA } = await pool.query(
        `SELECT 1 FROM voice.intent WHERE voice_session_id = $1`,
        [sessionA],
      );
      const { rows: intentRowsB } = await pool.query(
        `SELECT 1 FROM voice.intent WHERE voice_session_id = $1`,
        [sessionB],
      );
      expect(intentRowsA).toHaveLength(0);
      expect(intentRowsB).toHaveLength(0);
    });

    it("still enforces select's resolution-version CAS when the preceding search omitted task_ref", async () => {
      const { geo } = buildFakeGeo();
      const ports = buildPorts(geo);
      const callId = await seedCall();
      const voiceSessionId = await addSession(callId);
      await seedNonEmptyDialogueSnapshot(voiceSessionId);

      const searchResult = await ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "search",
            field: "pickup",
            description: "PICKUP_MARKER",
          },
        },
        await contextFor(voiceSessionId),
      );
      const data = searchResult.data as Record<string, unknown>;
      const selectResult = await ports.executeToolCall(
        {
          name: "resolve_location",
          args: {
            mode: "select",
            field: "pickup",
            location_task_ref: String(data.location_task_ref),
            // Wrong on purpose: the CAS guard must still reject this even
            // though the search that produced it omitted task_ref.
            expected_resolution_version: Number(data.resolution_version) + 1,
            candidate_ref: String(
              (data.candidates as Array<Record<string, unknown>>)[0]!
                .candidate_ref,
            ),
          },
        },
        await contextFor(voiceSessionId),
      );
      expect(selectResult.outcome).not.toBe("ok");
      const { rows } = await pool.query(
        "SELECT location_ref FROM voice.location_task WHERE location_task_ref = $1",
        [String(data.location_task_ref)],
      );
      expect(rows[0]?.location_ref ?? null).toBeNull();
    });
  },
);
