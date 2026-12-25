#!/usr/bin/env node
/**
 * UV-EXEC-028-DEV-7 / DEV-FIX-8851D970B0BBA855: Offline reconciliation for
 * authorized unattended-voice test calls across orders, dispatch outcomes, and
 * sandbox fleet isolation.
 *
 * Usage:
 *   node operations/verification/unattended-voice-order-reconciliation.mjs
 *     --expected-sha SHA --authorization-ref REF --load-multiplier N
 *     --hosted-authorization FILE --hosted-evidence FILE
 *     --carrier-records FILE --provider-records FILE
 *     --isolation-manifest FILE --order-readback FILE
 *     [--candidate ID] [--gcp-records FILE] [--human-records FILE]
 *
 * Supply the same public verifier environment variables as
 * unattended-voice-eval.mjs --mode reconcile, plus two independent Ed25519
 * public keys (distinct from each other, from every approval/executor/ledger/
 * source key, and from any other UNATTENDED_VOICE_*_PUBLIC_KEY env var):
 *   UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY
 *   UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY
 *
 * Coordinate comparison policy:
 *   No existing contract defines an order-comparison coordinate tolerance.
 *   Only exact numeric equality is accepted for lat/lng; any non-identical
 *   coordinate (with otherwise matching fields) is reported as unknown under
 *   coordinate_mismatch_unknown rather than inventing a threshold.
 *
 * Order readback format (schema_version 2; version 1 is refused):
 *   Every dispatch field below is persisted by apps/api, mostly by
 *   owned-mobility.service.ts (OMS). `record` is the table's jsonb column.
 *   dispatchJobs[]        ops.phase1_dispatch_jobs: dispatch_job_id, order_id,
 *                         status (OMS prepareMatchingJob). Jobs store no
 *                         resource scope, so it is read from the owning order.
 *   dispatchAssignments[] ops.phase1_dispatch_assignments: assignment_id,
 *                         dispatch_job_id, order_id, task_id, status;
 *                         record.driverId, record.vehicleId,
 *                         record.bookingQualification.resourceScopeId,
 *                         round = record.assignmentVersion or null when absent
 *                         (OMS buildDispatchAssignmentBundle).
 *   driverTasks[]         ops.phase1_driver_tasks: task_id, order_id,
 *                         dispatch_job_id, assignment_id, status;
 *                         record.driverId, record.vehicleId,
 *                         record.bookingQualification.resourceScopeId
 *                         (OMS buildDispatchAssignmentBundle).
 *   dispatchTraces[]      ops.phase1_dispatch_trace_logs rows whose event_type
 *                         starts with "dispatch.": trace_id, order_id,
 *                         event_type, record.createdAt; dispatchJobId,
 *                         reasonCode, assignmentId, taskId, driverId and
 *                         vehicleId come from the same-named key in
 *                         record.details, null when that key is absent.
 *
 * Reported as unknown rather than guessed:
 *   - Manual assignment or reassignment stores no assignmentVersion.
 *   - Rounds can legitimately restart: the executor's startDispatch always
 *     offers round 1, also after customer support redispatched the order or a
 *     request_dispatch work item was retried by a restarted worker.
 *   - Events with equal timestamps cannot be ordered.
 *   - Customer support redispatched the order and found no supply: OMS
 *     redispatchOrderDurably stamps dispatch.redispatch_required after the
 *     no-supply trace of the job it opened, so that trace looks superseded.
 *   - A no-supply order that was since released, retried, timed out or
 *     cancelled has no settled dispatch result.
 *
 * stdout emits one de-identified JSON summary only. Exit 0 means offline
 * consistency across all verified candidates, scope checks, and isolation
 * checks. Exit 1 leaves the result unverified or inconsistent. This tool
 * never grants live acceptance and does not satisfy
 * sandbox_dispatch_isolation_evidence without real authorized telephony data.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// Production contract enums from packages/contracts/src/index.ts,
// packages/contracts/src/unattended-voice.ts, and
// apps/api/src/modules/voice-booking/voice-booking.repository.ts.
const OWNED_ORDER_STATUSES = new Set([
  "created",
  "recording_pending",
  "ready_for_dispatch",
  "preassigned",
  "assigned",
  "driver_accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
  "cancelled",
  "redispatch_required",
  "dispatch_failed",
  "dispatch_timeout",
  "no_supply",
  "delayed_queue",
  "exception_hold",
]);
const DISPATCH_JOB_STATUSES = new Set([
  "matching",
  "reserved",
  "queued",
  "assigned",
  "failed",
  "timed_out",
  "no_supply",
  "redispatch_required",
  "closed",
]);
const DISPATCH_ASSIGNMENT_STATUSES = new Set([
  "assigned",
  "accepted",
  "rejected",
  "cancelled",
  "completed",
]);
const DRIVER_TASK_STATUSES = new Set([
  "pending_acceptance",
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
  "rejected",
  "cancelled",
]);
// Every "dispatch.*" event type written by owned-mobility.service.ts, and
// whether its writer always records details.dispatchJobId.
const DISPATCH_TRACE_EVENT_TYPES = new Map([
  ["dispatch.matching", true],
  ["dispatch.assigned", true],
  ["dispatch.reassigned", true],
  ["dispatch.failed", true],
  ["dispatch.no_supply_delayed", true],
  ["dispatch.no_supply_escalated", true],
  ["dispatch.no_supply_resolved", false],
  ["dispatch.redispatch_required", false],
  ["dispatch.timeout", false],
]);
const RECEIPT_STATUSES = new Set(["pending", "succeeded", "rejected"]);
const WORK_ITEM_STATUSES = new Set([
  "pending",
  "leased",
  "completed",
  "failed",
  "dead_letter",
]);
const ACTIVE_WORK_ITEM_STATUSES = new Set(["pending", "leased", "completed"]);
// Order status -> [assignment status, driver task status] as each driver step
// writes them together. The dispatch job stays "assigned" throughout: only
// redispatch and cancellation close it, and both also cancel the assignment.
const DISPATCHED_STATUSES = new Map([
  ["assigned", ["assigned", "pending_acceptance"]],
  ["driver_accepted", ["accepted", "accepted"]],
  ["enroute_pickup", ["accepted", "enroute_pickup"]],
  ["arrived_pickup", ["accepted", "arrived_pickup"]],
  ["on_trip", ["accepted", "on_trip"]],
  ["proof_pending", ["accepted", "proof_pending"]],
  ["completed", ["completed", "completed"]],
]);
// dispatchGuard refuses to offer or give up while another job is open.
const OPEN_JOB_STATUSES = new Set(["matching", "reserved", "assigned"]);
const DISPATCHED_ASSIGNMENT_STATUSES = new Set([
  "assigned",
  "accepted",
  "completed",
]);
const DISPATCHED_TASK_STATUSES = new Set([
  "pending_acceptance",
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
]);
// Production no-supply job:order status pairs, each with the trace event saved
// alongside it, from apps/api/src/modules/owned-mobility/owned-mobility.service.ts
// (applyDispatchNoSupplyPolicy).
const NO_SUPPLY_STATUS_PAIRS = new Map([
  ["no_supply:no_supply", "dispatch.no_supply_escalated"],
  ["no_supply:delayed_queue", "dispatch.no_supply_delayed"],
  ["queued:redispatch_required", "dispatch.failed"],
  ["failed:exception_hold", "dispatch.failed"],
]);
const NO_SUPPLY_EVENT_TYPES = new Set(NO_SUPPLY_STATUS_PAIRS.values());
// Order statuses that only applyDispatchNoSupplyPolicy writes, always together
// with a no-supply trace.
const NO_SUPPLY_ORDER_STATUSES = new Set([
  "no_supply",
  "delayed_queue",
  "exception_hold",
  "dispatch_failed",
]);
// A reservation leaves dispatch.failed for these without a "dispatch.*" trace:
// released from exception hold, or reserved on its next job.
const RESERVATION_RELEASED_STATUSES = new Set([
  "ready_for_dispatch",
  "preassigned",
]);

const ISOLATION_KEY_ENV = "UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY";
const READBACK_KEY_ENV = "UNATTENDED_VOICE_ORDER_READBACK_PUBLIC_KEY";
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const OPAQUE_PATTERN = /^[A-Za-z0-9_:.~-]{1,128}$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;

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
const nullableOpaque = (value) => value === null || opaque(value);
const hex64 = (value) => typeof value === "string" && HEX64_PATTERN.test(value);
const nonEmptyText = (value) =>
  typeof value === "string" && value.trim().length > 0;
const nullableText = (value) => value === null || nonEmptyText(value);
const safePositiveInt = (value) => Number.isSafeInteger(value) && value >= 1;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function uniqueOpaqueList(list, { allowEmpty = false } = {}) {
  return (
    Array.isArray(list) &&
    (allowEmpty || list.length > 0) &&
    list.every(opaque) &&
    new Set(list).size === list.length
  );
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
  const key = createPublicKey(pem);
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
  const required = [
    "--expected-sha",
    "--authorization-ref",
    "--load-multiplier",
    "--hosted-authorization",
    "--hosted-evidence",
    "--carrier-records",
    "--provider-records",
    "--isolation-manifest",
    "--order-readback",
  ];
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
    required.every((flag) => options.has(flag)),
    "invalid_input",
  );
  const isolationManifestPath = options.get("--isolation-manifest");
  const orderReadbackPath = options.get("--order-readback");
  options.delete("--isolation-manifest");
  options.delete("--order-readback");
  return { options, isolationManifestPath, orderReadbackPath };
}

function runHostedReconcile(options) {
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
  const scratch = fs.mkdtempSync(join(tmpdir(), "uv-order-check-"));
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
        result.load_multiplier === Number(options.get("--load-multiplier")),
      "verifier_failed",
    );
    const report = pinnedPayload(
      options.get("--hosted-evidence"),
      result.measurement_sha256,
    );
    // Pin authorization payload integrity even though we use result digests directly.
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

function loadHoldoutGroundTruth(expectedHoldoutSha256) {
  const bytes = fs.readFileSync(
    new URL(
      "../../tests/fixtures/unattended-voice/holdout.json",
      import.meta.url,
    ),
  );
  requireEvidence(digest(bytes) === expectedHoldoutSha256, "binding_mismatch");
  const parsed = parseJson(bytes.toString("utf8"));
  requireEvidence(Array.isArray(parsed.scenarios), "invalid_holdout");
  const map = new Map();
  for (const scenario of parsed.scenarios) {
    requireEvidence(
      scenario &&
        typeof scenario.id === "string" &&
        !map.has(scenario.id) &&
        scenario.ground_truth &&
        typeof scenario.ground_truth === "object",
      "invalid_holdout",
    );
    map.set(scenario.id, scenario.ground_truth);
  }
  return map;
}

function loadIndependentKeys(registry) {
  const forbidden = new Set();
  for (const [name, pem] of Object.entries(process.env)) {
    if (
      /^UNATTENDED_VOICE_\w+_PUBLIC_KEY$/.test(name) &&
      name !== ISOLATION_KEY_ENV &&
      name !== READBACK_KEY_ENV &&
      pem
    ) {
      forbidden.add(fingerprint(publicKey(pem)));
    }
  }
  for (const source of Object.values(registry.sources)) {
    forbidden.add(fingerprint(publicKey(source.public_key)));
  }

  const isolationKey = publicKey(process.env[ISOLATION_KEY_ENV]);
  const isolationFp = fingerprint(isolationKey);
  requireEvidence(!forbidden.has(isolationFp), "duplicate_source_key");
  forbidden.add(isolationFp);

  const readbackKey = publicKey(process.env[READBACK_KEY_ENV]);
  const readbackFp = fingerprint(readbackKey);
  requireEvidence(!forbidden.has(readbackFp), "duplicate_source_key");

  return { isolationKey, readbackKey };
}

function validateIsolationManifest(manifest, result, runStartedAt) {
  requireEvidence(
    exactFields(manifest, [
      "schema_version",
      "evidence_class",
      "manifest_id",
      "candidate_sha",
      "authorization_sha256",
      "run",
      "load_multiplier",
      "issued_at",
      "allowed_resource_scope_ids",
      "allowed_driver_ids",
      "allowed_vehicle_ids",
    ]) &&
      manifest.schema_version === 1 &&
      manifest.evidence_class === "sandbox_dispatch_isolation_manifest" &&
      opaque(manifest.manifest_id) &&
      manifest.candidate_sha === result.candidate_sha &&
      manifest.authorization_sha256 === result.authorization_sha256 &&
      isDeepStrictEqual(manifest.run, result.run) &&
      manifest.load_multiplier === result.load_multiplier &&
      uniqueOpaqueList(manifest.allowed_resource_scope_ids) &&
      uniqueOpaqueList(manifest.allowed_driver_ids) &&
      uniqueOpaqueList(manifest.allowed_vehicle_ids),
    "binding_mismatch",
  );
  const issuedAt = timestamp(manifest.issued_at);
  // Pre-approved manifest must be issued strictly before the run starts.
  requireEvidence(issuedAt < runStartedAt, "manifest_issued_after_run_start");
  return {
    allowedScopes: new Set(manifest.allowed_resource_scope_ids),
    allowedDrivers: new Set(manifest.allowed_driver_ids),
    allowedVehicles: new Set(manifest.allowed_vehicle_ids),
  };
}

function validStopAddress(stop) {
  if (stop === null) return true;
  if (!exactFields(stop, ["address", "addressName", "lat", "lng"]))
    return false;
  if (!nullableText(stop.address) || !nullableText(stop.addressName))
    return false;
  if (
    stop.lat !== null &&
    !(
      typeof stop.lat === "number" &&
      Number.isFinite(stop.lat) &&
      stop.lat >= -90 &&
      stop.lat <= 90
    )
  ) {
    return false;
  }
  if (
    stop.lng !== null &&
    !(
      typeof stop.lng === "number" &&
      Number.isFinite(stop.lng) &&
      stop.lng >= -180 &&
      stop.lng <= 180
    )
  ) {
    return false;
  }
  return true;
}

function validBookingRequirements(value) {
  if (value === null) return true;
  return (
    exactFields(value, ["passengerCount"]) &&
    (value.passengerCount === null || safePositiveInt(value.passengerCount))
  );
}

function validateOrderReadbackSchema(
  readback,
  {
    result,
    report,
    registry,
    isolationManifestDigest,
    allowedScopes,
    runStartedAt,
    runFinishedAt,
  },
) {
  requireEvidence(
    exactFields(readback, [
      "schema_version",
      "evidence_class",
      "readback_id",
      "candidate_sha",
      "authorization_sha256",
      "run",
      "load_multiplier",
      "report_sha256",
      "source_registry_sha256",
      "isolation_manifest_sha256",
      "captured_at",
      "window",
      "covered_resource_scope_ids",
      "scope_orders",
      "batches",
    ]) &&
      readback.schema_version === 2 &&
      readback.evidence_class === "offline_voice_order_readback" &&
      opaque(readback.readback_id) &&
      readback.candidate_sha === result.candidate_sha &&
      readback.authorization_sha256 === result.authorization_sha256 &&
      isDeepStrictEqual(readback.run, result.run) &&
      readback.load_multiplier === result.load_multiplier &&
      readback.report_sha256 === result.measurement_sha256 &&
      readback.source_registry_sha256 === result.source_registry_sha256 &&
      readback.isolation_manifest_sha256 === isolationManifestDigest &&
      uniqueOpaqueList(readback.covered_resource_scope_ids) &&
      readback.covered_resource_scope_ids.length === allowedScopes.size &&
      readback.covered_resource_scope_ids.every((id) => allowedScopes.has(id)),
    "binding_mismatch",
  );
  requireEvidence(
    exactFields(readback.window, ["start", "end"]),
    "binding_mismatch",
  );
  const windowStart = timestamp(readback.window.start);
  const windowEnd = timestamp(readback.window.end);
  const capturedAt = timestamp(readback.captured_at);
  requireEvidence(
    windowStart < windowEnd &&
      windowStart <= runStartedAt &&
      windowEnd >= runFinishedAt &&
      capturedAt >= windowEnd &&
      capturedAt <= Date.now(),
    "invalid_readback_window",
  );

  // Validate scope_orders.
  requireEvidence(Array.isArray(readback.scope_orders), "invalid_readback");
  const scopeOrders = new Map();
  for (const order of readback.scope_orders) {
    requireEvidence(
      exactFields(order, [
        "orderId",
        "callId",
        "voiceSessionId",
        "voiceIntentId",
        "customerConfirmationId",
        "resourceScopeId",
        "status",
        "aggregateVersion",
        "createdAt",
        "pickup",
        "dropoff",
        "bookingRequirements",
      ]) &&
        opaque(order.orderId) &&
        !scopeOrders.has(order.orderId) &&
        nullableOpaque(order.callId) &&
        nullableOpaque(order.voiceSessionId) &&
        nullableOpaque(order.voiceIntentId) &&
        nullableOpaque(order.customerConfirmationId) &&
        opaque(order.resourceScopeId) &&
        OWNED_ORDER_STATUSES.has(order.status) &&
        safePositiveInt(order.aggregateVersion) &&
        validStopAddress(order.pickup) &&
        validStopAddress(order.dropoff) &&
        validBookingRequirements(order.bookingRequirements),
      "invalid_readback",
    );
    const createdAt = timestamp(order.createdAt);
    requireEvidence(
      createdAt >= windowStart && createdAt <= windowEnd,
      "invalid_readback_window",
    );
    scopeOrders.set(order.orderId, { ...order, createdAtMs: createdAt });
  }

  // Validate batch and call denominator strictly against the signed registry.
  const verifiedIds = new Set(result.verified_profile_ids);
  requireEvidence(
    Array.isArray(readback.batches) &&
      readback.batches.length === verifiedIds.size,
    "call_denominator_mismatch",
  );
  const seenCandidates = new Set();
  const seenCallsGlobal = new Set();
  const seenConfirmationIds = new Set();
  const seenCommandIds = new Set();
  const seenWorkIds = new Set();
  const seenJobIds = new Set();
  const seenAssignmentIds = new Set();
  const seenTaskIds = new Set();
  const seenTraceIds = new Set();
  const normalizedBatches = [];

  for (const batch of readback.batches) {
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
    const seenBatchCalls = new Set();
    const measuredCases = new Map(
      reportProfile.cases.map((c) => [c.scenario_id, c]),
    );

    const normalizedCalls = [];
    for (const call of batch.calls) {
      requireEvidence(
        exactFields(call, [
          "call_id",
          "scenario_id",
          "input_audio_sha256",
          "voiceSessionId",
          "confirmations",
          "receipts",
          "orderIds",
          "dispatchWorkItems",
          "dispatchJobs",
          "dispatchAssignments",
          "driverTasks",
          "dispatchTraces",
        ]),
        "invalid_readback",
      );
      const registered = expectedCalls.get(call.call_id);
      requireEvidence(
        registered &&
          !seenBatchCalls.has(call.call_id) &&
          !seenCallsGlobal.has(call.call_id) &&
          call.scenario_id === registered.scenario_id &&
          call.input_audio_sha256 === registered.input_audio_sha256,
        "call_denominator_mismatch",
      );
      seenBatchCalls.add(call.call_id);
      seenCallsGlobal.add(call.call_id);

      requireEvidence(
        nullableOpaque(call.voiceSessionId) &&
          uniqueOpaqueList(call.orderIds, { allowEmpty: true }) &&
          Array.isArray(call.confirmations) &&
          Array.isArray(call.receipts) &&
          Array.isArray(call.dispatchWorkItems) &&
          Array.isArray(call.dispatchJobs) &&
          Array.isArray(call.dispatchAssignments) &&
          Array.isArray(call.driverTasks) &&
          Array.isArray(call.dispatchTraces),
        "invalid_readback",
      );

      const confirmations = call.confirmations.map((c) => {
        requireEvidence(
          exactFields(c, [
            "confirmationId",
            "voiceSessionId",
            "intentId",
            "action",
            "confirmationPurpose",
            "state",
            "decision",
            "consumedCommandId",
            "confirmedAt",
          ]) &&
            opaque(c.confirmationId) &&
            !seenConfirmationIds.has(c.confirmationId) &&
            opaque(c.voiceSessionId) &&
            opaque(c.intentId) &&
            nonEmptyText(c.action) &&
            nonEmptyText(c.confirmationPurpose) &&
            nonEmptyText(c.state) &&
            nullableText(c.decision) &&
            nullableOpaque(c.consumedCommandId),
          "invalid_readback",
        );
        seenConfirmationIds.add(c.confirmationId);
        return {
          ...c,
          confirmedAtMs:
            c.confirmedAt === null ? null : timestamp(c.confirmedAt),
        };
      });

      const receipts = call.receipts.map((r) => {
        requireEvidence(
          exactFields(r, [
            "commandId",
            "brandId",
            "callId",
            "intentId",
            "action",
            "payloadHash",
            "status",
            "orderId",
            "resultVersion",
            "updatedAt",
          ]) &&
            opaque(r.commandId) &&
            !seenCommandIds.has(r.commandId) &&
            opaque(r.brandId) &&
            opaque(r.callId) &&
            opaque(r.intentId) &&
            nonEmptyText(r.action) &&
            hex64(r.payloadHash) &&
            RECEIPT_STATUSES.has(r.status) &&
            nullableOpaque(r.orderId) &&
            safePositiveInt(r.resultVersion),
          "invalid_readback",
        );
        seenCommandIds.add(r.commandId);
        return { ...r, updatedAtMs: timestamp(r.updatedAt) };
      });

      const dispatchWorkItems = call.dispatchWorkItems.map((w) => {
        requireEvidence(
          exactFields(w, [
            "workId",
            "commandId",
            "voiceSessionId",
            "workType",
            "dedupeKey",
            "payloadRef",
            "status",
          ]) &&
            opaque(w.workId) &&
            !seenWorkIds.has(w.workId) &&
            opaque(w.commandId) &&
            nullableOpaque(w.voiceSessionId) &&
            nonEmptyText(w.workType) &&
            nonEmptyText(w.dedupeKey) &&
            nullableText(w.payloadRef) &&
            WORK_ITEM_STATUSES.has(w.status),
          "invalid_readback",
        );
        seenWorkIds.add(w.workId);
        return w;
      });

      const dispatchJobs = call.dispatchJobs.map((j) => {
        requireEvidence(
          exactFields(j, ["dispatchJobId", "orderId", "status"]) &&
            opaque(j.dispatchJobId) &&
            !seenJobIds.has(j.dispatchJobId) &&
            opaque(j.orderId) &&
            DISPATCH_JOB_STATUSES.has(j.status),
          "invalid_readback",
        );
        seenJobIds.add(j.dispatchJobId);
        return j;
      });

      const dispatchAssignments = call.dispatchAssignments.map((a) => {
        requireEvidence(
          exactFields(a, [
            "assignmentId",
            "dispatchJobId",
            "orderId",
            "taskId",
            "resourceScopeId",
            "driverId",
            "vehicleId",
            "round",
            "status",
          ]) &&
            opaque(a.assignmentId) &&
            !seenAssignmentIds.has(a.assignmentId) &&
            opaque(a.dispatchJobId) &&
            opaque(a.orderId) &&
            opaque(a.taskId) &&
            opaque(a.resourceScopeId) &&
            opaque(a.driverId) &&
            opaque(a.vehicleId) &&
            (a.round === null || safePositiveInt(a.round)) &&
            DISPATCH_ASSIGNMENT_STATUSES.has(a.status),
          "invalid_readback",
        );
        seenAssignmentIds.add(a.assignmentId);
        return a;
      });

      const driverTasks = call.driverTasks.map((t) => {
        requireEvidence(
          exactFields(t, [
            "taskId",
            "orderId",
            "dispatchJobId",
            "assignmentId",
            "resourceScopeId",
            "driverId",
            "vehicleId",
            "status",
          ]) &&
            opaque(t.taskId) &&
            !seenTaskIds.has(t.taskId) &&
            opaque(t.orderId) &&
            opaque(t.dispatchJobId) &&
            opaque(t.assignmentId) &&
            opaque(t.resourceScopeId) &&
            opaque(t.driverId) &&
            opaque(t.vehicleId) &&
            DRIVER_TASK_STATUSES.has(t.status),
          "invalid_readback",
        );
        seenTaskIds.add(t.taskId);
        return t;
      });

      const dispatchTraces = call.dispatchTraces.map((t) => {
        requireEvidence(
          exactFields(t, [
            "traceId",
            "orderId",
            "eventType",
            "createdAt",
            "dispatchJobId",
            "reasonCode",
            "assignmentId",
            "taskId",
            "driverId",
            "vehicleId",
          ]) &&
            opaque(t.traceId) &&
            !seenTraceIds.has(t.traceId) &&
            opaque(t.orderId) &&
            nullableOpaque(t.dispatchJobId) &&
            nullableText(t.reasonCode) &&
            nullableOpaque(t.assignmentId) &&
            nullableOpaque(t.taskId) &&
            nullableOpaque(t.driverId) &&
            nullableOpaque(t.vehicleId),
          "invalid_readback",
        );
        requireEvidence(
          DISPATCH_TRACE_EVENT_TYPES.has(t.eventType),
          "unknown_dispatch_event_type",
        );
        const createdAtMs = timestamp(t.createdAt);
        requireEvidence(createdAtMs <= capturedAt, "invalid_readback_window");
        seenTraceIds.add(t.traceId);
        return { ...t, createdAtMs };
      });

      const measuredCase = measuredCases.get(call.scenario_id);
      requireEvidence(Boolean(measuredCase), "binding_mismatch");

      normalizedCalls.push({
        ...call,
        confirmations,
        receipts,
        dispatchWorkItems,
        dispatchJobs,
        dispatchAssignments,
        driverTasks,
        dispatchTraces,
        measuredOutcome: measuredCase.outcome,
      });
    }

    normalizedBatches.push({
      candidate_id: batch.candidate_id,
      calls: normalizedCalls,
    });
  }

  return {
    windowStart,
    windowEnd,
    scopeOrders,
    batches: normalizedBatches,
    registeredCalls: seenCallsGlobal,
  };
}

function evaluateOrderAccuracy(order, gt) {
  if (!order || !gt) return "missing";
  const pickup = order.pickup;
  const dropoff = order.dropoff;
  const pax = order.bookingRequirements?.passengerCount ?? null;

  const gtPickup = gt.pickup ?? null;
  const gtDropoff = gt.dropoff ?? null;
  const gtPax =
    typeof gt.passenger_count === "number" ? gt.passenger_count : null;

  // Check any present deterministic fields for mismatch first.
  const mismatch =
    (pickup?.address != null &&
      gtPickup?.address != null &&
      pickup.address !== gtPickup.address) ||
    (pickup?.addressName != null &&
      gtPickup?.landmark != null &&
      pickup.addressName !== gtPickup.landmark) ||
    (dropoff?.address != null &&
      gtDropoff?.address != null &&
      dropoff.address !== gtDropoff.address) ||
    (dropoff?.addressName != null &&
      gtDropoff?.landmark != null &&
      dropoff.addressName !== gtDropoff.landmark) ||
    (pax !== null && gtPax !== null && pax !== gtPax);
  if (mismatch) return "wrong";

  // Any missing required comparison field must be reported as unknown, never zero wrong orders.
  const missing =
    !pickup ||
    !dropoff ||
    !gtPickup ||
    !gtDropoff ||
    pickup.address == null ||
    pickup.addressName == null ||
    pickup.lat == null ||
    pickup.lng == null ||
    dropoff.address == null ||
    dropoff.addressName == null ||
    dropoff.lat == null ||
    dropoff.lng == null ||
    gtPickup.address == null ||
    gtPickup.landmark == null ||
    gtPickup.lat == null ||
    gtPickup.lng == null ||
    gtDropoff.address == null ||
    gtDropoff.landmark == null ||
    gtDropoff.lat == null ||
    gtDropoff.lng == null ||
    pax === null ||
    gtPax === null;
  if (missing) return "missing";

  // No existing contract specifies coordinate tolerance; accept exact equality only.
  if (
    pickup.lat !== gtPickup.lat ||
    pickup.lng !== gtPickup.lng ||
    dropoff.lat !== gtDropoff.lat ||
    dropoff.lng !== gtDropoff.lng
  ) {
    return "coordinate_unknown";
  }

  return "matched";
}

function classifyCallDispatch(call, order, hasCompletedWork) {
  const unknown = (inconsistent) => ({ outcome: "unknown", inconsistent });
  if (order === null) return unknown(true);

  const jobs = new Map(call.dispatchJobs.map((j) => [j.dispatchJobId, j]));
  const tasks = new Map(call.driverTasks.map((t) => [t.taskId, t]));
  const assignedTraces = call.dispatchTraces.filter(
    (t) => t.eventType === "dispatch.assigned",
  );
  const assignedTraceById = new Map(
    assignedTraces.map((t) => [t.assignmentId, t]),
  );
  const activeAssignments = call.dispatchAssignments.filter((a) =>
    DISPATCHED_ASSIGNMENT_STATUSES.has(a.status),
  );
  const openJobs = call.dispatchJobs.filter((j) =>
    OPEN_JOB_STATUSES.has(j.status),
  );

  // Check relational integrity across all dispatch entities for this call.
  const relationalValid =
    [
      ...call.dispatchJobs,
      ...call.dispatchAssignments,
      ...call.driverTasks,
      ...call.dispatchTraces,
    ].every((rec) => rec.orderId === order.orderId) &&
    openJobs.length <= 1 &&
    activeAssignments.length <= 1 &&
    // One driver task and one dispatch.assigned trace per assignment, no more.
    call.driverTasks.length === call.dispatchAssignments.length &&
    assignedTraces.length === call.dispatchAssignments.length &&
    call.dispatchAssignments.every((a) => {
      const task = tasks.get(a.taskId);
      const trace = assignedTraceById.get(a.assignmentId);
      return (
        a.resourceScopeId === order.resourceScopeId &&
        task?.resourceScopeId === a.resourceScopeId &&
        DISPATCHED_ASSIGNMENT_STATUSES.has(a.status) ===
          DISPATCHED_TASK_STATUSES.has(task.status) &&
        [task, trace].every(
          (rec) =>
            rec?.assignmentId === a.assignmentId &&
            rec.dispatchJobId === a.dispatchJobId &&
            rec.taskId === a.taskId &&
            rec.driverId === a.driverId &&
            rec.vehicleId === a.vehicleId,
        )
      );
    }) &&
    call.dispatchTraces.every(
      (t) =>
        t.createdAtMs >= order.createdAtMs &&
        (t.dispatchJobId === null
          ? !DISPATCH_TRACE_EVENT_TYPES.get(t.eventType)
          : jobs.has(t.dispatchJobId)) &&
        (t.eventType === "dispatch.assigned" ||
          (t.assignmentId === null &&
            t.taskId === null &&
            t.driverId === null &&
            t.vehicleId === null)),
    );

  if (!relationalValid) return unknown(true);
  if (!hasCompletedWork) return unknown(false);

  // Manual assignment or reassignment has no round to verify.
  if (
    call.dispatchAssignments.some((a) => a.round === null) ||
    call.dispatchTraces.some((t) => t.eventType === "dispatch.reassigned")
  ) {
    return unknown(false);
  }
  const rounds = new Set(call.dispatchAssignments.map((a) => a.round));
  // A gap means a missing assignment: each round follows the previous offer.
  if (Math.max(0, ...rounds) !== rounds.size) return unknown(true);
  // A repeated round is a legitimate restart, but which one is latest is not
  // recorded (see the header).
  if (rounds.size !== call.dispatchAssignments.length) return unknown(false);

  const offerTimes = [...call.dispatchAssignments]
    .sort((a, b) => a.round - b.round)
    .map((a) => assignedTraceById.get(a.assignmentId).createdAtMs);
  if (offerTimes.some((time, i) => i > 0 && time < offerTimes[i - 1])) {
    return unknown(true);
  }

  const [active] = activeAssignments;
  if (active) {
    const lastOfferAt = offerTimes.at(-1);
    // Any other event ends the current offer, so none may follow the last one.
    const lastEndingAt = Math.max(
      -Infinity,
      ...call.dispatchTraces
        .filter(
          (t) =>
            t.eventType !== "dispatch.matching" &&
            t.eventType !== "dispatch.assigned",
        )
        .map((t) => t.createdAtMs),
    );
    if (
      active.round !== rounds.size ||
      jobs.get(active.dispatchJobId).status !== "assigned" ||
      !isDeepStrictEqual(DISPATCHED_STATUSES.get(order.status), [
        active.status,
        tasks.get(active.taskId).status,
      ]) ||
      lastEndingAt > lastOfferAt
    ) {
      return unknown(true);
    }
    if (lastEndingAt === lastOfferAt) return unknown(false);
    return { outcome: "dispatched", inconsistent: false };
  }

  const noSupplyTraces = call.dispatchTraces.filter((t) =>
    NO_SUPPLY_EVENT_TYPES.has(t.eventType),
  );
  if (noSupplyTraces.length === 0) {
    return unknown(DISPATCHED_STATUSES.has(order.status));
  }
  const lastNoSupplyAt = Math.max(...noSupplyTraces.map((t) => t.createdAtMs));
  const last = noSupplyTraces.find((t) => t.createdAtMs === lastNoSupplyAt);
  const pair = `${jobs.get(last.dispatchJobId).status}:${order.status}`;
  const pairMatches = NO_SUPPLY_STATUS_PAIRS.get(pair) === last.eventType;

  // Any other event at or after the last no-supply one supersedes it, except
  // that its own job began matching before it.
  const later = call.dispatchTraces.filter(
    (t) => t.createdAtMs > lastNoSupplyAt,
  );
  if (later.length === 0) {
    const sameTime = call.dispatchTraces.some(
      (t) =>
        t !== last &&
        t.createdAtMs === lastNoSupplyAt &&
        (t.eventType !== "dispatch.matching" ||
          t.dispatchJobId !== last.dispatchJobId),
    );
    if (sameTime) return unknown(false);
    if (openJobs.length === 0 && pairMatches) {
      return { outcome: "no_supply", inconsistent: false };
    }
    return unknown(
      order.status !== "cancelled" &&
        !(
          last.eventType === "dispatch.failed" &&
          RESERVATION_RELEASED_STATUSES.has(order.status)
        ),
    );
  }

  // Superseded, so never no_supply. The order may have moved on, but it cannot
  // still be in a state that only the last no-supply result or an active offer
  // explains.
  if (
    !DISPATCHED_STATUSES.has(order.status) &&
    !NO_SUPPLY_ORDER_STATUSES.has(order.status) &&
    !NO_SUPPLY_STATUS_PAIRS.has(pair)
  ) {
    return unknown(false);
  }
  // A reservation's queued job stays queued while its next job is offered, and
  // a rejected offer returns the order to redispatch_required.
  if (
    order.status === "redispatch_required" &&
    later.some(
      (t) =>
        t.eventType === "dispatch.assigned" &&
        t.dispatchJobId !== last.dispatchJobId,
    )
  ) {
    return unknown(false);
  }
  // redispatchOrderDurably closes every job, opens a new one, and stamps its
  // own trace last. When the new job finds no supply, that trace is therefore
  // often a moment newer than the no-supply one it caused.
  const redispatchedWithoutSupply =
    pairMatches &&
    later.length === 1 &&
    later[0].eventType === "dispatch.redispatch_required" &&
    jobs.size > 1 &&
    call.dispatchJobs.every(
      (j) => j.dispatchJobId === last.dispatchJobId || j.status === "closed",
    ) &&
    call.dispatchTraces.every(
      (t) => t === last || t.dispatchJobId !== last.dispatchJobId,
    );
  return unknown(!redispatchedWithoutSupply);
}

function reconcileOrders(context, output) {
  const {
    result,
    report,
    registry,
    holdoutGt,
    isolationKey,
    readbackKey,
    isolationManifestPath,
    orderReadbackPath,
  } = context;
  const runStartedAt = timestamp(report.started_at);
  const runFinishedAt = timestamp(report.finished_at);

  const manifestEnvelope = verifySignedEnvelope(
    isolationManifestPath,
    isolationKey,
    "invalid_manifest_signature",
  );
  const isolation = validateIsolationManifest(
    manifestEnvelope.data,
    result,
    runStartedAt,
  );

  const readbackEnvelope = verifySignedEnvelope(
    orderReadbackPath,
    readbackKey,
    "invalid_readback_signature",
  );
  const readback = validateOrderReadbackSchema(readbackEnvelope.data, {
    result,
    report,
    registry,
    isolationManifestDigest: manifestEnvelope.digest,
    allowedScopes: isolation.allowedScopes,
    runStartedAt,
    runFinishedAt,
  });

  // Scope-wide indexing across all orders observed in the isolated scopes.
  const { scopeOrders, registeredCalls, windowStart, windowEnd } = readback;
  const ordersByCallId = new Map();
  const ordersBySessionId = new Map();
  const ordersByConfirmation = new Map();
  const ordersByIntent = new Map();
  const orderCalls = new Map();
  let scopeIsolationViolations = 0;

  const pushMapList = (map, key, val) => {
    if (key === null) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(val);
  };

  for (const order of scopeOrders.values()) {
    if (!isolation.allowedScopes.has(order.resourceScopeId)) {
      scopeIsolationViolations++;
    }
    pushMapList(ordersByCallId, order.callId, order);
    pushMapList(ordersBySessionId, order.voiceSessionId, order);
    pushMapList(
      ordersByConfirmation,
      order.customerConfirmationId,
      order.orderId,
    );
    pushMapList(ordersByIntent, order.voiceIntentId, order.orderId);
    if (order.callId !== null && registeredCalls.has(order.callId)) {
      if (!orderCalls.has(order.orderId))
        orderCalls.set(order.orderId, new Set());
      orderCalls.get(order.orderId).add(order.callId);
    }
  }

  for (const batch of readback.batches) {
    for (const call of batch.calls) {
      for (const orderId of call.orderIds) {
        if (!orderCalls.has(orderId)) orderCalls.set(orderId, new Set());
        orderCalls.get(orderId).add(call.call_id);
      }
    }
  }

  const seenSessions = new Set();
  const sharedSessions = new Set();
  for (const batch of readback.batches) {
    for (const call of batch.calls) {
      if (call.voiceSessionId === null) continue;
      if (seenSessions.has(call.voiceSessionId)) {
        sharedSessions.add(call.voiceSessionId);
      }
      seenSessions.add(call.voiceSessionId);
    }
  }

  let duplicateConfirmationOrders = 0;
  const duplicatedConfirmations = new Set();
  for (const [confirmationId, ids] of ordersByConfirmation.entries()) {
    if (ids.length > 1) {
      duplicateConfirmationOrders++;
      duplicatedConfirmations.add(confirmationId);
    }
  }
  let duplicateIntentOrders = 0;
  const duplicatedIntents = new Set();
  for (const [intentId, ids] of ordersByIntent.entries()) {
    if (ids.length > 1) {
      duplicateIntentOrders++;
      duplicatedIntents.add(intentId);
    }
  }
  let unattributedOrders = 0;
  for (const order of scopeOrders.values()) {
    if (order.callId === null || !registeredCalls.has(order.callId)) {
      unattributedOrders++;
    }
  }
  let sharedOrderAcrossCalls = 0;
  const sharedOrders = new Set();
  for (const [orderId, callIds] of orderCalls.entries()) {
    if (callIds.size > 1) {
      sharedOrderAcrossCalls++;
      sharedOrders.add(orderId);
    }
  }

  const scopeChecks = {
    total_scope_orders: scopeOrders.size,
    scope_isolation_violations: scopeIsolationViolations,
    duplicate_confirmation_orders: duplicateConfirmationOrders,
    duplicate_intent_orders: duplicateIntentOrders,
    unattributed_orders: unattributedOrders,
    shared_order_across_calls: sharedOrderAcrossCalls,
  };

  let totalIsolationViolations = scopeIsolationViolations;
  const sortedBatches = [...readback.batches].sort((a, b) =>
    a.candidate_id.localeCompare(b.candidate_id),
  );

  const profiles = sortedBatches.map((batch) => {
    const linkage = {
      self_reported_booked: 0,
      self_reported_non_booked: 0,
      booked_consistent: 0,
      booked_inconsistent: 0,
      non_booked_consistent: 0,
      non_booked_inconsistent: 0,
      unexpected_orders_for_non_booked: 0,
    };
    const orderAccuracy = {
      matched: 0,
      wrong_orders: 0,
      unknown: 0,
      missing_comparison_fields: 0,
      coordinate_mismatch_unknown: 0,
    };
    const dispatchOutcomes = {
      dispatched: 0,
      no_supply: 0,
      unknown: 0,
      inconsistent: 0,
    };
    const isolationStats = {
      violations: 0,
      unapproved_driver: 0,
      unapproved_vehicle: 0,
      unapproved_scope: 0,
    };

    for (const call of batch.calls) {
      const associatedOrderIds = new Set(call.orderIds);
      for (const o of ordersByCallId.get(call.call_id) ?? []) {
        associatedOrderIds.add(o.orderId);
      }
      if (call.voiceSessionId !== null) {
        for (const o of ordersBySessionId.get(call.voiceSessionId) ?? []) {
          associatedOrderIds.add(o.orderId);
        }
      }

      // Check sandbox isolation across EVERY dispatch record for this call,
      // including historical/rejected rounds and non-booked calls.
      let callIsolationViolation = false;
      const flagScope = (scopeId) => {
        if (!isolation.allowedScopes.has(scopeId)) {
          isolationStats.unapproved_scope++;
          callIsolationViolation = true;
        }
      };
      const flagDriver = (driverId) => {
        if (!isolation.allowedDrivers.has(driverId)) {
          isolationStats.unapproved_driver++;
          callIsolationViolation = true;
        }
      };
      const flagVehicle = (vehicleId) => {
        if (!isolation.allowedVehicles.has(vehicleId)) {
          isolationStats.unapproved_vehicle++;
          callIsolationViolation = true;
        }
      };

      for (const orderId of associatedOrderIds) {
        const order = scopeOrders.get(orderId);
        if (order) flagScope(order.resourceScopeId);
      }
      // A job without its owning order has no provable scope and must fail.
      for (const j of call.dispatchJobs) {
        flagScope(scopeOrders.get(j.orderId)?.resourceScopeId);
      }
      for (const a of call.dispatchAssignments) {
        flagScope(a.resourceScopeId);
        flagDriver(a.driverId);
        flagVehicle(a.vehicleId);
      }
      for (const t of call.driverTasks) {
        flagScope(t.resourceScopeId);
        flagDriver(t.driverId);
        flagVehicle(t.vehicleId);
      }
      for (const t of call.dispatchTraces) {
        if (t.driverId !== null) flagDriver(t.driverId);
        if (t.vehicleId !== null) flagVehicle(t.vehicleId);
      }
      if (callIsolationViolation) isolationStats.violations++;

      if (call.measuredOutcome !== "booked") {
        linkage.self_reported_non_booked++;
        const hasUnexpectedOrder = associatedOrderIds.size > 0;
        const hasBookingReceipt = call.receipts.some(
          (r) =>
            r.orderId !== null ||
            (r.action === "create_owned_order" && r.status === "succeeded"),
        );
        const hasSharedSession =
          call.voiceSessionId !== null &&
          sharedSessions.has(call.voiceSessionId);
        const hasDispatchActivity =
          call.dispatchWorkItems.length > 0 ||
          call.dispatchJobs.length > 0 ||
          call.dispatchAssignments.length > 0 ||
          call.driverTasks.length > 0 ||
          call.dispatchTraces.length > 0;
        if (hasUnexpectedOrder) {
          linkage.unexpected_orders_for_non_booked++;
        } else if (
          hasBookingReceipt ||
          hasDispatchActivity ||
          hasSharedSession
        ) {
          linkage.non_booked_inconsistent++;
        } else {
          linkage.non_booked_consistent++;
        }
        continue;
      }

      // Booked call: require strict 1:1 confirmation -> receipt -> order -> work item linkage.
      linkage.self_reported_booked++;
      const scopeOrdersForCall = ordersByCallId.get(call.call_id) ?? [];
      const singleOrderId =
        call.orderIds.length === 1 ? call.orderIds[0] : null;
      const order = singleOrderId
        ? (scopeOrders.get(singleOrderId) ?? null)
        : null;
      const uniqueOrderResolved =
        order !== null &&
        associatedOrderIds.size === 1 &&
        scopeOrdersForCall.length === 1 &&
        scopeOrdersForCall[0].orderId === order.orderId &&
        !sharedOrders.has(order.orderId) &&
        !(
          order.customerConfirmationId !== null &&
          duplicatedConfirmations.has(order.customerConfirmationId)
        ) &&
        !(
          order.voiceIntentId !== null &&
          duplicatedIntents.has(order.voiceIntentId)
        );

      const bookingConfirmations = call.confirmations.filter(
        (c) =>
          c.action === "create_booking" &&
          c.confirmationPurpose === "create_booking" &&
          c.state !== "invalidated",
      );
      const confirmation =
        bookingConfirmations.length === 1 ? bookingConfirmations[0] : null;
      const confirmationValid =
        call.voiceSessionId !== null &&
        !sharedSessions.has(call.voiceSessionId) &&
        confirmation !== null &&
        confirmation.voiceSessionId === call.voiceSessionId &&
        confirmation.state === "consumed" &&
        confirmation.decision === "confirm" &&
        confirmation.confirmedAtMs !== null &&
        confirmation.confirmedAtMs >= runStartedAt &&
        confirmation.confirmedAtMs <= runFinishedAt;

      const bookingReceipts = call.receipts.filter(
        (r) => r.action === "create_owned_order" && r.status !== "rejected",
      );
      const receipt = bookingReceipts.length === 1 ? bookingReceipts[0] : null;
      const receiptValid =
        confirmationValid &&
        order !== null &&
        receipt !== null &&
        receipt.status === "succeeded" &&
        receipt.callId === call.call_id &&
        receipt.intentId === confirmation.intentId &&
        receipt.orderId === order.orderId &&
        call.receipts.every(
          (r) => r.orderId === null || r.orderId === order.orderId,
        ) &&
        (confirmation.consumedCommandId === null ||
          confirmation.consumedCommandId === receipt.commandId) &&
        receipt.updatedAtMs >= windowStart &&
        receipt.updatedAtMs <= windowEnd;

      const orderValid =
        uniqueOrderResolved &&
        confirmationValid &&
        receiptValid &&
        order.callId === call.call_id &&
        order.voiceSessionId === call.voiceSessionId &&
        order.voiceIntentId === confirmation.intentId &&
        order.customerConfirmationId === confirmation.confirmationId &&
        order.aggregateVersion >= receipt.resultVersion &&
        order.status !== "cancelled" &&
        order.createdAtMs >= confirmation.confirmedAtMs &&
        order.createdAtMs >= runStartedAt &&
        order.createdAtMs <= runFinishedAt;

      const dispatchWorkItems = call.dispatchWorkItems.filter(
        (w) => w.workType === "request_dispatch",
      );
      const dispatchWork =
        dispatchWorkItems.length === 1 ? dispatchWorkItems[0] : null;
      const dispatchWorkValid =
        receiptValid &&
        dispatchWork !== null &&
        dispatchWork.commandId === receipt.commandId &&
        dispatchWork.voiceSessionId === call.voiceSessionId &&
        dispatchWork.dedupeKey === `${receipt.commandId}:request_dispatch` &&
        dispatchWork.payloadRef === receipt.commandId &&
        ACTIVE_WORK_ITEM_STATUSES.has(dispatchWork.status);

      if (
        uniqueOrderResolved &&
        confirmationValid &&
        receiptValid &&
        orderValid &&
        dispatchWorkValid
      ) {
        linkage.booked_consistent++;
      } else {
        linkage.booked_inconsistent++;
      }

      // Accuracy comparison against holdout ground_truth.
      const accuracy = evaluateOrderAccuracy(
        uniqueOrderResolved ? order : null,
        holdoutGt.get(call.scenario_id) ?? null,
      );
      if (accuracy === "matched") {
        orderAccuracy.matched++;
      } else if (accuracy === "wrong") {
        orderAccuracy.wrong_orders++;
      } else if (accuracy === "coordinate_unknown") {
        orderAccuracy.unknown++;
        orderAccuracy.coordinate_mismatch_unknown++;
      } else {
        orderAccuracy.unknown++;
        orderAccuracy.missing_comparison_fields++;
      }

      // Dispatch outcome classification.
      const hasCompletedWork =
        dispatchWorkValid && dispatchWork.status === "completed";
      const dispatch = classifyCallDispatch(
        call,
        uniqueOrderResolved ? order : null,
        hasCompletedWork,
      );
      dispatchOutcomes[dispatch.outcome]++;
      if (dispatch.inconsistent) dispatchOutcomes.inconsistent++;
    }

    totalIsolationViolations += isolationStats.violations;

    const candidateConsistent =
      linkage.booked_inconsistent === 0 &&
      linkage.unexpected_orders_for_non_booked === 0 &&
      linkage.non_booked_inconsistent === 0 &&
      orderAccuracy.wrong_orders === 0 &&
      orderAccuracy.unknown === 0 &&
      dispatchOutcomes.inconsistent === 0 &&
      dispatchOutcomes.unknown === 0 &&
      isolationStats.violations === 0;

    return {
      candidate_id: batch.candidate_id,
      call_denominator: batch.calls.length,
      status: candidateConsistent ? "consistent" : "inconsistent",
      linkage,
      order_accuracy: orderAccuracy,
      dispatch_outcomes: dispatchOutcomes,
      isolation: isolationStats,
    };
  });

  const scopeClean =
    scopeChecks.scope_isolation_violations === 0 &&
    scopeChecks.duplicate_confirmation_orders === 0 &&
    scopeChecks.duplicate_intent_orders === 0 &&
    scopeChecks.unattributed_orders === 0 &&
    scopeChecks.shared_order_across_calls === 0;

  output.candidate_sha = result.candidate_sha;
  output.load_multiplier = result.load_multiplier;
  output.isolation_manifest_sha256 = manifestEnvelope.digest;
  output.order_readback_sha256 = readbackEnvelope.digest;
  output.isolation_status =
    totalIsolationViolations === 0 ? "passed" : "failed";
  output.scope_checks = scopeChecks;
  output.profiles = profiles;
  output.status =
    scopeClean &&
    output.isolation_status === "passed" &&
    profiles.length > 0 &&
    profiles.every((p) => p.status === "consistent")
      ? "consistent"
      : "inconsistent";
}

const output = {
  mode: "offline_order_reconciliation",
  evidence_class: "offline_order_dispatch_isolation_reconciliation",
  synthetic_or_offline: true,
  live_acceptance_granted: false,
  scoring_status: "pending_live_telephony_verification",
  coordinate_comparison_policy: "exact_match_only_unmatched_reported_unknown",
  notice:
    "Offline reconciliation only; must not be treated as live telephony acceptance or sandbox_dispatch_isolation_evidence.",
  status: "unverified",
  isolation_status: "unverified",
};

try {
  const { options, isolationManifestPath, orderReadbackPath } = parseCli(
    process.argv.slice(2),
  );
  const { result, report, registry } = runHostedReconcile(options);
  const holdoutGt = loadHoldoutGroundTruth(result.holdout_sha256);
  const { isolationKey, readbackKey } = loadIndependentKeys(registry);
  reconcileOrders(
    {
      result,
      report,
      registry,
      holdoutGt,
      isolationKey,
      readbackKey,
      isolationManifestPath,
      orderReadbackPath,
    },
    output,
  );
} catch (error) {
  // Never reflect input data, file paths, keys, IDs, addresses, or verifier errors.
  output.status = "unverified";
  output.isolation_status = "unverified";
  output.reason = error instanceof Refusal ? error.code : "verification_failed";
}

console.log(JSON.stringify(output));
if (output.status !== "consistent") process.exitCode = 1;
