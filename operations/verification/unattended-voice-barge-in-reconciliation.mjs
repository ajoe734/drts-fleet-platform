#!/usr/bin/env node
/**
 * UV-EXEC-028, one de-identified barge-in per invocation.
 * node operations/verification/unattended-voice-barge-in-reconciliation.mjs
 *   --expected-sha SHA --authorization-ref REF --load-multiplier N
 *   --hosted-authorization FILE --hosted-evidence FILE [--candidate ID]
 *   --carrier-records FILE --provider-records FILE --observations FILE
 *
 * Supply the same public verifier configuration as eval --mode reconcile.
 * Observations v1: {schema_version:1, events:[{stage,payload,signature}]}.
 * Each payload is base64url JSON signed over its bytes (Ed25519) by the
 * independently provisioned
 * UNATTENDED_VOICE_BARGE_IN_{CALLER_SPEECH,REMOTE_STOP}_PUBLIC_KEY.
 * The two differ from each other, from every approval, executor, ledger and
 * source key, and from any other UNATTENDED_VOICE_*_PUBLIC_KEY that is set.
 *
 * The signed report has no link from its barge_in drill to a call, so both
 * sources attest drill "barge_in" and the same registered call and leg.
 * Never derive that link from nearby timestamps. The registry holds exactly
 * one call per holdout case. A drill dialled as an extra call has no entry
 * there and stays unverified.
 *
 * caller_speech: occurredAt is the onset of the caller's speech.
 * remote_stop: occurredAt is the end of the last old-playback frame received,
 *   and cutoff copies {bargeInCutoffMs, precisionMs, determinable} from
 *   measurePlaybackCutoff in tests/e2e/voice-audio/rtp/playback-cutoff.mjs.
 *   This tool does no RTP analysis. That module clamps to 0 when playback had
 *   already ended by the time the caller spoke, so 0 is not a stop.
 * Both are observed at the caller's own endpoint, on common UTC time. The time
 * at which the application sent its stop command, a provider's cancellation
 * or a gateway's voice detection cannot stand in for either. In particular
 * runBargeInDrill in comparison-collector.ts times the cancel request until
 * "cancelled". Such an elapsed_ms is expected to mismatch.
 *
 * Remote latency is remote_stop minus caller_speech. It must agree with that
 * cutoff, else the observations contradict each other and stay unverified.
 * It must then agree with the drill's elapsed_ms, and with the call's own
 * barge_in_ms when the report has one, else the result is a mismatch. Every
 * comparison allows precision_ms, one PCMU frame, inclusive.
 *
 * Only authorized gateway_sip calls apply; other topologies stay unverified.
 * Exit 0 means offline consistency for that single barge-in, and only then are
 * latency_ms and under_150_ms given. under_150_ms compares the measured value
 * without a precision margin. One barge-in says nothing about p95. Exit 1 is a
 * mismatch or an unverified chain. Caller-supplied keys can only demonstrate
 * offline consistency, never live acceptance:
 * live_barge_in_dtmf_transfer_evidence still requires real telephony evidence.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const stages = ["caller_speech", "remote_stop"];
// PCMU_TRACK_PROFILE.packetizationMs, the only precision playback-cutoff.mjs
// reports. A signer cannot widen the comparison by declaring another one.
const precisionMs = 20;
const latencyLimitMs = 150;
const leg = ["sessionId", "carrierChannelId", "carrierLegId", "asteriskId"];
const binding = [
  "drill",
  "observationPoint",
  "candidate_sha",
  "authorization_sha256",
  "run",
  "load_multiplier",
  "candidate_id",
  "runtime_profile_sha256",
  "measurement_sha256",
  "report_sha256",
  "batch_id",
  "call_id",
  "scenario_id",
  "input_audio_sha256",
  ...leg,
];
const common = ["stage", "sourceEventId", "occurredAt", ...binding];

const fields = (object, names) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));
const opaque = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_:.~-]{1,128}$/.test(value);
const agree = (a, b) => Math.abs(a - b) <= precisionMs;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pin = (stage) =>
  `UNATTENDED_VOICE_BARGE_IN_${stage.toUpperCase()}_PUBLIC_KEY`;
function requireEvidence(valid) {
  if (!valid) throw new Error("Unverified evidence");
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
  requireEvidence(digest(raw) === expected);
  return parseJson(raw.toString("utf8"));
}

function hosted(argv) {
  const required = [
    "--expected-sha",
    "--authorization-ref",
    "--load-multiplier",
    "--hosted-authorization",
    "--hosted-evidence",
    "--carrier-records",
    "--provider-records",
  ];
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i],
      value = argv[i + 1];
    requireEvidence(
      [...required, "--candidate", "--observations"].includes(flag) &&
        !options.has(flag) &&
        value?.trim() &&
        !value.startsWith("--") &&
        value !== "-h",
    );
    options.set(flag, value);
  }
  requireEvidence(required.every((flag) => options.has(flag)));
  const observations = options.get("--observations");
  options.delete("--observations");

  const env = {};
  for (const name of [
    "LIVE_AUTHORITY_PUBLIC_KEY",
    "HOSTED_EVIDENCE_PUBLIC_KEY",
    "PROVIDER_LEDGER_PUBLIC_KEY",
    "CARRIER_LEDGER_PUBLIC_KEY",
    "SOURCE_TRUST_ROOT_PUBLIC_KEY",
    "SOURCE_TRUST_REGISTRY",
  ]) {
    const key = "UNATTENDED_VOICE_" + name;
    requireEvidence(process.env[key]);
    env[key] = process.env[key];
  }
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-barge-in-check-"));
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
      { env, stdio: "ignore", timeout: 10000 },
    );
    const result = readJson(output);
    requireEvidence(
      result.mode === "offline_reconciliation" &&
        result.evidence_class === "offline_source_receipt_reconciliation" &&
        result.synthetic_or_offline === true &&
        result.scoring_status === "offline_sources_reconciled",
    );
    const authorization = pinnedPayload(
      options.get("--hosted-authorization"),
      result.authorization_sha256,
    );
    const report = pinnedPayload(
      options.get("--hosted-evidence"),
      result.measurement_sha256,
    );
    const registry = pinnedPayload(
      env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
      result.source_registry_sha256,
    );
    return { result, authorization, report, registry, observations };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function publicKey(pem) {
  const key = createPublicKey(pem);
  requireEvidence(key.asymmetricKeyType === "ed25519");
  return key;
}
function fingerprint(key) {
  return digest(key.export({ type: "spki", format: "der" }));
}

function timestamp(value) {
  const time = Date.parse(value);
  requireEvidence(
    Number.isFinite(time) && new Date(time).toISOString() === value,
  );
  return time;
}

function eventReader({ observations, registry, report }) {
  const bundle = readJson(observations);
  requireEvidence(
    fields(bundle, ["schema_version", "events"]) &&
      bundle.schema_version === 1 &&
      Array.isArray(bundle.events),
  );
  // No other configured signer can attest a barge-in: neither approval,
  // execution and billing, nor the DTMF and transfer observers, some of
  // which are the application itself.
  const pins = stages.map(pin);
  const keys = new Set([
    ...Object.entries(process.env)
      .filter(
        ([name, pem]) =>
          /^UNATTENDED_VOICE_\w+_PUBLIC_KEY$/.test(name) &&
          !pins.includes(name) &&
          pem,
      )
      .map(([, pem]) => fingerprint(publicKey(pem))),
    ...Object.values(registry.sources).map((source) =>
      fingerprint(publicKey(source.public_key)),
    ),
  ]);
  const events = new Map();
  const ids = new Set();
  for (const item of bundle.events) {
    requireEvidence(
      fields(item, ["stage", "payload", "signature"]) &&
        stages.includes(item.stage) &&
        !events.has(item.stage),
    );
    events.set(item.stage, item);
  }
  // Verify in causal order regardless of input order. A missing remote
  // signature cannot discard the separately attested speech.
  return (stage, requiredFields) => {
    const item = events.get(stage);
    requireEvidence(item);
    const key = publicKey(process.env[pin(stage)]);
    const id = fingerprint(key);
    requireEvidence(!keys.has(id));
    keys.add(id);
    const raw = Buffer.from(item.payload, "base64url");
    const signature = Buffer.from(item.signature, "base64url");
    requireEvidence(
      raw.toString("base64url") === item.payload &&
        signature.toString("base64url") === item.signature &&
        verify(null, raw, key, signature),
    );
    const event = parseJson(raw.toString("utf8"));
    requireEvidence(
      fields(event, [...common, ...requiredFields]) &&
        event.stage === stage &&
        opaque(event.sourceEventId) &&
        !ids.has(event.sourceEventId),
    );
    ids.add(event.sourceEventId);
    const time = timestamp(event.occurredAt);
    requireEvidence(
      time >= timestamp(report.started_at) &&
        time <= timestamp(report.finished_at),
    );
    return { event, time };
  };
}

// Batches are independently signed. The existing verifier has already
// checked unique call IDs, scenario/audio coverage, both source ledgers and
// the per-profile measurement digest (different from the whole report hash).
function resolveCall(event, { registry, result, report, authorization }) {
  const batch = registry.batches.find(
    (b) => b.candidate_id === event.candidate_id,
  );
  const call = batch?.calls.find((c) => c.call_id === event.call_id);
  requireEvidence(
    call &&
      result.verified_profile_ids.includes(event.candidate_id) &&
      event.report_sha256 === result.measurement_sha256 &&
      event.load_multiplier === result.load_multiplier &&
      event.candidate_sha === result.candidate_sha &&
      event.authorization_sha256 === result.authorization_sha256 &&
      isDeepStrictEqual(event.run, result.run) &&
      event.batch_id === batch.batch_id &&
      event.runtime_profile_sha256 === batch.runtime_profile_sha256 &&
      event.measurement_sha256 === batch.measurement_sha256 &&
      event.scenario_id === call.scenario_id &&
      event.input_audio_sha256 === call.input_audio_sha256 &&
      leg.every((name) => opaque(event[name])),
  );
  const profile = report.profiles.find(
    (p) => p.candidate_id === batch.candidate_id,
  );
  return {
    topology: authorization.profiles.find((p) => p.id === batch.candidate_id)
      .topology,
    drill: profile.drills.barge_in,
    measured: profile.cases.find((c) => c.scenario_id === call.scenario_id),
  };
}

function reconcile(context, output) {
  const read = eventReader(context);
  const { event: speech, time: spokeAt } = read("caller_speech", []);
  const { topology, drill, measured } = resolveCall(speech, context);
  requireEvidence(
    topology === "gateway_sip" &&
      speech.drill === "barge_in" &&
      speech.observationPoint === "remote_endpoint",
  );
  output.caller_speech = "observed";

  const { event: stop, time: stoppedAt } = read("remote_stop", [
    "speechEventId",
    "cutoff",
  ]);
  const { cutoff } = stop;
  const latencyMs = stoppedAt - spokeAt;
  requireEvidence(
    binding.every((name) => isDeepStrictEqual(stop[name], speech[name])) &&
      stop.speechEventId === speech.sourceEventId &&
      latencyMs > 0 &&
      fields(cutoff, ["bargeInCutoffMs", "precisionMs", "determinable"]) &&
      cutoff.determinable === true &&
      cutoff.precisionMs === precisionMs &&
      Number.isSafeInteger(cutoff.bargeInCutoffMs) &&
      cutoff.bargeInCutoffMs > 0 &&
      agree(latencyMs, cutoff.bargeInCutoffMs),
  );
  output.remote_stop = "observed";

  // eval already requires a numeric elapsed_ms for a drill that succeeded.
  requireEvidence(drill.succeeded === true);
  if (
    !agree(latencyMs, drill.elapsed_ms) ||
    (measured.barge_in_ms !== null && !agree(latencyMs, measured.barge_in_ms))
  ) {
    output.status = "mismatch";
    return;
  }
  output.latency_ms = latencyMs;
  output.under_150_ms = latencyMs < latencyLimitMs;
  output.status = "consistent";
}

const output = {
  mode: "offline_barge_in_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  status: "unverified",
  ...Object.fromEntries(stages.map((stage) => [stage, "unverified"])),
  latency_ms: null,
  precision_ms: precisionMs,
  under_150_ms: null,
};
try {
  reconcile(hosted(process.argv.slice(2)), output);
} catch {
  // Do not reflect data, file names, key material or verifier diagnostics.
  output.status = "unverified";
}
console.log(JSON.stringify(output));
if (output.status !== "consistent") process.exitCode = 1;
