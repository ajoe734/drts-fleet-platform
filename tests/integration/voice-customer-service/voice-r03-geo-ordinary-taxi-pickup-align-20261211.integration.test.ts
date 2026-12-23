/**
 * R03 F13: real caller -> geo -> proposal -> confirmation -> committed order.
 * Uses dbqa-v0147's isolated-database/migration recipe, never DATABASE_URL.
 * Only external geo, media/telephony, worker transport and vehicle boundaries
 * are replaced. No location rows, proposals, confirmation tickets, qualifications,
 * ownership grants or successful receipts are seeded. Session/route/scope rows
 * represent gateway admission; playback completion uses the real media callback.
 *
 * A missing UV_BOOKING_TEST_DATABASE_URL skips locally, which is NOT PG evidence.
 * Hosted execution/no-skip enforcement belongs to VOICE-R03-PG-REGRESSION-CI-GATE.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  voiceToolExecutionRequestSchema,
  type GeocodeCandidate,
  type VoiceAgentToolCall,
  type VoiceLocationClues,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createR03Bridge,
  transmitReadback,
} from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import type { GeoProvider } from "../../../apps/api/src/modules/geo/geo.provider";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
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
const migrations = [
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

const hospital: GeocodeCandidate = {
  candidateId: "r03-hospital",
  providerCandidateId: "r03-provider-hospital",
  placeId: "r03-place-hospital",
  provider: "google",
  displayName: "示例醫院",
  address: "示例市 XX 路 10 號",
  location: { lat: 25.04, lng: 121.52 },
  confidence: "exact",
  metadata: { types: ["hospital", "point_of_interest"] },
};
const dropoff: GeocodeCandidate = {
  ...hospital,
  candidateId: "r03-dropoff",
  providerCandidateId: "r03-provider-dropoff",
  placeId: "r03-place-dropoff",
  displayName: "示例目的地",
  address: "示例市 YY 路 20 號",
  location: { lat: 25.06, lng: 121.54 },
  metadata: { types: ["street_address"] },
};
type ToolContext = Parameters<VoiceDomainToolPorts["executeToolCall"]>[1];

describe.skipIf(!connectionString)(
  "R03 F13 ordinary taxi real PostgreSQL caller regression",
  () => {
    const databaseName = `voice_r03_geo_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    let pool: InstanceType<typeof Pool>;
    let created = false;
    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;
    const repository = new VoiceBookingRepository(database);
    const authorization = new VoiceBookingAuthorizationService(repository);
    const sessionRepository = new VoiceSessionRepository(database);
    const orders = new OwnedMobilityRepository(database);
    const audit = new AuditNotificationService(new AuditLogRepository());
    const emitter = new EventEmitter2();
    const taskEvents = new OwnedMobilityTaskEventsService(emitter, database);
    const opsEvents = new OpsDispatchEventsService(emitter, database);
    const areas = new ServiceAreaService(); // Real default policies, not always-serviceable.
    const products = new ServiceProductService(audit);
    const evidence = new VoiceEvidenceService(
      new VoiceCheckpointRepository(database),
      repository,
    );
    const mobility = new OwnedMobilityService(
      { listVehicles: () => [] } as never,
      audit,
      {
        registerRecordingAttachmentListener: () => undefined,
        registerRecordingStateChangeListener: () => undefined,
      } as never,
      taskEvents,
      opsEvents,
      orders,
      undefined,
      undefined,
      products,
      emitter,
    );

    beforeAll(async () => {
      products.createServiceProduct({
        serviceProductType: "taxi_realtime",
        displayName: "一般計程車",
        timing: "realtime",
        active: true,
        defaultBillingMode: "meter",
      });
      products.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        active: true,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
      });
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({
        connectionString: url.toString(),
        connectionTimeoutMillis: 5000,
        options: "-c statement_timeout=8000 -c lock_timeout=2000",
      });
      await pool.query(`CREATE SCHEMA ops; CREATE SCHEMA crm; CREATE SCHEMA admin;
      CREATE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;`);
      await pool.query(migration("V0011__phase1_runtime_snapshots.sql"));
      const runtimeColumns = migration(
        "V0056__multi_taxi_runtime_compliance_closure.sql",
      );
      await pool.query(
        runtimeColumns.slice(
          runtimeColumns.indexOf("ALTER TABLE ops.phase1_owned_orders"),
          runtimeColumns.indexOf("CREATE INDEX"),
        ),
      );
      for (const name of migrations) await pool.query(migration(name));
      await pool.query(
        "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
      );
    }, 30000);

    afterAll(async () => {
      try {
        if (pool) await pool.end();
      } finally {
        try {
          if (created)
            await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
        } finally {
          await admin.end();
        }
      }
    }, 30000);

    async function fixture(
      candidates: GeocodeCandidate[] = [hospital],
      autonomous = false,
    ) {
      const sid = randomUUID();
      const scopeId = randomUUID();
      const callId = `call_${randomUUID()}`;
      const lineId = randomUUID();
      const profileId = randomUUID();
      const brandId = `brand_${scopeId}`;
      const runtimeMapping = {
        runtimeProfileCode: autonomous ? "av_pilot" : "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      };
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
      );
      await pool.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping) VALUES ($1,$2,'test',$3::jsonb)",
        [scopeId, brandId, JSON.stringify(runtimeMapping)],
      );
      await pool.query(
        "INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id) VALUES ($1,'r03-geo-provider',$2,$3,'test')",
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
      control_owner,lease_epoch,input_epoch,last_applied_control_sequence
    ) VALUES ($1,$2,'r03-geo-provider',$2,$3,$4,$5,1,'collecting','active','ai',1,1,1)`,
        [sid, callId, scopeId, lineId, profileId],
      );

      // This is the only replaced geo boundary. GeoService's normalization,
      // health guard and VoiceLocationService run unchanged above this provider.
      const external: GeoProvider = {
        providerId: "google",
        search: async (command) => ({
          provider: "google",
          query: command.q,
          candidates: command.q.includes("目的地") ? [dropoff] : candidates,
          degraded: false,
          generatedAt: new Date().toISOString(),
        }),
        resolve: async (command) => {
          const candidate = [...candidates, dropoff].find(
            (c) =>
              c.providerCandidateId === command.candidateId ||
              c.candidateId === command.candidateId,
          );
          if (!candidate)
            throw new Error(
              `Unexpected external candidate ${command.candidateId}`,
            );
          return {
            provider: "google",
            resolvedAt: new Date().toISOString(),
            address: {
              address: candidate.address,
              addressName: candidate.displayName,
              normalizedAddress: candidate.address,
              resolvedAt: new Date().toISOString(),
              ...candidate.location!,
              placeId: candidate.placeId ?? null,
              coordinateSource: "provider_candidate",
              geocodeConfidence: "exact",
            },
          };
        },
        reverse: async () => {
          throw new Error("Unexpected reverse geocode");
        },
        route: async () => {
          throw new Error("Unexpected route call");
        },
      };
      const geo = new GeoService(
        external,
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
      const commands = new VoiceBookingCommandService(
        repository,
        evidence,
        products,
        areas,
      );
      const ports = new VoiceDomainToolPorts(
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
          commands,
          credential: "r03-geo-test",
        },
        undefined,
        undefined,
        { locationService, ownedMobility: mobility },
      );
      async function context(): Promise<ToolContext> {
        const session = await repository.findSessionById(sid);
        if (!session) throw new Error("Fixture session disappeared");
        return {
          claims: {
            iss: "r03-geo-fixture-gateway",
            aud: "voice-tool-gateway",
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 600,
            voiceSessionId: sid,
            resourceScopeId: scopeId,
            routeProfileVersion: 1,
            leaseEpoch: 1,
            servicePrincipalId: "r03-geo-agent",
            scopes: [
              "session_execute",
              "address_resolve",
              "order_create_bound",
              "order_read_bound",
            ],
          },
          trustedContext: {
            voiceSessionId: sid,
            resourceScopeId: scopeId,
            routeProfileVersion: 1,
            controlOwner: "ai",
            leaseEpoch: 1,
            sessionVersion: session.sessionVersion,
            providerConnectionGeneration: 1,
            providerResponseId: randomUUID(),
            providerCallId: callId,
            executionRef: randomUUID(),
            sourceUtteranceRefs: [],
            inputEpoch: session.inputEpoch,
            lastProcessedInputSequence: session.lastAppliedControlSequence,
          },
          authorizedOrderIds: await authorization.listAuthorizedOrderIds(
            sid,
            scopeId,
          ),
          verifiedCallScope: {
            lineBindingId: lineId,
            resourceScope: { brandId, runtimeMapping },
          },
          signal: new AbortController().signal,
        };
      }
      const execute = async (call: VoiceAgentToolCall) =>
        ports.executeToolCall(call, await context());
      async function search(
        field: "pickup" | "dropoff" = "pickup",
        clues?: VoiceLocationClues,
      ) {
        return execute({
          name: "resolve_location",
          args: {
            mode: "search",
            task_ref: `task_${sid}`,
            field,
            description: field === "dropoff" ? "目的地" : "乘客指定地標",
            ...(clues ? { clues } : {}),
          },
        });
      }
      async function select(
        searched: VoiceToolExecutionResult,
        field: "pickup" | "dropoff" = "pickup",
        pickupPointRef?: string,
      ) {
        const data = searched.data!;
        const candidate = (
          data.candidates as Array<{ candidate_ref: string }>
        )[0]!;
        return execute({
          name: "resolve_location",
          args: {
            mode: "select",
            field,
            location_task_ref: String(data.location_task_ref),
            expected_resolution_version: Number(data.resolution_version),
            candidate_ref: candidate.candidate_ref,
            ...(pickupPointRef ? { pickup_point_ref: pickupPointRef } : {}),
          },
        });
      }
      async function prepare(
        pickupRef: string,
        dropoffRef: string,
        wheelchair = false,
      ) {
        return execute({
          name: "prepare_booking",
          args: {
            task_ref: `task_${sid}`,
            pickup_location_ref: pickupRef,
            dropoff_location_ref: dropoffRef,
            timing: { mode: "on_demand" },
            passenger_count: 1,
            required_capabilities: wheelchair ? ["wheelchair"] : [],
            product_preference: "ordinary_taxi",
          },
        });
      }
      // The native player receives the actual stored proposal. Its completion
      // callback arms that ticket, and only post-playback inbound caller audio
      // can supply the trusted evidence for the subsequent confirmation.
      async function confirm(proposalRef: string) {
        const response = {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        } as const;
        let playedText: string | undefined;
        let premature: VoiceToolExecutionResult | undefined;
        let ordersBeforePlayback: number | undefined;
        let confirmationError: unknown;
        const bridge = createR03Bridge(
          sid,
          {
            getSession: async () => {
              const row = (await repository.findSessionById(sid))!;
              return {
                session: {
                  voiceSessionId: row.voiceSessionId,
                  resourceScopeId: row.resourceScopeId,
                  routeProfileVersion: row.routeProfileVersion,
                  leaseEpoch: row.leaseEpoch,
                  sessionVersion: row.sessionVersion,
                  inputEpoch: row.inputEpoch,
                  lastAppliedControlSequence: row.lastAppliedControlSequence,
                },
              };
            },
            issueCapability: async () => ({
              token: "external-worker",
              tokenType: "Bearer",
              expiresIn: 300,
              claims: (await context()).claims,
            }),
            executeToolCall: async (_sid, _token, raw, signal) => {
              const request = voiceToolExecutionRequestSchema.parse(raw);
              try {
                return await ports.executeToolCall(request.toolCall, {
                  ...(await context()),
                  trustedContext: request.trustedContext,
                  signal: signal ?? AbortSignal.timeout(10000),
                });
              } catch (error) {
                // Observe the domain error before the native bridge maps it
                // to CAPABILITY_UNAVAILABLE. Preserve the original exception.
                if (request.toolCall.name === "respond_to_confirmation")
                  confirmationError = error;
                throw error;
              }
            },
            markConfirmationReadbackCompleted: async (
              _sid,
              _token,
              id,
              meta,
            ) => ({
              confirmationId: id,
              ...meta,
              armed: await confirmation.markProposalReadbackCompleted({
                voiceSessionId: sid,
                confirmationId: id,
                ...meta,
              }),
            }),
          },
          async ({ text }, signal, transmitted) => {
            playedText = text;
            premature = await execute(response);
            ordersBeforePlayback = (
              await pool.query(
                "SELECT count(*)::int AS n FROM ops.phase1_owned_orders WHERE call_id=$1",
                [callId],
              )
            ).rows[0].n;
            transmitReadback(transmitted);
            return !signal.aborted;
          },
        );
        try {
          const presented = await bridge.tool({
            name: "present_confirmation",
            args: { proposal_ref: proposalRef },
          });
          expect(presented.outcome).toBe("ok");
          await bridge.played(1);
          expect(bridge.events[0]?.event_type).toBe(
            "confirmation_readback_completed",
          );
          expect(premature).toMatchObject({
            outcome: "rejected",
            error_code: "CONFIRMATION_NOT_ARMED",
          });
          expect(ordersBeforePlayback).toBe(0);
          const proposal = await repository.findProposalByRef(proposalRef);
          expect(proposal).not.toBeNull();
          expect(playedText).toBe(proposal!.authoritativeReadback);
          expect(presented.data).not.toHaveProperty("authoritative_readback");
          expect(presented.data).not.toHaveProperty("readback_summary");
          bridge.speech();
          bridge.silence();
          const confirmed = await bridge.tool(response);
          return { presented, playedText, confirmed, confirmationError };
        } finally {
          bridge.close();
        }
      }
      return { sid, callId, execute, search, select, prepare, confirm };
    }

    it.each([
      {
        label: "hospital emergency entrance",
        candidate: hospital,
        clues: {
          relation: "at_entrance",
          entrance_description: "急診門口",
          mobility_constraints: ["不能過馬路"],
        } as VoiceLocationClues,
        notes: ["急診門口", "不能過馬路"],
        wheelchair: false,
      },
      {
        label: "hospital with wheelchair request",
        candidate: hospital,
        clues: {
          relation: "at_entrance",
          entrance_description: "急診門口",
          mobility_constraints: ["wheelchair", "不能過馬路"],
        } as VoiceLocationClues,
        notes: ["急診門口", "wheelchair", "不能過馬路"],
        wheelchair: true,
      },
      {
        label: "intersection bento POI beside",
        candidate: {
          ...hospital,
          displayName: "XX 路與 YY 路口便當店",
          metadata: { types: ["restaurant", "point_of_interest"] },
        },
        clues: {
          relation: "beside",
          landmark: "便當店",
          road_names: ["XX 路", "YY 路"],
        } as VoiceLocationClues,
        notes: ["旁邊", "便當店", "XX 路／YY 路"],
        wheelchair: false,
      },
    ])(
      "$label: reads passenger notes and commits only qualified orders",
      async ({ candidate, clues, notes, wheelchair }) => {
        const f = await fixture([candidate]);
        const selected = await f.select(await f.search("pickup", clues));
        expect(selected).toMatchObject({
          outcome: "ok",
          data: { operational_status: "eligible" },
        });
        const saved = await repository.findLocationTaskByRef(
          String(selected.data!.location_task_ref),
        );
        expect(saved?.pickupPlan).toMatchObject({
          descriptionSource: "passenger_statement",
          requiresDriverAssessment: true,
        });
        const address = saved!.resolvedLocation!.address;
        expect(address).toMatchObject({
          normalizedAddress: hospital.address,
          ...hospital.location,
        });
        expect(saved?.resolvedLocation?.entranceId).toBeNull();
        const destination = await f.select(
          await f.search("dropoff", { entrance_description: "東側大門" }),
          "dropoff",
        );
        expect(destination.data.operational_status).toBe("eligible");
        const prepared = await f.prepare(
          String(selected.data!.location_ref),
          String(destination.data!.location_ref),
          wheelchair,
        );
        expect(prepared.outcome).toBe("ok");
        const proposalRef = String(prepared.data!.proposal_ref);
        const proposal = await repository.findProposalByRef(proposalRef);
        expect(
          (proposal!.payload.pickupLocation as { address: unknown }).address,
        ).toEqual(address);
        expect(proposal!.payload.requiredCapabilities).toEqual(
          wheelchair ? ["wheelchair"] : [],
        );
        const { presented, playedText, confirmed, confirmationError } =
          await f.confirm(proposalRef);
        expect(playedText).toBe(prepared.data!.authoritative_readback);
        expect(playedText).toContain(
          `上車地點 ${candidate.address}（乘客描述：`,
        );
        for (const note of notes) expect(playedText).toContain(note);
        expect(playedText).toContain(
          `下車地點 ${dropoff.address}（乘客描述：東側大門）`,
        );
        if (wheelchair) {
          // SD §6.4 requires verified vehicle equipment. The eligible
          // entrance and passenger notes cannot satisfy that requirement.
          expect(playedText).toContain("需求 wheelchair");
          expect(confirmationError).toMatchObject({
            code: "BOOKING_REQUIREMENTS_UNSUPPORTED",
          });
          expect(confirmed).toMatchObject({
            outcome: "unavailable",
            error_code: "CAPABILITY_UNAVAILABLE",
          });
          expect(
            await repository.findActiveSessionConfirmation(f.sid),
          ).toMatchObject({
            confirmationId: presented.data!.confirmation_id,
            state: "awaiting_answer",
          });
          expect(
            (
              await pool.query(
                "SELECT 1 FROM ops.phase1_owned_orders WHERE call_id=$1",
                [f.callId],
              )
            ).rows,
          ).toEqual([]);
          expect(
            (
              await pool.query(
                "SELECT 1 FROM voice.command_receipt WHERE intent_id=$1",
                [proposal!.intentId],
              )
            ).rows,
          ).toEqual([]);
          expect(
            await repository.listCallResourceLinks(f.sid, "order"),
          ).toEqual([]);
          return;
        }
        expect(confirmationError).toBeUndefined();
        expect(confirmed).toMatchObject({
          outcome: "ok",
          data: { receipt_status: "succeeded" },
        });
        const order = await orders.findOrderById(
          String(confirmed.data!.booking_ref),
        );
        expect(order?.pickup).toEqual(address);
        expect(order?.bookingQualification?.pickup.address).toEqual(address);
        expect(order?.dropoff).toMatchObject({
          address: `${dropoff.address}（乘客描述：東側大門）`,
          normalizedAddress: dropoff.address,
          ...dropoff.location,
        });
        expect(order?.bookingQualification?.dropoff.address).toEqual(
          order?.dropoff,
        );
        expect(order?.bookingQualification?.serviceArea.decision).toBe(
          "serviceable",
        );
        expect(order?.bookingRequirements?.requiredCapabilities).toEqual([]);
        expect(order?.pickup.addressName).toContain("乘客描述");
        for (const note of notes) expect(order?.pickup.address).toContain(note);
        const linked = await repository.listCallResourceLinks(f.sid, "order");
        expect(linked.map((link) => link.resourceRef)).toContain(
          order?.orderId,
        );
        expect(
          await repository.findActiveSessionConfirmation(f.sid),
        ).toBeNull();
        const ticket = await pool.query(
          "SELECT state, evidence FROM voice.confirmation WHERE confirmation_id=$1",
          [presented.data!.confirmation_id],
        );
        expect(ticket.rows[0]).toMatchObject({
          state: "consumed",
          evidence: {
            authoritativeReadback: proposal!.authoritativeReadback,
          },
        });
        expect(
          (
            await pool.query(
              "SELECT status FROM voice.command_receipt WHERE intent_id=$1",
              [proposal!.intentId],
            )
          ).rows,
        ).toEqual([{ status: "succeeded" }]);
        expect(
          await f.execute({
            name: "get_booking",
            args: { booking_ref: order!.orderId },
          }),
        ).toMatchObject({
          outcome: "ok",
          data: {
            pickup_address: order!.pickup.address,
            dropoff_address: order!.dropoff.address,
          },
        });
        const stranger = await fixture();
        const denied = await stranger.execute({
          name: "get_booking",
          args: { booking_ref: order!.orderId },
        });
        expect(denied).toMatchObject({
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
        });
      },
      30000,
    );

    it.each(["autonomous", "prohibited curb"])(
      "%s: keeps ineligible references out of booking proposals",
      async (kind) => {
        const f = await fixture(
          [
            {
              ...hospital,
              metadata: {
                ...hospital.metadata,
                ...(kind === "prohibited curb"
                  ? { curbsideStopAllowed: false }
                  : {}),
              },
            },
          ],
          kind === "autonomous",
        );
        const selected = await f.select(
          await f.search("pickup", { entrance_description: "急診門口" }),
        );
        expect(selected).toMatchObject({
          outcome: "rejected",
          data: { operational_status: "ineligible" },
        });
        const destination = await f.select(
          await f.search("dropoff"),
          "dropoff",
        );
        const prepared = await f.prepare(
          String(selected.data!.location_ref),
          String(destination.data!.location_ref),
        );
        expect(prepared).toMatchObject({
          outcome: "rejected",
          error_code: "LOCATION_AMBIGUOUS",
        });
        expect(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM voice.proposal WHERE voice_session_id=$1",
              [f.sid],
            )
          ).rows[0].n,
        ).toBe(0);
      },
    );

    it("unselected multiple candidates never supply a usable location reference", async () => {
      const f = await fixture([
        hospital,
        {
          ...hospital,
          candidateId: "other",
          providerCandidateId: "provider-other",
          placeId: "place-other",
        },
      ]);
      const searched = await f.search("pickup", { relation: "beside" });
      expect(searched).toMatchObject({
        outcome: "needs_input",
        data: { resolution_state: "selection_required" },
      });
      expect(searched.data!.location_ref).toBeUndefined();
      const destination = await f.select(await f.search("dropoff"), "dropoff");
      const prepared = await f.prepare(
        String(searched.data!.location_task_ref),
        String(destination.data!.location_ref),
      );
      expect(prepared).toMatchObject({
        outcome: "rejected",
        error_code: "LOCATION_AMBIGUOUS",
      });
    });

    it("location references and proposals stay bound to the caller session", async () => {
      const owner = await fixture();
      const pickup = await owner.select(
        await owner.search("pickup", { entrance_description: "急診門口" }),
      );
      const destination = await owner.select(
        await owner.search("dropoff"),
        "dropoff",
      );
      const stranger = await fixture();
      expect(
        await stranger.prepare(
          String(pickup.data!.location_ref),
          String(destination.data!.location_ref),
        ),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "LOCATION_AMBIGUOUS",
      });
      const prepared = await owner.prepare(
        String(pickup.data!.location_ref),
        String(destination.data!.location_ref),
      );
      expect(prepared.outcome).toBe("ok");
      expect(
        await stranger.execute({
          name: "present_confirmation",
          args: { proposal_ref: String(prepared.data!.proposal_ref) },
        }),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
      });
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM voice.confirmation WHERE voice_session_id=$1",
            [stranger.sid],
          )
        ).rows[0].n,
      ).toBe(0);
    });

    it("real service-area policies still reject an out-of-area selected location at confirmation", async () => {
      const f = await fixture([
        { ...hospital, location: { lat: 22.63, lng: 120.3 } },
      ]);
      const pickup = await f.select(await f.search());
      const destination = await f.select(await f.search("dropoff"), "dropoff");
      const prepared = await f.prepare(
        String(pickup.data!.location_ref),
        String(destination.data!.location_ref),
      );
      expect(prepared.outcome).toBe("ok");
      const proposalRef = String(prepared.data!.proposal_ref);
      const { confirmed } = await f.confirm(proposalRef);
      expect(confirmed).toMatchObject({
        outcome: "rejected",
        error_code: "PICKUP_NOT_SERVICEABLE",
      });
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM ops.phase1_owned_orders WHERE call_id=(SELECT call_id FROM voice.session WHERE voice_session_id=$1)",
            [f.sid],
          )
        ).rows[0].n,
      ).toBe(0);
      const slot = await repository.findActiveSessionConfirmation(f.sid);
      expect(slot?.state).toBe("awaiting_answer");
    }, 30000);
  },
);
