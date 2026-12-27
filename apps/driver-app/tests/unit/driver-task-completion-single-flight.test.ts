import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearDriverProvisioning,
  getPendingDriverTaskCompletion,
  initializeDriverIdentity,
  replayPendingDriverTaskCompletion,
  settlePendingDriverTaskCompletion,
  submitDriverTaskCompletion,
  type DriverTaskCompletionReadback,
} from "../../lib/api-client";

const mockStore = new Map<string, string>();
const storagePorts = vi.hoisted(() => ({
  beforeDelete: null as (() => Promise<void>) | null,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => mockStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    mockStore.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    await storagePorts.beforeDelete?.();
    mockStore.delete(key);
  },
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: { driverActorId: "driver-001" },
    },
  },
}));

const command = {
  completedAt: "2026-11-25T02:00:00.000Z",
  actualDistanceKm: 1,
  actualDurationSec: 60,
};

function completedResponse(taskId = "task-001") {
  return new Response(
    JSON.stringify({
      status: "success",
      data: { taskId, status: "completed" },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function alreadyCompletedResponse() {
  return new Response(
    JSON.stringify({
      error: {
        code: "TASK_ALREADY_COMPLETED",
        message: "Driver task has already been completed.",
      },
    }),
    { status: 409, headers: { "Content-Type": "application/json" } },
  );
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("driver task completion is sent once", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    storagePorts.beforeDelete = null;
    await clearDriverProvisioning();
    mockStore.clear();
    await initializeDriverIdentity();
  });

  it("shares one request between the submit and a concurrent replay", async () => {
    let release!: (response: Response) => void;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        () => new Promise<Response>((resolve) => (release = resolve)),
      );

    const submitted = submitDriverTaskCompletion("task-001", command);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const replayed = replayPendingDriverTaskCompletion();
    await flush();
    release(completedResponse());

    expect(await submitted).toMatchObject({ taskId: "task-001" });
    expect(await replayed).toMatchObject({ taskId: "task-001" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await getPendingDriverTaskCompletion()).toBeNull();
  });

  it("sends again under the same key after a failed request", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(completedResponse());

    await expect(
      submitDriverTaskCompletion("task-001", command),
    ).rejects.toThrow();
    expect(await getPendingDriverTaskCompletion()).not.toBeNull();
    expect(await replayPendingDriverTaskCompletion()).toMatchObject({
      status: "completed",
    });

    const keys = fetchSpy.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("Idempotency-Key"),
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });
});

describe("a stored completion is settled by what the server reports", () => {
  type Readback = DriverTaskCompletionReadback;

  const liveRefresh = {
    generatedAt: "2026-11-25T02:00:05.000Z",
    staleAfterMs: 5_000,
    dataFreshness: "fresh",
    source: "live",
  } as const;

  const ownedRecord = (fields: Record<string, unknown> = {}) =>
    ({
      taskId: "task-001",
      driverId: "driver-001",
      sourcePlatform: null,
      status: "completed",
      refresh: liveRefresh,
      ...fields,
    }) as unknown as Readback["tasks"][number];

  const unifiedView = (fields: Record<string, unknown> = {}) =>
    ({
      taskId: "task-001",
      orderDomain: "owned",
      sourcePlatform: "drts",
      localStatus: "completed",
      refresh: liveRefresh,
      ...fields,
    }) as unknown as Readback["tasks"][number];

  let fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>;

  /** The server completes the trip, but its reply never reaches the phone. */
  async function storeCompletionWithLostReply(taskId = "task-001") {
    fetchSpy.mockRejectedValueOnce(new TypeError("Network request failed"));
    await expect(submitDriverTaskCompletion(taskId, command)).rejects.toThrow();
    const pending = await getPendingDriverTaskCompletion();
    expect(pending).toMatchObject({ taskId, driverId: "driver-001", command });
    fetchSpy.mockClear();
    return pending!;
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    storagePorts.beforeDelete = null;
    await clearDriverProvisioning();
    mockStore.clear();
    await initializeDriverIdentity();
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });

  it.each([
    ["the driver's task list", ownedRecord()],
    ["the unified task list", unifiedView()],
    [
      "a list without refresh metadata",
      ownedRecord({ refresh: undefined, sourcePlatform: "drts" }),
    ],
  ])("removes it once %s shows the task completed", async (_from, task) => {
    const pending = await storeCompletionWithLostReply();

    expect(
      await settlePendingDriverTaskCompletion({
        pending,
        driverId: "driver-001",
        tasks: [ownedRecord({ taskId: "task-002", status: "on_trip" }), task],
        refresh: liveRefresh,
      }),
    ).toBeNull();

    expect(await getPendingDriverTaskCompletion()).toBeNull();
    expect(await replayPendingDriverTaskCompletion()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<Readback>]>([
    ["the task is missing", { tasks: [] }],
    [
      "another task is completed",
      { tasks: [ownedRecord({ taskId: "task-002" })] },
    ],
    [
      "the task is still on trip",
      { tasks: [ownedRecord({ status: "on_trip" })] },
    ],
    [
      "the task waits for proof",
      { tasks: [unifiedView({ localStatus: "proof_pending" })] },
    ],
    [
      "the task belongs to another driver",
      { tasks: [ownedRecord({ driverId: "driver-002" })] },
    ],
    [
      "the task has no driver",
      { tasks: [ownedRecord({ driverId: undefined })] },
    ],
    [
      "the task comes from another platform",
      {
        tasks: [
          ownedRecord({ sourcePlatform: "uber" }),
          unifiedView({ orderDomain: "forwarded" }),
        ],
      },
    ],
    ["the list was read for another driver", { driverId: "driver-002" }],
    ["the list was read before sign-in", { driverId: null }],
    [
      "the list came from a cache",
      { refresh: { ...liveRefresh, source: "cache" } },
    ],
    [
      "the list is stale",
      { refresh: { ...liveRefresh, dataFreshness: "stale" } },
    ],
    [
      "the task itself is degraded",
      {
        tasks: [
          ownedRecord({
            refresh: { ...liveRefresh, dataFreshness: "degraded" },
          }),
        ],
      },
    ],
  ])("keeps it when %s", async (_reason, readback) => {
    const pending = await storeCompletionWithLostReply();

    expect(
      await settlePendingDriverTaskCompletion({
        pending,
        driverId: "driver-001",
        tasks: [ownedRecord()],
        refresh: liveRefresh,
        ...readback,
      }),
    ).toEqual(pending);
    expect(await getPendingDriverTaskCompletion()).toEqual(pending);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps a completion another driver saved on this phone", async () => {
    const pending = {
      ...(await storeCompletionWithLostReply()),
      driverId: "driver-002",
    };
    mockStore.set("drts.driver.pendingTaskCompletion", JSON.stringify(pending));

    expect(
      await settlePendingDriverTaskCompletion({
        pending,
        driverId: "driver-001",
        tasks: [unifiedView()],
        refresh: liveRefresh,
      }),
    ).toEqual(pending);
    expect(await getPendingDriverTaskCompletion()).toEqual(pending);
  });

  it("settles one saved by an older app version only for the driver signed in now", async () => {
    const { driverId: _driverId, ...pending } =
      await storeCompletionWithLostReply();
    mockStore.set("drts.driver.pendingTaskCompletion", JSON.stringify(pending));
    const readback = {
      pending,
      tasks: [unifiedView()],
      refresh: liveRefresh,
    };

    // The list was read before driver-001 signed in on this phone.
    expect(
      await settlePendingDriverTaskCompletion({
        ...readback,
        driverId: "driver-002",
      }),
    ).toEqual(pending);
    expect(await getPendingDriverTaskCompletion()).toEqual(pending);

    expect(
      await settlePendingDriverTaskCompletion({
        ...readback,
        driverId: "driver-001",
      }),
    ).toBeNull();
    expect(await getPendingDriverTaskCompletion()).toBeNull();
  });

  it.each(["task-001", "task-002"])(
    "keeps a completion of %s stored after the task read started",
    async (newerTaskId) => {
      const older = await storeCompletionWithLostReply("task-001");
      const newer = await storeCompletionWithLostReply(newerTaskId);
      expect(newer.requestId).not.toBe(older.requestId);

      expect(
        await settlePendingDriverTaskCompletion({
          pending: older,
          driverId: "driver-001",
          tasks: [ownedRecord()],
          refresh: liveRefresh,
        }),
      ).toEqual(newer);
      expect(await getPendingDriverTaskCompletion()).toEqual(newer);
    },
  );

  it.each([
    ["task-002", "completed", () => completedResponse()],
    ["task-002", "already completed", alreadyCompletedResponse],
    ["task-001", "completed", () => completedResponse()],
    ["task-001", "already completed", alreadyCompletedResponse],
  ])(
    "keeps a newer completion of %s when a late reply says %s",
    async (newerTaskId, _reply, lateReply) => {
      let release!: (response: Response) => void;
      fetchSpy.mockImplementationOnce(
        () => new Promise<Response>((resolve) => (release = resolve)),
      );
      const first = submitDriverTaskCompletion("task-001", command);
      const firstSettled = first.catch(() => undefined);
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      const newer = await storeCompletionWithLostReply(newerTaskId);
      release(lateReply());
      await firstSettled;

      expect(await getPendingDriverTaskCompletion()).toEqual(newer);
    },
  );

  it("keeps a completion stored while the settled one is being removed", async () => {
    const older = await storeCompletionWithLostReply();
    let finishDelete!: () => void;
    const deleting = new Promise<void>((resolve) => {
      storagePorts.beforeDelete = () => {
        resolve();
        return new Promise<void>((done) => (finishDelete = done));
      };
    });

    const settled = settlePendingDriverTaskCompletion({
      pending: older,
      driverId: "driver-001",
      tasks: [ownedRecord()],
      refresh: liveRefresh,
    });
    await deleting;
    storagePorts.beforeDelete = null;
    fetchSpy.mockRejectedValueOnce(new TypeError("Network request failed"));
    const newer = submitDriverTaskCompletion("task-002", command).catch(
      () => undefined,
    );
    await flush();
    finishDelete();
    await settled;
    await newer;

    expect(await getPendingDriverTaskCompletion()).toMatchObject({
      taskId: "task-002",
    });
  });

  it("keeps it when the phone storage fails and removes it on the next read", async () => {
    const pending = await storeCompletionWithLostReply();
    const readback = {
      pending,
      driverId: "driver-001",
      tasks: [ownedRecord()],
      refresh: liveRefresh,
    };
    storagePorts.beforeDelete = async () => {
      throw new Error("Keystore unavailable");
    };
    expect(await settlePendingDriverTaskCompletion(readback)).toEqual(pending);

    storagePorts.beforeDelete = null;
    expect(await settlePendingDriverTaskCompletion(readback)).toBeNull();
    expect(await getPendingDriverTaskCompletion()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
