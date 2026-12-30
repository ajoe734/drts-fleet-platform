import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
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
import {
  buildOwnedMobilityServiceForTest,
  createTestPassengerOrder,
} from "../system-remediation/sr-qa-dispatch-001/test-support";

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

function productionStatusPayload(
  bookingRef: string,
  status: unknown,
  dispatchAnnouncement: string,
): Record<string, unknown> {
  return {
    booking_ref: bookingRef,
    status,
    dispatch_announcement: dispatchAnnouncement,
    pickup_address: "台北車站",
    dropoff_address: "松山機場",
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
        "assigned status even with stale accepted task/assignment fields",
        {
          booking_ref: "target",
          status: "assigned",
          driver_task_status: "accepted",
          assignment_status: "accepted",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "driver_accepted status with pending_acceptance task",
        {
          booking_ref: "target",
          status: "driver_accepted",
          driver_task_status: "pending_acceptance",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "driver_accepted status with assigned assignment",
        {
          booking_ref: "target",
          status: "driver_accepted",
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

    const statusToolPaths = [
      ["get_booking", { booking_ref: "target" }],
      ["list_bookings", {}],
    ] as const;

    it.each(
      statusToolPaths.flatMap(([toolName, args]) =>
        (
          [
            ["assigned vs accepted ETA 7", "assigned", "司機已接單，預計 7 分鐘到達"],
            ["assigned vs accepted", "assigned", "司機已接單"],
            ["dispatch_timeout vs accepted ETA 7", "dispatch_timeout", "司機已接單，預計 7 分鐘到達"],
            ["dispatch_timeout vs accepted", "dispatch_timeout", "司機已接單"],
            ["dispatch_failed vs accepted ETA 7", "dispatch_failed", "司機已接單，預計 7 分鐘到達"],
            ["dispatch_failed vs accepted", "dispatch_failed", "司機已接單"],
            ["driver_accepted vs waiting for driver", "driver_accepted", "正在等候司機確認"],
            ["enroute_pickup vs waiting for driver", "enroute_pickup", "正在等候司機確認"],
            ["arrived_pickup vs waiting for driver", "arrived_pickup", "正在等候司機確認"],
            ["completed vs waiting for driver", "completed", "正在等候司機確認"],
            ["cancelled vs waiting for driver", "cancelled", "正在等候司機確認"],
            ["dispatch_timeout vs waiting for driver", "dispatch_timeout", "正在等候司機確認"],
            ["dispatch_failed vs waiting for driver", "dispatch_failed", "正在等候司機確認"],
            ["no_supply vs waiting for driver", "no_supply", "正在等候司機確認"],
            ["cancelled vs matching", "cancelled", "已受理，正在找車"],
            ["completed vs matching", "completed", "已受理，正在找車"],
            ["dispatch_timeout vs matching", "dispatch_timeout", "已受理，正在找車"],
            ["dispatch_failed vs matching", "dispatch_failed", "已受理，正在找車"],
            ["driver_accepted vs matching", "driver_accepted", "已受理，正在找車"],
            ["no_supply vs matching", "no_supply", "已受理，正在找車"],
            ["recording_pending vs matching", "recording_pending", "已受理，正在找車"],
            ["recording_pending vs offered", "recording_pending", "正在等候司機確認"],
            ["recording_pending vs accepted", "recording_pending", "司機已接單"],
            ["recording_pending vs accepted ETA 7", "recording_pending", "司機已接單，預計 7 分鐘到達"],
            ["recording_pending vs retrying", "recording_pending", "仍在找車或重新安排"],
            ["recording_pending vs manual_intervention", "recording_pending", "正在轉由調度協助"],
            ["recording_pending vs arrived", "recording_pending", "車輛已到指定上車點"],
            ["recording_pending vs terminal stopped", "recording_pending", "已停止／本次無法供車"],
            ["ready_for_dispatch vs terminal stopped", "ready_for_dispatch", "已停止／本次無法供車"],
            ["driver_accepted vs terminal stopped", "driver_accepted", "已停止／本次無法供車"],
            ["delayed_queue vs terminal stopped", "delayed_queue", "已停止／本次無法供車"],
            ["redispatch_required vs terminal stopped", "redispatch_required", "已停止／本次無法供車"],
            ["dispatch_timeout vs terminal stopped", "dispatch_timeout", "已停止／本次無法供車"],
            ["no_supply vs terminal stopped", "no_supply", "已停止／本次無法供車"],
            ["cancelled vs terminal stopped", "cancelled", "已停止／本次無法供車"],
            ["ready_for_dispatch vs cancelled", "ready_for_dispatch", "訂單已取消"],
            ["driver_accepted vs cancelled", "driver_accepted", "訂單已取消"],
            ["delayed_queue vs cancelled", "delayed_queue", "訂單已取消"],
            ["redispatch_required vs cancelled", "redispatch_required", "訂單已取消"],
            ["ready_for_dispatch vs completed", "ready_for_dispatch", "行程已完成"],
            ["driver_accepted vs completed", "driver_accepted", "行程已完成"],
            ["delayed_queue vs completed", "delayed_queue", "行程已完成"],
            ["redispatch_required vs completed", "redispatch_required", "行程已完成"],
            ["completed vs arrived", "completed", "車輛已到指定上車點"],
            ["driver_accepted vs arrived", "driver_accepted", "車輛已到指定上車點"],
            ["enroute_pickup vs arrived", "enroute_pickup", "車輛已到指定上車點"],
            ["dispatch_timeout vs arrived", "dispatch_timeout", "車輛已到指定上車點"],
            ["cancelled vs arrived", "cancelled", "車輛已到指定上車點"],
            ["ready_for_dispatch vs arrived", "ready_for_dispatch", "車輛已到指定上車點"],
            ["driver_accepted vs retrying", "driver_accepted", "仍在找車或重新安排"],
            ["cancelled vs retrying", "cancelled", "仍在找車或重新安排"],
            ["completed vs retrying", "completed", "仍在找車或重新安排"],
            ["driver_accepted vs manual_intervention", "driver_accepted", "正在轉由調度協助"],
            ["cancelled vs manual_intervention", "cancelled", "正在轉由調度協助"],
            ["completed vs manual_intervention", "completed", "正在轉由調度協助"],
            ["unknown status vs accepted ETA 7", "unknown", "司機已接單，預計 7 分鐘到達"],
            ["empty status vs accepted", "", "司機已接單"],
            ["null status vs waiting for driver", null, "正在等候司機確認"],
            ["padded status vs accepted", " driver_accepted ", "司機已接單"],
          ] as const
        ).map(([caseLabel, status, announcement]) => [
          toolName,
          args,
          caseLabel,
          status,
          announcement,
        ] as const),
      ),
    )(
      "rejects production-shaped contradiction via %s (%s)",
      async (toolName, args, _caseLabel, status, announcement) => {
        const row = productionStatusPayload("target", status, announcement);
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: toolName,
            outcome: "ok",
            data: toolName === "get_booking" ? row : { bookings: [row] },
            correlation_ref: "exec-prod-conflict",
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal(toolName, args)] as never,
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
        expect(
          harness.calls.some((call) => call.path.endsWith("/pbx-booking-receipt")),
        ).toBe(false);
      },
    );

    it.each(statusToolPaths)(
      "rejects recording_pending paired with matching announcement when receipt is null via %s",
      async (toolName, args) => {
        const row = productionStatusPayload(
          "target",
          "recording_pending",
          "已受理，正在找車",
        );
        const harness = buildApiHarness({
          receipt: null,
          onToolExecution: () => ({
            tool: toolName,
            outcome: "ok",
            data: toolName === "get_booking" ? row : { bookings: [row] },
            correlation_ref: "exec-recording-pending-null-receipt",
          }),
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal(toolName, args)] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
        expect(
          harness.calls.some((call) => call.path.endsWith("/pbx-booking-receipt")),
        ).toBe(false);
      },
    );

    it.each([
      [
        "conflicting driver_task_status vs driverTaskStatus",
        {
          booking_ref: "target",
          status: "driver_accepted",
          driver_task_status: "accepted",
          driverTaskStatus: "pending_acceptance",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "conflicting assignment_status vs assignmentStatus",
        {
          booking_ref: "target",
          status: "driver_accepted",
          assignment_status: "accepted",
          assignmentStatus: "assigned",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "non-string projection",
        {
          booking_ref: "target",
          status: "driver_accepted",
          projection: 123,
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "empty projection",
        {
          booking_ref: "target",
          status: "driver_accepted",
          projection: "",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "padded projection",
        {
          booking_ref: "target",
          status: "driver_accepted",
          projection: " accepted ",
          dispatch_announcement: "司機已接單",
        },
      ],
      [
        "matching with active driver_task_status",
        {
          booking_ref: "target",
          status: "ready_for_dispatch",
          driver_task_status: "accepted",
          dispatch_announcement: "已受理，正在找車",
        },
      ],
      [
        "cancelled with accepted assignment_status",
        {
          booking_ref: "target",
          status: "cancelled",
          assignment_status: "accepted",
          dispatch_announcement: "訂單已取消",
        },
      ],
      [
        "arrived with completed driver_task_status",
        {
          booking_ref: "target",
          status: "arrived_pickup",
          driver_task_status: "completed",
          dispatch_announcement: "車輛已到指定上車點",
        },
      ],
      [
        "arrived with completed assignment_status",
        {
          booking_ref: "target",
          status: "arrived_pickup",
          assignment_status: "completed",
          dispatch_announcement: "車輛已到指定上車點",
        },
      ],
    ])(
      "rejects malformed or aliased conflicting status fields (%s)",
      async (_label, data) => {
        const harness = buildApiHarness({
          onToolExecution: () => ({
            tool: "get_booking",
            outcome: "ok",
            data,
            correlation_ref: "exec-malformed-status",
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
        expect(
          harness.calls.some((call) => call.path.endsWith("/pbx-booking-receipt")),
        ).toBe(false);
      },
    );

    it.each(
      statusToolPaths.flatMap(([toolName, args]) =>
        (
          [
            ["assigned offered", "assigned", "正在等候司機確認", matchingReceipt, "正在等候司機確認"],
            ["ready_for_dispatch offered", "ready_for_dispatch", "正在等候司機確認", matchingReceipt, "正在等候司機確認"],
            ["preassigned offered", "preassigned", "正在等候司機確認", matchingReceipt, "正在等候司機確認"],
            ["driver_accepted", "driver_accepted", "司機已接單", matchingReceipt, "司機已接單"],
            ["driver_accepted ETA 7", "driver_accepted", "司機已接單，預計 7 分鐘到達", matchingReceipt, "司機已接單，預計 7 分鐘到達"],
            ["active fallback ETA 7", "active", "司機已接單，預計 7 分鐘到達", matchingReceipt, "司機已接單，預計 7 分鐘到達"],
            ["ready_for_dispatch matching with receipt", "ready_for_dispatch", "已受理，正在找車", matchingReceipt, "已受理，正在找車"],
            ["ready_for_dispatch matching without receipt", "ready_for_dispatch", "已受理，正在找車", null, "正在找車"],
            ["completed", "completed", "行程已完成", matchingReceipt, "行程已完成"],
            ["cancelled", "cancelled", "訂單已取消", matchingReceipt, "訂單已取消"],
            ["dispatch_failed stopped", "dispatch_failed", "已停止／本次無法供車", matchingReceipt, "已停止／本次無法供車"],
            ["dispatch_timeout retrying", "dispatch_timeout", "仍在找車或重新安排", matchingReceipt, "仍在找車或重新安排"],
            ["no_supply manual_intervention", "no_supply", "正在轉由調度協助", matchingReceipt, "正在轉由調度協助"],
            ["redispatch_required retrying", "redispatch_required", "仍在找車或重新安排", matchingReceipt, "仍在找車或重新安排"],
            ["delayed_queue retrying", "delayed_queue", "仍在找車或重新安排", matchingReceipt, "仍在找車或重新安排"],
            ["exception_hold manual_intervention", "exception_hold", "正在轉由調度協助", matchingReceipt, "正在轉由調度協助"],
            ["arrived_pickup arrived", "arrived_pickup", "車輛已到指定上車點", matchingReceipt, "車輛已到指定上車點"],
            ["on_trip arrived", "on_trip", "車輛已到指定上車點", matchingReceipt, "車輛已到指定上車點"],
            ["proof_pending arrived", "proof_pending", "車輛已到指定上車點", matchingReceipt, "車輛已到指定上車點"],
          ] as const
        ).map(([caseLabel, status, announcement, receipt, expectedText]) => [
          toolName,
          args,
          caseLabel,
          status,
          announcement,
          receipt,
          expectedText,
        ] as const),
      ),
    )(
      "allows legitimate production-shaped payload via %s (%s)",
      async (toolName, args, _caseLabel, status, announcement, receipt, expectedText) => {
        const row = productionStatusPayload("target", status, announcement);
        const harness = buildApiHarness({
          receipt,
          onToolExecution: () => ({
            tool: toolName,
            outcome: "ok",
            data: toolName === "get_booking" ? row : { bookings: [row] },
            correlation_ref: "exec-prod-ok",
          }),
        });
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-1",
            proposals: [makeProposal(toolName, args)] as never,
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

  describe("9. Real VoiceApiClient -> VoiceToolGatewayService -> VoiceDomainToolPorts -> VoiceDispatchProjectionService -> authority -> renderer", () => {
    type SnapshotBundle = {
      order: Record<string, unknown>;
      job?: Record<string, unknown> | null;
      assignment?: Record<string, unknown> | null;
      task?: Record<string, unknown> | null;
    };

    function buildFullPipelineHarness(options: {
      authorizedOrderIds?: string[];
      readOrder: Record<string, unknown>;
      projectionSnapshot: SnapshotBundle;
    }) {
      const observedAt = "2026-12-26T22:45:00.000Z";
      const authorizedOrderIds = options.authorizedOrderIds ?? ["target"];
      const repo = {
        isEnabled: () => false,
        findSessionById: vi.fn(async () => ({
          ...baseSession,
          callId: "call-synth-1",
          lineBindingId: "line-synth-1",
          conversationMode: "active",
        })),
        findResourceScopeById: vi.fn(async () => ({
          resourceScopeId: SCOPE_ID,
          brandId: "brand-synth-1",
          status: "active",
          runtimeMapping: {},
        })),
        listSessionIntents: vi.fn(async () => []),
        listCallResourceLinks: vi.fn(async () =>
          authorizedOrderIds.map((resourceRef) => ({
            resourceRef,
            ownershipSource: "call_created",
          })),
        ),
        listActiveIdentityGrants: vi.fn(async () => []),
      };
      const authorization = new VoiceBookingAuthorizationService(repo as never);
      const projectionOwnedMobility = {
        requireOrder: vi.fn((orderId: string) => {
          if (orderId !== options.projectionSnapshot.order.orderId) {
            throw new Error("not_found");
          }
          return options.projectionSnapshot.order;
        }),
        getActiveDispatchJobForOrder: vi.fn(
          () => options.projectionSnapshot.job ?? null,
        ),
        getLatestDispatchJobForOrder: vi.fn(
          () => options.projectionSnapshot.job ?? null,
        ),
        getActiveDispatchAssignmentForOrder: vi.fn(
          () => options.projectionSnapshot.assignment ?? null,
        ),
        getActiveDriverTaskForAssignment: vi.fn(
          () => options.projectionSnapshot.task ?? null,
        ),
      };
      const projectionService = new VoiceDispatchProjectionService(
        projectionOwnedMobility as never,
      );
      const readOwnedMobility = {
        getOrderForRead: vi.fn(async (orderId: string) =>
          orderId === options.readOrder.orderId ? options.readOrder : null,
        ),
      };
      const domainPorts = new VoiceDomainToolPorts(
        {} as never,
        undefined,
        projectionService,
        undefined,
        undefined,
        undefined,
        { ownedMobility: readOwnedMobility as never },
      );
      const guard = {
        authenticate: vi.fn(async () => ({
          voiceSessionId: SESSION_ID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: baseSession.routeProfileVersion,
          leaseEpoch: baseSession.leaseEpoch,
          scopes: ["session_execute", "order_read_bound"],
        })),
      } as unknown as VoiceCapabilityGuard;
      const gateway = new VoiceToolGatewayService(
        guard,
        repo as never,
        authorization,
        domainPorts,
        {
          headers: { authorization: "Bearer cap-token" },
          deadline: Date.now() + 10_000,
          signal: new AbortController().signal,
        },
      );
      const toolResponses: unknown[] = [];
      const renderWav = vi.fn<NativeBookingWavRenderer>(async () => closedWav());
      const client = new VoiceApiClient(
        {
          baseUrl: "https://fixture-api.invalid",
          fetchImpl: async (input, init) => {
            const request = new Request(input, init);
            const path = new URL(request.url).pathname;
            const sessionPath = `/callcenter/voice/sessions/${SESSION_ID}`;
            if (request.method === "GET" && path === sessionPath) {
              return Response.json({ data: { session: baseSession } });
            }
            if (request.method === "POST" && path === "/callcenter/voice/capabilities") {
              return Response.json({ data: { token: "cap-token" } });
            }
            if (request.method === "POST" && path === `${sessionPath}/tool-executions`) {
              const body = await request.json();
              const result = await gateway.executeToolCall(body);
              toolResponses.push(result);
              return Response.json({ data: result });
            }
            throw new Error(`Unexpected request: ${request.method} ${path}`);
          },
        },
        { getToken: async () => "workload-token" },
      );
      const authority = createNativeBookingStatusAuthority(client, renderWav);
      return { authority, renderWav, toolResponses, observedAt };
    }

    const acceptedSnapshot: SnapshotBundle = {
      order: { orderId: "target", status: "driver_accepted", aggregateVersion: 3 },
      job: { status: "assigned", latestEtaMinutes: 7 },
      assignment: {
        assignmentId: "asg-target",
        status: "accepted",
        acceptedAt: "2026-12-26T22:45:00.000Z",
      },
      task: {
        taskId: "task-target",
        status: "accepted",
        acceptedAt: "2026-12-26T22:45:00.000Z",
      },
    };
    const acceptedNoEtaSnapshot: SnapshotBundle = {
      ...acceptedSnapshot,
      job: { status: "assigned", latestEtaMinutes: null },
    };
    const offeredSnapshot: SnapshotBundle = {
      order: { orderId: "target", status: "assigned", aggregateVersion: 2 },
      job: { status: "matching" },
      assignment: {
        assignmentId: "asg-target",
        status: "assigned",
        acceptedAt: null,
      },
      task: {
        taskId: "task-target",
        status: "pending_acceptance",
        acceptedAt: null,
      },
    };
    const arrivedSnapshot: SnapshotBundle = {
      order: { orderId: "target", status: "arrived_pickup", aggregateVersion: 4 },
      job: { status: "assigned" },
      assignment: {
        assignmentId: "asg-target",
        status: "accepted",
        acceptedAt: "2026-12-26T22:45:00.000Z",
      },
      task: {
        taskId: "task-target",
        status: "arrived_pickup",
        acceptedAt: "2026-12-26T22:45:00.000Z",
        arrivedPickupAt: "2026-12-26T22:46:00.000Z",
      },
    };
    const completedSnapshot: SnapshotBundle = {
      order: { orderId: "target", status: "completed", aggregateVersion: 6 },
      job: { status: "assigned" },
      assignment: null,
      task: null,
    };
    const dispatchFailedSnapshot: SnapshotBundle = {
      order: { orderId: "target", status: "dispatch_failed", aggregateVersion: 3 },
      job: { status: "failed" },
      assignment: null,
      task: null,
    };
    const noSupplyManualSnapshot: SnapshotBundle = {
      order: {
        orderId: "target",
        status: "no_supply",
        aggregateVersion: 4,
        queueFamily: "manual_review_queue",
        noSupplyEscalation: {
          orderId: "target",
          dispatchJobId: "job-target-1",
          attemptCount: 2,
          lastAttemptAt: "2026-12-26T22:45:00.000Z",
          escalationAction: "escalate_to_ops",
          escalatedAt: "2026-12-26T22:45:00.000Z",
          resolvedAt: null,
        },
      },
      job: { status: "no_supply" },
      assignment: null,
      task: null,
    };

    const dualPipelinePaths = [
      ["get_booking", { booking_ref: "target" }],
      ["list_bookings", {}],
    ] as const;

    it.each(
      dualPipelinePaths.flatMap(([toolName, args]) => [
        [
          toolName,
          args,
          "status=assigned (v4 new offer) with stale accepted ETA 7 projection (v3)",
          { ...offeredSnapshot.order, aggregateVersion: 4 },
          acceptedSnapshot,
        ] as const,
        [
          toolName,
          args,
          "status=assigned (v4 new offer) with stale accepted no-ETA projection (v3)",
          { ...offeredSnapshot.order, aggregateVersion: 4 },
          acceptedNoEtaSnapshot,
        ] as const,
        [
          toolName,
          args,
          "status=dispatch_timeout with accepted ETA 7 projection",
          { orderId: "target", status: "dispatch_timeout", aggregateVersion: 4 },
          acceptedSnapshot,
        ] as const,
        [
          toolName,
          args,
          "status=dispatch_failed with accepted ETA 7 projection",
          { orderId: "target", status: "dispatch_failed", aggregateVersion: 4 },
          acceptedSnapshot,
        ] as const,
        [
          toolName,
          args,
          "status=driver_accepted with offered pending_acceptance projection",
          { orderId: "target", status: "driver_accepted", aggregateVersion: 4 },
          offeredSnapshot,
        ] as const,
        [
          toolName,
          args,
          "status=completed (v6) with stale arrived_pickup projection (v4)",
          completedSnapshot.order,
          arrivedSnapshot,
        ] as const,
        [
          toolName,
          args,
          "status=no_supply manual_review_queue (v4) with stale dispatch_failed projection (v3)",
          noSupplyManualSnapshot.order,
          dispatchFailedSnapshot,
        ] as const,
      ]),
    )(
      "stops before renderWav on split-read contradiction via %s (%s)",
      async (toolName, args, _label, readOrder, projectionSnapshot) => {
        const harness = buildFullPipelineHarness({ readOrder, projectionSnapshot });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-pipeline-conflict",
            proposals: [makeProposal(toolName, args, "turn-pipeline-conflict")] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(harness.toolResponses[0]).toMatchObject({
          tool: toolName,
          outcome: "ok",
        });
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );

    it.each(
      dualPipelinePaths.flatMap(([toolName, args]) => [
        [
          toolName,
          args,
          "normal offered",
          offeredSnapshot.order,
          offeredSnapshot,
          "正在等候司機確認",
        ] as const,
        [
          toolName,
          args,
          "normal accepted ETA 7",
          acceptedSnapshot.order,
          acceptedSnapshot,
          "司機已接單，預計 7 分鐘到達",
        ] as const,
        [
          toolName,
          args,
          "normal accepted without ETA",
          acceptedNoEtaSnapshot.order,
          acceptedNoEtaSnapshot,
          "司機已接單",
        ] as const,
        [
          toolName,
          args,
          "normal arrived",
          arrivedSnapshot.order,
          arrivedSnapshot,
          "車輛已到指定上車點",
        ] as const,
        [
          toolName,
          args,
          "normal completed",
          completedSnapshot.order,
          completedSnapshot,
          "行程已完成",
        ] as const,
        [
          toolName,
          args,
          "normal no_supply manual intervention",
          noSupplyManualSnapshot.order,
          noSupplyManualSnapshot,
          "正在轉由調度協助",
        ] as const,
        [
          toolName,
          args,
          "normal terminal dispatch_failed",
          dispatchFailedSnapshot.order,
          dispatchFailedSnapshot,
          "已停止／本次無法供車",
        ] as const,
      ]),
    )(
      "renders matching projection via %s (%s)",
      async (toolName, args, _label, readOrder, projectionSnapshot, expectedText) => {
        const harness = buildFullPipelineHarness({ readOrder, projectionSnapshot });
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-pipeline-ok",
            proposals: [makeProposal(toolName, args, "turn-pipeline-ok")] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: expectedText },
          signal,
        );
      },
    );

    it.each(dualPipelinePaths)(
      "rejects cancelled order paired with accepted projection via %s",
      async (toolName, args) => {
        const harness = buildFullPipelineHarness({
          readOrder: { orderId: "target", status: "cancelled", aggregateVersion: 4 },
          projectionSnapshot: acceptedSnapshot,
        });
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: "turn-pipeline-cancelled",
            proposals: [makeProposal(toolName, args, "turn-pipeline-cancelled")] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
      },
    );

    it("rejects unauthorized get_booking with RESOURCE_NOT_ACCESSIBLE without rendering", async () => {
      const harness = buildFullPipelineHarness({
        authorizedOrderIds: ["other"],
        readOrder: acceptedSnapshot.order,
        projectionSnapshot: acceptedSnapshot,
      });
      const frames = await harness.authority(
        {
          sessionId: SESSION_ID,
          responseId: "turn-pipeline-unauth",
          proposals: [makeProposal("get_booking", { booking_ref: "target" }, "turn-pipeline-unauth")] as never,
          verifiedInput: baseVerifiedInput,
        },
        new AbortController().signal,
      );
      expect(frames).toBeUndefined();
      expect(harness.renderWav).not.toHaveBeenCalled();
      expect(harness.toolResponses).toMatchObject([
        { outcome: "rejected", error_code: "RESOURCE_NOT_ACCESSIBLE" },
      ]);
    });
  });

  describe("10. Real in-memory OwnedMobilityService -> VoiceDispatchProjectionService -> VoiceDomainToolPorts -> authority -> renderer", () => {
    /**
     * Mocked boundaries: HTTP fetch, workload identity token, session/auth DB
     * repository (returning the single order under test), empty candidate supply,
     * fare quote stub for enterprise_dispatch reservation, and WAV synthesis.
     * Both VoiceDispatchProjectionService and VoiceDomainToolPorts read/write
     * the exact same in-memory OwnedMobilityService instance (no split-read stub).
     */
    function buildRealOwnedMobilityPipelineHarness(
      service: OwnedMobilityService,
      orderId: string,
      options?: {
        authMode?: "call_created" | "booking_access_grant";
        receipt?: PbxBookingReceipt | null;
      },
    ) {
      const authMode = options?.authMode ?? "call_created";
      const repo = {
        isEnabled: () => false,
        findSessionById: vi.fn(async () => ({
          ...baseSession,
          callId:
            authMode === "booking_access_grant"
              ? "call-ai-followup-1"
              : "call-real-om-1",
          lineBindingId: "line-real-om-1",
          conversationMode: "active",
        })),
        findResourceScopeById: vi.fn(async () => ({
          resourceScopeId: SCOPE_ID,
          brandId: "brand-synth-1",
          status: "active",
          runtimeMapping: {},
        })),
        listSessionIntents: vi.fn(async () => []),
        listCallResourceLinks: vi.fn(async () =>
          authMode === "booking_access_grant"
            ? []
            : [
                {
                  resourceRef: orderId,
                  ownershipSource: "call_created",
                },
              ],
        ),
        listActiveIdentityGrants: vi.fn(async () =>
          authMode === "booking_access_grant"
            ? [
                {
                  grantId: "grant-booking-access-1",
                  voiceSessionId: SESSION_ID,
                  purpose: "booking_access",
                  allowedResourceRefs: [orderId],
                  revokedAt: null,
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                },
              ]
            : [],
        ),
      };
      const authorization = new VoiceBookingAuthorizationService(repo as never);
      const projectionService = new VoiceDispatchProjectionService(service);
      const domainPorts = new VoiceDomainToolPorts(
        {} as never,
        undefined,
        projectionService,
        undefined,
        undefined,
        undefined,
        { ownedMobility: service },
      );
      const guard = {
        authenticate: vi.fn(async () => ({
          voiceSessionId: SESSION_ID,
          resourceScopeId: SCOPE_ID,
          routeProfileVersion: baseSession.routeProfileVersion,
          leaseEpoch: baseSession.leaseEpoch,
          scopes: ["session_execute", "order_read_bound"],
        })),
      } as unknown as VoiceCapabilityGuard;
      const gateway = new VoiceToolGatewayService(
        guard,
        repo as never,
        authorization,
        domainPorts,
        {
          headers: { authorization: "Bearer cap-token" },
          deadline: Date.now() + 10_000,
          signal: new AbortController().signal,
        },
      );
      const toolResponses: unknown[] = [];
      let receiptCalls = 0;
      const renderWav = vi.fn<NativeBookingWavRenderer>(async () => closedWav());
      const client = new VoiceApiClient(
        {
          baseUrl: "https://fixture-api.invalid",
          fetchImpl: async (input, init) => {
            const request = new Request(input, init);
            const path = new URL(request.url).pathname;
            const sessionPath = `/callcenter/voice/sessions/${SESSION_ID}`;
            if (request.method === "GET" && path === sessionPath) {
              return Response.json({ data: { session: baseSession } });
            }
            if (request.method === "POST" && path === "/callcenter/voice/capabilities") {
              return Response.json({ data: { token: "cap-token" } });
            }
            if (request.method === "POST" && path === `${sessionPath}/tool-executions`) {
              const body = await request.json();
              const result = await gateway.executeToolCall(body);
              toolResponses.push(result);
              return Response.json({ data: result });
            }
            if (request.method === "GET" && path === `${sessionPath}/pbx-booking-receipt`) {
              receiptCalls += 1;
              return Response.json({ data: { receipt: options?.receipt ?? null } });
            }
            throw new Error(`Unexpected request: ${request.method} ${path}`);
          },
        },
        { getToken: async () => "workload-token" },
      );
      const authority = createNativeBookingStatusAuthority(client, renderWav);
      return {
        authority,
        renderWav,
        toolResponses,
        getReceiptCalls: () => receiptCalls,
      };
    }

    const dualRealPaths = (orderId: string) =>
      [
        ["get_booking", { booking_ref: orderId }],
        ["list_bookings", {}],
      ] as const;

    it("renders delayed_queue retrying then stops on dispatch_timeout carrying retry_dispatch responsibility (both paths)", async () => {
      const { service } = buildOwnedMobilityServiceForTest({ candidates: [] });
      const order = await createTestPassengerOrder(service);
      await service.dispatchOrder(order.orderId, { mode: "auto" });
      expect(service.requireOrder(order.orderId)).toMatchObject({
        status: "delayed_queue",
        queueFamily: "delayed_retry_queue",
      });

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(service, order.orderId);
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-delayed-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-delayed-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "仍在找車或重新安排" },
          signal,
        );
      }

      await service.handleDispatchTimeout(order.orderId, "matching_timeout");
      expect(service.requireOrder(order.orderId)).toMatchObject({
        status: "dispatch_timeout",
        queueFamily: "redispatch_priority_queue",
        queueEntryReason: "dispatch_timeout_retry",
        dispatchTimeout: expect.objectContaining({
          escalationAction: "retry_dispatch",
        }),
      });

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(service, order.orderId);
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-timeout-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-timeout-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(harness.toolResponses[0]).toMatchObject({
          tool: toolName,
          outcome: "ok",
        });
        expect(frames).toBeUndefined();
        expect(harness.renderWav).not.toHaveBeenCalled();
      }
    });

    it("renders manual intervention for no_supply escalated to ops (both paths)", async () => {
      const { service } = buildOwnedMobilityServiceForTest({ candidates: [] });
      const order = await createTestPassengerOrder(service);
      await service.dispatchOrder(order.orderId, { mode: "auto" });
      await service.resolveNoSupplyOrder(order.orderId, "retry_dispatch");
      expect(service.requireOrder(order.orderId)).toMatchObject({
        status: "no_supply",
        queueFamily: "manual_review_queue",
        noSupplyEscalation: expect.objectContaining({
          escalationAction: "escalate_to_ops",
        }),
      });

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(service, order.orderId);
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-nosupply-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-nosupply-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "正在轉由調度協助" },
          signal,
        );
      }
    });

    it("renders retrying for enterprise_dispatch reservation before and after dispatch_timeout (both paths)", async () => {
      const { service } = buildOwnedMobilityServiceForTest({ candidates: [] });
      vi.spyOn(
        service as unknown as {
          resolveTenantBookingFareQuote(): unknown;
        },
        "resolveTenantBookingFareQuote",
      ).mockReturnValue({
        quotedFare: { currency: "TWD", amountMinor: 50_000 },
        quotedFareRuleVersion: "test-tariff",
      });
      const startIso = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
      const endIso = new Date(Date.parse(startIso) + 30 * 60_000).toISOString();
      const booking = await service.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          reservationWindowStart: startIso,
          reservationWindowEnd: endIso,
          pickup: { address: "Pickup" },
          dropoff: { address: "Dropoff" },
          passenger: { name: "Rider", phone: "0912000000" },
        } as never,
        "tenant-demo-001",
      );

      await service.dispatchOrder(booking.orderId, { mode: "auto" });
      expect(service.requireOrder(booking.orderId)).toMatchObject({
        status: "redispatch_required",
        reservationHoldStatus: "redispatch_queue",
      });

      for (const [toolName, args] of dualRealPaths(booking.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(service, booking.orderId);
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-res-pre-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-res-pre-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "仍在找車或重新安排" },
          signal,
        );
      }

      await service.handleDispatchTimeout(booking.orderId, "matching_timeout");
      expect(service.requireOrder(booking.orderId)).toMatchObject({
        status: "dispatch_timeout",
        reservationHoldStatus: "redispatch_queue",
      });

      for (const [toolName, args] of dualRealPaths(booking.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(service, booking.orderId);
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-res-post-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-res-post-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "仍在找車或重新安排" },
          signal,
        );
      }
    });

    it("stops on recording_pending with residual matching job across real CallcenterService + OwnedMobilityService lifecycle (both paths)", async () => {
      const auditService = new AuditNotificationService();
      const callcenterService = new CallcenterService(auditService);
      const regulatoryRegistryService = {
        prepareMatchingSuppressions: () => undefined,
        assertCurrentMatchingSuppressionClear: () => undefined,
        getEligibleCandidates: vi.fn(() => [
          {
            driverId: "driver-1",
            vehicleId: "vehicle-1",
            etaMinutes: 5,
            operatingArea: "taipei",
            serviceBuckets: ["standard_taxi"],
          },
        ]),
        getVehicleDispatchability: vi.fn(() => true),
        getDriverAvailability: vi.fn(() => true),
        getVehicleLicenseType: vi.fn(() => "taxi"),
        getVehiclePassengerDisclosureProfile: vi.fn(() => null),
        getDriverPublicRegistrationCredential: vi.fn(() => null),
        listVehicles: vi.fn(() => []),
        listDrivers: vi.fn(() => []),
        listSupplyPairs: vi.fn(() => []),
      };
      const serviceProductService = new ServiceProductService(
        auditService as never,
        undefined,
      );
      const ownedMobilityService = new OwnedMobilityService(
        regulatoryRegistryService as never,
        auditService,
        callcenterService,
        new OwnedMobilityTaskEventsService(new EventEmitter() as never),
        new OpsDispatchEventsService(new EventEmitter() as never),
        undefined,
        undefined,
        undefined,
        serviceProductService,
      );
      ownedMobilityService.registerCallRecordingListeners();

      // Step A: initial phone order with recordingId -> ready_for_dispatch + matching job
      const order = await ownedMobilityService.createCallCenterOrder({
        callId: "CALL-R4-REC-001",
        agentId: "AGENT-R4",
        recordingId: "REC-R4-INIT",
        pickup: { address: "Taipei Main Station" },
        dropoff: { address: "Taipei 101" },
        passenger: { name: "Rider", phone: "0912000000" },
      });
      await ownedMobilityService.dispatchOrder(order.orderId, { mode: "auto" });
      expect(ownedMobilityService.requireOrder(order.orderId).status).toBe(
        "ready_for_dispatch",
      );
      expect(
        ownedMobilityService.getActiveDispatchJobForOrder(order.orderId)?.status,
      ).toBe("matching");

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(
          ownedMobilityService,
          order.orderId,
          { authMode: "booking_access_grant", receipt: null },
        );
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-r4-init-null-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-r4-init-null-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.getReceiptCalls()).toBe(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "正在找車" },
          signal,
        );
      }

      const sameOrderReceipt: PbxBookingReceipt = {
        commandId: "cmd-r4-1",
        status: "succeeded",
        orderId: order.orderId,
        resultVersion: 1,
      };
      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(
          ownedMobilityService,
          order.orderId,
          { authMode: "booking_access_grant", receipt: sameOrderReceipt },
        );
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-r4-init-receipt-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-r4-init-receipt-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.getReceiptCalls()).toBe(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "已受理，正在找車" },
          signal,
        );
      }

      // Step B: markRecordingPending -> recording_pending + recording_gate_queue, residual job still matching
      callcenterService.markRecordingPending("CALL-R4-REC-001");
      expect(ownedMobilityService.requireOrder(order.orderId)).toMatchObject({
        status: "recording_pending",
        queueFamily: "recording_gate_queue",
      });
      expect(
        ownedMobilityService.getActiveDispatchJobForOrder(order.orderId)?.status,
      ).toBe("matching");
      await expect(
        Promise.resolve().then(() =>
          ownedMobilityService.dispatchOrder(order.orderId, { mode: "auto" }),
        ),
      ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(
          ownedMobilityService,
          order.orderId,
          { authMode: "booking_access_grant", receipt: null },
        );
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-r4-pending-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-r4-pending-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(harness.toolResponses[0]).toMatchObject({
          tool: toolName,
          outcome: "ok",
        });
        expect(frames).toBeUndefined();
        expect(harness.getReceiptCalls()).toBe(0);
        expect(harness.renderWav).not.toHaveBeenCalled();
      }

      // Step C: markRecordingFailed -> recording_pending + recording_gate_queue + recording_missing, residual job still matching
      callcenterService.markRecordingFailed("CALL-R4-REC-001");
      expect(ownedMobilityService.requireOrder(order.orderId)).toMatchObject({
        status: "recording_pending",
        queueFamily: "recording_gate_queue",
        complianceFlags: expect.arrayContaining(["recording_missing"]),
      });
      expect(
        ownedMobilityService.getActiveDispatchJobForOrder(order.orderId)?.status,
      ).toBe("matching");

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(
          ownedMobilityService,
          order.orderId,
          { authMode: "booking_access_grant", receipt: null },
        );
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-r4-failed-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-r4-failed-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          new AbortController().signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(harness.toolResponses[0]).toMatchObject({
          tool: toolName,
          outcome: "ok",
        });
        expect(frames).toBeUndefined();
        expect(harness.getReceiptCalls()).toBe(0);
        expect(harness.renderWav).not.toHaveBeenCalled();
      }

      // Step D: attachRecordingCallback -> ready_for_dispatch restored
      callcenterService.attachRecordingCallback("CALL-R4-REC-001", {
        recordingId: "REC-R4-REBOUND",
        providerRecordingRef: "cti-r4-002",
        recordingUrl: "https://recordings.example.invalid/REC-R4-REBOUND",
        agentId: "AGENT-R4",
      });
      expect(ownedMobilityService.requireOrder(order.orderId)).toMatchObject({
        status: "ready_for_dispatch",
        recordingId: "REC-R4-REBOUND",
      });

      for (const [toolName, args] of dualRealPaths(order.orderId)) {
        const harness = buildRealOwnedMobilityPipelineHarness(
          ownedMobilityService,
          order.orderId,
          { authMode: "booking_access_grant", receipt: null },
        );
        const signal = new AbortController().signal;
        const frames = await harness.authority(
          {
            sessionId: SESSION_ID,
            responseId: `turn-r4-restored-${toolName}`,
            proposals: [makeProposal(toolName, args, `turn-r4-restored-${toolName}`)] as never,
            verifiedInput: baseVerifiedInput,
          },
          signal,
        );
        expect(harness.toolResponses).toHaveLength(1);
        expect(frames).toHaveLength(1);
        expect(harness.getReceiptCalls()).toBe(1);
        expect(harness.renderWav).toHaveBeenCalledExactlyOnceWith(
          { sessionId: SESSION_ID, text: "正在找車" },
          signal,
        );
      }
    });
  });
});
