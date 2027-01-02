import { createHash } from "node:crypto";

export function hashOpaqueValue(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("invalid_opaque_value");
  }
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export const FORBIDDEN_REPORT_KEYS = new Set([
  "authorization",
  "api_key",
  "access_token",
  "id_token",
  "refresh_token",
  "password",
  "secret",
  "secret_value",
  "private_key",
  "raw_audio",
  "audio_base64",
  "transcript",
  "raw_transcript",
  "input_transcript",
  "output_transcript",
  "readback_text",
  "caller_utterance_text",
  "raw_payload",
  "raw_response",
  "raw_exception",
  "stack",
  "phone_number",
  "caller_phone",
  "ani",
  "email",
]);

const DENIED_VALUE_PATTERNS = Object.freeze([
  {
    code: "denied_pattern:bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/i,
  },
  {
    code: "denied_pattern:openai_key",
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/,
  },
  {
    code: "denied_pattern:gcp_oauth_token",
    pattern: /\bya29\.[A-Za-z0-9._-]{16,}\b/,
  },
  {
    code: "denied_pattern:google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/,
  },
  {
    code: "denied_pattern:jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    code: "denied_pattern:private_key_pem",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    code: "denied_pattern:email_address",
    pattern: /\b[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  },
  {
    code: "denied_pattern:tw_mobile_phone",
    pattern:
      /(?:\+?886[- ]?9\d{2}[- ]?\d{3}[- ]?\d{3}|\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b)/,
  },
  {
    code: "denied_pattern:tw_landline_phone",
    pattern: /\b0[2-8]-\d{3,4}-\d{4}\b/,
  },
  {
    code: "denied_pattern:stack_trace",
    pattern: /\n\s*at\s+(?:async\s+)?[^\s()]+\s*\([^)]+:\d+:\d+\)/,
  },
]);

function extractSecretFragments(knownSecrets) {
  const fragments = [];
  if (!Array.isArray(knownSecrets)) return fragments;
  for (const raw of knownSecrets) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    fragments.push(trimmed);
    if (trimmed.length >= 16) {
      fragments.push(trimmed.slice(0, 12));
      fragments.push(trimmed.slice(-12));
    }
  }
  return fragments;
}

export function scanTextForLeaks(text, knownSecrets = []) {
  if (typeof text !== "string") {
    return { ok: false, violations: ["denied_pattern:non_string_input"] };
  }
  const violations = new Set();
  for (const rule of DENIED_VALUE_PATTERNS) {
    if (rule.pattern.test(text)) {
      violations.add(rule.code);
    }
  }
  for (const fragment of extractSecretFragments(knownSecrets)) {
    if (fragment.length >= 12 && text.includes(fragment)) {
      violations.add("denied_pattern:known_secret_fragment");
    } else if (fragment.length > 0 && text === fragment) {
      violations.add("denied_pattern:known_secret_exact");
    }
  }
  return { ok: violations.size === 0, violations: [...violations] };
}

export function scanReportForLeaks(value, knownSecrets = []) {
  const violations = new Set();

  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      const res = scanTextForLeaks(node, knownSecrets);
      for (const code of res.violations) violations.add(code);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object") {
      for (const [key, val] of Object.entries(node)) {
        if (FORBIDDEN_REPORT_KEYS.has(key.toLowerCase())) {
          violations.add(`denied_key:${key.toLowerCase()}`);
        }
        walk(val);
      }
    }
  }

  walk(value);
  return { ok: violations.size === 0, violations: [...violations] };
}

export function assertSafeComparisonReport(report, knownSecrets = []) {
  const scan = scanReportForLeaks(report, knownSecrets);
  if (!scan.ok) {
    throw new Error(
      `comparison_privacy_gate_failed:${scan.violations.join(",")}`,
    );
  }
  return report;
}

function normalizePathPattern(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "unknown";
  return rawPath
    .split("?")[0]
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<uuid>",
    )
    .replace(/\+?886[- ]?9\d{2}[- ]?\d{3}[- ]?\d{3}/g, "<phone>")
    .replace(/\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b/g, "<phone>");
}

function maybeHash(value) {
  return typeof value === "string" && value.length > 0
    ? hashOpaqueValue(value)
    : null;
}

// The tool contract uses identifiers for these fields. Never project free
// text, including an upstream error message masquerading as a code.
function toolIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(value)
    ? value
    : null;
}

/**
 * Projects a raw internal API observer event into an allowlisted, PII-free
 * record safe to include in comparison reports.
 */
export function sanitizeApiEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent !== "object") {
    return null;
  }
  return {
    ts: typeof rawEvent.ts === "string" ? rawEvent.ts : null,
    scenario_id:
      typeof rawEvent.scenario_id === "string"
        ? rawEvent.scenario_id
        : typeof rawEvent.scenario === "string"
          ? rawEvent.scenario
          : null,
    kind: typeof rawEvent.kind === "string" ? rawEvent.kind : "unknown",
    method: typeof rawEvent.method === "string" ? rawEvent.method : null,
    path_pattern: normalizePathPattern(rawEvent.path),
    status: typeof rawEvent.status === "number" ? rawEvent.status : null,
    tool_name: toolIdentifier(rawEvent.tool_name ?? rawEvent.toolName),
    outcome: toolIdentifier(rawEvent.outcome),
    error_code: toolIdentifier(rawEvent.error_code ?? rawEvent.errorCode),
    armed: typeof rawEvent.armed === "boolean" ? rawEvent.armed : false,
    resolution_state:
      typeof rawEvent.resolution_state === "string"
        ? rawEvent.resolution_state
        : typeof rawEvent.resolutionState === "string"
          ? rawEvent.resolutionState
          : null,
    candidate_count:
      typeof rawEvent.candidate_count === "number"
        ? rawEvent.candidate_count
        : typeof rawEvent.candidateCount === "number"
          ? rawEvent.candidateCount
          : null,
    session_id_sha256: maybeHash(rawEvent.session_id ?? rawEvent.sessionId),
    order_id_sha256: maybeHash(rawEvent.order_id ?? rawEvent.orderId),
    proposal_ref_sha256: maybeHash(
      rawEvent.proposal_ref ?? rawEvent.proposalRef,
    ),
  };
}
