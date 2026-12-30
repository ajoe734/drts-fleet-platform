import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { computePayloadHash } from "../../../../apps/api/src/common/idempotency";
import { VoiceBookingRepository } from "../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { hostedControlUrl, withVoiceAudioDatabase } from "./postgres-run";
import { assertHangupReplay, readHangup, verifyRequirements } from "./readback";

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
  otherComplianceSha256: computePayloadHash([]),
  recordingExceptions: [],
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
    providerCallId: "provider-call",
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
    {
      observed = session,
      audits = [terminal],
      call = bound,
      closed = { close } as Pick<
        Parameters<typeof readHangup>[3],
        "close" | "recorderClose" | "unrecordedClose"
      >,
    } = {},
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
      // Work of the callcenter names no session. Only its key finds it.
      .mockImplementationOnce(async (sql: string, params: unknown[]) => ({
        rows: items.filter(
          (item) =>
            (item as { voice_session_id?: null }).voice_session_id !== null ||
            (sql.includes("'finalize_recording:call:' || $2") &&
              params[1] === session.callId),
        ),
      }))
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
        ...closed,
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
      fault: "a second one from the callcenter",
      rows: [
        setup,
        work,
        {
          ...work,
          work_id: "work-2",
          voice_session_id: null,
          dedupe_key: "finalize_recording:call:call",
        },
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
  describe("ordinary caller hangup", () => {
    const open = {
      ...session,
      dialogState: "awaiting_dispatch",
      mediaState: "active",
    };
    // The one event that the API writes for a hangup without a handoff.
    const ended = {
      ...event,
      source: "pbx_handoff",
      source_event_id: "session-close:session",
      payload: {
        carrierChannelId: session.providerCallId,
        carrierLegId: "leg",
      },
    };
    const wrongEvents: [string, unknown[]][] = [
      ["no close event", []],
      ["two close events", [ended, { ...ended, event_id: "close-2" }]],
      ["another producer", [{ ...ended, source: "media_worker" }]],
      ["another source ID", [{ ...ended, source_event_id: "source-1" }]],
      ["another kind of event", [{ ...ended, event_type: "session.closed" }]],
      ["another ended leg", [{ ...ended, leg_id: "other" }]],
      ["another account", [{ ...ended, provider_account_id: "other" }]],
      [
        "another channel",
        [{ ...ended, payload: { ...ended.payload, carrierChannelId: "x" } }],
      ],
      ["an empty payload", [{ ...ended, payload: null }]],
    ];
    const recorderClose: {
      voiceSessionId: string;
      pbxCarrierLegId: string;
      recordingId: string;
      endedAt: string;
      endMs: number;
    } = {
      voiceSessionId: session.voiceSessionId,
      pbxCarrierLegId: close.pbxCarrierLegId,
      recordingId: close.recordingId,
      endedAt: closure.payload.endedAt,
      endMs: closure.payload.endMs,
    };
    const finished = { ...completed, payload_ref: recorderWork.payload_ref };
    const after = (
      change: Partial<typeof recorderClose> = {},
      {
        events = [ended] as unknown[],
        items = [setup, finished] as unknown[],
        journal = [closure] as unknown[],
        state = session,
      } = {},
    ) =>
      read(events, items, journal, {
        observed: state,
        closed: { recorderClose: { ...recorderClose, ...change } },
      });
    it("accepts a closed session whose recording only the recorder finished", async () => {
      await expect(after()).resolves.toMatchObject({
        eventId: "close-1",
        sourceEventId: "session-close:session",
        workId: finished.work_id,
        closureSha256: computePayloadHash(closure),
        completion: { attemptId: "audit" },
      });
    });
    it.each([
      ["another end", { endedAt: "2026-12-12T00:00:00.020Z" }],
      ["another length", { endMs: 980 }],
      ["another recording", { recordingId: "other" }],
      ["another leg", { pbxCarrierLegId: "other" }],
      ["another session", { voiceSessionId: "other" }],
    ])("rejects %s than the source captured", async (_, change) => {
      await expect(after(change)).rejects.toThrow(/closure|close event/);
    });
    it.each(wrongEvents)("rejects %s", async (_, events) => {
      await expect(after({}, { events })).rejects.toThrow("close event");
    });
    it("rejects a missing or unfinished recording, a duplicate and an open session", async () => {
      for (const change of [
        { journal: [] },
        { items: [setup] },
        { items: [setup, { ...finished, status: "pending" }] },
        { items: [setup, { ...finished, status: "failed" }] },
        { items: [setup, finished, { ...finished, work_id: "work-2" }] },
        { items: [setup, { ...finished, payload_ref: work.payload_ref }] },
        { state: open },
        { state: { ...session, mediaState: "active" } },
        { state: open, events: [] },
      ])
        await expect(after({}, change)).rejects.toThrow();
    });

    const unrecordedClose: {
      voiceSessionId: string;
      pbxCarrierLegId: string;
    } = {
      voiceSessionId: session.voiceSessionId,
      pbxCarrierLegId: close.pbxCarrierLegId,
    };
    const unrecorded = (
      change: Partial<typeof unrecordedClose> = {},
      {
        events = [ended] as unknown[],
        items = [setup] as unknown[],
        journal = [] as unknown[],
        state = session,
      } = {},
    ) => {
      const query = vi
        .fn()
        .mockResolvedValueOnce({ rows: events })
        .mockResolvedValueOnce({ rows: items })
        .mockResolvedValueOnce({
          rows: journal.map((entry) => ({ payload: entry })),
        });
      return readHangup(
        { query },
        state,
        "brand",
        {
          intentId: "intent",
          orderId: "order",
          recordingWorkId: "setup",
          unrecordedClose: { ...unrecordedClose, ...change },
        },
        new VoiceBookingRepository(
          new DatabaseService({ query } as unknown as Pool),
        ),
      );
    };
    it("accepts the same hangup without a recorder, and finalizes nothing", async () => {
      await expect(unrecorded()).resolves.toEqual({
        sessionVersion: 8,
        recordingState: "finalized",
        completion: null,
        eventId: "close-1",
        sourceEventId: "session-close:session",
        workId: null,
        dedupeKey: null,
        workPayloadSha256: null,
        closureSha256: null,
      });
    });
    it.each(wrongEvents)("rejects %s without a recorder", async (_, events) => {
      await expect(unrecorded({}, { events })).rejects.toThrow("close event");
    });
    it("rejects an open session, another call and any recording without a recorder", async () => {
      for (const [change, stored] of [
        [{ pbxCarrierLegId: "other" }, {}],
        [{ voiceSessionId: "other" }, {}],
        [{}, { state: open }],
        [{}, { items: [setup, work] }],
        [{}, { items: [setup, finished] }],
        [{}, { journal: [closure] }],
      ] as const)
        await expect(
          unrecorded(change, stored as Parameters<typeof unrecorded>[1]),
        ).rejects.toThrow();
    });
    it("does not accept two kinds of closure at once", async () => {
      for (const closed of [
        { close, recorderClose },
        { close, unrecordedClose },
        { recorderClose, unrecordedClose },
      ])
        await expect(
          read([event], [setup, work], [], { closed }),
        ).rejects.toThrow("one kind of closure");
    });
  });
  it("requires durable closure for the recorder payload", async () => {
    await expect(read([event], [setup, recorderWork])).rejects.toThrow(
      "finalize_recording",
    );
  });
  it("does not infer a missing ID for an explicit close or recorder payload", async () => {
    for (const original of [payload, recorderPayload]) {
      const item = {
        ...work,
        payload_ref: JSON.stringify({ ...original, recordingId: null }),
      };
      await expect(read([event], [setup, item], [closure])).rejects.toThrow(
        "finalize_recording",
      );
    }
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

describe("booking requirements against the catalog revisions", () => {
  const caller = "synthetic";
  const contact = { name: "Voice Caller", phone: caller };
  const createdAt = "2026-12-12T00:00:10.000Z";
  const catalog = {
    runtimePolicyUpdatedAt: "2026-12-12T00:00:01.000Z",
    serviceProductUpdatedAt: "2026-12-12T00:00:02.000Z",
  };
  const version = ({
    runtimePolicyUpdatedAt,
    serviceProductUpdatedAt,
  }: typeof catalog) =>
    `voice-v1:1:${runtimePolicyUpdatedAt}:${serviceProductUpdatedAt}`;
  const scope = { resourceScopeId: "scope", scopeVersion: 1 };
  type Args = Parameters<typeof verifyRequirements>;
  const check = (
    payload: Record<string, unknown>,
    observed: Args[4],
    policyVersion = version(catalog),
  ) =>
    verifyRequirements(
      {
        createdAt,
        bookingQualification: scope,
        bookingRequirements: {
          passengerCount: 1,
          luggageCount: 0,
          luggageSize: "standard",
          requiredCapabilities: [],
          bookerContact: contact,
          passengerContact: contact,
          driverContactRole: "passenger",
          policyVersion,
          validationReference: "11111111-1111-4111-8111-111111111111",
        },
        luggageCount: 0,
        passenger: contact,
        notes: null,
      } as unknown as Args[0],
      {
        proposalRef: "proposal",
        policyVersion: "scope-v1",
        locationEvidenceRefs: ["pickup", "dropoff"],
        payload: { passengerCount: 1, qualificationScope: scope, ...payload },
      } as unknown as Args[1],
      caller,
      caller,
      observed,
    );
  it("accepts a model's booking whose revisions were read from the database", () => {
    expect(check({}, catalog)).toMatch(/^[a-f0-9]{64}$/);
  });
  it("still checks D1's proposal against the revisions it stores itself", () => {
    expect(check(catalog, undefined)).toBe(check({}, catalog));
    expect(check(catalog, catalog)).toBe(check({}, catalog));
    const changed = {
      ...catalog,
      serviceProductUpdatedAt: "2026-12-12T00:00:03.000Z",
    };
    expect(() => check(changed, undefined)).toThrow("differ from confirmed");
    // The caller's own reading never replaces what the proposal says.
    expect(() => check(changed, catalog)).toThrow("catalog revisions differ");
    expect(() => check(catalog, changed, version(changed))).toThrow(
      "catalog revisions differ",
    );
  });
  it.each(["runtimePolicyUpdatedAt", "serviceProductUpdatedAt"] as const)(
    "rejects a changed, later or missing %s",
    (field) => {
      const other = { ...catalog, [field]: "2026-12-12T00:00:03.000Z" };
      expect(() => check({}, other)).toThrow("differ from confirmed");
      expect(() => check({}, catalog, version(other))).toThrow(
        "differ from confirmed",
      );
      const later = { ...catalog, [field]: "2026-12-12T00:00:10.001Z" };
      expect(() => check({}, later, version(later))).toThrow(
        "lack the confirmed scope",
      );
      const partial = { ...catalog, [field]: undefined } as never;
      expect(() => check({}, partial)).toThrow("Invalid booking timing");
      // Half of D1's pair is no reason to fall back to the other source.
      expect(() => check({ [field]: catalog[field] }, catalog)).toThrow(
        "catalog revisions differ",
      );
    },
  );
  it("rejects a model's booking without any revision", () => {
    expect(() => check({}, undefined)).toThrow("Missing catalog revisions");
  });
});
