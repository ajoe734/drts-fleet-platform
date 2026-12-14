import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import {
  trustedExecutionContextSchema,
  type VoiceToolExecutionRequest,
} from "@drts/contracts";
import {
  composeNativeVoiceDuplexSessionFactoryForProvider,
  type NativeVoiceProviderKind,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import type { NativeVoiceTransportLike } from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  attachNativeVoiceCallBridge,
  createPbxNativeAttachGate,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { createNativeToolCallExecutor } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

class Wire extends EventEmitter implements NativeVoiceTransportLike {
  addEventListener = this.on;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close = vi.fn(() => {
    this.emit("close", {});
  });
  message(frame: object) {
    this.emit("message", { data: JSON.stringify(frame) });
  }
  ready(provider: NativeVoiceProviderKind = "openai_realtime") {
    this.emit("open", {});
    this.message(
      provider === "gemini_live"
        ? { setupComplete: {} }
        : {
            type: "session.created",
            event_id: "ready",
            session: { id: "wire" },
          },
    );
  }
}

const bridges: { close(): void }[] = [];
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.close();
  vi.useRealTimers();
});

async function setup(provider: NativeVoiceProviderKind = "openai_realtime") {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const session = {
    voice_session_id: "voice",
    call_id: "call",
    resource_scope_id: "scope",
    route_profile_version: 2,
    lease_epoch: 3,
    session_version: 4,
    input_epoch: 1,
    pending_input: false,
    last_applied_control_sequence: 5,
    control_owner: "ai",
    dialog_state: "confirming",
    media_state: "active",
    conversation_mode: "active",
  };
  const snapshot = {
    voice_session_id: "voice",
    snapshot_id: "snap",
    session_version: 4,
    input_epoch: 1,
    media_epoch: 0,
    created_at: new Date().toISOString(),
    retention_expires_at: new Date(Date.now() + 60_000).toISOString(),
    turn_id: "turn",
    content: {
      draft_version: 1,
      confirmation_id: "old-confirmation",
      slots: {},
      slot_history: [],
      address_repairs: { pickup: 0, dropoff: 0 },
      address_history: [],
      handoff: null,
      conversation_mode: "active",
      active_task_ref: "next",
      tasks: [
        {
          task_ref: "first",
          kind: "booking",
          status: "succeeded",
          operation_ref: "op1",
          resource_refs: ["order"],
        },
        {
          task_ref: "next",
          kind: "booking",
          status: "awaiting_confirmation",
          operation_ref: "op2",
          active_proposal_ref: "old-proposal",
        },
      ],
    },
  };
  const calls: VoiceToolExecutionRequest[] = [];
  const scopes: string[][] = [];
  const api = new VoiceApiClient(
    {
      baseUrl: "https://fixture.invalid",
      fetchImpl: async (url, init) => {
        const path = String(url);
        const body = JSON.parse(String(init?.body ?? "{}"));
        const ok = (data: unknown) => Response.json({ data });
        if (path.endsWith("/capabilities")) {
          scopes.push(body.scopes);
          return ok({ token: "capability" });
        }
        if (path.endsWith("/sessions/voice")) return ok({ session });
        if (path.endsWith("/dialogue-snapshot"))
          return ok({ session, snapshot });
        if (path.endsWith("/tool-executions")) {
          const { toolCall, trustedContext } = body;
          trustedExecutionContextSchema.parse(trustedContext);
          calls.push(body);
          const first = toolCall.args.operation_ref === "op1";
          return ok({
            tool: toolCall.name,
            outcome: "ok",
            correlation_ref: trustedContext.executionRef,
            data: {
              operation_ref: toolCall.args.operation_ref,
              task_ref: first ? "first" : "next",
              status: first ? "succeeded" : "drafting",
              resource_ref: first ? "order" : null,
              effect: "create_booking",
            },
          });
        }
        throw new Error("Unexpected API request");
      },
    },
    { getToken: async () => "workload" },
  );
  const wires: Wire[] = [];
  const access = new AbortController();
  const token = vi.fn(async () => "offline");
  const create = composeNativeVoiceDuplexSessionFactoryForProvider(provider, {
    env: {
      VOICE_NATIVE_REALTIME_API_KEY: "offline",
      VOICE_NATIVE_GEMINI_PROJECT: "fixture-abc",
    },
    vertexTokenSource: { getAccessToken: token },
    transportFactory: () => {
      const wire = new Wire();
      wires.push(wire);
      return wire;
    },
  })!;
  const pbx = Object.assign(new EventEmitter(), {
    sendAudio: vi.fn(),
    flush: vi.fn(),
  });
  const bridge = attachNativeVoiceCallBridge(pbx, {
    decision: { enabled: true, reason: "offline" },
    beforeAttach: createPbxNativeAttachGate(api),
    providerRecovery: { api, signal: access.signal },
    createDuplexSession: create,
    executeToolCall: createNativeToolCallExecutor(api),
  });
  bridges.push(bridge);
  for (const event of ["media.started", "call.media_attached", "media.ready"])
    pbx.emit(event, { sessionId: "voice", format: "ulaw" });
  await vi.advanceTimersByTimeAsync(0);
  expect(wires).toHaveLength(1);
  return {
    session,
    snapshot,
    wires,
    api,
    calls,
    scopes,
    pbx,
    access,
    token,
    bridge,
    route: bridge.get("voice")!,
  };
}

it.each(["openai_realtime", "gemini_live"] as const)(
  "restores a ready %s main route once, through the original session and read-only API",
  async (provider) => {
    const { wires, calls, scopes, route, token } = await setup(provider);
    wires[0]!.ready(provider);
    expect(route.isConnected()).toBe(true);
    wires[0]!.close();
    wires[0]!.close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(wires).toHaveLength(2);
    wires[1]!.ready(provider);
    await vi.advanceTimersByTimeAsync(0);
    expect(route.isConnected()).toBe(true);
    expect(
      calls.map((c) => [
        c.toolCall,
        c.trustedContext.providerConnectionGeneration,
      ]),
    ).toEqual(
      ["op1", "op2"].map((operation_ref) => [
        { name: "get_operation_status", args: { operation_ref } },
        2,
      ]),
    );
    expect(scopes).toContainEqual(["session_execute"]);
    expect(scopes.some((s) => s.includes("order_read_bound"))).toBe(true);
    if (provider === "gemini_live") expect(token).toHaveBeenCalledTimes(2);
    const restored = wires[1]!.sent.filter((s) =>
      s.includes("APPLICATION_EVENT"),
    );
    expect(restored).toHaveLength(1);
    expect(restored[0]).toContain("order");
    expect(restored[0]).toContain("next");
    expect(restored[0]).toContain("revalidation_required");
    expect(restored[0]).not.toContain("old-proposal");
  },
);
