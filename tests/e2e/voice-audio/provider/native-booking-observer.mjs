// Bounded, read-only, fail-closed in-memory observer that attaches to the real
// native-provider-observation projection hook (extended via compose/native-readonly.mjs)
// and hosted-native-websocket observation subscription, captures only minimal
// allowlisted bidirectional frame metadata keyed by each socket's own
// provider_connected connection_sha256, joins independent API/DB/readback
// observers, and invokes judgeNativeBooking.
//
// Offline/synthetic integration surface only: never authorizes live calls,
// never persists raw frames, audio, transcripts, or clientContent, and never
// alters outbound bytes or product behavior.
import { createHash } from "node:crypto";
import { extendProjection } from "../compose/native-readonly.mjs";
import { judgeNativeBooking } from "./native-booking-tools.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value) =>
  typeof value === "string" && value.length > 0 && value.trim() === value;
const SHA1_HEX_RE = /^[a-f0-9]{40}$/u;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const MAX_WIRE_ID_CHARS = 256;
const MAX_TOOL_NAME_CHARS = 160;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,160}$/u;
const PROPOSAL_REF_RE = /^[A-Za-z0-9_.:-]{1,256}$/u;
const isBoundedWireId = (value) =>
  isNonEmptyString(value) && value.length <= MAX_WIRE_ID_CHARS;

const SESSION_ERROR_CODES = new Map([
  ["voice_native_transport_error", "session_error:voice_native_transport_error"],
  ["voice_tool_proposal_invalid", "session_error:voice_tool_proposal_invalid"],
]);

const KNOWN_JUDGE_ERROR_CODES = new Set([
  "unproven_receipt_projection",
  "openai_transcription_unproven",
  "missing_approval",
  "unverified_api_origin",
  "incomplete_observation",
  "unbounded_connections",
  "native_sequence",
  "session_not_acknowledged",
  "unbound_wire",
  "main_role_unproven",
  "judge_role_unproven",
  "judge_session_unproven",
  "unbound_readback",
  "unbound_decision",
  "cancelled_native_call",
  "unmatched_execution",
  "foreign_native_record",
  "wire_call_unproven",
  "ambiguous_call",
  "missing_wire_result",
  "changed_wire_result",
  "unmatched_api_request",
  "foreign_api_result",
  "unbound_judgment_call",
  "main_call_unbound",
  "unmatched_wire_result",
  "not_a_native_provider",
  "no_native_connection",
  "second_native_connection",
  "endpoint_host_mismatch",
  "protocol_mismatch",
  "region_mismatch",
  "region_source_mismatch",
  "instructions_kind_mismatch",
  "baseline_instructions_sha256_mismatch",
  "tool_schema_sha256_mismatch",
  "model_mismatch",
  "changed_instructions",
  "forced_tool_choice",
  "changed_tools",
]);

const normalizeWireKey = (key) => key.toLowerCase().replace(/[_-]/gu, "");

const PROHIBITED_WIRE_KEYS = new Set([
  "inlinedata",
  "inputtranscription",
  "outputtranscription",
  "inputaudiotranscription",
  "outputaudiotranscription",
  "modelturn",
  "servercontent",
  "clientcontent",
  "realtimeinput",
  "audio",
  "rawaudio",
  "audiobase64",
  "audiopcm",
  "pcm",
  "mulaw",
  "wav",
  "transcript",
  "rawtranscript",
  "inputtranscript",
  "outputtranscript",
  "confirmationtranscript",
  "confirmationutterance",
  "transcription",
  "audiobytes",
  "pcmbytes",
  "bytes",
  "rawpayload",
  "rawresponse",
  "rawframe",
  "rawexception",
  "stack",
  "authorization",
  "accesstoken",
  "idtoken",
  "refreshtoken",
  "apikey",
  "password",
  "secretvalue",
  "privatekey",
  "phonenumber",
  "callerphone",
  "email",
  "serviceaccountemail",
]);

const ALLOWED_TOOL_RESPONSE_KEYS = new Set([
  "tool",
  "outcome",
  "data",
  "error_code",
  "error_message",
  "retryable",
  "retry_deadline_at",
  "suggested_next_actions",
  "correlation_ref",
]);

const ALLOWED_TOOL_OUTCOMES = new Set([
  "ok",
  "needs_input",
  "rejected",
  "pending",
  "needs_identity",
  "unavailable",
  "invalid_input",
]);

const ALLOWED_DECISION_STATUSES = new Set([
  "confirm",
  "reject",
  "accepted",
  "rejected",
  "unclear",
  "corrected",
]);

const KNOWN_VOICE_TOOL_NAMES = new Set([
  "resolve_location",
  "search_service_knowledge",
  "begin_identity_verification",
  "complete_identity_verification",
  "list_bookings",
  "get_booking",
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "present_confirmation",
  "respond_to_confirmation",
  "get_operation_status",
  "prepare_customer_case",
  "get_customer_case",
  "prepare_refund",
  "request_handoff",
  "get_handoff_status",
  "cancel_handoff",
  "prepare_callback",
  "contact_driver",
]);

const ALLOWED_TOOL_ERROR_CODES = new Set([
  "IDENTITY_REQUIRED",
  "GRANT_EXPIRED",
  "RESOURCE_NOT_ACCESSIBLE",
  "LOCATION_AMBIGUOUS",
  "PICKUP_NOT_SERVICEABLE",
  "PROPOSAL_EXPIRED",
  "ORDER_VERSION_CHANGED",
  "CONFIRMATION_NOT_ARMED",
  "CONFIRMATION_SOURCE_AMBIGUOUS",
  "NEWER_INPUT_PENDING",
  "HANDOFF_WAIT_ACTIVE",
  "OWNER_CHANGED",
  "OPERATION_PENDING",
  "NO_AGENT_AVAILABLE",
  "TOO_LATE_CONNECTING",
  "REFUND_REVIEW_REQUIRED",
  "REFUND_NOT_ELIGIBLE",
  "CAPABILITY_UNAVAILABLE",
]);

const ALLOWED_INVALID_INPUT_ERROR_CODES = new Set([
  "INVALID_TOOL_ARGUMENTS",
  "UNKNOWN_TOOL",
]);

const ALLOWED_PROPOSAL_EFFECTS = new Set([
  "create_booking",
  "change_booking",
  "cancel_booking",
  "create_customer_case",
  "append_customer_case",
  "execute_policy_refund",
  "submit_refund_review",
  "schedule_callback",
]);

const ALLOWED_CONFIRMATION_ROW_STATUSES = new Set([
  "created",
  "accepted",
  "confirmed",
  "cancelled",
  "changed",
  "completed",
  "pending",
  "succeeded",
  "failed",
  "rejected",
  "invalidated",
  "consumed",
]);

const ALLOWED_RECEIPT_STATUSES = new Set([
  "succeeded",
  "pending",
  "failed",
  "rejected",
  "unknown",
]);

const ALLOWED_LOCATION_FIELDS = new Set(["pickup", "dropoff"]);

const ALLOWED_LOCATION_RELATIONS = new Set([
  "near",
  "beside",
  "opposite",
  "behind",
  "at_entrance",
]);

const ALLOWED_LOCATION_RESOLUTION_STATES = new Set([
  "collecting_clues",
  "candidates",
  "selection_required",
  "resolved",
  "operationally_validated",
]);

const ALLOWED_LOCATION_OPERATIONAL_STATUSES = new Set([
  "not_checked",
  "needs_input",
  "eligible",
  "ineligible",
  "unknown",
]);

const ALLOWED_LOCATION_KINDS = new Set([
  "pickup_zone",
  "entrance",
  "intersection",
  "poi",
  "street_address",
]);

const ALLOWED_TIMING_MODES = new Set(["on_demand", "scheduled"]);

const ALLOWED_KNOWLEDGE_STATUSES = new Set([
  "grounded",
  "no_answer",
  "conflict",
  "out_of_scope",
]);

const ALLOWED_READBACK_INSTRUCTIONS = new Set([
  "確認摘要由系統播放。請靜待來電者回答，不要重述摘要，也不要再呼叫 present_confirmation。",
  "確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。",
  "確認摘要由系統播放，不要自行朗讀摘要。若乘客只是詢問取消費用或取消條件，請依 policy_note 與費用欄位回答並等待乘客決定，不要呼叫 present_confirmation；只有在乘客明確表示要取消時，才呼叫 present_confirmation。",
]);

const ALLOWED_CLUE_KEYS = new Set(["clue_ref", "field", "value"]);
const ALLOWED_CLUE_FIELDS_STRING = new Set([
  "locality",
  "landmark",
  "entrance_description",
]);
const ALLOWED_CLUE_FIELDS_ARRAY = new Set([
  "road_names",
  "mobility_constraints",
]);
const ALLOWED_CANDIDATE_KEYS = new Set([
  "candidate_ref",
  "label",
  "region",
  "location_kind",
  "verified_features",
  "pickup_point_options",
]);
const ALLOWED_PICKUP_POINT_KEYS = new Set([
  "pickup_point_ref",
  "entrance_id",
  "label",
  "accessible",
  "curbside_stop_allowed",
  "zone_id",
  "pickup_zone_id",
  "description",
  "relation",
]);
const ALLOWED_SELECTED_LOCATION_KEYS = new Set([
  "field",
  "location_task_ref",
  "resolution_version",
  "location_ref",
  "expires_at",
]);
const ALLOWED_EVIDENCE_KEYS = new Set([
  "documentId",
  "version",
  "sourceHash",
  "effectiveFrom",
  "effectiveTo",
  "facts",
]);

const OPAQUE_REF_RE = /^[A-Za-z0-9_.:-]{1,160}$/u;
const SNAKE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/u;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/u;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u;

const isOpaqueRef = (value) =>
  typeof value === "string" && OPAQUE_REF_RE.test(value);
const isSafePositiveInt = (value) =>
  Number.isSafeInteger(value) && value >= 1;
const isSafeNonNegInt = (value) =>
  Number.isSafeInteger(value) && value >= 0;
const isIsoTimestamp = (value) =>
  typeof value === "string" && ISO_DATETIME_RE.test(value);
const isIsoUtcTimestamp = (value) =>
  typeof value === "string" && ISO_UTC_RE.test(value);
const isBoundedSafeText = (value, maxChars = 200) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= maxChars &&
  !hasProhibitedWireContent(value);

const ALLOWED_OUTCOME_DATA_KEYS_CONFIRM = new Set([
  "decision_status",
  "proposal_ref",
  "confirmation_id",
  "effect",
  "booking_ref",
  "operation_ref",
  "task_ref",
  "status",
  "receipt_status",
  "idempotent_replay",
  "order_id",
  "revalidation_required",
  "submitted",
]);

const ALLOWED_PREPARE_TOOLS = new Set([
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "present_confirmation",
]);

const PROHIBITED_WIRE_VALUE_PATTERNS = Object.freeze([
  /^(?:audio\/|data:audio\/)/iu,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/i,
  /\bya29\.[A-Za-z0-9._-]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /(?:\+?886[- ]?9\d{2}[- ]?\d{3}[- ]?\d{3}|\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b)/,
  /\b0[2-8]-\d{3,4}-\d{4}\b/,
  /\n\s*at\s+(?:async\s+)?[^\s()]+\s*\([^)]+:\d+:\d+\)/,
]);

const BASE64_MEDIA_RE = /^[A-Za-z0-9+/]{128,}={0,2}$/u;

function hasProhibitedWireContent(
  value,
  maxDepth = 16,
  depth = 0,
  seen = new Set(),
) {
  if (depth > maxDepth) return true;
  if (value === null || value === undefined) return false;
  if (typeof value === "string") {
    if (
      value.length >= 128 &&
      value.length % 4 === 0 &&
      BASE64_MEDIA_RE.test(value)
    ) {
      return true;
    }
    for (const pattern of PROHIBITED_WIRE_VALUE_PATTERNS) {
      if (pattern.test(value)) return true;
    }
    return false;
  }
  if (typeof value === "number" || typeof value === "boolean") return false;
  if (typeof value !== "object") return true;
  if (seen.has(value)) return true;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (hasProhibitedWireContent(value[i], maxDepth, depth + 1, seen)) {
          return true;
        }
      }
      return false;
    }
    for (const key of Object.keys(value)) {
      if (PROHIBITED_WIRE_KEYS.has(normalizeWireKey(key))) return true;
      if (hasProhibitedWireContent(value[key], maxDepth, depth + 1, seen)) {
        return true;
      }
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

function classifyJudgeErrorCode(error) {
  if (error === null || typeof error !== "object") {
    return "judge_evaluation_failed";
  }
  let rawCode;
  try {
    rawCode = error.code;
  } catch {
    return "judge_evaluation_failed";
  }
  return typeof rawCode === "string" && KNOWN_JUDGE_ERROR_CODES.has(rawCode)
    ? rawCode
    : "judge_evaluation_failed";
}

function materializePlain(value, maxDepth = 16, depth = 0, seen = new Set()) {
  if (depth > maxDepth) {
    throw new Error("max_depth_exceeded");
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value !== "object") {
    throw new Error("unsupported_value_type");
  }
  if (seen.has(value)) {
    throw new Error("cyclic_value");
  }
  if (Object.prototype.toString.call(value) === "[object Promise]") {
    throw new Error("unsupported_value_type");
  }
  if (!Array.isArray(value) && Object.hasOwn(value, "then")) {
    throw new Error("unsupported_value_type");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const len = value.length;
      const out = new Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = materializePlain(value[i], maxDepth, depth + 1, seen);
      }
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const prop = materializePlain(value[key], maxDepth, depth + 1, seen);
      Object.defineProperty(out, key, {
        value: prop,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function isAbortSignalLike(value) {
  return (
    isObject(value) &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function isParentSessionReceiver(value) {
  if (!isObject(value) || value === globalThis) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return false;
  return (
    value.candidateId === "gemini_live" &&
    typeof value.connect === "function" &&
    typeof value.reconnect === "function" &&
    typeof value.requestConfirmationDecision === "function" &&
    typeof value.submitToolResult === "function" &&
    typeof value.terminate === "function" &&
    typeof value.onEvent === "function" &&
    typeof value.isConnected === "function" &&
    typeof value.getConnectionGeneration === "function" &&
    typeof value.isTerminated === "function"
  );
}

export const DEFAULT_OBSERVER_LIMITS = Object.freeze({
  maxConnections: 4,
  maxFramesPerConnection: 64,
  maxEvents: 256,
  maxSessions: 16,
  maxFrameBytes: 131_072,
  maxTotalBytes: 524_288,
  maxCancelIds: 64,
});

export const OBSERVER_LIMITATIONS = Object.freeze([
  "openai_transcription_unproven",
  "offline_memory_join_only",
  "not_live_provider_proven",
  "no_d2_live_authorization",
]);

export class NativeBookingObserverError extends Error {
  constructor(code) {
    super(code);
    this.name = "NativeBookingObserverError";
    this.code = code;
  }
}

const CLEAR_RAW_FRAME = Symbol("clear_raw_frame");
const installedByProjection = new WeakMap();
let activeFactoryContext = null;

function validateLimits(overrides) {
  if (overrides !== undefined && !isObject(overrides)) {
    throw new NativeBookingObserverError("invalid_observer_limits");
  }
  const merged = { ...DEFAULT_OBSERVER_LIMITS, ...(overrides ?? {}) };
  for (const key of Object.keys(DEFAULT_OBSERVER_LIMITS)) {
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new NativeBookingObserverError("invalid_observer_limits");
    }
  }
  return Object.freeze(merged);
}

function projectSetup(setup) {
  if (!isObject(setup)) return { status: "malformed" };
  const projected = {};
  if (Object.hasOwn(setup, "tools") && setup.tools !== undefined) {
    if (!Array.isArray(setup.tools)) return { status: "malformed" };
    const tools = [];
    for (const group of setup.tools) {
      if (!isObject(group) || !Array.isArray(group.functionDeclarations)) {
        tools.push({});
        continue;
      }
      const declarations = [];
      for (const decl of group.functionDeclarations) {
        if (!isObject(decl)) return { status: "malformed" };
        const entry = {};
        if (Object.hasOwn(decl, "name") && decl.name !== undefined) {
          if (typeof decl.name !== "string" || decl.name.length > MAX_TOOL_NAME_CHARS) {
            return { status: "malformed" };
          }
          entry.name = decl.name;
        }
        if (Object.hasOwn(decl, "description") && decl.description !== undefined) {
          if (typeof decl.description !== "string") return { status: "malformed" };
          entry.description = decl.description;
        }
        if (
          Object.hasOwn(decl, "parametersJsonSchema") &&
          decl.parametersJsonSchema !== undefined
        ) {
          if (!isObject(decl.parametersJsonSchema)) {
            return { status: "malformed" };
          }
          if (hasProhibitedWireContent(decl.parametersJsonSchema)) {
            return { status: "prohibited" };
          }
          entry.parametersJsonSchema = structuredClone(
            decl.parametersJsonSchema,
          );
        }
        declarations.push(entry);
      }
      tools.push({ functionDeclarations: declarations });
    }
    projected.tools = tools;
  }
  if (
    isObject(setup.systemInstruction) &&
    Array.isArray(setup.systemInstruction.parts)
  ) {
    projected.systemInstruction = {
      parts: setup.systemInstruction.parts.map((part) =>
        isObject(part) && typeof part.text === "string"
          ? { text: part.text }
          : {},
      ),
    };
  }
  if (
    isObject(setup.realtimeInputConfig) &&
    isObject(setup.realtimeInputConfig.automaticActivityDetection)
  ) {
    projected.realtimeInputConfig = {
      automaticActivityDetection: {
        disabled:
          setup.realtimeInputConfig.automaticActivityDetection.disabled ===
          true,
      },
    };
  }
  if (setup.inputAudioTranscription) {
    projected.inputAudioTranscription = {};
  }
  return { status: "ok", value: projected };
}

function projectFunctionCall(fc) {
  if (!isObject(fc)) return null;
  if (!isBoundedWireId(fc.id)) return null;
  if (typeof fc.name !== "string" || !TOOL_NAME_RE.test(fc.name)) return null;
  if (
    Object.hasOwn(fc, "args") &&
    fc.args !== undefined &&
    fc.args !== null &&
    !isObject(fc.args)
  ) {
    return null;
  }
  const entry = {
    id: fc.id,
    name: fc.name,
  };
  if (fc.name === "respond_to_confirmation" && isObject(fc.args)) {
    const args = {};
    if (
      Object.hasOwn(fc.args, "proposal_ref") &&
      fc.args.proposal_ref !== undefined
    ) {
      if (
        typeof fc.args.proposal_ref !== "string" ||
        !PROPOSAL_REF_RE.test(fc.args.proposal_ref)
      ) {
        return null;
      }
      args.proposal_ref = fc.args.proposal_ref;
    }
    if (Object.hasOwn(fc.args, "decision") && fc.args.decision !== undefined) {
      if (fc.args.decision !== "confirm" && fc.args.decision !== "reject") {
        return null;
      }
      args.decision = fc.args.decision;
    }
    entry.args = args;
  }
  return entry;
}

function copyStrictObject(source, allowedKeys, fieldValidator) {
  if (!isObject(source)) return null;
  const out = {};
  for (const key of Object.keys(source)) {
    if (!allowedKeys.has(key)) return null;
    const raw = source[key];
    const copied = fieldValidator(key, raw);
    if (copied === INVALID_FIELD) return null;
    if (copied !== OMIT_FIELD) {
      Object.defineProperty(out, key, {
        value: copied,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return out;
}

const INVALID_FIELD = Symbol("invalid_field");
const OMIT_FIELD = Symbol("omit_field");

function copyStringArray(value, maxLen, itemCheck) {
  if (!Array.isArray(value) || value.length > maxLen) return INVALID_FIELD;
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    if (!itemCheck(value[i])) return INVALID_FIELD;
    out[i] = value[i];
  }
  return out;
}

function copyPickupPointOptions(value) {
  if (!Array.isArray(value) || value.length > 16) return INVALID_FIELD;
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const item = copyStrictObject(
      value[i],
      ALLOWED_PICKUP_POINT_KEYS,
      (key, raw) => {
        if (raw === undefined) return OMIT_FIELD;
        if (
          key === "pickup_point_ref" ||
          key === "zone_id" ||
          key === "pickup_zone_id"
        ) {
          return isOpaqueRef(raw) ? raw : INVALID_FIELD;
        }
        if (key === "entrance_id" || key === "label" || key === "description") {
          return isBoundedSafeText(raw, key === "description" ? 300 : 200)
            ? raw
            : INVALID_FIELD;
        }
        if (key === "accessible" || key === "curbside_stop_allowed") {
          return typeof raw === "boolean" ? raw : INVALID_FIELD;
        }
        if (key === "relation") {
          return typeof raw === "string" && ALLOWED_LOCATION_RELATIONS.has(raw)
            ? raw
            : INVALID_FIELD;
        }
        return INVALID_FIELD;
      },
    );
    if (!item || !Object.hasOwn(item, "pickup_point_ref")) return INVALID_FIELD;
    out[i] = item;
  }
  return out;
}

function copyLocationClues(value) {
  if (!Array.isArray(value) || value.length > 12) return INVALID_FIELD;
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const rawClue = value[i];
    if (!isObject(rawClue)) return INVALID_FIELD;
    const clueField = rawClue.field;
    if (
      !ALLOWED_CLUE_FIELDS_STRING.has(clueField) &&
      !ALLOWED_CLUE_FIELDS_ARRAY.has(clueField) &&
      clueField !== "relation"
    ) {
      return INVALID_FIELD;
    }
    const item = copyStrictObject(rawClue, ALLOWED_CLUE_KEYS, (key, raw) => {
      if (key === "clue_ref") return isOpaqueRef(raw) ? raw : INVALID_FIELD;
      if (key === "field") return raw;
      if (key === "value") {
        if (clueField === "relation") {
          return typeof raw === "string" && ALLOWED_LOCATION_RELATIONS.has(raw)
            ? raw
            : INVALID_FIELD;
        }
        if (ALLOWED_CLUE_FIELDS_ARRAY.has(clueField)) {
          return Array.isArray(raw) && raw.length >= 1
            ? copyStringArray(raw, 8, (entry) => isBoundedSafeText(entry, 200))
            : INVALID_FIELD;
        }
        return isBoundedSafeText(raw, 200) ? raw : INVALID_FIELD;
      }
      return INVALID_FIELD;
    });
    if (
      !item ||
      !Object.hasOwn(item, "clue_ref") ||
      !Object.hasOwn(item, "field") ||
      !Object.hasOwn(item, "value")
    ) {
      return INVALID_FIELD;
    }
    out[i] = item;
  }
  return out;
}

function copyLocationCandidates(value) {
  if (!Array.isArray(value) || value.length > 6) return INVALID_FIELD;
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const item = copyStrictObject(
      value[i],
      ALLOWED_CANDIDATE_KEYS,
      (key, raw) => {
        if (raw === undefined) return OMIT_FIELD;
        if (key === "candidate_ref") {
          return isOpaqueRef(raw) ? raw : INVALID_FIELD;
        }
        if (key === "label" || key === "region") {
          return isBoundedSafeText(raw, 200) ? raw : INVALID_FIELD;
        }
        if (key === "location_kind") {
          return typeof raw === "string" && ALLOWED_LOCATION_KINDS.has(raw)
            ? raw
            : INVALID_FIELD;
        }
        if (key === "verified_features") {
          return copyStringArray(raw, 16, (entry) =>
            isBoundedSafeText(entry, 200),
          );
        }
        if (key === "pickup_point_options") {
          return copyPickupPointOptions(raw);
        }
        return INVALID_FIELD;
      },
    );
    if (
      !item ||
      !Object.hasOwn(item, "candidate_ref") ||
      !Object.hasOwn(item, "label") ||
      !Object.hasOwn(item, "region") ||
      !Object.hasOwn(item, "location_kind")
    ) {
      return INVALID_FIELD;
    }
    out[i] = item;
  }
  return out;
}

function copySelectedLocations(value) {
  if (!Array.isArray(value) || value.length > 4) return INVALID_FIELD;
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const item = copyStrictObject(
      value[i],
      ALLOWED_SELECTED_LOCATION_KEYS,
      (key, raw) => {
        if (key === "field") {
          return typeof raw === "string" && ALLOWED_LOCATION_FIELDS.has(raw)
            ? raw
            : INVALID_FIELD;
        }
        if (key === "location_task_ref" || key === "location_ref") {
          return isOpaqueRef(raw) ? raw : INVALID_FIELD;
        }
        if (key === "resolution_version") {
          return isSafePositiveInt(raw) ? raw : INVALID_FIELD;
        }
        if (key === "expires_at") {
          return raw === null || isIsoTimestamp(raw) ? raw : INVALID_FIELD;
        }
        return INVALID_FIELD;
      },
    );
    if (
      !item ||
      !Object.hasOwn(item, "field") ||
      !Object.hasOwn(item, "location_task_ref") ||
      !Object.hasOwn(item, "resolution_version") ||
      !Object.hasOwn(item, "location_ref") ||
      !Object.hasOwn(item, "expires_at")
    ) {
      return INVALID_FIELD;
    }
    out[i] = item;
  }
  return out;
}

function copyKnowledgeEvidence(value) {
  if (!Array.isArray(value) || value.length > 16) return INVALID_FIELD;
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const item = copyStrictObject(
      value[i],
      ALLOWED_EVIDENCE_KEYS,
      (key, raw) => {
        if (key === "documentId" || key === "sourceHash") {
          return isOpaqueRef(raw) ? raw : INVALID_FIELD;
        }
        if (key === "version") {
          return isSafePositiveInt(raw) ? raw : INVALID_FIELD;
        }
        if (key === "effectiveFrom") {
          return isIsoTimestamp(raw) ? raw : INVALID_FIELD;
        }
        if (key === "effectiveTo") {
          return raw === null || isIsoTimestamp(raw) ? raw : INVALID_FIELD;
        }
        if (key === "facts") {
          return copyStringArray(raw, 20, (entry) =>
            isBoundedSafeText(entry, 2000),
          );
        }
        return INVALID_FIELD;
      },
    );
    if (
      !item ||
      !Object.hasOwn(item, "documentId") ||
      !Object.hasOwn(item, "version") ||
      !Object.hasOwn(item, "sourceHash") ||
      !Object.hasOwn(item, "effectiveFrom") ||
      !Object.hasOwn(item, "effectiveTo") ||
      !Object.hasOwn(item, "facts")
    ) {
      return INVALID_FIELD;
    }
    out[i] = item;
  }
  return out;
}

function copyToolResponseData(tool, outcome, data) {
  if (outcome === "invalid_input") {
    return Object.keys(data).length === 0 ? {} : null;
  }
  if (tool === "respond_to_confirmation") {
    const allowed =
      outcome === "ok"
        ? ALLOWED_OUTCOME_DATA_KEYS_CONFIRM
        : new Set([...ALLOWED_OUTCOME_DATA_KEYS_CONFIRM, "expires_at"]);
    return copyStrictObject(data, allowed, (key, raw) => {
      if (raw === undefined) return OMIT_FIELD;
      if (key === "decision_status") {
        return typeof raw === "string" && ALLOWED_DECISION_STATUSES.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (
        key === "proposal_ref" ||
        key === "confirmation_id" ||
        key === "booking_ref" ||
        key === "operation_ref" ||
        key === "task_ref" ||
        key === "order_id"
      ) {
        return isOpaqueRef(raw) ? raw : INVALID_FIELD;
      }
      if (key === "effect") {
        return typeof raw === "string" && ALLOWED_PROPOSAL_EFFECTS.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "status") {
        return typeof raw === "string" &&
          ALLOWED_CONFIRMATION_ROW_STATUSES.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "receipt_status") {
        return typeof raw === "string" && ALLOWED_RECEIPT_STATUSES.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (
        key === "idempotent_replay" ||
        key === "submitted" ||
        key === "revalidation_required"
      ) {
        return typeof raw === "boolean" ? raw : INVALID_FIELD;
      }
      if (key === "expires_at") {
        return isIsoTimestamp(raw) ? raw : INVALID_FIELD;
      }
      return INVALID_FIELD;
    });
  }
  if (tool === "resolve_location") {
    const baseKeys = [
      "task_ref",
      "location_task_ref",
      "location_ref",
      "field",
      "resolution_version",
      "current_clues",
      "resolution_state",
      "candidates",
      "discriminating_questions",
      "operational_status",
      "unresolved_constraints",
      "expires_at",
      "location_kind",
      "pickup_point_options",
      "idempotent_replay",
    ];
    if (outcome === "rejected" || outcome === "unavailable") {
      baseKeys.push("reason");
    }
    const allowed = new Set(baseKeys);
    return copyStrictObject(data, allowed, (key, raw) => {
      if (raw === undefined) return OMIT_FIELD;
      if (
        key === "task_ref" ||
        key === "location_task_ref" ||
        key === "location_ref"
      ) {
        return isOpaqueRef(raw) ? raw : INVALID_FIELD;
      }
      if (key === "field") {
        return typeof raw === "string" && ALLOWED_LOCATION_FIELDS.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "resolution_version") {
        return isSafePositiveInt(raw) ? raw : INVALID_FIELD;
      }
      if (key === "current_clues") {
        return copyLocationClues(raw);
      }
      if (key === "resolution_state") {
        return typeof raw === "string" &&
          ALLOWED_LOCATION_RESOLUTION_STATES.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "candidates") {
        return copyLocationCandidates(raw);
      }
      if (key === "discriminating_questions") {
        return copyStringArray(raw, 6, (entry) =>
          isBoundedSafeText(entry, 300),
        );
      }
      if (key === "operational_status") {
        return typeof raw === "string" &&
          ALLOWED_LOCATION_OPERATIONAL_STATUSES.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "unresolved_constraints") {
        return copyStringArray(
          raw,
          12,
          (entry) => typeof entry === "string" && SNAKE_CODE_RE.test(entry),
        );
      }
      if (key === "expires_at") {
        return raw === null || isIsoTimestamp(raw) ? raw : INVALID_FIELD;
      }
      if (key === "location_kind") {
        return typeof raw === "string" && ALLOWED_LOCATION_KINDS.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "pickup_point_options") {
        return copyPickupPointOptions(raw);
      }
      if (key === "idempotent_replay") {
        return typeof raw === "boolean" ? raw : INVALID_FIELD;
      }
      if (key === "reason") {
        return isBoundedSafeText(raw, 300) ? raw : INVALID_FIELD;
      }
      return INVALID_FIELD;
    });
  }
  if (ALLOWED_PREPARE_TOOLS.has(tool)) {
    const keys = [
      "proposal_ref",
      "task_ref",
      "operation_ref",
      "confirmation_id",
      "readback_playback_id",
      "replacement_proposal_ref",
      "service_product_code",
      "proposal_version",
      "effect",
      "timing_mode",
      "readback_instruction",
      "expires_at",
      "selected_locations",
      "fee_minor",
      "fee_known",
      "currency",
      "policy_note",
      "revalidation_required",
    ];
    if (outcome === "needs_input") {
      keys.push(
        "clarification_required",
        "reason",
        "requested_mode",
        "expected_mode",
        "clarification_count",
        "escalation_recommended",
        "action_required",
      );
    }
    const allowed = new Set(keys);
    return copyStrictObject(data, allowed, (key, raw) => {
      if (raw === undefined) return OMIT_FIELD;
      if (
        key === "proposal_ref" ||
        key === "task_ref" ||
        key === "operation_ref" ||
        key === "confirmation_id" ||
        key === "readback_playback_id" ||
        key === "replacement_proposal_ref" ||
        key === "service_product_code"
      ) {
        return isOpaqueRef(raw) ? raw : INVALID_FIELD;
      }
      if (key === "proposal_version" || key === "clarification_count") {
        return isSafePositiveInt(raw) ? raw : INVALID_FIELD;
      }
      if (key === "effect") {
        return typeof raw === "string" && ALLOWED_PROPOSAL_EFFECTS.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (
        key === "timing_mode" ||
        key === "requested_mode" ||
        key === "expected_mode"
      ) {
        return typeof raw === "string" && ALLOWED_TIMING_MODES.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "readback_instruction") {
        return typeof raw === "string" &&
          ALLOWED_READBACK_INSTRUCTIONS.has(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "expires_at") {
        return isIsoTimestamp(raw) ? raw : INVALID_FIELD;
      }
      if (key === "selected_locations") {
        return copySelectedLocations(raw);
      }
      if (key === "fee_minor") {
        return isSafeNonNegInt(raw) ? raw : INVALID_FIELD;
      }
      if (
        key === "fee_known" ||
        key === "revalidation_required" ||
        key === "clarification_required" ||
        key === "escalation_recommended"
      ) {
        return typeof raw === "boolean" ? raw : INVALID_FIELD;
      }
      if (key === "currency") {
        return typeof raw === "string" && CURRENCY_CODE_RE.test(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "policy_note") {
        return isBoundedSafeText(raw, 300) ? raw : INVALID_FIELD;
      }
      if (key === "reason") {
        return typeof raw === "string" && SNAKE_CODE_RE.test(raw)
          ? raw
          : INVALID_FIELD;
      }
      if (key === "action_required") {
        return isBoundedSafeText(raw, 400) ? raw : INVALID_FIELD;
      }
      return INVALID_FIELD;
    });
  }
  if (tool === "search_service_knowledge") {
    if (outcome === "needs_input") {
      return copyStrictObject(data, new Set(["missing"]), (key, raw) => {
        if (key === "missing") {
          return copyStringArray(
            raw,
            8,
            (entry) => typeof entry === "string" && SNAKE_CODE_RE.test(entry),
          );
        }
        return INVALID_FIELD;
      });
    }
    if (outcome === "ok") {
      return copyStrictObject(
        data,
        new Set(["status", "evidence", "correlationId", "reason"]),
        (key, raw) => {
          if (raw === undefined) return OMIT_FIELD;
          if (key === "status") {
            return typeof raw === "string" &&
              ALLOWED_KNOWLEDGE_STATUSES.has(raw)
              ? raw
              : INVALID_FIELD;
          }
          if (key === "evidence") {
            return copyKnowledgeEvidence(raw);
          }
          if (key === "correlationId") {
            return isOpaqueRef(raw) ? raw : INVALID_FIELD;
          }
          if (key === "reason") {
            return isBoundedSafeText(raw, 200) ? raw : INVALID_FIELD;
          }
          return INVALID_FIELD;
        },
      );
    }
    return null;
  }
  return null;
}

function projectFunctionResponse(r) {
  if (!isObject(r)) return { status: "malformed" };
  if (!isBoundedWireId(r.id)) return { status: "malformed" };
  if (typeof r.name !== "string" || !TOOL_NAME_RE.test(r.name)) {
    return { status: "malformed" };
  }
  const resp = r.response;
  if (!isObject(resp)) return { status: "malformed" };
  for (const key of Object.keys(resp)) {
    if (!ALLOWED_TOOL_RESPONSE_KEYS.has(key)) {
      return { status: "prohibited" };
    }
  }
  if (
    typeof resp.tool !== "string" ||
    !TOOL_NAME_RE.test(resp.tool) ||
    typeof resp.outcome !== "string" ||
    !ALLOWED_TOOL_OUTCOMES.has(resp.outcome) ||
    !isObject(resp.data)
  ) {
    return { status: "malformed" };
  }
  const isInvalidInput = resp.outcome === "invalid_input";
  if (isInvalidInput) {
    const validName =
      r.name === "unknown" || KNOWN_VOICE_TOOL_NAMES.has(r.name);
    if (!validName || resp.tool !== r.name) {
      return { status: "prohibited" };
    }
    if (
      !ALLOWED_INVALID_INPUT_ERROR_CODES.has(resp.error_code) ||
      resp.retryable !== true
    ) {
      return { status: "prohibited" };
    }
  } else {
    if (!KNOWN_VOICE_TOOL_NAMES.has(r.name) || resp.tool !== r.name) {
      return { status: "prohibited" };
    }
    if (!isBoundedWireId(resp.correlation_ref)) {
      return { status: "malformed" };
    }
  }
  if (
    Object.hasOwn(resp, "correlation_ref") &&
    resp.correlation_ref !== undefined &&
    !isBoundedWireId(resp.correlation_ref)
  ) {
    return { status: "malformed" };
  }
  if (
    Object.hasOwn(resp, "error_code") &&
    resp.error_code !== undefined
  ) {
    if (resp.outcome === "ok") {
      return { status: "prohibited" };
    }
    if (isInvalidInput) {
      if (!ALLOWED_INVALID_INPUT_ERROR_CODES.has(resp.error_code)) {
        return { status: "prohibited" };
      }
    } else if (
      typeof resp.error_code !== "string" ||
      !ALLOWED_TOOL_ERROR_CODES.has(resp.error_code)
    ) {
      return { status: "prohibited" };
    }
  }
  if (
    Object.hasOwn(resp, "error_message") &&
    resp.error_message !== undefined
  ) {
    if (resp.outcome === "ok") {
      return { status: "prohibited" };
    }
    if (
      resp.outcome === "needs_input" &&
      (resp.tool === "resolve_location" ||
        resp.tool === "search_service_knowledge")
    ) {
      return { status: "prohibited" };
    }
    if (typeof resp.error_message !== "string" || resp.error_message.length > 500) {
      return { status: "malformed" };
    }
    if (hasProhibitedWireContent(resp.error_message)) {
      return { status: "prohibited" };
    }
  }
  if (Object.hasOwn(resp, "retryable") && resp.retryable !== undefined) {
    if (typeof resp.retryable !== "boolean") return { status: "malformed" };
    if (resp.outcome === "ok") return { status: "prohibited" };
  }
  if (
    Object.hasOwn(resp, "retry_deadline_at") &&
    resp.retry_deadline_at !== undefined
  ) {
    if (resp.outcome === "ok") return { status: "prohibited" };
    if (!isIsoUtcTimestamp(resp.retry_deadline_at)) {
      return { status: "malformed" };
    }
  }
  if (
    Object.hasOwn(resp, "suggested_next_actions") &&
    resp.suggested_next_actions !== undefined &&
    (!Array.isArray(resp.suggested_next_actions) ||
      resp.suggested_next_actions.length > 6 ||
      !resp.suggested_next_actions.every(
        (action) =>
          typeof action === "string" && KNOWN_VOICE_TOOL_NAMES.has(action),
      ))
  ) {
    return { status: "malformed" };
  }
  if (hasProhibitedWireContent(resp)) {
    return { status: "prohibited" };
  }
  const copiedData = copyToolResponseData(resp.tool, resp.outcome, resp.data);
  if (copiedData === null) {
    return { status: "prohibited" };
  }
  const copiedResponse = {};
  for (const key of Object.keys(resp)) {
    const val =
      key === "data"
        ? copiedData
        : key === "suggested_next_actions" && Array.isArray(resp[key])
          ? [...resp[key]]
          : resp[key];
    if (val !== undefined) {
      Object.defineProperty(copiedResponse, key, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return {
    status: "ok",
    value: {
      id: r.id,
      name: r.name,
      response: copiedResponse,
    },
  };
}

function projectWireFrame(phase, data, maxCancelIds) {
  if (typeof data !== "string") {
    return {
      malformed: true,
      prohibited: false,
      frame: null,
      setupCompleteSessionIdSha256: null,
    };
  }
  let raw;
  try {
    raw = JSON.parse(data);
  } catch {
    return {
      malformed: true,
      prohibited: false,
      frame: null,
      setupCompleteSessionIdSha256: null,
    };
  }
  if (!isObject(raw)) {
    return {
      malformed: true,
      prohibited: false,
      frame: null,
      setupCompleteSessionIdSha256: null,
    };
  }

  const out = {};
  let setupCompleteSessionIdSha256 = null;
  if (phase === "sent") {
    if (Object.hasOwn(raw, "setup") && raw.setup !== undefined) {
      const setup = projectSetup(raw.setup);
      if (setup.status !== "ok") {
        return {
          malformed: setup.status === "malformed",
          prohibited: setup.status === "prohibited",
          frame: null,
          setupCompleteSessionIdSha256: null,
        };
      }
      out.setup = setup.value;
    }
    if (isObject(raw.realtimeInput) && raw.realtimeInput.activityEnd) {
      out.realtimeInput = { activityEnd: {} };
    }
    if (Object.hasOwn(raw, "toolResponse") && raw.toolResponse !== undefined) {
      if (
        !isObject(raw.toolResponse) ||
        !Array.isArray(raw.toolResponse.functionResponses)
      ) {
        return {
          malformed: true,
          prohibited: false,
          frame: null,
          setupCompleteSessionIdSha256: null,
        };
      }
      const functionResponses = [];
      for (const r of raw.toolResponse.functionResponses) {
        const projected = projectFunctionResponse(r);
        if (projected.status !== "ok") {
          return {
            malformed: projected.status === "malformed",
            prohibited: projected.status === "prohibited",
            frame: null,
            setupCompleteSessionIdSha256: null,
          };
        }
        functionResponses.push(projected.value);
      }
      out.toolResponse = { functionResponses };
    }
  } else if (phase === "message") {
    if (isObject(raw.setupComplete)) {
      out.setupComplete = {};
      setupCompleteSessionIdSha256 =
        typeof raw.setupComplete.sessionId === "string"
          ? hash(raw.setupComplete.sessionId)
          : hash("gemini-live-0");
    }
    if (Object.hasOwn(raw, "toolCall") && raw.toolCall !== undefined) {
      if (
        !isObject(raw.toolCall) ||
        !Array.isArray(raw.toolCall.functionCalls)
      ) {
        return {
          malformed: true,
          prohibited: false,
          frame: null,
          setupCompleteSessionIdSha256: null,
        };
      }
      const functionCalls = [];
      for (const fc of raw.toolCall.functionCalls) {
        const projected = projectFunctionCall(fc);
        if (projected === null) {
          return {
            malformed: true,
            prohibited: false,
            frame: null,
            setupCompleteSessionIdSha256: null,
          };
        }
        functionCalls.push(projected);
      }
      out.toolCall = { functionCalls };
    }
    if (
      Object.hasOwn(raw, "toolCallCancellation") &&
      raw.toolCallCancellation !== undefined
    ) {
      if (
        Array.isArray(raw.toolCallCancellation?.ids) &&
        raw.toolCallCancellation.ids.length > 0
      ) {
        out.toolCallCancellation = {
          ids: raw.toolCallCancellation.ids
            .slice(0, maxCancelIds)
            .map((id) =>
              typeof id === "string"
                ? hash(id)
                : hash("malformed_tool_call_cancellation"),
            ),
        };
      } else {
        out.toolCallCancellation = {
          ids: [hash("malformed_tool_call_cancellation")],
        };
      }
    }
    if (isObject(raw.serverContent) && raw.serverContent.interrupted === true) {
      out.serverContent = { interrupted: true };
    }
    if (raw.goAway) {
      out.goAway = {};
    }
  }
  return {
    malformed: false,
    prohibited: false,
    frame: Object.keys(out).length > 0 ? out : null,
    setupCompleteSessionIdSha256,
  };
}

// Top-level helpers avoid capturing dispatcher/wrapTransportFactory lexical
// scopes (and therefore socket/transport/innerHook objects) inside V8 shared
// FunctionContexts of detach callbacks or listener wrappers.
function createClearedPassthroughHook(innerHook) {
  return (phase, data) => {
    try {
      return innerHook(phase, data);
    } finally {
      innerHook(CLEAR_RAW_FRAME, undefined);
    }
  };
}

function createDetachConnectionHook(targetBox, connState) {
  return () => {
    targetBox.observer = null;
    connState.detached = true;
    connState.pendingMessageEvent = null;
    connState.messageListeners.clear();
    connState.lastMessageListener = null;
    connState.transportRef = null;
    connState.boundEvalRecord = null;
    connState.cleanupTransport = null;
  };
}

function createDetachSessionListener(ownerBox, initialUnsub) {
  let unsubSession = initialUnsub;
  return () => {
    ownerBox.observer = null;
    if (typeof unsubSession === "function") {
      try {
        unsubSession();
      } catch {
        // Ensure dispose completes even if unsubscribe throws.
      }
      unsubSession = undefined;
    }
  };
}

function createTransportAddEventListenerWrapper(
  origAddEventListener,
  transportBox,
  connState,
) {
  return function observedAddEventListener(type, listener) {
    const active = transportBox.observer;
    if (
      type === "message" &&
      typeof listener === "function" &&
      !connState.detached &&
      active &&
      active.isActive()
    ) {
      if (connState.messageListeners.has(listener)) return undefined;
      connState.messageListeners.add(listener);
      connState.lastMessageListener = listener;
      const observedMessageListener = function observedMessageListener(event) {
        const currentActive = transportBox.observer;
        const delivery =
          !connState.detached && currentActive && currentActive.isActive()
            ? connState.pendingMessageEvent
            : null;
        if (!delivery) {
          return Reflect.apply(listener, this, [event]);
        }
        delivery.inFlight += 1;
        currentActive.pushMessageDelivery(delivery);
        try {
          return Reflect.apply(listener, this, [event]);
        } finally {
          currentActive.popMessageDelivery(delivery);
          delivery.inFlight -= 1;
          if (
            connState.lastMessageListener === listener &&
            connState.pendingMessageEvent === delivery
          ) {
            connState.pendingMessageEvent = null;
            if (!delivery.matched && currentActive.isActive()) {
              currentActive.recordUnmatchedDelivery(delivery);
            }
          }
        }
      };
      return Reflect.apply(origAddEventListener, this, [
        type,
        observedMessageListener,
      ]);
    }
    return Reflect.apply(origAddEventListener, this, [type, listener]);
  };
}

function createRestoreObjectMethod(
  box,
  targetRef,
  prop,
  wrapper,
  hadOwn,
  ownDescriptor,
) {
  return () => {
    box.observer = null;
    const target = targetRef.deref();
    if (!target) return;
    try {
      if (target[prop] === wrapper) {
        if (hadOwn && ownDescriptor) {
          Object.defineProperty(target, prop, ownDescriptor);
        } else {
          delete target[prop];
        }
      }
    } catch {
      // Ensure dispose completes even if restoring descriptor fails.
    }
  };
}

function createOwnerRequestConfirmationWrapper(
  origMethod,
  ownerBox,
  ownerRef,
) {
  return function observedRequestConfirmationDecision(...args) {
    const active = ownerBox.observer;
    const owner = ownerRef.deref();
    if (!active || !active.isActive() || !owner || this !== owner) {
      return Reflect.apply(origMethod, this, args);
    }
    const prevEval = owner.evaluation;
    const evalRecord = active.beginEvaluationCreation(owner);
    let threw = false;
    try {
      return Reflect.apply(origMethod, this, args);
    } catch (error) {
      threw = true;
      throw error;
    } finally {
      active.finishEvaluationCreation(owner, prevEval, evalRecord, threw);
    }
  };
}

function createTransportSendWrapper(origSend, transportBox, connState) {
  return function observedTransportSend(...args) {
    const active = transportBox.observer;
    if (!connState.detached && active && active.isActive()) {
      active.beforeTransportSend(connState, this, args[0]);
    }
    return Reflect.apply(origSend, this, args);
  };
}

function createTransportCloseWrapper(origClose, transportBox, connState) {
  return function observedTransportClose(...args) {
    const active = transportBox.observer;
    if (!connState.detached && active && active.isActive()) {
      active.beforeTransportClose(connState, this);
    }
    return Reflect.apply(origClose, this, args);
  };
}

function createEvaluationSubmitWrapper(
  origSubmit,
  evalBox,
  evalRef,
  evalRecord,
) {
  return function observedEvaluationSubmit(...args) {
    const active = evalBox.observer;
    const evalObj = evalRef.deref();
    if (!active || !active.isActive() || !evalObj) {
      return Reflect.apply(origSubmit, this, args);
    }
    const submitCtx = active.beginConfirmationSubmit(evalObj, evalRecord);
    let threw = false;
    try {
      return Reflect.apply(origSubmit, this, args);
    } catch (error) {
      threw = true;
      throw error;
    } finally {
      active.finishConfirmationSubmit(submitCtx, threw);
    }
  };
}

function createDetachEvalBox(evalBox) {
  return () => {
    evalBox.observer = null;
  };
}

function createCleanupTransport(handle, restorers) {
  return () => {
    for (const restore of restorers) {
      handle.unregisterDetach(restore);
      restore();
    }
  };
}

function getOrInstallProjectionState(projection) {
  let state = installedByProjection.get(projection);
  if (state) return state;

  const original = projection.createNativeProviderProjection;
  // Shim before extendProjection so sending CLEAR_RAW_FRAME clears
  // extendProjection's closure-held `text` variable without invoking `original`.
  const shim = {
    createNativeProviderProjection: (provider, observe, observeSession) => {
      const rawHook = original(provider, observe, observeSession);
      return (phase, data) => {
        if (phase === CLEAR_RAW_FRAME) return;
        return rawHook(phase, data);
      };
    },
  };
  extendProjection(shim);
  const extended = shim.createNativeProviderProjection;
  const activeObservers = new Set();

  const dispatcher = (provider, observe, observeSession) => {
    const ctx = activeFactoryContext;
    const target =
      ctx && activeObservers.has(ctx.observer) && ctx.observer.isActive()
        ? ctx.observer
        : null;
    if (!target) {
      return original(provider, observe, observeSession);
    }

    ctx.factoryCall.hookCount += 1;
    const attempt = target.registerAttempt();
    if (!attempt) {
      // Over connection limit: do not allocate connState, wrap listeners, or
      // register per-connection detach callbacks; keep sibling observation intact.
      ctx.factoryCall.connState = null;
      return createClearedPassthroughHook(
        extended(provider, observe, observeSession),
      );
    }

    // Hold the observer behind a clearable box so dispose() severs strong
    // references from still-open sockets back to the observer.
    const targetBox = { observer: target };
    const connState = {
      connectionSha256: null,
      pendingMessageEvent: null,
      messageListeners: new Set(),
      lastMessageListener: null,
      detached: false,
      transportRef: null,
      boundEvalRecord: null,
      cleanupTransport: null,
    };
    ctx.factoryCall.connState = connState;
    target.registerConnectionState(connState);
    target.registerDetach(createDetachConnectionHook(targetBox, connState));

    let connectionSha256 = null;
    let disconnected = false;
    let preOpenFailureRecorded = false;
    let abnormalTerminationRecorded = false;
    let sawMainSessionAck = false;
    let sawConfirmationCallIdSha256 = null;
    let sawConfirmationCallIdCount = 0;
    let sawWireInterrupted = false;

    const recordFailure = (code) => {
      targetBox.observer?.recordFailure(code);
    };

    const wrappedObserve = (event) => {
      try {
        const active = targetBox.observer;
        if (active && active.isActive()) {
          if (event?.event_type === "provider_connected") {
            const id = event.connection_sha256;
            if (!isNonEmptyString(id)) {
              recordFailure("missing_connection_digest");
            } else if (connectionSha256 !== null && connectionSha256 !== id) {
              recordFailure("conflicting_connection_digest");
            } else {
              connectionSha256 = id;
              connState.connectionSha256 = id;
              active.registerConnection(id, attempt);
            }
          } else if (event?.event_type === "provider_disconnected") {
            disconnected = true;
            const id = event.connection_sha256;
            if (connectionSha256 === null) {
              if (isNonEmptyString(id)) {
                connectionSha256 = id;
                connState.connectionSha256 = id;
                active.registerConnection(id, attempt);
              }
              if (!preOpenFailureRecorded) {
                preOpenFailureRecorded = true;
                recordFailure("connection_closed_before_open");
              }
            } else if (id !== connectionSha256) {
              recordFailure("mismatched_event_connection");
            }
            if (event.termination !== "close" && !abnormalTerminationRecorded) {
              abnormalTerminationRecorded = true;
              active.recordAbnormalTermination(connectionSha256);
            }
          } else if (connectionSha256 === null) {
            recordFailure("event_before_connection_open");
          } else if (event?.connection_sha256 !== connectionSha256) {
            recordFailure("mismatched_event_connection");
          } else if (
            event?.event_type === "arguments_complete" &&
            event.tool_name === "respond_to_confirmation" &&
            isNonEmptyString(event.call_id_sha256)
          ) {
            sawConfirmationCallIdSha256 = event.call_id_sha256;
            sawConfirmationCallIdCount += 1;
          }
        }
      } catch {
        recordFailure("wire_capture_error");
      }
      return observe(event);
    };

    const wrappedObserveSession =
      typeof observeSession === "function"
        ? (session) => {
            try {
              const active = targetBox.observer;
              if (
                active &&
                active.isActive() &&
                connectionSha256 !== null &&
                session?.connection_sha256 === connectionSha256 &&
                session?.instructions_kind === "main_dialogue"
              ) {
                sawMainSessionAck = true;
              }
            } catch {
              recordFailure("wire_capture_error");
            }
            return observeSession(session);
          }
        : undefined;

    const innerHook = extended(provider, wrappedObserve, wrappedObserveSession);

    return (phase, data) => {
      const active = targetBox.observer;
      if (phase === "sent" || phase === "message") {
        let setupCompleteSessionIdSha256 = null;
        if (phase === "message") {
          if (
            active &&
            active.isActive() &&
            connState.pendingMessageEvent &&
            connState.pendingMessageEvent.inFlight === 0
          ) {
            active.flushConnectionPendingDelivery(connState);
          }
          sawMainSessionAck = false;
          sawConfirmationCallIdSha256 = null;
          sawConfirmationCallIdCount = 0;
          sawWireInterrupted = false;
        }
        try {
          if (active && active.isActive()) {
            if (connectionSha256 === null) {
              recordFailure("unattributed_wire_frame");
            } else {
              if (disconnected) {
                recordFailure("frame_after_disconnect");
              }
              const captured = active.recordWireFrame(
                connectionSha256,
                phase,
                data,
              );
              if (phase === "message" && captured) {
                setupCompleteSessionIdSha256 =
                  captured.setupCompleteSessionIdSha256;
                sawWireInterrupted = captured.recordedWireInterrupted === true;
              } else if (
                phase === "sent" &&
                captured &&
                captured.confirmationResponseIds.length > 0
              ) {
                active.onConfirmationResponseSent(
                  connectionSha256,
                  captured.confirmationResponseIds,
                );
              }
            }
          }
        } catch {
          recordFailure("wire_capture_error");
        }
        try {
          return innerHook(phase, data);
        } finally {
          innerHook(CLEAR_RAW_FRAME, undefined);
          if (phase === "message") {
            if (
              connectionSha256 !== null &&
              active &&
              active.isActive() &&
              !connState.detached
            ) {
              if (sawMainSessionAck) {
                connState.pendingMessageEvent = {
                  type: "main_ready",
                  connectionSha256,
                  transportRef: connState.transportRef,
                  expectedSessionIdSha256:
                    setupCompleteSessionIdSha256 ?? hash("gemini-live-0"),
                  matched: false,
                  inFlight: 0,
                };
              } else if (sawConfirmationCallIdSha256 !== null) {
                if (sawConfirmationCallIdCount > 1) {
                  recordFailure("unverified_confirmation_session_binding");
                } else if (!active.isVerifiedJudgeConnection(connectionSha256)) {
                  connState.pendingMessageEvent = {
                    type: "confirmation_proposal",
                    connectionSha256,
                    transportRef: connState.transportRef,
                    boundEvalRecord: connState.boundEvalRecord,
                    callIdSha256: sawConfirmationCallIdSha256,
                    matched: false,
                    inFlight: 0,
                  };
                }
              } else if (sawWireInterrupted) {
                connState.pendingMessageEvent = {
                  type: "wire_interrupted",
                  connectionSha256,
                  transportRef: connState.transportRef,
                  matched: true,
                  inFlight: 0,
                };
              }
            }
            sawMainSessionAck = false;
            sawConfirmationCallIdSha256 = null;
            sawConfirmationCallIdCount = 0;
            sawWireInterrupted = false;
          }
        }
      }
      let result;
      try {
        result = innerHook(phase, data);
      } finally {
        innerHook(CLEAR_RAW_FRAME, undefined);
      }
      if (phase === "close" || phase === "error") {
        if (active && active.isActive()) {
          if (
            connState.pendingMessageEvent &&
            connState.pendingMessageEvent.inFlight === 0
          ) {
            active.flushConnectionPendingDelivery(connState);
          }
          if (connectionSha256 === null && !preOpenFailureRecorded) {
            preOpenFailureRecorded = true;
            recordFailure("connection_closed_before_open");
          }
          if (phase === "error" && !abnormalTerminationRecorded) {
            abnormalTerminationRecorded = true;
            active.recordAbnormalTermination(connectionSha256);
          }
          active.unregisterConnectionState(connState);
        }
        connState.pendingMessageEvent = null;
        connState.messageListeners.clear();
        connState.lastMessageListener = null;
        connState.transportRef = null;
        connState.boundEvalRecord = null;
        if (connState.cleanupTransport) {
          const cleanup = connState.cleanupTransport;
          connState.cleanupTransport = null;
          cleanup();
        }
      }
      return result;
    };
  };

  projection.createNativeProviderProjection = dispatcher;
  state = { original, extended, dispatcher, activeObservers };
  installedByProjection.set(projection, state);
  return state;
}

function releaseProjectionState(projection, state, observer) {
  state.activeObservers.delete(observer);
  if (state.activeObservers.size === 0) {
    if (projection.createNativeProviderProjection === state.dispatcher) {
      projection.createNativeProviderProjection = state.original;
    }
    installedByProjection.delete(projection);
  }
}

function normalizeApiObservation(apiObserved) {
  if (
    apiObserved?.api &&
    typeof apiObserved.api === "object" &&
    Array.isArray(apiObserved.exchanges)
  ) {
    return { api: apiObserved.api, exchanges: apiObserved.exchanges };
  }
  if (
    apiObserved?.sha &&
    typeof apiObserved.sha === "object" &&
    Array.isArray(apiObserved.exchanges)
  ) {
    return {
      api: {
        sha: apiObserved.sha,
        admissions: apiObserved.admissions,
        requests: apiObserved.requests,
        executions: apiObserved.executions,
      },
      exchanges: apiObserved.exchanges,
    };
  }
  throw new NativeBookingObserverError("missing_independent_api_observer");
}

function hasValidReadback(readback) {
  return (
    isObject(readback) &&
    isObject(readback.armed) &&
    isObject(readback.judgment) &&
    isNonEmptyString(readback.judgePromptSha256)
  );
}

/**
 * Create a bounded, read-only in-memory observer bound to the real
 * `native-provider-observation` projection hook and `hosted-native-websocket`
 * observation subscriber, feeding `judgeNativeBooking` without exposing raw
 * frames, audio, transcripts, or altering outbound bytes.
 */
export function createNativeBookingObserver(options = {}) {
  const {
    projection,
    transport,
    scope = "factory",
    transportFactory,
    limits: rawLimits,
    timeoutMs,
    signal,
    nowMs = Date.now,
  } = options;

  if (
    !projection ||
    typeof projection.createNativeProviderProjection !== "function"
  ) {
    throw new NativeBookingObserverError("missing_projection_module");
  }
  if (
    !transport ||
    typeof transport.subscribeNativeProviderObservation !== "function"
  ) {
    throw new NativeBookingObserverError("missing_transport_module");
  }
  if (scope !== "factory") {
    throw new NativeBookingObserverError("invalid_observer_scope");
  }
  if (transportFactory !== undefined && typeof transportFactory !== "function") {
    throw new NativeBookingObserverError("invalid_transport_factory");
  }
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new NativeBookingObserverError("invalid_observer_timeout");
  }
  if (typeof nowMs !== "function") {
    throw new NativeBookingObserverError("invalid_clock");
  }
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new NativeBookingObserverError("invalid_abort_signal");
  }

  const limits = validateLimits(rawLimits);

  let abortSignal = signal;
  let clockFn = nowMs;
  let disposed = false;
  let judging = false;
  let factoryBound = false;
  let signalSubscribed = false;
  let ownerBound = false;
  let ownerSessionRef = null;
  let verifiedMainConnection = null;
  let verifiedMainTransportRef = null;
  let verifiedJudgeConnection = null;
  let verifiedConfirmationRequestIdSha256 = null;
  let wrappedFactoryRef = null;
  let activeEvaluationCreation = null;
  let evaluationRecords = new WeakMap();
  let terminatedReason = null;
  let retainedBytes = 0;
  let totalAttempts = 0;
  let timer;
  let unsubscribe;
  let state;

  const ownedConnections = new Set();
  const wireByConnection = new Map();
  const pendingAttempts = new Set();
  const abnormalConnections = new Set();
  const connStates = new Set();
  const activeDeliveryStack = [];
  const activeConfirmationSubmitStack = [];
  const detachCallbacks = new Set();
  const terminationWaiters = new Set();
  const events = [];
  const sessions = [];
  const failures = [];

  const isActive = () => !disposed && terminatedReason === null;

  const recordFailure = (code) => {
    if (!isActive()) return;
    if (failures.length < limits.maxEvents) {
      failures.push(code);
    }
  };

  const registerDetach = (fn) => {
    if (isActive()) detachCallbacks.add(fn);
  };

  const unregisterDetach = (fn) => {
    detachCallbacks.delete(fn);
  };

  const registerConnectionState = (cs) => {
    if (isActive() && cs) connStates.add(cs);
  };

  const unregisterConnectionState = (cs) => {
    if (cs) connStates.delete(cs);
  };

  const isVerifiedJudgeConnection = (id) =>
    verifiedJudgeConnection !== null && verifiedJudgeConnection === id;

  const registerAttempt = () => {
    if (!isActive()) return null;
    totalAttempts += 1;
    if (totalAttempts > limits.maxConnections) {
      recordFailure("connection_limit_exceeded");
      return null;
    }
    const token = Symbol("connection_attempt");
    pendingAttempts.add(token);
    return token;
  };

  const recordAbnormalTermination = (connectionSha256) => {
    if (!isActive()) return;
    if (isNonEmptyString(connectionSha256)) {
      if (abnormalConnections.has(connectionSha256)) return;
      abnormalConnections.add(connectionSha256);
    }
    recordFailure("abnormal_connection_termination");
  };

  const registerConnection = (connectionSha256, attemptToken) => {
    if (!isActive() || !isNonEmptyString(connectionSha256)) return;
    if (attemptToken) pendingAttempts.delete(attemptToken);
    if (ownedConnections.has(connectionSha256)) return;
    if (ownedConnections.size >= limits.maxConnections) {
      recordFailure("connection_limit_exceeded");
      return;
    }
    ownedConnections.add(connectionSha256);
    wireByConnection.set(connectionSha256, {
      sent: [],
      received: [],
      overflowed: false,
    });
  };

  const recordWireFrame = (connectionSha256, phase, data) => {
    if (!isActive()) return null;
    const rec = wireByConnection.get(connectionSha256);
    if (!rec) {
      recordFailure("unattributed_wire_frame");
      return null;
    }
    const { malformed, prohibited, frame, setupCompleteSessionIdSha256 } =
      projectWireFrame(phase, data, limits.maxCancelIds);
    if (prohibited) {
      recordFailure("prohibited_wire_content");
      return null;
    }
    if (malformed) {
      recordFailure("malformed_wire_frame");
      return null;
    }
    if (!frame) {
      return {
        setupCompleteSessionIdSha256,
        recordedWireInterrupted: false,
        confirmationResponseIds: [],
      };
    }
    if (rec.overflowed) {
      return {
        setupCompleteSessionIdSha256,
        recordedWireInterrupted: false,
        confirmationResponseIds: [],
      };
    }
    if (rec.sent.length + rec.received.length >= limits.maxFramesPerConnection) {
      rec.overflowed = true;
      recordFailure("wire_frame_limit_exceeded");
      return {
        setupCompleteSessionIdSha256,
        recordedWireInterrupted: false,
        confirmationResponseIds: [],
      };
    }
    const frameBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
    if (
      frameBytes > limits.maxFrameBytes ||
      retainedBytes + frameBytes > limits.maxTotalBytes
    ) {
      rec.overflowed = true;
      recordFailure("wire_byte_limit_exceeded");
      return {
        setupCompleteSessionIdSha256,
        recordedWireInterrupted: false,
        confirmationResponseIds: [],
      };
    }
    retainedBytes += frameBytes;
    if (phase === "sent") rec.sent.push(frame);
    else rec.received.push(frame);
    const confirmationResponseIds =
      phase === "sent" && Array.isArray(frame.toolResponse?.functionResponses)
        ? frame.toolResponse.functionResponses
            .filter(
              (fr) =>
                fr.name === "respond_to_confirmation" ||
                fr.response?.tool === "respond_to_confirmation",
            )
            .map((fr) => fr.id)
        : [];
    return {
      setupCompleteSessionIdSha256,
      recordedWireInterrupted:
        phase === "message" && frame.serverContent?.interrupted === true,
      confirmationResponseIds,
    };
  };

  const readClockMs = () => {
    let atMs;
    try {
      atMs = clockFn();
    } catch {
      // Never read, convert, or retain whatever the clock threw.
      recordFailure("run_clock_threw");
      return null;
    }
    if (!Number.isSafeInteger(atMs) || Object.is(atMs, -0) || atMs < 0) {
      recordFailure("invalid_run_clock_timestamp");
      return null;
    }
    return atMs;
  };

  const onEvent = (event) => {
    try {
      if (!isActive()) return;
      const id = event?.connection_sha256;
      if (!ownedConnections.has(id)) return;
      if (
        event.event_type === "provider_disconnected" &&
        event.termination !== "close"
      ) {
        recordAbnormalTermination(id);
      }
      const atMs = readClockMs();
      if (atMs === null || !isActive() || !ownedConnections.has(id)) return;
      if (events.length >= limits.maxEvents) {
        recordFailure("event_limit_exceeded");
        return;
      }
      events.push({ ...event, at_ms: atMs });
    } catch {
      recordFailure("observation_collection_error");
    }
  };

  const onSession = (session) => {
    try {
      if (!isActive()) return;
      const id = session?.connection_sha256;
      if (!ownedConnections.has(id)) return;
      const atMs = readClockMs();
      if (atMs === null || !isActive() || !ownedConnections.has(id)) return;
      if (sessions.length >= limits.maxSessions) {
        recordFailure("session_limit_exceeded");
        return;
      }
      sessions.push({ ...session, at_ms: atMs });
    } catch {
      recordFailure("observation_collection_error");
    }
  };

  const recordUnmatchedDelivery = (delivery) => {
    if (!isActive() || !delivery || delivery.matched) return;
    if (delivery.type === "main_ready") {
      recordFailure("unverified_main_session_binding");
    } else if (delivery.type === "confirmation_proposal") {
      recordFailure("unverified_confirmation_session_binding");
    }
  };

  const pushMessageDelivery = (delivery) => {
    if (!isActive() || !delivery) return;
    activeDeliveryStack.push(delivery);
  };

  const popMessageDelivery = (delivery) => {
    if (activeDeliveryStack.length === 0) return;
    if (activeDeliveryStack.at(-1) === delivery) {
      activeDeliveryStack.pop();
      return;
    }
    const idx = activeDeliveryStack.lastIndexOf(delivery);
    if (idx >= 0) {
      activeDeliveryStack.splice(idx, 1);
    }
  };

  const flushConnectionPendingDelivery = (cs) => {
    if (!cs || !cs.pendingMessageEvent) return;
    const pending = cs.pendingMessageEvent;
    cs.pendingMessageEvent = null;
    if (!pending.matched) {
      recordUnmatchedDelivery(pending);
    }
  };

  const flushAllPendingDeliveries = () => {
    for (const cs of connStates) {
      flushConnectionPendingDelivery(cs);
    }
  };

  const beginEvaluationCreation = (owner) => {
    if (!isActive() || !owner) return null;
    if (
      wrappedFactoryRef === null ||
      owner.createTransport !== wrappedFactoryRef ||
      verifiedMainConnection === null ||
      verifiedMainTransportRef === null ||
      owner.connection?.transport !== verifiedMainTransportRef.deref()
    ) {
      recordFailure("unverified_confirmation_session_binding");
      return null;
    }
    const evalRecord = {
      evaluationRef: null,
      createdTransportRef: null,
      awaitingAsyncTransport: false,
      proposalConnectionSha256: null,
      proposalTransportRef: null,
      proposalWireId: null,
      confirmationRequestIdSha256: null,
      submitVerified: false,
    };
    activeEvaluationCreation = evalRecord;
    return evalRecord;
  };

  const finishEvaluationCreation = (owner, prevEval, evalRecord, threw) => {
    if (activeEvaluationCreation === evalRecord) {
      activeEvaluationCreation = null;
    }
    if (!isActive() || !evalRecord || threw) return;
    const newEval = owner?.evaluation;
    if (!isObject(newEval) || newEval === prevEval) {
      recordFailure("unverified_confirmation_session_binding");
      return;
    }
    evalRecord.evaluationRef = new WeakRef(newEval);
    evaluationRecords.set(newEval, evalRecord);
    if (typeof owner?.options?.getAccessToken === "function") {
      if (evalRecord.createdTransportRef === null) {
        evalRecord.awaitingAsyncTransport = true;
      }
    } else if (evalRecord.createdTransportRef === null) {
      recordFailure("unverified_confirmation_session_binding");
    }
  };

  const beforeTransportSend = (connState, transportInstance, data) => {
    if (!isActive() || activeConfirmationSubmitStack.length === 0) return;
    const top = activeConfirmationSubmitStack.at(-1);
    const owner = ownerSessionRef?.deref();
    if (
      !top ||
      !owner ||
      top.sawDirectSend ||
      top.sawDirectClose ||
      transportInstance !== top.expectedTransportRef?.deref() ||
      connState.connectionSha256 !== top.expectedConnectionSha256 ||
      owner.evaluation !== top.evalObj ||
      typeof data !== "string"
    ) {
      return;
    }
    try {
      const parsed = JSON.parse(data);
      const responses = parsed?.toolResponse?.functionResponses;
      if (
        Array.isArray(responses) &&
        responses.length === 1 &&
        responses[0]?.id === top.expectedWireId &&
        responses[0]?.name === "respond_to_confirmation"
      ) {
        top.sawDirectSend = true;
      }
    } catch {
      // Malformed outbound frame will be caught by recordWireFrame.
    }
  };

  const onConfirmationResponseSent = (connectionSha256, responseIds) => {
    if (!isActive()) return;
    const top = activeConfirmationSubmitStack.at(-1);
    if (
      top &&
      top.expectedConnectionSha256 === connectionSha256 &&
      top.sawDirectSend &&
      !top.sawDirectClose &&
      responseIds.length === 1 &&
      responseIds[0] === top.expectedWireId
    ) {
      top.sawHookSent = true;
      return;
    }
    recordFailure("unverified_confirmation_session_binding");
  };

  const beforeTransportClose = (connState, transportInstance) => {
    if (!isActive() || activeConfirmationSubmitStack.length === 0) return;
    const top = activeConfirmationSubmitStack.at(-1);
    const owner = ownerSessionRef?.deref();
    if (
      top &&
      top.sawDirectSend &&
      top.sawHookSent &&
      !top.sawDirectClose &&
      transportInstance === top.expectedTransportRef?.deref() &&
      connState.connectionSha256 === top.expectedConnectionSha256 &&
      owner?.evaluation !== top.evalObj
    ) {
      top.sawDirectClose = true;
    }
  };

  const beginConfirmationSubmit = (evalObj, evalRecord) => {
    const owner = ownerSessionRef?.deref();
    if (
      !isActive() ||
      !owner ||
      wrappedFactoryRef === null ||
      owner.createTransport !== wrappedFactoryRef ||
      owner.evaluation !== evalObj ||
      !evalRecord ||
      evalRecord.proposalTransportRef === null ||
      evalRecord.proposalConnectionSha256 === null ||
      evalRecord.proposalWireId === null
    ) {
      recordFailure("unverified_confirmation_session_binding");
      return null;
    }
    const submitCtx = {
      evalObj,
      evalRecord,
      expectedTransportRef: evalRecord.proposalTransportRef,
      expectedConnectionSha256: evalRecord.proposalConnectionSha256,
      expectedWireId: evalRecord.proposalWireId,
      sawDirectSend: false,
      sawHookSent: false,
      sawDirectClose: false,
    };
    activeConfirmationSubmitStack.push(submitCtx);
    return submitCtx;
  };

  const finishConfirmationSubmit = (submitCtx, threw) => {
    if (!submitCtx) return;
    const idx = activeConfirmationSubmitStack.lastIndexOf(submitCtx);
    if (idx >= 0) {
      activeConfirmationSubmitStack.splice(idx, 1);
    }
    if (!isActive()) return;
    const owner = ownerSessionRef?.deref();
    if (
      !threw &&
      submitCtx.sawDirectSend &&
      submitCtx.sawHookSent &&
      submitCtx.sawDirectClose &&
      owner &&
      wrappedFactoryRef !== null &&
      owner.createTransport === wrappedFactoryRef
    ) {
      submitCtx.evalRecord.submitVerified = true;
      verifiedJudgeConnection = submitCtx.expectedConnectionSha256;
      verifiedConfirmationRequestIdSha256 =
        submitCtx.evalRecord.confirmationRequestIdSha256;
    } else if (!threw) {
      recordFailure("unverified_confirmation_session_binding");
    }
  };

  const onOwnerSessionEvent = (event) => {
    try {
      if (!isActive() || !isObject(event)) return;
      const { kind } = event;
      if (kind === "error") {
        recordFailure(
          SESSION_ERROR_CODES.get(event.code) ?? "session_error:unknown",
        );
        return;
      }
      if (kind === "ended") {
        if (event.reason === "transport_error") {
          recordFailure("session_ended:transport_error");
        } else if (
          event.reason !== "closed_by_caller" &&
          event.reason !== "closed_by_provider"
        ) {
          recordFailure("session_ended:unknown");
        }
        return;
      }
      if (kind === "reconnected") {
        recordFailure("session_reconnected");
        return;
      }
      if (kind === "cancelled") {
        const owner = ownerSessionRef?.deref();
        let connected = false;
        try {
          connected = owner?.isConnected?.() === true;
        } catch {
          connected = true;
        }
        if (connected) {
          const delivery = activeDeliveryStack.at(-1) ?? null;
          const isWireInterrupted =
            delivery?.type === "wire_interrupted" &&
            delivery.transportRef?.deref() === owner?.connection?.transport;
          if (!isWireInterrupted) {
            recordFailure("session_cancelled");
          }
        }
        return;
      }
      if (kind === "session_ready") {
        const owner = ownerSessionRef?.deref();
        const gen = owner?.getConnectionGeneration?.();
        const delivery = activeDeliveryStack.at(-1) ?? null;
        if (gen !== 1) {
          recordFailure("unexpected_session_generation");
          if (delivery?.type === "main_ready") {
            delivery.matched = true;
          }
          return;
        }
        const ownerMainTransport = owner?.connection?.transport;
        const deliveryTransport = delivery?.transportRef?.deref();
        if (
          delivery?.type === "main_ready" &&
          !delivery.matched &&
          deliveryTransport !== undefined &&
          ownerMainTransport === deliveryTransport &&
          wrappedFactoryRef !== null &&
          owner?.createTransport === wrappedFactoryRef &&
          owner?.connection?.generation === 1 &&
          owner?.connection?.sessionReady === true &&
          typeof event.sessionId === "string" &&
          hash(event.sessionId) === delivery.expectedSessionIdSha256
        ) {
          delivery.matched = true;
          const connId = delivery.connectionSha256;
          if (verifiedMainConnection !== null && verifiedMainConnection !== connId) {
            recordFailure("duplicate_main_session_ready");
          } else {
            verifiedMainConnection = connId;
            verifiedMainTransportRef = new WeakRef(deliveryTransport);
          }
        } else {
          recordFailure("unobserved_session_ready");
        }
        return;
      }
      if (kind === "tool_proposal") {
        if (event.confirmationRequestId !== undefined) {
          const owner = ownerSessionRef?.deref();
          const gen = owner?.getConnectionGeneration?.();
          const delivery = activeDeliveryStack.at(-1) ?? null;
          if (delivery?.type !== "confirmation_proposal" || delivery.matched) {
            recordFailure("unobserved_confirmation_proposal");
            return;
          }
          delivery.matched = true;
          const ownerMainTransport = owner?.connection?.transport;
          const verifiedMainTransport = verifiedMainTransportRef?.deref();
          const deliveryTransport = delivery?.transportRef?.deref();
          const evalObj = owner?.evaluation;
          const evalRecord = isObject(evalObj)
            ? evaluationRecords.get(evalObj)
            : undefined;
          const valid =
            gen === 1 &&
            wrappedFactoryRef !== null &&
            owner?.createTransport === wrappedFactoryRef &&
            verifiedMainConnection !== null &&
            verifiedMainTransport !== undefined &&
            ownerMainTransport === verifiedMainTransport &&
            deliveryTransport !== undefined &&
            deliveryTransport !== verifiedMainTransport &&
            delivery.connectionSha256 !== verifiedMainConnection &&
            isObject(evalObj) &&
            evalRecord !== undefined &&
            evalRecord.createdTransportRef?.deref() === deliveryTransport &&
            delivery.boundEvalRecord === evalRecord &&
            evalObj.callId === event.callId &&
            typeof evalObj.submit === "function" &&
            isNonEmptyString(event.confirmationRequestId) &&
            event.callId === `confirmation_${event.confirmationRequestId}` &&
            typeof event.itemId === "string" &&
            event.itemId.startsWith("1:") &&
            event.itemId.length > 2 &&
            hash(event.itemId.slice(2)) === delivery.callIdSha256 &&
            event.proposal?.name === "respond_to_confirmation" &&
            typeof event.isConfirmationCurrent === "function" &&
            event.isConfirmationCurrent() === true;
          if (valid) {
            evalRecord.proposalConnectionSha256 = delivery.connectionSha256;
            evalRecord.proposalTransportRef = new WeakRef(deliveryTransport);
            evalRecord.proposalWireId = event.itemId.slice(2);
            evalRecord.confirmationRequestIdSha256 = hash(
              event.confirmationRequestId,
            );
            const origSubmit = evalObj.submit;
            const evalBox = { observer: handle };
            const evalRef = new WeakRef(evalObj);
            const observedSubmit = createEvaluationSubmitWrapper(
              origSubmit,
              evalBox,
              evalRef,
              evalRecord,
            );
            try {
              Object.defineProperty(evalObj, "submit", {
                value: observedSubmit,
                writable: true,
                configurable: true,
                enumerable: true,
              });
              registerDetach(createDetachEvalBox(evalBox));
            } catch {
              recordFailure("unverified_confirmation_session_binding");
            }
          } else {
            recordFailure(
              gen !== 1
                ? "unexpected_session_generation"
                : "unverified_confirmation_session_binding",
            );
          }
          return;
        }
        if (typeof event.callId === "string" && !event.callId.startsWith("1:")) {
          recordFailure("unexpected_session_generation");
        }
      }
    } catch {
      recordFailure("session_observation_error");
    }
  };

  const onAbort = () => {
    if (terminatedReason === null) terminatedReason = "observer_aborted";
    dispose();
  };

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (abortSignal && signalSubscribed) {
      signalSubscribed = false;
      try {
        abortSignal.removeEventListener("abort", onAbort);
      } catch {
        // Ensure cleanup finishes even if signal.removeEventListener throws.
      }
    }
    abortSignal = undefined;
    clockFn = undefined;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // Ensure cleanup finishes even if unsubscribe throws.
      }
      unsubscribe = undefined;
    }
    if (state) {
      releaseProjectionState(projection, state, handle);
      state = undefined;
    }
    for (const detach of detachCallbacks) detach();
    detachCallbacks.clear();
    ownerBound = false;
    ownerSessionRef = null;
    verifiedMainConnection = null;
    verifiedMainTransportRef = null;
    verifiedJudgeConnection = null;
    verifiedConfirmationRequestIdSha256 = null;
    wrappedFactoryRef = null;
    activeEvaluationCreation = null;
    evaluationRecords = new WeakMap();
    activeDeliveryStack.length = 0;
    activeConfirmationSubmitStack.length = 0;
    connStates.clear();
    events.length = 0;
    sessions.length = 0;
    failures.length = 0;
    wireByConnection.clear();
    ownedConnections.clear();
    pendingAttempts.clear();
    abnormalConnections.clear();
    totalAttempts = 0;
    retainedBytes = 0;
    const err = new NativeBookingObserverError(
      terminatedReason ?? "observer_disposed",
    );
    for (const reject of terminationWaiters) {
      reject(err);
    }
    terminationWaiters.clear();
  }

  const handle = {
    scope,
    isActive,
    recordFailure,
    registerDetach,
    unregisterDetach,
    registerConnectionState,
    unregisterConnectionState,
    isVerifiedJudgeConnection,
    registerAttempt,
    recordAbnormalTermination,
    registerConnection,
    recordWireFrame,
    pushMessageDelivery,
    popMessageDelivery,
    recordUnmatchedDelivery,
    flushConnectionPendingDelivery,
    beginEvaluationCreation,
    finishEvaluationCreation,
    beforeTransportSend,
    onConfirmationResponseSent,
    beforeTransportClose,
    beginConfirmationSubmit,
    finishConfirmationSubmit,
    onOwnerSessionEvent,
  };

  function wrapTransportFactory(baseFactory) {
    if (typeof baseFactory !== "function") {
      throw new NativeBookingObserverError("invalid_transport_factory");
    }
    if (factoryBound) {
      throw new NativeBookingObserverError("transport_factory_already_bound");
    }
    factoryBound = true;
    const wrapped = function wrappedTransportFactory(...args) {
      if (!isActive()) return Reflect.apply(baseFactory, this, args);
      if (!isParentSessionReceiver(this)) {
        recordFailure("unattributed_parent_session");
      } else if (!ownerBound) {
        let alreadyStarted = false;
        try {
          alreadyStarted =
            this.isConnected() === true ||
            this.getConnectionGeneration() !== undefined ||
            this.isTerminated() === true ||
            (this.connection !== null && this.connection !== undefined) ||
            (typeof this.nextConnection === "number" &&
              this.nextConnection !== 0);
        } catch {
          alreadyStarted = true;
        }
        if (alreadyStarted) {
          recordFailure("mid_session_transport_binding");
        }
        ownerBound = true;
        ownerSessionRef = new WeakRef(this);
        const ownerBox = { observer: handle };
        let unsubSession;
        try {
          unsubSession = this.onEvent((event) => {
            ownerBox.observer?.onOwnerSessionEvent(event);
          });
        } catch {
          recordFailure("session_listener_attach_failed");
        }
        if (typeof unsubSession !== "function") {
          recordFailure("session_listener_attach_failed");
        }
        registerDetach(createDetachSessionListener(ownerBox, unsubSession));

        if (typeof this.requestConfirmationDecision === "function") {
          const origReq = this.requestConfirmationDecision;
          const hadOwnReq = Object.hasOwn(this, "requestConfirmationDecision");
          const ownReqDesc = hadOwnReq
            ? Object.getOwnPropertyDescriptor(
                this,
                "requestConfirmationDecision",
              )
            : undefined;
          const reqBox = { observer: handle };
          const ownerRef = ownerSessionRef;
          const observedReq = createOwnerRequestConfirmationWrapper(
            origReq,
            reqBox,
            ownerRef,
          );
          try {
            Object.defineProperty(this, "requestConfirmationDecision", {
              value: observedReq,
              writable: true,
              configurable: true,
              enumerable: false,
            });
            registerDetach(
              createRestoreObjectMethod(
                reqBox,
                ownerRef,
                "requestConfirmationDecision",
                observedReq,
                hadOwnReq,
                ownReqDesc,
              ),
            );
          } catch {
            recordFailure("session_listener_attach_failed");
          }
        }
      } else if (ownerSessionRef?.deref() !== this) {
        recordFailure("cross_session_transport_factory");
        return Reflect.apply(baseFactory, this, args);
      }
      const factoryCall = { hookCount: 0, connState: null };
      const previous = activeFactoryContext;
      activeFactoryContext = { observer: handle, factoryCall };
      try {
        const result = Reflect.apply(baseFactory, this, args);
        if (factoryCall.hookCount === 0) {
          recordFailure("unhooked_transport_attempt");
        } else if (factoryCall.hookCount > 1) {
          recordFailure("multiple_hooks_per_transport");
        } else if (
          factoryCall.connState &&
          result !== null &&
          (typeof result === "object" || typeof result === "function")
        ) {
          const connState = factoryCall.connState;
          connState.transportRef = new WeakRef(result);
          if (verifiedMainConnection !== null) {
            if (this.createTransport !== wrappedFactoryRef) {
              recordFailure("unverified_confirmation_session_binding");
            } else if (activeEvaluationCreation !== null) {
              if (activeEvaluationCreation.createdTransportRef !== null) {
                recordFailure("unverified_confirmation_session_binding");
              } else {
                activeEvaluationCreation.createdTransportRef = new WeakRef(
                  result,
                );
                connState.boundEvalRecord = activeEvaluationCreation;
              }
            } else {
              const rec = isObject(this.evaluation)
                ? evaluationRecords.get(this.evaluation)
                : undefined;
              if (
                rec &&
                rec.awaitingAsyncTransport === true &&
                rec.createdTransportRef === null
              ) {
                rec.awaitingAsyncTransport = false;
                rec.createdTransportRef = new WeakRef(result);
                connState.boundEvalRecord = rec;
              } else {
                recordFailure("unverified_confirmation_session_binding");
              }
            }
          }
          const restorers = [];
          const transportRef = new WeakRef(result);
          if (typeof result.addEventListener === "function") {
            const origAddEventListener = result.addEventListener;
            const hadOwn = Object.hasOwn(result, "addEventListener");
            const ownDescriptor = hadOwn
              ? Object.getOwnPropertyDescriptor(result, "addEventListener")
              : undefined;
            const transportBox = { observer: handle };
            const observedAddEventListener =
              createTransportAddEventListenerWrapper(
                origAddEventListener,
                transportBox,
                connState,
              );
            try {
              Object.defineProperty(result, "addEventListener", {
                value: observedAddEventListener,
                writable: true,
                configurable: true,
                enumerable: false,
              });
              const restore = createRestoreObjectMethod(
                transportBox,
                transportRef,
                "addEventListener",
                observedAddEventListener,
                hadOwn,
                ownDescriptor,
              );
              registerDetach(restore);
              restorers.push(restore);
            } catch {
              recordFailure("transport_listener_wrap_failed");
            }
          }
          if (typeof result.send === "function") {
            const origSend = result.send;
            const hadOwn = Object.hasOwn(result, "send");
            const ownDescriptor = hadOwn
              ? Object.getOwnPropertyDescriptor(result, "send")
              : undefined;
            const transportBox = { observer: handle };
            const observedSend = createTransportSendWrapper(
              origSend,
              transportBox,
              connState,
            );
            try {
              Object.defineProperty(result, "send", {
                value: observedSend,
                writable: true,
                configurable: true,
                enumerable: false,
              });
              const restore = createRestoreObjectMethod(
                transportBox,
                transportRef,
                "send",
                observedSend,
                hadOwn,
                ownDescriptor,
              );
              registerDetach(restore);
              restorers.push(restore);
            } catch {
              recordFailure("transport_listener_wrap_failed");
            }
          }
          if (typeof result.close === "function") {
            const origClose = result.close;
            const hadOwn = Object.hasOwn(result, "close");
            const ownDescriptor = hadOwn
              ? Object.getOwnPropertyDescriptor(result, "close")
              : undefined;
            const transportBox = { observer: handle };
            const observedClose = createTransportCloseWrapper(
              origClose,
              transportBox,
              connState,
            );
            try {
              Object.defineProperty(result, "close", {
                value: observedClose,
                writable: true,
                configurable: true,
                enumerable: false,
              });
              const restore = createRestoreObjectMethod(
                transportBox,
                transportRef,
                "close",
                observedClose,
                hadOwn,
                ownDescriptor,
              );
              registerDetach(restore);
              restorers.push(restore);
            } catch {
              recordFailure("transport_listener_wrap_failed");
            }
          }
          if (restorers.length > 0) {
            connState.cleanupTransport = createCleanupTransport(
              handle,
              restorers,
            );
          }
        }
        return result;
      } catch (error) {
        recordFailure("transport_creation_failed");
        throw error;
      } finally {
        activeFactoryContext = previous;
      }
    };
    wrappedFactoryRef = wrapped;
    return wrapped;
  }

  const wrappedTransportFactory =
    transportFactory !== undefined
      ? wrapTransportFactory(transportFactory)
      : undefined;

  if (signal?.aborted) {
    terminatedReason = "observer_aborted";
    disposed = true;
  } else {
    try {
      state = getOrInstallProjectionState(projection);
      state.activeObservers.add(handle);
      unsubscribe = transport.subscribeNativeProviderObservation(
        onEvent,
        onSession,
      );
      if (abortSignal) {
        abortSignal.addEventListener("abort", onAbort, { once: true });
        signalSubscribed = true;
      }
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (terminatedReason === null) terminatedReason = "observer_timed_out";
          dispose();
        }, timeoutMs);
        timer.unref?.();
      }
    } catch (error) {
      dispose();
      throw error;
    }
  }

  function assertLiveState() {
    if (terminatedReason === "observer_timed_out") {
      throw new NativeBookingObserverError("observer_timed_out");
    }
    if (terminatedReason === "observer_aborted") {
      throw new NativeBookingObserverError("observer_aborted");
    }
    if (disposed) {
      throw new NativeBookingObserverError("observer_disposed");
    }
  }

  async function awaitWhileLive(invoke, failureCode) {
    assertLiveState();
    let onTerminate;
    const terminated = new Promise((_, reject) => {
      onTerminate = reject;
      terminationWaiters.add(reject);
    });
    Promise.prototype.catch.call(terminated, () => {});
    try {
      const sanitizedSource = new Promise((resolve, reject) => {
        const fail = () => {
          try {
            assertLiveState();
            reject(new NativeBookingObserverError(failureCode));
          } catch (liveErr) {
            reject(liveErr);
          }
        };
        let raw;
        try {
          raw = invoke();
        } catch {
          fail();
          return;
        }
        const rawPromise = new Promise((res) => {
          res(raw);
        });
        Promise.prototype.then.call(
          rawPromise,
          (value) => {
            const box = Object.create(null);
            box.value = value;
            resolve(box);
          },
          () => fail(),
        );
      });
      // Prevent late unhandled rejections if abort/timeout settles first.
      Promise.prototype.catch.call(sanitizedSource, () => {});
      return await Promise.race([sanitizedSource, terminated]);
    } finally {
      terminationWaiters.delete(onTerminate);
    }
  }

  async function judge(inputs) {
    if (judging) {
      throw new NativeBookingObserverError("observer_judge_in_progress");
    }
    judging = true;
    timer?.ref?.();
    try {
      assertLiveState();
      let hasApiObserver;
      let apiObserverObj;
      let apiObserverReadonly;
      let hasObserveApi;
      let observeApiFn;
      let observeSlotFn;
      let observeReadbackFn;
      let voiceSessionId;
      let approved;
      let buildInstructions;
      let callerProvenanceRejected = false;
      let missingInputs = false;
      try {
        if (!isObject(inputs)) {
          missingInputs = true;
        } else if (
          Object.hasOwn(inputs, "wire") ||
          Object.hasOwn(inputs, "observation")
        ) {
          callerProvenanceRejected = true;
        } else {
          apiObserverObj = inputs.apiObserver;
          apiObserverReadonly =
            apiObserverObj && typeof apiObserverObj.readonly === "function"
              ? apiObserverObj.readonly
              : undefined;
          hasApiObserver = typeof apiObserverReadonly === "function";
          observeApiFn = inputs.observeApi;
          hasObserveApi = typeof observeApiFn === "function";
          observeSlotFn = inputs.observeSlot;
          observeReadbackFn = inputs.observeReadback;
          voiceSessionId = inputs.voiceSessionId;
          buildInstructions = inputs.buildInstructions;
          approved = materializePlain(inputs.approved);
        }
      } catch {
        throw new NativeBookingObserverError("invalid_judge_inputs");
      }
      if (missingInputs) {
        throw new NativeBookingObserverError("missing_judge_inputs");
      }
      if (callerProvenanceRejected) {
        throw new NativeBookingObserverError("caller_provenance_not_allowed");
      }
      if (!hasApiObserver && !hasObserveApi) {
        throw new NativeBookingObserverError(
          "missing_independent_api_observer",
        );
      }
      if (typeof observeSlotFn !== "function") {
        throw new NativeBookingObserverError("missing_independent_db_observer");
      }
      if (typeof observeReadbackFn !== "function") {
        throw new NativeBookingObserverError(
          "missing_independent_readback_observer",
        );
      }

      const readbackBox = await awaitWhileLive(
        () =>
          observeReadbackFn({
            voiceSessionId,
          }),
        "readback_observer_failed",
      );
      assertLiveState();
      let readback;
      try {
        readback = materializePlain(readbackBox.value);
      } catch {
        throw new NativeBookingObserverError("readback_observer_failed");
      }
      if (!hasValidReadback(readback)) {
        throw new NativeBookingObserverError(
          "missing_independent_readback_observer",
        );
      }

      const apiObservedBox = await awaitWhileLive(
        () =>
          hasApiObserver
            ? apiObserverReadonly.call(apiObserverObj)
            : observeApiFn({ voiceSessionId }),
        "api_observer_failed",
      );
      assertLiveState();
      let apiObserved;
      try {
        apiObserved = materializePlain(apiObservedBox.value);
      } catch {
        throw new NativeBookingObserverError("api_observer_failed");
      }
      const { api, exchanges } = normalizeApiObservation(apiObserved);

      const slotBox = await awaitWhileLive(
        () =>
          observeSlotFn({
            voiceSessionId,
            armed: structuredClone(readback.armed),
          }),
        "db_observer_failed",
      );
      assertLiveState();
      let slot;
      try {
        slot = materializePlain(slotBox.value);
      } catch {
        throw new NativeBookingObserverError("db_observer_failed");
      }
      if (!isObject(slot)) {
        throw new NativeBookingObserverError("missing_independent_db_observer");
      }

      flushAllPendingDeliveries();
      if (pendingAttempts.size > 0) {
        recordFailure("pending_connection_attempt");
      } else if (totalAttempts !== ownedConnections.size) {
        recordFailure("unopened_connection_attempt");
      }

      if (approved?.provider !== "gemini_live") {
        throw new NativeBookingObserverError("openai_transcription_unproven");
      }
      if (!isNonEmptyString(voiceSessionId)) {
        throw new NativeBookingObserverError("invalid_voice_session_id");
      }

      const observation = {
        events: [...events],
        sessions: [...sessions],
        failures: [...failures],
      };
      const wire = [...wireByConnection.entries()].map(
        ([connection_sha256, rec]) => ({
          connection_sha256,
          sent: rec.sent,
          received: rec.received,
        }),
      );

      let judged;
      try {
        judged = judgeNativeBooking({
          observation,
          approved,
          buildInstructions,
          judgePromptSha256: readback.judgePromptSha256,
          wire,
          exchanges,
          api,
          voiceSessionId,
          armed: readback.armed,
          slot,
          judgment: readback.judgment,
        });
      } catch (error) {
        throw new NativeBookingObserverError(classifyJudgeErrorCode(error));
      }

      const mainConn = judged.connections.find((c) => c.role === "main")?.sha256;
      const judgeConn = judged.connections.find(
        (c) => c.role === "judge",
      )?.sha256;
      const owner = ownerSessionRef?.deref();
      const ownerFactoryOk =
        !owner ||
        (wrappedFactoryRef !== null &&
          owner.createTransport === wrappedFactoryRef);
      const ownerTransportOk =
        !owner?.connection ||
        (verifiedMainTransportRef !== null &&
          owner.connection.transport === verifiedMainTransportRef.deref());
      if (
        verifiedMainConnection === null ||
        verifiedJudgeConnection === null ||
        verifiedMainConnection === verifiedJudgeConnection ||
        !ownerFactoryOk ||
        !ownerTransportOk ||
        mainConn !== verifiedMainConnection ||
        judgeConn !== verifiedJudgeConnection ||
        verifiedConfirmationRequestIdSha256 === null ||
        !isNonEmptyString(readback.armed?.requestId) ||
        hash(readback.armed.requestId) !== verifiedConfirmationRequestIdSha256
      ) {
        throw new NativeBookingObserverError("incomplete_observation");
      }

      if (
        !SHA1_HEX_RE.test(approved.candidateSha) ||
        !SHA1_HEX_RE.test(api?.sha?.last_observed_api_sha)
      ) {
        throw new NativeBookingObserverError("unverified_api_origin");
      }
      const voiceSessionSha256 = hash(voiceSessionId);
      if (
        !SHA256_HEX_RE.test(voiceSessionSha256) ||
        !SHA256_HEX_RE.test(readback.judgePromptSha256) ||
        !judged.connections.every((c) => SHA256_HEX_RE.test(c.sha256)) ||
        !judged.calls.every(
          (c) =>
            SHA256_HEX_RE.test(c.call) &&
            SHA256_HEX_RE.test(c.connection) &&
            SHA256_HEX_RE.test(c.output),
        )
      ) {
        throw new NativeBookingObserverError("invalid_summary_digest");
      }

      return Object.freeze({
        version: 1,
        kind: "native_booking_observer_summary",
        provider: approved.provider,
        liveAuthorized: judged.liveAuthorized,
        livePasses: 0,
        selection: judged.selection,
        openaiProven: false,
        limitations: OBSERVER_LIMITATIONS,
        candidateSha: approved.candidateSha,
        voiceSessionSha256,
        judgePromptSha256: readback.judgePromptSha256,
        connections: Object.freeze(
          judged.connections.map((c) =>
            Object.freeze({ role: c.role, sha256: c.sha256 }),
          ),
        ),
        calls: Object.freeze(
          judged.calls.map((c) =>
            Object.freeze({
              role: c.role,
              call: c.call,
              connection: c.connection,
              output: c.output,
              outcome: c.outcome,
            }),
          ),
        ),
        counts: Object.freeze({
          connections: judged.connections.length,
          events: observation.events.length,
          sessions: observation.sessions.length,
          sentFrames: wire.reduce((n, w) => n + w.sent.length, 0),
          receivedFrames: wire.reduce((n, w) => n + w.received.length, 0),
        }),
      });
    } finally {
      judging = false;
      dispose();
    }
  }

  function stats() {
    let sentFrames = 0;
    let receivedFrames = 0;
    for (const rec of wireByConnection.values()) {
      sentFrames += rec.sent.length;
      receivedFrames += rec.received.length;
    }
    return Object.freeze({
      active: isActive(),
      disposed,
      terminatedReason,
      scope,
      attempts: totalAttempts,
      pendingAttempts: pendingAttempts.size,
      connections: ownedConnections.size,
      events: events.length,
      sessions: sessions.length,
      failures: failures.length,
      failureCodes: Object.freeze([...new Set(failures)]),
      sentFrames,
      receivedFrames,
      retainedBytes,
    });
  }

  return Object.freeze({
    scope,
    limits,
    ...(wrappedTransportFactory !== undefined
      ? { transportFactory: wrappedTransportFactory }
      : {}),
    wrapTransportFactory,
    judge,
    stats,
    dispose,
    close: dispose,
  });
}

/**
 * Run an async operation with a managed observer and unconditionally dispose
 * listeners and in-memory buffers on completion or failure.
 */
export async function withNativeBookingObserver(options, run) {
  if (typeof run !== "function") {
    throw new NativeBookingObserverError("missing_observer_callback");
  }
  const observer = createNativeBookingObserver(options);
  try {
    return await run(observer);
  } finally {
    observer.dispose();
  }
}
