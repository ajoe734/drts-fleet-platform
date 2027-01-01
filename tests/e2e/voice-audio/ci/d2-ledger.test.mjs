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

test("US$5 and US$20 are inclusive, one more microdollar fails the real budget checks", async () => {
  const f = fixture(5 * USD);
  for (const runId of [1, 2, 3]) f.past(runId);
  assert.equal((await accepted(f, 15 * USD)).remainingUsdMicros, 0);
  f.past(4, { settled: 1 });
  await refused(f, "total_budget_exhausted");
  await refused(fixture(5 * USD + 1), "invalid_cost_ceiling");
});

test("only a verified receipt reduces a hold, including when the amount or receipt is absent", async () => {
  const f = fixture();
  f.past(1, { settled: USD });
  await accepted(f, USD);
  delete f.records[0].settledUsdMicros;
  f.pins[0].recordSha256 = manifestSha256(f.records[0]);
  await accepted(f, 5 * USD);
  f.receipts.values().next().value.fill(1);
  await refused(f, "ledger_unverified");
  f.past(2, { settled: 0 });
  f.receipts.clear();
  await accepted(f, 10 * USD);
  delete f.records[1].settlementReceipt;
  f.pins[1].recordSha256 = manifestSha256(f.records[1]);
  await accepted(f, 10 * USD);
});

function guardFailure() {
  return [
    "Set up job",
    "Require protected main and a first attempt",
    "Run actions/checkout@v4",
    "Run actions/checkout@v4",
    "Run actions/setup-node@v4",
    "Measure both clean checkouts",
    "Verify this run's approvals, environment and preflightApprovedD2",
    "Run actions/upload-artifact@v4",
  ].map((name, i) => ({
    number: i + 1,
    name,
    status: "completed",
    conclusion: ["success", "failure"][i] ?? "skipped",
    started_at: i < 2 ? validFrom : null,
    completed_at: i < 2 ? validFrom : null,
  }));
}

test("a zero receipt also needs explicit non-execution in the same completed job", async () => {
  const f = fixture();
  const prior = f.past(1, { settled: 0, conclusion: "failure" });
  await refused(f, "ledger_unverified");
  prior.steps = guardFailure();
  await accepted(f, 0);
  for (const change of [
    (j) => j.steps.splice(6, 1),
    (j) => (j.steps[6].started_at = validFrom),
    (j) => (j.steps[7].conclusion = "success"),
    (j) => (j.steps[6].name = "another check"),
    (j) => Object.assign(j, { status: "in_progress", conclusion: null }),
    (j) => (j.conclusion = "success"),
  ]) {
    Object.assign(prior, {
      steps: guardFailure(),
      status: "completed",
      conclusion: "cancelled",
    });
    change(prior);
    await refused(f, "ledger_unverified");
  }
  const contradictory = fixture();
  contradictory.past(1, { settled: 1, conclusion: "failure" }).steps =
    guardFailure();
  await refused(contradictory, "ledger_unverified");
});

test("independent records and job-bound pins must each match the complete prior inventory", async () => {
  for (const change of [
    (f) => f.pins.pop(),
    (f) => f.records.pop(),
    (f) => f.records.push({ ...f.records[0], runId: current.runId }),
    (f) => (f.records[0] = f.records[1]),
    (f) => (f.pins[0] = f.pins[1]),
    (f) => (f.pins[0].jobId = f.pins[1].jobId),
    (f) => (f.records[0].attempt = 2),
    (f) => (f.pins[0].runId = 22),
    (f) => (f.pins[0].runId = current.runId),
    (f) => delete f.pins[0].recordSha256,
    (f) =>
      (f.sources.readRecords = () => ({
        rows: f.records,
        totalCount: 3,
        readAt: now,
      })),
    (f) =>
      (f.sources.readReceipt = () => {
        throw Error("private-store");
      }),
    (f) => (f.records[0].settlementReceipt.uri = "https://example.invalid/"),
    (f) => (f.records[1].settlementReceipt = f.records[0].settlementReceipt),
  ]) {
    const f = fixture();
    f.past(1, { settled: USD });
    f.past(2);
    change(f);
    await refused(f, "ledger_unverified");
  }
});

test("tampering, overrun, foreign records and missing earlier attempts reach the canonical ledger checks", async () => {
  for (const change of [
    (f) => (f.records[0].reservedUsdMicros -= 1),
    (f) => (f.pins[0].recordSha256 = id("changed")),
    (f) => f.receipts.values().next().value.fill(1),
    (f) => {
      f.records[0].settledUsdMicros = 10;
      f.pins[0].recordSha256 = manifestSha256(f.records[0]);
    },
  ]) {
    const f = fixture();
    f.past(1, { settled: USD });
    change(f);
    await refused(f, "ledger_altered");
  }
  const f = fixture();
  f.past(1, { settled: 5 * USD + 1 });
  await refused(f, "ledger_overrun");
  f.records[0].taskId = "VOICE-E2E-LIVE-PROVIDER-001";
  await refused(f, "ledger_foreign");
  const gap = fixture();
  gap.past(1, { attempt: 2 });
  gap.jobs.set(jobsPath(1, 1), [
    { ...job(1, 1, "skipped"), name: "Voice audio offline list" },
  ]);
  await refused(gap, "ledger_missing");
});

test("stale or future readbacks and a slow history scan fail closed", async () => {
  for (const source of ["readPins", "readRecords", "readReceipt"]) {
    const f = fixture();
    f.past(1, { settled: USD });
    const read = f.sources[source];
    for (const delta of [-300000, -300001, 1]) {
      f.sources[source] = async (...args) => ({
        ...(await read(...args)),
        readAt: new Date(Date.parse(now) + delta).toISOString(),
      });
      if (delta === -300000) await accepted(f, USD);
      else await refused(f, "ledger_stale");
    }
  }
  const f = fixture();
  let first = true;
  f.sources.clock = () => {
    if (!first) return now;
    first = false;
    return validFrom;
  };
  await refused(f, "ledger_stale");
});

test("GitHub pagination rejects missing, conflicting, repeated or redirected pages without echoing responses", async () => {
  for (const field of ["workflow_runs", "jobs"]) {
    for (const change of [
      (body) => body[field].pop(),
      (body) => (body.total_count = 2),
      (body) => {
        body[field].push(body[field][0]);
        body.total_count++;
      },
      (_, headers) =>
        (headers.link = '<https://example.invalid/private?page=2>; rel="next"'),
      (_, headers) =>
        (headers.link = '<https://api.github.com/private?page=2>; rel="next"'),
      (_, headers) => (headers.link = "invalid"),
    ]) {
      const f = fixture();
      const { get } = f.sources;
      f.sources.get = async (...args) => {
        const response = await get(...args);
        const body = await response.json();
        const headers = {};
        if (body[field]) change(body, headers);
        return Response.json(body, { headers });
      };
      await refused(f, "github_read_failed");
    }
  }
  for (const reply of [
    () => {
      throw Error("private-error");
    },
    () => new Response("private-content", { status: 403 }),
    () => new Response("private-content"),
    () => Response.redirect("https://example.invalid/"),
  ]) {
    const f = fixture();
    f.sources.get = reply;
    await refused(f, "github_read_failed");
  }
});

test("missing next link, repeated ID across pages and a moving attempt during collection all stop the scan", async () => {
  for (const mode of ["link", "id", "count", "attempt"]) {
    const f = fixture();
    f.runs.push(
      ...Array.from({ length: 100 }, (_, i) => ({
        ...manual(100 + i),
        event: "push",
      })),
    );
    const { get } = f.sources;
    f.sources.get = async (...args) => {
      const response = await get(...args);
      if (mode === "link") response.headers.delete("link");
      if (mode === "id") f.runs[100].id = current.runId;
      if (mode === "count") f.runs.push({ ...manual(300), event: "push" });
      if (mode === "attempt") f.runs[0].run_attempt++;
      return response;
    };
    await refused(f, "github_read_failed");
  }
});

test("foreign, ambiguous, absent and mismatched run or job identities cannot contribute history", async () => {
  for (const change of [
    (f) => (f.runs[0].repository.full_name = "other/repo"),
    (f) => (f.runs[0].path = ".github/workflows/other.yml"),
    (f) => (f.runs[0].head_branch = "dev"),
    (f) => f.runs[1].workflow_id++,
    (f) => (f.runs[1].run_attempt = "1"),
    (f) => (f.runs[0].event = "push"),
    (_, j) => (j.name = jobName + " copy"),
    (_, j) => (j.run_attempt = 2),
    (_, j) => (j.run_id = 44),
    (_, j) => (j.head_sha = candidateSha),
    (_, j) => (j.conclusion = "cancelled"),
    (_, j, rows) => rows.push({ ...j, id: 1000 }),
    (_, j, rows) => rows.pop(),
  ]) {
    const f = fixture();
    f.past(1);
    const rows = f.jobs.get(jobsPath(current.runId, 1));
    change(f, rows[0], rows);
    await refused(f, "github_read_failed");
  }
});

test("this run needs its own approval, environment, scope, measured candidate and provider authorization", async () => {
  for (const [reason, change] of [
    ["approval_missing", (f) => f.history.pop()],
    ["approval_missing", (f) => (f.history[0].state = "rejected")],
    ["approver_mismatch", (f) => f.history[0].user.id++],
    ["reviewer_missing", (f) => f.settings.protection_rules.pop()],
    ["github_read_failed", (f) => f.settings.id++],
    ["excluded_scope", (f) => (f.control.capabilities.sms = true)],
    [
      "candidate_mismatch",
      (f) => (f.control.hosted.checkoutSha = controllerSha),
    ],
    ["invalid_authorization", (f) => delete f.control.hosted.provider.receipt],
    ["invalid_control", (f) => (f.control.approval.history = f.history)],
    ["invalid_control", (f) => (f.control.environment = f.settings)],
    ["invalid_control", (f) => (f.control.hosted.provider.now = now)],
    [
      "rerun_not_allowed",
      (f) => {
        f.control.run.attempt = f.runs[0].run_attempt = 2;
        f.jobs.set(jobsPath(current.runId, 2), [job(current.runId, 2, null)]);
        f.jobs.get(jobsPath(current.runId, 1))[0].name =
          "Voice audio offline list";
      },
    ],
  ]) {
    const f = fixture();
    change(f);
    await refused(f, reason);
  }
});

test("a fragment of the skipped steps or a settlement during execution cannot release a hold", async () => {
  const f = fixture();
  const prior = f.past(1, { settled: 0, conclusion: "failure" });
  prior.steps = [{ ...guardFailure()[6], number: 1 }];
  await refused(f, "ledger_unverified");
  prior.steps = guardFailure();
  prior.steps[6].completed_at = validFrom;
  await refused(f, "ledger_unverified");
  const running = fixture();
  running.past(1, { settled: USD, conclusion: null });
  await refused(running, "ledger_unverified");
});

test("a stale GitHub response, truncated storage snapshot or ambiguous workflow change is not an empty ledger", async () => {
  const f = fixture();
  const { get } = f.sources;
  f.sources.get = async (...args) => {
    const response = await get(...args);
    response.headers.set("date", new Date(validFrom).toUTCString());
    return response;
  };
  await refused(f, "ledger_stale");
  f.sources.get = get;
  f.runs.push(manual(23));
  f.jobs.set(jobsPath(23, 1), [
    { ...job(23, 1, "failure"), name: "D2 renamed" },
  ]);
  await refused(f, "github_read_failed");
  const partial = fixture();
  partial.sources.readRecords = () => ({
    rows: [],
    totalCount: 0,
    readAt: now,
    next: "unread",
  });
  await refused(partial, "ledger_unverified");
});
