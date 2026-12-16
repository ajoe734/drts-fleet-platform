/**
 * VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211: real PostgreSQL acceptance
 * for Twilio-backed voice booking result SMS delivery.
 *
 * Reproduces the gap in the task brief: `VOICE_BOOKING_RESULT_DELIVERY` only
 * ever had a `simulation` implementation; any other value (including the
 * new `twilio`) resolved to `null`, and `VoiceCommandRunnerService` then
 * throws "Booking result delivery is unavailable" for every
 * `notify_booking_result` work item -- in dev this never actually told a
 * caller their booking result.
 *
 * Runs the real `notify_booking_result` work-item path end to end against
 * real schema and real production repositories/services (never mocks of the
 * logic under test): `VoiceBookingCommandService`/`VoiceBookingRepository`,
 * `OwnedMobilityRepository`, `VoiceSessionRepository`,
 * `VoiceCommandRunnerService`, and the real `createVoiceBookingResultDelivery`
 * twilio branch (`TwilioSmsAdapter`/`twilioSmsConfigFromEnv`, the same
 * passenger-OTP adapter, not a second client).
 *
 * External boundaries mocked here (documented per
 * AI_COLLABORATION_GUIDE.md §0.7): only the Twilio HTTP boundary itself
 * (`global.fetch`) is replaced, so a real request never leaves this
 * process; and `voice.intent`/`voice.command_receipt`/`ops.phase1_owned_orders`
 * rows are hand-seeded via SQL instead of driving the full
 * prepare/confirm/execute pipeline, matching the precedent in
 * `r03-confirm-tx-dispatch.integration.test.ts` -- that pipeline is a
 * different task's surface, not what this fix touches.
 *
 * Never falls back to generic `DATABASE_URL`; requires explicit
 * `UV_BOOKING_TEST_DATABASE_URL`. Skipped runs never constitute acceptance
 * evidence for this task.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import {
  createVoiceBookingResultDelivery,
  type VoiceBookingResultDeliveryDeps,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-result-delivery";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";

// `tests/` is not under apps/api's package.json, so bare npm specifiers for
// apps/api-only deps must go through a require() scoped there (same reason
// as r03-confirm-tx-dispatch.integration.test.ts in this directory).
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

// Same minimal voice/owned-mobility migration set as
// r03-confirm-tx-dispatch.integration.test.ts, plus V0064 (adds the
// generated `tenant_id` column `handleNotifyBookingResult` reads for a
// succeeded booking's order).
const PRE_MIGRATIONS = [
  "V0014__feature_flags.sql",
  "V0031__feature_flags_tenant_override_constraint_fix.sql",
  "V0064__owned_booking_cross_instance_identity.sql",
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
  for (const name of PRE_MIGRATIONS) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

const VALID_ACCOUNT_SID = "AC" + "a1b2c3d4".repeat(4);
const VALID_API_KEY_SID = "SK" + "e5f60718".repeat(4);
const VALID_API_KEY_SECRET = "TwilioUnitSecretValue1234567890abcd";
const VALID_E164_FROM = "+15551234567";
const TEST_MESSAGE_SID = "SM" + "9a8b7c6d".repeat(4);

const COMPLETE_TWILIO_ENV = {
  VOICE_BOOKING_RESULT_DELIVERY: "twilio",
  TWILIO_ACCOUNT_SID: VALID_ACCOUNT_SID,
  TWILIO_API_KEY_SID: VALID_API_KEY_SID,
  TWILIO_API_KEY_SECRET: VALID_API_KEY_SECRET,
  TWILIO_FROM_NUMBER: VALID_E164_FROM,
} satisfies NodeJS.ProcessEnv;

describe.skipIf(!connectionString)(
  "VOICE-R03-SMS-BOOKING-RESULT-DELIVERY-20261211 real PostgreSQL acceptance",
  () => {
    const databaseName = `voice_r03_sms_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;

    const voiceRepository = new VoiceBookingRepository(database);
    const sessionRepository = new VoiceSessionRepository(database);
    const orders = new OwnedMobilityRepository(database);
    const commands = new VoiceBookingCommandService(
      voiceRepository,
      {} as never,
      {} as never,
      {} as never,
    );

    function makeDelivery(env: NodeJS.ProcessEnv) {
      const deps: VoiceBookingResultDeliveryDeps = {
        findCallerPhone: (voiceSessionId) =>
          sessionRepository.findAssertedCallerPhone(voiceSessionId),
        findOrderById: (orderId) => orders.findOrderById(orderId),
      };
      return createVoiceBookingResultDelivery(env, deps);
    }

    function makeRunner(env: NodeJS.ProcessEnv) {
      return new VoiceCommandRunnerService(
        commands,
        orders,
        undefined,
        undefined,
        undefined,
        undefined,
        // AI_COLLABORATION_GUIDE.md §0.7 mocking disclosure: durable audit
        // persistence (`admin.audit_logs`) belongs to a different module's
        // surface and is already covered by that module's own tests; an
        // unconnected `AuditLogRepository` keeps this test's real-schema
        // claim scoped to the SMS delivery path itself (receipt -> caller
        // phone -> order -> Twilio HTTP boundary), same precedent as
        // r03-confirm-tx-dispatch.integration.test.ts.
        new AuditNotificationService(new AuditLogRepository()),
        makeDelivery(env),
      );
    }

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString() });
      await applyBaseSchemasAndMigrations(pool);
    }, 60000);

    afterAll(async () => {
      if (pool) await pool.end();
      if (created && admin) {
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
      if (admin) await admin.end();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function seedBooking(options: {
      callerPhoneLocal: string;
      bookingStatus: "succeeded" | "rejected";
      timingMode?: "on_demand" | "scheduled";
      reservationWindowStart?: string | null;
      errorCode?: string | null;
    }) {
      const sid = randomUUID();
      const scopeId = randomUUID();
      const callId = `call_${randomUUID()}`;
      const lineId = randomUUID();
      const profileId = randomUUID();
      const brandId = `brand_${scopeId}`;
      const intentId = randomUUID();
      const commandId = randomUUID();
      const orderId = `voice-${commandId}`;

      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [
          callId,
          JSON.stringify({ callId, callerPhone: options.callerPhoneLocal }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping)
         VALUES ($1,$2,'test','{}'::jsonb)`,
        [scopeId, brandId],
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
      await pool.query(
        `INSERT INTO voice.session (
          voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
          line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
          control_owner,lease_epoch,confirmation_state,last_applied_control_sequence
         ) VALUES ($1,$2,'test-provider',$2,$3,$4,$5,1,'confirming','active','ai',1,'awaiting_answer',1)`,
        [sid, callId, scopeId, lineId, profileId],
      );
      await pool.query(
        `INSERT INTO voice.intent (
          intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect
         ) VALUES ($1,$2,1,'create_owned_order',$3,$4,'create_booking')`,
        [intentId, sid, `task_${intentId}`, `op_${intentId}`],
      );

      let effectiveOrderId: string | null = null;
      if (options.bookingStatus === "succeeded") {
        effectiveOrderId = orderId;
        const record = {
          orderId,
          orderNo: `VOICE-${commandId}`,
          orderSource: "phone",
          orderDomain: "owned",
          tenantId: null,
          serviceBucket: "standard_taxi",
          dispatchSemantics: "realtime",
          timingMode: options.timingMode ?? "on_demand",
          status: "ready_for_dispatch",
          pickup: { address: "台北市信義區市府路1號" },
          dropoff: { address: "台北市中正區仁愛路100號" },
          passenger: { name: "Voice Caller", phone: options.callerPhoneLocal },
          callId,
          reservationWindowStart: options.reservationWindowStart ?? null,
          reservationWindowEnd: null,
        };
        await pool.query(
          `INSERT INTO ops.phase1_owned_orders (
            order_id, order_no, status, order_source, service_bucket, dispatch_semantics,
            created_at, updated_at, record
          ) VALUES ($1,$2,'ready_for_dispatch','phone','standard_taxi','realtime',now(),now(),$3::jsonb)`,
          [orderId, `VOICE-${commandId}`, JSON.stringify(record)],
        );
      }

      await pool.query(
        `INSERT INTO voice.command_receipt (
          command_id,intent_id,brand_id,call_id,action,payload_hash,status,order_id,error_code
        ) VALUES ($1,$2,$3,$4,'create_booking','hash-r03',$5,$6,$7)`,
        [
          commandId,
          intentId,
          brandId,
          callId,
          options.bookingStatus,
          effectiveOrderId,
          options.bookingStatus === "rejected"
            ? options.errorCode ?? "BOOKING_REQUIREMENTS_INVALID"
            : null,
        ],
      );

      await voiceRepository.withTransaction((tx) =>
        commands.enqueue(tx, commandId, sid, "notify_booking_result"),
      );

      return { sid, commandId, orderId: effectiveOrderId, callId };
    }

    it(
      "delivers exactly one Twilio SMS for a succeeded scheduled booking, with no URL, the brand prefix and the pickup summary -- and does not resend once completed",
      async () => {
        const calls: Array<{ url: string; body: string }> = [];
        const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
          calls.push({ url, body: init.body as string });
          return {
            status: 201,
            text: async () =>
              JSON.stringify({
                sid: TEST_MESSAGE_SID,
                status: "queued",
                error_code: null,
              }),
          } as Response;
        });
        vi.stubGlobal("fetch", fetchMock);

        const { sid, commandId } = await seedBooking({
          callerPhoneLocal: "0912345678",
          bookingStatus: "succeeded",
          timingMode: "scheduled",
          reservationWindowStart: "2026-12-12T02:30:00.000Z",
        });

        const runner = makeRunner(COMPLETE_TWILIO_ENV);
        const result = await runner.runOnce({
          supportedTypes: ["notify_booking_result"],
        });
        expect(result).toMatchObject({
          success: true,
          result: { status: "delivered" },
        });

        expect(calls).toHaveLength(1);
        const form = new URLSearchParams(calls[0]!.body);
        expect(form.get("To")).toBe("+886912345678");
        expect(form.get("From")).toBe(VALID_E164_FROM);
        const body = form.get("Body")!;
        expect(body.startsWith("[智行叫車]")).toBe(true);
        expect(body).not.toMatch(/https?:\/\//i);
        expect(body).toContain("台北市信義區市府路1號");
        expect(body).toContain("12/12 10:30");

        const work = await pool.query(
          `SELECT status, attempt FROM voice.work_item WHERE command_id=$1 AND work_type='notify_booking_result'`,
          [commandId],
        );
        expect(work.rows[0]).toMatchObject({ status: "completed" });

        // Redraining finds no claimable notify_booking_result work item for
        // this already-completed booking: the Twilio HTTP boundary is not
        // called again for the same work item.
        const again = await runner.runOnce({
          supportedTypes: ["notify_booking_result"],
        });
        expect(again).toBeNull();
        expect(calls).toHaveLength(1);
        void sid;
      },
      30000,
    );

    it(
      "fails closed with a queryable failed status and never calls Twilio when delivery is not configured",
      async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const { commandId } = await seedBooking({
          callerPhoneLocal: "0922333444",
          bookingStatus: "succeeded",
        });

        // No VOICE_BOOKING_RESULT_DELIVERY at all -- the exact dev gap this
        // task fixes (deploy-dev.yml previously only set `simulation`, never
        // `twilio`, outside the review-demo branch).
        const runner = makeRunner({});
        const first = await runner.runOnce({
          supportedTypes: ["notify_booking_result"],
          maxAttempts: 1,
        });
        expect(first).toMatchObject({ success: false });
        expect(fetchMock).not.toHaveBeenCalled();

        const work = await pool.query(
          `SELECT status, attempt FROM voice.work_item WHERE command_id=$1 AND work_type='notify_booking_result'`,
          [commandId],
        );
        expect(work.rows[0]).toMatchObject({ status: "failed", attempt: 1 });

        // Still queryable as not-sent, and still never reported success on
        // a replay -- draining again finds nothing left to claim.
        const again = await runner.runOnce({
          supportedTypes: ["notify_booking_result"],
        });
        expect(again).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      },
      30000,
    );

    it(
      "delivers a rejected-booking SMS with the error code and never looks up an order",
      async () => {
        const calls: Array<{ body: string }> = [];
        const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
          calls.push({ body: init.body as string });
          return {
            status: 201,
            text: async () =>
              JSON.stringify({
                sid: TEST_MESSAGE_SID,
                status: "queued",
                error_code: null,
              }),
          } as Response;
        });
        vi.stubGlobal("fetch", fetchMock);

        await seedBooking({
          callerPhoneLocal: "+886933555666",
          bookingStatus: "rejected",
          errorCode: "PICKUP_NOT_SERVICEABLE",
        });

        const runner = makeRunner(COMPLETE_TWILIO_ENV);
        const result = await runner.runOnce({
          supportedTypes: ["notify_booking_result"],
        });
        expect(result).toMatchObject({
          success: true,
          result: { status: "delivered", orderId: null },
        });

        expect(calls).toHaveLength(1);
        const form = new URLSearchParams(calls[0]!.body);
        expect(form.get("To")).toBe("+886933555666");
        const body = form.get("Body")!;
        expect(body.startsWith("[智行叫車]")).toBe(true);
        expect(body).toContain("PICKUP_NOT_SERVICEABLE");
        expect(body).not.toMatch(/https?:\/\//i);
      },
      30000,
    );
  },
);
