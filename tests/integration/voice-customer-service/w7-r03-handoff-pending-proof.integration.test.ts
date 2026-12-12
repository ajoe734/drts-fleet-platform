import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import {
  VoiceBookingCommandService,
  voiceCommandPayloadHash,
  type VoiceBookingCommandProof,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { seedVoiceDispatchWorkFixture } from "../../support/voice-dispatch-workitem-postgres-fixture";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");
const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const runFile = promisify(execFile);
type BookingFixture = Awaited<ReturnType<typeof seedVoiceDispatchWorkFixture>>;

describe.skipIf(!connectionString)(
  "waiting handoff with accepted booking proof on PostgreSQL",
  () => {
    let admin: InstanceType<typeof Pool>;
    let pool: InstanceType<typeof Pool>;
    let database: DatabaseService;
    let booking: VoiceBookingRepository;
    let created = false;
    const name = `w7_handoff_proof_${randomUUID().replaceAll("-", "")}`;

    beforeAll(async () => {
      const url = new URL(connectionString!);
      admin = new Pool({ connectionString: url.toString() });
      await admin.query(`CREATE DATABASE "${name}"`);
      created = true;
      url.pathname = `/${name}`;
      // Use native psql and the production migration runner on the disposable
      // database allocated by this suite.
      await runFile("psql", ["--version"]);
      await runFile("bash", ["operations/database/db-apply.sh"], {
        env: { ...process.env, DATABASE_URL: url.toString() },
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      pool = new Pool({ connectionString: url.toString() });
      await pool.query(
        "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL",
      );
      database = new DatabaseService(pool);
      booking = new VoiceBookingRepository(database);
    }, 240_000);

    afterAll(async () => {
      try {
        await pool?.end();
        if (created) await admin.query(`DROP DATABASE "${name}"`);
      } finally {
        await admin?.end();
      }
    });

    function makeHandoff(sessionDatabase = database) {
      const sessions = new VoiceSessionRepository(sessionDatabase);
      const queue = new VoiceHandoffQueueService(
        new VoiceHandoffQueueRepository(database),
      );
      return {
        sessions,
        queue,
        service: new VoiceHandoffService(
          sessions,
          new VoiceSessionService(sessions),
          booking,
          queue,
        ),
      };
    }

    function enqueue(service: VoiceHandoffService, fixture: BookingFixture) {
      return service.enqueueWaitingHandoff({
        voiceSessionId: fixture.request.voiceSessionId,
        expectedLeaseEpoch: fixture.request.leaseEpoch,
        initiatedBy: "customer_request",
        reasonSummary: "等待專員",
        customerGoal: "詢問建單進度",
      });
    }

    function commandsFor(fixture: BookingFixture) {
      // Provider credentials, object storage and product/area lookups use the
      // shared synthetic fixture. Acceptance and execution use real services.
      return new VoiceBookingCommandService(
        booking,
        fixture.makeEvidence(booking) as never,
        fixture.products as never,
        fixture.areas as never,
        fixture.access,
      );
    }

    async function ticket(confirmationId: string) {
      const result = await pool.query<{
        state: string;
        consumed_command_id: string | null;
      }>(
        "SELECT state, consumed_command_id FROM voice.confirmation WHERE confirmation_id = $1",
        [confirmationId],
      );
      return result.rows[0];
    }

    it("retires the dialogue prompt while a sealed booking completes once under human control", async () => {
      const f = await seedVoiceDispatchWorkFixture(pool);
      const { voiceSessionId, intentId, confirmationId } = f.request;
      const commands = commandsFor(f);
      const accepted = await commands.accept("fixture-provider", f.request);
      expect(accepted.status).toBe("pending");

      // Other tickets on this session never inherit the accepted command.
      const openTicket = randomUUID();
      const unboundAccepted = randomUUID();
      for (const [id, version, state] of [
        [openTicket, 2, "awaiting_answer"],
        [unboundAccepted, 3, "accepted"],
      ] as const) {
        await pool.query(
          "INSERT INTO voice.draft_revision (intent_id, draft_version, slots, snapshot_hash) VALUES ($1, $2, '{}', $3)",
          [intentId, version, f.request.snapshotHash],
        );
        await pool.query(
          `INSERT INTO voice.confirmation
             (confirmation_id, voice_session_id, intent_id, draft_version, action,
              confirmation_method, snapshot_hash, readback_playback_id, input_epoch,
              media_epoch, control_sequence, lease_epoch, evidence, state, expires_at)
           SELECT $2, voice_session_id, intent_id, $3, action, confirmation_method,
              snapshot_hash, readback_playback_id, input_epoch, media_epoch,
              control_sequence, lease_epoch, '{}', $4, expires_at
           FROM voice.confirmation WHERE confirmation_id = $1`,
          [confirmationId, id, version, state],
        );
      }
      await pool.query(
        "UPDATE voice.session SET active_confirmation_id = $2 WHERE voice_session_id = $1",
        [voiceSessionId, openTicket],
      );
      const { service, sessions } = makeHandoff();
      const waiting = await enqueue(service, f);
      expect(waiting.session).toMatchObject({
        dialogState: "handoff_wait",
        conversationMode: "handoff_wait",
        controlOwner: "ai",
        commitStatus: "pending",
        activeConfirmationId: null,
      });
      expect(await ticket(confirmationId)).toMatchObject({ state: "accepted" });
      expect(await ticket(openTicket)).toMatchObject({ state: "invalidated" });
      expect(await ticket(unboundAccepted)).toMatchObject({
        state: "invalidated",
      });

      const takeover = await service.beginTakeover({
        voiceSessionId,
        handoffRef: waiting.handoffRef,
        agentId: "w7-agent",
        expectedLeaseEpoch: 1,
      });
      const human = await service.completeHandoffToHuman({
        voiceSessionId,
        handoffId: waiting.handoffRef,
        agentId: "w7-agent",
        resourceScopeId: f.scopeId,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        expectedSessionVersion: takeover.expectedSessionVersion,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
      });
      expect(human.controlOwner).toBe("human");
      await expect(
        service.assertCanIssueEpoch(voiceSessionId, 1, "ai"),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });

      const runner = new VoiceCommandRunnerService(
        commands,
        new OwnedMobilityRepository(database),
      );
      const committed = await runner.execute(accepted.commandId);
      expect(committed.status).toBe("succeeded");
      expect(committed.orderId).toBeTruthy();
      expect(await runner.execute(accepted.commandId)).toEqual(committed);
      expect(await ticket(confirmationId)).toEqual({
        state: "consumed",
        consumed_command_id: accepted.commandId,
      });
      expect(await sessions.findSessionById(voiceSessionId)).toMatchObject({
        controlOwner: "human",
        dialogState: "human_controlled",
        conversationMode: "human",
        leaseEpoch: human.leaseEpoch,
        commitStatus: "succeeded",
      });
      const counts = await pool.query(
        `SELECT
           (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE call_id = $1) AS orders,
           (SELECT count(*)::int FROM voice.command_receipt WHERE call_id = $1) AS receipts`,
        [f.callId],
      );
      expect(counts.rows).toEqual([{ orders: 1, receipts: 1 }]);
    });

    it.each([
      "missing proof",
      "terminal receipt",
      "receipt for another call",
      "receipt for another intent",
      "receipt with mismatched payload",
      "proof row for another confirmation",
      "proof payload for another session",
      "proof payload for another confirmation",
      "proof payload for another intent",
      "proof payload for another call",
      "proof payload for another snapshot",
      "confirmation without its checkpoint",
    ])("invalidates an accepted ticket with %s", async (mismatch) => {
      const f = await seedVoiceDispatchWorkFixture(pool);
      const other = await seedVoiceDispatchWorkFixture(pool);
      const { voiceSessionId, intentId, confirmationId } = f.request;
      const checkpoint = await booking.findRecordingCheckpointById(
        f.checkpointId,
      );
      expect(checkpoint).toBeTruthy();
      const proof: VoiceBookingCommandProof = {
        request: {
          ...f.request,
          voiceSessionId:
            mismatch === "proof payload for another session"
              ? other.request.voiceSessionId
              : voiceSessionId,
          confirmationId:
            mismatch === "proof payload for another confirmation"
              ? other.request.confirmationId
              : confirmationId,
          intentId:
            mismatch === "proof payload for another intent"
              ? other.request.intentId
              : intentId,
          snapshotHash:
            mismatch === "proof payload for another snapshot"
              ? other.request.snapshotHash
              : f.request.snapshotHash,
        },
        callId:
          mismatch === "proof payload for another call"
            ? other.callId
            : f.callId,
        authority: f.authority,
        checkpoint: checkpoint!,
      };
      const commandId = randomUUID();
      // Seed inconsistent persisted data that the normal accept path refuses
      // to create. The formal foreign keys and append-only proof stay enabled.
      await pool.query(
        `INSERT INTO voice.command_receipt
           (command_id, intent_id, brand_id, call_id, action, payload_hash, status)
         VALUES ($1, $2, $3, $4, 'create_owned_order', $5, $6)`,
        [
          commandId,
          mismatch === "receipt for another intent"
            ? other.request.intentId
            : intentId,
          f.authority.brandId,
          mismatch === "receipt for another call" ? other.callId : f.callId,
          mismatch === "receipt with mismatched payload"
            ? voiceCommandPayloadHash(other.request)
            : voiceCommandPayloadHash(f.request),
          mismatch === "terminal receipt" ? "rejected" : "pending",
        ],
      );
      if (mismatch !== "missing proof") {
        await pool.query(
          "INSERT INTO voice.booking_command_proof (command_id, confirmation_id, proof) VALUES ($1, $2, $3)",
          [
            commandId,
            mismatch === "proof row for another confirmation"
              ? other.request.confirmationId
              : confirmationId,
            proof,
          ],
        );
      }
      if (mismatch === "confirmation without its checkpoint") {
        await pool.query(
          "UPDATE voice.confirmation SET recording_checkpoint_id = NULL WHERE confirmation_id = $1",
          [confirmationId],
        );
      }
      await pool.query(
        "UPDATE voice.session SET commit_status = 'pending', dialog_state = 'committing' WHERE voice_session_id = $1",
        [voiceSessionId],
      );

      const { service } = makeHandoff();
      expect((await enqueue(service, f)).status).toBe("queued");
      expect(await ticket(confirmationId)).toMatchObject({
        state: "invalidated",
      });
      expect(await ticket(other.request.confirmationId)).toMatchObject({
        state: "accepted",
      });
    });

    it("keeps an unsubmitted confirmation when another session write wins the CAS", async () => {
      const f = await seedVoiceDispatchWorkFixture(pool);
      const { voiceSessionId, confirmationId } = f.request;
      const winner = new VoiceSessionRepository(database);
      const handoffDatabase = {
        isEnabled: () => true,
        query: pool.query.bind(pool),
        connect: async () => {
          expect(
            await winner.casUpdateSessionControl(voiceSessionId, 1, {
              dialogState: "collecting",
            }),
          ).toMatchObject({ sessionVersion: 2 });
          return pool.connect();
        },
      } as unknown as DatabaseService;
      const { service, queue } = makeHandoff(handoffDatabase);

      await expect(enqueue(service, f)).rejects.toMatchObject({
        code: "VOICE_DRAFT_STALE",
      });
      expect(await winner.findSessionById(voiceSessionId)).toMatchObject({
        dialogState: "collecting",
        sessionVersion: 2,
      });
      expect(await ticket(confirmationId)).toMatchObject({ state: "accepted" });
      expect(await queue.findActiveForSession(voiceSessionId)).toBeNull();
    });

    it("rolls back both writes and permits retry when commit fails", async () => {
      const f = await seedVoiceDispatchWorkFixture(pool, {
        confirmationState: "readback_playing",
      });
      const { voiceSessionId, confirmationId } = f.request;
      let failCommit = true;
      const handoffDatabase = {
        isEnabled: () => true,
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (sql: string, values?: unknown[]) => {
              if (sql === "COMMIT" && failCommit) {
                failCommit = false;
                throw new Error("injected failure before COMMIT");
              }
              return client.query(sql, values);
            },
            release: () => client.release(),
          };
        },
      } as unknown as DatabaseService;
      const { service, sessions, queue } = makeHandoff(handoffDatabase);
      await expect(enqueue(service, f)).rejects.toThrow(
        "injected failure before COMMIT",
      );
      expect(await sessions.findSessionById(voiceSessionId)).toMatchObject({
        dialogState: "confirming",
        sessionVersion: 1,
        confirmationState: "readback_playing",
      });
      expect(await ticket(confirmationId)).toMatchObject({
        state: "readback_playing",
      });
      expect(await queue.findActiveForSession(voiceSessionId)).toBeNull();

      expect((await enqueue(service, f)).status).toBe("queued");
      expect(await ticket(confirmationId)).toMatchObject({
        state: "invalidated",
      });
    });

    it("keeps substantive correction invalidation for a sealed ticket", async () => {
      const f = await seedVoiceDispatchWorkFixture(pool);
      expect(
        (await commandsFor(f).accept("fixture-provider", f.request)).status,
      ).toBe("pending");
      const { sessions } = makeHandoff();
      await sessions.invalidateActiveConfirmationForSession(
        f.request.voiceSessionId,
      );
      expect(await ticket(f.request.confirmationId)).toMatchObject({
        state: "invalidated",
      });
    });
  },
);
