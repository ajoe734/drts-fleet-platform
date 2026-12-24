#!/usr/bin/env node
/**
 * UV-EXEC-028-DEV-8: Offline reconciliation verifying whether an authorized
 * unattended-voice load batch actually reached target concurrency (N or 1.5N)
 * from independently signed carrier call-interval records.
 *
 * Usage:
 *   node operations/verification/unattended-voice-concurrency-reconciliation.mjs
 *     --expected-sha SHA --authorization-ref REF --load-multiplier <1|1.5>
 *     --hosted-authorization FILE --hosted-evidence FILE
 *     --carrier-records FILE --provider-records FILE
 *     --load-plan FILE --carrier-intervals FILE
 *     [--candidate ID] [--gcp-records FILE] [--human-records FILE]
 *
 * Required environment variables:
 *   Same six public verifier vars as unattended-voice-eval.mjs --mode reconcile:
 *     UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY
 *     UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY
 *     UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY
 *     UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY
 *     UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY
 *     UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY
 *   Plus two independent Ed25519 public keys (distinct from each other, from
 *   every registry source key, and from every other
 *   UNATTENDED_VOICE_*_PUBLIC_KEY env var):
 *     UNATTENDED_VOICE_LOAD_PLAN_PUBLIC_KEY
 *     UNATTENDED_VOICE_CARRIER_INTERVALS_PUBLIC_KEY
 *
 * Conservative target rounding policy:
 *   - At load_multiplier = 1, target concurrency is N.
 *   - At load_multiplier = 1.5, target concurrency is ceil(1.5 * N).
 *     This ceiling is a conservative interpretation so fractional burst
 *     targets are never rounded down.
 *
 * Interval & precision semantics:
 *   - Overlap is computed over half-open intervals [answered_at, ended_at);
 *     the ended_at instant is excluded so one call ending at t and another
 *     answered at t do NOT overlap.
 *   - Each call declares timestamp_precision_ms = P >= 0, interpreted
 *     conservatively as symmetric ±P ms uncertainty on both timestamps:
 *       * Lower-bound (guaranteed active): [answered_at + P, ended_at - P)
 *         (empty and excluded if answered_at + P >= ended_at - P)
 *       * Upper-bound (possibly active):   [answered_at - P, ended_at + P)
 *   - Widening P shrinks lower-bound intervals and expands upper-bound
 *     intervals, so peak_concurrency_lower is monotonically non-increasing
 *     and peak_concurrency_upper is monotonically non-decreasing; a signer
 *     widening precision can never make a batch easier to pass.
 *   - Verdict per candidate:
 *       * call_denominator < target  -> "insufficient_sample_size"
 *       * peak_concurrency_lower >= target -> "met"
 *       * peak_concurrency_upper < target  -> "not_met"
 *       * otherwise                  -> "unknown"
 *
 * Sustained duration policy:
 *   Existing project documents do not define how long target concurrency must
 *   be sustained. Cumulative milliseconds at or above target are reported
 *   faithfully (duration_at_target_lower_ms, duration_at_target_upper_ms) with
 *   minimum_sustained_duration_policy = "unspecified_no_threshold_applied";
 *   no threshold is invented.
 *
 * Candidate isolation & cross-candidate overlap:
 *   Different candidate profiles are evaluated strictly separately and never
 *   pooled to reach target concurrency. Cross-candidate overlap is emitted as
 *   informational reference only (counted_toward_target = false).
 *
 * Single-batch holdout limit:
 *   The current holdout dataset contains 30 scenarios per candidate, so a
 *   single batch can prove at most 30 concurrent calls. Whenever
 *   ceil(1.5 * N) > 30, UV-EXEC-028 must define an execution method separately.
 *
 * Offline boundary:
 *   stdout emits one de-identified JSON line only (no call IDs, batch IDs,
 *   file paths, or key material). Exit 0 means offline consistency only. This
 *   tool never grants live acceptance and does not register
 *   n_and_1_5n_load_results.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const LOAD_PLAN_KEY_ENV = "UNATTENDED_VOICE_LOAD_PLAN_PUBLIC_KEY";
const CARRIER_INTERVALS_KEY_ENV =
  "UNATTENDED_VOICE_CARRIER_INTERVALS_PUBLIC_KEY";
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENCY_N = 1_000_000_000;
const MAX_PRECISION_MS = 86_400_000;
const HOLDOUT_SINGLE_BATCH_MAX_CALLS = 30;
const OPAQUE_PATTERN = /^[A-Za-z0-9_:.~-]{1,128}$/;
const UNANSWERED_OUTCOMES = ["no_answer", "busy", "rejected", "failed"];
const ANSWER_OUTCOMES = new Set(["answered", ...UNANSWERED_OUTCOMES]);

class Refusal extends Error {
  constructor(code, status = "unverified") {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function requireEvidence(condition, code = "unverified_input") {
  if (!condition) throw new Refusal(code, "unverified");
}

const exactFields = (object, names) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));

const opaque = (value) =>
  typeof value === "string" && OPAQUE_PATTERN.test(value);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Each object member in valid JSON contributes one colon outside strings.
// JSON.parse collapses duplicate decoded keys within each object, so the
// surviving member count must equal the original count, including nested runs.
function parseJson(text) {
  let members = 0;
  const parsed = JSON.parse(text, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      members += Object.keys(value).length;
    return value;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  requireEvidence(members === 0, "duplicate_json_key");
  return parsed;
}

function readJson(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireEvidence(
      stat.isFile() && stat.size > 0 && stat.size <= MAX_JSON_BYTES,
      "invalid_input_file",
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    requireEvidence(offset === stat.size, "invalid_input_file");
    return parseJson(bytes.toString("utf8", 0, offset));
  } finally {
    fs.closeSync(fd);
  }
}

// Re-open only payloads pinned by the fresh verifier output. The digests are
// over raw envelope payload bytes, not re-serialized JSON or entire files.
function pinnedPayload(path, expectedSha256) {
  const envelope = readJson(path);
  requireEvidence(
    exactFields(envelope, ["payload", "signature"]) &&
      typeof envelope.payload === "string",
    "binding_mismatch",
  );
  const raw = Buffer.from(envelope.payload, "base64url");
  requireEvidence(
    raw.length > 0 &&
      raw.toString("base64url") === envelope.payload &&
      digest(raw) === expectedSha256,
    "binding_mismatch",
  );
  return parseJson(raw.toString("utf8"));
}

function publicKey(pem) {
  requireEvidence(
    typeof pem === "string" && pem.trim().length > 0,
    "missing_key",
  );
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new Refusal("invalid_key", "unverified");
  }
  requireEvidence(key.asymmetricKeyType === "ed25519", "invalid_key");
  return key;
}

function fingerprint(key) {
  return digest(key.export({ type: "spki", format: "der" }));
}

function timestamp(value) {
  requireEvidence(typeof value === "string", "invalid_timestamp");
  const time = Date.parse(value);
  requireEvidence(
    Number.isFinite(time) && new Date(time).toISOString() === value,
    "invalid_timestamp",
  );
  return time;
}

function verifySignedEnvelope(path, key, errorCode = "invalid_signature") {
  const envelope = readJson(path);
  requireEvidence(
    exactFields(envelope, ["payload", "signature"]) &&
      typeof envelope.payload === "string" &&
      typeof envelope.signature === "string",
    errorCode,
  );
  const raw = Buffer.from(envelope.payload, "base64url");
  const signature = Buffer.from(envelope.signature, "base64url");
  requireEvidence(
    raw.length > 0 &&
      raw.toString("base64url") === envelope.payload &&
      signature.length === 64 &&
      signature.toString("base64url") === envelope.signature &&
      verify(null, raw, key, signature),
    errorCode,
  );
  return {
    data: parseJson(raw.toString("utf8")),
    digest: digest(raw),
  };
}

function parseCli(argv) {
  const requiredBase = [
    "--expected-sha",
    "--authorization-ref",
    "--load-multiplier",
    "--hosted-authorization",
    "--hosted-evidence",
    "--carrier-records",
    "--provider-records",
  ];
  const required = [...requiredBase, "--load-plan", "--carrier-intervals"];
  const allowed = new Set([
    ...required,
    "--candidate",
    "--gcp-records",
    "--human-records",
  ]);
  requireEvidence(argv.length > 0 && argv.length % 2 === 0, "invalid_input");
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    requireEvidence(
      allowed.has(flag) &&
        !options.has(flag) &&
        typeof value === "string" &&
        value.trim().length > 0 &&
        !value.startsWith("--") &&
        value !== "-h",
      "invalid_input",
    );
    options.set(flag, value);
  }
  requireEvidence(
    requiredBase.every((flag) => options.has(flag)),
    "invalid_input",
  );
  requireEvidence(options.has("--load-plan"), "missing_load_plan");
  requireEvidence(
    options.has("--carrier-intervals"),
    "missing_carrier_intervals",
  );
  const rawLoad = options.get("--load-multiplier");
  requireEvidence(
    rawLoad === "1" || rawLoad === "1.5",
    "invalid_load_multiplier",
  );
  const loadMultiplier = Number(rawLoad);
  const loadPlanPath = options.get("--load-plan");
  const carrierIntervalsPath = options.get("--carrier-intervals");
  options.delete("--load-plan");
  options.delete("--carrier-intervals");
  return { options, loadMultiplier, loadPlanPath, carrierIntervalsPath };
}

function runHostedReconcile(options, loadMultiplier) {
  const env = {};
  for (const name of [
    "LIVE_AUTHORITY_PUBLIC_KEY",
    "HOSTED_EVIDENCE_PUBLIC_KEY",
    "PROVIDER_LEDGER_PUBLIC_KEY",
    "CARRIER_LEDGER_PUBLIC_KEY",
    "SOURCE_TRUST_ROOT_PUBLIC_KEY",
    "SOURCE_TRUST_REGISTRY",
  ]) {
    const key = `UNATTENDED_VOICE_${name}`;
    requireEvidence(process.env[key], "missing_verifier_env");
    env[key] = process.env[key];
  }
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-concurrency-check-"));
  try {
    const output = join(scratch, "verified.json");
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("./unattended-voice-eval.mjs", import.meta.url)),
        "--mode",
        "reconcile",
        "--dataset",
        "holdout",
        ...Array.from(options).flat(),
        "--output",
        output,
      ],
      { env, stdio: "ignore", timeout: 10_000 },
    );
    const result = readJson(output);
    requireEvidence(
      result.schema_version === 2 &&
        result.mode === "offline_reconciliation" &&
        result.evidence_class === "offline_source_receipt_reconciliation" &&
        result.synthetic_or_offline === true &&
        result.scoring_status === "offline_sources_reconciled" &&
        result.candidate_sha === options.get("--expected-sha") &&
        result.load_multiplier === loadMultiplier &&
        Array.isArray(result.verified_profile_ids) &&
        result.verified_profile_ids.length > 0,
      "verifier_failed",
    );
    const report = pinnedPayload(
      options.get("--hosted-evidence"),
      result.measurement_sha256,
    );
    pinnedPayload(
      options.get("--hosted-authorization"),
      result.authorization_sha256,
    );
    const registry = pinnedPayload(
      env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
      result.source_registry_sha256,
    );
    return { result, report, registry };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function loadIndependentKeys(registry) {
  const forbidden = new Set();
  for (const [name, pem] of Object.entries(process.env)) {
    if (
      /^UNATTENDED_VOICE_\w+_PUBLIC_KEY$/.test(name) &&
      name !== LOAD_PLAN_KEY_ENV &&
      name !== CARRIER_INTERVALS_KEY_ENV &&
      pem
    ) {
      forbidden.add(fingerprint(publicKey(pem)));
    }
  }
  for (const source of Object.values(registry.sources)) {
    forbidden.add(fingerprint(publicKey(source.public_key)));
  }

  const loadPlanKey = publicKey(process.env[LOAD_PLAN_KEY_ENV]);
  const loadPlanFp = fingerprint(loadPlanKey);
  requireEvidence(!forbidden.has(loadPlanFp), "duplicate_source_key");
  forbidden.add(loadPlanFp);

  const carrierIntervalsKey = publicKey(process.env[CARRIER_INTERVALS_KEY_ENV]);
  const carrierIntervalsFp = fingerprint(carrierIntervalsKey);
  requireEvidence(!forbidden.has(carrierIntervalsFp), "duplicate_source_key");

  return { loadPlanKey, carrierIntervalsKey };
}

function validateLoadPlan(plan, result, runStartedAt) {
  requireEvidence(
    exactFields(plan, [
      "schema_version",
      "evidence_class",
      "plan_id",
      "candidate_sha",
      "authorization_sha256",
      "run",
      "load_multiplier",
      "baseline_concurrency_n",
      "signed_at",
    ]) &&
      plan.schema_version === 1 &&
      plan.evidence_class === "offline_concurrency_load_plan" &&
      opaque(plan.plan_id) &&
      Number.isSafeInteger(plan.baseline_concurrency_n) &&
      plan.baseline_concurrency_n >= 1 &&
      plan.baseline_concurrency_n <= MAX_CONCURRENCY_N,
    "invalid_load_plan",
  );
  requireEvidence(
    plan.candidate_sha === result.candidate_sha &&
      plan.authorization_sha256 === result.authorization_sha256 &&
      isDeepStrictEqual(plan.run, result.run) &&
      plan.load_multiplier === result.load_multiplier,
    "binding_mismatch",
  );
  const signedAt = timestamp(plan.signed_at);
  requireEvidence(signedAt < runStartedAt, "load_plan_signed_after_run_start");
  const n = plan.baseline_concurrency_n;
  // Exact integer ceiling for 1.5 * N (conservative rounding).
  const targetConcurrency =
    result.load_multiplier === 1 ? n : Math.floor((n * 3 + 1) / 2);
  return { baselineConcurrencyN: n, targetConcurrency };
}

function validateCallTimestamps(call, runStartedAt, runFinishedAt) {
  const offeredAt = timestamp(call.offered_at);
  const endedAt = timestamp(call.ended_at);
  let answeredAt = null;
  if (call.answer_outcome === "answered") {
    requireEvidence(
      typeof call.answered_at === "string",
      "invalid_call_timestamps",
    );
    answeredAt = timestamp(call.answered_at);
    requireEvidence(
      offeredAt <= answeredAt && endedAt > answeredAt,
      "invalid_call_timestamps",
    );
  } else {
    requireEvidence(call.answered_at === null, "invalid_call_timestamps");
    requireEvidence(endedAt >= offeredAt, "invalid_call_timestamps");
  }
  requireEvidence(
    offeredAt >= runStartedAt &&
      offeredAt <= runFinishedAt &&
      endedAt >= runStartedAt &&
      endedAt <= runFinishedAt,
    "call_outside_report_window",
  );
  return { offeredAt, answeredAt, endedAt };
}

function validateCarrierIntervals(
  intervals,
  { result, report, registry, runStartedAt, runFinishedAt },
) {
  requireEvidence(
    exactFields(intervals, [
      "schema_version",
      "evidence_class",
      "export_id",
      "candidate_sha",
      "authorization_sha256",
      "run",
      "load_multiplier",
      "report_sha256",
      "source_registry_sha256",
      "captured_at",
      "batches",
    ]) &&
      intervals.schema_version === 1 &&
      intervals.evidence_class === "offline_carrier_call_intervals" &&
      opaque(intervals.export_id),
    "invalid_carrier_intervals",
  );
  requireEvidence(
    intervals.candidate_sha === result.candidate_sha &&
      intervals.authorization_sha256 === result.authorization_sha256 &&
      isDeepStrictEqual(intervals.run, result.run) &&
      intervals.load_multiplier === result.load_multiplier &&
      intervals.report_sha256 === result.measurement_sha256 &&
      intervals.source_registry_sha256 === result.source_registry_sha256,
    "binding_mismatch",
  );
  const capturedAt = timestamp(intervals.captured_at);
  requireEvidence(
    capturedAt >= runFinishedAt && capturedAt <= Date.now(),
    "invalid_capture_window",
  );

  const verifiedIds = new Set(result.verified_profile_ids);
  requireEvidence(
    Array.isArray(intervals.batches) &&
      intervals.batches.length === verifiedIds.size,
    "call_denominator_mismatch",
  );

  const seenCandidates = new Set();
  const seenCallsGlobal = new Set();
  const normalizedBatches = [];

  for (const batch of intervals.batches) {
    requireEvidence(
      exactFields(batch, [
        "candidate_id",
        "batch_id",
        "runtime_profile_sha256",
        "measurement_sha256",
        "calls",
      ]) &&
        verifiedIds.has(batch.candidate_id) &&
        !seenCandidates.has(batch.candidate_id),
      "call_denominator_mismatch",
    );
    seenCandidates.add(batch.candidate_id);

    const registryBatch = registry.batches.find(
      (b) => b.candidate_id === batch.candidate_id,
    );
    const resultProfile = result.profiles.find(
      (p) => p.candidate_id === batch.candidate_id,
    );
    const reportProfile = report.profiles.find(
      (p) => p.candidate_id === batch.candidate_id,
    );
    requireEvidence(
      registryBatch &&
        resultProfile &&
        reportProfile &&
        batch.batch_id === registryBatch.batch_id &&
        batch.runtime_profile_sha256 === registryBatch.runtime_profile_sha256 &&
        batch.measurement_sha256 === registryBatch.measurement_sha256 &&
        ["carrier", "provider"].every(
          (role) =>
            resultProfile.sources[role].status === "reconciled" &&
            resultProfile.sources[role].call_denominator ===
              registryBatch.calls.length,
        ),
      "binding_mismatch",
    );

    const expectedCalls = new Map(
      registryBatch.calls.map((c) => [c.call_id, c]),
    );
    requireEvidence(
      Array.isArray(batch.calls) && batch.calls.length === expectedCalls.size,
      "call_denominator_mismatch",
    );

    const measuredCases = new Map(
      reportProfile.cases.map((c) => [c.scenario_id, c]),
    );
    const seenBatchCalls = new Set();
    const normalizedCalls = [];

    for (const call of batch.calls) {
      requireEvidence(
        exactFields(call, [
          "call_id",
          "scenario_id",
          "answer_outcome",
          "offered_at",
          "answered_at",
          "ended_at",
          "timestamp_precision_ms",
        ]),
        "invalid_carrier_intervals",
      );
      const registered = expectedCalls.get(call.call_id);
      requireEvidence(
        registered &&
          !seenBatchCalls.has(call.call_id) &&
          !seenCallsGlobal.has(call.call_id) &&
          call.scenario_id === registered.scenario_id,
        "call_denominator_mismatch",
      );
      seenBatchCalls.add(call.call_id);
      seenCallsGlobal.add(call.call_id);

      requireEvidence(
        ANSWER_OUTCOMES.has(call.answer_outcome),
        "invalid_carrier_intervals",
      );
      const precisionMs = call.timestamp_precision_ms;
      requireEvidence(
        Number.isSafeInteger(precisionMs) &&
          precisionMs >= 0 &&
          precisionMs <= MAX_PRECISION_MS,
        "invalid_precision",
      );
      const { answeredAt, endedAt } = validateCallTimestamps(
        call,
        runStartedAt,
        runFinishedAt,
      );
      const measured = measuredCases.get(call.scenario_id);
      requireEvidence(measured !== undefined, "binding_mismatch");

      normalizedCalls.push({
        answerOutcome: call.answer_outcome,
        answeredAt,
        endedAt,
        precisionMs,
        reportedOutcome: measured.outcome,
      });
    }

    normalizedBatches.push({
      candidateId: batch.candidate_id,
      calls: normalizedCalls,
    });
  }

  normalizedBatches.sort((a, b) => a.candidateId.localeCompare(b.candidateId));
  return normalizedBatches;
}

// Half-open [start, end) sweep-line. End events (-1) are processed together
// with start events (+1) sharing the exact same timestamp before recording
// peak concurrency or accumulating duration at target, so touching intervals
// [a, t) and [t, b) never overlap.
function sweepIntervals(intervals, target) {
  const events = [];
  for (const interval of intervals) {
    if (interval.start < interval.end) {
      events.push({ time: interval.start, delta: 1 });
      events.push({ time: interval.end, delta: -1 });
    }
  }
  events.sort((a, b) => a.time - b.time || a.delta - b.delta);

  let active = 0;
  let peak = 0;
  let durationAtTargetMs = 0;
  let i = 0;
  while (i < events.length) {
    const t = events[i].time;
    while (i < events.length && events[i].time === t) {
      active += events[i].delta;
      i++;
    }
    if (active > peak) peak = active;
    if (i < events.length && active >= target) {
      durationAtTargetMs += events[i].time - t;
    }
  }
  return { peak, durationAtTargetMs };
}

function sweepCrossCandidate(taggedIntervals, candidateCount) {
  const events = [];
  for (const interval of taggedIntervals) {
    if (interval.start < interval.end) {
      events.push({
        time: interval.start,
        delta: 1,
        candidateIndex: interval.candidateIndex,
      });
      events.push({
        time: interval.end,
        delta: -1,
        candidateIndex: interval.candidateIndex,
      });
    }
  }
  events.sort((a, b) => a.time - b.time || a.delta - b.delta);

  const perCandidateActive = new Array(candidateCount).fill(0);
  let totalActive = 0;
  let activeCandidateCount = 0;
  let combinedPeak = 0;
  let simultaneousMs = 0;
  let i = 0;
  while (i < events.length) {
    const t = events[i].time;
    while (i < events.length && events[i].time === t) {
      const event = events[i];
      totalActive += event.delta;
      const prev = perCandidateActive[event.candidateIndex];
      const next = prev + event.delta;
      perCandidateActive[event.candidateIndex] = next;
      if (prev === 0 && next === 1) activeCandidateCount++;
      else if (prev === 1 && next === 0) activeCandidateCount--;
      i++;
    }
    if (totalActive > combinedPeak) combinedPeak = totalActive;
    if (i < events.length && activeCandidateCount >= 2) {
      simultaneousMs += events[i].time - t;
    }
  }
  return { combinedPeak, simultaneousMs };
}

function reconcileConcurrency(context, output) {
  const {
    result,
    report,
    registry,
    loadPlanKey,
    carrierIntervalsKey,
    loadPlanPath,
    carrierIntervalsPath,
  } = context;

  const runStartedAt = timestamp(report.started_at);
  const runFinishedAt = timestamp(report.finished_at);
  requireEvidence(runFinishedAt >= runStartedAt, "invalid_timestamp");

  const planEnvelope = verifySignedEnvelope(
    loadPlanPath,
    loadPlanKey,
    "invalid_signature",
  );
  const { baselineConcurrencyN, targetConcurrency } = validateLoadPlan(
    planEnvelope.data,
    result,
    runStartedAt,
  );

  const intervalsEnvelope = verifySignedEnvelope(
    carrierIntervalsPath,
    carrierIntervalsKey,
    "invalid_signature",
  );
  const batches = validateCarrierIntervals(intervalsEnvelope.data, {
    result,
    report,
    registry,
    runStartedAt,
    runFinishedAt,
  });

  const crossLowerTagged = [];
  const crossUpperTagged = [];

  const profiles = batches.map((batch, candidateIndex) => {
    const lowerIntervals = [];
    const upperIntervals = [];
    const unansweredCounts = {
      no_answer: 0,
      busy: 0,
      rejected: 0,
      failed: 0,
      total: 0,
    };
    let answeredCount = 0;
    let maxDeclaredPrecisionMs = 0;
    let bookedUnansweredInconsistencies = 0;

    for (const call of batch.calls) {
      if (call.precisionMs > maxDeclaredPrecisionMs) {
        maxDeclaredPrecisionMs = call.precisionMs;
      }
      if (call.answerOutcome === "answered") {
        answeredCount++;
        const lowerStart = call.answeredAt + call.precisionMs;
        const lowerEnd = call.endedAt - call.precisionMs;
        if (lowerStart < lowerEnd) {
          const interval = { start: lowerStart, end: lowerEnd };
          lowerIntervals.push(interval);
          crossLowerTagged.push({ ...interval, candidateIndex });
        }
        const upperInterval = {
          start: call.answeredAt - call.precisionMs,
          end: call.endedAt + call.precisionMs,
        };
        upperIntervals.push(upperInterval);
        crossUpperTagged.push({ ...upperInterval, candidateIndex });
      } else {
        unansweredCounts[call.answerOutcome]++;
        unansweredCounts.total++;
        if (call.reportedOutcome === "booked") {
          bookedUnansweredInconsistencies++;
        }
      }
    }

    const callDenominator = batch.calls.length;
    const sampleSufficient = callDenominator >= targetConcurrency;
    const lower = sweepIntervals(lowerIntervals, targetConcurrency);
    const upper = sweepIntervals(upperIntervals, targetConcurrency);

    let concurrencyVerdict;
    if (!sampleSufficient) {
      concurrencyVerdict = "insufficient_sample_size";
    } else if (lower.peak >= targetConcurrency) {
      concurrencyVerdict = "met";
    } else if (upper.peak < targetConcurrency) {
      concurrencyVerdict = "not_met";
    } else {
      concurrencyVerdict = "unknown";
    }

    let profileStatus;
    if (!sampleSufficient) {
      profileStatus = "unverified";
    } else if (bookedUnansweredInconsistencies > 0) {
      profileStatus = "inconsistent";
    } else if (concurrencyVerdict === "met") {
      profileStatus = "consistent";
    } else if (concurrencyVerdict === "not_met") {
      profileStatus = "inconsistent";
    } else {
      profileStatus = "unknown";
    }

    return {
      candidate_id: batch.candidateId,
      call_denominator: callDenominator,
      target_concurrency: targetConcurrency,
      sample_sufficient: sampleSufficient,
      answered_count: answeredCount,
      unanswered_counts: unansweredCounts,
      max_declared_precision_ms: maxDeclaredPrecisionMs,
      peak_concurrency_lower: lower.peak,
      peak_concurrency_upper: upper.peak,
      duration_at_target_lower_ms: lower.durationAtTargetMs,
      duration_at_target_upper_ms: upper.durationAtTargetMs,
      minimum_sustained_duration_rule: "unspecified",
      booked_unanswered_inconsistencies: bookedUnansweredInconsistencies,
      concurrency_verdict: concurrencyVerdict,
      status: profileStatus,
    };
  });

  const crossLower = sweepCrossCandidate(crossLowerTagged, profiles.length);
  const crossUpper = sweepCrossCandidate(crossUpperTagged, profiles.length);

  output.candidate_sha = result.candidate_sha;
  output.load_multiplier = result.load_multiplier;
  output.baseline_concurrency_n = baselineConcurrencyN;
  output.target_concurrency = targetConcurrency;
  output.load_plan_sha256 = planEnvelope.digest;
  output.carrier_intervals_sha256 = intervalsEnvelope.digest;
  output.profiles = profiles;
  output.cross_candidate_overlap_reference = {
    counted_toward_target: false,
    candidate_count: profiles.length,
    combined_peak_concurrency_lower: crossLower.combinedPeak,
    combined_peak_concurrency_upper: crossUpper.combinedPeak,
    cross_candidate_simultaneous_lower_ms: crossLower.simultaneousMs,
    cross_candidate_simultaneous_upper_ms: crossUpper.simultaneousMs,
  };

  if (profiles.some((p) => !p.sample_sufficient)) {
    output.status = "unverified";
    output.concurrency_verdict = "insufficient_sample_size";
    output.reason = "insufficient_sample_size";
    return;
  }

  if (profiles.some((p) => p.concurrency_verdict === "not_met")) {
    output.concurrency_verdict = "not_met";
  } else if (profiles.some((p) => p.concurrency_verdict === "unknown")) {
    output.concurrency_verdict = "unknown";
  } else {
    output.concurrency_verdict = "met";
  }

  if (profiles.some((p) => p.booked_unanswered_inconsistencies > 0)) {
    output.status = "inconsistent";
    output.reason = "unanswered_call_booked";
  } else if (output.concurrency_verdict === "not_met") {
    output.status = "inconsistent";
    output.reason = "concurrency_target_not_met";
  } else if (output.concurrency_verdict === "unknown") {
    output.status = "unknown";
    output.reason = "precision_insufficient_for_target";
  } else {
    output.status = "consistent";
    output.reason = null;
  }
}

const output = {
  mode: "offline_concurrency_reconciliation",
  evidence_class: "offline_carrier_concurrency_reconciliation",
  synthetic_or_offline: true,
  live_acceptance_granted: false,
  registers_acceptance_keys: [],
  n_and_1_5n_load_results: "pending",
  target_rounding_policy: "conservative_ceil_1_5n",
  interval_semantics: "half_open_answered_to_ended",
  precision_bound_policy: "symmetric_plus_minus_declared_precision_ms",
  minimum_sustained_duration_policy: "unspecified_no_threshold_applied",
  holdout_single_batch_max_calls: HOLDOUT_SINGLE_BATCH_MAX_CALLS,
  notice:
    "Offline consistency only; does not grant live acceptance or register n_and_1_5n_load_results. Holdout has 30 calls per candidate; when ceil(1.5 * N) > 30, UV-EXEC-028 must define an execution method separately.",
  status: "unverified",
  concurrency_verdict: "unverified",
  reason: "unverified_input",
};

try {
  const { options, loadMultiplier, loadPlanPath, carrierIntervalsPath } =
    parseCli(process.argv.slice(2));
  const { result, report, registry } = runHostedReconcile(
    options,
    loadMultiplier,
  );
  const { loadPlanKey, carrierIntervalsKey } = loadIndependentKeys(registry);
  reconcileConcurrency(
    {
      result,
      report,
      registry,
      loadPlanKey,
      carrierIntervalsKey,
      loadPlanPath,
      carrierIntervalsPath,
    },
    output,
  );
} catch (error) {
  // Never reflect input data, file paths, keys, call IDs, or verifier errors.
  output.status = "unverified";
  output.concurrency_verdict = "unverified";
  output.reason = error instanceof Refusal ? error.code : "verification_failed";
}

console.log(JSON.stringify(output));
if (output.status !== "consistent") process.exitCode = 1;
