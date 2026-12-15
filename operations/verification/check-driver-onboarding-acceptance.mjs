#!/usr/bin/env node

/**
 * Driver Onboarding Dual-Channel Acceptance - Offline Correlation Gate
 * (DRV-ONB-012-DEV, development-only companion to DRV-ONB-012).
 *
 * Read-only, offline validator for an already-submitted, de-identified
 * evidence bundle that correlates the dual-channel (Email + SMS) driver
 * onboarding UAT contract (docs/04-uat/driver-onboarding-dual-channel-acceptance.md)
 * with the signed-app activation flow in
 * apps/api/src/modules/auth/driver-device-session.service.ts and
 * apps/api/src/modules/driver-onboarding/driver-onboarding-delivery.service.ts.
 *
 * This script never performs the real acceptance itself: it does not send
 * notifications, contact mail/SMS providers, start any service, or touch
 * docs/04-uat/driver-onboarding-dual-channel-acceptance.md. It only
 * aggregates/validates a bundle that operations already produced, and
 * reports, per case, whether it is verified, incomplete, excluded (does not
 * count toward completeness even though present) or internally
 * contradictory. Findings here do not substitute for, and are never written
 * back into, DRV-ONB-012's own acceptance record.
 *
 * The evidence bundle must be de-identified: it carries only opaque
 * identifiers, masking status and booleans - never a raw phone number,
 * email address, six-digit registration code, activation token/link, or
 * session credential. Both the raw file text and the parsed JSON tree are
 * scanned for such content and the whole bundle is rejected (without
 * echoing the match) if any is found.
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export const MAX_EVIDENCE_BYTES = 2 * 1024 * 1024;

export const SHA_PATTERN = /^[0-9a-f]{40}$/i;
export const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
export const HTTPS_URL_PATTERN = /^https:\/\/[^\s"'<>]+$/;
// Accepts a GitHub Actions run URL, optionally pointing at a specific job or
// attempt within that run - deploy-dev.yml's deploy and
// operational-candidate-acceptance jobs legitimately live under the same
// run, so the shared-dev-deploy and operational-acceptance references are
// never required to be byte-identical, only each independently shaped like
// a real run.
export const GITHUB_ACTIONS_RUN_URL_PATTERN =
  /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/actions\/runs\/[0-9]+(?:\/(?:job\/[0-9]+|attempts\/[0-9]+))?$/;

export const PLATFORMS = ["android", "ios"];
export const CHANNEL_NAMES = ["sms", "email"];
export const PROVIDER_STATUSES = [
  "queued",
  "sending",
  "accepted",
  "delivered",
  "failed",
  "uncertain",
  "skipped",
  "expired",
];
// Only these two count as "the provider claims it handed the message off",
// which docs/04-uat/driver-onboarding-dual-channel-acceptance.md's "供應商
// 受理...不得認列完整" rule distinguishes from an attested actual receipt.
const VENDOR_HANDOFF_STATUSES = new Set(["accepted", "delivered"]);

export const SCENARIOS = [
  "android_sms_cold_start",
  "ios_email_cold_start",
  "ios_email_background_return",
  "replay_rejection",
  "existing_session_not_replaced",
];
const REQUIRED_SCENARIOS = new Set(SCENARIOS);
const CHANNEL_FOR_SCENARIO = {
  android_sms_cold_start: "sms",
  ios_email_cold_start: "email",
  ios_email_background_return: "email",
};
const PLATFORM_FOR_SCENARIO = {
  android_sms_cold_start: "android",
  ios_email_cold_start: "ios",
  ios_email_background_return: "ios",
};

// Patterns that, by themselves, indicate the raw original (not a masked or
// opaque reference) leaked into the bundle. Checked as substrings anywhere
// in the raw file text and again on every parsed string value, so a
// malformed-JSON bundle cannot bypass the scan by breaking JSON.parse.
const SENSITIVE_SUBSTRING_PATTERNS = [
  { code: "PHONE_NUMBER", re: /(?:\+?886-?|0)9\d{8}/ },
  {
    code: "EMAIL_ADDRESS",
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  },
  {
    // apps/api/src/modules/driver-onboarding/driver-onboarding-transport.ts
    // puts the activation token in a URL *fragment* (`#token=...`), not a
    // query string, specifically so ordinary mail/link scanners that only
    // follow `?`/`&` don't see it. The scanner has to recognize that same
    // shape, or a real activation link leaks straight through as "just an
    // opaque https URL".
    code: "ACTIVATION_LINK",
    re: /driver[-_]?(?:activate|device)[^\s"']{0,160}[?&#][^\s"']+/i,
  },
];
// Whole-value / boundary patterns: a field containing a six-digit
// registration code or a 43-character base64url activation token (the
// exact shapes issued by DriverDeviceSessionService) is rejected even
// though neither looks like an email/phone/link. The six-digit pattern uses
// alnum boundaries rather than a whole-string anchor, so a disguised code
// such as "code-000000" is still caught; it cannot match inside a longer
// unbroken alphanumeric run such as a 40-character SHA or an opaque id,
// since those have no non-alnum boundary for the lookaround to land on.
const SIX_DIGIT_CODE_PATTERN = /(?<![A-Za-z0-9])\d{6}(?![A-Za-z0-9])/;
const ACTIVATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function scanRawText(text) {
  const found = new Set();
  for (const { code, re } of SENSITIVE_SUBSTRING_PATTERNS) {
    if (re.test(text)) found.add(code);
  }
  return [...found];
}

function walkStrings(value, visit) {
  if (typeof value === "string") {
    visit(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkStrings(item, visit);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value)) {
      visit(key);
      walkStrings(val, visit);
    }
  }
}

function scanParsedTree(root) {
  const found = new Set();
  walkStrings(root, (str) => {
    for (const { code, re } of SENSITIVE_SUBSTRING_PATTERNS) {
      if (re.test(str)) found.add(code);
    }
    if (SIX_DIGIT_CODE_PATTERN.test(str)) found.add("SIX_DIGIT_CODE");
    if (ACTIVATION_TOKEN_PATTERN.test(str)) found.add("ACTIVATION_TOKEN");
  });
  return [...found];
}

// Opens with O_NONBLOCK so a FIFO/device path fails immediately instead of
// hanging this offline gate, and re-stats after reading to catch a bundle
// that changed size mid-read.
function readBundleFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (err) {
    return {
      text: null,
      error: `EVIDENCE_NOT_FOUND:${err.code ?? err.message}`,
    };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile())
      return { text: null, error: "EVIDENCE_NOT_A_REGULAR_FILE" };
    if (stat.size <= 0) return { text: null, error: "EVIDENCE_EMPTY" };
    if (stat.size > MAX_EVIDENCE_BYTES)
      return { text: null, error: "EVIDENCE_TOO_LARGE" };
    const bytes = Buffer.alloc(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, null);
      if (!count) break;
      read += count;
    }
    if (read !== stat.size)
      return { text: null, error: "EVIDENCE_CHANGED_WHILE_READING" };
    return { text: bytes.toString("utf8"), error: null };
  } finally {
    fs.closeSync(fd);
  }
}

export function exactFields(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function isFullSha(value) {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

export function isOpaqueId(value) {
  return typeof value === "string" && OPAQUE_ID_PATTERN.test(value);
}

export function isHttpsUrl(value) {
  return (
    typeof value === "string" &&
    HTTPS_URL_PATTERN.test(value) &&
    !value.includes("@") // reject userinfo-style embedded credentials
  );
}

// A run reference must resolve to an actual GitHub Actions run, not merely
// any https URL - "https://example.invalid/" satisfies isHttpsUrl() but
// cannot be offline-correlated against a real run at all.
export function isGithubActionsRunUrl(value) {
  return isHttpsUrl(value) && GITHUB_ACTIONS_RUN_URL_PATTERN.test(value);
}

function isBooleanOrNull(value) {
  return value === null || typeof value === "boolean";
}

// repoRoot is overridable (beyond this script's own location) purely so
// tests can force git resolution to fail deterministically, without
// touching this repository's own .git.
export function resolveExpectedSha(explicitSha, repoRoot = REPO_ROOT) {
  if (explicitSha) return explicitSha;
  try {
    return execSync("git rev-parse HEAD", {
      cwd: repoRoot,
      encoding: "utf-8",
      // Never let git's own "fatal: not a git repository" noise leak onto
      // this gate's stderr; a resolution failure is reported via the
      // EXPECTED_SHA_UNRESOLVABLE failure code instead.
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Validates the top-level provenance block: the shared dev deployment run,
 * the operational acceptance run, and each platform's signing artifact must
 * all trace back to the same full candidate source SHA - never a separate,
 * un-cross-checked SHA per field.
 */
export function validateProvenance(bundle) {
  const failures = [];
  if (!isFullSha(bundle?.candidate_sha)) {
    failures.push("CANDIDATE_SHA_INVALID");
    return failures;
  }
  const candidateSha = bundle.candidate_sha;

  const checkRun = (label, run) => {
    if (!exactFields(run, ["run_url", "sha"])) {
      failures.push(`${label}_SHAPE_INVALID`);
      return;
    }
    if (!isGithubActionsRunUrl(run.run_url))
      failures.push(`${label}_RUN_URL_INVALID`);
    if (!isFullSha(run.sha)) failures.push(`${label}_SHA_INVALID`);
    else if (run.sha.toLowerCase() !== candidateSha.toLowerCase()) {
      failures.push(`${label}_SHA_MISMATCH`);
    }
  };
  checkRun("SHARED_DEV_DEPLOY", bundle.shared_dev_deploy);
  checkRun("OPERATIONAL_ACCEPTANCE", bundle.operational_acceptance);

  const signing = bundle.signing_artifacts;
  if (!exactFields(signing, PLATFORMS)) {
    failures.push("SIGNING_ARTIFACTS_SHAPE_INVALID");
    return failures;
  }
  for (const platform of PLATFORMS) {
    const artifact = signing[platform];
    if (!exactFields(artifact, ["build_ref", "source_sha"])) {
      failures.push(`SIGNING_ARTIFACT_SHAPE_INVALID:${platform}`);
      continue;
    }
    if (!isOpaqueId(artifact.build_ref)) {
      failures.push(`SIGNING_ARTIFACT_BUILD_REF_INVALID:${platform}`);
    }
    if (!isFullSha(artifact.source_sha)) {
      failures.push(`SIGNING_ARTIFACT_SOURCE_SHA_INVALID:${platform}`);
    } else if (
      artifact.source_sha.toLowerCase() !== candidateSha.toLowerCase()
    ) {
      failures.push(`SIGNING_ARTIFACT_SOURCE_SHA_MISMATCH:${platform}`);
    }
  }
  return failures;
}

const CASE_FIELDS = [
  "case_id",
  "invitation_ref",
  "scenario",
  "test_type",
  "platform",
  "app_version_sha",
  "cold_start",
  "background_return",
  "signing_relation_verified",
  "channel_used",
  "channels",
  "binding_outcome",
  "wrong_invitation_attempted",
  "duplicate_receipt_observed",
];
const CHANNEL_FIELDS = [
  "attempted",
  "masked_status",
  "provider_status",
  "actual_receipt",
];
const BINDING_FIELDS = [
  "bound",
  "one_time_enforced",
  "replay_rejected",
  "existing_session_preserved",
];

function validateChannelShape(channel) {
  if (!exactFields(channel, CHANNEL_FIELDS)) return false;
  return (
    typeof channel.attempted === "boolean" &&
    (channel.masked_status === "masked" ||
      channel.masked_status === "not_applicable") &&
    (channel.provider_status === null ||
      PROVIDER_STATUSES.includes(channel.provider_status)) &&
    isBooleanOrNull(channel.actual_receipt)
  );
}

function validateCaseShape(entry) {
  if (!exactFields(entry, CASE_FIELDS)) return false;
  if (!isOpaqueId(entry.case_id) || !isOpaqueId(entry.invitation_ref))
    return false;
  if (!SCENARIOS.includes(entry.scenario)) return false;
  if (entry.test_type !== "real" && entry.test_type !== "drill") return false;
  if (entry.platform !== null && !PLATFORMS.includes(entry.platform))
    return false;
  if (entry.app_version_sha !== null && !isFullSha(entry.app_version_sha))
    return false;
  if (
    !isBooleanOrNull(entry.cold_start) ||
    !isBooleanOrNull(entry.background_return)
  )
    return false;
  if (typeof entry.signing_relation_verified !== "boolean") return false;
  if (
    entry.channel_used !== null &&
    entry.channel_used !== "sms" &&
    entry.channel_used !== "email" &&
    entry.channel_used !== "manual_code"
  ) {
    return false;
  }
  if (!exactFields(entry.channels, CHANNEL_NAMES)) return false;
  if (
    !CHANNEL_NAMES.every((name) => validateChannelShape(entry.channels[name]))
  )
    return false;
  if (!exactFields(entry.binding_outcome, BINDING_FIELDS)) return false;
  const binding = entry.binding_outcome;
  if (
    typeof binding.bound !== "boolean" ||
    typeof binding.one_time_enforced !== "boolean" ||
    !isBooleanOrNull(binding.replay_rejected) ||
    !isBooleanOrNull(binding.existing_session_preserved)
  ) {
    return false;
  }
  if (typeof entry.wrong_invitation_attempted !== "boolean") return false;
  if (typeof entry.duplicate_receipt_observed !== "boolean") return false;
  return true;
}

// Statuses that never, by themselves, back an attested actual_receipt=true:
// everything except the two vendor-handoff statuses. A channel claiming
// actual_receipt=true while its provider_status is e.g. "skipped" or
// "failed" is an internal contradiction, not just a case of the provider
// not having handed the message off yet.
const NON_DELIVERY_PROVIDER_STATUSES = new Set(
  PROVIDER_STATUSES.filter((status) => !VENDOR_HANDOFF_STATUSES.has(status)),
);

/**
 * Validates a single channel's own evidence (masking consistency and
 * actual-receipt exclusions/contradictions). Applied to *both* sms and
 * email on every case - not only whichever channel a scenario's binding
 * happened over - because the dual-channel UAT contract dispatches both
 * notifications for the same controlled invitation and operations must
 * independently prove both sides, not just the one that ended up bound.
 */
function evaluateChannelReceipt(name, channel, exclusions, contradictions) {
  const expectedMaskedStatus = channel.attempted ? "masked" : "not_applicable";
  if (channel.masked_status !== expectedMaskedStatus) {
    contradictions.push(`MASKED_STATUS_INVALID:${name}`);
  }

  if (channel.actual_receipt === null) {
    // A provider "accepted"/"delivered" status is never, by itself, an
    // attested actual receipt - the evidence bundle must say so explicitly
    // via actual_receipt, independent of the provider status.
    exclusions.push(
      VENDOR_HANDOFF_STATUSES.has(channel.provider_status)
        ? `VENDOR_ACCEPTED_ONLY:${name}`
        : `UNTESTED:${name}`,
    );
  } else if (channel.actual_receipt === false) {
    exclusions.push(`NOT_RECEIVED:${name}`);
  } else if (NON_DELIVERY_PROVIDER_STATUSES.has(channel.provider_status)) {
    contradictions.push(
      `RECEIPT_WITH_${channel.provider_status.toUpperCase()}_PROVIDER:${name}`,
    );
  }

  if (!channel.attempted && channel.actual_receipt === true) {
    contradictions.push(`RECEIPT_WITHOUT_ATTEMPT:${name}`);
  }
}

// replay_rejection and existing_session_not_replaced both describe an
// action taken against one specific channel's link/code on a real device;
// neither can be counted as demonstrated from result booleans alone without
// recording which channel was used and that it was actually attempted.
function requireAttemptedChannelUsed(entry, missing, prefix) {
  if (entry.channel_used !== "sms" && entry.channel_used !== "email") {
    missing.push(`${prefix}_CHANNEL_USED_MISSING`);
    return;
  }
  if (!entry.channels[entry.channel_used].attempted) {
    missing.push(`${prefix}_NOT_ATTEMPTED`);
  }
}

/**
 * Evaluates one case's own fields (not yet cross-referenced against sibling
 * cases). Returns the exclusion reasons (why it cannot count toward
 * scenario completeness even though it is present) and contradictions
 * (internally inconsistent claims) independently, since a case can be both
 * excluded for one reason and contradictory for another.
 */
function evaluateCaseOwnFields(entry, candidateSha) {
  const exclusions = [];
  const contradictions = [];
  const missing = [];

  if (entry.test_type === "drill") exclusions.push("DRILL_NUMBER_EXCLUDED");
  if (entry.platform === null) exclusions.push("MISSING_PLATFORM");
  if (entry.wrong_invitation_attempted) exclusions.push("WRONG_INVITATION");
  if (entry.duplicate_receipt_observed) exclusions.push("DUPLICATE_RECEIPT");
  if (
    entry.app_version_sha === null ||
    entry.app_version_sha.toLowerCase() !== candidateSha.toLowerCase()
  ) {
    exclusions.push("CROSS_VERSION");
  }
  if (!entry.signing_relation_verified)
    exclusions.push("SIGNING_RELATION_UNVERIFIED");

  const relevantChannel = CHANNEL_FOR_SCENARIO[entry.scenario];
  for (const name of CHANNEL_NAMES) {
    evaluateChannelReceipt(
      name,
      entry.channels[name],
      exclusions,
      contradictions,
    );
  }

  if (entry.cold_start === true && entry.background_return === true) {
    // A single launch cannot simultaneously be "app wasn't running" and
    // "app resumed from the background" - these describe mutually
    // exclusive device states for the same activation attempt.
    contradictions.push("COLD_START_AND_BACKGROUND_RETURN_BOTH_TRUE");
  }

  if (entry.binding_outcome.bound && !entry.signing_relation_verified) {
    contradictions.push("BOUND_WITHOUT_SIGNING_RELATION");
  }
  if (
    entry.binding_outcome.replay_rejected === true &&
    entry.binding_outcome.bound === true
  ) {
    // A single activation attempt cannot be both the rejected replay and a
    // successful bind; the original successful bind is a separate sibling
    // case, cross-checked below via invitation_ref.
    contradictions.push("REPLAY_REJECTED_BUT_ALSO_BOUND");
  }
  if (entry.wrong_invitation_attempted && entry.binding_outcome.bound) {
    contradictions.push("WRONG_INVITATION_BOUND");
  }
  if (
    entry.binding_outcome.existing_session_preserved === true &&
    entry.binding_outcome.bound
  ) {
    contradictions.push("EXISTING_SESSION_REPLACED");
  }
  if (entry.binding_outcome.bound && !entry.binding_outcome.one_time_enforced) {
    // A completed bind that does not itself confirm one-time enforcement
    // does not demonstrate the UAT contract's core "一次性" guarantee, even
    // though the bind happened.
    missing.push("ONE_TIME_ENFORCEMENT_NOT_CONFIRMED");
  }

  // Scenario-specific required fields, only meaningful once the case is not
  // already excluded/contradictory for an unrelated reason.
  switch (entry.scenario) {
    case "android_sms_cold_start":
    case "ios_email_cold_start": {
      if (entry.platform !== PLATFORM_FOR_SCENARIO[entry.scenario])
        missing.push("WRONG_PLATFORM_FOR_SCENARIO");
      if (entry.cold_start !== true) missing.push("COLD_START_NOT_CONFIRMED");
      if (entry.channel_used !== relevantChannel)
        missing.push("CHANNEL_USED_MISMATCH");
      if (!entry.binding_outcome.bound) missing.push("BINDING_NOT_CONFIRMED");
      break;
    }
    case "ios_email_background_return": {
      if (entry.platform !== "ios") missing.push("WRONG_PLATFORM_FOR_SCENARIO");
      if (entry.background_return !== true)
        missing.push("BACKGROUND_RETURN_NOT_CONFIRMED");
      if (entry.channel_used !== relevantChannel)
        missing.push("CHANNEL_USED_MISMATCH");
      if (!entry.binding_outcome.bound) missing.push("BINDING_NOT_CONFIRMED");
      break;
    }
    case "replay_rejection": {
      // This case describes the rejected replay attempt itself, which must
      // NOT have bound (checked as a contradiction above if it did). The
      // separate, successful original bind is cross-checked against a
      // sibling case below, not against this case's own `bound` field.
      if (entry.binding_outcome.replay_rejected !== true)
        missing.push("REPLAY_REJECTION_NOT_CONFIRMED");
      requireAttemptedChannelUsed(entry, missing, "REPLAY");
      break;
    }
    case "existing_session_not_replaced": {
      // A `bound === true` claim here is already flagged as the
      // EXISTING_SESSION_REPLACED contradiction above.
      if (entry.binding_outcome.existing_session_preserved !== true) {
        missing.push("EXISTING_SESSION_PRESERVATION_NOT_CONFIRMED");
      }
      requireAttemptedChannelUsed(entry, missing, "EXISTING_SESSION");
      break;
    }
    default:
      break;
  }

  return { exclusions, contradictions, missing };
}

function deriveStatus({ exclusions, contradictions, missing }) {
  if (contradictions.length > 0) return "contradictory";
  if (exclusions.length > 0) return "excluded";
  if (missing.length > 0) return "incomplete";
  return "verified";
}

/**
 * Evaluates every case: own-fields pass first, then two cross-case passes,
 * in an order that matters. Duplicate first-use bind consumption for the
 * same invitation (across *any* channel, not just the same one - a single
 * invitation can only ever be bound once, however it was clicked) is
 * detected before the replay-rejection cross-check runs, so that a replay
 * case can never be pointed at an "original" bind that is itself already
 * contradictory because of that very duplication. Running them in the
 * other order let a replay stay marked "verified" against a sibling binding
 * that pass 2 was about to invalidate.
 */
export function evaluateCases(cases, candidateSha) {
  const seenCaseIds = new Set();
  const evaluated = [];
  const failures = [];

  cases.forEach((entry, index) => {
    if (!validateCaseShape(entry)) {
      failures.push(`CASE_SHAPE_INVALID:${index}`);
      evaluated.push({
        case_id: null,
        scenario: null,
        status: "invalid",
        exclusions: [],
        contradictions: [],
        missing: [],
      });
      return;
    }
    if (seenCaseIds.has(entry.case_id)) {
      failures.push(`DUPLICATE_CASE_ID:${entry.case_id}`);
    }
    seenCaseIds.add(entry.case_id);

    const own = evaluateCaseOwnFields(entry, candidateSha);
    evaluated.push({
      case_id: entry.case_id,
      invitation_ref: entry.invitation_ref,
      scenario: entry.scenario,
      channel_used: entry.channel_used,
      bound: entry.binding_outcome.bound,
      exclusions: own.exclusions,
      contradictions: own.contradictions,
      missing: own.missing,
    });
  });

  // Cross-case pass 1: the same invitation cannot be the first-use bind
  // consumption for more than one non-replay case, regardless of which
  // channel each case used - driver-device-session.service.ts consumes a
  // one-time bind per *invitation*, not per invitation+channel, so the same
  // invitation being bound once via sms and once via email is just as much
  // a double consumption as binding it twice via the same channel.
  const consumptionKeys = new Map();
  for (const item of evaluated) {
    if (item.scenario === "replay_rejection" || !item.bound) continue;
    const key = item.invitation_ref;
    if (!consumptionKeys.has(key)) consumptionKeys.set(key, []);
    consumptionKeys.get(key).push(item);
  }
  for (const group of consumptionKeys.values()) {
    if (group.length <= 1) continue;
    for (const item of group)
      item.contradictions.push("DUPLICATE_BINDING_CONSUMPTION");
  }

  // Cross-case pass 2 (must run after pass 1): replay_rejection must
  // reference a sibling case (same invitation_ref, different case_id) that
  // itself verified a completed bind - checked after duplicate-consumption
  // contradictions are already attached, so a sibling that pass 1 just
  // invalidated can never still read back as "verified" here.
  for (const item of evaluated) {
    if (item.scenario !== "replay_rejection") continue;
    const originalBound = evaluated.some(
      (other) =>
        other.case_id !== item.case_id &&
        other.invitation_ref === item.invitation_ref &&
        other.bound === true &&
        deriveStatus(other) === "verified",
    );
    if (!originalBound)
      item.missing.push("MISSING_ORIGINAL_BINDING_FOR_REPLAY");
  }

  const report = evaluated.map((item) => ({
    case_id: item.case_id,
    scenario: item.scenario,
    status: deriveStatus(item),
    exclusions: item.exclusions,
    contradictions: item.contradictions,
    missing: item.missing,
  }));

  return { cases: report, failures };
}

export function buildScenarioCoverage(evaluatedCases) {
  const coverage = Object.fromEntries(
    SCENARIOS.map((scenario) => [scenario, false]),
  );
  for (const item of evaluatedCases) {
    if (item.status === "verified" && REQUIRED_SCENARIOS.has(item.scenario)) {
      coverage[item.scenario] = true;
    }
  }
  return coverage;
}

const BUNDLE_FIELDS = [
  "schema_version",
  "candidate_sha",
  "shared_dev_deploy",
  "operational_acceptance",
  "signing_artifacts",
  "cases",
];

/**
 * Runs the full offline correlation gate against an already-loaded (parsed
 * and sensitive-content-scanned) bundle object. Exported separately from
 * the file-loading entry point so callers that already hold a safely
 * constructed in-memory bundle (e.g. tests) need not round-trip through
 * disk and the sensitive-content scanner.
 */
export function evaluateBundle(bundle, options = {}) {
  const failures = [];
  if (!exactFields(bundle, BUNDLE_FIELDS)) {
    return { ok: false, failures: ["BUNDLE_SHAPE_INVALID"], report: null };
  }
  if (bundle.schema_version !== 1) {
    failures.push("SCHEMA_VERSION_UNSUPPORTED");
  }
  if (!Array.isArray(bundle.cases) || bundle.cases.length === 0) {
    failures.push("CASES_EMPTY");
  }

  const provenanceFailures = validateProvenance(bundle);
  failures.push(...provenanceFailures);

  if (!isFullSha(bundle.candidate_sha) || !Array.isArray(bundle.cases)) {
    return { ok: false, failures, report: null };
  }

  const expectedSha = options.expectedSha ?? null;
  if (
    expectedSha &&
    bundle.candidate_sha.toLowerCase() !== expectedSha.toLowerCase()
  ) {
    failures.push("CANDIDATE_SHA_DOES_NOT_MATCH_EXPECTED_SHA");
  }

  const { cases, failures: caseFailures } = evaluateCases(
    bundle.cases,
    bundle.candidate_sha,
  );
  failures.push(...caseFailures);

  const scenarioCoverage = buildScenarioCoverage(cases);
  const missingScenarios = SCENARIOS.filter(
    (scenario) => !scenarioCoverage[scenario],
  );
  const anyContradiction = cases.some((item) => item.contradictions.length > 0);

  const ok =
    failures.length === 0 && missingScenarios.length === 0 && !anyContradiction;

  return {
    ok,
    failures,
    report: {
      evaluated_at: new Date().toISOString(),
      candidate_sha: bundle.candidate_sha,
      scenario_coverage: scenarioCoverage,
      missing_scenarios: missingScenarios,
      cases,
    },
  };
}

/**
 * Top-level entry point: safely reads the evidence file, rejects it outright
 * (without ever echoing the offending content) if either the raw text or the
 * parsed tree contains a raw phone number, email address, six-digit code,
 * activation token or activation-link-shaped query string or fragment, then
 * resolves the expected candidate SHA (failing closed, rather than silently
 * skipping the check, if no --expected-sha was given and git cannot resolve
 * HEAD either) and delegates to evaluateBundle. `options.repoRoot` is only
 * for tests that need to force git resolution to fail deterministically; it
 * is not exposed as a CLI flag.
 */
export function runDriverOnboardingAcceptanceGate(options = {}) {
  const evidencePath = options.evidencePath;
  if (!evidencePath) {
    return { ok: false, failures: ["EVIDENCE_PATH_REQUIRED"], report: null };
  }

  const { text, error } = readBundleFile(evidencePath);
  if (error) {
    return { ok: false, failures: [error], report: null };
  }

  const rawHits = scanRawText(text);
  if (rawHits.length > 0) {
    return {
      ok: false,
      failures: rawHits.map((code) => `SENSITIVE_CONTENT_REJECTED:${code}`),
      report: null,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, failures: ["EVIDENCE_INVALID_JSON"], report: null };
  }

  const parsedHits = scanParsedTree(parsed);
  if (parsedHits.length > 0) {
    return {
      ok: false,
      failures: parsedHits.map((code) => `SENSITIVE_CONTENT_REJECTED:${code}`),
      report: null,
    };
  }

  const expectedSha = resolveExpectedSha(options.expectedSha, options.repoRoot);
  if (!expectedSha) {
    // Never silently skip the candidate-SHA cross-check: if no
    // --expected-sha was given and git itself could not resolve HEAD, that
    // is a failure to verify, not an implicit pass.
    return { ok: false, failures: ["EXPECTED_SHA_UNRESOLVABLE"], report: null };
  }
  return evaluateBundle(parsed, { expectedSha });
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--evidence" && i + 1 < argv.length) {
      options.evidencePath = path.resolve(argv[++i]);
    } else if (arg === "--expected-sha" && i + 1 < argv.length) {
      options.expectedSha = argv[++i];
    } else if (arg === "--output" && i + 1 < argv.length) {
      options.output = path.resolve(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    }
  }
  return options;
}

function printHelp() {
  console.log(`
Usage: node check-driver-onboarding-acceptance.mjs --evidence <path> [options]

Read-only offline correlation gate for the driver onboarding dual-channel
UAT contract (DRV-ONB-012-DEV). Validates an already-submitted, de-identified
evidence bundle; never sends notifications, contacts a mail/SMS provider,
starts a service, or writes to DRV-ONB-012's own acceptance record.

Run with a timeout, e.g.: timeout 30s node check-driver-onboarding-acceptance.mjs --evidence <path>

Options:
  --evidence <path>      Path to the de-identified evidence JSON bundle (required)
  --expected-sha <sha>   Candidate SHA to validate against (default: git rev-parse HEAD)
  --output <path>        Optional path to write the JSON aggregate report.
                         Refuses to overwrite an existing file (this gate is
                         read-only: it never mutates evidence or any other
                         file that already exists).
  --help, -h             Show this help message
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    process.exit(0);
  }
  if (!options.evidencePath) {
    console.error("[FAIL] --evidence <path> is required.");
    printHelp();
    process.exit(1);
  }

  console.log(
    "======================================================================",
  );
  console.log(
    "  Driver Onboarding Dual-Channel Acceptance - Offline Gate (DRV-ONB-012-DEV)",
  );
  console.log(
    "======================================================================",
  );
  console.log(`Evidence: ${options.evidencePath}`);
  console.log(
    "----------------------------------------------------------------------",
  );

  const { ok, failures, report } = runDriverOnboardingAcceptanceGate(options);

  if (report) {
    console.log(`Candidate SHA: ${report.candidate_sha}`);
    console.log("Required scenario coverage:");
    for (const scenario of SCENARIOS) {
      console.log(
        `  ${report.scenario_coverage[scenario] ? "[PASS]" : "[FAIL]"} ${scenario}`,
      );
    }
    console.log("Case summary:");
    for (const item of report.cases) {
      console.log(
        `  [${item.status.toUpperCase()}] ${item.case_id ?? "(invalid)"} scenario=${item.scenario ?? "(unknown)"}`,
      );
    }
  }

  if (failures.length > 0) {
    console.error("\nFailures:");
    for (const failure of failures) {
      console.error(`  [FAIL] ${failure}`);
    }
  }

  let outputWriteFailed = false;
  if (options.output && report) {
    try {
      // "wx" creates the file only if it does not already exist, so
      // --output can never overwrite the evidence file itself (even when
      // pointed at the same path) or any other pre-existing file.
      fs.writeFileSync(
        options.output,
        JSON.stringify({ ok, failures, report }, null, 2),
        { encoding: "utf-8", flag: "wx" },
      );
      console.log(`\nSaved aggregate report to ${options.output}`);
    } catch (err) {
      if (err && err.code === "EEXIST") {
        outputWriteFailed = true;
        console.error(
          `\n[FAIL] --output refuses to overwrite an existing file: ${options.output}`,
        );
      } else {
        throw err;
      }
    }
  }

  console.log(
    "----------------------------------------------------------------------",
  );
  console.log(
    ok
      ? "[PASS] Driver onboarding dual-channel acceptance gate passed."
      : "[FAIL] Driver onboarding dual-channel acceptance gate rejected this evidence bundle.",
  );
  console.log(
    "This gate only validates/aggregates submitted evidence. It does not",
  );
  console.log(
    "notify drivers, contact mail/SMS providers, or mutate DRV-ONB-012's acceptance record.",
  );

  process.exit(ok && !outputWriteFailed ? 0 : 1);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (invokedDirectly) {
  main().catch((err) => {
    console.error("[ERROR] Driver onboarding acceptance gate crashed:", err);
    process.exit(1);
  });
}
