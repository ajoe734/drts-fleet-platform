import assert from "node:assert/strict";
import { Socket } from "node:net";
import { test } from "node:test";
import { LIVE } from "../evidence/format.mjs";
import { selectD2Workflow } from "./d2-control.mjs";
import { preflightProtectedD2 } from "./d2-sources.mjs";

const repo = "ajoe734/drts-fleet-platform";
const controller = "cd".repeat(20);
const candidate = "ab".repeat(20);
const workflow = {
  GITHUB_REPOSITORY: repo,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_SHA: controller,
  GITHUB_RUN_ID: "42",
  GITHUB_RUN_ATTEMPT: "1",
  CANDIDATE_SHA: candidate,
  CHECKOUT_SHA: candidate,
  PROFILE: LIVE,
  GH_TOKEN: "actions-reader",
};
function configured() {
  const env = { ...workflow };
  for (const role of [
    "plan",
    "grant",
    "deployment",
    "rates",
    "artifacts",
    "records",
    "pins",
    "receipts",
  ]) {
    const key = "D2_" + role.toUpperCase();
    env[key + "_BUCKET"] = "test-" + role;
    env[key + "_TOKEN"] = "private-" + role;
  }
  return env;
}

test("only the eleven allowed workflow fields reach control", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail());
  const env = {
    ...configured(),
    GITHUB_API_URL: "https://example.invalid",
    D2_PLAN_URL: "file:///private",
    INPUT_GRANT: "private",
  };
  assert.deepEqual(selectD2Workflow(env), workflow);
  for (const patch of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REF: "refs/tags/main" },
    { GITHUB_RUN_ID: "42/other" },
    { GITHUB_RUN_ID: "042" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { CHECKOUT_SHA: controller },
    { GITHUB_SHA: "0".repeat(40) },
    { D2_CONTROL: "{}" },
  ]) {
    const r = await preflightProtectedD2({ ...env, ...patch });
    assert.equal(r.reason, "invalid_dispatch");
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("missing locations, repeated tokens, external paths and shared record/pin buckets cannot select storage", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail());
  for (const [key, value] of [
    ["D2_RECORDS_BUCKET", "https://example.invalid"],
    ["D2_GRANT_BUCKET", "../candidate"],
    ["D2_ARTIFACTS_BUCKET", "test-artifacts?alt=media"],
    ["D2_PINS_BUCKET", "test-records"],
    ["D2_PINS_TOKEN", "private-records"],
    ["D2_RECEIPTS_TOKEN", workflow.GH_TOKEN],
    ["D2_DEPLOYMENT_TOKEN", ""],
    ["D2_PLAN_TOKEN", "private\nheader"],
    ["GH_TOKEN", ""],
  ]) {
    const r = await preflightProtectedD2({ ...configured(), [key]: value });
    assert.deepEqual(r, {
      ok: false,
      liveAuthorized: false,
      livePasses: 0,
      reason: "source_configuration_missing " + key,
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

// Only mock the HTTP boundary. The CLI cases in d2-control.test.mjs also
// exercise the same code through Node fetch against loopback.
function wire(t) {
  const user = { login: "ajoe734", id: 169176954 };
  const environment = { name: "voice-audio-d2", id: 1 };
  const responses = new Map([
    [
      "actions/runs/42",
      {
        id: 42,
        run_attempt: 1,
        status: "in_progress",
        event: "workflow_dispatch",
        path: ".github/workflows/voice-audio-e2e.yml",
        repository: { full_name: repo },
        head_branch: "main",
        head_sha: controller,
      },
    ],
    [
      "actions/runs/42/approvals",
      [{ user, state: "approved", environments: [environment] }],
    ],
    [
      "environments/voice-audio-d2",
      {
        ...environment,
        can_admins_bypass: false,
        protection_rules: [
          {
            type: "required_reviewers",
            prevent_self_review: true,
            reviewers: [{ type: "User", reviewer: user }],
          },
        ],
        deployment_branch_policy: {
          protected_branches: false,
          custom_branch_policies: true,
        },
      },
    ],
    [
      "environments/voice-audio-d2/deployment-branch-policies",
      {
        total_count: 1,
        branch_policies: [{ name: "main", type: "branch" }],
      },
    ],
  ]);
  const origin = "https://api.github.com/repos/" + repo + "/";
  const calls = [];
  const timeouts = t.mock.method(AbortSignal, "timeout");
  const socket = t.mock.method(Socket.prototype, "connect", () =>
    assert.fail(),
  );
  let override;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = url.startsWith(origin) ? url.slice(origin.length) : url;
    calls.push({ path, options });
    const headers = {
      Date: new Date().toUTCString(),
      "Cache-Control": "private, no-store",
    };
    return (
      override(path, headers) ?? Response.json(responses.get(path), { headers })
    );
  });
  return async (replace, reason, count) => {
    calls.length = 0;
    timeouts.mock.resetCalls();
    override = replace;
    const r = await preflightProtectedD2({
      ...configured(),
      D2_PLAN_URL: "https://example.invalid",
      GITHUB_API_URL: "https://example.invalid",
    });
    assert.deepEqual(r, {
      ok: false,
      liveAuthorized: false,
      livePasses: 0,
      reason,
    });
    assert.deepEqual(
      timeouts.mock.calls.map((c) => c.arguments[0]),
      [300000, ...Array(count).fill(15000)],
    );
    assert.equal(calls.length, count);
    for (const [i, { path, options }] of calls.entries()) {
      const storage = i === 4;
      assert.equal(
        path,
        storage
          ? "https://storage.googleapis.com/storage/v1/b/test-plan/o/runs%2F42%2F1%2Fplan.json?alt=media"
          : [...responses.keys()][i],
      );
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      assert.equal(options.headers["Cache-Control"], "no-cache, no-store");
      assert.equal(
        options.headers.Authorization,
        storage ? "Bearer private-plan" : "Bearer actions-reader",
      );
      assert.ok(options.signal instanceof AbortSignal);
    }
    assert.equal(socket.mock.callCount(), 0);
  };
}

test("redirects, stale approval, partial history and unreadable branch restrictions stop before storage", async (t) => {
  const run = wire(t);
  for (const [index, change] of [
    [
      1,
      () => {
        throw Error("private");
      },
    ],
    [
      2,
      (h) => {
        h.Date = new Date(Date.now() - 301000).toUTCString();
      },
    ],
    [
      2,
      (h) => {
        h.Link = "<https://example.invalid>; rel=next";
      },
    ],
    [
      3,
      (h) => {
        h.Age = "1";
      },
    ],
    [4, () => Response.redirect("https://example.invalid")],
    [4, () => new Response("private", { status: 403 })],
  ]) {
    let i = 0;
    await run(
      (path, h) => (++i === index ? change(h) : undefined),
      "github_approval_or_main_policy_unverified",
      index,
    );
  }
});

test("object GET rejects cached, stale, redirected, partial, oversized and unreadable bodies", async (t) => {
  const run = wire(t);
  for (const change of [
    (h) => {
      h["Cache-Control"] = "public";
    },
    (h) => {
      h.Date = new Date(Date.now() - 301000).toUTCString();
    },
    (h) => {
      h["Content-Range"] = "bytes 0-1/5";
    },
    (h) => {
      h["Content-Encoding"] = "gzip";
    },
    (h) => {
      h["Content-Length"] = "5";
    },
    (h) => {
      h.Link = "next";
    },
    () => Response.redirect("https://example.invalid"),
    () => new Response("private", { status: 403 }),
    (h) => new Response(new Uint8Array(192 * 1024 + 1), { headers: h }),
  ]) {
    await run(
      (path, h) =>
        path.startsWith("https:")
          ? (change(h) ?? new Response("{}", { headers: h }))
          : undefined,
      "source_unavailable plan",
      5,
    );
  }
});
