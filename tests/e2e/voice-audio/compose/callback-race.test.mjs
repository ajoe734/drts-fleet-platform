import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  callbackAdapter,
  createBarrier,
  diagnostics,
  originalContactFixture,
  RACES,
} from "./callback-race.mjs";

test("three independent files exercise H11 without adding a case or rescheduling another row", () => {
  const rows = [{ id: "VA-H07" }, { id: "VA-H11" }, { id: "VA-R09" }];
  const runs = diagnostics(rows);
  assert.deepEqual(
    runs.map((r) => r.file),
    [
      "VA-H07",
      "VA-H11-callback_first",
      "VA-H11-agent_first",
      "VA-H11-withdrawal_failed",
      "VA-R09",
    ],
  );
  assert.deepEqual(
    [...new Set(runs.map((r) => r.id))],
    rows.map((r) => r.id),
  );
});

async function wait(check, code) {
  for (let n = 0; n < 30; n++) {
    if (check()) return;
    await setImmediate();
  }
  throw Error(code);
}

for (const race of RACES) {
  test(
    race + " holds both requests and awaits the first real response",
    async () => {
      const log = [];
      const sent = [];
      let answers = 0;
      const barrier = createBarrier(race, wait, () => answers++, log);
      const first = race === "agent_first" ? "agent" : "callback";
      const last = first === "agent" ? "callback" : "agent";
      const hold = Promise.withResolvers();
      const call = (side) =>
        barrier(side, async () => {
          sent.push(side);
          if (side === first) await hold.promise;
          return side === "callback" && race === "withdrawal_failed"
            ? 500
            : 201;
        });
      const callback = call("callback");
      assert.equal(answers, 1);
      assert.deepEqual(sent, []);
      const agent = call("agent");
      await setImmediate();
      assert.deepEqual(sent, [first]);
      hold.resolve();
      assert.deepEqual(await Promise.all([callback, agent]), [
        race === "withdrawal_failed" ? 500 : 201,
        201,
      ]);
      assert.deepEqual(log, [
        "callback_ready",
        "agent_ready",
        first + "_sent",
        first + "_returned",
        last + "_sent",
        last + "_returned",
      ]);
      for (const extra of ["agent", "callback", "other"])
        await assert.rejects(call(extra), /trigger_duplicate_contender/u);
      assert.equal(answers, 1);
      assert.deepEqual(sent, [first, last]);
    },
  );
}

test("a missing contender and a rejected first request cannot release a delayed loser", async () => {
  const never = () => assert.fail("unexpected forwarding");
  assert.throws(() => createBarrier("unrecognised"), /trigger_unknown_race/u);
  const missing = createBarrier("agent_first", wait, never, []);
  await assert.rejects(missing("agent", never), /trigger_barrier_timeout/u);
  const broken = createBarrier("callback_first", wait, () => {}, []);
  await Promise.all([
    assert.rejects(
      broken("callback", () => {
        throw Error("abort");
      }),
      /abort/u,
    ),
    assert.rejects(broken("agent", never), /trigger_barrier_timeout/u),
  ]);
});

test("H11 fixture refuses another ANI or key before any database change", async () => {
  const crypto = {
    resolveDialogueSnapshotEncryptionKey: (version) => ({ version }),
    encryptDialogueSnapshotContent: () => assert.fail("foreign ANI"),
  };
  assert.equal(originalContactFixture(crypto, "other"), undefined);
  const seed = originalContactFixture(crypto, "isolated");
  await assert.rejects(
    seed({}, { sessionId: "different", callerPhone: "foreign" }),
    /trigger_foreign_ani/u,
  );
});

test("the H11 adapter cannot reserve, create a fixture or arm a fault outside its own loopback run", async () => {
  for (const [isolated, name] of [
    [false, "voice_audio_abc"],
    [true, "voice_audio_other"],
  ]) {
    const database = { query: async () => ({ rows: [{ isolated, name }] }) };
    const run = { runId: "abc", database };
    assert.equal(
      await callbackAdapter({ run, current: {}, race: "agent_first" }),
      undefined,
    );
  }
  const run = { database: { query: () => assert.fail("unexpected access") } };
  assert.equal(
    await callbackAdapter({
      run,
      current: { batch: true },
      race: "agent_first",
    }),
    undefined,
  );
  assert.equal(
    await callbackAdapter({ run, current: {}, race: "unrecognised" }),
    undefined,
  );
});
