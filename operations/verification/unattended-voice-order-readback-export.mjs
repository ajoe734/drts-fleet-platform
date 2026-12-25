#!/usr/bin/env node
/**
 * UV-EXEC-028-DEV-9 (development_for: UV-EXEC-028):
 * Read-only PostgreSQL exporter producing unsigned
 * `offline_voice_order_readback` JSON for verification by
 * `operations/verification/unattended-voice-order-reconciliation.mjs`.
 *
 * Baseline `origin/dev` SHA verified at implementation start:
 *   b90c9cad6a487ee05959a01d69b4ed8999927281
 * Merged `origin/dev` SHA for v2 readback contract alignment:
 *   7bd3d8251fdece9cc03d592d79dc5ed3891e2d93
 *   (Includes 4d7805185e905b7f19e48a7197e6ba7869fd634b / DEV-FIX-8851D970B0BBA855.)
 *   (No existing script in the repository produces `offline_voice_order_readback`.)
 *
 * ============================================================================
 * Authoritative Runtime Tables (verified against production writers)
 * ============================================================================
 * Production writers (`OwnedMobilityRepository`, `OwnedMobilityService`,
 * `VoiceCommandRunnerService`, `VoiceDomainToolPorts`) persist exclusively to:
 *   - `ops.phase1_owned_orders` (V0011, V0034, V0056, V0064, V0081, V0088, V0089)
 *   - `ops.phase1_dispatch_jobs` (V0011, V0034)
 *   - `ops.phase1_dispatch_assignments` (V0011)
 *   - `ops.phase1_driver_tasks` (V0011, V0034, V0066, V0144)
 *   - `ops.phase1_dispatch_trace_logs` (V0011)
 *   - `ops.dispatch_resource_reservations` (V0087, V0090, V0091)
 *   - `crm.phase1_call_sessions` (V0011, V0088, V0147)
 *   - `voice.session` (V0086, V0147)
 *   - `voice.intent` (V0086, V0147)
 *   - `voice.call_resource_link` (V0147)
 *   - `voice.confirmation` (V0086, V0147)
 *   - `voice.command_receipt` (V0086)
 *   - `voice.booking_audit_intent` (V0092)
 *   - `voice.work_item` (V0086)
 *
 * Legacy canonical V0006 tables (`ops.orders`, `ops.dispatch_jobs`,
 * `ops.dispatch_attempts`, `ops.dispatch_assignments`, `ops.trips`,
 * `ops.dispatch_trace_logs`) are NOT written by the runtime API modules.
 *
 * ============================================================================
 * Column-by-Column Field Mapping (`offline_voice_order_readback` v2)
 * ============================================================================
 * Top-level envelope fields:
 *   schema_version             <- constant 2 (v1 is refused by reconciler)
 *   evidence_class             <- constant "offline_voice_order_readback"
 *   readback_id                <- --readback-id flag or deterministic hash ID
 *   candidate_sha              <- signed source registry.candidate_sha (== report)
 *   authorization_sha256       <- signed source registry.authorization_sha256 (== report, manifest)
 *   run                        <- signed source registry.run (== report, manifest)
 *   load_multiplier            <- signed hosted report.load_multiplier (== manifest)
 *   report_sha256              <- SHA-256 of verified hosted-evidence raw payload
 *   source_registry_sha256     <- SHA-256 of verified source-trust-registry raw payload
 *   isolation_manifest_sha256  <- SHA-256 of verified isolation-manifest raw payload
 *   captured_at                <- DB transaction snapshot `SELECT now()` (ISO UTC)
 *   window.start               <- --window-start CLI flag (validated <= report.started_at)
 *   window.end                 <- --window-end CLI flag (validated >= report.finished_at, <= now)
 *   covered_resource_scope_ids <- signed isolation manifest.allowed_resource_scope_ids
 *
 * `scope_orders[]` inclusion rule:
 *   All rows in `covered_resource_scope_ids` within `[window.start, window.end]`
 *   (including rows with `call_id IS NULL`, plus any in-window row with missing,
 *   blank, or non-string `resourceScopeId` so we fail closed), PLUS any row
 *   linked to a registered call via ANY persisted order-to-call link (out-of-window
 *   handling preserved unchanged):
 *     - Order-side links (`ops.phase1_owned_orders`): `call_id`, `voice_intent_id`,
 *       `customer_confirmation_id`, `record.voiceSessionId`,
 *       `record.bookingActor.voiceSessionId`, and `record.commandId` (mapped back
 *       to its call via `voice.command_receipt.command_id`). JSON fields are
 *       compared strictly as text with empty string treated as absent (never cast
 *       to `uuid`), so malformed/empty JSON values never abort export.
 *     - Cross-table links: `voice.command_receipt.order_id`,
 *       `voice.intent.bound_order_id`, `voice.intent.target_resource_ref`
 *       (`target_resource_type = 'order'`, or any non-empty ref matching an actual
 *       `ops.phase1_owned_orders.order_id`), `voice.call_resource_link`
 *       (`resource_type = 'order'`), `crm.phase1_call_sessions.linked_order_id`,
 *       and `voice.booking_audit_intent.order_id`.
 *
 * Explicit link inclusion/exclusion decisions:
 *   - `voice.booking_audit_intent.order_id` — INCLUDED: append-only audit intent
 *     (V0092) written in the same booking commit transaction by both production
 *     writers (`recordBookingAuditAndEnqueueFollowUp` in
 *     `apps/api/src/modules/voice-booking/voice-command-runner.service.ts:211-232`)
 *     with FKs to `voice.command_receipt(command_id)` and
 *     `ops.phase1_owned_orders(order_id)`. Ensures an order committed by a
 *     registered call's command is captured even if `voice.command_receipt.order_id`
 *     or order-side `call_id` is absent/corrupted.
 *   - `voice.passenger_proof.order_id` — EXCLUDED: (1) unused in runtime
 *     production code (0 readers/writers in `apps/api/src/`; V0147 superseded
 *     identity verification with `voice.identity_grant`), and (2) semantically
 *     records a short-lived caller verification/read-access proof (`method`,
 *     `verified_contact_ref`, `allowed_actions`, `order_scope`) rather than
 *     booking creation or order ownership; pulling access-proof rows into
 *     `scope_orders` / `call.orderIds` would conflate read-access verification
 *     with order creation/mutation and risk pulling unrelated pre-window orders.
 *
 * `scope_orders[]` columns:
 *   orderId                    <- ops.phase1_owned_orders.order_id
 *   callId                     <- ops.phase1_owned_orders.call_id (generated from record->>'callId')
 *   voiceSessionId             <- direct ownership precedence (including unregistered calls):
 *                                 ops.phase1_owned_orders.record->>'voiceSessionId',
 *                                 record->'bookingActor'->>'voiceSessionId',
 *                                 voice.intent.voice_session_id (by voice_intent_id or bound_order_id),
 *                                 voice.session.voice_session_id (by call_id),
 *                                 crm.phase1_call_sessions.voice_session_id (by call_id),
 *                                 voice.call_resource_link.voice_session_id (by order_id + call_id),
 *                                 voice.confirmation.voice_session_id (by customer_confirmation_id),
 *                                 voice.command_receipt / work_item session (by record.commandId),
 *                                 or unique session across orderSessionIds (by order_id)
 *   voiceIntentId              <- ops.phase1_owned_orders.voice_intent_id (generated from record->>'voiceIntentId')
 *   customerConfirmationId     <- ops.phase1_owned_orders.customer_confirmation_id (generated from record->>'customerConfirmationId')
 *   resourceScopeId            <- COALESCE(record->>'resourceScopeId', record->'bookingQualification'->>'resourceScopeId')
 *                                 [fail closed if NULL on any exported order]
 *   status                     <- ops.phase1_owned_orders.status
 *   aggregateVersion           <- ops.phase1_owned_orders.aggregate_version (generated from record->>'aggregateVersion', default 1 in V0089)
 *   createdAt                  <- ops.phase1_owned_orders.created_at (ISO UTC)
 *   pickup                     <- ops.phase1_owned_orders.record->'pickup' ({ address, addressName, lat, lng }) or null
 *   dropoff                    <- ops.phase1_owned_orders.record->'dropoff' ({ address, addressName, lat, lng }) or null
 *   bookingRequirements        <- ops.phase1_owned_orders.record->'bookingRequirements' ({ passengerCount }) or null
 *
 * `batches[]` metadata:
 *   candidate_id               <- signed source registry.batches[].candidate_id
 *   batch_id                   <- signed source registry.batches[].batch_id
 *   runtime_profile_sha256     <- signed source registry.batches[].runtime_profile_sha256
 *   measurement_sha256         <- signed source registry.batches[].measurement_sha256 (verified vs report)
 *
 * `batches[].calls[]`:
 *   call_id                    <- signed source registry.batches[].calls[].call_id
 *   scenario_id                <- signed source registry.batches[].calls[].scenario_id
 *   input_audio_sha256         <- signed source registry.batches[].calls[].input_audio_sha256
 *   voiceSessionId             <- voice.session.voice_session_id (by call_id) or crm.phase1_call_sessions.voice_session_id
 *   orderIds                   <- sorted distinct order_ids associated via all included links:
 *                                 ops.phase1_owned_orders.{call_id,voice_intent_id,customer_confirmation_id,
 *                                 record.voiceSessionId,record.bookingActor.voiceSessionId,record.commandId},
 *                                 voice.intent.{bound_order_id,target_resource_ref},
 *                                 voice.command_receipt.order_id,
 *                                 voice.booking_audit_intent.order_id,
 *                                 voice.call_resource_link (resource_type='order'),
 *                                 crm.phase1_call_sessions.linked_order_id (no deduplication of distinct orders)
 *
 * `batches[].calls[].confirmations[]` (`voice.confirmation`):
 *   confirmationId             <- voice.confirmation.confirmation_id
 *   voiceSessionId             <- voice.confirmation.voice_session_id
 *   intentId                   <- voice.confirmation.intent_id
 *   action                     <- voice.confirmation.action
 *   confirmationPurpose        <- voice.confirmation.confirmation_purpose (V0147)
 *   state                      <- voice.confirmation.state
 *   decision                   <- voice.confirmation.decision (V0147)
 *   consumedCommandId          <- voice.confirmation.consumed_command_id
 *   confirmedAt                <- voice.confirmation.confirmed_at (ISO UTC or null)
 *
 * `batches[].calls[].receipts[]` (`voice.command_receipt`):
 *   commandId                  <- voice.command_receipt.command_id
 *   brandId                    <- voice.command_receipt.brand_id
 *   callId                     <- voice.command_receipt.call_id
 *   intentId                   <- voice.command_receipt.intent_id
 *   action                     <- voice.command_receipt.action
 *   payloadHash                <- voice.command_receipt.payload_hash
 *   status                     <- voice.command_receipt.status
 *   orderId                    <- voice.command_receipt.order_id
 *   resultVersion              <- voice.command_receipt.result_version
 *   updatedAt                  <- voice.command_receipt.updated_at (ISO UTC)
 *
 * `batches[].calls[].dispatchWorkItems[]` (`voice.work_item`, work_type = 'request_dispatch'):
 *   workId                     <- voice.work_item.work_id
 *   commandId                  <- voice.work_item.command_id (fail closed if NULL)
 *   voiceSessionId             <- voice.work_item.voice_session_id
 *   workType                   <- voice.work_item.work_type
 *   dedupeKey                  <- voice.work_item.dedupe_key
 *   payloadRef                 <- voice.work_item.payload_ref
 *   status                     <- voice.work_item.status
 *
 * `batches[].calls[].dispatchJobs[]` (`ops.phase1_dispatch_jobs`):
 *   dispatchJobId              <- ops.phase1_dispatch_jobs.dispatch_job_id
 *   orderId                    <- ops.phase1_dispatch_jobs.order_id
 *   status                     <- ops.phase1_dispatch_jobs.status
 *                                 (no `resourceScopeId` in v2; reconciler reads job scope from owning order)
 *
 * `batches[].calls[].dispatchAssignments[]` (`ops.phase1_dispatch_assignments`):
 *   assignmentId               <- ops.phase1_dispatch_assignments.assignment_id
 *   dispatchJobId              <- ops.phase1_dispatch_assignments.dispatch_job_id
 *   orderId                    <- ops.phase1_dispatch_assignments.order_id
 *   taskId                     <- ops.phase1_dispatch_assignments.task_id
 *   resourceScopeId            <- COALESCE(record->>'resourceScopeId', record->'bookingQualification'->>'resourceScopeId')
 *                                 [fail closed if NULL; never copied from order]
 *   driverId                   <- ops.phase1_dispatch_assignments.record->>'driverId'
 *   vehicleId                  <- ops.phase1_dispatch_assignments.record->>'vehicleId'
 *   round                      <- ops.phase1_dispatch_assignments.record->'assignmentVersion'
 *                                 (positive safe integer, or null when absent for manual assignment/reassignment)
 *   status                     <- ops.phase1_dispatch_assignments.status
 *
 * `batches[].calls[].driverTasks[]` (`ops.phase1_driver_tasks`):
 *   taskId                     <- ops.phase1_driver_tasks.task_id
 *   orderId                    <- ops.phase1_driver_tasks.order_id
 *   dispatchJobId              <- ops.phase1_driver_tasks.dispatch_job_id
 *   assignmentId               <- ops.phase1_driver_tasks.assignment_id
 *   resourceScopeId            <- COALESCE(record->>'resourceScopeId', record->'bookingQualification'->>'resourceScopeId')
 *                                 [fail closed if NULL; never copied from order]
 *   driverId                   <- ops.phase1_driver_tasks.record->>'driverId'
 *   vehicleId                  <- ops.phase1_driver_tasks.record->>'vehicleId'
 *   status                     <- ops.phase1_driver_tasks.status
 *
 * `batches[].calls[].dispatchTraces[]` (`ops.phase1_dispatch_trace_logs`, `event_type LIKE 'dispatch.%'`):
 *   traceId                    <- ops.phase1_dispatch_trace_logs.trace_id
 *   orderId                    <- ops.phase1_dispatch_trace_logs.order_id
 *   eventType                  <- ops.phase1_dispatch_trace_logs.event_type
 *   createdAt                  <- COALESCE(record->>'createdAt', created_at) (canonical ISO UTC)
 *   dispatchJobId              <- ops.phase1_dispatch_trace_logs.record->'details'->>'dispatchJobId' (or null)
 *   reasonCode                 <- ops.phase1_dispatch_trace_logs.record->'details'->>'reasonCode' (or null)
 *   assignmentId               <- ops.phase1_dispatch_trace_logs.record->'details'->>'assignmentId' (or null)
 *   taskId                     <- ops.phase1_dispatch_trace_logs.record->'details'->>'taskId' (or null)
 *   driverId                   <- ops.phase1_dispatch_trace_logs.record->'details'->>'driverId' (or null)
 *   vehicleId                  <- ops.phase1_dispatch_trace_logs.record->'details'->>'vehicleId' (or null)
 *
 * Status & Event Fidelity:
 *   This exporter writes raw persisted status strings and `dispatch.*` trace
 *   event types faithfully without hardcoding allowed order, dispatch job,
 *   reservation, or trace-event subsets (compatible with concurrent
 *   DEV-FIX-42B616105B5429B3).
 *
 * ============================================================================
 * Prior Persistence Gaps — Verified Resolution (v2 Contract)
 * ============================================================================
 * 1. `dispatchResults` (formerly GAP 1):
 *    Removed in `offline_voice_order_readback` schema_version 2
 *    (`4d7805185e905b7f19e48a7197e6ba7869fd634b`, `DEV-FIX-8851D970B0BBA855`).
 *    Replaced by:
 *      - `dispatchAssignments[].round` <- `ops.phase1_dispatch_assignments.record.assignmentVersion`
 *        (null when absent, e.g., manual assignment or reassignment).
 *      - `dispatchTraces[]` <- `ops.phase1_dispatch_trace_logs` rows where
 *        `event_type LIKE 'dispatch.%'` (`trace_id`, `order_id`, `event_type`,
 *        `record.createdAt`, and `record.details.{dispatchJobId,reasonCode,assignmentId,taskId,driverId,vehicleId}`).
 *    All replacement fields are persisted by `owned-mobility.service.ts` /
 *    `owned-mobility.repository.ts`.
 *
 * 2. `dispatchJobs[].resourceScopeId` (formerly GAP 2):
 *    Removed from the v2 schema (`unattended-voice-order-reconciliation.mjs:894-905, 1495-1498`).
 *    `ops.phase1_dispatch_jobs` stores no resource scope; the reconciler checks
 *    each job's scope from its owning order in `scope_orders`.
 *
 * ============================================================================
 * Usage & Security Boundaries
 * ============================================================================
 *   UNATTENDED_VOICE_READBACK_DATABASE_URL=postgresql://... \
 *   UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----..." \
 *   UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----..." \
 *   UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----..." \
 *   node operations/verification/unattended-voice-order-readback-export.mjs \
 *     --source-trust-registry FILE \
 *     --hosted-evidence FILE \
 *     --isolation-manifest FILE \
 *     --window-start ISO_UTC \
 *     --window-end ISO_UTC \
 *     --output FILE \
 *     [--readback-id ID]
 *
 * - Reads all database records inside ONE `REPEATABLE READ READ ONLY` transaction.
 * - Connection string is read ONLY from `UNATTENDED_VOICE_READBACK_DATABASE_URL`
 *   and is never printed to stdout, stderr, or errors.
 * - Never accepts manual override flags for candidate SHA, authorization hash,
 *   run metadata, load multiplier, or artifact digests.
 * - Emits UNSIGNED readback content only to `--output` with file mode `0600`.
 * - stdout emits one de-identified JSON summary containing counts and hashes only.
 * - Never signs the readback and never generates an isolation manifest.
 * - Output CANNOT be used as `sandbox_dispatch_isolation_evidence`.
 */

import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const requireFromApi = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);

const DATABASE_URL_ENV = "UNATTENDED_VOICE_READBACK_DATABASE_URL";
const TRUST_ROOT_KEY_ENV = "UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY";
const HOSTED_EVIDENCE_KEY_ENV = "UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY";
const ISOLATION_KEY_ENV = "UNATTENDED_VOICE_ISOLATION_MANIFEST_PUBLIC_KEY";

const PINNED_REPOSITORY = "ajoe734/drts-fleet-platform";
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const OPAQUE_PATTERN = /^[A-Za-z0-9_:.~-]{1,128}$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;
const FULL_SHA_PATTERN = /^[a-f0-9]{40}$/;
const NATIVE_SPEECH_TO_SPEECH_PROFILES = new Set([
  "openai_realtime",
  "gemini_live",
]);
const SOURCE_ROLES = ["carrier", "provider", "gcp", "human"];
const SOURCE_NAMES = {
  carrier: "carrier_usage_ledger",
  provider: "provider_usage_ledger",
  gcp: "gcp_billing_export",
  human: "human_handling_records",
};
const BINDING_FIELDS = [
  "run",
  "candidate_sha",
  "authorization_sha256",
  "candidate_id",
  "runtime_profile_sha256",
  "measurement_sha256",
];

class ExportRefusal extends Error {
  constructor(code, { missingPersistedFields = [], counts = null } = {}) {
    super(code);
    this.code = code;
    this.missingPersistedFields = missingPersistedFields;
    this.counts = counts;
  }
}

function requireValid(condition, code = "invalid_input") {
  if (!condition) throw new ExportRefusal(code);
}

const exactFields = (object, names) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));

const opaque = (value) =>
  typeof value === "string" && OPAQUE_PATTERN.test(value);
const hex64 = (value) => typeof value === "string" && HEX64_PATTERN.test(value);
const fullSha = (value) =>
  typeof value === "string" && FULL_SHA_PATTERN.test(value);
const nonEmptyText = (value) =>
  typeof value === "string" && value.trim().length > 0;
const nullablePersistedValue = (value) =>
  value === null || value === undefined ? null : value;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function uniqueOpaqueList(list, { allowEmpty = false } = {}) {
  return (
    Array.isArray(list) &&
    (allowEmpty || list.length > 0) &&
    list.every(opaque) &&
    new Set(list).size === list.length
  );
}

// Reuse exact duplicate-key rejection rule from
// operations/verification/unattended-voice-order-reconciliation.mjs.
function parseJson(text) {
  let members = 0;
  const parsed = JSON.parse(text, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      members += Object.keys(value).length;
    }
    return value;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  requireValid(members === 0, "duplicate_json_key");
  return parsed;
}

function readJson(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    throw new ExportRefusal("invalid_input_file");
  }
  try {
    const stat = fs.fstatSync(fd);
    requireValid(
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
    requireValid(offset === stat.size, "invalid_input_file");
    return parseJson(bytes.toString("utf8", 0, offset));
  } catch (error) {
    if (error instanceof ExportRefusal) throw error;
    throw new ExportRefusal("invalid_input_file");
  } finally {
    fs.closeSync(fd);
  }
}

function publicKey(pem) {
  requireValid(typeof pem === "string" && pem.trim().length > 0, "missing_key");
  try {
    const key = createPublicKey(pem);
    requireValid(key.asymmetricKeyType === "ed25519", "invalid_key");
    return key;
  } catch (error) {
    if (error instanceof ExportRefusal) throw error;
    throw new ExportRefusal("invalid_key");
  }
}

function fingerprint(key) {
  return digest(key.export({ type: "spki", format: "der" }));
}

function timestamp(value) {
  requireValid(typeof value === "string", "invalid_timestamp");
  const time = Date.parse(value);
  requireValid(
    Number.isFinite(time) && new Date(time).toISOString() === value,
    "invalid_timestamp",
  );
  return time;
}

function toIsoUtcOrNull(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  requireValid(Number.isFinite(ms), "invalid_db_timestamp");
  return new Date(ms).toISOString();
}

function verifySignedEnvelope(filePath, key, errorCode = "invalid_signature") {
  const envelope = readJson(filePath);
  requireValid(
    exactFields(envelope, ["payload", "signature"]) &&
      typeof envelope.payload === "string" &&
      typeof envelope.signature === "string",
    errorCode,
  );
  const raw = Buffer.from(envelope.payload, "base64url");
  const signature = Buffer.from(envelope.signature, "base64url");
  requireValid(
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

function validHostedRun(run) {
  return (
    exactFields(run, ["repository", "workflow_sha", "run_id", "run_attempt"]) &&
    run.repository === PINNED_REPOSITORY &&
    typeof run.workflow_sha === "string" &&
    FULL_SHA_PATTERN.test(run.workflow_sha) &&
    typeof run.run_id === "string" &&
    /^[1-9][0-9]{0,19}$/.test(run.run_id) &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

function sameHostedRun(left, right) {
  return (
    validHostedRun(left) &&
    validHostedRun(right) &&
    Object.keys(left).every((k) => left[k] === right[k])
  );
}

// Reuse exact measurementDigest rule from
// operations/verification/unattended-voice-eval.mjs:313-319.
function measurementDigest(entry) {
  return digest(
    Buffer.from(
      JSON.stringify({
        tool_catalog_sha256: entry.tool_catalog_sha256,
        cases: entry.cases,
        drills: entry.drills,
      }),
    ),
  );
}

function parseCli(argv) {
  const required = [
    "--source-trust-registry",
    "--hosted-evidence",
    "--isolation-manifest",
    "--window-start",
    "--window-end",
    "--output",
  ];
  const allowed = new Set([...required, "--readback-id"]);
  requireValid(argv.length > 0 && argv.length % 2 === 0, "invalid_input");
  const options = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    requireValid(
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
  requireValid(
    required.every((flag) => options.has(flag)),
    "invalid_input",
  );
  const readbackId = options.get("--readback-id") ?? null;
  if (readbackId !== null) {
    requireValid(opaque(readbackId), "invalid_input");
  }
  return {
    sourceTrustRegistryPath: options.get("--source-trust-registry"),
    hostedEvidencePath: options.get("--hosted-evidence"),
    isolationManifestPath: options.get("--isolation-manifest"),
    windowStartRaw: options.get("--window-start"),
    windowEndRaw: options.get("--window-end"),
    outputPath: options.get("--output"),
    readbackId,
  };
}

function loadAndVerifyInputs(cli, env = process.env) {
  const trustRootKey = publicKey(env[TRUST_ROOT_KEY_ENV]);
  const hostedEvidenceKey = publicKey(env[HOSTED_EVIDENCE_KEY_ENV]);
  const isolationKey = publicKey(env[ISOLATION_KEY_ENV]);

  const trustRootFp = fingerprint(trustRootKey);
  const hostedEvidenceFp = fingerprint(hostedEvidenceKey);
  const isolationFp = fingerprint(isolationKey);

  requireValid(trustRootFp !== hostedEvidenceFp, "duplicate_source_key");

  const registryEnvelope = verifySignedEnvelope(
    cli.sourceTrustRegistryPath,
    trustRootKey,
    "invalid_registry_signature",
  );
  const registry = registryEnvelope.data;
  requireValid(
    exactFields(registry, [
      "schema_version",
      "evidence_class",
      "candidate_sha",
      "authorization_sha256",
      "run",
      "authority_key_sha256",
      "executor_key_sha256",
      "sources",
      "batches",
    ]) &&
      registry.schema_version === 1 &&
      registry.evidence_class === "offline_source_trust_registry" &&
      fullSha(registry.candidate_sha) &&
      hex64(registry.authorization_sha256) &&
      validHostedRun(registry.run) &&
      hex64(registry.authority_key_sha256) &&
      hex64(registry.executor_key_sha256) &&
      exactFields(registry.sources, SOURCE_ROLES) &&
      Array.isArray(registry.batches) &&
      registry.batches.length > 0,
    "binding_mismatch",
  );
  requireValid(
    registry.executor_key_sha256 === hostedEvidenceFp &&
      registry.authority_key_sha256 !== hostedEvidenceFp &&
      registry.authority_key_sha256 !== trustRootFp,
    "binding_mismatch",
  );

  // Enforce independent isolation manifest key (distinct from root, authority,
  // executor, every registry source key, and every other UNATTENDED_VOICE_*_PUBLIC_KEY).
  const forbiddenIsolationFps = new Set([
    trustRootFp,
    hostedEvidenceFp,
    registry.authority_key_sha256,
    registry.executor_key_sha256,
  ]);
  for (const [name, pem] of Object.entries(env)) {
    if (
      /^UNATTENDED_VOICE_\w+_PUBLIC_KEY$/.test(name) &&
      name !== ISOLATION_KEY_ENV &&
      pem
    ) {
      forbiddenIsolationFps.add(fingerprint(publicKey(pem)));
    }
  }
  const sourceIdentities = new Set();
  const sourceKeyFps = new Set();
  for (const role of SOURCE_ROLES) {
    const source = registry.sources[role];
    requireValid(
      exactFields(source, [
        "identity",
        "source",
        "public_key",
        "ledger_key_sha256",
      ]) &&
        opaque(source.identity) &&
        !sourceIdentities.has(source.identity) &&
        source.source === SOURCE_NAMES[role] &&
        (source.ledger_key_sha256 === null || hex64(source.ledger_key_sha256)),
      "binding_mismatch",
    );
    sourceIdentities.add(source.identity);
    const srcFp = fingerprint(publicKey(source.public_key));
    requireValid(
      !sourceKeyFps.has(srcFp) &&
        srcFp !== trustRootFp &&
        srcFp !== hostedEvidenceFp &&
        srcFp !== registry.authority_key_sha256,
      "duplicate_source_key",
    );
    sourceKeyFps.add(srcFp);
    forbiddenIsolationFps.add(srcFp);
  }
  requireValid(!forbiddenIsolationFps.has(isolationFp), "duplicate_source_key");

  const reportEnvelope = verifySignedEnvelope(
    cli.hostedEvidencePath,
    hostedEvidenceKey,
    "invalid_report_signature",
  );
  const report = reportEnvelope.data;
  requireValid(
    exactFields(report, [
      "schema_version",
      "evidence_class",
      "candidate_sha",
      "authorization_sha256",
      "environment",
      "run",
      "started_at",
      "finished_at",
      "holdout_sha256",
      "policy_sha256",
      "load_multiplier",
      "profiles",
    ]) &&
      report.schema_version === 2 &&
      report.evidence_class === "live_pstn" &&
      report.candidate_sha === registry.candidate_sha &&
      report.authorization_sha256 === registry.authorization_sha256 &&
      sameHostedRun(report.run, registry.run) &&
      hex64(report.holdout_sha256) &&
      hex64(report.policy_sha256) &&
      typeof report.load_multiplier === "number" &&
      Number.isFinite(report.load_multiplier) &&
      report.load_multiplier > 0 &&
      Array.isArray(report.profiles) &&
      report.profiles.length === registry.batches.length,
    "binding_mismatch",
  );
  const runStartedAt = timestamp(report.started_at);
  const runFinishedAt = timestamp(report.finished_at);
  requireValid(runFinishedAt >= runStartedAt, "invalid_readback_window");

  const reportProfilesById = new Map();
  for (const entry of report.profiles) {
    const expectedEntryFields = NATIVE_SPEECH_TO_SPEECH_PROFILES.has(
      entry?.candidate_id,
    )
      ? [
          "candidate_id",
          "runtime_profile_sha256",
          "tool_catalog_sha256",
          "cases",
          "billing",
          "drills",
        ]
      : [
          "candidate_id",
          "runtime_profile_sha256",
          "cases",
          "billing",
          "drills",
        ];
    requireValid(
      exactFields(entry, expectedEntryFields) &&
        opaque(entry.candidate_id) &&
        !reportProfilesById.has(entry.candidate_id) &&
        hex64(entry.runtime_profile_sha256) &&
        Array.isArray(entry.cases) &&
        entry.cases.length > 0,
      "binding_mismatch",
    );
    reportProfilesById.set(entry.candidate_id, entry);
  }

  const manifestEnvelope = verifySignedEnvelope(
    cli.isolationManifestPath,
    isolationKey,
    "invalid_manifest_signature",
  );
  const manifest = manifestEnvelope.data;
  requireValid(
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
      manifest.candidate_sha === registry.candidate_sha &&
      manifest.authorization_sha256 === registry.authorization_sha256 &&
      sameHostedRun(manifest.run, registry.run) &&
      manifest.load_multiplier === report.load_multiplier &&
      uniqueOpaqueList(manifest.allowed_resource_scope_ids) &&
      uniqueOpaqueList(manifest.allowed_driver_ids) &&
      uniqueOpaqueList(manifest.allowed_vehicle_ids),
    "binding_mismatch",
  );
  const issuedAt = timestamp(manifest.issued_at);
  requireValid(issuedAt < runStartedAt, "manifest_issued_after_run_start");

  // Validate registry batches & calls against report profiles and pin exact hashes.
  const seenCandidates = new Set();
  const seenBatches = new Set();
  const seenCalls = new Set();
  const callScenarioMap = new Map();
  const verifiedBatches = [];

  for (const batch of registry.batches) {
    requireValid(
      exactFields(batch, [...BINDING_FIELDS, "batch_id", "calls"]) &&
        opaque(batch.candidate_id) &&
        !seenCandidates.has(batch.candidate_id) &&
        opaque(batch.batch_id) &&
        !seenBatches.has(batch.batch_id) &&
        batch.candidate_sha === registry.candidate_sha &&
        batch.authorization_sha256 === registry.authorization_sha256 &&
        sameHostedRun(batch.run, registry.run) &&
        hex64(batch.runtime_profile_sha256) &&
        hex64(batch.measurement_sha256) &&
        Array.isArray(batch.calls) &&
        batch.calls.length > 0,
      "binding_mismatch",
    );
    seenCandidates.add(batch.candidate_id);
    seenBatches.add(batch.batch_id);

    const reportProfile = reportProfilesById.get(batch.candidate_id);
    requireValid(
      reportProfile &&
        reportProfile.runtime_profile_sha256 === batch.runtime_profile_sha256 &&
        measurementDigest(reportProfile) === batch.measurement_sha256 &&
        batch.calls.length === reportProfile.cases.length,
      "binding_mismatch",
    );

    const casesByScenario = new Map();
    for (const c of reportProfile.cases) {
      requireValid(
        c &&
          opaque(c.scenario_id) &&
          !casesByScenario.has(c.scenario_id) &&
          hex64(c.input_audio_sha256) &&
          nonEmptyText(c.outcome),
        "binding_mismatch",
      );
      casesByScenario.set(c.scenario_id, c);
    }

    const calls = [];
    for (const call of batch.calls) {
      requireValid(
        exactFields(call, ["call_id", "scenario_id", "input_audio_sha256"]) &&
          opaque(call.call_id) &&
          !seenCalls.has(call.call_id) &&
          opaque(call.scenario_id) &&
          hex64(call.input_audio_sha256),
        "binding_mismatch",
      );
      const measuredCase = casesByScenario.get(call.scenario_id);
      requireValid(
        measuredCase &&
          measuredCase.input_audio_sha256 === call.input_audio_sha256,
        "binding_mismatch",
      );
      seenCalls.add(call.call_id);
      callScenarioMap.set(call.call_id, call.scenario_id);
      calls.push({
        call_id: call.call_id,
        scenario_id: call.scenario_id,
        input_audio_sha256: call.input_audio_sha256,
      });
    }

    verifiedBatches.push({
      candidate_id: batch.candidate_id,
      batch_id: batch.batch_id,
      runtime_profile_sha256: batch.runtime_profile_sha256,
      measurement_sha256: batch.measurement_sha256,
      calls,
    });
  }

  const windowStart = timestamp(cli.windowStartRaw);
  const windowEnd = timestamp(cli.windowEndRaw);
  requireValid(
    windowStart < windowEnd &&
      windowStart <= runStartedAt &&
      windowEnd >= runFinishedAt &&
      windowEnd <= Date.now(),
    "invalid_readback_window",
  );

  return {
    candidateSha: registry.candidate_sha,
    authorizationSha256: registry.authorization_sha256,
    run: registry.run,
    loadMultiplier: report.load_multiplier,
    reportSha256: reportEnvelope.digest,
    sourceRegistrySha256: registryEnvelope.digest,
    isolationManifestSha256: manifestEnvelope.digest,
    coveredResourceScopeIds: [...manifest.allowed_resource_scope_ids],
    windowStartIso: cli.windowStartRaw,
    windowEndIso: cli.windowEndRaw,
    windowStartMs: windowStart,
    windowEndMs: windowEnd,
    batches: verifiedBatches,
    registeredCallIds: [...seenCalls],
    callScenarioMap,
    readbackId: cli.readbackId,
  };
}

function normalizeStop(raw) {
  if (raw === null || raw === undefined) return null;
  requireValid(
    typeof raw === "object" && !Array.isArray(raw),
    "invalid_db_record",
  );
  const address = nullablePersistedValue(raw.address);
  const addressName = nullablePersistedValue(raw.addressName);
  const lat = raw.lat === undefined || raw.lat === null ? null : raw.lat;
  const lng = raw.lng === undefined || raw.lng === null ? null : raw.lng;
  requireValid(lat === null || typeof lat === "number", "invalid_db_record");
  requireValid(lng === null || typeof lng === "number", "invalid_db_record");
  return { address, addressName, lat, lng };
}

function normalizeBookingRequirements(raw) {
  if (raw === null || raw === undefined) return null;
  requireValid(
    typeof raw === "object" && !Array.isArray(raw),
    "invalid_db_record",
  );
  const passengerCount =
    raw.passengerCount === undefined || raw.passengerCount === null
      ? null
      : raw.passengerCount;
  requireValid(
    passengerCount === null ||
      (Number.isSafeInteger(passengerCount) && passengerCount >= 1),
    "invalid_db_record",
  );
  return { passengerCount };
}

function extractResourceScopeId(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return null;
  }
  if (record.resourceScopeId !== null && record.resourceScopeId !== undefined) {
    return record.resourceScopeId;
  }
  if (
    record.bookingQualification &&
    typeof record.bookingQualification === "object" &&
    !Array.isArray(record.bookingQualification) &&
    record.bookingQualification.resourceScopeId !== null &&
    record.bookingQualification.resourceScopeId !== undefined
  ) {
    return record.bookingQualification.resourceScopeId;
  }
  return null;
}

function extractAssignmentRound(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return null;
  }
  const raw = record.assignmentVersion;
  if (raw === undefined || raw === null) return null;
  requireValid(
    typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1,
    "invalid_db_record",
  );
  return raw;
}

function nullableDetailValue(details, key) {
  if (
    !details ||
    typeof details !== "object" ||
    Array.isArray(details) ||
    !Object.hasOwn(details, key)
  ) {
    return null;
  }
  const value = details[key];
  return value === null || value === undefined ? null : value;
}

function addToSetMap(map, key, value) {
  if (!key || !value) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function deterministicReadbackId(inputs, capturedAtIso) {
  const seed = JSON.stringify({
    candidate_sha: inputs.candidateSha,
    authorization_sha256: inputs.authorizationSha256,
    run: inputs.run,
    report_sha256: inputs.reportSha256,
    source_registry_sha256: inputs.sourceRegistrySha256,
    isolation_manifest_sha256: inputs.isolationManifestSha256,
    window: { start: inputs.windowStartIso, end: inputs.windowEndIso },
    captured_at: capturedAtIso,
  });
  return `readback-${digest(Buffer.from(seed)).slice(0, 16)}`;
}

/**
 * Exports unsigned `offline_voice_order_readback` from PostgreSQL inside one
 * `REPEATABLE READ READ ONLY` transaction.
 *
 * `hooks.onAfterSnapshot` is an internal testing seam (never exposed via CLI)
 * allowing real PostgreSQL integration tests to commit concurrent writes on a
 * separate connection strictly after the snapshot is established.
 */
export async function exportReadbackFromDatabase(
  inputs,
  { connectionString, pool: providedPool = null, hooks = {} } = {},
) {
  const ownsPool = !providedPool;
  let pool = providedPool;
  const onPoolError = () => {};
  if (!pool) {
    requireValid(
      typeof connectionString === "string" &&
        connectionString.trim().length > 0,
      "missing_database_url",
    );
    const { Pool } = requireFromApi("pg");
    pool = new Pool({ connectionString, max: 1 });
    pool.on("error", onPoolError);
  }

  let client;
  let clientError = null;
  let failed = false;
  const onClientError = (err) => {
    clientError = err;
  };
  let inTx = false;
  try {
    try {
      client = await pool.connect();
    } catch {
      throw new ExportRefusal("database_connection_failed");
    }
    client.on("error", onClientError);

    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    inTx = true;
    await client.query("SET LOCAL statement_timeout = '15000'");

    // Anchor the REPEATABLE READ snapshot before reading any table.
    const snapRes = await client.query("SELECT now() AS captured_at");
    const capturedAtIso = toIsoUtcOrNull(snapRes.rows[0]?.captured_at);
    requireValid(capturedAtIso !== null, "invalid_db_timestamp");
    const capturedAtMs = Date.parse(capturedAtIso);
    requireValid(
      capturedAtMs >= inputs.windowEndMs && capturedAtMs <= Date.now(),
      "invalid_readback_window",
    );

    if (typeof hooks.onAfterSnapshot === "function") {
      await hooks.onAfterSnapshot({ client });
    }

    const callIds = inputs.registeredCallIds;
    const coveredScopes = inputs.coveredResourceScopeIds;
    const missingPersistedFields = new Set();

    // 1. Load voice sessions and CRM call sessions for all registered calls.
    const voiceSessionsRes = await client.query(
      `SELECT voice_session_id, call_id
         FROM voice.session
        WHERE call_id = ANY($1::varchar[])
        ORDER BY call_id ASC, voice_session_id ASC`,
      [callIds],
    );
    const sessionByCallId = new Map();
    const callBySessionId = new Map();
    for (const row of voiceSessionsRes.rows) {
      const existing = sessionByCallId.get(row.call_id);
      requireValid(existing === undefined, "inconsistent_db_linkage");
      sessionByCallId.set(row.call_id, row.voice_session_id);
      callBySessionId.set(row.voice_session_id, row.call_id);
    }

    const initialSessionIds = [...new Set(sessionByCallId.values())];
    const crmSessionsRes = await client.query(
      `SELECT call_id, voice_session_id, linked_order_id
         FROM crm.phase1_call_sessions
        WHERE call_id = ANY($1::varchar[])
           OR voice_session_id = ANY($2::uuid[])
        ORDER BY call_id ASC`,
      [callIds, initialSessionIds],
    );
    const crmSessionIdByCallId = new Map();
    const orderIdsByCallId = new Map();
    const orderSessionIds = new Map();
    for (const row of crmSessionsRes.rows) {
      const isRegisteredCall = inputs.callScenarioMap.has(row.call_id);
      if (isRegisteredCall && row.voice_session_id) {
        const vs = sessionByCallId.get(row.call_id);
        if (vs && vs !== row.voice_session_id) {
          throw new ExportRefusal("inconsistent_db_linkage");
        }
        crmSessionIdByCallId.set(row.call_id, row.voice_session_id);
        if (!vs) {
          sessionByCallId.set(row.call_id, row.voice_session_id);
          callBySessionId.set(row.voice_session_id, row.call_id);
        }
      }
      if (row.linked_order_id) {
        const registeredCallId = isRegisteredCall
          ? row.call_id
          : row.voice_session_id
            ? callBySessionId.get(row.voice_session_id)
            : undefined;
        if (registeredCallId) {
          addToSetMap(orderIdsByCallId, registeredCallId, row.linked_order_id);
          const sid =
            row.voice_session_id ?? sessionByCallId.get(registeredCallId);
          if (sid) {
            addToSetMap(orderSessionIds, row.linked_order_id, sid);
          }
        }
      }
    }

    const sessionIds = [...new Set(sessionByCallId.values())];

    // 3. Load voice.intent & voice.call_resource_link for session/call order links.
    const intentsRes =
      sessionIds.length > 0
        ? await client.query(
            `SELECT intent_id, voice_session_id, bound_order_id,
                    target_resource_type, target_resource_ref
               FROM voice.intent
              WHERE voice_session_id = ANY($1::uuid[])
              ORDER BY created_at ASC, intent_id ASC`,
            [sessionIds],
          )
        : { rows: [] };
    const intentSessionMap = new Map();
    const registeredCallByIntentId = new Map();
    const candidateTargetRefLinks = new Map();
    for (const row of intentsRes.rows) {
      intentSessionMap.set(row.intent_id, row.voice_session_id);
      const callId = callBySessionId.get(row.voice_session_id);
      if (callId) {
        registeredCallByIntentId.set(row.intent_id, callId);
      }
      if (row.bound_order_id) {
        if (callId) {
          addToSetMap(orderIdsByCallId, callId, row.bound_order_id);
        }
        addToSetMap(orderSessionIds, row.bound_order_id, row.voice_session_id);
      }
      if (
        typeof row.target_resource_ref === "string" &&
        row.target_resource_ref !== ""
      ) {
        if (row.target_resource_type === "order") {
          if (callId) {
            addToSetMap(orderIdsByCallId, callId, row.target_resource_ref);
          }
          addToSetMap(
            orderSessionIds,
            row.target_resource_ref,
            row.voice_session_id,
          );
        } else {
          let list = candidateTargetRefLinks.get(row.target_resource_ref);
          if (!list) {
            list = [];
            candidateTargetRefLinks.set(row.target_resource_ref, list);
          }
          list.push({ callId, voiceSessionId: row.voice_session_id });
        }
      }
    }

    const linksRes = await client.query(
      `SELECT voice_session_id, call_id, intent_id, resource_ref
         FROM voice.call_resource_link
        WHERE resource_type = 'order'
          AND (call_id = ANY($1::varchar[]) OR voice_session_id = ANY($2::uuid[]))
        ORDER BY created_at ASC, link_id ASC`,
      [callIds, sessionIds],
    );
    for (const row of linksRes.rows) {
      const mappedCall = inputs.callScenarioMap.has(row.call_id)
        ? row.call_id
        : callBySessionId.get(row.voice_session_id);
      if (mappedCall && row.resource_ref) {
        addToSetMap(orderIdsByCallId, mappedCall, row.resource_ref);
      }
      if (row.voice_session_id && row.resource_ref) {
        addToSetMap(orderSessionIds, row.resource_ref, row.voice_session_id);
      }
      if (
        mappedCall &&
        row.intent_id &&
        !registeredCallByIntentId.has(row.intent_id)
      ) {
        registeredCallByIntentId.set(row.intent_id, mappedCall);
      }
    }

    // 4. Load voice.confirmation, voice.command_receipt, voice.work_item (request_dispatch),
    //    and voice.booking_audit_intent.
    const confirmationsRes =
      sessionIds.length > 0
        ? await client.query(
            `SELECT confirmation_id, voice_session_id, intent_id, action,
                    confirmation_purpose, state, decision, consumed_command_id,
                    confirmed_at
               FROM voice.confirmation
              WHERE voice_session_id = ANY($1::uuid[])
              ORDER BY created_at ASC, confirmation_id ASC`,
            [sessionIds],
          )
        : { rows: [] };
    const confirmationsByCallId = new Map();
    const registeredCallByConfirmationId = new Map();
    const confirmationSessionMap = new Map();
    const commandCallById = new Map();
    const commandSessionById = new Map();
    for (const row of confirmationsRes.rows) {
      const callId = callBySessionId.get(row.voice_session_id);
      if (!callId) continue;
      registeredCallByConfirmationId.set(row.confirmation_id, callId);
      confirmationSessionMap.set(row.confirmation_id, row.voice_session_id);
      if (row.intent_id && !registeredCallByIntentId.has(row.intent_id)) {
        registeredCallByIntentId.set(row.intent_id, callId);
      }
      if (row.consumed_command_id) {
        commandCallById.set(row.consumed_command_id, callId);
        commandSessionById.set(row.consumed_command_id, row.voice_session_id);
      }
      let list = confirmationsByCallId.get(callId);
      if (!list) {
        list = [];
        confirmationsByCallId.set(callId, list);
      }
      list.push({
        confirmationId: row.confirmation_id,
        voiceSessionId: row.voice_session_id,
        intentId: row.intent_id,
        action: row.action,
        confirmationPurpose: row.confirmation_purpose,
        state: row.state,
        decision: row.decision ?? null,
        consumedCommandId: row.consumed_command_id ?? null,
        confirmedAt: toIsoUtcOrNull(row.confirmed_at),
      });
    }

    const intentIds = [...registeredCallByIntentId.keys()];
    const consumedCommandIds = [...commandCallById.keys()];
    const receiptsRes = await client.query(
      `SELECT command_id, brand_id, call_id, intent_id, action, payload_hash,
              status, order_id, result_version, updated_at
         FROM voice.command_receipt
        WHERE call_id = ANY($1::varchar[])
           OR intent_id = ANY($2::uuid[])
           OR command_id = ANY($3::uuid[])
        ORDER BY created_at ASC, command_id ASC`,
      [callIds, intentIds, consumedCommandIds],
    );
    const receiptsByCallId = new Map();
    for (const row of receiptsRes.rows) {
      const callId = inputs.callScenarioMap.has(row.call_id)
        ? row.call_id
        : (registeredCallByIntentId.get(row.intent_id) ??
          commandCallById.get(row.command_id));
      if (!callId) continue;
      const sid =
        intentSessionMap.get(row.intent_id) ?? sessionByCallId.get(callId);
      commandCallById.set(row.command_id, callId);
      if (sid) {
        commandSessionById.set(row.command_id, sid);
      }
      if (row.intent_id && !registeredCallByIntentId.has(row.intent_id)) {
        registeredCallByIntentId.set(row.intent_id, callId);
      }
      if (row.order_id) {
        addToSetMap(orderIdsByCallId, callId, row.order_id);
        if (sid) addToSetMap(orderSessionIds, row.order_id, sid);
      }
      let list = receiptsByCallId.get(callId);
      if (!list) {
        list = [];
        receiptsByCallId.set(callId, list);
      }
      list.push({
        commandId: row.command_id,
        brandId: row.brand_id,
        callId: row.call_id,
        intentId: row.intent_id,
        action: row.action,
        payloadHash: row.payload_hash,
        status: row.status,
        orderId: row.order_id ?? null,
        resultVersion: Number(row.result_version),
        updatedAt: toIsoUtcOrNull(row.updated_at),
      });
    }

    const workItemsRes =
      sessionIds.length > 0 || commandCallById.size > 0
        ? await client.query(
            `SELECT work_id, command_id, voice_session_id, work_type,
                    dedupe_key, payload_ref, status
               FROM voice.work_item
              WHERE work_type = 'request_dispatch'
                AND (
                  voice_session_id = ANY($1::uuid[])
                  OR command_id = ANY($2::uuid[])
                )
              ORDER BY created_at ASC, work_id ASC`,
            [sessionIds, [...commandCallById.keys()]],
          )
        : { rows: [] };
    const workItemsByCallId = new Map();
    for (const row of workItemsRes.rows) {
      if (row.command_id === null || row.command_id === undefined) {
        missingPersistedFields.add(
          "batches[].calls[].dispatchWorkItems[].commandId",
        );
        continue;
      }
      const callId =
        callBySessionId.get(row.voice_session_id) ??
        commandCallById.get(row.command_id);
      if (!callId) continue;
      if (!commandCallById.has(row.command_id)) {
        commandCallById.set(row.command_id, callId);
        const sid = row.voice_session_id ?? sessionByCallId.get(callId);
        if (sid) commandSessionById.set(row.command_id, sid);
      }
      let list = workItemsByCallId.get(callId);
      if (!list) {
        list = [];
        workItemsByCallId.set(callId, list);
      }
      list.push({
        workId: row.work_id,
        commandId: row.command_id,
        voiceSessionId: row.voice_session_id ?? null,
        workType: row.work_type,
        dedupeKey: row.dedupe_key,
        payloadRef: row.payload_ref ?? null,
        status: row.status,
      });
    }

    // 4d. Load voice.booking_audit_intent (V0092) for registered command_ids.
    const registeredCommandIds = [...commandCallById.keys()];
    if (registeredCommandIds.length > 0) {
      const auditIntentsRes = await client.query(
        `SELECT command_id, order_id
           FROM voice.booking_audit_intent
          WHERE command_id = ANY($1::uuid[])
          ORDER BY created_at ASC, command_id ASC`,
        [registeredCommandIds],
      );
      for (const row of auditIntentsRes.rows) {
        const callId = commandCallById.get(row.command_id);
        if (callId && row.order_id) {
          addToSetMap(orderIdsByCallId, callId, row.order_id);
          const sid =
            commandSessionById.get(row.command_id) ??
            sessionByCallId.get(callId);
          if (sid) addToSetMap(orderSessionIds, row.order_id, sid);
        }
      }
    }

    // 5. Load ops.phase1_owned_orders:
    //    - ALL orders in covered_resource_scope_ids created within [window.start, window.end]
    //      (including orders with call_id IS NULL),
    //    - ALL in-window orders missing or having invalid/blank resourceScopeId (so we fail closed
    //      instead of silently treating them as out of scope), PLUS
    //    - ALL orders linked to registered calls via ANY persisted link (even if outside covered
    //      scopes or duplicated). JSON fields are compared as text with empty string treated as absent.
    const preAssociatedOrderIds = [
      ...new Set([...orderIdsByCallId.values()].flatMap((set) => [...set])),
    ];
    const candidateOrderIds = [
      ...new Set([...preAssociatedOrderIds, ...candidateTargetRefLinks.keys()]),
    ];
    const registeredIntentIds = [...registeredCallByIntentId.keys()];
    const registeredConfirmationIds = [
      ...registeredCallByConfirmationId.keys(),
    ];
    const ordersRes = await client.query(
      `SELECT o.order_id, o.status, o.call_id, o.voice_intent_id,
              o.customer_confirmation_id, o.aggregate_version, o.created_at, o.record
         FROM ops.phase1_owned_orders AS o
         CROSS JOIN LATERAL (
           SELECT CASE
             WHEN jsonb_typeof(o.record) = 'object'
               AND o.record ? 'resourceScopeId'
               AND o.record->'resourceScopeId' <> 'null'::jsonb
               THEN o.record->'resourceScopeId'
             WHEN jsonb_typeof(o.record) = 'object'
               AND jsonb_typeof(o.record->'bookingQualification') = 'object'
               AND (o.record->'bookingQualification') ? 'resourceScopeId'
               AND o.record->'bookingQualification'->'resourceScopeId' <> 'null'::jsonb
               THEN o.record->'bookingQualification'->'resourceScopeId'
             ELSE NULL
           END AS scope_jsonb
         ) AS s
        WHERE (
          o.created_at >= $2::timestamptz
          AND o.created_at <= $3::timestamptz
          AND (
            s.scope_jsonb IS NULL
            OR jsonb_typeof(s.scope_jsonb) <> 'string'
            OR btrim(s.scope_jsonb #>> '{}') = ''
            OR (s.scope_jsonb #>> '{}') = ANY($1::text[])
            OR btrim(s.scope_jsonb #>> '{}') = ANY($1::text[])
          )
        )
        OR o.call_id = ANY($4::varchar[])
        OR o.order_id = ANY($5::varchar[])
        OR o.voice_intent_id::text = ANY($6::text[])
        OR o.customer_confirmation_id::text = ANY($7::text[])
        OR (
          jsonb_typeof(o.record) = 'object'
          AND jsonb_typeof(o.record->'voiceSessionId') = 'string'
          AND NULLIF(o.record->>'voiceSessionId', '') = ANY($8::text[])
        )
        OR (
          jsonb_typeof(o.record) = 'object'
          AND jsonb_typeof(o.record->'bookingActor') = 'object'
          AND jsonb_typeof(o.record->'bookingActor'->'voiceSessionId') = 'string'
          AND NULLIF(o.record->'bookingActor'->>'voiceSessionId', '') = ANY($8::text[])
        )
        OR (
          jsonb_typeof(o.record) = 'object'
          AND jsonb_typeof(o.record->'commandId') = 'string'
          AND NULLIF(o.record->>'commandId', '') = ANY($9::text[])
        )
        ORDER BY o.created_at ASC, o.order_id ASC`,
      [
        coveredScopes,
        inputs.windowStartIso,
        inputs.windowEndIso,
        callIds,
        candidateOrderIds,
        registeredIntentIds,
        registeredConfirmationIds,
        sessionIds,
        registeredCommandIds,
      ],
    );

    // 5b. Resolve voice session linkages for all exported orders (including orders
    //     from unregistered voice calls) within the same READ ONLY snapshot.
    const registeredCallSet = new Set(callIds);
    const exportedOrderIds = [
      ...new Set(ordersRes.rows.map((r) => r.order_id)),
    ];
    for (const orderId of exportedOrderIds) {
      const targetLinks = candidateTargetRefLinks.get(orderId);
      if (!targetLinks) continue;
      for (const link of targetLinks) {
        if (link.callId) {
          addToSetMap(orderIdsByCallId, link.callId, orderId);
        }
        if (link.voiceSessionId) {
          addToSetMap(orderSessionIds, orderId, link.voiceSessionId);
        }
      }
    }
    const extraCallIds = [
      ...new Set(
        ordersRes.rows
          .map((r) => r.call_id)
          .filter(
            (id) =>
              id !== null && id !== undefined && !registeredCallSet.has(id),
          ),
      ),
    ];
    const extraIntentIds = [
      ...new Set(
        ordersRes.rows
          .map((r) => r.voice_intent_id)
          .filter(
            (id) =>
              id !== null && id !== undefined && !intentSessionMap.has(id),
          ),
      ),
    ];

    const extraVoiceSessionsByCallId = new Map();
    if (extraCallIds.length > 0) {
      const extraVoiceSessionsRes = await client.query(
        `SELECT voice_session_id::text AS voice_session_id, call_id
           FROM voice.session
          WHERE call_id = ANY($1::varchar[])
          ORDER BY call_id ASC, voice_session_id ASC`,
        [extraCallIds],
      );
      for (const row of extraVoiceSessionsRes.rows) {
        addToSetMap(
          extraVoiceSessionsByCallId,
          row.call_id,
          row.voice_session_id,
        );
      }
    }

    const extraCrmSessionByCallId = new Map();
    if (extraCallIds.length > 0) {
      const extraCrmRes = await client.query(
        `SELECT call_id, voice_session_id::text AS voice_session_id
           FROM crm.phase1_call_sessions
          WHERE call_id = ANY($1::varchar[])
            AND voice_session_id IS NOT NULL
          ORDER BY call_id ASC`,
        [extraCallIds],
      );
      for (const row of extraCrmRes.rows) {
        if (!extraCrmSessionByCallId.has(row.call_id)) {
          extraCrmSessionByCallId.set(row.call_id, row.voice_session_id);
        }
      }
    }

    if (extraIntentIds.length > 0 || exportedOrderIds.length > 0) {
      const extraIntentsRes = await client.query(
        `SELECT intent_id::text AS intent_id,
                voice_session_id::text AS voice_session_id,
                bound_order_id
           FROM voice.intent
          WHERE intent_id::text = ANY($1::text[])
             OR bound_order_id = ANY($2::varchar[])
          ORDER BY created_at ASC, intent_id ASC`,
        [extraIntentIds, exportedOrderIds],
      );
      for (const row of extraIntentsRes.rows) {
        intentSessionMap.set(row.intent_id, row.voice_session_id);
        if (row.bound_order_id) {
          addToSetMap(
            orderSessionIds,
            row.bound_order_id,
            row.voice_session_id,
          );
        }
      }
    }

    const orderLinkSessionsByOrderAndCall = new Map();
    if (exportedOrderIds.length > 0) {
      const extraLinksRes = await client.query(
        `SELECT voice_session_id::text AS voice_session_id, call_id, resource_ref
           FROM voice.call_resource_link
          WHERE resource_type = 'order'
            AND resource_ref = ANY($1::varchar[])
          ORDER BY created_at ASC, link_id ASC`,
        [exportedOrderIds],
      );
      for (const row of extraLinksRes.rows) {
        if (row.voice_session_id) {
          addToSetMap(orderSessionIds, row.resource_ref, row.voice_session_id);
          if (row.call_id) {
            addToSetMap(
              orderLinkSessionsByOrderAndCall,
              `${row.resource_ref}\0${row.call_id}`,
              row.voice_session_id,
            );
          }
        }
      }
    }

    const scopeOrders = [];
    const seenOrderIds = new Set();

    for (const row of ordersRes.rows) {
      if (seenOrderIds.has(row.order_id)) continue;
      seenOrderIds.add(row.order_id);

      const record =
        row.record &&
        typeof row.record === "object" &&
        !Array.isArray(row.record)
          ? row.record
          : {};
      const resourceScopeId = extractResourceScopeId(record);
      if (resourceScopeId === null) {
        missingPersistedFields.add("scope_orders[].resourceScopeId");
      }

      if (row.call_id && inputs.callScenarioMap.has(row.call_id)) {
        addToSetMap(orderIdsByCallId, row.call_id, row.order_id);
      }

      // Use direct-ownership precedence so a second call linking to an existing
      // order (e.g. change/cancel) does not abort export; both calls still retain
      // the order in orderIds for reconciler shared_order_across_calls detection.
      let voiceSessionId = null;
      const directSessionId = nullablePersistedValue(record.voiceSessionId);
      const actorSessionId =
        record.bookingActor &&
        typeof record.bookingActor === "object" &&
        !Array.isArray(record.bookingActor)
          ? nullablePersistedValue(record.bookingActor.voiceSessionId)
          : null;
      const recordCommandId = nullablePersistedValue(record.commandId);

      if (
        row.voice_intent_id !== null &&
        row.voice_intent_id !== undefined &&
        registeredCallByIntentId.has(row.voice_intent_id)
      ) {
        addToSetMap(
          orderIdsByCallId,
          registeredCallByIntentId.get(row.voice_intent_id),
          row.order_id,
        );
      }
      if (
        row.customer_confirmation_id !== null &&
        row.customer_confirmation_id !== undefined &&
        registeredCallByConfirmationId.has(row.customer_confirmation_id)
      ) {
        addToSetMap(
          orderIdsByCallId,
          registeredCallByConfirmationId.get(row.customer_confirmation_id),
          row.order_id,
        );
      }
      if (
        typeof directSessionId === "string" &&
        directSessionId !== "" &&
        callBySessionId.has(directSessionId)
      ) {
        addToSetMap(
          orderIdsByCallId,
          callBySessionId.get(directSessionId),
          row.order_id,
        );
      }
      if (
        typeof actorSessionId === "string" &&
        actorSessionId !== "" &&
        callBySessionId.has(actorSessionId)
      ) {
        addToSetMap(
          orderIdsByCallId,
          callBySessionId.get(actorSessionId),
          row.order_id,
        );
      }
      if (
        typeof recordCommandId === "string" &&
        recordCommandId !== "" &&
        commandCallById.has(recordCommandId)
      ) {
        addToSetMap(
          orderIdsByCallId,
          commandCallById.get(recordCommandId),
          row.order_id,
        );
      }

      if (directSessionId !== null) {
        voiceSessionId = directSessionId;
      } else if (actorSessionId !== null) {
        voiceSessionId = actorSessionId;
      } else if (
        row.voice_intent_id !== null &&
        row.voice_intent_id !== undefined &&
        intentSessionMap.has(row.voice_intent_id)
      ) {
        voiceSessionId = intentSessionMap.get(row.voice_intent_id);
      } else if (row.call_id !== null && row.call_id !== undefined) {
        if (sessionByCallId.has(row.call_id)) {
          voiceSessionId = sessionByCallId.get(row.call_id);
        } else if (extraVoiceSessionsByCallId.get(row.call_id)?.size === 1) {
          voiceSessionId = [...extraVoiceSessionsByCallId.get(row.call_id)][0];
        } else if (crmSessionIdByCallId.has(row.call_id)) {
          voiceSessionId = crmSessionIdByCallId.get(row.call_id);
        } else if (extraCrmSessionByCallId.has(row.call_id)) {
          voiceSessionId = extraCrmSessionByCallId.get(row.call_id);
        } else {
          const callLinks = orderLinkSessionsByOrderAndCall.get(
            `${row.order_id}\0${row.call_id}`,
          );
          if (callLinks?.size === 1) {
            voiceSessionId = [...callLinks][0];
          }
        }
      }
      if (
        voiceSessionId === null &&
        row.customer_confirmation_id !== null &&
        row.customer_confirmation_id !== undefined &&
        confirmationSessionMap.has(row.customer_confirmation_id)
      ) {
        voiceSessionId = confirmationSessionMap.get(
          row.customer_confirmation_id,
        );
      }
      if (
        voiceSessionId === null &&
        typeof recordCommandId === "string" &&
        recordCommandId !== "" &&
        commandSessionById.has(recordCommandId)
      ) {
        voiceSessionId = commandSessionById.get(recordCommandId);
      }
      if (voiceSessionId === null) {
        const linkedSessions = orderSessionIds.get(row.order_id);
        if (linkedSessions?.size === 1) {
          voiceSessionId = [...linkedSessions][0];
        }
      }

      scopeOrders.push({
        orderId: row.order_id,
        callId: row.call_id ?? null,
        voiceSessionId,
        voiceIntentId: row.voice_intent_id ?? null,
        customerConfirmationId: row.customer_confirmation_id ?? null,
        resourceScopeId,
        status: row.status,
        aggregateVersion: Number(row.aggregate_version),
        createdAt: toIsoUtcOrNull(row.created_at),
        pickup: normalizeStop(record.pickup),
        dropoff: normalizeStop(record.dropoff),
        bookingRequirements: normalizeBookingRequirements(
          record.bookingRequirements,
        ),
      });
    }

    const associatedOrderIds = [
      ...new Set([...orderIdsByCallId.values()].flatMap((set) => [...set])),
    ];

    // 6. Load dispatch entities (jobs, assignments, driver tasks, dispatch.* traces)
    //    sequentially on the single REPEATABLE READ READ ONLY client (avoids
    //    deprecated concurrent client.query() calls in pg).
    let jobsRes = { rows: [] };
    let assignmentsRes = { rows: [] };
    let tasksRes = { rows: [] };
    let tracesRes = { rows: [] };
    if (associatedOrderIds.length > 0) {
      jobsRes = await client.query(
        `SELECT dispatch_job_id, order_id, status
           FROM ops.phase1_dispatch_jobs
          WHERE order_id = ANY($1::varchar[])
          ORDER BY created_at ASC, dispatch_job_id ASC`,
        [associatedOrderIds],
      );
      assignmentsRes = await client.query(
        `SELECT assignment_id, dispatch_job_id, order_id, task_id, status, record
           FROM ops.phase1_dispatch_assignments
          WHERE order_id = ANY($1::varchar[])
          ORDER BY created_at ASC, assignment_id ASC`,
        [associatedOrderIds],
      );
      tasksRes = await client.query(
        `SELECT task_id, order_id, dispatch_job_id, assignment_id, status, record
           FROM ops.phase1_driver_tasks
          WHERE order_id = ANY($1::varchar[])
          ORDER BY created_at ASC, task_id ASC`,
        [associatedOrderIds],
      );
      tracesRes = await client.query(
        `SELECT trace_id, order_id, event_type, created_at, record
           FROM ops.phase1_dispatch_trace_logs
          WHERE order_id = ANY($1::varchar[])
            AND event_type LIKE 'dispatch.%'
          ORDER BY created_at ASC, trace_id ASC`,
        [associatedOrderIds],
      );
    }

    const groupByOrderId = (rows) => {
      const map = new Map();
      for (const row of rows) {
        let list = map.get(row.order_id);
        if (!list) {
          list = [];
          map.set(row.order_id, list);
        }
        list.push(row);
      }
      return map;
    };

    const jobsByOrderId = groupByOrderId(jobsRes.rows);
    const assignmentsByOrderId = groupByOrderId(assignmentsRes.rows);
    const tasksByOrderId = groupByOrderId(tasksRes.rows);
    const tracesByOrderId = groupByOrderId(tracesRes.rows);

    let totalConfirmations = 0;
    let totalReceipts = 0;
    let totalWorkItems = 0;
    let totalJobs = 0;
    let totalAssignments = 0;
    let totalTasks = 0;
    let totalTraces = 0;

    // When multiple registered calls reference the same order, keep orderId in
    // every call's orderIds so the reconciler flags shared_order_across_calls,
    // while emitting dispatch entities only under the primary owning call so
    // globally unique dispatch IDs pass schema validation.
    const primaryCallIdByOrderId = new Map();
    for (const order of scopeOrders) {
      if (
        order.callId !== null &&
        inputs.callScenarioMap.has(order.callId) &&
        orderIdsByCallId.get(order.callId)?.has(order.orderId)
      ) {
        primaryCallIdByOrderId.set(order.orderId, order.callId);
      }
    }
    for (const batch of inputs.batches) {
      for (const call of batch.calls) {
        for (const orderId of orderIdsByCallId.get(call.call_id) ?? []) {
          if (!primaryCallIdByOrderId.has(orderId)) {
            primaryCallIdByOrderId.set(orderId, call.call_id);
          }
        }
      }
    }

    const batches = inputs.batches.map((batch) => {
      const calls = batch.calls.map((call) => {
        const orderIds = [
          ...(orderIdsByCallId.get(call.call_id) ?? new Set()),
        ].sort();
        const confirmations = confirmationsByCallId.get(call.call_id) ?? [];
        const receipts = receiptsByCallId.get(call.call_id) ?? [];
        const dispatchWorkItems = workItemsByCallId.get(call.call_id) ?? [];

        const dispatchJobs = [];
        const dispatchAssignments = [];
        const driverTasks = [];
        const dispatchTraces = [];

        for (const orderId of orderIds) {
          if (primaryCallIdByOrderId.get(orderId) !== call.call_id) {
            continue;
          }
          for (const row of jobsByOrderId.get(orderId) ?? []) {
            dispatchJobs.push({
              dispatchJobId: row.dispatch_job_id,
              orderId: row.order_id,
              status: row.status,
            });
          }
          for (const row of assignmentsByOrderId.get(orderId) ?? []) {
            const record =
              row.record &&
              typeof row.record === "object" &&
              !Array.isArray(row.record)
                ? row.record
                : {};
            const scopeId = extractResourceScopeId(record);
            const driverId = nullablePersistedValue(record.driverId);
            const vehicleId = nullablePersistedValue(record.vehicleId);
            const round = extractAssignmentRound(record);
            if (scopeId === null) {
              missingPersistedFields.add(
                "batches[].calls[].dispatchAssignments[].resourceScopeId",
              );
            }
            if (driverId === null) {
              missingPersistedFields.add(
                "batches[].calls[].dispatchAssignments[].driverId",
              );
            }
            if (vehicleId === null) {
              missingPersistedFields.add(
                "batches[].calls[].dispatchAssignments[].vehicleId",
              );
            }
            dispatchAssignments.push({
              assignmentId: row.assignment_id,
              dispatchJobId: row.dispatch_job_id,
              orderId: row.order_id,
              taskId: row.task_id,
              resourceScopeId: scopeId,
              driverId,
              vehicleId,
              round,
              status: row.status,
            });
          }
          for (const row of tasksByOrderId.get(orderId) ?? []) {
            const record =
              row.record &&
              typeof row.record === "object" &&
              !Array.isArray(row.record)
                ? row.record
                : {};
            const scopeId = extractResourceScopeId(record);
            const driverId = nullablePersistedValue(record.driverId);
            const vehicleId = nullablePersistedValue(record.vehicleId);
            if (scopeId === null) {
              missingPersistedFields.add(
                "batches[].calls[].driverTasks[].resourceScopeId",
              );
            }
            if (driverId === null) {
              missingPersistedFields.add(
                "batches[].calls[].driverTasks[].driverId",
              );
            }
            if (vehicleId === null) {
              missingPersistedFields.add(
                "batches[].calls[].driverTasks[].vehicleId",
              );
            }
            driverTasks.push({
              taskId: row.task_id,
              orderId: row.order_id,
              dispatchJobId: row.dispatch_job_id,
              assignmentId: row.assignment_id,
              resourceScopeId: scopeId,
              driverId,
              vehicleId,
              status: row.status,
            });
          }
          for (const row of tracesByOrderId.get(orderId) ?? []) {
            const record =
              row.record &&
              typeof row.record === "object" &&
              !Array.isArray(row.record)
                ? row.record
                : {};
            const details =
              record.details &&
              typeof record.details === "object" &&
              !Array.isArray(record.details)
                ? record.details
                : {};
            const rawCreatedAt =
              record.createdAt !== undefined && record.createdAt !== null
                ? record.createdAt
                : row.created_at;
            const createdAt = toIsoUtcOrNull(rawCreatedAt);
            if (createdAt === null) {
              missingPersistedFields.add(
                "batches[].calls[].dispatchTraces[].createdAt",
              );
            }
            dispatchTraces.push({
              traceId: row.trace_id,
              orderId: row.order_id,
              eventType: row.event_type,
              createdAt,
              dispatchJobId: nullableDetailValue(details, "dispatchJobId"),
              reasonCode: nullableDetailValue(details, "reasonCode"),
              assignmentId: nullableDetailValue(details, "assignmentId"),
              taskId: nullableDetailValue(details, "taskId"),
              driverId: nullableDetailValue(details, "driverId"),
              vehicleId: nullableDetailValue(details, "vehicleId"),
            });
          }
        }

        totalConfirmations += confirmations.length;
        totalReceipts += receipts.length;
        totalWorkItems += dispatchWorkItems.length;
        totalJobs += dispatchJobs.length;
        totalAssignments += dispatchAssignments.length;
        totalTasks += driverTasks.length;
        totalTraces += dispatchTraces.length;

        return {
          call_id: call.call_id,
          scenario_id: call.scenario_id,
          input_audio_sha256: call.input_audio_sha256,
          voiceSessionId: sessionByCallId.get(call.call_id) ?? null,
          confirmations,
          receipts,
          orderIds,
          dispatchWorkItems,
          dispatchJobs,
          dispatchAssignments,
          driverTasks,
          dispatchTraces,
        };
      });

      return {
        candidate_id: batch.candidate_id,
        batch_id: batch.batch_id,
        runtime_profile_sha256: batch.runtime_profile_sha256,
        measurement_sha256: batch.measurement_sha256,
        calls,
      };
    });

    await client.query("COMMIT");
    inTx = false;
    requireValid(!clientError, "database_query_failed");

    const counts = {
      batches: batches.length,
      calls: inputs.registeredCallIds.length,
      scope_orders: scopeOrders.length,
      confirmations: totalConfirmations,
      receipts: totalReceipts,
      dispatch_work_items: totalWorkItems,
      dispatch_jobs: totalJobs,
      dispatch_assignments: totalAssignments,
      driver_tasks: totalTasks,
      dispatch_traces: totalTraces,
    };

    if (missingPersistedFields.size > 0) {
      throw new ExportRefusal("missing_persisted_fields", {
        missingPersistedFields: [...missingPersistedFields].sort(),
        counts,
      });
    }

    const readback = {
      schema_version: 2,
      evidence_class: "offline_voice_order_readback",
      readback_id:
        inputs.readbackId ?? deterministicReadbackId(inputs, capturedAtIso),
      candidate_sha: inputs.candidateSha,
      authorization_sha256: inputs.authorizationSha256,
      run: inputs.run,
      load_multiplier: inputs.loadMultiplier,
      report_sha256: inputs.reportSha256,
      source_registry_sha256: inputs.sourceRegistrySha256,
      isolation_manifest_sha256: inputs.isolationManifestSha256,
      captured_at: capturedAtIso,
      window: {
        start: inputs.windowStartIso,
        end: inputs.windowEndIso,
      },
      covered_resource_scope_ids: inputs.coveredResourceScopeIds,
      scope_orders: scopeOrders,
      batches,
    };

    return { readback, counts };
  } catch (error) {
    failed = true;
    if (inTx && client && !clientError) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback failure so original sanitized error code propagates.
      }
    }
    if (error instanceof ExportRefusal) throw error;
    throw new ExportRefusal("database_query_failed");
  } finally {
    if (client) {
      const destroyClient = Boolean(clientError || failed);
      if (!destroyClient) {
        client.off("error", onClientError);
      }
      try {
        client.release(destroyClient);
      } catch {
        // Ignore release error on already-destroyed client.
      }
    }
    if (ownsPool && pool) {
      try {
        await pool.end();
      } catch {
        // Ignore pool close error during cleanup.
      }
    }
  }
}

function writePrivateFile0600(outputPath, content) {
  const resolved = path.resolve(outputPath);
  const dir = path.dirname(resolved);
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    fs.fchmodSync(fd, 0o600);
    const bytes = Buffer.from(content, "utf8");
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, resolved);
    fs.chmodSync(resolved, 0o600);
    const stat = fs.lstatSync(resolved);
    requireValid(
      stat.isFile() && (stat.mode & 0o777) === 0o600,
      "output_permission_failed",
    );
    return { sha256: digest(bytes), mode: "0600" };
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure on error path.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Temp file may not exist.
    }
    if (error instanceof ExportRefusal) throw error;
    throw new ExportRefusal("output_write_failed");
  }
}

async function main() {
  const baseSummary = {
    schema_version: 1,
    readback_schema_version: 2,
    mode: "offline_order_readback_export",
    signed: false,
    generates_isolation_manifest: false,
    valid_as_sandbox_dispatch_isolation_evidence: false,
    notice:
      "Unsigned readback export only; cannot be used as sandbox_dispatch_isolation_evidence. Independent signing and reconciliation are required.",
  };

  try {
    const cli = parseCli(process.argv.slice(2));
    const inputs = loadAndVerifyInputs(cli, process.env);
    const connectionString = process.env[DATABASE_URL_ENV];
    requireValid(
      typeof connectionString === "string" &&
        connectionString.trim().length > 0,
      "missing_database_url",
    );
    const { readback, counts } = await exportReadbackFromDatabase(inputs, {
      connectionString,
    });
    const serialized = JSON.stringify(readback, null, 2);
    const written = writePrivateFile0600(cli.outputPath, serialized);

    console.log(
      JSON.stringify({
        ...baseSummary,
        status: "exported_unsigned",
        candidate_sha: inputs.candidateSha,
        authorization_sha256: inputs.authorizationSha256,
        report_sha256: inputs.reportSha256,
        source_registry_sha256: inputs.sourceRegistrySha256,
        isolation_manifest_sha256: inputs.isolationManifestSha256,
        readback_sha256: written.sha256,
        output_mode: written.mode,
        counts,
      }),
    );
  } catch (error) {
    const code = error instanceof ExportRefusal ? error.code : "export_failed";
    const summary = {
      ...baseSummary,
      status:
        code === "missing_persisted_fields"
          ? "missing_persisted_fields"
          : "failed",
      error: code,
    };
    if (error instanceof ExportRefusal) {
      if (error.missingPersistedFields.length > 0) {
        summary.missing_persisted_fields = error.missingPersistedFields;
      }
      if (error.counts) {
        summary.counts = error.counts;
      }
    }
    console.log(JSON.stringify(summary));
    process.exitCode = 1;
  }
}

export { loadAndVerifyInputs, parseCli, writePrivateFile0600 };

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  await main();
}
