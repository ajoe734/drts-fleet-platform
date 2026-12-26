/**
 * UV-EXEC-029-DEV-2: Isolated PostgreSQL kill-switch & rollback drill.
 *
 * Uses official migrations (same baseline as r03-confirm-tx-dispatch / dbqa-v0147)
 * and real production VoicePolicyService, VoiceConfirmationService,
 * VoiceBookingCommandService, VoiceCommandRunnerService, VoiceDomainToolPorts,
 * VoiceBookingRepository, and OwnedMobilityService.
 *
 * NOTE: This is an isolated-environment drill only. It does NOT touch shared
 * dev or production databases and does NOT register any UV-EXEC-029 pilot
 * acceptance keys.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { PoolClient } from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { VoiceToolExecutionResult } from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { OwnedAutonomousDispatchExecutorService } from "../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { voiceCommandFixture } from "../../support/voice-booking-command-fixture";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";
import {
  prepareAssignedRebook,
  ref,
  type OriginalTaxi,
} from "./w7-rebook/assigned-taxi";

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

const VOICE_MIGRATIONS = [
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

async function applyMigrations(targetPool: InstanceType<typeof Pool>) {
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
  await targetPool.query(
    runtimeColumns.slice(
      runtimeColumns.indexOf(
        "CREATE TABLE IF NOT EXISTS ops.passenger_dispatch_disclosure_snapshots",
      ),
      runtimeColumns.indexOf(
        "CREATE TABLE IF NOT EXISTS ops.passenger_ride_access_tokens",
      ),
    ),
  );
  for (const name of VOICE_MIGRATIONS) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

function makePlace(address: string, lat: number, lng: number) {
  return {
    rawText: address,
    selectedCandidateId: randomUUID(),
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

function createBookingPayload() {
  return {
    pickupLocation: makePlace("測試上車點", 25.055, 121.525),
    dropoffLocation: makePlace("松山機場", 25.0697, 121.5522),
    timing: { mode: "on_demand" },
    passengerCount: 1,
    luggageCount: 0,
  };
}

type DrillSnapshot = {
  step: string;
  at: string;
  orders: number;
  succeededReceipts: number;
  dispatchWorkItems: number;
};

describe.skipIf(!connectionString)(
  "VOICE-R03 UV-EXEC-029-DEV-2 kill-switch & rollback drill (PostgreSQL)",
  () => {
    let databaseName: string;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
      getActiveTransactionClient: () => undefined,
    } as unknown as DatabaseService;

    const runtimeMapping = {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    } as const;

    let repository: VoiceBookingRepository;
    let sessionRepository: VoiceSessionRepository;
    let orders: OwnedMobilityRepository;
    let auditService: AuditNotificationService;
    let service: OwnedMobilityService;
    let dispatchExecutor: OwnedAutonomousDispatchExecutorService;
    let products: ServiceProductService;
    let drafts: VoiceBookingDraftService;
    let policyA: VoicePolicyService;
    let policyB: VoicePolicyService;
    let confirmationA: VoiceConfirmationService;
    let commandsA: VoiceBookingCommandService;
    let portsA: VoiceDomainToolPorts;

    function buildPorts(
      confirmation: VoiceConfirmationService,
      commands: VoiceBookingCommandService,
    ) {
      return new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(repository, {} as never),
        undefined,
        undefined,
        {
          sessions: {} as never,
          sessionRepository,
          contacts: {} as never,
          repository,
          drafts,
          confirmation,
          credential: "test-cred",
          commands,
        },
        undefined,
        undefined,
        { ownedMobility: service },
      );
    }

    beforeEach(async () => {
      databaseName = `voice_r03_ks_${randomUUID().replaceAll("-", "")}`;
      created = false;
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({
        connectionString: url.toString(),
        max: 6,
        options: "-c lock_timeout=5000",
      });
      await applyMigrations(pool);

      repository = new VoiceBookingRepository(database);
      sessionRepository = new VoiceSessionRepository(database);
      orders = new OwnedMobilityRepository(database);
      const emitter = new EventEmitter2();
      auditService = new AuditNotificationService(new AuditLogRepository());
      const taskEvents = new OwnedMobilityTaskEventsService(emitter, database);
      const opsEvents = new OpsDispatchEventsService(emitter, database);
      service = new OwnedMobilityService(
        { listVehicles: () => [], getEligibleCandidates: () => [] } as never,
        auditService,
        {
          registerRecordingAttachmentListener: () => undefined,
          registerRecordingStateChangeListener: () => undefined,
        } as never,
        taskEvents,
        opsEvents,
        orders,
        undefined,
        undefined,
        undefined,
        emitter,
      );
      dispatchExecutor = new OwnedAutonomousDispatchExecutorService(
        service,
        orders,
        taskEvents,
        opsEvents,
      );
      products = new ServiceProductService(auditService);
      products.createServiceProduct({
        serviceProductType: runtimeMapping.serviceProductCode,
        displayName: "即時叫車",
        timing: "realtime",
        active: true,
        defaultBillingMode: "meter",
      });
      products.upsertRuntimeProfilePolicy({
        ...runtimeMapping,
        active: true,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
      });
      drafts = new VoiceBookingDraftService(
        repository,
        new VoiceLocationService(new GeoService(new MockGeoProvider())),
        new ServiceAreaService(),
        products,
      );

      policyA = new VoicePolicyService(repository, database);
      policyB = new VoicePolicyService(repository, database);
      confirmationA = new VoiceConfirmationService(
        repository,
        {} as never,
        drafts,
        undefined,
        policyA,
      );
      commandsA = new VoiceBookingCommandService(
        repository,
        {} as never,
        products,
        new ServiceAreaService(),
        undefined,
        policyA,
      );
      portsA = buildPorts(confirmationA, commandsA);
    }, 60_000);

    afterEach(async () => {
      if (created) {
        await pool.end();
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
    });

    afterAll(async () => {
      await admin.end();
    });

    async function readCounts(step: string): Promise<DrillSnapshot> {
      const res = await pool.query<{
        orders: number;
        succeeded_receipts: number;
        dispatch_work_items: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM ops.phase1_owned_orders) AS orders,
           (SELECT count(*)::int FROM voice.command_receipt WHERE status = 'succeeded') AS succeeded_receipts,
           (SELECT count(*)::int FROM voice.work_item WHERE work_type = 'request_dispatch') AS dispatch_work_items`,
      );
      const row = res.rows[0]!;
      return {
        step,
        at: new Date().toISOString(),
        orders: row.orders,
        succeededReceipts: row.succeeded_receipts,
        dispatchWorkItems: row.dispatch_work_items,
      };
    }

    async function seedSession(opts?: {
      scopeId?: string;
      brandId?: string;
      lineId?: string;
      dnis?: string;
      profileId?: string;
    }) {
      const sid = randomUUID();
      const scopeId = opts?.scopeId ?? randomUUID();
      const brandId = opts?.brandId ?? `brand_${scopeId}`;
      const lineId = opts?.lineId ?? randomUUID();
      const dnis =
        opts?.dnis ?? `02555${Math.floor(10000 + Math.random() * 89999)}`;
      const profileId = opts?.profileId ?? randomUUID();
      const callId = `call_${randomUUID()}`;
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
      );
      await pool.query(
        `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,version,runtime_mapping)
         VALUES ($1,$2,'test',7,$3::jsonb)
         ON CONFLICT (scope_id) DO NOTHING`,
        [scopeId, brandId, JSON.stringify(runtimeMapping)],
      );
      await pool.query(
        `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,'test-provider',$2,$3,'test')
         ON CONFLICT (line_binding_id) DO NOTHING`,
        [lineId, dnis, brandId],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]') ON CONFLICT DO NOTHING",
        [profileId],
      );
      await pool.query(
        `INSERT INTO voice.session (
           voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
           line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
           control_owner,lease_epoch,confirmation_state,last_applied_control_sequence
         ) VALUES ($1,$2,'test-provider',$2,$3,$4,$5,1,'confirming','active','ai',1,'awaiting_answer',1)`,
        [sid, callId, scopeId, lineId, profileId],
      );
      return { sid, scopeId, brandId, lineId, dnis, profileId, callId };
    }

    async function seedArmedProposal(
      session: { sid: string; callId: string; scopeId: string },
      effect:
        | "create_booking"
        | "change_booking"
        | "cancel_booking"
        | "execute_policy_refund"
        | "schedule_callback"
        | "create_customer_case"
        | "append_customer_case"
        | "submit_refund_review",
      payload: Record<string, unknown>,
    ) {
      const intentId = randomUUID();
      const taskRef = `task_${intentId}`;
      const operationRef = `op_${intentId}`;
      const proposalRef = `prop_${intentId}`;
      const proposalId = randomUUID();
      const confirmationId = randomUUID();
      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      const scope = await repository.findResourceScopeById(session.scopeId);
      if (!scope) throw new Error("Missing resource scope");
      const proposalPayload =
        effect === "create_booking"
          ? {
              ...payload,
              qualificationScope: {
                resourceScopeId: scope.scopeId,
                scopeVersion: scope.version,
              },
              scopeOwner: {
                brandId: scope.brandId,
                operatingUnitId: scope.operatingUnitId,
              },
            }
          : payload;
      const locationEvidenceRefs: string[] = [];
      if (effect === "create_booking") {
        for (const field of ["pickup", "dropoff"] as const) {
          const locationRef = `locref_${field}_${randomUUID()}`;
          await pool.query(
            `INSERT INTO voice.location_task (
               location_task_ref,voice_session_id,task_ref,field,resolution_state,
               location_ref,location_kind,resolved_location,operational_status,expires_at
             ) VALUES ($1,$2,$3,$4,'operationally_validated',$5,'street_address',$6::jsonb,'eligible',$7)`,
            [
              `loctask_${randomUUID()}`,
              session.sid,
              taskRef,
              field,
              locationRef,
              JSON.stringify(payload[`${field}Location`]),
              expiresAt,
            ],
          );
          locationEvidenceRefs.push(locationRef);
        }
      }
      await pool.query(
        `INSERT INTO voice.intent (
           intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect,status
         ) VALUES ($1,$2,1,$3,$4,$5,$6,$7)`,
        [
          intentId,
          session.sid,
          effect === "create_booking" ? "create_owned_order" : effect,
          taskRef,
          operationRef,
          effect,
          effect === "create_booking" ? "drafting" : "collecting",
        ],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id,draft_version,slots,canonical_snapshot,snapshot_hash)
         VALUES ($1,1,'{}','{}'::jsonb,'hash-r03')`,
        [intentId],
      );
      await pool.query(
        `INSERT INTO voice.proposal (
           proposal_id,proposal_ref,voice_session_id,intent_id,task_ref,operation_ref,
           proposal_version,effect,resource_refs,payload,payload_hash,resource_versions,policy_version,
           authoritative_readback,readback_version,confirmation_purpose,status,expires_at,
           location_evidence_refs,identity_grant_ref
         ) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8::jsonb,$9::jsonb,$10,$11::jsonb,$12,
           'readback','v1',$13,$14,$15,$16::jsonb,$17)`,
        [
          proposalId,
          proposalRef,
          session.sid,
          intentId,
          taskRef,
          operationRef,
          effect,
          "[]",
          JSON.stringify(proposalPayload),
          computePayloadHash(proposalPayload),
          "{}",
          effect === "create_booking" ? `scope-v${scope.version}` : "policy-v1",
          effect,
          "awaiting_confirmation",
          expiresAt,
          JSON.stringify(locationEvidenceRefs),
          null,
        ],
      );
      await pool.query(
        `INSERT INTO voice.confirmation (
           confirmation_id,voice_session_id,intent_id,draft_version,action,confirmation_method,
           snapshot_hash,readback_playback_id,input_epoch,media_epoch,control_sequence,lease_epoch,
           evidence,state,expires_at,proposal_id,confirmation_purpose,source_utterance_refs
         ) VALUES ($1,$2,$3,1,$4,'speech_llm',$5,$6,0,0,1,1,
           $7::jsonb,'readback_playing',$8,$9,$10,$11::jsonb)`,
        [
          confirmationId,
          session.sid,
          intentId,
          effect,
          computePayloadHash(proposalPayload),
          randomUUID(),
          JSON.stringify({
            proposalRef,
            proposalVersion: 1,
            effect,
            readbackVersion: "v1",
            authoritativeReadback: "readback",
            priorUtteranceRefs: [],
          }),
          expiresAt,
          proposalId,
          effect,
          JSON.stringify(["utt_1"]),
        ],
      );
      const callerEvidence = await captureR03CallerEvidence(
        session.sid,
        confirmationId,
        async (playback) => {
          const armed = await confirmationA.markProposalReadbackCompleted({
            voiceSessionId: session.sid,
            confirmationId,
            ...playback,
          });
          expect(armed).toBe(true);
          return armed;
        },
      );
      await pool.query(
        `UPDATE voice.session SET active_confirmation_id = $2 WHERE voice_session_id = $1`,
        [session.sid, confirmationId],
      );
      const armedSession = await repository.findSessionById(session.sid);
      if (!armedSession) throw new Error("Missing armed session");
      return {
        intentId,
        taskRef,
        operationRef,
        proposalId,
        proposalRef,
        confirmationId,
        payloadHash: computePayloadHash(proposalPayload),
        callerEvidence,
        armedSession,
      };
    }

    function makeCtx(
      session: {
        sid: string;
        scopeId: string;
        brandId: string;
        lineId: string;
        profileId: string;
      },
      executionRef: string,
      proposal: Awaited<ReturnType<typeof seedArmedProposal>>,
      authorizedOrderIds: string[] = [],
    ) {
      return {
        claims: {
          voiceSessionId: session.sid,
          resourceScopeId: session.scopeId,
          lineBindingId: session.lineId,
          routeProfileId: session.profileId,
          routeProfileVersion: 1,
          leaseEpoch: 1,
          servicePrincipalId: "ai-principal-r03",
          audience: "voice-tool-gateway",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        } as never,
        trustedContext: {
          voiceSessionId: session.sid,
          resourceScopeId: session.scopeId,
          routeProfileVersion: 1,
          controlOwner: "ai",
          executionRef,
          turnId: "turn_1",
          leaseEpoch: 1,
          ...proposal.callerEvidence,
          inputEpoch: proposal.armedSession.inputEpoch,
          lastProcessedInputSequence:
            proposal.armedSession.lastAppliedControlSequence,
          sessionVersion: proposal.armedSession.sessionVersion,
        } as never,
        authorizedOrderIds,
        verifiedCallScope: {
          lineBindingId: session.lineId,
          resourceScope: { brandId: session.brandId, runtimeMapping: {} },
        },
        signal: new AbortController().signal,
      };
    }

    it("executes the full 7-step kill-switch & rollback drill on real PostgreSQL", async () => {
      const timeline: DrillSnapshot[] = [];
      timeline.push(await readCounts("0_initial"));

      // Step 1: Normal booking creation succeeds
      const s1 = await seedSession();
      const p1 = await seedArmedProposal(
        s1,
        "create_booking",
        createBookingPayload(),
      );
      const r1 = await portsA.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: p1.proposalRef, decision: "confirm" },
        },
        makeCtx(s1, "drill_step1_create", p1),
      );
      expect(r1.outcome).toBe("ok");
      const firstOrderId = String(r1.data.booking_ref);
      const after1 = await readCounts("1_normal_booking_created");
      timeline.push(after1);
      expect(after1.orders).toBe(1);
      expect(after1.succeededReceipts).toBe(1);
      expect(after1.dispatchWorkItems).toBe(1);

      // Prepare an accepted pending command BEFORE activating kill switch (for Step 4)
      const f = voiceCommandFixture();
      const cmdLineId = randomUUID();
      const cmdProfileId = randomUUID();
      const cmdEventId = randomUUID();
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),'{}'::jsonb)",
        [f.callId],
      );
      await pool.query(
        "INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping) VALUES ($1,$2,'test',$3::jsonb)",
        [f.scopeId, f.authority.brandId, JSON.stringify(runtimeMapping)],
      );
      await pool.query(
        `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,$2,$3,$4,'test')`,
        [
          cmdLineId,
          f.authority.providerAccountId,
          `02555${randomUUID().slice(0, 5)}`,
          f.authority.brandId,
        ],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [cmdProfileId],
      );
      await pool.query(
        `INSERT INTO voice.session (
           voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
           line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
           control_owner,lease_epoch,session_version,input_epoch,last_resolved_input_epoch,
           last_applied_control_sequence
         ) VALUES ($1,$2,$3,$2,$4,$5,$6,1,'confirming','active','ai',1,$7,0,0,1)`,
        [
          f.request.voiceSessionId,
          f.callId,
          f.authority.providerAccountId,
          f.scopeId,
          cmdLineId,
          cmdProfileId,
          f.request.sessionVersion,
        ],
      );
      await pool.query(
        "INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action) VALUES ($1,$2,1,'create_owned_order')",
        [f.request.intentId, f.request.voiceSessionId],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id,draft_version,slots,canonical_snapshot,snapshot_hash)
         VALUES ($1,1,'{}',$2::jsonb,$3)`,
        [
          f.request.intentId,
          JSON.stringify(f.snapshot),
          f.request.snapshotHash,
        ],
      );
      await pool.query(
        `INSERT INTO voice.session_event (
           event_id,voice_session_id,source,provider_account_id,source_event_id,
           occurred_at,sequence,lease_epoch,event_type,payload
         ) VALUES ($1,$2,'test',$3,$4,now(),1,1,'dtmf','{}')`,
        [
          cmdEventId,
          f.request.voiceSessionId,
          f.authority.providerAccountId,
          cmdEventId,
        ],
      );
      await pool.query(
        `INSERT INTO voice.recording_checkpoint (
           checkpoint_id,call_id,recording_id,manifest_version,manifest,manifest_hash,
           coverage,policy_version,verified_at
         ) VALUES ($1,$2,$2,1,'{}','manifest-hash',$3::jsonb,'policy',now())`,
        [
          f.checkpointId,
          f.callId,
          JSON.stringify({
            snapshotHash: f.request.snapshotHash,
            readbackPlaybackId: f.playbackId,
          }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.confirmation (
           confirmation_id,voice_session_id,intent_id,draft_version,action,confirmation_method,
           snapshot_hash,readback_playback_id,readback_completed_event_id,input_epoch,media_epoch,
           control_sequence,lease_epoch,recording_checkpoint_id,evidence,state,confirmed_at,expires_at
         ) VALUES ($1,$2,$3,1,'create_owned_order','dtmf',$4,$5,$6,0,0,1,1,$7,'{}','accepted',now(),$8)`,
        [
          f.request.confirmationId,
          f.request.voiceSessionId,
          f.request.intentId,
          f.request.snapshotHash,
          f.playbackId,
          cmdEventId,
          f.checkpointId,
          f.expiry,
        ],
      );
      const cmdAccess = {
        authorizeRead: async () => f.authority,
        authorizeAccept: async () => f.authority,
        credentialForCommand: async () => "command-scoped-test-credential",
      };
      const cmdEvidence = {
        requireCheckpoint: async () =>
          repository.findRecordingCheckpointById(f.checkpointId),
      };
      const cmdProducts = {
        getRuntimeServiceProductByType: () => ({
          active: true,
          timing: "realtime",
          updatedAt: "product-v1",
        }),
        assertRuntimeProfileServiceProductActive: () => ({
          updatedAt: "policy-v1",
        }),
      };
      const cmdAreas = {
        evaluate: () => f.snapshot.bookingQualification.serviceArea,
      };
      const pendingCommands = new VoiceBookingCommandService(
        repository,
        cmdEvidence as never,
        cmdProducts as never,
        cmdAreas as never,
        cmdAccess,
        policyA,
      );
      const pendingRunner = new VoiceCommandRunnerService(
        pendingCommands,
        orders,
        dispatchExecutor,
      );
      const acceptedPending = await pendingCommands.accept("test", f.request);
      expect(acceptedPending.status).toBe("pending");

      // Step 2: Activate global kill switch via Replica A
      await policyA.setKillSwitchDurable(undefined, {
        scope: "global",
        active: true,
        reason: "drill-global-stop",
        actorId: "drill-ops-a",
      });
      timeline.push(await readCounts("2_global_kill_switch_enabled"));

      // Step 3: Reject create_booking, change_booking, execute_policy_refund on already-admitted calls
      for (const effect of [
        "create_booking",
        "change_booking",
        "execute_policy_refund",
      ] as const) {
        const s = await seedSession();
        const p = await seedArmedProposal(
          s,
          effect,
          effect === "create_booking"
            ? createBookingPayload()
            : { bookingRef: firstOrderId, notes: "change-under-stop" },
        );
        const res = await confirmationA.respondToProposalConfirmation({
          voiceSessionId: s.sid,
          proposalRef: p.proposalRef,
          decision: "confirm",
          trustedContext: makeCtx(s, `drill_reject_${effect}`, p)
            .trustedContext,
          onConfirmed: async () => {
            throw new Error(`must not execute ${effect} while stopped`);
          },
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.errorCode).toBe("CAPABILITY_UNAVAILABLE");
          expect(res.message).toMatch(/真人|回撥/);
        }
      }
      const after3 = await readCounts("3_new_mutations_rejected");
      timeline.push(after3);
      expect(after3.orders).toBe(1);
      expect(after3.succeededReceipts).toBe(1);
      expect(after3.dispatchWorkItems).toBe(1);

      // Step 3b: Verify non-blocked human/cancel/callback/case/refund-review actions remain allowed during stop
      for (const allowedEffect of [
        "cancel_booking",
        "schedule_callback",
        "create_customer_case",
        "append_customer_case",
        "submit_refund_review",
      ] as const) {
        const s = await seedSession();
        const p = await seedArmedProposal(s, allowedEffect, {
          reason: `allowed-${allowedEffect}`,
        });
        const res = await confirmationA.respondToProposalConfirmation({
          voiceSessionId: s.sid,
          proposalRef: p.proposalRef,
          decision: "confirm",
          trustedContext: makeCtx(s, `drill_allow_${allowedEffect}`, p)
            .trustedContext,
          onConfirmed: async () => ({ allowed: allowedEffect }),
        });
        expect(res.ok).toBe(true);
      }

      // Step 4: Pending command accepted BEFORE kill switch completes via official runner
      const execWork = await pendingRunner.runOnce({
        supportedTypes: ["execute_booking_command"],
      });
      expect(execWork?.success).toBe(true);
      const after4 = await readCounts("4_pending_command_completed");
      timeline.push(after4);
      expect(after4.orders).toBe(2);
      expect(after4.succeededReceipts).toBe(2);
      expect(after4.dispatchWorkItems).toBe(2);

      // Step 5: Replay Step 1's already-consumed confirmation returns original receipt without second order
      const replay = await portsA.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: p1.proposalRef, decision: "confirm" },
        },
        makeCtx(s1, "drill_step5_replay", p1),
      );
      expect(replay.outcome).toBe("ok");
      expect(String(replay.data.booking_ref)).toBe(firstOrderId);
      const after5 = await readCounts("5_old_confirmation_replayed");
      timeline.push(after5);
      expect(after5.orders).toBe(2);
      expect(after5.succeededReceipts).toBe(2);
      expect(after5.dispatchWorkItems).toBe(2);

      // Step 6: Deactivate global kill switch via Replica B
      await policyB.setKillSwitchDurable(undefined, {
        scope: "global",
        active: false,
        reason: "drill-global-clear",
        actorId: "drill-ops-b",
      });
      timeline.push(await readCounts("6_global_kill_switch_cleared_by_b"));

      // Step 7: Immediately create new booking on Replica A (no restart)
      const s7 = await seedSession();
      const p7 = await seedArmedProposal(
        s7,
        "create_booking",
        createBookingPayload(),
      );
      const r7 = await portsA.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: p7.proposalRef, decision: "confirm" },
        },
        makeCtx(s7, "drill_step7_resumed", p7),
      );
      expect(r7.outcome).toBe("ok");
      const after7 = await readCounts("7_booking_resumed_on_a");
      timeline.push(after7);
      expect(after7.orders).toBe(3);
      expect(after7.succeededReceipts).toBe(3);
      expect(after7.dispatchWorkItems).toBe(3);

      console.log(
        `UV_EXEC_029_DEV_2_DRILL_TIMELINE=${JSON.stringify(timeline)}`,
      );
    });

    it("enforces brand, lineBindingId, and DNIS kill-switch isolation and immediate cross-replica recovery", async () => {
      const target = await seedSession({
        brandId: "brand-ks-target",
        dnis: "0255501111",
      });
      const other = await seedSession({
        brandId: "brand-ks-other",
        dnis: "0255502222",
      });

      const cases: Array<{ scope: "brand" | "line"; scopeId: string }> = [
        { scope: "brand", scopeId: target.brandId },
        { scope: "line", scopeId: target.lineId },
        { scope: "line", scopeId: target.dnis },
      ];

      for (const c of cases) {
        const targetBlocked = await seedSession({
          scopeId: target.scopeId,
          brandId: target.brandId,
          lineId: target.lineId,
          dnis: target.dnis,
          profileId: target.profileId,
        });
        const otherAllowed = await seedSession({
          scopeId: other.scopeId,
          brandId: other.brandId,
          lineId: other.lineId,
          dnis: other.dnis,
          profileId: other.profileId,
        });
        const targetRecovered = await seedSession({
          scopeId: target.scopeId,
          brandId: target.brandId,
          lineId: target.lineId,
          dnis: target.dnis,
          profileId: target.profileId,
        });

        await policyA.setKillSwitchDurable(undefined, {
          scope: c.scope,
          scopeId: c.scopeId,
          active: true,
          reason: `stop-${c.scope}-${c.scopeId}`,
          actorId: "ops-a",
        });

        const pTargetBlocked = await seedArmedProposal(
          targetBlocked,
          "create_booking",
          createBookingPayload(),
        );
        const blocked = await portsA.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: pTargetBlocked.proposalRef,
              decision: "confirm",
            },
          },
          makeCtx(
            targetBlocked,
            `blocked_${c.scope}_${c.scopeId}`,
            pTargetBlocked,
          ),
        );
        expect(blocked.outcome).toBe("rejected");
        expect(blocked.error_code).toBe("CAPABILITY_UNAVAILABLE");

        const pOtherAllowed = await seedArmedProposal(
          otherAllowed,
          "create_booking",
          createBookingPayload(),
        );
        const allowed = await portsA.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: pOtherAllowed.proposalRef,
              decision: "confirm",
            },
          },
          makeCtx(
            otherAllowed,
            `allowed_${c.scope}_${c.scopeId}`,
            pOtherAllowed,
          ),
        );
        expect(allowed.outcome).toBe("ok");

        // Replica B clears -> Replica A immediately recovers
        await policyB.setKillSwitchDurable(undefined, {
          scope: c.scope,
          scopeId: c.scopeId,
          active: false,
          reason: `clear-${c.scope}-${c.scopeId}`,
          actorId: "ops-b",
        });

        const pTargetRecovered = await seedArmedProposal(
          targetRecovered,
          "create_booking",
          createBookingPayload(),
        );
        const recovered = await portsA.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: pTargetRecovered.proposalRef,
              decision: "confirm",
            },
          },
          makeCtx(
            targetRecovered,
            `recovered_${c.scope}_${c.scopeId}`,
            pTargetRecovered,
          ),
        );
        expect(recovered.outcome).toBe("ok");
      }
    });

    it("serializes kill-switch toggle and confirmation atomically across two PostgreSQL connections (FOR SHARE)", async () => {
      // Direction 1: kill-switch UPDATE holds row lock -> confirmation waits -> sees true -> rejects
      const s1 = await seedSession();
      const p1 = await seedArmedProposal(
        s1,
        "create_booking",
        createBookingPayload(),
      );
      const killer1: PoolClient = await pool.connect();
      await killer1.query("BEGIN");
      await killer1.query(
        "UPDATE admin.feature_flags SET enabled = true WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL",
      );

      let confirmFinished1 = false;
      const confirmPromise1 = portsA
        .executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: p1.proposalRef, decision: "confirm" },
          },
          makeCtx(s1, "conc_dir1_confirm", p1),
        )
        .then((res) => {
          confirmFinished1 = true;
          return res;
        });

      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(confirmFinished1).toBe(false); // Blocked on FOR SHARE

      await killer1.query("COMMIT");
      killer1.release();

      const res1 = await confirmPromise1;
      expect(res1.outcome).toBe("rejected");
      expect(res1.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect((await readCounts("conc_dir1_after")).orders).toBe(0);

      // Reset flag for Direction 2
      await policyB.setKillSwitchDurable(undefined, {
        scope: "global",
        active: false,
        reason: "reset-for-dir2",
        actorId: "ops-b",
      });

      // Direction 2: confirmation holds FOR SHARE inside onConfirmed -> kill-switch UPDATE waits -> confirmation commits cleanly -> kill switch commits
      const s2 = await seedSession();
      const p2 = await seedArmedProposal(
        s2,
        "create_booking",
        createBookingPayload(),
      );
      let releaseInsideConfirm!: () => void;
      const insideConfirmGate = new Promise<void>((resolve) => {
        releaseInsideConfirm = resolve;
      });
      let enteredOnConfirmed!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        enteredOnConfirmed = resolve;
      });

      const confirmPromise2 = confirmationA.respondToProposalConfirmation({
        voiceSessionId: s2.sid,
        proposalRef: p2.proposalRef,
        decision: "confirm",
        trustedContext: makeCtx(s2, "conc_dir2_confirm", p2).trustedContext,
        onConfirmed: async (tx) => {
          enteredOnConfirmed();
          await insideConfirmGate;
          const oid = randomUUID();
          await tx.query(
            `INSERT INTO ops.phase1_owned_orders (
               order_id,order_no,status,order_source,service_bucket,dispatch_semantics,
               created_at,updated_at,record
             ) VALUES ($1,$2,'created','voice','owned_fleet','immediate',now(),now(),'{}'::jsonb)`,
            [oid, `ORD-${oid.slice(0, 8)}`],
          );
          return { committed: true };
        },
      });

      await enteredPromise;
      let toggleFinished = false;
      const togglePromise = policyB
        .setKillSwitchDurable(undefined, {
          scope: "global",
          active: true,
          reason: "conc-dir2-stop",
          actorId: "ops-b",
        })
        .then((rec) => {
          toggleFinished = true;
          return rec;
        });

      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(toggleFinished).toBe(false); // Blocked waiting for confirmation's FOR SHARE

      releaseInsideConfirm();
      const [res2] = await Promise.all([confirmPromise2, togglePromise]);
      expect(res2.ok).toBe(true);
      expect((await readCounts("conc_dir2_after")).orders).toBe(1);
    });
  },
);

type Journey = ReturnType<typeof createJourneyHarness>;

// Every step below runs through the production tool ports and the real rebook
// check. That check refuses with the same error code as the kill switch, so
// each case also proves the same answer is accepted once the switch clears.
describe.skipIf(!connectionString)(
  "VOICE-R03 UV-EXEC-029-DEV-2 two-step rebook under the kill switch (PostgreSQL)",
  () => {
    let h: Journey;
    let policy: VoicePolicyService;

    beforeEach(async () => {
      h = createJourneyHarness();
      await h.open();
      policy = new VoicePolicyService(h.repository, h.database);
    }, 60_000);

    afterEach(async () => {
      await h.close();
    });

    async function bookOriginalTaxi(): Promise<OriginalTaxi> {
      const session = await h.seedSession();
      const { sid, scopeId } = session;
      const authorization = new VoiceBookingAuthorizationService(
        h.repository,
        h.orders,
      );
      const context = async () => {
        const current = (await h.repository.findSessionById(sid))!;
        const ctx: Parameters<Journey["ports"]["executeToolCall"]>[1] =
          h.makeCtx(session, randomUUID());
        ctx.trustedContext.sessionVersion = current.sessionVersion;
        ctx.trustedContext.inputEpoch = current.inputEpoch;
        ctx.authorizedOrderIds = await authorization.listAuthorizedOrderIds(
          sid,
          scopeId,
        );
        return ctx;
      };
      const taskRef = randomUUID();
      const stop = async (
        field: "pickup" | "dropoff",
        lat: number,
        lng: number,
      ) => {
        const place = h.place(`Synthetic ${field}`, lat, lng);
        const saved = await h.repository.upsertLocationTask({
          voiceSessionId: sid,
          taskRef,
          field,
          locationTaskRef: randomUUID(),
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef: place.selectedCandidateId,
          locationRef: randomUUID(),
          locationKind: "street_address",
          resolvedLocation: place,
          pickupPlan: null,
          operationalStatus: "eligible",
          expiresAt: place.validUntil,
        });
        return ref(saved?.locationRef);
      };
      const stops = {
        pickup_location_ref: await stop("pickup", 25.055, 121.525),
        dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
      };
      const prepared = await h.ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: taskRef,
            ...stops,
            timing: { mode: "on_demand" },
            passenger_count: 1,
            product_preference: "ordinary_taxi",
          },
        },
        await context(),
      );
      const proposalRef = ref(prepared.data.proposal_ref);
      const presented = await h.ports.executeToolCall(
        { name: "present_confirmation", args: { proposal_ref: proposalRef } },
        await context(),
      );
      const confirmationId = ref(presented.data.confirmation_id);
      const answer = await captureR03CallerEvidence(
        sid,
        confirmationId,
        (playback) =>
          h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId,
            ...playback,
          }),
      );
      const ctx = await context();
      Object.assign(ctx.trustedContext, answer);
      const created = await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposalRef, decision: "confirm" },
        },
        ctx,
      );
      expect(created.outcome, created.error_message).toBe("ok");
      const original = (await h.repository.findProposalByRef(proposalRef))!;
      return {
        keys: {
          session,
          original: {
            intentId: original.intentId,
            operationRef: original.operationRef,
          },
          originalOrderId: ref(created.data.booking_ref),
          leaseEpoch: ctx.claims.leaseEpoch,
        },
        stops,
        context,
      };
    }

    async function committed(sid: string) {
      const { rows } = await h.read().query<{
        orders: { id: string; status: string }[];
        proposals: Record<string, string>;
        intents: Record<string, string>;
        confirmations: Record<string, string>;
        receipts: number;
        dispatch: number;
        events: string[];
      }>(
        `SELECT
           (SELECT jsonb_agg(jsonb_build_object('id',order_id,'status',status) ORDER BY created_at)
              FROM ops.phase1_owned_orders) AS orders,
           (SELECT jsonb_object_agg(proposal_ref,status) FROM voice.proposal WHERE voice_session_id=$1) AS proposals,
           (SELECT jsonb_object_agg(operation_ref,status) FROM voice.intent WHERE voice_session_id=$1) AS intents,
           (SELECT jsonb_object_agg(p.proposal_ref,c.state) FROM voice.confirmation c
              JOIN voice.proposal p USING (proposal_id) WHERE c.voice_session_id=$1) AS confirmations,
           (SELECT count(*)::int FROM voice.command_receipt WHERE status='succeeded') AS receipts,
           (SELECT count(*)::int FROM voice.work_item WHERE work_type='request_dispatch') AS dispatch,
           (SELECT jsonb_agg(event_type ORDER BY event_sequence) FROM voice.application_event WHERE voice_session_id=$1) AS events`,
        [sid],
      );
      return rows[0]!;
    }

    const setGlobal = (active: boolean) =>
      policy.setKillSwitchDurable(undefined, {
        scope: "global",
        active,
        reason: `rebook-${active ? "stop" : "clear"}`,
        actorId: "ops-rebook",
      });

    it.each([
      {
        state: "stopped",
        engage: () => setGlobal(true),
        clear: () => setGlobal(false),
      },
      {
        // A real SQL error aborts the surrounding PostgreSQL transaction.
        state: "unreadable",
        engage: () =>
          h
            .read()
            .query("ALTER TABLE admin.feature_flags RENAME TO flags_hidden"),
        clear: () =>
          h
            .read()
            .query("ALTER TABLE admin.flags_hidden RENAME TO feature_flags"),
      },
    ])(
      "keeps the original order at step 1 and records a queryable failure at step 2 while the switch is $state",
      async ({ state, engage, clear }) => {
        const taxi = await bookOriginalTaxi();
        const { originalOrderId, session } = taxi.keys;

        // prepareAssignedRebook presents and confirms step 1. Try that exact
        // confirmation under the switch first, then let it through unchanged.
        const execute = h.ports.executeToolCall.bind(h.ports);
        let step1: VoiceToolExecutionResult | undefined;
        const spy = vi
          .spyOn(h.ports, "executeToolCall")
          .mockImplementation(async (call, ctx) => {
            if (!step1 && call.name === "respond_to_confirmation") {
              const before = await committed(session.sid);
              expect(before.orders).toEqual([
                { id: originalOrderId, status: "assigned" },
              ]);
              expect(before.confirmations[call.args.proposal_ref]).toBe(
                "awaiting_answer",
              );
              await engage();
              step1 = await execute(call, ctx);
              await clear();
              expect(await committed(session.sid)).toEqual(before);
            }
            return execute(call, ctx);
          });
        const rebook = await prepareAssignedRebook(h, taxi).finally(() =>
          spy.mockRestore(),
        );
        expect(step1).toMatchObject({
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
          error_message: expect.stringMatching(
            /^目前已暫停自動語音服務.*真人客服.*回撥/,
          ),
        });
        expect(rebook.trace.cancelled.data.status).toBe("cancelled");

        const { proposal_ref } = rebook.pair.replacement.proposal;
        const createOp = rebook.keys.replacement.operationRef;
        const beforeStep2 = await committed(session.sid);
        const confirmCreate = async () =>
          h.ports.executeToolCall(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref, decision: "confirm" },
            },
            await rebook.answer(),
          );
        await engage();
        const step2 = await confirmCreate();
        await clear();

        expect(step2).toMatchObject({
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
          error_message: expect.stringMatching(
            /原訂單已取消.*已登記後續追蹤.*暫停自動語音建單.*真人客服.*回撥/,
          ),
        });
        const afterStep2 = await committed(session.sid);
        expect(afterStep2).toMatchObject({
          orders: [{ id: originalOrderId, status: "cancelled" }],
          receipts: beforeStep2.receipts,
          dispatch: beforeStep2.dispatch,
          events: [
            ...beforeStep2.events,
            "create_booking_failed",
            "rebook_followup_pending",
          ],
        });
        expect(afterStep2.proposals[proposal_ref]).toBe("consumed");
        expect(afterStep2.confirmations[proposal_ref]).toBe("consumed");
        expect(afterStep2.intents[createOp]).toBe("failed");
        const status = await h.ports.executeToolCall(
          { name: "get_operation_status", args: { operation_ref: createOp } },
          await rebook.context(),
        );
        expect(status).toMatchObject({
          outcome: "ok",
          data: {
            status: "failed",
            resource_ref: null,
            original_status: "cancelled",
            followup_status: "pending",
          },
        });

        // Clearing the switch must not revive the consumed answer.
        expect(await confirmCreate()).toMatchObject({
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
          data: { replacement_status: "failed", followup_status: "pending" },
        });
        expect(await committed(session.sid)).toEqual(afterStep2);
        console.log(
          `UV_EXEC_029_DEV_2_REBOOK_${state.toUpperCase()}=${JSON.stringify({
            step1: step1?.error_message,
            step2: step2.error_message,
            before: beforeStep2,
            after: afterStep2,
          })}`,
        );
      },
      60_000,
    );
  },
);
