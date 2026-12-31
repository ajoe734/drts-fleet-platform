/**
 * R03 acceptance through executeToolCall, real confirmation/qualification,
 * repositories, command enqueue and OwnedMobilityService on the dbqa-v0147
 * disposable PostgreSQL migration harness. The native bridge captures caller
 * audio after the real arming transaction. No successful confirmation,
 * qualification, order or receipt is injected. Requires the explicit hosted
 * UV_BOOKING_TEST_DATABASE_URL; skipped runs are not acceptance evidence.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  lockRebookProducts,
  lockTaxiLicense,
  readCapacity,
} from "../../../apps/api/src/modules/voice-booking/voice-rebook-capacity";
import { recordRebookFailure } from "../../../apps/api/src/modules/voice-booking/voice-rebook-confirmation";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VehicleEligibilityRepository } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import {
  trustedExecutionContextSchema,
  voiceAgentToolArgsSchemas,
  VoiceCapabilityTokenClaimsSchema,
  type OwnedOrderRecord,
  type VoiceAgentToolCall,
} from "@drts/contracts";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");
const { EventEmitter2 } = require("@nestjs/event-emitter") as {
  EventEmitter2: new () => ConstructorParameters<
    typeof OwnedMobilityTaskEventsService
  >[0];
};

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
  "V0012__phase1_remaining_runtime_snapshots.sql",
  "V0014__feature_flags.sql",
  "V0025__vehicle_eligibility_matrix.sql",
  "V0027__service_product_and_vehicle_eligibility_extensions.sql",
  "V0031__feature_flags_tenant_override_constraint_fix.sql",
  "V0057__runtime_profile_service_product_policy.sql",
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
    CREATE SCHEMA reg; CREATE SCHEMA billing;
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
  "VOICE-R03-QUALIFICATION-REQUALIFY-20261210 real PostgreSQL acceptance",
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
    const vehicleMatrix = new VehicleEligibilityRepository(database);
    const authorization = new VoiceBookingAuthorizationService(repository);
    const confirmation = new VoiceConfirmationService(
      repository,
      {} as never,
      {} as never,
    );
    const emitter = new EventEmitter2();
    const audit = new AuditNotificationService(new AuditLogRepository());
    const ownedRepository = new OwnedMobilityRepository(database);
    const owned = new OwnedMobilityService(
      { listVehicles: () => [] } as never,
      audit,
      {
        registerRecordingAttachmentListener: () => undefined,
        registerRecordingStateChangeListener: () => undefined,
      } as never,
      new OwnedMobilityTaskEventsService(emitter, database),
      new OpsDispatchEventsService(emitter, database),
      ownedRepository,
      undefined,
      undefined,
      undefined,
      emitter,
    );
    const commands = new VoiceBookingCommandService(
      repository,
      {} as never,
      {} as never,
      {} as never,
    );

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString() });
      await applyBaseSchemasAndMigrations(pool);
      // R03 sells reservations in addition to the realtime seed product.
      const items = new VehicleEligibilityService({} as never).listMatrix();
      for (const row of items) {
        if (row.supportedProducts.includes("taxi_realtime"))
          row.supportedProducts.push("taxi_reservation");
      }
      await vehicleMatrix.replaceAll(items);
    });

    afterAll(async () => {
      if (pool) await pool.end();
      if (created && admin) {
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
      if (admin) await admin.end();
    });

    const points = {
      pickup: { address: "台北市中山區測試上車點", lat: 25.055, lng: 121.525 },
      dropoff: {
        address: "台北市信義區市府路1號",
        lat: 25.0375,
        lng: 121.5637,
      },
    };

    function makePorts(withCommands = true) {
      const products = new ServiceProductService(audit);
      for (const code of ["taxi_realtime", "taxi_reservation"] as const) {
        products.createServiceProduct({
          serviceProductType: code,
          displayName: code,
          timing: code === "taxi_realtime" ? "realtime" : "reservation",
          active: true,
          defaultBillingMode: "meter",
        });
        products.upsertRuntimeProfilePolicy({
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: code,
          active: true,
          effectiveFrom: "2026-01-01T00:00:00.000Z",
        });
      }
      const vehicleEligibility = new VehicleEligibilityService(
        {} as never,
        audit,
        undefined,
        products,
      );
      // External provider and provider configuration only. Use the same
      // GeoService, location, product and service-area paths as the API.
      const resolve = vi.fn(
        async ({ placeId }: { placeId: keyof typeof points }) => {
          const point = points[placeId];
          const resolvedAt = new Date().toISOString();
          return {
            provider: "provider",
            resolvedAt,
            address: {
              ...point,
              placeId,
              normalizedAddress: point.address,
              resolvedAt,
              coordinateSource: "provider_candidate",
              geocodeConfidence: "exact",
            },
          };
        },
      );
      const geo = new GeoService(
        { resolve } as never,
        {
          getHealth: () => ({
            status: "healthy",
            failClosed: false,
            mode: "external",
          }),
        } as never,
      );
      const areas = new ServiceAreaService({
        loadState: async () => ({ serviceAreas: [], stopPolicies: [] }),
        persistServiceArea: async () => undefined,
      } as never);
      const ports = new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repository, {} as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          sessionRepository: new VoiceSessionRepository(database),
          contacts: {} as never,
          repository,
          drafts: new VoiceBookingDraftService(
            repository,
            new VoiceLocationService(geo),
            areas,
            products,
          ),
          confirmation,
          credential: "r03-qualification",
          ...(withCommands ? { commands } : {}),
        },
        undefined,
        undefined,
        {
          ownedMobility: owned,
          ownedMobilityRepository: ownedRepository,
          products,
          vehicleEligibility,
          vehicleMatrix,
        },
      );
      return { ports, products, areas, resolve };
    }

    async function seedSessionWithLocations(options: {
      pickupStatus: "eligible" | "needs_input" | "ineligible";
      dropoffStatus: "eligible" | "needs_input" | "ineligible";
      restrictedStationPickup?: boolean;
    }) {
      const voiceSessionId = randomUUID();
      const callId = `call_${randomUUID()}`;
      const scopeId = randomUUID();
      const brandId = `brand_${scopeId}`;
      const lineId = randomUUID();
      const profileId = randomUUID();
      const taskRef = `task_${randomUUID()}`;
      const pickupRef = `locref_pickup_${randomUUID()}`;
      const dropoffRef = `locref_dropoff_${randomUUID()}`;

      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
      );
      await pool.query(
        `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,version,runtime_mapping)
         VALUES ($1,$2,'test',7,$3::jsonb)`,
        [
          scopeId,
          brandId,
          JSON.stringify({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,'acct_test',$2,$3,'test')`,
        [lineId, callId, brandId],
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
         ) VALUES ($1,$2,'acct_test',$2,$3,$4,$5,1,'collecting','active',1)`,
        [voiceSessionId, callId, scopeId, lineId, profileId],
      );

      // The station curb is inside TPE_STATION_PICKUP_BLOCK for both products.
      const pickup = options.restrictedStationPickup
        ? { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 }
        : points.pickup;
      const dropoff = points.dropoff;
      for (const [field, locationRef, status, point] of [
        ["pickup", pickupRef, options.pickupStatus, pickup],
        ["dropoff", dropoffRef, options.dropoffStatus, dropoff],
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
              rawText: point.address,
              selectedCandidateId: "cand_1",
              entranceId: null,
              address: {
                ...point,
                placeId: field,
                resolvedAt: new Date().toISOString(),
                coordinateSource: "provider_candidate",
                geocodeConfidence: "exact",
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

      return { voiceSessionId, scopeId, callId, pickupRef, dropoffRef };
    }

    async function ctxFor(
      voiceSessionId: string,
      executionRef: string,
      answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
    ) {
      const session = await repository.findSessionById(voiceSessionId);
      if (!session) throw new Error("Missing test session");
      const scope = await repository.findResourceScopeById(
        session.resourceScopeId,
      );
      if (!scope) throw new Error("Missing test resource scope");
      const issuedAt = Math.floor(Date.now() / 1000);
      return {
        claims: VoiceCapabilityTokenClaimsSchema.parse({
          voiceSessionId,
          resourceScopeId: scope.scopeId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          servicePrincipalId: "ai-principal-test",
          iss: "r03-qualification",
          aud: "voice-tool-gateway",
          iat: issuedAt,
          exp: issuedAt + 600,
          scopes: ["session_execute", "order_create_bound", "order_read_bound"],
        }),
        trustedContext: trustedExecutionContextSchema.parse({
          voiceSessionId,
          resourceScopeId: scope.scopeId,
          routeProfileVersion: session.routeProfileVersion,
          controlOwner: session.controlOwner,
          executionRef,
          ...(answer ?? {
            providerCallId: session.providerCallId,
            providerResponseId: `response_${executionRef}`,
            sourceUtteranceRefs: ["utt_1"],
          }),
          inputEpoch: session.inputEpoch,
          lastProcessedInputSequence: session.lastAppliedControlSequence,
          sessionVersion: session.sessionVersion,
          leaseEpoch: session.leaseEpoch,
          providerConnectionGeneration: 1,
        }),
        authorizedOrderIds: await authorization.listAuthorizedOrderIds(
          voiceSessionId,
          scope.scopeId,
        ),
        signal: new AbortController().signal,
        verifiedCallScope: {
          lineBindingId: session.lineBindingId,
          resourceScope: scope,
        },
      };
    }

    type Session = Awaited<ReturnType<typeof seedSessionWithLocations>>;
    function requiredRef(value: unknown) {
      if (typeof value !== "string" || !value.trim()) {
        throw new Error("Expected a non-empty tool reference");
      }
      return value;
    }
    async function prepare(
      ports: VoiceDomainToolPorts,
      session: Session,
      args: Partial<
        Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"]
      > = {},
    ) {
      const result = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: session.pickupRef,
            dropoff_location_ref: session.dropoffRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
            ...args,
          },
        },
        await ctxFor(session.voiceSessionId, `prepare_${randomUUID()}`),
      );
      expect(result.outcome).toBe("ok");
      return requiredRef(result.data.proposal_ref);
    }
    async function confirm(
      ports: VoiceDomainToolPorts,
      session: Session,
      proposalRef: string,
      /** Runs once the summary is on its way to the caller. */
      whilePlaying: () => unknown = () => {},
    ) {
      const presented = await ports.executeToolCall(
        { name: "present_confirmation", args: { proposal_ref: proposalRef } },
        await ctxFor(session.voiceSessionId, `present_${randomUUID()}`),
      );
      expect(presented.outcome).toBe("ok");
      await whilePlaying();
      const confirmationId = String(presented.data.confirmation_id);
      let completions = 0;
      const answer = await captureR03CallerEvidence(
        session.voiceSessionId,
        confirmationId,
        async (playback) => {
          completions++;
          const armed = await confirmation.markProposalReadbackCompleted({
            voiceSessionId: session.voiceSessionId,
            confirmationId,
            ...playback,
          });
          expect(armed).toBe(true);
          return armed;
        },
      );
      expect(completions).toBe(1);

      // Arming advances session_version. Read it again with the current input
      // epoch and bind only this playback's answer to the confirmation.
      return ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        await ctxFor(session.voiceSessionId, `confirm_${randomUUID()}`, answer),
      );
    }
    async function counts(session: Session) {
      const result = await pool.query<{
        orders: number;
        proposals: number;
        receipts: number;
      }>(
        `SELECT
        (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE call_id=$1) AS orders,
        (SELECT count(*)::int FROM voice.proposal WHERE voice_session_id=$2) AS proposals,
        (SELECT count(*)::int FROM voice.command_receipt WHERE call_id=$1) AS receipts`,
        [session.callId, session.voiceSessionId],
      );
      return result.rows[0]!;
    }
    async function normalSession() {
      return seedSessionWithLocations({
        pickupStatus: "eligible",
        dropoffStatus: "eligible",
      });
    }
    async function create(ports: VoiceDomainToolPorts, session: Session) {
      const result = await confirm(
        ports,
        session,
        await prepare(ports, session),
      );
      expect(result.outcome).toBe("ok");
      expect(result.data.receipt_status).toBe("succeeded");
      const orderId = String(result.data.booking_ref);
      const persisted = await owned.getOrderForRead(orderId);
      expect(persisted.approvalState).toBe("not_required");
      expect(persisted.approvalRequestIds).toEqual([]);
      expect(persisted.recordingId).toBeNull();
      expect(persisted.complianceFlags).toContain("recording_pending");
      expect(persisted.complianceFlags).not.toContain("recording_bound");
      return orderId;
    }
    const changesSchema =
      voiceAgentToolArgsSchemas.prepare_booking_change.shape.changes;
    type Changes = ReturnType<typeof changesSchema.parse>;

    async function previewChange(
      ports: VoiceDomainToolPorts,
      session: Session,
      orderId: string,
      changes: Changes,
    ) {
      return ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: { booking_ref: orderId, changes },
        },
        await ctxFor(session.voiceSessionId, `change_${randomUUID()}`),
      );
    }
    async function prepareChange(...args: Parameters<typeof previewChange>) {
      const prepared = await previewChange(...args);
      expect(prepared.outcome).toBe("ok");
      expect(prepared.data.effect).toBe("change_booking");
      return requiredRef(prepared.data.proposal_ref);
    }
    async function change(
      ports: VoiceDomainToolPorts,
      session: Session,
      orderId: string,
      changes: Changes,
    ) {
      const ref = await prepareChange(ports, session, orderId, changes);
      return confirm(ports, session, ref);
    }
    // V15: the rejection only suggests a transfer. The operation is durably
    // failed, and no handoff is opened on the caller's behalf.
    async function expectProductHandoff(
      session: Session,
      proposalRef: string,
      result: Awaited<ReturnType<typeof confirm>>,
    ) {
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
      });
      expect(result.suggested_next_actions).toContain("request_handoff");
      const proposal = await repository.findProposalByRef(proposalRef);
      expect(proposal).toBeTruthy();
      expect(await repository.findIntentById(proposal!.intentId)).toMatchObject(
        {
          status: "failed",
        },
      );
      const events = (
        await repository.listApplicationEvents(session.voiceSessionId)
      ).filter((event) => event.operationRef === proposal!.operationRef);
      expect(events).toMatchObject([
        {
          eventType: `${proposal!.effect}_failed`,
          publicProjection: {
            error_code: "CAPABILITY_UNAVAILABLE",
            receipt_status: "failed",
          },
        },
      ]);
      const handoffs = await pool.query(
        "SELECT 1 FROM voice.handoff WHERE voice_session_id=$1",
        [session.voiceSessionId],
      );
      expect(handoffs.rowCount).toBe(0);
    }
    const authorizeMultiFleet = (session: Session) =>
      pool.query(
        "UPDATE voice.resource_scope SET runtime_mapping = runtime_mapping || $2::jsonb WHERE scope_id=$1",
        [
          session.scopeId,
          JSON.stringify({ operatingAuthorizationId: "multi-fleet-test" }),
        ],
      );
    it("multi-fleet authorization rejects at confirmation with no order or receipt", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const ref = await prepare(ports, session);
      const result = await confirm(ports, session, ref, () =>
        authorizeMultiFleet(session),
      );
      await expectProductHandoff(session, ref, result);
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    it("does not play a summary of a service that multi-fleet authorization already excludes", async () => {
      const session = await normalSession();
      await authorizeMultiFleet(session);
      const { ports } = makePorts();
      const ref = await prepare(ports, session);
      const presented = await ports.executeToolCall(
        { name: "present_confirmation", args: { proposal_ref: ref } },
        await ctxFor(session.voiceSessionId, `present_${randomUUID()}`),
      );
      expect(presented).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
        suggested_next_actions: ["request_handoff"],
      });
      expect((await repository.findProposalByRef(ref))?.status).toBe(
        "invalidated",
      );
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    it("scope version changed between prepare and confirm rejects stale qualification", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const ref = await prepare(ports, session);
      await pool.query(
        "UPDATE voice.resource_scope SET version=version+1 WHERE scope_id=$1",
        [session.scopeId],
      );
      await expect(confirm(ports, session, ref)).rejects.toMatchObject({
        code: "VOICE_QUALIFICATION_STALE",
      });
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    it("normal scope persists its current version, policy and durable dispatch work", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const orderId = await create(ports, session);
      const order = await owned.getOrderForRead(orderId);
      expect(order.bookingQualification?.scopeVersion).toBe(7);
      expect(order.bookingRequirements?.policyVersion).toMatch(/^voice-v1:7:/);
      expect(await counts(session)).toMatchObject({ orders: 1, receipts: 1 });
      const items = await pool.query<{ work_type: string }>(
        `SELECT w.work_type FROM voice.work_item w
        JOIN voice.command_receipt r USING(command_id)
        JOIN voice.booking_audit_intent a ON a.command_id=r.command_id AND a.order_id=r.order_id
        WHERE w.voice_session_id=$1 AND r.order_id=$2 AND r.status='succeeded'`,
        [session.voiceSessionId, orderId],
      );
      expect(items.rows.map((row) => row.work_type).sort()).toEqual([
        "notify_booking_result",
        "publish_booking_audit",
        "request_dispatch",
      ]);
    });
    it("product preference cannot silently fall back to ordinary taxi", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const ref = await prepare(ports, session, {
        product_preference: "credit_card_airport_transfer",
      });
      const result = await confirm(ports, session, ref);
      await expectProductHandoff(session, ref, result);
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    it.each([{ active: false }, { timing: "reservation" as const }])(
      "rechecks the current product at confirmation: %j",
      async (patch) => {
        const session = await normalSession();
        const { ports, products } = makePorts();
        const ref = await prepare(ports, session);
        const product =
          products.getRuntimeServiceProductByType("taxi_realtime")!;
        const result = await confirm(ports, session, ref, () => {
          products.updateServiceProduct(product.serviceProductId, patch);
        });
        await expectProductHandoff(session, ref, result);
        expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
      },
    );
    it("rechecks the runtime policy window at confirmation", async () => {
      const session = await normalSession();
      const { ports, products } = makePorts();
      const ref = await prepare(ports, session);
      const result = await confirm(ports, session, ref, () => {
        products.upsertRuntimeProfilePolicy({
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
          active: true,
          effectiveFrom: "2026-01-01T00:00:00.000Z",
          effectiveUntil: new Date(Date.now() - 1000).toISOString(),
        });
      });
      await expectProductHandoff(session, ref, result);
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    // The same three changes, made before the summary plays. The caller must
    // not hear a fare for a service that has already ended.
    it.each<[string, (products: ServiceProductService) => unknown]>([
      [
        "the product is switched off",
        (products) =>
          products.updateServiceProduct(
            products.getRuntimeServiceProductByType("taxi_realtime")!
              .serviceProductId,
            { active: false },
          ),
      ],
      [
        "the product takes reservations only",
        (products) =>
          products.updateServiceProduct(
            products.getRuntimeServiceProductByType("taxi_realtime")!
              .serviceProductId,
            { timing: "reservation" },
          ),
      ],
      [
        "the runtime policy has expired",
        (products) =>
          products.upsertRuntimeProfilePolicy({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
            active: true,
            effectiveFrom: "2026-01-01T00:00:00.000Z",
            effectiveUntil: new Date(Date.now() - 1000).toISOString(),
          }),
      ],
    ])("does not play the summary once %s", async (_, end) => {
      const session = await normalSession();
      const { ports, products } = makePorts();
      const ref = await prepare(ports, session);
      expect(
        (await repository.findProposalByRef(ref))?.authoritativeReadback,
      ).toContain("預估費率依跳表計費");
      end(products);
      // The second try finds the proposal retired, not only the service gone.
      for (const refusal of [
        {
          error_code: "CAPABILITY_UNAVAILABLE",
          suggested_next_actions: ["request_handoff"],
        },
        { error_code: "PROPOSAL_EXPIRED" },
      ]) {
        const presented = await ports.executeToolCall(
          { name: "present_confirmation", args: { proposal_ref: ref } },
          await ctxFor(session.voiceSessionId, `present_${randomUUID()}`),
        );
        expect(presented).toMatchObject({ outcome: "rejected", ...refusal });
      }
      expect((await repository.findProposalByRef(ref))?.status).toBe(
        "invalidated",
      );
      const confirmations = await pool.query(
        "SELECT 1 FROM voice.confirmation WHERE voice_session_id=$1",
        [session.voiceSessionId],
      );
      expect(confirmations.rowCount).toBe(0);
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    it("rejects location evidence that expires after prepare", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const ref = await prepare(ports, session);
      await pool.query(
        `UPDATE voice.location_task SET expires_at=now()-interval '1 second'
         WHERE voice_session_id=$1 AND location_ref=$2`,
        [session.voiceSessionId, session.pickupRef],
      );
      const result = await confirm(ports, session, ref);
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
    });
    it("on_demand to scheduled plus an out-of-area pickup rejects and preserves the original qualification", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const id = await create(ports, session);
      const before = await owned.getOrderForRead(id);
      // Move this session's already provider-resolved pickup outside Taipei.
      await pool.query(
        `UPDATE voice.location_task SET resolved_location=jsonb_set(resolved_location,'{address,lat}','23.0')
        WHERE voice_session_id=$1 AND location_ref=$2`,
        [session.voiceSessionId, session.pickupRef],
      );
      const result = await previewChange(ports, session, id, {
        pickup_location_ref: session.pickupRef,
        timing: {
          mode: "scheduled",
          pickup_at: new Date(Date.now() + 3600000).toISOString(),
          time_zone: "Asia/Taipei",
        },
      });
      expect(result.error_code).toBe("PICKUP_NOT_SERVICEABLE");
      expect((await owned.getOrderForRead(id)).bookingQualification).toEqual(
        before.bookingQualification,
      );
    });
    it.each(["expired", "outside"])(
      "rejects a changed pickup that becomes %s after preview without renewing the selection",
      async (failure) => {
        const session = await normalSession();
        const { ports, resolve } = makePorts();
        const id = await create(ports, session);
        const before = await readChangeOrder(session, id);
        const ref = await prepareChange(ports, session, id, {
          pickup_location_ref: session.pickupRef,
        });
        const baseline = await counts(session);
        // Keep the task eligible. Expire just its selected evidence, or move
        // the selected stop outside the active boundary before the answer.
        const patch =
          failure === "expired"
            ? { validUntil: new Date(Date.now() - 1000).toISOString() }
            : { address: { ...before.record.pickup, lat: 23 } };
        await pool.query(
          "UPDATE voice.location_task SET resolved_location=resolved_location || $3::jsonb WHERE voice_session_id=$1 AND location_ref=$2",
          [session.voiceSessionId, session.pickupRef, JSON.stringify(patch)],
        );
        expect(await confirm(ports, session, ref)).toMatchObject({
          outcome: "rejected",
          error_code:
            failure === "expired"
              ? "PROPOSAL_EXPIRED"
              : "PICKUP_NOT_SERVICEABLE",
          data: { receipt_status: "failed" },
        });
        expect(resolve).not.toHaveBeenCalled();
        expect(await counts(session)).toEqual(baseline);
        expect(await readChangeOrder(session, id)).toStrictEqual(before);
        expect((await repository.findProposalByRef(ref))?.status).toBe(
          "consumed",
        );
      },
    );
    it("revalidates both committed stops for a time-only change after two minutes", async () => {
      const session = await normalSession();
      const { ports, resolve } = makePorts();
      const id = await create(ports, session);
      const before = await readChangeOrder(session, id);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + 130_000);
        for (const field of ["pickup", "dropoff"] as const) {
          expect(
            Date.parse(before.record.bookingQualification![field].validUntil),
          ).toBeLessThan(Date.now());
        }
        const pickup_at = new Date(Date.now() + 3600000).toISOString();
        const result = await change(ports, session, id, {
          timing: { mode: "scheduled", pickup_at, time_zone: "Asia/Taipei" },
        });
        expect(result).toMatchObject({
          outcome: "ok",
          data: { receipt_status: "succeeded" },
        });
        expect(resolve.mock.calls.map(([req]) => req.placeId)).toEqual([
          "pickup",
          "dropoff",
          "pickup",
          "dropoff",
        ]);
        const after = await readChangeOrder(session, id);
        expect(after.aggregate_version).toBe(before.aggregate_version + 1);
        expect(after.record.reservationWindowStart).toBe(pickup_at);
        for (const field of ["pickup", "dropoff"] as const) {
          const location = after.record.bookingQualification![field];
          expect(Date.parse(location.validUntil)).toBeGreaterThan(Date.now());
          expect(location.resolutionVersion).not.toBe(
            before.record.bookingQualification![field].resolutionVersion,
          );
        }
      } finally {
        vi.useRealTimers();
      }
    });
    it.each(["preview", "confirm"])(
      "refuses an expired route outside the current area at %s",
      async (stage) => {
        const session = await normalSession();
        const { ports, areas, resolve } = makePorts();
        // Load an independent copy of the seed boundaries for retirement.
        await areas.onModuleInit();
        const id = await create(ports, session);
        const before = await readChangeOrder(session, id);
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(Date.now() + 130_000);
          const changes = {
            timing: {
              mode: "scheduled",
              pickup_at: new Date(Date.now() + 3600000).toISOString(),
              time_zone: "Asia/Taipei",
            },
          } as const;
          const ref =
            stage === "confirm"
              ? await prepareChange(ports, session, id, changes)
              : null;
          const baseline = await counts(session);
          const taipei = areas
            .listServiceAreas()
            .find((area) => area.areaCode === "TAIPEI_CORE")!;
          await areas.retireServiceArea(
            taipei.serviceAreaId,
            {},
            { actorId: null, actorType: "system" },
          );
          resolve.mockClear();
          const result = ref
            ? await confirm(ports, session, ref)
            : await previewChange(ports, session, id, changes);
          expect(result).toMatchObject({
            outcome: "rejected",
            error_code: "PICKUP_NOT_SERVICEABLE",
          });
          expect(resolve).toHaveBeenCalledTimes(2);
          expect(await counts(session)).toEqual(baseline);
          expect(await readChangeOrder(session, id)).toStrictEqual(before);
          if (ref) {
            expect((await repository.findProposalByRef(ref))?.status).toBe(
              "consumed",
            );
            expect(
              (await repository.findSessionById(session.voiceSessionId))
                ?.activeConfirmationId,
            ).toBeNull();
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );
    it("rejects a disabled product before offering a time change", async () => {
      const session = await normalSession();
      const { ports, products } = makePorts();
      const id = await create(ports, session);
      const before = await readChangeOrder(session, id);
      const baseline = await counts(session);
      const product = products.getRuntimeServiceProductByType("taxi_realtime")!;
      products.updateServiceProduct(product.serviceProductId, {
        active: false,
      });
      const result = await previewChange(ports, session, id, {
        timing: { mode: "on_demand" },
      });
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
      });
      expect(await counts(session)).toEqual(baseline);
      expect(await readChangeOrder(session, id)).toStrictEqual(before);
    });
    it("valid schedule, time and passenger changes persist requalified snapshots", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const id = await create(ports, session);
      const requestedAt = new Date(Date.now() + 3600000).toISOString();
      expect(
        (
          await change(ports, session, id, {
            passenger_count: 2,
            timing: {
              mode: "scheduled",
              pickup_at: requestedAt,
              time_zone: "Asia/Taipei",
            },
          })
        ).outcome,
      ).toBe("ok");
      const scheduled = await owned.getOrderForRead(id);
      expect(scheduled.bookingQualification).toMatchObject({
        scopeVersion: 7,
        timingMode: "scheduled",
        requestedAt,
        serviceProductCode: "taxi_reservation",
      });
      expect(scheduled.bookingRequirements?.passengerCount).toBe(2);
      expect(scheduled.reservationWindowStart).toBe(requestedAt);
      expect(
        (await change(ports, session, id, { timing: { mode: "on_demand" } }))
          .outcome,
      ).toBe("ok");
      const immediate = await owned.getOrderForRead(id);
      expect(immediate.bookingQualification?.timingMode).toBe("on_demand");
      expect(immediate.reservationWindowStart).toBeNull();
    });

    // Compare the entire stored row, including the generated version. The
    // service also projects dispatch state, so check its snapshot inputs directly.
    async function readChangeOrder(session: Session, orderId: string) {
      const { rows } = await pool.query<{
        record: OwnedOrderRecord;
        aggregate_version: number;
      }>(
        "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1 AND call_id=$2",
        [orderId, session.callId],
      );
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.record.orderId).toBe(orderId);
      expect(row.record.aggregateVersion).toBe(row.aggregate_version);
      const current = await owned.getOrderForRead(orderId);
      expect(current.orderId).toBe(orderId);
      expect(current.aggregateVersion).toBe(row.aggregate_version);
      expect(current.bookingQualification).toStrictEqual(
        row.record.bookingQualification,
      );
      expect(current.bookingRequirements).toStrictEqual(
        row.record.bookingRequirements,
      );
      return row;
    }

    async function prepareQualifiedChange(field: keyof Changes) {
      const session = await normalSession();
      const { ports } = makePorts();
      const id = await create(ports, session);
      const original = await readChangeOrder(session, id);
      expect(original.record.bookingQualification?.resourceScopeId).toBe(
        session.scopeId,
      );
      expect(
        original.record.bookingRequirements?.validationReference,
      ).toBeTruthy();

      // Mark the server-resolved stop before preview so a stale address fails
      // the positive control even though the fixture reuses its location ref.
      const point = "point_north";
      const stop = "updated-stop";
      if (field === "pickup_point_ref") {
        await pool.query(
          `UPDATE voice.location_task SET pickup_plan=$3::jsonb
           WHERE voice_session_id=$1 AND location_ref=$2`,
          [
            session.voiceSessionId,
            session.pickupRef,
            JSON.stringify({ pickupPointRef: point }),
          ],
        );
      } else if (
        field === "pickup_location_ref" ||
        field === "dropoff_location_ref"
      ) {
        await pool.query(
          `UPDATE voice.location_task SET resolved_location=jsonb_set(
             resolved_location, '{address,addressId}', to_jsonb($3::text))
           WHERE voice_session_id=$1 AND location_ref=$2`,
          [
            session.voiceSessionId,
            field === "pickup_location_ref"
              ? session.pickupRef
              : session.dropoffRef,
            stop,
          ],
        );
      }
      const pickupAt = new Date(Date.now() + 3_600_000).toISOString();
      // Pair each legal input from #4244 with its persisted order projection and
      // with what the caller hears before agreeing to it.
      const examples = {
        pickup_location_ref: [
          session.pickupRef,
          { pickup: { addressId: stop } },
          /：上車地點改為 [^。]+。/u,
        ],
        pickup_point_ref: [
          point,
          { pickup: { addressId: point } },
          /：上車地點改為 [^。]+。/u,
        ],
        dropoff_location_ref: [
          session.dropoffRef,
          { dropoff: { addressId: stop } },
          /：下車地點改為 [^。]+。/u,
        ],
        timing: [
          { mode: "scheduled", pickup_at: pickupAt, time_zone: "Asia/Taipei" },
          { reservationWindowStart: pickupAt },
          /：乘車時間改為 \d+月\d+日[^。]+。/u,
        ],
        passenger_count: [
          3,
          { bookingRequirements: { passengerCount: 3 } },
          /：乘客人數改為 3 位。/u,
        ],
        luggage_count: [
          2,
          { bookingRequirements: { luggageCount: 2 } },
          /：行李數改為 2 件。/u,
        ],
        luggage_size: [
          "standard",
          { bookingRequirements: { luggageSize: "standard" } },
          /：行李尺寸改為 標準。/u,
        ],
        required_capabilities: [
          [],
          { bookingRequirements: { requiredCapabilities: [] } },
          /：特殊需求改為 無。/u,
        ],
        passenger_instructions: [
          "請在北門等候",
          { notes: "請在北門等候" },
          /：接送指示改為 請在北門等候。/u,
        ],
      } satisfies { [K in keyof Changes]-?: [Changes[K], object, RegExp] };
      const [value, expectedOrder, heard] = examples[field];
      const changes = changesSchema.parse({ [field]: value });
      const ref = await prepareChange(ports, session, id, changes);
      const proposal = await repository.findProposalByRef(ref);
      expect(proposal).toMatchObject({
        voiceSessionId: session.voiceSessionId,
        status: "prepared",
        effect: "change_booking",
        payload: {
          bookingRef: id,
          expectedAggregateVersion: original.aggregate_version,
        },
      });
      expect(proposal?.payload.changes).toStrictEqual(changes);
      expect(proposal?.authoritativeReadback).toMatch(heard);
      expect(await readChangeOrder(session, id)).toStrictEqual(original);

      // Creation writes a command receipt. An ordinary change instead exposes
      // its operation receipt through the intent and publishes a result event.
      const baseline = await counts(session);
      expect(baseline).toEqual({ orders: 1, proposals: 2, receipts: 1 });
      const successfulCommands = async () => {
        const { rows } = await pool.query(
          `SELECT command_id, intent_id, order_id FROM voice.command_receipt
           WHERE call_id=$1 AND status='succeeded'`,
          [session.callId],
        );
        return rows;
      };
      const created = await successfulCommands();
      expect(created).toMatchObject([
        { intent_id: original.record.voiceIntentId, order_id: id },
      ]);
      const operationRef = proposal!.operationRef;
      const receipt = () =>
        repository.findOperationReceiptByExecutionRef(
          session.voiceSessionId,
          operationRef,
        );
      expect(await receipt()).toBeNull();
      return {
        id,
        session,
        original,
        expectedOrder,
        async confirmChange() {
          const result = await confirm(ports, session, ref);
          expect(await counts(session)).toEqual(baseline);
          expect(await successfulCommands()).toStrictEqual(created);
          const events = (
            await repository.listApplicationEvents(session.voiceSessionId)
          ).filter((event) => event.operationRef === operationRef);
          return {
            result,
            order: await readChangeOrder(session, id),
            receipt: await receipt(),
            events,
          };
        },
      };
    }

    it("V15 change_booking suggests a handoff and keeps the order when its product needs an operator", async () => {
      const session = await normalSession();
      const { ports, products } = makePorts();
      const id = await create(ports, session);
      const ref = await prepareChange(ports, session, id, {
        passenger_instructions: "請在北門等候",
      });
      const before = await readChangeOrder(session, id);
      const baseline = await counts(session);
      const product = products.getRuntimeServiceProductByType("taxi_realtime")!;
      products.updateServiceProduct(product.serviceProductId, {
        active: false,
      });
      const result = await confirm(ports, session, ref);
      await expectProductHandoff(session, ref, result);
      expect(await readChangeOrder(session, id)).toStrictEqual(before);
      expect(await counts(session)).toEqual(baseline);
    });

    describe.each(changesSchema.keyof().options)(
      "V17 change_booking / %s",
      (field) => {
        it("requalifies and commits once with both snapshots", async () => {
          const { id, original, expectedOrder, confirmChange } =
            await prepareQualifiedChange(field);
          const { result, order, receipt, events } = await confirmChange();
          expect(result).toMatchObject({
            outcome: "ok",
            data: {
              effect: "change_booking",
              booking_ref: id,
              receipt_status: "succeeded",
            },
          });
          expect(receipt).toMatchObject({
            effect: "change_booking",
            state: "succeeded",
            resourceRef: id,
          });
          expect(events).toMatchObject([
            {
              eventType: "change_booking_completed",
              publicProjection: { receipt_status: "succeeded" },
            },
          ]);
          expect(order.aggregate_version).toBe(original.aggregate_version + 1);
          expect(order.record.bookingQualification?.scopeVersion).toBe(7);
          const validation =
            order.record.bookingRequirements?.validationReference;
          expect(validation).toBeTruthy();
          expect(validation).not.toBe(
            original.record.bookingRequirements!.validationReference,
          );
          expect(order.record).toMatchObject(expectedOrder);
        });

        it.each(["bookingQualification", "bookingRequirements"] as const)(
          "rejects a missing %s at confirmation without changing the order",
          async (missing) => {
            const { id, session, original, confirmChange } =
              await prepareQualifiedChange(field);
            const removed = await pool.query(
              `UPDATE ops.phase1_owned_orders SET record = record - $3::text
               WHERE order_id=$1 AND call_id=$2 AND aggregate_version=$4
                 AND record ? 'bookingQualification' AND record ? 'bookingRequirements'`,
              [id, session.callId, missing, original.aggregate_version],
            );
            expect(removed.rowCount).toBe(1);
            const expected = structuredClone(original);
            delete expected.record[missing];
            const before = await readChangeOrder(session, id);
            expect(before).toStrictEqual(expected);

            const { result, order, receipt, events } = await confirmChange();
            expect(result).toMatchObject({
              tool: "respond_to_confirmation",
              outcome: "rejected",
              error_code: "CAPABILITY_UNAVAILABLE",
              error_message: expect.stringContaining(
                "missing a qualification snapshot",
              ),
            });
            expect(result.data.receipt_status).not.toBe("succeeded");
            expect(order).toStrictEqual(before);
            expect(receipt).toMatchObject({
              effect: "change_booking",
              state: "failed",
            });
            expect(events).toMatchObject([
              {
                eventType: "change_booking_failed",
                publicProjection: { receipt_status: "failed" },
              },
            ]);
          },
        );
      },
    );

    it("rechecks a stale replacement under the session lock and appends no event", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const id = await create(ports, session);
      const before = await owned.getOrderForRead(id);
      const lockSession = () =>
        repository.withTransaction(async (tx) => {
          await tx.query(
            "SELECT voice_session_id FROM voice.session WHERE voice_session_id=$1 FOR UPDATE NOWAIT",
            [session.voiceSessionId],
          );
        });
      // Interleave a real second writer between the change's initial read
      // and append. Both the original guard and event transaction run.
      const append = repository.appendApplicationEvent.bind(repository);
      const intercept = vi
        .spyOn(repository, "appendApplicationEvent")
        .mockImplementationOnce(async (event, executor, verify) => {
          expect(event.eventType).toBe("booking_replacement_requested");
          await owned.commitVoiceOrderMutation(
            id,
            "concurrent edit",
            (current) => ({
              order: { ...current, notes: "changed before append" },
              result: null,
            }),
          );
          return append(event, executor, async (tx) => {
            await expect(lockSession()).rejects.toMatchObject({
              code: "55P03",
            });
            await verify!(tx);
          });
        });
      try {
        const result = await ports.executeToolCall(
          {
            name: "prepare_booking_change",
            args: {
              booking_ref: id,
              changes: { required_capabilities: ["wheelchair"] },
            },
          },
          await ctxFor(session.voiceSessionId, `stale_${randomUUID()}`),
        );
        expect(result).toMatchObject({
          outcome: "rejected",
          error_code: "ORDER_VERSION_CHANGED",
        });
        expect(intercept).toHaveBeenCalledOnce();
      } finally {
        intercept.mockRestore();
      }
      await lockSession();
      expect(await owned.getOrderForRead(id)).toMatchObject({
        notes: "changed before append",
        aggregateVersion: before.aggregateVersion! + 1,
      });
      const events = await repository.listApplicationEvents(
        session.voiceSessionId,
      );
      expect(
        events.some(
          (event) => event.eventType === "booking_replacement_requested",
        ),
      ).toBe(false);
    });

    // Storage boundaries using real migration tables on separate connections.
    it("reads a committed capacity reduction and fences matrix writes until the voice transaction commits", async () => {
      const original = await vehicleMatrix.loadAll();
      const sources = {
        vehicleEligibility: new VehicleEligibilityService({} as never),
        vehicleMatrix,
      };
      const reduced = original.map((row) => ({ ...row, luggageCapacity: 1 }));
      const tryWriteLock = () =>
        repository.withTransaction(async (writer) => {
          await writer.query(
            "LOCK TABLE admin.phase1_vehicle_eligibility_matrix IN ROW EXCLUSIVE MODE NOWAIT",
          );
        });
      try {
        await repository.withTransaction(async (tx) => {
          expect((await readCapacity(sources))?.matrix).toEqual(original);
          await vehicleMatrix.replaceAll(reduced);
          expect((await readCapacity(sources, tx))?.matrix).toEqual(reduced);
          await expect(tryWriteLock()).rejects.toMatchObject({ code: "55P03" });
        });
        await tryWriteLock();
      } finally {
        await vehicleMatrix.replaceAll(original);
      }
    });

    it("keeps the assigned taxi registration stable until commit", async () => {
      const vehicleId = randomUUID();
      await pool.query(
        `INSERT INTO reg.phase1_registry_vehicles
          (vehicle_id, plate_no, operating_area, dispatchable_flag, insurance_status, updated_at, record)
         VALUES ($1, $1, 'test', true, 'valid', now(), $2::jsonb)`,
        [vehicleId, JSON.stringify({ vehicleId, licenseType: "taxi" })],
      );
      const writer = () =>
        repository.withTransaction(async (tx) => {
          await tx.query(
            "SELECT vehicle_id FROM reg.phase1_registry_vehicles WHERE vehicle_id=$1 FOR UPDATE NOWAIT",
            [vehicleId],
          );
        });
      await repository.withTransaction(async (tx) => {
        expect(await lockTaxiLicense(tx, vehicleId)).toBe("taxi");
        await expect(writer()).rejects.toMatchObject({ code: "55P03" });
      });
      await writer();
    });

    it.each([
      "phase1_service_products",
      "runtime_profile_service_product_policies",
    ])(
      "blocks concurrent %s writes until the rebooking transaction ends",
      async (table) => {
        const writer = () =>
          repository.withTransaction(async (tx) => {
            await tx.query(
              `LOCK TABLE ops.${table} IN ROW EXCLUSIVE MODE NOWAIT`,
            );
          });
        await repository.withTransaction(async (tx) => {
          await lockRebookProducts(tx);
          await expect(writer()).rejects.toMatchObject({ code: "55P03" });
        });
        await writer();
      },
    );

    it.each(["failed", "expired"] as const)(
      "commits a %s rebooking intent and event together and never overwrites a committed order",
      async (outcome) => {
        const session = await normalSession();
        const { ports } = makePorts();
        const load = async (
          args?: Partial<
            Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"]
          >,
        ) => {
          const ref = await prepare(ports, session, args);
          const proposal = await repository.findProposalByRef(ref);
          if (!proposal) throw new Error("Missing prepared create operation");
          return proposal;
        };
        const committed = await load();
        expect(
          (await confirm(ports, session, committed.proposalRef)).data
            .receipt_status,
        ).toBe("succeeded");
        const draft = await load({
          timing: {
            mode: "scheduled",
            pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
            time_zone: "Asia/Taipei",
          },
        });
        const record = (proposal: typeof draft, abort = false) =>
          repository.withTransaction(async (tx) => {
            await repository.findSessionById(session.voiceSessionId, tx, true);
            await recordRebookFailure(
              repository,
              tx,
              proposal,
              randomUUID(),
              outcome === "expired" ? "PROPOSAL_EXPIRED" : "IDENTITY_REQUIRED",
              { operation_ref: proposal.operationRef },
              outcome,
            );
            if (abort) throw new Error("injected failure before commit");
          });
        const receipt = (operationRef: string) =>
          repository.findOperationReceiptByExecutionRef(
            session.voiceSessionId,
            operationRef,
          );
        const failures = async () =>
          (
            await repository.listApplicationEvents(session.voiceSessionId, 0)
          ).filter(
            (event) =>
              event.operationRef === draft.operationRef &&
              event.eventType === `create_booking_${outcome}`,
          );
        await expect(record(draft, true)).rejects.toThrow(
          "injected failure before commit",
        );
        expect(await receipt(draft.operationRef)).toBeNull();
        expect(await failures()).toHaveLength(0);
        await record(draft);
        expect(await receipt(draft.operationRef)).toMatchObject({
          state: outcome === "expired" ? "rejected" : "failed",
          resourceRef: null,
        });
        expect(await failures()).toHaveLength(1);
        await expect(record(committed)).rejects.toThrow(
          "Voice intent no longer unbound",
        );
        expect((await receipt(committed.operationRef))?.state).toBe(
          "succeeded",
        );
        expect(
          (await repository.findIntentById(committed.intentId))?.status,
        ).toBe("committed");
      },
    );
    it("requires a replacement for a wheelchair and preserves the original booking when preflight fails", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const id = await create(ports, session);
      const before = await owned.getOrderForRead(id);
      expect(before.bookingQualification?.serviceProductCode).toBe(
        "taxi_realtime",
      );
      expect(before.bookingRequirements?.passengerCount).toBe(1);
      const baseline = await counts(session);
      expect(baseline).toEqual({ orders: 1, proposals: 1, receipts: 1 });
      const run = async (call: VoiceAgentToolCall) =>
        ports.executeToolCall(
          call,
          await ctxFor(session.voiceSessionId, `rebook_${randomUUID()}`),
        );
      const change = await run({
        name: "prepare_booking_change",
        args: {
          booking_ref: id,
          changes: { required_capabilities: ["wheelchair"] },
        },
      });
      expect(change).toMatchObject({
        outcome: "ok",
        suggested_next_actions: ["prepare_booking"],
        data: {
          requires_rebooking: true,
          booking_ref: id,
          order_version: before.aggregateVersion,
        },
      });
      expect(change.data.proposal_ref).toBeUndefined();
      expect(change.data.effect).toBeUndefined();
      const taskRef = requiredRef(change.data.task_ref);
      const cancel = (task?: string) =>
        run({
          name: "prepare_booking_cancellation",
          args: { booking_ref: id, ...(task ? { task_ref: task } : {}) },
        });
      for (const task of [undefined, taskRef]) {
        const blocked = await cancel(task);
        expect(blocked).toMatchObject({
          outcome: "unavailable",
          error_code: "CAPABILITY_UNAVAILABLE",
        });
        expect(blocked.data.proposal_ref).toBeUndefined();
      }
      expect(await counts(session)).toEqual(baseline);
      const preview = await run({
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          pickup_location_ref: session.pickupRef,
          dropoff_location_ref: session.dropoffRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
          required_capabilities: ["wheelchair"],
          product_preference: "accessible_van",
        },
      });
      expect(preview).toMatchObject({
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
      });
      expect(preview.data.proposal_ref).toBeUndefined();
      const stale = await cancel(taskRef);
      expect(stale).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
      });
      expect(stale.data.proposal_ref).toBeUndefined();
      const after = await owned.getOrderForRead(id);
      expect(after.status).toBe(before.status);
      expect(after.aggregateVersion).toBe(before.aggregateVersion);
      expect(after.bookingRequirements).toEqual(before.bookingRequirements);
      expect(after.bookingQualification).toEqual(before.bookingQualification);
      expect(await counts(session)).toEqual(baseline);
    });
    it("pickup_point_ref alone must belong to a live server pickup plan", async () => {
      const session = await normalSession();
      const { ports } = makePorts();
      const id = await create(ports, session);
      const before = await owned.getOrderForRead(id);
      expect(
        (
          await previewChange(ports, session, id, {
            pickup_point_ref: "forged-point",
          })
        ).error_code,
      ).toBe("LOCATION_AMBIGUOUS");
      expect((await owned.getOrderForRead(id)).aggregateVersion).toBe(
        before.aggregateVersion,
      );
      await pool.query(
        `UPDATE voice.location_task SET pickup_plan=$3::jsonb WHERE voice_session_id=$1 AND location_ref=$2`,
        [
          session.voiceSessionId,
          session.pickupRef,
          JSON.stringify({ pickupPointRef: "server-point" }),
        ],
      );
      expect(
        (await change(ports, session, id, { pickup_point_ref: "server-point" }))
          .outcome,
      ).toBe("ok");
      const changed = await owned.getOrderForRead(id);
      expect(changed.pickup.addressId).toBe("server-point");
      expect(changed.bookingQualification?.pickup.address.addressId).toBe(
        "server-point",
      );
    });
    it("missing commands fails confirmation without an orphan order or succeeded receipt", async () => {
      const session = await normalSession();
      const { ports } = makePorts(false);
      const result = await confirm(
        ports,
        session,
        await prepare(ports, session),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(result.data.receipt_status).not.toBe("succeeded");
      expect(await counts(session)).toMatchObject({ orders: 0, receipts: 0 });
      const state = await pool.query<{
        proposal_status: string;
        confirmation_state: string;
        confirmed_at: Date | null;
      }>(
        `SELECT p.status AS proposal_status, c.state AS confirmation_state, c.confirmed_at
         FROM voice.proposal p JOIN voice.confirmation c USING(proposal_id)
         WHERE p.voice_session_id=$1`,
        [session.voiceSessionId],
      );
      expect(state.rows).toEqual([
        {
          proposal_status: "awaiting_confirmation",
          confirmation_state: "awaiting_answer",
          confirmed_at: null,
        },
      ]);
    });

    it("rejects prepare_booking with LOCATION_AMBIGUOUS when the real resolve_location row is needs_input", async () => {
      const { voiceSessionId, pickupRef, dropoffRef } =
        await seedSessionWithLocations({
          pickupStatus: "needs_input",
          dropoffStatus: "eligible",
        });
      const { ports } = makePorts();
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
        await ctxFor(voiceSessionId, `exec_${randomUUID()}`),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
      const proposals = await pool.query(
        "SELECT proposal_id FROM voice.proposal WHERE voice_session_id=$1",
        [voiceSessionId],
      );
      expect(proposals.rows).toHaveLength(0);
    });

    it("rejects prepare_booking with LOCATION_AMBIGUOUS when the real resolve_location row is ineligible", async () => {
      const { voiceSessionId, pickupRef, dropoffRef } =
        await seedSessionWithLocations({
          pickupStatus: "ineligible",
          dropoffStatus: "eligible",
        });
      const { ports } = makePorts();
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
        await ctxFor(voiceSessionId, `exec_${randomUUID()}`),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
      const proposals = await pool.query(
        "SELECT proposal_id FROM voice.proposal WHERE voice_session_id=$1",
        [voiceSessionId],
      );
      expect(proposals.rows).toHaveLength(0);
    });

    it("accepts eligible locations for preparation but rejects the restricted station curb at confirmation", async () => {
      const session = await seedSessionWithLocations({
        pickupStatus: "eligible",
        dropoffStatus: "eligible",
        restrictedStationPickup: true,
      });
      const { voiceSessionId, pickupRef, dropoffRef } = session;
      const { ports } = makePorts();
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
        await ctxFor(voiceSessionId, `exec_${randomUUID()}`),
      );
      expect(result.outcome).toBe("ok");
      expect(result.data.proposal_ref).toBeTruthy();
      const rejected = await confirm(
        ports,
        session,
        String(result.data.proposal_ref),
      );
      expect(rejected.error_code).toBe("PICKUP_NOT_SERVICEABLE");
      expect(await counts(session)).toEqual({
        orders: 0,
        receipts: 0,
        proposals: 1,
      });
    });
  },
);
