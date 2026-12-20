import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { seedVoiceDispatchWorkFixture } from "../../support/voice-dispatch-workitem-postgres-fixture";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../../apps/api/src/common/auth/voice-capability.service";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = require("pg") as typeof import("pg");

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const run = promisify(execFile);

describe.skipIf(!connectionString)(
  "R03 voice handoff enqueue atomicity on migrated PostgreSQL",
  () => {
    const name = `r03_handoff_atomicity_${randomUUID().replaceAll("-", "")}`;
    let admin: InstanceType<typeof Pool>;
    let pool: InstanceType<typeof Pool>;
    let created = false;

    beforeAll(async () => {
      const url = new URL(connectionString!);
      admin = new Pool({ connectionString: url.toString() });
      await admin.query(`CREATE DATABASE "${name}"`);
      created = true;
      url.pathname = "/" + name;
      await run("psql", ["--version"]);
      const script = new URL(
        "../../../operations/database/db-apply.sh",
        import.meta.url,
      );
      await run("bash", [fileURLToPath(script)], {
        env: { ...process.env, DATABASE_URL: url.toString() },
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      pool = new Pool({ connectionString: url.toString() });
      await pool.query(
        "UPDATE admin.feature_flags SET enabled = false WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL",
      );
    }, 240_000);

    afterAll(async () => {
      try {
        await pool?.end();
        if (created) await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      } finally {
        await admin?.end();
      }
    });

    async function fixture(options?: { confirmationState?: string }) {
      const f = await seedVoiceDispatchWorkFixture(pool, {
        confirmationState: options?.confirmationState ?? "readback_playing",
      });
      const { voiceSessionId, confirmationId, leaseEpoch } = f.request;
      await pool.query(
        "UPDATE voice.session SET active_confirmation_id = $2 WHERE voice_session_id = $1",
        [voiceSessionId, confirmationId],
      );
      const db = new DatabaseService(pool);
      const sessions = new VoiceSessionRepository(db);
      const booking = new VoiceBookingRepository(db);
      const queue = new VoiceHandoffQueueService(
        new VoiceHandoffQueueRepository(db),
      );
      const service = new VoiceHandoffService(
        sessions,
        new VoiceSessionService(sessions),
        booking,
        queue,
      );
      const ports = new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(booking, service),
        undefined,
        undefined,
      );

      // Only the credential verifier is synthetic. Guard, scope/lease checks,
      // gateway schemas, tool dispatch, confirmation logic and storage are real.
      const verifier = new VoiceCapabilityService();
      vi.spyOn(verifier, "verify").mockReturnValue({
        iss: "test-issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 60,
        servicePrincipalId: "test-worker",
        voiceSessionId,
        resourceScopeId: f.scopeId,
        routeProfileVersion: 1,
        leaseEpoch,
        scopes: ["session_execute", "handoff_request"],
      });
      const execute = (toolCall: unknown) => {
        const gateway = new VoiceToolGatewayService(
          new VoiceCapabilityGuard(verifier, booking),
          booking,
          new VoiceBookingAuthorizationService(booking),
          ports,
          {
            headers: { authorization: "Bearer fixture" },
            deadline: Date.now() + 10_000,
            signal: new AbortController().signal,
          },
        );
        return gateway.executeToolCall({
          toolCall,
          trustedContext: {
            voiceSessionId,
            resourceScopeId: f.scopeId,
            routeProfileVersion: 1,
            controlOwner: "ai",
            leaseEpoch,
            sessionVersion: 1,
            providerConnectionGeneration: 1,
            providerResponseId: randomUUID(),
            providerCallId: f.callId,
            executionRef: randomUUID(),
            sourceUtteranceRefs: [],
            inputEpoch: 0,
            lastProcessedInputSequence: 1,
          },
        });
      };
      const request = (reason = "需要真人", goal = "預約") =>
        execute({
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: reason,
            customer_goal: goal,
          },
        });
      const state = async () => ({
        session: await sessions.findSessionById(voiceSessionId),
        ticket: await booking.findConfirmationById(confirmationId),
        rows: (
          await pool.query(
            "SELECT handoff_id FROM voice.handoff WHERE voice_session_id = $1",
            [voiceSessionId],
          )
        ).rows,
      });
      return {
        rawFixture: f,
        db,
        booking,
        sessions,
        queue,
        service,
        execute,
        request,
        state,
        voiceSessionId,
        confirmationId,
        leaseEpoch,
        callId: f.callId,
      };
    }

    it.each([1, 60, 61, 600])(
      "round trips both Chinese fields at length %i",
      async (length) => {
        const h = await fixture();
        const reason = "轉".repeat(length);
        const goal = "詢".repeat(length);
        const result = await h.request(reason, goal);
        expect(result).toMatchObject({
          outcome: "ok",
          data: {
            status: "queued",
            conversation_mode: "handoff_wait",
            handoff_version: 2,
          },
        });
        expect(
          await h.queue.getHandoffItem(String(result.data.handoff_ref)),
        ).toMatchObject({
          voiceSessionId: h.voiceSessionId,
          callId: h.callId,
          status: "queued",
          reason,
          summary: {
            reason: "customer_request: " + reason,
            initiatedBy: "customer_request",
            customerGoal: goal,
          },
        });
        expect(await h.state()).toMatchObject({
          session: {
            dialogState: "handoff_wait",
            conversationMode: "handoff_wait",
            controlOwner: "ai",
            leaseEpoch: 1,
            sessionVersion: 2,
            confirmationState: "invalidated",
            activeConfirmationId: null,
          },
          ticket: { state: "invalidated" },
          rows: [{ handoff_id: result.data.handoff_ref }],
        });
      },
    );

    // Add a temporary write fault to the real table. NOT VALID leaves prior
    // fixtures alone but PostgreSQL enforces the check on every new write.
    it.each([
      ["session", "dialog_state <> 'handoff_wait'"],
      ["confirmation", "state <> 'invalidated'"],
      ["handoff", "state <> 'queued'"],
    ] as const)(
      "rolls back a failed voice.%s write and permits retry",
      async (table, check) => {
        const h = await fixture();
        const before = await h.state();
        expect(before).toMatchObject({
          session: {
            dialogState: "confirming",
            activeConfirmationId: h.confirmationId,
            sessionVersion: 1,
          },
          ticket: { state: "readback_playing" },
          rows: [],
        });
        await pool.query(
          `ALTER TABLE voice.${table} ADD CONSTRAINT injected_failure CHECK (${check}) NOT VALID`,
        );
        try {
          await expect(
            h.service.enqueueWaitingHandoff({
              voiceSessionId: h.voiceSessionId,
              expectedLeaseEpoch: h.leaseEpoch,
              initiatedBy: "assistant_judgment",
              reasonSummary: "測試",
              customerGoal: "預約",
            }),
          ).rejects.toMatchObject({
            code: "23514",
            constraint: "injected_failure",
            table,
          });
          expect(await h.state()).toEqual(before);
          const failure = await h.request();
          expect(failure).toMatchObject({
            outcome: "unavailable",
            error_code: "CAPABILITY_UNAVAILABLE",
            retryable: true,
          });
          expect(failure.data).toEqual({ status: "unavailable" });
          expect(failure.error_message).not.toContain("injected_failure");
          expect(await h.state()).toEqual(before);
          if (table === "handoff") {
            await expect(
              h.service.initiateHandoff({
                voiceSessionId: h.voiceSessionId,
                expectedLeaseEpoch: 1,
                expectedSessionVersion: 1,
                reason: "customer_requested",
              }),
            ).rejects.toMatchObject({
              code: "23514",
              constraint: "injected_failure",
              table,
            });
            expect(await h.state()).toEqual(before);
          }
        } finally {
          await pool.query(
            `ALTER TABLE voice.${table} DROP CONSTRAINT injected_failure`,
          );
        }
        expect(await h.request()).toMatchObject({
          outcome: "ok",
          data: { status: "queued" },
        });
        expect((await h.state()).rows).toHaveLength(1);
      },
    );

    it("serializes concurrent requests, then reuses the same item through claim", async () => {
      const h = await fixture();
      // Let both requests read the same original version before either opens
      // its transaction. Each then uses a separate real PostgreSQL client.
      let release!: () => void;
      const bothReady = new Promise<void>((resolve) => {
        release = resolve;
      });
      const connections = vi
        .spyOn(h.db, "connect")
        .mockImplementationOnce(async () => {
          await bothReady;
          return pool.connect();
        })
        .mockImplementationOnce(async () => {
          release();
          return pool.connect();
        });
      const [first, second] = await Promise.all([h.request(), h.request()]);
      expect(connections).toHaveBeenCalledTimes(2);
      expect(first.outcome).toBe("ok");
      expect(second.outcome).toBe("ok");
      const ref = first.data.handoff_ref;
      expect(second.data).toEqual(first.data);
      const operatorId = "員".repeat(101);
      await h.queue.claimSession({ callId: h.callId, operatorId });
      expect(await h.request("重送")).toMatchObject({
        outcome: "ok",
        data: { handoff_ref: ref, handoff_version: 2, status: "ringing" },
      });
      expect(
        await h.queue.findActiveForSession(h.voiceSessionId),
      ).toMatchObject({
        assignedAgentId: operatorId,
        reason: "需要真人",
        handoffId: ref,
      });
      expect(await h.state()).toMatchObject({
        session: { sessionVersion: 2 },
        rows: [{ handoff_id: ref }],
      });
      for (const name of ["get_handoff_status", "cancel_handoff"]) {
        expect(
          await h.execute({ name, args: { handoff_ref: "x".repeat(160) } }),
        ).toMatchObject({
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
        });
      }
      expect(
        (await h.queue.findActiveForSession(h.voiceSessionId))?.handoffId,
      ).toBe(ref);
    }, 20_000);

    it("reports an unavailable queue when the session lock outlasts the lock timeout", async () => {
      const h = await fixture();
      const before = await h.state();
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
          [h.voiceSessionId],
        );
        expect(await h.request()).toMatchObject({
          outcome: "unavailable",
          error_code: "CAPABILITY_UNAVAILABLE",
          data: { status: "unavailable" },
        });
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      expect(await h.state()).toEqual(before);
    }, 15_000);

    it.each([
      ["lease", "OWNER_CHANGED"],
      ["version", "RESOURCE_NOT_ACCESSIBLE"],
    ] as const)(
      "fences a concurrent %s change before the enqueue write",
      async (change, code) => {
        const h = await fixture();
        // Commit the competing edit after admission and before the enqueue
        // transaction begins. No handoff or session write is stubbed.
        vi.spyOn(h.db, "connect").mockImplementationOnce(async () => {
          await h.sessions.casUpdateSessionControl(
            h.voiceSessionId,
            1,
            change === "lease"
              ? { leaseEpoch: 2 }
              : { dialogState: "collecting" },
          );
          return pool.connect();
        });
        expect(await h.request()).toMatchObject({
          outcome: "rejected",
          error_code: code,
        });
        expect(await h.state()).toMatchObject({
          session: {
            dialogState: change === "lease" ? "confirming" : "collecting",
            conversationMode: "active",
            sessionVersion: 2,
            leaseEpoch: change === "lease" ? 2 : 1,
            activeConfirmationId: h.confirmationId,
          },
          ticket: { state: "readback_playing" },
          rows: [],
        });
      },
    );

    it("preserves an accepted confirmation with a pending command proof across rollback and enqueue", async () => {
      const h = await fixture({ confirmationState: "accepted" });
      const commands = new VoiceBookingCommandService(
        h.booking,
        h.rawFixture.makeEvidence(h.booking) as never,
        h.rawFixture.products as never,
        h.rawFixture.areas as never,
        h.rawFixture.access,
      );
      const accepted = await commands.accept(
        "fixture-provider",
        h.rawFixture.request,
      );
      expect(accepted.status).toBe("pending");
      const before = await h.state();
      expect(before).toMatchObject({
        session: {
          dialogState: "committing",
          commitStatus: "pending",
          sessionVersion: 2,
          activeConfirmationId: h.confirmationId,
        },
        ticket: { state: "accepted" },
        rows: [],
      });

      await pool.query(
        "ALTER TABLE voice.handoff ADD CONSTRAINT injected_failure CHECK (state <> 'queued') NOT VALID",
      );
      try {
        expect(await h.request()).toMatchObject({
          outcome: "unavailable",
          error_code: "CAPABILITY_UNAVAILABLE",
          data: { status: "unavailable" },
        });
        expect(await h.state()).toEqual(before);
      } finally {
        await pool.query(
          "ALTER TABLE voice.handoff DROP CONSTRAINT injected_failure",
        );
      }

      const queued = await h.request();
      expect(queued).toMatchObject({
        outcome: "ok",
        data: { status: "queued", handoff_version: 3 },
      });
      expect(await h.state()).toMatchObject({
        session: {
          dialogState: "handoff_wait",
          conversationMode: "handoff_wait",
          commitStatus: "pending",
          sessionVersion: 3,
          activeConfirmationId: null,
        },
        ticket: { state: "accepted" },
        rows: [{ handoff_id: queued.data.handoff_ref }],
      });
    });
  },
);
