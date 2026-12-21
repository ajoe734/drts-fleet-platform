#!/usr/bin/env node
/**
 * UV-EXEC-028 per_language_holdout_results / same_scenario_provider_comparison
 * Run once per signed evaluation, with eval's public pins and
 * UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY. Supply one group as in #4207:
 *
 *   --input EVAL_OUTPUT --expected-sha SHA --authorization-ref REF
 *   --load-multiplier N --hosted-authorization FILE --hosted-evidence FILE
 *   --carrier-records FILE --provider-records FILE
 *   [--gcp-records FILE] [--human-records FILE]
 *
 * Check all approved profiles together. The saved v2 verification or
 * reconciliation must match eval's fresh check. Counts partition each
 * language into source-backed samples (actual), missing and unknown.
 * Exit 0 means complete offline scenario/audio pairs by language only.
 * Independent annotations and live PSTN acceptance remain with UV-EXEC-028.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const required = [
  "--input",
  "--expected-sha",
  "--authorization-ref",
  "--load-multiplier",
  "--hosted-authorization",
  "--hosted-evidence",
];
const allowed = new Set([
  ...required,
  "--candidate",
  "--carrier-records",
  "--provider-records",
  "--gcp-records",
  "--human-records",
]);

function requireEvidence(condition) {
  if (!condition) throw new Error("Unverified input");
}

function parseArgs(argv) {
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i],
      value = argv[i + 1];
    requireEvidence(
      allowed.has(flag) &&
        !options.has(flag) &&
        value?.trim() &&
        !value.startsWith("--") &&
        value !== "-h",
    );
    options.set(flag, value);
  }
  requireEvidence(required.every((flag) => options.has(flag)));
  requireEvidence(
    !options.has("--candidate") || options.get("--candidate") === "all",
  );
  return options;
}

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
  requireEvidence(members === 0);
  return parsed;
}

function readJson(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireEvidence(
      stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024,
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    requireEvidence(offset === stat.size);
    return parseJson(bytes.toString("utf8", 0, offset));
  } finally {
    fs.closeSync(fd);
  }
}

// Re-open only payloads pinned by the fresh verifier output. The digests
// are over raw envelope payload bytes, not re-serialized JSON or entire files.
function pinnedPayload(path, expected) {
  const raw = Buffer.from(readJson(path).payload, "base64url");
  requireEvidence(createHash("sha256").update(raw).digest("hex") === expected);
  return parseJson(raw.toString("utf8"));
}

// Only eval checks signatures, holdout/policy pins, unique profiles, cases,
// batch-to-call mapping and both independent usage ledgers. The input file
// cannot choose a command, mode, output path, trust root or signing keys.
function recheck(options) {
  const env = {};
  for (const name of [
    "LIVE_AUTHORITY_PUBLIC_KEY",
    "HOSTED_EVIDENCE_PUBLIC_KEY",
    "CARRIER_LEDGER_PUBLIC_KEY",
    "PROVIDER_LEDGER_PUBLIC_KEY",
    "SOURCE_TRUST_ROOT_PUBLIC_KEY",
    "SOURCE_TRUST_REGISTRY",
  ]) {
    const key = "UNATTENDED_VOICE_" + name;
    if (process.env[key]) env[key] = process.env[key];
  }
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-language-"));
  try {
    const output = join(scratch, "result.json");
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
      { env, stdio: "ignore", timeout: 10000 },
    );
    const result = readJson(output);
    requireEvidence(
      result.schema_version === 2 &&
        result.load_multiplier === Number(options.get("--load-multiplier")) &&
        result.mode === "offline_reconciliation" &&
        result.evidence_class === "offline_source_receipt_reconciliation" &&
        result.synthetic_or_offline === true,
    );
    return result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Compare the entire saved output, including its provenance. A hosted
// verification ends before reconcileSourceReceipts and has fewer fields.
function matchesSaved(saved, result) {
  if (saved.mode !== "evidence_verification")
    return isDeepStrictEqual(saved, result);
  const fields = [
    "schema_version",
    "candidate_sha",
    "environment",
    "run",
    "load_multiplier",
    "holdout_sha256",
    "policy_sha256",
    "input_manifest_sha256",
    "authorization_sha256",
    "measurement_sha256",
    "verified_profile_ids",
  ];
  return isDeepStrictEqual(saved, {
    ...Object.fromEntries(fields.map((key) => [key, result[key]])),
    mode: "evidence_verification",
    evidence_class: "verified_hosted_envelope",
    scoring_status: "pending_source_verification",
  });
}

function readHoldout() {
  const bytes = fs.readFileSync(
    new URL(
      "../../tests/fixtures/unattended-voice/holdout.json",
      import.meta.url,
    ),
  );
  const { scenarios } = parseJson(bytes.toString("utf8"));
  const supported = new Set(["zh-TW", "nan-TW", "hak-TW", "en-mixed"]);
  const languages = new Map();
  const seen = new Set();
  for (const { id, language } of scenarios) {
    requireEvidence(!seen.has(id) && supported.has(language));
    seen.add(id);
    if (!languages.has(language)) languages.set(language, []);
    languages.get(language).push(id);
  }
  requireEvidence(languages.size === supported.size);
  return {
    hash: createHash("sha256").update(bytes).digest("hex"),
    languages: [...languages.entries()].sort(([a], [b]) => a.localeCompare(b)),
  };
}

// Eval v2 requires the catalog pin on exactly the native speech-to-speech
// profiles. The isolated direct SIP PoC cannot fill the native slot (#4148).
// Re-open all three pinned payloads as in #4207. In particular, a duplicate
// JSON member must not silently change which scenario a signed case names.
// Batch and call identifiers stay private.
function readProfiles(options, result) {
  const approval = pinnedPayload(
    options.get("--hosted-authorization"),
    result.authorization_sha256,
  );
  const report = pinnedPayload(
    options.get("--hosted-evidence"),
    result.measurement_sha256,
  );
  const sourced = result.scoring_status === "offline_sources_reconciled";
  const registry = sourced
    ? pinnedPayload(
        process.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
        result.source_registry_sha256,
      )
    : null;
  return [...result.verified_profile_ids].sort().map((id) => {
    const profile = approval.profiles.find((p) => p.id === id);
    const role =
      id === "twm_llm_twm"
        ? "twm"
        : Object.hasOwn(profile, "tool_catalog_sha256")
          ? "native"
          : "direct_sip";
    if (!sourced) return { id, role, samples: null };

    const { cases } = report.profiles.find((p) => p.candidate_id === id);
    const { calls } = registry.batches.find(
      (batch) => batch.candidate_id === id,
    );
    const { sources } = result.profiles.find((p) => p.candidate_id === id);
    const samples = new Map(
      cases.map((entry) => [entry.scenario_id, entry.input_audio_sha256]),
    );
    requireEvidence(
      samples.size === cases.length &&
        samples.size === calls.length &&
        calls.every(
          (call) => samples.get(call.scenario_id) === call.input_audio_sha256,
        ) &&
        ["carrier", "provider"].every(
          (key) =>
            sources[key].status === "reconciled" &&
            sources[key].call_denominator === samples.size,
        ),
    );
    return { id, role, samples };
  });
}

// One profile counts distinct samples. Two count only matching scenario
// and audio pairs. With no trusted profiles, only local denominators remain.
function coverage(languages, ...profiles) {
  const absent = profiles.some((profile) => !profile);
  const verified = profiles.length > 0 && profiles.every((p) => p?.samples);
  return Object.fromEntries(
    languages.map(([language, ids]) => {
      const expected = ids.length;
      const unknown = absent || verified ? 0 : expected;
      const actual = verified
        ? ids.filter((id) => {
            const audio = profiles[0].samples.get(id);
            return (
              audio !== undefined &&
              profiles.every((p) => p.samples.get(id) === audio)
            );
          }).length
        : 0;
      return [
        language,
        { expected, actual, missing: expected - actual - unknown, unknown },
      ];
    }),
  );
}

function summarize(languages, profiles) {
  const twm = profiles.find((p) => p.role === "twm");
  const natives = profiles.filter((p) => p.role === "native");
  const missing_roles = [];
  if (!twm) missing_roles.push("twm");
  if (!natives.length) missing_roles.push("native");
  const pairs = (natives.length ? natives : [null]).map((native) => ({
    twm_id: twm?.id ?? null,
    native_id: native?.id ?? null,
    languages: coverage(languages, twm, native),
  }));
  return {
    profiles: profiles.map((profile) => ({
      candidate_id: profile.id,
      role: profile.role,
      languages: coverage(languages, profile),
    })),
    missing_roles,
    pairs,
    sample_coverage_complete: pairs.every((pair) =>
      Object.values(pair.languages).every((row) => row.actual === row.expected),
    ),
  };
}

const output = {
  mode: "offline_language_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  // Neither the holdout language, AC tags, text, nor audio identifiers
  // independently label these conditions in the current hosted contract.
  annotations: {
    accent: "unknown",
    pure_hakka_entry: "unknown",
    background_speech: "unknown",
  },
  sample_coverage_complete: false,
  status: "unverified",
};
let holdout;
try {
  holdout = readHoldout();
  output.holdout_sha256 = holdout.hash;
  const options = parseArgs(process.argv.slice(2));
  const saved = readJson(options.get("--input"));
  options.delete("--input");
  output.missing_sources = ["carrier", "provider", "gcp", "human"].filter(
    (role) => !options.has(`--${role}-records`),
  );
  if (!process.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY)
    output.missing_sources.push("source_registry");
  if (!process.env.UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY)
    output.missing_sources.push("source_trust_root");
  const result = recheck(options);
  requireEvidence(result.holdout_sha256 === holdout.hash);
  if (!matchesSaved(saved, result)) {
    output.reason = "output_mismatch";
  } else {
    const profiles = readProfiles(options, result);
    Object.assign(output, {
      candidate_sha: result.candidate_sha,
      input_manifest_sha256: result.input_manifest_sha256,
      load_multiplier: result.load_multiplier,
      status: result.scoring_status,
      ...summarize(holdout.languages, profiles),
    });
  }
} catch {
  // Never expose verifier diagnostics, paths, received payloads or key material.
  output.reason = "verification_failed";
}
if (holdout && output.status === "unverified")
  output.unverified_languages = coverage(holdout.languages);
console.log(JSON.stringify(output));
if (!output.sample_coverage_complete) process.exitCode = 1;
