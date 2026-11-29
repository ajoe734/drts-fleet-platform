import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  callbacks: new Map<string, (fixtures: unknown) => Promise<void>>(),
  beforeAllCallbacks: [] as Array<() => void | Promise<void>>,
  flush: (): void | Promise<void> => {},
  afterEachCallbacks: [] as Array<
    (fixtures: { page: unknown }) => Promise<void>
  >,
  workerIndex: 0,
}));
vi.mock("@playwright/test", async () => {
  const { expect } = await import("vitest");
  // Only Playwright registration is mocked; real spec callbacks and journal
  // persistence still execute, including reload and worker attribution.
  const test = Object.assign(
    (title: string, callback: (fixtures: unknown) => Promise<void>) => {
      harness.callbacks.set(title, callback);
    },
    {
      beforeAll: (callback: () => void | Promise<void>) => {
        harness.beforeAllCallbacks.push(callback);
      },
      afterAll: (callback: () => void | Promise<void>) => {
        harness.flush = callback;
      },
      afterEach: (callback: (fixtures: { page: unknown }) => Promise<void>) => {
        harness.afterEachCallbacks.push(callback);
      },
      info: () => ({
        workerIndex: harness.workerIndex,
        testId: "retired-surface-test",
        retry: 0,
      }),
    },
  );
  return {
    expect,
    test: Object.assign(test, {
      extend: (options: unknown) => {
        expect(options).toEqual({ trace: "off", screenshot: "off" });
        return test;
      },
    }),
  };
});

let directory: string;
const sha = "620bc67bf394d45281393391d7c7f14bf933794e";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "operational-evidence-restart-"));
  const manifest = join(directory, "invocation-manifest.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      version: 2,
      candidateSha: sha,
      journeys: [],
      retiredSurfaces: [
        {
          id: "retired-concierge",
          baseUrlEnv: "SOCKET_FREE_RETIRED_ORIGIN",
          path: "/",
        },
      ],
    }),
  );
  vi.stubEnv("DRTS_CANDIDATE_SHA", sha);
  vi.stubEnv("DRTS_OPERATIONAL_BROWSER_JOURNEYS_FILE", manifest);
  vi.stubEnv("DRTS_OPERATIONAL_EVIDENCE_DIR", directory);
  vi.stubEnv("SOCKET_FREE_RETIRED_ORIGIN", "https://retired.example.invalid");
  // Only the API boundary is controlled, not the spec callback or persistence.
  // No browser or HTTP implementation is started.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No network allowed");
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([
  {
    label: "delivers a 10.342-second Fleet submit",
    status: 201,
    revision: sha,
    readbackState: "submitted",
    clickFailure: false,
    succeeds: true,
  },
  {
    label: "rejects authorization denial",
    status: 403,
    revision: sha,
    readbackState: "submitted",
    clickFailure: false,
    succeeds: false,
  },
  {
    label: "rejects server failure",
    status: 503,
    revision: sha,
    readbackState: "submitted",
    clickFailure: false,
    succeeds: false,
  },
  {
    label: "rejects a foreign release",
    status: 201,
    revision: "b".repeat(40),
    readbackState: "submitted",
    clickFailure: false,
    succeeds: false,
  },
  {
    label: "rejects an unpersisted submission",
    status: 201,
    revision: sha,
    readbackState: "draft",
    clickFailure: false,
    succeeds: false,
  },
  {
    label: "observes late waiter rejection after a failed click",
    status: 201,
    revision: sha,
    readbackState: "submitted",
    clickFailure: true,
    succeeds: false,
  },
])(
  "$label through the actual relay and caller before teardown and verifies readback",
  async (scenario) => {
    vi.useFakeTimers();
    const origin = "https://fleet.example.invalid";
    const submission = {
      submission_id: "controlled-submission",
      status: "submitted",
    };
    writeFileSync(
      join(directory, "invocation-manifest.json"),
      JSON.stringify({
        version: 2,
        candidateSha: sha,
        retiredSurfaces: [],
        journeys: [
          {
            id: "fleet-submit-read-withdraw-resubmit",
            surface: "fleet",
            actorScope: "own-fleet",
            baseUrlEnv: "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
            route: "/supply/submissions/controlled-submission",
            operations: [
              {
                kind: "request",
                name: "submit",
                control: "[data-drt-operation='fleet-submit']",
                requestMethod: "POST",
                requestUrlIncludes:
                  "/supply-submissions/controlled-submission/submit",
                responseKind: "json",
                resultIdPath: "data.submission.submission_id",
                readback: {
                  url: "/control-plane-proxy/fleet-partner/supply-submissions/{resultId}",
                  idPath: "data.submission.submission_id",
                  statePath: "data.submission.status",
                  expectedState: "submitted",
                },
              },
            ],
          },
        ],
      }),
    );
    vi.stubEnv("DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL", origin);
    vi.stubEnv(
      "DRTS_DEV_FLEET_PARTNER_PORTAL_ID_TOKEN",
      "controlled-invocation-proof",
    );
    vi.stubEnv(
      "DRTS_OPERATIONAL_FLEET_SESSION_TOKEN",
      "controlled-application-proof",
    );
    const nativeFetch = vi.fn(async (_url: unknown, options?: RequestInit) => {
      if (options?.method === "POST")
        await new Promise((resolve) => setTimeout(resolve, 10_342));
      return new Response(
        JSON.stringify({
          data: {
            submission:
              options?.method === "POST"
                ? submission
                : { ...submission, status: scenario.readbackState },
          },
        }),
        {
          status: options?.method === "POST" ? scenario.status : 200,
          headers: {
            "content-type": "application/json",
            "x-drts-candidate-sha": scenario.revision,
          },
        },
      );
    });
    vi.stubGlobal("fetch", nativeFetch);
    expect.extend({
      toBeVisible: (received) => ({
        pass: typeof received?.click === "function",
        message: () => "controlled visible boundary",
      }),
    });
    harness.callbacks.clear();
    harness.afterEachCallbacks.length = 0;
    await import("../../e2e/operational-browser-acceptance.spec");
    let handler: (route: unknown) => Promise<void>;
    let deliver: (value: unknown) => void;
    let predicate: (value: unknown) => boolean;
    let bodyRead = false;
    const url = `${origin}/control-plane-proxy/fleet-partner/supply-submissions/controlled-submission/submit`;
    const control = {
      first: () => control,
      evaluate: async () => true,
      click: async () => {
        if (scenario.clickFailure) throw new Error("controlled click failure");
        void handler({
          request: () => ({
            url: () => url,
            method: () => "POST",
            headers: () => ({}),
            postDataBuffer: () => Buffer.from("{}"),
          }),
          fulfill: async (reply: {
            status: number;
            headers: Record<string, string>;
            body: Buffer;
          }) => {
            const response = {
              url: () => url,
              request: () => ({ method: () => "POST" }),
              ok: () => reply.status >= 200 && reply.status < 300,
              headers: () => reply.headers,
              json: async () => {
                bodyRead = true;
                return JSON.parse(reply.body.toString());
              },
            };
            if (predicate(response)) deliver(response);
          },
          abort: vi.fn(),
        });
      },
    };
    const page = {
      route: async (_pattern: string, callback: typeof handler) => {
        handler = callback;
      },
      unroute: vi.fn(),
      context: () => ({ request: {} }),
      goto: async () => ({}),
      locator: () => control,
      waitForResponse: (
        match: typeof predicate,
        options: { timeout: number },
      ) => {
        predicate = match;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("controlled response waiter expired")),
            options.timeout,
          );
          deliver = (value) => {
            clearTimeout(timer);
            resolve(value);
          };
        });
      },
    };
    const callback = harness.callbacks.get(
      "fleet-submit-read-withdraw-resubmit executes its declared operational contract",
    )!;
    const outcome = callback({ page }).then(
      () => null,
      (error) => error as Error,
    );
    await vi.advanceTimersByTimeAsync(scenario.clickFailure ? 30_001 : 10_400);
    if (scenario.succeeds) expect(await outcome).toBeNull();
    else expect(await outcome).toBeInstanceOf(Error);
    expect(bodyRead).toBe(!scenario.clickFailure);
    expect(nativeFetch).toHaveBeenCalledTimes(
      scenario.clickFailure
        ? 0
        : scenario.succeeds || scenario.readbackState === "draft"
          ? 2
          : 1,
    );
    expect(harness.afterEachCallbacks).toHaveLength(1);
    for (const cleanup of harness.afterEachCallbacks) await cleanup({ page });
    await harness.flush();
    const evidence = JSON.parse(
      readFileSync(
        join(directory, "operational-browser-evidence.json"),
        "utf8",
      ),
    );
    if (scenario.succeeds)
      expect(evidence.evidence).toContainEqual(
        expect.objectContaining({
          kind: "mutation-readback",
          readbackState: "submitted",
        }),
      );
    else
      expect(
        evidence.evidence.filter(
          (entry: { kind: string }) => entry.kind === "mutation-readback",
        ),
      ).toHaveLength(0);
    expect(JSON.stringify(evidence)).not.toMatch(
      /controlled-(application|invocation)-proof/,
    );
  },
);

async function runWorker(index: number, label: string) {
  harness.workerIndex = index;
  harness.callbacks.clear();
  harness.beforeAllCallbacks.length = 0;
  vi.resetModules();
  await import("../../e2e/operational-browser-acceptance.spec");
  // Import registers hooks; this fixture manually runs only retired-surface
  // callbacks and does not claim to exercise the separate issuer lifecycle.
  expect(harness.beforeAllCallbacks).toHaveLength(1);
  const callback = harness.callbacks.get(
    "retired Concierge remains unreachable",
  );
  expect(callback).toBeDefined();
  await callback!({
    request: {
      get: async () => ({
        status: () => 404,
        url: () => `https://retired.example.invalid/${label}`,
      }),
    },
  });
  await harness.flush();
}

it("the actual spec retains previous worker events after failure/reload and afterAll", async () => {
  await runWorker(0, "before-worker-failure");
  await runWorker(1, "after-worker-restart");
  const result = JSON.parse(
    readFileSync(join(directory, "operational-browser-evidence.json"), "utf8"),
  );
  expect(result.candidateSha).toBe(sha);
  expect(result.manifest).toBe("invocation-manifest.json");
  expect(result.evidence.map((entry: { url: string }) => entry.url)).toEqual([
    "https://retired.example.invalid/before-worker-failure",
    "https://retired.example.invalid/after-worker-restart",
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it("retains actual test/worker/retry attribution rather than treating retries as one pass", async () => {
  await runWorker(0, "first");
  await runWorker(1, "second");
  const result = JSON.parse(
    readFileSync(join(directory, "operational-browser-evidence.json"), "utf8"),
  );
  expect(
    result.evidence.map((entry: { workerIndex: number }) => entry.workerIndex),
  ).toEqual([0, 1]);
  for (const entry of result.evidence) {
    expect(entry.testId).toBe("retired-surface-test");
    expect(entry.retry).toBe(0);
    expect(entry.kind).toBe("retired-surface");
    expect(entry.status).toBe(404);
  }
});
