// VCS-COMPOSE-001: hosted-DB evidence that the V0147 cutover actually holds
// for the single formal entry this task composes -- not a re-derivation of
// F05/F06/F09 (owned by VCS-BOOK-001/VCS-ORDERCORE-001/VCS-CHANGE-001, see
// their own tests/unit/voice-customer-service/*.test.ts), but the specific
// "compose_scoped_behavior" / "hosted_cutover_two_orders_and_existing_callers"
// / "formal_callcenter_multi_resource_projection" required_acceptance keys:
// a real voice_session with two distinct AI-bound orders resolves through
// the real production `resolveVoiceOrderFence` + `CallcenterService` without
// the dropped `uq_voice_intent_session_create` / `uq_phase1_owned_orders_call_id`
// constraints firing, while an ordinary single-order caller keeps its
// pre-cutover protection against being rebound to a different order.
//
// Boundary that is disclosed, not hidden: the first order is produced by the
// real `VoiceBookingCommandService.accept` -> `VoiceCommandRunnerService.execute`
// pipeline (the same path tests/integration/unattended-voice-postgres
// .integration.test.ts's Case 2.6 already proves end to end). The second
// order is NOT a second live command replay -- it is a structural clone of
// that first, already-constraint-satisfying `ops.phase1_owned_orders` row
// (via `jsonb_populate_record`, so this file never needs to hardcode that
// table's real column list) with `order_id`/`order_no`/`voice_intent_id`
// overridden (the latter via the JSON `record` field those columns are
// `GENERATED ALWAYS ... STORED` from -- see `addSecondBoundOrder` below),
// plus a matching `voice.intent`/`voice.command_receipt` pair. The logic
// under test here -- the fence, the repository reads, and
// CallcenterService's linking guard -- is the real production code; only
// the *second* command's own business-rule execution is substituted.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LinkCallOrderCommand } from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import {
  VoiceBookingCommandService,
  type CommitVoiceBooking,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { resolveVoiceOrderFence } from "../../../apps/api/src/modules/voice-booking/voice-order-fence";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { voiceSnapshotHash } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { voiceCommandFixture } from "../../support/voice-booking-command-fixture";

// Same acceptance requirement as tests/integration/uv-exec-015/024: an
// explicit isolated test database, never a fallback to generic DATABASE_URL.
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

// A skipped suite is explicitly NOT hosted_cutover_two_orders_and_existing_callers
// evidence for candidate acceptance (mirrors tests/integration/uv-exec-015's own
// comment) -- the CI step added for this task in ci-integ.yml's `integration`
// job sets UV_BOOKING_TEST_DATABASE_URL and gates on zero `numPendingTests`.
describe.skipIf(!connectionString)(
  "VCS-COMPOSE-001 hosted cutover: two orders per call and existing single-order callers",
  () => {
    const databaseName = `voice_compose_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;

    const repository = new VoiceBookingRepository(database);
    const orders = new OwnedMobilityRepository(database);

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString() });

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

      // Exact same curated migration order already proven (and required) to
      // bring V0147 up cleanly in tests/integration/unattended-voice-postgres
      // .integration.test.ts's own beforeAll -- reused verbatim rather than
      // re-derived, since every ALTER in this chain is additive/idempotent
      // (`ADD COLUMN IF NOT EXISTS`) and does not depend on the audit-log or
      // recording migrations that file also loads for its own, unrelated cases.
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
      ]) {
        await pool.query(migration(name));
      }

      await pool.query(
        "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
      );
    });

    afterAll(async () => {
      if (pool) await pool.end();
      if (created && admin) {
        await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      }
      if (admin) await admin.end();
    });

    // Seeds one real voice.session + a confirmed, ready-to-accept intent and
    // returns everything `VoiceBookingCommandService.accept` needs -- the
    // same row shapes as tests/integration/unattended-voice-postgres
    // .integration.test.ts's own `seedVoiceFixture`, duplicated here (test
    // infra, not product code) because that file's helper is a private
    // closure this task's write_scopes does not include editing.
    async function seedBoundSession() {
      const f = voiceCommandFixture();
      const lineId = randomUUID();
      const profileId = randomUUID();
      const eventId = randomUUID();
      const snapshotHash = voiceSnapshotHash(f.snapshot);

      await pool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [f.callId, JSON.stringify({ callId: f.callId })],
      );
      await pool.query(
        `INSERT INTO voice.resource_scope (scope_id,brand_id,granted_by,runtime_mapping)
         VALUES ($1,$2,'test',$3::jsonb)`,
        [
          f.scopeId,
          f.authority.brandId,
          JSON.stringify({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,$2,$3,$4,'test')`,
        [lineId, f.authority.providerAccountId, f.callId, f.authority.brandId],
      );
      await pool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [profileId],
      );
      await pool.query(
        `INSERT INTO voice.session (
          voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
          line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
          lease_epoch,confirmation_state,last_applied_control_sequence
         ) VALUES ($1,$2,$3,$2,$4,$5,$6,1,'confirming','active',1,'accepted',1)`,
        [
          f.request.voiceSessionId,
          f.callId,
          f.authority.providerAccountId,
          f.scopeId,
          lineId,
          profileId,
        ],
      );
      await pool.query(
        "INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action) VALUES ($1,$2,1,'create_owned_order')",
        [f.request.intentId, f.request.voiceSessionId],
      );
      await pool.query(
        `INSERT INTO voice.draft_revision (intent_id,draft_version,slots,canonical_snapshot,snapshot_hash)
         VALUES ($1,1,'{}',$2::jsonb,$3)`,
        [f.request.intentId, JSON.stringify(f.snapshot), snapshotHash],
      );
      await pool.query(
        `INSERT INTO voice.session_event (
          event_id,voice_session_id,source,provider_account_id,source_event_id,
          occurred_at,sequence,lease_epoch,event_type,payload
         ) VALUES ($1,$2,'test',$3,$4,now(),1,1,'dtmf','{}')`,
        [eventId, f.request.voiceSessionId, f.authority.providerAccountId, eventId],
      );
      await pool.query(
        `INSERT INTO voice.recording_checkpoint (
          checkpoint_id,call_id,recording_id,manifest_version,manifest,
          manifest_hash,coverage,policy_version,verified_at
         ) VALUES ($1,$2,$2,1,'{}','manifest-hash',$3::jsonb,'policy',now())`,
        [
          f.checkpointId,
          f.callId,
          JSON.stringify({ snapshotHash, readbackPlaybackId: f.playbackId }),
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
          snapshotHash,
          f.playbackId,
          eventId,
          f.checkpointId,
          f.expiry,
        ],
      );

      const access = {
        authorizeRead: async () => f.authority,
        authorizeAccept: async () => f.authority,
        credentialForCommand: async () => "command-scoped-test-credential",
      };
      const makeEvidence = (repo: VoiceBookingRepository) => ({
        requireCheckpoint: async () =>
          repo.findRecordingCheckpointById(f.checkpointId),
      });
      const products = {
        getRuntimeServiceProductByType: () => ({
          active: true,
          timing: "realtime",
          updatedAt: "product-v1",
        }),
        assertRuntimeProfileServiceProductActive: () => ({
          updatedAt: "policy-v1",
        }),
      };
      const areas = { evaluate: () => f.snapshot.bookingQualification.serviceArea };

      const request: CommitVoiceBooking = { ...f.request, snapshotHash };

      const cmd = new VoiceBookingCommandService(
        repository,
        makeEvidence(repository) as never,
        products as never,
        areas as never,
        access as never,
      );
      const runner = new VoiceCommandRunnerService(cmd, orders);

      const accepted = await cmd.accept("test-cred", request);
      const result = await runner.execute(accepted.commandId);
      if (result.status !== "succeeded" || !result.orderId) {
        throw new Error(
          `fixture setup expected a succeeded order, got ${JSON.stringify(result)}`,
        );
      }

      return {
        callId: f.callId,
        voiceSessionId: f.request.voiceSessionId,
        brandId: f.authority.brandId,
        firstIntentId: f.request.intentId,
        firstOrderId: result.orderId,
      };
    }

    // Structurally clones the already-constraint-satisfying first order row
    // (see file header) and binds it to a brand-new intent + succeeded
    // receipt on the SAME voice_session/call -- this is the literal cutover
    // shape V0147 exists to allow: a second `create_owned_order` intent and a
    // second bound order for one voice_session_id / call_id, which the old
    // `uq_voice_intent_session_create` and `uq_phase1_owned_orders_call_id`
    // unique indexes (both dropped by V0147, applied above) would have
    // rejected.
    async function addSecondBoundOrder(session: {
      callId: string;
      voiceSessionId: string;
      brandId: string;
      firstOrderId: string;
    }) {
      const secondIntentId = randomUUID();
      const secondOrderId = randomUUID();
      const secondOrderNo = `clone-${secondOrderId}`;

      // ops.phase1_owned_orders carries several `GENERATED ALWAYS ... STORED`
      // columns derived from `record` (call_id, voice_intent_id,
      // booking_actor_type, customer_confirmation_id, recording_evidence_ref,
      // aggregate_version -- see V0088/V0089), and Postgres rejects an
      // explicit INSERT value for any of them, even the value it would
      // itself derive. `SELECT *` pulls those columns into the target list
      // too, so build it from `information_schema` instead -- only the real
      // columns `OwnedMobilityRepository.insertVoiceOrder` itself writes --
      // and override `voiceIntentId`/`orderId`/`orderNo` inside `record`
      // (camelCase, matching the GENERATED expression's JSON path) rather
      // than the generated snake_case columns, which the override must flow
      // through to take effect at all.
      const { rows: columnRows } = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'ops' AND table_name = 'phase1_owned_orders'
           AND is_generated = 'NEVER'
         ORDER BY ordinal_position`,
      );
      const columnList = columnRows
        .map((r) => `"${r.column_name}"`)
        .join(", ");

      await pool.query(
        `INSERT INTO ops.phase1_owned_orders (${columnList})
         SELECT ${columnList} FROM jsonb_populate_record(
           null::ops.phase1_owned_orders,
           (
             SELECT to_jsonb(o) || jsonb_build_object(
               'order_id', $2::text,
               'order_no', $4::text,
               'record', o.record || jsonb_build_object(
                 'orderId', $2::text,
                 'orderNo', $4::text,
                 'voiceIntentId', $3::text
               )
             )
             FROM ops.phase1_owned_orders o
             WHERE o.order_id = $1
           )
         )`,
        [session.firstOrderId, secondOrderId, secondIntentId, secondOrderNo],
      );
      await pool.query(
        "INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action,bound_order_id,status) VALUES ($1,$2,1,'create_owned_order',$3,'succeeded')",
        [secondIntentId, session.voiceSessionId, secondOrderId],
      );
      await pool.query(
        `INSERT INTO voice.command_receipt (
          command_id,intent_id,brand_id,call_id,action,payload_hash,status,order_id
         ) VALUES ($1,$2,$3,$4,'create_owned_order','test-payload-hash','succeeded',$5)`,
        [randomUUID(), secondIntentId, session.brandId, session.callId, secondOrderId],
      );

      return { secondIntentId, secondOrderId };
    }

    it("resolveVoiceOrderFence returns both orders bound to one call once a second create_owned_order intent lands (V0147 cutover)", async () => {
      const session = await seedBoundSession();
      const { secondOrderId } = await addSecondBoundOrder(session);

      const outcome = await resolveVoiceOrderFence(repository, session.callId);

      expect(outcome.kind).toBe("bound");
      if (outcome.kind !== "bound") throw new Error("unreachable");
      expect([...outcome.orderIds].sort()).toEqual(
        [session.firstOrderId, secondOrderId].sort(),
      );
    });

    it("CallcenterService.linkOrderToExistingSession projects both AI-bound orders onto the human-facing call session (formal_callcenter_multi_resource_projection)", async () => {
      const session = await seedBoundSession();
      const { secondOrderId } = await addSecondBoundOrder(session);

      const callcenterService = new CallcenterService(
        new AuditNotificationService(),
        undefined,
        repository,
      );
      callcenterService.upsertExternalSession({ callId: session.callId });

      await callcenterService.linkOrderToExistingSession(session.callId, {
        orderId: session.firstOrderId,
      } as LinkCallOrderCommand);
      const linked = await callcenterService.linkOrderToExistingSession(
        session.callId,
        { orderId: secondOrderId } as LinkCallOrderCommand,
      );

      expect([...(linked.linkedOrderIds ?? [])].sort()).toEqual(
        [session.firstOrderId, secondOrderId].sort(),
      );
    });

    it("an ordinary single-order caller keeps the pre-cutover guard: a different order is still rejected without allowAdditionalOrder", async () => {
      const session = await seedBoundSession();

      const callcenterService = new CallcenterService(
        new AuditNotificationService(),
        undefined,
        repository,
      );
      callcenterService.upsertExternalSession({ callId: session.callId });
      await callcenterService.linkOrderToExistingSession(session.callId, {
        orderId: session.firstOrderId,
      } as LinkCallOrderCommand);

      const unrelatedOrderId = `unrelated-order-${randomUUID()}`;
      let caught: unknown;
      try {
        await callcenterService.linkOrderToExistingSession(session.callId, {
          orderId: unrelatedOrderId,
        } as LinkCallOrderCommand);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ApiRequestError);
      expect((caught as ApiRequestError).code).toBe("VOICE_ORDER_ALREADY_LINKED");
    });
  },
);
