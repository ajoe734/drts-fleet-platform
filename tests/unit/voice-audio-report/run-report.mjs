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
import { scanObjectForDeniedPatterns } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { loadCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";
import {
  check,
  controlledArtifact,
  EvidenceError,
  hash,
  manifestSha256,
  oneOf,
  shape,
} from "../../e2e/voice-audio/evidence/format.mjs";
import {
  reconcileMilestoneEvidence,
  verifyAttemptArtifacts,
} from "./reconcile.mjs";

// As in run-coverage.ts, the controller supplies a stationary private snapshot.
// A URI is only a lookup key. Never use it as a path or network location.
function readMember(root, name) {
  const fd = openSync(
    join(root, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() && stat.nlink === 1 && stat.size > 0,
      "file",
      "unsafe_file",
    );
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

const array = (value, path) =>
  check(Array.isArray(value), path, "invalid_index");
const supplied = (value, path) =>
  check(value !== undefined, path, "invalid_index");
const indexShape = shape({
  version: oneOf(1),
  audioAttempts: array,
  artifacts: array,
});
const mappingShape = shape({
  immutable_ref: supplied,
  sha256: hash,
  file: supplied,
});
const attemptShape = shape(
  {
    candidateSha: supplied,
    profile: supplied,
    attemptedAt: supplied,
    pins: shape({ scopeSha256: hash, planSha256: hash }),
    runSha256: hash,
    bundle: shape({ run: supplied, plan: supplied, cases: array }),
  },
  { remediation: supplied, retestOf: supplied },
);

function collectReferences(value, refs) {
  if (value === null || typeof value !== "object") return;
  if (Object.hasOwn(value, "uri")) {
    controlledArtifact(value, "artifact");
    refs.add(value.uri);
    return;
  }
  for (const child of Object.values(value)) collectReferences(child, refs);
}

function loadDirectory(directory) {
  const root = resolve(directory);
  check(
    lstatSync(root).isDirectory() && realpathSync(root) === root,
    "root",
    "unsafe_directory",
  );
  const text = new TextDecoder("utf8", { fatal: true }).decode(
    readMember(root, "index.json"),
  );
  const index = JSON.parse(text, (key, value) => {
    // Even optional diagnosis and retest metadata must not carry proofs.
    check(
      key !== "artifactVerification" && key !== "artifactsVerified",
      "index",
      "supplied_verification",
    );
    return value;
  });
  // Index tokens contain no whitespace. Do not let duplicate JSON members
  // silently replace the controller's pins, attempt history or mappings.
  check(
    text.replace(/[ \r\n\t]/gu, "") === JSON.stringify(index),
    "index",
    "ambiguous_index",
  );
  indexShape(index, "index");
  const refs = new Set();
  for (const attempt of index.audioAttempts) {
    attemptShape(attempt, "attempt");
    collectReferences(attempt.bundle.run, refs);
    collectReferences(attempt.bundle.cases, refs);
  }
  const files = new Set();
  const mapping = new Map();
  for (const entry of index.artifacts) {
    mappingShape(entry, "mapping");
    const { immutable_ref: uri, sha256, file } = entry;
    controlledArtifact({ uri, sha256 }, "mapping");
    check(
      typeof file === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(file) &&
        file !== "index.json",
      "file",
      "unsafe_file",
    );
    check(
      !mapping.has(uri) && !files.has(file),
      "mapping",
      "duplicate_mapping",
    );
    check(refs.has(uri), "mapping", "unbound_mapping");
    mapping.set(uri, file);
    files.add(file);
  }
  return {
    audioAttempts: index.audioAttempts,
    resolveArtifact(uri) {
      check(mapping.has(uri), "artifact", "unmapped");
      return readMember(root, mapping.get(uri));
    },
  };
}

async function report({ audioAttempts, resolveArtifact }) {
  const attempts = [];
  const positions = [];
  const rejected = [];
  const inputIssues = [];
  for (const [index, source] of audioAttempts.entries()) {
    const { runSha256, ...attempt } = source;
    const { bundle, pins } = attempt;
    // Scope and plan alone cannot distinguish two runs of the same cohort.
    // Even a run with missing bytes must be bound before it enters history.
    if (manifestSha256(bundle.run) !== runSha256) {
      rejected.push({ index, code: "run_digest_mismatch" });
      continue;
    }
    try {
      attempt.artifactVerification = await verifyAttemptArtifacts(
        bundle,
        pins,
        resolveArtifact,
      );
    } catch (error) {
      if (!(error instanceof EvidenceError)) throw error;
      // Keep structurally valid attempts without proof. The formal reader
      // rejects invalid manifests and decides all statuses and retest gaps.
      inputIssues.push({ index, code: error.code });
    }
    positions.push(index);
    attempts.push(attempt);
  }
  const result = reconcileMilestoneEvidence(loadCaseMap(), attempts);
  for (const { index, code } of result.rejected) {
    rejected.push({ index: positions[index], code });
  }
  rejected.sort((a, b) => a.index - b.index);
  // The reader already projects correlations, reviews and traces to hashes.
  // Never include the input envelope, rejected identities or error paths.
  const output = {
    ...result,
    rejected,
    inputIssues,
    liveAuthorized: false,
    livePasses: 0,
  };
  check(scanObjectForDeniedPatterns(output).ok, "report", "privacy_denied");
  return output;
}

export async function runReport(args) {
  try {
    const [source] = args;
    check(
      args.length === 1 && source && !source.startsWith("-"),
      "args",
      "usage",
    );
    const output = await report(loadDirectory(source));
    return {
      status: output.inputIssues.length || output.rejected.length ? 2 : 0,
      stdout: JSON.stringify(output) + "\n",
      stderr: "",
    };
  } catch (error) {
    const code =
      error instanceof EvidenceError ? error.code : "unreadable_input";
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
  const result = await runReport(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
