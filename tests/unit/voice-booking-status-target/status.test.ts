import { describe, expect, it, vi } from "vitest";
import { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  OpenAiRealtimeDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  createNativeBookingStatusAuthority,
  type NativeBookingWavRenderer,
} from "../../../apps/voice-media-worker/src/server/native-booking-output";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import {
  VoiceApiClient,
  type PbxBookingReceipt,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";

/**
 * VCS-INTEGRATION-001-DEV-9: binding booking status playback to the caller's
 * explicitly requested booking target and forbidding list[0] substitution.
 *
 * Scope & mocked boundaries:
 * - Offline, isolated synthetic unit tests only (NOT D2 live, NOT D3).
 * - Exercises the real `createNativeBookingStatusAuthority`, real
 *   `VoiceDispatchProjectionService.projectDispatchFromEntities`, real
 *   `VoiceApiClient` (with mocked `fetchImpl`), and real `NativeVoiceCallRoute`
 *   + `OpenAiRealtimeDuplexSession` (with an in-memory transport double).
 * - Mocked boundaries: HTTP fetch, workload identity token source, WAV
 *   synthesis renderer, and WebSocket transport.
 * - `createNativeBookingStatusAuthority` is an optional authority-to-WAV
 *   helper (not active in default `main()`) and does NOT substitute for
 *   native model audio playback in A1.
 */

const SESSION_ID = "a67809df-8c31-428d-9234-474f2ca7d966";
const SCOPE_ID = "scope-synthetic-1";
const LOUD_FRAME = new Uint8Array(160).fill(0x00);
const QUIET_FRAME = new Uint8Array(160).fill(0xff);

const baseSession = {
  voiceSessionId: SESSION_ID,
  resourceScopeId: SCOPE_ID,
  routeProfileVersion: 4,
  leaseEpoch: 2,
  sessionVersion: 8,
  controlOwner: "ai" as const,
  dialogState: "dialogue" as const,
  commitStatus: "succeeded",
  inputEpoch: 5,
  pendingInput: false,
  lastAppliedControlSequence: 3,
};

const baseVerifiedInput = {
  sessionId: SESSION_ID,
  sessionVersion: baseSession.sessionVersion,
  inputEpoch: baseSession.inputEpoch,
  mediaEpoch: 0,
};

const matchingReceipt: PbxBookingReceipt = {
  commandId: "cmd-target-1",
  status: "succeeded",
  orderId: "target",
  resultVersion: 2,
};

function closedWav(sampleRateHz = 8_000): Uint8Array {
  const wav = Buffer.alloc(44 + 160 * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRateHz, 24);
  wav.writeUInt32LE(sampleRateHz * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(320, 40);
  wav.writeInt16LE(4000, 44);
  return wav;
}

function makeProposal(
  name: string,
  args: unknown,
  responseId = "turn-1",
): {
  kind: "tool_proposal";
  responseId: string;
  itemId: string;
  callId: string;
  proposal: { name: string; args: unknown };
} {
  return {
    kind: "tool_proposal",
    responseId,
    itemId: "item-1",
    callId: "call-1",
    proposal: { name, args },
  };
}

function projectedBookingRow(
  orderId: string,
  mode: "offered" | "accepted" | "matching",
  etaMinutes?: number,
): Record<string, unknown> {
  const projectionService = new VoiceDispatchProjectionService();
  const observedAt = "2026-12-26T22:00:00.000Z";
  if (mode === "offered") {
    const view = projectionService.projectDispatchFromEntities(
      { orderId, status: "assigned", aggregateVersion: 2 } as never,
      { status: "matching" } as never,
      {
        assignmentId: `asg-${orderId}`,
        status: "assigned",
        acceptedAt: null,
      } as never,
      {
        taskId: `task-${orderId}`,
        status: "pending_acceptance",
        acceptedAt: null,
      } as never,
      { observedAt },
    );
    return {
      booking_ref: orderId,
      status: view.orderStatus,
      projection: view.projection,
      assignment_status: "assigned",
      driver_task_status: view.driverTaskStatus,
      dispatch_announcement: view.announcement,
    };
  }
  if (mode === "accepted") {
    const view = projectionService.projectDispatchFromEntities(
      { orderId, status: "driver_accepted", aggregateVersion: 3 } as never,
      {
        status: "assigned",
        ...(etaMinutes !== undefined ? { latestEtaMinutes: etaMinutes } : {}),
      } as never,
      {
        assignmentId: `asg-${orderId}`,
        status: "accepted",
        acceptedAt: observedAt,
      } as never,
      {
        taskId: `task-${orderId}`,
        status: "accepted",
        acceptedAt: observedAt,
      } as never,
      { observedAt },
    );
    return {
      booking_ref: orderId,
      status: view.orderStatus,
      projection: view.projection,
      assignment_status: "accepted",
      driver_task_status: view.driverTaskStatus,
      dispatch_announcement: view.announcement,
    };
  }
  const view = projectionService.projectDispatchFromEntities(
    { orderId, status: "ready_for_dispatch", aggregateVersion: 1 } as never,
    { status: "matching" } as never,
    null,
    null,
    { observedAt },
  );
  return {
    booking_ref: orderId,
    status: view.orderStatus,
    projection: view.projection,
    dispatch_announcement: view.announcement,
  };
}

function buildApiHarness(options: {
  initialSession?: Record<string, unknown>;
  finalSession?: Record<string, unknown>;
  onToolExecution?: (body: {
    toolCall: { name: string; args: Record<string, unknown> };
    trustedContext: Record<string, unknown>;
  }) => unknown;
  receipt?: PbxBookingReceipt | null;
  renderWav?: NativeBookingWavRenderer;
}) {
  let sessionReads = 0;
  const calls: Array<{
    method: string;
    path: string;
    body?: unknown;
  }> = [];
  const issuedCapabilities: unknown[] = [];
  const initial = { ...baseSession, ...options.initialSession };
  const client = new VoiceApiClient(
    {
      baseUrl: "https://fixture-api.invalid",
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const sessionPath = `/callcenter/voice/sessions/${SESSION_ID}`;
        const auth = request.headers.get("authorization") ?? "";

        if (request.method === "GET" && path === sessionPath) {
          expect(auth).toBe("Bearer workload-token");
          calls.push({ method: request.method, path });
          const session =
            ++sessionReads === 1
              ? initial
              : { ...initial, ...options.finalSession };
          return Response.json({ data: { session } });
        }
        if (request.method === "POST" && path === "/callcenter/voice/capabilities") {
          expect(auth).toBe("Bearer workload-token");
          const body = await request.json();
          issuedCapabilities.push(body);
          calls.push({ method: request.method, path, body });
          return Response.json({ data: { token: "cap-token" } });
        }
        if (request.method === "POST" && path === `${sessionPath}/tool-executions`) {
          expect(auth).toBe("Bearer cap-token");
          const body = (await request.json()) as {
            toolCall: { name: string; args: Record<string, unknown> };
            trustedContext: Record<string, unknown>;
          };
          calls.push({ method: request.method, path, body });
          return Response.json({
            data: options.onToolExecution?.(body),
          });
        }
        if (request.method === "GET" && path === `${sessionPath}/pbx-booking-receipt`) {
          expect(auth).toBe("Bearer cap-token");
          calls.push({ method: request.method, path });
          return Response.json({
            data: {
              receipt: options.receipt === undefined ? matchingReceipt : options.receipt,
            },
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${path}`);
      },
    },
    { getToken: async () => "workload-token" },
  );
  const renderWav = vi.fn<NativeBookingWavRenderer>(
    options.renderWav ?? (async () => closedWav()),
  );
  const authority = createNativeBookingStatusAuthority(client, renderWav);
  return { client, authority, renderWav, calls, issuedCapabilities };
}

class InMemoryDuplexTransport implements NativeVoiceTransportLike {
  private readonly listeners = new Map<
    "open" | "message" | "close" | "error",
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  send(): void {}
  close(): void {}
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: NativeVoiceTransportEvent) => void,
  ): void {
    const existing = this.listeners.get(type) ?? [];
    this.listeners.set(type, [...existing, listener]);
  }
  fire(
    type: "open" | "message" | "close" | "error",
    payload: NativeVoiceTransportEvent = {},
  ): void {
    for (const listener of this.listeners.get(type) ?? []) listener(payload);
  }
  serverEvent(event: unknown): void {
    this.fire("message", { data: JSON.stringify(event) });
  }
}

describe("VCS-INTEGRATION-001-DEV-9: bind booking status authority to requested target", () => {
  describe("1. Two orderings for explicit get_booking(target)", () => {
    const targetRow = projectedBookingRow("target", "offered");
    const otherRow = projectedBookingRow("other", "accepted");

    it.each([
      ["target-first", [targetRow, otherRow]],
      ["other-first", [otherRow, targetRow]],
    ] as const)(
      "sends get_booking(target) with bound scopes and speaks target status regardless of API ordering (%s)",
      async (_label, rows) => {
        const harness = buildApiHarness({
          onToolExecution: ({ toolCall }) => {
            expect(toolCall).toEqual({
              name: "get_booking",
              args: { booking_ref: "target" },
            });
            const found = rows.find((row) => row.booking_ref === toolCall.args.booking_ref);
            return {
              tool: "get_booking",
              outcome: "ok",
              data: found,
              correlation_ref: "exec-target",
            };
          },
        });
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );

        expect(harness.issuedCapabilities).toEqual([
          {
            voiceSessionId: SESSION_ID,
            resourceScopeId: SCOPE_ID,
            routeProfileVersion: baseSession.routeProfileVersion,
            leaseEpoch: baseSession.leaseEpoch,
            scopes: ["session_execute", "order_read_bound"],
          },
        ]);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "正在等候司機確認" },
          signal,
        );
        expect(frames).toHaveLength(1);
        expect(frames?.[0]).toHaveLength(160);
        expect(
          harness.calls.some((call) => call.path.endsWith("/pbx-booking-receipt")),
        ).toBe(false);
      },
    );

    it.each([
      ["target-first", [targetRow, otherRow]],
      ["other-first", [otherRow, targetRow]],
    ] as const)(
      "stops without speaking when get_booking receives a list-shaped bookings array (status.py repro, %s)",
      async (_label, rows) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: "get_booking",
            outcome: "ok",
            data: { bookings: rows },
            correlation_ref: "exec-list-shape",
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );

        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
        const toolCalls = harness.calls.filter((call) =>
          call.path.endsWith("/tool-executions"),
        );
        expect(toolCalls).toHaveLength(1);
        expect(toolCalls[0]?.body).toMatchObject({
          toolCall: { name: "get_booking", args: { booking_ref: "target" } },
        });
      },
    );
  });

  describe("2. Missing target, invalid args, and unauthorized get_booking", () => {
    it.each([
      ["missing booking_ref", {}],
      ["empty booking_ref", { booking_ref: "" }],
      ["whitespace booking_ref", { booking_ref: "   " }],
      ["non-string booking_ref", { booking_ref: 123 }],
      ["unexpected extra key", { booking_ref: "target", extra: "bad" }],
    ])(
      "rejects invalid get_booking args before calling the API (%s)",
      async (_label, args) => {
        const harness = buildApiHarness({});
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", args)] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.calls).toEqual([]);
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["rejected RESOURCE_NOT_ACCESSIBLE", { outcome: "rejected", error_code: "RESOURCE_NOT_ACCESSIBLE", data: {} }],
      ["needs_identity", { outcome: "needs_identity", error_code: "IDENTITY_REQUIRED", data: {} }],
      ["unavailable", { outcome: "unavailable", error_code: "UPSTREAM_UNAVAILABLE", data: {} }],
      ["needs_input", { outcome: "needs_input", data: {} }],
    ])(
      "never falls back to list_bookings or speaks when get_booking returns %s",
      async (_label, result) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: "get_booking",
            correlation_ref: "exec-denied",
            ...result,
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
        const toolCalls = harness.calls.filter((call) =>
          call.path.endsWith("/tool-executions"),
        );
        expect(toolCalls).toHaveLength(1);
        expect(toolCalls[0]?.body).toMatchObject({
          toolCall: { name: "get_booking", args: { booking_ref: "target" } },
        });
      },
    );
  });

  describe("3. list_bookings multi-row ambiguity vs legitimate single-row", () => {
    const targetRow = projectedBookingRow("target", "offered");
    const otherRow = projectedBookingRow("other", "accepted");

    it.each([
      ["two rows target-first", [targetRow, otherRow]],
      ["two rows other-first", [otherRow, targetRow]],
      ["empty list", []],
      ["non-array bookings", "not-an-array"],
    ])(
      "refuses to pick bookings[0] when list_bookings does not return exactly one row (%s)",
      async (_label, bookings) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: "list_bookings",
            outcome: "ok",
            data: { bookings },
            correlation_ref: "exec-list",
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("list_bookings", {})] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["missing booking_ref", { dispatch_announcement: "正在等候司機確認" }],
      ["blank booking_ref", { booking_ref: "  ", dispatch_announcement: "正在等候司機確認" }],
      ["padded booking_ref", { booking_ref: " target ", dispatch_announcement: "正在等候司機確認" }],
      ["conflicting order_id", { booking_ref: "target", order_id: "other", dispatch_announcement: "正在等候司機確認" }],
    ])(
      "rejects a single list_bookings row with invalid or conflicting identity (%s)",
      async (_label, row) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: "list_bookings",
            outcome: "ok",
            data: { bookings: [row] },
            correlation_ref: "exec-list-bad-id",
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("list_bookings", {})] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["empty filter", {}],
      ["hint filter", { hint: "台北車站" }],
    ])(
      "preserves legitimate single-row list_bookings behavior and forwards args (%s)",
      async (_label, args) => {
        const harness = buildApiHarness({
          onToolExecution: ({ toolCall }) => {
            expect(toolCall).toEqual({ name: "list_bookings", args });
            return {
              tool: "list_bookings",
              outcome: "ok",
              data: { bookings: [targetRow] },
              correlation_ref: "exec-list-single",
            };
          },
        });
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("list_bookings", args)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "正在等候司機確認" },
          signal,
        );
      },
    );

    it.each([
      ["unknown key", { booking_ref: "target" }],
      ["blank filter", { hint: "   " }],
    ])(
      "rejects invalid list_bookings args before calling the API (%s)",
      async (_label, args) => {
        const harness = buildApiHarness({});
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("list_bookings", args)] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.calls).toEqual([]);
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );
  });

  describe("4. Wrong responses, identity conflicts, and no default announcement copy", () => {
    it.each([
      [
        "wrong tool echoed",
        {
          tool: "list_bookings",
          outcome: "ok",
          data: { booking_ref: "target", dispatch_announcement: "正在等候司機確認" },
        },
      ],
      [
        "wrong booking_ref returned",
        {
          tool: "get_booking",
          outcome: "ok",
          data: { booking_ref: "other", dispatch_announcement: "司機已接單" },
        },
      ],
      [
        "missing booking_ref returned",
        {
          tool: "get_booking",
          outcome: "ok",
          data: { dispatch_announcement: "正在等候司機確認" },
        },
      ],
      [
        "conflicting order_id",
        {
          tool: "get_booking",
          outcome: "ok",
          data: {
            booking_ref: "target",
            order_id: "other",
            dispatch_announcement: "正在等候司機確認",
          },
        },
      ],
      [
        "conflicting orderId",
        {
          tool: "get_booking",
          outcome: "ok",
          data: {
            booking_ref: "target",
            orderId: "other",
            dispatch_announcement: "正在等候司機確認",
          },
        },
      ],
      [
        "missing dispatch_announcement",
        {
          tool: "get_booking",
          outcome: "ok",
          data: { booking_ref: "target" },
        },
      ],
      [
        "null dispatch_announcement",
        {
          tool: "get_booking",
          outcome: "ok",
          data: { booking_ref: "target", dispatch_announcement: null },
        },
      ],
      [
        "empty dispatch_announcement",
        {
          tool: "get_booking",
          outcome: "ok",
          data: { booking_ref: "target", dispatch_announcement: "" },
        },
      ],
      [
        "unapproved default-like copy",
        {
          tool: "get_booking",
          outcome: "ok",
          data: { booking_ref: "target", dispatch_announcement: "訂單處理中，請稍候" },
        },
      ],
    ])(
      "stops without rendering on mismatched or missing response (%s)",
      async (_label, response) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({ correlation_ref: "exec-bad", ...response }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );
  });

  describe("5. Offer vs accepted consistency guard", () => {
    it.each([
      [
        "projection offered with accepted text",
        {
          booking_ref: "target",
          projection: "offered",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "status offered with accepted ETA text",
        {
          booking_ref: "target",
          status: "offered",
          dispatch_announcement: "司機已接單，預計 5 分鐘到達",
        },
      ],
      [
        "driver_task_status pending_acceptance",
        {
          booking_ref: "target",
          status: "assigned",
          driver_task_status: "pending_acceptance",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "assignment_status assigned (offer only)",
        {
          booking_ref: "target",
          status: "assigned",
          assignment_status: "assigned",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "cancelled order claiming driver accepted",
        {
          booking_ref: "target",
          status: "cancelled",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "accepted projection claiming waiting for driver",
        {
          booking_ref: "target",
          projection: "accepted",
          dispatch_announcement: "正在等候司機確認",
        },
      ],
    ])("rejects contradictory offer/state payload (%s)", async (_label, data) => {
      const harness = buildApiHarness({
        onToolExecution: () => ({
          tool: "get_booking",
          outcome: "ok",
          data,
          correlation_ref: "exec-conflict",
        }),
      });
      const frames = await harness.authority(
        {
          sessionId: SESSION_ID,
          responseId: "turn-1",
          proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
          verifiedInput: baseVerifiedInput,
        },
        new AbortController().signal,
      );
      expect(frames).toBeUndefined();
      expect(harness.renderWav).not.toHaveBeenCalled();
    });

    it.each([
      ["without ETA", projectedBookingRow("target", "accepted"), "司機已接單"],
      ["with ETA", projectedBookingRow("target", "accepted", 6), "司機已接單，預計 6 分鐘到達"],
    ])(
      "allows legitimate accepted status (%s)",
      async (_label, data, expectedText) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: "get_booking",
            outcome: "ok",
            data,
            correlation_ref: "exec-accepted",
          }),
        });
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: expectedText },
          signal,
        );
      },
    );
  });

  describe("6. Receipt vs dispatch sync and desync", () => {
    const matchingRow = projectedBookingRow("target", "matching");

    it.each([
      ["matching succeeded receipt", matchingReceipt, "已受理，正在找車"],
      ["missing receipt", null, "正在找車"],
      [
        "pending receipt",
        { commandId: "cmd-target-1", status: "pending" as const, orderId: null, resultVersion: 1 },
        "正在找車",
      ],
      [
        "rejected receipt",
        { commandId: "cmd-target-1", status: "rejected" as const, orderId: null, resultVersion: 1 },
        "正在找車",
      ],
      [
        "foreign orderId receipt",
        { commandId: "cmd-other-1", status: "succeeded" as const, orderId: "other", resultVersion: 2 },
        "正在找車",
      ],
    ])(
      "checks durable receipt bound to get_booking target (%s)",
      async (_label, receipt, expectedText) => {
        const harness = buildApiHarness({
          receipt,
          onToolExecution: () => ({
            tool: "get_booking",
            outcome: "ok",
            data: matchingRow,
            correlation_ref: "exec-matching",
          }),
        });
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: expectedText },
          signal,
        );
      },
    );
  });

  describe("7. Owner, version, epoch, lease, cancellation, and WAV re-checks", () => {
    const targetRow = projectedBookingRow("target", "offered");

    it.each([
      ["human owner", { controlOwner: "human" }],
      ["closed dialog", { dialogState: "closed" }],
      ["pendingInput true", { pendingInput: true }],
      ["inputEpoch mismatch", { inputEpoch: 6 }],
      ["sessionVersion mismatch", { sessionVersion: 9 }],
    ])(
      "refuses before capability issuance when initial session is invalid (%s)",
      async (_label, initialSession) => {
        const harness = buildApiHarness({ initialSession });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.issuedCapabilities).toEqual([]);
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["controlOwner changed to human", { controlOwner: "human" }],
      ["sessionVersion changed", { sessionVersion: baseSession.sessionVersion + 1 }],
      ["inputEpoch changed", { inputEpoch: baseSession.inputEpoch + 1 }],
      ["leaseEpoch changed", { leaseEpoch: baseSession.leaseEpoch + 1 }],
      ["resourceScopeId changed", { resourceScopeId: "other-scope" }],
      ["routeProfileVersion changed", { routeProfileVersion: baseSession.routeProfileVersion + 1 }],
      ["pendingInput became true", { pendingInput: true }],
      ["dialogState became closed", { dialogState: "closed" }],
      ["dialogState became handoff_wait", { dialogState: "handoff_wait" }],
      ["commitStatus changed", { commitStatus: "pending" }],
    ])(
      "drops rendered audio when session changes before playback (%s)",
      async (_label, finalSession) => {
        const harness = buildApiHarness({
          finalSession,
          onToolExecution: () => ({
            tool: "get_booking",
            outcome: "ok",
            data: targetRow,
            correlation_ref: "exec-race",
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(harness.renderWav).toHaveBeenCalledTimes(1);
        expect(frames).toBeUndefined();
      },
    );

    it("aborts immediately when signal is already aborted or aborted during render", async () => {
      const preAborted = new AbortController();
      preAborted.abort(new Error("caller_barge_in"));
      const harness1 = buildApiHarness({});
      await expect(
        harness1.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          preAborted.signal,
        ),
      ).rejects.toThrow("caller_barge_in");
      expect(harness1.calls).toEqual([]);

      const midAbort = new AbortController();
      const harness2 = buildApiHarness({
        onToolExecution: () => ({
          tool: "get_booking",
          outcome: "ok",
          data: targetRow,
          correlation_ref: "exec-abort",
        }),
        renderWav: async () => {
          midAbort.abort(new Error("render_cancelled"));
          return closedWav();
        },
      });
      await expect(
        harness2.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
            verifiedInput: baseVerifiedInput,
          },
          midAbort.signal,
        ),
      ).rejects.toThrow("render_cancelled");
    });

    it("drops invalid carrier WAV sample rate", async () => {
      const harness = buildApiHarness({
        onToolExecution: () => ({
          tool: "get_booking",
          outcome: "ok",
          data: targetRow,
          correlation_ref: "exec-bad-wav",
        }),
        renderWav: async () => closedWav(16_000),
      });
      const frames = await harness.authority(
        {
          sessionId: SESSION_ID,
          responseId: "turn-1",
          proposals: [makeProposal("get_booking", { booking_ref: "target" })] as never,
          verifiedInput: baseVerifiedInput,
        },
        new AbortController().signal,
      );
      expect(harness.renderWav).toHaveBeenCalledTimes(1);
      expect(frames).toBeUndefined();
    });
  });

  describe("8. statusAuthority -> renderer wiring in NativeVoiceCallRoute", () => {
    async function runThroughRoute(options: {
      proposalName: "get_booking" | "list_bookings";
      proposalArgs: Record<string, unknown>;
      toolResponse: unknown;
    }) {
      const transport = new InMemoryDuplexTransport();
      const sent: Uint8Array[] = [];
      const harness = buildApiHarness({
        onToolExecution: () => options.toolResponse,
      });
      const route = new NativeVoiceCallRoute({
        sessionId: SESSION_ID,
        scopeId: SCOPE_ID,
        principalId: "native_voice_provider",
        outputSampleRateHz: 8_000,
        pbx: {
          flush: vi.fn(),
          sendAudio(_id, chunk, onTransmitted) {
            sent.push(chunk);
            onTransmitted?.();
          },
        },
        beginDialogueInput: async () => async () => baseVerifiedInput,
        outputAuthority: harness.authority,
        createDuplexSession: (fence) => {
          const duplex = new OpenAiRealtimeDuplexSession(
            () => transport,
            "wss://fixture.invalid",
            "fixture-token",
            DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
            { fence },
          );
          duplex.configureInputTranscription("fixture-transcriber");
          return duplex;
        },
      });
      try {
        transport.fire("open");
        await Promise.resolve();
        transport.serverEvent({
          type: "session.created",
          event_id: "evt-session",
          session: { type: "realtime", id: "provider-session" },
        });
        route.handleInboundAudio(LOUD_FRAME);
        transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: "start-1",
          item_id: "item-1",
          audio_start_ms: 0,
        });
        route.handleInboundAudio(QUIET_FRAME);
        transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: "stop-1",
          item_id: "item-1",
          audio_end_ms: 100,
        });
        transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          event_id: "tx-1",
          item_id: "item-1",
          content_index: 0,
          transcript: "幫我查那筆訂單狀態",
        });
        transport.serverEvent({
          type: "response.created",
          event_id: "resp-start-1",
          response: { id: "resp-1", status: "in_progress" },
        });
        transport.serverEvent({
          type: "response.function_call_arguments.done",
          event_id: "prop-1",
          response_id: "resp-1",
          item_id: "tool-1",
          output_index: 0,
          call_id: "call-1",
          name: options.proposalName,
          arguments: JSON.stringify(options.proposalArgs),
        });
        transport.serverEvent({
          type: "response.done",
          event_id: "resp-end-1",
          response: { id: "resp-1", status: "completed", output: [] },
        });
        await vi.waitFor(() =>
          expect(
            harness.calls.some((call) => call.path.endsWith("/tool-executions")),
          ).toBe(true),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { sent, renderWav: harness.renderWav, calls: harness.calls };
      } finally {
        route.close();
      }
    }

    it("delivers verified get_booking target announcement frames through NativeVoiceCallRoute", async () => {
      const result = await runThroughRoute({
        proposalName: "get_booking",
        proposalArgs: { booking_ref: "target" },
        toolResponse: {
          tool: "get_booking",
          outcome: "ok",
          data: projectedBookingRow("target", "offered"),
          correlation_ref: "exec-route-ok",
        },
      });
      expect(result.renderWav).toHaveBeenCalledExactlyOnceWith(
        { sessionId: SESSION_ID, text: "正在等候司機確認" },
        expect.any(AbortSignal),
      );
      expect(result.sent).toHaveLength(1);
    });

    it("stops without rendering or sending audio when list_bookings returns multiple rows", async () => {
      const result = await runThroughRoute({
        proposalName: "list_bookings",
        proposalArgs: {},
        toolResponse: {
          tool: "list_bookings",
          outcome: "ok",
          data: {
            bookings: [
              projectedBookingRow("other", "accepted"),
              projectedBookingRow("target", "offered"),
            ],
          },
          correlation_ref: "exec-route-ambiguous",
        },
      });
      expect(result.renderWav).not.toHaveBeenCalled();
      expect(result.sent).toHaveLength(0);
    });

    it("stops without rendering or sending audio when get_booking returns another booking_ref", async () => {
      const result = await runThroughRoute({
        proposalName: "get_booking",
        proposalArgs: { booking_ref: "target" },
        toolResponse: {
          tool: "get_booking",
          outcome: "ok",
          data: projectedBookingRow("other", "accepted"),
          correlation_ref: "exec-route-mismatch",
        },
      });
      expect(result.renderWav).not.toHaveBeenCalled();
      expect(result.sent).toHaveLength(0);
    });
  });
});
