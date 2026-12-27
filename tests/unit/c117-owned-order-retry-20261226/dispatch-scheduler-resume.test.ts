import { beforeEach, describe, expect, it, vi } from "vitest";
import { command, isolatedPostgres, operator, type Instance } from "./postgres";

const summary = (
  matchingTimeouts = 0,
  acceptanceTimeouts = 0,
  failures = 0,
) => ({
  skipped: false,
  matchingTimeouts,
  acceptanceTimeouts,
  reservationHoldEscalations: 0,
  failures,
});

async function match(app: Instance, key = "match") {
  const { orderId } = (
    await app.controller.createOwnedOrder(
      command,
      operator,
      key,
      undefined,
      key,
    )
  ).data;
  const { dispatchJobId } = (
    await app.controller.dispatchOrder(orderId, { mode: "auto" }, key, key)
  ).data;
  return { orderId, dispatchJobId };
}

type Job = Awaited<ReturnType<typeof match>>;

async function assign(app: Instance, { dispatchJobId }: Job) {
  const [candidate] = await app.service.listDispatchCandidates(dispatchJobId);
  const { driverId, vehicleId } = candidate!;
  const { assignmentId, taskId } = (
    await app.controller.assignDispatch(
      {
        dispatchJobId,
        driverId,
        vehicleId,
      },
      "assign",
      "assign-key",
    )
  ).data;
  return { assignmentId, taskId, driverId, vehicleId };
}

type Offer = Awaited<ReturnType<typeof assign>>;

describe("PostgreSQL dispatch scheduler continuity", () => {
  const { start, stop, rows, lock, waitForLocks } = isolatedPostgres();
  let base: number;
  const tick = (elapsed: number) => vi.setSystemTime(base + elapsed);
  beforeEach(() => {
    vi.stubEnv("DISPATCH_MATCHING_TIMEOUT_MS", undefined);
    vi.stubEnv("DISPATCH_ACCEPTANCE_TIMEOUT_MS", undefined);
    base = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    tick(0);
  });

  async function history(orderId: string) {
    return {
      jobs: await rows(
        "SELECT dispatch_job_id, status FROM ops.phase1_dispatch_jobs WHERE order_id=$1 ORDER BY created_at",
        [orderId],
      ),
      attempts: await rows(
        `SELECT dispatch_job_id, sequence, outcome FROM ops.phase1_dispatch_attempts
        WHERE order_id=$1 ORDER BY created_at, sequence`,
        [orderId],
      ),
      timeouts: await rows(
        `SELECT trace_id, record->'details'->>'dispatchJobId' AS job FROM ops.phase1_dispatch_trace_logs
        WHERE order_id=$1 AND event_type='dispatch.timeout' ORDER BY created_at`,
        [orderId],
      ),
      capacity: await rows(
        `SELECT assignment_id, resource_type, resource_id, status FROM ops.dispatch_resource_reservations
        WHERE order_id=$1 ORDER BY resource_type`,
        [orderId],
      ),
    };
  }

  async function verifyOffer(
    reader: Instance,
    orderId: string,
    offer: Offer,
    status: "assigned" | "cancelled" | "accepted",
  ) {
    const { assignmentId, taskId, driverId, vehicleId } = offer;
    expect(
      await reader.repository.findDispatchAssignmentForRead(assignmentId),
    ).toMatchObject({ ...offer, orderId, status });
    expect(await reader.service.getDriverTaskForRead(taskId)).toMatchObject({
      ...offer,
      orderId,
      status: status === "assigned" ? "pending_acceptance" : status,
    });
    const capacity = {
      assigned: "held",
      cancelled: "released",
      accepted: "occupied",
    }[status];
    expect((await history(orderId)).capacity).toEqual([
      {
        assignment_id: assignmentId,
        resource_type: "driver",
        resource_id: driverId,
        status: capacity,
      },
      {
        assignment_id: assignmentId,
        resource_type: "vehicle",
        resource_id: vehicleId,
        status: capacity,
      },
    ]);
  }

  async function verifyAttemptRecords(
    reader: Instance,
    orderId: string,
    { attempts }: Awaited<ReturnType<typeof history>>,
  ) {
    // A restarted executor loads the JSON records, while the locked
    // sequence check uses the indexed columns. Both must describe the
    // same history for each job, including after a redispatch.
    const context = await reader.repository.loadOrderActionContext({ orderId });
    expect(context?.dispatchAttempts).toHaveLength(attempts.length);
    for (const { dispatch_job_id, sequence, outcome } of attempts) {
      expect(context?.dispatchAttempts).toContainEqual(
        expect.objectContaining({
          dispatchJobId: dispatch_job_id,
          sequence,
          outcome,
        }),
      );
    }
  }

  async function verifyTimeout(
    reader: Instance,
    { orderId, dispatchJobId }: Job,
    offer?: Offer,
  ) {
    const timeoutReasonCode = offer ? "acceptance_timeout" : "matching_timeout";
    expect(await reader.service.getOrderForRead(orderId)).toMatchObject({
      status: "dispatch_timeout",
      dispatchAttemptCount: 1,
      dispatchTimeout: { dispatchJobId, timeoutReasonCode },
    });
    expect(
      await reader.service.listDispatchJobsForRead(undefined, orderId),
    ).toMatchObject([{ dispatchJobId, status: "timed_out" }]);
    const state = await history(orderId);
    expect(state.timeouts).toMatchObject([{ job: dispatchJobId }]);
    await verifyAttemptRecords(reader, orderId, state);
    expect(state.attempts).toEqual(
      ["candidate_found", ...(offer ? ["assigned"] : []), "timed_out"].map(
        (outcome, i) => ({
          dispatch_job_id: dispatchJobId,
          sequence: i + 1,
          outcome,
        }),
      ),
    );
    if (offer) await verifyOffer(reader, orderId, offer, "cancelled");
    else expect(state.capacity).toEqual([]);
  }

  it("a running peer takes over matching and pending acceptance without a read or restart", async () => {
    const b = await start();
    const a = await start();
    const first = await match(a);
    const second = await match(a, "second");
    const offer = await assign(a, second);
    await verifyOffer(a, second.orderId, offer, "assigned");
    await stop(a);
    tick(120_000);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary(1, 1));
    tick(135_000);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary());
    const reader = await start();
    expect(await reader.service.runDispatchSchedulerSweep()).toEqual(summary());
    await verifyTimeout(reader, first);
    await verifyTimeout(reader, second, offer);
  }, 20_000);

  it.each(["matching", "assigned"])(
    "two pools contend for one %s timeout",
    async (state) => {
      const a = await start();
      const job = await match(a);
      const offer = state === "assigned" ? await assign(a, job) : undefined;
      const b = await start();
      tick(120_000);
      const table = offer
        ? "phase1_dispatch_assignments"
        : "phase1_dispatch_jobs";
      const release = await lock(
        `SELECT status FROM ops.${table} WHERE order_id=$1 FOR UPDATE`,
        [job.orderId],
      );
      const sweeps = Promise.all([
        a.service.runDispatchSchedulerSweep(),
        b.service.runDispatchSchedulerSweep(),
      ]);
      try {
        await waitForLocks(table, 2);
      } finally {
        await release();
      }
      expect(await sweeps).toEqual(
        expect.arrayContaining([summary(), offer ? summary(0, 1) : summary(1)]),
      );
      const reader = await start();
      expect(await reader.service.runDispatchSchedulerSweep()).toEqual(
        summary(),
      );
      await verifyTimeout(reader, job, offer);
    },
    20_000,
  );

  it("fences a selected job across redispatch and expires its successor only after 90 seconds", async () => {
    const a = await start();
    const old = await match(a);
    const b = await start();
    const original = b.service.handleDispatchTimeout.bind(b.service);
    let replacement: string | undefined;
    // Pause B between discovery and its transaction. A owns a different pool.
    vi.spyOn(b.service, "handleDispatchTimeout").mockImplementationOnce(
      async (...args) => {
        expect(await a.service.runDispatchSchedulerSweep()).toEqual(summary(1));
        tick(92_000);
        replacement = (
          await a.controller.redispatchOrder(
            old.orderId,
            { reasonCode: "operator_redispatch" },
            "new",
            "new",
          )
        ).data.dispatchJobId;
        tick(93_000);
        return original(...args);
      },
    );
    tick(91_000);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary());
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(old.dispatchJobId);
    const reader = await start();
    expect(await reader.service.runDispatchSchedulerSweep()).toEqual(summary());
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary());
    const before = await history(old.orderId);
    expect(before.jobs).toEqual([
      { dispatch_job_id: old.dispatchJobId, status: "closed" },
      { dispatch_job_id: replacement, status: "matching" },
    ]);
    expect(before.timeouts).toMatchObject([{ job: old.dispatchJobId }]);
    tick(182_000);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary());
    expect(await history(old.orderId)).toEqual(before);
    tick(182_001);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary(1));
    expect(await reader.service.runDispatchSchedulerSweep()).toEqual(summary());
    const after = await history(old.orderId);
    await verifyAttemptRecords(reader, old.orderId, after);
    expect(after.timeouts).toMatchObject([
      ...before.timeouts,
      { job: replacement },
    ]);
    expect(after.attempts).toEqual(
      [old.dispatchJobId, replacement].flatMap((dispatch_job_id) => [
        { dispatch_job_id, sequence: 1, outcome: "candidate_found" },
        { dispatch_job_id, sequence: 2, outcome: "timed_out" },
      ]),
    );
  }, 20_000);

  it("respects the configured matching timeout on another pool", async () => {
    vi.stubEnv("DISPATCH_MATCHING_TIMEOUT_MS", "12345");
    const b = await start();
    const job = await match(await start());
    tick(12_345);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary());
    tick(12_346);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary(1));
    await verifyTimeout(await start(), job);
  }, 20_000);

  it("rolls back even a late trace lock timeout, reports failure and retries once", async () => {
    const a = await start();
    const job = await match(a);
    const offer = await assign(a, job);
    const before = await history(job.orderId);
    tick(120_000);
    const release = await lock(
      "LOCK TABLE ops.phase1_dispatch_trace_logs IN SHARE MODE",
    );
    try {
      const sweep = a.service.runDispatchSchedulerSweep();
      await waitForLocks("INSERT INTO ops.phase1_dispatch_trace_logs");
      expect(await sweep).toEqual(summary(0, 0, 1));
    } finally {
      await release();
    }
    const notices = a.audit
      .listNotifications()
      .filter((n) => n.title === "Dispatch scheduler sweep failure");
    expect(notices).toMatchObject([
      { channel: "ops_notice", message: expect.stringContaining(job.orderId) },
    ]);
    expect(notices[0]!.message).toMatch(/acceptance_timeout.*lock timeout/);
    expect(await history(job.orderId)).toEqual(before);
    const recovery = await start();
    await verifyOffer(recovery, job.orderId, offer, "assigned");
    expect((await recovery.service.getOrderForRead(job.orderId)).status).toBe(
      "assigned",
    );
    tick(135_000);
    expect(await recovery.service.runDispatchSchedulerSweep()).toEqual(
      summary(0, 1),
    );
    const reader = await start();
    expect(await reader.service.runDispatchSchedulerSweep()).toEqual(summary());
    await verifyTimeout(reader, job, offer);
  }, 20_000);

  it.each(["cancel matching", "cancel assigned", "assign", "accept"])(
    "preserves %s after discovery",
    async (action) => {
      const a = await start();
      const job = await match(a);
      let offer =
        action === "accept" || action === "cancel assigned"
          ? await assign(a, job)
          : undefined;
      const b = await start();
      const original = b.service.handleDispatchTimeout.bind(b.service);
      const pause = vi
        .spyOn(b.service, "handleDispatchTimeout")
        .mockImplementationOnce(async (...args) => {
          if (action === "accept") {
            await a.service.acceptDriverTask(
              offer!.taskId,
              { acceptedAt: new Date(base + 59_999).toISOString() },
              "accept",
            );
          } else if (action === "assign") {
            offer = await assign(a, job);
          } else {
            await a.controller.cancelOrder(
              job.orderId,
              { reason: "cancel" },
              operator,
              "cancel",
            );
          }
          return original(...args);
        });
      tick(offer ? 60_001 : 90_001);
      expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary());
      expect(pause).toHaveBeenCalledTimes(1);
      const reader = await start();
      expect(await reader.service.runDispatchSchedulerSweep()).toEqual(
        summary(),
      );
      const status =
        action === "accept"
          ? "driver_accepted"
          : action === "assign"
            ? "assigned"
            : "cancelled";
      expect((await reader.service.getOrderForRead(job.orderId)).status).toBe(
        status,
      );
      const state = await history(job.orderId);
      expect(state.timeouts).toEqual([]);
      expect(state.jobs).toMatchObject([
        { status: status === "cancelled" ? "closed" : "assigned" },
      ]);
      if (offer)
        await verifyOffer(
          reader,
          job.orderId,
          offer,
          status === "driver_accepted" ? "accepted" : status,
        );
      else expect(state.capacity).toEqual([]);
    },
    20_000,
  );

  it("does not report a failed timeout when an assignment commits during job lock acquisition", async () => {
    const a = await start();
    const job = await match(a);
    const b = await start();
    tick(90_001);
    // A holds the job row, but its assignment is still invisible when B
    // checks active assignments and starts waiting for that same row.
    const release = await lock(
      "LOCK TABLE ops.phase1_dispatch_trace_logs IN SHARE MODE",
    );
    const assigning = assign(a, job);
    let sweep;
    try {
      await waitForLocks("INSERT INTO ops.phase1_dispatch_trace_logs");
      sweep = b.service.runDispatchSchedulerSweep();
      await waitForLocks("FROM ops.phase1_dispatch_jobs");
    } finally {
      await release();
    }
    const offer = await assigning;
    expect(await sweep).toEqual(summary());
    expect((await history(job.orderId)).timeouts).toEqual([]);
    await verifyOffer(await start(), job.orderId, offer, "assigned");
  }, 20_000);

  it("resumes an autonomous offer through its original executor", async () => {
    const b = await start();
    const a = await start();
    const { orderId } = (
      await a.controller.createOwnedOrder(
        command,
        operator,
        "auto",
        undefined,
        "auto",
      )
    ).data;
    const first = await a.service.executeAutoDispatch(orderId);
    expect(first.status).toBe("offered");
    await stop(a);
    tick(60_001);
    expect(await b.service.runDispatchSchedulerSweep()).toEqual(summary(0, 1));
    const reader = await start();
    expect(await reader.service.runDispatchSchedulerSweep()).toEqual(summary());
    expect(
      await reader.repository.findDispatchAssignmentForRead(
        first.assignmentId!,
      ),
    ).toMatchObject({ status: "cancelled", assignmentVersion: 1 });
    const state = await history(orderId);
    await verifyAttemptRecords(reader, orderId, state);
    // The only eligible driver has already had the first offer.
    expect(state.jobs).toMatchObject([{ status: "no_supply" }]);
    expect(state.timeouts).toMatchObject([{ job: first.dispatchJobId }]);
    expect(
      state.attempts.map(({ sequence, outcome }) => [sequence, outcome]),
    ).toEqual([
      [1, "candidate_found"],
      [2, "assigned"],
      [3, "timed_out"],
    ]);
  }, 20_000);
});
