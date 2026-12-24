#!/usr/bin/env node
/**
 * UV-EXEC-028, one de-identified transfer to a human agent per invocation.
 * node operations/verification/unattended-voice-transfer-reconciliation.mjs
 *   --expected-sha SHA --authorization-ref REF --load-multiplier N
 *   --hosted-authorization FILE --hosted-evidence FILE [--candidate ID]
 *   --carrier-records FILE --provider-records FILE --observations FILE
 *
 * Supply the same public verifier configuration as eval --mode reconcile.
 * Observations v1: {schema_version:1, events:[{stage,payload,signature}]}.
 * Each payload is base64url JSON signed over its bytes (Ed25519) by the
 * independently provisioned
 * UNATTENDED_VOICE_TRANSFER_{REQUEST,BRIDGE,ACKNOWLEDGEMENT,AGENT_AUDIO}_PUBLIC_KEY.
 * All four differ from each other and from every approval, executor, ledger
 * and source key. Sources must attest the call/leg mapping, event links and
 * common UTC timing themselves; never derive them from nearby timestamps.
 *
 * request: the reservation that completion used (PbxHandoffReservation). When
 *   beginTakeover rebinds a waiting handoff, attest the rebound lease, session
 *   version and attempt. An unreserved queue entry has no bridge attempt.
 * bridge: the PBX result, "bridged" with the five PbxHandoffBridgeProof fields
 *   or one of PBX_DIAL_FAILURES.
 * acknowledgement: recordMediaActivationAck, NOT completeHandoffToHuman. In
 *   pbx-handoff-worker.ts, completeReservedHumanHandoff first posts
 *   pbx-completion. completeHandoffToHuman then commits the human owner and
 *   leaseEpoch + 1, but a PBX proof leaves conversationMode "connecting". Only
 *   after activateHumanHandoffMedia forwards audio does the worker post
 *   pbx-media-ack. recordMediaActivationAck sets conversationMode "human" and
 *   mediaAckAt, without which resolvePublicHandoffStatus stays "connecting".
 *   The event therefore carries the completion and the later acknowledgement:
 *   the same lease, exactly one above the reservation, and a session version
 *   that rises at each write. readCommittedPbxHandoff admits higher versions.
 * agent_audio: audible speech in each direction, observed at the agent's own
 *   endpoint. Application state, relay counters and the acknowledgement cannot
 *   stand in for it. Forwarding starts just before the acknowledgement, so
 *   speech may precede it but must still be heard afterwards.
 *
 * Only authorized gateway_sip calls apply; other topologies stay unverified.
 * Order is checked, not latency. Remote playback stop on barge-in and dual-track
 * recording are outside this tool and remain with UV-EXEC-028's own acceptance.
 *
 * stdout reports the verified prefix only. Exit 0 means offline consistency
 * for that single transfer. Exit 1 leaves the chain unverified. Caller-supplied
 * keys can only demonstrate offline consistency, never live acceptance:
 * live_barge_in_dtmf_transfer_evidence still requires real telephony evidence.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const stages = ["request", "bridge", "acknowledgement", "agent_audio"];
// PBX_DIAL_FAILURES in voice-handoff.service.ts.
const dialFailures = [
  "busy",
  "no_answer",
  "agent_ended",
  "unavailable",
  "setup_failed",
];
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
  ...leg,
];
const common = ["stage", "sourceEventId", "occurredAt", ...binding];
const attempt = ["handoffId", "agentId", "expectedBridgeAttempt"];

const fields = (object, names) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));
const opaque = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_:.~-]{1,128}$/.test(value);
const atLeast = (value, minimum) =>
  Number.isSafeInteger(value) && value >= minimum;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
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
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-transfer-check-"));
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

function timestamp(value) {
  const time = Date.parse(value);
  requireEvidence(
    Number.isFinite(time) && new Date(time).toISOString() === value,
  );
  return time;
}

function eventReader({ observations, registry, env, report }) {
  const bundle = readJson(observations);
  requireEvidence(
    fields(bundle, ["schema_version", "events"]) &&
      bundle.schema_version === 1 &&
      Array.isArray(bundle.events) &&
      bundle.events.length <= stages.length,
  );
  // Approval, execution and billing signers cannot attest a transfer.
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
  // Verify in causal order regardless of input order. A missing later
  // signature cannot discard separately attested earlier stages.
  return (stage, requiredFields) => {
    const item = events.get(stage);
    requireEvidence(item);
    const key = publicKey(
      process.env[
        `UNATTENDED_VOICE_TRANSFER_${stage.toUpperCase()}_PUBLIC_KEY`
      ],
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
  return {
    topology: authorization.profiles.find((p) => p.id === batch.candidate_id)
      .topology,
    measured: report.profiles
      .find((p) => p.candidate_id === batch.candidate_id)
      .cases.find((c) => c.scenario_id === call.scenario_id),
  };
}

// Same shape as readPbxHandoffProof in voice-booking.controller.ts, bound to
// the reserved carrier and endpoint as completeHandoffToHuman requires.
function matchesReservation(proof, request) {
  const created = ["agentChannelId", "relayChannelId", "bridgeId"];
  return (
    fields(proof, ["carrierChannelId", ...created, "endpointName"]) &&
    created.every(
      (name) =>
        typeof proof[name] === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(proof[name]),
    ) &&
    new Set([proof.carrierChannelId, ...created.map((name) => proof[name])])
      .size === 4 &&
    proof.carrierChannelId === request.carrierChannelId &&
    proof.endpointName === request.endpointName
  );
}

function heard(direction) {
  requireEvidence(fields(direction, ["firstAt", "lastAt"]));
  const first = timestamp(direction.firstAt);
  const last = timestamp(direction.lastAt);
  requireEvidence(first < last);
  return { first, last };
}

function reconcile(context, output) {
  const read = eventReader(context);
  const { event: request, time: requestedAt } = read("request", [
    ...attempt,
    "endpointName",
    "expectedSessionVersion",
    "leaseEpoch",
  ]);
  const { topology, measured } = resolveCall(request, context);
  requireEvidence(
    topology === "gateway_sip" &&
      measured.outcome === "handoff_human" &&
      opaque(request.handoffId) &&
      opaque(request.agentId) &&
      typeof request.endpointName === "string" &&
      /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(request.endpointName) &&
      atLeast(request.expectedBridgeAttempt, 1) &&
      atLeast(request.expectedSessionVersion, 1) &&
      atLeast(request.leaseEpoch, 0),
  );
  output.request = "observed";

  const matchesRequest = (event, names) =>
    names.every((name) => isDeepStrictEqual(event[name], request[name]));
  const { event: bridge, time: bridgedAt } = read("bridge", [
    "requestEventId",
    ...attempt,
    "outcome",
    "proof",
  ]);
  requireEvidence(
    matchesRequest(bridge, [...binding, ...attempt]) &&
      bridge.requestEventId === request.sourceEventId &&
      bridgedAt > requestedAt,
  );
  if (dialFailures.includes(bridge.outcome)) {
    output.bridge = "failed";
    return;
  }
  const proof = bridge.proof;
  requireEvidence(
    bridge.outcome === "bridged" && matchesReservation(proof, request),
  );
  output.bridge = "observed";

  const { event: ack, time: acknowledgedAt } = read("acknowledgement", [
    "bridgeEventId",
    ...attempt,
    "completion",
    "proof",
    "controlOwner",
    "dialogState",
    "mediaState",
    "conversationMode",
    "leaseEpoch",
    "sessionVersion",
    "mediaAckVersion",
  ]);
  const completion = ack.completion;
  requireEvidence(
    matchesRequest(ack, [...binding, ...attempt]) &&
      ack.bridgeEventId === bridge.sourceEventId &&
      acknowledgedAt > bridgedAt &&
      isDeepStrictEqual(ack.proof, proof) &&
      fields(completion, ["leaseEpoch", "sessionVersion"]) &&
      atLeast(completion.leaseEpoch, 1) &&
      completion.leaseEpoch === request.leaseEpoch + 1 &&
      atLeast(completion.sessionVersion, request.expectedSessionVersion + 1) &&
      ack.controlOwner === "human" &&
      ack.dialogState === "human_controlled" &&
      ack.mediaState === "active" &&
      ack.conversationMode === "human" &&
      ack.leaseEpoch === completion.leaseEpoch &&
      atLeast(ack.sessionVersion, completion.sessionVersion + 1) &&
      atLeast(ack.mediaAckVersion, 1),
  );
  output.acknowledgement = "observed";

  const { event: audio, time: observedAt } = read("agent_audio", [
    "bridgeEventId",
    "agentChannelId",
    "bridgeId",
    "callerToAgent",
    "agentToCaller",
  ]);
  requireEvidence(
    matchesRequest(audio, binding) &&
      audio.bridgeEventId === bridge.sourceEventId &&
      audio.agentChannelId === proof.agentChannelId &&
      audio.bridgeId === proof.bridgeId &&
      [heard(audio.callerToAgent), heard(audio.agentToCaller)].every(
        ({ first, last }) =>
          first > bridgedAt && last > acknowledgedAt && last <= observedAt,
      ),
  );
  output.agent_audio = "observed";
  output.status = "consistent";
}

const output = {
  mode: "offline_transfer_reconciliation",
  synthetic_or_offline: true,
  scoring_status: "pending_source_verification",
  status: "unverified",
  ...Object.fromEntries(stages.map((stage) => [stage, "unverified"])),
};
try {
  reconcile(hosted(process.argv.slice(2)), output);
} catch {
  // Do not reflect data, file names, key material or verifier diagnostics.
  output.status = "unverified";
}
console.log(JSON.stringify(output));
if (output.status !== "consistent") process.exitCode = 1;
