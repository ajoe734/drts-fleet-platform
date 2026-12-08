import { createNativeDialogueInputStarter } from "../../../apps/voice-media-worker/src/server/native-dialogue-input";
import { describe, it, expect, vi } from "vitest";
import {
  VoiceCallTurnCoordinator,
  type VoiceCallTurnSpeaker,
} from "../../../apps/voice-media-worker/src/dialogue/call-turn-coordinator";
import { OpenAiRealtimeFixtureAdapter } from "../../../apps/voice-media-worker/src/providers/native-voice/native-voice-adapter";
import type { VoiceAsrSegmentEvent } from "../../../apps/voice-media-worker/src/media-session";
import type {
  VoiceDialogueProvider,
  VoiceDialogueRequest,
} from "../../../apps/voice-media-worker/src/dialogue/voice-dialogue-provider";
import {
  createFixtureDialoguePersistPort,
  type VoiceDialoguePersistPort,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-persist-port";
import type { VoiceSessionBinding } from "../../../apps/voice-media-worker/src/dialogue/voice-session-binding";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import type { VoiceDialogueOutput } from "@drts/contracts";

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003: `VoiceDialogueEngine` and its
 * only real `VoiceDialogueProvider` implementation
 * (`OpenAiRealtimeFixtureAdapter`) existed in source but were never
 * instantiated by any production code path -- no `session.event` consumer
 * ever ran a turn. These tests exercise the real engine/state/fixture
 * machinery through `VoiceCallTurnCoordinator`, the composition this task
 * adds; `session-composer-turn-coordinator.test.ts` proves it is actually
 * wired onto a live `VoiceSessionComposer` session.
 *
 * `request_handoff` is the only tool this coordinator can honestly execute
 * (see the class doc in `call-turn-coordinator.ts`): apps/api's
 * DB-backed `VoiceToolGatewayService`/`VoiceBookingRepository` is
 * unreachable from this process (no exposed HTTP route and no capability-
 * token issuance path exist), and voice-media-worker has no database
 * dependency at all. Every other tool proposal must therefore force the
 * same honest `request_handoff` / `status: "unavailable"` outcome the
 * contract already defines for a genuinely unavailable provider.
 *
 * Codex review round 2 (reopen) R1/R2/R3: the first candidate never bound
 * turn state to the *attachment* that created it (only to a bare
 * `sessionId` string), never reacted to barge-in at all, and let a single
 * hung speaker/provider block every later turn for a session regardless of
 * `turnTimeoutMs`. The redesigned `attach()`/`handle()`/`release()` surface
 * below and its tests exercise exactly those three fixes.
 */

function finalSegment(
  text: string,
  segmentId = "seg-1",
  mediaEpoch = 1,
): VoiceAsrSegmentEvent {
  return {
    type: "asr.segment.final",
    sessionId: "sess-1",
    mediaEpoch,
    controlSequence: 1,
    occurredAt: new Date().toISOString(),
    payload: {
      segmentId,
      revision: 1,
      text,
      final: true,
      language: "cmn-TW",
    },
  };
}

function speechStartedEvent(): VoiceAsrSegmentEvent {
  return {
    type: "speech.started",
    sessionId: "sess-1",
    mediaEpoch: 1,
    controlSequence: 1,
    occurredAt: new Date().toISOString(),
  } as unknown as VoiceAsrSegmentEvent;
}

function trackingSpeaker(): VoiceCallTurnSpeaker & {
  calls: Array<{ text: string; languageCode: string }>;
} {
  const calls: Array<{ text: string; languageCode: string }> = [];
  return {
    calls,
    async speak(text, languageCode) {
      calls.push({ text, languageCode });
    },
    // Every event in this file carries `mediaEpoch: 1` (see `finalSegment`)
    // and never changes it -- epoch-advance fencing has its own coverage
    // in `session-composer-turn-coordinator.test.ts`.
    currentMediaEpoch: () => 1,
  };
}

/** Waits for a session's turn queue to drain by flushing the microtask
 * queue repeatedly -- the coordinator's public surface is fire-and-forget
 * (`handle` returns void), so tests observe completion only through the
 * speaker's side effect settling. */
async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** A provider whose *first* `propose` call only resolves once the test
 * explicitly releases it -- used to pin a turn mid-flight so release/
 * barge-in/timeout behavior can be observed before the turn would
 * otherwise complete. Every later call resolves immediately with an empty
 * turn, so a later, unrelated turn on the same attachment is never stuck
 * behind a probe this test has already finished observing. */
function deferredProvider(): {
  provider: VoiceDialogueProvider;
  resolve(output: unknown): void;
  lastSignal: () => AbortSignal | undefined;
  proposeCalls: () => number;
} {
  let release: ((output: unknown) => void) | undefined;
  let lastSignal: AbortSignal | undefined;
  let proposeCalls = 0;
  const provider: VoiceDialogueProvider = {
    mode: "fixture",
    profileVersion: "deferred:1",
    propose(request: VoiceDialogueRequest) {
      proposeCalls += 1;
      lastSignal = request.signal;
      if (proposeCalls > 1) return Promise.resolve(EMPTY_FINAL_OUTPUT);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  return {
    provider,
    resolve: (output: unknown) => release?.(output),
    lastSignal: () => lastSignal,
    proposeCalls: () => proposeCalls,
  };
}

const EMPTY_FINAL_OUTPUT = {
  intent: "unknown",
  text: "",
  terminal: "turn_complete",
  slots: [],
  tools: [],
  usage: { inputTokens: null, outputTokens: null },
};

describe("AUDIT-VOICE-APPLICATION-WIRING-20261003: VoiceCallTurnCoordinator", () => {
  it("runs a real turn for a plain greeting with no tools and speaks the model's checked reply", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-1");

    // An empty transcript matches none of the fixture's intent branches, so
    // it proposes no tools (terminal: "turn_complete"). Since
    // CALLCENTER-AI-ASSIST-20261111 the model's own reply is spoken when it
    // passes the reply guard (it asks for the pickup and states no facts);
    // the fixed collection prompt is only the fallback.
    coordinator.handle(attachment, finalSegment(""), speaker);
    await flush();

    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe("您好，請問您今天想從哪裡出發？");
    expect(speaker.calls[0]!.languageCode).toBe("cmn-TW");
  });

  it("forces an honest handoff instead of fabricating a resolve_location result", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-2");

    coordinator.handle(
      attachment,
      finalSegment("從台北車站到松山機場"),
      speaker,
    );
    await flush();

    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe("好的，現在幫您轉接客服人員，請稍候。");

    // Handoff is terminal: a second final for the same session must not
    // re-run collection or re-propose tools -- VoiceDialogueEngine.turn
    // short-circuits with an empty prompt once `state.handoff` is set, so
    // the coordinator must not speak again.
    coordinator.handle(attachment, finalSegment("再問一次"), speaker);
    await flush();
    expect(speaker.calls).toHaveLength(1);
  });

  it("speaks the real emergency safety message and forces handoff for emergency intent", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-3");

    coordinator.handle(attachment, finalSegment("救命"), speaker);
    await flush();

    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe("好的，現在幫您轉接客服人員，請稍候。");
  });

  it("fences a stale turn when a later final supersedes it before the first settles", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-4");

    // Two finals admitted back-to-back, synchronously, before either turn
    // has run: `handle` bumps the session's inputEpoch before queuing each
    // one, so the first turn must observe it is stale once it reaches the
    // engine/provider's own epoch checks instead of racing the second.
    coordinator.handle(attachment, finalSegment("", "seg-a"), speaker);
    coordinator.handle(attachment, finalSegment("救命", "seg-b"), speaker);
    await flush();

    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe("好的，現在幫您轉接客服人員，請稍候。");
  });

  it("starts a fresh engine/state after release, independent of the prior call on the same session id", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const firstAttachment = coordinator.attach("sess-5");

    coordinator.handle(
      firstAttachment,
      finalSegment("從台北車站到松山機場"),
      speaker,
    );
    await flush();
    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe("好的，現在幫您轉接客服人員，請稍候。");

    coordinator.release(firstAttachment);

    // A session id reused for an unrelated later call must not resume the
    // prior call's handoff -- the slot-less collection prompt path must
    // run again, not the empty "handoff already happened" prompt.
    const secondAttachment = coordinator.attach("sess-5");
    coordinator.handle(secondAttachment, finalSegment(""), speaker);
    await flush();
    expect(speaker.calls).toHaveLength(2);
    expect(speaker.calls[1]!.text).toBe("您好，請問您今天想從哪裡出發？");
  });

  /**
   * R2, Codex reopen round 2/3: `inputEpoch` alone never fences a media-
   * authority change (handoff/reconnect). Without the `currentMediaEpoch`
   * check inside `VoiceDialogueEngine.turn`, a stale proposal captured
   * under the *old* media owner -- here, one that sets `state.handoff`,
   * exactly the "stale handoff/slot proposal" case the prior review round
   * called out as untested -- would still commit via
   * `Object.assign(state, next)` and poison every later turn on this
   * attachment, since `turn()` short-circuits with an empty prompt once
   * `state.handoff` is set (see the "forces an honest handoff" test
   * above). A fresh, legitimate final captured *after* the epoch advance
   * must still get the normal collection prompt, proving the stale
   * commit never landed.
   */
  it("fences a stale handoff-setting proposal laundered across a media-epoch advance, so a fresh turn at the new epoch is not poisoned", async () => {
    const deferred = deferredProvider();
    const coordinator = new VoiceCallTurnCoordinator(() => deferred.provider);
    const speaker = trackingSpeaker();
    let mediaEpoch = 1;
    speaker.currentMediaEpoch = () => mediaEpoch;
    const attachment = coordinator.attach("sess-epoch-state");

    coordinator.handle(attachment, finalSegment("救命", "seg-1", 1), speaker);
    await flush(3);
    expect(deferred.proposeCalls()).toBe(1);

    // The media owner changes (e.g. handoff/reconnect) while this turn's
    // propose is still outstanding.
    mediaEpoch = 2;

    deferred.resolve({
      intent: "emergency",
      text: "",
      terminal: "handoff",
      slots: [],
      tools: [],
      usage: { inputTokens: null, outputTokens: null },
    });
    await flush(5);

    expect(speaker.calls).toHaveLength(0);

    // A fresh final captured at the new epoch runs normally -- the epoch
    // fence only discards the laundered turn, it doesn't wedge the
    // attachment or leave `state.handoff` set from the discarded commit.
    // `deferredProvider`'s second-and-later calls always resolve
    // `EMPTY_FINAL_OUTPUT` (intent "unknown"), which is the menu prompt,
    // not the handoff short-circuit's empty prompt -- proving the stale
    // commit never landed.
    coordinator.handle(attachment, finalSegment("", "seg-2", 2), speaker);
    await flush(5);

    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe(
      "請問您需要叫車、查詢或調整訂單，還是其他協助？",
    );
  });

  it("never runs a turn for a non-final session event", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-6");

    coordinator.handle(
      attachment,
      {
        type: "speech.started",
        sessionId: "sess-6",
        mediaEpoch: 1,
        controlSequence: 1,
        occurredAt: new Date().toISOString(),
      },
      speaker,
    );
    await flush();

    expect(speaker.calls).toHaveLength(0);
  });

  it("never rejects or throws out of handle even when the turn fails unexpectedly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const coordinator = new VoiceCallTurnCoordinator(() => ({
      mode: "fixture",
      profileVersion: "broken:1",
      async propose() {
        // Violates voiceDialogueOutputSchema -- an unexpected provider
        // failure, not an expected supersession.
        return { intent: "not-a-real-intent" };
      },
    }));
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-7");

    expect(() =>
      coordinator.handle(attachment, finalSegment("hello"), speaker),
    ).not.toThrow();
    await flush();

    expect(speaker.calls).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  /**
   * R1 (Codex reopen round 2), first probe: a late event tagged with an
   * old, already-released attachment must never resurrect turn state --
   * not even under the *same* session id a replacement attachment now
   * owns -- and the replacement's own first final must run a completely
   * fresh turn.
   */
  it("never lets a late event from a released attachment create or touch a replacement attachment's turn state", async () => {
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
    );
    const speaker = trackingSpeaker();
    const oldAttachment = coordinator.attach("sess-8");
    coordinator.release(oldAttachment);

    const replacementAttachment = coordinator.attach("sess-8");

    // Late event still carrying the old (released) handle: must be treated
    // as observable evidence only, never as input for the replacement.
    coordinator.handle(oldAttachment, finalSegment("救命", "seg-old"), speaker);
    await flush();
    expect(speaker.calls).toHaveLength(0);

    coordinator.handle(replacementAttachment, finalSegment(""), speaker);
    await flush();
    expect(speaker.calls).toHaveLength(1);
    expect(speaker.calls[0]!.text).toBe("您好，請問您今天想從哪裡出發？");
  });

  /**
   * R1, second probe: `release` must actively abort a turn that is still
   * in flight (blocked on the provider), not just delete the map entry --
   * a late provider resolution after release must never reach the speaker.
   */
  it("aborts an in-flight turn's signal on release and never speaks its late result", async () => {
    const deferred = deferredProvider();
    const coordinator = new VoiceCallTurnCoordinator(() => deferred.provider);
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-9");

    coordinator.handle(attachment, finalSegment("hello"), speaker);
    await flush(3);
    expect(deferred.proposeCalls()).toBe(1);
    expect(deferred.lastSignal()!.aborted).toBe(false);

    coordinator.release(attachment);
    expect(deferred.lastSignal()!.aborted).toBe(true);

    deferred.resolve(EMPTY_FINAL_OUTPUT);
    await flush();

    expect(speaker.calls).toHaveLength(0);
  });

  /**
   * R2: a `speech.started` barge-in must invalidate the currently active
   * turn -- aborting its signal -- so a late provider resolution never
   * reaches the speaker, instead of being silently ignored by `handle`.
   */
  it("aborts an in-flight turn's signal on speech.started barge-in and never speaks its late result", async () => {
    const deferred = deferredProvider();
    const coordinator = new VoiceCallTurnCoordinator(() => deferred.provider);
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach("sess-10");

    coordinator.handle(attachment, finalSegment("hello"), speaker);
    await flush(3);
    expect(deferred.proposeCalls()).toBe(1);

    coordinator.handle(attachment, speechStartedEvent(), speaker);
    expect(deferred.lastSignal()!.aborted).toBe(true);

    deferred.resolve(EMPTY_FINAL_OUTPUT);
    await flush();

    expect(speaker.calls).toHaveLength(0);

    // The attachment itself must stay usable: a final arriving after the
    // barge-in starts a brand new turn.
    coordinator.handle(attachment, finalSegment(""), speaker);
    await flush();
    expect(speaker.calls).toHaveLength(1);
  });

  /**
   * R3: a turn whose own engine call resolves fine but whose `speaker.speak`
   * call never settles must not block every later turn for the same
   * attachment past `turnTimeoutMs`.
   */
  it("bounds the whole turn (including a hung speaker) so a later final still reaches the provider", async () => {
    let releaseSpeak: (() => void) | undefined;
    let speakCalls = 0;
    const hungSpeaker: VoiceCallTurnSpeaker = {
      speak: () => {
        speakCalls += 1;
        return new Promise<void>((resolve) => {
          releaseSpeak = resolve;
        });
      },
      currentMediaEpoch: () => 1,
    };
    const coordinator = new VoiceCallTurnCoordinator(
      () => new OpenAiRealtimeFixtureAdapter(),
      40,
    );
    const attachment = coordinator.attach("sess-11");

    coordinator.handle(attachment, finalSegment(""), hungSpeaker);
    await flush(3);
    expect(speakCalls).toBe(1);

    const secondSpeaker = trackingSpeaker();
    coordinator.handle(
      attachment,
      finalSegment("", "seg-second"),
      secondSpeaker,
    );

    await new Promise((resolve) => setTimeout(resolve, 90));
    await flush();

    // The timeout released the queue: the second final's turn ran and
    // spoke, even though the first turn's speaker call is still hung.
    expect(secondSpeaker.calls).toHaveLength(1);

    releaseSpeak?.();
    await flush();
  });

  /**
   * R4, Codex reopen round 2/3: the engine's own fail-closed persist gate
   * (`VoiceDialogueTurnPorts.persist`'s doc: "Failure blocks every tool
   * and playback") had nothing to actually gate on, since the
   * coordinator's persist was a bare, always-successful no-op with no
   * type distinguishing it from a real CAS-backed port. Constructing the
   * coordinator with `production: true` now refuses to run the default
   * `"fixture"` persist port at all -- never a reachable configuration in
   * this worker's actual composition (`../server.ts` never sets
   * `production: true`), but exercised directly here to prove the fail-
   * closed guard is real, not merely documented.
   *
   * Codex reopen round 5/6, R4 residual: this previously constructed the
   * coordinator with the real fixture-mode `OpenAiRealtimeFixtureAdapter`
   * as its *provider*, which `runVoiceDialogue` itself already rejects
   * with `voice_fixture_forbidden` under `production: true` (see
   * `voice-dialogue-provider.ts`'s own guard) -- before `executeTurn` ever
   * reaches `VoiceCallTurnCoordinator`'s own, distinct
   * `voice_persist_untrusted_for_production` guard on the *persist port*.
   * The assertion below passed, but for the wrong reason: it exercised the
   * provider guard, never the persist-port guard its own doc names. Now
   * uses a `mode: "live"` provider double (still fixture-ish in that it
   * never calls a real model -- only this file's own boundary -- but
   * passes the provider check) so the persist-port guard is the actual,
   * only thing under test.
   */
  it("fails closed instead of running a production engine against the fixture-only persist port", async () => {
    const liveProvider: VoiceDialogueProvider = {
      mode: "live",
      profileVersion: "live-persist-guard-probe:1",
      propose: async () => EMPTY_FINAL_OUTPUT,
    };
    const speaker = trackingSpeaker();
    const coordinator = new VoiceCallTurnCoordinator(
      () => liveProvider,
      undefined,
      createFixtureDialoguePersistPort(),
      true,
    );
    const attachment = coordinator.attach("sess-persist-guard");

    coordinator.handle(attachment, finalSegment(""), speaker);
    await flush();

    expect(speaker.calls).toHaveLength(0);
  });

  /** A `"trusted"` persist port is accepted for a `production` engine
   * without the guard firing, and its own rejection (absent/stale CAS)
   * still blocks the turn from ever reaching the speaker -- the
   * fail-closed behavior `VoiceDialogueTurnPorts.persist`'s doc requires. */
  it("runs a production engine against a trusted persist port, and still blocks the speaker if it rejects", async () => {
    const acceptingPort: VoiceDialoguePersistPort = {
      mode: "trusted",
      persist: async () => {},
    };
    const rejectingPort: VoiceDialoguePersistPort = {
      mode: "trusted",
      persist: async () => {
        throw new Error("voice_session_cas_rejected");
      },
    };

    const liveProvider: VoiceDialogueProvider = {
      mode: "live",
      profileVersion: "live-trusted:1",
      propose: async () => EMPTY_FINAL_OUTPUT,
    };

    const acceptingSpeaker = trackingSpeaker();
    const accepting = new VoiceCallTurnCoordinator(
      () => liveProvider,
      undefined,
      acceptingPort,
      true,
    );
    const acceptingAttachment = accepting.attach("sess-trusted-accept");
    accepting.handle(acceptingAttachment, finalSegment(""), acceptingSpeaker);
    await flush();
    expect(acceptingSpeaker.calls).toHaveLength(1);

    const rejectingSpeaker = trackingSpeaker();
    const rejecting = new VoiceCallTurnCoordinator(
      () => liveProvider,
      undefined,
      rejectingPort,
      true,
    );
    const rejectingAttachment = rejecting.attach("sess-trusted-reject");
    rejecting.handle(rejectingAttachment, finalSegment(""), rejectingSpeaker);
    await flush();
    expect(rejectingSpeaker.calls).toHaveLength(0);
  });
});

/** Minimal bound `VoiceApiClient` double: every method a bound attachment's
 * `attach()`/`createTrustedDialoguePersistPort`/`executeTools` can reach is
 * covered with the same CAS-advancing response shapes
 * `trusted-turn-composition.test.ts`'s real-`fetch` double uses, just at
 * the method level instead of raw HTTP -- this file never doubles
 * transport, only the single first-party client interface the coordinator
 * actually depends on. */
function fakeBoundApiClient(binding: VoiceSessionBinding): {
  apiClient: VoiceApiClient;
  issueCapability: ReturnType<typeof vi.fn>;
  executeToolCall: ReturnType<typeof vi.fn>;
} {
  const issueCapability = vi.fn(
    async (command: { scopes: readonly string[] }) => ({
      token: `capability:${command.scopes.join(",")}`,
      tokenType: "Bearer" as const,
      expiresIn: 120,
    }),
  );
  const executeToolCall = vi.fn(
    async (
      _sessionId: string,
      _token: string,
      command: { toolCall: { name: string } },
    ) => ({
      tool: command.toolCall.name,
      outcome: "unavailable",
      data: {},
      correlation_ref: "exec-1",
    }),
  );
  const apiClient = {
    issueCapability,
    executeToolCall,
    getDialogueSnapshotRestoration: vi.fn(async () => ({
      session: {
        voiceSessionId: binding.voiceSessionId,
        sessionVersion: binding.sessionVersion,
        resourceScopeId: binding.resourceScopeId,
        routeProfileVersion: binding.routeProfileVersion,
        leaseEpoch: binding.leaseEpoch,
        inputEpoch: 0,
        pendingInput: false,
        lastAppliedControlSequence: 0,
      },
      snapshot: null,
    })),
    recordControlEvent: vi.fn(
      async (
        _sessionId: string,
        _token: string,
        command: { sequence: number },
      ) => {
        binding.sessionVersion += 1;
        return {
          deduped: false,
          applied: true,
          gap: false,
          appliedThroughSequence: command.sequence,
          session: {
            voiceSessionId: binding.voiceSessionId,
            sessionVersion: binding.sessionVersion,
            inputEpoch: 1,
            pendingInput: true,
          },
        };
      },
    ),
    resolveInput: vi.fn(
      async (
        _sessionId: string,
        _token: string,
        command: { expectedSessionVersion: number; inputEpoch: number },
      ) => {
        binding.sessionVersion = command.expectedSessionVersion + 1;
        return {
          session: {
            voiceSessionId: binding.voiceSessionId,
            sessionVersion: binding.sessionVersion,
            resourceScopeId: binding.resourceScopeId,
            routeProfileVersion: binding.routeProfileVersion,
            leaseEpoch: binding.leaseEpoch,
            inputEpoch: command.inputEpoch,
            pendingInput: false,
          },
        };
      },
    ),
    persistDialogueSnapshot: vi.fn(
      async (
        _sessionId: string,
        _token: string,
        command: {
          expectedSessionVersion: number;
          inputEpoch: number;
          mediaEpoch: number;
          turnId: string;
          content: unknown;
        },
      ) => ({
        snapshot: {
          snapshotId: "s1",
          voiceSessionId: binding.voiceSessionId,
          sessionVersion: command.expectedSessionVersion,
          inputEpoch: command.inputEpoch,
          mediaEpoch: command.mediaEpoch,
          turnId: command.turnId,
          content: command.content,
          createdAt: "2026-07-24T09:00:00.000Z",
          retentionExpiresAt: "2027-01-20T09:00:00.000Z",
        },
        deduped: false,
      }),
    ),
    resolveDialogueSnapshotOutcome: vi.fn(),
  } as unknown as VoiceApiClient;
  return { apiClient, issueCapability, executeToolCall };
}

function boundProvider(output: VoiceDialogueOutput): VoiceDialogueProvider {
  return {
    mode: "live",
    profileVersion: "bound-domain-tools-probe:1",
    propose: async () => output,
  };
}

describe("AUDIT-VOICE-APPLICATION-REGRESSION-20261018: VoiceCallTurnCoordinator executeTools generalized tool routing", () => {
  function binding(
    overrides: Partial<VoiceSessionBinding> = {},
  ): VoiceSessionBinding {
    return {
      voiceSessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      resourceScopeId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      routeProfileVersion: 1,
      leaseEpoch: 1,
      sessionVersion: 1,
      ...overrides,
    };
  }

  const resolveLocationOutput: VoiceDialogueOutput = {
    intent: "book",
    text: "",
    slots: [],
    tools: [
      {
        name: "resolve_location",
        args: { mode: "search", field: "pickup", description: "台北車站" },
      },
    ],
    usage: { inputTokens: null, outputTokens: null },
    terminal: "tool_required",
  };

  it.each(["booking", "handoff"] as const)(
    "commit native caller input and only verified read-only address candidates (%s)",
    async (scenario) => {
      const sessionBinding = binding({ providerAccountId: "carrier-provider" });
      const { apiClient, executeToolCall } = fakeBoundApiClient(sessionBinding);
      const place = {
        placeId: "provider-place",
        label: "台北車站",
        region: "臺北市",
      };
      executeToolCall.mockResolvedValue({
        tool: "resolve_location",
        outcome: "needs_input",
        data: { candidates: [place] },
        correlation_ref: "exec-1",
      });
      const output: VoiceDialogueOutput =
        scenario === "handoff"
          ? {
              intent: "human",
              text: "",
              slots: [],
              tools: [
                {
                  name: "request_handoff",
                  args: {
                    initiated_by: "customer_request",
                    reason_summary: "乘客要求真人",
                    customer_goal: "人工協助",
                  },
                },
              ],
              usage: { inputTokens: null, outputTokens: null },
              terminal: "handoff",
            }
          : {
              ...resolveLocationOutput,
              slots: [
                {
                  field: "pickup",
                  rawText: "台北車站",
                  candidate: "台北車站",
                  sourceSegmentIds: ["openai-caller-item"],
                  providerConfidence: 0.8,
                },
              ],
              tools: [
                {
                  name: "resolve_location",
                  args: {
                    mode: "search",
                    field: "pickup",
                    description: "台北車站",
                  },
                },
                {
                  name: "present_confirmation",
                  args: { proposal_ref: "prop-1" },
                },
              ],
            };
      const coordinator = new VoiceCallTurnCoordinator(
        () => boundProvider(output),
        undefined,
        undefined,
        true,
        apiClient,
      );
      const signal = new AbortController();
      const initiate = createNativeDialogueInputStarter(
        { resolve: async () => sessionBinding },
        coordinator,
      );
      const submit = await initiate(
        sessionBinding.voiceSessionId,
        new Date().toISOString(),
        signal.signal,
      );
      try {
        const verified = await submit!(
          "openai-caller-item",
          "請幫我從台北車站安排叫車",
        );
        expect(apiClient.recordControlEvent).toHaveBeenCalledWith(
          sessionBinding.voiceSessionId,
          expect.any(String),
          expect.objectContaining({
            providerAccountId: "carrier-provider",
            eventType: "speech_start",
          }),
          expect.any(AbortSignal),
        );
        expect(apiClient.persistDialogueSnapshot).toHaveBeenCalledOnce();
        if (scenario === "booking") {
          expect(executeToolCall).toHaveBeenCalledExactlyOnceWith(
            sessionBinding.voiceSessionId,
            expect.stringContaining("address_resolve"),
            expect.objectContaining({
              toolCall: {
                name: "resolve_location",
                args: {
                  mode: "search",
                  field: "pickup",
                  description: "台北車站",
                },
              },
              trustedContext: expect.objectContaining({ inputEpoch: 1 }),
            }),
            expect.any(AbortSignal),
          );
          expect(apiClient.persistDialogueSnapshot).toHaveBeenCalledWith(
            sessionBinding.voiceSessionId,
            expect.any(String),
            expect.objectContaining({
              content: expect.objectContaining({
                addressHistory: [
                  { field: "pickup", rawText: "台北車站", candidates: [place] },
                ],
              }),
            }),
            expect.any(AbortSignal),
          );
          expect(verified).toEqual({
            sessionId: sessionBinding.voiceSessionId,
            inputEpoch: 1,
            mediaEpoch: 0,
            sessionVersion: sessionBinding.sessionVersion,
          });
        } else {
          expect(executeToolCall).not.toHaveBeenCalled();
          expect(verified).toBeUndefined();
        }
      } finally {
        signal.abort();
      }
    },
  );

  it.each(["status", "status-handoff"] as const)(
    "commits native status input and returns verified snapshot only when not diverted to handoff (%s)",
    async (scenario) => {
      const sessionBinding = binding({ providerAccountId: "carrier-provider" });
      const { apiClient, executeToolCall } = fakeBoundApiClient(sessionBinding);
      const output: VoiceDialogueOutput = {
        intent: "status",
        text: "",
        slots: [],
        tools:
          scenario === "status"
            ? [{ name: "get_booking", args: { booking_ref: "order-1" } }]
            : [
                {
                  name: "request_handoff",
                  args: {
                    initiated_by: "customer_request",
                    reason_summary: "乘客要求真人",
                    customer_goal: "查詢訂單",
                  },
                },
              ],
        usage: { inputTokens: null, outputTokens: null },
        terminal: scenario === "status" ? "tool_required" : "handoff",
      };
      const coordinator = new VoiceCallTurnCoordinator(
        () => boundProvider(output),
        undefined,
        undefined,
        true,
        apiClient,
      );
      const signal = new AbortController();
      const initiate = createNativeDialogueInputStarter(
        { resolve: async () => sessionBinding },
        coordinator,
      );
      const submit = await initiate(
        sessionBinding.voiceSessionId,
        new Date().toISOString(),
        signal.signal,
      );
      try {
        const verified = await submit!(
          "openai-status-item",
          "請查詢目前叫車狀態",
        );
        expect(apiClient.recordControlEvent).toHaveBeenCalledWith(
          sessionBinding.voiceSessionId,
          expect.any(String),
          expect.objectContaining({
            providerAccountId: "carrier-provider",
            eventType: "speech_start",
          }),
          expect.any(AbortSignal),
        );
        expect(apiClient.persistDialogueSnapshot).toHaveBeenCalledOnce();
        expect(executeToolCall).not.toHaveBeenCalled();
        if (scenario === "status") {
          expect(verified).toEqual({
            sessionId: sessionBinding.voiceSessionId,
            inputEpoch: 1,
            mediaEpoch: 0,
            sessionVersion: sessionBinding.sessionVersion,
          });
        } else {
          expect(verified).toBeUndefined();
        }
      } finally {
        signal.abort();
      }
    },
  );

  it("routes resolve_location through the real apiClient for a bound attachment, with the matching capability scope", async () => {
    const sessionBinding = binding();
    const { apiClient, issueCapability, executeToolCall } =
      fakeBoundApiClient(sessionBinding);
    const coordinator = new VoiceCallTurnCoordinator(
      () => boundProvider(resolveLocationOutput),
      undefined,
      undefined,
      true,
      apiClient,
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach(
      sessionBinding.voiceSessionId,
      sessionBinding,
    );

    coordinator.handle(attachment, finalSegment("台北車站"), speaker);
    await flush();

    expect(executeToolCall).toHaveBeenCalledTimes(1);
    const [, , command] = executeToolCall.mock.calls[0]!;
    expect((command as { toolCall: unknown }).toolCall).toEqual(
      resolveLocationOutput.tools[0],
    );
    const scopedCall = issueCapability.mock.calls.find((call) =>
      (call[0] as { scopes: readonly string[] }).scopes.includes(
        "address_resolve",
      ),
    );
    expect(scopedCall).toBeDefined();
  });

  it("forwards present_confirmation to the configured API, preserving unavailable silent control when no readback exists", async () => {
    const sessionBinding = binding({
      voiceSessionId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
      resourceScopeId: "dddddddd-dddd-dddd-dddd-dddddddddddd",
    });
    const { apiClient, executeToolCall } = fakeBoundApiClient(sessionBinding);
    const readbackOutput: VoiceDialogueOutput = {
      intent: "book",
      text: "",
      slots: [],
      tools: [
        { name: "present_confirmation", args: { proposal_ref: "prop-1" } },
      ],
      usage: { inputTokens: null, outputTokens: null },
      terminal: "tool_required",
    };
    const coordinator = new VoiceCallTurnCoordinator(
      () => boundProvider(readbackOutput),
      undefined,
      undefined,
      true,
      apiClient,
    );
    const speaker = trackingSpeaker();
    const attachment = coordinator.attach(
      sessionBinding.voiceSessionId,
      sessionBinding,
    );

    coordinator.handle(attachment, finalSegment("確認叫車"), speaker);
    await flush();

    expect(executeToolCall).toHaveBeenCalledTimes(1);
    expect(executeToolCall.mock.calls[0]?.[2].toolCall).toEqual(
      readbackOutput.tools[0],
    );
    expect(speaker.calls[0]?.text).not.toContain("已預約成功");
  });

  it.each([false, true])(
    "F1 controlled readback speaks authoritative_readback from present_confirmation and never speaks server script when unavailable (unavailable=%s)",
    async (unavailable) => {
      const sessionBinding = binding({
        voiceSessionId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        resourceScopeId: "dddddddd-dddd-dddd-dddd-dddddddddddd",
      });
      const { apiClient, executeToolCall } = fakeBoundApiClient(sessionBinding);
      const script =
        "SIM server qualified readback: A books for B; 若資料正確請說好或確認。";
      executeToolCall.mockImplementation(async () =>
        unavailable
          ? {
              tool: "present_confirmation",
              outcome: "rejected",
              error_code: "PROPOSAL_EXPIRED",
              data: {},
              correlation_ref: "exec-1",
            }
          : {
              tool: "present_confirmation",
              outcome: "ok",
              data: {
                confirmation_id: "server-confirmation",
                readback_playback_id: "server-playback",
                proposal_ref: "prop-1",
                authoritative_readback: script,
              },
              correlation_ref: "exec-1",
            },
      );
      const output: VoiceDialogueOutput = {
        intent: "book",
        text: "model diagnostic must not replace readback",
        slots: [],
        tools: [
          { name: "present_confirmation", args: { proposal_ref: "prop-1" } },
        ],
        usage: { inputTokens: null, outputTokens: null },
        terminal: "tool_required",
      };
      const coordinator = new VoiceCallTurnCoordinator(
        () => boundProvider(output),
        undefined,
        undefined,
        true,
        apiClient,
      );
      const speak = vi.fn(async () => {});
      const attachment = coordinator.attach(
        sessionBinding.voiceSessionId,
        sessionBinding,
      );
      coordinator.handle(attachment, finalSegment("確認叫車"), {
        speak,
        currentMediaEpoch: () => 1,
      });
      await flush();
      expect(executeToolCall).toHaveBeenCalledTimes(1);
      if (unavailable) {
        expect(speak).not.toHaveBeenCalledWith(
          script,
          expect.anything(),
          expect.anything(),
          expect.anything(),
          "server-playback",
        );
      } else {
        expect(speak).toHaveBeenCalledWith(
          script,
          "cmn-TW",
          expect.any(AbortSignal),
          1,
          "server-playback",
        );
      }
      coordinator.release(attachment);
    },
  );
});
