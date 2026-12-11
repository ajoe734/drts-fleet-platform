/**
 * VOICE-R03-QUALIFICATION-REQUALIFY-20261210: real PostgreSQL acceptance for
 * finding 3 (new, found 2026-12-10 re-verification, not in the original R03
 * list): `resolve_location` can return `needs_input`/`ineligible` for a
 * `location_ref`, but `prepare_booking` only ever checked that the ref's
 * resolved address had finite coordinates -- an unresolved pickup/dropoff
 * location could still reach a `create_booking` proposal.
 *
 * Reproduces and fixes this against real schema (not a mock of the logic
 * under test): seeds real `voice.location_task` rows -- one `eligible`, one
 * `needs_input`, one `ineligible` -- through the same table
 * `resolve_location`'s production write path (`upsertLocationTask`) uses,
 * then drives `prepare_booking` through the real production gateway
 * `VoiceDomainToolPorts.executeToolCall` against the real
 * `VoiceBookingRepository.findResolvedLocationByRef` (VOICE-R03 fix: now
 * also returns `operationalStatus`/`pickupPlan` from real columns).
 *
 * Scope note: this file covers finding 3 only (location eligibility at
 * `prepare_booking`/`prepare_booking_change`), which does not require the
 * formal qualification core -- `prepare_booking` never calls
 * `VoiceBookingDraftService.qualifyResolved`. Findings 1+2 (the
 * `create_booking`/`change_booking` confirm effects now calling
 * `qualifyResolved`, product-preference enforcement, and the fail-closed
 * tx/commands behavior) are covered end-to-end against
 * `VoiceDomainToolPorts.executeToolCall` with a real
 * `VoiceBookingDraftService` in
 * `tests/unit/voice-r03-qualification-20261210/create-change-booking-qualification-core.test.ts`
 * (mocked repository/location/area/product boundaries, no real PG needed for
 * those checks); the four previously-frozen
 * `tests/unit/voice-llm-redesign-20261207/*` fixtures were updated in this
 * task with the minimal `findResourceScopeById`/`controlOwner`/products/
 * `commands` fixture capability the new qualification core requires.
 *
 * External boundaries mocked here (documented per AI_COLLABORATION_GUIDE.md
 * §0.7): `this.booking.drafts` is a passthrough `areas.evaluate` stub and
 * `handoffService`/`ownedMobility` are not exercised by `prepare_booking`
 * (same precedent as `r03-confirm-tx-dispatch.integration.test.ts`); the
 * repository, session/scope/location_task schema and
 * `VoiceDomainToolPorts.executeToolCall` dispatch are real.
 *
 * Never falls back to generic `DATABASE_URL`; requires explicit
 * `UV_BOOKING_TEST_DATABASE_URL`. Skipped runs never constitute acceptance
 * evidence for this task.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const migration = (name: string) =>
  readFileSync(
    new URL(`../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );

// Same baseline as dbqa-v0147.integration.test.ts, plus V0147 itself (this
// task needs the real `voice.location_task.pickup_plan`/`operational_status`
// columns V0147 creates the table with).
const MIGRATIONS = [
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
] as const;

async function applyBaseSchemasAndMigrations(
  targetPool: InstanceType<typeof Pool>,
) {
  await targetPool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
    CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
  await targetPool.query(migration("V0011__phase1_runtime_snapshots.sql"));
  const runtimeColumns = migration(
    "V0056__multi_taxi_runtime_compliance_closure.sql",
  );
  await targetPool.query(
    runtimeColumns.slice(
      runtimeColumns.indexOf("ALTER TABLE ops.phase1_owned_orders"),
      runtimeColumns.indexOf("CREATE INDEX"),
    ),
  );
  for (const name of MIGRATIONS) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

describe.skipIf(!connectionString)(
  "VOICE-R03-QUALIFICATION-REQUALIFY-20261210 real PostgreSQL acceptance (finding 3: location eligibility)",
  () => {
    const databaseName = `voice_r03_qual_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: async () => pool.connect(),
    } as unknown as DatabaseService;

    const repository = new VoiceBookingRepository(database);

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString() });
      await applyBaseSchemasAndMigrations(pool);
    });

    afterAll(async () => {
      if (pool) await pool.end();
      if (created && admin) {
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
      if (admin) await admin.end();
    });

    function makePorts() {
      const handoffService = { cancelHandoff: async () => ({ ok: true as const }) };
      return new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repository, handoffService as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          sessionRepository: {
            findAssertedCallerPhone: async () => "0912345678",
          } as never,
          contacts: {} as never,
          repository,
          drafts: {
            areas: {
              evaluate: () => ({
                decision: "serviceable" as const,
                serviceProductType: "taxi_realtime" as const,
                evaluatedAt: new Date().toISOString(),
                stops: [],
                serviceAreaCodes: [],
                geometryVersionRefs: [],
                reasonCodes: [],
                reasonMessages: [],
              }),
            },
          } as never,
          confirmation: {} as never,
          credential: "cred-r03-qual",
        },
        undefined,
        undefined,
        {
          ownedMobility: {} as never,
          complaints: undefined as never,
          paymentRefund: undefined as never,
          callbacks: undefined as never,
          handoffService: handoffService as never,
        },
      );
    }

    async function seedSessionWithLocations(options: {
      pickupStatus: "eligible" | "needs_input" | "ineligible";
      dropoffStatus: "eligible" | "needs_input" | "ineligible";
    }) {
      const voiceSessionId = randomUUID();
      const callId = `call_${randomUUID()}`;
      const scopeId = randomUUID();
      const lineId = randomUUID();
      const profileId = randomUUID();
      const taskRef = `task_${randomUUID()}`;
      const pickupRef = `locref_pickup_${randomUUID()}`;
      const dropoffRef = `locref_dropoff_${randomUUID()}`;

      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId })],
      );
      await pool.query(
        `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping)
         VALUES ($1,'brand_test','test',$2::jsonb)`,
        [
          scopeId,
          JSON.stringify({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,'acct_test',$2,'brand_test','test')`,
        [lineId, callId],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [profileId],
      );
      await pool.query(
        `INSERT INTO voice.session (
          voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
          line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
          lease_epoch
         ) VALUES ($1,$2,'acct_test',$2,$3,$4,$5,1,'active','active',1)`,
        [voiceSessionId, callId, scopeId, lineId, profileId],
      );

      for (const [field, locationRef, status] of [
        ["pickup", pickupRef, options.pickupStatus],
        ["dropoff", dropoffRef, options.dropoffStatus],
      ] as const) {
        await pool.query(
          `INSERT INTO voice.location_task (
            location_task_ref, voice_session_id, task_ref, field, resolution_state,
            location_ref, location_kind, resolved_location, pickup_plan, operational_status, expires_at
          ) VALUES ($1,$2,$3,$4,'operationally_validated',$5,'street_address',$6::jsonb,$7::jsonb,$8,now() + interval '2 minutes')`,
          [
            `loctask_${field}_${randomUUID()}`,
            voiceSessionId,
            taskRef,
            field,
            locationRef,
            JSON.stringify({
              rawText: field === "pickup" ? "台北車站東三門" : "台北市信義區市府路1號",
              selectedCandidateId: "cand_1",
              entranceId: null,
              address: {
                address: field === "pickup" ? "台北車站東三門" : "台北市信義區市府路1號",
                lat: field === "pickup" ? 25.0478 : 25.0375,
                lng: field === "pickup" ? 121.5191 : 121.5637,
              },
              resolutionVersion: "provider:now",
              validUntil: new Date(Date.now() + 110_000).toISOString(),
            }),
            JSON.stringify(
              status === "eligible"
                ? { pickupPointRef: null }
                : { pickupPointRef: null, unresolvedConstraints: [status] },
            ),
            status,
          ],
        );
      }

      return { voiceSessionId, pickupRef, dropoffRef };
    }

    function ctxFor(voiceSessionId: string, executionRef: string) {
      return {
        claims: {
          voiceSessionId,
          resourceScopeId: randomUUID(),
          lineBindingId: "line_1",
          routeProfileId: "route_1",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          servicePrincipalId: "ai-principal-test",
          audience: "voice-tool-gateway",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        } as never,
        trustedContext: {
          voiceSessionId,
          executionRef,
          turnId: "turn_1",
          sourceUtteranceRefs: ["utt_1"],
          inputEpoch: 1,
          lastProcessedInputSequence: 1,
          sessionVersion: 1,
        } as never,
        authorizedOrderIds: [],
        signal: new AbortController().signal,
        verifiedCallScope: {
          lineBindingId: "line_1",
          resourceScope: { brandId: "brand_test", runtimeMapping: {} },
        },
      };
    }

    it("rejects prepare_booking with LOCATION_AMBIGUOUS when the real resolve_location row is needs_input", async () => {
      const { voiceSessionId, pickupRef, dropoffRef } =
        await seedSessionWithLocations({
          pickupStatus: "needs_input",
          dropoffStatus: "eligible",
        });
      const ports = makePorts();
      const result = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickupRef,
            dropoff_location_ref: dropoffRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        ctxFor(voiceSessionId, `exec_${randomUUID()}`),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
    });

    it("rejects prepare_booking with LOCATION_AMBIGUOUS when the real resolve_location row is ineligible", async () => {
      const { voiceSessionId, pickupRef, dropoffRef } =
        await seedSessionWithLocations({
          pickupStatus: "ineligible",
          dropoffStatus: "eligible",
        });
      const ports = makePorts();
      const result = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickupRef,
            dropoff_location_ref: dropoffRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        ctxFor(voiceSessionId, `exec_${randomUUID()}`),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
    });

    it("accepts prepare_booking and builds a proposal when both real resolve_location rows are eligible", async () => {
      const { voiceSessionId, pickupRef, dropoffRef } =
        await seedSessionWithLocations({
          pickupStatus: "eligible",
          dropoffStatus: "eligible",
        });
      const ports = makePorts();
      const result = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: pickupRef,
            dropoff_location_ref: dropoffRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        ctxFor(voiceSessionId, `exec_${randomUUID()}`),
      );
      expect(result.outcome).toBe("ok");
      expect(result.data.proposal_ref).toBeTruthy();
    });
  },
);
