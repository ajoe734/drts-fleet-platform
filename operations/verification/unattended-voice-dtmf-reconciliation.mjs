#!/usr/bin/env node
/**
 * UV-EXEC-028, one de-identified DTMF operation per invocation.
 * node operations/verification/unattended-voice-dtmf-reconciliation.mjs
 *   --expected-sha SHA --authorization-ref REF --load-multiplier N
 *   --hosted-authorization FILE --hosted-evidence FILE [--candidate ID]
 *   --carrier-records FILE --provider-records FILE --observations FILE
 *
 * Supply the same public verifier configuration as eval --mode reconcile.
 * Observations v1: {schema_version:1, events:[{stage,payload,signature}]}.
 * Each payload is base64url JSON signed over its bytes (Ed25519) by the
 * independently provisioned UNATTENDED_VOICE_DTMF_{SENT,RECEIVED,OPERATION}_PUBLIC_KEY.
 * They are offline projections, not fields added to the signed report. Sources
 * must attest the call/leg mapping, event links and common UTC timing themselves.
 * Never derive them from scenario position, cost rows or nearby timestamps.
 * Missing external exports/pins leave the operation unverified. Caller-supplied
 * keys can only demonstrate offline consistency, never live acceptance.
 *
 * The sender attests an actual emission and expected_outcome (booked or
 * handoff_human). The receiver references that emission and attests the
 * expected key comparison, stripping the digit from PbxCarrierDtmfEvent.
 * This Asterisk receipt is applicable only to authorized gateway_sip calls.
 * The application references that receipt and attests the resulting outcome.
 * Booking also needs the same completed readback and snapshot on both sides.
 * stdout reports the verified prefix only. Exit 0 means offline consistency
 * for that single operation. Exit 1 leaves the chain unverified.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const stages = ["sent", "received", "operation"];
const fields = (object, names) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));
const opaque = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_:.~-]{1,128}$/.test(value);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function requireEvidence(valid) {
  if (!valid) throw new Error("Unverified evidence");
}

// Each object member in valid JSON contributes one colon outside strings.
// JSON.parse collapses duplicate decoded keys within each object, so the
// surviving member count must equal the original count, including nested runs.
function parseObservation(text) {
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

function readJson(path, parse = JSON.parse) {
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
    return parse(bytes.toString("utf8", 0, offset));
  } finally {
    fs.closeSync(fd);
  }
}

// Re-open only payloads pinned by the fresh verifier output. The digests
// are over raw envelope payload bytes, not re-serialized JSON or entire files.
function pinnedPayload(path, expected) {
  const raw = Buffer.from(readJson(path).payload, "base64url");
  requireEvidence(digest(raw) === expected);
  return JSON.parse(raw.toString("utf8"));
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
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-dtmf-check-"));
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
    return { result, authorization, report, registry, observations, env };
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

function eventReader({ observations, registry, env, report }) {
  const bundle = readJson(observations, parseObservation);
  requireEvidence(
    fields(bundle, ["schema_version", "events"]) &&
      bundle.schema_version === 1 &&
      Array.isArray(bundle.events) &&
      bundle.events.length <= stages.length,
  );
  // Usage signers certify billing, not keypresses. No embedded trust anchors.
  const keys = new Set([
    ...Object.entries(env)
      .filter(([name]) => name.endsWith("_PUBLIC_KEY"))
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
  // Verify in causal order regardless of input order. A missing application
  // signature cannot discard a separately attested send and receipt.
  return (stage, requiredFields) => {
    const item = events.get(stage);
    requireEvidence(item);
    const key = publicKey(
      process.env[`UNATTENDED_VOICE_DTMF_${stage.toUpperCase()}_PUBLIC_KEY`],
    );
    const id = fingerprint(key);
    requireEvidence(!keys.has(id));
    keys.add(id);
    const raw = Buffer.from(item.payload, "base64url");
    const signature = Buffer.from(item.signature, "base64url");
    requireEvidence(
      raw.toString("base64url") === item.payload &&
        signature.toString("base64url") === item.signature &&
        signature.length === 64 &&
        verify(null, raw, key, signature),
    );
    const event = parseObservation(raw.toString("utf8"));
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
    return event;
  };
}

const leg = ["sessionId", "carrierChannelId", "carrierLegId", "asteriskId"];
const binding = [
  "expected_outcome",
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
const prompt = ["readbackPlaybackId", "snapshotHash", "playbackCompletedAt"];
// prepare_booking bounds the proposal lifetime. NativeVoiceCallRoute also
// caps playReadback at 45 s. Both are shorter than the 900 s capture limit.
const bookingProposalLifetimeMs = 180_000;
const nativeReadbackTimeoutMs = 45_000;

function timestamp(value) {
  const time = Date.parse(value);
  requireEvidence(
    Number.isFinite(time) && new Date(time).toISOString() === value,
  );
  return time;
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
    // eval v2 requires this pin only for openai_realtime and gemini_live
    // and rejects it on all other profiles.
    native: Object.hasOwn(profile, "tool_catalog_sha256"),
    measured: profile.cases.find((c) => c.scenario_id === call.scenario_id),
  };
}

function reconcile(context, output) {
  const read = eventReader(context);
  const sent = read("sent", []);
  const { measured, topology, native } = resolveCall(sent, context);
  const booking = sent.expected_outcome === "booked";
  requireEvidence(booking || sent.expected_outcome === "handoff_human");
  output.sent = "observed";

  const sameCall = (event) =>
    binding.every((name) => isDeepStrictEqual(event[name], sent[name]));
  const readback = booking ? prompt : [];
  const received = read("received", [
    "sentEventId",
    "durationMs",
    "matchesExpectedDigit",
    "replay",
    ...readback,
  ]);
  // PbxCarrierDtmfEvent.occurredAt marks the END of the tone. Check
  // the start against both the sending observation and readback boundary.
  const answer = timestamp(received.occurredAt);
  const onset = answer - received.durationMs;
  requireEvidence(
    topology === "gateway_sip" &&
      sameCall(received) &&
      received.sentEventId === sent.sourceEventId &&
      /^asterisk-dtmf:[a-f0-9]{64}$/.test(received.sourceEventId) &&
      Number.isSafeInteger(received.durationMs) &&
      received.durationMs > 0 &&
      received.replay === false &&
      onset >= timestamp(sent.occurredAt),
  );
  if (booking) {
    const playback = timestamp(received.playbackCompletedAt);
    // The timers start before playback completes. The observed gap alone
    // can rule out a late answer, but cannot establish the actual expiresAt.
    const limit = native ? nativeReadbackTimeoutMs : bookingProposalLifetimeMs;
    requireEvidence(
      opaque(received.readbackPlaybackId) &&
        typeof received.snapshotHash === "string" &&
        /^[a-f0-9]{64}$/.test(received.snapshotHash) &&
        playback >= timestamp(context.report.started_at) &&
        playback < timestamp(sent.occurredAt) &&
        answer - playback < limit,
    );
  }
  requireEvidence(typeof received.matchesExpectedDigit === "boolean");
  if (!received.matchesExpectedDigit) {
    output.received = "mismatch";
    return;
  }
  output.received = "observed";
  const operation = read("operation", [
    "receivedEventId",
    "outcome",
    ...readback,
  ]);
  requireEvidence(
    sameCall(operation) &&
      operation.receivedEventId === received.sourceEventId &&
      timestamp(operation.occurredAt) > answer &&
      (!booking || prompt.every((name) => operation[name] === received[name])),
  );
  output.operation =
    operation.outcome === sent.expected_outcome &&
    measured.outcome === sent.expected_outcome
      ? "matched"
      : "mismatch";
  if (output.operation === "matched") output.status = "consistent";
}

const output = {
  mode: "offline_dtmf_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  status: "unverified",
  sent: "unverified",
  received: "unverified",
  operation: "unverified",
};
try {
  reconcile(hosted(process.argv.slice(2)), output);
} catch {
  // Do not reflect data, file names, key material or verifier diagnostics.
  output.status = "unverified";
}
console.log(JSON.stringify(output));
if (output.status !== "consistent") process.exitCode = 1;
