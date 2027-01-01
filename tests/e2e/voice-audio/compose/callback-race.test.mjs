import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  callbackAdapter,
  callerEndLag,
  checkCallbackRace,
  createBarrier,
  diagnostics,
  observesPairedFence,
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

// Use distinct hashes for all joins. Real media and storage are checked by
// the isolated entry point. These cases corrupt just the persisted trace.
function example(race) {
  let index = 0;
  const hash = () => (++index).toString(16).padStart(64, "0");
  const success = race === "callback_first";
  const first = race === "agent_first" ? "agent" : "callback";
  const last = first === "agent" ? "callback" : "agent";
  const attemptIdHash = hash(),
    leaseIdHash = hash(),
    ownerIdHash = hash();
  const agentChannelIdHash = hash(),
    workerSessionIdHash = hash();
  const handoff = { attemptIdHash, leaseIdHash, ownerIdHash };
  const proposalIdHash = hash(),
    playbackIdHash = hash();
  const proposal = { proposalIdHash, playbackIdHash, playbackGeneration: 7 };
  const events = [];
  function exchange(name, atMs, outcome = "succeeded") {
    const toolCallIdHash = hash();
    const tool = { name, workerSessionIdHash, toolCallIdHash };
    if (name.endsWith("_confirmation")) tool.proposalIdHash = proposalIdHash;
    events.push(
      { type: "tool_call_started", ...tool, atMs },
      { type: "tool_call_completed", ...tool, atMs: atMs + 2, outcome },
    );
    return toolCallIdHash;
  }
  exchange("request_handoff", 1);
  events.push({ type: "handoff_requested", atMs: 4, ...handoff });
  exchange("get_handoff_status", 6);
  exchange("prepare_callback", 9);
  exchange("present_confirmation", 12);
  events.push({ type: "proposal_presented", atMs: 15, ...proposal });
  const request = exchange(
    "respond_to_confirmation",
    18,
    success ? "committed" : "failed",
  );
  const receipt = hash();
  events.push({
    type: "handoff_connected",
    ...handoff,
    agentChannelIdHash,
    atMs: 19,
  });
  if (success) {
    events.push({ type: "confirmation_decided", proposalIdHash, atMs: 19 });
    events.push({
      type: "receipt_committed",
      proposalIdHash,
      receiptIdHash: receipt,
      atMs: 19,
    });
  } else
    events.push({
      type: "handoff_media_ack",
      ...handoff,
      agentChannelIdHash,
      atMs: 21,
    });
  events.push({ type: "sip_bye", atMs: 22 });
  return {
    race,
    events: events.sort((a, b) => a.atMs - b.atMs),
    sessionIdHash: workerSessionIdHash,
    channel: hash(),
    seatChannel: agentChannelIdHash,
    transfer: {
      ringing: true,
      attempt: attemptIdHash,
      lease: leaseIdHash,
      queue: success ? "cancelled" : "connected",
    },
    commands: [
      { atMs: 0 },
      { atMs: 5, playbackIdHash: hash() },
      { atMs: 17, ...proposal },
    ],
    prompt: hash(),
    recording: {
      manifestSha256: hash(),
      captureSha256: hash(),
      versionSha256: hash(),
      inboundSha256: hash(),
      outboundSha256: hash(),
      durationMs: 22,
    },
    callback: {
      race,
      request,
      order: [
        "callback_ready",
        "agent_ready",
        first + "_sent",
        first + "_returned",
        last + "_sent",
        last + "_returned",
      ],
      answered: true,
      lease: 0,
      attempt: 1,
      handoff: hash(),
      stasisLagMs: 8,
      waiting: "ringing",
      readback: {
        confirmation: hash(),
        proposal: proposalIdHash,
        playback: playbackIdHash,
        generation: 7,
        script: hash(),
        marker: hash(),
        audio: hash(),
        ended: 16,
      },
      ...(success
        ? {
            scheduled: 1,
            atomic: true,
            task: hash(),
            receipt,
            response: { outcome: "ok", status: 201 },
            takeover: "VOICE_HANDOFF_INVALID_STATE",
            closed: "cancelled",
            owner: "ai",
            finalLease: 0,
            acked: false,
          }
        : {
            scheduled: 0,
            takeover: 1,
            closed: "completed",
            owner: "human",
            finalLease: 2,
            acked: true,
            ...(race === "agent_first"
              ? { response: { status: 409, code: "VOICE_SESSION_NOT_OWNER" } }
              : { withdrawalFailed: true, response: { status: 500 } }),
          }),
    },
  };
}

for (const race of RACES) {
  test(
    race +
      " refuses spliced evidence, a late decision, a second receipt or conflicting media",
    () => {
      checkCallbackRace(example(race));
      const event = (t, type) => t.events.find((e) => e.type === type);
      const corruptions = [
        (t) => {
          t.commands[2].proposalIdHash = t.prompt;
        },
        (t) => {
          t.commands[2].playbackGeneration++;
        },
        (t) => {
          t.callback.readback.ended = 18;
        },
        (t) => {
          t.callback.order.splice(1, 1);
        },
        (t) => {
          t.callback.answered = false;
        },
        (t) => {
          t.transfer.lease = t.prompt;
        },
        (t) => {
          t.events[0].workerSessionIdHash = t.prompt;
        },
        (t) => {
          t.events.findLast((e) => e.type === "tool_call_completed").atMs = 23;
        },
        (t) => {
          t.callback.finalLease = 1 - t.callback.finalLease;
        },
        (t) => {
          t.recording.inboundSha256 = t.recording.outboundSha256;
        },
        (t) => {
          t.recording.durationMs = 0;
        },
        (t) => {
          delete t.callback.stasisLagMs;
        },
        (t) => {
          t.callback.stasisLagMs = -1;
        },
        (t) => {
          t.events.push({ type: "receipt_committed", receiptIdHash: t.prompt });
        },
        (t) => {
          t.events.push({ type: "handoff_media_ack", ...t.transfer });
        },
        (t) => {
          t.callback.scheduled++;
        },
        (t) => {
          t.callback.closed = "connected";
        },
        ...(race === "callback_first"
          ? [
              (t) => {
                t.callback.atomic = false;
              },
              (t) => {
                event(t, "receipt_committed").receiptIdHash = t.prompt;
              },
              (t) => {
                t.transfer.queue = "connected";
              },
            ]
          : [
              (t) => {
                t.callback.receipt = t.prompt;
              },
              (t) => {
                event(t, "handoff_media_ack").agentChannelIdHash = t.channel;
              },
              (t) => {
                event(t, "handoff_media_ack").leaseIdHash = t.prompt;
              },
              (t) => {
                t.callback.response.code = "unknown";
                t.callback.withdrawalFailed = false;
              },
            ]),
      ];
      for (const change of corruptions) {
        const t = example(race);
        change(t);
        assert.throws(
          () => checkCallbackRace(t),
          /trigger_callback_/u,
          String(change),
        );
      }
    },
  );
}

test("a recording must end with its own caller, exactly once and never later", () => {
  const consent = { asteriskId: "pbx-1" };
  const disclosure = { captureStartedAt: "2026-12-31T00:00:00.000Z" };
  const end = { asterisk_id: "pbx-1", timestamp: "2026-12-31T00:00:24.588Z" };
  const call = { ends: [end], consent, disclosure, durationMs: 24580 };
  assert.equal(callerEndLag(call), 8);
  for (const change of [
    { ends: [] },
    { ends: [end, end] },
    { ends: [{ ...end, asterisk_id: "pbx-2" }] },
    { ends: [{ asterisk_id: "pbx-1" }] },
    { consent: {} },
    { durationMs: undefined },
    { durationMs: 24600 },
  ])
    assert.throws(
      () => callerEndLag({ ...call, ...change }),
      /trigger_callback_stasis_end/u,
      JSON.stringify(change),
    );
});

test("unavailable receipt tables and trigger privileges are reported before an isolated dial", async () => {
  const present = () => {};
  const modules = {
    triggerDb: { readCall: present, countEffects: present },
    effects: present,
  };
  const current = {
    observer: { onVoice: present, onDisclosure: present },
    emptyPbx: present,
  };
  for (const error of [null, "42P01", "42501", "connection_lost"]) {
    const run = {
      runId: "abc",
      database: {
        async query(sql) {
          assert.match(sql, /^SELECT/u);
          if (sql.includes("current_database"))
            return { rows: [{ name: "voice_audio_abc", isolated: true }] };
          if (error) throw Object.assign(Error(error), { code: error });
          return {
            rows: [{ tasks: 0, attempts: 0, binding: true, observable: false }],
          };
        },
      },
    };
    const result = callbackAdapter({
      run,
      current,
      modules,
      race: "callback_first",
    });
    if (error === "connection_lost") {
      await assert.rejects(result, /connection_lost/u);
      continue;
    }
    const adapter = await result;
    assert.notEqual(typeof adapter.raceBarrier, "function");
    assert.equal(typeof adapter.callbackReceipt === "function", !error);
  }
});

test("a handoff recording requires new paired samples after the media clear, never stale speech", async () => {
  assert.equal(await observesPairedFence(), false);
  const idle = Buffer.alloc(160, 255);
  for (const [trailing, ok] of [
    [[], false],
    [[Buffer.alloc(160, 17)], false],
    [[idle.subarray(1)], false],
    [[idle], true],
  ]) {
    let stopped = 0;
    class ProbeGateway {
      constructor(config, ari, admission, open) {
        assert.equal(config.pairedRecording, true);
        this.socket = open();
        this.controller = { handleEvent: async () => {} };
      }
      async activateAuthorizedRecording() {
        this.socket.send(idle);
      }
      fencePendingHumanHandoff() {
        this.socket.send("FLUSH_MEDIA");
        for (const frame of trailing) this.socket.send(frame);
        return true;
      }
      stop() {
        stopped++;
      }
    }
    assert.equal(await observesPairedFence(ProbeGateway), ok);
    assert.equal(stopped, 1);
  }
});
