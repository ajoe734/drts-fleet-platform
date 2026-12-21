import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { CostScope } from "../voice-audio-report/cost-consistency";
import { bindReleaseExecution } from "../voice-audio-report/correlation-consistency";
import { bindReleaseRemediation } from "../voice-audio-report/remediation-consistency";
import { projectHarnessOutcome } from "../voice-audio-report/outcome-consistency";
import { bindReleaseSemanticReview } from "../voice-audio-report/semantic-consistency";
import { projectStages } from "../voice-audio-report/stage-consistency";
import { reconcileReleaseCoverage, type CoverageInput } from "./coverage";

type ObjectRow = Record<string, unknown>;
type FileEntry = { immutable_ref: string; sha256: string; file: string };
type OfflineIndex = Omit<CoverageInput, "store" | "langGeo" | "calls"> & {
  version: 1;
  artifacts: FileEntry[];
};

class InputError extends Error {}

function requireInput(valid: unknown, code = "invalid_index"): asserts valid {
  if (!valid) throw new InputError(code);
}

function object(value: unknown): value is ObjectRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The directory is a stationary private snapshot. Only direct children may
// be opened. Check the opened descriptor too, before reading any bytes.
function readMember(root: string, name: string) {
  const fd = openSync(
    join(root, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.nlink === 1, "unsafe_file");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

const fields = new Set<string>([
  "version",
  "ledger",
  "frozen",
  "receipts",
  "artifacts",
  "deployments",
  "cutover",
  "audioAttempts",
] satisfies (keyof OfflineIndex)[]);

// Validate transport structure here. Leave evidence semantics (including
// malformed ledger rows, non-passes and competing receipts) to the readers.
function parseIndex(bytes: Buffer): OfflineIndex {
  const value: unknown = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(bytes),
  );
  requireInput(object(value) && value.version === 1);
  requireInput(Object.keys(value).every((key) => fields.has(key)));
  requireInput(object(value.ledger) && Array.isArray(value.ledger.records));
  requireInput(value.frozen === null || object(value.frozen));
  requireInput(
    Array.isArray(value.receipts) &&
      value.receipts.every(
        (row) =>
          object(row) &&
          typeof row.case_id === "string" &&
          typeof row.level === "string" &&
          typeof row.status === "string",
      ),
  );
  requireInput(
    value.deployments === undefined ||
      (Array.isArray(value.deployments) && value.deployments.every(object)),
  );
  requireInput(value.cutover === undefined || object(value.cutover));
  requireInput(
    value.audioAttempts === undefined || Array.isArray(value.audioAttempts),
  );
  requireInput(Array.isArray(value.artifacts));
  const refs = new Set<string>();
  const files = new Set<string>();
  for (const entry of value.artifacts) {
    requireInput(object(entry) && Object.keys(entry).length === 3);
    const { immutable_ref: ref, sha256, file } = entry;
    requireInput(
      typeof file === "string" &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(file) &&
        file !== "index.json",
      "unsafe_file",
    );
    requireInput(
      typeof sha256 === "string" && digest.test(sha256),
      "invalid_digest",
    );
    requireInput(
      typeof ref === "string" &&
        !/[\s\\]/.test(ref) &&
        URL.canParse(ref) &&
        (ref === "voice-evidence://controlled/sha256/" + sha256 ||
          /^urn:[a-z0-9][a-z0-9-]*:[^/]/i.test(ref) ||
          /^https:\/\/[^/]/.test(ref)),
      "invalid_reference",
    );
    requireInput(!refs.has(ref) && !files.has(file), "duplicate_mapping");
    refs.add(ref);
    files.add(file);
  }
  return value as OfflineIndex;
}

function loadDirectory(directory: string) {
  const root = resolve(directory);
  requireInput(
    lstatSync(root).isDirectory() && realpathSync(root) === root,
    "unsafe_directory",
  );
  const index = parseIndex(readMember(root, "index.json"));
  const store = new Map<string, Uint8Array>();
  const inputIssues: string[] = [];
  const claims = new Map<string, string>();
  const mappings = new Set(index.artifacts.map((a) => a.immutable_ref));
  function bind(artifact: unknown, position: string) {
    requireInput(
      object(artifact) &&
        typeof artifact.immutable_ref === "string" &&
        typeof artifact.sha256 === "string",
      "invalid_claim",
    );
    const { immutable_ref: ref, sha256 } = artifact;
    requireInput(
      !claims.has(ref) || claims.get(ref) === sha256,
      "conflicting_reference",
    );
    claims.set(ref, sha256);
    if (!mappings.has(ref)) inputIssues.push(position + ".unmapped");
  }
  index.ledger.records.forEach((row, i) => {
    if (object(row) && Array.isArray(row.artifacts))
      row.artifacts.forEach((a, j) => bind(a, `records[${i}].artifacts[${j}]`));
  });
  index.receipts.forEach((r, i) => {
    if (r.artifact !== undefined) bind(r.artifact, `receipts[${i}].artifact`);
  });
  index.artifacts.forEach(({ immutable_ref: ref, sha256, file }, i) => {
    requireInput(claims.get(ref) === sha256, "unbound_mapping");
    let bytes: Buffer;
    try {
      bytes = readMember(root, file);
    } catch {
      inputIssues.push(`artifacts[${i}].unreadable`);
      return;
    }
    if (
      !bytes.length ||
      createHash("sha256").update(bytes).digest("hex") !== sha256
    ) {
      inputIssues.push(`artifacts[${i}].content_mismatch`);
      return;
    }
    store.set(ref, bytes);
  });
  // Never hydrate independent human/consent/call checks from JSON.
  const { ledger, frozen, receipts, deployments, audioAttempts, cutover } =
    index;
  const input: CoverageInput = {
    ledger,
    frozen,
    receipts,
    store,
    ...(deployments && { deployments }),
    ...(audioAttempts && { audioAttempts }),
    ...(cutover && { cutover }),
  };
  return { input, inputIssues };
}

const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const run = /^(?!8869\d{8}$)[1-9]\d{0,19}$/;
function identifier(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

// Only call on profiles already bound to the validated bundle by recordAttempt.
export function profileSha256(profile: string) {
  return createHash("sha256").update(profile).digest("hex");
}

// Owner diagnostics can include validator prose, dynamic source keys and
// per-session identifiers. Retain the finding without those details.
function gapCode(code: string) {
  if (code.startsWith("schema:")) return "schema";
  return code
    .replace(/\.source\..*$/s, ".source")
    .replace(/\.[a-f0-9]{64}.*$/, "");
}

export type ReleaseReport = ReturnType<typeof report>["release"];

const reviewCosts = new WeakMap<ReleaseReport, CostScope[]>();
export function releaseCostsForReview(release: ReleaseReport) {
  return reviewCosts.get(release);
}

function report(input?: CoverageInput) {
  const { audioCostScopes, ...result } = reconcileReleaseCoverage(input);
  const merges = new Map<string, (string | null)[]>();
  const paths = new Map<string, string | null>();
  for (const receipt of input?.receipts ?? []) {
    const key = receipt.case_id + "/" + receipt.level;
    const values = merges.get(key) ?? [];
    values.push(identifier(receipt.merge_sha, commit));
    merges.set(key, values);
    const path = receipt.provider_path;
    if (receipt.level === "D2_formal_composition_live_provider")
      paths.set(
        key,
        values.length === 1 &&
          (path === "formal_composition" || path === "audio_sip")
          ? path
          : null,
      );
  }
  const release = {
    ...result,
    audioRejected: result.audioRejected.map(({ index, code }) => ({
      index,
      code,
    })),
    cases: result.cases.map((row) => ({
      ...row,
      gaps: row.gaps.map(gapCode),
      ownerGaps: row.ownerGaps.map(gapCode),
      items: row.items.map((item) => ({
        ...item,
        gaps: item.gaps.map(gapCode),
        receipt_merge_shas: merges.get(item.id) ?? [],
        providerPath: paths.get(item.id) ?? null,
        pr_candidate_sha: identifier(item.pr_candidate_sha, commit),
        candidate_sha: identifier(item.candidate_sha, commit),
        checkout_sha: identifier(item.checkout_sha, commit),
        deployed_sha: identifier(item.deployed_sha, commit),
        run_id: identifier(item.run_id, run),
        deployment_run_id: identifier(item.deployment_run_id, run),
        artifact_sha256: identifier(item.artifact_sha256, digest),
        // Never spread raw attempt details (correlation, remediation, etc.).
        audioScopes: item.audioScopes.map((scope) => ({
          candidateSha: scope.candidateSha,
          profileSha256: profileSha256(scope.profile),
          scopeSha256: scope.scopeSha256,
          latestFormalStatus: scope.latestFormalStatus,
          fullyAccepted: scope.fullyAccepted,
          gaps: scope.gaps,
          attempts: scope.attempts.map((attempt) => {
            const projected = {
              runIdHash: identifier(attempt.runIdHash, digest),
              ...projectHarnessOutcome(attempt.harnessOutcome),
              ...projectStages(attempt),
              attemptedAt: attempt.attemptedAt,
              formalStatus: attempt.formalStatus,
              gaps: attempt.gaps,
            };
            bindReleaseExecution(projected, attempt.correlation);
            bindReleaseRemediation(projected, attempt.remediation, row.case_id);
            bindReleaseSemanticReview(projected, attempt.semanticReview);
            return projected;
          }),
        })),
      })),
    })),
  };
  return { release, audioCostScopes };
}

export function runCoverage(args: string[], { forReview = false } = {}) {
  try {
    const [source] = args;
    requireInput(
      args.length === 1 &&
        source &&
        (!source.startsWith("-") || source === "--initial"),
      "usage",
    );
    const { input, inputIssues } =
      source === "--initial"
        ? { input: undefined, inputIssues: [] }
        : loadDirectory(source);
    const { release: result, audioCostScopes } = report(input);
    // No cost data in the public report or in a partial read.
    if (forReview && !inputIssues.length)
      reviewCosts.set(result, audioCostScopes);
    const incomplete =
      result.issues.length ||
      result.audioRejected.length ||
      result.unresolved.length;
    return {
      // The in-process review needs the same attempt objects. JSON round
      // trips deliberately discard their private execution bindings.
      ...(forReview && { release: result }),
      status: inputIssues.length ? 2 : incomplete ? 1 : 0,
      stdout: JSON.stringify({ ...result, inputIssues }) + "\n",
      stderr: "",
    };
  } catch (error) {
    // Filesystem paths, parse errors and owner exceptions are private.
    const code =
      error instanceof InputError ? error.message : "unreadable_input";
    return {
      status: 2,
      stdout: "",
      stderr: JSON.stringify({ error: code }) + "\n",
    };
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const result = runCoverage(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
