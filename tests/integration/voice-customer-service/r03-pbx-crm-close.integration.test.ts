/**
 * VCS-TELEPHONY-001-DEV-11: a PBX call that has ended leaves the operator's
 * active list, whichever way it ended.
 *
 * Calls are created by the formal PBX admission and ended by the formal
 * hangup services. The operator's view is read through `CallcenterService`,
 * as the callcenter page does. The PBX, the recorder and its object storage
 * are simulated. Nothing here changes a call's status by SQL. Some cases of the
 * recovery delete queued work or reset `recording_state`, as old data has it.
 *
 * Needs `UV_BOOKING_TEST_DATABASE_URL`; a skipped run is not evidence.
 */
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { CallcenterRepository } from "../../../apps/api/src/modules/callcenter/callcenter.repository";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceLineScopeService } from "../../../apps/api/src/modules/voice-booking/voice-line-scope.service";
import { VoicePbxAdmissionService } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";
import { VoicePolicyService } from "../../../apps/api/src/modules/voice-booking/voice-policy.service";
import { VoiceUsageService } from "../../../apps/api/src/modules/voice-booking/voice-usage.service";
import { VoiceBookingMetricsService } from "../../../apps/api/src/observability/voice-booking-metrics.service";
import {
  createW7PgHarness,
  WORKLOAD_IDENTITY,
  type SeededSession,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const line = { providerAccountId: "r03-crm-close", dnis: "1001" };
const brandId = "r03-crm-close";
const callerPhone = "0900000511";
const agentId = "agent-crm-close";
const endpointName = "PJSIP_agent_crm_close";

describe.skipIf(!connectionString)(
  "R03 ended PBX calls in the callcenter (PostgreSQL)",
  () => {
    let pg: W7PgHarness;
    let admission: VoicePbxAdmissionService;
    let callcenter: CallcenterService;
    let lineBindingId: string;
    let routeProfileId: string;

    beforeAll(async () => {
      pg = await createW7PgHarness(connectionString!);
      routeProfileId = randomUUID();
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_ID", routeProfileId);
      vi.stubEnv("VOICE_PBX_ROUTE_PROFILE_VERSION", "1");
      vi.stubEnv(
        "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
        JSON.stringify([{ brandId, operatorId: agentId, endpointName }]),
      );
      await pg.pool.query(
        `INSERT INTO voice.resource_scope (brand_id, granted_by, runtime_mapping)
         VALUES ($1, 'r03', $2::jsonb)`,
        [
          brandId,
          JSON.stringify({
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
          }),
        ],
      );
      const policy = new VoicePolicyService(pg.bookingRepo, pg.database);
      ({ lineBindingId } = await policy.upsertLineBindingDurable(undefined, {
        ...line,
        brandId,
        operatingProfileId: "r03",
      }));
      await policy.publishRouteProfileDurable(undefined, {
        profileId: routeProfileId,
        version: 1,
        languages: ["zh-TW"],
        models: {},
        capabilities: {},
        retryPolicy: {},
        humanFallback: {},
        recordingPolicy: {},
      });
      admission = new VoicePbxAdmissionService(
        new VoiceLineScopeService(pg.bookingRepo),
        pg.bookingRepo,
        pg.capabilityService,
        policy,
      );
      callcenter = new CallcenterService(
        pg.auditService,
        new CallcenterRepository(pg.database),
        pg.bookingRepo,
        undefined,
        pg.handoffQueueService,
      );
    }, 60_000);

    afterEach(() => vi.restoreAllMocks());

    afterAll(async () => {
      vi.unstubAllEnvs();
      await pg?.close();
    });

    async function admit() {
      const providerCallId = randomUUID();
      const { sessionId, carrierLegId } = await admission.admitCall(
        WORKLOAD_IDENTITY,
        { ...line, providerCallId, assertedCallerPhone: callerPhone },
      );
      const session = await pg.sessionService.getSession(sessionId);
      const { rows } = await pg.pool.query<{ started_at: Date }>(
        "SELECT started_at FROM voice.call_leg WHERE leg_id = $1",
        [carrierLegId],
      );
      const at = (offset: number) =>
        new Date(rows[0]!.started_at.getTime() + offset).toISOString();
      const seeded: SeededSession = {
        voiceSessionId: sessionId,
        callId: session.callId,
        ...line,
        providerCallId,
        brandId,
        scopeId: session.resourceScopeId,
        lineBindingId,
        routeProfileId,
        callerPhone,
      };
      return {
        ...seeded,
        at,
        carrierLegId: carrierLegId!,
        hangup: {
          voiceSessionId: sessionId,
          resourceScopeId: session.resourceScopeId,
          routeProfileVersion: session.routeProfileVersion,
          leaseEpoch: session.leaseEpoch,
          carrierChannelId: providerCallId,
          carrierLegId: carrierLegId!,
          occurredAt: at(2000),
        },
      };
    }

    type Call = Awaited<ReturnType<typeof admit>>;

    const requestHuman = (call: Call) =>
      pg.handoffService.enqueueWaitingHandoff({
        voiceSessionId: call.voiceSessionId,
        initiatedBy: "customer_request",
        reasonSummary: "乘客要求真人",
        customerGoal: "找真人客服",
        expectedLeaseEpoch: call.hangup.leaseEpoch,
      });

    /** Rings an agent, joins the call and saves that the agent is heard. */
    async function connectHuman(call: Call) {
      const { handoffRef } = await requestHuman(call);
      await pg.handoffQueueService.assignAgent(handoffRef, agentId);
      const takeover = await pg.handoffService.beginTakeover({
        voiceSessionId: call.voiceSessionId,
        handoffRef,
        agentId,
        expectedLeaseEpoch: call.hangup.leaseEpoch,
      });
      const pbx = {
        routeProfileVersion: 1,
        proof: {
          carrierChannelId: call.providerCallId,
          agentChannelId: `agent-${randomUUID()}`,
          relayChannelId: `relay-${randomUUID()}`,
          bridgeId: `bridge-${randomUUID()}`,
          endpointName,
        },
      };
      const completion = {
        voiceSessionId: call.voiceSessionId,
        handoffId: handoffRef,
        expectedSessionVersion: takeover.expectedSessionVersion,
        expectedLeaseEpoch: takeover.reboundLeaseEpoch,
        agentId,
        resourceScopeId: call.scopeId,
        expectedBridgeAttempt: takeover.expectedBridgeAttempt,
        pbx,
      };
      await pg.handoffService.preparePbxHandoffCompletion(completion);
      const { leaseEpoch } =
        await pg.handoffService.completeHandoffToHuman(completion);
      await pg.handoffService.recordMediaActivationAck({
        voiceSessionId: call.voiceSessionId,
        handoffRef,
        expectedLeaseEpoch: leaseEpoch,
        mediaAckVersion: 1,
      });
      return (leg: "caller" | "agent") =>
        pg.handoffService.handlePostBridgeDrop({
          voiceSessionId: call.voiceSessionId,
          handoffId: handoffRef,
          resourceScopeId: call.scopeId,
          expectedLeaseEpoch: leaseEpoch,
          expectedSessionVersion: undefined,
          expectedBridgeAttempt: takeover.expectedBridgeAttempt,
          agentId,
          hangupReason: leg === "caller" ? "caller_hangup" : "callee_hangup",
          callerStillConnected: leg === "agent",
          pbx,
        });
    }

    /** Admission needs a scope without an operating unit, and the harness's
     * draft names one. Set it for the booking only. */
    async function confirmBooking(call: Call) {
      const owner = (unit: string | null) =>
        pg.pool.query(
          "UPDATE voice.resource_scope SET operating_unit_id = $2 WHERE scope_id = $1",
          [call.scopeId, unit],
        );
      onTestFinished(async () => void (await owner(null)));
      await owner(`w7-${call.scopeId}`);
      return pg.prepareFormalBookingCommand(call);
    }

    async function acceptBooking(call: Call) {
      const booking = await confirmBooking(call);
      const accepted = await booking.accept();
      expect(accepted.status).toBe("pending");
      return { ...booking, commandId: accepted.commandId };
    }

    /** Everything a hangup may or may not touch, straight from the tables. */
    const stored = async (call: Pick<SeededSession, "voiceSessionId">) =>
      (
        await pg.pool.query<{
          crm: Record<string, unknown> & { record: Record<string, unknown> };
          session: Record<string, unknown>;
          leg_ended_at: Date | null;
          close_events: number;
          receipts: number;
          handoffs: number;
          work: string[] | null;
        }>(
          `SELECT to_jsonb(c) AS crm, to_jsonb(s) AS session,
             (SELECT max(leg.ended_at) FROM voice.call_leg leg
                WHERE leg.voice_session_id = s.voice_session_id) AS leg_ended_at,
             (SELECT count(*)::int FROM voice.session_event e
                WHERE e.voice_session_id = s.voice_session_id AND e.event_type = 'call.ended') AS close_events,
             (SELECT count(*)::int FROM voice.command_receipt r WHERE r.call_id = s.call_id) AS receipts,
             (SELECT count(*)::int FROM voice.handoff h
                WHERE h.voice_session_id = s.voice_session_id) AS handoffs,
             (SELECT array_agg(w.work_type ORDER BY w.work_type) FROM voice.work_item w
                WHERE w.voice_session_id = s.voice_session_id
                   OR w.dedupe_key = 'finalize_recording:call:' || s.call_id) AS work
           FROM voice.session s JOIN crm.phase1_call_sessions c ON c.call_id = s.call_id
           WHERE s.voice_session_id = $1`,
          [call.voiceSessionId],
        )
      ).rows[0]!;

    /** What the callcenter page gets for one call, from the list and the
     * detail. Both must agree. */
    async function shown(call: Pick<SeededSession, "callId">) {
      const detail = await callcenter.getCallSessionForRead(call.callId);
      const listed = (await callcenter.listCallSessionsForRead()).filter(
        (row) => row.callId === call.callId,
      );
      expect(listed).toEqual([detail]);
      return detail;
    }

    async function expectActive(call: Call) {
      const view = await shown(call);
      expect(view).toMatchObject({ status: "active", endedAt: null });
      expect(view.flags).not.toContain("closed");
      expect((await stored(call)).crm.status).toBe("active");
    }

    async function expectEnded(call: Call, endedAt: string) {
      const view = await shown(call);
      expect(view).toMatchObject({ status: "closed", endedAt });
      expect(view.flags.filter((flag) => flag === "closed")).toHaveLength(1);
      const row = await stored(call);
      expect(row.crm).toMatchObject({
        status: "closed",
        record: { status: "closed", endedAt },
      });
      return { view, row };
    }

    /** The recorder starts `finalize_recording` for a call that ends without
     * a handoff. Every other way of ending a call starts it by itself. */
    async function expectSessionClosed(
      call: Call,
      endedAt: string,
      finalizers = 1,
    ) {
      const { view, row } = await expectEnded(call, endedAt);
      expect(view.conversationMode).toBe("closed");
      expect(row.session).toMatchObject({
        dialog_state: "closed",
        media_state: "ended",
        conversation_mode: "closed",
      });
      expect(row.close_events).toBe(1);
      expect(
        (row.work ?? []).filter((work) => work === "finalize_recording"),
      ).toHaveLength(finalizers);
      return row;
    }

    /** The recorder reports the end of its recording. */
    async function closeRecording(call: Call) {
      const scope = {
        brandId,
        callId: call.callId,
        recordingId: `recording-${call.voiceSessionId}`,
        legId: call.carrierLegId,
      };
      await pg.bookingRepo.appendRecordingContinuation(call.voiceSessionId, {
        kind: "closure",
        eventKey: "closure",
        scope,
        payload: {
          closedEventId: "recorder-closed",
          endedAt: call.hangup.occurredAt,
          endMs: 1000,
          checkpointRefs: [],
        },
      });
      return scope;
    }

    /** The formal runner. Only the recorder's storage is simulated. */
    const recorderFor = (
      call: Call,
      commands: ConstructorParameters<typeof VoiceCommandRunnerService>[0],
    ) =>
      new VoiceCommandRunnerService(
        commands,
        pg.ordersRepo,
        pg.dispatchExecutor,
        undefined,
        undefined,
        {
          finalizeRecording: async ({ scope }) => ({
            recordingId: scope.recordingId,
            scope: { ...scope, legId: scope.legId! },
            manifestRef: {
              objectKey: `simulated/${scope.recordingId}`,
              objectVersion: "1",
              checksum: "a".repeat(64),
              byteLength: 128,
              durableAt: call.at(3000),
            },
            coverage: {
              startMs: 0,
              endMs: 1000,
              channels: ["inbound", "outbound"],
              closedEventId: "recorder-closed",
              endedAt: call.hangup.occurredAt,
            },
            verifiedAt: call.at(4000),
          }),
        },
      );

    /** The status of each `finalize_recording` work of this call, under the
     * key of its voice session (`ai`) or of its callcenter record (`call`). */
    const finalizers = async (call: Pick<Call, "callId">) =>
      (
        await pg.pool.query<{ work: string }>(
          `SELECT split_part(dedupe_key, ':', 2) || ' ' || status AS work
           FROM voice.work_item
           WHERE work_type = 'finalize_recording' AND payload_ref::jsonb->>'callId' = $1
           ORDER BY dedupe_key`,
          [call.callId],
        )
      ).rows.map(({ work }) => work);

    it("closes a call that ended without a handoff, and leaves the recording to the recorder", async () => {
      const call = await admit();
      const other = await admit();
      await expectActive(call);
      const before = await stored(call);

      await expect(
        pg.handoffService.closePbxHandoffCarrier(call.hangup),
      ).resolves.toEqual({ sessionClosed: true });
      const row = await expectSessionClosed(call, call.hangup.occurredAt, 0);
      expect(row.leg_ended_at).toEqual(new Date(call.hangup.occurredAt));
      expect(row.work).toBeNull();
      expect(row.session).toEqual({
        ...before.session,
        dialog_state: "closed",
        media_state: "ended",
        conversation_mode: "closed",
        session_version: Number(before.session.session_version) + 1,
        last_applied_control_sequence:
          Number(before.session.last_applied_control_sequence) + 1,
        updated_at: expect.any(String),
      });
      const { status, endedAt, flags, ...kept } = before.crm.record;
      expect(row.crm.record).toEqual({
        ...kept,
        status: "closed",
        endedAt: call.hangup.occurredAt,
        flags: [...(flags as string[]), "closed"],
      });
      expect([status, endedAt]).toEqual(["active", null]);
      await expectActive(other);

      // The same hangup again, with another clock reading, changes nothing.
      await expect(
        pg.handoffService.closePbxHandoffCarrier({
          ...call.hangup,
          occurredAt: call.at(60_000),
        }),
      ).resolves.toEqual({ sessionClosed: false });

      // Neither does a request for a human that was still on its way.
      await expect(requestHuman(call)).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_FOUND",
      });
      await expect(
        pg.handoffService.initiateHandoff({
          voiceSessionId: call.voiceSessionId,
          expectedSessionVersion: Number(before.session.session_version),
          expectedLeaseEpoch: call.hangup.leaseEpoch,
          reason: "customer_requested",
        }),
      ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_FOUND" });
      expect(await stored(call)).toEqual(row);
      expect(row.handoffs).toBe(0);
      await expectActive(other);
    });

    it("refuses a booking first submitted after the hangup, although the caller had confirmed it", async () => {
      const call = await admit();
      const { accept } = await confirmBooking(call);
      const confirmed = await stored(call);
      expect(confirmed).toMatchObject({
        session: { dialog_state: "confirming", commit_status: "none" },
        receipts: 0,
      });

      await pg.handoffService.closePbxHandoffCarrier(call.hangup);
      const closed = await expectSessionClosed(call, call.hangup.occurredAt, 0);
      await expect(accept()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
      });
      expect(await stored(call)).toEqual(closed);
      expect(closed).toMatchObject({ receipts: 0, work: null });
    });

    it("tells a tool call that arrives after the hangup why it is refused", async () => {
      const call = await admit();
      const controller = new VoiceBookingController(
        new VoiceBookingMetricsService(),
        new VoiceUsageService(pg.bookingRepo),
        undefined,
        pg.capabilityService,
        pg.capabilityGuard,
        pg.sessionService,
        pg.bookingRepo,
        pg.authorizationService,
        pg.handoffService,
      );
      const { token } = pg.capabilityService.issue(WORKLOAD_IDENTITY, {
        voiceSessionId: call.voiceSessionId,
        resourceScopeId: call.scopeId,
        routeProfileVersion: call.hangup.routeProfileVersion,
        leaseEpoch: call.hangup.leaseEpoch,
        scopes: ["session_execute", "order_read_bound"],
        ttlSeconds: 300,
      });
      const listBookings = () =>
        controller.executeToolCall(
          call.voiceSessionId,
          { authorization: `Bearer ${token}` },
          {
            toolCall: { name: "list_bookings", args: {} },
            trustedContext: pg.makeTrustedContext(call),
          },
        );
      expect((await listBookings()).data.outcome).toBe("needs_identity");

      await pg.handoffService.closePbxHandoffCarrier(call.hangup);
      const closed = await stored(call);
      const refused = await listBookings().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ApiRequestError);
      expect(refused).toMatchObject({
        status: 409,
        code: "VOICE_SESSION_NOT_OWNER",
      });
      expect(await stored(call)).toEqual(closed);

      // Any other fault is still one, also when the call has ended.
      vi.spyOn(pg.bookingRepo, "findSessionById").mockRejectedValueOnce(
        new Error("synthetic storage fault"),
      );
      await expect(listBookings()).rejects.toThrow("synthetic storage fault");
    });

    it.each(["hangup", "booking"] as const)(
      "settles a hangup and a booking that wait for the same call: %s first",
      async (first) => {
        const call = await admit();
        const booking = await confirmBooking(call);
        const start = {
          hangup: () => pg.handoffService.closePbxHandoffCarrier(call.hangup),
          booking: booking.accept,
        };
        const running: Record<string, Promise<unknown>> = {};
        const holder = await pg.pool.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(
            "SELECT 1 FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
            [call.voiceSessionId],
          );
          const second = first === "hangup" ? "booking" : "hangup";
          for (const [index, side] of ([first, second] as const).entries()) {
            running[side] = start[side]();
            running[side].catch(() => undefined);
            await expect
              .poll(
                async () =>
                  (
                    await pg.pool.query(
                      `SELECT 1 FROM pg_stat_activity
                       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
                    )
                  ).rowCount,
                { interval: 20, timeout: 1_500 },
              )
              .toBe(index + 1);
          }
        } finally {
          await holder.query("ROLLBACK");
          holder.release();
        }
        const [hungUp, booked] = await Promise.allSettled([
          running.hangup,
          running.booking,
        ]);
        expect(hungUp).toEqual({
          status: "fulfilled",
          value: { sessionClosed: true },
        });
        const row = await expectSessionClosed(call, call.hangup.occurredAt, 0);
        if (first === "hangup") {
          expect(booked).toMatchObject({
            status: "rejected",
            reason: { code: "VOICE_SESSION_NOT_OWNER" },
          });
          expect(row).toMatchObject({ receipts: 0, work: null });
          return;
        }
        // Accepted before the call ended: it still becomes one order, and
        // sending it again returns the same receipt.
        expect(booked).toMatchObject({
          status: "fulfilled",
          value: { status: "pending" },
        });
        const { commandId } = await booking.accept();
        const { orderId } = await booking.runner.execute(commandId);
        expect(orderId).toBeTruthy();
        const done = await expectSessionClosed(call, call.hangup.occurredAt, 0);
        expect(done.session).toMatchObject({ commit_status: "succeeded" });
        expect(done.receipts).toBe(1);
      },
    );

    it("closes a call whose next event is stored but was never applied", async () => {
      const call = await admit();
      const event = (sequence: number, mediaEpoch: number) =>
        pg.sessionService.recordControlEvent({
          voiceSessionId: call.voiceSessionId,
          legId: call.carrierLegId,
          source: "media_worker",
          providerAccountId: call.providerAccountId,
          sourceEventId: `${call.voiceSessionId}:${sequence}`,
          occurredAt: call.at(1000),
          sequence,
          mediaEpoch,
          leaseEpoch: call.hangup.leaseEpoch,
          eventType: "dtmf",
          payload: { digit: "1" },
        });
      await expect(event(1, 0)).resolves.toMatchObject({ applied: true });
      await expect(event(2, 1)).resolves.toMatchObject({ gap: true });

      await expect(
        pg.handoffService.closePbxHandoffCarrier(call.hangup),
      ).resolves.toEqual({ sessionClosed: true });
      const row = await expectSessionClosed(call, call.hangup.occurredAt, 0);
      // The event that was never applied is not passed over.
      expect(Number(row.session.last_applied_control_sequence)).toBe(1);
    });

    it.each(["the hangup is reported again", "a request for a human arrives"])(
      "closes a call that an older API left open after its leg had ended, once %s",
      async (event) => {
        const call = await admit();
        // Before this change a hangup without a handoff saved only this.
        await pg.pool.query(
          "UPDATE voice.call_leg SET ended_at = $2 WHERE leg_id = $1",
          [call.carrierLegId, call.hangup.occurredAt],
        );
        if (event.startsWith("a request")) {
          await expect(requestHuman(call)).rejects.toMatchObject({
            code: "VOICE_SESSION_NOT_FOUND",
          });
          await expectSessionClosed(call, call.hangup.occurredAt);
          expect(
            (await pg.handoffQueueService.listQueuedItems()).map(
              (item) => item.voiceSessionId,
            ),
          ).not.toContain(call.voiceSessionId);
          return;
        }
        await expect(
          pg.handoffService.closePbxHandoffCarrier({
            ...call.hangup,
            occurredAt: call.at(60_000),
          }),
        ).resolves.toEqual({ sessionClosed: true });
        const row = await expectSessionClosed(call, call.hangup.occurredAt, 0);
        expect(row.leg_ended_at).toEqual(new Date(call.hangup.occurredAt));
      },
    );

    it("closes a call that ends while waiting for a human", async () => {
      const call = await admit();
      await requestHuman(call);
      await expectActive(call);
      await expect(
        pg.handoffService.closePbxHandoffCarrier(call.hangup),
      ).resolves.toEqual({ sessionClosed: true });
      const closed = await expectSessionClosed(call, call.hangup.occurredAt);
      await expect(
        pg.handoffService.closePbxHandoffCarrier(call.hangup),
      ).resolves.toEqual({ sessionClosed: false });
      expect(await stored(call)).toEqual(closed);
    });

    it("keeps the call active when only the agent leaves, and closes it when the caller does", async () => {
      const agentLeft = await admit();
      const dropAgent = await connectHuman(agentLeft);
      await expectActive(agentLeft);
      await expect(dropAgent("agent")).resolves.toMatchObject({
        sessionClosed: false,
        redispatched: true,
      });
      await expectActive(agentLeft);

      const call = await admit();
      const drop = await connectHuman(call);
      expect((await shown(call)).conversationMode).toBe("human");
      await expect(drop("caller")).resolves.toMatchObject({
        sessionClosed: true,
      });
      const { leg_ended_at } = await stored(call);
      const closed = await expectSessionClosed(
        call,
        leg_ended_at!.toISOString(),
      );
      await expect(drop("caller")).resolves.toMatchObject({
        sessionClosed: true,
      });
      expect(await stored(call)).toEqual(closed);
      await expectActive(agentLeft);
    });

    it.each(["ordinary hangup", "hangup while waiting"] as const)(
      "still completes the accepted order and the recording: %s",
      async (kind) => {
        const call = await admit();
        const booking = await acceptBooking(call);
        if (kind === "hangup while waiting") await requestHuman(call);
        await pg.handoffService.closePbxHandoffCarrier(call.hangup);
        await expectSessionClosed(
          call,
          call.hangup.occurredAt,
          kind === "ordinary hangup" ? 0 : 1,
        );

        const { orderId } = await booking.runner.execute(booking.commandId);
        expect(orderId).toBeTruthy();
        const endedAt = call.hangup.occurredAt;
        const recording = await closeRecording(call);
        const recorder = recorderFor(call, booking.commands);
        // Earlier cases left work without a recording. It fails and waits.
        const finished: unknown[] = [];
        for (;;) {
          const done = await recorder.runOnce({
            supportedTypes: ["finalize_recording"],
          });
          if (!done) break;
          if (done.success) finished.push(done.result);
          else expect(done.error).toContain("identity_unavailable");
        }
        expect(finished).toMatchObject([{ callId: call.callId }]);

        const { view } = await expectEnded(call, endedAt);
        const row = await expectSessionClosed(call, endedAt);
        expect(view).toMatchObject({
          linkedOrderId: orderId,
          recordingId: recording.recordingId,
          recordingState: "ready",
        });
        expect(row.session).toMatchObject({ recording_state: "finalized" });
        for (const work of ["finalize_recording", "request_dispatch"])
          expect(row.work?.filter((type) => type === work)).toHaveLength(1);
        const orders = await pg.pool.query(
          `SELECT o.order_id, o.record->>'recordingId' AS recording_id, r.status
           FROM ops.phase1_owned_orders o JOIN voice.command_receipt r USING (order_id)
           WHERE o.call_id = $1`,
          [call.callId],
        );
        expect(orders.rows).toEqual([
          {
            order_id: orderId,
            recording_id: recording.recordingId,
            status: "succeeded",
          },
        ]);
      },
    );

    describe("the recovery of recordings that were never queued", () => {
      const recover = () => pg.sessionService.recoverPendingRecordingSessions();
      const recoverCalls = async () =>
        (await callcenter.recoverPendingRecordingCalls()).enqueued;
      /** As an older deployment left it: closed, and nothing queued. */
      const loseWork = (call: Pick<Call, "callId">) =>
        pg.pool.query(
          `DELETE FROM voice.work_item
           WHERE work_type = 'finalize_recording' AND payload_ref::jsonb->>'callId' = $1`,
          [call.callId],
        );
      // Other cases leave calls behind. Queue what is theirs first.
      beforeEach(async () => {
        await recover();
        await recoverCalls();
      });
      // The callcenter leaves every recording of a voice session alone.
      afterEach(async () => expect(await recoverCalls()).toBe(0));

      it("queues nothing for an ordinary hangup of a call without a recording", async () => {
        const call = await admit();
        await pg.handoffService.closePbxHandoffCarrier(call.hangup);
        const closed = await expectSessionClosed(
          call,
          call.hangup.occurredAt,
          0,
        );
        await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
        expect(await stored(call)).toEqual(closed);
      });

      it("leaves a recording that is still to end to its recorder, which then completes it once", async () => {
        const call = await admit();
        const booking = await acceptBooking(call);
        await pg.handoffService.closePbxHandoffCarrier(call.hangup);
        const { orderId } = await booking.runner.execute(booking.commandId);
        const recorder = recorderFor(call, booking.commands);
        const run = () =>
          recorder.runOnce({ supportedTypes: ["finalize_recording"] });
        while (await run()); // What earlier cases left.

        await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
        expect(await recoverCalls()).toBe(0);
        expect(await run()).toBeNull();
        expect(await finalizers(call)).toEqual([]);

        const { recordingId } = await closeRecording(call);
        expect(await finalizers(call)).toEqual(["ai pending"]);
        await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
        expect(await recoverCalls()).toBe(0);
        expect(await run()).toMatchObject({
          success: true,
          result: { callId: call.callId },
        });
        expect(await finalizers(call)).toEqual(["ai completed"]);
        // A callback saves the call again, without the mark that the runner
        // left on its recording.
        const { callbackTaskId } = await callcenter.createCallbackTaskForWrite(
          call.callId,
          { dueAt: call.at(600_000), note: "synthetic" },
        );
        expect((await stored(call)).crm.record).toMatchObject({
          recordingId,
          recordingState: "ready",
        });
        await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
        expect(await recoverCalls()).toBe(0);
        expect(await run()).toBeNull();
        expect(await finalizers(call)).toEqual(["ai completed"]);

        const { view, row } = await expectEnded(call, call.hangup.occurredAt);
        expect(view).toMatchObject({
          linkedOrderId: orderId,
          recordingId,
          recordingState: "ready",
          callbackTask: { callbackTaskId, status: "pending" },
        });
        expect(
          row.work?.filter((type) => type === "request_dispatch"),
        ).toHaveLength(1);
      });

      it("queues nothing for a recording that was attached before the hangup", async () => {
        const call = await admit();
        expect(await recoverCalls()).toBe(0);
        const recordingId = `attached-${call.callId}`;
        await callcenter.attachRecordingCallbackForWrite(call.callId, {
          recordingId,
        });
        await pg.handoffService.closePbxHandoffCarrier(call.hangup);
        await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
        expect(await recoverCalls()).toBe(0);
        expect(await finalizers(call)).toEqual([]);
        const { view } = await expectEnded(call, call.hangup.occurredAt);
        expect(view).toMatchObject({ recordingId, recordingState: "ready" });
      });

      it("still queues, once, what only the callcenter waits for", async () => {
        const human = await callcenter.openCallSessionForWrite({
          callType: "booking",
          callerPhone,
          agentId,
        });
        await callcenter.closeCallSessionForWrite(human.callId);
        // An agent of an AI call asks for a recording that no recorder of the
        // voice session will report.
        const taken = await admit();
        await pg.handoffService.closePbxHandoffCarrier(taken.hangup);
        await callcenter.markRecordingPendingForWrite(taken.callId);
        for (const call of [human, taken]) {
          expect(await finalizers(call)).toEqual(["call pending"]);
          await loseWork(call);
        }
        await expect(recover()).resolves.toMatchObject({ enqueued: 0 });
        expect(await recoverCalls()).toBe(2);
        for (const call of [human, taken])
          expect(await finalizers(call)).toEqual(["call pending"]);
      });

      it("queues a recording that has ended but whose work is missing", async () => {
        const call = await admit();
        await pg.handoffService.closePbxHandoffCarrier(call.hangup);
        await closeRecording(call);
        await loseWork(call);
        expect(await recoverCalls()).toBe(0);
        await expect(recover()).resolves.toEqual({ scanned: 1, enqueued: 1 });
        expect(await finalizers(call)).toEqual(["ai pending"]);
      });

      it.each([
        [
          "a hangup while waiting for a human",
          async (call: Call): Promise<void> => {
            await requestHuman(call);
            await pg.handoffService.closePbxHandoffCarrier(call.hangup);
          },
        ],
        [
          "a caller who leaves the agent",
          async (call: Call): Promise<void> =>
            void (await (
              await connectHuman(call)
            )("caller")),
        ],
        [
          "a close that names its version only",
          async ({ voiceSessionId }: Call): Promise<void> => {
            const { sessionVersion } =
              await pg.sessionService.getSession(voiceSessionId);
            await pg.sessionService.closeSession(
              voiceSessionId,
              sessionVersion,
            );
          },
        ],
        [
          "a close from before the recording state was kept",
          async ({ voiceSessionId }: Call): Promise<void> => {
            const { sessionVersion } =
              await pg.sessionService.getSession(voiceSessionId);
            await pg.sessionService.closeSession(
              voiceSessionId,
              sessionVersion,
            );
            await pg.pool.query(
              "UPDATE voice.session SET recording_state = 'starting' WHERE voice_session_id = $1",
              [voiceSessionId],
            );
          },
        ],
      ] as const)("still queues the lost work of %s, once", async (_, end) => {
        const call = await admit();
        await end(call);
        expect(await finalizers(call)).toEqual(["ai pending"]);
        await loseWork(call);
        expect(await recoverCalls()).toBe(0);
        await expect(recover()).resolves.toEqual({ scanned: 1, enqueued: 1 });
        expect(await finalizers(call)).toEqual(["ai pending"]);
        await expect(recover()).resolves.toEqual({ scanned: 0, enqueued: 0 });
      });
    });

    it("refuses another leg, channel, lease, scope or version without ending either call", async () => {
      const call = await admit();
      const other = await admit();
      const refused = async () => {
        const before = await stored(call);
        for (const mismatch of [
          { carrierLegId: other.carrierLegId },
          { carrierChannelId: other.providerCallId },
          { leaseEpoch: call.hangup.leaseEpoch + 1 },
          { resourceScopeId: randomUUID() },
          { routeProfileVersion: 2 },
        ])
          await expect(
            pg.handoffService.closePbxHandoffCarrier({
              ...call.hangup,
              ...mismatch,
            }),
            JSON.stringify(mismatch),
          ).rejects.toMatchObject({ code: "VOICE_SESSION_NOT_OWNER" });
        expect(await stored(call)).toEqual(before);
        await expectActive(call);
        await expectActive(other);
      };
      await refused();
      await requestHuman(call);
      await refused();
    });

    it.each(["ordinary hangup", "hangup while waiting"] as const)(
      "saves the leg, the session and the call together or not at all: %s",
      async (kind) => {
        const call = await admit();
        if (kind === "hangup while waiting") await requestHuman(call);
        const before = await stored(call);
        // The commit is lost after every write of the hangup succeeded.
        const connect = pg.database.connect.bind(pg.database);
        vi.spyOn(pg.database, "connect").mockImplementation(async () => {
          const client = await connect();
          return new Proxy(client, {
            get(target, key) {
              if (key === "query")
                return (...args: Parameters<typeof target.query>) =>
                  String(args[0]) === "COMMIT"
                    ? Promise.reject(new Error("commit lost"))
                    : target.query(...args);
              const value = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        });
        await expect(
          pg.handoffService.closePbxHandoffCarrier(call.hangup),
        ).rejects.toThrow("commit lost");
        vi.restoreAllMocks();
        expect(await stored(call)).toEqual(before);
        await expectActive(call);

        await pg.handoffService.closePbxHandoffCarrier(call.hangup);
        await expectSessionClosed(
          call,
          call.hangup.occurredAt,
          kind === "ordinary hangup" ? 0 : 1,
        );
      },
    );

    it("keeps an operator's earlier close, and an operator's later write keeps the call ended", async () => {
      const closedFirst = await admit();
      await callcenter.closeCallSessionForWrite(closedFirst.callId, {
        endedAt: closedFirst.at(1100),
      });
      const { crm } = await stored(closedFirst);
      await pg.handoffService.closePbxHandoffCarrier(closedFirst.hangup);
      expect((await stored(closedFirst)).crm).toEqual(crm);
      await expectEnded(closedFirst, closedFirst.at(1100));

      const call = await admit();
      await pg.handoffService.closePbxHandoffCarrier(call.hangup);
      await callcenter.markRecordingPendingForWrite(call.callId, { agentId });
      const { view } = await expectEnded(call, call.hangup.occurredAt);
      expect(view.agentId).toBe(agentId);
      await expect(
        callcenter.takeoverAiCallSession(call.callId, { operatorId: agentId }),
      ).rejects.toMatchObject({ code: "SESSION_CLOSED" });

      // A recording reported early leaves the call active with an end time.
      const recorded = await admit();
      await callcenter.attachRecordingCallbackForWrite(recorded.callId, {
        recordingId: `early-${recorded.callId}`,
        endedAt: recorded.at(1200),
      });
      expect(await shown(recorded)).toMatchObject({
        status: "active",
        endedAt: recorded.at(1200),
      });
      await pg.handoffService.closePbxHandoffCarrier(recorded.hangup);
      await expectEnded(recorded, recorded.at(1200));
    });

    it("does not end the record of another session, a call answered by a person, or a call whose leg is still up", async () => {
      const call = await admit();
      const human = await callcenter.openCallSessionForWrite({
        callType: "booking",
        callerPhone,
        agentId,
      });
      // A second voice session on the same call record. Only the linked one
      // may end it. The record this session was seeded with is not needed.
      const second = await pg.seedSession({
        brandId: "r03-crm-close-second",
        withCarrierLeg: true,
      });
      await pg.pool.query(
        "UPDATE voice.session SET call_id = $1 WHERE voice_session_id = $2",
        [call.callId, second.voiceSessionId],
      );
      await pg.pool.query(
        "DELETE FROM crm.phase1_call_sessions WHERE call_id = $1",
        [second.callId],
      );
      const { rows } = await pg.pool.query<{ leg_id: string }>(
        "SELECT leg_id FROM voice.call_leg WHERE voice_session_id = $1",
        [second.voiceSessionId],
      );
      await pg.handoffService.closePbxHandoffCarrier({
        voiceSessionId: second.voiceSessionId,
        resourceScopeId: second.scopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        carrierChannelId: second.providerCallId,
        carrierLegId: rows[0]!.leg_id,
        occurredAt: new Date(Date.now() + 1000).toISOString(),
      });
      expect((await stored(second)).leg_ended_at).not.toBeNull();
      await expectActive(call);

      // Closing a session without naming a PBX leg settles only the session.
      const noLeg = await admit();
      const { crm, session } = await stored(noLeg);
      await pg.sessionService.closeSession(
        noLeg.voiceSessionId,
        Number(session.session_version),
      );
      const after = await stored(noLeg);
      expect(after.leg_ended_at).toBeNull();
      expect(after.session).toMatchObject({
        dialog_state: "closed",
        media_state: "ended",
        conversation_mode: "closed",
      });
      expect(after.crm).toMatchObject({ status: "active", record: crm.record });

      // A record that is not an AI call stays as it is, even when linked.
      const notVoice = await admit();
      await pg.pool.query(
        `UPDATE crm.phase1_call_sessions
           SET record = record || '{"sourceChannel":"human"}' WHERE call_id = $1`,
        [notVoice.callId],
      );
      await pg.handoffService.closePbxHandoffCarrier(notVoice.hangup);
      expect((await stored(notVoice)).leg_ended_at).not.toBeNull();
      await expectActive(notVoice);

      await pg.handoffService.closePbxHandoffCarrier(call.hangup);
      await expectEnded(call, call.hangup.occurredAt);
      expect(await shown(human)).toMatchObject({
        status: "active",
        endedAt: null,
      });
    });
  },
);
