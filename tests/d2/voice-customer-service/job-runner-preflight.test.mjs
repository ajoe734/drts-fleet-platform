import assert from "node:assert/strict";
import test from "node:test";
import {
  probeUpstreamApiHealth,
  resolveProfileModelVersion,
} from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { classifyVoiceApiEndpoint } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";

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

test("classifyVoiceApiEndpoint classifies /api-prefixed paths identically to unprefixed paths", () => {
  assert.deepEqual(
    classifyVoiceApiEndpoint("POST", "/api/callcenter/voice/pbx/admissions"),
    classifyVoiceApiEndpoint("POST", "/callcenter/voice/pbx/admissions"),
  );
  assert.deepEqual(
    classifyVoiceApiEndpoint(
      "POST",
      "/api/callcenter/voice/sessions/s1/tool-executions",
    ),
    classifyVoiceApiEndpoint(
      "POST",
      "/callcenter/voice/sessions/s1/tool-executions",
    ),
  );
  assert.deepEqual(
    classifyVoiceApiEndpoint("GET", "/api/callcenter/voice/sessions/s1"),
    classifyVoiceApiEndpoint("GET", "/callcenter/voice/sessions/s1"),
  );
  assert.deepEqual(
    classifyVoiceApiEndpoint(
      "POST",
      "/api/callcenter/voice/sessions/s1/capabilities",
    ),
    classifyVoiceApiEndpoint(
      "POST",
      "/callcenter/voice/sessions/s1/capabilities",
    ),
  );
  assert.deepEqual(
    classifyVoiceApiEndpoint(
      "GET",
      "/api/callcenter/voice/sessions/s1/dialogue-snapshot",
    ),
    classifyVoiceApiEndpoint(
      "GET",
      "/callcenter/voice/sessions/s1/dialogue-snapshot",
    ),
  );
  assert.deepEqual(
    classifyVoiceApiEndpoint("GET", "/api/health"),
    classifyVoiceApiEndpoint("GET", "/health"),
  );
});
