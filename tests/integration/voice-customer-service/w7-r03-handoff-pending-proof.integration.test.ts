// VA-H09/H12. The companion #3820 suite covers takeover and convergence;
// here a real accepted command shares a session with unrelated tickets.
// UV_BOOKING_TEST_DATABASE_URL is available only in the hosted PG job.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { voiceCommandFixture } from "../../support/voice-booking-command-fixture";

// Apply the same isolated V0147 schema as the DBQA acceptance suite.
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
  for (const name of migrations) {
    await targetPool.query(migration(name));
  }
  await targetPool.query(
    "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
  );
}

describe.skipIf(!connectionString)(
  "VA-H09/H12 handoff command ownership (PostgreSQL)",
  { timeout: 15000 },
  () => {
    const databaseName = `voice_w7_proof_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let created = false;
    let pool: InstanceType<typeof Pool>;
    const db = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: () => pool.connect(),
    } as unknown as DatabaseService;
    const repository = new VoiceBookingRepository(db);
    const sessions = new VoiceSessionRepository(db);
    const handoffs = new VoiceHandoffService(
      sessions,
      new VoiceSessionService(sessions),
      repository,
      new VoiceHandoffQueueService(),
    );
    beforeAll(async () => {
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({
        connectionString: url.toString(),
        statement_timeout: 5000,
      });
      await applyBaseSchemasAndMigrations(pool, [
        ...PRE_V0147_MIGRATIONS,
        "V0147__voice_continuous_llm_multi_task.sql",
      ]);
    }, 30000);
    afterAll(async () => {
      if (pool) await pool.end();
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      await admin.end();
    }, 30000);

    async function acceptBooking() {
      const f = voiceCommandFixture();
      const lineId = randomUUID();
      const profileId = randomUUID();
      const eventId = randomUUID();
      const snapshotHash = f.request.snapshotHash;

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
        [
          eventId,
          f.request.voiceSessionId,
          f.authority.providerAccountId,
          eventId,
        ],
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
      const evidence = {
        requireCheckpoint: async () =>
          repository.findRecordingCheckpointById(f.checkpointId),
      };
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
      const areas = {
        evaluate: () => f.snapshot.bookingQualification.serviceArea,
      };

      const commands = new VoiceBookingCommandService(
        repository,
        evidence as never,
        products as never,
        areas as never,
        access,
      );
      const accepted = await commands.accept("test-cred", f.request);
      expect(accepted.status).toBe("pending");
      const enqueue = () =>
        handoffs.enqueueWaitingHandoff({
          voiceSessionId: f.request.voiceSessionId,
          initiatedBy: "customer_request",
          reasonSummary: "轉接客服",
          customerGoal: "查詢叫車進度",
          expectedLeaseEpoch: f.request.leaseEpoch,
        });
      return { ...f, accepted, commands, enqueue };
    }

    async function states(sessionId: string) {
      const result = await pool.query<{ draft_version: number; state: string }>(
        "SELECT draft_version, state FROM voice.confirmation WHERE voice_session_id=$1 ORDER BY draft_version",
        [sessionId],
      );
      return result.rows.map((row) => row.state);
    }

    it("preserves only the pending proof, cancels other drafts and keeps receipt replay idempotent", async () => {
      const f = await acceptBooking();
      const sid = f.request.voiceSessionId;
      for (const [version, state] of [
        [2, "accepted"],
        [3, "awaiting_answer"],
        [4, "consumed"],
      ] as const) {
        await pool.query(
          "INSERT INTO voice.draft_revision(intent_id,draft_version,slots) VALUES ($1,$2,'{}')",
          [f.request.intentId, version],
        );
        await pool.query(
          `INSERT INTO voice.confirmation(voice_session_id,intent_id,draft_version,action,confirmation_method,snapshot_hash,readback_playback_id,input_epoch,media_epoch,control_sequence,lease_epoch,evidence,state,expires_at)
       VALUES ($1,$2,$3,'create_owned_order','dtmf','other',gen_random_uuid(),0,0,1,1,'{}',$4,now()+interval '2 minutes')`,
          [sid, f.request.intentId, version, state],
        );
      }
      const before = await states(sid);
      expect(before).toEqual([
        "accepted",
        "accepted",
        "awaiting_answer",
        "consumed",
      ]);
      // Acceptance advanced the session. A stale CAS must not touch even an unbound ticket.
      expect(
        await sessions.casUpdateSessionControl(sid, f.request.sessionVersion, {
          dialogState: "handoff_wait",
          invalidateConfirmationsForHandoffWait: true,
        }),
      ).toBeNull();
      expect(await states(sid)).toEqual(before);
      const result = await f.enqueue();
      expect(result.session).toMatchObject({
        dialogState: "handoff_wait",
        activeConfirmationId: null,
        commitStatus: "pending",
      });
      expect(await states(sid)).toEqual([
        "accepted",
        "invalidated",
        "invalidated",
        "consumed",
      ]);
      expect((await f.commands.accept("test-cred", f.request)).commandId).toBe(
        f.accepted.commandId,
      );
      expect(
        (await sessions.findPendingReceiptsForSession(sid)).map(
          (r) => r.commandId,
        ),
      ).toEqual([f.accepted.commandId]);
      // A substantive correction still uses the original blanket invalidation.
      await sessions.invalidateActiveConfirmationForSession(sid);
      expect(await states(sid)).toEqual([
        "invalidated",
        "invalidated",
        "invalidated",
        "consumed",
      ]);
    });

    it.each([
      "rejected receipt",
      "different call",
      "mismatched snapshot",
      "mismatched payload hash",
      "missing checkpoint",
    ])("does not preserve an accepted ticket with a %s", async (reason) => {
      const f = await acceptBooking();
      // Disturb one dimension after real acceptance; never manufacture a successful receipt.
      if (reason === "rejected receipt")
        await pool.query(
          "UPDATE voice.command_receipt SET status='rejected' WHERE command_id=$1",
          [f.accepted.commandId],
        );
      if (reason === "different call")
        await pool.query(
          "UPDATE voice.command_receipt SET call_id=$2 WHERE command_id=$1",
          [f.accepted.commandId, randomUUID()],
        );
      if (reason === "mismatched payload hash")
        await pool.query(
          "UPDATE voice.command_receipt SET payload_hash='other' WHERE command_id=$1",
          [f.accepted.commandId],
        );
      if (reason === "missing checkpoint")
        await pool.query(
          "UPDATE voice.confirmation SET recording_checkpoint_id=NULL WHERE confirmation_id=$1",
          [f.request.confirmationId],
        );
      if (reason === "mismatched snapshot")
        await pool.query(
          "UPDATE voice.confirmation SET snapshot_hash='other' WHERE confirmation_id=$1",
          [f.request.confirmationId],
        );
      await f.enqueue();
      expect(await states(f.request.voiceSessionId)).toEqual(["invalidated"]);
    });
  },
);
