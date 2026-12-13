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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";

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
    async transaction<T>(work: (tx: Parameters<OtpStore["transaction"]>[0] extends (tx: infer X) => unknown ? X : never) => Promise<T>) {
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
      new VoiceHandoffToolPorts(repository, {} as never),
      undefined,
      undefined,
      {
        sessions: {} as never,
        sessionRepository,
        contacts: {} as never,
        repository,
        drafts: {} as never,
        confirmation: {} as never,
        credential: "r03-history-order-auth",
      },
      undefined,
      undefined,
      {
        ownedMobility: owned,
        otp: otpService,
      },
    );

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = randomBytes(
        32,
      ).toString("base64");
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
      createdAt?: string;
      updatedAt?: string;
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
      const qualification: BookingQualification = {
        resourceScopeId: input.scopeId,
        scopeVersion: 1,
        runtimeProfileCode: "ordinary_taxi" as const,
        serviceProductCode: "taxi_realtime" as const,
        requestedAt: now,
        timeZone: "Asia/Taipei" as const,
        timingMode: "on_demand" as const,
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
          serviceProductType: "taxi_realtime" as const,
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
        status: "created",
        createdAt: now,
        updatedAt,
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

    async function runGatewayTool(
      session: { voiceSessionId: string; scopeId: string },
      name: VoiceAgentToolCall["name"],
      args: Record<string, unknown>,
      execRef: string,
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
        domainPorts,
        {
          headers: { authorization: `Bearer ${issued.token}` },
          deadline: Date.now() + 20_000,
          signal: new AbortController().signal,
        },
      );
      const trustedContext: TrustedExecutionContext = {
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: session.scopeId,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: 1,
        providerConnectionGeneration: 1,
        providerResponseId: `resp_${execRef}`,
        providerCallId: `call_${execRef}`,
        executionRef: execRef,
        sourceUtteranceRefs: ["utt_1"],
        inputEpoch: 1,
        lastProcessedInputSequence: 1,
      };
      return gateway.executeToolCall({
        toolCall: voiceAgentToolCallSchema.parse({ name, args }),
        trustedContext,
      });
    }

    async function completeOtpViaGateway(
      session: { voiceSessionId: string; scopeId: string },
      phone: string,
      purpose: "booking_access" | "callback_contact" = "booking_access",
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

    it("enforces booker vs passenger ownership in PostgreSQL", async () => {
      const brand = `brand_own_${randomUUID().slice(0, 8)}`;
      const scope = await createScope({ brandId: brand });
      const bookerPhone = "0922000111";
      const passengerPhone = "0922000222";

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

      const sessionBooker = await createVoiceSession({ scopeId: scope, brandId: brand });
      await completeOtpViaGateway(
        sessionBooker,
        bookerPhone,
        "booking_access",
        "booker",
      );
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
      const deniedPaxOwn = await runGatewayTool(
        sessionBooker,
        "get_booking",
        { booking_ref: passengerOwn.orderId },
        "denied_pax_own",
      );
      expect(deniedPaxOwn.outcome).toBe("rejected");
      expect(deniedPaxOwn.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

      const sessionPax = await createVoiceSession({ scopeId: scope, brandId: brand });
      await completeOtpViaGateway(
        sessionPax,
        passengerPhone,
        "booking_access",
        "pax",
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

      const session = await createVoiceSession({ scopeId: scope, brandId: brand });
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
  },
);
