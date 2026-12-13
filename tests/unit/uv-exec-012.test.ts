import { afterEach, describe, expect, it, vi } from "vitest";
import {
  voiceDialogueOutputSchema,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceDialogueOutput,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import {
  runVoiceDialogue,
  type VoiceDialogueRequest,
} from "../../apps/voice-media-worker/src/dialogue/voice-dialogue-provider";
import {
  VoiceDialogueState,
  voiceNumericReadback,
} from "../../apps/voice-media-worker/src/dialogue/dialogue-state";
import { VoiceDialogueTransport } from "../../apps/api/src/common/llm-gateway/voice-dialogue-transport";
import { VoiceToolGatewayService } from "../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import { VoiceDialogueEngine } from "../../apps/voice-media-worker/src/dialogue/dialogue-engine";
import type { VoiceCapabilityGuard } from "../../apps/api/src/common/auth/voice-capability.guard";
import type { VoiceBookingRepository } from "../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceBookingAuthorizationService } from "../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";

afterEach(() => vi.useRealTimers());

describe("UV-EXEC-012 controlled turn entry", () => {
  it.each([
    ["abort", "resolve"],
    ["abort", "reject"],
    ["deadline", "resolve"],
    ["deadline", "reject"],
  ])(
    "recovers a stalled persist after %s and fences late %s",
    async (cause, settlement) => {
      vi.useFakeTimers();
      const engine = new VoiceDialogueEngine(
        {
          mode: "live",
          profileVersion: "v1",
          propose: async () =>
            output({
              slots: [slot()],
              tools: [
                {
                  name: "resolve_location",
                  args: {
                    mode: "search",
                    field: "pickup",
                    description: "台北車站",
                  },
                },
              ],
            }),
        },
        true,
      );
      const state = new VoiceDialogueState();
      const before = structuredClone(state);
      const controller = new AbortController();
      let finish!: () => void;
      let fail!: (error: Error) => void;
      let persistedRequest!: VoiceDialogueRequest;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const execute = vi.fn(async () => []);
      const turn = engine.turn(
        request({ signal: controller.signal, deadline: Date.now() + 20 }),
        state,
        () => 1,
        {
          persist: (_next, bounded) => {
            persistedRequest = bounded;
            entered();
            return new Promise<void>((resolve, reject) => {
              finish = resolve;
              fail = reject;
            });
          },
          execute,
        },
      );
      const rejected = expect(turn).rejects.toThrow("voice_aborted");
      await started;
      if (cause === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(20);
      await rejected;
      expect(persistedRequest.signal.aborted).toBe(true);
      expect(state).toEqual(before);
      expect(execute).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      let finishRecovery!: () => void;
      let recoveryEntered!: () => void;
      const recoveryStarted = new Promise<void>((resolve) => {
        recoveryEntered = resolve;
      });
      const recovery = engine.turn(
        request({ turnId: "recovery" }),
        state,
        () => 1,
        {
          persist: () => {
            recoveryEntered();
            return new Promise<void>((resolve) => {
              finishRecovery = resolve;
            });
          },
          execute,
        },
      );
      await recoveryStarted;
      if (settlement === "resolve") finish();
      else fail(new Error("late CAS failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(state).toEqual(before);
      expect(execute).not.toHaveBeenCalled();
      await expect(
        engine.turn(request(), state, () => 1, {
          persist: async () => {},
          execute,
        }),
      ).rejects.toThrow("voice_turn_in_progress");
      finishRecovery();
      await recovery;
      expect(execute).toHaveBeenCalledOnce();
      expect(state.slots.pickup).toBeDefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds stalled tool delivery and allows recovery without returning late playback", async () => {
    vi.useFakeTimers();
    const engine = new VoiceDialogueEngine(
      {
        mode: "live",
        profileVersion: "v1",
        propose: async () =>
          output({
            tools: [
              {
                name: "resolve_location",
                args: {
                  mode: "search",
                  field: "pickup",
                  description: "台北車站",
                },
              },
            ],
          }),
      },
      true,
    );
    const state = new VoiceDialogueState();
    let entered!: () => void;
    let finish!: (results: unknown[]) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const turn = engine.turn(
      request({ deadline: Date.now() + 20 }),
      state,
      () => 1,
      {
        persist: async () => {},
        execute: () => {
          entered();
          return new Promise<unknown[]>((resolve) => {
            finish = resolve;
          });
        },
      },
    );
    const rejected = expect(turn).rejects.toThrow("voice_aborted");
    await started;
    await vi.advanceTimersByTimeAsync(20);
    await rejected;
    const recovery = await engine.turn(
      request({ turnId: "recovery" }),
      state,
      () => 1,
      {
        persist: async () => {},
        execute: async () => [],
      },
    );
    finish(["late result"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(recovery.results).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never plays fabricated success and persists before executing tools", async () => {
    const engine = new VoiceDialogueEngine(
      {
        mode: "live",
        profileVersion: "v1",
        propose: async () =>
          output({
            text: "已派車，車資100元",
            tools: [
              {
                name: "resolve_location",
                args: {
                  mode: "search",
                  field: "pickup",
                  description: "台北車站",
                },
              },
            ],
          }),
      },
      true,
    );
    const events: string[] = [];
    const result = await engine.turn(
      request(),
      new VoiceDialogueState(),
      () => 1,
      {
        persist: async () => {
          events.push("persist");
        },
        execute: async () => {
          events.push("execute");
          return [];
        },
      },
    );
    expect(events).toEqual(["persist", "execute"]);
    expect(result.prompt).not.toContain("100");
    expect(result.prompt).toContain("上車地點");
  });
  it("blocks tools after failed CAS or an epoch change during persistence", async () => {
    const engine = new VoiceDialogueEngine(
      { mode: "live", profileVersion: "v1", propose: async () => output() },
      true,
    );
    const execute = vi.fn(async () => []);
    await expect(
      engine.turn(request(), new VoiceDialogueState(), () => 1, {
        persist: async () => {
          throw new Error("CAS");
        },
        execute,
      }),
    ).rejects.toThrow("CAS");
    let epoch = 1;
    await expect(
      engine.turn(request(), new VoiceDialogueState(), () => epoch, {
        persist: async () => {
          epoch = 2;
        },
        execute,
      }),
    ).rejects.toThrow("stale");
    expect(execute).not.toHaveBeenCalled();
  });
  it("does not resume collection after explicit tool handoff", async () => {
    const propose = vi.fn(async () =>
      output({
        tools: [
          {
            name: "request_handoff",
            args: {
              initiated_by: "assistant_judgment",
              reason_summary: "location_unresolved",
              customer_goal: "resolve_pickup",
            },
          },
        ],
      }),
    );
    const engine = new VoiceDialogueEngine(
      { mode: "live", profileVersion: "v1", propose },
      true,
    );
    const state = new VoiceDialogueState();
    const ports = { persist: async () => {}, execute: async () => [] };
    const result = await engine.turn(request(), state, () => 1, ports);
    expect(result.terminal).toBe("handoff");
    expect(state.handoff?.reason).toBe("location_unresolved");
    expect((await engine.turn(request(), state, () => 1, ports)).prompt).toBe(
      "",
    );
    expect(propose).toHaveBeenCalledOnce();
  });
});
const output = (
  patch: Partial<VoiceDialogueOutput> = {},
): VoiceDialogueOutput => ({
  intent: "book",
  text: "",
  slots: [],
  tools: [],
  usage: { inputTokens: null, outputTokens: null },
  terminal: "turn_complete",
  ...patch,
});
const request = (
  patch: Partial<VoiceDialogueRequest> = {},
): VoiceDialogueRequest => ({
  sessionId: "session",
  turnId: "turn",
  inputEpoch: 1,
  segmentIds: ["segment"],
  transcript: "台北一二三號",
  verifiedContext: {},
  deadline: Date.now() + 1000,
  signal: new AbortController().signal,
  ...patch,
});
const slot = (candidate = "台北123號") => ({
  field: "pickup" as const,
  rawText: "台北一二三號",
  candidate,
  sourceSegmentIds: ["segment"],
  providerConfidence: null,
});

describe("UV-EXEC-012 provider constraints", () => {
  it.each([
    "execute_http",
    "assign_driver",
    "commit_confirmed_booking",
    "cancel_bound_booking",
  ])("rejects %s", (name) => {
    expect(
      voiceDialogueOutputSchema.safeParse({
        ...output(),
        tools: [{ name, args: {} }],
      }).success,
    ).toBe(false);
  });
  it("rejects coordinates, proof and prices injected as tool arguments", () => {
    for (const extra of [
      { latitude: 25 },
      { price: 100 },
      { confirmed: true },
      { driverId: "x" },
    ])
      expect(
        voiceDialogueOutputSchema.safeParse({
          ...output(),
          tools: [
            { name: "resolve_location", args: { query: "台北", ...extra } },
          ],
        }).success,
      ).toBe(false);
  });
  it("rejects fixture production, fabricated evidence and stale epochs", async () => {
    const provider = {
      mode: "live" as const,
      profileVersion: "v1",
      propose: vi.fn(async () => output({ slots: [slot()] })),
    };
    await expect(
      runVoiceDialogue(
        { ...provider, mode: "fixture" },
        request(),
        () => 1,
        true,
      ),
    ).rejects.toThrow("fixture");
    await expect(
      runVoiceDialogue(provider, request({ segmentIds: [] }), () => 1, true),
    ).rejects.toThrow("evidence");
    await expect(
      runVoiceDialogue(provider, request(), () => 2, true),
    ).rejects.toThrow("stale");
    expect(
      (await runVoiceDialogue(provider, request(), () => 1, true)).slots,
    ).toHaveLength(1);
  });
  it("bounds a provider ignoring cancellation and never invokes pre-aborted requests", async () => {
    vi.useFakeTimers();
    const propose = vi.fn(() => new Promise<unknown>(() => {}));
    const provider = { mode: "live" as const, profileVersion: "v1", propose };
    const result = expect(
      runVoiceDialogue(provider, request(), () => 1, true),
    ).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    propose.mockClear();
    await expect(
      runVoiceDialogue(
        provider,
        request({ signal: AbortSignal.abort() }),
        () => 1,
        true,
      ),
    ).rejects.toThrow("aborted");
    expect(propose).not.toHaveBeenCalled();
  });
  it("uses live transport with bounded tokens and actual usage, refusing mock fallback", async () => {
    expect(() => new VoiceDialogueTransport("v1", 100, {})).toThrow(
      "live_provider",
    );
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(output()) } }],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 9,
              total_tokens: 21,
            },
          }),
          { status: 200 },
        ),
    );
    const provider = new VoiceDialogueTransport(
      "v1",
      100,
      {
        VOICE_LLM_PROVIDER: "openai",
        VOICE_LLM_MODEL: "fixture-model",
        LLM_GATEWAY_API_KEY: "test-only",
      },
      fetcher,
    );
    const result = await runVoiceDialogue(provider, request(), () => 1, true);
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 9 });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe("UV-EXEC-012 repair and handoff", () => {
  it("invalidates confirmation on correction and retains both failed address answers", () => {
    const state = new VoiceDialogueState();
    state.apply(output({ slots: [slot()] }), "turn1");
    state.confirmationId = "proof";
    state.unresolvedAddress(
      "pickup",
      [{ placeId: "one", label: "候選一", region: "台北" }],
      false,
    );
    state.apply(output({ slots: [slot("新北123號")] }), "turn2");
    expect(state.confirmationId).toBeNull();
    expect(state.draftVersion).toBe(2);
    state.unresolvedAddress("pickup", [], true);
    expect(state.handoff).toBeNull();
    state.unresolvedAddress(
      "pickup",
      [{ placeId: "two", label: "候選二", region: "新北" }],
      true,
    );
    expect(state.handoff?.reason).toBe("location_unresolved");
    expect(state.handoffSummary().addresses).toHaveLength(3);
    expect(state.handoffSummary().addresses[0]?.rawText).toBe("台北一二三號");
  });
  it.each(["human", "emergency"] as const)(
    "stops collection when %s requests explicit handoff or terminal handoff",
    (intent) => {
      const state = new VoiceDialogueState();
      state.apply(
        output({
          intent,
          terminal: "handoff",
          tools: [
            {
              name: "request_handoff",
              args: {
                initiated_by: "customer_request",
                reason_summary: intent,
                customer_goal: "human_assistance",
              },
            },
          ],
        }),
        "t1",
      );
      state.apply(output({ slots: [slot()] }), "t2");
      expect(state.handoff).not.toBeNull();
      expect(state.slots).toEqual({});
    },
  );
  it.each([
    "complaint",
    "lost_property",
    "cancel",
    "amend",
    "reservation",
  ] as const)("keeps AI self-service collection active for %s", (intent) => {
    const state = new VoiceDialogueState();
    state.apply(output({ intent, slots: [slot()] }), "t1");
    expect(state.handoff).toBeNull();
    expect(state.slots.pickup).toBeDefined();
  });
  it("reads phone, door and Taipei date/time in digit groups", () => {
    expect(voiceNumericReadback("phone", "0912345678")).toBe(
      "0 9 1，2 3 4，5 6 7，8",
    );
    expect(voiceNumericReadback("door", "123之4號")).toBe("1 2 3之4號");
    expect(voiceNumericReadback("time", "2026-09-08T17:00:00Z")).toBe(
      "2 0 2 6 年 0 9 月 0 9 日 0 1 點 0 0 分",
    );
  });
});

function gateway() {
  const claims = {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway" as const,
    exp: Math.floor(Date.now() / 1000) + 120,
    servicePrincipalId: "principal-012",
    voiceSessionId: "11111111-1111-4111-8111-111111111111",
    resourceScopeId: "22222222-2222-4222-8222-222222222222",
    leaseEpoch: 1,
    routeProfileVersion: 1,
    scopes: [
      "session_execute" as const,
      "address_resolve" as const,
      "handoff_request" as const,
      "order_read_bound" as const,
    ],
  };
  const session: Record<string, unknown> = {
    voiceSessionId: claims.voiceSessionId,
    callId: "call-012",
    lineBindingId: "line-012",
    resourceScopeId: claims.resourceScopeId,
    leaseEpoch: 1,
    routeProfileVersion: 1,
    inputEpoch: 1,
    controlOwner: "ai",
    dialogState: "collecting",
    conversationMode: "active",
  };
  const scope = {
    resourceScopeId: claims.resourceScopeId,
    brandId: "brand-012",
    status: "active",
    runtimeMapping: {},
  };
  const authenticate = vi.fn(async () => claims);
  const executeToolCall = vi.fn(
    async (
      toolCall: VoiceAgentToolCall,
      _context: unknown,
    ): Promise<VoiceToolExecutionResult> => {
      void _context;
      return {
        tool: toolCall.name,
        outcome: "ok",
        data: { candidates: [] },
        correlation_ref: "exec-012",
      };
    },
  );
  const service = new VoiceToolGatewayService(
    { authenticate } as unknown as VoiceCapabilityGuard,
    {
      findSessionById: async () => ({ ...session }),
      findResourceScopeById: async () => ({ ...scope }),
    } as unknown as VoiceBookingRepository,
    {
      listAuthorizedOrderIds: async () => ["owned"],
    } as unknown as VoiceBookingAuthorizationService,
    { executeToolCall },
    {
      headers: {},
      deadline: Date.now() + 1000,
      signal: new AbortController().signal,
    },
  );
  const trustedContext: TrustedExecutionContext = {
    voiceSessionId: claims.voiceSessionId,
    resourceScopeId: claims.resourceScopeId,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-012",
    providerCallId: "call-012",
    executionRef: "exec-012",
    sourceUtteranceRefs: ["utt-012"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
  const makeRequest = (toolCall: VoiceAgentToolCall) => ({
    toolCall,
    trustedContext,
  });
  return {
    service,
    session,
    scope,
    claims,
    executeToolCall,
    authenticate,
    makeRequest,
  };
}
const resolveCall: VoiceAgentToolCall = {
  name: "resolve_location",
  args: { mode: "search", field: "pickup", description: "台北" },
};
describe("UV-EXEC-012 tool authorization", () => {
  it("rejects revoked resources even when authentication used a verifier without a repository", async () => {
    const g = gateway();
    g.scope.status = "revoked";
    await expect(
      g.service.executeToolCall(g.makeRequest(resolveCall)),
    ).rejects.toThrow("voice_scope_denied");
    expect(g.executeToolCall).not.toHaveBeenCalled();
  });
  it("blocks mutations with HANDOFF_WAIT_ACTIVE while permitting reads/handoff control in handoff_wait mode", async () => {
    const g = gateway();
    g.session.conversationMode = "handoff_wait";
    g.session.dialogState = "handoff_wait";
    const blocked = await g.service.executeToolCall(
      g.makeRequest({
        name: "prepare_refund",
        args: { booking_ref: "owned", reason: "refund" },
      }),
    );
    expect(blocked.outcome).toBe("rejected");
    expect(blocked.error_code).toBe("HANDOFF_WAIT_ACTIVE");
    expect(g.executeToolCall).not.toHaveBeenCalled();

    const allowed = await g.service.executeToolCall(
      g.makeRequest({
        name: "get_handoff_status",
        args: { handoff_ref: "handoff-1" },
      }),
    );
    expect(allowed.outcome).toBe("ok");
    expect(g.executeToolCall).toHaveBeenCalledOnce();
  });
  it.each([
    "leaseEpoch",
    "routeProfileVersion",
    "resourceScopeId",
    "controlOwner",
  ] as const)("rejects stale or foreign %s", async (field) => {
    const g = gateway();
    Object.assign(g.session, {
      [field]:
        field === "leaseEpoch" || field === "routeProfileVersion" ? 2 : "other",
    });
    await expect(
      g.service.executeToolCall(g.makeRequest(resolveCall)),
    ).rejects.toThrow("voice_session_not_owner");
    expect(g.executeToolCall).not.toHaveBeenCalled();
  });
  it("rejects missing authorization before domain calls", async () => {
    const g = gateway();
    g.claims.scopes = [];
    await expect(
      g.service.executeToolCall(g.makeRequest(resolveCall)),
    ).rejects.toThrow();
    expect(g.executeToolCall).not.toHaveBeenCalled();
  });
  it("rejects tool calls with OWNER_CHANGED once connecting/human mode starts", async () => {
    const g = gateway();
    g.session.conversationMode = "connecting";
    g.session.dialogState = "connecting";
    const result = await g.service.executeToolCall(g.makeRequest(resolveCall));
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("OWNER_CHANGED");
    expect(g.executeToolCall).not.toHaveBeenCalled();
  });
  it("rejects unvalidated tool output schemas before returning to the caller", async () => {
    const g = gateway();
    g.executeToolCall.mockResolvedValue({
      tool: "resolve_location",
      outcome: "ok",
      data: { candidates: [] },
      correlation_ref: "exec-012",
      unexpected_extra: 123,
    } as unknown as VoiceToolExecutionResult);
    await expect(
      g.service.executeToolCall(g.makeRequest(resolveCall)),
    ).rejects.toThrow();
  });
  it("times out ignored signals and aborts cleanly", async () => {
    vi.useFakeTimers();
    const g = gateway();
    g.executeToolCall.mockImplementation(() => new Promise(() => {}));
    const result = expect(
      g.service.executeToolCall(g.makeRequest(resolveCall)),
    ).rejects.toThrow("voice_aborted");
    await vi.advanceTimersByTimeAsync(1000);
    await result;
  });
});
