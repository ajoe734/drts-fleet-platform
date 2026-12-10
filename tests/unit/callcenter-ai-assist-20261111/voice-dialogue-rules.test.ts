import { describe, expect, it, vi } from "vitest";

import {
  voiceDialogueOutputSchema,
  voiceDialogueSnapshotContentSchema,
  type VoiceDialogueOutput,
} from "@drts/contracts";

import {
  VoiceDialogueEngine,
  withHandoffRequest,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-engine";
import {
  MAX_UNCLEAR_TURNS,
  VoiceDialogueState,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-state";
import type { VoiceDialogueRequest } from "../../../apps/voice-media-worker/src/dialogue/voice-dialogue-provider";
import {
  createDefaultVoiceLanguageProfile,
  replyLanguagesFromEnv,
  resolveReplyLanguage,
  updateVoiceLanguageProfileFromUtterance,
} from "../../../apps/voice-media-worker/src/language/language-router";

const unclear: VoiceDialogueOutput = {
  intent: "unknown",
  text: "",
  slots: [],
  tools: [],
  usage: { inputTokens: null, outputTokens: null },
  terminal: "turn_complete",
};

const booking: VoiceDialogueOutput = {
  ...unclear,
  intent: "book",
  slots: [
    {
      field: "pickup",
      rawText: "台北車站",
      candidate: "台北車站",
      sourceSegmentIds: ["seg-1"],
      providerConfidence: 0.9,
    },
  ],
};

describe("continuous session unclear turn telemetry without hard 2-turn handoff cliff", () => {
  it("counts consecutive unclear turns and resets on progress without forcing handoff", () => {
    const state = new VoiceDialogueState();
    state.apply(unclear, "t1");
    expect(state.unclearTurns).toBe(1);
    expect(state.handoff).toBeNull();
    state.apply(booking, "t2");
    expect(state.unclearTurns).toBe(0);
    for (let turn = 0; turn < MAX_UNCLEAR_TURNS; turn += 1) {
      state.apply(unclear, `t${turn + 3}`);
    }
    expect(state.unclearTurns).toBe(MAX_UNCLEAR_TURNS);
    expect(state.handoff).toBeNull();
  });

  it("keeps the count across a worker restart via the snapshot", () => {
    const state = new VoiceDialogueState();
    expect(state.toSnapshotContent()).not.toHaveProperty("unclearTurns");
    state.apply(unclear, "t1");
    const content = state.toSnapshotContent();
    expect(voiceDialogueSnapshotContentSchema.parse(content).unclearTurns).toBe(
      1,
    );
    const restored = new VoiceDialogueState();
    restored.restoreFromSnapshotContent(content);
    restored.apply(unclear, "t2");
    expect(restored.unclearTurns).toBe(2);
    expect(restored.handoff).toBeNull();
  });

  it("restores older snapshots without the counter as zero", () => {
    const state = new VoiceDialogueState();
    const legacy = new VoiceDialogueState().toSnapshotContent();
    delete (legacy as { unclearTurns?: number }).unclearTurns;
    state.restoreFromSnapshotContent(legacy);
    expect(state.unclearTurns).toBe(0);
  });
});

describe("withHandoffRequest", () => {
  it("turns a handoff the state decided into a gateway handoff request", () => {
    const sent = withHandoffRequest(unclear, {
      reason: "speech_not_understood",
    });
    expect(voiceDialogueOutputSchema.parse(sent)).toMatchObject({
      terminal: "handoff",
      tools: [
        {
          name: "request_handoff",
          args: {
            initiated_by: "assistant_judgment",
            reason_summary: "speech_not_understood",
            customer_goal: "connect_human_agent",
          },
        },
      ],
    });
  });

  it("leaves outputs alone when nothing new was decided or a request exists", () => {
    expect(withHandoffRequest(booking, null)).toBe(booking);
    const requested: VoiceDialogueOutput = {
      ...unclear,
      intent: "human",
      tools: [
        {
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: "customer_requested",
            customer_goal: "speak_to_agent",
          },
        },
      ],
    };
    expect(
      withHandoffRequest(requested, { reason: "customer_requested" }),
    ).toBe(requested);
  });

  it("preserves provided reason_summary under assistant_judgment", () => {
    expect(withHandoffRequest(unclear, { reason: "made_up" }).tools[0]).toEqual(
      {
        name: "request_handoff",
        args: {
          initiated_by: "assistant_judgment",
          reason_summary: "made_up",
          customer_goal: "connect_human_agent",
        },
      },
    );
  });
});

describe("VoiceDialogueEngine executes model-decided handoff without forcing 2-turn cutoff", () => {
  function request(turnId: string): VoiceDialogueRequest {
    return {
      sessionId: "s",
      turnId,
      inputEpoch: 1,
      segmentIds: ["seg-1"],
      transcript: "嗯…那個…",
      verifiedContext: {},
      deadline: Date.now() + 5_000,
      signal: new AbortController().signal,
    };
  }

  it("stays in continuous dialogue on unclear turns and executes request_handoff when model requests it", async () => {
    const modelHandoff: VoiceDialogueOutput = {
      intent: "human",
      text: "",
      slots: [],
      tools: [
        {
          name: "request_handoff",
          args: {
            initiated_by: "assistant_judgment",
            reason_summary: "speech_not_understood",
            customer_goal: "connect_human_agent",
          },
        },
      ],
      usage: { inputTokens: null, outputTokens: null },
      terminal: "handoff",
    };
    let callCount = 0;
    const engine = new VoiceDialogueEngine(
      {
        mode: "fixture",
        profileVersion: "p1",
        propose: async () => (++callCount === 1 ? unclear : modelHandoff),
      },
      false,
    );
    const state = new VoiceDialogueState();
    const execute = vi.fn(async (output: VoiceDialogueOutput) =>
      output.tools.map(() => ({ status: "handoff_wait", handoffId: "h1" })),
    );
    const ports = { persist: vi.fn(async () => undefined), execute };

    const first = await engine.turn(request("t1"), state, () => 1, ports);
    expect(first.terminal).toBe("turn_complete");
    expect(execute).not.toHaveBeenCalled();

    const second = await engine.turn(request("t2"), state, () => 1, ports);
    expect(second.terminal).toBe("handoff");
    expect(second.prompt).toContain("轉接客服人員");
    expect(execute.mock.calls[0]![0]).toMatchObject({
      terminal: "handoff",
      tools: [
        {
          name: "request_handoff",
          args: {
            initiated_by: "assistant_judgment",
            reason_summary: "speech_not_understood",
          },
        },
      ],
    });
  });
});

describe("reply language", () => {
  it("answers in Mandarin unless the caller's language scripts were verified", () => {
    const mandarinOnly = replyLanguagesFromEnv({});
    expect(resolveReplyLanguage("nan-TW", mandarinOnly)).toBe("cmn-TW");
    expect(resolveReplyLanguage("hak-TW", mandarinOnly)).toBe("cmn-TW");
    expect(resolveReplyLanguage("cmn-TW", mandarinOnly)).toBe("cmn-TW");
    expect(resolveReplyLanguage(undefined, mandarinOnly)).toBe("cmn-TW");

    const verified = replyLanguagesFromEnv({
      VOICE_REPLY_VERIFIED_LANGUAGES: "nan-TW, xx-YY",
    });
    expect([...verified].sort()).toEqual(["cmn-TW", "nan-TW"]);
    expect(resolveReplyLanguage("nan-TW", verified)).toBe("nan-TW");
    expect(resolveReplyLanguage("hak-TW", verified)).toBe("cmn-TW");
  });

  it("tracks mixed Mandarin/Taiwanese utterances cleanly in continuous mode", () => {
    const profile = createDefaultVoiceLanguageProfile("cmn-TW");
    const next = updateVoiceLanguageProfileFromUtterance(
      profile,
      "這馬欲坐車去高鐵站",
    );
    expect(next.mixedSpeechDetected).toBe(true);
    expect(next.replyLanguage).toBe("cmn-TW");
  });
});
