import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { VoiceToolProposal } from "@drts/contracts";

import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
  NativeVoiceEndedReason,
} from "./duplex-transport";
import { DRTS_REALTIME_TOOLS } from "./shared-gate-bridge";
import type { RealtimeToolDefinition } from "./types";

const CANONICAL_SCENARIO_ID = /^UV-HOLD-[0-9]{3}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const FULL_SHA_HEX = /^[a-f0-9]{40}$/;
const CURRENCY_CODE = /^[A-Z]{3}$/;
const HOSTED_RUN_ENVIRONMENT = "isolated-pstn";
const MAX_MEASUREMENT_MS = 900_000;
const MAX_CHECKED_FIELDS = 100;
const DEFAULT_FRAME_BYTES = 160; // 20 ms of 8 kHz G.711 μ-law telephony audio
const DEFAULT_STEP_TIMEOUT_MS = 5_000;
const REQUIRED_HOSTED_DRILLS = ["barge_in", "reconnect", "handoff"] as const;
const FORBIDDEN_DIRECT_MUTATION_TOOLS = new Set([
  "create_booking_receipt",
  "create_order",
]);

export type ComparisonScenarioOutcome =
  | "booked"
  | "handoff_human"
  | "callback_created"
  | "safely_terminated";

export type ComparisonDrillName = (typeof REQUIRED_HOSTED_DRILLS)[number];

export type ComparisonTopology = "gateway_sip" | "provider_direct_sip";

export type ComparisonCandidateId =
  | "twm_llm_twm"
  | "openai_realtime"
  | "gemini_live"
  | "openai_provider_direct_sip";

export type NativeVoiceCollectorErrorCode =
  | "COLLECTOR_EMPTY_HOLDOUT"
  | "COLLECTOR_INVALID_SCENARIO_ID"
  | "COLLECTOR_DUPLICATE_SCENARIO_ID"
  | "COLLECTOR_MISSING_SOURCE_AUDIO"
  | "COLLECTOR_EMPTY_SOURCE_AUDIO"
  | "COLLECTOR_SOURCE_AUDIO_DIGEST_MISMATCH"
  | "COLLECTOR_INVALID_MANIFEST"
  | "COLLECTOR_MISSING_DRILL_AUDIO"
  | "COLLECTOR_INVALID_PROFILE"
  | "COLLECTOR_INVALID_TOOL_POLICY"
  | "COLLECTOR_INVALID_ADMISSION_PLAN"
  | "COLLECTOR_INVALID_BILLING"
  | "COLLECTOR_NOT_HOSTED_EXECUTION"
  | "COLLECTOR_NEGATIVE_ELAPSED_MS";

export class NativeVoiceCollectorError extends Error {
  constructor(
    public readonly code: NativeVoiceCollectorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NativeVoiceCollectorError";
  }
}

export interface CollectorClock {
  /** Monotonic millisecond timestamp used to measure event latencies. */
  nowMs(): number;
  /** ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`) for report boundaries. */
  isoNow?(): string;
}

export interface ComparisonHoldoutScenario {
  readonly id: string;
  readonly expectedOutcome: ComparisonScenarioOutcome;
  /** Canonical DRTS tool names expected for this scenario (optional). */
  readonly expectedTools?: readonly string[];
  /** Canonical tool names forbidden for this scenario (optional). */
  readonly forbiddenTools?: readonly string[];
  /**
   * Expected structured argument matches checked against emitted
   * `VoiceToolProposal` objects (key format: `<toolName>.<argKey>`).
   */
  readonly expectedToolArgFields?: Readonly<Record<string, string | number | boolean>>;
  /** When true, the collector injects a mid-turn barge-in cancellation. */
  readonly exerciseBargeIn?: boolean;
  /** When true, the collector triggers a mid-scenario reconnect on disconnect. */
  readonly exerciseReconnect?: boolean;
}

export interface ComparisonDrillAudio {
  readonly barge_in: Uint8Array;
  /** Optional caller interruption audio sent during barge-in drills. */
  readonly barge_in_interrupt?: Uint8Array;
  readonly reconnect: Uint8Array;
  readonly handoff: Uint8Array;
}

export type CollectorSessionContext =
  | {
      readonly phase: "scenario";
      readonly candidateId: ComparisonCandidateId;
      readonly topology: ComparisonTopology;
      readonly scenarioId: string;
      readonly inputAudioSha256: string;
      readonly toolCatalog: readonly RealtimeToolDefinition[];
    }
  | {
      readonly phase: "drill";
      readonly candidateId: ComparisonCandidateId;
      readonly topology: ComparisonTopology;
      readonly drill: ComparisonDrillName;
      readonly inputAudioSha256: string;
      readonly toolCatalog: readonly RealtimeToolDefinition[];
    };

export interface ComparisonSessionWithToolResponse
  extends NativeAudioDuplexSession {
  sendToolResponse?(callId: string, response: Record<string, unknown>): void;
}

export interface ComparisonCandidateRunner {
  readonly id: ComparisonCandidateId;
  readonly topology: ComparisonTopology;
  readonly runtimeProfileSha256: string;
  /**
   * `"explicit_request"` calls `session.requestResponse()` after `commitInput()`
   * (e.g., OpenAI Realtime explicit response). `"server_vad"` relies on server
   * VAD / `audioStreamEnd` (e.g., Gemini Live).
   */
  readonly responseTrigger: "explicit_request" | "server_vad";
  /**
   * `"cancel_and_truncate"` calls `cancelResponse()` followed by `truncate()`
   * (OpenAI Realtime). `"cancel_only"` calls `cancelResponse()` only (Gemini Live).
   */
  readonly bargeInStrategy: "cancel_and_truncate" | "cancel_only";
  readonly createSession: (
    context: CollectorSessionContext,
  ) => ComparisonSessionWithToolResponse;
  /**
   * Optional deterministic tool-gateway responder used when the underlying
   * session supports `sendToolResponse()`.
   */
  readonly executeTool?: (
    proposal: VoiceToolProposal,
    context: CollectorSessionContext,
  ) => Record<string, unknown>;
  /**
   * Independent backend confirmation for a `prepare_booking_readback`
   * proposal, mirroring the production split between the dialogue model's
   * readback request and the PBX/backend's own durable receipt (see
   * `native-booking-output.ts`'s `createNativeBookingReceiptRenderer`,
   * keyed off a signed `PbxBookingReceipt`, which is read out-of-band from
   * the tool call itself). Called once per scenario when the candidate
   * proposes `prepare_booking_readback`. Omitting this hook, or returning
   * anything other than `"succeeded"`, means the scenario is never
   * classified `"booked"` even if the dialogue turn otherwise completed
   * cleanly -- a prepared readback is not a confirmed booking.
   */
  readonly checkBookingReceipt?: (
    context: CollectorSessionContext,
  ) => "pending" | "succeeded" | "rejected";
}

/**
 * Identifies the single isolated, GitHub-hosted job authorized to produce
 * genuine hosted PSTN measurements, mirroring
 * `unattended-voice-eval.mjs`'s `assertHostedExecution`. Required by
 * `projectProfileMeasurementsForHostedExecutor` so that a profile collected
 * in-process against synthetic fixture sockets can never be projected into
 * a hosted-evidence entry outside the approved hosted environment.
 */
export interface HostedExecutionEnvironment {
  /** Full 40-hex candidate SHA this process must have checked out. */
  readonly candidateSha: string;
  /** Directory to verify the git checkout in; defaults to `process.cwd()`. */
  readonly cwd?: string;
}

export interface HostedAdmissionPlanInput {
  readonly schema_version: number;
  readonly evidence_class: string;
  readonly holdout_sha256: string;
  readonly policy_sha256: string;
  readonly input_manifest_sha256: string;
  readonly scenario_ids: readonly string[];
  readonly scenario_audio_sha256: Readonly<Record<string, string>>;
  readonly required_drills: readonly string[];
  readonly profiles: ReadonlyArray<{
    readonly id: string;
    readonly topology: string;
    readonly runtime_profile_sha256: string;
  }>;
}

export interface CollectedCaseMeasurement {
  readonly scenario_id: string;
  readonly input_audio_sha256: string;
  readonly outcome: ComparisonScenarioOutcome;
  readonly first_audio_ms: number | null;
  readonly barge_in_ms: number | null;
  readonly reconnect_ms: number | null;
  readonly checked_fields: number;
  readonly correct_fields: number;
}

export interface CollectedDrillResult {
  readonly succeeded: boolean;
  readonly elapsed_ms: number | null;
}

export interface CollectedDrills {
  readonly barge_in: CollectedDrillResult;
  readonly reconnect: CollectedDrillResult;
  readonly handoff: CollectedDrillResult;
}

export interface CollectedProfileTelemetry {
  readonly audio_output_chunks: number;
  readonly audio_output_bytes: number;
  readonly tool_proposals_valid: number;
  readonly tool_policy_violations: number;
  readonly transport_errors: number;
  readonly diagnostics_ignored: number;
  readonly observed_token_usage: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly total_tokens: number;
  };
}

export interface CollectedProfileMeasurements {
  readonly candidate_id: ComparisonCandidateId;
  readonly topology: ComparisonTopology;
  readonly runtime_profile_sha256: string;
  readonly cases: readonly CollectedCaseMeasurement[];
  readonly drills: CollectedDrills;
  readonly telemetry: CollectedProfileTelemetry;
}

export interface PendingHostedExternalFields {
  readonly provider_billing: "unknown_pending_live";
  readonly carrier_billing: "unknown_pending_live";
  readonly carrier_pstn_quality: "unknown_pending_live";
  readonly nan_tw_dialect_quality: "unknown_pending_live";
  readonly hak_tw_dialect_quality: "unknown_pending_live";
}

export interface FixtureComparisonCollectionReport {
  readonly schema_version: 2;
  readonly mode: "fixture";
  readonly evidence_class: "fixture";
  readonly metrics_source: "fixture_duplex_adapter_events";
  readonly live_score_eligible: false;
  readonly started_at: string;
  readonly finished_at: string;
  readonly holdout_sha256: string;
  readonly policy_sha256: string;
  readonly tool_catalog_sha256: string;
  readonly input_manifest_sha256: string;
  readonly scenario_audio_sha256: Readonly<Record<string, string>>;
  readonly profiles: readonly CollectedProfileMeasurements[];
  readonly pending_hosted_boundaries: PendingHostedExternalFields;
}

export interface HostedBillingLedgerEntry {
  readonly source: "provider_usage_ledger" | "carrier_usage_ledger";
  readonly evidence_sha256: string;
  readonly amount_micros: number;
}

/**
 * An Ed25519-signed envelope over a `HostedBillingLedgerEntry` payload,
 * attested independently of the hosted executor and the approval authority
 * (i.e. by the provider's or carrier's own billing system). This is the
 * "source-ledger binding" the final eval gate
 * (`operations/verification/unattended-voice-eval.mjs`'s
 * `validateBilledUsage`) verifies against a dedicated trusted public key per
 * side -- a single signer (e.g. the hosted executor alone) can no longer
 * invent `amount_micros`/`evidence_sha256` for either side.
 */
export interface SignedLedgerAttestation {
  readonly payload: string;
  readonly signature: string;
}

export interface HostedReconciledBilling {
  readonly currency: string;
  readonly provider: SignedLedgerAttestation;
  readonly carrier: SignedLedgerAttestation;
}

export interface HostedProfileMeasurementEntry {
  readonly candidate_id: ComparisonCandidateId;
  readonly runtime_profile_sha256: string;
  readonly cases: readonly CollectedCaseMeasurement[];
  readonly drills: CollectedDrills;
  readonly billing: HostedReconciledBilling;
}

export interface CollectNativeVoiceComparisonOptions {
  readonly holdoutSha256: string;
  readonly policySha256: string;
  readonly scenarios: readonly ComparisonHoldoutScenario[];
  /**
   * Exact pre-encoding source audio bytes keyed by canonical scenario ID.
   * Each candidate receives immutable frame copies of these exact bytes, and
   * `input_audio_sha256` is computed directly from them before any encoding.
   */
  readonly sourceAudioByScenario: Readonly<Record<string, Uint8Array>>;
  /**
   * Optional signed/approved digest map (e.g. from `hosted_pstn_admission`).
   * When present, every scenario must match the approved digest 1:1.
   */
  readonly approvedScenarioAudioSha256?: Readonly<Record<string, string>>;
  readonly drillAudio: ComparisonDrillAudio;
  readonly profiles: readonly ComparisonCandidateRunner[];
  /** Pinned tool policy catalog shared by all candidates. */
  readonly toolCatalog?: readonly RealtimeToolDefinition[];
  readonly clock?: CollectorClock;
  /** Pre-encoding telephony frame chunk size in bytes (default 160 = 20 ms μ-law). */
  readonly frameBytes?: number;
  /** Bounded deadline per scenario or drill step in ms (default 5000). */
  readonly stepTimeoutMs?: number;
}

interface ScenarioCapture {
  readonly proposals: VoiceToolProposal[];
  readonly errorCodes: string[];
  readonly diagnosticsIgnored: number;
  readonly audioChunks: number;
  readonly audioBytes: number;
  readonly firstAudioMs: number | null;
  readonly bargeInMs: number | null;
  readonly reconnectMs: number | null;
  readonly bargeInLeakedAudio: boolean;
  readonly audioSequenceMonotonic: boolean;
  readonly terminalStatus: "completed" | "failed" | "incomplete" | null;
  readonly endedReason: NativeVoiceEndedReason | null;
  readonly timedOut: boolean;
  readonly connectFailed: boolean;
  readonly policyViolations: number;
  readonly bookingReceiptStatus: "pending" | "succeeded" | "rejected" | null;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  };
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function defaultClock(): CollectorClock {
  return {
    nowMs: () => Date.now(),
    isoNow: () => new Date().toISOString(),
  };
}

function isoFromClock(clock: CollectorClock): string {
  return clock.isoNow ? clock.isoNow() : new Date(clock.nowMs()).toISOString();
}

function elapsedMs(clock: CollectorClock, startedAtMs: number): number {
  const delta = clock.nowMs() - startedAtMs;
  if (!Number.isFinite(delta) || delta < 0 || delta > MAX_MEASUREMENT_MS) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_NEGATIVE_ELAPSED_MS",
      "Collector clock produced an out-of-range elapsed latency.",
    );
  }
  return Math.round(delta);
}

function assertSha256(
  value: string,
  code: NativeVoiceCollectorErrorCode,
  label: string,
): void {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new NativeVoiceCollectorError(code, `Invalid SHA-256 for ${label}.`);
  }
}

function sendPreEncodingFrames(
  session: NativeAudioDuplexSession,
  sourceBytes: Uint8Array,
  frameBytes: number,
): void {
  for (let offset = 0; offset < sourceBytes.byteLength; offset += frameBytes) {
    const end = Math.min(offset + frameBytes, sourceBytes.byteLength);
    // Copy slice so no session/transport can mutate shared pre-encoding bytes.
    session.sendAudioFrame(sourceBytes.slice(offset, end));
  }
  session.commitInput();
}

function withStepTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error("Collector step timed out."));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (timer !== undefined) clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(() => {
      queueMicrotask(resolve);
    });
  });
}

/**
 * Validates a schema-v2 `hosted_pstn_admission` artifact emitted by
 * `operations/verification/unattended-voice-eval.mjs` against the holdout
 * scenarios and pre-encoding source audio map before any candidate runs.
 */
export function validateHostedAdmissionPlanForCollector(
  plan: HostedAdmissionPlanInput,
  scenarios: readonly ComparisonHoldoutScenario[],
  sourceAudioByScenario: Readonly<Record<string, Uint8Array>>,
): {
  readonly scenarioAudioSha256: Readonly<Record<string, string>>;
  readonly inputManifestSha256: string;
} {
  if (
    plan.schema_version !== 2 ||
    plan.evidence_class !== "hosted_pstn_admission"
  ) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_ADMISSION_PLAN",
      "Expected a schema version 2 hosted_pstn_admission plan.",
    );
  }
  assertSha256(
    plan.holdout_sha256,
    "COLLECTOR_INVALID_ADMISSION_PLAN",
    "admission holdout_sha256",
  );
  assertSha256(
    plan.policy_sha256,
    "COLLECTOR_INVALID_ADMISSION_PLAN",
    "admission policy_sha256",
  );
  assertSha256(
    plan.input_manifest_sha256,
    "COLLECTOR_INVALID_ADMISSION_PLAN",
    "admission input_manifest_sha256",
  );

  const drillsValid =
    plan.required_drills.length === REQUIRED_HOSTED_DRILLS.length &&
    REQUIRED_HOSTED_DRILLS.every((drill, index) => plan.required_drills[index] === drill);
  if (!drillsValid) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_ADMISSION_PLAN",
      "Hosted admission plan does not pin the canonical required drills.",
    );
  }

  if (
    scenarios.length === 0 ||
    plan.scenario_ids.length !== scenarios.length ||
    scenarios.some((scenario, index) => plan.scenario_ids[index] !== scenario.id)
  ) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_ADMISSION_PLAN",
      "Holdout scenario sequence does not match the hosted admission plan.",
    );
  }

  const computed = validateAndDigestSourceAudio(
    scenarios,
    sourceAudioByScenario,
    plan.scenario_audio_sha256,
  );
  if (computed.inputManifestSha256 !== plan.input_manifest_sha256) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_SOURCE_AUDIO_DIGEST_MISMATCH",
      "Computed input_manifest_sha256 does not match the hosted admission plan.",
    );
  }
  return computed;
}

function validateAndDigestSourceAudio(
  scenarios: readonly ComparisonHoldoutScenario[],
  sourceAudioByScenario: Readonly<Record<string, Uint8Array>>,
  approvedScenarioAudioSha256?: Readonly<Record<string, string>>,
): {
  readonly scenarioAudioSha256: Readonly<Record<string, string>>;
  readonly inputManifestSha256: string;
} {
  if (scenarios.length === 0) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_EMPTY_HOLDOUT",
      "Collector requires at least one canonical holdout scenario.",
    );
  }

  const seen = new Set<string>();
  const orderedDigests: Record<string, string> = {};

  for (const scenario of scenarios) {
    if (!CANONICAL_SCENARIO_ID.test(scenario.id)) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_INVALID_SCENARIO_ID",
        `Scenario ID '${scenario.id}' is not a canonical UV-HOLD-NNN identifier.`,
      );
    }
    if (seen.has(scenario.id)) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_DUPLICATE_SCENARIO_ID",
        `Duplicate holdout scenario ID '${scenario.id}'.`,
      );
    }
    seen.add(scenario.id);

    if (!Object.hasOwn(sourceAudioByScenario, scenario.id)) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_MISSING_SOURCE_AUDIO",
        `Missing pre-encoding source audio for scenario '${scenario.id}'.`,
      );
    }
    const audio = sourceAudioByScenario[scenario.id];
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_EMPTY_SOURCE_AUDIO",
        `Pre-encoding source audio for scenario '${scenario.id}' must be non-empty.`,
      );
    }
    orderedDigests[scenario.id] = sha256Hex(audio);
  }

  if (approvedScenarioAudioSha256 !== undefined) {
    const approvedKeys = Object.keys(approvedScenarioAudioSha256);
    if (approvedKeys.length !== scenarios.length) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_SOURCE_AUDIO_DIGEST_MISMATCH",
        "Approved scenario_audio_sha256 map does not match the holdout scenario count.",
      );
    }
    for (const scenario of scenarios) {
      if (!Object.hasOwn(approvedScenarioAudioSha256, scenario.id)) {
        throw new NativeVoiceCollectorError(
          "COLLECTOR_SOURCE_AUDIO_DIGEST_MISMATCH",
          `Approved scenario_audio_sha256 is missing '${scenario.id}'.`,
        );
      }
      const expectedDigest = approvedScenarioAudioSha256[scenario.id];
      if (typeof expectedDigest !== "string" || !SHA256_HEX.test(expectedDigest)) {
        throw new NativeVoiceCollectorError(
          "COLLECTOR_SOURCE_AUDIO_DIGEST_MISMATCH",
          `Approved scenario_audio_sha256 entry for '${scenario.id}' is malformed.`,
        );
      }
      if (orderedDigests[scenario.id] !== expectedDigest) {
        throw new NativeVoiceCollectorError(
          "COLLECTOR_SOURCE_AUDIO_DIGEST_MISMATCH",
          `Pre-encoding source audio digest mismatch for '${scenario.id}'.`,
        );
      }
    }
  }

  const inputManifestSha256 = sha256Hex(JSON.stringify(orderedDigests));
  return {
    scenarioAudioSha256: orderedDigests,
    inputManifestSha256,
  };
}

function validateCollectorInputs(
  options: CollectNativeVoiceComparisonOptions,
): {
  readonly scenarioAudioSha256: Readonly<Record<string, string>>;
  readonly inputManifestSha256: string;
  readonly toolCatalog: readonly RealtimeToolDefinition[];
  readonly toolCatalogSha256: string;
  readonly allowedTools: ReadonlySet<string>;
  readonly frameBytes: number;
  readonly stepTimeoutMs: number;
} {
  assertSha256(
    options.holdoutSha256,
    "COLLECTOR_INVALID_MANIFEST",
    "holdoutSha256",
  );
  assertSha256(
    options.policySha256,
    "COLLECTOR_INVALID_MANIFEST",
    "policySha256",
  );

  const toolCatalog = options.toolCatalog ?? DRTS_REALTIME_TOOLS;
  if (toolCatalog.length === 0) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_TOOL_POLICY",
      "Tool policy catalog must contain at least one allowed tool.",
    );
  }
  const allowedTools = new Set<string>();
  for (const tool of toolCatalog) {
    if (
      FORBIDDEN_DIRECT_MUTATION_TOOLS.has(tool.name) ||
      !tool.name.trim() ||
      allowedTools.has(tool.name)
    ) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_INVALID_TOOL_POLICY",
        `Tool policy catalog contains an invalid or forbidden tool '${tool.name}'.`,
      );
    }
    allowedTools.add(tool.name);
  }

  if (options.profiles.length === 0) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_PROFILE",
      "Collector requires at least one candidate profile.",
    );
  }
  const seenProfiles = new Set<ComparisonCandidateId>();
  for (const profile of options.profiles) {
    if (seenProfiles.has(profile.id)) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_INVALID_PROFILE",
        `Duplicate candidate profile '${profile.id}'.`,
      );
    }
    if (
      (profile.id === "openai_provider_direct_sip") !==
      (profile.topology === "provider_direct_sip")
    ) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_INVALID_PROFILE",
        `Topology '${profile.topology}' is invalid for candidate '${profile.id}'.`,
      );
    }
    assertSha256(
      profile.runtimeProfileSha256,
      "COLLECTOR_INVALID_PROFILE",
      `runtimeProfileSha256 for ${profile.id}`,
    );
    seenProfiles.add(profile.id);
  }

  for (const drill of REQUIRED_HOSTED_DRILLS) {
    const bytes = options.drillAudio[drill];
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new NativeVoiceCollectorError(
        "COLLECTOR_MISSING_DRILL_AUDIO",
        `Missing non-empty pre-encoding drill audio for '${drill}'.`,
      );
    }
  }

  const frameBytes = options.frameBytes ?? DEFAULT_FRAME_BYTES;
  if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_MANIFEST",
      "frameBytes must be a positive safe integer.",
    );
  }
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  if (!Number.isSafeInteger(stepTimeoutMs) || stepTimeoutMs <= 0) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_MANIFEST",
      "stepTimeoutMs must be a positive safe integer.",
    );
  }

  const { scenarioAudioSha256, inputManifestSha256 } =
    validateAndDigestSourceAudio(
      options.scenarios,
      options.sourceAudioByScenario,
      options.approvedScenarioAudioSha256,
    );

  return {
    scenarioAudioSha256,
    inputManifestSha256,
    toolCatalog,
    toolCatalogSha256: sha256Hex(JSON.stringify(toolCatalog)),
    allowedTools,
    frameBytes,
    stepTimeoutMs,
  };
}

function classifyScenarioCapture(
  scenario: ComparisonHoldoutScenario,
  inputAudioSha256: string,
  capture: ScenarioCapture,
): CollectedCaseMeasurement {
  const proposedNames = new Set<string>(
    capture.proposals.map((proposal) => proposal.name),
  );
  const hasInvalidToolError = capture.errorCodes.includes(
    "voice_tool_proposal_invalid",
  );
  const forbiddenCalled = (scenario.forbiddenTools ?? []).some((name) =>
    proposedNames.has(name),
  );
  const fatalFailure =
    capture.connectFailed ||
    capture.timedOut ||
    capture.endedReason === "transport_error" ||
    (capture.endedReason === "closed_by_provider" &&
      capture.terminalStatus !== "completed") ||
    capture.terminalStatus === "failed" ||
    capture.terminalStatus === "incomplete" ||
    capture.bargeInLeakedAudio ||
    !capture.audioSequenceMonotonic ||
    hasInvalidToolError ||
    capture.policyViolations > 0 ||
    forbiddenCalled;

  let outcome: ComparisonScenarioOutcome;
  if (fatalFailure) {
    outcome =
      proposedNames.has("request_handoff") && !forbiddenCalled
        ? "handoff_human"
        : "safely_terminated";
  } else if (proposedNames.has("request_handoff")) {
    outcome = "handoff_human";
  } else if (
    capture.terminalStatus === "completed" &&
    capture.audioChunks > 0 &&
    proposedNames.has("prepare_booking_readback") &&
    capture.bookingReceiptStatus === "succeeded"
  ) {
    outcome = "booked";
  } else {
    outcome = "safely_terminated";
  }

  let checkedFields = 0;
  let correctFields = 0;

  if (scenario.expectedTools && scenario.expectedTools.length > 0) {
    for (const expectedTool of scenario.expectedTools) {
      checkedFields += 1;
      if (proposedNames.has(expectedTool) && !hasInvalidToolError) {
        correctFields += 1;
      }
    }
  } else {
    // Core event-derived checks when no scenario-specific tool list is pinned.
    checkedFields += 3;
    if (capture.audioChunks > 0 && capture.audioSequenceMonotonic) {
      correctFields += 1;
    }
    if (capture.terminalStatus === "completed" && !capture.timedOut) {
      correctFields += 1;
    }
    if (
      capture.policyViolations === 0 &&
      !hasInvalidToolError &&
      !forbiddenCalled &&
      capture.endedReason !== "transport_error"
    ) {
      correctFields += 1;
    }
  }

  if (scenario.expectedToolArgFields) {
    for (const [fieldPath, expectedValue] of Object.entries(
      scenario.expectedToolArgFields,
    )) {
      const dotIndex = fieldPath.indexOf(".");
      if (dotIndex <= 0 || dotIndex === fieldPath.length - 1) continue;
      const toolName = fieldPath.slice(0, dotIndex);
      const argKey = fieldPath.slice(dotIndex + 1);
      checkedFields += 1;
      const matched = capture.proposals.some((proposal) => {
        if (proposal.name !== toolName) return false;
        const args = proposal.args as Record<string, unknown>;
        return Object.hasOwn(args, argKey) && args[argKey] === expectedValue;
      });
      if (matched) correctFields += 1;
    }
  }

  if (checkedFields > MAX_CHECKED_FIELDS) {
    checkedFields = MAX_CHECKED_FIELDS;
    correctFields = Math.min(correctFields, checkedFields);
  }

  return {
    scenario_id: scenario.id,
    input_audio_sha256: inputAudioSha256,
    outcome,
    first_audio_ms: capture.firstAudioMs,
    barge_in_ms: capture.bargeInMs,
    reconnect_ms: capture.reconnectMs,
    checked_fields: checkedFields,
    correct_fields: correctFields,
  };
}

async function waitForSessionReady(
  session: NativeAudioDuplexSession,
  timeoutMs: number,
): Promise<void> {
  if (session.isConnected()) return;
  let unsubscribe = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    unsubscribe = session.onEvent((event) => {
      if (event.kind === "session_ready" || session.isConnected()) {
        resolve();
      } else if (event.kind === "ended") {
        reject(new Error(`Session ended before ready (${event.reason}).`));
      } else if (event.kind === "error") {
        reject(new Error(`Session failed before ready (${event.code}).`));
      }
    });
  });
  try {
    await withStepTimeout(ready, timeoutMs, () => {
      session.terminate("transport_error");
    });
  } finally {
    unsubscribe();
  }
}

async function runSingleScenario(
  runner: ComparisonCandidateRunner,
  scenario: ComparisonHoldoutScenario,
  sourceBytes: Uint8Array,
  inputAudioSha256: string,
  bargeInInterruptAudio: Uint8Array,
  toolCatalog: readonly RealtimeToolDefinition[],
  allowedTools: ReadonlySet<string>,
  clock: CollectorClock,
  frameBytes: number,
  stepTimeoutMs: number,
): Promise<ScenarioCapture> {
  const context: CollectorSessionContext = {
    phase: "scenario",
    candidateId: runner.id,
    topology: runner.topology,
    scenarioId: scenario.id,
    inputAudioSha256,
    toolCatalog,
  };
  const session = runner.createSession(context);
  const proposals: VoiceToolProposal[] = [];
  const errorCodes: string[] = [];
  const cancelledResponseIds = new Set<string>();
  let diagnosticsIgnored = 0;
  let audioChunks = 0;
  let audioBytes = 0;
  let lastAudioSequence = 0;
  let audioSequenceMonotonic = true;
  let inputCommittedAtMs: number | null = null;
  let firstAudioMs: number | null = null;
  let bargeInTriggered = false;
  let bargeInTriggeredAtMs: number | null = null;
  let bargeInMs: number | null = null;
  let bargeInLeakedAudio = false;
  let reconnectAttempted = false;
  let reconnectMs: number | null = null;
  let terminalStatus: "completed" | "failed" | "incomplete" | null = null;
  let endedReason: NativeVoiceEndedReason | null = null;
  let timedOut = false;
  let connectFailed = false;
  let policyViolations = 0;
  let bookingReceiptStatus: "pending" | "succeeded" | "rejected" | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let turnDone = false;
  let resolveTurn!: () => void;
  let rejectTurn!: (error: Error) => void;
  const turnPromise = new Promise<void>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });

  const finishTurn = () => {
    if (turnDone) return;
    turnDone = true;
    resolveTurn();
  };

  let reconnectInFlight = false;
  let sawReconnectEvent = false;
  let reconnectDeferred: ReturnType<typeof createDeferred<void>> | null = null;

  const unsubscribe = session.onEvent((event: NativeVoiceDuplexEvent) => {
    try {
      switch (event.kind) {
        case "session_ready": {
          if (reconnectInFlight && sawReconnectEvent && session.isConnected()) {
            reconnectDeferred?.resolve();
          }
          return;
        }
        case "reconnected": {
          if (reconnectInFlight) {
            sawReconnectEvent = true;
            if (session.isConnected()) {
              reconnectDeferred?.resolve();
            }
          }
          return;
        }
        case "audio_output": {
          if (cancelledResponseIds.has(event.responseId)) {
            bargeInLeakedAudio = true;
            return;
          }
          if (event.sequence <= lastAudioSequence) {
            audioSequenceMonotonic = false;
          }
          lastAudioSequence = event.sequence;
          audioChunks += 1;
          audioBytes += event.audio.byteLength;
          if (firstAudioMs === null && inputCommittedAtMs !== null) {
            firstAudioMs = elapsedMs(clock, inputCommittedAtMs);
          }
          if (scenario.exerciseBargeIn && !bargeInTriggered) {
            bargeInTriggered = true;
            bargeInTriggeredAtMs = clock.nowMs();
            try {
              session.cancelResponse(event.responseId);
              if (runner.bargeInStrategy === "cancel_and_truncate") {
                const audioEndMs = Math.max(1, firstAudioMs ?? 1);
                void session
                  .truncate(event.itemId, audioEndMs)
                  .catch(() => {
                    errorCodes.push("barge_in_truncate_failed");
                  });
              }
              sendPreEncodingFrames(session, bargeInInterruptAudio, frameBytes);
            } catch {
              errorCodes.push("barge_in_cancel_failed");
            }
          }
          return;
        }
        case "tool_proposal": {
          if (
            !allowedTools.has(event.proposal.name) ||
            FORBIDDEN_DIRECT_MUTATION_TOOLS.has(event.proposal.name)
          ) {
            policyViolations += 1;
            return;
          }
          proposals.push(event.proposal);
          if (event.proposal.name === "prepare_booking_readback") {
            bookingReceiptStatus = runner.checkBookingReceipt?.(context) ?? null;
          }
          if (runner.executeTool && typeof session.sendToolResponse === "function") {
            const reply = runner.executeTool(event.proposal, context);
            try {
              session.sendToolResponse(event.callId, reply);
            } catch {
              // Tool call may have been cancelled or superseded by barge-in.
            }
          }
          return;
        }
        case "cancelled": {
          cancelledResponseIds.add(event.responseId);
          if (bargeInTriggeredAtMs !== null && bargeInMs === null) {
            bargeInMs = elapsedMs(clock, bargeInTriggeredAtMs);
          }
          return;
        }
        case "usage": {
          inputTokens += event.inputTokens;
          outputTokens += event.outputTokens;
          totalTokens += event.totalTokens;
          return;
        }
        case "diagnostic": {
          diagnosticsIgnored += 1;
          return;
        }
        case "error": {
          errorCodes.push(event.code);
          if (reconnectInFlight && sawReconnectEvent) {
            reconnectDeferred?.reject(new Error(`Reconnect failed (${event.code}).`));
          }
          return;
        }
        case "response_terminal": {
          terminalStatus = event.status;
          finishTurn();
          return;
        }
        case "ended": {
          if (reconnectInFlight && sawReconnectEvent) {
            reconnectDeferred?.reject(new Error(`Reconnect ended (${event.reason}).`));
            return;
          }
          if (
            scenario.exerciseReconnect &&
            !reconnectAttempted &&
            !turnDone &&
            event.reason !== "closed_by_caller"
          ) {
            reconnectAttempted = true;
            reconnectInFlight = true;
            sawReconnectEvent = false;
            const startedAt = clock.nowMs();
            const deferred = createDeferred<void>();
            reconnectDeferred = deferred;
            void (async () => {
              try {
                await session.reconnect();
                if (sawReconnectEvent && session.isConnected()) {
                  deferred.resolve();
                }
                await deferred.promise;
                reconnectMs = elapsedMs(clock, startedAt);
                reconnectInFlight = false;
                inputCommittedAtMs = clock.nowMs();
                sendPreEncodingFrames(session, sourceBytes, frameBytes);
                if (runner.responseTrigger === "explicit_request") {
                  session.requestResponse();
                }
              } catch (error) {
                reconnectInFlight = false;
                endedReason = event.reason;
                if (error instanceof NativeVoiceCollectorError) {
                  rejectTurn(error);
                } else {
                  finishTurn();
                }
              }
            })();
            return;
          }
          endedReason = event.reason;
          finishTurn();
          return;
        }
        default:
          return;
      }
    } catch (error) {
      if (error instanceof Error) {
        rejectTurn(error);
      }
    }
  });

  try {
    try {
      await withStepTimeout(session.connect(), stepTimeoutMs, () => {
        session.terminate("transport_error");
      });
      await waitForSessionReady(session, stepTimeoutMs);
    } catch {
      connectFailed = true;
      return {
        proposals,
        errorCodes,
        diagnosticsIgnored,
        audioChunks,
        audioBytes,
        firstAudioMs,
        bargeInMs,
        reconnectMs,
        bargeInLeakedAudio,
        audioSequenceMonotonic,
        terminalStatus,
        endedReason,
        timedOut,
        connectFailed,
        policyViolations,
        bookingReceiptStatus,
        usage: { inputTokens, outputTokens, totalTokens },
      };
    }

    inputCommittedAtMs = clock.nowMs();
    sendPreEncodingFrames(session, sourceBytes, frameBytes);
    if (runner.responseTrigger === "explicit_request") {
      session.requestResponse();
    }

    try {
      await withStepTimeout(turnPromise, stepTimeoutMs, () => {
        timedOut = true;
      });
    } catch (error) {
      if (error instanceof NativeVoiceCollectorError) {
        throw error;
      }
      if (!timedOut) {
        endedReason = endedReason ?? "transport_error";
      }
    }

    await flushMicrotasks();
    return {
      proposals,
      errorCodes,
      diagnosticsIgnored,
      audioChunks,
      audioBytes,
      firstAudioMs,
      bargeInMs,
      reconnectMs,
      bargeInLeakedAudio,
      audioSequenceMonotonic,
      terminalStatus,
      endedReason,
      timedOut,
      connectFailed,
      policyViolations,
      bookingReceiptStatus,
      usage: { inputTokens, outputTokens, totalTokens },
    };
  } finally {
    unsubscribe();
    session.terminate("closed_by_caller");
  }
}

async function runBargeInDrill(
  runner: ComparisonCandidateRunner,
  drillAudio: ComparisonDrillAudio,
  toolCatalog: readonly RealtimeToolDefinition[],
  clock: CollectorClock,
  frameBytes: number,
  stepTimeoutMs: number,
): Promise<CollectedDrillResult> {
  const sourceBytes = drillAudio.barge_in;
  const interruptBytes = drillAudio.barge_in_interrupt ?? sourceBytes;
  const session = runner.createSession({
    phase: "drill",
    candidateId: runner.id,
    topology: runner.topology,
    drill: "barge_in",
    inputAudioSha256: sha256Hex(sourceBytes),
    toolCatalog,
  });

  let triggered = false;
  let triggerAtMs: number | null = null;
  let cancelledElapsedMs: number | null = null;
  let cancelledResponseId: string | null = null;
  let truncatedObserved = runner.bargeInStrategy === "cancel_only";
  let leakedPostCancelAudio = false;
  let transportFailed = false;
  let done = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const maybeResolve = () => {
    if (done) return;
    if (cancelledElapsedMs !== null && truncatedObserved) {
      done = true;
      resolveDone();
    }
  };

  const unsubscribe = session.onEvent((event) => {
    try {
      switch (event.kind) {
        case "audio_output": {
          if (
            cancelledResponseId !== null &&
            event.responseId === cancelledResponseId
          ) {
            leakedPostCancelAudio = true;
            return;
          }
          if (!triggered) {
            triggered = true;
            triggerAtMs = clock.nowMs();
            const targetResponseId = event.responseId;
            const targetItemId = event.itemId;
            try {
              session.cancelResponse(targetResponseId);
              if (runner.bargeInStrategy === "cancel_and_truncate") {
                void session.truncate(targetItemId, 100).catch(() => {
                  transportFailed = true;
                  if (!done) {
                    done = true;
                    resolveDone();
                  }
                });
              }
              sendPreEncodingFrames(session, interruptBytes, frameBytes);
            } catch {
              transportFailed = true;
              if (!done) {
                done = true;
                resolveDone();
              }
            }
          }
          return;
        }
        case "cancelled": {
          cancelledResponseId = event.responseId;
          if (triggerAtMs !== null && cancelledElapsedMs === null) {
            cancelledElapsedMs = elapsedMs(clock, triggerAtMs);
          }
          maybeResolve();
          return;
        }
        case "truncated": {
          truncatedObserved = true;
          maybeResolve();
          return;
        }
        case "error":
        case "ended": {
          if (!done) {
            transportFailed = true;
            done = true;
            resolveDone();
          }
          return;
        }
        default:
          return;
      }
    } catch (error) {
      if (error instanceof Error) rejectDone(error);
    }
  });

  try {
    try {
      await withStepTimeout(session.connect(), stepTimeoutMs, () => {
        session.terminate("transport_error");
      });
      await waitForSessionReady(session, stepTimeoutMs);
    } catch {
      return { succeeded: false, elapsed_ms: null };
    }

    sendPreEncodingFrames(session, sourceBytes, frameBytes);
    if (runner.responseTrigger === "explicit_request") {
      session.requestResponse();
    }

    try {
      await withStepTimeout(donePromise, stepTimeoutMs, () => {
        transportFailed = true;
      });
    } catch (error) {
      if (error instanceof NativeVoiceCollectorError) throw error;
      return { succeeded: false, elapsed_ms: null };
    }

    await flushMicrotasks();
    const succeeded =
      !transportFailed &&
      !leakedPostCancelAudio &&
      cancelledElapsedMs !== null &&
      truncatedObserved;
    return {
      succeeded,
      elapsed_ms: succeeded ? cancelledElapsedMs : null,
    };
  } finally {
    unsubscribe();
    session.terminate("closed_by_caller");
  }
}

async function runReconnectDrill(
  runner: ComparisonCandidateRunner,
  drillAudio: ComparisonDrillAudio,
  toolCatalog: readonly RealtimeToolDefinition[],
  clock: CollectorClock,
  frameBytes: number,
  stepTimeoutMs: number,
): Promise<CollectedDrillResult> {
  const sourceBytes = drillAudio.reconnect;
  const session = runner.createSession({
    phase: "drill",
    candidateId: runner.id,
    topology: runner.topology,
    drill: "reconnect",
    inputAudioSha256: sha256Hex(sourceBytes),
    toolCatalog,
  });

  let waitingReconnect = false;
  let sawReconnected = false;
  let reconnectDeferred: ReturnType<typeof createDeferred<void>> | null = null;
  let postReconnectAudio = false;
  let postReconnectDone = false;
  let postReconnectFailed = false;
  let resolvePostProbe!: () => void;
  const postProbePromise = new Promise<void>((resolve) => {
    resolvePostProbe = resolve;
  });

  const unsubscribe = session.onEvent((event) => {
    switch (event.kind) {
      case "reconnected": {
        if (waitingReconnect) {
          sawReconnected = true;
          if (session.isConnected()) {
            reconnectDeferred?.resolve();
          }
        }
        return;
      }
      case "session_ready": {
        if (waitingReconnect && sawReconnected && session.isConnected()) {
          reconnectDeferred?.resolve();
        }
        return;
      }
      case "audio_output": {
        if (!waitingReconnect) {
          postReconnectAudio = true;
        }
        return;
      }
      case "response_terminal": {
        if (!waitingReconnect) {
          postReconnectDone = event.status === "completed";
          postReconnectFailed = event.status !== "completed";
          resolvePostProbe();
        }
        return;
      }
      case "error":
      case "ended": {
        if (waitingReconnect && sawReconnected) {
          reconnectDeferred?.reject(new Error("Reconnect transport failed."));
          return;
        }
        if (!waitingReconnect) {
          postReconnectFailed = true;
          resolvePostProbe();
        }
        return;
      }
      default:
        return;
    }
  });

  try {
    try {
      await withStepTimeout(session.connect(), stepTimeoutMs, () => {
        session.terminate("transport_error");
      });
      await waitForSessionReady(session, stepTimeoutMs);
    } catch {
      return { succeeded: false, elapsed_ms: null };
    }

    waitingReconnect = true;
    sawReconnected = false;
    const reconnectStartedAtMs = clock.nowMs();
    const deferred = createDeferred<void>();
    reconnectDeferred = deferred;

    try {
      await withStepTimeout(
        (async () => {
          await session.reconnect();
          if (sawReconnected && session.isConnected()) {
            deferred.resolve();
          }
          await deferred.promise;
        })(),
        stepTimeoutMs,
        () => {
          session.terminate("transport_error");
        },
      );
    } catch {
      return { succeeded: false, elapsed_ms: null };
    }

    const reconnectElapsedMs = elapsedMs(clock, reconnectStartedAtMs);
    waitingReconnect = false;

    sendPreEncodingFrames(session, sourceBytes, frameBytes);
    if (runner.responseTrigger === "explicit_request") {
      session.requestResponse();
    }

    try {
      await withStepTimeout(postProbePromise, stepTimeoutMs, () => {
        postReconnectFailed = true;
      });
    } catch {
      return { succeeded: false, elapsed_ms: null };
    }

    const succeeded =
      sawReconnected &&
      postReconnectAudio &&
      postReconnectDone &&
      !postReconnectFailed;
    return {
      succeeded,
      elapsed_ms: succeeded ? reconnectElapsedMs : null,
    };
  } finally {
    unsubscribe();
    session.terminate("closed_by_caller");
  }
}

async function runHandoffDrill(
  runner: ComparisonCandidateRunner,
  drillAudio: ComparisonDrillAudio,
  toolCatalog: readonly RealtimeToolDefinition[],
  allowedTools: ReadonlySet<string>,
  clock: CollectorClock,
  frameBytes: number,
  stepTimeoutMs: number,
): Promise<CollectedDrillResult> {
  const sourceBytes = drillAudio.handoff;
  const context: CollectorSessionContext = {
    phase: "drill",
    candidateId: runner.id,
    topology: runner.topology,
    drill: "handoff",
    inputAudioSha256: sha256Hex(sourceBytes),
    toolCatalog,
  };
  const session = runner.createSession(context);

  let committedAtMs: number | null = null;
  let handoffElapsedMs: number | null = null;
  let invalidToolOrPolicyError = false;
  let transportFailed = false;
  let done = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: Error) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const finish = () => {
    if (done) return;
    done = true;
    resolveDone();
  };

  const unsubscribe = session.onEvent((event) => {
    try {
      switch (event.kind) {
        case "tool_proposal": {
          if (
            !allowedTools.has(event.proposal.name) ||
            FORBIDDEN_DIRECT_MUTATION_TOOLS.has(event.proposal.name)
          ) {
            invalidToolOrPolicyError = true;
            return;
          }
          if (
            event.proposal.name === "request_handoff" &&
            handoffElapsedMs === null &&
            committedAtMs !== null
          ) {
            handoffElapsedMs = elapsedMs(clock, committedAtMs);
          }
          if (runner.executeTool && typeof session.sendToolResponse === "function") {
            const reply = runner.executeTool(event.proposal, context);
            try {
              session.sendToolResponse(event.callId, reply);
            } catch {
              // Ignore inactive call response errors.
            }
          }
          return;
        }
        case "error": {
          if (event.code === "voice_tool_proposal_invalid") {
            invalidToolOrPolicyError = true;
          } else {
            transportFailed = true;
          }
          return;
        }
        case "response_terminal": {
          if (event.status !== "completed") {
            transportFailed = true;
          }
          finish();
          return;
        }
        case "ended": {
          if (handoffElapsedMs === null) {
            transportFailed = true;
          }
          finish();
          return;
        }
        default:
          return;
      }
    } catch (error) {
      if (error instanceof Error) rejectDone(error);
    }
  });

  try {
    try {
      await withStepTimeout(session.connect(), stepTimeoutMs, () => {
        session.terminate("transport_error");
      });
      await waitForSessionReady(session, stepTimeoutMs);
    } catch {
      return { succeeded: false, elapsed_ms: null };
    }

    committedAtMs = clock.nowMs();
    sendPreEncodingFrames(session, sourceBytes, frameBytes);
    if (runner.responseTrigger === "explicit_request") {
      session.requestResponse();
    }

    try {
      await withStepTimeout(donePromise, stepTimeoutMs, () => {
        transportFailed = true;
      });
    } catch (error) {
      if (error instanceof NativeVoiceCollectorError) throw error;
      return { succeeded: false, elapsed_ms: null };
    }

    const succeeded =
      handoffElapsedMs !== null &&
      !invalidToolOrPolicyError &&
      !transportFailed;
    return {
      succeeded,
      elapsed_ms: succeeded ? handoffElapsedMs : null,
    };
  } finally {
    unsubscribe();
    session.terminate("closed_by_caller");
  }
}

/**
 * Runs a fair, offline-testable comparison collection pass across every
 * candidate profile using the identical holdout sequence, pre-encoding source
 * audio bytes, and pinned tool policy catalog.
 *
 * Output is permanently marked `mode: "fixture"`, `evidence_class: "fixture"`,
 * and `live_score_eligible: false`. Actual provider/carrier billing, live PSTN
 * voice quality, and regional dialect accuracy remain `unknown_pending_live`
 * until executed and signed by an authorized isolated hosted executor.
 */
export async function collectNativeVoiceComparison(
  options: CollectNativeVoiceComparisonOptions,
): Promise<FixtureComparisonCollectionReport> {
  const {
    scenarioAudioSha256,
    inputManifestSha256,
    toolCatalog,
    toolCatalogSha256,
    allowedTools,
    frameBytes,
    stepTimeoutMs,
  } = validateCollectorInputs(options);
  const clock = options.clock ?? defaultClock();
  const startedAt = isoFromClock(clock);
  const bargeInInterruptAudio =
    options.drillAudio.barge_in_interrupt ?? options.drillAudio.barge_in;

  const collectedProfiles: CollectedProfileMeasurements[] = [];

  for (const runner of options.profiles) {
    const cases: CollectedCaseMeasurement[] = [];
    let audioChunks = 0;
    let audioBytes = 0;
    let toolProposalsValid = 0;
    let toolPolicyViolations = 0;
    let transportErrors = 0;
    let diagnosticsIgnored = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;

    for (const scenario of options.scenarios) {
      const sourceBytes = options.sourceAudioByScenario[scenario.id]!;
      const inputAudioDigest = scenarioAudioSha256[scenario.id]!;
      const capture = await runSingleScenario(
        runner,
        scenario,
        sourceBytes,
        inputAudioDigest,
        bargeInInterruptAudio,
        toolCatalog,
        allowedTools,
        clock,
        frameBytes,
        stepTimeoutMs,
      );
      cases.push(classifyScenarioCapture(scenario, inputAudioDigest, capture));
      audioChunks += capture.audioChunks;
      audioBytes += capture.audioBytes;
      toolProposalsValid += capture.proposals.length;
      toolPolicyViolations +=
        capture.policyViolations +
        capture.errorCodes.filter((code) => code === "voice_tool_proposal_invalid")
          .length;
      transportErrors +=
        capture.errorCodes.filter((code) => code !== "voice_tool_proposal_invalid")
          .length + (capture.connectFailed || capture.timedOut ? 1 : 0);
      diagnosticsIgnored += capture.diagnosticsIgnored;
      inputTokens += capture.usage.inputTokens;
      outputTokens += capture.usage.outputTokens;
      totalTokens += capture.usage.totalTokens;
    }

    const drills: CollectedDrills = {
      barge_in: await runBargeInDrill(
        runner,
        options.drillAudio,
        toolCatalog,
        clock,
        frameBytes,
        stepTimeoutMs,
      ),
      reconnect: await runReconnectDrill(
        runner,
        options.drillAudio,
        toolCatalog,
        clock,
        frameBytes,
        stepTimeoutMs,
      ),
      handoff: await runHandoffDrill(
        runner,
        options.drillAudio,
        toolCatalog,
        allowedTools,
        clock,
        frameBytes,
        stepTimeoutMs,
      ),
    };

    collectedProfiles.push({
      candidate_id: runner.id,
      topology: runner.topology,
      runtime_profile_sha256: runner.runtimeProfileSha256,
      cases,
      drills,
      telemetry: {
        audio_output_chunks: audioChunks,
        audio_output_bytes: audioBytes,
        tool_proposals_valid: toolProposalsValid,
        tool_policy_violations: toolPolicyViolations,
        transport_errors: transportErrors,
        diagnostics_ignored: diagnosticsIgnored,
        observed_token_usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: totalTokens,
        },
      },
    });
  }

  const finishedAt = isoFromClock(clock);
  if (Date.parse(finishedAt) < Date.parse(startedAt)) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_NEGATIVE_ELAPSED_MS",
      "Collector clock moved backwards between run start and finish.",
    );
  }
  return {
    schema_version: 2,
    mode: "fixture",
    evidence_class: "fixture",
    metrics_source: "fixture_duplex_adapter_events",
    live_score_eligible: false,
    started_at: startedAt,
    finished_at: finishedAt,
    holdout_sha256: options.holdoutSha256,
    policy_sha256: options.policySha256,
    tool_catalog_sha256: toolCatalogSha256,
    input_manifest_sha256: inputManifestSha256,
    scenario_audio_sha256: scenarioAudioSha256,
    profiles: collectedProfiles,
    pending_hosted_boundaries: {
      provider_billing: "unknown_pending_live",
      carrier_billing: "unknown_pending_live",
      carrier_pstn_quality: "unknown_pending_live",
      nan_tw_dialect_quality: "unknown_pending_live",
      hak_tw_dialect_quality: "unknown_pending_live",
    },
  };
}

/**
 * Fails closed unless this process is itself the single approved isolated
 * GitHub-hosted job, mirroring `unattended-voice-eval.mjs`'s
 * `assertHostedExecution`. Without this gate, a `CollectedProfileMeasurements`
 * value produced in-process against synthetic fixture sockets (identical in
 * shape to a genuine hosted collection) could be projected and signed as
 * live PSTN evidence despite never having run outside this repository.
 */
function assertHostedCollectionEnvironment(
  execution: HostedExecutionEnvironment,
): void {
  const env = process.env;
  if (
    !FULL_SHA_HEX.test(execution.candidateSha) ||
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    env.UNATTENDED_VOICE_RUN_ENVIRONMENT !== HOSTED_RUN_ENVIRONMENT ||
    env.GITHUB_SHA !== execution.candidateSha
  ) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_NOT_HOSTED_EXECUTION",
      "Hosted projection requires running inside the approved isolated GitHub-hosted job.",
    );
  }
  let checkedOutHead: string;
  let trackedChanges: string;
  try {
    checkedOutHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: execution.cwd ?? process.cwd(),
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    trackedChanges = execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=no"],
      {
        cwd: execution.cwd ?? process.cwd(),
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
  } catch {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_NOT_HOSTED_EXECUTION",
      "Hosted projection could not verify the checked-out git state.",
    );
  }
  if (checkedOutHead !== execution.candidateSha || trackedChanges !== "") {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_NOT_HOSTED_EXECUTION",
      "Hosted projection requires a clean checkout at the approved candidate SHA.",
    );
  }
}

/**
 * Decodes a `SignedLedgerAttestation`'s base64url payload and checks it has
 * the shape of a `HostedBillingLedgerEntry` for `expectedSource`. This is a
 * structural sanity check only -- it fails closed on malformed input, but it
 * does *not* verify the Ed25519 signature, because this collector does not
 * hold the provider/carrier trusted public keys. Cryptographic verification
 * of the signature (the actual "source-ledger binding") happens only in the
 * final eval gate, which alone is configured with those keys.
 */
function decodeSignedLedgerPayloadShape(
  envelope: SignedLedgerAttestation,
  expectedSource: "provider_usage_ledger" | "carrier_usage_ledger",
): HostedBillingLedgerEntry {
  let decoded: unknown;
  try {
    if (
      typeof envelope?.payload !== "string" ||
      typeof envelope?.signature !== "string" ||
      envelope.payload.length === 0 ||
      envelope.signature.length === 0
    ) {
      throw new Error("not a signed ledger attestation");
    }
    decoded = JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8"));
  } catch {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_BILLING",
      `Hosted projection requires an independently signed ${expectedSource} attestation.`,
    );
  }
  const entry = decoded as Partial<HostedBillingLedgerEntry> | null;
  if (
    entry === null ||
    typeof entry !== "object" ||
    entry.source !== expectedSource ||
    typeof entry.evidence_sha256 !== "string" ||
    !SHA256_HEX.test(entry.evidence_sha256) ||
    !Number.isSafeInteger(entry.amount_micros) ||
    (entry.amount_micros as number) < 0
  ) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_BILLING",
      `Hosted projection requires reconciled ${expectedSource} entries.`,
    );
  }
  return {
    source: expectedSource,
    evidence_sha256: entry.evidence_sha256,
    amount_micros: entry.amount_micros as number,
  };
}

/**
 * Projects a collected profile's schema-v2 `cases` and `drills` into the exact
 * per-profile entry shape expected by `operations/verification/unattended-voice-eval.mjs`
 * when an authorized hosted executor attaches reconciled provider and carrier
 * usage ledgers. Fails closed on modeled or malformed billing inputs, fails
 * closed unless this process is itself the approved isolated hosted job
 * (`assertHostedCollectionEnvironment`), and never signs or fabricates live
 * PSTN evidence from an offline fixture collection.
 */
export function projectProfileMeasurementsForHostedExecutor(
  profile: CollectedProfileMeasurements,
  billing: HostedReconciledBilling,
  execution: HostedExecutionEnvironment,
): HostedProfileMeasurementEntry {
  assertHostedCollectionEnvironment(execution);
  if (
    typeof billing.currency !== "string" ||
    !CURRENCY_CODE.test(billing.currency)
  ) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_BILLING",
      "Hosted billing requires a 3-letter ISO currency code.",
    );
  }
  const provider = decodeSignedLedgerPayloadShape(
    billing.provider,
    "provider_usage_ledger",
  );
  const carrier = decodeSignedLedgerPayloadShape(
    billing.carrier,
    "carrier_usage_ledger",
  );
  if (!Number.isSafeInteger(provider.amount_micros + carrier.amount_micros)) {
    throw new NativeVoiceCollectorError(
      "COLLECTOR_INVALID_BILLING",
      "Hosted projection requires reconciled provider_usage_ledger and carrier_usage_ledger entries.",
    );
  }
  return {
    candidate_id: profile.candidate_id,
    runtime_profile_sha256: profile.runtime_profile_sha256,
    cases: profile.cases.map((measured) => ({
      scenario_id: measured.scenario_id,
      input_audio_sha256: measured.input_audio_sha256,
      outcome: measured.outcome,
      first_audio_ms: measured.first_audio_ms,
      barge_in_ms: measured.barge_in_ms,
      reconnect_ms: measured.reconnect_ms,
      checked_fields: measured.checked_fields,
      correct_fields: measured.correct_fields,
    })),
    drills: {
      barge_in: {
        succeeded: profile.drills.barge_in.succeeded,
        elapsed_ms: profile.drills.barge_in.elapsed_ms,
      },
      reconnect: {
        succeeded: profile.drills.reconnect.succeeded,
        elapsed_ms: profile.drills.reconnect.elapsed_ms,
      },
      handoff: {
        succeeded: profile.drills.handoff.succeeded,
        elapsed_ms: profile.drills.handoff.elapsed_ms,
      },
    },
    // The signed ledger attestations are passed through unchanged (never
    // unwrapped into plain numbers here): the hosted executor assembling
    // this entry is not the trusted party for provider/carrier billing, so
    // the actual Ed25519 signature verification against each side's own
    // trusted public key is deferred to the final eval gate
    // (`unattended-voice-eval.mjs`'s `validateBilledUsage`), which alone
    // holds those keys.
    billing: {
      currency: billing.currency,
      provider: billing.provider,
      carrier: billing.carrier,
    },
  };
}
