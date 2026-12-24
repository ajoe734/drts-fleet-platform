#!/usr/bin/env node
/**
 * UV-EXEC-028, one de-identified two-track recording per invocation.
 * node operations/verification/unattended-voice-recording-reconciliation.mjs
 *   --expected-sha SHA --authorization-ref REF --load-multiplier N
 *   --hosted-authorization FILE --hosted-evidence FILE [--candidate ID]
 *   --carrier-records FILE --provider-records FILE --observations FILE
 *
 * Supply the same public verifier configuration as eval --mode reconcile.
 * Observations v1: {schema_version:1, events:[{stage,payload,signature}]}.
 * Each payload is base64url JSON signed over its bytes (Ed25519) by the
 * independently provisioned
 * UNATTENDED_VOICE_RECORDING_{ARCHIVE,CARRIER_END,TRACK_SPEECH}_PUBLIC_KEY.
 * The three differ from each other, from every approval, executor, ledger and
 * source key, and from any other UNATTENDED_VOICE_*_PUBLIC_KEY that is set.
 *
 * Fields follow apps/voice-media-worker/src/recording (RecordingManifestRef,
 * final-manifest coverage). Nothing links the three sources except what each
 * signed payload states: the same registered call, leg and recordingId, and
 * the same object. Never derive a link from nearby timestamps.
 *
 * archive: the sealed manifestRef {objectKey, objectVersion, checksum,
 *   byteLength, durableAt}, its coverage {startMs, endMs, channels,
 *   closedEventId, endedAt}, recordingStartedAt (the signed UTC of recording
 *   offset 0, the recorder's sample zero) and the readback {objectVersion,
 *   checksum, byteLength} taken from the object store. Readback must equal
 *   the ref. objectKey is at most 500 characters (the manifest-ref contract)
 *   and is the production shape voice-recording/{brand}/{call}/{recordingId}/
 *   {leg}/manifest/{checksum}; its recording segment must equal
 *   recordingId, its leg segment the signed carrierLegId (production records
 *   only when scope.legId === carrierLegId) and its last segment ref.checksum
 *   (the writer keys by the sha256 of the sealed bytes). The call id inside
 *   the key has no corresponding signed field and cannot be checked.
 *   objectVersion is 1-500 printable ASCII characters (the contract label).
 * carrier_end: {answeredAt, endedAt, closedEventId} from the carrier record.
 * Offset 0 is recording start, not answer. Coverage must start at 0 and
 *   recordingStartedAt + endMs must equal the signed coverage endedAt exactly
 *   (the recorder contract); that endedAt must match the carrier endedAt
 *   within one frame. Recording must not start before answer. The time from
 *   answer to recording start is not recorded; it is reported as
 *   unrecorded_before_recording_ms on a consistent result, never hidden.
 * occurredAt per source: archive = when the object store was read back;
 *   carrier_end = when the carrier end was observed; track_speech = when the
 *   measurement was taken. Each lies inside the signed report window; the
 *   archive reading is not before the object was durable, the carrier
 *   observation is not before the call ended, the measurement is not before
 *   the archive reading, and the call was not answered before the report began.
 * track_speech: measured from the recording content, for the very object in
 *   the archive: analyzed range, {precisionMs, determinable} and per track
 *   {speech:[{startMs,endMs}], gaps:[{startMs,endMs}]}.
 * Application state, byte counts and callback arrival times cannot stand in
 * for audible speech. A track needs one speech interval of at least
 * minimumSpeechMs. Undeterminable results are reported, never passed.
 *
 * Exit 0 means offline consistency for that single call only.
 * live_bidirectional_recording_evidence stays pending: only real telephony
 * evidence can establish it. This tool registers no acceptance key.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const stages = ["recording_archive", "carrier_end", "track_speech"];
const pinNames = {
  recording_archive: "ARCHIVE",
  carrier_end: "CARRIER_END",
  track_speech: "TRACK_SPEECH",
};
const tracks = ["inbound", "outbound"];
// One PCMU frame, as in the other reconcilers. A signer cannot widen it.
const precisionMs = 20;
// A track with no speech interval this long is silent for this tool.
const minimumSpeechMs = 100;
const leg = ["sessionId", "carrierChannelId", "carrierLegId", "asteriskId"];
const binding = [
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
  "recordingId",
  ...leg,
];
const common = [
  "stage",
  "sourceEventId",
  "occurredAt",
  "observationPoint",
  ...binding,
];
const points = {
  recording_archive: "object_store_readback",
  carrier_end: "carrier_signalling",
  track_speech: "recording_content",
};

const fields = (object, names) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));
// Production key: voice-recording/{brand}/{call}/{recordingId}/{leg}/manifest/{checksum}.
const manifestKey = (value, { recordingId, carrierLegId }, checksum) => {
  if (typeof value !== "string" || value.length < 1 || value.length > 500)
    return false;
  const parts = value.split("/");
  return (
    parts.length === 7 &&
    parts[0] === "voice-recording" &&
    parts[3] === recordingId &&
    parts[4] === carrierLegId &&
    parts[6] === checksum &&
    parts[5] === "manifest" &&
    parts.every((p) => /^[\x21-\x7e]+$/.test(p) && p !== "." && p !== "..")
  );
};
const opaque = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_:.~-]{1,128}$/.test(value);
const agree = (a, b) => Math.abs(a - b) <= precisionMs;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pin = (stage) =>
  `UNATTENDED_VOICE_RECORDING_${pinNames[stage]}_PUBLIC_KEY`;
// A refusal carries a fixed reason code, never data from the evidence.
class Refusal extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
function requireEvidence(
  valid,
  code = "unverified_chain",
  status = "unverified",
) {
  if (!valid) throw new Refusal(code, status);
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
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-recording-check-"));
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
  // No other configured signer can attest a recording: neither approval,
  // execution and billing, nor the other observers, some of which are the
  // application itself.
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
  return (stage, requiredFields) => {
    const item = events.get(stage);
    requireEvidence(item);
    const key = publicKey(process.env[pin(stage)]);
    const id = fingerprint(key);
    requireEvidence(!keys.has(id), "duplicate_source_key");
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
        event.observationPoint === points[stage] &&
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

function resolveCall(event, { registry, result }) {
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
      opaque(event.recordingId) &&
      leg.every((name) => opaque(event[name])),
    "binding_mismatch",
  );
}

const sameBinding = (a, b) =>
  binding.every((name) => isDeepStrictEqual(a[name], b[name]));
const integer = (value) => Number.isSafeInteger(value);
const hex = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const mismatch = (code) => requireEvidence(false, code, "mismatch");

function interval(item, limit) {
  return (
    fields(item, ["startMs", "endMs"]) &&
    integer(item.startMs) &&
    integer(item.endMs) &&
    item.startMs >= 0 &&
    item.endMs > item.startMs &&
    item.endMs <= limit
  );
}
function ordered(list, limit) {
  return (
    Array.isArray(list) &&
    list.every(
      (item, i) =>
        interval(item, limit) && (i === 0 || list[i - 1].endMs <= item.startMs),
    )
  );
}

function reconcile(context, output) {
  const read = eventReader(context);
  const { report } = context;

  const { event: archive, time: archivedAt } = read("recording_archive", [
    "manifestRef",
    "coverage",
    "readback",
    "recordingStartedAt",
  ]);
  resolveCall(archive, context);
  const { manifestRef: ref, coverage, readback } = archive;
  requireEvidence(
    fields(ref, [
      "objectKey",
      "objectVersion",
      "checksum",
      "byteLength",
      "durableAt",
    ]) &&
      manifestKey(ref.objectKey, archive, ref.checksum) &&
      typeof ref.objectVersion === "string" &&
      /^[\x21-\x7e]{1,500}$/.test(ref.objectVersion) &&
      hex(ref.checksum) &&
      integer(ref.byteLength) &&
      ref.byteLength > 0 &&
      fields(coverage, [
        "startMs",
        "endMs",
        "channels",
        "closedEventId",
        "endedAt",
      ]) &&
      integer(coverage.startMs) &&
      integer(coverage.endMs) &&
      Array.isArray(coverage.channels) &&
      opaque(coverage.closedEventId) &&
      fields(readback, ["objectVersion", "checksum", "byteLength"]),
  );
  const durableAt = timestamp(ref.durableAt);
  const endedAt = timestamp(coverage.endedAt);
  const startedAt = timestamp(archive.recordingStartedAt);
  // Any difference between the sealed reference and what was read back.
  if (
    readback.objectVersion !== ref.objectVersion ||
    readback.checksum !== ref.checksum ||
    readback.byteLength !== ref.byteLength
  )
    mismatch("object_integrity_mismatch");
  requireEvidence(
    (durableAt % 1000 === 0 ? durableAt + 999 : durableAt) >= endedAt &&
      archivedAt >= durableAt,
  );
  output.recording_archive = "observed";
  if (
    new Set(coverage.channels).size !== coverage.channels.length ||
    !tracks.every((track) => coverage.channels.includes(track)) ||
    coverage.channels.some((channel) => !tracks.includes(channel))
  )
    mismatch("channel_missing");
  if (coverage.startMs !== 0) mismatch("coverage_not_from_zero");
  requireEvidence(coverage.endMs > 0);

  const { event: carrier, time: carrierTime } = read("carrier_end", [
    "answeredAt",
    "endedAt",
    "closedEventId",
  ]);
  resolveCall(carrier, context);
  requireEvidence(sameBinding(carrier, archive), "binding_mismatch");
  const answeredAt = timestamp(carrier.answeredAt);
  const carrierEndedAt = timestamp(carrier.endedAt);
  requireEvidence(
    opaque(carrier.closedEventId) &&
      carrierEndedAt > answeredAt &&
      carrierTime >= carrierEndedAt &&
      answeredAt >= timestamp(report.started_at),
  );
  output.carrier_end = "observed";
  if (
    carrier.closedEventId !== coverage.closedEventId ||
    startedAt + coverage.endMs !== endedAt ||
    !agree(carrierEndedAt, endedAt)
  )
    mismatch("coverage_end_mismatch");
  // Recording cannot begin before the call was answered.
  if (startedAt < answeredAt) mismatch("recording_before_answer");

  const { event: speech, time: speechTime } = read("track_speech", [
    "measuredObject",
    "analyzedStartMs",
    "analyzedEndMs",
    "precisionMs",
    "determinable",
    "tracks",
  ]);
  resolveCall(speech, context);
  requireEvidence(sameBinding(speech, archive), "binding_mismatch");
  const { measuredObject: measured } = speech;
  requireEvidence(
    speechTime >= archivedAt &&
      fields(measured, ["objectKey", "objectVersion", "checksum"]) &&
      speech.tracks !== null &&
      typeof speech.tracks === "object" &&
      !Array.isArray(speech.tracks) &&
      Object.keys(speech.tracks).every((name) => tracks.includes(name)) &&
      speech.precisionMs === precisionMs &&
      typeof speech.determinable === "boolean",
  );
  // Speech measured from another recording says nothing about this one.
  if (
    measured.objectKey !== ref.objectKey ||
    measured.objectVersion !== ref.objectVersion ||
    measured.checksum !== ref.checksum
  )
    mismatch("measured_object_mismatch");
  output.track_speech = "observed";
  requireEvidence(speech.determinable === true, "speech_undeterminable");

  for (const track of tracks) {
    if (!Object.hasOwn(speech.tracks, track)) continue;
    const { speech: spans, gaps } = speech.tracks[track] ?? {};
    requireEvidence(
      fields(speech.tracks[track], ["speech", "gaps"]) &&
        ordered(spans, coverage.endMs) &&
        ordered(gaps, coverage.endMs),
    );
    output[track] = spans.some((s) => s.endMs - s.startMs >= minimumSpeechMs)
      ? "audible"
      : "silent";
  }
  if (!tracks.every((track) => Object.hasOwn(speech.tracks, track)))
    mismatch("track_missing");
  if (
    speech.analyzedStartMs !== 0 ||
    !integer(speech.analyzedEndMs) ||
    !agree(speech.analyzedEndMs, coverage.endMs) ||
    tracks.some((track) => speech.tracks[track].gaps.length > 0)
  )
    mismatch("recording_gap");
  if (tracks.every((track) => output[track] === "silent"))
    mismatch("all_tracks_silent");
  if (tracks.some((track) => output[track] === "silent"))
    mismatch("track_silent");

  output.unrecorded_before_recording_ms = startedAt - answeredAt;
  output.status = "consistent";
  output.reason = null;
}

const output = {
  mode: "offline_recording_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  live_bidirectional_recording_evidence: "pending",
  status: "unverified",
  reason: "unverified_chain",
  ...Object.fromEntries(stages.map((stage) => [stage, "unverified"])),
  inbound: "unverified",
  outbound: "unverified",
  precision_ms: precisionMs,
  unrecorded_before_recording_ms: null,
};
try {
  reconcile(hosted(process.argv.slice(2)), output);
} catch (error) {
  // Only a fixed reason code is reflected: no data, file names, key material
  // or verifier diagnostics.
  output.status = error instanceof Refusal ? error.status : "unverified";
  output.reason = error instanceof Refusal ? error.code : "unverified_chain";
}
console.log(JSON.stringify(output));
if (output.status !== "consistent") process.exitCode = 1;
