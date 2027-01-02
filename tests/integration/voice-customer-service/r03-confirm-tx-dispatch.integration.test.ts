/**
 * VOICE-R03-CONFIRM-TX-DISPATCH-20261210: Real PostgreSQL acceptance for the
 * confirm/create/change/cancel transaction-atomicity and dispatch-wiring fix.
 *
 * Reproduces, against real schema and real production services (not mocks of
 * the logic under test), the gap described in the task brief:
 *
 *   - `respondToProposalConfirmation` locks `voice.session` `FOR UPDATE` and
 *     then calls `onConfirmed` inside that same transaction. Before this fix,
 *     `create_booking`/`change_booking`/`cancel_booking` opened their *own*
 *     separate connection/transaction for the order mutation and for
 *     `bindIntentResource`/`upsertCallResourceLink`, which wait on a foreign
 *     key check against the row the outer connection already holds locked --
 *     an application-level self-deadlock with no way out except
 *     `lock_timeout`.
 *   - `create_booking` never wrote a `command_receipt` or scheduled
 *     dispatch/notify/audit work, so a voice-confirmed order was created but
 *     never dispatched.
 *   - `cancel_booking` re-validated the customer's confirmed version/fee
 *     against a separate, unlocked read taken *before* the row lock -- a
 *     stale-read race, not a guarantee.
 *
 * External boundaries mocked here (documented per AI_COLLABORATION_GUIDE.md
 * §0.7): `voice.proposal`/`voice.confirmation` rows are hand-seeded via SQL
 * instead of driving `prepare_booking`/`present_confirmation` (those belong
 * to VoiceBookingDraftService/geo qualification, a different task's
 * surface). The dispatch case supplies a test media-adapter receipt to the
 * real recording finalizer. The external supply registry returns zero candidates.
 * The service-area evaluator qualifies the stops. Real
 * `VoiceConfirmationService`, `VoiceBookingRepository`, `OwnedMobilityService`
 * /`OwnedMobilityRepository`, and `VoiceBookingCommandService` run unmocked
 * against real schema through `VoiceDomainToolPorts.executeToolCall`.
 *
 * Never falls back to generic `DATABASE_URL`; requires explicit
 * `UV_BOOKING_TEST_DATABASE_URL`. Skipped runs never constitute acceptance
 * evidence for this task.
 */
import { createHash, randomUUID } from "node:crypto";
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
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedAutonomousDispatchExecutorService } from "../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";

// `tests/` is not under apps/api's package.json, so bare npm specifiers for
// apps/api-only deps must go through a require() scoped there (same reason
// as dbqa-v0147.integration.test.ts in this directory).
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

// Same baseline as dbqa-v0147.integration.test.ts: the minimal migration set
// that produces the voice/owned-mobility schema this task's fix touches.
const PRE_V0147_MIGRATIONS = [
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
] as const;

async function applyBaseSchemasAndMigrations(
  targetPool: InstanceType<typeof Pool>,
  migrations: readonly string[],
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
  // Dispatch hydrates the order and its latest disclosure before matching.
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
  for (const name of migrations) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

describe.skipIf(!connectionString)(
  "VOICE-R03-CONFIRM-TX-DISPATCH-20261210 real PostgreSQL acceptance",
  () => {
    let databaseName: string;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;
    // Matched once (then cleared) against the SQL text sent on the client a
    // caller's `onConfirmed` transaction runs on -- same fault-injection
    // shape as dbqa-v0147.integration.test.ts's `database.connect` proxy.
    let fault:
      | { matches: (sql: string) => boolean; after?: boolean }
      | undefined;
    let attemptedOrderId: string | undefined;

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: async () => {
        const client = await pool.connect();
        return new Proxy(client, {
          get(target, prop) {
            if (prop === "query") {
              return async (sql: string, values?: unknown[]) => {
                if (sql.includes("INSERT INTO ops.phase1_owned_orders")) {
                  attemptedOrderId = String(values?.[0]);
                }
                const injected = fault?.matches(sql) ? fault : undefined;
                if (injected) fault = undefined;
                if (injected && !injected.after) {
                  throw new Error("injected connection loss before write");
                }
                const result = await target.query(sql, values);
                if (injected?.after) {
                  throw new Error("injected response loss after write");
                }
                return result;
              };
            }
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as PoolClient;
      },
    } as unknown as DatabaseService;

    const repository = new VoiceBookingRepository(database);
    const sessionRepository = new VoiceSessionRepository(database);
    const orders = new OwnedMobilityRepository(database);
    const emitter = new EventEmitter2();
    const auditService = new AuditNotificationService(new AuditLogRepository());
    const taskEvents = new OwnedMobilityTaskEventsService(emitter, database);
    const opsEvents = new OpsDispatchEventsService(emitter, database);
    // Minimal real OwnedMobilityService wiring (SD §7.1/§7.5 recipe proven in
    // tests/integration/unattended-voice-postgres.integration.test.ts's
    // `createDispatchHarness`): tenant/vehicle-eligibility/service-product
    // services are omitted (all `@Optional()`); this suite never exercises
    // quota or candidate-selection paths, only confirm-time tx atomicity and
    // that a committed order enters the dispatch work-item pipeline.
    const service = new OwnedMobilityService(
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
    const dispatchExecutor = new OwnedAutonomousDispatchExecutorService(
      service,
      orders,
      taskEvents,
      opsEvents,
    );
    const commands = new VoiceBookingCommandService(
      repository,
      {} as never,
      {} as never,
      {} as never,
    );
    const runner = new VoiceCommandRunnerService(
      commands,
      orders,
      dispatchExecutor,
      undefined,
      undefined,
      {
        async finalizeRecording({ scope }) {
          if (!scope.legId) throw new Error("Missing test recorder leg");
          const manifest = Buffer.from(JSON.stringify(scope));
          const endedAt = new Date().toISOString();
          return {
            scope: { ...scope, legId: scope.legId },
            recordingId: scope.recordingId,
            manifestRef: {
              objectKey: `test-recordings/${scope.recordingId}/manifest`,
              objectVersion: "1",
              checksum: createHash("sha256").update(manifest).digest("hex"),
              byteLength: manifest.byteLength,
              durableAt: endedAt,
            },
            coverage: {
              startMs: 0,
              endMs: 1000,
              channels: ["inbound", "outbound"],
              closedEventId: `test-closure-${scope.callId}`,
              endedAt,
            },
            verifiedAt: endedAt,
          };
        },
      },
    );
    const runtimeMapping = {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    } as const;
    const products = new ServiceProductService(auditService);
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
    const drafts = new VoiceBookingDraftService(
      repository,
      new VoiceLocationService(new GeoService(new MockGeoProvider())),
      new ServiceAreaService(),
      products,
    );
    const confirmation = new VoiceConfirmationService(
      repository,
      {} as never,
      drafts,
    );
    const ports = new VoiceDomainToolPorts(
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

    beforeEach(async () => {
      attemptedOrderId = undefined;
      databaseName = `voice_r03_${randomUUID().replaceAll("-", "")}`;
      created = false;
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({
        connectionString: url.toString(),
        options: "-c lock_timeout=2000",
      });
      await applyBaseSchemasAndMigrations(pool, [
        ...PRE_V0147_MIGRATIONS,
        "V0147__voice_continuous_llm_multi_task.sql",
      ]);
    });

    afterEach(async () => {
      if (created) {
        await pool.end();
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
    });

    afterAll(async () => {
      await admin.end();
    });

    function place(address: string, lat: number, lng: number) {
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

    function createPayload() {
      return {
        pickupLocation: place("測試上車點", 25.055, 121.525),
        dropoffLocation: place("松山機場", 25.0697, 121.5522),
        timing: { mode: "on_demand" },
        passengerCount: 1,
        luggageCount: 0,
      };
    }

    async function seedSession(existing?: {
      scopeId: string;
      lineId: string;
      profileId: string;
    }) {
      fault = undefined;
      const sid = randomUUID();
      const scopeId = existing?.scopeId ?? randomUUID();
      const callId = `call_${randomUUID()}`;
      const lineId = existing?.lineId ?? randomUUID();
      const profileId = existing?.profileId ?? randomUUID();
      const brandId = `brand_${scopeId}`;
      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [callId, JSON.stringify({ callId, callerPhone: "0912345678" })],
      );
      if (!existing) {
        await pool.query(
          `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,version,runtime_mapping)
         VALUES ($1,$2,'test',7,$3::jsonb)`,
          [scopeId, brandId, JSON.stringify(runtimeMapping)],
        );
        await pool.query(
          `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,'test-provider',$2,$3,'test')`,
          [lineId, callId, brandId],
        );
        await pool.query(
          "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
          [profileId],
        );
      }
      await pool.query(
        `INSERT INTO voice.session (
          voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
          line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
          control_owner,lease_epoch,confirmation_state,last_applied_control_sequence
         ) VALUES ($1,$2,'test-provider',$2,$3,$4,$5,1,'confirming','active','ai',1,'awaiting_answer',1)`,
        [sid, callId, scopeId, lineId, profileId],
      );
      return { sid, scopeId, lineId, profileId, callId, brandId };
    }

    async function seedBookingAccessGrant(
      session: { sid: string; scopeId: string },
      orderId: string,
    ) {
      // Resolve ownership against the real PostgreSQL order + resource_scope
      // boundary before issuing a formal `booking_access` grant; never uses
      // `accountVerified: true` or relaxes commit-time authorization.
      const resolved = await new VoiceBookingAuthorizationService(
        repository,
        orders,
      ).resolveAuthorizedHistoricalOrdersForVerifiedPhone({
        voiceSessionId: session.sid,
        resourceScopeId: session.scopeId,
        verifiedPhone: "0912345678",
        purpose: "booking_access",
      });
      const matched = resolved.entries.find(
        (entry) => entry.orderId === orderId,
      );
      if (!matched) {
        throw new Error(
          `Order ${orderId} is not authorized for 0912345678 in scope ${session.scopeId}`,
        );
      }
      const grant = await repository.createIdentityGrant({
        grantRef: `grant_r03_tx_${randomUUID()}`,
        voiceSessionId: session.sid,
        purpose: "booking_access",
        subjectRef: "phone:0912345678",
        actorRole: matched.actorRole,
        contactRef: null,
        maskedDestination: "0912-***-678",
        verifiedMethod: "otp",
        accountVerified: false,
        allowedResourceRefs: [orderId],
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      return grant.grantRef;
    }

    async function seedProposal(
      session: { sid: string; callId: string; scopeId: string },
      effect: "create_booking" | "change_booking" | "cancel_booking",
      payload: Record<string, unknown>,
      options?: {
        confirmationPurpose?: string;
        identityGrantRef?: string | null;
      },
    ) {
      const intentId = randomUUID();
      const taskRef = `task_${intentId}`;
      const operationRef = `op_${intentId}`;
      const proposalRef = `prop_${intentId}`;
      const proposalId = randomUUID();
      const confirmationId = randomUUID();
      const confirmationPurpose = options?.confirmationPurpose ?? effect;
      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      const scope = await repository.findResourceScopeById(session.scopeId);
      if (!scope) throw new Error("Missing transaction test resource scope");
      const proposalPayload =
        effect === "cancel_booking"
          ? payload
          : {
              ...payload,
              qualificationScope: {
                resourceScopeId: scope.scopeId,
                scopeVersion: scope.version,
              },
              scopeOwner: {
                brandId: scope.brandId,
                operatingUnitId: scope.operatingUnitId,
              },
            };
      const locationEvidenceRefs: string[] = [];
      if (effect === "create_booking") {
        // Confirmation re-reads these stops in proposal order on the locked session.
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
          intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect
         ) VALUES ($1,$2,1,'create_owned_order',$3,$4,$5)`,
        [intentId, session.sid, taskRef, operationRef, effect],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id,draft_version,slots,canonical_snapshot,snapshot_hash)
         VALUES ($1,1,'{}','{}'::jsonb,'hash-r03')`,
        [intentId],
      );
      await pool.query(
        `INSERT INTO voice.proposal (
          proposal_id,proposal_ref,voice_session_id,intent_id,task_ref,operation_ref,
          proposal_version,effect,payload,payload_hash,policy_version,
          authoritative_readback,readback_version,confirmation_purpose,status,expires_at,location_evidence_refs,identity_grant_ref
         ) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8::jsonb,$9,$10,
          'readback','v1',$11,'awaiting_confirmation',$12,$13::jsonb,$14)`,
        [
          proposalId,
          proposalRef,
          session.sid,
          intentId,
          taskRef,
          operationRef,
          effect,
          JSON.stringify(proposalPayload),
          computePayloadHash(proposalPayload),
          effect === "create_booking" ? `scope-v${scope.version}` : "policy-v1",
          confirmationPurpose,
          expiresAt,
          JSON.stringify(locationEvidenceRefs),
          options?.identityGrantRef ?? null,
        ],
      );
      await pool.query(
        `INSERT INTO voice.confirmation (
          confirmation_id,voice_session_id,intent_id,draft_version,action,confirmation_method,
          snapshot_hash,readback_playback_id,input_epoch,media_epoch,control_sequence,lease_epoch,
          evidence,state,expires_at,proposal_id,confirmation_purpose,source_utterance_refs
         ) VALUES ($1,$2,$3,1,'create_owned_order','speech_llm','hash-r03',$4,0,0,1,1,
          '{}'::jsonb,'readback_playing',$5,$6,$7,$8::jsonb)`,
        [
          confirmationId,
          session.sid,
          intentId,
          randomUUID(),
          expiresAt,
          proposalId,
          confirmationPurpose,
          JSON.stringify(["utt_1"]),
        ],
      );
      const callerEvidence = await captureR03CallerEvidence(
        session.sid,
        confirmationId,
        async (playback) => {
          const armed = await confirmation.markProposalReadbackCompleted({
            voiceSessionId: session.sid,
            confirmationId,
            ...playback,
          });
          expect(armed).toBe(true);
          return armed;
        },
      );
      const armedSession = await repository.findSessionById(session.sid);
      if (!armedSession)
        throw new Error("Missing armed transaction test session");
      return {
        intentId,
        taskRef,
        operationRef,
        proposalRef,
        confirmationId,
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
      proposal: Awaited<ReturnType<typeof seedProposal>>,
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
          executionRef,
          turnId: "turn_1",
          leaseEpoch: 1,
          ...proposal.callerEvidence,
          inputEpoch: proposal.armedSession.inputEpoch,
          lastProcessedInputSequence:
            proposal.armedSession.lastAppliedControlSequence,
          sessionVersion: proposal.armedSession.sessionVersion,
        } as never,
        authorizedOrderIds: [] as string[],
        verifiedCallScope: {
          lineBindingId: session.lineId,
          resourceScope: { brandId: session.brandId, runtimeMapping: {} },
        },
        signal: new AbortController().signal,
      };
    }

    async function finalizeCallRecording(session: {
      sid: string;
      callId: string;
    }) {
      const recordingId = `recording-${session.callId}`;
      await repository.withTransaction((tx) =>
        runner.enqueueWorkItem(tx, {
          voiceSessionId: session.sid,
          workType: "finalize_recording",
          dedupeKey: `finalize_recording:ai:${session.callId}`,
          payloadRef: JSON.stringify({ recordingId, legId: "test-caller-leg" }),
        }),
      );
      expect(
        await runner.runOnce({ supportedTypes: ["finalize_recording"] }),
      ).toMatchObject({
        workType: "finalize_recording",
        success: true,
      });
      return recordingId;
    }

    async function counts(intentId: string) {
      const result = await pool.query<{
        orders: number;
        links: number;
        receipts: number;
        audits: number;
      }>(
        `SELECT
          (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id=$1) AS orders,
          (SELECT count(*)::int FROM voice.call_resource_link WHERE intent_id=$1) AS links,
          (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id=$1) AS receipts,
          (SELECT count(*)::int FROM voice.booking_audit_intent a JOIN voice.command_receipt r USING(command_id) WHERE r.intent_id=$1) AS audits`,
        [intentId],
      );
      return result.rows[0]!;
    }

    it("(a) create_booking confirm commits under a tight lock_timeout instead of waiting on its own lock across connections", async () => {
      const session = await seedSession();
      const proposal = await seedProposal(
        session,
        "create_booking",
        createPayload(),
      );
      // Every pool connection uses the two-second lock timeout, including
      // the transaction under test and any second connection it opens.
      const res = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
        },
        makeCtx(session, "r03_a", proposal),
      );
      expect(res.outcome).toBe("ok");
      expect(res.data.effect).toBe("create_booking");
      const unrecorded = await service.getOrderForRead(
        String(res.data.booking_ref),
      );
      expect(unrecorded?.recordingId).toBeNull();
      expect(unrecorded?.complianceFlags).toContain("recording_pending");
      expect(unrecorded?.complianceFlags).not.toContain("recording_bound");
      const finalizedId = await finalizeCallRecording(session);
      const lateBound = await service.getOrderForRead(
        String(res.data.booking_ref),
      );
      expect(lateBound.recordingId).toBe(finalizedId);
      expect(lateBound.complianceFlags).toContain("recording_bound");
      expect(lateBound.complianceFlags).not.toContain("recording_pending");
      expect(lateBound.queueFamily).not.toBe("recording_gate_queue");
      const c = await counts(proposal.intentId);
      expect(c.orders).toBe(1);
      expect(c.links).toBe(1);
      expect(c.receipts).toBe(1);
      expect(c.audits).toBe(1);
    });

    it("(c) create_booking writes a succeeded receipt and enqueues request_dispatch/notify_booking_result/publish_booking_audit in the same commit", async () => {
      const session = await seedSession();
      const recordingId = await finalizeCallRecording(session);
      const proposal = await seedProposal(
        session,
        "create_booking",
        createPayload(),
      );
      const res = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
        },
        makeCtx(session, "r03_c", proposal),
      );
      expect(res.outcome).toBe("ok");
      const bookingRef = String(res.data.booking_ref);
      const recorded = await service.getOrderForRead(bookingRef);
      expect(recorded?.recordingId).toBe(recordingId);
      expect(recorded?.complianceFlags).toContain("recording_bound");
      expect(recorded?.complianceFlags).not.toContain("recording_pending");

      const receipt = await pool.query<{
        command_id: string;
        status: string;
        order_id: string;
      }>(
        "SELECT command_id, status, order_id FROM voice.command_receipt WHERE intent_id = $1",
        [proposal.intentId],
      );
      expect(receipt.rows).toHaveLength(1);
      expect(receipt.rows[0]!.status).toBe("succeeded");
      expect(receipt.rows[0]!.order_id).toBe(bookingRef);
      const commandId = receipt.rows[0]!.command_id;

      const workItems = await pool.query<{ work_type: string }>(
        "SELECT work_type FROM voice.work_item WHERE command_id = $1 ORDER BY work_type",
        [commandId],
      );
      expect(workItems.rows.map((r) => r.work_type).sort()).toEqual(
        [
          "notify_booking_result",
          "publish_booking_audit",
          "request_dispatch",
        ].sort(),
      );

      // A genuine zero-supply dispatch completes the work item and records
      // the attempted match. Any unrelated executor failure fails this case.
      const drained = await runner.runOnce({
        supportedTypes: ["request_dispatch"],
      });
      expect(drained, drained?.error).toMatchObject({
        workType: "request_dispatch",
        commandId,
        success: true,
        result: { status: "no_supply", orderId: bookingRef, candidateCount: 0 },
      });

      const dispatchJob = await pool.query(
        "SELECT count(*)::int AS n FROM ops.phase1_dispatch_jobs WHERE order_id = $1",
        [bookingRef],
      );
      expect(dispatchJob.rows[0]!.n).toBeGreaterThan(0);
    });

    it("(b) a fault after the call_resource_link insert rolls back the whole attempt -- no orphan order/link/receipt, confirmation stays awaiting_answer, and the retry commits exactly once", async () => {
      const beforeOrders = service.listOrders();
      const session = await seedSession();
      const proposal = await seedProposal(
        session,
        "create_booking",
        createPayload(),
      );
      fault = {
        matches: (sql) => sql.includes("INSERT INTO voice.call_resource_link"),
        after: true,
      };
      await expect(
        ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
          },
          makeCtx(session, "r03_b_fault", proposal),
        ),
      ).rejects.toThrow("injected response loss after write");
      fault = undefined;

      const afterFault = await counts(proposal.intentId);
      expect(afterFault.orders).toBe(0);
      expect(afterFault.links).toBe(0);
      expect(afterFault.receipts).toBe(0);
      expect(attemptedOrderId).toBeDefined();
      expect(service.listOrders()).toEqual(beforeOrders);
      expect(() => service.getOrder(attemptedOrderId!)).toThrow();

      const confirmationState = await pool.query<{ state: string }>(
        "SELECT state FROM voice.confirmation WHERE intent_id = $1",
        [proposal.intentId],
      );
      expect(confirmationState.rows[0]!.state).toBe("awaiting_answer");

      const retry = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
        },
        makeCtx(session, "r03_b_retry", proposal),
      );
      expect(retry.outcome).toBe("ok");
      const afterRetry = await counts(proposal.intentId);
      expect(afterRetry.orders).toBe(1);
      expect(afterRetry.links).toBe(1);
      expect(afterRetry.receipts).toBe(1);
      expect(
        service.getOrder(String(retry.data.booking_ref)).aggregateVersion,
      ).toBe(1);
      expect(
        service.listOrders().filter((order) => order.callId === session.callId),
      ).toHaveLength(1);
    });

    it("(b) a fault on the outer COMMIT rolls back the whole attempt the same way", async () => {
      const beforeOrders = service.listOrders();
      const session = await seedSession();
      const proposal = await seedProposal(
        session,
        "create_booking",
        createPayload(),
      );
      fault = {
        matches: (sql) => sql.trim() === "COMMIT",
        after: false,
      };
      await expect(
        ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
          },
          makeCtx(session, "r03_b_commit_fault", proposal),
        ),
      ).rejects.toThrow("injected connection loss before write");
      fault = undefined;

      const afterFault = await counts(proposal.intentId);
      expect(afterFault.orders).toBe(0);
      expect(afterFault.links).toBe(0);
      expect(afterFault.receipts).toBe(0);
      expect(attemptedOrderId).toBeDefined();
      expect(service.listOrders()).toEqual(beforeOrders);
      expect(() => service.getOrder(attemptedOrderId!)).toThrow();

      const retry = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
        },
        makeCtx(session, "r03_b_commit_retry", proposal),
      );
      expect(retry.outcome).toBe("ok");
      const afterRetry = await counts(proposal.intentId);
      expect(afterRetry.orders).toBe(1);
      expect(
        service.getOrder(String(retry.data.booking_ref)).aggregateVersion,
      ).toBe(1);
      expect(
        service.listOrders().filter((order) => order.callId === session.callId),
      ).toHaveLength(1);
    });

    it("consumes a stale change confirmation once without mutating the order or linking a receipt", async () => {
      const original = await seedSession();
      const create = await seedProposal(
        original,
        "create_booking",
        createPayload(),
      );
      const created = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: create.proposalRef, decision: "confirm" },
        },
        makeCtx(original, "r03_stale_setup", create),
      );
      expect(created.outcome).toBe("ok");
      const orderId = String(created.data.booking_ref);
      const before = await service.getOrderForRead(orderId);
      const session = await seedSession(original);
      const identityGrantRef = await seedBookingAccessGrant(session, orderId);
      const proposal = await seedProposal(
        session,
        "change_booking",
        {
          bookingRef: orderId,
          expectedAggregateVersion: 1,
          changes: { timing: { mode: "on_demand" } },
        },
        { identityGrantRef },
      );
      await pool.query(
        "UPDATE voice.resource_scope SET version = version + 1 WHERE scope_id=$1",
        [session.scopeId],
      );
      const respond = (ref: string) =>
        ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
          },
          makeCtx(session, ref, proposal),
        );
      const result = await respond("r03_stale_change");
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
        data: { receipt_status: "failed" },
        suggested_next_actions: ["prepare_booking_change"],
      });
      expect(await repository.findSessionById(session.sid)).toMatchObject({
        confirmationState: "consumed",
        activeConfirmationId: null,
      });
      expect(
        (await repository.findProposalByRef(proposal.proposalRef))?.status,
      ).toBe("consumed");
      expect((await repository.findIntentById(proposal.intentId))?.status).toBe(
        "failed",
      );
      expect(await respond("r03_stale_repeat")).toMatchObject({
        outcome: "rejected",
        data: { receipt_status: "failed", idempotent_replay: true },
      });
      expect(
        (await repository.listApplicationEvents(session.sid)).filter(
          (event) => event.eventType === "change_booking_failed",
        ),
      ).toHaveLength(1);
      expect(await counts(proposal.intentId)).toEqual({
        orders: 0,
        links: 0,
        receipts: 0,
        audits: 0,
      });
      expect(await service.getOrderForRead(orderId)).toEqual(before);
    });

    it("(d) a link fault after change_booking updates the order rolls back DB and synchronous projections to v1; retry publishes v2", async () => {
      const setupSession = await seedSession();
      const createProposal = await seedProposal(
        setupSession,
        "create_booking",
        createPayload(),
      );
      const created = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: createProposal.proposalRef,
            decision: "confirm",
          },
        },
        makeCtx(setupSession, "r03_change_rollback_setup", createProposal),
      );
      expect(created.outcome).toBe("ok");
      const orderId = String(created.data.booking_ref);
      const beforeOrder = service.getOrder(orderId);
      expect(beforeOrder.aggregateVersion).toBe(1);

      const changeSession = await seedSession(setupSession);
      const changeGrantRef = await seedBookingAccessGrant(
        changeSession,
        orderId,
      );
      const changeProposal = await seedProposal(
        changeSession,
        "change_booking",
        {
          bookingRef: orderId,
          expectedAggregateVersion: 1,
          changes: { passenger_instructions: "請在側門等候" },
        },
        { identityGrantRef: changeGrantRef },
      );
      fault = {
        matches: (sql) => sql.includes("INSERT INTO voice.call_resource_link"),
        after: true,
      };
      await expect(
        ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: changeProposal.proposalRef,
              decision: "confirm",
            },
          },
          makeCtx(changeSession, "r03_change_rollback_fault", changeProposal),
        ),
      ).rejects.toThrow("injected response loss after write");
      fault = undefined;

      const rolledBack = await pool.query<{
        aggregate_version: number;
        record: { notes: string | null };
      }>(
        "SELECT aggregate_version, record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(rolledBack.rows[0]!.aggregate_version).toBe(1);
      expect(rolledBack.rows[0]!.record.notes).toBe(beforeOrder.notes);
      expect(service.getOrder(orderId)).toEqual(beforeOrder);
      expect(
        service.listOrders().find((order) => order.orderId === orderId),
      ).toEqual(beforeOrder);
      expect((await counts(changeProposal.intentId)).links).toBe(0);
      const confirmationState = await pool.query<{ state: string }>(
        "SELECT state FROM voice.confirmation WHERE intent_id = $1",
        [changeProposal.intentId],
      );
      expect(confirmationState.rows[0]!.state).toBe("awaiting_answer");

      const retry = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: changeProposal.proposalRef,
            decision: "confirm",
          },
        },
        makeCtx(changeSession, "r03_change_rollback_retry", changeProposal),
      );
      expect(retry.outcome).toBe("ok");
      const committed = await pool.query<{
        aggregate_version: number;
        record: { notes: string | null };
      }>(
        "SELECT aggregate_version, record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(committed.rows[0]!.aggregate_version).toBe(2);
      expect(committed.rows[0]!.record.notes).toBe("請在側門等候");
      expect(service.getOrder(orderId)).toMatchObject({
        aggregateVersion: 2,
        notes: "請在側門等候",
      });
      expect(
        service.listOrders().filter((order) => order.orderId === orderId),
      ).toHaveLength(1);
      expect((await counts(changeProposal.intentId)).links).toBe(1);
    });

    it("(d)/(e) change_booking and cancel_booking commit their intent/link atomically with the mutation; a stale confirmed version is rejected instead of crashing", async () => {
      // Create a qualified order, then use subsequent calls in the same scope.
      const setupSession = await seedSession();
      const createProposal = await seedProposal(
        setupSession,
        "create_booking",
        createPayload(),
      );
      const created = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: createProposal.proposalRef,
            decision: "confirm",
          },
        },
        makeCtx(setupSession, "r03_change_setup", createProposal),
      );
      expect(created.outcome).toBe("ok");
      const orderId = String(created.data.booking_ref);
      expect((await service.getOrderForRead(orderId))?.aggregateVersion).toBe(
        1,
      );

      // change_booking: passenger_instructions is the simplest field to move
      // without touching location resolution.
      const changeSession = await seedSession(setupSession);
      const changeGrantRef = await seedBookingAccessGrant(
        changeSession,
        orderId,
      );
      const changeProposal = await seedProposal(
        changeSession,
        "change_booking",
        {
          bookingRef: orderId,
          expectedAggregateVersion: 1,
          changes: { passenger_instructions: "請在側門等候" },
        },
        { identityGrantRef: changeGrantRef },
      );
      const changeRes = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: changeProposal.proposalRef,
            decision: "confirm",
          },
        },
        makeCtx(changeSession, "r03_change", changeProposal),
      );
      expect(changeRes.outcome).toBe("ok");
      const changeCounts = await counts(changeProposal.intentId);
      expect(changeCounts.links).toBe(1);
      const afterChange = await pool.query<{ aggregate_version: number }>(
        "SELECT aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(afterChange.rows[0]!.aggregate_version).toBe(2);
      // The new call may adjust this booking, but its recording belongs to
      // that call alone. Finishing it cannot rebind the original booking.
      await finalizeCallRecording(changeSession);
      const afterOtherCall = await service.getOrderForRead(orderId);
      expect(afterOtherCall.recordingId).toBeNull();
      expect(afterOtherCall.complianceFlags).toContain("recording_pending");
      expect(afterOtherCall.aggregateVersion).toBe(2);

      // (e) cancel_booking with a stale expectedAggregateVersion: the
      // customer confirmed against v2, but a confirmation-tool client that
      // thinks the order is still at v1 must be rejected -- cleanly, not by
      // an uncaught ApiRequestError crashing the tool call (the gap this
      // task also closes).
      const staleCancelSession = await seedSession(setupSession);
      const staleCancelGrantRef = await seedBookingAccessGrant(
        staleCancelSession,
        orderId,
      );
      const staleCancelProposal = await seedProposal(
        staleCancelSession,
        "cancel_booking",
        {
          bookingRef: orderId,
          reason: "改期",
          expectedAggregateVersion: 1,
          feeKnown: false,
        },
        { identityGrantRef: staleCancelGrantRef },
      );
      const staleCancelRes = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: staleCancelProposal.proposalRef,
            decision: "confirm",
          },
        },
        makeCtx(staleCancelSession, "r03_cancel_stale", staleCancelProposal),
      );
      expect(staleCancelRes.outcome).toBe("rejected");
      expect(staleCancelRes.error_code).toBe("ORDER_VERSION_CHANGED");
      const unchangedOrder = await pool.query<{ status: string }>(
        "SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(unchangedOrder.rows[0]!.status).toBe("created");

      // Re-confirm against the current (v2) version succeeds and commits
      // the cancellation, intent bind, and call_resource_link atomically.
      const cancelSession = await seedSession(setupSession);
      const cancelGrantRef = await seedBookingAccessGrant(
        cancelSession,
        orderId,
      );
      const cancelProposal = await seedProposal(
        cancelSession,
        "cancel_booking",
        {
          bookingRef: orderId,
          reason: "改期",
          expectedAggregateVersion: 2,
          feeKnown: false,
        },
        { identityGrantRef: cancelGrantRef },
      );
      const cancelRes = await ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: cancelProposal.proposalRef,
            decision: "confirm",
          },
        },
        makeCtx(cancelSession, "r03_cancel", cancelProposal),
      );
      expect(cancelRes.outcome).toBe("ok");
      expect(cancelRes.data.status).toBe("cancelled");
      const cancelCounts = await counts(cancelProposal.intentId);
      expect(cancelCounts.links).toBe(1);
      const finalOrder = await pool.query<{ status: string }>(
        "SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1",
        [orderId],
      );
      expect(finalOrder.rows[0]!.status).toBe("cancelled");
    });

    // VOICE-CONFIRM-TERMINAL-STATE-V18-20261220: another connection commits
    // after confirmation has read the order and before it locks the row. Only
    // the check on the locked row can see it. Workflow writes may move the
    // status without raising the version, so both kinds of drift are covered.
    it.each(
      (["change_booking", "cancel_booking"] as const).flatMap((effect) =>
        [
          { status: "completed", version: 1, handoff: false },
          { status: "cancelled", version: 1, handoff: false },
          { status: "created", version: 2, handoff: false },
          { status: "enroute_pickup", version: 1, handoff: true },
        ].map((drift) => ({ effect, ...drift })),
      ),
    )(
      "(f) $effect leaves an order that became $status v$version after the read untouched",
      async ({ effect, status, version, handoff }) => {
        const setupSession = await seedSession();
        const createProposal = await seedProposal(
          setupSession,
          "create_booking",
          createPayload(),
        );
        const created = await ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: createProposal.proposalRef,
              decision: "confirm",
            },
          },
          makeCtx(setupSession, "r03_race_setup", createProposal),
        );
        expect(created.outcome).toBe("ok");
        const orderId = String(created.data.booking_ref);
        const projection = service.getOrder(orderId);

        const session = await seedSession(setupSession);
        const identityGrantRef = await seedBookingAccessGrant(session, orderId);
        const proposal = await seedProposal(
          session,
          effect,
          {
            bookingRef: orderId,
            expectedAggregateVersion: 1,
            ...(effect === "change_booking"
              ? { changes: { passenger_instructions: "請在側門等候" } }
              : { reason: "改期", feeKnown: false }),
          },
          { identityGrantRef },
        );

        const durableState = async () => {
          const result = await pool.query<Record<string, unknown>>(
            `SELECT
              (SELECT to_jsonb(o) FROM ops.phase1_owned_orders o WHERE order_id=$1) AS order_row,
              (SELECT count(*)::int FROM ops.phase1_dispatch_jobs WHERE order_id=$1) AS jobs,
              (SELECT count(*)::int FROM ops.phase1_dispatch_trace_logs WHERE order_id=$1) AS traces,
              (SELECT count(*)::int FROM voice.work_item) AS work_items`,
            [orderId],
          );
          return result.rows[0]!;
        };
        let afterPeer: Record<string, unknown> | undefined;
        const readOrder = service.getOrderForRead.bind(service);
        const read = vi
          .spyOn(service, "getOrderForRead")
          .mockImplementationOnce(async (id) => {
            const preview = await readOrder(id);
            await pool.query(
              `UPDATE ops.phase1_owned_orders
               SET status = $2::text,
                   record = record || jsonb_build_object('status', $2::text, 'aggregateVersion', $3::int)
               WHERE order_id = $1`,
              [id, status, version],
            );
            afterPeer = await durableState();
            return preview;
          });
        try {
          const result = await ports.executeToolCall(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
            },
            makeCtx(session, "r03_race", proposal),
          );
          expect(result).toMatchObject({
            outcome: "rejected",
            error_code: "ORDER_VERSION_CHANGED",
          });
          expect(result.suggested_next_actions).toEqual(
            handoff ? ["request_handoff"] : undefined,
          );
          expect(read).toHaveBeenCalledTimes(1);
        } finally {
          read.mockRestore();
        }

        expect(afterPeer).toMatchObject({
          order_row: { status, aggregate_version: version },
        });
        expect(await durableState()).toEqual(afterPeer);
        expect(await counts(proposal.intentId)).toEqual({
          orders: 0,
          links: 0,
          receipts: 0,
          audits: 0,
        });
        expect(service.getOrder(orderId)).toEqual(projection);
        const confirmationState = await pool.query<{ state: string }>(
          "SELECT state FROM voice.confirmation WHERE intent_id = $1",
          [proposal.intentId],
        );
        expect(confirmationState.rows[0]!.state).toBe("awaiting_answer");
      },
    );
  },
);
