#!/usr/bin/env node
/**
 * UV-EXEC-028 / UV-AC-031: compare inputs only, before live load analysis.
 * Supply TWO groups in either order, each starting with --input FILE:
 *
 *   --input EVAL_OUTPUT --expected-sha SHA --authorization-ref REF
 *   --load-multiplier 1 --hosted-authorization FILE --hosted-evidence FILE
 *   --carrier-records FILE --provider-records FILE [--candidate ID]
 *   [--gcp-records FILE] [--human-records FILE]
 *
 * Use 1.5 for the other group. Supply eval's public verifier pins and set
 * UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_N and
 * UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_BURST to the respective registries.
 * Each saved v2 verification or reconciliation output must agree with a
 * fresh offline check. Only the latter's source bindings can establish
 * sample coverage. Missing carrier/provider receipts leave it unverified.
 * Require distinct run IDs (attempts alone do not suffice) at the same
 * workflow revision. Batch and call IDs are scoped to each registry, so
 * join across runs on approved profile and scenario/audio, never call ID.
 *
 * stdout only. Exit 0 means comparable offline inputs. Neither the declared
 * multiplier nor the presence of reported timings proves actual concurrency,
 * PSTN execution, correct outcomes or degradation. All remain with UV-EXEC-028.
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
const timingFields = ["first_audio_ms", "barge_in_ms", "reconnect_ms"];
const shared = [
  "schema_version",
  "candidate_sha",
  "environment",
  "holdout_sha256",
  "policy_sha256",
  "input_manifest_sha256",
];

function requireEvidence(condition) {
  if (!condition) throw new Error("Unverified input");
}

function groups(argv) {
  const inputs = [];
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i],
      value = argv[i + 1];
    if (flag === "--input") inputs.push(new Map());
    const current = inputs.at(-1);
    requireEvidence(
      current &&
        inputs.length <= 2 &&
        allowed.has(flag) &&
        !current.has(flag) &&
        value?.trim() &&
        !value.startsWith("--") &&
        value !== "-h",
    );
    current.set(flag, value);
  }
  return inputs;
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
function recheck(options, load, missing) {
  const env = {};
  for (const name of [
    "LIVE_AUTHORITY_PUBLIC_KEY",
    "HOSTED_EVIDENCE_PUBLIC_KEY",
    "CARRIER_LEDGER_PUBLIC_KEY",
    "PROVIDER_LEDGER_PUBLIC_KEY",
    "SOURCE_TRUST_ROOT_PUBLIC_KEY",
  ]) {
    const key = "UNATTENDED_VOICE_" + name;
    if (process.env[key]) env[key] = process.env[key];
    else missing.push(key);
  }
  const registry =
    process.env[
      "UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY_" + (load === 1 ? "N" : "BURST")
    ];
  if (registry) env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY = registry;
  else missing.push("source_registry");
  for (const flag of ["--carrier-records", "--provider-records"]) {
    if (!options.has(flag)) missing.push(flag);
  }
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-load-pair-"));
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
        result.load_multiplier === load &&
        result.mode === "offline_reconciliation" &&
        result.evidence_class === "offline_source_receipt_reconciliation" &&
        result.synthetic_or_offline === true,
    );
    return { result, registry };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function select(object, fields) {
  return Object.fromEntries(fields.map((key) => [key, object[key]]));
}

function checkRun(options) {
  const load = Number(options.get("--load-multiplier"));
  const requested = [1, 1.5].includes(load) ? load : null;
  const missing = required.filter((key) => !options.has(key));
  const failure = { requested_load: requested, status: "unverified", missing };
  if (missing.length || !requested)
    return {
      summary: {
        ...failure,
        reason: missing.length ? "missing_arguments" : "invalid_load",
      },
    };
  try {
    const saved = readJson(options.get("--input"));
    options.delete("--input");
    const { result, registry } = recheck(options, load, missing);
    const provenance = select(result, [
      ...shared,
      "load_multiplier",
      "run",
      "authorization_sha256",
      "measurement_sha256",
      "verified_profile_ids",
    ]);
    // Hosted verification stops before receipt reconciliation. Compare its
    // exact projection, never accept its mode as proof of hosted execution.
    const expected =
      saved.mode === "evidence_verification"
        ? {
            ...provenance,
            mode: "evidence_verification",
            evidence_class: "verified_hosted_envelope",
            scoring_status: "pending_source_verification",
          }
        : result;
    if (!isDeepStrictEqual(saved, expected))
      return { summary: { ...failure, reason: "output_mismatch" } };

    const sourced = result.scoring_status === "offline_sources_reconciled";
    const summary = {
      ...provenance,
      source_registry_sha256: result.source_registry_sha256 ?? null,
      status: sourced
        ? "offline_sources_reconciled"
        : "pending_source_verification",
      missing: result.missing_sources ?? [],
      input_mode: saved.mode,
    };
    // Retain verified IDs with unknown coverage when receipts are absent.
    if (!sourced) {
      return {
        summary,
        profiles: new Map(result.verified_profile_ids.map((id) => [id, null])),
      };
    }

    return { summary, profiles: readProfiles(options, result, registry) };
  } catch {
    // Never echo verifier errors, file paths, call IDs or key material.
    return { summary: { ...failure, reason: "verification_failed" } };
  }
}

function readProfiles(options, result, registry) {
  const approval = pinnedPayload(
    options.get("--hosted-authorization"),
    result.authorization_sha256,
  );
  const report = pinnedPayload(
    options.get("--hosted-evidence"),
    result.measurement_sha256,
  );
  const batches = pinnedPayload(
    registry,
    result.source_registry_sha256,
  ).batches;
  const profiles = new Map();
  for (const id of result.verified_profile_ids) {
    const approved = approval.profiles.find((p) => p.id === id);
    const measured = report.profiles.find((p) => p.candidate_id === id);
    const batch = batches.find((p) => p.candidate_id === id);
    const { sources } = result.profiles.find((p) => p.candidate_id === id);
    const cases = new Map(measured.cases.map((c) => [c.scenario_id, c]));
    requireEvidence(
      cases.size > 0 &&
        ["carrier", "provider"].every(
          (role) =>
            sources[role].status === "reconciled" &&
            sources[role].call_denominator === cases.size,
        ),
    );
    profiles.set(id, {
      approved,
      cases,
      coverage: {
        ...approved,
        measurement_sha256: batch.measurement_sha256,
        sample_count: cases.size,
        reported_sample_counts: Object.fromEntries(
          timingFields.map((field) => [
            field,
            measured.cases.filter((c) => c[field] !== null).length,
          ]),
        ),
        missing_sources: Object.keys(sources).filter(
          (role) => sources[role].status === "missing",
        ),
      },
    });
  }
  return profiles;
}

function compare(a, b) {
  if (a == null || b == null) return "unknown";
  return isDeepStrictEqual(a, b) ? "match" : "mismatch";
}

function union(a, b) {
  return [...new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])].sort();
}

function reported(entry) {
  if (!entry) return null;
  return timingFields.filter((field) => entry[field] !== null);
}

function compareProfile(id, n, burst) {
  // Report availability, never metric values. Null is not a zero-latency
  // observation. Missing optional timings do not change the input manifest.
  const samples = union(n?.cases, burst?.cases).map((scenario_id) => {
    const left = n?.cases.get(scenario_id),
      right = burst?.cases.get(scenario_id);

    return {
      scenario_id,
      input_audio_sha256: compare(
        left?.input_audio_sha256,
        right?.input_audio_sha256,
      ),
      n_reported: reported(left),
      burst_reported: reported(right),
    };
  });
  const profile = compare(n?.approved, burst?.approved);
  return {
    candidate_id: id,
    profile,
    n: n?.coverage ?? null,
    burst: burst?.coverage ?? null,
    samples,
    status:
      !n || !burst
        ? "unknown"
        : profile === "match" &&
            samples.every((s) => s.input_audio_sha256 === "match")
          ? "match"
          : "mismatch",
  };
}

function reconcile(inputs) {
  const checked = inputs.map(checkRun);
  const runs = checked
    .map((c) => c.summary)
    .sort(
      (a, b) =>
        (a.load_multiplier ?? a.requested_load) -
          (b.load_multiplier ?? b.requested_load) ||
        JSON.stringify(a).localeCompare(JSON.stringify(b)),
    );
  const unique = (load) => {
    const matches = checked.filter((c) => c.summary.load_multiplier === load);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const n = unique(1),
    burst = unique(1.5);
  const left = n?.summary,
    right = burst?.summary;
  const checks = Object.fromEntries(
    shared.map((key) => [key, compare(left?.[key], right?.[key])]),
  );
  checks.workflow_sha = compare(
    left?.run.workflow_sha,
    right?.run.workflow_sha,
  );
  // A rerun of a single GitHub run is not a second independent run.
  const distinct_runs =
    left && right ? left.run.run_id !== right.run.run_id : null;
  const profiles = union(n?.profiles, burst?.profiles).map((id) =>
    compareProfile(id, n?.profiles?.get(id), burst?.profiles?.get(id)),
  );
  const comparable =
    distinct_runs === true &&
    Object.values(checks).every((check) => check === "match") &&
    profiles.length > 0 &&
    profiles.every((p) => p.status === "match");
  return {
    mode: "offline_load_pair_reconciliation",
    synthetic_or_offline: true,
    scoring_status: "pending_source_verification",
    actual_concurrency: "unknown",
    live_outcomes: "unknown",
    degradation: "unknown",
    comparable_inputs: comparable,
    missing_loads: [1, 1.5].filter(
      (load) => !runs.some((r) => r.load_multiplier === load),
    ),
    duplicate_loads: [1, 1.5].filter(
      (load) => runs.filter((r) => r.load_multiplier === load).length > 1,
    ),
    runs,
    distinct_runs,
    checks,
    profiles,
  };
}

let output;
try {
  output = reconcile(groups(process.argv.slice(2)));
} catch {
  output = { ...reconcile([]), reason: "invalid_input" };
}
console.log(JSON.stringify(output));
if (!output.comparable_inputs) process.exitCode = 1;
