/**
 * VCS-DBQA-001: Real PostGIS 16 + V0147 Hosted Database Acceptance Suite (F2)
 *
 * Covers the five assigned VCS-DBQA-001 acceptance cases against real PostgreSQL
 * schemas/migrations (`V0011..V0147`) and real production repositories/services:
 *   - VA-A06: Pre-V0147 legacy migration dry run, backfill conservation, cutover
 *   - VA-R02: Multi-layer action/executionRef/DB unique dedup across retries & reconnect
 *   - VA-R04: Post-commit timeout/lost response reconciled via get_operation_status
 *   - VA-R07: 3 crash barriers across confirmation consumption & order commit (F06)
 *   - VA-R08: Stale v1 read/write after v2 mutation (CAS & receipt preservation)
 *
 * Never falls back to generic `DATABASE_URL`; requires explicit
 * `UV_BOOKING_TEST_DATABASE_URL`. Skipped runs never constitute DBQA evidence.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import type {
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import {
  VoiceBookingRepository,
  createVoiceStatePersistencePort,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import {
  OwnedMobilityRepository,
  OwnedOrderVersionConflictError,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import {
  VoiceBookingCommandService,
  type CommitVoiceBooking,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import {
  VoiceConfirmationService,
  voiceSnapshotHash,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceRetentionService } from "../../../apps/api/src/modules/voice-booking/voice-retention.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { replayR02 } from "./dbqa-r02-replay";
import { digest } from "./dbqa-r02-readback";
import { voiceCommandFixture } from "../../support/voice-booking-command-fixture";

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

interface EvidenceEntry {
  caseId: string;
  status: "passed";
  details: Record<string, unknown>;
}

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
  "VCS-DBQA-001 real PostgreSQL V0147 acceptance suite (F2)",
  () => {
    const databaseName = `voice_dbqa_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString });
    let pool: InstanceType<typeof Pool>;
    let created = false;
    let fault:
      | { matches: (sql: string) => boolean; after?: boolean }
      | undefined;
    const evidenceRecords: EvidenceEntry[] = [];
    const originalEnv = { ...process.env };

    const database = {
      isEnabled: () => true,
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: async () => {
        const client = await pool.connect();
        return new Proxy(client, {
          get(target, prop) {
            if (prop === "query") {
              return async (sql: string, values?: unknown[]) => {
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

    beforeAll(async () => {
      process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "v1";
      process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY = Buffer.alloc(
        32,
        9,
      ).toString("base64");
      await admin.query(`CREATE DATABASE ${databaseName}`);
      created = true;
      const url = new URL(connectionString!);
      url.pathname = `/${databaseName}`;
      pool = new Pool({ connectionString: url.toString() });
      await applyBaseSchemasAndMigrations(pool, [
        ...PRE_V0147_MIGRATIONS,
        "V0147__voice_continuous_llm_multi_task.sql",
      ]);
    });

    afterAll(async () => {
      try {
        const outDir = resolve(".artifacts/voice-customer-service-dbqa");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          resolve(outDir, "evidence-summary.json"),
          JSON.stringify(
            {
              taskId: "VCS-DBQA-001",
              candidateBaseline: process.env.GITHUB_SHA ?? "local",
              schemaManifest: "V0147__voice_continuous_llm_multi_task.sql",
              executedAt: new Date().toISOString(),
              cases: evidenceRecords,
            },
            null,
            2,
          ),
        );
      } finally {
        process.env = { ...originalEnv };
        if (pool) await pool.end();
        if (created && admin) {
          await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
        }
        if (admin) await admin.end();
      }
    });

    async function seedConfirmedBookingFixture(
      targetPool: InstanceType<typeof Pool>,
      targetRepo: VoiceBookingRepository,
      targetOrders: OwnedMobilityRepository,
      options?: {
        taskRef?: string;
        operationRef?: string;
        includeDraftZero?: boolean;
      },
    ) {
      fault = undefined;
      await targetPool.query(
        "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped'",
      );
      const f = voiceCommandFixture();
      const lineId = randomUUID();
      const profileId = randomUUID();
      const eventId = randomUUID();
      const snapshotHash = voiceSnapshotHash(f.snapshot);

      await targetPool.query(
        "INSERT INTO crm.phase1_call_sessions VALUES ($1,'active',now(),now(),$2::jsonb)",
        [f.callId, JSON.stringify({ callId: f.callId })],
      );
      await targetPool.query(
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
      await targetPool.query(
        `INSERT INTO voice.line_binding (line_binding_id,provider_account_id,dnis,brand_id,operating_profile_id)
         VALUES ($1,$2,$3,$4,'test')`,
        [lineId, f.authority.providerAccountId, f.callId, f.authority.brandId],
      );
      await targetPool.query(
        "INSERT INTO voice.route_profile (profile_id,version,models,languages) VALUES ($1,1,'{}','[]')",
        [profileId],
      );
      await targetPool.query(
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

      if (options?.operationRef || options?.taskRef) {
        await targetPool.query(
          `INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect)
           VALUES ($1,$2,1,'create_owned_order',$3,$4,'create_booking')`,
          [
            f.request.intentId,
            f.request.voiceSessionId,
            options.taskRef ?? `task_${f.request.intentId}`,
            options.operationRef ?? `op_${f.request.intentId}`,
          ],
        );
      } else {
        await targetPool.query(
          "INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action) VALUES ($1,$2,1,'create_owned_order')",
          [f.request.intentId, f.request.voiceSessionId],
        );
      }

      await targetPool.query(
        `INSERT INTO voice.draft_revision (intent_id,draft_version,slots,canonical_snapshot,snapshot_hash)
         VALUES ($1,1,'{}',$2::jsonb,$3)`,
        [f.request.intentId, JSON.stringify(f.snapshot), snapshotHash],
      );
      await targetPool.query(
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
      await targetPool.query(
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
      await targetPool.query(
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
          targetRepo.findRecordingCheckpointById(f.checkpointId),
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
      const request: CommitVoiceBooking = { ...f.request, snapshotHash };
      const commands = new VoiceBookingCommandService(
        targetRepo,
        evidence as never,
        products as never,
        areas as never,
        access as never,
      );
      const runner = new VoiceCommandRunnerService(commands, targetOrders);
      return {
        ...f,
        request,
        lineId,
        profileId,
        commands,
        runner,
        accept: () => commands.accept("test-cred", request),
      };
    }

    async function counts(intentId: string) {
      const result = await pool.query<{
        orders: number;
        receipts: number;
        audits: number;
      }>(
        `SELECT
          (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE voice_intent_id=$1) AS orders,
          (SELECT count(*)::int FROM voice.command_receipt WHERE intent_id=$1) AS receipts,
          (SELECT count(*)::int FROM voice.booking_audit_intent a JOIN voice.command_receipt r USING(command_id) WHERE r.intent_id=$1) AS audits`,
        [intentId],
      );
      return result.rows[0];
    }

    it("VA-A06: legacy pre-V0147 migration dry run preserves row counts, backfills V0147 links, drops single-order call indexes, and keeps per-action dedup", async () => {
      const a06DbName = `voice_dbqa_a06_${randomUUID().replaceAll("-", "")}`;
      let a06Pool: InstanceType<typeof Pool> | undefined;
      let a06Created = false;

      await admin.query(`CREATE DATABASE ${a06DbName}`);
      a06Created = true;
      try {
        const url = new URL(connectionString!);
        url.pathname = `/${a06DbName}`;
        a06Pool = new Pool({ connectionString: url.toString() });

        await applyBaseSchemasAndMigrations(a06Pool, PRE_V0147_MIGRATIONS);

        const a06Database = {
          isEnabled: () => true,
          query: (sql: string, values?: unknown[]) =>
            a06Pool!.query(sql, values),
          connect: () => a06Pool!.connect(),
        } as unknown as DatabaseService;
        const a06Repo = new VoiceBookingRepository(a06Database);
        const a06Orders = new OwnedMobilityRepository(a06Database);

        const legacySession = await seedConfirmedBookingFixture(
          a06Pool,
          a06Repo,
          a06Orders,
        );
        const accepted = await legacySession.accept();
        const executed = await legacySession.runner.execute(accepted.commandId);
        expect(executed.status).toBe("succeeded");
        expect(executed.orderId).toBeTruthy();

        const humanSessionId = randomUUID();
        const humanCallId = `call_human_${randomUUID().slice(0, 8)}`;
        await a06Pool.query(
          "INSERT INTO crm.phase1_call_sessions VALUES ($1,'human',now(),now(),$2::jsonb)",
          [humanCallId, JSON.stringify({ callId: humanCallId })],
        );
        await a06Pool.query(
          `INSERT INTO voice.session (
            voice_session_id,call_id,provider_account_id,provider_call_id,resource_scope_id,
            line_binding_id,route_profile_id,route_profile_version,dialog_state,media_state,
            control_owner,lease_epoch,confirmation_state,last_applied_control_sequence
           ) VALUES ($1,$2,$3,$2,$4,$5,$6,1,'human_controlled','active','human',1,'absent',1)`,
          [
            humanSessionId,
            humanCallId,
            legacySession.authority.providerAccountId,
            legacySession.scopeId,
            legacySession.lineId,
            legacySession.profileId,
          ],
        );
        await a06Pool.query(
          `INSERT INTO voice.handoff (
            voice_session_id,reason,queue_id,state
           ) VALUES ($1,'caller_requested','q-default','active')`,
          [humanSessionId],
        );

        const preIndexes = await a06Pool.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname IN ('ops','crm','voice')
             AND indexname IN (
               'uq_voice_intent_session_create',
               'uq_phase1_owned_orders_call_id',
               'uq_phase1_call_sessions_linked_order',
               'uq_phase1_owned_orders_voice_intent',
               'uq_voice_command_receipt_action_key'
             )
           ORDER BY indexname`,
        );
        expect(preIndexes.rows.map((r) => r.indexname)).toEqual([
          "uq_phase1_call_sessions_linked_order",
          "uq_phase1_owned_orders_call_id",
          "uq_phase1_owned_orders_voice_intent",
          "uq_voice_command_receipt_action_key",
          "uq_voice_intent_session_create",
        ]);

        const snapshotCounts = async () => {
          const r = await a06Pool!.query<{
            sessions: number;
            intents: number;
            confirmations: number;
            receipts: number;
            owned_orders: number;
            call_sessions: number;
            handoffs: number;
          }>(`SELECT
            (SELECT count(*)::int FROM voice.session) AS sessions,
            (SELECT count(*)::int FROM voice.intent) AS intents,
            (SELECT count(*)::int FROM voice.confirmation) AS confirmations,
            (SELECT count(*)::int FROM voice.command_receipt) AS receipts,
            (SELECT count(*)::int FROM ops.phase1_owned_orders) AS owned_orders,
            (SELECT count(*)::int FROM crm.phase1_call_sessions) AS call_sessions,
            (SELECT count(*)::int FROM voice.handoff) AS handoffs`);
          return r.rows[0];
        };
        const preCounts = await snapshotCounts();

        await a06Pool.query(
          migration("V0147__voice_continuous_llm_multi_task.sql"),
        );

        const postCounts = await snapshotCounts();
        expect(postCounts).toEqual(preCounts);

        const sessionModes = await a06Pool.query<{
          voice_session_id: string;
          conversation_mode: string;
        }>(
          `SELECT voice_session_id, conversation_mode FROM voice.session
           WHERE voice_session_id IN ($1, $2)`,
          [legacySession.request.voiceSessionId, humanSessionId],
        );
        const modeMap = new Map(
          sessionModes.rows.map((r) => [
            r.voice_session_id,
            r.conversation_mode,
          ]),
        );
        expect(modeMap.get(humanSessionId)).toBe("human");
        expect(modeMap.get(legacySession.request.voiceSessionId)).toBe(
          "active",
        );

        const backfilledLinks = await a06Repo.listCallResourceLinks(
          legacySession.request.voiceSessionId,
          "order",
        );
        expect(
          backfilledLinks.some((l) => l.resourceRef === executed.orderId),
        ).toBe(true);

        const postIndexes = await a06Pool.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname IN ('ops','crm','voice')
             AND indexname IN (
               'uq_voice_intent_session_create',
               'uq_phase1_owned_orders_call_id',
               'uq_phase1_call_sessions_linked_order',
               'idx_voice_intent_session_action',
               'idx_phase1_owned_orders_call_id',
               'idx_phase1_call_sessions_linked_order',
               'uq_phase1_owned_orders_voice_intent',
               'uq_voice_command_receipt_action_key'
             )
           ORDER BY indexname`,
        );
        expect(postIndexes.rows.map((r) => r.indexname)).toEqual([
          "idx_phase1_call_sessions_linked_order",
          "idx_phase1_owned_orders_call_id",
          "idx_voice_intent_session_action",
          "uq_phase1_owned_orders_voice_intent",
          "uq_voice_command_receipt_action_key",
        ]);

        // Same call can now hold a second create_owned_order intent & order
        const secondIntentId = randomUUID();
        const secondOrderId = randomUUID();
        const secondOrderNo = `a06-second-${secondOrderId}`;
        const colRes = await a06Pool.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'ops' AND table_name = 'phase1_owned_orders'
             AND is_generated = 'NEVER'
           ORDER BY ordinal_position`,
        );
        const cols = colRes.rows.map((r) => `"${r.column_name}"`).join(", ");
        await a06Pool.query(
          `INSERT INTO ops.phase1_owned_orders (${cols})
           SELECT ${cols} FROM jsonb_populate_record(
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
               FROM ops.phase1_owned_orders o WHERE o.order_id = $1
             )
           )`,
          [executed.orderId, secondOrderId, secondIntentId, secondOrderNo],
        );
        await a06Pool.query(
          `INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect,bound_order_id,status)
           VALUES ($1,$2,1,'create_owned_order','task_a06_2','op_a06_2','create_booking',$3,'succeeded')`,
          [secondIntentId, legacySession.request.voiceSessionId, secondOrderId],
        );

        // Duplicate same-action receipt must still fail on DB unique key
        await expect(
          a06Pool.query(
            `INSERT INTO voice.command_receipt (
               command_id,intent_id,brand_id,call_id,action,payload_hash,status,order_id
             ) VALUES ($1,$2,$3,$4,'create_owned_order','dup-hash','succeeded',$5)`,
            [
              randomUUID(),
              legacySession.request.intentId,
              legacySession.authority.brandId,
              legacySession.callId,
              executed.orderId,
            ],
          ),
        ).rejects.toMatchObject({ code: "23505" });

        evidenceRecords.push({
          caseId: "VA-A06",
          status: "passed",
          details: {
            preCounts,
            postCounts,
            backfilledOrderRef: executed.orderId,
            secondOrderOnSameCall: secondOrderId,
          },
        });
      } finally {
        if (a06Pool) await a06Pool.end();
        if (a06Created) {
          await admin.query(`DROP DATABASE IF EXISTS ${a06DbName}`);
        }
      }
    });

    it("VA-R02: stable actionKey and V0147 executionRef dedup prevent duplicate side effects across retries and reconnected provider calls", async () => {
      const f = await seedConfirmedBookingFixture(pool, repository, orders);
      const firstAccept = await f.accept();
      const firstRun = await f.runner.execute(firstAccept.commandId);
      expect(firstRun.status).toBe("succeeded");
      expect(await counts(f.request.intentId)).toEqual({
        orders: 1,
        receipts: 1,
        audits: 1,
      });

      // Simulate provider reconnect updating provider_call_id and expired confirmation
      await pool.query(
        "UPDATE voice.session SET provider_call_id = $2 WHERE voice_session_id = $1",
        [f.request.voiceSessionId, `reconnected-${f.callId}`],
      );
      await pool.query(
        "UPDATE voice.confirmation SET expires_at = now() - interval '10 seconds' WHERE confirmation_id = $1",
        [f.request.confirmationId],
      );
      const replayAfterReconnect = await f.accept();
      expect(replayAfterReconnect.commandId).toBe(firstAccept.commandId);
      expect(replayAfterReconnect.orderId).toBe(firstRun.orderId);
      expect(replayAfterReconnect.status).toBe("succeeded");
      for (const changed of [
        { confirmationId: randomUUID() },
        { snapshotHash: voiceSnapshotHash({ changed: true }) },
      ]) {
        await expect(
          f.commands.accept("test-cred", { ...f.request, ...changed }),
        ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
      }
      expect(await f.accept()).toEqual(replayAfterReconnect);
      expect(await counts(f.request.intentId)).toEqual({
        orders: 1,
        receipts: 1,
        audits: 1,
      });

      // Keep the state port regression, including change_booking outside VA-R02.
      const statePort = createVoiceStatePersistencePort(repository);
      const categories = [
        { kind: "booking", effect: "create_booking" },
        { kind: "booking_change", effect: "change_booking" },
        { kind: "booking_cancel", effect: "cancel_booking" },
        { kind: "customer_case", effect: "create_customer_case" },
        { kind: "refund", effect: "execute_policy_refund" },
        { kind: "callback", effect: "schedule_callback" },
      ] as const;

      for (const item of categories) {
        const executionRef = `exec_r02_${item.effect}_${randomUUID().slice(0, 8)}`;
        const taskRef = `task_r02_${item.effect}`;
        const proposalRef = `prop_r02_${item.effect}_${randomUUID().slice(0, 8)}`;
        const firstTask = await statePort.getOrCreateSessionTask({
          voiceSessionId: f.request.voiceSessionId,
          kind: item.kind,
          executionRef,
          taskRef,
        });
        const retryTask = await statePort.getOrCreateSessionTask({
          voiceSessionId: f.request.voiceSessionId,
          kind: item.kind,
          executionRef,
          taskRef,
        });
        expect(firstTask.created).toBe(true);
        expect(retryTask.created).toBe(false);
        expect(retryTask.taskRef).toBe(firstTask.taskRef);

        const payloadJson = JSON.stringify({
          effect: item.effect,
          step: "dedup",
        });
        const payloadHash = createHash("sha256")
          .update(payloadJson)
          .digest("hex");
        const proposalInput = {
          proposalRef,
          taskRef: firstTask.taskRef,
          operationRef: executionRef,
          proposalVersion: 1,
          effect: item.effect,
          resourceRefs: [firstRun.orderId!],
          payloadHash,
          resourceVersions: { [firstRun.orderId!]: "1" },
          policyVersion: "policy-v1",
          locationEvidenceRefs: [],
          authoritativeReadback: `確認執行 ${item.effect}`,
          readbackVersion: "v1",
          confirmationPurpose: item.effect,
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        } satisfies Parameters<typeof statePort.recordProposal>[0]["proposal"];

        const saved1 = await statePort.recordProposal({
          voiceSessionId: f.request.voiceSessionId,
          proposal: proposalInput,
          payloadJson,
        });
        const saved2 = await statePort.recordProposal({
          voiceSessionId: f.request.voiceSessionId,
          proposal: proposalInput,
          payloadJson,
        });
        expect(saved2.proposalRef).toBe(saved1.proposalRef);
      }

      const intents = await pool.query<{ effect: string }>(
        `SELECT effect FROM voice.intent
         WHERE voice_session_id = $1 AND effect IS NOT NULL ORDER BY effect`,
        [f.request.voiceSessionId],
      );
      expect(intents.rows.map((row) => row.effect)).toEqual(
        categories.map((item) => item.effect).sort(),
      );

      // Direct duplicate INSERT into voice.intent(voice_session_id, operation_ref) is blocked by PG unique index
      const dupOpRef = `dup_op_${randomUUID().slice(0, 8)}`;
      await pool.query(
        `INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect)
         VALUES ($1,$2,1,'cancel_booking','task_dup',$3,'cancel_booking')`,
        [randomUUID(), f.request.voiceSessionId, dupOpRef],
      );
      await expect(
        pool.query(
          `INSERT INTO voice.intent (intent_id,voice_session_id,current_draft_version,action,task_ref,operation_ref,effect)
           VALUES ($1,$2,1,'cancel_booking','task_dup',$3,'cancel_booking')`,
          [randomUUID(), f.request.voiceSessionId, dupOpRef],
        ),
      ).rejects.toMatchObject({
        code: "23505",
        constraint: "uq_voice_intent_session_operation_ref",
      });

      const transactions = await replayR02(admin, connectionString!);
      evidenceRecords.push({
        caseId: "VA-R02",
        status: "passed",
        details: {
          candidate_version: process.env.GITHUB_SHA ?? "local",
          hosted:
            process.env.GITHUB_ACTIONS === "true"
              ? {
                  run: process.env.GITHUB_RUN_ID,
                  attempt: process.env.GITHUB_RUN_ATTEMPT,
                  job: process.env.GITHUB_JOB,
                  artifact: `voice-customer-service-dbqa-${process.env.GITHUB_SHA}`,
                }
              : null,
          schemaSha256: digest(
            migration("V0147__voice_continuous_llm_multi_task.sql"),
          ),
          bookingCommandId: digest(firstAccept.commandId),
          orderId: digest(firstRun.orderId!),
          statePortEffects: categories.map((item) => item.effect),
          actionCategoriesDeduped: transactions.actions.length,
          ...transactions,
        },
      });
    }, 200_000);

    it("VA-R04: post-commit timeout is reconciled via get_operation_status without issuing a duplicate key", async () => {
      const taskRef = `task_r04_${randomUUID().slice(0, 8)}`;
      const operationRef = `op_r04_${randomUUID().slice(0, 8)}`;
      const f = await seedConfirmedBookingFixture(pool, repository, orders, {
        taskRef,
        operationRef,
      });

      const accepted = await f.accept();
      let commits = 0;
      fault = {
        matches: (sql) => sql === "COMMIT" && ++commits === 2,
        after: true,
      };
      await expect(f.runner.execute(accepted.commandId)).rejects.toThrow(
        "injected response loss after write",
      );

      // Commit actually landed despite timeout error; reconcile through real VoiceDomainToolPorts.get_operation_status
      const reconcileStart = Date.now();
      const handoffPorts = new VoiceHandoffToolPorts(repository, {
        enqueueWaitingHandoff: async () => {
          throw new Error("unused");
        },
      } as unknown as VoiceHandoffService);
      const toolPorts = new VoiceDomainToolPorts(
        handoffPorts,
        undefined,
        undefined,
        {
          sessions: new VoiceSessionService(
            sessionRepository,
            undefined,
            undefined,
            new VoiceRetentionService(),
          ),
          sessionRepository,
          contacts: {} as never,
          repository,
          drafts: {} as never,
          confirmation: {} as never,
          credential: "test-cred",
          commands: f.commands,
        },
      );
      const claims: VoiceCapabilityTokenClaims = {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 120,
        servicePrincipalId: "svc-voice-media-worker",
        voiceSessionId: f.request.voiceSessionId,
        resourceScopeId: f.scopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute", "order_read_bound"],
      };
      const trustedContext: TrustedExecutionContext = {
        voiceSessionId: f.request.voiceSessionId,
        resourceScopeId: f.scopeId,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: 1,
        providerConnectionGeneration: 1,
        providerResponseId: "resp-r04",
        providerCallId: f.callId,
        executionRef: operationRef,
        sourceUtteranceRefs: ["utt-r04"],
        inputEpoch: 1,
        lastProcessedInputSequence: 1,
      };
      const opResult = await toolPorts.executeToolCall(
        { name: "get_operation_status", args: { operation_ref: operationRef } },
        {
          claims,
          trustedContext,
          authorizedOrderIds: [],
          verifiedCallScope: {
            lineBindingId: f.lineId,
            resourceScope: {
              brandId: f.authority.brandId,
              runtimeMapping: {},
            },
          },
          signal: new AbortController().signal,
        },
      );
      const convergenceElapsedMs = Date.now() - reconcileStart;

      expect(opResult.outcome).toBe("ok");
      expect(opResult.data.operation_ref).toBe(operationRef);
      expect(opResult.data.status).toBe("succeeded");
      expect(opResult.data.resource_ref).toBeTruthy();

      const receiptByExec = await repository.findOperationReceiptByExecutionRef(
        f.request.voiceSessionId,
        operationRef,
      );
      expect(receiptByExec?.state).toBe("succeeded");
      expect(await counts(f.request.intentId)).toEqual({
        orders: 1,
        receipts: 1,
        audits: 1,
      });

      evidenceRecords.push({
        caseId: "VA-R04",
        status: "passed",
        details: {
          operationRef,
          reconciledResourceRef: opResult.data.resource_ref,
          convergenceElapsedMs,
        },
      });
    });

    it("VA-R07: 3 crash barriers across confirmation consumption and order commit leave zero orphan consumption or duplicate orders (F06)", async () => {
      // Barrier 1: crash inside respondToProposalConfirmation atomic PG tx before commit
      const f1 = await seedConfirmedBookingFixture(pool, repository, orders);
      // Put confirmation in invalidated/none slot & create a proposal + speech_llm confirmation
      await pool.query(
        "UPDATE voice.confirmation SET state = 'invalidated' WHERE confirmation_id = $1",
        [f1.request.confirmationId],
      );
      const bar1TaskRef = `task_r07_b1_${randomUUID().slice(0, 8)}`;
      const bar1OpRef = `op_r07_b1_${randomUUID().slice(0, 8)}`;
      const bar1PropRef = `prop_r07_b1_${randomUUID().slice(0, 8)}`;
      const bar1Intent = await repository.createOrGetTaskIntent({
        voiceSessionId: f1.request.voiceSessionId,
        taskRef: bar1TaskRef,
        operationRef: bar1OpRef,
        action: "create_booking",
        effect: "create_booking",
      });
      const bar1Proposal = await repository.createProposal({
        proposalRef: bar1PropRef,
        voiceSessionId: f1.request.voiceSessionId,
        intentId: bar1Intent.intentId,
        taskRef: bar1TaskRef,
        operationRef: bar1OpRef,
        proposalVersion: 1,
        effect: "create_booking",
        resourceRefs: [],
        payload: { test: "barrier1" },
        payloadHash: "hash-b1",
        resourceVersions: {},
        policyVersion: "policy-v1",
        locationEvidenceRefs: [],
        authoritativeReadback: "確認建立一筆即時叫車",
        readbackVersion: "v1",
        confirmationPurpose: "create_booking",
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
      });
      const confirmationSvc = new VoiceConfirmationService(
        repository,
        {} as never,
        {} as never,
      );
      const readBar1Session = () =>
        repository.findSessionById(f1.request.voiceSessionId);
      const bar1Session = await readBar1Session();
      if (!bar1Session) throw new Error("Missing VA-R07 barrier 1 session");
      const bar1Ctx: TrustedExecutionContext = {
        voiceSessionId: f1.request.voiceSessionId,
        resourceScopeId: f1.scopeId,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: bar1Session.sessionVersion,
        providerConnectionGeneration: 1,
        providerResponseId: "resp-b1",
        providerCallId: f1.callId,
        executionRef: bar1OpRef,
        sourceUtteranceRefs: [],
        inputEpoch: bar1Session.inputEpoch,
        lastProcessedInputSequence: bar1Session.lastAppliedControlSequence,
      };
      const presented = await confirmationSvc.presentProposalConfirmation({
        voiceSessionId: f1.request.voiceSessionId,
        proposalRef: bar1Proposal.proposalRef,
        trustedContext: bar1Ctx,
      });
      expect(presented.ok).toBe(true);
      if (!presented.ok) throw new Error("unreachable");

      const callerEvidence = await captureR03CallerEvidence(
        f1.request.voiceSessionId,
        presented.confirmationId,
        async (playback) => {
          const armed = await confirmationSvc.markProposalReadbackCompleted({
            voiceSessionId: f1.request.voiceSessionId,
            confirmationId: presented.confirmationId,
            ...playback,
          });
          expect(armed).toBe(true);
          return armed;
        },
      );
      const armedSession = await readBar1Session();
      if (!armedSession) throw new Error("Missing armed VA-R07 session");

      await expect(
        confirmationSvc.respondToProposalConfirmation({
          voiceSessionId: f1.request.voiceSessionId,
          proposalRef: bar1Proposal.proposalRef,
          decision: "confirm",
          trustedContext: {
            ...bar1Ctx,
            ...callerEvidence,
            inputEpoch: armedSession.inputEpoch,
            sessionVersion: armedSession.sessionVersion,
            lastProcessedInputSequence: armedSession.lastAppliedControlSequence,
          },
          onConfirmed: async () => {
            throw new Error("simulated crash before confirmation commit");
          },
        }),
      ).rejects.toThrow("simulated crash before confirmation commit");

      // Rollback must preserve awaiting_answer slot & zero orphan consumption
      const b1Conf = await pool.query<{ state: string }>(
        "SELECT state FROM voice.confirmation WHERE confirmation_id = $1",
        [presented.confirmationId],
      );
      const b1Prop = await repository.findProposalByRef(bar1PropRef);
      expect(b1Conf.rows[0]?.state).toBe("awaiting_answer");
      expect(b1Prop?.status).toBe("awaiting_confirmation");

      // Barrier 2: crash after durable accept commit, BEFORE ops.phase1_owned_orders insert -> recovery converges to 1 order
      const f2 = await seedConfirmedBookingFixture(pool, repository, orders);
      const acc2 = await f2.accept();
      fault = {
        matches: (sql) => sql.includes("INSERT INTO ops.phase1_owned_orders"),
      };
      await expect(f2.runner.execute(acc2.commandId)).rejects.toThrow(
        "injected connection loss before write",
      );
      expect(await counts(f2.request.intentId)).toEqual({
        orders: 0,
        receipts: 1,
        audits: 0,
      });
      const rec2 = await f2.runner.execute(acc2.commandId);
      expect(rec2.status).toBe("succeeded");
      expect(await counts(f2.request.intentId)).toEqual({
        orders: 1,
        receipts: 1,
        audits: 1,
      });

      // Barrier 3: crash AFTER ops.phase1_owned_orders commit, BEFORE runner response returns -> retry preserves 1 order & 1 receipt
      const f3 = await seedConfirmedBookingFixture(pool, repository, orders);
      const acc3 = await f3.accept();
      let commits3 = 0;
      fault = {
        matches: (sql) => sql === "COMMIT" && ++commits3 === 2,
        after: true,
      };
      await expect(f3.runner.execute(acc3.commandId)).rejects.toThrow(
        "injected response loss after write",
      );
      const rec3 = await f3.runner.execute(acc3.commandId);
      expect(rec3.status).toBe("succeeded");
      expect(await counts(f3.request.intentId)).toEqual({
        orders: 1,
        receipts: 1,
        audits: 1,
      });

      evidenceRecords.push({
        caseId: "VA-R07",
        status: "passed",
        details: {
          barrier1RollbackState: b1Conf.rows[0]?.state,
          barrier2RecoveredOrderId: rec2.orderId,
          barrier3RecoveredOrderId: rec3.orderId,
        },
      });
    });

    it("VA-R08: stale v1 query/mutation cannot overwrite v2 state while preserving original action receipt", async () => {
      const taskRef = `task_r08_${randomUUID().slice(0, 8)}`;
      const operationRef = `op_r08_${randomUUID().slice(0, 8)}`;
      const f = await seedConfirmedBookingFixture(pool, repository, orders, {
        taskRef,
        operationRef,
      });
      const accepted = await f.accept();
      const firstRun = await f.runner.execute(accepted.commandId);
      expect(firstRun.status).toBe("succeeded");
      const orderId = firstRun.orderId!;

      // Session is at session_version = 2 after accept (bumped by VoiceBookingCommandService.acceptNew); read current session & persist v1/v2 snapshot
      const sessionAfterCommit = await sessionRepository.findSessionById(
        f.request.voiceSessionId,
      );
      expect(sessionAfterCommit).toBeTruthy();
      const v1SessionVersion = sessionAfterCommit!.sessionVersion;

      const sessionService = new VoiceSessionService(
        sessionRepository,
        undefined,
        undefined,
        new VoiceRetentionService(),
      );
      await sessionService.persistDialogueSnapshot({
        voiceSessionId: f.request.voiceSessionId,
        expectedSessionVersion: v1SessionVersion,
        expectedLeaseEpoch: sessionAfterCommit!.leaseEpoch,
        expectedResourceScopeId: sessionAfterCommit!.resourceScopeId,
        expectedRouteProfileVersion: sessionAfterCommit!.routeProfileVersion,
        inputEpoch: sessionAfterCommit!.inputEpoch,
        mediaEpoch: 0,
        turnId: "turn-v1",
        content: {
          draftVersion: 1,
          confirmationId: f.request.confirmationId,
          slots: {},
          slotHistory: [],
          addressRepairs: { pickup: 0, dropoff: 0 },
          addressHistory: [],
          handoff: null,
          conversationMode: "active",
          activeTaskRef: taskRef,
        },
      });

      // Advance both ops.phase1_owned_orders (aggregateVersion 1 -> 2) and voice.session (session_version -> v1+1)
      const orderV1 = await orders.findOrderById(orderId);
      expect(orderV1?.aggregateVersion).toBe(1);
      const casOrderV2Version = await orders.updateOrderWithCas(
        pool,
        {
          ...orderV1!,
          luggageCount: (orderV1?.luggageCount ?? 0) + 1,
          updatedAt: new Date().toISOString(),
        },
        1,
      );
      expect(casOrderV2Version).toBe(2);

      const casSessionV2 = await sessionRepository.casUpdateSessionControl(
        f.request.voiceSessionId,
        v1SessionVersion,
        { dialogState: "reporting" },
      );
      expect(casSessionV2?.sessionVersion).toBe(v1SessionVersion + 1);

      await sessionService.persistDialogueSnapshot({
        voiceSessionId: f.request.voiceSessionId,
        expectedSessionVersion: casSessionV2!.sessionVersion,
        expectedLeaseEpoch: casSessionV2!.leaseEpoch,
        expectedResourceScopeId: casSessionV2!.resourceScopeId,
        expectedRouteProfileVersion: casSessionV2!.routeProfileVersion,
        inputEpoch: casSessionV2!.inputEpoch,
        mediaEpoch: 0,
        turnId: "turn-v2",
        content: {
          draftVersion: 2,
          confirmationId: f.request.confirmationId,
          slots: {},
          slotHistory: [],
          addressRepairs: { pickup: 0, dropoff: 0 },
          addressHistory: [],
          handoff: null,
          conversationMode: "active",
          activeTaskRef: taskRef,
        },
      });

      // Stale v1 CAS update on order AND stale v1 CAS update on session must BOTH be rejected
      await expect(
        orders.updateOrderWithCas(
          pool,
          {
            ...orderV1!,
            luggageCount: 99,
          },
          1,
        ),
      ).rejects.toBeInstanceOf(OwnedOrderVersionConflictError);

      const staleSessionWrite = await sessionRepository.casUpdateSessionControl(
        f.request.voiceSessionId,
        v1SessionVersion,
        { dialogState: "collecting" },
      );
      expect(staleSessionWrite).toBeNull();

      // Verify v2 state and original action receipt are both preserved
      const currentOrder = await orders.findOrderById(orderId);
      const currentSession = await sessionRepository.findSessionById(
        f.request.voiceSessionId,
      );
      const latestSnapshot = await sessionRepository.findLatestDialogueSnapshot(
        f.request.voiceSessionId,
      );
      const preservedReceipt = await repository.findReceiptByActionKey(
        f.authority.brandId,
        f.callId,
        f.request.intentId,
        "create_owned_order",
      );
      const preservedByExec =
        await repository.findOperationReceiptByExecutionRef(
          f.request.voiceSessionId,
          operationRef,
        );

      expect(currentOrder?.aggregateVersion).toBe(2);
      expect(currentOrder?.luggageCount).toBe((orderV1?.luggageCount ?? 0) + 1);
      expect(currentSession?.dialogState).toBe("reporting");
      expect(latestSnapshot?.sessionVersion).toBe(v1SessionVersion + 1);
      expect(preservedReceipt?.commandId).toBe(accepted.commandId);
      expect(preservedReceipt?.status).toBe("succeeded");
      expect(preservedByExec?.state).toBe("succeeded");
      expect(preservedByExec?.resourceRef).toBe(orderId);

      evidenceRecords.push({
        caseId: "VA-R08",
        status: "passed",
        details: {
          orderId,
          finalOrderVersion: currentOrder?.aggregateVersion,
          finalSessionVersion: currentSession?.sessionVersion,
          preservedCommandId: preservedReceipt?.commandId,
        },
      });
    });
  },
);
