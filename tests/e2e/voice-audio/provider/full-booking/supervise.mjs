// Entry-level supervisor independent of potentially stalled harness/DB children.
// Runs under plain node (no tsx) and exclusively owns fd 3 for the single receipt.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatSafeStructuredLog,
  scanObjectForDeniedPatterns,
} from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  DEV5_POLICY,
  OBSERVED_DETAIL_STAGES,
  OBSERVED_STAGES,
  allScenarios,
  cases,
  coarseStageFor,
  maxCallsPerRun,
  overallCleanupLimitMs,
  overallJobLimitMs,
  overallShutdownGraceMs,
  policyForScenario,
  profile,
  runMode,
} from "./policy.mjs";

export const MAX_RECEIPT_BYTES = 200_000;
const STAGES_SET = new Set(OBSERVED_STAGES);
const DETAIL_STAGES_SET = new Set(OBSERVED_DETAIL_STAGES);
const SCENARIOS_SET = new Set(allScenarios);
const SAFE_CODE_RE = /^[a-z0-9_]{1,64}$/;
const SAFE_UPPER_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA40_RE = /^[a-f0-9]{40}$/;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const isNonNegSafeInt = (v) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function resolveOverallLimitMs(
  env = process.env,
  fallbackMs = overallJobLimitMs,
) {
  const cap = overallJobLimitMs;
  const base =
    isNonNegSafeInt(fallbackMs) && fallbackMs > 0
      ? Math.min(fallbackMs, cap)
      : cap;
  const raw = env?.FULL_BOOKING_OVERALL_LIMIT_MS;
  if (raw === undefined || raw === "") return base;
  if (!/^[1-9]\d*$/.test(String(raw))) return base;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return base;
  return Math.min(parsed, cap);
}

function sanitizeUsageSample(
  raw,
  includeSocket = true,
  maxConnectionsLimit = DEV5_POLICY.maxConnections,
) {
  if (!raw || typeof raw !== "object") return null;
  const { input, output, total, micros, socket } = raw;
  if (
    !isNonNegSafeInt(input) ||
    !isNonNegSafeInt(output) ||
    !isNonNegSafeInt(total) ||
    !isNonNegSafeInt(micros)
  )
    return null;
  if (includeSocket) {
    if (!isNonNegSafeInt(socket) || socket < 1 || socket > maxConnectionsLimit)
      return null;
    return { socket, input, output, total, micros };
  }
  return { input, output, total, micros };
}

function sanitizeConsent(
  raw,
  maxConsentLimit = DEV5_POLICY.maxConsentConnections,
) {
  if (!raw || typeof raw !== "object") return null;
  const { connections, usage } = raw;
  if (!isNonNegSafeInt(connections) || connections > maxConsentLimit)
    return null;
  const cleanUsage = Array.isArray(usage)
    ? usage
        .map((item) => sanitizeUsageSample(item, false))
        .filter(Boolean)
        .slice(0, 64)
    : [];
  return { connections, usage: cleanUsage };
}

function sanitizeSafeSubObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const check = scanObjectForDeniedPatterns(raw);
  if (!check.ok) return null;
  try {
    const serialized = JSON.stringify(raw);
    if (serialized.length > 8_000) return null;
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

const CALLER_DIAGNOSTIC_KEYS = Object.freeze([
  "take",
  "cut_bytes",
  "vosk_ed",
  "sense_ed",
  "cut_vosk_ed",
  "cut_sense_ed",
  "main_vosk_ed",
  "main_sense_ed",
]);

export function sanitizeCallerSummary(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (
    typeof raw.synthesizer !== "string" ||
    !SAFE_CODE_RE.test(raw.synthesizer.replaceAll("-", "_")) ||
    !SHA256_RE.test(String(raw.model_sha256 ?? ""))
  )
    return null;
  const out = {
    synthesizer: raw.synthesizer,
    model_sha256: raw.model_sha256,
  };
  if (SHA256_RE.test(String(raw.voices_sha256 ?? "")))
    out.voices_sha256 = raw.voices_sha256;
  if (SHA256_RE.test(String(raw.fixed_clips_manifest_sha256 ?? "")))
    out.fixed_clips_manifest_sha256 = raw.fixed_clips_manifest_sha256;
  if (Array.isArray(raw.recognizers))
    out.recognizers = raw.recognizers
      .filter((r) => typeof r === "string" && r.length <= 64)
      .slice(0, 4);
  if (
    raw.voices &&
    typeof raw.voices === "object" &&
    !Array.isArray(raw.voices)
  ) {
    const voices = {};
    for (const [voiceKey, voiceVal] of Object.entries(raw.voices)) {
      if (
        !/^[A-Z]$/.test(voiceKey) ||
        !voiceVal ||
        typeof voiceVal !== "object"
      )
        continue;
      const checks = {};
      if (voiceVal.checks && typeof voiceVal.checks === "object") {
        for (const [k, v] of Object.entries(voiceVal.checks)) {
          if (SAFE_CODE_RE.test(k) && typeof v === "boolean") checks[k] = v;
        }
      }
      const takes = {};
      if (voiceVal.takes && typeof voiceVal.takes === "object") {
        for (const [k, v] of Object.entries(voiceVal.takes)) {
          if (SAFE_CODE_RE.test(k) && isNonNegSafeInt(v)) takes[k] = v;
        }
      }
      let diagnostics;
      if (
        voiceVal.diagnostics &&
        typeof voiceVal.diagnostics === "object" &&
        !Array.isArray(voiceVal.diagnostics)
      ) {
        diagnostics = {};
        for (const [k, entries] of Object.entries(voiceVal.diagnostics)) {
          if (!SAFE_CODE_RE.test(k) || !Array.isArray(entries)) continue;
          const clean = [];
          for (const item of entries.slice(0, 10)) {
            if (!item || typeof item !== "object" || Array.isArray(item))
              continue;
            const row = {};
            for (const field of CALLER_DIAGNOSTIC_KEYS) {
              if (!Object.hasOwn(item, field)) continue;
              const value = item[field];
              if (value === null || isNonNegSafeInt(value)) row[field] = value;
            }
            if (Object.keys(row).length > 0) clean.push(row);
          }
          diagnostics[k] = clean;
        }
      }
      voices[voiceKey] = {
        ...(isNonNegSafeInt(voiceVal.speaker)
          ? { speaker: voiceVal.speaker }
          : {}),
        checks,
        takes,
        ...(diagnostics ? { diagnostics } : {}),
      };
    }
    out.voices = voices;
  }
  return scanObjectForDeniedPatterns(out).ok ? out : null;
}

export function sanitizeCallSnapshot(rawCall, expectedSha) {
  if (!rawCall || typeof rawCall !== "object" || Array.isArray(rawCall))
    return null;
  const out = {};
  const scenarioPolicy = SCENARIOS_SET.has(rawCall.scenario)
    ? policyForScenario(rawCall.scenario)
    : DEV5_POLICY;
  if (SCENARIOS_SET.has(rawCall.scenario)) out.scenario = rawCall.scenario;
  if (typeof rawCall.call_id === "string" && rawCall.call_id.length <= 80)
    out.call_id = rawCall.call_id;
  if (
    SHA40_RE.test(String(rawCall.candidate_sha ?? "")) &&
    (!expectedSha || rawCall.candidate_sha === expectedSha)
  )
    out.candidate_sha = rawCall.candidate_sha;
  for (const key of [
    "project",
    "provider",
    "model",
    "region",
    "protocol",
    "media_path",
    "pricingSha256",
  ]) {
    if (rawCall[key] === profile[key]) out[key] = rawCall[key];
  }
  if (typeof rawCall.synthetic === "boolean") out.synthetic = rawCall.synthetic;
  if (typeof rawCall.geo === "string" && SAFE_CODE_RE.test(rawCall.geo))
    out.geo = rawCall.geo;
  if (isNonNegSafeInt(rawCall.geo_micros)) out.geo_micros = rawCall.geo_micros;
  if (DETAIL_STAGES_SET.has(rawCall.stage)) out.stage = rawCall.stage;
  if (typeof rawCall.passed === "boolean") out.passed = rawCall.passed;
  if (
    isNonNegSafeInt(rawCall.connections) &&
    rawCall.connections <= scenarioPolicy.maxConnections
  )
    out.connections = rawCall.connections;
  if (Array.isArray(rawCall.usage)) {
    out.usage = rawCall.usage
      .map((u) => sanitizeUsageSample(u, true, scenarioPolicy.maxConnections))
      .filter(Boolean)
      .slice(0, 512);
  }
  const consent = sanitizeConsent(
    rawCall.consent,
    scenarioPolicy.maxConsentConnections,
  );
  if (consent) out.consent = consent;
  if (isNonNegSafeInt(rawCall.cost_micros))
    out.cost_micros = rawCall.cost_micros;
  if (isNonNegSafeInt(rawCall.usage_upper_micros))
    out.usage_upper_micros = rawCall.usage_upper_micros;
  if (rawCall.budget_stop === true) out.budget_stop = true;
  if (rawCall.unauthorized_mutation === true) out.unauthorized_mutation = true;
  if (rawCall.preview_violation === true) out.preview_violation = true;
  if (rawCall.reservation_hold_mismatch === true)
    out.reservation_hold_mismatch = true;
  if (rawCall.dispatch_state_changed === true)
    out.dispatch_state_changed = true;
  if (
    typeof rawCall.stall_code === "string" &&
    SAFE_CODE_RE.test(rawCall.stall_code)
  )
    out.stall_code = rawCall.stall_code;
  if (isNonNegSafeInt(rawCall.elapsed_ms)) out.elapsed_ms = rawCall.elapsed_ms;
  if (
    rawCall.counts &&
    typeof rawCall.counts === "object" &&
    !Array.isArray(rawCall.counts)
  ) {
    const counts = {};
    for (const [k, v] of Object.entries(rawCall.counts)) {
      if (SAFE_CODE_RE.test(k) && isNonNegSafeInt(v)) counts[k] = v;
    }
    out.counts = counts;
  }
  if (rawCall.diagnostics && typeof rawCall.diagnostics === "object") {
    const diag = {};
    if (rawCall.diagnostics.usage_flush_failed === true)
      diag.usage_flush_failed = true;
    if (Array.isArray(rawCall.diagnostics.codes)) {
      const codes = rawCall.diagnostics.codes
        .filter((c) => typeof c === "string" && SAFE_UPPER_CODE_RE.test(c))
        .slice(0, 32);
      if (codes.length > 0) diag.codes = codes;
    }
    if (
      rawCall.diagnostics.media_killed === 0 ||
      rawCall.diagnostics.media_killed === 1
    ) {
      diag.media_killed = rawCall.diagnostics.media_killed;
    }
    if (Array.isArray(rawCall.diagnostics.unclosed)) {
      diag.unclosed = rawCall.diagnostics.unclosed
        .filter((name) => typeof name === "string" && SAFE_CODE_RE.test(name))
        .slice(0, 16);
    }
    if (Object.keys(diag).length > 0) out.diagnostics = diag;
  }
  if (
    rawCall.timing_mode === "scheduled" ||
    rawCall.timing_mode === "on_demand" ||
    rawCall.timing_mode === "unknown"
  ) {
    out.timing_mode = rawCall.timing_mode;
  }
  if (typeof rawCall.pickup_slot_match === "boolean") {
    out.pickup_slot_match = rawCall.pickup_slot_match;
  }
  if (typeof rawCall.first_readback_correct === "boolean") {
    out.first_readback_correct = rawCall.first_readback_correct;
  }
  if (typeof rawCall.recovered === "boolean") {
    out.recovered = rawCall.recovered;
  }
  if (isNonNegSafeInt(rawCall.corrections)) {
    out.corrections = rawCall.corrections;
  }
  if (isNonNegSafeInt(rawCall.correction_answers)) {
    out.correction_answers = rawCall.correction_answers;
  }
  const optional = {};
  for (const key of [
    "booking",
    "change",
    "cancel",
    "c01_preview",
    "driver_acceptance",
  ]) {
    const clean = sanitizeSafeSubObject(rawCall[key]);
    if (clean) optional[key] = clean;
  }
  const combined = { ...out, ...optional };
  if (scanObjectForDeniedPatterns(combined).ok) return combined;
  return scanObjectForDeniedPatterns(out).ok ? out : null;
}

// Sums only directly observed integer costs/usage samples. Never fills missing
// data with 0 and never substitutes for settled run_micros / cumulative_micros.
export function resolveObservedUsageMicros(calls) {
  if (!Array.isArray(calls) || calls.length === 0) return null;
  let total = 0;
  let sawAny = false;
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    if (isNonNegSafeInt(call.cost_micros)) {
      total += call.cost_micros;
      sawAny = true;
      continue;
    }
    let callSum = 0;
    let callSaw = false;
    if (Array.isArray(call.usage)) {
      for (const sample of call.usage) {
        if (isNonNegSafeInt(sample?.micros)) {
          callSum += sample.micros;
          callSaw = true;
        }
      }
    }
    if (Array.isArray(call.consent?.usage)) {
      for (const sample of call.consent.usage) {
        if (isNonNegSafeInt(sample?.micros)) {
          callSum += sample.micros;
          callSaw = true;
        }
      }
    }
    if (isNonNegSafeInt(call.geo_micros) && call.geo_micros > 0) {
      callSum += call.geo_micros;
      callSaw = true;
    }
    if (callSaw) {
      total += callSum;
      sawAny = true;
    }
  }
  return sawAny && Number.isSafeInteger(total) ? total : null;
}

function mergeCallSnapshot(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const merged = { ...prev, ...next };
  if (
    prev.unauthorized_mutation === true ||
    next.unauthorized_mutation === true
  )
    merged.unauthorized_mutation = true;
  if (prev.preview_violation === true || next.preview_violation === true)
    merged.preview_violation = true;
  if (
    prev.reservation_hold_mismatch === true ||
    next.reservation_hold_mismatch === true
  )
    merged.reservation_hold_mismatch = true;
  if (
    prev.dispatch_state_changed === true ||
    next.dispatch_state_changed === true
  )
    merged.dispatch_state_changed = true;
  if (prev.budget_stop === true || next.budget_stop === true)
    merged.budget_stop = true;
  if (isNonNegSafeInt(prev.connections) || isNonNegSafeInt(next.connections))
    merged.connections = Math.max(prev.connections ?? 0, next.connections ?? 0);
  const prevUsage = Array.isArray(prev.usage) ? prev.usage : [];
  const nextUsage = Array.isArray(next.usage) ? next.usage : [];
  if (prevUsage.length > 0 || nextUsage.length > 0)
    merged.usage = nextUsage.length >= prevUsage.length ? nextUsage : prevUsage;
  if (prev.consent || next.consent) {
    const pC = prev.consent ?? { connections: 0, usage: [] };
    const nC = next.consent ?? { connections: 0, usage: [] };
    merged.consent = {
      connections: Math.max(pC.connections ?? 0, nC.connections ?? 0),
      usage:
        (nC.usage?.length ?? 0) >= (pC.usage?.length ?? 0)
          ? (nC.usage ?? [])
          : (pC.usage ?? []),
    };
  }
  if (prev.cost_micros != null && next.cost_micros == null)
    merged.cost_micros = prev.cost_micros;
  if (prev.usage_upper_micros != null && next.usage_upper_micros == null)
    merged.usage_upper_micros = prev.usage_upper_micros;
  return merged;
}

export function createReceiptWriter({
  identity,
  writeLine,
  maxBytes = MAX_RECEIPT_BYTES,
}) {
  let terminal = false;
  // finish() reports whether the writer emitted its one record, including
  // failures. Only a verified successful record may make the process succeed.
  let acceptedPass = false;
  let stageLocked = false;
  let observedStage = "startup";
  let observedDetailStage = "postgres";
  let priorMicros = null;
  let caller = null;
  const calls = [];
  let unauthorizedMutationObserved = false;
  let previewViolationObserved = false;
  let reservationHoldMismatchObserved = false;
  let dispatchStateChangedObserved = false;

  const isTerminal = () => terminal;

  function lockStage() {
    stageLocked = true;
  }

  function observe(stage, detailStage) {
    if (terminal || stageLocked) return;
    if (typeof detailStage === "string" && DETAIL_STAGES_SET.has(detailStage)) {
      observedDetailStage = detailStage;
      const mapped = coarseStageFor(detailStage);
      if (mapped && STAGES_SET.has(mapped)) observedStage = mapped;
    }
    if (typeof stage === "string" && STAGES_SET.has(stage)) {
      observedStage = stage;
      if (detailStage === undefined && STAGES_SET.has(stage)) {
        observedDetailStage = stage === "startup" ? observedDetailStage : stage;
      }
    }
  }

  function observeProgress(msg) {
    if (terminal || !msg || typeof msg !== "object") return;
    if (msg.type !== "progress") return;
    if (!stageLocked) {
      if (
        typeof msg.detail_stage === "string" &&
        DETAIL_STAGES_SET.has(msg.detail_stage)
      ) {
        observe(msg.stage, msg.detail_stage);
      } else if (typeof msg.stage === "string" && STAGES_SET.has(msg.stage)) {
        observe(msg.stage);
      } else if (
        typeof msg.stage === "string" &&
        DETAIL_STAGES_SET.has(msg.stage)
      ) {
        observe(coarseStageFor(msg.stage), msg.stage);
      }
    }
    if (isNonNegSafeInt(msg.prior_micros) && priorMicros === null)
      priorMicros = msg.prior_micros;
    if (msg.caller) {
      const cleanCaller = sanitizeCallerSummary(msg.caller);
      if (cleanCaller) caller = cleanCaller;
    }
    if (msg.unauthorized_mutation === true) unauthorizedMutationObserved = true;
    if (msg.preview_violation === true) previewViolationObserved = true;
    if (msg.reservation_hold_mismatch === true)
      reservationHoldMismatchObserved = true;
    if (msg.dispatch_state_changed === true)
      dispatchStateChangedObserved = true;
    if (
      isNonNegSafeInt(msg.call_index) &&
      msg.call_index < maxCallsPerRun &&
      msg.call
    ) {
      const cleanCall = sanitizeCallSnapshot(msg.call, identity.candidate_sha);
      if (cleanCall) {
        const merged = mergeCallSnapshot(calls[msg.call_index], cleanCall);
        calls[msg.call_index] = merged;
        if (merged.unauthorized_mutation === true)
          unauthorizedMutationObserved = true;
        if (merged.preview_violation === true) previewViolationObserved = true;
        if (merged.reservation_hold_mismatch === true)
          reservationHoldMismatchObserved = true;
        if (merged.dispatch_state_changed === true)
          dispatchStateChangedObserved = true;
      }
    }
  }

  function compactCalls() {
    return calls.filter(Boolean);
  }

  function fail(reason, { cleanup = null } = {}) {
    if (terminal) return false;
    terminal = true;
    const safeReason =
      typeof reason === "string" && SAFE_CODE_RE.test(reason)
        ? reason
        : "overall_limit";
    const observedCalls = compactCalls();
    const observedUsageMicros = resolveObservedUsageMicros(observedCalls);
    const mutationStatus = unauthorizedMutationObserved
      ? "unauthorized_observed"
      : "unknown";
    const record = {
      sim_channel: identity.sim_channel,
      mode: identity.mode,
      run_id: identity.run_id,
      candidate_sha: identity.candidate_sha,
      passed: false,
      stage: "deadline",
      reason: safeReason,
      observed_stage: observedStage,
      observed_detail_stage: observedDetailStage,
      calls: observedCalls,
      observed_calls_count: observedCalls.length,
      calls_complete: false,
      mutation_status: mutationStatus,
      unauthorized_mutation_observed: unauthorizedMutationObserved,
      ...(previewViolationObserved ? { preview_violation_observed: true } : {}),
      ...(reservationHoldMismatchObserved
        ? { reservation_hold_mismatch_observed: true }
        : {}),
      ...(dispatchStateChangedObserved
        ? { dispatch_state_changed_observed: true }
        : {}),
      ...(caller ? { caller } : {}),
      prior_micros: priorMicros,
      observed_usage_micros: observedUsageMicros,
      run_micros: null,
      cumulative_micros: null,
      ...(cleanup ? { cleanup } : {}),
    };
    let line = formatSafeStructuredLog(record);
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.d2_harness_channel === "privacy_gate_blocked") {
      line = JSON.stringify({
        sim_channel: identity.sim_channel,
        mode: identity.mode,
        run_id: identity.run_id,
        candidate_sha: identity.candidate_sha,
        passed: false,
        stage: "deadline",
        reason: "privacy",
        observed_stage: observedStage,
        observed_detail_stage: observedDetailStage,
        calls: [],
        observed_calls_count: observedCalls.length,
        calls_complete: false,
        mutation_status: mutationStatus,
        unauthorized_mutation_observed: unauthorizedMutationObserved,
        prior_micros: priorMicros,
        observed_usage_micros: observedUsageMicros,
        run_micros: null,
        cumulative_micros: null,
        ...(cleanup ? { cleanup } : {}),
      });
    }
    writeLine(line);
    return true;
  }

  function finish(raw, closed, { oversized = false } = {}) {
    if (terminal) return false;
    if (!closed) return fail("incomplete");
    if (oversized || typeof raw !== "string") return fail("invalid_output");
    if (Buffer.byteLength(raw, "utf8") > maxBytes)
      return fail("invalid_output");
    const trimmed = raw.trim();
    if (!trimmed) return fail("invalid_output");
    const lines = trimmed.split("\n");
    if (lines.length !== 1) return fail("invalid_output");
    let parsed;
    try {
      parsed = JSON.parse(lines[0]);
    } catch {
      return fail("invalid_output");
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.entries(identity).some(([k, v]) => parsed[k] !== v)
    ) {
      return fail("identity_mismatch");
    }
    const safe = formatSafeStructuredLog(parsed);
    let safeParsed;
    try {
      safeParsed = JSON.parse(safe);
    } catch {
      return fail("privacy");
    }
    if (safeParsed.d2_harness_channel === "privacy_gate_blocked")
      return fail("privacy");
    const reportedMutation =
      safeParsed.unauthorized_mutation_observed === true ||
      (Array.isArray(safeParsed.calls) &&
        safeParsed.calls.some((c) => c?.unauthorized_mutation === true));
    if (unauthorizedMutationObserved && !reportedMutation)
      return fail("mutation_mismatch");
    unauthorizedMutationObserved ||= reportedMutation;
    if (safeParsed.passed === true) {
      if (unauthorizedMutationObserved) return fail("mutation_mismatch");
      if (
        safeParsed.stage !== "finished" ||
        safeParsed.calls_complete !== true ||
        !isNonNegSafeInt(safeParsed.prior_micros) ||
        !isNonNegSafeInt(safeParsed.run_micros) ||
        !isNonNegSafeInt(safeParsed.cumulative_micros) ||
        safeParsed.cumulative_micros !==
          safeParsed.prior_micros + safeParsed.run_micros ||
        !Array.isArray(safeParsed.calls) ||
        safeParsed.calls.length !== cases.length ||
        safeParsed.calls.some(
          (call, index) =>
            call?.scenario !== cases[index] ||
            call.passed !== true ||
            call.preview_violation === true ||
            call.reservation_hold_mismatch === true ||
            call.dispatch_state_changed === true ||
            call.recovered === true ||
            call.first_readback_correct === false ||
            (Array.isArray(call.diagnostics?.unclosed) &&
              call.diagnostics.unclosed.length > 0) ||
            call.candidate_sha !== identity.candidate_sha ||
            call.media_path !== profile.media_path,
        )
      )
        return fail("incomplete");
      acceptedPass = true;
    }
    terminal = true;
    writeLine(safe);
    return true;
  }

  return {
    isTerminal,
    lockStage,
    observe,
    observeProgress,
    fail,
    finish,
    getState: () => ({
      acceptedPass,
      observedStage,
      observedDetailStage,
      unauthorizedMutationObserved,
      dispatchStateChangedObserved,
      observedCallsCount: compactCalls().length,
      priorMicros,
    }),
  };
}

const HAS_PROC_STAT = existsSync("/proc/self/stat");

function readProcStat(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx < 0) return null;
    const fields = raw
      .slice(closeIdx + 2)
      .trim()
      .split(/\s+/);
    const state = fields[0];
    const pgrp = Number(fields[2]);
    if (!state || !Number.isSafeInteger(pgrp)) return null;
    return { state, pgrp, alive: state !== "Z" && state !== "X" };
  } catch {
    return null;
  }
}

function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    if (!HAS_PROC_STAT) return true;
  }
  if (!HAS_PROC_STAT) return true;
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const stat = readProcStat(Number(entry));
      if (stat?.pgrp === pgid && stat.alive) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    if (!HAS_PROC_STAT) return true;
  }
  if (!HAS_PROC_STAT) return true;
  return Boolean(readProcStat(pid)?.alive);
}

function signalTarget(target, signal) {
  try {
    process.kill(target, signal);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    return false;
  }
}

export async function killProcessGroup(
  pid,
  { graceMs = overallShutdownGraceMs, killWaitMs = 5_000 } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0)
    return { signaled: false, escalated: false, cleared: true };
  if (!isProcessGroupAlive(pid) && !isProcessAlive(pid))
    return { signaled: false, escalated: false, cleared: true };
  signalTarget(-pid, "SIGTERM");
  signalTarget(pid, "SIGTERM");
  const graceEnd = Date.now() + Math.max(0, graceMs);
  while (Date.now() < graceEnd) {
    if (!isProcessGroupAlive(pid) && !isProcessAlive(pid))
      return { signaled: true, escalated: false, cleared: true };
    await delay(25);
  }
  signalTarget(-pid, "SIGKILL");
  signalTarget(pid, "SIGKILL");
  const killEnd = Date.now() + Math.max(0, killWaitMs);
  while (Date.now() < killEnd) {
    if (!isProcessGroupAlive(pid) && !isProcessAlive(pid))
      return { signaled: true, escalated: true, cleared: true };
    await delay(25);
  }
  return {
    signaled: true,
    escalated: true,
    cleared: !isProcessGroupAlive(pid) && !isProcessAlive(pid),
  };
}

export async function runBoundedCommand(
  cmd,
  args,
  {
    env,
    cwd,
    deadlineAtMs,
    graceMs = 3_000,
    killWaitMs = 3_000,
    signal = null,
    killGroupOnSuccess = true,
  } = {},
) {
  const remaining = deadlineAtMs ? deadlineAtMs - Date.now() : 60_000;
  if (remaining <= 0 || signal?.aborted) {
    return {
      exitCode: null,
      timedOut: true,
      aborted: Boolean(signal?.aborted),
    };
  }
  const child = spawn(cmd, args, {
    env,
    cwd,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ignore"],
  });
  let timedOut = false;
  let aborted = false;
  const closed = new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve(code));
  });
  let timer;
  const onAbort = () => {
    aborted = true;
    void killProcessGroup(child.pid, { graceMs, killWaitMs });
  };
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(() => {
    timedOut = true;
    void killProcessGroup(child.pid, { graceMs, killWaitMs });
  }, remaining);
  let exitCode = null;
  try {
    exitCode = await closed;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
    const shouldKill =
      timedOut || aborted || exitCode !== 0 || killGroupOnSuccess;
    if (
      shouldKill &&
      child.pid &&
      (isProcessGroupAlive(child.pid) || isProcessAlive(child.pid))
    )
      await killProcessGroup(child.pid, { graceMs: 0, killWaitMs });
  }
  return { exitCode, timedOut, aborted };
}

function readPostmasterPid(dataDir) {
  try {
    const first = readFileSync(join(dataDir, "postmaster.pid"), "utf8")
      .split(/\r?\n/, 1)[0]
      ?.trim();
    const pid = Number(first);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export async function stopPostgresCluster({
  dataDir,
  env,
  timeoutMs = overallCleanupLimitMs,
  graceMs = 3_000,
  killWaitMs = 3_000,
} = {}) {
  if (!dataDir || !existsSync(dataDir)) return true;
  const pmPidBefore = readPostmasterPid(dataDir);
  if (pmPidBefore === null && !existsSync(join(dataDir, "postmaster.pid")))
    return true;
  const endAt = Date.now() + Math.max(1_000, timeoutMs);
  const fastBudget = Math.min(Date.now() + Math.floor(timeoutMs * 0.6), endAt);
  const fast = await runBoundedCommand(
    "pg_ctl",
    ["-D", dataDir, "-m", "fast", "-w", "stop"],
    { env, deadlineAtMs: fastBudget, graceMs, killWaitMs: 2_000 },
  );
  let pmPid = readPostmasterPid(dataDir);
  if (
    fast.exitCode === 0 &&
    pmPid === null &&
    (pmPidBefore === null || !isProcessAlive(pmPidBefore))
  )
    return true;
  if (Date.now() < endAt) {
    const immBudget = Math.min(Date.now() + Math.floor(timeoutMs * 0.3), endAt);
    await runBoundedCommand(
      "pg_ctl",
      ["-D", dataDir, "-m", "immediate", "-w", "stop"],
      { env, deadlineAtMs: immBudget, graceMs: 1_000, killWaitMs: 2_000 },
    );
  }
  pmPid = readPostmasterPid(dataDir) ?? pmPidBefore;
  if (pmPid !== null) {
    await killProcessGroup(pmPid, { graceMs: 0, killWaitMs });
  }
  const finalPid = readPostmasterPid(dataDir) ?? pmPidBefore;
  return finalPid === null || !isProcessAlive(finalPid);
}

async function defaultStartPostgres({
  workDir,
  childTmp,
  env,
  deadlineAtMs,
  signal,
}) {
  const dataDir = join(workDir, "data");
  const passwordFile = join(workDir, "password");
  const password = randomBytes(24).toString("hex");
  writeFileSync(passwordFile, password, { mode: 0o600 });
  const pgEnv = { ...env, TMPDIR: childTmp };
  const initRes = await runBoundedCommand(
    "initdb",
    [
      "-D",
      dataDir,
      "-U",
      "postgres",
      "--locale=C",
      "-E",
      "UTF8",
      "--auth-local=trust",
      "--auth-host=scram-sha-256",
      `--pwfile=${passwordFile}`,
    ],
    { env: pgEnv, deadlineAtMs, signal },
  );
  if (initRes.timedOut || initRes.aborted)
    return {
      ok: false,
      reason: initRes.aborted ? "signal" : "overall_limit",
      dataDir,
    };
  if (initRes.exitCode !== 0)
    return { ok: false, reason: "postgres_init_failed", dataDir };

  const startRes = await runBoundedCommand(
    "pg_ctl",
    [
      "-D",
      dataDir,
      "-o",
      `-k ${workDir} -h 127.0.0.1 -p 15432 -c shared_buffers=32MB -c max_connections=48`,
      "-w",
      "start",
    ],
    { env: pgEnv, deadlineAtMs, signal, killGroupOnSuccess: false },
  );
  if (startRes.timedOut || startRes.aborted)
    return {
      ok: false,
      reason: startRes.aborted ? "signal" : "overall_limit",
      dataDir,
    };
  if (startRes.exitCode !== 0)
    return { ok: false, reason: "postgres_start_failed", dataDir };

  const createRes = await runBoundedCommand(
    "createdb",
    ["-h", workDir, "-p", "15432", "-U", "postgres", "voice_audio_control"],
    { env: pgEnv, deadlineAtMs, signal },
  );
  if (createRes.timedOut || createRes.aborted)
    return {
      ok: false,
      reason: createRes.aborted ? "signal" : "overall_limit",
      dataDir,
    };
  if (createRes.exitCode !== 0)
    return { ok: false, reason: "postgres_createdb_failed", dataDir };

  return {
    ok: true,
    dataDir,
    controlUrl: `postgresql://postgres:${password}@127.0.0.1:15432/voice_audio_control`,
  };
}

function defaultSpawnHarness({ scriptPath, env }) {
  return spawn(process.execPath, ["--import", "tsx", scriptPath], {
    env,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
  });
}

// Bound the wait even if a dependency never settles. On startup the grace
// period begins on abort so pg_ctl and initdb can finish their own shutdown.
const unsettled = Symbol("unsettled");
async function boundedWait(pending, limitMs, signal) {
  let timer;
  let arm;
  const cutoff = new Promise((resolve) => {
    arm = () => {
      timer = setTimeout(() => resolve(unsettled), limitMs);
    };
    if (!signal || signal.aborted) arm();
    else signal.addEventListener("abort", arm, { once: true });
  });
  try {
    return await Promise.race([pending, cutoff]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", arm);
  }
}

export async function superviseJob({
  env = process.env,
  writeLine = (line) => writeFileSync(3, line + "\n"),
  limitMs = resolveOverallLimitMs(env),
  shutdownGraceMs = overallShutdownGraceMs,
  cleanupLimitMs = overallCleanupLimitMs,
  maxBytes = MAX_RECEIPT_BYTES,
  checkCloudRunEnv = true,
  startPostgres = defaultStartPostgres,
  stopPostgres = stopPostgresCluster,
  spawnHarness = defaultSpawnHarness,
  harnessScript = join(dirname(fileURLToPath(import.meta.url)), "run.mjs"),
  signal = null,
} = {}) {
  const startedAtMs = Date.now();
  const clampedLimitMs = Math.min(
    isNonNegSafeInt(limitMs) && limitMs > 0 ? limitMs : overallJobLimitMs,
    overallJobLimitMs,
  );
  const deadlineAtMs = startedAtMs + clampedLimitMs;
  const identity = {
    sim_channel: "full_booking",
    mode: runMode,
    run_id: String(env.RUN_ID ?? ""),
    candidate_sha: String(env.CANDIDATE_SHA ?? ""),
  };
  const writer = createReceiptWriter({ identity, writeLine, maxBytes });

  if (checkCloudRunEnv) {
    const valid =
      /^\d+$/.test(identity.run_id) &&
      SHA40_RE.test(identity.candidate_sha) &&
      env.CLOUD_RUN_JOB === `voice-booking-${identity.run_id}` &&
      env.CLOUD_RUN_TASK_ATTEMPT === "0";
    if (!valid) {
      writer.fail("invalid_env");
      return { exitCode: 1, reason: "invalid_env", cleanup: null };
    }
  }

  let workDir;
  let childTmp;
  let dataDir;
  let child = null;
  let childExitCode = null;
  let deadlineHit = false;
  let deadlineReason = "overall_limit";
  let harnessCompleted = false;
  let rawReceipt = "";
  let pipeClosed = false;
  let oversized = false;
  let startError = null;
  let cleanup = {
    child_terminated: true,
    child_tree_cleared: true,
    postgres_stopped: true,
    temp_dir_removed: false,
  };

  const overallAbort = new AbortController();
  const onExternalAbort = () => {
    if (!deadlineHit) {
      deadlineHit = true;
      deadlineReason = "signal";
    }
    overallAbort.abort();
  };
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!deadlineHit) {
      deadlineHit = true;
      deadlineReason = "overall_limit";
    }
    overallAbort.abort();
  }, clampedLimitMs);

  let startupUnsettled = false;
  let failureCode = "workspace_failed";
  try {
    overallAbort.signal.throwIfAborted();
    workDir = mkdtempSync(join(env.TMPDIR || tmpdir(), "voice-pg-"));
    childTmp = join(workDir, "tmp");
    mkdirSync(childTmp, { mode: 0o700, recursive: true });
    dataDir = join(workDir, "data");
    writer.observe("startup", "postgres");
    failureCode = "postgres_start_failed";
    const pg = await boundedWait(
      startPostgres({
        workDir,
        childTmp,
        env,
        deadlineAtMs,
        signal: overallAbort.signal,
      }),
      shutdownGraceMs,
      overallAbort.signal,
    );
    startupUnsettled = pg === unsettled;
    if (pg?.dataDir) dataDir = pg.dataDir;
    if (!pg?.ok) {
      startError =
        pg?.reason ??
        (overallAbort.signal.aborted
          ? deadlineReason
          : "postgres_start_failed");
      if (overallAbort.signal.aborted) {
        if (!deadlineHit) {
          deadlineHit = true;
          deadlineReason = pg?.reason ?? deadlineReason;
        }
        writer.lockStage();
      }
    } else if (overallAbort.signal.aborted) {
      deadlineHit = true;
      writer.lockStage();
    } else {
      const childEnv = {
        ...env,
        TMPDIR: childTmp,
        VOICE_AUDIO_HOSTED_PG: "1",
        VOICE_AUDIO_PG_CONTROL_URL: pg.controlUrl,
        FULL_BOOKING_SUPERVISED: "1",
        FULL_BOOKING_DEADLINE_AT_MS: String(deadlineAtMs),
      };
      writer.observe("startup", "authorization");
      failureCode = "harness_start_failed";
      child = spawnHarness({ scriptPath: harnessScript, env: childEnv });
      failureCode = "incomplete";
      cleanup.child_terminated = false;
      cleanup.child_tree_cleared = false;

      if (child.on) {
        child.on("message", (msg) => writer.observeProgress(msg));
      }

      const fd3 = child.stdio?.[3];
      const pipeDone = fd3
        ? new Promise((resolvePipe) => {
            const chunks = [];
            let byteCount = 0;
            let pipeSettled = false;
            const onData = (chunk) => {
              if (pipeSettled) return;
              const buf = Buffer.isBuffer(chunk)
                ? chunk
                : Buffer.from(String(chunk));
              if (byteCount + buf.length > maxBytes) {
                oversized = true;
                byteCount = maxBytes + 1;
                return;
              }
              byteCount += buf.length;
              chunks.push(buf);
            };
            const finishPipe = (ok) => {
              if (pipeSettled) return;
              pipeSettled = true;
              fd3.off("data", onData);
              fd3.off("end", onEnd);
              fd3.off("close", onClose);
              fd3.off("error", onError);
              pipeClosed = ok;
              rawReceipt = ok ? Buffer.concat(chunks).toString("utf8") : "";
              resolvePipe();
            };
            const onEnd = () => finishPipe(true);
            const onClose = () => finishPipe(true);
            const onError = () => finishPipe(false);
            fd3.on("data", onData);
            fd3.once("end", onEnd);
            fd3.once("close", onClose);
            fd3.once("error", onError);
          })
        : Promise.resolve();

      const exitDone = new Promise((resolveExit) => {
        if (!child) return resolveExit(null);
        if (child.exitCode !== null || child.signalCode !== null)
          return resolveExit(child.exitCode);
        child.once("error", () => resolveExit(null));
        child.once("exit", (code) => resolveExit(code));
      });

      const abortedDone = new Promise((resolveAbort) => {
        if (overallAbort.signal.aborted) return resolveAbort("abort");
        overallAbort.signal.addEventListener(
          "abort",
          () => resolveAbort("abort"),
          {
            once: true,
          },
        );
      });

      const first = await Promise.race([
        exitDone.then((code) => ({ kind: "exit", code })),
        abortedDone.then(() => ({ kind: "abort" })),
      ]);

      if (first.kind === "abort") {
        deadlineHit = true;
        writer.lockStage();
      } else {
        childExitCode = first.code;
        // Wait briefly for fd 3 pipe to drain after leader exits; if a lingering
        // grandchild holds fd 3 open, tear down the process group in finally.
        let pipeTimer;
        const pipeRace = await Promise.race([
          pipeDone.then(() => "closed"),
          abortedDone.then(() => "abort"),
          new Promise((resolveWait) => {
            pipeTimer = setTimeout(() => resolveWait("pipe_timeout"), 2_000);
          }),
        ]);
        clearTimeout(pipeTimer);
        if (pipeRace === "abort") {
          deadlineHit = true;
          writer.lockStage();
        } else if (pipeRace === "closed") {
          harnessCompleted = true;
          writer.observe("cleanup", "cleanup");
        } else {
          // A grandchild kept fd 3 open after leader exit; kill group below.
          pipeClosed = false;
          harnessCompleted = true;
        }
      }
    }
  } catch {
    // Do not serialize child errors, filesystem paths, or environment values.
    startError = failureCode;
    writer.lockStage();
  } finally {
    clearTimeout(timer);
    try {
      if (child?.pid) {
        try {
          const termResult = await killProcessGroup(child.pid, {
            graceMs: deadlineHit
              ? shutdownGraceMs
              : Math.min(shutdownGraceMs, 1_000),
            killWaitMs: 5_000,
          });
          cleanup.child_tree_cleared = termResult.cleared;
          cleanup.child_terminated = termResult.cleared;
          if (child.exitCode !== null) childExitCode = child.exitCode;
        } catch {
          cleanup.child_tree_cleared = false;
          cleanup.child_terminated = false;
        }
      }

      // Never remove the cluster when startup or shutdown could still be using it.
      if (startupUnsettled) {
        cleanup.postgres_stopped = false;
      } else if (dataDir && existsSync(dataDir)) {
        try {
          cleanup.postgres_stopped =
            (await boundedWait(
              stopPostgres({
                dataDir,
                env: { ...env, TMPDIR: childTmp },
                timeoutMs: cleanupLimitMs,
              }),
              cleanupLimitMs,
            )) === true;
        } catch {
          cleanup.postgres_stopped = false;
        }
      }
      if (!workDir) {
        cleanup.temp_dir_removed = true;
      } else if (cleanup.child_tree_cleared && cleanup.postgres_stopped) {
        try {
          rmSync(workDir, { recursive: true, force: true });
          cleanup.temp_dir_removed = !existsSync(workDir);
        } catch {
          cleanup.temp_dir_removed = false;
        }
      }
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  let exitCode = 1;
  if (deadlineHit) {
    writer.fail(deadlineReason, { cleanup });
  } else if (startError) {
    writer.fail(startError, { cleanup });
  } else if (harnessCompleted) {
    const cleanupOk =
      cleanup.child_tree_cleared &&
      cleanup.postgres_stopped &&
      cleanup.temp_dir_removed;
    if (!cleanupOk) {
      writer.fail("cleanup_failed", { cleanup });
    } else {
      writer.finish(rawReceipt, pipeClosed, { oversized });
      exitCode = writer.getState().acceptedPass && childExitCode === 0 ? 0 : 1;
    }
  } else {
    writer.fail("incomplete", { cleanup });
  }

  return { exitCode, cleanup, state: writer.getState() };
}

async function runCli() {
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const { exitCode } = await superviseJob({ signal: ac.signal });
    process.exit(exitCode);
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  await runCli();
}
