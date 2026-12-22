import { describe, expect, it } from "vitest";

import {
  DEFAULT_REPLY_LANGUAGE,
  evaluateLanguageCapabilityEvidence,
  replyLanguagesFromEnv,
  resolveReplyLanguage,
  type VoiceLanguage,
} from "../../../apps/voice-media-worker/src/language/language-router";
import {
  collectNativeVoiceComparison,
  sha256Hex,
  type ComparisonCandidateRunner,
  type ComparisonHoldoutScenario,
  type ComparisonSessionWithToolResponse,
} from "../../../apps/voice-media-worker/src/providers/native-voice/comparison-collector";
import type { NativeVoiceDuplexEvent } from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";

describe("reply language configuration", () => {
  it("allows only verified language codes and falls back independently on each turn", () => {
    const verified = replyLanguagesFromEnv({
      VOICE_REPLY_VERIFIED_LANGUAGES: " nan-TW, unknown, nan-TW ",
    });
    expect(resolveReplyLanguage("nan-TW", verified)).toBe("nan-TW");
    expect(resolveReplyLanguage("cmn-TW", verified)).toBe("cmn-TW");
    expect(resolveReplyLanguage("unknown", verified)).toBe("cmn-TW");
    expect(resolveReplyLanguage("hak-TW", verified)).toBe("cmn-TW");
    expect(resolveReplyLanguage(null, verified)).toBe("cmn-TW");
    expect(resolveReplyLanguage("nan-TW", replyLanguagesFromEnv({}))).toBe(
      "cmn-TW",
    );
  });
});

/**
 * VOICE-LLM-VERIFY-20261208 F14: transcript markers cannot establish
 * Taiwanese comprehension or pronunciation. These tests exercise
 * `evaluateLanguageCapabilityEvidence`
 * (the shared pure function) and the comparison collector's per-case and
 * per-profile cohort reporting built on it. The scenarios/audio below are
 * ad hoc unit-test doubles for exercising collector logic, not the EVAL
 * owner's 86-case holdout corpus (see VCS-EVAL-001; this task only owns
 * collector/runtime logic).
 */
describe("evaluateLanguageCapabilityEvidence", () => {
  it("reports comprehension as untested, not failed, when no checkable field was ever supplied", () => {
    const [evidence] = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: ["nan-TW"],
      comprehensionChecksTotal: 0,
      comprehensionChecksCorrect: 0,
      requiredOutputLanguage: null,
      verifiedOutputLanguages: new Set([DEFAULT_REPLY_LANGUAGE]),
    });
    expect(evidence).toMatchObject({
      language: "nan-TW",
      comprehensionDemanded: true,
      comprehensionEvidenced: null,
      outputRequired: false,
      outputEvidenced: null,
      outputFallbackLanguage: null,
    });
  });

  it("reports comprehension evidenced only when every supplied checkable field matched", () => {
    const partial = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: ["nan-TW"],
      comprehensionChecksTotal: 2,
      comprehensionChecksCorrect: 1,
      requiredOutputLanguage: null,
      verifiedOutputLanguages: new Set([DEFAULT_REPLY_LANGUAGE]),
    });
    expect(partial[0]!.comprehensionEvidenced).toBe(false);

    const full = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: ["nan-TW"],
      comprehensionChecksTotal: 2,
      comprehensionChecksCorrect: 2,
      requiredOutputLanguage: null,
      verifiedOutputLanguages: new Set([DEFAULT_REPLY_LANGUAGE]),
    });
    expect(full[0]!.comprehensionEvidenced).toBe(true);
  });

  it("falls back to an already-available reply language instead of a digit menu or forced handoff when output isn't evidenced", () => {
    const verified = replyLanguagesFromEnv({});
    const [evidence] = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: [],
      comprehensionChecksTotal: 0,
      comprehensionChecksCorrect: 0,
      requiredOutputLanguage: "nan-TW",
      verifiedOutputLanguages: verified,
    });
    expect(evidence).toMatchObject({
      language: "nan-TW",
      outputRequired: true,
      outputEvidenced: false,
    });
    // The fallback is computed through the same production function every
    // live turn uses, not a bespoke collector-only decision.
    expect(evidence!.outputFallbackLanguage).toBe(
      resolveReplyLanguage("nan-TW", verified),
    );
    expect(evidence!.outputFallbackLanguage).toBe(DEFAULT_REPLY_LANGUAGE);
  });

  it("evidences output directly when the candidate profile's verified languages actually cover it", () => {
    const verified = new Set<VoiceLanguage>([DEFAULT_REPLY_LANGUAGE, "nan-TW"]);
    const [evidence] = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: [],
      comprehensionChecksTotal: 0,
      comprehensionChecksCorrect: 0,
      requiredOutputLanguage: "nan-TW",
      verifiedOutputLanguages: verified,
    });
    expect(evidence).toMatchObject({
      outputEvidenced: true,
      outputFallbackLanguage: null,
    });
  });

  it("keeps an untouched language entirely out of the cohort instead of marking it untested", () => {
    const evidence = evaluateLanguageCapabilityEvidence({
      demandedComprehensionLanguages: [],
      comprehensionChecksTotal: 0,
      comprehensionChecksCorrect: 0,
      requiredOutputLanguage: null,
      verifiedOutputLanguages: replyLanguagesFromEnv({}),
    });
    expect(evidence).toEqual([]);
  });
});

/** Minimal in-memory double for the collector's duplex session contract --
 * standing in only for the external provider wire boundary, never for the
 * collector's own classification/cohort logic under test. */
class ScriptedDuplexSession implements ComparisonSessionWithToolResponse {
  readonly candidateId = "scripted";
  readonly supportsInputTranscript = false;
  private connected = false;
  private terminated = false;
  private listeners: Array<(event: NativeVoiceDuplexEvent) => void> = [];

  constructor(
    private readonly onCommit: (
      emit: (event: NativeVoiceDuplexEvent) => void,
    ) => void,
  ) {}

  async connect(): Promise<void> {
    this.connected = true;
    this.emit({ kind: "session_ready", sessionId: "scripted-session" });
  }

  async reconnect(): Promise<void> {
    this.connected = true;
    this.emit({ kind: "reconnected", attempt: 1 });
  }

  sendAudioFrame(): void {}

  commitInput(): void {
    this.onCommit((event) => this.emit(event));
  }

  clearInput(): void {}
  requestResponse(): void {}
  cancelResponse(): void {}
  sendToolResponse(): void {}

  async truncate() {
    return {
      itemId: "item",
      audioEndMs: 1,
      truncated: true,
      truncatedAt: new Date().toISOString(),
      reason: "caller_barge_in" as const,
      mode: "provider_truncate" as const,
    };
  }

  terminate(): void {
    this.terminated = true;
  }

  onEvent(listener: (event: NativeVoiceDuplexEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }

  isConnected(): boolean {
    return this.connected;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  private emit(event: NativeVoiceDuplexEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function makeRunner(
  onCommit: (emit: (event: NativeVoiceDuplexEvent) => void) => void,
  verifiedOutputLanguages?: ReadonlySet<VoiceLanguage>,
): ComparisonCandidateRunner {
  return {
    id: "twm_llm_twm",
    topology: "gateway_sip",
    runtimeProfileSha256: "a".repeat(64),
    responseTrigger: "server_vad",
    bargeInStrategy: "cancel_only",
    createSession: () => new ScriptedDuplexSession(onCommit),
    ...(verifiedOutputLanguages !== undefined
      ? { verifiedOutputLanguages }
      : {}),
  };
}

function emitUnderstoodHandoffTurn(
  emit: (event: NativeVoiceDuplexEvent) => void,
): void {
  emit({
    kind: "audio_output",
    responseId: "r1",
    itemId: "i1",
    outputIndex: 0,
    contentIndex: 0,
    sequence: 1,
    audio: new Uint8Array([1, 2, 3]),
  });
  emit({
    kind: "tool_proposal",
    responseId: "r1",
    itemId: "i1",
    callId: "c1",
    proposal: {
      name: "request_handoff",
      args: {
        initiated_by: "customer_request",
        reason_summary: "demo",
        customer_goal: "connect_human_agent",
      },
    },
  });
  emit({ kind: "response_terminal", responseId: "r1", status: "completed" });
}

async function collectForSingleScenario(
  scenario: ComparisonHoldoutScenario,
  runner: ComparisonCandidateRunner,
) {
  const sourceAudio = new Uint8Array([9, 9, 9, 9]);
  const drillAudio = new Uint8Array([1]);
  const report = await collectNativeVoiceComparison({
    holdoutSha256: sha256Hex("holdout"),
    policySha256: sha256Hex("policy"),
    scenarios: [scenario],
    sourceAudioByScenario: { [scenario.id]: sourceAudio },
    drillAudio: {
      barge_in: drillAudio,
      reconnect: drillAudio,
      handoff: drillAudio,
    },
    stepTimeoutMs: 50,
    profiles: [runner],
  });
  return report.profiles[0]!;
}

describe("comparison collector language capability cohort", () => {
  it("evidences comprehension and keeps a full cohort denominator when the expected field actually matched", async () => {
    const scenario: ComparisonHoldoutScenario = {
      id: "UV-HOLD-001",
      expectedOutcome: "handoff_human",
      languageComprehensionDemand: ["nan-TW"],
      expectedToolArgFields: { "request_handoff.reason_summary": "demo" },
    };
    const runner = makeRunner(emitUnderstoodHandoffTurn);
    const profile = await collectForSingleScenario(scenario, runner);

    expect(profile.cases[0]!.language_capability).toEqual([
      {
        language: "nan-TW",
        comprehensionDemanded: true,
        comprehensionEvidenced: true,
        outputRequired: false,
        outputEvidenced: null,
        outputFallbackLanguage: null,
      },
    ]);
    expect(profile.language_capability_cohort).toEqual([
      {
        language: "nan-TW",
        comprehension_cohort_size: 1,
        comprehension_evidenced_count: 1,
        comprehension_untested_count: 0,
        output_cohort_size: 0,
        output_evidenced_count: 0,
        output_fallback_count: 0,
      },
    ]);
  });

  it("counts a language-demanding scenario as untested (not passed, not dropped) when no checkable field was authored for it", async () => {
    const scenario: ComparisonHoldoutScenario = {
      id: "UV-HOLD-002",
      expectedOutcome: "handoff_human",
      languageComprehensionDemand: ["nan-TW"],
      // Deliberately no expectedToolArgFields: the holdout owner gave no
      // mechanism to check what was actually understood.
    };
    const runner = makeRunner(emitUnderstoodHandoffTurn);
    const profile = await collectForSingleScenario(scenario, runner);

    expect(profile.cases[0]!.language_capability[0]).toMatchObject({
      language: "nan-TW",
      comprehensionDemanded: true,
      comprehensionEvidenced: null,
    });
    expect(profile.language_capability_cohort[0]).toMatchObject({
      comprehension_cohort_size: 1,
      comprehension_evidenced_count: 0,
      comprehension_untested_count: 1,
    });
  });

  it("records an honest fallback (not output-evidenced) when the running profile has no verified Taiwanese output, without requiring a digit menu or forced handoff outcome", async () => {
    const scenario: ComparisonHoldoutScenario = {
      id: "UV-HOLD-003",
      expectedOutcome: "handoff_human",
      requiredOutputLanguage: "nan-TW",
    };
    const runner = makeRunner(
      emitUnderstoodHandoffTurn,
      replyLanguagesFromEnv({}),
    );
    const profile = await collectForSingleScenario(scenario, runner);

    expect(profile.cases[0]!.language_capability).toEqual([
      {
        language: "nan-TW",
        comprehensionDemanded: false,
        comprehensionEvidenced: null,
        outputRequired: true,
        outputEvidenced: false,
        outputFallbackLanguage: DEFAULT_REPLY_LANGUAGE,
      },
    ]);
    expect(profile.language_capability_cohort).toEqual([
      {
        language: "nan-TW",
        comprehension_cohort_size: 0,
        comprehension_evidenced_count: 0,
        comprehension_untested_count: 0,
        output_cohort_size: 1,
        output_evidenced_count: 0,
        output_fallback_count: 1,
      },
    ]);
    // The scenario still reaches a normal outcome (here: the model's own
    // handoff tool call) -- an unmet output language never forces a
    // special-cased handoff or termination on its own.
    expect(profile.cases[0]!.outcome).toBe("handoff_human");
  });

  it("evidences output when the profile declares the language verified, and reports an empty cohort for scenarios with no language demand at all", async () => {
    const demandingScenario: ComparisonHoldoutScenario = {
      id: "UV-HOLD-004",
      expectedOutcome: "handoff_human",
      requiredOutputLanguage: "nan-TW",
    };
    const plainScenario: ComparisonHoldoutScenario = {
      id: "UV-HOLD-005",
      expectedOutcome: "handoff_human",
    };
    const runner = makeRunner(
      emitUnderstoodHandoffTurn,
      new Set<VoiceLanguage>([DEFAULT_REPLY_LANGUAGE, "nan-TW"]),
    );

    const report = await collectNativeVoiceComparison({
      holdoutSha256: sha256Hex("holdout"),
      policySha256: sha256Hex("policy"),
      scenarios: [demandingScenario, plainScenario],
      sourceAudioByScenario: {
        [demandingScenario.id]: new Uint8Array([1, 1]),
        [plainScenario.id]: new Uint8Array([2, 2]),
      },
      drillAudio: {
        barge_in: new Uint8Array([1]),
        reconnect: new Uint8Array([1]),
        handoff: new Uint8Array([1]),
      },
      stepTimeoutMs: 50,
      profiles: [runner],
    });
    const [profile] = report.profiles;

    expect(profile!.cases[0]!.language_capability[0]).toMatchObject({
      outputRequired: true,
      outputEvidenced: true,
      outputFallbackLanguage: null,
    });
    expect(profile!.cases[1]!.language_capability).toEqual([]);
    expect(profile!.language_capability_cohort).toEqual([
      {
        language: "nan-TW",
        comprehension_cohort_size: 0,
        comprehension_evidenced_count: 0,
        comprehension_untested_count: 0,
        output_cohort_size: 1,
        output_evidenced_count: 1,
        output_fallback_count: 0,
      },
    ]);
  });

  it("defaults a profile's verified output languages to the same registry VoiceCallTurnCoordinator gates live replies on, when the runner declares none of its own", async () => {
    const scenario: ComparisonHoldoutScenario = {
      id: "UV-HOLD-006",
      expectedOutcome: "handoff_human",
      requiredOutputLanguage: "nan-TW",
    };
    const runner = makeRunner(emitUnderstoodHandoffTurn); // no verifiedOutputLanguages override
    const profile = await collectForSingleScenario(scenario, runner);

    expect(profile.cases[0]!.language_capability[0]).toMatchObject({
      outputEvidenced: replyLanguagesFromEnv().has("nan-TW"),
    });
  });
});
