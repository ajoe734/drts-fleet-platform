import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runReport } from "./run-report.mjs";
import { test } from "node:test";
import { loadCaseMap } from "../../e2e/voice-audio/case-map/case-map.mjs";
import {
  artifactRef,
  DETERMINISTIC,
  digestBytes,
  fixtureSha256,
  manifestSha256,
  VERSION,
} from "../../e2e/voice-audio/evidence/format.mjs";
import {
  reconcileMilestoneEvidence,
  verifyAttemptArtifacts,
} from "./reconcile.mjs";

const hash = (key) => digestBytes(Buffer.from(key));
const candidate = "a".repeat(40);
const fixTaskId = "VOICE-E2E-SIP-UA-SPIKE-001";
const marker = "private-test-content";

// Only the controller, observations and private objects are synthetic.
function fixture() {
  const objects = new Map();
  function trace(key) {
    const bytes = Buffer.from(key);
    const ref = artifactRef(digestBytes(bytes));
    objects.set(ref.uri, bytes);
    return ref;
  }

  function attempt(
    number = 1,
    candidateSha = candidate,
    profile = "media_only_deterministic",
  ) {
    const scope = {
      candidateSha,
      profile,
      candidateIdHash: hash(candidateSha),
      apiImageDigest: "sha256:" + hash("api"),
      workerImageDigest: "sha256:" + hash("worker"),
      pbxPackageDigest: "sha256:" + hash("pbx"),
      pbxModuleManifest: trace("modules"),
      schemaVersion: "1",
      migrationSha256: hash("migration"),
      fixtureSha256,
      dataSha256: hash("data"),
      configSha256: hash("config"),
      corpusSha256: hash("corpus"),
      promptSha256: hash("prompt"),
      toolSchemaSha256: hash("tool"),
      environment: "isolated_hosted",
      runNamespaceHash: hash("namespace"),
      evidenceClass: DETERMINISTIC,
      provider: "deterministic",
      model: marker,
      region: "fixture-region",
      protocol: "fixture-protocol",
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros: 0,
    };
    const runIdHash = hash("run" + number);
    const scopeSha256 = manifestSha256(scope);
    const base = { version: VERSION, runIdHash, scopeSha256 };
    function failure(caseId, stage) {
      const key = number + caseId;
      const evidence = trace(marker + key);
      return {
        ...base,
        caseId,
        status: "fail",
        execution: {
          startedAt: "2026-12-14T00:00:00.000Z",
          endedAt: "2026-12-14T00:00:01.000Z",
          collectorIdHash: hash("collector"),
          hostedExecution: trace("execution"),
          correlation: {
            attemptIdHash: hash(key),
            callIdHash: hash(key + "call"),
            channelIdHash: hash(key + "channel"),
            workerSessionIdHash: hash(key + "worker"),
          },
          observed: {},
          checkpoints: [{ stage, atMs: 12, result: "fail", trace: evidence }],
        },
        failure: {
          firstFailedStage: stage,
          lastSuccessfulStage: null,
          trace: evidence,
        },
      };
    }
    const cases = [
      failure("VA-L03", "SIP_SIGNALING"),
      failure("VA-B01", "RTP_INGRESS"),
      failure("VA-B02", "WORKER_SESSION"),
      failure("VA-B03", "TOOL_EXECUTION"),
      {
        ...base,
        caseId: "VA-B04",
        status: "blocked",
        blocker: {
          stage: "PBX_MEDIA",
          reason: "missing_runner",
          unblockEvidence: trace("runner"),
        },
      },
      { ...base, caseId: "VA-C04", status: "not_run" },
    ];
    cases[0].semanticReviews = [
      {
        raterIdHash: hash("synthetic-rater"),
        method: "independent_human",
        verdict: "fail",
        assistantWavSha256: hash("unobserved"),
        assessment: trace("private-assessment"),
      },
    ];
    const plan = {
      version: VERSION,
      cases: cases.map(({ caseId }) => ({
        caseId,
        audioSource: "synthetic_tts",
        tools: [],
        geo: false,
        dispatch: "none",
        handoff: "none",
        minIndependentRaters: 0,
      })),
    };
    const planSha256 = manifestSha256(plan);
    const run = {
      version: VERSION,
      runIdHash,
      scope,
      planSha256,
      cases: cases.map((record) => ({
        caseId: record.caseId,
        caseSha256: manifestSha256(record),
      })),
    };
    return {
      candidateSha,
      profile,
      attemptedAt: `2026-12-14T00:0${number}:00.000Z`,
      bundle: { run, plan, cases },
      pins: { scopeSha256, planSha256 },
      runSha256: manifestSha256(run),
      remediation: {
        "VA-L03": {
          layer: "harness",
          owner: fixTaskId,
          fixTaskId,
          caseSha256: run.cases[0].caseSha256,
          retestScope: ["VA-L03"],
        },
      },
    };
  }
  return { objects, attempt };
}

test("only the original in-process proof survives formal reconciliation", async () => {
  const { objects, attempt } = fixture();
  const input = attempt();
  const artifactVerification = await verifyAttemptArtifacts(
    input.bundle,
    input.pins,
    (uri) => objects.get(uri),
  );
  const verified = { ...input, artifactVerification };
  const map = loadCaseMap();
  const result = reconcileMilestoneEvidence(map, [verified]);
  assert.equal(
    result.cases.find((row) => row.caseId === "VA-L03").attempts[0]
      .artifactsVerified,
    true,
  );
  const copy = JSON.parse(JSON.stringify(verified));
  assert.deepEqual(
    reconcileMilestoneEvidence(map, [copy]).rejected.map((row) => row.code),
    ["invalid_artifact_verification"],
  );
});

function snapshot(t, objects = new Map(), audioAttempts = []) {
  const root = mkdtempSync(join(tmpdir(), marker));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifacts = [...objects].map(([immutable_ref, bytes], i) => {
    const file = marker + i + ".bin";
    writeFileSync(join(root, file), bytes);
    return { immutable_ref, sha256: digestBytes(bytes), file };
  });
  const index = { version: 1, audioAttempts, artifacts };
  const save = (data = JSON.stringify(index, null, 2)) =>
    writeFileSync(join(root, "index.json"), data);
  save();
  return { root, index, save };
}

async function invoke(root, status = 0) {
  const result = await runReport([root]);
  assert.equal(result.status, status, result.stderr);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private-test-content|voice-evidence:|\.bin|artifactVerification|hostedExecution|file:\/\//,
  );
  return result;
}

async function read(root, status = 0) {
  const { stdout, stderr } = await invoke(root, status);
  assert.equal(stderr, "");
  const report = JSON.parse(stdout);
  assert.equal(report.denominator, 86);
  assert.equal(report.cases.length, 86);
  assert.equal(report.liveAuthorized, false);
  assert.equal(report.livePasses, 0);
  return report;
}

function cli(args) {
  const file = fileURLToPath(new URL("./run-report.mjs", import.meta.url));
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [file, ...args],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.ifError(error);
  return { status, stdout, stderr };
}

const history = (report, caseId = "VA-L03") =>
  report.cases.find((row) => row.caseId === caseId).attempts;

test("CLI reports every untouched case and never substitutes an empty index on errors", async (t) => {
  const { root, save } = snapshot(t);
  const output = await read(root);
  assert.deepEqual(output, {
    ...reconcileMilestoneEvidence(loadCaseMap(), []),
    inputIssues: [],
    liveAuthorized: false,
    livePasses: 0,
  });
  assert.equal(output.counts.not_run, 77);
  assert.equal(output.counts.not_applicable, 9);
  assert.deepEqual(cli([root]), await invoke(root));
  assert.deepEqual(cli([]), {
    status: 2,
    stdout: "",
    stderr: '{"error":"usage"}\n',
  });
  save(marker);
  assert.deepEqual(cli([root]), {
    status: 2,
    stdout: "",
    stderr: '{"error":"unreadable_input"}\n',
  });
});

test("two runs match the formal report including failures, ownership, costs and approvals", async (t) => {
  const { attempt, objects } = fixture();
  const inputs = [attempt(), { ...attempt(2), retestOf: { fixTaskId } }];
  const { root } = snapshot(t, objects, inputs);
  const result = await read(root);
  const verified = await Promise.all(
    inputs.map(async (input) => ({
      ...input,
      artifactVerification: await verifyAttemptArtifacts(
        input.bundle,
        input.pins,
        (uri) => objects.get(uri),
      ),
    })),
  );
  assert.deepEqual(result, {
    ...reconcileMilestoneEvidence(loadCaseMap(), verified),
    inputIssues: [],
    liveAuthorized: false,
    livePasses: 0,
  });
  assert.deepEqual(cli([root]), await invoke(root));
  assert.equal(result.scopeReports[0].runCosts.length, 2);
  const [first, second] = history(result);
  assert.equal(first.remediation.owner, fixTaskId);
  assert.equal(first.semanticReview.raterCount, 1);
  assert.equal(first.semanticReview.reviews[0].verdict, "fail");
  assert.equal(first.semanticReview.reviews[0].matchesObservedAudio, null);
  assert.ok(!Object.hasOwn(first.semanticReview.reviews[0], "assessment"));
  assert.equal(second.retestOfFixTaskId, fixTaskId);
  assert.deepEqual(first.retestEvidence, []);
  assert.ok(first.gaps.includes("pending_remediation_verification"));
  for (const [id, outcome] of Object.entries({
    "VA-L03": "no_answer",
    "VA-B01": "no_audio",
    "VA-B02": "timeout",
    "VA-B03": "failed",
    "VA-B04": "blocked",
    "VA-C04": "not_executed",
  })) {
    assert.deepEqual(
      history(result, id).map((row) => [
        row.harnessOutcome,
        row.artifactsVerified,
      ]),
      [
        [outcome, true],
        [outcome, true],
      ],
    );
  }
});

test("run receipt rejects a separately valid replacement with identical scope and plan", async (t) => {
  const { attempt, objects } = fixture();
  const first = attempt();
  const replacement = attempt(2);
  assert.deepEqual(first.pins, replacement.pins);
  const { root } = snapshot(t, objects, [
    { ...first, bundle: replacement.bundle },
    first,
    { ...replacement, profile: marker },
  ]);
  const result = await read(root, 2);
  assert.deepEqual(result.rejected, [
    { index: 0, code: "run_digest_mismatch" },
    { index: 2, code: "profile_misbound" },
  ]);
  assert.deepEqual(
    history(result).map((row) => row.runIdHash),
    [first.bundle.run.runIdHash],
  );
  assert.equal(result.scopeReports[0].runCosts.length, 1);
});

test("independent candidates and profiles retain separate denominators and reject spliced identities and pins", async (t) => {
  const { objects, attempt } = fixture();
  const first = attempt();
  const second = attempt(2, "b".repeat(40));
  const third = attempt(3, candidate, "other");
  const { root } = snapshot(t, objects, [
    first,
    { ...second, candidateSha: candidate },
    { ...third, profile: first.profile },
    { ...third, pins: first.pins },
    { ...third, pins: { ...third.pins, planSha256: hash("wrong") } },
    second,
    third,
    third,
  ]);
  const result = await read(root, 2);
  assert.deepEqual(
    result.rejected.map((row) => row.code),
    [
      "candidate_misbound",
      "profile_misbound",
      "scope_digest_mismatch",
      "plan_digest_mismatch",
      "duplicate_run",
    ],
  );
  assert.equal(result.scopeReports.length, 3);
  assert.equal(
    result.cases.find((row) => row.caseId === "VA-L03").formalStatus,
    "per_scope",
  );
  for (const scope of result.scopeReports) {
    assert.equal(scope.cases.length, 86);
    assert.equal(scope.runCosts.length, 1);
  }
});

test("missing, empty, linked and replaced bytes withhold only the affected run's proof", async (t) => {
  const { objects, attempt } = fixture();
  const inputs = [attempt(), attempt(2)];
  const target = inputs[1].bundle.cases[0].failure.trace;
  for (const mode of [
    "unmapped",
    "missing",
    "empty",
    "symlink",
    "hardlink",
    "corrupt",
  ]) {
    const { root, index, save } = snapshot(t, objects, inputs);
    const entry = index.artifacts.find((a) => a.immutable_ref === target.uri);
    const path = join(root, entry.file);
    const other = join(root, "original.bin");
    writeFileSync(other, objects.get(target.uri));
    rmSync(path);
    if (mode === "unmapped")
      index.artifacts = index.artifacts.filter((a) => a !== entry);
    if (mode === "symlink") symlinkSync(other, path);
    if (mode === "hardlink") linkSync(other, path);
    if (mode === "empty") writeFileSync(path, "");
    if (mode === "corrupt") writeFileSync(path, marker);
    save();
    const result = await read(root, 2);
    assert.deepEqual(
      result.inputIssues,
      [
        {
          index: 1,
          code:
            mode === "corrupt"
              ? "artifact_digest_mismatch"
              : "artifact_unavailable",
        },
      ],
      mode,
    );
    assert.deepEqual(
      history(result).map((row) => [row.artifactsVerified, row.formalStatus]),
      [
        [true, "failed"],
        [false, "failed"],
      ],
    );
    assert.equal(result.scopeReports[0].runCosts.length, 2);
  }
});

test("refuses supplied proofs, extra or conflicting mappings and non-child paths before reading", async (t) => {
  const { objects, attempt } = fixture();
  const input = attempt();
  const { root, index, save } = snapshot(t, objects, [input]);
  const proof = await verifyAttemptArtifacts(input.bundle, input.pins, (uri) =>
    objects.get(uri),
  );
  const extra = artifactRef(hash("extra"));
  const original = JSON.stringify(index);
  for (const mutate of [
    (i) => (i.audioAttempts[0].artifactVerification = proof),
    (i) => (i.audioAttempts[0].remediation["VA-L03"].artifactsVerified = true),
    (i) => (i.audioAttempts[0].bundle.summary = proof),
    (i) => (i.store = {}),
    (i) => delete i.audioAttempts[0].runSha256,
    (i) => i.artifacts.push({ ...i.artifacts[0], file: "other" }),
    (i) => (i.artifacts[1].file = i.artifacts[0].file),
    (i) =>
      i.artifacts.push({
        file: "unbound",
        immutable_ref: extra.uri,
        sha256: extra.sha256,
      }),
    (i) => (i.artifacts[0].sha256 = hash("wrong")),
    (i) => (i.artifacts[0].immutable_ref = "https://example.invalid/"),
    ...[
      "../" + marker,
      "/" + marker,
      "sub/file",
      "file\\name",
      "index.json",
    ].map((file) => (i) => (i.artifacts[0].file = file)),
  ]) {
    const copy = JSON.parse(original);
    mutate(copy);
    save(JSON.stringify(copy));
    assert.equal((await invoke(root, 2)).stdout, "");
  }
  save('{"audioAttempts":[],' + original.slice(1));
  assert.equal((await invoke(root, 2)).stdout, "");
});

test("withholds the report when a structurally valid retest tag fails privacy scanning", async (t) => {
  const { objects, attempt } = fixture();
  const input = { ...attempt(), retestOf: { fixTaskId: "TASK-0912345678" } };
  const { root } = snapshot(t, objects, [input]);
  assert.deepEqual(await invoke(root, 2), {
    status: 2,
    stdout: "",
    stderr: '{"error":"privacy_denied"}\n',
  });
});

test("rejects aliases of the root and index file even when the content matches", async (t) => {
  const { root } = snapshot(t);
  const alias = join(root, "alias");
  symlinkSync(root, alias);
  assert.equal((await invoke(alias, 2)).stdout, "");
  const path = join(root, "index.json");
  const other = join(root, "other");
  linkSync(path, other);
  assert.equal((await invoke(root, 2)).stdout, "");
  rmSync(path);
  symlinkSync(other, path);
  assert.equal((await invoke(root, 2)).stdout, "");
});
