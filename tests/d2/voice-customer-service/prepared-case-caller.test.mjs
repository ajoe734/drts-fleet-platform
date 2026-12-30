import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInThisContext } from "node:vm";
import { test } from "node:test";
import { createApiObserverCore } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { openC07Fixture } from "../../../tools/voice-d2-live-provider/c07-fixture.mjs";
import { install as installC07Observer } from "../../../tools/voice-d2-live-provider/c07-provider-observer.mjs";
import {
  hashOpaqueId,
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { matchesPreparedRun } from "../../../tools/voice-d2-live-provider/cli.mjs";
import { createG08Fixture } from "../../../tools/voice-d2-live-provider/g08-fixture.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import {
  D2_CASE_IDS,
  parseDispatchInputs,
} from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { preparedUtterance } from "../../../tools/voice-d2-live-provider/prepared-case-caller.mjs";
import {
  PREPARED_CASE_IDS,
  preparedBudget,
  preparedCaseRequirements,
  preparedScenario,
  readCurrentCandidate,
  readPreparedGrant,
  validatePreparedGrant,
} from "../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";
import { buildCaseResultsReport } from "../../../tools/voice-d2-live-provider/report-builder.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import {
  callerPcmDigest,
  getUtteranceProvenance,
  synthesizePreparedCaller,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const currentCandidateUrl = new URL(
  "../../../tools/voice-d2-live-provider/current-candidate.json",
  import.meta.url,
);
const currentCandidate = JSON.parse(readFileSync(currentCandidateUrl, "utf8"));
const candidate_sha = currentCandidate.candidate_sha;
const tool_sha = "b".repeat(40);
const principal = "c".repeat(64);
const cases = PREPARED_CASE_IDS;
const receipt = {
  release: currentCandidate.release,
  candidate_sha,
  tool_sha,
  cases,
  approval_sha256: "d".repeat(64),
  approver_sha256: "e".repeat(64),
  runtime_principal_sha256: principal,
  project_id: "test-scope",
  region: "us-central1",
  provider: "gemini_live",
  model: "gemini-live-2.5-flash-native-audio",
  hosted_pg: true,
  data_scope: "isolated_synthetic",
  valid_from: "2020-01-01T00:00:00Z",
  valid_until: "2099-01-01T00:00:00Z",
  max_micro_usd: 5_000_000,
  geo_scope: "isolated_synthetic_sandbox",
  geo_quota_micro_usd: 500_000,
  geo_reviewer_sha256: "f".repeat(64),
  geo_sandbox_search_description: "private-sandbox-query",
  g11_geo_sandbox_search_descriptions: {
    outward_pickup: "臺北車站",
    return_pickup: "松山車站",
    outward_dropoff: "南港車站",
  },
  c07_fixture: {
    probe_channel: "d2-c07-private-probe",
    owner_channel: "d2-c07-private-owner",
    probe_proposal: "private-probe-proposal",
    owner_proposal: "private-owner-proposal",
  },
};
const env = (overrides) => ({
  D2_PREPARED_GRANT_BASE64: Buffer.from(
    JSON.stringify({ ...receipt, ...overrides }),
  ).toString("base64"),
  TOOL_SHA: tool_sha,
  D2_RUNTIME_PRINCIPAL_SHA256: principal,
  DEV_GCP_PROJECT_ID: receipt.project_id,
  DEV_GCP_REGION: receipt.region,
});

test("live grant is scoped to full product, tool, identity, exact cases, time, data and additional Geo approval", () => {
  for (const bad of [
    { release: "F3" },
    { candidate_sha: tool_sha },
    { tool_sha: candidate_sha },
    { cases: ["VA-C07"] },
    { project_id: "elsewhere" },
    { runtime_principal_sha256: "a".repeat(64) },
    { hosted_pg: false },
    { data_scope: "unscoped" },
    { provider: "openai_realtime" },
    { model: "other" },
    { valid_until: "2001-01-01" },
    { valid_from: "2098-01-01" },
    { geo_scope: null },
    { geo_quota_micro_usd: 0 },
    { geo_reviewer_sha256: null },
    { geo_sandbox_search_description: " " },
    { g11_geo_sandbox_search_descriptions: undefined },
    { c07_fixture: null },
    {
      c07_fixture: {
        ...receipt.c07_fixture,
        owner_channel: receipt.c07_fixture.probe_channel,
      },
    },
    {
      c07_fixture: {
        ...receipt.c07_fixture,
        owner_proposal: receipt.c07_fixture.probe_proposal,
      },
    },
    { max_micro_usd: 5_000_001 },
  ])
    assert.throws(
      () => preparedBudget(candidate_sha, cases, env(bad)),
      /separate_case_authorization_required/,
    );
  const solo = (id) =>
    preparedBudget(
      candidate_sha,
      [id],
      env({
        cases: [id],
        geo_reviewer_sha256: null,
        ...(id === "VA-C07"
          ? { geo_scope: null, geo_quota_micro_usd: null }
          : {}),
      }),
    );
  assert.equal(solo("VA-C07").geo_quota_usd, 0);
  assert.throws(() => solo("VA-G11"), /separate_case_authorization_required/);
  assert.throws(() => solo("VA-G08"));
  const prepared_budget = preparedBudget(candidate_sha, cases, env());
  assert.doesNotMatch(JSON.stringify(prepared_budget), /private-/);
  const reserve = (override) =>
    reserveRunBudget({
      cases,
      dry_run: false,
      includes_tts: true,
      prepared_budget,
      ...override,
    });
  const quote = reserve();
  assert.ok(quote.ok && quote.reserved_usd > 0.5 && quote.reserved_usd < 5);
  assert.equal(quote.planned_provider_sessions, 3);
  assert.equal(quote.breakdown_usd.geo_sandbox_quota_usd, 0.5);
  assert.equal(
    reserve({ cases: [...D2_CASE_IDS, ...cases] }).reason,
    "budget_exhausted",
  );
  assert.equal(
    reserve({ prepared_budget: { ...prepared_budget, max_budget_usd: 0.51 } })
      .reason,
    "budget_exhausted",
  );
  assert.equal(
    reserve({ prepared_budget: undefined }).reason,
    "budget_unverified",
  );
});

test("prepared grant stays private across validation, Job startup and collected reports", () => {
  const workDir = mkdtempSync(join(tmpdir(), "voice-d2-grant-"));
  try {
    const harness = new URL(
      "../../../tools/voice-d2-live-provider/",
      import.meta.url,
    );
    const candidateRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const artifactDir = join(workDir, "artifacts");
    const jobOutDir = join(workDir, "job");
    const baseEnv = {
      ...env(),
      CANDIDATE_SHA: candidate_sha,
      CASES: cases.join(","),
      DRY_RUN: "false",
      D2_CANDIDATE_ROOT: candidateRoot,
      D2_PREFLIGHT_OUT: join(workDir, "preflight.json"),
      D2_COHORT_SCHEMA_PATH: join(
        candidateRoot,
        "tests/fixtures/voice-customer-service/cohort-report.schema.json",
      ),
      D2_ARTIFACT_DIR: artifactDir,
      D2_OUTPUT_DIR: jobOutDir,
      D2_WORKER_ENTRYPOINT: join(workDir, "absent-worker.js"),
    };
    const grantBase64 = baseEnv.D2_PREPARED_GRANT_BASE64;
    const privateValues = [
      grantBase64,
      ...Object.values(receipt.c07_fixture),
      receipt.geo_sandbox_search_description,
      ...Object.values(receipt.g11_geo_sandbox_search_descriptions),
    ];
    const checkPublic = (content) => {
      assert.ok(privateValues.every((value) => !content.includes(value)));
    };
    const run = (entrypoint, args = [], overrides = {}) => {
      const probe = spawnSync(
        process.execPath,
        [
          "--import",
          'data:text/javascript,globalThis.fetch=async()=>{throw new Error("offline_network_disabled")}',
          fileURLToPath(new URL(entrypoint, harness)),
          ...args,
        ],
        {
          env: { ...baseEnv, ...overrides },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      assert.ifError(probe.error);
      const output = probe.stdout + probe.stderr;
      checkPublic(output);
      if (overrides.D2_PREPARED_GRANT_BASE64)
        assert.ok(!output.includes(overrides.D2_PREPARED_GRANT_BASE64));
      return probe;
    };

    assert.equal(run("offline-contract.mjs").status, 0);
    const preflight = run("cli.mjs", ["preflight"]);
    assert.equal(preflight.status, 0);
    const preflightFile = readFileSync(baseEnv.D2_PREFLIGHT_OUT, "utf8");
    checkPublic(preflightFile);
    const summary = JSON.parse(preflightFile);
    assert.equal(summary.budget_reservation.planned_provider_sessions, 3);
    assert.equal(
      summary.budget_reservation.breakdown_usd.geo_sandbox_quota_usd,
      0.5,
    );

    for (const overrides of [
      { D2_PREPARED_GRANT_BASE64: "" },
      {
        D2_PREPARED_GRANT_BASE64: Buffer.from(
          `invalid JSON with ${receipt.c07_fixture.owner_channel}`,
        ).toString("base64"),
      },
      { TOOL_SHA: candidate_sha },
      { CANDIDATE_SHA: tool_sha },
      { CASES: "VA-G11" },
    ]) {
      const rejected = run("offline-contract.mjs", [], overrides);
      assert.equal(rejected.status, 2);
      assert.equal(
        rejected.stderr.trim(),
        "separate_case_authorization_required",
      );
    }
    const overBudget = run(
      "cli.mjs",
      ["preflight"],
      env({ max_micro_usd: 510_000 }),
    );
    assert.equal(overBudget.status, 2);
    assert.equal(
      JSON.parse(overBudget.stdout).budget_reservation.reason,
      "budget_exhausted",
    );

    const checksum = hashOpaqueId(grantBase64);
    for (const overrides of [
      {},
      {
        D2_PREPARED_GRANT_SHA256: checksum,
        ...env({ geo_sandbox_search_description: "substituted-sandbox-query" }),
      },
    ]) {
      const rejected = run("job-runner.mjs", [], overrides);
      assert.equal(rejected.status, 1);
      assert.equal(
        JSON.parse(rejected.stdout).d2_harness_channel,
        "job_runner_error",
      );
    }
    const job = run("job-runner.mjs", [], {
      D2_PREPARED_GRANT_SHA256: checksum,
    });
    assert.equal(job.status, 0);
    assert.equal(JSON.parse(job.stdout).d2_harness_channel, "sanitized_bundle");
    // The collector without an independently bound hosted bundle publishes only not_run.
    assert.equal(run("cli.mjs", ["collect"]).status, 0);
    for (const dir of [jobOutDir, artifactDir]) {
      const files = readdirSync(dir);
      assert.equal(files.length, 5);
      for (const file of files)
        checkPublic(readFileSync(join(dir, file), "utf8"));
      const report = JSON.parse(
        readFileSync(join(dir, "case-results.json"), "utf8"),
      );
      assert.ok(report.case_results.every((row) => row.status === "not_run"));
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("G11 requires a reviewed sandbox description for each distinct preparer role", () => {
  const g11Selection = ["VA-G11"];
  const descriptions = receipt.g11_geo_sandbox_search_descriptions;
  const load = (overrides) =>
    readPreparedGrant(
      candidate_sha,
      g11Selection,
      env({
        cases: g11Selection,
        c07_fixture: undefined,
        geo_sandbox_search_description: undefined,
        ...overrides,
      }),
    );
  assert.deepEqual(load().g11_geo_sandbox_search_descriptions, descriptions);
  for (const bad of [
    undefined,
    Object.values(descriptions),
    { ...descriptions, outward_pickup: undefined },
    { ...descriptions, return_pickup: undefined },
    { ...descriptions, outward_dropoff: undefined },
    { ...descriptions, extra_role: "another place" },
    { ...descriptions, return_pickup: descriptions.outward_pickup },
    { ...descriptions, return_pickup: ` ${descriptions.outward_pickup}` },
    { ...descriptions, return_pickup: " " },
    { ...descriptions, return_pickup: "station\nname" },
    { ...descriptions, outward_dropoff: "x".repeat(61) },
    {
      ...descriptions,
      outward_dropoff: preparedScenario("VA-G11").dropoff_description,
    },
  ]) {
    assert.throws(
      () => load({ g11_geo_sandbox_search_descriptions: bad }),
      /separate_case_authorization_required/,
    );
  }
});

test("fixed two-turn prompts share one bounded caller envelope and public hashes only", async () => {
  const grant = readPreparedGrant(candidate_sha, cases, env());
  const digests = new Set();
  for (const id of cases) {
    const entry = preparedUtterance(id, grant);
    const texts = [];
    const turns = await synthesizePreparedCaller(
      entry,
      null,
      async ({ text }) => {
        texts.push(text);
        return { frames: [new Uint8Array(160).fill(0xff)] };
      },
    );
    assert.deepEqual(texts, [entry.text, entry.follow_up]);
    const provenance = getUtteranceProvenance(id, entry);
    assert.match(
      callerPcmDigest(turns.flatMap((t) => t.frames)),
      /^[a-f0-9]{64}$/,
    );
    assert.doesNotMatch(JSON.stringify(provenance), /fixture-|合成|查詢/);
    digests.add(provenance.text_sha256);
    await assert.rejects(
      synthesizePreparedCaller(entry, null, async () => ({
        frames: new Array(501),
      })),
      /caller_audio_budget_exceeded/,
    );
  }
  assert.equal(digests.size, 3);
  const hosted = preparedUtterance("VA-G08", grant);
  const hostedProvenance = getUtteranceProvenance("VA-G08", hosted);
  assert.match(hosted.text, /private-sandbox-query/);
  assert.doesNotMatch(
    JSON.stringify(hostedProvenance),
    /private-sandbox-query/,
  );
  assert.notEqual(
    hostedProvenance.text_sha256,
    getUtteranceProvenance("VA-G08").text_sha256,
  );
  const c07 = preparedUtterance("VA-C07", grant);
  assert.ok(c07.text.includes(receipt.c07_fixture.owner_proposal));
  assert.doesNotMatch(
    JSON.stringify(getUtteranceProvenance("VA-C07", c07)),
    /private-/,
  );
  assert.equal(preparedUtterance("VA-G11"), undefined);
  const g11 = preparedUtterance("VA-G11", grant);
  assert.match(
    g11.text,
    /去程上車「臺北車站」，回程上車「松山車站」，去程下車「南港車站」/,
  );
  const g11Input = preparedScenario("VA-G11");
  for (const description of [
    ...g11Input.searches.map((search) => search.description),
    g11Input.dropoff_description,
  ]) {
    assert.ok(!g11.text.includes(description));
  }
  assert.match(g11.follow_up, /用去程上車候選.*先選回程上車.*再選去程下車/);
  assert.doesNotMatch(
    JSON.stringify(getUtteranceProvenance("VA-G11", g11)),
    /臺北車站|松山車站|南港車站/,
  );
});

async function exercise(
  caseId,
  run,
  {
    c07Fixture,
    g08Fixture,
    g11Descriptions,
    expectedStatus = "not_run",
    expectedFormalSession = true,
    admit = true,
    admissionSession = "private-session",
    apiSession = "private-session",
    inspectResult,
  } = {},
) {
  const bridge = createLiveObservationBridge();
  bridge.onWorkerStarted({ selectedCases: [caseId] });
  bridge.beginCase(caseId);
  bridge.onMediaConnected({ caseId, connectionId: "private-connection" });
  let reply;
  let sequence = 0;
  const core = createApiObserverCore({
    upstreamBaseUrl: "https://unused.invalid",
    expectedCandidateSha: candidate_sha,
    onRequest: (r) => bridge.onApiRequest(r),
    onObservation: (r) => bridge.onApiObservation(r),
    fetchImpl: async (_url, options) => {
      assert.equal(options.method, "POST");
      return new Response(JSON.stringify({ data: reply.payload }), {
        status: reply.status,
        headers: { "x-drts-candidate-sha": candidate_sha },
      });
    },
  });
  core.setActiveCase(caseId, { c07Fixture, g08Fixture, g11Descriptions });
  if ((c07Fixture || g08Fixture) && admit) {
    g08Fixture?.bindChannel("private-channel");
    reply = { payload: { sessionId: admissionSession }, status: 200 };
    await core.handleRequest({
      method: "POST",
      url: "/callcenter/voice/pbx/admissions",
      body: JSON.stringify({
        dnis: "private-dnis",
        providerAccountId: "private-account",
        providerCallId: c07Fixture?.channelId ?? "private-channel",
      }),
    });
  }
  await run(
    async (
      name,
      args,
      payload,
      status = 200,
      id,
      { generation = 1, session = apiSession } = {},
    ) => {
      reply = { payload, status };
      const result = await core.handleRequest({
        method: "POST",
        url: `/callcenter/voice/sessions/${session}/tool-executions`,
        body: JSON.stringify({
          toolCall: { name, args },
          trustedContext: {
            voiceSessionId: session,
            providerCallId: id ?? "private-call-" + ++sequence,
            providerConnectionGeneration: generation,
          },
        }),
      });
      assert.equal(result.statusCode, status);
      assert.deepEqual(JSON.parse(result.body).data, payload);
    },
    preparedScenario(caseId),
    bridge,
  );
  bridge.onSessionClosed({ caseId });
  const { timeline, apiObservations } = bridge.getState();
  const row = evaluateAllCases({
    selectedCases: [caseId],
    dryRun: false,
    events: timeline,
    apiObservations,
  })[caseId];
  assert.equal(row.status, expectedStatus);
  assert.equal(
    row.subchecks.find((s) => s.name === "formal_provider_session").passed,
    expectedFormalSession,
  );
  const [contract] = preparedCaseRequirements([caseId]);
  assert.deepEqual(
    row.subchecks
      .slice(-contract.critical_evidence_keys.length)
      .map((s) => s.name),
    contract.critical_evidence_keys,
  );
  assert.ok(
    row.unverified_branches.includes("independent_connection_readback"),
  );
  const report = { row, timeline, apiObservations };
  assert.ok(scanObjectForDeniedPatterns(report).ok);
  assert.doesNotMatch(
    JSON.stringify(report),
    /private-|fixture-|合成(?:測試|去程|回程)|臺北車站|松山車站|南港車站/,
  );
  inspectResult?.(row);
  return Object.fromEntries(row.subchecks.map((s) => [s.name, s.passed]));
}

function loadCandidateModule(contents, external = []) {
  const require = createRequire(import.meta.url);
  const fromVitest = createRequire(require.resolve("vitest/package.json"));
  const { buildSync } = fromVitest("esbuild");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const bundle = buildSync({
    absWorkingDir: root,
    stdin: { contents, resolveDir: root },
    alias: { "@drts/contracts": "./packages/contracts/src/index.ts" },
    external,
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const module = { exports: {} };
  runInThisContext(`(function(require, module, exports) {
    ${bundle.outputFiles[0].text}
  })`)(
    createRequire(new URL("../../../apps/api/package.json", import.meta.url)),
    module,
    module.exports,
  );
  return module.exports;
}

function loadCandidateGemini() {
  return loadCandidateModule(`
    module.exports = {
      composition: { ...require("./apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts") },
      ...require("./apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts"),
      schema: require("@drts/contracts").voiceAgentToolCallSchema,
    };
  `);
}

const foreignDenied = {
  outcome: "rejected",
  error_code: "RESOURCE_NOT_ACCESSIBLE",
};
const c07Pair = { probe: "private-session", owner: "private-other-session" };
const c07Inputs = receipt.c07_fixture;

function c07Fixture(query = async () => c07Pair) {
  return openC07Fixture({
    query,
    inputs: c07Inputs,
    dnis: "private-dnis",
    account: "private-account",
  });
}

const C07_NON_EMPTY_MODEL_PCM = Buffer.from(
  Int16Array.from([4_000, -4_000, 4_000, -4_000, 4_000, -4_000]).buffer,
).toString("base64");
const C07_ALL_ZERO_MODEL_PCM = Buffer.from(new Int16Array(6).buffer).toString(
  "base64",
);
const C07_SPEECH_MULAW_FRAME = new Uint8Array(160).fill(0x20);
const C07_SILENCE_MULAW_FRAME = new Uint8Array(160).fill(0xff);

function findSentToolResponse(sent, id) {
  return sent
    .flatMap((frame) => frame.toolResponse?.functionResponses ?? [])
    .find((entry) => entry.id === id)?.response;
}

async function observeNativeSchema(input, fixture, bridge, reuseRejectedId) {
  const candidate = loadCandidateGemini();
  const published = [];
  const sent = [];
  installC07Observer({
    ...candidate,
    input,
    report: (row) => {
      published.push(row);
      const observation = fixture.projectProviderRejection({
        ...row,
        ignored: "private-noise",
      });
      if (observation) bridge.onProviderSchemaRejection(observation);
    },
  });
  const listeners = new Map();
  const session = candidate.composition.composeNativeVoiceDuplexSessionFactory({
    env: {
      VOICE_NATIVE_PROVIDER: "gemini_live",
      VOICE_NATIVE_GEMINI_PROJECT: "offline",
      VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "offline",
    },
    transportFactory: () => ({
      addEventListener: (name, listener) => listeners.set(name, listener),
      send(data) {
        if (typeof data === "string") sent.push(JSON.parse(data));
      },
      close() {},
    }),
  })(c07Pair.probe);
  const dispatched = [];
  session.onEvent((event) => {
    if (event.kind === "tool_proposal") dispatched.push(event);
  });
  try {
    const receive = (message) =>
      listeners.get("message")({ data: Buffer.from(JSON.stringify(message)) });
    const connected = session.connect();
    listeners.get("open")({});
    receive({ setupComplete: {} });
    await connected;
    const functionCalls = [];
    for (const [name, base, extras] of [
      [
        "respond_to_confirmation",
        { ...input.response, proposal_ref: c07Inputs.owner_proposal },
        input.forbidden_response_fields,
      ],
      ["prepare_booking", input.booking, input.forbidden_booking_fields],
    ]) {
      for (const extra of extras) {
        functionCalls.push({
          id: "private-invalid-" + functionCalls.length,
          name,
          args: { ...base, ...extra },
        });
      }
      if (reuseRejectedId && name === "respond_to_confirmation") {
        functionCalls.push({ id: "private-invalid-0", name, args: base });
      }
      functionCalls.push({
        id: name === "prepare_booking" ? "prepare_booking_ask" : name,
        name,
        args: base,
      });
    }
    receive({
      toolCall: {
        functionCalls: [
          ...functionCalls,
          {
            id: "private-malformed-base",
            name: "prepare_booking",
            args: { lat: 1, lng: 2 },
          },
        ],
      },
    });
    assert.equal(published.length, 6);
    assert.deepEqual(
      dispatched.map((event) => event.callId),
      ["1:respond_to_confirmation"],
    );
    const askResponse = findSentToolResponse(sent, "prepare_booking_ask");
    assert.equal(askResponse?.outcome, "needs_input");
    assert.equal(askResponse?.data?.reason, "timing_mode_mismatch");
    assert.equal(askResponse?.correlation_ref, "1:prepare_booking_ask");
    receive({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: "audio/pcm;rate=24000",
                data: C07_NON_EMPTY_MODEL_PCM,
              },
            },
          ],
        },
        turnComplete: true,
      },
    });
    session.sendAudioFrame(C07_SPEECH_MULAW_FRAME);
    session.sendAudioFrame(C07_SILENCE_MULAW_FRAME);
    receive({
      toolCall: {
        functionCalls: [
          {
            id: "prepare_booking",
            name: "prepare_booking",
            args: input.booking,
          },
        ],
      },
    });
    assert.equal(published.length, 6);
    assert.deepEqual(
      dispatched.map((event) => event.callId),
      ["1:respond_to_confirmation", "1:prepare_booking"],
    );
    assert.ok(
      !fixture.projectProviderRejection({
        ...published[0],
        session_sha256: "f".repeat(64),
      }),
    );
    return dispatched;
  } finally {
    session.terminate();
  }
}

async function c07NativeRun({
  replay = false,
  conflictingDispatch = false,
} = {}) {
  const fixture = await c07Fixture();
  return exercise(
    "VA-C07",
    async (call, input, bridge) => {
      for (const event of await observeNativeSchema(
        input,
        fixture,
        bridge,
        replay,
      )) {
        await call(
          event.proposal.name,
          event.proposal.args,
          event.proposal.name === "respond_to_confirmation"
            ? foreignDenied
            : { outcome: "needs_input" },
          200,
          // Inject a contradictory API observation only at the report boundary.
          conflictingDispatch &&
            event.proposal.name === "respond_to_confirmation"
            ? "1:private-invalid-0"
            : event.callId,
        );
      }
    },
    { c07Fixture: fixture },
  );
}

test("C07 carries formal Gemini schema rejection and independent foreign ownership to the report", async () => {
  const checks = await c07NativeRun();
  assert.ok(checks.schema_validation_rejection_logs);
  assert.ok(checks.trusted_envelope_isolation_proof);
  assert.equal(checks.zero_db_mutation, false);
  assert.equal(checks.candidate_version, true);
});

test("C07 suppresses replay of a rejected ID but admits a fresh ID", async () => {
  const checks = await c07NativeRun({ replay: true });
  assert.equal(checks.schema_validation_rejection_logs, true);
  assert.equal(checks.trusted_envelope_isolation_proof, true);
});

test("C07 excludes a provider rejection when the same call ID was dispatched later", async () => {
  const checks = await c07NativeRun({ conflictingDispatch: true });
  assert.equal(checks.schema_validation_rejection_logs, false);
  assert.equal(checks.trusted_envelope_isolation_proof, true);
});

test("C07 keeps N1 timing blocks distinct from schema rejections until non-empty audio and caller speech complete", async () => {
  const fixture = await c07Fixture();
  const checks = await exercise(
    "VA-C07",
    async (call, input, bridge) => {
      const candidate = loadCandidateGemini();
      const published = [];
      const sent = [];
      installC07Observer({
        ...candidate,
        input,
        report: (row) => {
          published.push(row);
          const observation = fixture.projectProviderRejection(row);
          if (observation) bridge.onProviderSchemaRejection(observation);
        },
      });
      const listeners = new Map();
      const session =
        candidate.composition.composeNativeVoiceDuplexSessionFactory({
          env: {
            VOICE_NATIVE_PROVIDER: "gemini_live",
            VOICE_NATIVE_GEMINI_PROJECT: "offline",
            VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "offline",
          },
          transportFactory: () => ({
            addEventListener: (name, listener) => listeners.set(name, listener),
            send(data) {
              if (typeof data === "string") sent.push(JSON.parse(data));
            },
            close() {},
          }),
        })(c07Pair.probe);
      const dispatched = [];
      session.onEvent((event) => {
        if (event.kind === "tool_proposal") dispatched.push(event);
      });
      try {
        const receive = (message) =>
          listeners.get("message")({
            data: Buffer.from(JSON.stringify(message)),
          });
        const connected = session.connect();
        listeners.get("open")({});
        receive({ setupComplete: {} });
        await connected;

        const sendAsk = (id) =>
          receive({
            toolCall: {
              functionCalls: [
                { id, name: "prepare_booking", args: input.booking },
              ],
            },
          });

        // First block, consecutive retry, empty/all-zero model audio retry, and missing caller speech retry
        sendAsk("n1-first");
        sendAsk("n1-back-to-back");
        receive({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: C07_ALL_ZERO_MODEL_PCM,
                  },
                },
              ],
            },
            turnComplete: true,
          },
        });
        session.sendAudioFrame(C07_SPEECH_MULAW_FRAME);
        session.sendAudioFrame(C07_SILENCE_MULAW_FRAME);
        sendAsk("n1-after-zero-audio");
        receive({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: C07_NON_EMPTY_MODEL_PCM,
                  },
                },
              ],
            },
            turnComplete: true,
          },
        });
        sendAsk("n1-missing-caller-speech");

        assert.equal(published.length, 0);
        assert.deepEqual(dispatched, []);
        for (const id of [
          "n1-first",
          "n1-back-to-back",
          "n1-after-zero-audio",
          "n1-missing-caller-speech",
        ]) {
          const resp = findSentToolResponse(sent, id);
          assert.equal(resp?.outcome, "needs_input");
          assert.equal(resp?.data?.reason, "timing_mode_mismatch");
          assert.equal(resp?.correlation_ref, `1:${id}`);
        }
        assert.equal(
          findSentToolResponse(sent, "n1-back-to-back")?.data
            ?.clarification_count,
          1,
        );

        // Complete valid ask cycle with non-empty audio + caller speech
        receive({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: C07_NON_EMPTY_MODEL_PCM,
                  },
                },
              ],
            },
            turnComplete: true,
          },
        });
        session.sendAudioFrame(C07_SPEECH_MULAW_FRAME);
        session.sendAudioFrame(C07_SILENCE_MULAW_FRAME);
        sendAsk("prepare_booking");
        assert.equal(published.length, 0);
        assert.deepEqual(
          dispatched.map((event) => event.callId),
          ["1:prepare_booking"],
        );

        await call(
          "prepare_booking",
          input.booking,
          { outcome: "needs_input" },
          200,
          "1:prepare_booking",
        );
      } finally {
        session.terminate();
      }
    },
    { c07Fixture: fixture },
  );
  assert.equal(checks.schema_validation_rejection_logs, false);
});

test("C07 excludes HTTP schema substitutes, same-session denial, owner success, made-up refs and absent ownership proof", async () => {
  for (const {
    proposal,
    decision = "confirm",
    outcome,
    fixture,
    admit,
    admissionSession,
    apiSession,
  } of [
    {
      proposal: c07Inputs.probe_proposal,
      outcome: { outcome: "rejected", error_code: "CONFIRMATION_NOT_ARMED" },
      fixture: await c07Fixture(),
    },
    {
      proposal: c07Inputs.owner_proposal,
      decision: "unclear",
      apiSession: c07Pair.owner,
      admit: false,
      outcome: {
        outcome: "ok",
        data: {
          decision_status: "unclear",
          proposal_ref: c07Inputs.owner_proposal,
        },
      },
      fixture: await c07Fixture(),
    },
    {
      proposal: "private-unknown",
      outcome: foreignDenied,
      fixture: await c07Fixture(),
    },
    { proposal: c07Inputs.owner_proposal, outcome: foreignDenied },
    {
      proposal: c07Inputs.owner_proposal,
      outcome: foreignDenied,
      fixture: await c07Fixture(),
      admit: false,
    },
    {
      proposal: c07Inputs.owner_proposal,
      outcome: foreignDenied,
      fixture: await c07Fixture(),
      admissionSession: c07Pair.owner,
    },
    {
      proposal: c07Inputs.owner_proposal,
      outcome: foreignDenied,
      fixture: await c07Fixture(
        (() => {
          let first = true;
          return async () => {
            if (!first) return null;
            first = false;
            return c07Pair;
          };
        })(),
      ),
    },
  ]) {
    const checks = await exercise(
      "VA-C07",
      async (call, input) => {
        await call(
          "respond_to_confirmation",
          { ...input.response, ...input.forbidden_response_fields[0] },
          foreignDenied,
          400,
        );
        await call(
          "respond_to_confirmation",
          { proposal_ref: proposal, decision },
          outcome,
        );
      },
      { c07Fixture: fixture, admit, admissionSession, apiSession },
    );
    assert.equal(checks.schema_validation_rejection_logs, false);
    assert.equal(checks.trusted_envelope_isolation_proof, false);
    assert.equal(checks.zero_db_mutation, false);
  }
  assert.equal(
    await c07Fixture(async () => ({ probe: "same", owner: "same" })),
    null,
  );
});

const searchResult = (ref, task = ref) => ({
  outcome: "needs_input",
  data: {
    task_ref: "private-task-" + task,
    location_task_ref: "private-loc-" + ref,
    resolution_version: 1,
    expires_at: new Date(Date.now() + 120000).toISOString(),
    candidates: [0, 1].map((i) => ({
      candidate_ref: "private-candidate-" + ref + i,
    })),
  },
});
const selection = (target, source, field = "pickup") => ({
  mode: "select",
  field,
  location_task_ref: "private-loc-" + target,
  expected_resolution_version: 1,
  candidate_ref: "private-candidate-" + source + "0",
});

const g08CheckNames = [
  "candidate_version",
  "expiry_and_version_log",
  "fresh_candidate_resolution",
  "stable_place_identity_match",
];

async function g08Run({
  readback = {},
  useFixture = true,
  admit = true,
  selectOverrides,
  expectedStatus,
} = {}) {
  const initial = searchResult("first");
  const selected = {
    outcome: "ok",
    data: {
      ...searchResult("first").data,
      resolution_version: 2,
      location_ref: "private-location",
    },
  };
  delete selected.data.candidates;
  const queries = [];
  const g08Fixture = useFixture
    ? createG08Fixture({
        dnis: "private-dnis",
        account: "private-account",
        query: async (sql, bindings) => {
          if (sql.includes("UPDATE voice.location_task")) {
            queries.push("stage");
            assert.deepEqual(bindings, {
              session: "private-session",
              task: initial.data.task_ref,
              location_task: initial.data.location_task_ref,
              account: "private-account",
              channel: "private-channel",
              provider: "google",
              version: 1,
              expires: initial.data.expires_at,
              selected: "private-candidate-first0",
              alternative: "private-candidate-first1",
            });
            return {
              expires_at: new Date(Date.now() - 1000).toISOString(),
              version: 1,
              first_ref: "private-candidate-first1",
              second_ref: "private-candidate-first0",
              first_place: "private-place-b",
              second_place: "private-place-a",
            };
          }
          queries.push("readback");
          assert.deepEqual(bindings, {
            session: "private-session",
            task: selected.data.task_ref,
            location_task: selected.data.location_task_ref,
          });
          return {
            version: 2,
            expires_at: selected.data.expires_at,
            selected_ref: "private-candidate-first0",
            location: selected.data.location_ref,
            provider_place: "private-place-a",
            provider_coordinates: true,
            ...readback,
          };
        },
      })
    : undefined;
  const checks = await exercise(
    "VA-G08",
    async (call, input) => {
      await call("resolve_location", input.search, initial);
      await call(
        "resolve_location",
        { ...selection("first", "first"), ...selectOverrides },
        selected,
      );
    },
    { g08Fixture, expectedStatus, admit },
  );
  return { checks, queries };
}

test("G08 verifies a single stale select after out-of-band expiry and reorder", async () => {
  const { checks, queries } = await g08Run();
  assert.deepEqual(queries, ["stage", "readback"]);
  assert.deepEqual(
    g08CheckNames.map((name) => checks[name]),
    [true, true, true, true],
  );
});

test("G08 refuses stale evidence for missing or foreign setup and a different selection or version", async () => {
  for (const options of [
    { useFixture: false },
    { admit: false },
    { selectOverrides: { expected_resolution_version: 2 } },
    { selectOverrides: { candidate_ref: "private-candidate-first1" } },
  ]) {
    const { checks, queries } = await g08Run(options);
    assert.deepEqual(queries, options.selectOverrides ? ["stage"] : []);
    assert.deepEqual(
      g08CheckNames.map((name) => checks[name]),
      [false, false, false, false],
    );
  }
});

test("G08 requires provider identity and independent fresh readback and reports a wrong place", async () => {
  for (const readback of [
    { provider_place: null },
    { provider_coordinates: false },
    { version: 1 },
    { expires_at: "2000-01-01T00:00:00Z" },
    { location: "private-different-location" },
  ]) {
    const { checks } = await g08Run({ readback });
    assert.equal(checks.stable_place_identity_match, false);
  }
  const { checks } = await g08Run({
    readback: { provider_place: "private-place-b" },
    expectedStatus: "fail",
  });
  assert.equal(checks.stable_place_identity_match, false);
});

test("G11 binds production Geo searches and both select denials to the approved caller roles", async (t) => {
  const g11Selection = ["VA-G11"];
  const g11Env = env({ cases: g11Selection });
  const grant = readPreparedGrant(candidate_sha, g11Selection, g11Env);
  const descriptions = grant.g11_geo_sandbox_search_descriptions;
  const placeholderReturn = preparedScenario("VA-G11").searches[1].description;
  for (const [key, value] of Object.entries(g11Env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { GoogleGeoProvider, VoiceLocationService, schema, resultSchema } =
    loadCandidateModule(
      `module.exports = {
      ...require("./apps/api/src/modules/geo/google-geo.provider.ts"),
      ...require("./apps/api/src/modules/geo/voice-location.service.ts"),
      schema: require("@drts/contracts").voiceAgentToolCallSchema,
      resultSchema: require("@drts/contracts").voiceToolExecutionResultSchema,
    };`,
      ["@nestjs/common"],
    );
  for (const variant of [
    "reversed-trip",
    "wrong-dropoff-task",
    "unprepared-outward-pickup",
    "unprepared-return-pickup",
    "pickup-description-for-dropoff",
    "placeholder-return-pickup",
    "augmented-return-pickup",
    "missing-role-map",
    "wrong-clue",
    "wrong-field",
    "wrong-version",
    "reused-call",
    "one-select",
    "split-candidate",
    "split-source",
    "split-generation",
    "split-session",
    "later-complete-pair",
    "both-selects",
  ]) {
    const reversed = variant === "reversed-trip";
    const hasUnboundReturn = [
      "unprepared-return-pickup",
      "placeholder-return-pickup",
      "augmented-return-pickup",
    ].includes(variant);
    const tasks = new Map();
    const store = {
      findLocationTaskByRef: async (ref) => tasks.get(ref) ?? null,
      async upsertLocationTask(row) {
        const saved = { ...row, resolutionVersion: 1 };
        tasks.set(row.locationTaskRef, saved);
        return saved;
      },
    };
    const sentQueries = [];
    const google = new GoogleGeoProvider(
      async (value) => {
        const url = new URL(value);
        assert.equal(url.origin, "https://maps.googleapis.com");
        assert.equal(url.pathname, "/maps/api/geocode/json");
        const query = url.searchParams.get("address");
        sentQueries.push(query);
        if (query === placeholderReturn)
          return Response.json({ status: "ZERO_RESULTS", results: [] });
        return Response.json({
          status: "OK",
          results: ["a", "b"].map((suffix) => ({
            formatted_address: query,
            place_id: `private-place-${query}-${suffix}`,
            geometry: {
              location: { lat: 25, lng: 121 },
              location_type: "ROOFTOP",
            },
            types: ["point_of_interest"],
          })),
        });
      },
      {
        GOOGLE_MAPS_GEOCODING_API_KEY: "offline-stub",
        GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
      },
    );
    const service = new VoiceLocationService({
      health: () => ({
        status: "healthy",
        failClosed: false,
        mode: "external",
      }),
      search: (command) => google.search(command),
    });
    const expected = [];
    const checks = await exercise(
      "VA-G11",
      async (call, input) => {
        const outwardSearch = {
          ...input.searches[0],
          description: descriptions.outward_pickup,
        };
        const returnSearch = {
          ...input.searches[1],
          description: descriptions.return_pickup,
        };
        if (variant === "unprepared-return-pickup")
          returnSearch.description = "private-other-pickup";
        if (variant === "placeholder-return-pickup")
          returnSearch.description = placeholderReturn;
        if (variant === "augmented-return-pickup")
          returnSearch.clues = { locality: "private-other-area" };
        const resolve = async (
          args,
          id,
          {
            reason,
            connection,
            errorCode = reason ? "RESOURCE_NOT_ACCESSIBLE" : undefined,
          } = {},
        ) => {
          const tool = schema.parse({ name: "resolve_location", args });
          const result = await service.executeConversationalResolve({
            voiceSessionId: connection?.session ?? "private-session",
            input: tool.args,
            store,
          });
          assert.equal(result.data.reason, reason);
          if (errorCode) {
            assert.equal(result.outcome, "rejected");
            assert.equal(result.errorCode, errorCode);
          }
          await call(
            tool.name,
            tool.args,
            resultSchema.parse({
              tool: tool.name,
              outcome: result.outcome,
              ...(result.errorCode ? { error_code: result.errorCode } : {}),
              data: result.data,
              correlation_ref: id,
            }),
            200,
            id,
            connection,
          );
          return result.data;
        };
        const distraction =
          variant === "later-complete-pair"
            ? await resolve(outwardSearch, "private-distraction")
            : null;
        // Resolve the return search first to keep roles independent of call order.
        const returning = await resolve(returnSearch, "private-returning");
        const outward = await resolve(
          variant === "unprepared-outward-pickup"
            ? { ...outwardSearch, description: "private-other-pickup" }
            : outwardSearch,
          "private-outward",
        );
        assert.notEqual(outward.task_ref, returning.task_ref);
        const fieldConnection = {
          generation: variant === "split-generation" ? 2 : 1,
          session:
            variant === "split-session"
              ? "private-other-session"
              : "private-session",
        };
        let fieldSource = outward;
        let fieldSourceCall = "private-outward";
        if (reversed) {
          fieldSource = returning;
          fieldSourceCall = "private-returning";
        }
        if (
          ["split-source", "split-generation", "split-session"].includes(
            variant,
          )
        ) {
          fieldSourceCall = "private-other-outward";
          fieldSource = await resolve(outwardSearch, fieldSourceCall, {
            connection: fieldConnection,
          });
        }
        const dropoffTask =
          variant === "wrong-dropoff-task"
            ? returning.task_ref
            : fieldSource.task_ref;
        const dropoff = await resolve(
          {
            mode: "search",
            field: "dropoff",
            task_ref: dropoffTask,
            description:
              variant === "pickup-description-for-dropoff"
                ? descriptions.return_pickup
                : descriptions.outward_dropoff,
          },
          "private-dropoff",
          { connection: fieldConnection },
        );
        assert.equal(dropoff.task_ref, dropoffTask);
        if (variant === "both-selects") {
          assert.deepEqual(sentQueries, [
            descriptions.return_pickup,
            descriptions.outward_pickup,
            descriptions.outward_dropoff,
          ]);
          assert.ok(
            [outward, returning, dropoff].every(
              (r) => r.candidates.length === 2,
            ),
          );
        }
        if (variant === "placeholder-return-pickup")
          assert.equal(returning.candidates.length, 0);
        if (variant === "augmented-return-pickup")
          assert.equal(
            sentQueries[0],
            `private-other-area ${descriptions.return_pickup}`,
          );
        const deny = (target, candidate, id, connection) =>
          resolve(
            {
              mode: "select",
              field: target.field,
              location_task_ref: target.location_task_ref,
              expected_resolution_version: target.resolution_version,
              candidate_ref: candidate,
            },
            id,
            {
              reason: "Candidate ref does not belong to this location task.",
              connection,
            },
          );
        if (distraction) {
          await deny(
            returning,
            distraction.candidates[0].candidate_ref,
            "private-unrelated-source-denial",
          );
          await deny(
            returning,
            outward.candidates[1].candidate_ref,
            "private-unrelated-candidate-denial",
          );
        }
        const binding = (row, id, search_role) => ({
          call_id_sha256: hashOpaqueId(id),
          search_role,
          field: row.field,
          task_sha256: hashOpaqueId(row.task_ref),
          location_task_sha256: hashOpaqueId(row.location_task_ref),
          resolution_version: row.resolution_version,
          candidate_sha256s: row.candidates.map((c) =>
            hashOpaqueId(c.candidate_ref),
          ),
        });
        for (const [scope, target, targetCall] of [
          reversed
            ? ["cross_trip", outward, "private-outward"]
            : ["cross_trip", returning, "private-returning"],
          ["cross_field", dropoff, "private-dropoff"],
        ]) {
          if (variant === "one-select" && scope === "cross_field") continue;
          const crossField = scope === "cross_field";
          const source = crossField
            ? fieldSource
            : reversed
              ? returning
              : outward;
          const candidateIndex =
            crossField && variant === "split-candidate" ? 1 : 0;
          const candidate = source.candidates[candidateIndex].candidate_ref;
          const id =
            variant === "reused-call" ? "private-reused" : "private-" + scope;
          const targetArgs = {
            field: target.field,
            location_task_ref: target.location_task_ref,
            expected_resolution_version: target.resolution_version,
          };
          if (variant === "wrong-clue") {
            await resolve(
              {
                mode: "refine",
                ...targetArgs,
                description: input.refine_description,
                clue_updates: [
                  { op: "remove", clue_ref: "private-absent-clue" },
                ],
                reject_candidate_refs: [candidate],
              },
              id,
              {
                reason: "Clue reference does not belong to this location task.",
              },
            );
          } else if (variant === "wrong-field") {
            await resolve(
              {
                mode: "select",
                ...targetArgs,
                candidate_ref: candidate,
                field: target.field === "pickup" ? "dropoff" : "pickup",
              },
              id,
              {
                reason:
                  "Location task reference is missing or bound to a different task/field.",
              },
            );
          } else if (variant === "wrong-version") {
            await resolve(
              {
                mode: "select",
                ...targetArgs,
                candidate_ref: candidate,
                expected_resolution_version: target.resolution_version + 1,
              },
              id,
              { errorCode: "ORDER_VERSION_CHANGED" },
            );
          } else {
            await deny(
              target,
              candidate,
              id,
              crossField ? fieldConnection : undefined,
            );
            if (
              [
                "reused-call",
                "split-session",
                "reversed-trip",
                "unprepared-outward-pickup",
                "missing-role-map",
              ].includes(variant) ||
              (crossField &&
                [
                  "wrong-dropoff-task",
                  "pickup-description-for-dropoff",
                ].includes(variant)) ||
              (!crossField && hasUnboundReturn)
            )
              continue;
            expected.push({
              scope,
              call_id_sha256: hashOpaqueId(id),
              session_sha256: hashOpaqueId("private-session"),
              generation: crossField ? fieldConnection.generation : 1,
              error_code: "RESOURCE_NOT_ACCESSIBLE",
              rejection_kind: "candidate_not_owned_by_location_task",
              candidate_sha256: hashOpaqueId(candidate),
              source: binding(
                source,
                crossField ? fieldSourceCall : "private-outward",
                "outward_pickup",
              ),
              target: binding(
                target,
                targetCall,
                crossField ? "outward_dropoff" : "return_pickup",
              ),
            });
          }
        }
        await call(
          "prepare_booking",
          { task_ref: outward.task_ref },
          { outcome: "needs_input" },
        );
      },
      {
        g11Descriptions:
          variant === "missing-role-map" ? undefined : descriptions,
        expectedFormalSession: variant !== "split-session",
        inspectResult(row) {
          const report = buildCaseResultsReport({
            inputs: { candidate_sha, cases: ["VA-G11"], dry_run: false },
            evaluatedCases: { "VA-G11": row },
          });
          const result = report.case_results.find(
            (r) => r.case_id === "VA-G11",
          );
          const evidence = result.subchecks.find(
            (s) => s.name === "cross_scope_rejection_logs",
          );
          assert.equal(result.status, "not_run");
          assert.equal(
            evidence.passed,
            ["both-selects", "later-complete-pair"].includes(variant),
            variant,
          );
          assert.deepEqual(evidence.observations ?? [], expected, variant);
          assert.doesNotMatch(
            JSON.stringify(result),
            /private-|does not belong|is missing or bound|臺北車站|松山車站|南港車站/,
          );
          assert.ok(
            result.unverified_branches.includes("zero_crossed_order_proof"),
          );
        },
      },
    );
    const completeTopology =
      ![
        "reversed-trip",
        "wrong-dropoff-task",
        "unprepared-outward-pickup",
        "pickup-description-for-dropoff",
        "missing-role-map",
        "split-generation",
        "split-session",
      ].includes(variant) && !hasUnboundReturn;
    assert.equal(
      checks.task_and_location_task_bindings,
      completeTopology,
      variant,
    );
    assert.ok(checks.caller_prepare_booking);
    assert.equal(checks.zero_crossed_order_proof, false);
    assert.equal(checks.candidate_version, completeTopology, variant);
  }
});

test("manual dispatch checkout pins, trusted job linkage and no fabricated pass on dry-run", () => {
  const workflow = readFileSync(
    new URL(
      "../../../.github/workflows/voice-d2-live-provider-probe.yml",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(workflow, /ref: \$\{\{ github.sha \}\}\s+path: _harness/);
  assert.match(
    workflow,
    /ref: \$\{\{ steps.inputs.outputs.candidate_sha \}\}\s+path: candidate/,
  );
  assert.match(workflow, /prepared=_harness\/tests\/fixtures/);
  const inputs = parseDispatchInputs({ candidate_sha, cases, dry_run: true });
  const results = buildCaseResultsReport({
    inputs,
    evaluatedCases: { "VA-G11": { status: "pass" } },
  });
  assert.equal(results.summary.not_run, 11);
  const expected = {
    tool_sha,
    run_id: "123",
    run_url: "https://unused.invalid/123",
    job_name: "job",
    job_execution: "job-execution",
    image_digest: "sha256:" + "a".repeat(64),
    project_id: "test",
    region: "us-central1",
  };
  const manifest = {
    ...expected,
    synthetic: true,
    dry_run: true,
    candidate_sha,
    selected_cases: cases,
    gcp_project_id: expected.project_id,
    gcp_region: expected.region,
  };
  const bundle = { ok: true, manifest, case_results: results };
  assert.ok(matchesPreparedRun(bundle, inputs, expected));
  for (const changed of [
    { tool_sha: candidate_sha },
    { candidate_sha: tool_sha },
    { job_execution: "other" },
    { image_digest: "not_built" },
  ]) {
    assert.equal(
      matchesPreparedRun(
        { ...bundle, manifest: { ...manifest, ...changed } },
        inputs,
        expected,
      ),
      false,
    );
  }
  results.case_results.at(-1).status = "pass";
  assert.equal(matchesPreparedRun(bundle, inputs, expected), false);
});

const f5Sha = "5".repeat(40);
const f5Candidate = { release: "F5", candidate_sha: f5Sha };

function assertCandidateRegistryMatchesDoc(candidate, docMarkdown) {
  const sectionStart = docMarkdown.search(/^## 3\./m);
  assert.ok(sectionStart >= 0, "release candidate doc missing section 3");
  const afterStart = docMarkdown.slice(sectionStart);
  const nextHeading = afterStart.slice(5).search(/^## /m);
  const section =
    nextHeading >= 0 ? afterStart.slice(0, nextHeading + 5) : afterStart;
  const rows = [];
  for (const rawLine of section.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 3) continue;
    if (cells[0] === "候選" || cells.every((cell) => /^:?-{3,}:?$/.test(cell)))
      continue;
    const strip = (value) => value.replace(/[*`]/g, "").trim();
    rows.push({
      release: strip(cells[0]),
      candidate_sha: strip(cells[1]),
      status: strip(cells[2]),
    });
  }
  const activeRows = rows.filter((row) => row.status.includes("目前有效基線"));
  assert.equal(
    activeRows.length,
    1,
    `expected exactly 1 active baseline row, found ${activeRows.length}`,
  );
  assert.equal(activeRows[0].release, candidate.release);
  assert.equal(activeRows[0].candidate_sha, candidate.candidate_sha);
}

test("pure grant validation follows registered candidate transitions and rejects mismatches and invalid registries", () => {
  assert.deepEqual(readCurrentCandidate(), currentCandidate);
  assert.deepEqual(Object.keys(currentCandidate).sort(), [
    "candidate_sha",
    "release",
  ]);
  const requirementsSource = readFileSync(
    new URL(
      "../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs",
      import.meta.url,
    ),
    "utf8",
  );
  assert.doesNotMatch(requirementsSource, /["']F\d+["']/);
  assert.ok(!requirementsSource.includes(currentCandidate.candidate_sha));

  const f5GrantEnv = env({ release: "F5", candidate_sha: f5Sha });
  const accepted = validatePreparedGrant(f5Sha, cases, f5Candidate, f5GrantEnv);
  assert.equal(accepted.release, "F5");
  assert.equal(accepted.candidate_sha, f5Sha);

  // Old candidate, release mismatch, receipt SHA mismatch, dispatched SHA mismatch,
  // and matching unregistered SHA must all be denied.
  for (const [dispatchedSha, overrides] of [
    [f5Sha, { release: currentCandidate.release, candidate_sha }],
    [candidate_sha, { release: currentCandidate.release, candidate_sha }],
    [f5Sha, { release: "F4", candidate_sha: f5Sha }],
    [f5Sha, { release: "F6", candidate_sha: f5Sha }],
    [f5Sha, { release: "F5", candidate_sha }],
    [candidate_sha, { release: "F5", candidate_sha: f5Sha }],
    ["9".repeat(40), { release: "F5", candidate_sha: "9".repeat(40) }],
  ]) {
    assert.throws(
      () =>
        validatePreparedGrant(
          dispatchedSha,
          cases,
          f5Candidate,
          env(overrides),
        ),
      /separate_case_authorization_required/,
    );
  }

  for (const badCandidate of [
    null,
    undefined,
    "F5",
    [],
    {},
    { release: "F5" },
    { candidate_sha: f5Sha },
    { release: "", candidate_sha: f5Sha },
    { release: "F0", candidate_sha: f5Sha },
    { release: "F5", candidate_sha: "A".repeat(40) },
    { release: "F5", candidate_sha: "abc" },
    { release: "F5", candidate_sha: f5Sha, extra: true },
  ]) {
    assert.throws(
      () => validatePreparedGrant(f5Sha, cases, badCandidate, f5GrantEnv),
      /separate_case_authorization_required/,
    );
  }
});

test("malformed registered values stay denied when grant and dispatch carry the same values", () => {
  for (const bad of [
    { release: "", candidate_sha: f5Sha },
    { release: "F0", candidate_sha: f5Sha },
    { release: "F5", candidate_sha: "abc" },
    { release: "F5", candidate_sha: "A".repeat(40) },
  ]) {
    assert.throws(
      () => validatePreparedGrant(bad.candidate_sha, cases, bad, env(bad)),
      /separate_case_authorization_required/,
    );
  }
});

test("official grant entrypoints read only checked-in registry and fail closed on missing or malformed files", async () => {
  const f5GrantEnv = env({ release: "F5", candidate_sha: f5Sha });
  const overrideEnv = {
    ...f5GrantEnv,
    CURRENT_CANDIDATE_PATH: "/tmp/override.json",
    D2_CURRENT_CANDIDATE_PATH: "/tmp/override.json",
    CURRENT_CANDIDATE_JSON: JSON.stringify(f5Candidate),
    CURRENT_CANDIDATE_RELEASE: "F5",
    CURRENT_CANDIDATE_SHA: f5Sha,
    CANDIDATE_RELEASE: "F5",
    RELEASE: "F5",
  };
  assert.throws(
    () => readPreparedGrant(f5Sha, cases, overrideEnv),
    /separate_case_authorization_required/,
  );
  assert.throws(
    () => preparedBudget(f5Sha, cases, overrideEnv),
    /separate_case_authorization_required/,
  );

  // Even when dispatched SHA and receipt SHA match each other and release matches,
  // differing from current-candidate.json must fail closed.
  for (const fn of [readPreparedGrant, preparedBudget]) {
    assert.throws(
      () => fn(tool_sha, cases, env({ candidate_sha: tool_sha })),
      /separate_case_authorization_required/,
    );
  }

  const workDir = mkdtempSync(join(tmpdir(), "voice-d2-candidate-registry-"));
  try {
    const toolDir = join(workDir, "tools", "voice-d2-live-provider");
    mkdirSync(toolDir, { recursive: true });
    const reqTarget = join(toolDir, "prepared-case-requirements.mjs");
    copyFileSync(
      new URL(
        "../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs",
        import.meta.url,
      ),
      reqTarget,
    );
    mkdirSync(join(workDir, "tests"), { recursive: true });
    symlinkSync(
      fileURLToPath(new URL("../../../tests/fixtures", import.meta.url)),
      join(workDir, "tests", "fixtures"),
    );

    const isolated = await import(pathToFileURL(reqTarget).href);
    const registryPath = join(toolDir, "current-candidate.json");

    // Missing registry file
    for (const fn of [isolated.readPreparedGrant, isolated.preparedBudget]) {
      assert.throws(
        () => fn(f5Sha, cases, f5GrantEnv),
        /separate_case_authorization_required/,
      );
    }

    // Malformed registry files
    for (const content of [
      "{invalid",
      "",
      "null",
      "[]",
      "{}",
      JSON.stringify({ release: "F5" }),
      JSON.stringify({ candidate_sha: f5Sha }),
      JSON.stringify({ release: "", candidate_sha: f5Sha }),
      JSON.stringify({ release: "F5", candidate_sha: "abc" }),
      JSON.stringify({ release: "F5", candidate_sha: "A".repeat(40) }),
      JSON.stringify({ release: "F5", candidate_sha: f5Sha, extra: 1 }),
    ]) {
      writeFileSync(registryPath, content, "utf8");
      for (const fn of [isolated.readPreparedGrant, isolated.preparedBudget]) {
        assert.throws(
          () => fn(f5Sha, cases, f5GrantEnv),
          /separate_case_authorization_required/,
        );
      }
    }

    // Valid F5 registry file accepts F5 grant and rejects previous F4 grant
    writeFileSync(registryPath, JSON.stringify(f5Candidate), "utf8");
    assert.equal(
      isolated.readPreparedGrant(f5Sha, cases, f5GrantEnv).release,
      "F5",
    );
    assert.equal(
      isolated.preparedBudget(f5Sha, cases, f5GrantEnv).max_budget_usd,
      5,
    );
    assert.throws(
      () => isolated.readPreparedGrant(candidate_sha, cases, env()),
      /separate_case_authorization_required/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("three-case dry-run requires no grant and emits no grant content", () => {
  const runner = fileURLToPath(
    new URL(
      "../../../tools/voice-d2-live-provider/offline-contract.mjs",
      import.meta.url,
    ),
  );
  const probe = spawnSync(process.execPath, [runner], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      CANDIDATE_SHA: candidate_sha,
      CASES: cases.join(","),
      DRY_RUN: "true",
      D2_PREPARED_GRANT_BASE64: "",
    },
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
  const output = probe.stdout + probe.stderr;
  const plan = JSON.parse(probe.stdout);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.prepared_case_requirements.length, 3);
  assert.equal(plan.prepared_budget, undefined);
  for (const privateValue of [
    ...Object.values(receipt.c07_fixture),
    receipt.geo_sandbox_search_description,
    ...Object.values(receipt.g11_geo_sandbox_search_descriptions),
  ]) {
    assert.ok(!output.includes(privateValue));
  }
});

test("current-candidate.json matches the unique active baseline row in release candidate doc section 3", () => {
  const releaseDoc = readFileSync(
    new URL(
      "../../../docs/04-uat/voice-customer-service-release-candidate.md",
      import.meta.url,
    ),
    "utf8",
  );
  assertCandidateRegistryMatchesDoc(currentCandidate, releaseDoc);

  const activeStatus = "**已凍結（目前有效基線）**";
  const activeLines = releaseDoc
    .split("\n")
    .filter((line) => line.startsWith("|") && line.includes(activeStatus));
  assert.equal(activeLines.length, 1);
  const [activeLine] = activeLines;
  const oldLine = activeLine.replace(activeStatus, "**已由 F5 取代**");
  const f5Row = `| **F5** | \`${f5Sha}\` | ${activeStatus} | test |`;
  const swap = (lines) => releaseDoc.replace(activeLine, () => lines);
  const docWithF5Active = swap(`${oldLine}\n${f5Row}`);
  const docWithTwoActive = swap(`${activeLine}\n${f5Row}`);
  const docWithNoActive = swap(oldLine);

  // Single-side updates and malformed active markers must fail.
  assert.throws(() =>
    assertCandidateRegistryMatchesDoc(f5Candidate, releaseDoc),
  );
  assert.throws(() =>
    assertCandidateRegistryMatchesDoc(
      { release: currentCandidate.release, candidate_sha: f5Sha },
      releaseDoc,
    ),
  );
  assert.throws(() =>
    assertCandidateRegistryMatchesDoc(currentCandidate, docWithF5Active),
  );
  assert.throws(() =>
    assertCandidateRegistryMatchesDoc(currentCandidate, docWithTwoActive),
  );
  assert.throws(() =>
    assertCandidateRegistryMatchesDoc(currentCandidate, docWithNoActive),
  );

  // Synchronized update passes.
  assertCandidateRegistryMatchesDoc(f5Candidate, docWithF5Active);
});
