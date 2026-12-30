import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";

// Hard-coded, non-overridable safety limits for the controlled A/B/C probe.
export const MAX_TOTAL_CONNECTIONS = 9;
export const MAX_RUNS_PER_GROUP = 3;
export const MAX_CONNECTION_DURATION_MS = 45_000;
export const MAX_TOTAL_BUDGET_USD = 0.15;
export const MAX_TOTAL_BUDGET_MICROS = 150_000;
// Conservative per-connection upper bound when an opened socket reports no usageMetadata.
export const UNMETERED_CONNECTION_UPPER_BOUND_MICROS = 15_000;
// Pre-flight reservation checked before opening every socket (9 * 15,000 = 135,000 <= 150,000).
export const NEXT_CONNECTION_RESERVE_MICROS = 15_000;

// Matches CONSERVATIVE_PRICING_SCHEDULE in tools/voice-d2-live-provider/budget-and-privacy.mjs
// and usageSample() in tests/e2e/voice-audio/provider/full-booking/policy.mjs.
export const GEMINI_LIVE_AUDIO_INPUT_USD_PER_M = 3.0;
export const GEMINI_LIVE_AUDIO_OUTPUT_USD_PER_M = 12.0;

export const AUTHORIZED_LIVE_PROJECT = "drts-dev-devcc-20260825";
export const AUTHORIZED_LIVE_LOCATION = "us-central1";
export const AUTHORIZED_LIVE_MODEL_ID = "gemini-live-2.5-flash-native-audio";
export const DEFAULT_GEMINI_VOICE = "Aoede";
export const ULAW_FRAME_BYTES = 160; // 20 ms at 8 kHz μ-law mono
export const DEFAULT_FRAME_INTERVAL_MS = 20;
// 1,000 ms of 20 ms G.711 μ-law silence (0xff) appended after each utterance
// so Vertex automatic VAD reliably detects end-of-speech.
export const DEFAULT_TRAILING_SILENCE_FRAMES = 50;

export type ProbeGroupId =
  | "no_transcription"
  | "transcription_auto"
  | "transcription_cmn";

export const PROBE_GROUPS: readonly ProbeGroupId[] = Object.freeze([
  "no_transcription",
  "transcription_auto",
  "transcription_cmn",
]);

export interface ProbeAudioFixture {
  readonly turnIndex: 1 | 2 | 3;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly durationMs: number;
  readonly sha256: string;
}

export interface ProbeAudioFixtureMetadata {
  readonly turnIndex: 1 | 2 | 3;
  readonly filename: string;
  readonly byteLength: number;
  readonly durationMs: number;
  readonly sha256: string;
}

const DEFAULT_FIXTURE_FILES: readonly {
  readonly turnIndex: 1 | 2 | 3;
  readonly filename: string;
}[] = Object.freeze([
  { turnIndex: 1, filename: "l01-booking-correction.ulaw" },
  { turnIndex: 2, filename: "l01-pickup.ulaw" },
  { turnIndex: 3, filename: "l01-booking-confirm-kokoro.ulaw" },
]);

const DEFAULT_FIXTURE_DIR = path.resolve(
  __dirname,
  "../../fixtures/voice-audio-e2e/seeds",
);

export function loadDefaultProbeFixtures(
  fixtureDir: string = DEFAULT_FIXTURE_DIR,
): readonly ProbeAudioFixture[] {
  return DEFAULT_FIXTURE_FILES.map(({ turnIndex, filename }) => {
    const filePath = path.join(fixtureDir, filename);
    const bytes = new Uint8Array(readFileSync(filePath));
    const frameCount = Math.floor(bytes.byteLength / ULAW_FRAME_BYTES);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      turnIndex,
      filename,
      bytes,
      byteLength: bytes.byteLength,
      durationMs: frameCount * 20,
      sha256,
    };
  });
}

export interface ProbeUsageSample {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly micros: number;
}

export type ProbeConnectionOutcome =
  | "completed_3_turns"
  | "closed_1011"
  | "closed_other"
  | "transport_error"
  | "timeout_45s"
  | "budget_stop";

export interface ProbeConnectionResult {
  readonly group: ProbeGroupId;
  readonly attempt: number;
  readonly sequence: number;
  readonly outcome: ProbeConnectionOutcome;
  readonly closeCode: number | null;
  readonly durationMs: number;
  readonly turnsSent: number;
  readonly turnsCompleted: number;
  readonly audioFramesSent: number;
  readonly audioFramesSha256: string;
  readonly toolCallsObserved: number;
  readonly inputTranscriptionEvents: number;
  readonly inputTranscriptionFinishedCount: number;
  readonly inputTranscriptionCharCount: number;
  readonly usageEvents: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costBasis: "metered" | "unmetered_upper_bound";
  readonly costMicros: number;
  readonly setupInputAudioTranscription: "omitted" | "empty_object" | "cmn";
}

export interface ProbeGroupSummary {
  readonly group: ProbeGroupId;
  readonly attemptsRun: number;
  readonly completed3Turns: number;
  readonly closed1011: number;
  readonly closedOther: number;
  readonly transportError: number;
  readonly timedOut45s: number;
  readonly totalCostMicros: number;
}

export interface ProbeRunReport {
  readonly model: string;
  readonly project: string;
  readonly location: string;
  readonly apiVersion: "v1beta1";
  readonly groupsRequested: readonly ProbeGroupId[];
  readonly runsPerGroup: number;
  readonly maxTotalConnections: number;
  readonly maxConnectionDurationMs: number;
  readonly budgetCapMicros: number;
  readonly fixtures: readonly ProbeAudioFixtureMetadata[];
  readonly connectionsOpened: number;
  readonly totalCostMicros: number;
  readonly totalCostUsd: number;
  readonly stoppedReason:
    | "completed_all_runs"
    | "connection_limit_reached"
    | "budget_limit_reached";
  readonly connections: readonly ProbeConnectionResult[];
  readonly groupSummaries: readonly ProbeGroupSummary[];
}

export interface ControlledProbeConfig {
  readonly transportFactory: NativeVoiceTransportFactory;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly getAccessToken?: (signal?: AbortSignal) => Promise<string>;
  readonly model?: string;
  readonly project?: string;
  readonly location?: string;
  readonly voice?: string;
  readonly groups?: readonly ProbeGroupId[];
  readonly runsPerGroup?: number;
  readonly maxConnectionDurationMs?: number;
  readonly budgetCapMicros?: number;
  readonly frameIntervalMs?: number;
  readonly interTurnDelayMs?: number;
  readonly trailingSilenceFrames?: number;
  readonly fixtures?: readonly ProbeAudioFixture[];
  readonly now?: () => Date;
  readonly clockMs?: () => number;
}

export function calculateGeminiUsageMicros(
  metadata: Record<string, unknown>,
): ProbeUsageSample | null {
  const input = metadata.promptTokenCount;
  const total = metadata.totalTokenCount;
  const rawOutput =
    metadata.responseTokenCount ??
    metadata.candidatesTokenCount ??
    (typeof total === "number" && typeof input === "number"
      ? total - input
      : undefined);

  if (
    typeof input !== "number" ||
    typeof rawOutput !== "number" ||
    typeof total !== "number" ||
    !Number.isSafeInteger(input) ||
    !Number.isSafeInteger(rawOutput) ||
    !Number.isSafeInteger(total) ||
    input < 0 ||
    rawOutput < 0 ||
    total < 1 ||
    input + rawOutput > total
  ) {
    return null;
  }

  const unattributedOutput = total - input;
  const micros = Math.ceil(
    input * GEMINI_LIVE_AUDIO_INPUT_USD_PER_M +
      unattributedOutput * GEMINI_LIVE_AUDIO_OUTPUT_USD_PER_M,
  );
  if (!Number.isSafeInteger(micros) || micros <= 0) return null;
  return { inputTokens: input, outputTokens: rawOutput, totalTokens: total, micros };
}

/**
 * Fail-closed gate required before opening any live Vertex AI WebSocket.
 * Never allows live execution without explicit Supervisor authorization.
 */
export function assertLiveProbeAuthorized(
  env: Readonly<Record<string, string | undefined>> = process.env,
  target: {
    readonly project?: string;
    readonly location?: string;
    readonly modelId?: string;
  } = {},
): void {
  const authorized = env.VOICE_GEMINI_AB_LIVE_AUTHORIZED === "1";
  const approvalRef = env.VOICE_GEMINI_AB_SUPERVISOR_APPROVAL_REF?.trim() ?? "";
  if (!authorized || !approvalRef) {
    throw new Error(
      "live_probe_unauthorized: Supervisor approval env vars required",
    );
  }
  const project = target.project ?? AUTHORIZED_LIVE_PROJECT;
  const location = target.location ?? AUTHORIZED_LIVE_LOCATION;
  const modelId = target.modelId ?? AUTHORIZED_LIVE_MODEL_ID;
  if (
    project !== AUTHORIZED_LIVE_PROJECT ||
    location !== AUTHORIZED_LIVE_LOCATION ||
    modelId !== AUTHORIZED_LIVE_MODEL_ID
  ) {
    throw new Error("live_probe_target_mismatch: target does not match approved profile");
  }
}

function validateProbePlan(config: ControlledProbeConfig): {
  readonly groups: readonly ProbeGroupId[];
  readonly runsPerGroup: number;
  readonly maxConnectionDurationMs: number;
  readonly budgetCapMicros: number;
  readonly frameIntervalMs: number;
  readonly interTurnDelayMs: number;
  readonly trailingSilenceFrames: number;
  readonly fixtures: readonly ProbeAudioFixture[];
} {
  const groups = config.groups ?? PROBE_GROUPS;
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error("invalid_probe_groups");
  }
  for (const g of groups) {
    if (!PROBE_GROUPS.includes(g)) {
      throw new Error(`unknown_probe_group:${String(g)}`);
    }
  }
  const runsPerGroup = config.runsPerGroup ?? MAX_RUNS_PER_GROUP;
  if (
    !Number.isSafeInteger(runsPerGroup) ||
    runsPerGroup < 1 ||
    runsPerGroup > MAX_RUNS_PER_GROUP
  ) {
    throw new Error("runs_per_group_out_of_bounds");
  }
  if (groups.length * runsPerGroup > MAX_TOTAL_CONNECTIONS) {
    throw new Error("connection_limit_exceeded");
  }
  const budgetCapMicros = config.budgetCapMicros ?? MAX_TOTAL_BUDGET_MICROS;
  if (
    !Number.isSafeInteger(budgetCapMicros) ||
    budgetCapMicros < 1 ||
    budgetCapMicros > MAX_TOTAL_BUDGET_MICROS
  ) {
    throw new Error("budget_cap_exceeded");
  }
  const maxConnectionDurationMs =
    config.maxConnectionDurationMs ?? MAX_CONNECTION_DURATION_MS;
  if (
    !Number.isSafeInteger(maxConnectionDurationMs) ||
    maxConnectionDurationMs < 1 ||
    maxConnectionDurationMs > MAX_CONNECTION_DURATION_MS
  ) {
    throw new Error("connection_duration_cap_exceeded");
  }
  const frameIntervalMs = config.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS;
  if (!Number.isFinite(frameIntervalMs) || frameIntervalMs < 0) {
    throw new Error("invalid_frame_interval_ms");
  }
  const interTurnDelayMs = config.interTurnDelayMs ?? 0;
  if (!Number.isFinite(interTurnDelayMs) || interTurnDelayMs < 0) {
    throw new Error("invalid_inter_turn_delay_ms");
  }
  const trailingSilenceFrames =
    config.trailingSilenceFrames ?? DEFAULT_TRAILING_SILENCE_FRAMES;
  if (
    !Number.isSafeInteger(trailingSilenceFrames) ||
    trailingSilenceFrames < 0 ||
    trailingSilenceFrames > 250
  ) {
    throw new Error("invalid_trailing_silence_frames");
  }
  const fixtures = config.fixtures ?? loadDefaultProbeFixtures();
  if (fixtures.length !== 3) {
    throw new Error("expected_exactly_three_audio_fixtures");
  }
  return {
    groups,
    runsPerGroup,
    maxConnectionDurationMs,
    budgetCapMicros,
    frameIntervalMs,
    interTurnDelayMs,
    trailingSilenceFrames,
    fixtures,
  };
}

function setupModeLabel(
  group: ProbeGroupId,
): "omitted" | "empty_object" | "cmn" {
  if (group === "no_transcription") return "omitted";
  if (group === "transcription_auto") return "empty_object";
  return "cmn";
}

function rewriteSetupForGroup(
  rawData: string,
  group: ProbeGroupId,
): string {
  const parsed = JSON.parse(rawData) as Record<string, unknown>;
  if (!parsed.setup || typeof parsed.setup !== "object") {
    return rawData;
  }
  const cloned = structuredClone(parsed) as {
    setup: Record<string, unknown>;
  };
  if (group === "no_transcription") {
    delete cloned.setup.inputAudioTranscription;
  } else if (group === "transcription_auto") {
    cloned.setup.inputAudioTranscription = {};
  } else {
    cloned.setup.inputAudioTranscription = { languageCodes: ["cmn"] };
  }
  return JSON.stringify(cloned);
}

function extractCloseCode(event: NativeVoiceTransportEvent): number | null {
  const candidate = (event as { readonly code?: unknown }).code;
  return typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 1000 &&
    candidate <= 4999
    ? candidate
    : null;
}

function decodeWireJson(raw: unknown): Record<string, unknown> | null {
  let text: string | null = null;
  if (typeof raw === "string") {
    text = raw;
  } else if (raw instanceof ArrayBuffer) {
    text = Buffer.from(raw).toString("utf8");
  } else if (raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString("utf8");
  }
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sleepMs(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function runSingleConnection(params: {
  readonly group: ProbeGroupId;
  readonly attempt: number;
  readonly sequence: number;
  readonly config: ControlledProbeConfig;
  readonly maxConnectionDurationMs: number;
  readonly frameIntervalMs: number;
  readonly interTurnDelayMs: number;
  readonly trailingSilenceFrames: number;
  readonly priorCostMicros: number;
  readonly budgetCapMicros: number;
  readonly fixtures: readonly ProbeAudioFixture[];
}): Promise<ProbeConnectionResult> {
  const {
    group,
    attempt,
    sequence,
    config,
    maxConnectionDurationMs,
    frameIntervalMs,
    interTurnDelayMs,
    trailingSilenceFrames,
    priorCostMicros,
    budgetCapMicros,
    fixtures,
  } = params;
  const clockMs = config.clockMs ?? (() => Date.now());
  const startedAt = clockMs();
  const project = config.project ?? AUTHORIZED_LIVE_PROJECT;
  const location = config.location ?? AUTHORIZED_LIVE_LOCATION;
  const modelId = config.model ?? AUTHORIZED_LIVE_MODEL_ID;
  const modelResource = modelId.startsWith("projects/")
    ? modelId
    : `projects/${project}/locations/${location}/publishers/google/models/${modelId}`;

  let closeCode: number | null = null;
  let transportError = false;
  let closedByProvider = false;
  let providerCompletedTurns = 0;
  let turnsSent = 0;
  let audioFramesSent = 0;
  let toolCallsObserved = 0;
  let inputTranscriptionEvents = 0;
  let inputTranscriptionFinishedCount = 0;
  let inputTranscriptionCharCount = 0;
  let usageEvents = 0;
  let sumInputTokens = 0;
  let sumOutputTokens = 0;
  let sumTotalTokens = 0;
  let sumMeteredMicros = 0;
  let hasMeteredSample = false;
  let settled = false;
  let outcome: ProbeConnectionOutcome | null = null;

  const audioDigest = createHash("sha256");
  const abortController = new AbortController();
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let turnWaiter: {
    readonly targetTurns: number;
    readonly resolve: () => void;
  } | null = null;

  const finish = (finalOutcome: ProbeConnectionOutcome) => {
    if (settled) return;
    settled = true;
    outcome = finalOutcome;
    abortController.abort();
    if (turnWaiter) {
      const waiter = turnWaiter;
      turnWaiter = null;
      waiter.resolve();
    }
    resolveDone();
  };

  const wrappedTransportFactory: NativeVoiceTransportFactory = (url, headers) => {
    const inner: NativeVoiceTransportLike = config.transportFactory(url, headers);
    return {
      send(data) {
        if (typeof data === "string") {
          const rewritten = rewriteSetupForGroup(data, group);
          inner.send(rewritten);
          return;
        }
        inner.send(data);
      },
      close(code, reason) {
        inner.close(code, reason);
      },
      addEventListener(type, listener) {
        if (type === "message") {
          inner.addEventListener("message", (event) => {
            const msg = decodeWireJson(event.data);
            if (msg) {
              // Track input transcription counts ONLY; never store or return text.
              const serverContent =
                typeof msg.serverContent === "object" &&
                msg.serverContent !== null &&
                !Array.isArray(msg.serverContent)
                  ? (msg.serverContent as Record<string, unknown>)
                  : null;
              const transcription =
                (serverContent?.inputTranscription &&
                typeof serverContent.inputTranscription === "object" &&
                !Array.isArray(serverContent.inputTranscription)
                  ? (serverContent.inputTranscription as Record<string, unknown>)
                  : null) ??
                (msg.inputTranscription &&
                typeof msg.inputTranscription === "object" &&
                !Array.isArray(msg.inputTranscription)
                  ? (msg.inputTranscription as Record<string, unknown>)
                  : null);
              if (transcription) {
                inputTranscriptionEvents += 1;
                if (transcription.finished === true) {
                  inputTranscriptionFinishedCount += 1;
                }
                if (typeof transcription.text === "string") {
                  inputTranscriptionCharCount += transcription.text.length;
                }
              }

              // Track usageMetadata directly at the transport layer so tokens are
              // metered even if GeminiLiveDuplexSession has no active responseId.
              if (
                msg.usageMetadata &&
                typeof msg.usageMetadata === "object" &&
                !Array.isArray(msg.usageMetadata)
              ) {
                const sample = calculateGeminiUsageMicros(
                  msg.usageMetadata as Record<string, unknown>,
                );
                if (sample) {
                  // Sum every valid usageMetadata event to match policy.mjs
                  // conservative accounting (counting repeated context each turn).
                  usageEvents += 1;
                  hasMeteredSample = true;
                  sumInputTokens += sample.inputTokens;
                  sumOutputTokens += sample.outputTokens;
                  sumTotalTokens += sample.totalTokens;
                  sumMeteredMicros += sample.micros;
                  if (priorCostMicros + sumMeteredMicros >= budgetCapMicros) {
                    finish("budget_stop");
                    return;
                  }
                }
              }

              if (serverContent?.turnComplete === true) {
                providerCompletedTurns += 1;
                if (
                  turnWaiter &&
                  providerCompletedTurns >= turnWaiter.targetTurns
                ) {
                  const waiter = turnWaiter;
                  turnWaiter = null;
                  waiter.resolve();
                }
              }
            }
            listener(event);
          });
          return;
        }
        if (type === "close") {
          inner.addEventListener("close", (event) => {
            const code = extractCloseCode(event);
            if (closeCode === null && code !== null) {
              closeCode = code;
            }
            closedByProvider = true;
            listener(event);
            if (closeCode === 1011) {
              finish("closed_1011");
            } else {
              finish("closed_other");
            }
          });
          return;
        }
        if (type === "error") {
          inner.addEventListener("error", (event) => {
            transportError = true;
            listener(event);
            finish("transport_error");
          });
          return;
        }
        inner.addEventListener(type, listener);
      },
    };
  };

  const session = new GeminiLiveDuplexSession(wrappedTransportFactory, {
    url:
      config.url ??
      `wss://${location}-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`,
    headers: config.headers ?? {},
    ...(config.getAccessToken ? { getAccessToken: config.getAccessToken } : {}),
    model: modelResource,
    voice: config.voice ?? DEFAULT_GEMINI_VOICE,
    now: config.now ?? (() => new Date("2026-12-30T06:00:00Z")),
  });

  // Strictly local non-mutating stub response for any tool proposal:
  // never creates a booking and never calls production APIs.
  session.onEvent((event: NativeVoiceDuplexEvent) => {
    if (event.kind === "tool_proposal") {
      toolCallsObserved += 1;
      try {
        session.submitToolResult(event.callId, {
          tool: event.proposal.name,
          outcome: "needs_input",
          retryable: true,
          error_message:
            "Probe mode: no external booking API connected.",
        });
      } catch {
        // Ignore if connection is already closing.
      }
      return;
    }
    if (event.kind === "ended" && !settled) {
      if (closeCode === 1011) {
        finish("closed_1011");
      } else if (transportError) {
        finish("transport_error");
      } else if (closedByProvider) {
        finish("closed_other");
      }
    }
  });

  const deadlineTimer = setTimeout(() => {
    finish("timeout_45s");
  }, maxConnectionDurationMs);

  const waitForTurnCompletion = (targetTurns: number): Promise<void> => {
    if (settled || providerCompletedTurns >= targetTurns) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      turnWaiter = { targetTurns, resolve };
    });
  };

  const sendFixture = async (fixture: ProbeAudioFixture): Promise<void> => {
    turnsSent += 1;
    const totalFrames = Math.floor(fixture.bytes.byteLength / ULAW_FRAME_BYTES);
    for (let i = 0; i < totalFrames; i += 1) {
      if (settled || abortController.signal.aborted) return;
      const start = i * ULAW_FRAME_BYTES;
      const frame = fixture.bytes.subarray(start, start + ULAW_FRAME_BYTES);
      audioDigest.update(frame);
      audioFramesSent += 1;
      try {
        session.sendAudioFrame(frame);
      } catch {
        return;
      }
      if (
        frameIntervalMs > 0 &&
        (i + 1 < totalFrames || trailingSilenceFrames > 0)
      ) {
        await sleepMs(frameIntervalMs, abortController.signal);
      }
    }
    if (trailingSilenceFrames > 0) {
      const silenceFrame = new Uint8Array(ULAW_FRAME_BYTES).fill(0xff);
      for (let i = 0; i < trailingSilenceFrames; i += 1) {
        if (settled || abortController.signal.aborted) return;
        audioDigest.update(silenceFrame);
        audioFramesSent += 1;
        try {
          session.sendAudioFrame(silenceFrame);
        } catch {
          return;
        }
        if (frameIntervalMs > 0 && i + 1 < trailingSilenceFrames) {
          await sleepMs(frameIntervalMs, abortController.signal);
        }
      }
    }
  };

  try {
    const connectRace = Promise.race([
      session.connect(),
      donePromise.then(() => {
        throw new Error("probe_aborted_during_connect");
      }),
    ]);
    await connectRace;

    for (let idx = 0; idx < fixtures.length; idx += 1) {
      if (settled) break;
      const targetTurns = idx + 1;
      await sendFixture(fixtures[idx]!);
      if (settled) break;
      await waitForTurnCompletion(targetTurns);
      if (settled) break;
      if (targetTurns < fixtures.length && interTurnDelayMs > 0) {
        await sleepMs(interTurnDelayMs, abortController.signal);
      }
    }

    if (!settled && providerCompletedTurns >= fixtures.length) {
      finish("completed_3_turns");
    }
    await donePromise;
  } catch {
    if (!settled) {
      if (closeCode === 1011) {
        finish("closed_1011");
      } else if (transportError) {
        finish("transport_error");
      } else {
        finish("closed_other");
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
    session.terminate();
  }

  const finalOutcome: ProbeConnectionOutcome = outcome ?? "closed_other";
  const hasMeteredUsage = hasMeteredSample && sumMeteredMicros > 0;
  const costBasis = hasMeteredUsage ? "metered" : "unmetered_upper_bound";
  const costMicros = hasMeteredUsage
    ? sumMeteredMicros
    : UNMETERED_CONNECTION_UPPER_BOUND_MICROS;

  return {
    group,
    attempt,
    sequence,
    outcome: finalOutcome,
    closeCode,
    durationMs: Math.max(0, clockMs() - startedAt),
    turnsSent,
    turnsCompleted: providerCompletedTurns,
    audioFramesSent,
    audioFramesSha256: audioDigest.digest("hex"),
    toolCallsObserved,
    inputTranscriptionEvents,
    inputTranscriptionFinishedCount,
    inputTranscriptionCharCount,
    usageEvents,
    inputTokens: sumInputTokens,
    outputTokens: sumOutputTokens,
    totalTokens: sumTotalTokens,
    costBasis,
    costMicros,
    setupInputAudioTranscription: setupModeLabel(group),
  };
}

/**
 * Runs the minimal controlled A/B/C transcription probe against an injected
 * transport factory (stub in offline tests; guarded live WebSocket only after
 * explicit Supervisor approval).
 *
 * Enforces hard-coded limits: max 9 connections, max 3 runs/group, max 45s per
 * connection, and max US$0.15 (150,000 micros) cumulative upper-bound spend.
 */
export async function runControlledTranscriptionAbProbe(
  config: ControlledProbeConfig,
): Promise<ProbeRunReport> {
  const plan = validateProbePlan(config);
  const project = config.project ?? AUTHORIZED_LIVE_PROJECT;
  const location = config.location ?? AUTHORIZED_LIVE_LOCATION;
  const model = config.model ?? AUTHORIZED_LIVE_MODEL_ID;

  const connections: ProbeConnectionResult[] = [];
  let totalCostMicros = 0;
  let stoppedReason: ProbeRunReport["stoppedReason"] = "completed_all_runs";
  let sequence = 0;

  outer: for (let attempt = 1; attempt <= plan.runsPerGroup; attempt += 1) {
    for (const group of plan.groups) {
      if (connections.length >= MAX_TOTAL_CONNECTIONS) {
        stoppedReason = "connection_limit_reached";
        break outer;
      }
      if (totalCostMicros + NEXT_CONNECTION_RESERVE_MICROS > plan.budgetCapMicros) {
        stoppedReason = "budget_limit_reached";
        break outer;
      }
      sequence += 1;
      const result = await runSingleConnection({
        group,
        attempt,
        sequence,
        config,
        maxConnectionDurationMs: plan.maxConnectionDurationMs,
        frameIntervalMs: plan.frameIntervalMs,
        interTurnDelayMs: plan.interTurnDelayMs,
        trailingSilenceFrames: plan.trailingSilenceFrames,
        priorCostMicros: totalCostMicros,
        budgetCapMicros: plan.budgetCapMicros,
        fixtures: plan.fixtures,
      });
      connections.push(result);
      totalCostMicros += result.costMicros;

      if (totalCostMicros >= plan.budgetCapMicros) {
        stoppedReason = "budget_limit_reached";
        break outer;
      }
    }
  }

  const groupSummaries: ProbeGroupSummary[] = plan.groups.map((group) => {
    const groupRuns = connections.filter((c) => c.group === group);
    return {
      group,
      attemptsRun: groupRuns.length,
      completed3Turns: groupRuns.filter((c) => c.outcome === "completed_3_turns")
        .length,
      closed1011: groupRuns.filter((c) => c.outcome === "closed_1011").length,
      closedOther: groupRuns.filter((c) => c.outcome === "closed_other").length,
      transportError: groupRuns.filter((c) => c.outcome === "transport_error")
        .length,
      timedOut45s: groupRuns.filter((c) => c.outcome === "timeout_45s").length,
      totalCostMicros: groupRuns.reduce((sum, c) => sum + c.costMicros, 0),
    };
  });

  const fixtureMeta: ProbeAudioFixtureMetadata[] = plan.fixtures.map(
    ({ turnIndex, filename, byteLength, durationMs, sha256 }) => ({
      turnIndex,
      filename,
      byteLength,
      durationMs,
      sha256,
    }),
  );

  return {
    model,
    project,
    location,
    apiVersion: "v1beta1",
    groupsRequested: [...plan.groups],
    runsPerGroup: plan.runsPerGroup,
    maxTotalConnections: MAX_TOTAL_CONNECTIONS,
    maxConnectionDurationMs: plan.maxConnectionDurationMs,
    budgetCapMicros: plan.budgetCapMicros,
    fixtures: fixtureMeta,
    connectionsOpened: connections.length,
    totalCostMicros,
    totalCostUsd: totalCostMicros / 1_000_000,
    stoppedReason,
    connections,
    groupSummaries,
  };
}
