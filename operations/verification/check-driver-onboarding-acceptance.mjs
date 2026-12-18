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
  /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\/actions\/runs\/[0-9]+(?:\/(?:job\/[0-9]+|attempts\/[0-9]+))?$/;

// Free-form identifier fields (case_id, invitation_ref) are capped strictly
// below the 43-character length of a real activation token
// (driver-device-session.service.ts's randomBytes(32).toString("base64url")),
// so one can never embed a full token - with or without a same-alphabet
// prefix such as "case-", which a boundary-anchored regex cannot tell apart
// from the token itself, since "-" is part of the token's own alphabet too.
//
// "__" is additionally reserved and banned here: it is the composite-ref
// delimiter (`${invitationRef}__${middle}__${suffix}`, see matchesCaseRef
// below). Without this ban, an invitation_ref (or any other identifier
// checked by this same pattern) could itself embed a full
// "__<middle>__<suffix>" sequence that happens to make matchesCaseRef's
// naive prefix match succeed against a *different*, shorter invitation_ref
// too - letting one case's receipt_ref/binding_ref be silently copied into
// a sibling case for a different invitation (DRV-ONB-012-DEV finding #3).
const MAX_IDENTIFIER_LENGTH = 42;
const CASE_IDENTIFIER_PATTERN = new RegExp(
  `^(?!.*__)[A-Za-z0-9_-]{1,${MAX_IDENTIFIER_LENGTH}}$`,
);
export function isCaseIdentifier(value) {
  return typeof value === "string" && CASE_IDENTIFIER_PATTERN.test(value);
}

// Composite correlation refs (channel receipt_ref, binding_ref,
// replay_of_binding_ref) are `${invitationRef}__${middle}__${suffix}`, so
// they are necessarily longer than a bare identifier; only their suffix is
// capped the same way.
const COMPOSITE_REF_PATTERN = /^[A-Za-z0-9_-]{1,160}$/;
function isCompositeRefShape(value) {
  return (
    value === null ||
    (typeof value === "string" && COMPOSITE_REF_PATTERN.test(value))
  );
}
function matchesCaseRef(value, invitationRef, middle) {
  if (typeof value !== "string") return false;
  const prefix = `${invitationRef}__${middle}__`;
  return (
    value.startsWith(prefix) && isCaseIdentifier(value.slice(prefix.length))
  );
}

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
// opaque reference) leaked into the bundle. PHONE_NUMBER is a loose
// substring heuristic (see isStrictFormatValue below) and is therefore only
// ever checked per already-parsed string value, never against the raw file
// blob - a 40-hex-char SHA or a numeric run id can coincidentally contain a
// matching digit run, and the raw blob has no field boundaries to exempt
// those from.
const PHONE_NUMBER_PATTERN = /(?:\+?886-?|0)9\d{8}/;
// apps/api/src/common/driver-onboarding-contact.ts's normalizeDriverOnboardingMobile
// strips the same `[ -]` separators before matching a phone number, so a
// "4-3-3" grouped display form (e.g. "0912-345-678") is still the same raw
// phone number as far as the product is concerned; the scanner has to strip
// them too, or that grouping alone defeats the check.
function stripPhoneSeparators(value) {
  return value.replace(/[ -]/g, "");
}

const EMAIL_ADDRESS_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// apps/api/src/modules/driver-onboarding/driver-onboarding-transport.ts
// puts the activation token in a URL *fragment* (`#token=...`), not a query
// string, specifically so ordinary mail/link scanners that only follow
// `?`/`&` don't see it. The scanner has to recognize that same shape, or a
// real activation link leaks straight through as "just an opaque https URL".
const ACTIVATION_LINK_PATTERN =
  /driver[-_]?(?:activate|device)[^\s"']{0,160}[?&#][^\s"']+/i;

// Checked as substrings both against the raw file text (so a malformed-JSON
// bundle cannot bypass the scan by breaking JSON.parse) and again on every
// parsed string value - unconditionally, regardless of whether that value
// otherwise matches a strict, already-validated field shape, since neither
// pattern can plausibly collide with a full SHA (no "@") or a GitHub Actions
// run URL that doesn't itself contain "driver-activate"/"driver-device".
const SENSITIVE_SUBSTRING_PATTERNS = [
  { code: "EMAIL_ADDRESS", re: EMAIL_ADDRESS_PATTERN },
  { code: "ACTIVATION_LINK", re: ACTIVATION_LINK_PATTERN },
];

// A value that is itself a full candidate SHA or a real GitHub Actions run
// URL is already fully constrained by its own strict pattern elsewhere
// (isFullSha / isGithubActionsRunUrl). Exposed for tests and callers that
// want to recognize these two shapes in isolation; the scanner below no
// longer uses this to decide what to exempt (see isStrictShaFieldPath /
// isStrictUrlFieldPath), since exempting by *value shape alone* lets an
// adversarial free-text field (case_id, invitation_ref) that merely
// resembles a SHA dodge the PHONE_NUMBER/SIX_DIGIT_CODE scan just by
// borrowing that shape.
export function isStrictFormatValue(value) {
  return isFullSha(value) || isGithubActionsRunUrl(value);
}

// Only the bundle's own fixed set of SHA/run-URL fields may exempt their
// value from the loose PHONE_NUMBER/SIX_DIGIT_CODE heuristics below - by
// field identity, never by the value's own appearance. Any other field
// (case_id, invitation_ref, build_ref, expected_build_ref, a composite
// correlation ref) is scanned regardless of what it happens to look like.
function pathMatches(pathSegments, pattern) {
  return (
    pathSegments.length === pattern.length &&
    pattern.every(
      (segment, i) => segment === "*" || segment === pathSegments[i],
    )
  );
}
const STRICT_SHA_FIELD_PATHS = [
  ["candidate_sha"],
  ["shared_dev_deploy", "sha"],
  ["operational_acceptance", "sha"],
  ["signing_artifacts", "android", "source_sha"],
  ["signing_artifacts", "ios", "source_sha"],
  ["cases", "*", "app_version_sha"],
];
const STRICT_URL_FIELD_PATHS = [
  ["shared_dev_deploy", "run_url"],
  ["operational_acceptance", "run_url"],
];
// A composite correlation ref (channel receipt_ref, binding_ref,
// replay_of_binding_ref) is `${invitationRef}__${middle}__${suffix}`, so it
// is legitimately longer than a bare 43-character activation token once its
// own prefix is counted - purely because that prefix shares the same
// character alphabet, not because it carries a smuggled token. Its suffix
// is independently bounded to isCaseIdentifier's own length (<43) by
// matchesCaseRef during evaluation, so no real token can hide inside a
// correctly-shaped one either way; only the whole-value ACTIVATION_TOKEN
// check is exempted here, never PHONE_NUMBER/SIX_DIGIT_CODE.
const COMPOSITE_REF_FIELD_PATHS = [
  ["cases", "*", "channels", "sms", "receipt_ref"],
  ["cases", "*", "channels", "email", "receipt_ref"],
  ["cases", "*", "binding_outcome", "binding_ref"],
  ["cases", "*", "binding_outcome", "replay_of_binding_ref"],
];
function isStrictShaFieldPath(pathSegments, value) {
  return (
    isFullSha(value) &&
    STRICT_SHA_FIELD_PATHS.some((pattern) => pathMatches(pathSegments, pattern))
  );
}
function isStrictUrlFieldPath(pathSegments, value) {
  return (
    isGithubActionsRunUrl(value) &&
    STRICT_URL_FIELD_PATHS.some((pattern) => pathMatches(pathSegments, pattern))
  );
}
function isCompositeRefFieldPath(pathSegments) {
  return COMPOSITE_REF_FIELD_PATHS.some((pattern) =>
    pathMatches(pathSegments, pattern),
  );
}

// Whole-value / substring patterns: a field containing a six-digit
// registration code or a 43-character base64url activation token (the exact
// shapes issued by DriverDeviceSessionService) is rejected even though
// neither looks like an email/phone/link. This is a plain substring test,
// not boundary-anchored: an alnum-boundary requirement can be defeated by
// gluing the code directly onto an alnum prefix with no separator at all
// (e.g. "code000000"), and the false-positive risk that boundary existed to
// avoid - a coincidental digit run inside a long SHA/run-URL value - is now
// handled by the field-path exemption above instead.
const SIX_DIGIT_CODE_PATTERN = /\d{6}/;
const ACTIVATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function scanRawText(text) {
  const found = new Set();
  for (const { code, re } of SENSITIVE_SUBSTRING_PATTERNS) {
    if (re.test(text)) found.add(code);
  }
  return [...found];
}

// A same-named key appearing twice inside one JSON object is only visible in
// the *raw* text: JSON.parse keeps only the last occurrence's value for that
// key and silently drops the rest before scanParsedTree/exactFields/
// evaluateBundle ever see the bundle, so a duplicate key can hide a raw
// sensitive value, a skipped/failed provider status, or a replaced session
// flag behind whichever occurrence happens to parse last (DRV-ONB-012-DEV
// 2026-12-15 P1 finding). This has to be a real JSON tokenizer, not a regex
// or whole-file string comparison: object key/value boundaries can only be
// found correctly by respecting JSON string-escaping rules (a `"`, `{`, `}`,
// `,` or `:` inside a string literal must not be mistaken for structure),
// and a duplicate must only be flagged *within the same object* - two
// different objects (sibling array elements, nested sub-objects, or
// unrelated SHA/run-URL fields) legitimately reuse the same key name all the
// time. Key names are decoded (including Unicode escapes) before comparing,
// so e.g. a literal case_id key and one written with its first letter as a
// Unicode escape sequence instead - a different raw byte sequence naming the
// exact same decoded key - are correctly treated as the same duplicate.
// Returns the first duplicate decoded key name found (always a known schema
// field name, never raw bundle content - safe to surface in a failure code),
// or null if there is no same-object duplicate key, including when the text
// cannot be tokenized as JSON at all - JSON.parse is the authority on
// well-formedness and independently rejects that case right afterward.
function findDuplicateObjectKey(text) {
  const n = text.length;
  let i = 0;
  let duplicateKey = null;

  function fail() {
    throw new Error("DUPLICATE_KEY_SCAN_ABORT");
  }

  function skipWs() {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  }

  function parseString() {
    i++; // opening quote
    let out = "";
    while (true) {
      if (i >= n) fail();
      const c = text[i];
      if (c === '"') {
        i++;
        return out;
      }
      if (c === "\\") {
        i++;
        if (i >= n) fail();
        const e = text[i];
        if (e === '"' || e === "\\" || e === "/") {
          out += e;
          i++;
        } else if (e === "b") {
          out += "\b";
          i++;
        } else if (e === "f") {
          out += "\f";
          i++;
        } else if (e === "n") {
          out += "\n";
          i++;
        } else if (e === "r") {
          out += "\r";
          i++;
        } else if (e === "t") {
          out += "\t";
          i++;
        } else if (e === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          fail();
        }
        continue;
      }
      if (c.charCodeAt(0) < 0x20) fail();
      out += c;
      i++;
    }
  }

  function parseNumber() {
    if (text[i] === "-") i++;
    if (text[i] === "0") {
      i++;
    } else if (text[i] >= "1" && text[i] <= "9") {
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    } else {
      fail();
    }
    if (text[i] === ".") {
      i++;
      if (!(text[i] >= "0" && text[i] <= "9")) fail();
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (!(text[i] >= "0" && text[i] <= "9")) fail();
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
  }

  function parseObject() {
    i++; // {
    skipWs();
    const seen = new Set();
    if (text[i] === "}") {
      i++;
      return;
    }
    while (true) {
      skipWs();
      if (text[i] !== '"') fail();
      const key = parseString();
      if (duplicateKey === null) {
        if (seen.has(key)) duplicateKey = key;
        else seen.add(key);
      }
      skipWs();
      if (text[i] !== ":") fail();
      i++;
      parseValue();
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        return;
      }
      fail();
    }
  }

  function parseArray() {
    i++; // [
    skipWs();
    if (text[i] === "]") {
      i++;
      return;
    }
    while (true) {
      parseValue();
      skipWs();
      if (text[i] === ",") {
        i++;
        skipWs();
        continue;
      }
      if (text[i] === "]") {
        i++;
        return;
      }
      fail();
    }
  }

  function parseValue() {
    skipWs();
    if (i >= n) fail();
    const c = text[i];
    if (c === '"') {
      parseString();
    } else if (c === "{") {
      parseObject();
    } else if (c === "[") {
      parseArray();
    } else if (text.startsWith("true", i)) {
      i += 4;
    } else if (text.startsWith("false", i)) {
      i += 5;
    } else if (text.startsWith("null", i)) {
      i += 4;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      parseNumber();
    } else {
      fail();
    }
  }

  try {
    skipWs();
    parseValue();
    skipWs();
    if (i !== n) fail();
  } catch {
    return null;
  }

  return duplicateKey;
}

function walkStrings(value, visit, path) {
  if (typeof value === "string") {
    visit(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      walkStrings(item, visit, [...path, String(index)]),
    );
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value)) {
      // Key names themselves are scanned too (unconditionally, no field
      // exemption applies to a key), purely defensively.
      visit(key, null);
      walkStrings(val, visit, [...path, key]);
    }
  }
}

function scanParsedTree(root) {
  const found = new Set();
  walkStrings(
    root,
    (str, pathSegments) => {
      for (const { code, re } of SENSITIVE_SUBSTRING_PATTERNS) {
        if (re.test(str)) found.add(code);
      }
      const isComposite =
        pathSegments !== null && isCompositeRefFieldPath(pathSegments);
      if (!isComposite && ACTIVATION_TOKEN_PATTERN.test(str)) {
        found.add("ACTIVATION_TOKEN");
      }
      const exempt =
        pathSegments !== null &&
        (isStrictShaFieldPath(pathSegments, str) ||
          isStrictUrlFieldPath(pathSegments, str));
      if (!exempt) {
        if (PHONE_NUMBER_PATTERN.test(stripPhoneSeparators(str)))
          found.add("PHONE_NUMBER");
        if (SIX_DIGIT_CODE_PATTERN.test(str)) found.add("SIX_DIGIT_CODE");
      }
    },
    [],
  );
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
    // Only the error *code* (e.g. "ENOENT"), never err.message - Node's fs
    // error messages embed the offending path itself, and that path is
    // attacker/operator-supplied and may itself carry sensitive content
    // (DRV-ONB-012-DEV 2026-12-15 P2 finding).
    return {
      text: null,
      error: `EVIDENCE_NOT_FOUND:${err.code ?? "UNKNOWN_ERROR"}`,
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

// Extracts "owner/repo" (lower-cased) from an already-validated GitHub
// Actions run URL, for comparing that the shared-dev-deploy and
// operational-acceptance references point at the same repository.
function extractGithubRepo(value) {
  if (typeof value !== "string") return null;
  const match = GITHUB_ACTIONS_RUN_URL_PATTERN.exec(value);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

// Matches a `git remote get-url origin` value in either the HTTPS or SSH
// form GitHub issues - purely offline (reads this checkout's own local git
// config; never contacts the network). A trailing ".git" is stripped from
// the raw URL *before* this pattern runs (see extractGithubRepoFromRemoteUrl
// below), not matched by an optional group inside the pattern itself: the
// repo-name character class below legitimately allows "." (real GitHub repo
// names can contain dots), so an optional `(?:\.git)?` placed after a greedy
// capture group never gets a chance to match anything - the greedy group
// itself consumes the literal ".git" as part of the "repo" capture, silently
// producing "owner/repo.git" instead of "owner/repo".
const GIT_REMOTE_GITHUB_PATTERN =
  /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\/?$/;
function extractGithubRepoFromRemoteUrl(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  const withoutGitSuffix = trimmed.endsWith(".git")
    ? trimmed.slice(0, -".git".length)
    : trimmed;
  const match = GIT_REMOTE_GITHUB_PATTERN.exec(withoutGitSuffix);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

/**
 * Resolves the repository that the bundle's shared-dev-deploy and
 * operational-acceptance run URLs are expected to belong to - an
 * offline-verifiable value independent of what the two run URLs merely
 * agree with each other on. Without this, an evidence bundle can have both
 * references consistently point at an unrelated/substituted repository and
 * still pass the (purely relative) mutual-match check in validateProvenance.
 * repoRoot is overridable the same way as resolveExpectedSha's, purely for
 * test determinism.
 */
export function resolveExpectedGithubRepo(explicitRepo, repoRoot = REPO_ROOT) {
  if (explicitRepo) return explicitRepo.toLowerCase();
  try {
    const remoteUrl = execSync("git remote get-url origin", {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return extractGithubRepoFromRemoteUrl(remoteUrl);
  } catch {
    return null;
  }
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
export function validateProvenance(bundle, options = {}) {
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

  // deploy-dev.yml's deploy and operational-candidate-acceptance jobs run in
  // the same workflow run of the *same* repository - matching run-URL shape
  // alone does not establish that; an operator typo or a substituted
  // reference to a different repository's run must not silently pass.
  //
  // Checking the two run URLs only against *each other* is not enough
  // either: both can be consistently substituted with the same unrelated
  // repository and still "agree". An offline-verifiable expected repository
  // (options.expectedRepo) is therefore required for this check to mean
  // anything; when it cannot be established at all (no --expected-repo and
  // git could not resolve this checkout's own origin either), that is a
  // failure to verify, not an implicit pass via a weaker mutual-match-only
  // fallback.
  const sharedRunUrl = bundle.shared_dev_deploy?.run_url;
  const operationalRunUrl = bundle.operational_acceptance?.run_url;
  if (
    isGithubActionsRunUrl(sharedRunUrl) &&
    isGithubActionsRunUrl(operationalRunUrl)
  ) {
    const sharedRepo = extractGithubRepo(sharedRunUrl);
    const operationalRepo = extractGithubRepo(operationalRunUrl);
    const expectedRepo = options.expectedRepo ?? null;
    if (expectedRepo) {
      if (sharedRepo !== expectedRepo) {
        failures.push("SHARED_DEV_DEPLOY_REPO_MISMATCH");
      }
      if (operationalRepo !== expectedRepo) {
        failures.push("OPERATIONAL_ACCEPTANCE_REPO_MISMATCH");
      }
    } else {
      failures.push("EXPECTED_REPO_UNRESOLVABLE");
    }
  }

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
    // Bounded the same way as case_id/invitation_ref (strictly below a real
    // 43-character activation token's length), not merely isOpaqueId's
    // generous 80-character cap - otherwise a disguised token/session shape
    // glued onto an innocuous-looking build_ref prefix (e.g. "release-" +
    // 43 chars) would pass structurally unrejected.
    if (!isCaseIdentifier(artifact.build_ref)) {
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
  "expected_build_ref",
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
  "receipt_ref",
];
const BINDING_FIELDS = [
  "bound",
  "one_time_enforced",
  "replay_rejected",
  "existing_session_preserved",
  "binding_ref",
  "replay_of_binding_ref",
];

function validateChannelShape(channel) {
  if (!exactFields(channel, CHANNEL_FIELDS)) return false;
  return (
    typeof channel.attempted === "boolean" &&
    (channel.masked_status === "masked" ||
      channel.masked_status === "not_applicable") &&
    (channel.provider_status === null ||
      PROVIDER_STATUSES.includes(channel.provider_status)) &&
    isBooleanOrNull(channel.actual_receipt) &&
    isCompositeRefShape(channel.receipt_ref)
  );
}

function validateCaseShape(entry) {
  if (!exactFields(entry, CASE_FIELDS)) return false;
  if (
    !isCaseIdentifier(entry.case_id) ||
    !isCaseIdentifier(entry.invitation_ref)
  )
    return false;
  if (!SCENARIOS.includes(entry.scenario)) return false;
  if (entry.test_type !== "real" && entry.test_type !== "drill") return false;
  if (entry.platform !== null && !PLATFORMS.includes(entry.platform))
    return false;
  if (entry.app_version_sha !== null && !isFullSha(entry.app_version_sha))
    return false;
  // A case can only declare which platform's signed artifact it ran against
  // when it actually has a platform; otherwise there is nothing to
  // cross-reference against signing_artifacts.
  if (entry.platform === null) {
    if (entry.expected_build_ref !== null) return false;
    // Same bounded-identifier reasoning as the signing_artifacts build_ref
    // check above: isOpaqueId's 80-character cap alone would let a
    // disguised token/session shape through behind an innocuous prefix.
  } else if (!isCaseIdentifier(entry.expected_build_ref)) {
    return false;
  }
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
    !isBooleanOrNull(binding.existing_session_preserved) ||
    !isCompositeRefShape(binding.binding_ref) ||
    !isCompositeRefShape(binding.replay_of_binding_ref)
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

// Statuses a single outbox row settles into and never leaves again
// (driver-onboarding-outbox.repository.ts: claimDue() only ever revisits a
// row whose status is still "queued" or "sending" - every other status is a
// terminal read of that row that will never later flip to a different one;
// a row enqueued "skipped" is never claimed again and can never become
// "delivered", nor the reverse). "uncertain" is deliberately excluded here
// too - it means the actual outcome is genuinely unknown (a lost provider
// acknowledgement, see claimDue()'s own comment), not a second settled
// outcome to compare against another case's (DRV-ONB-012-DEV finding #7).
const INDETERMINATE_PROVIDER_STATUSES = new Set([
  "queued",
  "sending",
  "uncertain",
]);

/**
 * Validates a single channel's own evidence (masking consistency and
 * actual-receipt exclusions/contradictions). Applied to *both* sms and
 * email on every case - not only whichever channel a scenario's binding
 * happened over - because the dual-channel UAT contract dispatches both
 * notifications for the same controlled invitation and operations must
 * independently prove both sides, not just the one that ended up bound.
 */
function evaluateChannelReceipt(
  name,
  channel,
  invitationRef,
  exclusions,
  contradictions,
  missing,
) {
  const expectedMaskedStatus = channel.attempted ? "masked" : "not_applicable";
  if (channel.masked_status !== expectedMaskedStatus) {
    contradictions.push(`MASKED_STATUS_INVALID:${name}`);
  }

  // An attempted channel's provider read-back status is never optional: the
  // outbox row's own status column is NOT NULL end to end (SupplyReviewService
  // -> DriverOnboardingDeliveryService -> outbox.getSummary ->
  // packages/contracts/src/phase1-delta-supply-eligibility.ts), so a null
  // provider_status on an attempted channel is always missing read-back
  // evidence, regardless of what actual_receipt or receipt_ref separately
  // claim - neither can substitute for the read-back itself.
  if (channel.attempted && channel.provider_status === null) {
    missing.push(`PROVIDER_STATUS_MISSING:${name}`);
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

  // The de-identified receipt index ties this channel's own delivery event
  // to the invitation this case claims - driver-onboarding-delivery.service.ts
  // enqueues one outbox row (one real receipt) per (submission, channel) for
  // the single shared invitation. Without this, two cases can freely swap
  // invitation_ref labels (or copy one invitation's receipt into another's
  // case) and nothing here would ever notice, since neither the receipt nor
  // the binding would otherwise reference anything case-specific.
  if (channel.attempted) {
    if (channel.receipt_ref === null) {
      missing.push(`RECEIPT_REF_MISSING:${name}`);
    } else if (!matchesCaseRef(channel.receipt_ref, invitationRef, name)) {
      contradictions.push(`RECEIPT_REF_INVITATION_MISMATCH:${name}`);
    }
  } else if (channel.receipt_ref !== null) {
    contradictions.push(`RECEIPT_REF_WITHOUT_ATTEMPT:${name}`);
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
function evaluateCaseOwnFields(entry, candidateSha, signingArtifacts) {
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

  // Cross-references this case's own claimed platform artifact against the
  // bundle's single top-level signing_artifacts record for that platform -
  // signing_relation_verified alone is a self-reported boolean that cannot
  // detect the Android/iOS build_ref values being swapped wholesale at the
  // top level, since nothing before this tied any individual case to either
  // one specifically.
  if (entry.platform !== null) {
    const expectedArtifact = signingArtifacts?.[entry.platform];
    if (
      !expectedArtifact ||
      entry.expected_build_ref !== expectedArtifact.build_ref
    ) {
      contradictions.push("SIGNING_ARTIFACT_BUILD_REF_MISMATCH");
    }
  } else if (entry.expected_build_ref !== null) {
    contradictions.push("SIGNING_ARTIFACT_BUILD_REF_MISMATCH");
  }

  const relevantChannel = CHANNEL_FOR_SCENARIO[entry.scenario];
  for (const name of CHANNEL_NAMES) {
    evaluateChannelReceipt(
      name,
      entry.channels[name],
      entry.invitation_ref,
      exclusions,
      contradictions,
      missing,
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
  // A case can never show bound === true at the same time as claiming
  // replay_rejected === true: "this attempt was a rejected replay" and
  // "this attempt actually completed a fresh bind" are mutually exclusive
  // outcomes for the *same* attempt, regardless of which scenario label the
  // case carries. This used to be checked only via the case's own
  // `scenario` field (`scenario === "replay_rejection"`), which let a case
  // mislabeled under a different scenario (e.g. android_sms_cold_start)
  // self-report both bound: true and replay_rejected: true at once with no
  // check ever firing. A replay_rejection-scenario case must still never
  // show bound === true even when it leaves replay_rejected unset/null (the
  // scenario label alone already promises a rejected replay, not a bind).
  // The original successful bind is a separate sibling case, cross-checked
  // below via invitation_ref.
  if (
    entry.binding_outcome.bound &&
    (entry.scenario === "replay_rejection" ||
      entry.binding_outcome.replay_rejected === true)
  ) {
    contradictions.push("REPLAY_REJECTED_BUT_ALSO_BOUND");
  }
  if (entry.wrong_invitation_attempted && entry.binding_outcome.bound) {
    contradictions.push("WRONG_INVITATION_BOUND");
  }
  // Likewise, a case can never show bound === true at the same time as
  // claiming existing_session_preserved === true, regardless of scenario
  // label, for the same reason as above: an attempt that replaced the
  // existing session is itself the violation, not just an unconfirmed claim
  // that could be offset by another case.
  if (
    entry.binding_outcome.bound &&
    (entry.scenario === "existing_session_not_replaced" ||
      entry.binding_outcome.existing_session_preserved === true)
  ) {
    contradictions.push("EXISTING_SESSION_REPLACED");
  }

  // An explicit replay_rejected === false or existing_session_preserved ===
  // false is itself a demonstrated failure of the UAT contract's one-time-
  // use/session-integrity guarantee (UAT:16/18), regardless of which
  // scenario label the case happens to carry - not only when the case's own
  // scenario matches. A successful sibling case elsewhere must never
  // silently offset either one (DRV-ONB-012-DEV finding #2).
  if (entry.binding_outcome.replay_rejected === false) {
    contradictions.push("REPLAY_NOT_REJECTED");
  }
  if (entry.binding_outcome.existing_session_preserved === false) {
    contradictions.push("EXISTING_SESSION_NOT_PRESERVED");
  }
  // replay_rejected and existing_session_preserved describe two mutually
  // exclusive explanations for why the *same* single activation attempt
  // never completed a fresh bind: either the request actually reached the
  // server and was rejected as a replay of an already-consumed invitation
  // (replay_rejected), or the client already held a session and returned
  // early without ever submitting anything
  // (apps/driver-app/lib/api-client.ts:851-858's already-logged-in
  // short-circuit, existing_session_preserved) - never both for one
  // attempt. A client-side intercept that never reached the server is not
  // itself proof of the server's one-time-use rejection (and vice versa),
  // so a case claiming a definite (non-null) outcome for *both* fields at
  // once is internally contradictory, whatever those two values are.
  if (
    entry.binding_outcome.replay_rejected !== null &&
    entry.binding_outcome.existing_session_preserved !== null
  ) {
    contradictions.push(
      "REPLAY_REJECTION_AND_EXISTING_SESSION_MUTUALLY_EXCLUSIVE",
    );
  }

  if (entry.binding_outcome.bound && !entry.binding_outcome.one_time_enforced) {
    // A completed bind that does not itself confirm one-time enforcement
    // does not demonstrate the UAT contract's core "一次性" guarantee, even
    // though the bind happened.
    missing.push("ONE_TIME_ENFORCEMENT_NOT_CONFIRMED");
  }

  // The de-identified binding index ties a completed bind to this case's own
  // invitation, the same way receipt_ref ties a channel receipt to it - a
  // bound case whose binding_ref actually names a different invitation
  // cannot be the one-time consumption it claims to be for *this* one.
  if (entry.binding_outcome.bound) {
    if (entry.binding_outcome.binding_ref === null) {
      missing.push("BINDING_REF_MISSING");
    } else if (
      !matchesCaseRef(
        entry.binding_outcome.binding_ref,
        entry.invitation_ref,
        "bind",
      )
    ) {
      contradictions.push("BINDING_REF_INVITATION_MISMATCH");
    }
  } else if (entry.binding_outcome.binding_ref !== null) {
    contradictions.push("BINDING_REF_WITHOUT_BINDING");
  }

  // replay_of_binding_ref only makes sense on the replay_rejection case
  // itself (cross-checked against the sibling original bind's own
  // binding_ref below, in evaluateCases); every other scenario must leave
  // it null, or a non-replay case could otherwise claim to "replay" an
  // arbitrary binding without that claim ever being checked against
  // anything.
  if (entry.scenario === "replay_rejection") {
    if (entry.binding_outcome.replay_of_binding_ref === null) {
      missing.push("REPLAY_ORIGINAL_BINDING_REF_MISSING");
    }
  } else if (entry.binding_outcome.replay_of_binding_ref !== null) {
    contradictions.push("REPLAY_ORIGINAL_BINDING_REF_NOT_APPLICABLE");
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
      //
      // An explicit false is already a universal contradiction above
      // (REPLAY_NOT_REJECTED); only a genuinely unknown/untested outcome
      // (null) is "missing" here.
      if (entry.binding_outcome.replay_rejected === null) {
        missing.push("REPLAY_REJECTION_NOT_CONFIRMED");
      }
      requireAttemptedChannelUsed(entry, missing, "REPLAY");
      break;
    }
    case "existing_session_not_replaced": {
      // A `bound === true` claim here is already flagged as the
      // EXISTING_SESSION_REPLACED contradiction above.
      //
      // Same reasoning as replay_rejected above: an explicit false is
      // already a universal contradiction (EXISTING_SESSION_NOT_PRESERVED);
      // only null (genuinely untested) is "missing" here.
      if (entry.binding_outcome.existing_session_preserved === null) {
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
 * Evaluates every case: own-fields pass first, then several cross-case
 * passes, in an order that matters. Every pass that can invalidate a
 * sibling case's own bound/verified status (duplicate first-use
 * consumption, same-invitation-channel receipt divergence, a complete
 * receipt_ref/binding_ref value claimed under more than one invitation,
 * duplicate-receipt taint, a same-invitation-channel provider-status
 * final-outcome conflict, and a same-invitation drill-number/real
 * test_type conflict) runs *before* the replay-rejection cross-check,
 * so a replay can never be pointed at an "original" bind that one of those
 * earlier passes is about to invalidate. Running the replay check earlier
 * let it read a sibling as still "verified" the instant before a later pass
 * invalidated it (DRV-ONB-012-DEV finding #3).
 */
export function evaluateCases(cases, candidateSha, signingArtifacts) {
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
        channelReceipts: { sms: null, email: null },
        channelProviderStatuses: { sms: null, email: null },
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

    const own = evaluateCaseOwnFields(entry, candidateSha, signingArtifacts);
    evaluated.push({
      case_id: entry.case_id,
      invitation_ref: entry.invitation_ref,
      scenario: entry.scenario,
      testType: entry.test_type,
      channel_used: entry.channel_used,
      bound: entry.binding_outcome.bound,
      bindingRef: entry.binding_outcome.binding_ref,
      replayOfBindingRef: entry.binding_outcome.replay_of_binding_ref,
      duplicateReceiptObserved: entry.duplicate_receipt_observed,
      originalChannelUsed: null,
      // Only an attempted channel's receipt_ref is a real delivery claim;
      // an unattempted channel's null receipt_ref must never be compared
      // against a sibling's actual receipt for the same invitation+channel.
      channelReceipts: {
        sms: entry.channels.sms.attempted
          ? entry.channels.sms.receipt_ref
          : null,
        email: entry.channels.email.attempted
          ? entry.channels.email.receipt_ref
          : null,
      },
      // Unlike receipt_ref (gated above by attempted, since validateChannelShape
      // forbids a non-null receipt_ref on an unattempted channel outright, so
      // own-field contradictions already cover that case), provider_status
      // carries no such shape restriction: driver-onboarding-delivery.service.ts
      // enqueues an outbox row - and therefore a real terminal provider_status -
      // for an invitation+channel even when the evidence bundle's own
      // `attempted` flag is false (e.g. a missing-Email case still queues with
      // an empty payload and settles "skipped"). Gating this on `attempted`
      // let an unattempted channel's genuine settled read-back silently drop
      // out of pass 5's cross-case mutual-exclusivity check below, so a
      // fabricated case could claim "skipped" for the same invitation+channel
      // another case had already proven "accepted"/"delivered" for, merely by
      // also marking itself unattempted (DRV-ONB-012-DEV finding #8). The raw
      // value is used as-is; pass 5 already excludes null/indeterminate
      // statuses on its own.
      channelProviderStatuses: {
        sms: entry.channels.sms.provider_status,
        email: entry.channels.email.provider_status,
      },
      exclusions: own.exclusions,
      contradictions: own.contradictions,
      missing: own.missing,
    });
  });

  // Cross-case pass 1: the same invitation cannot be the first-use bind
  // consumption for more than one case, regardless of which channel each
  // case used - driver-device-session.service.ts consumes a one-time bind
  // per *invitation*, not per invitation+channel, so the same invitation
  // being bound once via sms and once via email is just as much a double
  // consumption as binding it twice via the same channel. This includes a
  // replay_rejection-scenario case that itself reports bound: true (an
  // erroneous replay that actually succeeded in binding is itself a second
  // consumption of the same invitation, not something to quietly exempt by
  // scenario label); only a case that genuinely never bound is excluded.
  const consumptionKeys = new Map();
  for (const item of evaluated) {
    if (!item.bound) continue;
    const key = item.invitation_ref;
    if (!consumptionKeys.has(key)) consumptionKeys.set(key, []);
    consumptionKeys.get(key).push(item);
  }
  for (const group of consumptionKeys.values()) {
    if (group.length <= 1) continue;
    for (const item of group)
      item.contradictions.push("DUPLICATE_BINDING_CONSUMPTION");
  }

  // Cross-case pass 2: the same invitation+channel's receipt_ref must be
  // identical across every case that attempted it -
  // driver-onboarding-delivery.service.ts enqueues exactly one outbox row
  // (one real receipt) per (invitation, channel); two *different* non-null
  // receipt_ref values for the same (invitation_ref, channel) can only mean
  // one of them is fabricated or cross-invitation-copied, never a second
  // legitimate delivery. A legitimate replay reuses the exact same
  // receipt_ref as the original attempt, which is why only differing
  // values are flagged here.
  const receiptKeys = new Map();
  for (const item of evaluated) {
    for (const name of CHANNEL_NAMES) {
      const ref = item.channelReceipts[name];
      if (ref === null) continue;
      const key = `${item.invitation_ref}::${name}`;
      if (!receiptKeys.has(key)) receiptKeys.set(key, []);
      receiptKeys.get(key).push({ item, ref, name });
    }
  }
  for (const group of receiptKeys.values()) {
    const distinctRefs = new Set(group.map((entry) => entry.ref));
    if (distinctRefs.size > 1) {
      for (const { item } of group) {
        item.contradictions.push("DUPLICATE_RECEIPT_FOR_INVITATION_CHANNEL");
      }
    }
    // Same invitation+channel, same actual receipt_ref value: still a single
    // outbox row, so it cannot simultaneously be a drill-number flow (for
    // which .github/workflows/deploy-dev.yml's development drill number
    // skips the SMS send entirely, driver-onboarding-transport.ts) and a
    // real controlled-recipient delivery. Pass 2's own ref-divergence check
    // above never fires here precisely because the ref is identical, not
    // merely similarly-shaped - that identical reuse is itself the conflict
    // (DRV-ONB-012-DEV finding #10).
    const distinctTestTypes = new Set(
      group.map((entry) => entry.item.testType),
    );
    if (distinctTestTypes.size > 1) {
      for (const { item, name } of group) {
        item.contradictions.push(`DRILL_NUMBER_RECEIPT_CONFLICT:${name}`);
      }
    }
  }

  // Cross-case pass 3: the exact same complete receipt_ref/binding_ref
  // *value* must never be claimed under more than one distinct
  // invitation_ref. Pass 2 above only ever compares within a single
  // invitation_ref's own group (keyed by `${invitation_ref}::${channel}`),
  // so it cannot see two *different* invitation_ref labels that each
  // independently reference the exact same ref string - e.g. invitation A
  // copying invitation B's own complete receipt/binding evidence wholesale.
  // A legitimate same-invitation replay reusing its own original evidence
  // shares the same invitation_ref and is therefore never flagged here.
  const receiptRefOwners = new Map();
  for (const item of evaluated) {
    for (const name of CHANNEL_NAMES) {
      const ref = item.channelReceipts[name];
      if (ref === null) continue;
      if (!receiptRefOwners.has(ref)) receiptRefOwners.set(ref, new Set());
      receiptRefOwners.get(ref).add(item.invitation_ref);
    }
  }
  for (const item of evaluated) {
    for (const name of CHANNEL_NAMES) {
      const ref = item.channelReceipts[name];
      if (ref === null) continue;
      if (receiptRefOwners.get(ref).size > 1) {
        item.contradictions.push(
          `RECEIPT_REF_MULTIPLE_INVITATION_OWNERS:${name}`,
        );
      }
    }
  }
  const bindingRefOwners = new Map();
  for (const item of evaluated) {
    if (item.bindingRef === null) continue;
    if (!bindingRefOwners.has(item.bindingRef))
      bindingRefOwners.set(item.bindingRef, new Set());
    bindingRefOwners.get(item.bindingRef).add(item.invitation_ref);
  }
  for (const item of evaluated) {
    if (item.bindingRef === null) continue;
    if (bindingRefOwners.get(item.bindingRef).size > 1) {
      item.contradictions.push("BINDING_REF_MULTIPLE_INVITATION_OWNERS");
    }
  }

  // Cross-case pass 4: a duplicate_receipt_observed flag on any case for an
  // invitation taints every sibling case claiming evidence for that same
  // invitation - a duplicated receipt means the invitation's own outbox row
  // was not cleanly single, so a sibling cannot still read back as a
  // trustworthy, independently-verified receipt for the same invitation
  // merely because its own duplicate_receipt_observed field happens to be
  // false. Without this, only the one flagged case was ever excluded while
  // other cases for the exact same invitation stayed "verified" and
  // silently offset it at the bundle level.
  const duplicateReceiptInvitations = new Set();
  for (const item of evaluated) {
    if (item.duplicateReceiptObserved) {
      duplicateReceiptInvitations.add(item.invitation_ref);
    }
  }
  for (const item of evaluated) {
    if (
      duplicateReceiptInvitations.has(item.invitation_ref) &&
      !item.duplicateReceiptObserved
    ) {
      item.contradictions.push("DUPLICATE_RECEIPT_OBSERVED_FOR_INVITATION");
    }
  }

  // Cross-case pass 5 (must run before pass 7's replay cross-check below,
  // for the same reason as passes 1-4 above: a sibling this pass invalidates
  // must never still read back as "verified" by the time pass 7 looks for
  // an "original" bind): the same invitation+channel's provider-read
  // outcome is a single outbox row (driver-onboarding-outbox.repository.ts's
  // fleet.driver_onboarding_deliveries, one row per (submission, channel));
  // once that row's status leaves queued/sending it never reverts (a row
  // enqueued "skipped" is never claimed again by claimDue() and can never
  // later become "delivered", nor the reverse - driver-onboarding-delivery.
  // service.ts's deliver()/finish()). Two cases attempting the same
  // (invitation_ref, channel) can therefore never legitimately disagree on
  // which settled outcome it reached. Pass 2 above only ever catches a
  // *differing* receipt_ref; it never fires when the fabricated case reuses
  // the original's own receipt_ref verbatim (or leaves it null), which is
  // exactly how this went undetected (DRV-ONB-012-DEV finding #7).
  // Transitional (queued/sending) and genuinely-unknown (uncertain) statuses
  // are excluded, not blanket-compared, since neither is yet a second
  // settled outcome to conflict with anything.
  const settledProviderStatusKeys = new Map();
  for (const item of evaluated) {
    for (const name of CHANNEL_NAMES) {
      const status = item.channelProviderStatuses[name];
      if (status === null || INDETERMINATE_PROVIDER_STATUSES.has(status))
        continue;
      const key = `${item.invitation_ref}::${name}`;
      if (!settledProviderStatusKeys.has(key))
        settledProviderStatusKeys.set(key, []);
      settledProviderStatusKeys.get(key).push({ item, name, status });
    }
  }
  for (const group of settledProviderStatusKeys.values()) {
    const distinctStatuses = new Set(group.map((entry) => entry.status));
    if (distinctStatuses.size > 1) {
      for (const { item, name } of group) {
        item.contradictions.push(
          `PROVIDER_STATUS_MUTUALLY_EXCLUSIVE_FOR_INVITATION_CHANNEL:${name}`,
        );
      }
    }
    // Same invitation+channel, same settled provider outcome: identical
    // outcomes agree on *value*, so the check above never fires, but the
    // single outbox row behind that settled status still cannot belong to
    // both a drill-number flow and a real one at once (same reasoning as
    // pass 2's receipt-ref version above; DRV-ONB-012-DEV finding #10).
    const distinctTestTypes = new Set(
      group.map((entry) => entry.item.testType),
    );
    if (distinctTestTypes.size > 1) {
      for (const { item, name } of group) {
        item.contradictions.push(
          `DRILL_NUMBER_PROVIDER_STATUS_CONFLICT:${name}`,
        );
      }
    }
  }

  // Cross-case pass 6: the same invitation can never simultaneously be a
  // drill-number flow and a real controlled-recipient flow -
  // driver-onboarding-delivery.service.ts fixes one phone number (and
  // therefore one test_type) per invitation for its entire lifetime, and
  // driver-onboarding-transport.ts's development-only drill-number SMS
  // skip keys off that same fixed number, independent of what any
  // individual case's own channel evidence happens to claim. Passes 2 and
  // 5 above only ever catch this divergence when a reused receipt_ref or
  // provider_status *value* is itself present on both sides; a fabricated
  // drill-labeled sibling that leaves its own receipt_ref/provider_status
  // fields null for every channel escaped both checks entirely, even
  // though the underlying invitation-level conflict is already provable
  // from invitation_ref and test_type alone (DRV-ONB-012-DEV finding #11).
  // This must run before pass 7's replay cross-check below, for the same
  // reason as passes 1-5 above: a sibling this pass invalidates must never
  // still read back as a trustworthy "original" bind for pass 7.
  const invitationTestTypes = new Map();
  for (const item of evaluated) {
    if (!item.invitation_ref) continue;
    if (!invitationTestTypes.has(item.invitation_ref)) {
      invitationTestTypes.set(item.invitation_ref, []);
    }
    invitationTestTypes.get(item.invitation_ref).push(item);
  }
  for (const group of invitationTestTypes.values()) {
    const distinctTestTypes = new Set(group.map((item) => item.testType));
    if (distinctTestTypes.size > 1) {
      for (const item of group) {
        item.contradictions.push("DRILL_NUMBER_INVITATION_TEST_TYPE_CONFLICT");
      }
    }
  }

  // Cross-case pass 7 (must run after passes 1-6 above): replay_rejection
  // must reference a sibling case (same invitation_ref, different case_id)
  // that itself bound. The consistency of a non-null replay_of_binding_ref
  // against that sibling's own binding_ref is checked independently of
  // whether the sibling is fully *verified* (deriveStatus === "verified"):
  // one invitation can only ever have one binding_ref
  // (.d.mts's BindingOutcome, apps/api/src/modules/auth/driver-device-
  // session.service.ts), so a non-null binding_ref on a bound sibling that
  // passes 1-6 above has not already disproven (e.g. duplicate consumption,
  // cross-invitation reuse) is a reliable structural fact about which
  // invitation it belongs to - regardless of that same sibling separately
  // carrying unrelated *missing* evidence (e.g. a null provider_status on a
  // channel that has nothing to do with the bind itself). Gating this solely
  // on "verified" let an explicit, structurally-provable mismatch get
  // silently downgraded to a "missing" finding the instant the sibling
  // happened to also be incomplete for any unrelated reason
  // (DRV-ONB-012-DEV finding #9).
  for (const item of evaluated) {
    if (item.scenario !== "replay_rejection") continue;
    if (item.replayOfBindingRef === null) {
      // Already flagged as missing by evaluateCaseOwnFields
      // (REPLAY_ORIGINAL_BINDING_REF_MISSING) - a missing reference is not,
      // by itself, evidence that it points at the *wrong* binding
      // (DRV-ONB-012-DEV finding #5).
      continue;
    }

    const originalCandidates = evaluated.filter(
      (other) =>
        other.case_id !== item.case_id &&
        other.invitation_ref === item.invitation_ref &&
        other.bound === true &&
        other.bindingRef !== null &&
        other.contradictions.length === 0,
    );

    if (originalCandidates.length > 0) {
      const distinctRefs = new Set(
        originalCandidates.map((candidate) => candidate.bindingRef),
      );
      if (!distinctRefs.has(item.replayOfBindingRef)) {
        // The replay must reference the *specific* evidence of an actual
        // bind for this invitation, not merely any ref that happens to be
        // shaped like one.
        item.contradictions.push("REPLAY_ORIGINAL_BINDING_REF_MISMATCH");
        continue;
      }
      const verifiedOriginal = originalCandidates.find(
        (candidate) => deriveStatus(candidate) === "verified",
      );
      if (!verifiedOriginal) {
        // The ref correctly names a real bind for this invitation, but that
        // bind's own evidence is not yet fully verified (e.g. a missing
        // read-back elsewhere) - not itself a contradiction, but too
        // incomplete to credit the direction/same-channel checks below.
        item.missing.push("MISSING_ORIGINAL_BINDING_FOR_REPLAY");
        continue;
      }
      item.originalChannelUsed = verifiedOriginal.channel_used;
      if (
        verifiedOriginal.channel_used &&
        item.channel_used === verifiedOriginal.channel_used
      ) {
        // docs/04-uat/driver-onboarding-dual-channel-acceptance.md's replay
        // row specifically requires a *cross-channel* replay (e.g. Android
        // SMS first-bind, then replay via Email) - a same-channel retry
        // against the same original bind does not demonstrate that, even
        // though it correctly references the right original binding_ref.
        item.missing.push("REPLAY_SAME_CHANNEL_AS_ORIGINAL");
      }
      continue;
    }

    // No candidate original bind exists anywhere in the bundle for this
    // invitation. A non-null replay_of_binding_ref is still independently
    // checkable two ways: against this case's OWN invitation_ref/"bind"
    // shape via matchesCaseRef (DRV-ONB-012-DEV finding #6), and against any
    // sibling replay_rejection case for the SAME invitation that claims a
    // *different* non-null original - two replays for one invitation can
    // never legitimately disagree about which bind they are replaying, even
    // when neither can yet be confirmed against an actual bind record
    // (DRV-ONB-012-DEV finding #9).
    const conflictingReplaySibling = evaluated.find(
      (other) =>
        other.case_id !== item.case_id &&
        other.invitation_ref === item.invitation_ref &&
        other.scenario === "replay_rejection" &&
        other.replayOfBindingRef !== null &&
        other.replayOfBindingRef !== item.replayOfBindingRef,
    );
    if (conflictingReplaySibling) {
      item.contradictions.push("REPLAY_ORIGINAL_BINDING_REF_MISMATCH");
    } else if (
      !matchesCaseRef(item.replayOfBindingRef, item.invitation_ref, "bind")
    ) {
      // A ref naming a different invitation entirely (e.g. one copied
      // verbatim from a sibling case for another invitation), or one that
      // merely satisfies isCompositeRefShape without actually matching this
      // invitation's own prefix/suffix shape, is proven wrong without ever
      // needing to find the sibling - it must never be silently downgraded
      // to just "missing" (DRV-ONB-012-DEV finding #6). Only a null or
      // structurally-correct-but-unprovable ref is genuinely missing
      // evidence.
      item.contradictions.push(
        "REPLAY_ORIGINAL_BINDING_REF_INVITATION_MISMATCH",
      );
    } else {
      item.missing.push("MISSING_ORIGINAL_BINDING_FOR_REPLAY");
    }
  }

  // Replay direction coverage: docs/04-uat/driver-onboarding-dual-channel-
  // acceptance.md requires *both* cross-channel replay directions to be
  // demonstrated somewhere in the bundle - Android SMS first-bind replayed
  // via Email (UAT's "簡訊點擊" row), and iOS Email first-bind/background-
  // return replayed via SMS (UAT's "Email點擊" row). These are two distinct
  // proofs, not one proof that merely needs "some" channel difference;
  // computed after every pass above so only a case that is actually still
  // "verified" at the end contributes a direction.
  const replayDirections = new Set();
  for (const item of evaluated) {
    if (
      item.scenario === "replay_rejection" &&
      item.originalChannelUsed &&
      item.channel_used &&
      deriveStatus(item) === "verified"
    ) {
      replayDirections.add(`${item.originalChannelUsed}->${item.channel_used}`);
    }
  }

  const report = evaluated.map((item) => ({
    case_id: item.case_id,
    scenario: item.scenario,
    // A shape-invalid case's status ("invalid") is set directly where it is
    // first pushed above and must never be recomputed here: its
    // exclusions/contradictions/missing arrays are always empty (there was
    // no valid case to evaluate any of those against), so deriveStatus on
    // them would otherwise fall through to its "verified" default
    // (DRV-ONB-012-DEV finding #4).
    status: item.status === "invalid" ? "invalid" : deriveStatus(item),
    exclusions: item.exclusions,
    contradictions: item.contradictions,
    missing: item.missing,
  }));

  return { cases: report, failures, replayDirections };
}

// The two cross-channel replay proofs docs/04-uat/driver-onboarding-dual-
// channel-acceptance.md requires: Android SMS first-bind replayed via Email
// ("簡訊點擊" row), and iOS Email first-bind/background-return replayed via
// SMS ("Email點擊" row). A bundle whose only replay_rejection case(s) all
// demonstrate the same single direction has not proven both rows.
const REQUIRED_REPLAY_DIRECTIONS = ["sms->email", "email->sms"];

export function buildScenarioCoverage(
  evaluatedCases,
  replayDirections = new Set(),
) {
  const coverage = Object.fromEntries(
    SCENARIOS.map((scenario) => [scenario, false]),
  );
  for (const item of evaluatedCases) {
    if (item.status === "verified" && REQUIRED_SCENARIOS.has(item.scenario)) {
      coverage[item.scenario] = true;
    }
  }
  if (coverage.replay_rejection) {
    coverage.replay_rejection = REQUIRED_REPLAY_DIRECTIONS.every((direction) =>
      replayDirections.has(direction),
    );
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

  const provenanceFailures = validateProvenance(bundle, {
    expectedRepo: options.expectedRepo ?? null,
  });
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

  const {
    cases,
    failures: caseFailures,
    replayDirections,
  } = evaluateCases(
    bundle.cases,
    bundle.candidate_sha,
    bundle.signing_artifacts,
  );
  failures.push(...caseFailures);

  const scenarioCoverage = buildScenarioCoverage(cases, replayDirections);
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

  // Must run on the raw text, before JSON.parse ever collapses a same-object
  // duplicate key down to its last occurrence's value - see
  // findDuplicateObjectKey's own comment for why.
  if (findDuplicateObjectKey(text) !== null) {
    return {
      ok: false,
      failures: ["EVIDENCE_DUPLICATE_OBJECT_KEY"],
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
  // Offline-only: resolved from this checkout's own `git remote get-url
  // origin` (or an explicit --expected-repo override). Unlike expectedSha,
  // a null result here is not itself returned as a top-level failure - it
  // is passed through to validateProvenance, which fails closed with
  // EXPECTED_REPO_UNRESOLVABLE on its own if the bundle actually has run
  // URLs that need checking against it.
  const expectedRepo = resolveExpectedGithubRepo(
    options.expectedRepo,
    options.repoRoot,
  );
  return evaluateBundle(parsed, { expectedSha, expectedRepo });
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--evidence" && i + 1 < argv.length) {
      options.evidencePath = path.resolve(argv[++i]);
    } else if (arg === "--expected-sha" && i + 1 < argv.length) {
      options.expectedSha = argv[++i];
    } else if (arg === "--expected-repo" && i + 1 < argv.length) {
      options.expectedRepo = argv[++i];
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
  --expected-repo <owner/repo>
                         Repository the shared-dev-deploy/operational-
                         acceptance run URLs must point at (default:
                         git remote get-url origin, offline only)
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
  // Never echo the caller-supplied --evidence path itself: it is
  // operator/attacker-controlled and its filename may itself carry
  // sensitive content (DRV-ONB-012-DEV 2026-12-15 P2 finding).
  console.log("Evidence: (path given via --evidence, not echoed)");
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
      // Never echo the caller-supplied --output path (DRV-ONB-012-DEV
      // 2026-12-15 P2 finding) - same reasoning as the --evidence path above.
      console.log(
        "\nSaved aggregate report. (path given via --output, not echoed)",
      );
    } catch (err) {
      if (err && err.code === "EEXIST") {
        outputWriteFailed = true;
        console.error(
          "\n[FAIL] --output refuses to overwrite an existing file (OUTPUT_ALREADY_EXISTS).",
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
    // Only the error code/name, never the raw exception: Node error
    // messages (and some stack traces) can embed the caller-supplied
    // --evidence/--output path, which may itself carry sensitive content
    // (DRV-ONB-012-DEV 2026-12-15 P2 finding).
    const code = (err && (err.code || err.name)) || "UNKNOWN_ERROR";
    console.error(`[ERROR] Driver onboarding acceptance gate crashed: ${code}`);
    process.exit(1);
  });
}
