/**
 * VOICE-R03-HISTORY-ORDER-AUTH-20261210 (R03 F04) real PostgreSQL acceptance:
 *
 * Executes through formal `VoiceToolGatewayService.executeToolCall` ->
 * `VoiceBookingAuthorizationService` -> `VoiceDomainToolPorts` ->
 * `OwnedMobilityRepository.listHistoricalOrdersWithScopeByContactPhone` against
 * real PostgreSQL schemas (`V0011..V0147`).
 *
 * External boundaries stubbed:
 *  - `SmsPort` (captures generated OTP code instead of sending real SMS)
 *  - `OtpStore` (in-memory challenge persistence for real `PassengerOtpService`)
 *  - `PassengerAccountService` (`findOrCreateByIdentity`/`issueSession` stubbed
 *    for `purpose="login"`)
 *  - `OwnedMobilityService` vehicle/dispatch-event emitters
 *
 * Requires explicit `UV_BOOKING_TEST_DATABASE_URL` (hosted CI integration job);
 * never falls back to generic `DATABASE_URL`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  voiceAgentToolCallSchema,
  type BookingQualification,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityScope,
} from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { MockGeoProvider } from "../../../apps/api/src/modules/geo/mock-geo.provider";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import {
  OwnedMobilityRepository,
  normalizePhoneForOwnershipMatch,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { prepareVoiceOrder } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import type {
  OtpRecord,
  OtpStore,
} from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.port";
import { PassengerOtpService } from "../../../apps/api/src/modules/passenger-app/otp/passenger-otp.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import {
  CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
  VoiceBookingAuthorizationService,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";
import { prepareAssignedRebook } from "./w7-rebook/assigned-taxi";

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
  "V0136__callcenter_ai_assist.sql",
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

const DEFAULT_CAPABILITY_SCOPES: readonly VoiceCapabilityScope[] = [
  "address_resolve",
  "knowledge_search",
  "order_read_bound",
  "session_execute",
  "handoff_request",
];

const WORKLOAD_IDENTITY: BootstrapRequestIdentity = {
  authMode: "bootstrap_headers",
  actorType: "system",
  actorId: "voice-worker-r03-hist",
  principalId: "voice-worker-r03-hist",
  realm: "system",
  tenantId: null,
  roleFamilies: [],
  roles: [],
  scopes: ["voice:capability:issue"],
  requestId: "req_r03_hist",
};

function createMemoryOtpStore(): OtpStore & { clear: () => void } {
  const byChallenge = new Map<string, OtpRecord>();
  return {
    clear() {
      byChallenge.clear();
    },
    async transaction<T>(
      work: (
        tx: Parameters<OtpStore["transaction"]>[0] extends (
          tx: infer X,
        ) => unknown
          ? X
          : never,
      ) => Promise<T>,
    ) {
      return work({
        now: async () => new Date(),
        lockRequest: async () => undefined,
        rateState: async () => ({
          targetCount: 0,
          ipCount: 0,
          resendAfter: null,
        }),
        invalidateTarget: async (targetHash, nowIso) => {
          for (const rec of byChallenge.values()) {
            if (rec.targetHash === targetHash && !rec.invalidatedAt) {
              rec.invalidatedAt = nowIso;
            }
          }
        },
        insert: async (record) => {
          byChallenge.set(record.challengeHash, { ...record });
        },
        lockChallenge: async (hash) => byChallenge.get(hash) ?? null,
        save: async (record) => {
          byChallenge.set(record.challengeHash, { ...record });
        },
      });
    },
  };
}

describe.skipIf(!connectionString)(
  "VOICE-R03-HISTORY-ORDER-AUTH-20261210 real PostgreSQL acceptance",
  () => {
    const databaseName = `voice_r03_hist_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;
    const originalEnv = { ...process.env };

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: async () => pool.connect(),
    } as unknown as DatabaseService;

    const repository = new VoiceBookingRepository(database);
    const sessionRepository = new VoiceSessionRepository(database);
    const ownedRepository = new OwnedMobilityRepository(database);
    const authorization = new VoiceBookingAuthorizationService(
      repository,
      ownedRepository,
    );
    const emitter = new EventEmitter2();
    const audit = new AuditNotificationService(new AuditLogRepository());
    const owned = new OwnedMobilityService(
      { listVehicles: () => [], getEligibleCandidates: () => [] } as never,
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
    const products = new ServiceProductService(audit);
    products.createServiceProduct({
      serviceProductType: "taxi_realtime",
      displayName: "即時叫車",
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
    const drafts = new VoiceBookingDraftService(
      repository,
      new VoiceLocationService(new GeoService(new MockGeoProvider())),
      new ServiceAreaService(),
      products,
    );
    const confirmationService = new VoiceConfirmationService(
      repository,
      {} as never,
      drafts,
    );
    const handoffQueueService = new VoiceHandoffQueueService(
      new VoiceHandoffQueueRepository(database),
    );
    const handoffService = new VoiceHandoffService(
      sessionRepository,
      new VoiceSessionService(sessionRepository),
      repository,
      handoffQueueService,
    );
    const capabilityService = new VoiceCapabilityService();
    const capabilityGuard = new VoiceCapabilityGuard(
      capabilityService,
      repository,
    );

    const otpStore = createMemoryOtpStore();
    const sentOtpByPhone = new Map<string, string>();
    const otpService = new PassengerOtpService(
      otpStore,
      {
        findOrCreateByIdentity: async (_provider: string, target: string) => ({
          drtsPassengerId: `pax_${target}`,
        }),
        issueSession: async (drtsPassengerId: string) => ({
          accessToken: `tok_${drtsPassengerId}`,
          refreshToken: `ref_${drtsPassengerId}`,
        }),
      } as never,
      null,
      {
        availability: () => "available",
        sendOtp: async (to: string, code: string) => {
          sentOtpByPhone.set(normalizePhoneForOwnershipMatch(to), code);
          return { status: "sent" as const };
        },
      } as never,
      {
        pepper: "voice-r03-history-order-auth-otp-pepper-32chars",
        fromEmail: "",
        ipHourlyLimit: 100,
        trustedProxyHops: 0,
      },
    );

    // Mirrors VoiceBookingController wiring: omits `domain.ownedMobilityRepository`
    // so historical resolution uses `VoiceBookingRepository.withTransaction` +
    // `OwnedMobilityRepository.listHistoricalOrdersWithScopeByContactPhone`.
    const domainPorts = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repository, handoffService),
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository,
        contacts: {} as never,
        repository,
        drafts,
        confirmation: confirmationService,
        credential: "r03-history-order-auth",
      },
      undefined,
      undefined,
      {
        ownedMobility: owned,
        otp: otpService,
        handoffService,
      },
    );

    // Same wiring, but against the real PassengerOtpService with no SMS
    // provider configured at all (VOICE-AUTH-CHANNEL-PARITY-20261220 C10-1):
    // proves the currently-offline state is honored through the real
    // gateway, not just a mocked otp service.
    const otpServiceSmsUnconfigured = new PassengerOtpService(
      createMemoryOtpStore(),
      {
        findOrCreateByIdentity: async (_provider: string, target: string) => ({
          drtsPassengerId: `pax_${target}`,
        }),
        issueSession: async (drtsPassengerId: string) => ({
          accessToken: `tok_${drtsPassengerId}`,
          refreshToken: `ref_${drtsPassengerId}`,
        }),
      } as never,
      null,
      {
        availability: () => "not_configured",
        sendOtp: async () => {
          throw new Error("sendOtp must never be called when not_configured");
        },
      } as never,
      {
        pepper: "voice-r03-history-order-auth-otp-pepper-32chars",
        fromEmail: "",
        ipHourlyLimit: 100,
        trustedProxyHops: 0,
      },
    );
    const domainPortsSmsUnconfigured = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(repository, handoffService),
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository,
        contacts: {} as never,
        repository,
        drafts,
        confirmation: confirmationService,
        credential: "r03-history-order-auth",
      },
      undefined,
      undefined,
      {
        ownedMobility: owned,
        otp: otpServiceSmsUnconfigured,
        handoffService,
      },
    );

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
        randomBytes(32).toString("base64");
      process.env.JWT_SECRET =
        "voice-r03-history-order-auth-pg-jwt-secret-32chars";
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString() });
      await applyBaseSchemasAndMigrations(pool);
    });

    afterAll(async () => {
      process.env = { ...originalEnv };
      if (pool) await pool.end();
      if (created && admin) {
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
      if (admin) await admin.end();
    });

    beforeEach(() => {
      otpStore.clear();
      sentOtpByPhone.clear();
    });

    async function createScope(input: {
      brandId: string;
      operatingUnitId?: string | null;
      tenantId?: string | null;
    }) {
      const scopeId = randomUUID();
      await pool.query(
        `INSERT INTO voice.resource_scope (scope_id, brand_id, operating_unit_id, granted_by, version, runtime_mapping)
         VALUES ($1, $2, $3, 'test', 1, $4::jsonb)`,
        [
          scopeId,
          input.brandId,
          input.operatingUnitId ?? null,
          JSON.stringify({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
            ...(input.tenantId ? { tenantId: input.tenantId } : {}),
          }),
        ],
      );
      return scopeId;
    }

    async function createVoiceSession(input: {
      scopeId: string;
      brandId: string;
      callerPhone?: string;
    }) {
      const voiceSessionId = randomUUID();
      const callId = `call_${randomUUID()}`;
      const lineId = randomUUID();
      const profileId = randomUUID();

      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1, 'active', now(), now(), $2::jsonb)",
        [
          callId,
          JSON.stringify({
            callId,
            callerPhone: input.callerPhone ?? "0900000000",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.line_binding (line_binding_id, provider_account_id, dnis, brand_id, operating_profile_id)
         VALUES ($1, 'acct_test', $2, $3, 'test')`,
        [lineId, callId, input.brandId],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id, version, models, languages) VALUES ($1, 1, '{}', '[]')",
        [profileId],
      );
      await pool.query(
        `INSERT INTO voice.session (
          voice_session_id, call_id, provider_account_id, provider_call_id,
          resource_scope_id, line_binding_id, route_profile_id, route_profile_version,
          dialog_state, media_state, lease_epoch
         ) VALUES ($1, $2, 'acct_test', $2, $3, $4, $5, 1, 'collecting', 'active', 1)`,
        [voiceSessionId, callId, input.scopeId, lineId, profileId],
      );
      return { voiceSessionId, callId, scopeId: input.scopeId };
    }

    async function seedHistoricalOrder(input: {
      orderId?: string;
      scopeId: string;
      brandId?: string | null;
      tenantId?: string | null;
      passengerPhone: string;
      bookerPhone?: string;
      passengerFieldPhone?: string;
      requestedAt?: string;
      status?: OwnedOrderRecord["status"];
      createdAt?: string;
      updatedAt?: string;
      /** Leaves the brand to the scope row, as the command runner does. */
      usePrepareVoiceOrderShape?: boolean;
    }): Promise<OwnedOrderRecord> {
      const now = input.createdAt ?? new Date().toISOString();
      const updatedAt = input.updatedAt ?? now;
      const qualificationValidUntil = new Date(
        Date.now() + 10 * 60_000,
      ).toISOString();
      const commandId = input.orderId
        ? input.orderId.replace(/^voice-/, "")
        : randomUUID();
      const callId = `call_hist_${randomUUID()}`;
      const intentId = randomUUID();
      const passengerName = "測試乘客";
      const bookerPhone = input.bookerPhone ?? input.passengerPhone;
      const product = input.requestedAt ? "taxi_reservation" : "taxi_realtime";
      const qualification: BookingQualification = {
        resourceScopeId: input.scopeId,
        scopeVersion: 1,
        runtimeProfileCode: "ordinary_taxi" as const,
        serviceProductCode: product,
        requestedAt: input.requestedAt ?? now,
        timeZone: "Asia/Taipei" as const,
        timingMode: input.requestedAt ? "scheduled" : "on_demand",
        pickup: {
          rawText: "台北市信義區市府路1號",
          selectedCandidateId: "cand_p",
          entranceId: null,
          address: {
            address: "台北市信義區市府路1號",
            normalizedAddress: "台北市信義區市府路1號",
            lat: 25.0375,
            lng: 121.5637,
            geocodeConfidence: "exact" as const,
            resolvedAt: now,
            coordinateSource: "provider_candidate" as const,
          },
          resolutionVersion: "v1",
          validUntil: qualificationValidUntil,
        },
        dropoff: {
          rawText: "台北車站東三門",
          selectedCandidateId: "cand_d",
          entranceId: null,
          address: {
            address: "台北車站東三門",
            normalizedAddress: "台北車站東三門",
            lat: 25.0478,
            lng: 121.5191,
            geocodeConfidence: "exact" as const,
            resolvedAt: now,
            coordinateSource: "provider_candidate" as const,
          },
          resolutionVersion: "v1",
          validUntil: qualificationValidUntil,
        },
        serviceArea: {
          decision: "serviceable" as const,
          serviceProductType: product,
          evaluatedAt: now,
          stops: [
            {
              decision: "serviceable",
            } as BookingQualification["serviceArea"]["stops"][number],
          ],
          serviceAreaCodes: ["taipei-metro"],
          geometryVersionRefs: ["v1"],
          reasonCodes: [],
          reasonMessages: [],
        },
        validatedAt: now,
        validUntil: qualificationValidUntil,
      };
      const bookingRequirements = {
        passengerCount: 1,
        luggageCount: 0,
        luggageSize: "standard" as const,
        requiredCapabilities: [] as Array<"wheelchair" | "child_seat">,
        bookerContact: { name: "代訂聯絡人", phone: bookerPhone },
        passengerContact: {
          name: passengerName,
          phone: input.passengerPhone,
        },
        driverContactRole: "passenger" as const,
        policyVersion: "scope-v1",
        validationReference: "prop_seed",
      };

      const prepared = prepareVoiceOrder({
        commandId,
        callId,
        intentId,
        resourceScopeId: input.scopeId,
        confirmationId: randomUUID(),
        recordingId: `rec_${callId}`,
        checkpointId: `chk_${callId}`,
        actorId: "voice_agent",
        snapshotHash: `hash_${commandId}`,
        snapshot: {
          bookingQualification: qualification,
          bookingRequirements,
        },
      });

      const orderId = input.orderId ?? prepared.orderId;
      // Both ways of making a voice order store whom its scope belonged to.
      const { rows: owners } = await pool.query<{
        brandId: string;
        operatingUnitId: string | null;
      }>(
        `SELECT brand_id AS "brandId", operating_unit_id AS "operatingUnitId"
         FROM voice.resource_scope WHERE scope_id = $1`,
        [input.scopeId],
      );
      const record: OwnedOrderRecord & {
        brandId?: string | null;
        resourceScopeId?: string;
      } = {
        ...prepared,
        orderId,
        orderNo: `VOICE-${orderId}`,
        tenantId: input.tenantId ?? null,
        passenger: {
          name: passengerName,
          phone: input.passengerFieldPhone ?? input.passengerPhone,
        },
        status: input.status ?? "created",
        cancelledAt: input.status === "cancelled" ? updatedAt : null,
        createdAt: now,
        updatedAt,
        ...owners[0]!,
        ...(input.usePrepareVoiceOrderShape
          ? {}
          : input.brandId !== undefined
            ? { brandId: input.brandId }
            : {}),
      };
      if (input.usePrepareVoiceOrderShape && input.brandId === null) {
        delete (record as { brandId?: unknown }).brandId;
      }

      await ownedRepository.persistChanges({ orders: [record] });
      return record;
    }

    async function captureHistoryAnswer(
      voiceSessionId: string,
      confirmationId: string,
    ) {
      return captureR03CallerEvidence(
        voiceSessionId,
        confirmationId,
        async (playback) => {
          const armed = await confirmationService.markProposalReadbackCompleted(
            {
              voiceSessionId,
              confirmationId,
              ...playback,
            },
          );
          expect(armed).toBe(true);
          return armed;
        },
      );
    }

    async function runGatewayTool(
      session: { voiceSessionId: string; scopeId: string },
      name: VoiceAgentToolCall["name"],
      args: Record<string, unknown>,
      execRef: string,
      answer?: Awaited<ReturnType<typeof captureR03CallerEvidence>>,
      domainPortsOverride: VoiceDomainToolPorts = domainPorts,
    ) {
      const issued = capabilityService.issue(WORKLOAD_IDENTITY, {
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: session.scopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: DEFAULT_CAPABILITY_SCOPES,
        ttlSeconds: 300,
      });
      const gateway = new VoiceToolGatewayService(
        capabilityGuard,
        repository,
        authorization,
        domainPortsOverride,
        {
          headers: { authorization: `Bearer ${issued.token}` },
          deadline: Date.now() + 20_000,
          signal: new AbortController().signal,
        },
      );
      if (
        name === "respond_to_confirmation" &&
        !answer?.confirmationUtterance
      ) {
        throw new Error("Missing post-readback caller answer");
      }
      // Presentation and arming advance the session version. Read the current
      // input epoch even when the caller is replaying an accepted operation.
      const current = await repository.findSessionById(session.voiceSessionId);
      if (!current) throw new Error("Missing history test session");
      const trustedContext: TrustedExecutionContext = {
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: session.scopeId,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: current.sessionVersion,
        providerConnectionGeneration:
          answer?.confirmationUtterance?.playbackGeneration ?? 1,
        executionRef: execRef,
        ...(answer ?? {
          providerResponseId: `resp_${execRef}`,
          providerCallId: `call_${execRef}`,
          sourceUtteranceRefs: [`utt_${execRef}`],
        }),
        inputEpoch: current.inputEpoch,
        lastProcessedInputSequence: current.lastAppliedControlSequence,
      };
      return gateway.executeToolCall({
        toolCall: voiceAgentToolCallSchema.parse({ name, args }),
        trustedContext,
      });
    }

    async function seedSameCallBoundOrder(input: {
      session: { voiceSessionId: string; callId: string; scopeId: string };
      brandId: string;
      orderId: string;
      passengerPhone: string;
    }): Promise<OwnedOrderRecord> {
      const order = await seedHistoricalOrder({
        orderId: input.orderId,
        scopeId: input.session.scopeId,
        brandId: input.brandId,
        passengerPhone: input.passengerPhone,
      });
      const intentId = randomUUID();
      await pool.query(
        `INSERT INTO voice.intent (
          intent_id, voice_session_id, action, current_draft_version,
          bound_order_id, status, task_ref, operation_ref, effect,
          target_resource_type, target_resource_ref
        ) VALUES ($1, $2, 'create_owned_order', 1, $3, 'committed', $4, $5, 'create_booking', 'order', $3)`,
        [
          intentId,
          input.session.voiceSessionId,
          order.orderId,
          `task_${intentId.slice(0, 8)}`,
          `op_${intentId.slice(0, 8)}`,
        ],
      );
      await pool.query(
        `INSERT INTO voice.command_receipt (
          intent_id, brand_id, call_id, action, payload_hash, status, order_id
        ) VALUES ($1, $2, $3, 'create_owned_order', $4, 'succeeded', $5)`,
        [
          intentId,
          input.brandId,
          input.session.callId,
          `hash_${intentId.slice(0, 8)}`,
          order.orderId,
        ],
      );
      await pool.query(
        `INSERT INTO voice.call_resource_link (
          voice_session_id, call_id, intent_id, resource_type, resource_ref, ownership_source
        ) VALUES ($1, $2, $3, 'order', $4, 'receipt_bound')`,
        [
          input.session.voiceSessionId,
          input.session.callId,
          intentId,
          order.orderId,
        ],
      );
      return order;
    }

    async function identityChallengeIssuedRows(voiceSessionId: string) {
      const res = await pool.query<{ method: string | null }>(
        `SELECT public_projection->>'method' AS method
         FROM voice.application_event
         WHERE voice_session_id = $1 AND event_type = 'identity_verification_challenge_issued'
         ORDER BY event_sequence ASC`,
        [voiceSessionId],
      );
      return res.rows;
    }

    async function identityGrantCount(voiceSessionId: string) {
      const res = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM voice.identity_grant WHERE voice_session_id = $1",
        [voiceSessionId],
      );
      return Number(res.rows[0]?.count ?? "0");
    }

    async function completeOtpViaGateway(
      session: { voiceSessionId: string; scopeId: string },
      phone: string,
      purpose:
        | "booking_access"
        | "case_access"
        | "refund_access"
        | "callback_contact" = "booking_access",
      tag = randomUUID().slice(0, 6),
    ) {
      const begin = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose,
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        `begin_${tag}`,
      );
      expect(begin.outcome).toBe("ok");
      const code = sentOtpByPhone.get(normalizePhoneForOwnershipMatch(phone));
      expect(code).toMatch(/^\d{6}$/);

      const complete = await runGatewayTool(
        session,
        "complete_identity_verification",
        {
          challenge_ref: String(begin.data.challenge_ref),
          code: code!,
        },
        `complete_${tag}`,
      );
      expect(complete.outcome).toBe("ok");
      return complete;
    }

    it("VOICE-AUTH-CHANNEL-PARITY-20261220 rejects verification methods with no connected delivery channel against the real PassengerOtpService instead of silently sending SMS", async () => {
      const brandId = `chan_${randomUUID().slice(0, 8)}`;
      const scopeId = await createScope({ brandId });
      const session = await createVoiceSession({ scopeId, brandId });
      const phone = "0912000777";

      for (const method of [
        "voice_otp",
        "callback_otp",
        "agent_assisted",
      ] as const) {
        const begin = await runGatewayTool(
          session,
          "begin_identity_verification",
          {
            purpose: "booking_access",
            method,
            target: { kind: "claimed_contact", phone },
          },
          `begin_gating_${method}`,
        );
        expect(begin.outcome).toBe("unavailable");
        expect(begin.error_code).toBe("CAPABILITY_UNAVAILABLE");
        expect(begin.data.available_methods).toEqual(["sms_otp"]);
        // No SMS must have been dispatched for these unsupported methods.
        expect(sentOtpByPhone.has(normalizePhoneForOwnershipMatch(phone))).toBe(
          false,
        );
      }
      // No challenge was ever issued or persisted, and no grant exists, for
      // any of the three rejected methods above.
      expect(await identityChallengeIssuedRows(session.voiceSessionId)).toEqual(
        [],
      );
      expect(await identityGrantCount(session.voiceSessionId)).toBe(0);

      // sms_otp remains genuinely available and still succeeds via the real
      // PassengerOtpService/SmsPort wiring.
      const complete = await completeOtpViaGateway(session, phone);
      expect(complete.data.purpose).toBe("booking_access");

      // Exactly one challenge was ever issued (for the successful sms_otp
      // attempt), and its recorded method matches the grant it produced.
      const issuedRows = await identityChallengeIssuedRows(
        session.voiceSessionId,
      );
      expect(issuedRows).toEqual([{ method: "sms_otp" }]);
      const grantRow = await pool.query<{ verified_method: string }>(
        "SELECT verified_method FROM voice.identity_grant WHERE grant_ref = $1",
        [String(complete.data.grant_ref)],
      );
      expect(grantRow.rows[0]?.verified_method).toBe(issuedRows[0]?.method);
    });

    it("VOICE-AUTH-CHANNEL-PARITY-20261220 rejects a landline/non-mobile destination for sms_otp honestly against the real PassengerOtpService, with zero persisted writes, and records the actual delivery channel on a subsequent success", async () => {
      const brandId = `chan_landline_${randomUUID().slice(0, 8)}`;
      const scopeId = await createScope({ brandId });
      const session = await createVoiceSession({ scopeId, brandId });
      const landlinePhone = "0223456789";

      const begin = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: landlinePhone },
        },
        "begin_landline",
      );
      expect(begin.outcome).toBe("unavailable");
      expect(begin.error_code).toBe("CAPABILITY_UNAVAILABLE");
      // SMS itself is connected; only this specific landline destination
      // cannot receive it, so the model may retry with another number.
      expect(begin.data.available_methods).toEqual(["sms_otp"]);
      expect(begin.suggested_next_actions).toEqual([
        "begin_identity_verification",
        "request_handoff",
      ]);
      // No SMS dispatched, and no challenge/grant row persisted for the
      // rejected destination.
      expect(
        sentOtpByPhone.has(normalizePhoneForOwnershipMatch(landlinePhone)),
      ).toBe(false);
      expect(await identityGrantCount(session.voiceSessionId)).toBe(0);
      expect(await identityChallengeIssuedRows(session.voiceSessionId)).toEqual(
        [],
      );

      // The same landline in its +886 international format must be rejected
      // identically, against the real PassengerOtpService's canonicalOtpTarget
      // normalization, instead of being accepted and failing later at the SMS
      // adapter with no persisted-write guarantee.
      const landlinePhoneIntl = "+886223456789";
      const beginIntl = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: landlinePhoneIntl },
        },
        "begin_landline_intl",
      );
      expect(beginIntl.outcome).toBe("unavailable");
      expect(beginIntl.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(beginIntl.data.available_methods).toEqual(["sms_otp"]);
      expect(beginIntl.suggested_next_actions).toEqual([
        "begin_identity_verification",
        "request_handoff",
      ]);
      expect(
        sentOtpByPhone.has(normalizePhoneForOwnershipMatch(landlinePhoneIntl)),
      ).toBe(false);
      expect(await identityGrantCount(session.voiceSessionId)).toBe(0);
      expect(await identityChallengeIssuedRows(session.voiceSessionId)).toEqual(
        [],
      );

      // A genuinely SMS-capable mobile number on the same session still
      // succeeds, and the persisted grant records the actual channel used.
      const mobilePhone = "0912000888";
      const complete = await completeOtpViaGateway(
        session,
        mobilePhone,
        "booking_access",
        "landline_fallback",
      );
      const grantRow = await pool.query<{ verified_method: string }>(
        "SELECT verified_method FROM voice.identity_grant WHERE grant_ref = $1",
        [String(complete.data.grant_ref)],
      );
      expect(grantRow.rows[0]?.verified_method).toBe("sms_otp");
      const issuedRows = await identityChallengeIssuedRows(
        session.voiceSessionId,
      );
      expect(issuedRows).toEqual([{ method: "sms_otp" }]);
      expect(grantRow.rows[0]?.verified_method).toBe(issuedRows[0]?.method);
    });

    it("VOICE-AUTH-CHANNEL-PARITY-20261220 rejects begin_identity_verification through the real gateway when no SMS provider is configured at all, suggesting a handoff instead of a dead-end retry", async () => {
      const brandId = `chan_offline_${randomUUID().slice(0, 8)}`;
      const scopeId = await createScope({ brandId });
      const session = await createVoiceSession({ scopeId, brandId });
      const phone = "0912000444";

      const begin = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "begin_offline",
        undefined,
        domainPortsSmsUnconfigured,
      );
      expect(begin.outcome).toBe("unavailable");
      expect(begin.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(begin.data.available_methods).toEqual([]);
      expect(begin.suggested_next_actions).toEqual(["request_handoff"]);
      expect(sentOtpByPhone.has(normalizePhoneForOwnershipMatch(phone))).toBe(
        false,
      );
      expect(await identityGrantCount(session.voiceSessionId)).toBe(0);
      expect(await identityChallengeIssuedRows(session.voiceSessionId)).toEqual(
        [],
      );

      // The same session's list_bookings also follows the offline state
      // instead of suggesting a tool call that is guaranteed to fail.
      const list = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "list_offline",
        undefined,
        domainPortsSmsUnconfigured,
      );
      expect(list.outcome).toBe("needs_identity");
      expect(list.data.available_methods).toEqual([]);
      expect(list.suggested_next_actions).toEqual(["request_handoff"]);
    });

    it("C09 filters OTP-authorized trips by Taipei pickup day, status and hint with stable time ties", async () => {
      const brandId = `query_${randomUUID().slice(0, 8)}`;
      const scopeId = await createScope({ brandId });
      const session = await createVoiceSession({ scopeId, brandId });
      const now = Date.now();
      // Tomorrow starts at 16:00 UTC on today's Taipei calendar date.
      const start = new Date(now + 8 * 3_600_000).setUTCHours(16, 0, 0, 0);
      const tomorrow = new Date(start + 8 * 3_600_000)
        .toISOString()
        .slice(0, 10);
      const common = {
        scopeId,
        brandId,
        passengerPhone: "0912345678",
        createdAt: new Date(now - 86_400_000).toISOString(),
      };
      const completed = await seedHistoricalOrder({
        ...common,
        status: "completed",
      });
      const midnight = new Date(start).toISOString();
      const second = await seedHistoricalOrder({
        ...common,
        orderId: `b_${brandId}`,
        requestedAt: midnight,
        status: "cancelled",
      });
      const first = await seedHistoricalOrder({
        ...common,
        orderId: `a_${brandId}`,
        requestedAt: midnight,
      });
      const late = await seedHistoricalOrder({
        ...common,
        requestedAt: new Date(start + 86_400_000 - 1).toISOString(),
      });
      const after = await seedHistoricalOrder({
        ...common,
        requestedAt: new Date(start + 86_400_000).toISOString(),
      });
      const foreign = await seedHistoricalOrder({
        ...common,
        passengerPhone: "0900111222",
        requestedAt: midnight,
        status: "cancelled",
      });

      const list = (args: Record<string, unknown>) =>
        runGatewayTool(session, "list_bookings", args, randomUUID());
      expect((await list({ hint: foreign.orderId })).outcome).toBe(
        "needs_identity",
      );
      await completeOtpViaGateway(session, "+886912345678");
      expect((await list({})).data.bookings).toMatchObject([
        { booking_ref: after.orderId },
        { booking_ref: late.orderId },
        { booking_ref: first.orderId },
        { booking_ref: second.orderId },
        { booking_ref: completed.orderId },
      ]);
      const range = { from: tomorrow, to: tomorrow };
      const expected = [
        { booking_ref: late.orderId },
        { booking_ref: first.orderId, requested_at: midnight },
        { booking_ref: second.orderId, status: "cancelled" },
      ];
      expect((await list(range)).data.bookings).toMatchObject(expected);
      const halfMs = `${tomorrow}T00:00:00.0005+08:00`;
      expect(
        (await list({ from: midnight, to: halfMs })).data.bookings,
      ).toMatchObject([
        { booking_ref: first.orderId },
        { booking_ref: second.orderId },
      ]);
      expect(
        (await list({ from: halfMs, to: tomorrow })).data.bookings,
      ).toMatchObject([{ booking_ref: late.orderId }]);
      expect(
        (
          await list({
            from: `${tomorrow}T00:00+08:00`,
            to: new Date(start + 86_400_000).toISOString(),
          })
        ).data.bookings,
      ).toMatchObject(expected);
      expect((await list({ status: "completed" })).data.bookings).toMatchObject(
        [{ booking_ref: completed.orderId }],
      );
      expect(await list({ ...range, status: "completed" })).toMatchObject({
        outcome: "ok",
        data: { bookings: [] },
      });
      expect(await list({ from: "2026-02-30" })).toMatchObject({
        outcome: "needs_input",
        data: { bookings: [] },
      });
      const denied = await list({ hint: foreign.orderId });
      expect(denied).toMatchObject({
        outcome: "needs_input",
        data: { bookings: [] },
      });
      expect(JSON.stringify(denied)).not.toContain(foreign.orderId);

      // Pin only the relative-day queries in case the test straddles midnight.
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const hint = "明天那一趟";
        expect(await list({ hint })).toMatchObject({
          outcome: "needs_input",
          data: { bookings: [] },
        });
        expect(await list({ hint, status: "cancelled" })).toMatchObject({
          outcome: "ok",
          data: {
            bookings: [{ booking_ref: second.orderId, status: "cancelled" }],
          },
        });
      } finally {
        clock.mockRestore();
      }
    });

    it("authorizes historical orders after booking_access OTP on a new session (list_bookings, get_booking, prepare_booking_cancellation) across local/E.164/prepareVoiceOrder shapes", async () => {
      const brandA = `brand_a_${randomUUID().slice(0, 8)}`;
      const scopeA = await createScope({ brandId: brandA });

      const ordExplicitBrand = await seedHistoricalOrder({
        orderId: `ord_a_explicit_${randomUUID().slice(0, 8)}`,
        scopeId: scopeA,
        brandId: brandA,
        passengerPhone: "0912345678",
      });
      const ordPreparedJoin = await seedHistoricalOrder({
        orderId: `ord_a_prepared_${randomUUID().slice(0, 8)}`,
        scopeId: scopeA,
        passengerPhone: "0912-345-678",
        passengerFieldPhone: "0912-345-678",
        usePrepareVoiceOrderShape: true,
      });

      const session = await createVoiceSession({
        scopeId: scopeA,
        brandId: brandA,
        callerPhone: "0900111222",
      });

      const beforeList = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "before_list",
      );
      expect(beforeList.outcome).toBe("needs_identity");
      expect(beforeList.error_code).toBe("IDENTITY_REQUIRED");

      await completeOtpViaGateway(
        session,
        "+886912345678",
        "booking_access",
        "pos_flow",
      );

      const grantRows = await pool.query<{
        purpose: string;
        account_verified: boolean;
        allowed_resource_refs: string[];
      }>(
        `SELECT purpose, account_verified, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(grantRows.rows).toHaveLength(1);
      expect(grantRows.rows[0]?.purpose).toBe("booking_access");
      expect(grantRows.rows[0]?.account_verified).toBe(true);
      expect(grantRows.rows[0]?.allowed_resource_refs).toEqual(
        expect.arrayContaining([
          ordExplicitBrand.orderId,
          ordPreparedJoin.orderId,
        ]),
      );

      const afterList = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "after_list",
      );
      expect(afterList.outcome).toBe("ok");
      const listedRefs = (
        afterList.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(listedRefs).toEqual(
        expect.arrayContaining([
          ordExplicitBrand.orderId,
          ordPreparedJoin.orderId,
        ]),
      );

      const getRes = await runGatewayTool(
        session,
        "get_booking",
        { booking_ref: ordExplicitBrand.orderId },
        "get_hist",
      );
      expect(getRes.outcome).toBe("ok");
      expect(getRes.data.booking_ref).toBe(ordExplicitBrand.orderId);

      const cancelPrep = await runGatewayTool(
        session,
        "prepare_booking_cancellation",
        { booking_ref: ordExplicitBrand.orderId, reason: "行程取消" },
        "cancel_prep",
      );
      expect(cancelPrep.outcome).toBe("ok");
      expect(cancelPrep.data.proposal_ref).toBeTruthy();

      const proposalRows = await pool.query<{
        effect: string;
        resource_refs: string[];
      }>(
        `SELECT effect, resource_refs FROM voice.proposal
         WHERE voice_session_id = $1 AND proposal_ref = $2`,
        [session.voiceSessionId, cancelPrep.data.proposal_ref],
      );
      expect(proposalRows.rows[0]?.effect).toBe("cancel_booking");
      expect(proposalRows.rows[0]?.resource_refs).toEqual([
        ordExplicitBrand.orderId,
      ]);
    });

    it("enforces booker vs passenger ownership and per-role grants in PostgreSQL", async () => {
      const brand = `brand_own_${randomUUID().slice(0, 8)}`;
      const scope = await createScope({ brandId: brand });
      const bookerPhone = "0922000111";
      const passengerPhone = "0922000222";
      const bookerOnlyPhone = "0922000333";

      const bookerOwn = await seedHistoricalOrder({
        orderId: `ord_booker_own_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: bookerPhone,
        bookerPhone,
      });
      const proxyOrder = await seedHistoricalOrder({
        orderId: `ord_proxy_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone,
        bookerPhone,
      });
      const passengerOwn = await seedHistoricalOrder({
        orderId: `ord_pax_own_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone,
        bookerPhone: passengerPhone,
      });
      const proxyForBookerOnly = await seedHistoricalOrder({
        orderId: `ord_proxy_only_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone,
        bookerPhone: bookerOnlyPhone,
      });

      const sessionBooker = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionBooker,
        bookerPhone,
        "booking_access",
        "booker",
      );
      const bookerGrantRows = await pool.query<{
        purpose: string;
        actor_role: string;
        subject_ref: string | null;
        account_verified: boolean;
        allowed_resource_refs: string[];
      }>(
        `SELECT purpose, actor_role, subject_ref, account_verified, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [sessionBooker.voiceSessionId],
      );
      expect(bookerGrantRows.rows).toHaveLength(2);
      const bookerPaxGrant = bookerGrantRows.rows.find(
        (r) => r.actor_role === "passenger",
      );
      const bookerRoleGrant = bookerGrantRows.rows.find(
        (r) => r.actor_role === "booker",
      );
      expect(bookerPaxGrant?.purpose).toBe("booking_access");
      expect(bookerPaxGrant?.account_verified).toBe(true);
      expect(bookerPaxGrant?.subject_ref).toBeTruthy();
      expect(bookerPaxGrant?.allowed_resource_refs).toEqual([
        bookerOwn.orderId,
      ]);
      expect(bookerRoleGrant?.purpose).toBe("booking_access");
      expect(bookerRoleGrant?.account_verified).toBe(true);
      expect(bookerRoleGrant?.subject_ref).toBe(bookerPaxGrant?.subject_ref);
      expect(bookerRoleGrant?.allowed_resource_refs).toEqual([
        proxyOrder.orderId,
      ]);

      const listBooker = await runGatewayTool(
        sessionBooker,
        "list_bookings",
        {},
        "list_booker",
      );
      expect(listBooker.outcome).toBe("ok");
      const bookerRefs = (
        listBooker.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(bookerRefs).toEqual(
        expect.arrayContaining([bookerOwn.orderId, proxyOrder.orderId]),
      );
      expect(bookerRefs).not.toContain(passengerOwn.orderId);
      expect(bookerRefs).not.toContain(proxyForBookerOnly.orderId);
      const cancelOwn = await runGatewayTool(
        sessionBooker,
        "prepare_booking_cancellation",
        { booking_ref: bookerOwn.orderId, reason: "行程變更" },
        "cancel_booker_own",
      );
      expect(cancelOwn.outcome).toBe("ok");
      const cancelProxy = await runGatewayTool(
        sessionBooker,
        "prepare_booking_cancellation",
        { booking_ref: proxyOrder.orderId, reason: "代訂取消" },
        "cancel_booker_proxy",
      );
      expect(cancelProxy.outcome).toBe("ok");
      const deniedPaxOwn = await runGatewayTool(
        sessionBooker,
        "get_booking",
        { booking_ref: passengerOwn.orderId },
        "denied_pax_own",
      );
      expect(deniedPaxOwn.outcome).toBe("rejected");
      expect(deniedPaxOwn.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const sessionBookerOnly = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionBookerOnly,
        bookerOnlyPhone,
        "booking_access",
        "booker_only",
      );
      const bookerOnlyGrantRows = await pool.query<{
        actor_role: string;
        allowed_resource_refs: string[];
      }>(
        `SELECT actor_role, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [sessionBookerOnly.voiceSessionId],
      );
      expect(bookerOnlyGrantRows.rows).toHaveLength(1);
      expect(bookerOnlyGrantRows.rows[0]?.actor_role).toBe("booker");
      expect(bookerOnlyGrantRows.rows[0]?.allowed_resource_refs).toEqual([
        proxyForBookerOnly.orderId,
      ]);

      const sessionPax = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionPax,
        passengerPhone,
        "booking_access",
        "pax",
      );
      const paxGrantRows = await pool.query<{
        actor_role: string;
        allowed_resource_refs: string[];
      }>(
        `SELECT actor_role, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [sessionPax.voiceSessionId],
      );
      expect(paxGrantRows.rows).toHaveLength(1);
      expect(paxGrantRows.rows[0]?.actor_role).toBe("passenger");
      expect(paxGrantRows.rows[0]?.allowed_resource_refs).toEqual(
        expect.arrayContaining([
          passengerOwn.orderId,
          proxyOrder.orderId,
          proxyForBookerOnly.orderId,
        ]),
      );
      const listPax = await runGatewayTool(
        sessionPax,
        "list_bookings",
        {},
        "list_pax",
      );
      expect(listPax.outcome).toBe("ok");
      const paxRefs = (
        listPax.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(paxRefs).toEqual(
        expect.arrayContaining([passengerOwn.orderId, proxyOrder.orderId]),
      );
      expect(paxRefs).not.toContain(bookerOwn.orderId);
      const deniedBookerOwn = await runGatewayTool(
        sessionPax,
        "get_booking",
        { booking_ref: bookerOwn.orderId },
        "denied_booker_own",
      );
      expect(deniedBookerOwn.outcome).toBe("rejected");
      expect(deniedBookerOwn.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });

    it("rejects other phone, other brand, other tenant, and callback_contact grants", async () => {
      const brandA = `brand_neg_a_${randomUUID().slice(0, 8)}`;
      const brandB = `brand_neg_b_${randomUUID().slice(0, 8)}`;
      const brandTenant = `brand_neg_t_${randomUUID().slice(0, 8)}`;

      const scopeA = await createScope({ brandId: brandA });
      const scopeB = await createScope({ brandId: brandB });
      const scopeTenantAlpha = await createScope({
        brandId: brandTenant,
        operatingUnitId: "unit-alpha",
        tenantId: "tenant-alpha",
      });
      const scopeTenantBeta = await createScope({
        brandId: brandTenant,
        operatingUnitId: "unit-beta",
        tenantId: "tenant-beta",
      });
      const scopeTenantNull = await createScope({
        brandId: brandTenant,
        operatingUnitId: "unit-consumer",
        tenantId: null,
      });

      const targetOrder = await seedHistoricalOrder({
        orderId: `ord_neg_target_${randomUUID().slice(0, 8)}`,
        scopeId: scopeA,
        brandId: brandA,
        passengerPhone: "0933111222",
      });
      const tenantOrder = await seedHistoricalOrder({
        orderId: `ord_neg_tenant_${randomUUID().slice(0, 8)}`,
        scopeId: scopeTenantAlpha,
        brandId: brandTenant,
        tenantId: "tenant-alpha",
        passengerPhone: "0944111222",
      });

      // 1. Other phone in same brand
      const strangerSession = await createVoiceSession({
        scopeId: scopeA,
        brandId: brandA,
      });
      await completeOtpViaGateway(
        strangerSession,
        "0933999888",
        "booking_access",
        "stranger",
      );
      const strangerList = await runGatewayTool(
        strangerSession,
        "list_bookings",
        {},
        "stranger_list",
      );
      expect(strangerList.outcome).toBe("ok");
      expect(strangerList.data.bookings).toEqual([]);
      const strangerGet = await runGatewayTool(
        strangerSession,
        "get_booking",
        { booking_ref: targetOrder.orderId },
        "stranger_get",
      );
      expect(strangerGet.outcome).toBe("rejected");
      expect(strangerGet.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      const strangerCancel = await runGatewayTool(
        strangerSession,
        "prepare_booking_cancellation",
        { booking_ref: targetOrder.orderId },
        "stranger_cancel",
      );
      expect(strangerCancel.outcome).toBe("rejected");
      expect(strangerCancel.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // 2. Other brand with owner's phone
      const otherBrandSession = await createVoiceSession({
        scopeId: scopeB,
        brandId: brandB,
      });
      await completeOtpViaGateway(
        otherBrandSession,
        "0933111222",
        "booking_access",
        "other_brand",
      );
      const otherBrandList = await runGatewayTool(
        otherBrandSession,
        "list_bookings",
        {},
        "other_brand_list",
      );
      expect(otherBrandList.outcome).toBe("ok");
      expect(otherBrandList.data.bookings).toEqual([]);
      const otherBrandGet = await runGatewayTool(
        otherBrandSession,
        "get_booking",
        { booking_ref: targetOrder.orderId },
        "other_brand_get",
      );
      expect(otherBrandGet.outcome).toBe("rejected");
      expect(otherBrandGet.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // 3. Other tenant & null tenant within same brand
      const tenantBetaSession = await createVoiceSession({
        scopeId: scopeTenantBeta,
        brandId: brandTenant,
      });
      await completeOtpViaGateway(
        tenantBetaSession,
        "0944111222",
        "booking_access",
        "tenant_beta",
      );
      const tenantBetaGet = await runGatewayTool(
        tenantBetaSession,
        "get_booking",
        { booking_ref: tenantOrder.orderId },
        "tenant_beta_get",
      );
      expect(tenantBetaGet.outcome).toBe("rejected");
      expect(tenantBetaGet.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const tenantNullSession = await createVoiceSession({
        scopeId: scopeTenantNull,
        brandId: brandTenant,
      });
      await completeOtpViaGateway(
        tenantNullSession,
        "0944111222",
        "booking_access",
        "tenant_null",
      );
      const tenantNullGet = await runGatewayTool(
        tenantNullSession,
        "get_booking",
        { booking_ref: tenantOrder.orderId },
        "tenant_null_get",
      );
      expect(tenantNullGet.outcome).toBe("rejected");
      expect(tenantNullGet.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const tenantAlphaSession = await createVoiceSession({
        scopeId: scopeTenantAlpha,
        brandId: brandTenant,
      });
      await completeOtpViaGateway(
        tenantAlphaSession,
        "0944111222",
        "booking_access",
        "tenant_alpha",
      );
      const tenantAlphaGet = await runGatewayTool(
        tenantAlphaSession,
        "get_booking",
        { booking_ref: tenantOrder.orderId },
        "tenant_alpha_get",
      );
      expect(tenantAlphaGet.outcome).toBe("ok");

      // 4. callback_contact grant must NOT expose bookings
      const cbSession = await createVoiceSession({
        scopeId: scopeA,
        brandId: brandA,
      });
      await completeOtpViaGateway(
        cbSession,
        "0933111222",
        "callback_contact",
        "cb_only",
      );
      const cbGrantRows = await pool.query<{
        account_verified: boolean;
        allowed_resource_refs: string[];
      }>(
        `SELECT account_verified, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [cbSession.voiceSessionId],
      );
      expect(cbGrantRows.rows[0]?.account_verified).toBe(false);
      expect(cbGrantRows.rows[0]?.allowed_resource_refs).toEqual([]);

      const cbList = await runGatewayTool(
        cbSession,
        "list_bookings",
        {},
        "cb_list",
      );
      expect(cbList.outcome).toBe("needs_identity");
      expect(cbList.error_code).toBe("IDENTITY_REQUIRED");

      const cbCancel = await runGatewayTool(
        cbSession,
        "prepare_booking_cancellation",
        { booking_ref: targetOrder.orderId },
        "cb_cancel",
      );
      expect(cbCancel.outcome).toBe("rejected");
      expect(cbCancel.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });

    it("enforces 90-day lookback window and 20-order limit in PostgreSQL", async () => {
      const brand = `brand_win_${randomUUID().slice(0, 8)}`;
      const scope = await createScope({ brandId: brand });
      const phone = "0955111222";
      const nowMs = Date.now();

      const oldOrder = await seedHistoricalOrder({
        orderId: `ord_win_old_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phone,
        createdAt: new Date(nowMs - 120 * 86_400_000).toISOString(),
        updatedAt: new Date(nowMs - 120 * 86_400_000).toISOString(),
      });

      const recentOrderIds: string[] = [];
      for (let i = 1; i <= 22; i += 1) {
        const ts = new Date(nowMs - (25 - i) * 60_000).toISOString();
        const ord = await seedHistoricalOrder({
          orderId: `ord_win_rec_${String(i).padStart(2, "0")}_${randomUUID().slice(0, 6)}`,
          scopeId: scope,
          brandId: brand,
          passengerPhone: phone,
          createdAt: ts,
          updatedAt: ts,
        });
        recentOrderIds.push(ord.orderId);
      }

      const session = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      await completeOtpViaGateway(session, phone, "booking_access", "win");

      const grantRows = await pool.query<{
        allowed_resource_refs: string[];
      }>(
        `SELECT allowed_resource_refs FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      const refs = grantRows.rows[0]?.allowed_resource_refs ?? [];
      expect(refs).toHaveLength(20);
      expect(refs).not.toContain(oldOrder.orderId);
      expect(refs).not.toContain(recentOrderIds[0]);
      expect(refs).not.toContain(recentOrderIds[1]);
      expect(refs).toContain(recentOrderIds[21]);
      expect(refs).toContain(recentOrderIds[2]);
    });

    it("isolates same-brand default vs named operating units before SQL LIMIT in PostgreSQL (Finding 1)", async () => {
      const brand = `brand_unit_${randomUUID().slice(0, 8)}`;
      const scopeDefault = await createScope({
        brandId: brand,
        operatingUnitId: null,
        tenantId: null,
      });
      const scopeUnit2 = await createScope({
        brandId: brand,
        operatingUnitId: "unit-2",
        tenantId: null,
      });
      const scopeUnit3 = await createScope({
        brandId: brand,
        operatingUnitId: "unit-3",
        tenantId: null,
      });
      const phone = "0966111222";
      const baseMs = Date.now() - 3_600_000;

      const ordDefaultExp = await seedHistoricalOrder({
        orderId: `ord_def_exp_${randomUUID().slice(0, 8)}`,
        scopeId: scopeDefault,
        brandId: brand,
        passengerPhone: phone,
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      });
      const ordDefaultPrep = await seedHistoricalOrder({
        orderId: `ord_def_prep_${randomUUID().slice(0, 8)}`,
        scopeId: scopeDefault,
        passengerPhone: phone,
        usePrepareVoiceOrderShape: true,
        createdAt: new Date(baseMs + 1_000).toISOString(),
        updatedAt: new Date(baseMs + 1_000).toISOString(),
      });

      // Seed 22 newer orders in unit-2 so SQL must filter BEFORE LIMIT 20
      const unit2OrderIds: string[] = [];
      for (let i = 1; i <= 22; i += 1) {
        const ts = new Date(baseMs + (i + 10) * 1_000).toISOString();
        const ord = await seedHistoricalOrder({
          orderId: `ord_u2_${String(i).padStart(2, "0")}_${randomUUID().slice(0, 6)}`,
          scopeId: scopeUnit2,
          ...(i % 2 === 0
            ? { usePrepareVoiceOrderShape: true }
            : { brandId: brand }),
          passengerPhone: phone,
          createdAt: ts,
          updatedAt: ts,
        });
        unit2OrderIds.push(ord.orderId);
      }

      const ordUnit3 = await seedHistoricalOrder({
        orderId: `ord_u3_${randomUUID().slice(0, 8)}`,
        scopeId: scopeUnit3,
        brandId: brand,
        passengerPhone: phone,
        createdAt: new Date(baseMs + 60_000).toISOString(),
        updatedAt: new Date(baseMs + 60_000).toISOString(),
      });

      // 1. Default scope session (operating_unit_id = NULL)
      const sessionDefault = await createVoiceSession({
        scopeId: scopeDefault,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionDefault,
        phone,
        "booking_access",
        "f1_def",
      );
      const defGrant = await pool.query<{ allowed_resource_refs: string[] }>(
        `SELECT allowed_resource_refs FROM voice.identity_grant WHERE voice_session_id = $1`,
        [sessionDefault.voiceSessionId],
      );
      expect(defGrant.rows[0]?.allowed_resource_refs).toHaveLength(2);
      expect(defGrant.rows[0]?.allowed_resource_refs).toEqual(
        expect.arrayContaining([ordDefaultExp.orderId, ordDefaultPrep.orderId]),
      );

      const defList = await runGatewayTool(
        sessionDefault,
        "list_bookings",
        {},
        "f1_def_list",
      );
      expect(defList.outcome).toBe("ok");
      const defListed = (
        defList.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(defListed).toHaveLength(2);
      expect(defListed).toEqual(
        expect.arrayContaining([ordDefaultExp.orderId, ordDefaultPrep.orderId]),
      );

      const defGetOwn = await runGatewayTool(
        sessionDefault,
        "get_booking",
        { booking_ref: ordDefaultExp.orderId },
        "f1_def_get_own",
      );
      expect(defGetOwn.outcome).toBe("ok");
      const defCancelOwn = await runGatewayTool(
        sessionDefault,
        "prepare_booking_cancellation",
        { booking_ref: ordDefaultPrep.orderId },
        "f1_def_cancel_own",
      );
      expect(defCancelOwn.outcome).toBe("ok");

      const defGetUnit2 = await runGatewayTool(
        sessionDefault,
        "get_booking",
        { booking_ref: unit2OrderIds[21] },
        "f1_def_get_u2",
      );
      expect(defGetUnit2.outcome).toBe("rejected");
      expect(defGetUnit2.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      const defCancelUnit2 = await runGatewayTool(
        sessionDefault,
        "prepare_booking_cancellation",
        { booking_ref: unit2OrderIds[21] },
        "f1_def_cancel_u2",
      );
      expect(defCancelUnit2.outcome).toBe("rejected");
      expect(defCancelUnit2.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // 2. Named unit-2 session
      const sessionUnit2 = await createVoiceSession({
        scopeId: scopeUnit2,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionUnit2,
        phone,
        "booking_access",
        "f1_u2",
      );
      const u2Grant = await pool.query<{ allowed_resource_refs: string[] }>(
        `SELECT allowed_resource_refs FROM voice.identity_grant WHERE voice_session_id = $1`,
        [sessionUnit2.voiceSessionId],
      );
      const u2Refs = u2Grant.rows[0]?.allowed_resource_refs ?? [];
      expect(u2Refs).toHaveLength(20);
      expect(u2Refs).toContain(unit2OrderIds[21]);
      expect(u2Refs).not.toContain(ordDefaultExp.orderId);
      expect(u2Refs).not.toContain(ordDefaultPrep.orderId);
      expect(u2Refs).not.toContain(ordUnit3.orderId);

      const u2GetDefault = await runGatewayTool(
        sessionUnit2,
        "get_booking",
        { booking_ref: ordDefaultExp.orderId },
        "f1_u2_get_def",
      );
      expect(u2GetDefault.outcome).toBe("rejected");
      expect(u2GetDefault.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      const u2CancelDefault = await runGatewayTool(
        sessionUnit2,
        "prepare_booking_cancellation",
        { booking_ref: ordDefaultPrep.orderId },
        "f1_u2_cancel_def",
      );
      expect(u2CancelDefault.outcome).toBe("rejected");
      expect(u2CancelDefault.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      const u2GetOwn = await runGatewayTool(
        sessionUnit2,
        "get_booking",
        { booking_ref: unit2OrderIds[21] },
        "f1_u2_get_own",
      );
      expect(u2GetOwn.outcome).toBe("ok");
      const u2CancelOwn = await runGatewayTool(
        sessionUnit2,
        "prepare_booking_cancellation",
        { booking_ref: unit2OrderIds[21] },
        "f1_u2_cancel_own",
      );
      expect(u2CancelOwn.outcome).toBe("ok");

      // 3. Named unit-3 session
      const sessionUnit3 = await createVoiceSession({
        scopeId: scopeUnit3,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionUnit3,
        phone,
        "booking_access",
        "f1_u3",
      );
      const u3Grant = await pool.query<{ allowed_resource_refs: string[] }>(
        `SELECT allowed_resource_refs FROM voice.identity_grant WHERE voice_session_id = $1`,
        [sessionUnit3.voiceSessionId],
      );
      expect(u3Grant.rows[0]?.allowed_resource_refs).toEqual([
        ordUnit3.orderId,
      ]);
      const u3GetOwn = await runGatewayTool(
        sessionUnit3,
        "get_booking",
        { booking_ref: ordUnit3.orderId },
        "f1_u3_get_own",
      );
      expect(u3GetOwn.outcome).toBe("ok");
      const u3GetUnit2 = await runGatewayTool(
        sessionUnit3,
        "get_booking",
        { booking_ref: unit2OrderIds[21] },
        "f1_u3_get_u2",
      );
      expect(u3GetUnit2.outcome).toBe("rejected");
      expect(u3GetUnit2.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });

    it("isolates grants per subject and purpose, preserves same-call links, and rejects access after grant revocation or expiry in PostgreSQL (Finding 2)", async () => {
      const brand = `brand_iso_${randomUUID().slice(0, 8)}`;
      const scope = await createScope({ brandId: brand });
      const phoneA = "0977000111";
      const phoneB = "0977000222";
      const phoneSameCall = "0977000333";

      const ordA = await seedHistoricalOrder({
        orderId: `ord_iso_a_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phoneA,
      });
      const ordB = await seedHistoricalOrder({
        orderId: `ord_iso_b_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phoneB,
      });

      const session = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const ordSameCall = await seedSameCallBoundOrder({
        session,
        brandId: brand,
        orderId: `ord_iso_sc_${randomUUID().slice(0, 8)}`,
        passengerPhone: phoneSameCall,
      });

      // 1. Verify Phone A -> booking_access
      const completeA = await completeOtpViaGateway(
        session,
        phoneA,
        "booking_access",
        "f2_a",
      );
      const grantARef = String(completeA.data.grant_ref);

      // 2. Start Phone B OTP while Phone A grant is active, then complete Phone B OTP
      const beginB = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
        "f2_b_begin",
      );
      expect(beginB.outcome).toBe("ok");
      const codeB = sentOtpByPhone.get(normalizePhoneForOwnershipMatch(phoneB));
      const completeB = await runGatewayTool(
        session,
        "complete_identity_verification",
        { challenge_ref: String(beginB.data.challenge_ref), code: codeB! },
        "f2_b_comp",
      );
      expect(completeB.outcome).toBe("ok");
      const grantBRef = String(completeB.data.grant_ref);

      // Verify Phone B for refund_access, case_access, and callback_contact while A is active
      const completeBRefund = await completeOtpViaGateway(
        session,
        phoneB,
        "refund_access",
        "f2_b_ref",
      );
      const completeBCase = await completeOtpViaGateway(
        session,
        phoneB,
        "case_access",
        "f2_b_case",
      );
      const completeBCB = await completeOtpViaGateway(
        session,
        phoneB,
        "callback_contact",
        "f2_b_cb",
      );

      const grantRows = await pool.query<{
        grant_ref: string;
        purpose: string;
        subject_ref: string | null;
        actor_role: string;
        account_verified: boolean;
        allowed_resource_refs: string[];
      }>(
        `SELECT grant_ref, purpose, subject_ref, actor_role, account_verified, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      const rowA = grantRows.rows.find((r) => r.grant_ref === grantARef);
      const rowB = grantRows.rows.find((r) => r.grant_ref === grantBRef);
      const rowBRef = grantRows.rows.find(
        (r) => r.grant_ref === String(completeBRefund.data.grant_ref),
      );
      const rowBCase = grantRows.rows.find(
        (r) => r.grant_ref === String(completeBCase.data.grant_ref),
      );
      const rowBCB = grantRows.rows.find(
        (r) => r.grant_ref === String(completeBCB.data.grant_ref),
      );

      expect(rowA?.allowed_resource_refs).toEqual([ordA.orderId]);
      expect(rowB?.allowed_resource_refs).toEqual([ordB.orderId]);
      expect(rowB?.subject_ref).not.toBe(rowA?.subject_ref);
      expect(rowBRef?.purpose).toBe("refund_access");
      expect(rowBRef?.subject_ref).toBe(rowB?.subject_ref);
      expect(rowBRef?.allowed_resource_refs).toEqual([ordB.orderId]);
      expect(rowBCase?.purpose).toBe("case_access");
      expect(rowBCase?.subject_ref).toBe(rowB?.subject_ref);
      expect(rowBCase?.allowed_resource_refs).toEqual([ordB.orderId]);
      expect(rowBCB?.purpose).toBe("callback_contact");
      expect(rowBCB?.subject_ref).toBeNull();
      expect(rowBCB?.actor_role).toBe("callback_recipient");
      expect(rowBCB?.account_verified).toBe(false);
      expect(rowBCB?.allowed_resource_refs).toEqual([]);

      // 3. Revoke Phone A grant in PG -> ordA must become inaccessible while same-call & ordB remain accessible
      await pool.query(
        `UPDATE voice.identity_grant SET revoked_at = now() WHERE grant_ref = $1`,
        [grantARef],
      );
      const listAfterRevoke = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "f2_list_after_revoke",
      );
      expect(listAfterRevoke.outcome).toBe("ok");
      const listedRefs = (
        listAfterRevoke.data.bookings as Array<{ booking_ref: string }>
      ).map((b) => b.booking_ref);
      expect(listedRefs).toEqual(
        expect.arrayContaining([ordSameCall.orderId, ordB.orderId]),
      );
      expect(listedRefs).not.toContain(ordA.orderId);

      const getARevoked = await runGatewayTool(
        session,
        "get_booking",
        { booking_ref: ordA.orderId },
        "f2_get_a_revoked",
      );
      expect(getARevoked.outcome).toBe("rejected");
      expect(getARevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
      const cancelARevoked = await runGatewayTool(
        session,
        "prepare_booking_cancellation",
        { booking_ref: ordA.orderId },
        "f2_cancel_a_revoked",
      );
      expect(cancelARevoked.outcome).toBe("rejected");
      expect(cancelARevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const getSameCall = await runGatewayTool(
        session,
        "get_booking",
        { booking_ref: ordSameCall.orderId },
        "f2_get_sc",
      );
      expect(getSameCall.outcome).toBe("ok");
      const cancelB = await runGatewayTool(
        session,
        "prepare_booking_cancellation",
        { booking_ref: ordB.orderId },
        "f2_cancel_b",
      );
      expect(cancelB.outcome).toBe("ok");

      // 4. Expiry path: start B OTP while A is active, expire A in PG, then complete B OTP
      const sessionExp = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const compAExp = await completeOtpViaGateway(
        sessionExp,
        phoneA,
        "booking_access",
        "f2_exp_a",
      );
      const beginBExp = await runGatewayTool(
        sessionExp,
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
        "f2_exp_b_begin",
      );
      expect(beginBExp.outcome).toBe("ok");
      await pool.query(
        `UPDATE voice.identity_grant SET expires_at = now() - interval '1 minute' WHERE grant_ref = $1`,
        [String(compAExp.data.grant_ref)],
      );
      const codeBExp = sentOtpByPhone.get(
        normalizePhoneForOwnershipMatch(phoneB),
      );
      const compBExp = await runGatewayTool(
        sessionExp,
        "complete_identity_verification",
        {
          challenge_ref: String(beginBExp.data.challenge_ref),
          code: codeBExp!,
        },
        "f2_exp_b_comp",
      );
      expect(compBExp.outcome).toBe("ok");
      const listExp = await runGatewayTool(
        sessionExp,
        "list_bookings",
        {},
        "f2_exp_list",
      );
      expect(listExp.outcome).toBe("ok");
      expect(
        (listExp.data.bookings as Array<{ booking_ref: string }>).map(
          (b) => b.booking_ref,
        ),
      ).toEqual([ordB.orderId]);
      const getAExp = await runGatewayTool(
        sessionExp,
        "get_booking",
        { booking_ref: ordA.orderId },
        "f2_exp_get_a",
      );
      expect(getAExp.outcome).toBe("rejected");
      expect(getAExp.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // 5. Non-booking purpose (refund_access / case_access only) must NOT authorize booking reads/cancellations
      const sessionNonBook = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      await completeOtpViaGateway(
        sessionNonBook,
        phoneA,
        "refund_access",
        "f2_nb_ref",
      );
      await completeOtpViaGateway(
        sessionNonBook,
        phoneA,
        "case_access",
        "f2_nb_case",
      );
      const listNonBook = await runGatewayTool(
        sessionNonBook,
        "list_bookings",
        {},
        "f2_nb_list",
      );
      expect(listNonBook.outcome).toBe("needs_identity");
      expect(listNonBook.error_code).toBe("IDENTITY_REQUIRED");
      const cancelNonBook = await runGatewayTool(
        sessionNonBook,
        "prepare_booking_cancellation",
        { booking_ref: ordA.orderId },
        "f2_nb_cancel",
      );
      expect(cancelNonBook.outcome).toBe("rejected");
      expect(cancelNonBook.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });

    it("revalidates historical order grant inside confirmation commit tx in PostgreSQL, preserving same-call orders and accepted replays (Codex2 Re-review #1)", async () => {
      const brand = "brand_r03_reval_pg";
      const scope = await createScope({ brandId: brand });
      const phone = "+886955111222";

      const ordRevokeChange = await seedHistoricalOrder({
        orderId: `ord_reval_chg_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phone,
      });
      const ordExpireCancel = await seedHistoricalOrder({
        orderId: `ord_reval_can_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phone,
      });
      const ordValidChange = await seedHistoricalOrder({
        orderId: `ord_reval_ok_chg_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phone,
      });
      const ordValidCancel = await seedHistoricalOrder({
        orderId: `ord_reval_ok_can_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phone,
      });

      // 1. Revoke grant after readback completion -> change_booking confirmation MUST reject and leave order/link untouched
      const sRevoke = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const otpRev = await completeOtpViaGateway(
        sRevoke,
        phone,
        "booking_access",
        "reval_rev_otp",
      );
      const revGrantRef = String(otpRev.data.grant_ref);

      const prepChg = await runGatewayTool(
        sRevoke,
        "prepare_booking_change",
        {
          booking_ref: ordRevokeChange.orderId,
          changes: { passenger_instructions: "不應寫入的修改" },
        },
        "reval_rev_prep",
      );
      expect(prepChg.outcome).toBe("ok");
      const chgPropRef = String(prepChg.data.proposal_ref);
      const chgPropDb = await pool.query<{ identity_grant_ref: string | null }>(
        "SELECT identity_grant_ref FROM voice.proposal WHERE proposal_ref = $1",
        [chgPropRef],
      );
      expect(chgPropDb.rows[0]?.identity_grant_ref).toBe(revGrantRef);

      const presChg = await runGatewayTool(
        sRevoke,
        "present_confirmation",
        { proposal_ref: chgPropRef },
        "reval_rev_pres",
      );
      expect(presChg.outcome).toBe("ok");
      const revokedChangeAnswer = await captureHistoryAnswer(
        sRevoke.voiceSessionId,
        String(presChg.data.confirmation_id),
      );

      await pool.query(
        "UPDATE voice.identity_grant SET revoked_at = now() WHERE grant_ref = $1",
        [revGrantRef],
      );

      const confRevoked = await runGatewayTool(
        sRevoke,
        "respond_to_confirmation",
        { proposal_ref: chgPropRef, decision: "confirm" },
        "reval_rev_conf",
        revokedChangeAnswer,
      );
      expect(confRevoked.outcome).toBe("rejected");
      expect(confRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const unchangedAfterRevoke = await pool.query<{
        aggregate_version: number;
        record: { notes?: string | null };
      }>(
        "SELECT aggregate_version, record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [ordRevokeChange.orderId],
      );
      expect(unchangedAfterRevoke.rows[0]?.aggregate_version).toBe(1);
      expect(unchangedAfterRevoke.rows[0]?.record.notes ?? null).toBeNull();
      const revokeLinks = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM voice.call_resource_link WHERE voice_session_id = $1 AND resource_ref = $2",
        [sRevoke.voiceSessionId, ordRevokeChange.orderId],
      );
      expect(Number(revokeLinks.rows[0]?.count)).toBe(0);

      // 2. Expire grant after readback completion -> cancel_booking confirmation MUST reject and leave order/link untouched
      const sExpire = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const otpExp = await completeOtpViaGateway(
        sExpire,
        phone,
        "booking_access",
        "reval_exp_otp",
      );
      const expGrantRef = String(otpExp.data.grant_ref);

      const prepCan = await runGatewayTool(
        sExpire,
        "prepare_booking_cancellation",
        { booking_ref: ordExpireCancel.orderId, reason: "到期後不應取消" },
        "reval_exp_prep",
      );
      expect(prepCan.outcome).toBe("ok");
      const canPropRef = String(prepCan.data.proposal_ref);
      const canPropDb = await pool.query<{ identity_grant_ref: string | null }>(
        "SELECT identity_grant_ref FROM voice.proposal WHERE proposal_ref = $1",
        [canPropRef],
      );
      expect(canPropDb.rows[0]?.identity_grant_ref).toBe(expGrantRef);

      const presCan = await runGatewayTool(
        sExpire,
        "present_confirmation",
        { proposal_ref: canPropRef },
        "reval_exp_pres",
      );
      expect(presCan.outcome).toBe("ok");
      const expiredCancelAnswer = await captureHistoryAnswer(
        sExpire.voiceSessionId,
        String(presCan.data.confirmation_id),
      );

      await pool.query(
        "UPDATE voice.identity_grant SET expires_at = now() - interval '1 minute' WHERE grant_ref = $1",
        [expGrantRef],
      );

      const confExpired = await runGatewayTool(
        sExpire,
        "respond_to_confirmation",
        { proposal_ref: canPropRef, decision: "confirm" },
        "reval_exp_conf",
        expiredCancelAnswer,
      );
      expect(confExpired.outcome).toBe("rejected");
      expect(confExpired.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const unchangedAfterExpire = await pool.query<{
        status: string;
        aggregate_version: number;
      }>(
        "SELECT status, aggregate_version FROM ops.phase1_owned_orders WHERE order_id = $1",
        [ordExpireCancel.orderId],
      );
      expect(unchangedAfterExpire.rows[0]?.status).toBe("created");
      expect(unchangedAfterExpire.rows[0]?.aggregate_version).toBe(1);
      const expireLinks = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM voice.call_resource_link WHERE voice_session_id = $1 AND resource_ref = $2",
        [sExpire.voiceSessionId, ordExpireCancel.orderId],
      );
      expect(Number(expireLinks.rows[0]?.count)).toBe(0);

      // 3. Positive change_booking & cancel_booking with active grant succeed, and accepted replay survives later revocation
      const sValid = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const otpValid = await completeOtpViaGateway(
        sValid,
        phone,
        "booking_access",
        "reval_ok_otp",
      );
      const validGrantRef = String(otpValid.data.grant_ref);

      const prepOkChg = await runGatewayTool(
        sValid,
        "prepare_booking_change",
        {
          booking_ref: ordValidChange.orderId,
          changes: { passenger_instructions: "請在東三門等候" },
        },
        "reval_ok_chg_prep",
      );
      expect(prepOkChg.outcome).toBe("ok");
      const okChgPropRef = String(prepOkChg.data.proposal_ref);
      const presOkChg = await runGatewayTool(
        sValid,
        "present_confirmation",
        { proposal_ref: okChgPropRef },
        "reval_ok_chg_pres",
      );
      expect(presOkChg.outcome).toBe("ok");
      const changeAnswer = await captureHistoryAnswer(
        sValid.voiceSessionId,
        String(presOkChg.data.confirmation_id),
      );
      const confOkChg = await runGatewayTool(
        sValid,
        "respond_to_confirmation",
        { proposal_ref: okChgPropRef, decision: "confirm" },
        "reval_ok_chg_conf",
        changeAnswer,
      );
      expect(confOkChg.outcome).toBe("ok");
      expect(confOkChg.data.receipt_status).toBe("succeeded");

      const changedRow = await pool.query<{
        aggregate_version: number;
        record: { notes?: string | null };
      }>(
        "SELECT aggregate_version, record FROM ops.phase1_owned_orders WHERE order_id = $1",
        [ordValidChange.orderId],
      );
      expect(changedRow.rows[0]?.aggregate_version).toBe(2);
      expect(changedRow.rows[0]?.record.notes).toBe("請在東三門等候");

      const prepOkCan = await runGatewayTool(
        sValid,
        "prepare_booking_cancellation",
        { booking_ref: ordValidCancel.orderId, reason: "合法取消" },
        "reval_ok_can_prep",
      );
      expect(prepOkCan.outcome).toBe("ok");
      const okCanPropRef = String(prepOkCan.data.proposal_ref);
      const presOkCan = await runGatewayTool(
        sValid,
        "present_confirmation",
        { proposal_ref: okCanPropRef },
        "reval_ok_can_pres",
      );
      expect(presOkCan.outcome).toBe("ok");
      const cancelAnswer = await captureHistoryAnswer(
        sValid.voiceSessionId,
        String(presOkCan.data.confirmation_id),
      );
      const confOkCan = await runGatewayTool(
        sValid,
        "respond_to_confirmation",
        { proposal_ref: okCanPropRef, decision: "confirm" },
        "reval_ok_can_conf",
        cancelAnswer,
      );
      expect(confOkCan.outcome).toBe("ok");
      expect(confOkCan.data.status).toBe("cancelled");

      const cancelledRow = await pool.query<{ status: string }>(
        "SELECT status FROM ops.phase1_owned_orders WHERE order_id = $1",
        [ordValidCancel.orderId],
      );
      expect(cancelledRow.rows[0]?.status).toBe("cancelled");

      // Accepted receipt replay stays idempotently successful even after grant revocation
      await pool.query(
        "UPDATE voice.identity_grant SET revoked_at = now() WHERE grant_ref = $1",
        [validGrantRef],
      );
      const replayAccepted = await runGatewayTool(
        sValid,
        "respond_to_confirmation",
        { proposal_ref: okChgPropRef, decision: "confirm" },
        "reval_ok_replay",
        changeAnswer,
      );
      expect(replayAccepted.outcome).toBe("ok");
      expect(replayAccepted.data.receipt_status).toBe("succeeded");
    });

    it("isolates grant_bound_operation links from same-call links after grant revocation and expiry in PostgreSQL (Codex2 Re-review #2)", async () => {
      const brand = "brand_r03_link_iso_pg";
      const scope = await createScope({ brandId: brand });
      const histPhone = "+886966111222";
      const sameCallPhone = "+886966999888";

      const ordHist = await seedHistoricalOrder({
        orderId: `ord_link_hist_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: histPhone,
      });

      const session = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const ordSameCall = await seedSameCallBoundOrder({
        session,
        brandId: brand,
        orderId: `ord_link_sc_${randomUUID().slice(0, 8)}`,
        passengerPhone: sameCallPhone,
      });

      const otp = await completeOtpViaGateway(
        session,
        histPhone,
        "booking_access",
        "link_iso_otp",
      );
      const grantRef = String(otp.data.grant_ref);

      const prepHist = await runGatewayTool(
        session,
        "prepare_booking_change",
        {
          booking_ref: ordHist.orderId,
          changes: { passenger_instructions: "歷史單核准修改" },
        },
        "link_iso_prep",
      );
      expect(prepHist.outcome).toBe("ok");
      const histPropRef = String(prepHist.data.proposal_ref);
      const histOpRef = String(prepHist.data.operation_ref);
      const presHist = await runGatewayTool(
        session,
        "present_confirmation",
        { proposal_ref: histPropRef },
        "link_iso_pres",
      );
      expect(presHist.outcome).toBe("ok");
      const historyAnswer = await captureHistoryAnswer(
        session.voiceSessionId,
        String(presHist.data.confirmation_id),
      );
      const confHist = await runGatewayTool(
        session,
        "respond_to_confirmation",
        { proposal_ref: histPropRef, decision: "confirm" },
        "link_iso_conf",
        historyAnswer,
      );
      expect(confHist.outcome).toBe("ok");

      const linkRows = await pool.query<{
        resource_ref: string;
        ownership_source: string;
      }>(
        `SELECT resource_ref, ownership_source
         FROM voice.call_resource_link
         WHERE voice_session_id = $1 AND resource_type = 'order'`,
        [session.voiceSessionId],
      );
      const histLink = linkRows.rows.find(
        (r) => r.resource_ref === ordHist.orderId,
      );
      const scLink = linkRows.rows.find(
        (r) => r.resource_ref === ordSameCall.orderId,
      );
      expect(histLink?.ownership_source).toBe(
        CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
      );
      expect(scLink?.ownership_source).toBe("receipt_bound");

      // Revoke the sole booking_access grant -> historical order disappears, same-call order & audit link/receipt remain
      await pool.query(
        "UPDATE voice.identity_grant SET revoked_at = now() WHERE grant_ref = $1",
        [grantRef],
      );

      const listAfterRevoke = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "link_iso_list",
      );
      expect(listAfterRevoke.outcome).toBe("ok");
      expect(
        (listAfterRevoke.data.bookings as Array<{ booking_ref: string }>).map(
          (b) => b.booking_ref,
        ),
      ).toEqual([ordSameCall.orderId]);

      const getHistRevoked = await runGatewayTool(
        session,
        "get_booking",
        { booking_ref: ordHist.orderId },
        "link_iso_get_hist",
      );
      expect(getHistRevoked.outcome).toBe("rejected");
      expect(getHistRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const prepChgRevoked = await runGatewayTool(
        session,
        "prepare_booking_change",
        {
          booking_ref: ordHist.orderId,
          changes: { passenger_instructions: "撤銷後不應再改" },
        },
        "link_iso_prep_chg_rev",
      );
      expect(prepChgRevoked.outcome).toBe("rejected");
      expect(prepChgRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const prepCanRevoked = await runGatewayTool(
        session,
        "prepare_booking_cancellation",
        { booking_ref: ordHist.orderId },
        "link_iso_prep_can_rev",
      );
      expect(prepCanRevoked.outcome).toBe("rejected");
      expect(prepCanRevoked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const getSc = await runGatewayTool(
        session,
        "get_booking",
        { booking_ref: ordSameCall.orderId },
        "link_iso_get_sc",
      );
      expect(getSc.outcome).toBe("ok");
      const prepSc = await runGatewayTool(
        session,
        "prepare_booking_change",
        {
          booking_ref: ordSameCall.orderId,
          changes: { passenger_instructions: "本通新單仍可改" },
        },
        "link_iso_prep_sc",
      );
      expect(prepSc.outcome).toBe("ok");

      const opStatus = await runGatewayTool(
        session,
        "get_operation_status",
        { operation_ref: histOpRef },
        "link_iso_op",
      );
      expect(opStatus.outcome).toBe("ok");
      expect(opStatus.data.status).toBe("succeeded");

      // Expiry variant in a session without same-call orders -> list_bookings returns needs_identity after grant expiry
      const ordHistExp = await seedHistoricalOrder({
        orderId: `ord_link_exp_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: histPhone,
      });
      const sessionExp = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });
      const otpExp = await completeOtpViaGateway(
        sessionExp,
        histPhone,
        "booking_access",
        "link_iso_exp_otp",
      );
      const expPrep = await runGatewayTool(
        sessionExp,
        "prepare_booking_change",
        {
          booking_ref: ordHistExp.orderId,
          changes: { passenger_instructions: "到期前修改" },
        },
        "link_iso_exp_prep",
      );
      expect(expPrep.outcome).toBe("ok");
      const expPropRef = String(expPrep.data.proposal_ref);
      const expPres = await runGatewayTool(
        sessionExp,
        "present_confirmation",
        { proposal_ref: expPropRef },
        "link_iso_exp_pres",
      );
      expect(expPres.outcome).toBe("ok");
      const beforeExpiryAnswer = await captureHistoryAnswer(
        sessionExp.voiceSessionId,
        String(expPres.data.confirmation_id),
      );
      const expConf = await runGatewayTool(
        sessionExp,
        "respond_to_confirmation",
        { proposal_ref: expPropRef, decision: "confirm" },
        "link_iso_exp_conf",
        beforeExpiryAnswer,
      );
      expect(expConf.outcome).toBe("ok");

      await pool.query(
        "UPDATE voice.identity_grant SET expires_at = now() - interval '1 minute' WHERE grant_ref = $1",
        [String(otpExp.data.grant_ref)],
      );
      const listAfterExpire = await runGatewayTool(
        sessionExp,
        "list_bookings",
        {},
        "link_iso_exp_list",
      );
      expect(listAfterExpire.outcome).toBe("needs_identity");
      const getAfterExpire = await runGatewayTool(
        sessionExp,
        "get_booking",
        { booking_ref: ordHistExp.orderId },
        "link_iso_exp_get",
      );
      expect(getAfterExpire.outcome).toBe("rejected");
      expect(getAfterExpire.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    });

    it("blocks completing active-started non-callback OTP after entering handoff_wait while allowing callback_contact in PostgreSQL (Codex2 Re-review #3)", async () => {
      const brand = "brand_r03_handoff_auth_pg";
      const scope = await createScope({ brandId: brand });
      const phone = "+886977111222";

      const ordHist = await seedHistoricalOrder({
        orderId: `ord_ho_hist_${randomUUID().slice(0, 8)}`,
        scopeId: scope,
        brandId: brand,
        passengerPhone: phone,
      });
      const session = await createVoiceSession({
        scopeId: scope,
        brandId: brand,
      });

      // Start booking_access and refund_access OTP while session is active
      const beginBook = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "ho_begin_book",
      );
      expect(beginBook.outcome).toBe("ok");
      const bookCode = sentOtpByPhone.get(
        normalizePhoneForOwnershipMatch(phone),
      )!;

      const beginRefund = await runGatewayTool(
        session,
        "begin_identity_verification",
        {
          purpose: "refund_access",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone },
        },
        "ho_begin_refund",
      );
      expect(beginRefund.outcome).toBe("ok");
      const refundCode = sentOtpByPhone.get(
        normalizePhoneForOwnershipMatch(phone),
      )!;

      // Transition into handoff_wait via formal request_handoff tool
      const handoffRes = await runGatewayTool(
        session,
        "request_handoff",
        {
          initiated_by: "customer_request",
          reason_summary: "乘客要求轉專員同時等待回撥",
          customer_goal: "查詢或處理訂單",
        },
        "ho_request",
      );
      expect(handoffRes.outcome).toBe("ok");
      expect(handoffRes.data.conversation_mode).toBe("handoff_wait");

      const sessionDb = await pool.query<{
        conversation_mode: string;
        control_owner: string;
      }>(
        "SELECT conversation_mode, control_owner FROM voice.session WHERE voice_session_id = $1",
        [session.voiceSessionId],
      );
      expect(sessionDb.rows[0]).toEqual({
        conversation_mode: "handoff_wait",
        control_owner: "ai",
      });

      // Completing non-callback OTP in handoff_wait MUST be rejected with 0 grants inserted
      const compBook = await runGatewayTool(
        session,
        "complete_identity_verification",
        {
          challenge_ref: String(beginBook.data.challenge_ref),
          code: bookCode,
        },
        "ho_comp_book",
      );
      expect(compBook.outcome).toBe("rejected");
      expect(compBook.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const compRefund = await runGatewayTool(
        session,
        "complete_identity_verification",
        {
          challenge_ref: String(beginRefund.data.challenge_ref),
          code: refundCode,
        },
        "ho_comp_refund",
      );
      expect(compRefund.outcome).toBe("rejected");
      expect(compRefund.error_code).toBe("HANDOFF_WAIT_ACTIVE");

      const grantsBeforeCb = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM voice.identity_grant WHERE voice_session_id = $1",
        [session.voiceSessionId],
      );
      expect(Number(grantsBeforeCb.rows[0]?.count)).toBe(0);

      const listBlocked = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "ho_list_blocked",
      );
      expect(listBlocked.outcome).toBe("needs_identity");

      const getBlocked = await runGatewayTool(
        session,
        "get_booking",
        { booking_ref: ordHist.orderId },
        "ho_get_blocked",
      );
      expect(getBlocked.outcome).toBe("rejected");
      expect(getBlocked.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      // callback_contact remains permitted in handoff_wait without unlocking historical bookings
      const cbComp = await completeOtpViaGateway(
        session,
        phone,
        "callback_contact",
        "ho_cb",
      );
      expect(cbComp.outcome).toBe("ok");
      expect(cbComp.data.purpose).toBe("callback_contact");
      expect(cbComp.data.actor_role).toBe("callback_recipient");

      const grantsAfterCb = await pool.query<{
        purpose: string;
        actor_role: string;
        account_verified: boolean;
        allowed_resource_refs: string[];
      }>(
        `SELECT purpose, actor_role, account_verified, allowed_resource_refs
         FROM voice.identity_grant
         WHERE voice_session_id = $1`,
        [session.voiceSessionId],
      );
      expect(grantsAfterCb.rows).toEqual([
        {
          purpose: "callback_contact",
          actor_role: "callback_recipient",
          account_verified: false,
          allowed_resource_refs: [],
        },
      ]);

      const listAfterCb = await runGatewayTool(
        session,
        "list_bookings",
        {},
        "ho_list_after_cb",
      );
      expect(listAfterCb.outcome).toBe("needs_identity");
    });

    // VCS-JOURNEYQA-001-DEV-8: a grant lists the orders of the scope it was
    // issued for. It must not open them after the call leaves that scope.
    describe(
      "VCS-JOURNEYQA-001-DEV-8 orders of a scope that the call has left",
      { timeout: 60_000 },
      () => {
        type Scope = {
          scopeId: string;
          brandId: string;
          operatingUnitId: string | null;
          tenantId: string | null;
        };
        type Call = Awaited<ReturnType<typeof createVoiceSession>>;
        /**
         * `named` is a voice order as it is stored now, and `brandOnly` states
         * its brand and operating unit but names no scope.
         */
        type Shape = "named" | "brandOnly";
        const shapes: Shape[] = ["named", "brandOnly"];

        async function newScope(input: Partial<Omit<Scope, "scopeId">> = {}) {
          const scope = {
            brandId: `brand_${randomUUID().slice(0, 8)}`,
            operatingUnitId: "unit_a",
            tenantId: "tenant_a",
            ...input,
          };
          return {
            ...scope,
            scopeId: await createScope(scope),
          };
        }

        let lastPhone = 900_000;
        const newPhone = () => `+886988${(lastPhone += 1)}`;

        async function storedOrder(scope: Scope, phone: string, shape: Shape) {
          const { orderId } = await seedHistoricalOrder({
            scopeId: scope.scopeId,
            tenantId: scope.tenantId,
            passengerPhone: phone,
            usePrepareVoiceOrderShape: true,
          });
          if (shape === "brandOnly") await dropScopeData(orderId, scope);
          return orderId;
        }

        const originOf = ({ brandId, operatingUnitId }: Scope) => ({
          brandId,
          operatingUnitId,
        });

        async function dropScopeData(orderId: string, brandOf?: Scope) {
          await pool.query(
            `UPDATE ops.phase1_owned_orders
           SET record = record - 'resourceScopeId' - 'bookingQualification' - 'brandId' || $2::jsonb
           WHERE order_id = $1`,
            [orderId, brandOf ? originOf(brandOf) : {}],
          );
        }

        /** The call as its current scope sees it. */
        async function current(call: Call): Promise<Call> {
          const { rows } = await pool.query<{ scopeId: string }>(
            `SELECT resource_scope_id AS "scopeId" FROM voice.session WHERE voice_session_id = $1`,
            [call.voiceSessionId],
          );
          return { ...call, ...rows[0]! };
        }

        /** Runs a tool with a capability for the call's current scope. */
        async function result(
          call: Call,
          name: VoiceAgentToolCall["name"],
          args: Record<string, unknown>,
          answer?: Awaited<ReturnType<typeof captureHistoryAnswer>>,
        ) {
          return runGatewayTool(
            await current(call),
            name,
            args,
            randomUUID().slice(0, 12),
            answer,
          );
        }
        const outcome = (
          ...input: Parameters<typeof result>
        ): Promise<string> =>
          result(...input).then(
            (value) => value.error_code ?? value.outcome,
            (error: { code?: string }) => {
              if (!error.code) throw error;
              return error.code;
            },
          );

        async function verifiedCall(scope: Scope, phone: string) {
          const call = await createVoiceSession({
            scopeId: scope.scopeId,
            brandId: scope.brandId,
            callerPhone: phone,
          });
          await completeOtpViaGateway(call, phone);
          return call;
        }

        type ToolInput = [VoiceAgentToolCall["name"], Record<string, unknown>];
        const changeOf = (booking_ref: string): ToolInput => [
          "prepare_booking_change",
          { booking_ref, changes: { passenger_instructions: "請在門口等" } },
        ];
        const cancellationOf = (booking_ref: string): ToolInput => [
          "prepare_booking_cancellation",
          { booking_ref, reason: "行程取消" },
        ];

        /** The caller heard the summary and answered yes; nothing is sent yet. */
        async function answered(call: Call, prepare: ToolInput) {
          const prepared = await result(call, ...prepare);
          expect(prepared.outcome, prepared.error_message).toBe("ok");
          const proposal_ref = String(prepared.data.proposal_ref);
          const presented = await result(call, "present_confirmation", {
            proposal_ref,
          });
          expect(presented.outcome, presented.error_message).toBe("ok");
          const answer = await captureHistoryAnswer(
            call.voiceSessionId,
            String(presented.data.confirmation_id),
          );
          return () =>
            outcome(
              call,
              "respond_to_confirmation",
              { proposal_ref, decision: "confirm" },
              answer,
            );
        }

        /** Every stored row, so a refusal can prove that it wrote none. */
        async function everyRow(db: Pick<typeof pool, "query"> = pool) {
          const { rows: tables } = await db.query<{ name: string }>(
            `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
           WHERE schemaname IN ('voice','ops','crm','admin') ORDER BY 1`,
          );
          const all: Record<string, string[]> = {};
          for (const { name } of tables) {
            const { rows } = await db.query<{ row: string }>(
              `SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`,
            );
            all[name] = rows.map(({ row }) => row);
          }
          return all;
        }

        /** Tables that differ from `before`. */
        async function changedSince(
          before: Record<string, string[]>,
          db: Pick<typeof pool, "query"> = pool,
        ) {
          const after = await everyRow(db);
          return Object.keys(after).filter(
            (name) => after[name]!.join("\n") !== before[name]!.join("\n"),
          );
        }

        const versionOf = async (orderId: string) =>
          (
            await pool.query<{ status: string; version: number }>(
              `SELECT status, aggregate_version AS version
             FROM ops.phase1_owned_orders WHERE order_id = $1`,
              [orderId],
            )
          ).rows[0];

        /** Moves the calls and their phone line to another scope. */
        const moveCalls = (from: Scope, to: Scope) =>
          pool.query(
            `WITH moved AS (
             UPDATE voice.session SET resource_scope_id = $2
             WHERE resource_scope_id = $1 RETURNING line_binding_id
           )
           UPDATE voice.line_binding SET brand_id = $3
           WHERE line_binding_id IN (SELECT line_binding_id FROM moved)`,
            [from.scopeId, to.scopeId, to.brandId],
          );
        /** Gives the same scope row, and the lines of its calls, new data. */
        const editScope = (scope: Scope, set: string) =>
          pool.query(
            `WITH edited AS (
               UPDATE voice.resource_scope SET ${set} WHERE scope_id = $1
               RETURNING scope_id, brand_id
             )
             UPDATE voice.line_binding l SET brand_id = edited.brand_id
             FROM edited JOIN voice.session s ON s.resource_scope_id = edited.scope_id
             WHERE l.line_binding_id = s.line_binding_id`,
            [scope.scopeId],
          );
        const mapTenant = (tenantId: string) =>
          `runtime_mapping = runtime_mapping || '{"tenantId":"${tenantId}"}'`;
        const revokeScope = (scope: Scope) =>
          pool.query(
            "UPDATE voice.resource_scope SET status = 'revoked' WHERE scope_id = $1",
            [scope.scopeId],
          );

        /** The row is gone, which foreign keys normally prevent. */
        async function removeScope(scope: Scope) {
          const db = await pool.connect();
          try {
            await db.query("BEGIN");
            await db.query("SET LOCAL session_replication_role = replica");
            await db.query(
              "DELETE FROM voice.resource_scope WHERE scope_id = $1",
              [scope.scopeId],
            );
            await db.query("COMMIT");
          } finally {
            db.release();
          }
        }

        /** Nothing about these orders can be read or prepared, and no row changes. */
        async function closed(call: Call, orderIds: string[], code: string) {
          const before = await everyRow();
          for (const booking_ref of orderIds)
            for (const action of [
              ["get_booking", { booking_ref }],
              changeOf(booking_ref),
              cancellationOf(booking_ref),
            ] as ToolInput[])
              expect(await outcome(call, ...action), action[0]).toBe(code);
          expect(await changedSince(before)).toEqual([]);
        }

        const sameBrand =
          "a later scope for the same brand, operating unit and tenant";
        it.each<[string, (from: Scope) => Promise<unknown>, Partial<Scope>?]>([
          [
            "another brand",
            async (from) =>
              moveCalls(from, await newScope({ ...from, brandId: "brand_b" })),
          ],
          [
            "another operating unit of the brand",
            async (from) =>
              moveCalls(
                from,
                await newScope({ ...from, operatingUnitId: "unit_b" }),
              ),
          ],
          [
            "another tenant with the same brand and operating unit",
            async (from) => {
              await revokeScope(from);
              await moveCalls(
                from,
                await newScope({ ...from, tenantId: "tenant_b" }),
              );
            },
          ],
          [
            sameBrand,
            async (from) => {
              await revokeScope(from);
              await moveCalls(from, await newScope(from));
            },
          ],
          [
            "the same scope after it was given to another tenant",
            (from) => editScope(from, mapTenant("tenant_b")),
          ],
          [
            "the same scope after it lost its tenant",
            (from) =>
              editScope(from, "runtime_mapping = runtime_mapping - 'tenantId'"),
          ],
          // A voice order has no tenant of its own.
          [
            "the same scope after it was given to another brand",
            (from) => editScope(from, `brand_id = 'brand_${randomUUID()}'`),
            { tenantId: null, operatingUnitId: null },
          ],
          [
            "the same scope after it was given to another operating unit",
            (from) => editScope(from, "operating_unit_id = 'unit_b'"),
            { tenantId: null },
          ],
          [
            "the same scope after it was given to a first operating unit",
            (from) => editScope(from, "operating_unit_id = 'unit_b'"),
            { tenantId: null, operatingUnitId: null },
          ],
          [
            "the same scope after it was given to a first tenant",
            (from) => editScope(from, mapTenant("tenant_b")),
            { tenantId: null },
          ],
        ])(
          "refuses to list, read, change or cancel them from %s",
          async (target, move, origin) => {
            const scope = await newScope(origin);
            const phone = newPhone();
            const trips = [];
            for (const shape of shapes)
              for (const prepare of [changeOf, cancellationOf])
                trips.push({
                  orderId: await storedOrder(scope, phone, shape),
                  shape,
                  prepare,
                });
            const orderIds = trips.map(({ orderId }) => orderId);
            const calls = [];
            for (const { orderId, prepare } of trips) {
              const call = await verifiedCall(scope, phone);
              const listed = await result(call, "list_bookings", {});
              expect(
                (listed.data.bookings as { booking_ref: string }[])
                  .map(({ booking_ref }) => booking_ref)
                  .sort(),
              ).toEqual([...orderIds].sort());
              calls.push({
                call,
                confirm: await answered(call, prepare(orderId)),
              });
            }

            await move(scope);
            await closed(calls[0]!.call, orderIds, "RESOURCE_NOT_ACCESSIBLE");
            for (const { call, confirm } of calls) {
              expect(await outcome(call, "list_bookings", {})).toBe(
                "IDENTITY_REQUIRED",
              );
              // The refused confirmation keeps only its own failed result.
              const before = await everyRow();
              expect(await confirm()).toBe("RESOURCE_NOT_ACCESSIBLE");
              expect(await changedSince(before)).toEqual([
                "voice.application_event",
                "voice.intent",
              ]);
            }
            for (const orderId of orderIds)
              expect(await versionOf(orderId)).toEqual({
                status: "created",
                version: 1,
              });
            // A new verification opens only orders that state the brand, unit
            // and tenant of the current scope themselves.
            const [{ call }] = calls as [(typeof calls)[0]];
            await completeOtpViaGateway(await current(call), phone);
            const open = trips
              .filter(
                ({ shape }) => target === sameBrand && shape === "brandOnly",
              )
              .map(({ orderId }) => orderId);
            const { rows: issued } = await pool.query<{ refs: string[] }>(
              `SELECT allowed_resource_refs AS refs FROM voice.identity_grant
               WHERE voice_session_id = $1 ORDER BY created_at DESC LIMIT 1`,
              [call.voiceSessionId],
            );
            expect(issued[0]!.refs.sort()).toEqual([...open].sort());
            for (const orderId of open)
              expect(
                await outcome(call, "get_booking", { booking_ref: orderId }),
              ).toBe("ok");
            await closed(
              call,
              orderIds.filter((orderId) => !open.includes(orderId)),
              "RESOURCE_NOT_ACCESSIBLE",
            );
            // The capability for the scope that the calls had also ends.
            if (!target.startsWith("the same scope"))
              await expect(
                runGatewayTool(
                  { ...calls[0]!.call, scopeId: scope.scopeId },
                  "get_booking",
                  { booking_ref: orderIds[0]! },
                  "old_scope",
                ),
              ).rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
          },
        );

        it.each(shapes)(
          "opens them again when the call returns, and commits each confirmation of a %s order once",
          async (shape) => {
            const scope = await newScope({ tenantId: null });
            const phone = newPhone();
            const orderId = await storedOrder(scope, phone, shape);
            const call = await verifiedCall(scope, phone);
            const elsewhere = await newScope();
            await moveCalls(scope, elsewhere);
            await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            await moveCalls(elsewhere, scope);

            let version = 1;
            for (const [prepare, status] of [
              // A change needs the stored qualification, which names the scope.
              ...(shape === "brandOnly"
                ? []
                : [[changeOf, "created"] as const]),
              [cancellationOf, "cancelled"] as const,
            ]) {
              const confirm = await answered(call, prepare(orderId));
              expect(await confirm()).toBe("ok");
              version += 1;
              expect(await versionOf(orderId)).toEqual({ status, version });
              // The same answer again finds the finished operation, also after
              // the call has left. The order itself stays closed there.
              for (const scopeOfCall of [scope, elsewhere]) {
                if (scopeOfCall === elsewhere)
                  await moveCalls(scope, elsewhere);
                const before = await everyRow();
                expect(await confirm()).toBe("ok");
                expect(await changedSince(before)).toEqual([]);
              }
              await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
              await moveCalls(elsewhere, scope);
            }
          },
        );

        it("keeps the orders that prove their own origin after an edit that leaves brand, operating unit and tenant alone", async () => {
          const scope = await newScope();
          const phone = newPhone();
          const named = await storedOrder(scope, phone, "named");
          const brandOnly = await storedOrder(scope, phone, "brandOnly");
          const call = await verifiedCall(scope, phone);
          const read = (booking_ref: string) =>
            outcome(call, "get_booking", { booking_ref });
          for (const orderId of [named, brandOnly])
            expect(await read(orderId)).toBe("ok");

          await editScope(
            scope,
            `version = version + 1, runtime_mapping = runtime_mapping || '{"voiceAutoRefundMaxMinor":100}'`,
          );
          expect(await read(named)).toBe("ok");
          await closed(call, [brandOnly], "RESOURCE_NOT_ACCESSIBLE");

          // A new verification proves the scope for an order that names none.
          await completeOtpViaGateway(call, phone);
          expect(await read(brandOnly)).toBe("ok");

          expect(await (await answered(call, cancellationOf(named)))()).toBe(
            "ok",
          );
          expect(await versionOf(named)).toEqual({
            status: "cancelled",
            version: 2,
          });
        });

        /** Stores exactly this brand and operating unit with the order. */
        const storeOwner = (orderId: string, owner: Record<string, unknown>) =>
          pool.query(
            `UPDATE ops.phase1_owned_orders
             SET record = record - 'brandId' - 'operatingUnitId' || $2::jsonb
             WHERE order_id = $1`,
            [orderId, owner],
          );

        it.each<[string, () => string]>([
          ["another brand", () => `brand_id = 'brand_${randomUUID()}'`],
          ["another operating unit", () => "operating_unit_id = 'unit_b'"],
        ])(
          "refuses an order that names only its scope after that scope was given to %s",
          async (_owner, set) => {
            const scope = await newScope({ tenantId: null });
            const phone = newPhone();
            const orderId = await storedOrder(scope, phone, "named");
            const call = await verifiedCall(scope, phone);
            const confirm = await answered(call, cancellationOf(orderId));
            // Orders were stored like this before.
            await storeOwner(orderId, {});
            await editScope(scope, set());
            await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            expect(await confirm()).toBe("RESOURCE_NOT_ACCESSIBLE");
            expect(await versionOf(orderId)).toEqual({
              status: "created",
              version: 1,
            });
          },
        );

        it.each<[string, string | null]>([
          ["an earlier call", null],
          ["an earlier call", "unit_a"],
          ["the call itself", "unit_a"],
        ])(
          "needs the stored brand and operating unit of an order made by %s for unit %s, also in a scope that never changed",
          async (maker, operatingUnitId) => {
            const scope = await newScope({ tenantId: null, operatingUnitId });
            const phone = newPhone();
            const { call, orderId } =
              maker === "the call itself"
                ? await callWithOwnOrder(scope)
                : {
                    orderId: await storedOrder(scope, phone, "named"),
                    call: await verifiedCall(scope, phone),
                  };
            const read = () =>
              outcome(call, "get_booking", { booking_ref: orderId });
            const { brandId } = scope;
            const receiptOf = async (brand: string) => {
              const intentId = randomUUID();
              await pool.query(
                `INSERT INTO voice.intent (intent_id, voice_session_id, action, current_draft_version)
                 VALUES ($1, $2, 'other_action', 1)`,
                [intentId, call.voiceSessionId],
              );
              await pool.query(
                `WITH named AS (
                   UPDATE ops.phase1_owned_orders
                   SET record = record || jsonb_build_object('commandId', $5::text)
                   WHERE order_id = $1
                 )
                 INSERT INTO voice.command_receipt
                   (command_id, intent_id, brand_id, call_id, action, payload_hash, status, order_id)
                 VALUES ($5::uuid, $2, $3, $4, 'create_owned_order', 'hash', 'succeeded', $1)`,
                [orderId, intentId, brand, call.callId, randomUUID()],
              );
            };
            const states = (owner: Record<string, unknown>) =>
              storeOwner(orderId, owner);

            expect(await read()).toBe("ok");
            for (const owner of [
              {},
              { brandId },
              { operatingUnitId },
              { brandId, operatingUnitId: operatingUnitId ? null : "unit_b" },
              { brandId: "brand_before", operatingUnitId },
            ]) {
              await states(owner);
              await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            }
            // The receipt of the order can state the brand, but not the unit.
            await receiptOf("brand_before");
            await states({ operatingUnitId });
            await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            await receiptOf(brandId);
            expect(await read()).toBe("ok");
            await states({});
            await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            await states({ brandId, operatingUnitId });
            expect(await read()).toBe("ok");
            expect(await versionOf(orderId)).toEqual({
              status: "created",
              version: 1,
            });
          },
        );

        it("refuses them without a usable grant, stored scope data or an active scope", async () => {
          const scope = await newScope();
          const phone = newPhone();
          const orderId = await storedOrder(scope, phone, "named");
          const call = await verifiedCall(scope, phone);
          const read = () =>
            outcome(call, "get_booking", { booking_ref: orderId });
          const sql = (text: string, value: string) => () =>
            pool.query(text, [value]);
          const grant = (set: string) =>
            sql(
              `UPDATE voice.identity_grant SET ${set} WHERE voice_session_id = $1`,
              call.voiceSessionId,
            );
          const record = (
            await pool.query<{ record: OwnedOrderRecord }>(
              "SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1",
              [orderId],
            )
          ).rows[0]!.record;

          for (const [lose, restore] of [
            [
              grant("purpose = 'refund_access'"),
              grant("purpose = 'booking_access'"),
            ],
            [
              grant("purpose = 'case_access'"),
              grant("purpose = 'booking_access'"),
            ],
            [grant("revoked_at = now()"), grant("revoked_at = NULL")],
            [
              grant("expires_at = now()"),
              grant("expires_at = now() + interval '10 minutes'"),
            ],
            [
              () => dropScopeData(orderId),
              () =>
                pool.query(
                  "UPDATE ops.phase1_owned_orders SET record = $2 WHERE order_id = $1",
                  [orderId, record],
                ),
            ],
          ] as [() => Promise<unknown>, () => Promise<unknown>][]) {
            expect(await read()).toBe("ok");
            await lose();
            await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            await restore();
          }
          expect(await read()).toBe("ok");
          await revokeScope(scope);
          await closed(call, [orderId], "VOICE_SCOPE_DENIED");
          await editScope(scope, "status = 'active'");
          expect(await read()).toBe("ok");

          const confirm = await answered(call, cancellationOf(orderId));
          await removeScope(scope);
          await closed(call, [orderId], "VOICE_SCOPE_DENIED");
          expect(await confirm()).toBe("VOICE_SCOPE_DENIED");
          expect(await versionOf(orderId)).toEqual({
            status: "created",
            version: 1,
          });
        });

        async function callWithOwnOrder(own?: Scope) {
          const scope = own ?? (await newScope({ tenantId: null }));
          const call = await createVoiceSession(scope);
          const { orderId } = await seedSameCallBoundOrder({
            session: call,
            brandId: scope.brandId,
            orderId: `ord_${randomUUID()}`,
            passengerPhone: newPhone(),
          });
          return { scope, call, orderId };
        }

        it.each<[string, (scope: Scope, orderId: string) => Promise<unknown>]>([
          [
            "the scope is given to a tenant",
            (scope) => editScope(scope, mapTenant("tenant_b")),
          ],
          [
            "the scope is given to another brand",
            (scope) => editScope(scope, `brand_id = 'brand_${randomUUID()}'`),
          ],
          [
            "the scope is given to another operating unit",
            (scope) => editScope(scope, "operating_unit_id = 'unit_b'"),
          ],
          [
            "the order loses its scope data",
            (_scope, orderId) => dropScopeData(orderId),
          ],
        ])(
          "refuses an order that the call itself made after %s",
          async (_change, change) => {
            const { scope, call, orderId } = await callWithOwnOrder();
            const confirm = await answered(call, cancellationOf(orderId));
            await change(scope, orderId);
            await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
            const before = await everyRow();
            expect(await outcome(call, "list_bookings", {})).toBe(
              "IDENTITY_REQUIRED",
            );
            expect(await confirm()).toBe("RESOURCE_NOT_ACCESSIBLE");
            expect(await changedSince(before)).toEqual([
              "voice.application_event",
              "voice.intent",
            ]);
            expect(await versionOf(orderId)).toEqual({
              status: "created",
              version: 1,
            });
          },
        );

        it("refuses an order that the call itself made before it moved", async () => {
          const { scope, call, orderId } = await callWithOwnOrder();
          const confirm = await answered(call, cancellationOf(orderId));
          const elsewhere = await newScope({ tenantId: null });

          await moveCalls(scope, elsewhere);
          await closed(call, [orderId], "RESOURCE_NOT_ACCESSIBLE");
          const before = await everyRow();
          expect(await confirm()).toBe("RESOURCE_NOT_ACCESSIBLE");
          expect(await changedSince(before)).toEqual([
            "voice.application_event",
            "voice.intent",
          ]);

          await moveCalls(elsewhere, scope);
          expect(await (await answered(call, cancellationOf(orderId)))()).toBe(
            "ok",
          );
          expect(await versionOf(orderId)).toEqual({
            status: "cancelled",
            version: 2,
          });
        });

        /** Resolves when a session of this database waits for a row lock. */
        const lockWait = () =>
          vi.waitFor(
            async () => {
              const { rows } = await pool.query(
                `SELECT 1 FROM pg_stat_activity
               WHERE datname = current_database() AND wait_event_type = 'Lock'`,
              );
              expect(rows).toHaveLength(1);
            },
            { timeout: 5_000, interval: 20 },
          );

        it.each<[string, (scope: Scope) => Promise<[string, string[]]>]>([
          [
            "the scope is given to another tenant",
            async (scope) => [
              `UPDATE voice.resource_scope SET ${mapTenant("tenant_b")} WHERE scope_id = $1`,
              [scope.scopeId],
            ],
          ],
          [
            "the scope is given to another operating unit",
            async (scope) => [
              "UPDATE voice.resource_scope SET operating_unit_id = 'unit_b' WHERE scope_id = $1",
              [scope.scopeId],
            ],
          ],
          [
            "the scope is revoked",
            async (scope) => [
              "UPDATE voice.resource_scope SET status = 'revoked' WHERE scope_id = $1",
              [scope.scopeId],
            ],
          ],
          [
            "the call moves",
            async (scope) => [
              "UPDATE voice.session SET resource_scope_id = $2 WHERE resource_scope_id = $1",
              [scope.scopeId, (await newScope()).scopeId],
            ],
          ],
        ])(
          "refuses a confirmation that waits while %s",
          async (_change, changeOfScope) => {
            const scope = await newScope();
            const phone = newPhone();
            const orderId = await storedOrder(scope, phone, "named");
            const call = await verifiedCall(scope, phone);
            const confirm = await answered(call, cancellationOf(orderId));
            const change = await changeOfScope(scope);
            const other = await pool.connect();
            try {
              await other.query("BEGIN");
              await other.query(...change);
              const confirmed = confirm();
              await lockWait();
              await other.query("COMMIT");
              expect(await confirmed).toBe("RESOURCE_NOT_ACCESSIBLE");
            } finally {
              other.release();
            }
            expect(await versionOf(orderId)).toEqual({
              status: "created",
              version: 1,
            });
          },
        );

        it("lets a confirmed cancellation finish before a scope change that starts during it", async () => {
          const scope = await newScope();
          const phone = newPhone();
          const orderId = await storedOrder(scope, phone, "named");
          const call = await verifiedCall(scope, phone);
          const confirm = await answered(call, cancellationOf(orderId));
          // Holds the commit at the order row, after the authorization check.
          const holder = await pool.connect();
          const other = await pool.connect();
          try {
            await holder.query("BEGIN");
            await holder.query(
              "SELECT 1 FROM ops.phase1_owned_orders WHERE order_id = $1 FOR UPDATE",
              [orderId],
            );
            const confirmed = confirm();
            await lockWait();
            await other.query("SET lock_timeout = '300ms'");
            await expect(
              other.query(
                "UPDATE voice.resource_scope SET status = 'revoked' WHERE scope_id = $1",
                [scope.scopeId],
              ),
            ).rejects.toMatchObject({ code: "55P03" });
            await holder.query("COMMIT");
            expect(await confirmed).toBe("ok");
          } finally {
            await other.query("RESET lock_timeout");
            other.release();
            holder.release();
          }
          await revokeScope(scope);
          expect(await versionOf(orderId)).toEqual({
            status: "cancelled",
            version: 2,
          });
        });

        /** A taxi that the call books through the production ports. */
        async function bookedTaxi(h: ReturnType<typeof createJourneyHarness>) {
          const session = await h.seedSession();
          const access = new VoiceBookingAuthorizationService(
            h.repository,
            h.orders,
          );
          async function context() {
            const ctx = h.makeCtx(session, randomUUID());
            const now = (await h.repository.findSessionById(session.sid))!;
            Object.assign(ctx.trustedContext, {
              sessionVersion: now.sessionVersion,
              inputEpoch: now.inputEpoch,
            });
            ctx.authorizedOrderIds = await access.listAuthorizedOrderIds(
              session.sid,
              session.scopeId,
            );
            return ctx;
          }
          const task_ref = randomUUID();
          async function stop(field: "pickup" | "dropoff", lat: number) {
            const place = h.place(`Synthetic ${field}`, lat, 121.525);
            const saved = await h.repository.upsertLocationTask({
              voiceSessionId: session.sid,
              taskRef: task_ref,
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
            return saved!.locationRef!;
          }
          const stops = {
            pickup_location_ref: await stop("pickup", 25.055),
            dropoff_location_ref: await stop("dropoff", 25.0375),
          };
          const prepared = await h.ports.executeToolCall(
            {
              name: "prepare_booking",
              args: {
                task_ref,
                ...stops,
                timing: { mode: "on_demand" },
                passenger_count: 1,
                product_preference: "ordinary_taxi",
              },
            },
            await context(),
          );
          expect(prepared.outcome, prepared.error_message).toBe("ok");
          const proposal_ref = String(prepared.data.proposal_ref);
          const shown = await h.ports.executeToolCall(
            { name: "present_confirmation", args: { proposal_ref } },
            await context(),
          );
          const confirmationId = String(shown.data.confirmation_id);
          const answer = await captureR03CallerEvidence(
            session.sid,
            confirmationId,
            (playback) =>
              h.confirmation.markProposalReadbackCompleted({
                voiceSessionId: session.sid,
                confirmationId,
                ...playback,
              }),
          );
          const ctx = await context();
          Object.assign(ctx.trustedContext, answer);
          const created = await h.ports.executeToolCall(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref, decision: "confirm" },
            },
            ctx,
          );
          expect(created.outcome, created.error_message).toBe("ok");
          const { intentId, operationRef } =
            (await h.repository.findProposalByRef(proposal_ref))!;
          return {
            keys: {
              session,
              original: { intentId, operationRef },
              originalOrderId: String(created.data.booking_ref),
              leaseEpoch: 1,
            },
            stops,
            context,
          };
        }

        // The caller confirms the cancellation first and the new order second.
        // Either answer may arrive after the scope was given to another unit, or
        // belong to a pair from before proposals named the owner of their scope.
        it.each([
          ["cancellation", "names no owner", "CAPABILITY_UNAVAILABLE"],
          ["cancellation", "changed hands", "RESOURCE_NOT_ACCESSIBLE"],
          ["new order", "names no owner", "RESOURCE_NOT_ACCESSIBLE"],
          ["new order", "changed hands", "RESOURCE_NOT_ACCESSIBLE"],
        ])(
          "refuses the confirmed %s of a rebooking whose new order %s",
          async (step, how, code) => {
            const h = createJourneyHarness();
            try {
              await h.open();
              const taxi = await bookedTaxi(h);
              const { session, originalOrderId } = taxi.keys;
              const execute = h.ports.executeToolCall.bind(h.ports);

              const spoil = async () => {
                if (how !== "names no owner")
                  return h
                    .read()
                    .query(
                      "UPDATE voice.resource_scope SET operating_unit_id = 'unit_b' WHERE scope_id = $1",
                      [session.scopeId],
                    );
                const { rows } = await h.read().query(
                  `SELECT proposal_id AS id, payload FROM voice.proposal
                   WHERE voice_session_id = $1 AND payload ?| ARRAY['rebook', 'replacementHash']
                   ORDER BY payload ? 'replacementHash'`,
                  [session.sid],
                );
                expect(rows).toHaveLength(2);
                const [{ payload: plan }, { payload: cancellation }] = rows;
                expect(cancellation.replacementHash).toBe(
                  computePayloadHash(plan),
                );
                expect(plan.scopeOwner).toEqual({
                  brandId: session.brandId,
                  operatingUnitId: null,
                });
                delete plan.scopeOwner;
                cancellation.replacementHash = computePayloadHash(plan);
                for (const { id, payload } of rows)
                  await h.read().query(
                    `WITH stored AS (
                       UPDATE voice.proposal SET payload = $2, payload_hash = $3
                       WHERE proposal_id = $1 RETURNING proposal_id
                     )
                     UPDATE voice.confirmation c SET snapshot_hash = $3
                     FROM stored WHERE c.proposal_id = stored.proposal_id`,
                    [id, payload, computePayloadHash(payload)],
                  );
              };

              let refusal: unknown;
              async function refused(
                ...[call, ctx]: Parameters<typeof h.ports.executeToolCall>
              ) {
                await spoil();
                const before = await everyRow(h.read());
                const { error_code } = await execute(call, ctx);
                refusal = [error_code, await changedSince(before, h.read())];
              }

              if (step === "cancellation") {
                const answered = new Error("the cancellation was answered");
                vi.spyOn(h.ports, "executeToolCall").mockImplementation(
                  async (call, ctx) => {
                    if (call.name !== "respond_to_confirmation")
                      return execute(call, ctx);
                    await refused(call, ctx);
                    throw answered;
                  },
                );
                await expect(prepareAssignedRebook(h, taxi)).rejects.toBe(
                  answered,
                );
              } else {
                const { pair, answer } = await prepareAssignedRebook(h, taxi);
                const { proposal_ref } = pair.replacement.proposal;
                await refused(
                  {
                    name: "respond_to_confirmation",
                    args: { proposal_ref, decision: "confirm" },
                  },
                  await answer(),
                );
              }
              expect(refusal).toEqual([
                code,
                [
                  "voice.application_event",
                  "voice.confirmation",
                  "voice.intent",
                  "voice.proposal",
                  "voice.session",
                ],
              ]);

              const { rows: orders } = await h
                .read()
                .query(
                  "SELECT order_id, status, aggregate_version AS version FROM ops.phase1_owned_orders WHERE call_id = $1",
                  [session.callId],
                );
              expect(orders).toEqual([
                step === "cancellation"
                  ? {
                      order_id: originalOrderId,
                      status: "assigned",
                      version: 1,
                    }
                  : {
                      order_id: originalOrderId,
                      status: "cancelled",
                      version: 2,
                    },
              ]);
            } finally {
              await h.close();
            }
          },
        );
      },
    );
  },
);
