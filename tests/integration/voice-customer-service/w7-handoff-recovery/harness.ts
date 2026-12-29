/**
 * VOICE-W7-HANDOFF-RECOVERY-PG-20261212: Isolated real-PostgreSQL harness for
 * verifying the 13 handoff & recovery cases (`VA-H01`, `VA-H02`, `VA-H04`,
 * `VA-H05`, `VA-H06`, `VA-H07`, `VA-H08`, `VA-H09`, `VA-H10`, `VA-H11`,
 * `VA-H12`, `VA-R06`, `VA-R09`) against canonical migrations (`V0009..V0147`,
 * including `V0136__callcenter_ai_assist.sql`) and real production
 * repositories/services.
 *
 * External boundaries explicitly stubbed here (per AI_COLLABORATION_GUIDE §0.7):
 *  - No live telephony PBX / Asterisk SIP / agent seat / PSTN audio media.
 *  - No live native voice LLM provider WebSocket (OpenAI / Gemini).
 *  - External SMS OTP provider boundary (`PassengerOtpService` request/verify)
 *    is an in-process deterministic challenge verifier so no real SMS is sent.
 *  - Geo service-area evaluation uses a deterministic serviceable result.
 *    The confirmation path uses the real draft service and an in-memory
 *    catalog of the two ordinary taxi products. Changes read the vehicle
 *    matrix from the isolated database at preparation and confirmation.
 *    The preaccepted command fixture uses deterministic catalog and area lookups.
 *  - Ephemeral synthetic AES-256-GCM snapshot encryption key and HMAC JWT
 *    signing secret are set in `beforeAll` and restored in `afterAll`.
 *
 * Never falls back to generic `DATABASE_URL`; callers must provide explicit
 * `UV_BOOKING_TEST_DATABASE_URL`. Never inserts raw SQL final receipts to fake
 * product outcomes. A command precondition may seed a confirmed draft,
 * checkpoint and journal entry. Acceptance and execution still go through
 * the production services. The seed is not evidence of a live readback.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Pool, PoolClient } from "pg";
import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityScope,
  VoiceDialogueSnapshotContent,
} from "@drts/contracts";
import type { DatabaseService } from "../../../../apps/api/src/common/db";
import { VoiceCapabilityService } from "../../../../apps/api/src/common/auth/voice-capability.service";
import { VoiceCapabilityGuard } from "../../../../apps/api/src/common/auth/voice-capability.guard";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditLogRepository } from "../../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterAssistRepository } from "../../../../apps/api/src/modules/callcenter-assist/callcenter-assist.repository";
import { CallcenterAssistService } from "../../../../apps/api/src/modules/callcenter-assist/callcenter-assist.service";
import { VoiceHandoffQueueRepository } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { OwnedAutonomousDispatchExecutorService } from "../../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import type { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityRepository } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingAuthorizationService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  VoiceBookingCommandService,
  type CommitVoiceBooking,
} from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingDraftService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceCommandRunnerService } from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import {
  VoiceConfirmationService,
  voiceSnapshotHash,
} from "../../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceRetentionService } from "../../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionRepository } from "../../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";

const require = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
);
const { Pool: PgPool } = require("pg") as typeof import("pg");
const { EventEmitter2 } = require("@nestjs/event-emitter") as {
  EventEmitter2: new () => ConstructorParameters<
    typeof OwnedMobilityTaskEventsService
  >[0];
};

const migration = (name: string) =>
  readFileSync(
    new URL(`../../../../infra/migrations/${name}`, import.meta.url),
    "utf8",
  );

export const W7_HANDOFF_RECOVERY_CASE_IDS = [
  "VA-H01",
  "VA-H02",
  "VA-H04",
  "VA-H05",
  "VA-H06",
  "VA-H07",
  "VA-H08",
  "VA-H09",
  "VA-H10",
  "VA-H11",
  "VA-H12",
  "VA-R06",
  "VA-R09",
] as const;

export type W7CaseId = (typeof W7_HANDOFF_RECOVERY_CASE_IDS)[number];

const ORDERED_VOICE_MIGRATIONS = [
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
  "V0136__callcenter_ai_assist.sql",
  "V0146__voice_pbx_admission_stop.sql",
  "V0147__voice_continuous_llm_multi_task.sql",
] as const;

export const W7_MIGRATION_MANIFEST = [
  "V0009__admin_reporting_audit_and_integrations.sql#admin.audit_logs",
  "V0139__audit_log_actor_ref.sql",
  "V0011__phase1_runtime_snapshots.sql",
  "V0056__multi_taxi_runtime_compliance_closure.sql#phase1_owned_orders+disclosure",
  ...ORDERED_VOICE_MIGRATIONS,
] as const;

export const DEFAULT_VOICE_CAPABILITY_SCOPES: readonly VoiceCapabilityScope[] =
  [
    "session_execute",
    "order_read_bound",
    "handoff_request",
    "knowledge_search",
    "address_resolve",
  ];

export const WORKLOAD_IDENTITY: NonNullable<
  Parameters<VoiceCapabilityService["issue"]>[0]
> = {
  authMode: "jwt_bearer",
  actorId: "voice-media-worker-w7-test",
  actorType: "system",
  principalId: "voice-media-worker-w7-test",
  realm: "system",
  tenantId: null,
  roleFamilies: [],
  roles: [],
  scopes: ["voice:capability:issue"],
  requestId: null,
};

export interface SeededSession {
  voiceSessionId: string;
  callId: string;
  providerAccountId: string;
  providerCallId: string;
  brandId: string;
  scopeId: string;
  lineBindingId: string;
  routeProfileId: string;
  callerPhone: string;
}

export interface AcceptedBookingHandle {
  intentId: string;
  confirmationId: string;
  checkpointId: string;
  playbackId: string;
  taskRef: string;
  operationRef: string;
  request: CommitVoiceBooking;
  commands: VoiceBookingCommandService;
  runner: VoiceCommandRunnerService;
  accept: () => ReturnType<VoiceBookingCommandService["accept"]>;
}

export interface DeterministicOtpStub {
  issuedCodes: Map<string, { target: string; code: string }>;
  providers: () => { providers: readonly ("phone" | "email")[] };
  request: (
    payload: { provider: string; purpose: string; target: string },
    actor: unknown,
    ip: string,
  ) => Promise<{ success: true; challenge: string }>;
  verify: (
    payload: {
      provider: string;
      target: string;
      code: string;
      challenge: string;
    },
    actor: unknown,
  ) => Promise<{ ok: true }>;
}

export interface W7PgHarness {
  readonly databaseName: string;
  readonly pool: Pool;
  readonly database: DatabaseService;
  readonly bookingRepo: VoiceBookingRepository;
  readonly sessionRepo: VoiceSessionRepository;
  readonly sessionService: VoiceSessionService;
  readonly handoffQueueRepo: VoiceHandoffQueueRepository;
  readonly handoffQueueService: VoiceHandoffQueueService;
  readonly auditRepo: AuditLogRepository;
  readonly auditService: AuditNotificationService;
  readonly assistRepo: CallcenterAssistRepository;
  readonly assistService: CallcenterAssistService;
  readonly contactService: VoiceContactService;
  readonly callbackService: VoiceCallbackService;
  readonly handoffService: VoiceHandoffService;
  readonly handoffToolPorts: VoiceHandoffToolPorts;
  readonly ordersRepo: OwnedMobilityRepository;
  readonly ownedMobility: OwnedMobilityService;
  readonly dispatchExecutor: OwnedAutonomousDispatchExecutorService;
  readonly confirmationService: VoiceConfirmationService;
  readonly authorizationService: VoiceBookingAuthorizationService;
  readonly capabilityService: VoiceCapabilityService;
  readonly capabilityGuard: VoiceCapabilityGuard;
  readonly otpStub: DeterministicOtpStub;
  readonly domainPorts: VoiceDomainToolPorts;
  seedSession: (options?: {
    brandId?: string;
    callerPhone?: string;
    dialogState?: string;
    conversationMode?: string;
    providerCallId?: string;
    withCarrierLeg?: boolean;
  }) => Promise<SeededSession>;
  prepareFormalBookingCommand: (
    session: SeededSession,
    options?: {
      taskRef?: string;
      operationRef?: string;
      timingMode?: "on_demand" | "scheduled";
      requestedAtIso?: string;
      passengerPhone?: string;
      /** A draft from before drafts named the owner of their scope. */
      withoutScopeOwner?: boolean;
    },
  ) => Promise<AcceptedBookingHandle>;
  seedHistoricalOrderForSamePhone: (input: {
    brandId: string;
    phone: string;
  }) => Promise<OwnedOrderRecord>;
  createGatewayForSession: (
    session: SeededSession,
    options?: {
      leaseEpoch?: number;
      scopes?: readonly VoiceCapabilityScope[];
    },
  ) => VoiceToolGatewayService;
  makeTrustedContext: (
    session: SeededSession,
    overrides?: Partial<TrustedExecutionContext>,
  ) => TrustedExecutionContext;
  makeDialogueSnapshot: (
    overrides?: Partial<VoiceDialogueSnapshotContent>,
  ) => VoiceDialogueSnapshotContent;
  close: () => Promise<void>;
}

export async function applyW7SchemaAndMigrations(
  targetPool: Pool,
): Promise<void> {
  await targetPool.query(`
    CREATE EXTENSION IF NOT EXISTS postgis;
    CREATE SCHEMA IF NOT EXISTS core;
    CREATE SCHEMA IF NOT EXISTS ops;
    CREATE SCHEMA IF NOT EXISTS crm;
    CREATE SCHEMA IF NOT EXISTS admin;
    CREATE TABLE IF NOT EXISTS core.tenants (tenant_id uuid PRIMARY KEY);
    CREATE OR REPLACE FUNCTION admin.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
  `);

  const auditLogsSchema = migration(
    "V0009__admin_reporting_audit_and_integrations.sql",
  );
  await targetPool.query(
    auditLogsSchema.slice(
      auditLogsSchema.indexOf("CREATE TABLE IF NOT EXISTS admin.audit_logs"),
      auditLogsSchema.indexOf(
        "CREATE TABLE IF NOT EXISTS admin.webhook_endpoints",
      ),
    ),
  );
  await targetPool.query(migration("V0139__audit_log_actor_ref.sql"));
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
      runtimeColumns.indexOf("CREATE TABLE IF NOT EXISTS billing."),
    ),
  );

  for (const name of ORDERED_VOICE_MIGRATIONS) {
    await targetPool.query(migration(name));
  }

  // V0146 seeds voice.admissionStopped = true globally; disable for this
  // isolated disposable synthetic test DB (matching dbqa-v0147 / uv-exec-024).
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

export async function seedW7Session(
  activePool: { query(sql: string, args: unknown[]): Promise<unknown> },
  options?: {
    brandId?: string;
    callerPhone?: string;
    dialogState?: string;
    conversationMode?: string;
    providerCallId?: string;
    withCarrierLeg?: boolean;
  },
): Promise<SeededSession> {
  const voiceSessionId = randomUUID();
  const callId = `call-w7-${randomUUID().slice(0, 12)}`;
  const providerAccountId = "prov-w7-01";
  const providerCallId = options?.providerCallId ?? callId;
  const brandId = options?.brandId ?? "brand-w7";
  const scopeId = randomUUID();
  const lineBindingId = randomUUID();
  const routeProfileId = randomUUID();
  const callerPhone = options?.callerPhone ?? "0900000111";
  const dialogState = options?.dialogState ?? "collecting";
  const conversationMode = options?.conversationMode ?? "active";

  // AuditLogRepository FKs tenant_id -> core.tenants(tenant_id).
  await activePool.query(
    "INSERT INTO core.tenants (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
    [scopeId],
  );
  // VoiceSessionRepository.findAssertedCallerPhone reads the CRM record.
  await activePool.query(
    `INSERT INTO crm.phase1_call_sessions (call_id, status, started_at, updated_at, record)
       VALUES ($1, 'active', now(), now(), $2::jsonb)`,
    [callId, JSON.stringify({ callId, callerPhone })],
  );
  // The same operator brand serves isolated operating units. V0086 permits
  // just one active resource scope per brand and operating unit.
  await activePool.query(
    `INSERT INTO voice.resource_scope (scope_id, brand_id, operating_unit_id, granted_by, runtime_mapping)
       VALUES ($1, $2, $4, 'w7-test', $3::jsonb)`,
    [
      scopeId,
      brandId,
      JSON.stringify({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      }),
      `w7-${scopeId}`,
    ],
  );
  await activePool.query(
    `INSERT INTO voice.line_binding (line_binding_id, provider_account_id, dnis, brand_id, operating_profile_id)
       VALUES ($1, $2, $3, $4, 'w7-test')`,
    [lineBindingId, providerAccountId, `dnis-${callId}`, brandId],
  );
  await activePool.query(
    `INSERT INTO voice.route_profile (profile_id, version, models, languages)
       VALUES ($1, 1, '{}', '["cmn-TW"]')`,
    [routeProfileId],
  );
  await activePool.query(
    `INSERT INTO voice.session (
         voice_session_id, call_id, provider_account_id, provider_call_id,
         resource_scope_id, line_binding_id, route_profile_id, route_profile_version,
         dialog_state, conversation_mode, media_state, control_owner,
         lease_epoch, confirmation_state, last_applied_control_sequence, input_epoch, last_resolved_input_epoch,
         recording_state
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7, 1,
         $8, $9, 'active', 'ai',
         1, 'absent', 1, 1, 1,
         'capturing'
       )`,
    [
      voiceSessionId,
      callId,
      providerAccountId,
      providerCallId,
      scopeId,
      lineBindingId,
      routeProfileId,
      dialogState,
      conversationMode,
    ],
  );

  if (options?.withCarrierLeg) {
    await activePool.query(
      `INSERT INTO voice.call_leg (
           leg_id, voice_session_id, provider_account_id, provider_leg_id, leg_role, started_at
         ) VALUES ($1, $2, $3, $4, 'inbound_carrier', now())`,
      [randomUUID(), voiceSessionId, providerAccountId, providerCallId],
    );
  }

  return {
    voiceSessionId,
    callId,
    providerAccountId,
    providerCallId,
    brandId,
    scopeId,
    lineBindingId,
    routeProfileId,
    callerPhone,
  };
}

function serviceableStops(): BookingQualification["serviceArea"]["stops"] {
  return (["pickup", "dropoff"] as const).map((kind) => ({
    kind,
    location:
      kind === "pickup"
        ? { lat: 25.0478, lng: 121.517 }
        : { lat: 25.0339, lng: 121.5645 },
    decision: "serviceable",
    serviceAreaCodes: ["TAIPEI_METRO"],
    geometryVersionRefs: ["geo-w7-v1"],
    policyCodes: ["policy-w7-v1"],
    reasonCodes: [],
    reasonMessages: [],
  }));
}

export function buildW7BookingSnapshot(
  session: SeededSession,
  options?: Parameters<W7PgHarness["prepareFormalBookingCommand"]>[1],
) {
  const timingMode = options?.timingMode ?? "on_demand";
  const isScheduled = timingMode === "scheduled";
  const serviceProductCode = isScheduled ? "taxi_reservation" : "taxi_realtime";
  const nowIso = new Date().toISOString();
  const requestedAtIso =
    options?.requestedAtIso ??
    (isScheduled
      ? new Date(Date.now() + 24 * 3_600_000).toISOString()
      : nowIso);
  const validUntil = new Date(Date.now() + 600_000).toISOString();
  const passengerPhone = options?.passengerPhone ?? session.callerPhone;

  const snapshot: {
    bookingRequirements: BookingRequirements;
    bookingQualification: BookingQualification;
    scopeOwner?: { brandId: string; operatingUnitId: string };
    pickupNotes: string;
  } = {
    bookingRequirements: {
      policyVersion: "voice-v1:1:policy-w7-v1:product-w7-v1",
      validationReference: randomUUID(),
      passengerCount: 1,
      luggageCount: 1,
      luggageSize: "standard" as const,
      requiredCapabilities: [] as const,
      bookerContact: { name: "測試乘客", phone: passengerPhone },
      passengerContact: { name: "測試乘客", phone: passengerPhone },
      driverContactRole: "passenger" as const,
    },
    bookingQualification: {
      resourceScopeId: session.scopeId,
      scopeVersion: 1,
      runtimeProfileCode: "ordinary_taxi" as const,
      serviceProductCode,
      requestedAt: requestedAtIso,
      timeZone: "Asia/Taipei" as const,
      timingMode,
      pickup: {
        rawText: "台北市中正區忠孝西路一段49號",
        entranceId: null,
        selectedCandidateId: "cand-pickup-w7",
        resolutionVersion: "geo-w7-v1",
        validUntil,
        address: {
          address: "台北市中正區忠孝西路一段49號",
          normalizedAddress: "台北市中正區忠孝西路一段49號",
          lat: 25.0478,
          lng: 121.517,
          coordinateSource: "provider_candidate" as const,
          geocodeConfidence: "exact",
          resolvedAt: nowIso,
        },
      },
      dropoff: {
        rawText: "台北市信義區市府路45號",
        entranceId: null,
        selectedCandidateId: "cand-dropoff-w7",
        resolutionVersion: "geo-w7-v1",
        validUntil,
        address: {
          address: "台北市信義區市府路45號",
          normalizedAddress: "台北市信義區市府路45號",
          lat: 25.0339,
          lng: 121.5645,
          coordinateSource: "provider_candidate" as const,
          geocodeConfidence: "exact",
          resolvedAt: nowIso,
        },
      },
      serviceArea: {
        decision: "serviceable" as const,
        serviceProductType: serviceProductCode,
        evaluatedAt: nowIso,
        stops: serviceableStops(),
        serviceAreaCodes: ["TAIPEI_METRO"],
        geometryVersionRefs: ["geo-w7-v1"],
        reasonCodes: [],
        reasonMessages: [],
      },
      validatedAt: nowIso,
      validUntil,
    },
    // As `seedW7Session` stores the scope.
    scopeOwner: {
      brandId: session.brandId,
      operatingUnitId: `w7-${session.scopeId}`,
    },
    pickupNotes: "W7 synthetic test",
  };

  if (options?.withoutScopeOwner) delete snapshot.scopeOwner;
  return snapshot;
}

// pg-pool can remove a client from its count before the connection closes.
// Track from connect, including clients discarded by a failed migration.
function trackPoolShutdown(pool: Pool): () => Promise<void> {
  const clientEnds: Promise<void>[] = [];
  pool.on("connect", (client) => {
    clientEnds.push(
      new Promise<void>((resolve) => client.once("end", resolve)),
    );
  });
  return async () => {
    await pool.end();
    await Promise.all(clientEnds);
  };
}

export async function createW7PgHarness(
  connectionString: string,
): Promise<W7PgHarness> {
  const databaseName = `voice_w7_ho_${randomUUID().replaceAll("-", "")}`;
  const targetUrl = new URL(connectionString);
  targetUrl.pathname = `/${databaseName}`;
  const admin = new PgPool({ connectionString });
  const pool = new PgPool({ connectionString: targetUrl.toString(), max: 12 });
  const closeAdmin = trackPoolShutdown(admin);
  const closeTarget = trackPoolShutdown(pool);
  let created = false;

  const savedEnv = {
    VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION:
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION,
    VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY:
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
    JWT_KEY_RING_JSON: process.env.JWT_KEY_RING_JSON,
    VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS:
      process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS,
  };

  async function close() {
    const errors: unknown[] = [];
    try {
      await closeTarget();
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    } catch (err) {
      errors.push(err);
    }
    try {
      await closeAdmin();
    } catch (err) {
      errors.push(err);
    } finally {
      restoreEnv(savedEnv);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "W7 database cleanup failed");
    }
  }

  try {
    process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "w7-test-k1";
    process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
      randomBytes(32).toString("base64");
    delete process.env.JWT_KEY_RING_JSON;
    process.env.JWT_SECRET = `w7-handoff-test-secret-${randomBytes(16).toString("hex")}`;
    process.env.VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS = JSON.stringify([
      {
        brandId: "brand-w7",
        operatorId: "agent-w7-01",
        endpointName: "PJSIP_agent_w7_01",
      },
      {
        brandId: "brand-w7",
        operatorId: "agent-w7-02",
        endpointName: "PJSIP_agent_w7_02",
      },
    ]);

    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    await applyW7SchemaAndMigrations(pool);
    return buildW7PgHarness(databaseName, pool, close);
  } catch (err) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [err, cleanupError],
        "W7 database setup and cleanup failed",
        { cause: err },
      );
    }
    throw err;
  }
}

function buildW7PgHarness(
  databaseName: string,
  activePool: Pool,
  close: W7PgHarness["close"],
): W7PgHarness {
  const database = {
    isEnabled: () => true,
    query: (sql: string, values?: unknown[]) => activePool.query(sql, values),
    connect: async (): Promise<PoolClient> => activePool.connect(),
  } as unknown as DatabaseService;

  const bookingRepo = new VoiceBookingRepository(database);
  const sessionRepo = new VoiceSessionRepository(database);
  const retentionService = new VoiceRetentionService();
  const sessionService = new VoiceSessionService(
    sessionRepo,
    undefined,
    undefined,
    retentionService,
  );
  const handoffQueueRepo = new VoiceHandoffQueueRepository(database);
  const handoffQueueService = new VoiceHandoffQueueService(handoffQueueRepo);
  const auditRepo = new AuditLogRepository(database);
  const auditService = new AuditNotificationService(auditRepo);
  const assistRepo = new CallcenterAssistRepository(database);
  const assistService = new CallcenterAssistService(
    assistRepo,
    undefined,
    handoffQueueService,
    bookingRepo,
  );
  const contactService = new VoiceContactService(sessionRepo);
  const callbackService = new VoiceCallbackService(
    sessionRepo,
    database,
    contactService,
  );
  const handoffService = new VoiceHandoffService(
    sessionRepo,
    sessionService,
    bookingRepo,
    handoffQueueService,
    auditService,
    assistService,
    callbackService,
    contactService,
  );
  const handoffToolPorts = new VoiceHandoffToolPorts(
    bookingRepo,
    handoffService,
  );

  const ordersRepo = new OwnedMobilityRepository(database);
  const emitter = new EventEmitter2();
  const taskEvents = new OwnedMobilityTaskEventsService(emitter, database);
  const opsEvents = new OpsDispatchEventsService(emitter, database);
  const ownedMobility = new OwnedMobilityService(
    { listVehicles: () => [] } as never,
    auditService,
    {
      registerRecordingAttachmentListener: () => undefined,
      registerRecordingStateChangeListener: () => undefined,
    } as never,
    taskEvents,
    opsEvents,
    ordersRepo,
    undefined,
    undefined,
    undefined,
    emitter,
  );
  const dispatchExecutor = new OwnedAutonomousDispatchExecutorService(
    ownedMobility,
    ordersRepo,
    taskEvents,
    opsEvents,
  );
  const confirmationService = new VoiceConfirmationService(
    bookingRepo,
    {} as never,
    {} as never,
  );
  const authorizationService = new VoiceBookingAuthorizationService(
    bookingRepo,
  );
  const capabilityService = new VoiceCapabilityService();
  const capabilityGuard = new VoiceCapabilityGuard(
    capabilityService,
    bookingRepo,
  );

  const issuedCodes = new Map<string, { target: string; code: string }>();
  const otpStub: DeterministicOtpStub = {
    issuedCodes,
    providers() {
      return { providers: ["phone"] };
    },
    async request(payload) {
      const challenge = randomBytes(32).toString("base64url");
      issuedCodes.set(challenge, { target: payload.target, code: "246810" });
      return { success: true, challenge };
    },
    async verify(payload) {
      const stored = issuedCodes.get(payload.challenge);
      if (
        !stored ||
        stored.target !== payload.target ||
        stored.code !== payload.code
      ) {
        throw new Error("Invalid OTP code");
      }
      issuedCodes.delete(payload.challenge);
      return { ok: true };
    },
  };

  const baseCommands = new VoiceBookingCommandService(
    bookingRepo,
    {} as never,
    {} as never,
    {} as never,
  );
  const products = new ServiceProductService(auditService);
  for (const serviceProductCode of [
    "taxi_realtime",
    "taxi_reservation",
  ] as const) {
    products.createServiceProduct({
      serviceProductType: serviceProductCode,
      displayName: serviceProductCode,
      timing:
        serviceProductCode === "taxi_realtime" ? "realtime" : "reservation",
      active: true,
      defaultBillingMode: "meter",
    });
    products.upsertRuntimeProfilePolicy({
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode,
      active: true,
      effectiveFrom: "2026-01-01T00:00:00.000Z",
    });
  }
  const vehicleMatrix = new VehicleEligibilityRepository(database);
  const vehicleEligibility = new VehicleEligibilityService(
    {} as never,
    auditService,
    vehicleMatrix,
    products,
  );
  const capabilities = vehicleEligibility.listMatrix();
  for (const { supportedProducts } of capabilities) {
    if (
      supportedProducts.includes("taxi_realtime") &&
      !supportedProducts.includes("taxi_reservation")
    ) {
      supportedProducts.push("taxi_reservation");
    }
  }
  const bookingAreas: Pick<ServiceAreaService, "evaluate"> = {
    evaluate: ({ serviceProductType }) => ({
      decision: "serviceable",
      serviceProductType,
      evaluatedAt: new Date().toISOString(),
      stops: serviceableStops(),
      serviceAreaCodes: ["TAIPEI_METRO"],
      geometryVersionRefs: ["geo-w7-v1"],
      reasonCodes: [],
      reasonMessages: [],
    }),
  };

  const domainPorts = new VoiceDomainToolPorts(
    handoffToolPorts,
    undefined,
    undefined,
    {
      sessions: sessionService,
      sessionRepository: sessionRepo,
      contacts: contactService,
      repository: bookingRepo,
      drafts: new VoiceBookingDraftService(
        bookingRepo,
        {} as never,
        bookingAreas as ServiceAreaService,
        products,
      ),
      confirmation: confirmationService,
      credential: "w7-test-cred",
      commands: baseCommands,
    },
    undefined,
    undefined,
    {
      ownedMobility,
      ownedMobilityRepository: ordersRepo,
      products,
      vehicleEligibility,
      vehicleMatrix,
      otp: otpStub as never,
      callbacks: callbackService,
      handoffService,
      paymentRefund: {
        evaluateVoiceRefundEligibility: async () => ({
          eligibility: "ineligible" as const,
          reason: "not_eligible_in_w7_probe",
          paymentStatus: "unpaid",
        }),
      } as never,
    },
  );

  // Seed once with the first session. Later sessions must see any capacity
  // changes made after playback, even when sessions overlap.
  let matrixSeed: Promise<void> | undefined;
  const seedSession: W7PgHarness["seedSession"] = async (options) => {
    matrixSeed ??= vehicleMatrix.replaceAll(capabilities);
    await matrixSeed;
    return seedW7Session(activePool, options);
  };

  async function prepareFormalBookingCommand(
    session: SeededSession,
    options?: {
      taskRef?: string;
      operationRef?: string;
      timingMode?: "on_demand" | "scheduled";
      requestedAtIso?: string;
      passengerPhone?: string;
      withoutScopeOwner?: boolean;
    },
  ): Promise<AcceptedBookingHandle> {
    const intentId = randomUUID();
    const confirmationId = randomUUID();
    const checkpointId = randomUUID();
    const playbackId = randomUUID();
    const eventId = randomUUID();
    const taskRef = options?.taskRef ?? `task_${intentId.slice(0, 12)}`;
    const operationRef = options?.operationRef ?? `op_${intentId.slice(0, 12)}`;
    const snapshot = buildW7BookingSnapshot(session, options);
    const validUntil = snapshot.bookingQualification.validUntil;
    const snapshotHash = voiceSnapshotHash(snapshot);

    // Ensure session has confirmation_state='accepted' for formal command accept
    const seqRes = await activePool.query<{ next_seq: number }>(
      `SELECT COALESCE(MAX(sequence), 0)::int + 1 AS next_seq
       FROM voice.session_event WHERE voice_session_id = $1`,
      [session.voiceSessionId],
    );
    const nextSeq = seqRes.rows[0]?.next_seq ?? 2;

    const armed = await activePool.query(
      `UPDATE voice.session
       SET confirmation_state = 'accepted', dialog_state = 'confirming',
           last_applied_control_sequence = GREATEST(last_applied_control_sequence, $2)
       WHERE voice_session_id = $1 AND commit_status = 'none' AND control_owner = 'ai'
         AND conversation_mode = 'active' AND dialog_state <> 'closed'`,
      [session.voiceSessionId, nextSeq],
    );
    if (armed.rowCount !== 1)
      throw new Error(
        "Command fixture requires a live, uncommitted AI session",
      );
    await activePool.query(
      `INSERT INTO voice.intent (
         intent_id, voice_session_id, current_draft_version, action,
         task_ref, operation_ref, effect, target_resource_type
       ) VALUES ($1, $2, 1, 'create_owned_order', $3, $4, 'create_booking', 'order')`,
      [intentId, session.voiceSessionId, taskRef, operationRef],
    );
    await activePool.query(
      `INSERT INTO voice.draft_revision (intent_id, draft_version, slots, canonical_snapshot, snapshot_hash)
       VALUES ($1, 1, '{}', $2::jsonb, $3)`,
      [intentId, JSON.stringify(snapshot), snapshotHash],
    );
    await activePool.query(
      `INSERT INTO voice.session_event (
         event_id, voice_session_id, source, provider_account_id, source_event_id,
         occurred_at, sequence, lease_epoch, event_type, payload
       ) VALUES ($1, $2, 'test', $3, $4, now(), $5, 1, 'dtmf', '{}')`,
      [
        eventId,
        session.voiceSessionId,
        session.providerAccountId,
        eventId,
        nextSeq,
      ],
    );
    await activePool.query(
      `INSERT INTO voice.recording_checkpoint (
         checkpoint_id, call_id, recording_id, manifest_version, manifest,
         manifest_hash, coverage, policy_version, verified_at
       ) VALUES ($1, $2, $2, 1, '{}', $3, $4::jsonb, 'policy-v1', now())`,
      [
        checkpointId,
        session.callId,
        createHash("sha256")
          .update(`${session.callId}:${intentId}`)
          .digest("hex"),
        JSON.stringify({ snapshotHash, readbackPlaybackId: playbackId }),
      ],
    );
    const currentSession = await sessionRepo.findSessionById(
      session.voiceSessionId,
    );
    const liveSessionVersion = currentSession?.sessionVersion ?? 1;
    const liveInputEpoch = currentSession?.inputEpoch ?? 1;
    const liveLeaseEpoch = currentSession?.leaseEpoch ?? 1;

    await activePool.query(
      `INSERT INTO voice.confirmation (
         confirmation_id, voice_session_id, intent_id, draft_version, action,
         confirmation_method, snapshot_hash, readback_playback_id,
         readback_completed_event_id, input_epoch, media_epoch, control_sequence,
         lease_epoch, recording_checkpoint_id, evidence, state, confirmed_at, expires_at
       ) VALUES (
         $1, $2, $3, 1, 'create_owned_order',
         'dtmf', $4, $5,
         $6, $7, 0, $8,
         $9, $10, '{}', 'accepted', now(), $11
       )`,
      [
        confirmationId,
        session.voiceSessionId,
        intentId,
        snapshotHash,
        playbackId,
        eventId,
        liveInputEpoch,
        nextSeq,
        liveLeaseEpoch,
        checkpointId,
        validUntil,
      ],
    );

    const authority = {
      actorId: WORKLOAD_IDENTITY.actorId,
      brandId: session.brandId,
      resourceScopeId: session.scopeId,
      providerAccountId: session.providerAccountId,
      leaseEpoch: liveLeaseEpoch,
    };
    const access = {
      authorizeRead: async () => authority,
      authorizeAccept: async () => authority,
      credentialForCommand: async () => "command-scoped-w7-cred",
    };
    const evidence = {
      requireCheckpoint: async () =>
        bookingRepo.findRecordingCheckpointById(checkpointId),
    };
    const products = {
      getRuntimeServiceProductByType: (code: string) => ({
        active: true,
        timing: code === "taxi_reservation" ? "scheduled" : "realtime",
        updatedAt: "product-w7-v1",
      }),
      assertRuntimeProfileServiceProductActive: () => ({
        updatedAt: "policy-w7-v1",
      }),
    };
    const areas = {
      evaluate: () => snapshot.bookingQualification.serviceArea,
    };
    const commands = new VoiceBookingCommandService(
      bookingRepo,
      evidence as never,
      products as never,
      areas as never,
      access as never,
    );
    const runner = new VoiceCommandRunnerService(
      commands,
      ordersRepo,
      dispatchExecutor,
    );
    const request: CommitVoiceBooking = {
      voiceSessionId: session.voiceSessionId,
      intentId,
      sessionVersion: liveSessionVersion,
      draftVersion: 1,
      confirmationId,
      snapshotHash,
      inputEpoch: liveInputEpoch,
      leaseEpoch: liveLeaseEpoch,
      controlCutoff: { mediaEpoch: 0, controlSequence: nextSeq },
    };

    return {
      intentId,
      confirmationId,
      checkpointId,
      playbackId,
      taskRef,
      operationRef,
      request,
      commands,
      runner,
      accept: () => commands.accept("w7-cred", request),
    };
  }

  async function seedHistoricalOrderForSamePhone(input: {
    brandId: string;
    phone: string;
  }): Promise<OwnedOrderRecord> {
    // Create a genuine prior-call order for the same phone number via the
    // formal VoiceBookingCommandService -> VoiceCommandRunnerService path so
    // no raw partial OwnedOrderRecord cast is ever needed.
    const priorSession = await seedSession({
      brandId: input.brandId,
      callerPhone: input.phone,
    });
    const cmd = await prepareFormalBookingCommand(priorSession, {
      passengerPhone: input.phone,
    });
    const accepted = await cmd.accept();
    const executed = await cmd.runner.execute(accepted.commandId);
    if (!executed.orderId) {
      throw new Error("Failed to commit synthetic prior-call historical order");
    }
    const order = await ownedMobility.getOrderForRead(executed.orderId);
    if (!order) {
      throw new Error("Historical order not found on readback");
    }
    return order;
  }

  function createGatewayForSession(
    session: SeededSession,
    options?: {
      leaseEpoch?: number;
      scopes?: readonly VoiceCapabilityScope[];
    },
  ): VoiceToolGatewayService {
    const issued = capabilityService.issue(WORKLOAD_IDENTITY, {
      voiceSessionId: session.voiceSessionId,
      resourceScopeId: session.scopeId,
      routeProfileVersion: 1,
      leaseEpoch: options?.leaseEpoch ?? 1,
      scopes: options?.scopes ?? DEFAULT_VOICE_CAPABILITY_SCOPES,
      ttlSeconds: 300,
    });
    return new VoiceToolGatewayService(
      capabilityGuard,
      bookingRepo,
      authorizationService,
      domainPorts,
      {
        headers: { authorization: `Bearer ${issued.token}` },
        deadline: Date.now() + 25_000,
        signal: new AbortController().signal,
      },
    );
  }

  function makeTrustedContext(
    session: SeededSession,
    overrides?: Partial<TrustedExecutionContext>,
  ): TrustedExecutionContext {
    return {
      voiceSessionId: session.voiceSessionId,
      resourceScopeId: session.scopeId,
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: `resp-${randomUUID().slice(0, 8)}`,
      providerCallId: session.providerCallId,
      executionRef: `exec-${randomUUID().slice(0, 12)}`,
      sourceUtteranceRefs: [`utt-${randomUUID().slice(0, 8)}`],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
      ...overrides,
    };
  }

  function makeDialogueSnapshot(
    overrides?: Partial<VoiceDialogueSnapshotContent>,
  ): VoiceDialogueSnapshotContent {
    const nowIso = new Date().toISOString();
    return {
      draftVersion: 1,
      confirmationId: null,
      slots: {
        pickup: {
          rawText: "台北車站忠孝西路一段49號",
          normalizedValue: "台北市中正區忠孝西路一段49號",
          candidate: "台北市中正區忠孝西路一段49號",
          sourceTurnIds: ["turn-1"],
          sourceSegmentIds: ["seg-1"],
          providerConfidence: 0.96,
          validationState: "validated",
          confirmedByCustomerAt: nowIso,
        },
        dropoff: {
          rawText: "台北101",
          normalizedValue: "台北市信義區市府路45號",
          candidate: "台北市信義區市府路45號",
          sourceTurnIds: ["turn-2"],
          sourceSegmentIds: ["seg-2"],
          providerConfidence: 0.95,
          validationState: "validated",
          confirmedByCustomerAt: nowIso,
        },
      },
      slotHistory: [],
      addressRepairs: { pickup: 0, dropoff: 0 },
      addressHistory: [],
      handoff: null,
      conversationMode: "active",
      tasks: [],
      ...overrides,
    };
  }

  return {
    databaseName,
    pool: activePool,
    database,
    bookingRepo,
    sessionRepo,
    sessionService,
    handoffQueueRepo,
    handoffQueueService,
    auditRepo,
    auditService,
    assistRepo,
    assistService,
    contactService,
    callbackService,
    handoffService,
    handoffToolPorts,
    ordersRepo,
    ownedMobility,
    dispatchExecutor,
    confirmationService,
    authorizationService,
    capabilityService,
    capabilityGuard,
    otpStub,
    domainPorts,
    seedSession,
    prepareFormalBookingCommand,
    seedHistoricalOrderForSamePhone,
    createGatewayForSession,
    makeTrustedContext,
    makeDialogueSnapshot,
    close,
  };
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}
