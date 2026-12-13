import { describe, expect, it, vi } from "vitest";
import {
  OwnedMobilityRepository,
  type OwnedMobilityQueryExecutor,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";

/**
 * VOICE-R03-CONFIRM-TX-DISPATCH-20261210
 *
 * `OwnedMobilityRepository.withTransaction`'s new `executor` parameter is
 * the mechanism that lets `createVoiceOrder`/`commitVoiceOrderMutation`/
 * `cancelOwnedOrder` run inside the voice confirmation flow's outer
 * transaction (the one already holding `voice.session FOR UPDATE`) instead
 * of opening a second connection that would wait on a lock the first
 * connection holds -- the self-deadlock this task fixes. These are narrow,
 * mocked-executor unit tests of that mechanism in isolation; the end-to-end
 * atomicity/dispatch-wiring claims are covered against real PostgreSQL by
 * tests/integration/voice-customer-service/r03-confirm-tx-dispatch.integration.test.ts.
 */
describe("VOICE-R03-CONFIRM-TX-DISPATCH-20261210: OwnedMobilityRepository.withTransaction SAVEPOINT nesting", () => {
  function fakeExecutor() {
    const calls: Array<{ sql: string; values?: readonly unknown[] }> = [];
    const executor: OwnedMobilityQueryExecutor = {
      query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
        calls.push(values === undefined ? { sql } : { sql, values });
        return { rows: [], rowCount: 0 } as never;
      }),
    };
    return { executor, calls };
  }

  it("runs work on the given executor via SAVEPOINT/RELEASE SAVEPOINT instead of opening a new connection", async () => {
    const repository = new OwnedMobilityRepository(undefined);
    const connect = vi.fn();
    // `isEnabled()`/`databaseService.connect` must never be reached on this
    // path -- that would mean a second connection was opened, defeating the
    // whole point of passing `executor`.
    (repository as unknown as { isEnabled: () => boolean }).isEnabled = () =>
      true;
    (
      repository as unknown as {
        databaseService: { connect: typeof connect };
      }
    ).databaseService = { connect };

    const { executor, calls } = fakeExecutor();
    const work = vi.fn(async (client: unknown) => {
      expect(client).toBe(executor);
      return "work-result";
    });

    const result = await repository.withTransaction(
      work as never,
      executor,
    );

    expect(result).toBe("work-result");
    expect(connect).not.toHaveBeenCalled();
    expect(work).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sql).toMatch(/^SAVEPOINT sp_voice_[0-9a-f]+$/);
    // Same savepoint name used to open and release it.
    const savepointName = calls[0]!.sql.replace("SAVEPOINT ", "");
    expect(calls[1]!.sql).toBe(`RELEASE SAVEPOINT ${savepointName}`);
  });

  it("rolls back to the savepoint and rethrows when the work fails, without touching the caller's outer transaction", async () => {
    const repository = new OwnedMobilityRepository(undefined);
    const { executor, calls } = fakeExecutor();
    const failure = new Error("boom");
    const work = vi.fn(async () => {
      throw failure;
    });

    await expect(
      repository.withTransaction(work as never, executor),
    ).rejects.toThrow("boom");

    expect(calls).toHaveLength(3);
    const savepointName = calls[0]!.sql.replace("SAVEPOINT ", "");
    expect(calls[0]!.sql).toBe(`SAVEPOINT ${savepointName}`);
    expect(calls[1]!.sql).toBe(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    expect(calls[2]!.sql).toBe(`RELEASE SAVEPOINT ${savepointName}`);
    // No BEGIN/COMMIT/ROLLBACK of a whole transaction -- only this call's
    // own savepoint is undone; the caller decides what happens to the rest.
    expect(calls.some((c) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(c.sql))).toBe(
      false,
    );
  });

  it("uses a fresh savepoint name on each call so nested/sequential uses never collide", async () => {
    const repository = new OwnedMobilityRepository(undefined);
    const { executor, calls } = fakeExecutor();
    await repository.withTransaction(async () => undefined, executor);
    await repository.withTransaction(async () => undefined, executor);

    const savepointNames = calls
      .filter((c) => c.sql.startsWith("SAVEPOINT "))
      .map((c) => c.sql);
    expect(savepointNames).toHaveLength(2);
    expect(savepointNames[0]).not.toBe(savepointNames[1]);
  });

  it("falls back to the original BEGIN/COMMIT-on-a-new-connection behavior when no executor is given (unchanged for every existing caller)", async () => {
    const repository = new OwnedMobilityRepository(undefined);
    const clientCalls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        clientCalls.push(sql);
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    (repository as unknown as { isEnabled: () => boolean }).isEnabled = () =>
      true;
    (
      repository as unknown as {
        databaseService: { connect: () => Promise<typeof client> };
      }
    ).databaseService = { connect: async () => client };

    const result = await repository.withTransaction(async (c) => {
      expect(c).toBe(client);
      return "ok";
    });

    expect(result).toBe("ok");
    expect(clientCalls[0]).toBe("BEGIN");
    expect(clientCalls).toContain("COMMIT");
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe("VOICE-R03-CONFIRM-TX-DISPATCH-20261210: OwnedMobilityRepository.findOrderByVoiceIntentOrCallId", () => {
  it("returns null without querying when both identifiers are null (nothing to recover)", async () => {
    const repository = new OwnedMobilityRepository(undefined);
    (repository as unknown as { isEnabled: () => boolean }).isEnabled = () =>
      true;
    const query = vi.fn();
    const result = await repository.findOrderByVoiceIntentOrCallId(
      null,
      null,
      { query } as never,
    );
    expect(result).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it("queries by voice_intent_id OR call_id, preferring the voice_intent_id match, and parses the stored record", async () => {
    const repository = new OwnedMobilityRepository(undefined);
    (repository as unknown as { isEnabled: () => boolean }).isEnabled = () =>
      true;
    const record = { orderId: "ord_1", voiceIntentId: "intent_1" };
    const query = vi.fn(async (_sql: string, values?: readonly unknown[]) => {
      expect(values).toEqual(["intent_1", "call_1"]);
      return { rows: [{ record }] };
    });
    const result = await repository.findOrderByVoiceIntentOrCallId(
      "intent_1",
      "call_1",
      { query } as never,
    );
    expect(result).toEqual(record);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql] = query.mock.calls[0]!;
    expect(sql).toMatch(/voice_intent_id = \$1/);
    expect(sql).toMatch(/call_id = \$2/);
  });
});
