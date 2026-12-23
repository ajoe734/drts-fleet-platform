import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createApiObserverCore } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { workerVoiceApiEnv } from "../../../tools/voice-d2-live-provider/job-runner.mjs";

const SHA = "a".repeat(40);
const ORIGIN = "https://api.example.invalid";
const ADMISSIONS = "/callcenter/voice/pbx/admissions";

/** Sends requests through the real proxy core; only the upstream is doubled. */
async function throughProxy(upstreamBaseUrl, requests) {
  const upstreamUrls = [];
  const requestRows = [];
  const core = createApiObserverCore({
    upstreamBaseUrl,
    expectedCandidateSha: SHA,
    onRequest: (row) => requestRows.push(row),
    fetchImpl: async (url) => {
      upstreamUrls.push(String(url));
      return new Response(
        JSON.stringify({ data: { session_id: "synthetic-session" } }),
        { status: 201, headers: { "x-drts-candidate-sha": SHA } },
      );
    },
  });
  for (const { method = "POST", url, body } of requests) {
    await core.handleRequest({ method, url, body });
  }
  return { upstreamUrls, requestRows, observations: core.getObservations() };
}

async function upstreamUrl(upstreamBaseUrl, url) {
  return (await throughProxy(upstreamBaseUrl, [{ url }])).upstreamUrls[0];
}

for (const base of [`${ORIGIN}/api`, `${ORIGIN}/api/`]) {
  test(`the path of upstream ${base} is kept, and is added only once`, async () => {
    const expected = `${ORIGIN}/api${ADMISSIONS}`;
    assert.equal(await upstreamUrl(base, ADMISSIONS), expected);
    // The form today's worker sends: its own base URL already names /api.
    assert.equal(await upstreamUrl(base, `/api${ADMISSIONS}`), expected);
  });

  test(`the query string reaches upstream ${base} as sent`, async () => {
    const query = "?cursor=a%2Fb%20c&tag=1&tag=2&empty=&next=/api/x";
    for (const url of [ADMISSIONS, `/api${ADMISSIONS}`]) {
      assert.equal(
        await upstreamUrl(base, `${url}${query}`),
        `${ORIGIN}/api${ADMISSIONS}${query}`,
      );
    }
  });
}

test("only a whole leading path segment counts as the upstream path", async () => {
  assert.equal(
    await upstreamUrl(`${ORIGIN}/api`, "/apiary/rows"),
    `${ORIGIN}/api/apiary/rows`,
  );
});

test("an encoded path parameter stays encoded under the upstream path", async () => {
  assert.equal(
    await upstreamUrl(`${ORIGIN}/api`, "/callcenter/voice/sessions/a%2Fb%3Fc"),
    `${ORIGIN}/api/callcenter/voice/sessions/a%2Fb%3Fc`,
  );
});

for (const base of [ORIGIN, `${ORIGIN}/`]) {
  test(`upstream ${base} has no path, so requests go through unchanged`, async () => {
    for (const url of [
      ADMISSIONS,
      `/api${ADMISSIONS}`,
      `${ADMISSIONS}?cursor=a%2Fb&empty=`,
      "/health",
    ]) {
      assert.equal(await upstreamUrl(base, url), `${ORIGIN}${url}`);
    }
  });
}

test("endpoints are classified by the path the worker sent, not the upstream path", async () => {
  const requests = [
    {
      url: ADMISSIONS,
      body: JSON.stringify({ providerCallId: "synthetic-call" }),
    },
    {
      url: "/callcenter/voice/sessions/s1/tool-executions",
      body: JSON.stringify({ toolCall: { name: "get_booking", args: {} } }),
    },
    { url: "/callcenter/voice/sessions/s1/capabilities" },
    { method: "GET", url: "/callcenter/voice/sessions/s1" },
    { method: "GET", url: "/callcenter/voice/sessions/s1/dialogue-snapshot" },
    { method: "GET", url: "/health" },
    { method: "GET", url: "/unlisted" },
  ];
  const withoutTiming = (rows) =>
    rows.map((row) => ({ ...row, elapsed_ms: undefined }));
  // No classifier rule knows /gateway: classifying the joined path would turn
  // every row into "other".
  const plain = await throughProxy(ORIGIN, requests);
  const based = await throughProxy(`${ORIGIN}/gateway`, requests);

  assert.deepEqual(
    based.upstreamUrls,
    requests.map(({ url }) => `${ORIGIN}/gateway${url}`),
  );
  assert.deepEqual(
    based.observations.map((row) => row.kind),
    [
      "pbx_admission",
      "tool_execution",
      "capability_issue",
      "session_read",
      "dialogue_snapshot",
      "health",
      "other",
    ],
  );
  assert.deepEqual(based.requestRows, plain.requestRows);
  assert.deepEqual(
    withoutTiming(based.observations),
    withoutTiming(plain.observations),
  );
});

test("the probe workflow names /api in the base URL only, and calls land under one /api", async () => {
  const workflow = readFileSync(
    new URL(
      "../../../.github/workflows/voice-d2-live-provider-probe.yml",
      import.meta.url,
    ),
    "utf8",
  );
  const assignments = workflow.match(/^\s*env_vars="\^@\^.*"$/gm);
  assert.equal(assignments?.length, 1);
  const settings = assignments[0]
    .trim()
    .slice('env_vars="^@^'.length, -1)
    .split("@")
    .filter((entry) => entry.startsWith("VOICE_API_"));
  assert.deepEqual(settings, [
    "VOICE_API_BASE_URL=${api_url}/api",
    "VOICE_API_WORKLOAD_AUDIENCE=${api_url}",
  ]);
  assert.equal(workflow.match(/VOICE_API_/g).length, settings.length);

  // The deployed value of api_url is a Cloud Run service URL, without a path.
  const env = Object.fromEntries(
    settings.map((entry) => entry.replace("${api_url}", ORIGIN).split("=")),
  );
  const worker = workerVoiceApiEnv(
    "http://127.0.0.1:4000",
    env.VOICE_API_WORKLOAD_AUDIENCE,
  );
  assert.equal(worker.VOICE_API_WORKLOAD_AUDIENCE, ORIGIN);
  const workerPath = new URL(worker.VOICE_API_BASE_URL).pathname;
  // A worker that keeps its base path, and an older candidate that drops it.
  for (const url of [`${workerPath}${ADMISSIONS}`, ADMISSIONS]) {
    assert.equal(
      await upstreamUrl(env.VOICE_API_BASE_URL, url),
      `${ORIGIN}/api${ADMISSIONS}`,
    );
  }
});
