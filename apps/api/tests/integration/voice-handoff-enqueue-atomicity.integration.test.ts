import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  NativeConfirmationUtterance,
  TrustedExecutionContext,
} from "@drts/contracts";

import { seedVoiceDispatchWorkFixture } from "../../../../tests/support/voice-dispatch-workitem-postgres-fixture";
import { callbackOtpProvider } from "../../../../tests/unit/voice-r03-callback-recipient-20261210/verified-callback";
import { VoiceCapabilityGuard } from "../../src/common/auth/voice-capability.guard";
import { VoiceCapabilityService } from "../../src/common/auth/voice-capability.service";
import { DatabaseService } from "../../src/common/db";
import { VoiceHandoffQueueRepository } from "../../src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../src/modules/callcenter/voice-handoff-queue.service";
import { GeoProviderConfigService } from "../../src/modules/geo/geo-provider-config.service";
import { GeoService } from "../../src/modules/geo/geo.service";
import { VoiceBookingAuthorizationService } from "../../src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingRepository } from "../../src/modules/voice-booking/voice-booking.repository";
import { VoiceCallbackService } from "../../src/modules/voice-booking/voice-callback.service";
import { VoiceConfirmationService } from "../../src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../src/modules/voice-booking/voice-contact.service";
import { VoiceDomainToolPorts } from "../../src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceHandoffService } from "../../src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../src/modules/voice-booking/voice-session.service";
import { VoiceToolGatewayService } from "../../src/modules/voice-booking/voice-tool-gateway.service";

const connectionString = process.env.VOICE_HANDOFF_TEST_DATABASE_URL;
const run = promisify(execFile);

describe.skipIf(!connectionString)(
  "voice handoff on migrated PostgreSQL",
  () => {
    const name = `handoff_${randomUUID().replaceAll("-", "")}`;
    let admin: Pool;
    let pool: Pool;
    let created = false;

    beforeAll(async () => {
      const url = new URL(connectionString!);
      admin = new Pool({ connectionString: url.toString() });
      await admin.query(`CREATE DATABASE "${name}"`);
      created = true;
      url.pathname = "/" + name;
      await run("psql", ["--version"]);
      const script = new URL(
        "../../../../operations/database/db-apply.sh",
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
      vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "handoff-test");
      vi.stubEnv(
        "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
        randomBytes(32).toString("base64"),
      );
    }, 240_000);

    afterAll(async () => {
      vi.unstubAllEnvs();
      try {
        await pool?.end();
        if (created) await admin.query(`DROP DATABASE "${name}"`);
      } finally {
        await admin?.end();
      }
    });

    async function fixture(geo?: GeoService) {
      const f = await seedVoiceDispatchWorkFixture(pool, {
        confirmationState: "readback_playing",
      });
      const { voiceSessionId, confirmationId, leaseEpoch } = f.request;
      await pool.query(
        "UPDATE voice.session SET active_confirmation_id = $2 WHERE voice_session_id = $1",
        [voiceSessionId, confirmationId],
      );
      const db = new DatabaseService(pool);
      const sessions = new VoiceSessionRepository(db);
      const sessionService = new VoiceSessionService(sessions);
      const booking = new VoiceBookingRepository(db);
      const queue = new VoiceHandoffQueueService(
        new VoiceHandoffQueueRepository(db),
      );
      const service = new VoiceHandoffService(
        sessions,
        sessionService,
        booking,
        queue,
      );
      const contacts = new VoiceContactService(sessions);
      const callbacks = new VoiceCallbackService(sessions, db, contacts);
      // Proposal confirmation does not use the booking-only evidence/draft ports.
      const confirmation = new VoiceConfirmationService(
        booking,
        {} as never,
        {} as never,
      );
      const ports = new VoiceDomainToolPorts(
        new VoiceHandoffToolPorts(booking, service),
        geo,
        undefined,
        {
          sessions: sessionService,
          sessionRepository: sessions,
          contacts,
          repository: booking,
          confirmation,
          drafts: {} as never,
          credential: "fixture",
        },
        undefined,
        undefined,
        {
          otp: callbackOtpProvider() as never,
          callbacks,
          handoffService: service,
        },
      );

      // Synthetic boundaries: token verification, SMS, geo and caller media.
      // Guard, scope/lease checks, gateway schemas, domain services and SQL are real.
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
        scopes: ["session_execute", "handoff_request", "address_resolve"],
      });
      const execute = async (
        toolCall: unknown,
        providerCallId: string = randomUUID(),
        confirmationUtterance?: NativeConfirmationUtterance,
      ) => {
        const session = await sessions.findSessionById(voiceSessionId);
        if (!session) throw new Error("Missing test session");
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
        const trustedContext: TrustedExecutionContext = {
          voiceSessionId,
          resourceScopeId: f.scopeId,
          routeProfileVersion: 1,
          controlOwner: "ai",
          leaseEpoch,
          sessionVersion: session.sessionVersion,
          providerConnectionGeneration: 1,
          providerCallId,
          providerResponseId:
            confirmationUtterance?.providerResponseId ??
            `resp_${providerCallId}`,
          executionRef: `exec_${providerCallId}`,
          sourceUtteranceRefs: confirmationUtterance
            ? [confirmationUtterance.sourceUtteranceRef]
            : [],
          ...(confirmationUtterance ? { confirmationUtterance } : {}),
          inputEpoch: session.inputEpoch,
          lastProcessedInputSequence: session.lastAppliedControlSequence,
        };
        const result = await gateway.executeToolCall({
          toolCall,
          trustedContext,
        });
        expect(result.correlation_ref).toBe("exec_" + providerCallId);
        return result;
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
        db,
        booking,
        contacts,
        callbacks,
        confirmation,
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

    it.each([
      { length: 120, replacement: "current" },
      { length: 121, replacement: "current" },
      { length: 160, replacement: "current" },
      { length: 160, replacement: "invalid" },
    ])(
      "VA-H11 callback with $length-character references and $replacement handoff",
      async ({ length, replacement }) => {
        const h = await fixture();
        const sid = h.voiceSessionId;
        const phone = "0900000111";
        await h.contacts.initializeContacts({
          voiceSessionId: sid,
          callerPhone: phone,
        });
        const queued = await h.request();
        expect(queued.data.conversation_mode).toBe("handoff_wait");
        const handoffRef = String(queued.data.handoff_ref);
        // The worker prefixes the provider tool call ID with "exec_".
        const callId = () => randomUUID().padEnd(length - 5, "x");
        const taskRef = "任".repeat(length - 1) + "務";
        const challenge = await h.execute(
          {
            name: "begin_identity_verification",
            args: {
              purpose: "callback_contact",
              method: "sms_otp",
              target: { kind: "claimed_contact", phone },
            },
          },
          callId(),
        );
        expect(challenge.outcome).toBe("ok");
        expect(challenge.correlation_ref).toHaveLength(length);
        const verified = await h.execute(
          {
            name: "complete_identity_verification",
            args: {
              challenge_ref: challenge.data.challenge_ref,
              code: "246810",
            },
          },
          callId(),
        );
        expect(verified).toMatchObject({
          outcome: "ok",
          data: { purpose: "callback_contact", account_verified: false },
        });
        expect(await h.booking.listApplicationEvents(sid)).toMatchObject([
          {
            eventType: "identity_verification_challenge_issued",
            operationRef: challenge.data.challenge_ref,
            causationRef: challenge.correlation_ref,
            publicProjection: { purpose: "callback_contact" },
          },
          {
            eventType: "identity_verification_challenge_consumed",
            operationRef: challenge.data.challenge_ref,
            causationRef: verified.correlation_ref,
          },
          {
            eventType: "identity_verification_contact_verified",
            operationRef: verified.data.contact_ref,
            causationRef: verified.correlation_ref,
          },
        ]);
        const pendingGoal = "詢".repeat(600);
        const window = [2, 3]
          .map((hours) =>
            new Date(Date.now() + hours * 3_600_000).toISOString(),
          )
          .join("..");
        const prepared = await h.execute(
          {
            name: "prepare_callback",
            args: {
              task_ref: taskRef,
              contact_ref: verified.data.contact_ref,
              callback_window: window,
              pending_goal: pendingGoal,
              replace_handoff_ref:
                replacement === "current" ? handoffRef : "x".repeat(length),
            },
          },
          callId(),
        );
        expect(prepared).toMatchObject({
          outcome: "ok",
          data: { task_ref: taskRef },
        });
        const proposalRef = String(prepared.data.proposal_ref);
        const operationRef = String(prepared.data.operation_ref);
        expect(
          await h.booking.findIntentByOperationRef(sid, operationRef),
        ).toMatchObject({ taskRef });
        expect(await h.booking.findProposalByRef(proposalRef)).toMatchObject({
          taskRef,
          operationRef,
          payload: { pendingGoal, callbackWindow: window },
        });
        const presented = await h.execute(
          {
            name: "present_confirmation",
            args: { proposal_ref: proposalRef },
          },
          callId(),
        );
        expect(presented.outcome).toBe("ok");
        const confirmationId = String(presented.data.confirmation_id);
        // Simulate only the media worker's post-playback attestation. Arm the
        // real confirmation and bind the answer to this exact provider call.
        const playback = { playbackSequence: 1, playbackGeneration: 1 };
        expect(
          await h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: sid,
            confirmationId,
            ...playback,
          }),
        ).toBe(true);
        const answerId = callId();
        const answer: NativeConfirmationUtterance = {
          requestId: randomUUID(),
          providerCallId: answerId,
          providerResponseId: "resp_" + answerId,
          providerItemId: randomUUID(),
          sourceUtteranceRef: randomUUID(),
          callerLegId: sid,
          confirmationId,
          echoFiltered: true,
          startedAfterPlaybackSeq: playback.playbackSequence,
          playbackGeneration: playback.playbackGeneration,
        };
        const respond = () =>
          h.execute(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: proposalRef, decision: "confirm" },
            },
            answerId,
            answer,
          );
        const result = await respond();
        const events = await h.booking.listApplicationEvents(sid);
        const tasks = await pool.query(
          "SELECT task_id, create_command_id FROM voice.callback_task WHERE voice_session_id = $1",
          [sid],
        );
        expect(events).toHaveLength(4);
        expect(events.at(-1)).toMatchObject({
          taskRef,
          operationRef,
          causationRef: "exec_" + answerId,
        });
        if (replacement === "invalid") {
          expect(result).toMatchObject({
            outcome: "rejected",
            error_code: "RESOURCE_NOT_ACCESSIBLE",
          });
          expect(events.at(-1)?.eventType).toBe("schedule_callback_failed");
          expect(tasks.rows).toEqual([]);
          expect(await h.queue.findActiveForSession(sid)).toMatchObject({
            handoffId: handoffRef,
            status: "queued",
          });
          expect((await h.state()).session?.conversationMode).toBe(
            "handoff_wait",
          );
          return;
        }
        expect(result).toMatchObject({
          outcome: "ok",
          data: {
            receipt_status: "succeeded",
            replaced_handoff_ref: handoffRef,
            operation_ref: operationRef,
            callback_ref: expect.any(String),
          },
        });
        expect(events.at(-1)).toMatchObject({
          eventType: "schedule_callback_completed",
          publicProjection: result.data,
        });
        expect(await h.queue.getHandoffItem(handoffRef)).toMatchObject({
          status: "cancelled",
          handoffStatus: "cancelled",
        });
        expect(await h.queue.findActiveForSession(sid)).toBeNull();
        expect((await h.state()).session).toMatchObject({
          conversationMode: "active",
          confirmationState: "consumed",
          activeConfirmationId: null,
        });
        const taskId = String(result.data.callback_ref);
        expect(tasks.rows).toEqual([
          { task_id: taskId, create_command_id: expect.any(String) },
        ]);
        expect(await h.callbacks.getTaskForRead(taskId)).toMatchObject({
          voiceSessionId: sid,
          status: "pending",
          contactPhone: phone,
          consentRef: confirmationId,
          reason: pendingGoal + " (" + window + ")",
        });
        expect(await respond()).toMatchObject({
          outcome: "ok",
          data: {
            idempotent_replay: true,
            callback_ref: taskId,
            task_ref: taskRef,
            receipt_status: "succeeded",
          },
        });
        expect(await h.booking.listApplicationEvents(sid)).toEqual(events);
      },
      20_000,
    );

    it("preserves the full waiting location task key on insert and conflict", async () => {
      const unexpected = async () => {
        throw new Error("Only geo search is expected");
      };
      const geo = new GeoService(
        {
          providerId: "google",
          search: async () => ({
            provider: "google",
            candidates: [],
            generatedAt: new Date().toISOString(),
          }),
          reverse: unexpected,
          resolve: unexpected,
          route: unexpected,
        },
        new GeoProviderConfigService({
          DRTS_ENV: "test",
          MAP_PROVIDER_MODE: "external",
          MAP_PROVIDER_NAME: "google",
          GOOGLE_MAPS_GEOCODING_API_KEY: "fixture",
          GOOGLE_MAPS_ROUTES_API_KEY: "fixture",
        }),
      );
      const h = await fixture(geo);
      expect((await h.request()).data.conversation_mode).toBe("handoff_wait");
      const search = (taskRef: string) =>
        h.execute({
          name: "resolve_location",
          args: {
            mode: "search",
            field: "pickup",
            description: "車站",
            task_ref: taskRef,
          },
        });
      const prefix = "地".repeat(159);
      const taskRef = prefix + "甲";
      const first = await search(taskRef);
      const ref = String(first.data.location_task_ref);
      expect(first).toMatchObject({
        outcome: "needs_input",
        data: { task_ref: taskRef, resolution_version: 1 },
      });
      const second = await search(prefix + "乙");
      expect(second.data).toMatchObject({
        task_ref: prefix + "乙",
        resolution_version: 1,
        location_task_ref: expect.any(String),
      });
      expect(second.data.location_task_ref).not.toBe(ref);
      expect((await search(taskRef)).data).toMatchObject({
        location_task_ref: ref,
        resolution_version: 2,
      });
      expect(await h.booking.findLocationTaskByRef(ref)).toMatchObject({
        taskRef,
        resolutionVersion: 2,
      });
    });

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
  },
);
