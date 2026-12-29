import {
  PASSENGER_FEE_CONTENT_HASH,
  PASSENGER_FEE_DISCLOSURE_VERSION,
} from "@drts/contracts";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { AUTH_SCOPE_PRESETS } from "../../../apps/api/src/common/auth/auth.constants";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { JwtAuthService } from "../../../apps/api/src/common/auth/jwt-auth.service";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuthController } from "../../../apps/api/src/modules/auth/auth.controller";
import { IdentityController } from "../../../apps/api/src/modules/identity/identity.controller";
import { IdentityRepository } from "../../../apps/api/src/modules/identity/identity.repository";
import {
  cancellationResults,
  runFourStageOwnedCancellations,
} from "../../e2e/owned-referral-business-journey/four-stage-cancellations";
import {
  Evidence,
  JourneyFailure,
  NativeTransport,
  camelWire,
  object,
  persistPrivateJson,
  records,
  requireFact,
  terminalizeOwnOrder,
  text,
  type CallOptions,
  type CallResult,
  type ObjectData,
  type Role,
} from "../../e2e/owned-referral-business-journey/protocol";
import {
  R14_ALL_STAGE_A_DOC_TYPES,
  R14_DRIVER_DOC_TYPES,
  buildR14StageAProjection,
  type R14ExpectedContext,
  type R14StageADocumentFact,
} from "../../e2e/owned-referral-business-journey/r14-approved-renewal";
import {
  RunFinalizer,
  cancellationCleanupNeeded,
  cancellationCleanupPhase,
  completeOwnCancellationCleanup,
  finalizeAfterRunner,
  handoffOwnCancellations,
  type FinalizationPorts,
  type FinalizationReason,
  type OrderCustody,
  type RunCustodySnapshot,
  type StepRunner,
} from "../../e2e/owned-referral-business-journey/run-finalization";

const DEFINITION = "c".repeat(40);
const RUNTIME = "1".repeat(40);
const INVITATION = "INVITE-SECRET-0001";
const TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvd25lZCJ9.c2lnbmF0dXJlLXZhbHVl";
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Harness = {
  dir: string;
  finalizer: RunFinalizer;
  custody: RunCustodySnapshot;
  evidence: Evidence;
  cleanupErrors: string[];
  planCalls: FinalizationReason[];
  stopCalls: number;
  facts: () => Promise<Record<string, unknown>>;
  artifact: (name: string) => Promise<Record<string, unknown>>;
};

/**
 * Budget for tests whose first step must start and then run out of budget
 * ("unknown-budget-exhausted"). Before each step the finalizer fsyncs an
 * in-flight fact; on a slow CI disk that write alone took over 300 ms, so a
 * 300 ms budget expired before the step started and the outcome became
 * "not-attempted-budget-exhausted" (flaky shard failures on 2026-11-11).
 * These steps are held by deferred promises, not timers, so a larger
 * budget changes only how long each test waits.
 */
const STEP_BUDGET_MS = 1_500;

/**
 * Write budget for tests that expect the real artifact writes to land
 * ("written"). Each write fsyncs the file and its directory; on a loaded CI
 * shard one of them took over 300 ms, so the artifact outcome became
 * "unknown-write-budget-exhausted" (ci-integ 45353828025 shard 4/4,
 * 2026-11-24). A deliberately stalled write is waited on once per slot, so a
 * larger budget changes only how long that single wait lasts.
 */
const REAL_WRITE_BUDGET_MS = 1_500;

async function harness(
  plan: (
    step: StepRunner,
    h: Harness,
    reason: FinalizationReason,
  ) => Promise<void>,
  overrides: Partial<FinalizationPorts> = {},
  orders: OrderCustody[] = [],
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "owned-finalization-"));
  const h = {
    dir,
    custody: {
      orders,
      supply: [
        {
          actor: "first",
          driverId: id(901),
          vehicleId: id(902),
          deviceId: id(903),
          bindingId: id(904),
          invitationIssued: true,
        },
        { actor: "second", invitationIssued: false },
      ],
      sessions: [
        { role: "admin", sessionId: id(801) },
        { role: "ops", sessionId: id(802) },
        { role: "referral", sessionId: undefined },
      ],
    },
    evidence: new Evidence(),
    cleanupErrors: [] as string[],
    planCalls: [] as FinalizationReason[],
    stopCalls: 0,
    facts: async () =>
      JSON.parse(
        await readFile(
          join(dir, "cancellations/run-finalization-facts.json"),
          "utf8",
        ),
      ),
    artifact: async (name: string) =>
      JSON.parse(await readFile(join(dir, name), "utf8")),
  } as Harness;
  h.finalizer = new RunFinalizer({
    definitionSha: DEFINITION,
    runtimeSha: RUNTIME,
    nonce: "owned-referral-40689200536-nonce",
    checkpointFile: join(dir, "cancellations/run-finalization-facts.json"),
    persist: persistPrivateJson,
    custody: () => h.custody,
    secrets: () => [TOKEN, INVITATION, undefined],
    onCleaned: (stage) => h.evidence.record({ stage, result: "cleaned" }),
    onFailed: (stage, error) => {
      h.cleanupErrors.push(stage);
      h.evidence.failure(error);
    },
    stopInterruptedBody: async () => {
      h.stopCalls++;
    },
    plan: async (step, reason) => {
      h.planCalls.push(reason);
      await plan(step, h, reason);
    },
    artifacts: [
      {
        name: "supplemental-custody-persist",
        path: join(dir, "TEN03-06-custody.json"),
        build: (summary) => ({
          definitionSha: DEFINITION,
          finalization: summary,
        }),
      },
      {
        name: "journey-evidence-persist",
        path: join(dir, "journey-evidence.json"),
        build: (summary) => ({
          definitionSha: DEFINITION,
          cleanupErrors: [...h.cleanupErrors],
          events: h.evidence.events,
          finalization: summary,
        }),
      },
    ],
    ...overrides,
  });
  return h;
}

// The seven acknowledged journals of FULL 40689200536: main + C1–C4 + two
// reservations; no redispatched journal existed.
function sevenAcknowledged(): OrderCustody[] {
  return [
    {
      slot: "main",
      orderId: id(1),
      journalState: "acknowledged",
      bodySha256: "a".repeat(64),
      journalFile: "booking-write-journal.json",
      ownerTerminal: true,
    },
    ...(
      [
        "unassigned",
        "assigned-not-arrived",
        "arrived-not-started",
        "on-trip",
      ] as const
    ).map(
      (slot, index): OrderCustody => ({
        slot,
        orderId: id(10 + index),
        journalState: "acknowledged",
        journalFile: `cancellations/${slot}-booking-write-journal.json`,
        taskId: index ? id(20 + index) : undefined,
        assignmentId: index ? id(30 + index) : undefined,
        ownerTerminal: true,
        ownerRecovery: index ? "normal-driver-completion" : "already-terminal",
      }),
    ),
    ...(["reservation-1", "reservation-2"] as const).map(
      (slot, index): OrderCustody => ({
        slot,
        orderId: id(40 + index),
        journalState: "acknowledged",
        bodySha256: String(index).repeat(64),
        journalFile: `TEN03-06/${slot}/booking-write-journal.json`,
        ownerTerminal: false,
      }),
    ),
  ];
}

const never = () => new Promise<never>(() => undefined);

describe("owned FULL run finalization custody", () => {
  it("(a) a real exhausted budget bounds the sequence and still writes evidence", async () => {
    const h = await harness(
      async (step) => {
        await step("own-order-normal-terminalization", never);
        await step("own-Admin-session-revoked", async () => undefined);
      },
      // Also covers the real fsync'd in-flight fact written before the step.
      { budgetMs: STEP_BUDGET_MS },
    );
    const started = Date.now();
    const result = await h.finalizer.run("failed");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.steps).toEqual([
      {
        stage: "own-order-normal-terminalization",
        outcome: "unknown-budget-exhausted",
      },
      {
        stage: "own-Admin-session-revoked",
        outcome: "not-attempted-budget-exhausted",
      },
    ]);
    expect(h.cleanupErrors).toEqual([
      "own-order-normal-terminalization",
      "own-Admin-session-revoked",
    ]);
    expect(result.artifacts.map((a) => a.outcome)).toEqual([
      "written",
      "written",
    ]);
    const journey = await h.artifact("journey-evidence.json");
    expect(journey.finalization).toMatchObject({
      reason: "failed",
      budgetMs: STEP_BUDGET_MS,
    });
    const facts = await h.facts();
    expect(facts.status).toBe("finalized");
    expect(facts.wholeRunPassed).toBe(false);
  });

  it("(b) a runner timeout after seven ACKs finalizes from afterEach with full custody", async () => {
    const calls: string[] = [];
    const api = (path: string) => calls.push(path);
    const h = await harness(
      async (step, harnessState) => {
        for (const order of harnessState.custody.orders.filter(
          (o) => !o.ownerTerminal,
        ))
          await step(
            `supplemental-${order.slot}-normal-terminalization`,
            async () => {
              await guarded(
                `https://ops.invalid/orders/${order.orderId}/cancel`,
              );
              order.ownerTerminal = true;
            },
          );
      },
      {},
      sevenAcknowledged(),
    );
    const guarded = h.finalizer.guardFetch((async (input: unknown) => {
      api(String(input));
      return new Response("{}");
    }) as typeof fetch);
    await h.finalizer.checkpoint("low-rating-matrix");
    await h.finalizer.checkpoint("supplemental-reservation-2-original-booking");
    const running = await h.facts();
    expect(running.status).toBe("running");
    expect((running.orders as unknown[]).length).toBe(7);
    // The orphaned body continues after the runner moved on; afterEach runs.
    const result = await finalizeAfterRunner(h.finalizer, "timedOut");
    await expect(guarded("https://ops.invalid/booking")).rejects.toThrow(
      "business-request-after-finalization-start",
    );
    await expect(
      h.finalizer.checkpoint("redispatch-to-second"),
    ).rejects.toThrow("business-phase-after-finalization-start");
    expect(result?.reason).toBe("runner-timedOut");
    expect(h.stopCalls).toBe(1);
    expect(calls).toEqual([
      `https://ops.invalid/orders/${id(40)}/cancel`,
      `https://ops.invalid/orders/${id(41)}/cancel`,
    ]);
    expect(result?.unresolved).toEqual(["run-runner-timedOut"]);
    const facts = await h.facts();
    expect(facts.status).toBe("finalized");
    expect(facts.wholeRunPassed).toBe(false);
    expect((facts.phases as { phase: string }[]).map((p) => p.phase)).toEqual([
      "low-rating-matrix",
      "supplemental-reservation-2-original-booking",
    ]);
    const orders = facts.orders as Record<string, unknown>[];
    expect(orders.map((o) => o.slot)).toEqual([
      "main",
      "unassigned",
      "assigned-not-arrived",
      "arrived-not-started",
      "on-trip",
      "reservation-1",
      "reservation-2",
    ]);
    expect(
      orders.every(
        (o) => o.journalState === "acknowledged" && o.ownerTerminal === true,
      ),
    ).toBe(true);
    expect(await h.artifact("TEN03-06-custody.json")).toMatchObject({
      finalization: { reason: "runner-timedOut" },
    });
    expect(await h.artifact("journey-evidence.json")).toMatchObject({
      cleanupErrors: [],
      finalization: { reason: "runner-timedOut" },
    });
  });

  it("(c) a throw before the footer still writes TEN and journey evidence", async () => {
    const h = await harness(async (step) => {
      await step("own-synthetic-driver-offline", async () => undefined);
      throw new JourneyFailure("plan-invariant-broken");
    });
    const result = await h.finalizer.run("failed");
    expect(result.planError).toBe("plan-invariant-broken");
    expect(result.unresolved).toContain("finalization-plan-aborted");
    expect(h.cleanupErrors).toEqual(["finalization-plan-aborted"]);
    expect(result.artifacts).toEqual([
      { name: "supplemental-custody-persist", outcome: "written" },
      { name: "journey-evidence-persist", outcome: "written" },
    ]);
    expect(await h.artifact("journey-evidence.json")).toMatchObject({
      cleanupErrors: ["finalization-plan-aborted"],
      finalization: { planError: "plan-invariant-broken" },
    });
  });

  it("(d) one failed cleanup call does not stop later steps or evidence", async () => {
    const h = await harness(async (step) => {
      await step("own-synthetic-driver-offline", async () => undefined);
      await step("own-Driver-binding-revoked", () => {
        throw new JourneyFailure("own-binding-revoke", 503);
      });
      await step("own-Referral-session-self-revoked", async () => undefined);
    });
    const result = await h.finalizer.run("completed");
    expect(result.steps.map((s) => s.outcome)).toEqual([
      "cleaned",
      "failed",
      "cleaned",
    ]);
    expect(h.cleanupErrors).toEqual(["own-Driver-binding-revoked"]);
    expect(h.evidence.events).toContainEqual({
      stage: "own-binding-revoke",
      status: 503,
      result: "failed",
    });
    expect(result.unresolved).toEqual(["own-Driver-binding-revoked-failed"]);
    const facts = await h.facts();
    expect(facts.wholeRunPassed).toBe(false);
    expect((facts.finalization as { steps: unknown[] }).steps).toHaveLength(3);
  });

  it("(e) duplicate finalization executes the plan at most once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let executed = 0;
    const h = await harness(async (step) => {
      await step("own-Admin-session-revoked", async () => {
        executed++;
        await gate;
      });
    });
    const fromBody = h.finalizer.run("failed");
    const fromAfterEach = finalizeAfterRunner(h.finalizer, "timedOut");
    release();
    const [first, second] = await Promise.all([fromBody, fromAfterEach]);
    expect(second).toBe(first);
    expect(await h.finalizer.run("completed")).toBe(first);
    // The runner's abandon is authoritative over the body's own report.
    expect(first.reason).toBe("runner-timedOut");
    expect(first.supersededReasons).toEqual(["failed"]);
    // It arrived before the plan began, so the plan sees it and stops the body.
    expect(h.planCalls).toEqual(["runner-timedOut"]);
    expect(executed).toBe(1);
    expect(h.stopCalls).toBe(1);
    expect(await finalizeAfterRunner(undefined, "timedOut")).toBeUndefined();
  });

  it("(f) an unknown ACK is retained without retry or terminal assumption", async () => {
    const h = await harness(async () => undefined, {}, [
      {
        slot: "main",
        journalState: "ack_unknown",
        bodySha256: "b".repeat(64),
        journalFile: "booking-write-journal.json",
      },
      { slot: "reservation-1", orderId: id(40), journalState: "acknowledged" },
    ]);
    const result = await h.finalizer.run("failed");
    expect(result.steps).toEqual([]);
    expect(result.unresolved).toEqual([
      "run-failed",
      "main-booking-ACK-unknown-original-journal-retained",
      "reservation-1-owned-order-terminal-not-observed",
    ]);
    const orders = (await h.facts()).orders as Record<string, unknown>[];
    expect(orders[0]).toMatchObject({
      slot: "main",
      orderId: null,
      journalState: "ack_unknown",
      ownerTerminal: null,
    });
    expect(orders[1]).toMatchObject({ orderId: id(40), ownerTerminal: null });
  });

  it("(g) disk errors are recorded, body checkpoints fail closed and private values are redacted", async () => {
    const h = await harness(
      async (step) => {
        await step("own-Ops-session-self-revoked", async () => undefined);
      },
      {
        persist: async () => {
          throw Object.assign(new Error("disk"), { code: "ENOSPC" });
        },
      },
      [
        {
          slot: "main",
          orderId: TOKEN,
          journalState: "acknowledged",
          ownerRecovery: `x-${INVITATION}`,
        },
      ],
    );
    h.custody.supply[1] = {
      actor: "second",
      bindingId: INVITATION,
      deviceId: "has space",
    };
    await expect(
      h.finalizer.checkpoint("main-original-booking"),
    ).rejects.toThrow("business-checkpoint-not-durable");
    const result = await h.finalizer.run("failed");
    expect(result.checkpointWriteFailures).toBeGreaterThan(0);
    expect(result.steps).toEqual([
      { stage: "own-Ops-session-self-revoked", outcome: "cleaned" },
    ]);
    expect(result.artifacts.map((a) => a.outcome)).toEqual([
      "failed",
      "failed",
    ]);
    expect(result.unresolved).toEqual(
      expect.arrayContaining([
        "supplemental-custody-persist-not-written",
        "journey-evidence-persist-not-written",
      ]),
    );
    expect(result.unresolved).toContain("run-finalization-facts-not-durable");
    expect(result.wholeRunPassed).toBe(false);
    expect(h.cleanupErrors).toEqual([
      "run-finalization-facts-persist",
      "supplemental-custody-persist",
      "journey-evidence-persist",
      "run-finalization-final-facts-persist",
    ]);
    // The same private custody through a working disk never reaches the file.
    const clean = await harness(async () => undefined, {}, h.custody.orders);
    clean.custody.supply[1] = h.custody.supply[1]!;
    await clean.finalizer.checkpoint("main-original-booking");
    const raw = await readFile(
      join(clean.dir, "cancellations/run-finalization-facts.json"),
      "utf8",
    );
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain(INVITATION);
    expect(raw).not.toContain(id(801));
    const facts = JSON.parse(raw);
    expect(facts.orders[0]).toMatchObject({
      orderId: "redacted",
      ownerRecovery: "redacted",
    });
    expect(facts.supply[1]).toMatchObject({
      bindingId: "redacted",
      deviceId: "redacted",
    });
    expect(facts.sessions[0]).toMatchObject({ role: "admin", known: true });
    expect(facts.sessions[0].fingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(facts.sessions[2]).toMatchObject({
      role: "referral",
      known: false,
      fingerprint: null,
    });
  });

  it("(h) a normal positive run keeps all eight owned orders, roles and states", async () => {
    const orders = [
      ...sevenAcknowledged(),
      {
        slot: "redispatched",
        orderId: id(50),
        journalState: "acknowledged",
        bodySha256: "e".repeat(64),
        journalFile: "TEN03-06/redispatched/booking-write-journal.json",
        ownerTerminal: true,
      } as OrderCustody,
    ];
    const h = await harness(
      async (step, state) => {
        for (const order of state.custody.orders.filter(
          (o) => !o.ownerTerminal,
        ))
          await step(
            `supplemental-${order.slot}-normal-terminalization`,
            async () => {
              order.ownerTerminal = true;
            },
          );
        await step("own-Admin-session-revoked", async () => undefined);
        await step("browser-context-closed", async () => undefined);
      },
      {},
      orders,
    );
    await h.finalizer.checkpoint("final-daily-report-readback");
    const result = await h.finalizer.run("completed");
    expect(h.stopCalls).toBe(0);
    expect(result.unresolved).toEqual([]);
    expect(h.cleanupErrors).toEqual([]);
    const facts = await h.facts();
    expect(facts.wholeRunPassed).toBe(true);
    expect(facts).toMatchObject({
      definitionSha: DEFINITION,
      runtimeSha: RUNTIME,
      nonce: "owned-referral-40689200536-nonce",
    });
    const written = facts.orders as Record<string, unknown>[];
    expect(written).toHaveLength(8);
    expect(
      written.map((o) => [o.slot, o.orderId, o.journalState, o.ownerTerminal]),
    ).toEqual(orders.map((o) => [o.slot, o.orderId, "acknowledged", true]));
    expect(written[2]).toMatchObject({
      taskId: id(21),
      assignmentId: id(31),
      ownerRecovery: "normal-driver-completion",
    });
    expect(facts.supply).toEqual([
      {
        actor: "first",
        driverId: id(901),
        vehicleId: id(902),
        deviceId: id(903),
        bindingId: id(904),
        invitationIssued: true,
      },
      {
        actor: "second",
        driverId: null,
        vehicleId: null,
        deviceId: null,
        bindingId: null,
        invitationIssued: false,
      },
    ]);
    expect(h.evidence.events.map((e) => e.stage)).toEqual([
      "supplemental-reservation-1-normal-terminalization",
      "supplemental-reservation-2-normal-terminalization",
      "own-Admin-session-revoked",
      "browser-context-closed",
      "supplemental-custody-persist",
      "journey-evidence-persist",
    ]);
  });

  it("rejects a checkpoint path outside the existing facts allowlist", () => {
    expect(
      () =>
        new RunFinalizer({
          definitionSha: DEFINITION,
          runtimeSha: RUNTIME,
          nonce: "n",
          checkpointFile: "/tmp/run-finalization.json",
          persist: async () => undefined,
          custody: () => ({ orders: [], supply: [], sessions: [] }),
          secrets: () => [],
          onCleaned: () => undefined,
          onFailed: () => undefined,
          plan: async () => undefined,
          artifacts: [],
        }),
    ).toThrow("finalization-checkpoint-outside-allowlist");
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("Codex round-1 finalization regressions", () => {
  it("(R1) a runner timeout during a started completed finalization is authoritative", async () => {
    const gate = deferred();
    const entered = deferred();
    const h = await harness(
      async (step) => {
        await step("own-Admin-session-revoked", () => {
          entered.resolve();
          return gate.promise;
        });
      },
      {},
      sevenAcknowledged().map((order) => ({ ...order, ownerTerminal: true })),
    );
    const fromBody = h.finalizer.run("completed");
    await entered.promise;
    const fromAfterEach = finalizeAfterRunner(h.finalizer, "timedOut");
    gate.resolve();
    const [body, runner] = await Promise.all([fromBody, fromAfterEach]);
    expect(runner).toBe(body);
    expect(body.reason).toBe("runner-timedOut");
    expect(body.supersededReasons).toEqual(["completed"]);
    expect(body.wholeRunPassed).toBe(false);
    expect(body.unresolved).toEqual(["run-runner-timedOut"]);
    expect(h.planCalls).toEqual(["completed"]);
    const facts = await h.facts();
    expect(facts).toMatchObject({ status: "finalized", wholeRunPassed: false });
    for (const name of ["journey-evidence.json", "TEN03-06-custody.json"])
      expect(await h.artifact(name)).toMatchObject({
        finalization: { reason: "runner-timedOut", wholeRunPassed: false },
      });
  });

  it("(R1) a runner timeout during the evidence write re-persists, never leaving a pass", async () => {
    const gate = deferred();
    let held = false;
    const h = await harness(async () => undefined, {
      persist: async (path, value) => {
        if (path.endsWith("journey-evidence.json") && !held) {
          held = true;
          await gate.promise;
        }
        await persistPrivateJson(path, value);
      },
    });
    const fromBody = h.finalizer.run("completed");
    while (!held) await sleep(5);
    const fromAfterEach = finalizeAfterRunner(h.finalizer, "interrupted");
    gate.resolve();
    const result = await fromBody;
    expect(await fromAfterEach).toBe(result);
    expect(result.reason).toBe("runner-interrupted");
    await h.finalizer.writesSettled();
    expect(await h.artifact("journey-evidence.json")).toMatchObject({
      finalization: { reason: "runner-interrupted", wholeRunPassed: false },
    });
    expect(await h.facts()).toMatchObject({ wholeRunPassed: false });
    expect(h.planCalls).toEqual(["completed"]);
  });

  it("(R1) a passed runner keeps the body result; runner-failed never relabels a body failure", async () => {
    const passed = await harness(async () => undefined);
    const ok = await passed.finalizer.run("completed");
    expect(await finalizeAfterRunner(passed.finalizer, "passed")).toBe(ok);
    expect(ok).toMatchObject({ reason: "completed", wholeRunPassed: true });
    const failed = await harness(async () => undefined);
    const body = await failed.finalizer.run("failed");
    expect(await finalizeAfterRunner(failed.finalizer, "failed")).toBe(body);
    expect(body.reason).toBe("failed");
  });

  it("(R2) an expired step lease stops later and late outbound calls of a multi-request terminalization", async () => {
    const gate = deferred();
    const firstResponse = deferred<Response>();
    const sent: string[] = [];
    let terminal = false;
    const h = await harness(
      async (step) => {
        await step(
          "supplemental-reservation-1-normal-terminalization",
          async () => {
            await gate.promise;
            await guarded("https://ops.invalid/hold", { method: "POST" });
            await guarded("https://ops.invalid/cancel", { method: "POST" });
            terminal = true;
          },
        );
        await step("own-order-normal-terminalization", async () => {
          await guarded("https://ops.invalid/second", { method: "POST" });
          await firstResponse.promise;
          await guarded("https://ops.invalid/second-readback");
        });
      },
      { budgetMs: STEP_BUDGET_MS },
    );
    const guarded = h.finalizer.guardFetch((async (input: unknown) => {
      sent.push(String(input));
      if (String(input).endsWith("/second")) return firstResponse.promise;
      return new Response("{}");
    }) as typeof fetch);
    const result = await h.finalizer.run("failed");
    expect(result.steps.map((step) => step.outcome)).toEqual([
      "unknown-budget-exhausted",
      "not-attempted-budget-exhausted",
    ]);
    // Released after the deadline: nothing new leaves and nothing back-fills.
    gate.resolve();
    firstResponse.resolve(new Response("{}"));
    await sleep(30);
    expect(sent).toEqual([]);
    expect(terminal).toBe(false);
    const cleanupErrors = [...h.cleanupErrors];
    await sleep(10);
    expect(h.cleanupErrors).toEqual(cleanupErrors);
  });

  it("(R2) an in-flight call's late response is withheld from the abandoned action", async () => {
    const response = deferred<Response>();
    const sent: string[] = [];
    let delivered = false;
    const h = await harness(
      async (step) => {
        await step("own-Driver-binding-revoked", async () => {
          await guarded("https://driver.invalid/revoke", { method: "POST" });
          delivered = true;
          await guarded("https://driver.invalid/session");
        });
      },
      { budgetMs: STEP_BUDGET_MS },
    );
    const guarded = h.finalizer.guardFetch((async (input: unknown) => {
      sent.push(String(input));
      return response.promise;
    }) as typeof fetch);
    const result = await h.finalizer.run("failed");
    expect(result.steps).toEqual([
      {
        stage: "own-Driver-binding-revoked",
        outcome: "unknown-budget-exhausted",
      },
    ]);
    response.resolve(new Response("{}"));
    await sleep(20);
    expect(sent).toEqual(["https://driver.invalid/revoke"]);
    expect(delivered).toBe(false);
    expect(result.unresolved).toContain(
      "own-Driver-binding-revoked-unknown-budget-exhausted",
    );
  });

  it("(R3) a timed-out old write that lands late never regresses a newer snapshot", async () => {
    const gate = deferred();
    const landed: string[] = [];
    let first = true;
    const h = await harness(
      async (step) => {
        await step("own-Admin-session-revoked", async () => undefined);
      },
      {
        writeBudgetMs: REAL_WRITE_BUDGET_MS,
        persist: async (path, value) => {
          if (path.endsWith("-facts.json") && first) {
            first = false;
            await gate.promise;
          }
          await persistPrivateJson(path, value);
          if (path.endsWith("-facts.json"))
            landed.push(String((value as { status: string }).status));
        },
      },
    );
    const result = await h.finalizer.run("failed");
    expect(result.checkpointWriteFailures).toBeGreaterThan(0);
    expect(result.artifacts.map((a) => a.outcome)).toEqual([
      "written",
      "written",
    ]);
    gate.resolve();
    await h.finalizer.writesSettled();
    // One write at a time in completion order, coalesced to the newest.
    expect(landed).toEqual(["finalizing", "finalized"]);
    expect((await h.facts()).status).toBe("finalized");
    await sleep(20);
    expect((await h.facts()).status).toBe("finalized");
  });

  it("(R3) a stalled disk is waited on once; every step still runs under the hard total cap", async () => {
    let actions = 0;
    const h = await harness(
      async (step) => {
        for (let i = 0; i < 18; i++)
          await step(`own-step-${i}`, async () => void actions++);
      },
      {
        budgetMs: 400,
        writeBudgetMs: 20,
        persist: () => new Promise<void>(() => undefined),
      },
    );
    const started = Date.now();
    const result = await h.finalizer.run("failed");
    const elapsed = Date.now() - started;
    expect(actions).toBe(18);
    expect(result.steps.every((step) => step.outcome === "cleaned")).toBe(true);
    expect(result.totalBudgetMs).toBe(400 + 20 * 4);
    expect(elapsed).toBeLessThan(result.totalBudgetMs);
    expect(result.artifacts.map((a) => a.outcome)).toEqual([
      "unknown-write-budget-exhausted",
      "unknown-write-budget-exhausted",
    ]);
    expect(result.checkpointWriteFailures).toBe(18 + 18 + 2);
  });

  it("(R3) a plan hanging outside any step is cut at the hard cap with evidence", async () => {
    const h = await harness(
      async (step) => {
        await step("own-synthetic-driver-offline", async () => undefined);
        await never();
      },
      { budgetMs: 30, writeBudgetMs: REAL_WRITE_BUDGET_MS },
    );
    const started = Date.now();
    const result = await h.finalizer.run("failed");
    expect(Date.now() - started).toBeLessThan(result.totalBudgetMs);
    expect(result.planError).toBe("finalization-plan-budget-exhausted");
    expect(result.artifacts.map((a) => a.outcome)).toEqual([
      "written",
      "written",
    ]);
    expect(await h.artifact("journey-evidence.json")).toMatchObject({
      finalization: { planError: "finalization-plan-budget-exhausted" },
    });
  });
});

type Ports = Parameters<typeof runFourStageOwnedCancellations>[0];

// Stateful fake of the original Admin/Ops/Driver/Referral rails. Every call goes
// through the finalizer's guarded fetch; the real helper and journal run as-is.
async function cancellationCaller(options: { handoff: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), "owned-c1-c4-"));
  const orders = new Map<string, ObjectData>();
  const tasks = new Map<string, ObjectData>();
  const log: string[] = [];
  const results = cancellationResults();
  const evidence = new Evidence();
  const cleanupErrors: string[] = [];
  let active: string | null = null;
  const driverId = "controlled-driver";
  const vehicleId = "controlled-vehicle";
  const passengerId = "controlled-passenger";
  const entrySlug = "controlled-entry";
  const route = (
    rail: string,
    method: string,
    path: string,
    body: ObjectData,
  ) => {
    if (rail === "admin") return { driverId, workState: body.workState };
    if (rail === "heartbeat") return { accepted: 1 };
    let match: RegExpExecArray | null;
    if (rail === "referral") {
      if (path === "/api/referral/fees")
        return {
          disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          contentHash: PASSENGER_FEE_CONTENT_HASH,
          acknowledgedAt: "2026-10-20T00:00:00.000Z",
        };
      if (path === "/api/referral/active")
        return active
          ? { active: true, trip: { ...orders.get(active) } }
          : { active: false, trip: null };
      if (path === "/api/referral/quote")
        return {
          quoteId: randomUUID(),
          feeDisclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
          feeContentHash: PASSENGER_FEE_CONTENT_HASH,
          fixedPrice: false,
          isGuaranteed: false,
          timingMode: "immediate",
          requestedScheduledAt: null,
          pickupAddress: body.pickupAddress,
          dropoffAddress: body.dropoffAddress,
        };
      if (path === "/api/referral/booking") {
        const orderId = randomUUID();
        orders.set(orderId, {
          orderId,
          status: "created",
          partnerEntrySlug: entrySlug,
          passenger: { passengerId },
          createdAt: new Date().toISOString(),
          cancelableUntil: new Date(Date.now() - 60_000).toISOString(),
          dispatchSemantics: "reservation",
          serviceBucket: "business_dispatch",
          serviceProductCode: null,
          businessDispatchSubtype: "enterprise_dispatch",
          referralPassengerLifecycle: {
            quote: {
              quoteId: body.quoteId,
              serviceProductCode: "enterprise_dispatch",
              businessDispatchSubtype: "enterprise_dispatch",
            },
          },
          fixedPrice: false,
          proofRequirements: { minPhotoCount: 1 },
        });
        active = orderId;
        return {
          orderId,
          quote: { quoteId: body.quoteId },
          feeConfirmation: {
            orderId,
            quoteId: body.quoteId,
            disclosureVersion: body.feeDisclosureVersion,
            contentHash: PASSENGER_FEE_CONTENT_HASH,
            feeConfirmedAt: new Date().toISOString(),
          },
        };
      }
      if ((match = /^\/api\/referral\/cancel\/([^/]+)$/.exec(path))) {
        const order = orders.get(match[1]!)!;
        if (!["created", "cancelled"].includes(String(order.status)))
          throw new JourneyFailure("unit-policy-denial", 409);
        if (order.status !== "cancelled")
          Object.assign(order, {
            status: "cancelled",
            cancelledAt: new Date().toISOString(),
          });
        if (active === order.orderId) active = null;
        return { ...order };
      }
      if ((match = /^\/api\/referral\/history\/([^/]+)$/.exec(path)))
        return { ...orders.get(match[1]!) };
      if (path === "/api/referral/history")
        return {
          items: [...orders.values()].filter((order) =>
            ["cancelled", "completed"].includes(String(order.status)),
          ),
        };
    }
    if (rail === "ops") {
      if ((match = /^\/orders\/([^/]+)$/.exec(path)))
        return { ...orders.get(match[1]!) };
      if ((match = /^\/orders\/([^/]+)\/dispatch$/.exec(path)))
        return { dispatchJobId: `dispatch-${match[1]}` };
      if (/^\/dispatch\/tasks\/[^/]+\/candidates/.test(path))
        return {
          items: [
            {
              driverId,
              vehicleId,
              serviceBuckets: ["business_dispatch"],
              eligibilityDecision: "eligible",
              hardReasonCodes: [],
              etaMinutes: 2,
            },
          ],
        };
      if (path === "/dispatch/assign") {
        const orderId = String(body.dispatchJobId).slice("dispatch-".length);
        orders.get(orderId)!.status = "assigned";
        const task = {
          taskId: `task-${orderId}`,
          orderId,
          driverId,
          vehicleId,
          assignmentId: `assignment-${orderId}`,
          dispatchJobId: body.dispatchJobId,
          status: "pending_acceptance",
        };
        tasks.set(task.taskId, task);
        return { ...task, status: "assigned" };
      }
    }
    if (rail === "driver") {
      if (path === "/api/auth/driver/device/revoke") return { revoked: true };
      if (path === "/api/driver/tasks")
        return { items: [...tasks.values()].map((task) => ({ ...task })) };
      match = /^\/api\/driver\/tasks\/([^/]+)(?:\/(\w+))?$/.exec(path);
      const task = match && tasks.get(match[1]!);
      if (task && !match![2]) return { ...task };
      const next: Record<string, [string, string, string]> = {
        accept: ["pending_acceptance", "accepted", "driver_accepted"],
        depart: ["accepted", "enroute_pickup", "enroute_pickup"],
        arrived_pickup: ["enroute_pickup", "arrived_pickup", "arrived_pickup"],
        start: ["arrived_pickup", "on_trip", "on_trip"],
        complete: ["on_trip", "completed", "completed"],
      };
      const transition = task && next[match![2]!];
      if (task && transition && task.status === transition[0]) {
        task.status = transition[1];
        const order = orders.get(String(task.orderId))!;
        order.status = transition[2];
        if (transition[2] === "completed" && active === order.orderId)
          active = null;
        return { ...task };
      }
    }
    throw new JourneyFailure(`unit-unexpected-${rail}-${method}-${path}`);
  };
  const inner = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const rail = url.hostname.split(".")[0]!;
    const method = init?.method ?? "GET";
    const path = `${url.pathname}${url.search}`;
    log.push(`${rail} ${method} ${path}`);
    const body = init?.body ? object(JSON.parse(String(init.body))) : {};
    return new Response(JSON.stringify(route(rail, method, path, body)));
  }) as typeof fetch;
  const rpc = async (rail: string, path: string, call: CallOptions = {}) => {
    const response = await finalizer.guardFetch(inner)(
      `https://${rail}.invalid${path}`,
      {
        method: call.method ?? "GET",
        ...(call.body ? { body: JSON.stringify(call.body) } : {}),
      },
    );
    return object(await response.json());
  };
  const callResult = (data: ObjectData): CallResult => ({
    status: 200,
    data,
    headers: new Headers(),
    bytes: Buffer.from(JSON.stringify(data)),
  });
  const interrupted = deferred();
  const reachedHang = deferred();
  let uiCancels = 0;
  const ports: Ports = {
    definitionSha: DEFINITION,
    runtimeSha: RUNTIME,
    directory: dir,
    nonce: `controlled-${randomUUID()}`,
    entrySlug,
    partnerUserRef: "controlled-subject",
    passengerId,
    completedMainOrderId: id(1),
    driverId,
    vehicleId,
    pickupAddress: "合成上車地址",
    dropoffAddress: "合成下車地址",
    pickup: { lat: 25, lng: 121 },
    passengerName: "合成測試乘客",
    passengerPhone: "0900000000",
    photoDataUrl: "data:image/png;base64,c3ludGhldGlj",
    evidence,
    referral: async (path, call) =>
      callResult(await rpc("referral", path, call)),
    adminControl: (path, call) => rpc("admin", path, call),
    opsControl: (path, call) => rpc("ops", path, call),
    driver: (path, call) => rpc("driver", path, call),
    heartbeat: async (taskId, workState) => {
      await rpc("heartbeat", `/batch/${taskId}/${workState}`, {
        method: "POST",
        body: { workState },
      });
    },
    cancelFromActualUI: async (orderId) => {
      uiCancels++;
      const command = { idempotencyKey: `controlled-cancel-${orderId}` };
      const data = await rpc("referral", `/api/referral/cancel/${orderId}`, {
        method: "POST",
        body: command,
      });
      return {
        ...callResult(data),
        command,
        requestSource: "actual-ui",
        uiDisabled: false,
      };
    },
    // The runner abandons C2 while its actual page waits on a screenshot.
    capture: async (name) => {
      if (name === "assigned-not-arrived-before") {
        reachedHang.resolve();
        await interrupted.promise;
        throw new JourneyFailure("browser-page-closed");
      }
      return { file: `${dir}/${name}.png`, bytes: 0, sha256: "0".repeat(64) };
    },
  };
  const custody: RunCustodySnapshot = { orders: [], supply: [], sessions: [] };
  const finalizer: RunFinalizer = new RunFinalizer({
    definitionSha: DEFINITION,
    runtimeSha: RUNTIME,
    nonce: "owned-referral-c1-c4-nonce",
    checkpointFile: join(dir, "cancellations/run-finalization-facts.json"),
    persist: persistPrivateJson,
    custody: () => ({
      ...custody,
      orders: results.map((stage) => ({
        slot: stage.stage,
        orderId: stage.orderId,
        journalState: stage.journalState,
        taskId: stage.taskId,
        assignmentId: stage.assignmentId,
        ownerTerminal: [
          "already-terminal",
          "normal-passenger-cancel",
          "normal-driver-completion",
        ].includes(String(stage.recovery)),
        ownerRecovery: stage.recovery,
      })),
    }),
    secrets: () => [],
    onCleaned: (stage) => evidence.record({ stage, result: "cleaned" }),
    onFailed: (stage, error) => {
      cleanupErrors.push(stage);
      evidence.failure(error);
    },
    stopInterruptedBody: async () => interrupted.resolve(),
    // Same order as the spec plan: C1–C4 before any binding revoke.
    plan: async (cleanup) => {
      if (options.handoff && cancellationCleanupNeeded(handoff, results))
        await cleanup("own-cancellation-cases-normal-terminalization", () =>
          completeOwnCancellationCleanup(handoff, results),
        );
      await cleanup("own-Driver-binding-revoked", () =>
        rpc("driver", "/api/auth/driver/device/revoke", { method: "POST" }),
      );
    },
    artifacts: [],
  });
  const handoff = finalizer.handoff(cancellationCleanupPhase(results));
  const run = options.handoff
    ? handoffOwnCancellations(handoff, runFourStageOwnedCancellations)
    : runFourStageOwnedCancellations;
  let bodyError: unknown;
  const body = run(ports, results).catch((error: unknown) => {
    bodyError = error;
  });
  return {
    finalizer,
    results,
    orders,
    log,
    cleanupErrors,
    reachedHang: reachedHang.promise,
    body: () => body.then(() => bodyError),
    uiCancels: () => uiCancels,
    facts: async (stage: string) =>
      JSON.parse(
        await readFile(join(dir, `cancellations/${stage}-facts.json`), "utf8"),
      ),
  };
}

describe("C1–C4 per-case cleanup through the real caller wiring", () => {
  it("(R4) an ACKed active case abandoned by the runner still terminalizes before revoke", async () => {
    const c = await cancellationCaller({ handoff: true });
    await c.reachedHang;
    const result = await finalizeAfterRunner(c.finalizer, "timedOut");
    expect(await c.body()).toBeInstanceOf(JourneyFailure);
    const [c1, c2, c3, c4] = c.results;
    expect(c1).toMatchObject({
      result: "observed",
      recovery: "already-terminal",
    });
    expect(c2).toMatchObject({
      result: "failed",
      recovery: "normal-driver-completion",
      journalState: "acknowledged",
    });
    expect(c2!.taskId).toBe(`task-${c2!.orderId}`);
    expect(c3).toMatchObject({ result: "unexecuted" });
    expect(c4).toMatchObject({ result: "unexecuted" });
    expect(c3!.orderId).toBeUndefined();
    expect(c.orders.get(c1!.orderId!)!.status).toBe("cancelled");
    expect(c.orders.get(c2!.orderId!)!.status).toBe("completed");
    // Only C1's actual UI cancel ran; C2's main line never resumed.
    expect(c.uiCancels()).toBe(1);
    expect(
      c.log.filter((l) => l.includes("/api/referral/booking")),
    ).toHaveLength(2);
    const complete = c.log.indexOf(
      `driver POST /api/driver/tasks/task-${c2!.orderId}/complete`,
    );
    const revoke = c.log.indexOf("driver POST /api/auth/driver/device/revoke");
    expect(complete).toBeGreaterThan(-1);
    expect(revoke).toBeGreaterThan(complete);
    expect(result?.steps).toEqual([
      { stage: "interrupted-business-body-stopped", outcome: "cleaned" },
      {
        stage: "own-cancellation-cases-normal-terminalization",
        outcome: "cleaned",
      },
      { stage: "own-Driver-binding-revoked", outcome: "cleaned" },
    ]);
    expect(result?.unresolved).toEqual(["run-runner-timedOut"]);
    expect((await c.facts("assigned-not-arrived")).result).toMatchObject({
      recovery: "normal-driver-completion",
    });
    // The finalizer's own facts carry both C1/C2 owned orders as terminal.
    const facts = JSON.parse(
      await readFile(
        join(
          (await c.facts("unassigned")).result.factsFile.replace(
            /unassigned-facts\.json$/,
            "",
          ),
          "run-finalization-facts.json",
        ),
        "utf8",
      ),
    );
    expect(
      (facts.orders as Record<string, unknown>[])
        .filter((o) => o.orderId)
        .map((o) => [o.slot, o.ownerTerminal]),
    ).toEqual([
      ["unassigned", true],
      ["assigned-not-arrived", true],
    ]);
  });

  it("(R4) without the handoff the same abandon leaves the ACKed case retained (the defect)", async () => {
    const c = await cancellationCaller({ handoff: false });
    await c.reachedHang;
    await finalizeAfterRunner(c.finalizer, "timedOut");
    await c.body();
    const c2 = c.results[1]!;
    expect(c2).toMatchObject({
      result: "failed",
      recovery: "retained-unresolved",
    });
    expect(c.orders.get(c2.orderId!)!.status).toBe("driver_accepted");
    expect(c.log.some((l) => l.endsWith("/complete"))).toBe(false);
  });

  it("(R4) after finalization starts a case's main line stays refused", async () => {
    const f = new RunFinalizer({
      definitionSha: DEFINITION,
      runtimeSha: RUNTIME,
      nonce: "n-handoff",
      checkpointFile: join(
        await mkdtemp(join(tmpdir(), "owned-handoff-")),
        "cancellations/run-finalization-facts.json",
      ),
      persist: persistPrivateJson,
      custody: () => ({ orders: [], supply: [], sessions: [] }),
      secrets: () => [],
      onCleaned: () => undefined,
      onFailed: () => undefined,
      plan: async () => undefined,
      artifacts: [],
    });
    const results = cancellationResults();
    const handoff = f.handoff(cancellationCleanupPhase(results));
    let calls = 0;
    const port = handoff.port(async () => void calls++);
    await port();
    await f.run("runner-timedOut");
    await expect(port()).rejects.toThrow(
      "business-request-after-finalization-start",
    );
    results[0]!.result = "failed";
    // Cleanup phase but the finalizer never lent a step: refused, not hung.
    await expect(port()).rejects.toThrow(
      "own-case-cleanup-outside-finalizer-step",
    );
    expect(calls).toBe(1);
    expect(cancellationCleanupNeeded(handoff, results)).toBe(false);
  });
});

// The actual main-order cleanup caller: NativeTransport over the finalizer's
// guarded fetch, terminalizeOwnOrder, then the owner-recorded terminal fact.
function terminalReadbackCaller(readback: () => ReadableStream<Uint8Array>) {
  const sent: string[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const envelope = (data: ObjectData, body?: ReadableStream<Uint8Array>) =>
    new Response(body ?? JSON.stringify({ data }), {
      headers: {
        "content-type": "application/json",
        "x-drts-candidate-sha": RUNTIME,
      },
    });
  let reads = 0;
  const inner = (async (input: unknown, init?: RequestInit) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    signals.push(init?.signal);
    if (init?.method === "POST")
      return envelope({ orderId: id(1), status: "cancelled" });
    return ++reads === 1
      ? envelope({ orderId: id(1), status: "created" })
      : envelope({}, readback());
  }) as typeof fetch;
  return { sent, signals, inner };
}

function gatedStream(chunks: string[]) {
  const gate = deferred();
  const stream = () =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        await gate.promise;
        for (const chunk of chunks)
          controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
  return { gate, stream };
}

const TERMINAL_READBACK = [
  '{"data":{"orderId":"',
  `${id(1)}","status":"cancelled"}}`,
];

async function mainCleanupHarness(
  readback: () => ReadableStream<Uint8Array>,
  budgetMs: number,
) {
  const caller = terminalReadbackCaller(readback);
  const order: OrderCustody = {
    slot: "main",
    orderId: id(1),
    journalState: "acknowledged",
    ownerTerminal: false,
  };
  const h = await harness(
    async (step) => {
      await step("own-order-normal-terminalization", async () => {
        await terminalizeOwnOrder(
          id(1),
          async () =>
            object((await tx.call("opsApi", `/api/orders/${id(1)}`)).data),
          () =>
            tx.call("opsApi", `/api/orders/${id(1)}/cancel`, {
              method: "POST",
              body: { reason: "Own synthetic consumer cleanup" },
            }),
        );
        order.ownerTerminal = true;
      });
    },
    { budgetMs },
    [order],
  );
  // Invoked only from the plan, after construction.
  const tx = new NativeTransport(
    {
      api: "https://api.example.test",
      admin: "https://admin.example.test",
      ops: "https://ops.example.test",
      fleet: "https://fleet.example.test",
      referral: "https://referral.example.test",
    },
    RUNTIME,
    {},
    h.finalizer.guardFetch(caller.inner),
  );
  return { ...caller, h, order };
}

describe("Codex round-2 finalization regressions", () => {
  it("(R2) a terminal readback whose body arrives after the lease never back-fills custody", async () => {
    const readback = gatedStream(TERMINAL_READBACK);
    const { h, order, sent, signals } = await mainCleanupHarness(
      readback.stream,
      300,
    );
    const result = await h.finalizer.run("failed");
    expect(result.steps).toEqual([
      {
        stage: "own-order-normal-terminalization",
        outcome: "unknown-budget-exhausted",
      },
    ]);
    // Headers resolved inside the lease; only the body is late.
    expect(sent).toEqual([
      `GET /api/orders/${id(1)}`,
      `POST /api/orders/${id(1)}/cancel`,
      `GET /api/orders/${id(1)}`,
    ]);
    readback.gate.resolve();
    await sleep(30);
    expect(order.ownerTerminal).toBe(false);
    expect(result.unresolved).toEqual(
      expect.arrayContaining([
        "main-owned-order-terminal-not-observed",
        "own-order-normal-terminalization-unknown-budget-exhausted",
      ]),
    );
    expect(result.wholeRunPassed).toBe(false);
    // The original per-request 15 s transport deadline is still applied.
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(h.cleanupErrors).toEqual(["own-order-normal-terminalization"]);
  });

  it("(R2) a normal chunked terminal readback inside the lease is adopted", async () => {
    const readback = gatedStream(TERMINAL_READBACK);
    readback.gate.resolve();
    const { h, order } = await mainCleanupHarness(readback.stream, 5_000);
    const result = await h.finalizer.run("completed");
    expect(result.steps).toEqual([
      { stage: "own-order-normal-terminalization", outcome: "cleaned" },
    ]);
    expect(order.ownerTerminal).toBe(true);
    expect(result.unresolved).toEqual([]);
    expect(result.wholeRunPassed).toBe(true);
  });

  it("(R2) a body read already waiting when the lease closes is rejected, not left to deliver", async () => {
    const readback = gatedStream(TERMINAL_READBACK);
    let rejected: unknown;
    const h = await harness(
      async (step) => {
        await step("own-Driver-binding-revoked", async () => {
          const response = await guarded("https://driver.invalid/revoke");
          await response.text().catch((error: unknown) => {
            rejected = error;
            throw error;
          });
        });
      },
      { budgetMs: 300 },
    );
    const guarded = h.finalizer.guardFetch(
      (async () => new Response(readback.stream())) as typeof fetch,
    );
    await h.finalizer.run("failed");
    await sleep(10);
    expect(rejected).toBeInstanceOf(JourneyFailure);
    expect((rejected as JourneyFailure).stage).toBe(
      "finalization-response-body-after-lease-closed",
    );
    readback.gate.resolve();
    await sleep(20);
  });

  it("(R5) failed custody facts writes are explicit failures and never a passed run", async () => {
    const h = await harness(
      async (step) => {
        await step("own-Ops-session-self-revoked", async () => undefined);
        await step("own-Admin-session-revoked", async () => undefined);
      },
      {
        persist: async (path, value) => {
          if (path.endsWith("run-finalization-facts.json"))
            throw Object.assign(new Error("disk"), { code: "EIO" });
          return persistPrivateJson(path, value);
        },
      },
      sevenAcknowledged().map((order) => ({ ...order, ownerTerminal: true })),
    );
    const result = await h.finalizer.run("completed");
    expect(result.checkpointWriteFailures).toBeGreaterThan(0);
    // Every later step and both artifacts still ran.
    expect(result.steps.map((step) => step.outcome)).toEqual([
      "cleaned",
      "cleaned",
    ]);
    expect(result.artifacts.map((artifact) => artifact.outcome)).toEqual([
      "written",
      "written",
    ]);
    expect(h.cleanupErrors).toContain("run-finalization-facts-persist");
    expect(result.unresolved).toContain("run-finalization-facts-not-durable");
    expect(result.wholeRunPassed).toBe(false);
    const journey = await h.artifact("journey-evidence.json");
    expect(journey.finalization).toMatchObject({ wholeRunPassed: false });
    expect(journey.cleanupErrors).toContain("run-finalization-facts-persist");
    const custody = await h.artifact("TEN03-06-custody.json");
    expect(custody.finalization).toMatchObject({ wholeRunPassed: false });
  });

  it("(R5) only the final facts write failing re-persists the artifacts as not passed", async () => {
    const h = await harness(
      async (step) => {
        await step("own-Ops-session-self-revoked", async () => undefined);
      },
      {
        persist: async (path, value) => {
          if (
            path.endsWith("run-finalization-facts.json") &&
            (value as { status?: string }).status === "finalized"
          )
            throw Object.assign(new Error("disk"), { code: "ENOSPC" });
          return persistPrivateJson(path, value);
        },
      },
      sevenAcknowledged().map((order) => ({ ...order, ownerTerminal: true })),
    );
    const result = await h.finalizer.run("completed");
    expect(result.steps).toEqual([
      { stage: "own-Ops-session-self-revoked", outcome: "cleaned" },
    ]);
    expect(result.checkpointWriteFailures).toBeGreaterThan(0);
    expect(h.cleanupErrors).toContain("run-finalization-final-facts-persist");
    expect(result.unresolved).toContain("run-finalization-facts-not-durable");
    expect(result.wholeRunPassed).toBe(false);
    const journey = await h.artifact("journey-evidence.json");
    expect(journey.finalization).toMatchObject({ wholeRunPassed: false });
    // The last durable facts are the earlier finalizing snapshot, never a pass.
    const facts = await h.facts();
    expect(facts.status).toBe("finalizing");
    expect(facts.wholeRunPassed).toBe(false);
    // Bounded: a persistent final-facts failure is not retried in a loop.
    expect(
      h.evidence.events.filter(
        (event) => event.stage === "journey-evidence-persist",
      ).length,
    ).toBe(1);
  });
});

describe("R08 original finalizer custody and Playwright request lease", () => {
  it("persists interrupted exact own raw request/IDs and refuses completed when required replay is unknown", async () => {
    const rawBody =
      '{ "description":"SIM index only", "category":"other", "severity":"normal", "relatedOrderId":"SIM-order" }';
    const h = await harness(async (step) => {
      await step("own-R08-callcenter-normal-terminalization", async () => {
        await h.finalizer.checkpointOwned("r08-own-call-custody");
      });
    });
    h.custody.r08 = {
      recording: "synthetic-index-only",
      orderId: "SIM-order",
      callId: "SIM-call",
      recordingId: "SIM-index",
      callbackTaskId: "SIM-callback",
      producers: [],
      result: "in-progress",
      cleanup: "unknown",
      transfer: {
        orderId: "SIM-order",
        callId: "SIM-call",
        recordingId: "SIM-index",
        callbackTaskId: "SIM-callback",
        transfer: "ack-unknown",
        replay: "not-attempted",
        cleanup: "not-attempted",
        unresolved: ["original-ui-transfer-unverified"],
        recording: "synthetic-index-only",
        finalizeRecording: {
          dedupeKey: "finalize_recording:call:SIM-call",
          status: "unobserved-retained",
        },
        command: {
          path: "/control-plane-proxy/callcenter/sessions/SIM-call/transfer-to-complaint",
          rawBody,
          bodySha256: "a".repeat(64),
          headers: { "Content-Type": "application/json" },
        },
      },
    };
    await h.finalizer.checkpoint("r08-before-UI-forward");
    expect(await h.facts()).toMatchObject({
      r08: {
        callId: "SIM-call",
        transfer: { command: { rawBody }, transfer: "ack-unknown" },
      },
    });
    const result = await h.finalizer.run("completed");
    expect(result.wholeRunPassed).toBe(false);
    expect(result.unresolved).toContain(
      "r08-required-original-ui-replay-unverified",
    );
    expect(result.unresolved).toContain("r08-own-terminal-readback-unverified");
    const interrupted = await finalizeAfterRunner(h.finalizer, "interrupted");
    expect(interrupted?.reason).toBe("runner-interrupted");
    expect(h.planCalls).toEqual(["completed"]);
    expect(await h.facts()).toMatchObject({
      r08: { transfer: { command: { rawBody } } },
      wholeRunPassed: false,
    });
  });

  it("same-browser request lease withholds late bytes/custody and blocks following writes after step expiry", async () => {
    const response = deferred<string>();
    const entered = deferred();
    const sent: string[] = [];
    let accepted = false;
    const h = await harness(
      async (step) => {
        await step("own-R08-callcenter-normal-terminalization", async () => {
          await h.finalizer.guardOperation(async (assertOpen) => {
            sent.push("cancel");
            entered.resolve();
            await response.promise;
            assertOpen(); // Required before any body-derived state/fulfill.
            accepted = true;
            await h.finalizer.checkpointOwned("r08-late-ACK");
          });
          await h.finalizer.guardOperation(async () => {
            sent.push("close");
          });
        });
      },
      { budgetMs: STEP_BUDGET_MS },
    );
    const finishing = h.finalizer.run("failed");
    await entered.promise;
    const result = await finishing;
    expect(result.steps[0]?.outcome).toBe("unknown-budget-exhausted");
    response.resolve("SIM late body");
    await sleep(20);
    expect(accepted).toBe(false);
    expect(sent).toEqual(["cancel"]);
    await expect(
      h.finalizer.guardOperation(async () => {
        sent.push("orphan write");
      }),
    ).rejects.toThrow("business-request-after-finalization-start");
    await expect(h.finalizer.checkpointOwned("orphan-custody")).rejects.toThrow(
      "business-phase-after-finalization-start",
    );
    expect(sent).toEqual(["cancel"]);
  });

  it("fails closed when exact R08 custody contains a token instead of changing command bytes", async () => {
    const h = await harness(async () => undefined);
    h.custody.r08 = {
      recording: "synthetic-index-only",
      orderId: "SIM-order",
      recordingId: "SIM-index",
      result: "failed",
      cleanup: "unknown",
      producers: [
        {
          step: "sessions",
          ack: "ack-unknown",
          command: {
            path: "/control-plane-proxy/callcenter/sessions",
            rawBody: TOKEN,
            bodySha256: "a".repeat(64),
            headers: { "Content-Type": "application/json" },
          },
        },
      ],
    };
    await expect(h.finalizer.checkpointOwned("r08-secret")).rejects.toThrow(
      "business-checkpoint-not-durable",
    );
    expect(JSON.stringify(await h.facts())).not.toContain(TOKEN);
  });
});

describe("owned Referral session cleanup and Stage A isolation (52476144230/1)", () => {
  type BoundReferralSessionIdentity = Readonly<{
    sessionId: string;
    principalId: string;
    actorId: string;
    actorType: "referral_passenger";
    realm: "partner";
    tenantId: string | null;
    partnerId: string | null;
    expiresAt: string;
  }>;

  type ActualRevokeFn = (ports: {
    bound: BoundReferralSessionIdentity | undefined;
    sessionId: string;
    adminSessionId: string | undefined;
    csrfToken: string;
    txCall: (
      role: Role,
      path: string,
      options?: CallOptions,
    ) => Promise<CallResult>;
    evidence: Evidence;
    now?: () => number;
  }) => Promise<"self-revoked" | "expired-identity-revoked">;

  async function extractActualRevokeOwnReferralSession(): Promise<ActualRevokeFn> {
    const specText = await readFile(
      new URL(
        "../../e2e/owned-referral-business-journey/owned-business.spec.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const source = ts.createSourceFile(
      "owned-business.spec.ts",
      specText,
      ts.ScriptTarget.Latest,
      true,
    );
    const decl = source.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) &&
        node.name?.text === "revokeOwnReferralSession",
    );
    if (!decl) {
      throw new Error(
        "revokeOwnReferralSession missing in owned-business.spec.ts",
      );
    }
    const { outputText } = ts.transpileModule(decl.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    });
    return new Function(
      "object",
      "records",
      "requireFact",
      "text",
      `${outputText}\nreturn revokeOwnReferralSession;`,
    )(object, records, requireFact, text) as ActualRevokeFn;
  }

  async function extractActualJourneyEvidence(
    bindings: Record<string, unknown>,
  ) {
    const specText = await readFile(
      new URL(
        "../../e2e/owned-referral-business-journey/owned-business.spec.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const source = ts.createSourceFile(
      "owned-business.spec.ts",
      specText,
      ts.ScriptTarget.Latest,
      true,
    );
    let fnText = "";
    const visit = (node: ts.Node) => {
      if (
        !fnText &&
        ts.isFunctionDeclaration(node) &&
        node.name?.text === "journeyEvidence"
      ) {
        fnText = node.getText(source);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!fnText) {
      throw new Error("journeyEvidence missing in owned-business.spec.ts");
    }
    const { outputText } = ts.transpileModule(fnText, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    });
    const keys = Object.keys(bindings);
    return new Function(...keys, `${outputText}\nreturn journeyEvidence;`)(
      ...keys.map((k) => bindings[k]),
    ) as (summary: Record<string, unknown>) => Record<string, unknown>;
  }

  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex");

  const PG_SESSION_TIMESTAMP_FIELDS = [
    "authTime",
    "idleExpiresAt",
    "absoluteExpiresAt",
    "revokedAt",
    "createdAt",
    "updatedAt",
  ] as const;

  // Mirrors IdentityRepository.hydrateSessionRecord (identity.repository.ts:5429-5440):
  // node-pg returns timestamptz columns as Date objects, which SnakeCaseInterceptor
  // (deepToSnakeCase) then expands into {}.
  const hydratePgSessionDates = (
    session: Record<string, unknown>,
  ): Record<string, unknown> => {
    const hydrated: Record<string, unknown> = { ...session };
    for (const field of PG_SESSION_TIMESTAMP_FIELDS) {
      const value = hydrated[field];
      if (typeof value === "string") {
        hydrated[field] = new Date(value);
      }
    }
    return hydrated;
  };

  async function createRealAuthHarness(options?: {
    referralExpiresIn?: "15m" | "1s";
  }) {
    vi.stubEnv("JWT_SECRET", "synthetic-test-jwt-secret-for-dev7-cleanup-only");
    vi.stubEnv("JWT_ISSUER", "drts-test-issuer");
    vi.stubEnv("JWT_AUDIENCE", "drts-test-audience");

    const repository = new IdentityRepository();
    const jwt = new JwtAuthService(repository);
    const authController = new AuthController(
      jwt,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      repository,
    );
    const identityController = new IdentityController(repository);

    const { principal, membership } =
      await repository.ensureDefaultPlatformAccount();
    const bindings = await repository.findRoleBindingsByMembershipId(
      membership.membershipId,
    );
    const adminTokenVersion = Math.max(
      Date.parse(principal.updatedAt),
      Date.parse(membership.updatedAt),
      ...bindings.map((binding) => Date.parse(binding.updatedAt)),
    );

    const adminIssued = await jwt.issueSessionToken(
      {
        authMode: "jwt_bearer",
        actorType: "platform_admin",
        actorId: principal.principalId,
        principalId: principal.principalId,
        membershipId: membership.membershipId,
        subject: principal.principalId,
        realm: "platform",
        tenantId: null,
        roleFamilies: ["platform"],
        roles: ["platform_admin"],
        scopes: [...AUTH_SCOPE_PRESETS.platform_admin],
        requestId: null,
      },
      {
        expiresIn: "8h",
        principalId: principal.principalId,
        membershipId: membership.membershipId,
        subject: principal.principalId,
        ensurePrincipal: false,
        tokenVersion: adminTokenVersion,
        amr: ["dev_mfa_waived"],
        acr: "aal1",
      },
    );

    const referralPassengerId = "pax_synthetic_dev7_001";
    const referralTenantId = "tenant-demo-001";
    const referralPartnerId = "partner_synthetic_dev7_001";
    const referralIssued = await jwt.issueSessionToken(
      {
        authMode: "jwt_bearer",
        actorType: "referral_passenger",
        actorId: referralPassengerId,
        principalId: referralPassengerId,
        subject: referralPassengerId,
        realm: "partner",
        tenantId: referralTenantId,
        partnerId: referralPartnerId,
        partnerProgramId: "prog_synthetic_dev7_001",
        partnerEntrySlug: "yuhe-residence",
        drtsPassengerId: referralPassengerId,
        roleFamilies: ["partner"],
        roles: ["referral_passenger"],
        scopes: ["partner:book"],
        requestId: null,
      },
      {
        expiresIn: options?.referralExpiresIn ?? "15m",
        principalId: referralPassengerId,
        subject: referralPassengerId,
        ensurePrincipal: true,
        amr: ["referral_handoff", "referral_consent"],
        acr: "aal1",
      },
    );

    const tokens: Partial<Record<Role, string>> = {
      api: adminIssued.token,
      referralApi: referralIssued.token,
    };

    const calls: Array<{
      role: Role;
      method: string;
      path: string;
      status: number;
    }> = [];
    const wirePayloads: Array<{
      method: string;
      path: string;
      status: number;
      body: unknown;
    }> = [];

    const verifyBearer = async (
      role: Role,
    ): Promise<BootstrapRequestIdentity | null> => {
      const token = tokens[role];
      if (!token) return null;
      const payload = await jwt.verifyAccessToken(token);
      if (!payload) return null;
      return jwt.toRequestIdentity(payload);
    };

    const makeResponse = (
      status: number,
      payload: unknown,
      expected: number[],
      role: Role,
      method: string,
      path: string,
      runtimeHeader = RUNTIME,
    ): CallResult => {
      calls.push({ role, method, path, status });
      const wirePayload = deepToSnakeCase(payload);
      const wireJson = JSON.stringify(wirePayload);
      const parsedWire = JSON.parse(wireJson);
      wirePayloads.push({ method, path, status, body: parsedWire });
      const normalized = camelWire(parsedWire);
      if (!expected.includes(status)) {
        const err =
          normalized && typeof normalized === "object"
            ? (normalized as ObjectData).error
            : null;
        const code =
          err && typeof err === "object"
            ? ((err as ObjectData).code as string | undefined)
            : undefined;
        throw new JourneyFailure(`${role}:request`, status, code);
      }
      requireFact(runtimeHeader === RUNTIME, `${role}:runtime SHA mismatch`);
      const data = status >= 400 ? normalized : object(normalized).data;
      return {
        status,
        data,
        headers: new Headers({
          "x-drts-candidate-sha": runtimeHeader,
          date: new Date().toUTCString(),
        }),
        bytes: Buffer.from(wireJson),
      };
    };

    const txCall = async (
      role: Role,
      rawPath: string,
      callOptions: CallOptions = {},
    ): Promise<CallResult> => {
      const method = (callOptions.method ?? "GET").toUpperCase();
      const expected = callOptions.expected ?? [200, 201];
      const url = new URL(rawPath, "https://api.example.test");
      const identity = await verifyBearer(role);

      try {
        if (method === "GET" && url.pathname === "/api/auth/session") {
          if (!identity) {
            throw new ApiRequestError(
              401,
              "JWT_INVALID",
              "Bearer token is invalid or expired.",
            );
          }
          const body = authController.getAuthSession(identity, "req-session");
          return makeResponse(200, body, expected, role, method, url.pathname);
        }
        if (method === "POST" && url.pathname === "/api/auth/sessions/revoke") {
          if (!identity) {
            throw new ApiRequestError(
              401,
              "JWT_INVALID",
              "Bearer token is invalid or expired.",
            );
          }
          const body = await authController.revokeSessionSelf(
            identity,
            (callOptions.body as { sessionId?: string }) ?? {},
            "req-self-revoke",
          );
          return makeResponse(200, body, expected, role, method, url.pathname);
        }
        if (method === "GET" && url.pathname === "/api/identity/sessions") {
          const principalIdParam = url.searchParams.get("principalId");
          const realmParam = url.searchParams.get("realm");
          const includeRevokedParam = url.searchParams.get("includeRevoked");
          const body = await identityController.listAdminSessions(
            identity,
            {
              ...(principalIdParam !== null
                ? { principalId: principalIdParam }
                : {}),
              ...(realmParam !== null ? { realm: realmParam } : {}),
              ...(includeRevokedParam !== null
                ? { includeRevoked: includeRevokedParam }
                : {}),
            },
            "req-list-sessions",
          );
          const pgHydratedBody = {
            ...body,
            data: Array.isArray(body.data)
              ? body.data.map((row) =>
                  hydratePgSessionDates(
                    row as unknown as Record<string, unknown>,
                  ),
                )
              : body.data,
          };
          return makeResponse(
            200,
            pgHydratedBody,
            expected,
            role,
            method,
            url.pathname,
          );
        }
        const adminRevokeMatch = url.pathname.match(
          /^\/api\/identity\/sessions\/([^/]+)\/revoke$/,
        );
        if (method === "POST" && adminRevokeMatch) {
          const sid = decodeURIComponent(adminRevokeMatch[1]!);
          const body = await identityController.revokeAdminSession(
            identity,
            sid,
            (callOptions.body as { reason?: string }) ?? {},
            {
              headers: { ...(callOptions.headers ?? {}) },
            },
            "req-admin-revoke",
          );
          const bodyData = body.data as Record<string, unknown>;
          const pgHydratedBody = {
            ...body,
            data: {
              ...bodyData,
              session:
                bodyData.session && typeof bodyData.session === "object"
                  ? hydratePgSessionDates(
                      bodyData.session as Record<string, unknown>,
                    )
                  : bodyData.session,
            },
          };
          return makeResponse(
            200,
            pgHydratedBody,
            expected,
            role,
            method,
            url.pathname,
          );
        }
      } catch (error) {
        if (error instanceof ApiRequestError) {
          return makeResponse(
            error.getStatus(),
            error.getResponse(),
            expected,
            role,
            method,
            url.pathname,
          );
        }
        throw error;
      }
      throw new Error(`Unexpected test route: ${method} ${url.pathname}`);
    };

    const bindRes = await txCall("referralApi", "/api/auth/session", {
      expected: [200],
    });
    const sessionWirePayload = wirePayloads[wirePayloads.length - 1]!.body;
    const boundIdentity = object(object(bindRes.data).identity);
    const boundExpiresAt = text(
      boundIdentity.expiresAt,
      "harness-bound-referral-expires-at-required",
    );
    requireFact(
      Number.isFinite(Date.parse(boundExpiresAt)),
      "harness-bound-referral-expires-at-iso",
    );
    calls.length = 0;
    wirePayloads.length = 0;

    const bound: BoundReferralSessionIdentity = Object.freeze({
      sessionId: referralIssued.sessionId,
      principalId: referralPassengerId,
      actorId: referralPassengerId,
      actorType: "referral_passenger",
      realm: "partner",
      tenantId: referralTenantId,
      partnerId: referralPartnerId,
      expiresAt: boundExpiresAt,
    });

    return {
      repository,
      jwt,
      tokens,
      adminIssued,
      referralIssued,
      bound,
      sessionWirePayload,
      calls,
      wirePayloads,
      txCall,
    };
  }

  function makeTenSteps(
    overrides: Partial<Record<string, "cleaned" | "failed">> = {},
  ) {
    const names = [
      "own-R08-callcenter-normal-terminalization",
      "second-own-driver-offline",
      "second-own-binding-revoked-by-second-driver",
      "own-synthetic-driver-offline",
      "own-Driver-binding-revoked",
      "own-Fleet-session-key-entry-cleanup",
      "own-Referral-session-self-revoked",
      "own-Ops-session-self-revoked",
      "own-Admin-session-revoked",
      "browser-context-closed",
    ];
    return names.map((stage) => ({
      stage,
      outcome: overrides[stage] ?? "cleaned",
    }));
  }

  function makeStageADraftFixture(nonce: string) {
    const approvedUtcDate = "2026-12-29";
    const renewedUntil = "2027-06-30";
    const driverId = "drv_synthetic_dev7_001";
    const vehicleId = "veh_synthetic_dev7_001";
    const driverSubmissionId = "sub_driver_dev7_001";
    const vehicleSubmissionId = "sub_vehicle_dev7_001";
    const docs: R14StageADocumentFact[] = R14_ALL_STAGE_A_DOC_TYPES.map(
      (documentType, index) => {
        const digest = sha256(`dev7-stage-a-doc-${index + 1}-${documentType}`);
        return {
          documentId: `doc_dev7_${index + 1}_${documentType}`,
          submissionId: R14_DRIVER_DOC_TYPES.includes(documentType)
            ? driverSubmissionId
            : vehicleSubmissionId,
          documentType,
          effectiveFrom: "2026-11-21",
          effectiveUntil: approvedUtcDate,
          sha256: digest,
          readbackSha256: digest,
          scanState: "clean",
          bytes: 248,
          reviewStatus: "approved",
        };
      },
    );
    const expectedContext: R14ExpectedContext = {
      definitionSha: DEFINITION,
      runtimeSha: RUNTIME,
      currentUtcDate: "2026-12-29",
      entrySlug: "yuhe-residence",
      subject: "referral-demo-yuhe-residence",
      fleetPartnerId: "fleet-demo-001",
      tenantId: "tenant-demo-001",
    };
    const draft = {
      definitionSha: DEFINITION,
      runtimeSha: RUNTIME,
      entrySlug: "yuhe-residence",
      subject: "referral-demo-yuhe-residence",
      fleetPartnerId: "fleet-demo-001",
      tenantId: "tenant-demo-001",
      nonce,
      approvedUtcDate,
      driverId,
      vehicleId,
      plateNo: "SIM-DEV701",
      driverSubmissionId,
      vehicleSubmissionId,
      canonicalContractId: "cnt_dev7_001",
      canonicalPolicyId: "pol_dev7_001",
      contractEndAt: `${approvedUtcDate}T23:59:59.000Z`,
      policyEndAt: `${approvedUtcDate}T23:59:59.000Z`,
      professionalDriverLicenseExpiry: approvedUtcDate,
      taxiDriverRegistrationExpiry: approvedUtcDate,
      exclusivityEffectiveEnd: `${renewedUntil}T23:59:59.000Z`,
      documents: docs,
      approvals: {
        driver: {
          submissionId: driverSubmissionId,
          status: "approved" as const,
          submittedBy: "key_fleet_dev7_001",
          reviewedBy: "principal_platform_admin_default",
          approvedAt: `${approvedUtcDate}T10:15:00.000Z`,
          revisionNo: 4,
        },
        vehicle: {
          submissionId: vehicleSubmissionId,
          status: "approved" as const,
          submittedBy: "key_fleet_dev7_001",
          reviewedBy: "principal_platform_admin_default",
          approvedAt: `${approvedUtcDate}T10:16:00.000Z`,
          revisionNo: 5,
          sourceContractSubmissionId: vehicleSubmissionId,
          sourcePolicySubmissionId: vehicleSubmissionId,
        },
      },
    };
    return { draft, expectedContext };
  }

  it("reproduces 52476144230/1 expired Referral JWT cleanup failure: a real 15m referral JWT expires and breaks the old single-step revoke with 401 JWT_INVALID", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T07:51:07.000Z"));
      const real = await createRealAuthHarness({ referralExpiresIn: "15m" });
      // Advance past the 15m PARTNER_INGRESS_HANDOFF_EXPIRES_IN (independently of SSE timeouts; causality unproven).
      vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
      await expect(
        real.txCall("referralApi", "/api/auth/sessions/revoke", {
          method: "POST",
          body: { sessionId: real.bound.sessionId },
        }),
      ).rejects.toMatchObject({
        stage: "referralApi:request",
        status: 401,
        code: "JWT_INVALID",
      });
      // Durable session in IdentityRepository is still active (never revoked).
      const stored = await real.repository.getSession(real.bound.sessionId);
      expect(stored?.status).toBe("active");
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("short-run (<15m): revokes active Referral session via AuthController.revokeSessionSelf with zero admin calls", async () => {
    const revokeOwnReferralSession =
      await extractActualRevokeOwnReferralSession();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T07:51:07.000Z"));
      const real = await createRealAuthHarness({ referralExpiresIn: "15m" });
      vi.setSystemTime(new Date("2026-12-29T07:55:00.000Z"));
      const evidence = new Evidence();
      const outcome = await revokeOwnReferralSession({
        bound: real.bound,
        sessionId: real.bound.sessionId,
        adminSessionId: real.adminIssued.sessionId,
        csrfToken: "owned-referral-test-csrf-nonce",
        txCall: real.txCall,
        evidence,
      });
      expect(outcome).toBe("self-revoked");
      expect(
        real.calls.some((c) => c.path.startsWith("/api/identity/sessions")),
      ).toBe(false);
      expect(
        (await real.repository.getSession(real.bound.sessionId))?.status,
      ).toBe("revoked");
      await expect(
        real.txCall("referralApi", "/api/auth/session", { expected: [200] }),
      ).rejects.toMatchObject({ status: 401 });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("long-run (>15m): confirms exact bound identity and expiry before revoking via IdentityController and verifies inactive readback", async () => {
    const revokeOwnReferralSession =
      await extractActualRevokeOwnReferralSession();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T07:51:07.000Z"));
      const real = await createRealAuthHarness({ referralExpiresIn: "15m" });
      vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
      const evidence = new Evidence();
      const outcome = await revokeOwnReferralSession({
        bound: real.bound,
        sessionId: real.bound.sessionId,
        adminSessionId: real.adminIssued.sessionId,
        csrfToken: "owned-referral-test-csrf-nonce",
        txCall: real.txCall,
        evidence,
      });
      expect(outcome).toBe("expired-identity-revoked");
      // Verify the real deepToSnakeCase + PG Date wire shapes match production API:
      // GET /api/auth/session preserves expires_at as an ISO string, while
      // GET /api/identity/sessions and POST /api/identity/sessions/:sid/revoke
      // serialize PG Date timestamptz columns as {}.
      const sessionWireIdentity = object(
        object(object(real.sessionWirePayload).data).identity,
      );
      expect(typeof sessionWireIdentity.expires_at).toBe("string");
      expect(
        Number.isFinite(Date.parse(String(sessionWireIdentity.expires_at))),
      ).toBe(true);
      const inventoryWire = real.wirePayloads.find(
        (w) => w.method === "GET" && w.path === "/api/identity/sessions",
      );
      const inventoryWireRows = records(object(inventoryWire?.body).data);
      const inventoryWireRow = inventoryWireRows.find(
        (r) => r.session_id === real.bound.sessionId,
      );
      expect(inventoryWireRow?.absolute_expires_at).toEqual({});
      const revokeWire = real.wirePayloads.find(
        (w) =>
          w.method === "POST" &&
          w.path ===
            `/api/identity/sessions/${encodeURIComponent(real.bound.sessionId)}/revoke`,
      );
      expect(
        object(object(object(revokeWire?.body).data).session).revoked_at,
      ).toEqual({});
      expect(
        real.calls.map((c) => `${c.role}:${c.method}:${c.path}:${c.status}`),
      ).toEqual([
        "referralApi:POST:/api/auth/sessions/revoke:401",
        "api:GET:/api/identity/sessions:200",
        `api:POST:/api/identity/sessions/${encodeURIComponent(real.bound.sessionId)}/revoke:200`,
        "referralApi:GET:/api/auth/session:401",
      ]);
      expect(
        (await real.repository.getSession(real.bound.sessionId))?.status,
      ).toBe("revoked");
      expect(evidence.events).toContainEqual({
        stage: "own-Referral-session-expiry-confirmed-and-revoked",
        result: "observed",
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("bindReferralSession extracts and validates canonical identity.expiresAt onto referralSessionIdentity", async () => {
    const specText = await readFile(
      new URL(
        "../../e2e/owned-referral-business-journey/owned-business.spec.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const source = ts.createSourceFile(
      "owned-business.spec.ts",
      specText,
      ts.ScriptTarget.Latest,
      true,
    );
    let fnText = "";
    const visit = (node: ts.Node) => {
      if (
        !fnText &&
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "bindReferralSession" &&
        node.initializer
      ) {
        fnText = node.initializer.getText(source);
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(fnText.length).toBeGreaterThan(0);
    expect(fnText).toContain("canonicalReferralIdentity.expiresAt");
    expect(fnText).toContain("Number.isFinite(Date.parse(expiresAt))");
    expect(fnText).toMatch(
      /referralSessionIdentity\s*=\s*Object\.freeze\(\{[\s\S]*\bexpiresAt\b[\s\S]*\}\)/,
    );
  });

  it("fails closed on every unconfirmed 401, denial, and identity mismatch", async () => {
    const revokeOwnReferralSession =
      await extractActualRevokeOwnReferralSession();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T07:51:07.000Z"));
      const cases: Array<{
        name: string;
        expectedError: string | RegExp;
        run: (
          real: Awaited<ReturnType<typeof createRealAuthHarness>>,
        ) => Promise<unknown>;
      }> = [
        {
          name: "401 while durable session is still active and non-expired",
          expectedError: "own-referral-401-unconfirmed-not-expired",
          run: async (real) => {
            // Do not advance clock past 15m; force a 401 JWT_INVALID on self-revoke.
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                if (path === "/api/auth/sessions/revoke") {
                  return {
                    status: 401,
                    data: { ok: false, error: { code: "JWT_INVALID" } },
                    headers: new Headers({ "x-drts-candidate-sha": RUNTIME }),
                    bytes: Buffer.from("{}"),
                  };
                }
                return real.txCall(role, path, options);
              },
            });
          },
        },
        {
          name: "401 when durable session is missing from inventory",
          expectedError: "own-referral-session-inventory-exact-match-required",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                if (path.startsWith("/api/identity/sessions?")) {
                  return {
                    status: 200,
                    data: [],
                    headers: new Headers({
                      "x-drts-candidate-sha": RUNTIME,
                      date: new Date().toUTCString(),
                    }),
                    bytes: Buffer.from("[]"),
                  };
                }
                return real.txCall(role, path, options);
              },
            });
          },
        },
        {
          name: "401 when durable session was prematurely already revoked",
          expectedError: "own-referral-401-unconfirmed-not-expired",
          run: async (real) => {
            await real.repository.revokeSession(
              real.bound.sessionId,
              "unexpected_external_revoke",
            );
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
        {
          name: "401 with unexpected non-expiry error code",
          expectedError: "own-referral-401-requires-expired-jwt-code",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                if (path === "/api/auth/sessions/revoke") {
                  return {
                    status: 401,
                    data: { ok: false, error: { code: "UNAUTHORIZED" } },
                    headers: new Headers({ "x-drts-candidate-sha": RUNTIME }),
                    bytes: Buffer.from("{}"),
                  };
                }
                return real.txCall(role, path, options);
              },
            });
          },
        },
        {
          name: "401 when adminSessionId is absent",
          expectedError: "own-referral-401-requires-active-admin-authority",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: undefined,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
        {
          name: "403 denial on self-revoke",
          expectedError: /referralApi:request: HTTP 403/,
          run: async (real) =>
            revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async () => {
                throw new JourneyFailure(
                  "referralApi:request",
                  403,
                  "FORBIDDEN",
                );
              },
            }),
        },
        {
          name: "self-revoke receipt sessionId mismatch",
          expectedError: "own-referral-self-revoke-receipt-required",
          run: async (real) =>
            revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                if (path === "/api/auth/sessions/revoke") {
                  return {
                    status: 200,
                    data: {
                      revoked: true,
                      sessionId: "sid_foreign_mismatch",
                      status: "revoked",
                    },
                    headers: new Headers({ "x-drts-candidate-sha": RUNTIME }),
                    bytes: Buffer.from("{}"),
                  };
                }
                return real.txCall(role, path, options);
              },
            }),
        },
        {
          name: "inventory identity mismatch (tenantId)",
          expectedError: "own-referral-session-inventory-identity-binding",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                const res = await real.txCall(role, path, options);
                if (path.startsWith("/api/identity/sessions?")) {
                  const rows = records(res.data).map((row) => ({
                    ...row,
                    tenantId: "tenant-foreign-999",
                  }));
                  return { ...res, data: rows };
                }
                return res;
              },
            });
          },
        },
        {
          name: "admin-revoke receipt mismatch (principalId)",
          expectedError: "own-referral-expired-session-revocation-receipt",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                const res = await real.txCall(role, path, options);
                if (path.endsWith("/revoke") && role === "api") {
                  const body = object(res.data);
                  return {
                    ...res,
                    data: {
                      ...body,
                      session: {
                        ...object(body.session),
                        principalId: "pax_foreign_mismatch",
                      },
                    },
                  };
                }
                return res;
              },
            });
          },
        },
        {
          name: "session still active after revocation",
          expectedError:
            "own Referral session inactive after expired-session revocation",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: async (role, path, options) => {
                if (role === "referralApi" && path === "/api/auth/session") {
                  return {
                    status: 200,
                    data: { active: true },
                    headers: new Headers({ "x-drts-candidate-sha": RUNTIME }),
                    bytes: Buffer.from("{}"),
                  };
                }
                return real.txCall(role, path, options);
              },
            });
          },
        },
        {
          name: "missing bound referral identity",
          expectedError: "own-referral-session-bound-identity-required",
          run: async (real) =>
            revokeOwnReferralSession({
              bound: undefined,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            }),
        },
        {
          name: "missing or empty bound.expiresAt",
          expectedError: "own-referral-session-bound-expiry-required",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: { ...real.bound, expiresAt: "" },
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
        {
          name: "invalid non-ISO bound.expiresAt",
          expectedError: "own-referral-session-valid-expiry-timestamp",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: { ...real.bound, expiresAt: "not-a-timestamp" },
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
        {
          name: "inventory identity mismatch (partnerId)",
          expectedError: "own-referral-session-inventory-identity-binding",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: { ...real.bound, partnerId: "partner-foreign-999" },
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
        {
          name: "expired session with wrong bound.principalId",
          expectedError: "own-referral-session-inventory-exact-match-required",
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            return revokeOwnReferralSession({
              bound: { ...real.bound, principalId: "someone-else" },
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
        {
          name: "expired session with invalid admin bearer token",
          expectedError: /api:request: HTTP 401/,
          run: async (real) => {
            vi.setSystemTime(new Date("2026-12-29T08:08:22.000Z"));
            real.tokens.api = "bad-admin-bearer-token";
            return revokeOwnReferralSession({
              bound: real.bound,
              sessionId: real.bound.sessionId,
              adminSessionId: real.adminIssued.sessionId,
              csrfToken: "csrf-nonce",
              evidence: new Evidence(),
              txCall: real.txCall,
            });
          },
        },
      ];

      for (const tc of cases) {
        vi.setSystemTime(new Date("2026-12-29T07:51:07.000Z"));
        const real = await createRealAuthHarness({ referralExpiresIn: "15m" });
        await expect(tc.run(real), tc.name).rejects.toThrow(tc.expectedError);
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("emits r14StageA only on normal FULL with 10/10 cleaned steps and suppresses it on failure or recovery-only", async () => {
    const nonce = "owned-referral-dev7-nonce";
    const { draft, expectedContext } = makeStageADraftFixture(nonce);

    const buildFor = async (opts: {
      recoveryOnly?: boolean;
      completed?: boolean;
      wholeRunPassed?: boolean;
      cleanupErrors?: string[];
      steps?: Array<{ stage: string; outcome: string }>;
    }) => {
      const journeyEvidence = await extractActualJourneyEvidence({
        definition: DEFINITION,
        runtime: RUNTIME,
        nonce,
        ENTRY: "yuhe-residence",
        SUBJECT: "referral-demo-yuhe-residence",
        RECOVERY_ONLY: opts.recoveryOnly ?? false,
        exactSevenState: undefined,
        retainedRecovery: {
          originalRun: 1,
          orderId: "ord-retained",
          quoteId: "q-retained",
          bodySha256: "a".repeat(64),
        },
        orderId: "ord-main",
        recoveryResolved: Boolean(opts.recoveryOnly),
        recoveryResult: opts.recoveryOnly ? { status: "cancelled" } : undefined,
        completed: opts.completed ?? true,
        cleanupErrors: opts.cleanupErrors ?? [],
        bookingState: { journal: undefined },
        browserRatingState: { current: undefined },
        uiMutationAttempts: [],
        r08Run: undefined,
        r14Manifest: { decision: "stageA" },
        r14StageADraft: draft,
        r14ExpectedContext: expectedContext,
        extraSupply: {
          driverId: "drv_second_001",
          vehicleId: "veh_second_001",
        },
        buildR14StageAProjection,
        r14StageB: undefined,
        LOW_RATING_MATRIX_SCOPE: "scope",
        lowRatings: [],
        evidence: new Evidence(),
        cancellations: [],
        displayObservations: undefined,
        dailyReportDownloads: undefined,
        sixMonthOperationsDownloads: undefined,
        supplementalReports: [],
      });
      return journeyEvidence({
        status: "finalized",
        wholeRunPassed: opts.wholeRunPassed ?? true,
        steps: opts.steps ?? makeTenSteps(),
      });
    };

    // 1. Normal FULL with 10/10 cleaned steps produces valid r14StageA.
    const valid = await buildFor({});
    expect(valid.completed).toBe(true);
    expect(valid.r14StageA).toMatchObject({
      stage: "stageA",
      driverId: draft.driverId,
      vehicleId: draft.vehicleId,
      nonce,
    });

    // 2. Cleanup failure (9/10, Referral failed) yields completed: false and r14StageA: null.
    const referralFailed = await buildFor({
      wholeRunPassed: false,
      cleanupErrors: ["own-Referral-session-self-revoked"],
      steps: makeTenSteps({ "own-Referral-session-self-revoked": "failed" }),
    });
    expect(referralFailed.completed).toBe(false);
    expect(referralFailed.r14StageA).toBeNull();

    // 3. Even if caller passed wholeRunPassed: true, an uncleaned Referral/Ops/Admin/browser step suppresses r14StageA.
    for (const stage of [
      "own-Referral-session-self-revoked",
      "own-Ops-session-self-revoked",
      "own-Admin-session-revoked",
      "browser-context-closed",
    ]) {
      const missingStep = await buildFor({
        wholeRunPassed: true,
        cleanupErrors: [],
        steps: makeTenSteps({ [stage]: "failed" }),
      });
      expect(missingStep.r14StageA, stage).toBeNull();
    }

    // 4. Delayed daily-report failure (wholeRunPassed: false) suppresses r14StageA.
    const reportFailed = await buildFor({
      wholeRunPassed: false,
      completed: false,
    });
    expect(reportFailed.completed).toBe(false);
    expect(reportFailed.r14StageA).toBeNull();

    // 5. Recovery-only mode suppresses completed and r14StageA even with 10/10 cleaned steps.
    const recovery = await buildFor({
      recoveryOnly: true,
      wholeRunPassed: true,
      completed: true,
    });
    expect(recovery.completed).toBe(false);
    expect(recovery.r14StageA).toBeNull();
  });
});
