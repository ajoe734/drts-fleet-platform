import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { ServiceAreaService } from "../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingCommandService } from "../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceCheckpointRepository } from "../../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceCommandRunnerService } from "../../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceEvidenceService } from "../../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { hostedControlUrl, withVoiceAudioDatabase } from "./postgres-run";
import { assertHangupReplay, readHangup } from "./readback";

const replayFixture: Parameters<typeof assertHangupReplay>[0] = {
  action: "create_owned_order",
  intentId: "intent",
  operationRef: "operation",
  confirmationId: "confirmation",
  proposalVersion: 1,
  draftVersion: 1,
  receiptId: "receipt",
  receiptVersion: 1,
  orderId: "order",
  orderVersion: 2,
  orderStatus: "assigned",
  orderRecordingSha256: computePayloadHash({
    recordingId: "recording",
    recordingEvidenceRef: "synthetic/manifest",
  }),
  qualificationSha256: "a".repeat(64),
  requirementsSha256: "c".repeat(64),
  callState: "awaiting_dispatch",
  hangup: null,
  dispatchWorkId: "dispatch-work",
  dispatchWorkStatus: "completed",
  dispatchCommandId: null,
  dispatchJobs: [{ id: "job", status: "assigned" }],
  offers: [
    {
      id: "assignment",
      jobId: "job",
      taskId: "task",
      status: "assigned",
      acceptanceDeadline: "2026-12-12T00:01:00.000Z",
    },
  ],
  driverTasks: [
    { id: "task", assignmentId: "assignment", status: "pending_acceptance" },
  ],
};

describe("voice audio PostgreSQL guard (offline)", () => {
  const control = "postgresql://synthetic@127.0.0.1:5432/voice_audio_control";
  it("rejects implicit activation before executing the run callback", async () => {
    const unreachable = async () => {
      throw new Error("run callback executed");
    };
    await expect(
      withVoiceAudioDatabase({ DATABASE_URL: control }, unreachable),
    ).rejects.toThrow("requires an authorized hosted run");
  });
  it("accepts the dedicated runner control target", () => {
    expect(
      hostedControlUrl({
        VOICE_AUDIO_HOSTED_PG: "1",
        VOICE_AUDIO_PG_CONTROL_URL: control,
      }).pathname,
    ).toBe("/voice_audio_control");
  });
  it.each([
    "postgresql://synthetic@db.example.com/voice_audio_control",
    "postgresql://synthetic@127.0.0.1/drts_fleet_platform",
    `${control}?host=db.example.com`,
    `${control}?dbname=another_database`,
  ])("rejects unrelated configuration %s", (url) => {
    expect(() =>
      hostedControlUrl({
        VOICE_AUDIO_HOSTED_PG: "1",
        VOICE_AUDIO_PG_CONTROL_URL: url,
      }),
    ).toThrow("dedicated loopback");
  });
});

describe("hangup readback (offline PG row boundary)", () => {
  const session = {
    voiceSessionId: "session",
    callId: "call",
    providerAccountId: "provider",
    dialogState: "closed",
    mediaState: "ended",
    recordingState: "finalized",
    lastAppliedControlSequence: 5,
    sessionVersion: 8,
  };
  const close = {
    voiceSessionId: session.voiceSessionId,
    pbxCarrierLegId: "leg",
    recordingId: "recording",
    closeEvent: {
      source: "media_worker",
      sourceEventId: "source-1",
      eventType: "call.ended",
      sequence: 5,
      occurredAt: "2026-12-12T00:00:00.000Z",
      payload: { reason: "caller_hangup" },
    },
  } as const;
  const event = {
    event_id: "close-1",
    leg_id: "leg",
    provider_account_id: "provider",
    source: "media_worker",
    source_event_id: "source-1",
    event_type: "call.ended",
    sequence: "5",
    occurred_at: new Date(close.closeEvent.occurredAt),
    payload: { reason: "caller_hangup" },
  };
  const setup = {
    work_id: "setup",
    dedupe_key: "finalize_recording:ai:call",
    status: "completed",
    payload_ref: null,
  };
  const payload = {
    voiceSessionId: "session",
    callId: "call",
    brandId: "brand",
    linkedOrderId: "order",
    recordingId: "recording",
    closedAt: close.closeEvent.occurredAt,
  };
  const work = {
    work_id: "work-1",
    dedupe_key: "finalize_recording:ai:session",
    status: "pending",
    payload_ref: JSON.stringify(payload),
  };
  const scope = {
    brandId: payload.brandId,
    callId: session.callId,
    recordingId: close.recordingId,
    legId: close.pbxCarrierLegId,
  };
  const closure = {
    kind: "closure",
    eventKey: "closure",
    scope,
    payload: {
      closedEventId: "recorder-ended",
      endedAt: close.closeEvent.occurredAt,
      endMs: 1000,
      checkpointRefs: [],
    },
  };
  const recorderPayload = { ...scope, voiceSessionId: session.voiceSessionId };
  const recorderWork = {
    ...work,
    payload_ref: JSON.stringify(recorderPayload),
  };
  const bound = {
    recordingState: "bound",
    recordingId: payload.recordingId,
    recordingEvidenceRef: "synthetic/manifest",
  };
  const terminal = {
    attempt_audit_id: "audit",
    work_id: work.work_id,
    attempt_no: 1,
    lease_epoch: 1,
  };
  const completed = {
    ...work,
    status: "completed",
    attempt: 1,
    lease_epoch: 1,
  };
  function read(
    events: unknown[],
    items: unknown[],
    journal: unknown[] = [],
    { observed = session, audits = [terminal], call = bound } = {},
  ) {
    const link = {
      voice_session_id: session.voiceSessionId,
      call_id: session.callId,
      brand_id: "brand",
      intent_id: "intent",
      bound_order_id: "order",
      resource_type: "order",
      resource_ref: "order",
      created_at: event.occurred_at,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: events })
      .mockResolvedValueOnce({ rows: items })
      .mockResolvedValueOnce({ rows: [link] })
      .mockResolvedValueOnce({ rows: [link] })
      .mockResolvedValueOnce({ rows: journal.map((payload) => ({ payload })) })
      .mockResolvedValueOnce({ rows: audits })
      .mockResolvedValueOnce({ rows: [{ record: call }] });
    const voice = new VoiceBookingRepository(
      new DatabaseService({ query } as unknown as Pool),
    );
    return readHangup(
      { query },
      observed,
      "brand",
      {
        intentId: "intent",
        orderId: "order",
        recordingWorkId: "setup",
        close,
      },
      voice,
    );
  }
  const hangup = {
    sessionVersion: 8,
    recordingState: "finalized",
    completion: null,
    eventId: "close-1",
    sourceEventId: "source-1",
    workId: "work-1",
    dedupeKey: "finalize_recording:ai:session",
    workPayloadSha256: computePayloadHash(payload),
    closureSha256: null,
  };
  it("distinguishes the close work from the completed recorder prerequisite", async () => {
    await expect(read([event], [work, setup])).resolves.toEqual(hangup);
  });
  it.each([
    { fault: "missing", rows: [] },
    {
      fault: "duplicate",
      rows: [
        event,
        {
          ...event,
          event_id: "close-2",
          source_event_id: "source-2",
          sequence: "6",
        },
      ],
    },
    {
      fault: "other source ID",
      rows: [{ ...event, source_event_id: "source-2" }],
    },
    { fault: "other leg", rows: [{ ...event, leg_id: "foreign" }] },
    { fault: "changed payload", rows: [{ ...event, payload: {} }] },
  ])("rejects a close event with $fault", async ({ rows }) => {
    await expect(read(rows, [setup, work])).rejects.toThrow(
      "matching durable close event",
    );
  });
  it.each([
    { fault: "missing", rows: [setup] },
    {
      fault: "duplicate",
      rows: [
        setup,
        work,
        { ...work, work_id: "work-2", dedupe_key: "another-key" },
      ],
    },
    {
      fault: "other key",
      rows: [setup, { ...work, dedupe_key: "another-key" }],
    },
    {
      fault: "other order",
      rows: [
        setup,
        {
          ...work,
          payload_ref: JSON.stringify({ ...payload, linkedOrderId: "foreign" }),
        },
      ],
    },
    {
      fault: "other close time",
      rows: [
        setup,
        {
          ...work,
          payload_ref: JSON.stringify({ ...payload, closedAt: "other" }),
        },
      ],
    },
    {
      fault: "malformed payload",
      rows: [setup, { ...work, payload_ref: "{" }],
    },
  ])("rejects finalize_recording with $fault", async ({ rows }) => {
    await expect(read([event], rows)).rejects.toThrow("finalize_recording");
  });
  it("does not exempt unrelated recorder work", async () => {
    await expect(
      read([event], [work, { ...setup, dedupe_key: "foreign" }]),
    ).rejects.toThrow("pre-booking recorder work");
  });

  const closed = { ...replayFixture, callState: "closed", hangup };
  it.each(["recorder", "session"])(
    "accepts either closure order with %s first",
    async (producer) => {
      const items = [setup, producer === "recorder" ? recorderWork : work];
      const first = await read(
        [event],
        items,
        producer === "recorder" ? [closure] : [],
      );
      const replayed = await read([event], items, [closure]);
      assertHangupReplay(
        replayFixture,
        { ...closed, hangup: first },
        { ...closed, hangup: replayed },
      );
      expect(replayed?.closureSha256).toBe(computePayloadHash(closure));
    },
  );
  it("requires durable closure for the recorder payload", async () => {
    await expect(read([event], [setup, recorderWork])).rejects.toThrow(
      "finalize_recording",
    );
  });
  it.each([
    { fault: "duplicate", journal: [closure, closure] },
    { fault: "other event key", journal: [{ ...closure, eventKey: "other" }] },
    ...Object.keys(scope).map((key) => ({
      fault: key,
      journal: [{ ...closure, scope: { ...scope, [key]: "foreign" } }],
    })),
  ])(
    "rejects a conflicting persisted closure ($fault) with either producer",
    async ({ journal }) => {
      for (const item of [work, recorderWork])
        await expect(read([event], [setup, item], journal)).rejects.toThrow(
          "closure",
        );
    },
  );
  it.each([...Object.keys(recorderPayload), "linkedOrderId", "closedAt"])(
    "rejects a changed or mixed recorder payload (%s)",
    async (key) => {
      const item = {
        ...work,
        payload_ref: JSON.stringify({ ...recorderPayload, [key]: "other" }),
      };
      await expect(read([event], [setup, item], [closure])).rejects.toThrow(
        "finalize_recording",
      );
    },
  );
  it("pins the original producer and any observed closure through replay", async () => {
    const first = await read([event], [setup, work], [closure]);
    const changed = {
      ...closure,
      payload: { ...closure.payload, endMs: 1001 },
    };
    for (const replayed of [
      await read([event], [setup, recorderWork], [closure]),
      await read([event], [setup, work], [changed]),
      await read([event], [setup, work]),
    ])
      expect(() =>
        assertHangupReplay(
          replayFixture,
          { ...closed, hangup: first },
          { ...closed, hangup: replayed },
        ),
      ).toThrow("changed the close event");
  });
  async function replayWithStatus(status: string) {
    const first = await read([event], [setup, work]);
    const replayed = await read([event], [setup, { ...work, status }]);
    assertHangupReplay(
      replayFixture,
      { ...closed, hangup: first },
      { ...closed, hangup: replayed },
    );
  }
  it.each(["pending", "leased"])(
    "allows the same finalize_recording job to be %s on replay",
    async (status) => {
      await expect(replayWithStatus(status)).resolves.toBeUndefined();
    },
  );
  it("accepts one session increment from the runner completing the same finalize_recording", async () => {
    const job = {
      ...work,
      voice_session_id: session.voiceSessionId,
      work_type: "finalize_recording",
      attempt: 0,
      lease_epoch: 0,
    };
    const observed = { ...session };
    const audits: (typeof terminal)[] = [];
    const call = { ...bound };
    const first = await read([event], [setup, job]);
    // Only the PG client and recorder are synthetic. Feed the runner's actual
    // lease, completion, audit and session writes into the second observation.
    const rows = (...values: unknown[]) => ({
      rows: structuredClone(values),
      rowCount: values.length,
    });
    async function query(text: string, params: unknown[] = []) {
      const sql = text.trim().replace(/\s+/g, " ");
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)) return rows();
      if (sql.startsWith("WITH candidate AS")) {
        Object.assign(job, { status: "leased", attempt: 1, lease_epoch: 1 });
        return rows(job);
      }
      if (sql.includes("to_regclass")) return rows({ exists: true });
      if (sql.startsWith("INSERT INTO voice.phase1_work_item_attempt_audits")) {
        if (sql.includes("'terminal', 'completed'")) {
          expect(params).toEqual([job.work_id, job.attempt, job.lease_epoch]);
          audits.push(terminal);
        }
        return rows();
      }
      if (sql.startsWith("SELECT s.call_id, scope.brand_id"))
        return rows({
          call_id: scope.callId,
          brand_id: scope.brandId,
          bound_order_id: payload.linkedOrderId,
        });
      if (
        sql.startsWith("SELECT payload FROM voice.recording_continuation_event")
      )
        return rows({ payload: closure });
      if (sql.startsWith("UPDATE voice.work_item SET status = 'completed'")) {
        expect(params).toEqual([job.work_id, job.lease_epoch]);
        expect(job.status).toBe("leased");
        job.status = "completed";
        return rows(job);
      }
      if (sql.startsWith("SELECT voice_session_id FROM voice.session"))
        return rows({ voice_session_id: job.voice_session_id });
      if (sql.startsWith("SELECT record FROM crm.phase1_call_sessions"))
        return rows({ record: call });
      if (sql.startsWith("UPDATE crm.phase1_call_sessions")) {
        Object.assign(call, JSON.parse(String(params[1])));
        return rows();
      }
      if (
        sql.startsWith("UPDATE voice.session SET recording_state = 'finalized'")
      ) {
        expect(params).toEqual([session.voiceSessionId]);
        expect(sql).toContain("session_version = session_version + 1");
        observed.recordingState = "finalized";
        observed.sessionVersion++;
        return rows();
      }
      if (
        sql.startsWith(
          "SELECT record, aggregate_version FROM ops.phase1_owned_orders",
        )
      )
        return rows({
          record: { ...bound, complianceFlags: ["recording_bound"] },
          aggregate_version: 2,
        });
      throw new Error("Unexpected recording query or order rewrite");
    }
    const db = new DatabaseService({
      query,
      connect: async () => ({ query, release() {} }),
    } as unknown as Pool);
    const voice = new VoiceBookingRepository(db);
    const commands = new VoiceBookingCommandService(
      voice,
      new VoiceEvidenceService(new VoiceCheckpointRepository(db), voice),
      new ServiceProductService(new AuditNotificationService()),
      new ServiceAreaService(),
    );
    const runner = new VoiceCommandRunnerService(
      commands,
      new OwnedMobilityRepository(db),
      undefined,
      undefined,
      undefined,
      {
        async finalizeRecording(args) {
          expect(args.scope).toEqual(scope);
          const { endedAt, closedEventId, endMs } = closure.payload;
          return {
            scope,
            recordingId: scope.recordingId,
            verifiedAt: endedAt,
            coverage: {
              startMs: 0,
              endMs,
              channels: ["inbound", "outbound"],
              closedEventId,
              endedAt,
            },
            manifestRef: {
              objectKey: bound.recordingEvidenceRef,
              objectVersion: "1",
              checksum: "a".repeat(64),
              byteLength: 64,
              durableAt: endedAt,
            },
          };
        },
      },
    );
    expect(
      await runner.runOnce({ supportedTypes: ["finalize_recording"] }),
    ).toMatchObject({ success: true, workId: work.work_id });
    expect(job.status).toBe("completed");
    expect(audits).toHaveLength(1);
    expect(observed.sessionVersion).toBe(session.sessionVersion + 1);
    const after = await read([event], [setup, job], [closure], {
      observed,
      audits,
      call,
    });
    assertHangupReplay(
      replayFixture,
      { ...closed, hangup: first },
      { ...closed, hangup: after },
    );
  });

  it.each([
    { fault: "missing terminal audit", audits: [] },
    {
      fault: "two successful attempts",
      audits: [
        terminal,
        { ...terminal, attempt_audit_id: "extra", attempt_no: 2 },
      ],
    },
    { fault: "another job", audits: [{ ...terminal, work_id: "setup" }] },
    { fault: "another lease", audits: [{ ...terminal, lease_epoch: 2 }] },
    { fault: "another attempt", audits: [{ ...terminal, attempt_no: 2 }] },
    {
      fault: "unfinished session",
      observed: { ...session, recordingState: "finalizing" },
    },
    {
      fault: "failed session",
      observed: { ...session, recordingState: "failed" },
    },
    { fault: "unbound call", call: { ...bound, recordingState: "pending" } },
    { fault: "another recording", call: { ...bound, recordingId: "other" } },
    {
      fault: "empty manifest reference",
      call: { ...bound, recordingEvidenceRef: " " },
    },
  ])("rejects completed work with $fault", async (options) => {
    await expect(
      read([event], [setup, completed], [closure], options),
    ).rejects.toThrow("finalize_recording");
  });
  it("rejects completion without a persisted closure", async () => {
    await expect(read([event], [setup, completed])).rejects.toThrow(
      "finalize_recording",
    );
  });
  it("rejects a completion whose manifest differs from the stable order", async () => {
    const after = await read([event], [setup, completed], [closure], {
      observed: { ...session, sessionVersion: 9 },
      call: { ...bound, recordingEvidenceRef: "different" },
    });
    expect(() =>
      assertHangupReplay(replayFixture, closed, { ...closed, hangup: after }),
    ).toThrow("changed the close event");
  });
  it.each([7, 8, 10])(
    "rejects completion if the version goes from 8 to %i",
    async (sessionVersion) => {
      const after = await read([event], [setup, completed], [closure], {
        observed: { ...session, sessionVersion },
      });
      expect(() =>
        assertHangupReplay(replayFixture, closed, { ...closed, hangup: after }),
      ).toThrow("changed the close event");
    },
  );
  it.each(["pending", "leased"])(
    "allows %s to complete once and pins that completion on later reads",
    async (status) => {
      const first = await read(
        [event],
        [setup, { ...work, status }],
        [closure],
        { observed: { ...session, recordingState: "finalizing" } },
      );
      const after = await read([event], [setup, completed], [closure], {
        observed: { ...session, sessionVersion: 9 },
      });
      const finished = { ...closed, hangup: after };
      assertHangupReplay(replayFixture, { ...closed, hangup: first }, finished);
      assertHangupReplay(replayFixture, finished, finished);
      const reverted = await read([event], [setup, work], [closure], {
        observed: { ...session, sessionVersion: 9 },
      });
      const replaced = await read([event], [setup, completed], [closure], {
        observed: { ...session, sessionVersion: 9 },
        audits: [{ ...terminal, attempt_audit_id: "other" }],
      });
      for (const changed of [reverted, replaced]) {
        expect(() =>
          assertHangupReplay(replayFixture, finished, {
            ...closed,
            hangup: changed,
          }),
        ).toThrow("changed the close event");
      }
      expect(() =>
        assertHangupReplay(replayFixture, closed, {
          ...finished,
          orderVersion: 3,
        }),
      ).toThrow("changed the committed booking");
    },
  );
  it.each(["failed", "dead_letter"])(
    "rejects a %s finalize_recording job on first close or same-ID replay",
    async (status) => {
      await expect(replayWithStatus(status)).rejects.toThrow(
        "finalize_recording",
      );
      await expect(read([event], [setup, { ...work, status }])).rejects.toThrow(
        "finalize_recording",
      );
    },
  );
  it("accepts a closed session with the original durable business identities", () => {
    expect(() =>
      assertHangupReplay(replayFixture, closed, closed),
    ).not.toThrow();
  });
  it("requires a durably closed call", () => {
    expect(() =>
      assertHangupReplay(replayFixture, closed, replayFixture),
    ).toThrow("persisted call closure");
  });
  it("requires pre-close evidence", () => {
    expect(() => assertHangupReplay(closed, closed, closed)).toThrow(
      "persisted call closure",
    );
  });
  it("rejects closed state alone without a durable hangup", () => {
    const missing = { ...closed, hangup: null };
    expect(() => assertHangupReplay(replayFixture, missing, missing)).toThrow(
      "persisted call closure",
    );
  });
  it.each([
    { eventId: "close-2" },
    { sourceEventId: "source-2" },
    { workId: "work-2" },
    { dedupeKey: "another-key" },
    { sessionVersion: 9 },
  ])("rejects replaced hangup evidence %j", (change) => {
    expect(() =>
      assertHangupReplay(replayFixture, closed, {
        ...closed,
        hangup: { ...hangup, ...change },
      }),
    ).toThrow("changed the close event");
  });
  it.each([
    { operationRef: "another-operation" },
    { confirmationId: "another-confirmation" },
    { receiptId: "another-receipt" },
    { receiptVersion: 2 },
    { orderId: "another-order" },
    { orderVersion: 3 },
    { orderRecordingSha256: "e".repeat(64) },
    { qualificationSha256: "b".repeat(64) },
    { requirementsSha256: "d".repeat(64) },
    { dispatchJobs: [] },
    { offers: [] },
    { driverTasks: [] },
  ])("rejects changed replay evidence %j", (change) => {
    expect(() =>
      assertHangupReplay(replayFixture, closed, { ...closed, ...change }),
    ).toThrow("changed the committed booking or dispatch");
  });
});
