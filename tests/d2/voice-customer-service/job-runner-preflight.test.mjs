import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  admitCallAhead,
  probeUpstreamApiHealth,
  resolveProfileModelVersion,
} from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { R05_PG_SERVICE } from "../../../tools/voice-d2-live-provider/r05-pending-fixture.mjs";

const CANDIDATE_SHA = "06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d";
const API_BASE_URL = "https://drts-dev-api.example.invalid";

test("probeUpstreamApiHealth succeeds unauthenticated without calling metadata or sending Authorization", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "x-drts-candidate-sha": CANDIDATE_SHA },
    });
  };

  const result = await probeUpstreamApiHealth({
    apiBaseUrl: API_BASE_URL,
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactMatch: true,
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reachable, true);
  assert.equal(result.http_status, 200);
  assert.equal(result.sha_match.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API_BASE_URL}/health`);
  assert.equal(new Headers(calls[0].headers).get("authorization"), null);
});

test("probeUpstreamApiHealth falls back to metadata OIDC Bearer token on frontend IAM 403 without x-drts-candidate-sha", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const urlStr = String(url);
    calls.push({ url: urlStr, headers: new Headers(init.headers ?? {}) });
    if (urlStr.includes("metadata.google.internal")) {
      assert.equal(
        new Headers(init.headers ?? {}).get("metadata-flavor"),
        "Google",
      );
      return new Response("fake-oidc-token", { status: 200 });
    }
    if (calls.length === 1) {
      return new Response("Forbidden", { status: 403 });
    }
    assert.equal(
      new Headers(init.headers ?? {}).get("authorization"),
      "Bearer fake-oidc-token",
    );
    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "x-drts-candidate-sha": CANDIDATE_SHA },
    });
  };

  const result = await probeUpstreamApiHealth({
    apiBaseUrl: API_BASE_URL,
    audience: API_BASE_URL,
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactMatch: true,
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(result.reachable, true);
  assert.equal(result.http_status, 200);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, `${API_BASE_URL}/health`);
  assert.ok(calls[1].url.includes("metadata.google.internal"));
  assert.equal(calls[2].url, `${API_BASE_URL}/health`);
});

/** An IAM frontend: 403 without a token, the API's own answer with one. */
function iamFrontend(calls) {
  return async (url, init = {}) => {
    const { hostname, pathname, searchParams } = new URL(url);
    const authorization = new Headers(init.headers).get("authorization");
    calls.push({ hostname, pathname, authorization });
    if (hostname === "metadata.google.internal") {
      calls.at(-1).audience = searchParams.get("audience");
      return new Response("fake-oidc-token", { status: 200 });
    }
    return authorization
      ? new Response("{}", {
          status: 200,
          headers: { "x-drts-candidate-sha": CANDIDATE_SHA },
        })
      : new Response("Forbidden", { status: 403 });
  };
}

for (const apiBaseUrl of [`${API_BASE_URL}/api`, `${API_BASE_URL}/api/`]) {
  test(`probeUpstreamApiHealth reads root /health for ${apiBaseUrl} and mints its token for the audience alone`, async () => {
    const calls = [];
    const result = await probeUpstreamApiHealth({
      apiBaseUrl,
      audience: API_BASE_URL,
      expectedCandidateSha: CANDIDATE_SHA,
      requireExactMatch: true,
      fetchImpl: iamFrontend(calls),
    });

    assert.equal(result.ok, true);
    assert.equal(result.http_status, 200);
    assert.deepEqual(
      calls.map((call) => call.pathname),
      [
        "/health",
        "/computeMetadata/v1/instance/service-accounts/default/identity",
        "/health",
      ],
    );
    assert.equal(calls[1].audience, API_BASE_URL);
    assert.equal(calls[2].authorization, "Bearer fake-oidc-token");
  });
}

for (const audience of [undefined, ""]) {
  test(`probeUpstreamApiHealth keeps the IAM rejection when the audience is ${JSON.stringify(audience)}`, async () => {
    const calls = [];
    const result = await probeUpstreamApiHealth({
      apiBaseUrl: `${API_BASE_URL}/api`,
      audience,
      expectedCandidateSha: CANDIDATE_SHA,
      requireExactMatch: true,
      fetchImpl: iamFrontend(calls),
    });

    assert.equal(result.ok, false);
    assert.equal(result.reachable, true);
    assert.equal(result.http_status, 403);
    assert.deepEqual(
      calls.map((call) => call.pathname),
      ["/health"],
    );
  });
}

/**
 * Runs the real job entrypoint offline. fetch and socket listening are doubled,
 * and the worker is a script that records its API settings and exits.
 */
function runJobOffline({
  audience,
  dryRun,
  cases = "VA-A02",
  workerReady = false,
  provider = "gemini_live",
  mountR05 = false,
  readback = false,
}) {
  const dir = mkdtempSync(join(tmpdir(), "voice-d2-job-runner-"));
  try {
    const preload = join(dir, "preload.mjs");
    const worker = join(dir, "worker.mjs");
    const fetchLog = join(dir, "fetch.jsonl");
    const workerEnv = join(dir, "worker-env.json");
    const serviceFile = join(dir, "pg_service.conf");
    if (mountR05) {
      // Existence is enough to reach the provider and budget checks. Any
      // attempt to open the database before those checks is a test failure.
      writeFileSync(
        serviceFile,
        `[${R05_PG_SERVICE}]\npassword=private-fixture\n`,
      );
      writeFileSync(
        join(dir, "psql"),
        '#!/bin/sh\ntouch "$PGSERVICEFILE.used"\nexit 1\n',
        { mode: 0o755 },
      );
    }
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
net.Server.prototype.listen = function (...args) {
  queueMicrotask(args.at(-1));
  return this;
};
net.Server.prototype.address = () => ({ port: 4000 });
http.Server.prototype.close = function (done) {
  done?.();
  return this;
};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  const authorized = new Headers(init.headers).has("authorization");
  appendFileSync(${JSON.stringify(fetchLog)}, JSON.stringify({ url: url.href, authorized }) + "\\n");
  if (url.pathname.endsWith("/default/token"))
    return Response.json({ access_token: "fake-access-token" });
  if (url.pathname.endsWith("/default/identity"))
    return new Response("fake-oidc-token");
  if (url.origin === ${JSON.stringify(API_BASE_URL)})
    return authorized
      ? new Response("{}", { headers: { "x-drts-candidate-sha": "${CANDIDATE_SHA}" } })
      : new Response("Forbidden", { status: 403 });
  if (${JSON.stringify(workerReady)} && url.hostname === "127.0.0.1" && url.pathname === "/health")
    return new Response("{}", { status: 200 });
  if (${JSON.stringify(workerReady)} && url.hostname === "127.0.0.1" && url.pathname === "/ready")
    return new Response("{}", { status: 503 });
  throw new Error("offline_network_disabled");
};
`,
    );
    // The job also starts the worker without API settings, to check that it
    // refuses to run; that start records nothing.
    writeFileSync(
      worker,
      `import { writeFileSync } from "node:fs";
const { VOICE_API_BASE_URL, VOICE_API_WORKLOAD_AUDIENCE } = process.env;
if (VOICE_API_BASE_URL)
  writeFileSync(${JSON.stringify(workerEnv)}, JSON.stringify({ VOICE_API_BASE_URL, VOICE_API_WORKLOAD_AUDIENCE }));
`,
    );
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(preload).href,
        fileURLToPath(
          new URL(
            "../../../tools/voice-d2-live-provider/job-runner.mjs",
            import.meta.url,
          ),
        ),
      ],
      {
        encoding: "utf8",
        timeout: 20_000,
        killSignal: "SIGKILL",
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          VOICE_NATIVE_PROVIDER: provider,
          D2_R05_PGSERVICE_FILE: serviceFile,
          ...(readback
            ? {
                VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
                VOICE_CONFIRMATION_TTS_URL:
                  "https://127.0.0.1:8081/private-speech",
              }
            : {}),
          CANDIDATE_SHA,
          CASES: cases,
          DRY_RUN: String(dryRun),
          D2_CANDIDATE_ROOT: join(dir, "absent"),
          D2_WORKER_ENTRYPOINT: dryRun ? join(dir, "absent.mjs") : worker,
          D2_COHORT_SCHEMA_PATH: fileURLToPath(
            new URL(
              "../../fixtures/voice-customer-service/cohort-report.schema.json",
              import.meta.url,
            ),
          ),
          D2_OUTPUT_DIR: join(dir, "out"),
          VOICE_D2_SYNTHETIC_DNIS: "1001",
          VOICE_API_BASE_URL: `${API_BASE_URL}/api`,
          ...(audience === undefined
            ? {}
            : { VOICE_API_WORKLOAD_AUDIENCE: audience }),
        },
      },
    );
    assert.ifError(run.error);
    assert.equal(run.status, 0);
    assert.equal(existsSync(serviceFile + ".used"), false);
    assert.doesNotMatch(
      run.stdout + run.stderr,
      /private-fixture|private-speech|pg_service\.conf|fake-(access|oidc)-token/,
    );
    const bundle = JSON.parse(run.stdout.trim().split("\n").at(-1));
    assert.equal(bundle.d2_harness_channel, "sanitized_bundle");
    return {
      bundle,
      preflight: bundle.manifest.iam_preflight,
      fetched: readFileSync(fetchLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      workerEnv: existsSync(workerEnv)
        ? JSON.parse(readFileSync(workerEnv, "utf8"))
        : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const identityAudiences = (fetched) =>
  fetched
    .map(({ url }) => new URL(url))
    .filter((url) => url.pathname.endsWith("/default/identity"))
    .map((url) => url.searchParams.get("audience"));

test("the job probes health and starts its worker with VOICE_API_WORKLOAD_AUDIENCE, never the base URL", () => {
  const { preflight, fetched, workerEnv } = runJobOffline({
    audience: API_BASE_URL,
    dryRun: false,
  });
  assert.equal(preflight.api_probe_ok, true);
  assert.deepEqual(identityAudiences(fetched), [API_BASE_URL]);
  assert.deepEqual(
    fetched
      .filter(({ url }) => url.startsWith(API_BASE_URL))
      .map(({ url, authorized }) => [url, authorized]),
    [
      [`${API_BASE_URL}/health`, false],
      [`${API_BASE_URL}/health`, true],
    ],
  );
  assert.deepEqual(workerEnv, {
    VOICE_API_BASE_URL: "http://127.0.0.1:4000/api",
    VOICE_API_WORKLOAD_AUDIENCE: API_BASE_URL,
  });
});

test("live VA-R05 and VA-R06 without fixture pgservice report fixture_unavailable without starting synthetic calls", () => {
  const { bundle, fetched } = runJobOffline({
    audience: API_BASE_URL,
    dryRun: false,
    cases: "VA-R05,VA-R06",
    workerReady: true,
  });
  const byId = Object.fromEntries(
    bundle.case_results.case_results.map((row) => [row.case_id, row]),
  );
  assert.equal(byId["VA-R05"].status, "not_run");
  assert.equal(byId["VA-R05"].reason, "fixture_unavailable");
  assert.deepEqual(bundle.manifest.iam_preflight.worker_boot.fixture_gaps, {
    "VA-R05": "fixture_database_not_mounted",
  });
  assert.equal(byId["VA-R06"].status, "not_run");
  assert.equal(byId["VA-R06"].reason, "fixture_unavailable");
  assert.equal(
    bundle.manifest.iam_preflight.worker_boot.executed_synthetic_calls,
    0,
  );
  assert.equal(
    fetched.some(({ url }) => url.includes("texttospeech.googleapis.com")),
    false,
  );
});

test("a mounted R05 cannot start on unnamed replies, unreserved readback or an unready worker", () => {
  for (const [provider, readback, sessions, gap] of [
    ["gemini_live", true, 2, "provider_responses_not_named"],
    ["openai_realtime", false, 7, "confirmation_readback_not_reserved"],
    ["openai_realtime", true, 7, "worker_not_ready"],
  ]) {
    const { bundle, preflight, fetched } = runJobOffline({
      audience: API_BASE_URL,
      dryRun: false,
      cases: "VA-R05",
      workerReady: true,
      mountR05: true,
      provider,
      readback,
    });
    const boot = preflight.worker_boot;
    const row = bundle.case_results.case_results.find(
      (r) => r.case_id === "VA-R05",
    );
    assert.deepEqual(
      [row.status, row.reason],
      ["not_run", "fixture_unavailable"],
    );
    assert.equal(
      bundle.manifest.budget_reservation.planned_provider_sessions,
      sessions,
    );
    assert.deepEqual(boot.fixture_gaps, { "VA-R05": gap });
    assert.equal(boot.executed_synthetic_calls, 0);
    assert.deepEqual(boot.provider_sessions_opened, {});
    assert.equal(
      fetched.some(({ url }) =>
        /admissions|private-speech|texttospeech/.test(url),
      ),
      false,
    );
  }
});

test("R05 and R06 on OpenAI exceed the batch cap before worker boot", () => {
  const { bundle, preflight, fetched, workerEnv } = runJobOffline({
    audience: API_BASE_URL,
    dryRun: false,
    cases: "VA-R05,VA-R06",
    workerReady: true,
    provider: "openai_realtime",
    mountR05: true,
    readback: true,
  });
  const budget = bundle.manifest.budget_reservation;
  assert.deepEqual(
    [
      budget.planned_provider_sessions,
      budget.max_total_provider_sessions,
      budget.max_budget_usd,
    ],
    [12, 8, 5],
  );
  assert.equal(budget.detail_code, "session_count_exceeds_envelope");
  assert.equal(preflight.worker_boot.spawned, false);
  assert.equal(workerEnv, null);
  assert.equal(
    fetched.some(({ url }) =>
      /admissions|private-speech|texttospeech/.test(url),
    ),
    false,
  );
  for (const id of ["VA-R05", "VA-R06"]) {
    const row = bundle.case_results.case_results.find((r) => r.case_id === id);
    assert.deepEqual([row.status, row.reason], ["not_run", "budget_exhausted"]);
  }
});

test("a live report names every case, each with the reason it did not run", () => {
  const reasons = ({ bundle }) =>
    Object.fromEntries(
      bundle.case_results.case_results.map(({ case_id, status, reason }) => {
        assert.equal(status, "not_run", case_id);
        return [case_id, reason];
      }),
    );
  const live = { audience: API_BASE_URL, dryRun: false };
  const unselected = {
    "VA-R03": "not_selected",
    "VA-A01": "not_selected",
    "VA-A02": "not_selected",
    "VA-A04": "not_selected",
    "VA-A05": "not_selected",
  };
  assert.deepEqual(
    reasons(
      runJobOffline({
        ...live,
        cases: "VA-R01,VA-R05,VA-R06",
        workerReady: true,
      }),
    ),
    {
      ...unselected,
      "VA-R01": "provider_protocol_has_no_arguments_delta",
      "VA-R05": "fixture_unavailable",
      "VA-R06": "fixture_unavailable",
    },
  );
  // The worker never came up, so nothing was observed for the selected cases.
  assert.deepEqual(
    reasons(runJobOffline({ ...live, cases: "VA-R01,VA-R05,VA-R06" })),
    {
      ...unselected,
      "VA-R01": "provider_protocol_has_no_arguments_delta",
      "VA-R05": "no_hosted_evidence",
      "VA-R06": "no_hosted_evidence",
    },
  );
});

test("without VOICE_API_WORKLOAD_AUDIENCE the job reports the IAM rejection and asks for no token", () => {
  const { preflight, fetched } = runJobOffline({ dryRun: true });
  assert.equal(preflight.api_probe_ok, false);
  assert.equal(preflight.api_health_http_status, 403);
  assert.deepEqual(identityAudiences(fetched), []);
});

test("probeUpstreamApiHealth does not retry with OIDC on app-level 401 carrying x-drts-candidate-sha", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    return new Response(JSON.stringify({ code: "JWT_INVALID" }), {
      status: 401,
      headers: { "x-drts-candidate-sha": CANDIDATE_SHA },
    });
  };

  const result = await probeUpstreamApiHealth({
    apiBaseUrl: API_BASE_URL,
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactMatch: true,
    fetchImpl,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reachable, true);
  assert.equal(result.http_status, 401);
  assert.equal(calls.length, 1);
});

test("resolveProfileModelVersion reports provider-specific model IDs", () => {
  assert.equal(
    resolveProfileModelVersion("openai_realtime", {
      VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-2.5-flash-native-audio",
    }),
    "gpt-realtime",
  );
  assert.equal(
    resolveProfileModelVersion("openai_realtime", {
      VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-2.5-flash-native-audio",
      VOICE_NATIVE_OPENAI_MODEL_ID: "gpt-realtime-custom",
    }),
    "gpt-realtime-custom",
  );
  assert.equal(
    resolveProfileModelVersion("gemini_live", {}),
    "gemini-live-2.5-flash-native-audio",
  );
  assert.equal(
    resolveProfileModelVersion("gemini_live", {
      VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-custom",
    }),
    "gemini-live-custom",
  );
});

test("admitCallAhead asks as the worker does, and trusts only the version under test", async () => {
  const run = async ({ audience, answer } = {}) => {
    const calls = [];
    const admitted = await admitCallAhead({
      apiBaseUrl: `${API_BASE_URL}/api/`,
      audience,
      expectedCandidateSha: CANDIDATE_SHA,
      account: "carrier",
      channel: "d2-r05-channel",
      dnis: "1001",
      fetchImpl: async (url, init) => {
        calls.push({
          url: String(url),
          method: init.method,
          authorization: new Headers(init.headers).get("authorization"),
          body: init.body && JSON.parse(init.body),
        });
        if (new URL(url).hostname === "metadata.google.internal") {
          return new Response("fake-oidc-token\n");
        }
        const {
          status = 201,
          sha = CANDIDATE_SHA,
          data = { sessionId: "session" },
        } = answer ?? {};
        return Response.json(
          { data },
          { status, headers: sha ? { "x-drts-candidate-sha": sha } : {} },
        );
      },
    });
    return { admitted, calls };
  };

  const request = {
    url: `${API_BASE_URL}/api/callcenter/voice/pbx/admissions`,
    method: "POST",
    body: {
      providerAccountId: "carrier",
      dnis: "1001",
      providerCallId: "d2-r05-channel",
    },
  };
  const local = await run();
  assert.deepEqual(local.admitted, {
    account: "carrier",
    channel: "d2-r05-channel",
    session: "session",
  });
  assert.deepEqual(local.calls, [{ ...request, authorization: null }]);

  const hosted = await run({ audience: "https://api.example.invalid" });
  assert.equal(hosted.admitted.session, "session");
  assert.match(
    hosted.calls[0].url,
    /identity\?audience=https%3A%2F%2Fapi\.example\.invalid$/,
  );
  assert.deepEqual(hosted.calls.slice(1), [
    { ...request, authorization: "Bearer fake-oidc-token" },
  ]);

  for (const answer of [
    { status: 403 },
    { status: 503 },
    { sha: "0".repeat(40) },
    { sha: null },
    { data: {} },
    { data: null },
  ]) {
    assert.equal(
      (await run({ answer })).admitted,
      null,
      JSON.stringify(answer),
    );
  }
});
