import assert from "node:assert/strict";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import {
  LIVE,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestBytes,
  manifestSha256,
} from "../evidence/format.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const { preflightD2Ledger } = await import("./d2-ledger.mjs");
const { preflightApprovedD2 } = await import("./d2-approval.mjs");
const { pricingSha256 } = await import("../provider/preflight.mjs");

const USD = 1_000_000;
const TASK = "VOICE-E2E-CI-001";
const candidateSha = "ab".repeat(20);
const now = "2026-12-26T12:00:00.000Z";
const validFrom = "2026-12-26T11:00:00.000Z";
const validUntil = "2026-12-26T13:00:00.000Z";
const id = (label) => digestBytes("fixture:" + label);
const modules = Buffer.from("synthetic PBX manifest");
const current = { runId: 9_000, attempt: 1 };
const owner = { login: "ajoe734", id: 169176954 };

function proposal(costCeilingUsdMicros = 5 * USD) {
  return {
    cases: ["VA-R03"],
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom,
    validUntil,
    scope: {
      candidateSha,
      candidateIdHash: id("candidate"),
      apiImageDigest: "sha256:" + id("api"),
      workerImageDigest: "sha256:" + id("worker"),
      pbxPackageDigest: "sha256:" + id("pbx"),
      pbxModuleManifest: artifactRef(digestBytes(modules)),
      schemaVersion: "1",
      migrationSha256: id("migration"),
      fixtureSha256,
      dataSha256: id("data"),
      configSha256: id("config"),
      corpusSha256: id("corpus"),
      promptSha256: id("prompt"),
      toolSchemaSha256: id("tools"),
      environment: "isolated_hosted",
      runNamespaceHash: id("namespace"),
      evidenceClass: LIVE,
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      region: "us-central1",
      protocol: "v1beta1",
      profile: LIVE,
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros,
      pricingSha256,
    },
  };
}

const base = "https://api.github.com/repos/ajoe734/drts-fleet-platform/";
const listing = "actions/workflows/voice-audio-e2e.yml/runs";
const jobName = "D2 approval and budget preflight";
const jobsPath = (runId, attempt) =>
  `actions/runs/${runId}/attempts/${attempt}/jobs`;
const controllerSha = "cd".repeat(20);

function manual(id, run_attempt = 1) {
  return {
    id,
    run_attempt,
    event: "workflow_dispatch",
    head_sha: controllerSha,
    head_branch: "main",
    workflow_id: 42,
    path: ".github/workflows/voice-audio-e2e.yml",
    repository: { full_name: "ajoe734/drts-fleet-platform" },
  };
}

function job(run_id, run_attempt, conclusion) {
  return {
    id: run_id * 100 + run_attempt,
    run_id,
    run_attempt,
    name: jobName,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    head_sha: controllerSha,
    steps: [],
  };
}

function pageOf(path, field, rows, page) {
  const link = (n) => `<${base}${path}?per_page=100&page=${n}>`;
  const links = [];
  if (page * 100 < rows.length) links.push(`${link(page + 1)}; rel="next"`);
  if (page > 1) links.push(`${link(page - 1)}; rel="prev"`);
  return {
    body: {
      total_count: rows.length,
      [field]: rows.slice((page - 1) * 100, page * 100),
    },
    headers: links.length ? { link: links.join(", ") } : {},
  };
}

// Three independent storage reads and the GitHub HTTP boundary are synthetic.
// Preflight, pricing, manifest encoding and receipt verification are real.
function fixture(cap) {
  const run = proposal(cap);
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  const request = {
    candidateSha,
    profile: LIVE,
    provider: { run, output: [] },
  };
  const control = {
    hosted: {
      event: "workflow_dispatch",
      candidateSha,
      checkoutSha: candidateSha,
      provider: { receipt, executionAuthorization },
      pricing: { sha256: pricingSha256, validFrom, validUntil },
      artifacts: new Map([
        [executionAuthorization.uri, manifestBytes(receipt)],
        [run.scope.pbxModuleManifest.uri, modules],
      ]),
    },
    run: { ...current },
    approval: {
      taskId: TASK,
      approverIdHash: receipt.approverIdHash,
      authorizationSha256: executionAuthorization.sha256,
    },
    capabilities: {
      humanAudio: false,
      pilot: false,
      outboundCall: false,
      pstn: false,
      productionData: false,
      realPsp: false,
      sms: false,
    },
  };
  const settings = {
    name: "voice-audio-d2",
    id: 11,
    can_admins_bypass: false,
    protection_rules: [
      {
        type: "required_reviewers",
        prevent_self_review: true,
        reviewers: [{ type: "User", reviewer: { ...owner } }],
      },
    ],
  };
  const history = [
    {
      state: "approved",
      user: { ...owner },
      comment: "private-comment",
      environments: [{ name: settings.name, id: settings.id }],
    },
  ];
  const runs = [manual(current.runId)];
  const jobs = new Map([
    [jobsPath(current.runId, 1), [job(current.runId, 1, null)]],
  ]);
  const records = [],
    pins = [],
    reads = [];
  const receipts = new Map();
  const snapshot = (rows) => ({
    rows: structuredClone(rows),
    totalCount: rows.length,
    readAt: now,
  });
  const sources = {
    clock: () => now,
    readRecords: async () => snapshot(records),
    readPins: async () => snapshot(pins),
    readReceipt: async (uri) => ({
      readAt: now,
      bytes: receipts.get(uri) ?? null,
    }),
    async get(url, options) {
      assert.ok(url.startsWith(base));
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      const [path, query] = url.slice(base.length).split("?");
      reads.push(url.slice(base.length));
      if (path === "environments/voice-audio-d2")
        return Response.json(settings);
      if (path === "actions/runs/9000/approvals") return Response.json(history);
      const page = Number(new URLSearchParams(query).get("page"));
      assert.equal(query, `per_page=100&page=${page}`);
      const response =
        path === listing
          ? pageOf(path, "workflow_runs", runs, page)
          : pageOf(path, "jobs", jobs.get(path), page);
      return Response.json(response.body, { headers: response.headers });
    },
  };
  function past(
    runId,
    { attempt = 1, reserved = 5 * USD, settled, conclusion = "success" } = {},
  ) {
    const prior = runs.find((row) => row.id === runId);
    if (prior) prior.run_attempt = Math.max(prior.run_attempt, attempt);
    else runs.push(manual(runId, attempt));
    const entry = job(runId, attempt, conclusion);
    jobs.set(jobsPath(runId, attempt), [entry]);
    const record = {
      version: 1,
      taskId: TASK,
      runId,
      attempt,
      candidateSha: "ef".repeat(20),
      reservedUsdMicros: reserved,
    };
    if (settled !== undefined) {
      record.settledUsdMicros = settled;
      const bytes = manifestBytes(record);
      record.settlementReceipt = artifactRef(digestBytes(bytes));
      receipts.set(record.settlementReceipt.uri, bytes);
    }
    records.push(record);
    pins.push({
      runId,
      attempt,
      jobId: entry.id,
      recordSha256: manifestSha256(record),
    });
    return entry;
  }
  const evaluate = () => preflightD2Ledger(request, control, sources);
  return {
    evaluate,
    request,
    control,
    sources,
    past,
    runs,
    jobs,
    history,
    settings,
    records,
    pins,
    receipts,
    reads,
  };
}

async function accepted(input, spent) {
  const result = await input.evaluate();
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.liveAuthorized, false);
  assert.equal(result.livePasses, 0);
  assert.equal(result.spentUsdMicros, spent);
  assert.ok(!JSON.stringify(result).includes("private-comment"));
  return result;
}

async function refused(input, reason) {
  assert.deepEqual(await input.evaluate(), {
    ok: false,
    liveAuthorized: false,
    livePasses: 0,
    reason,
  });
}

test("a submitted current-only spend omits US$19 in the bare preflight, the controller refuses it and reconstructs the total", async () => {
  const f = fixture();
  for (const runId of [1, 2, 3]) f.past(runId);
  f.past(4, { reserved: 4 * USD });
  const spend = {
    readAt: now,
    runs: [current],
    records: [],
    receipts: new Map(),
  };
  const { hosted, approval } = f.control;
  const bare = preflightApprovedD2(f.request, {
    ...f.control,
    hosted: { ...hosted, provider: { ...hosted.provider, now } },
    approval: { ...approval, history: f.history },
    environment: { readAt: now, settings: f.settings },
    spend,
  });
  assert.equal(bare.ok, true);
  assert.equal(bare.spentUsdMicros, 0);
  f.control.spend = spend;
  await refused(f, "invalid_control");
  delete f.control.spend;
  await refused(f, "total_budget_exhausted");
});

test("a first run requires both inventories even when there are no previous jobs", async () => {
  const f = fixture();
  assert.equal((await accepted(f, 0)).holdUsdMicros, 5 * USD);
  delete f.sources.readPins;
  await refused(f, "ledger_unverified");
});

test("every manual attempt and both page types are read, including rejected, cancelled and failed D2 jobs", async () => {
  const f = fixture();
  f.runs.push(
    ...Array.from({ length: 99 }, (_, i) => ({
      ...manual(i + 100),
      event: i % 2 ? "push" : "pull_request",
    })),
  );
  f.past(1, { conclusion: "failure" });
  f.past(1, { attempt: 2, conclusion: "cancelled" });
  f.past(2, { conclusion: "failure" });
  f.jobs.get(jobsPath(2, 1)).unshift(
    ...Array.from({ length: 100 }, (_, i) => ({
      ...job(2, 1, "skipped"),
      id: i + 10000,
      name: "Voice audio offline list",
    })),
  );
  f.runs.push(manual(3));
  f.jobs.set(jobsPath(3, 1), [
    { ...job(3, 1, "skipped"), name: "Voice audio offline list" },
  ]);
  f.pins.reverse();
  const result = await accepted(f, 15 * USD);
  assert.equal(result.remainingUsdMicros, 0);
  assert.deepEqual(f.reads, [
    ...[
      listing,
      jobsPath(9000, 1),
      jobsPath(1, 1),
      jobsPath(1, 2),
      jobsPath(2, 1),
      jobsPath(3, 1),
      listing,
    ].flatMap((path) =>
      (path === listing || path === jobsPath(2, 1) ? [1, 2] : [1]).map(
        (n) => `${path}?per_page=100&page=${n}`,
      ),
    ),
    "actions/runs/9000/approvals",
    "environments/voice-audio-d2",
  ]);
  f.records.shift();
  await refused(f, "ledger_unverified");
});
