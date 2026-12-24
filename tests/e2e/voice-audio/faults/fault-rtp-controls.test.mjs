import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { promisify } from "node:util";
import { playbackFrames } from "../rtp/pbx-scenarios.mjs";
import { createRunClock } from "../scenario/call-source.mjs";
import {
  decodeRtpPacket,
  encodeRtpPacket,
} from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { createFaultBoundaries } from "./fault-boundaries.mjs";
import {
  createFaultExecutionLedger,
  executeFault,
  FaultExecutionCancelled,
} from "./fault-execution.mjs";
import {
  assessRtpFaultMedia,
  RTP_SOURCE_BY_DIRECTION,
} from "./fault-media-evidence.mjs";
import { scheduleFaults } from "./fault-policy.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";
import { createRtpFaultControls } from "./fault-rtp-controls.mjs";

// Without FAULT_RTP_ISOLATED, nft and tc are simulated: these cases prove what
// the controls do, not that a packet was disturbed. run-rtp-controls-isolated.sh
// sets it in a container that has only loopback, and runs the cases at the end
// of this file with the real commands and real UDP packets instead.

const isolated = process.env.FAULT_RTP_ISOLATED === "1";
const KINDS = ["rtp_loss", "rtp_jitter", "rtp_reorder"];
const DELAYING = ["rtp_jitter", "rtp_reorder"];
const PACKET_MS = 20;
const RECOVERY_TIMEOUT_MS = 3000;
const CLEANUP_TIMEOUT_MS = 1000;

const hex = (character) => character.repeat(64);
const CHANNEL = hex("4");
const OTHER_CHANNEL = hex("5");
const PORTS = {
  [CHANNEL]: { caller: 16010, callee: 16000 },
  [OTHER_CHANNEL]: { caller: 16012, callee: 16002 },
};
const ALL_PORTS = Object.values(PORTS).flatMap(Object.values);
const rtpPort = ({ direction, channelIdHash }) =>
  PORTS[channelIdHash]?.[direction];

const scope = {
  callIdHash: hex("a"),
  sessionIdHash: hex("b"),
  generation: 3,
  workerIdHash: hex("6"),
};

function schedule(kind, atMs, { direction = "caller", ...event } = {}) {
  const plan = { ...scope, operationRef: "operation" };
  const [trigger] = scheduleFaults(
    {
      ...plan,
      seed: "rtp-controls",
      startedAtMs: atMs,
      triggerTimeoutMs: PACKET_MS,
      recoveryTimeoutMs: RECOVERY_TIMEOUT_MS,
      cleanupTimeoutMs: CLEANUP_TIMEOUT_MS,
      faults: [kind],
      handoff: null,
    },
    [
      {
        ...plan,
        eventId: "frame",
        type: "rtp_frame",
        atMs,
        direction,
        channelIdHash: CHANNEL,
        ...event,
      },
    ],
    atMs,
  );
  assert.equal(trigger.status, "triggered");
  return trigger;
}

/** The three controls under test, beside six that must never be called. */
function boundariesFor(rtp, clock) {
  const idle = () => assert.fail("only RTP faults run here");
  const playback = {
    media: { transcoded_sha256: hex("7") },
    play: idle,
    started: idle,
  };
  return createFaultBoundaries({
    clock,
    controls: {
      connection: () => scope,
      hangup: { hangup: idle, ended: idle },
      barge_in: playback,
      echo: playback,
      provider_disconnect: { close: idle, closed: idle },
      api_timeout: { hold: idle, expired: idle },
      worker_restart: { stop: idle, exited: idle, start: idle, ready: idle },
      ...rtp,
    },
  });
}

/** Runs one fault as COMPOSE will: scheduled, claimed, then executed. */
function injector(rtp, clock) {
  const claimIds = [];
  const watched = Object.fromEntries(
    Object.entries(rtp).map(([kind, control]) => [
      kind,
      {
        ...control,
        apply(trigger, context) {
          claimIds.push(context.claimId);
          return control.apply(trigger, context);
        },
      },
    ]),
  );
  const boundaries = boundariesFor(watched, clock);
  const store = createOfflineFaultStore(clock.now);
  let runs = 0;
  return {
    claimIds,
    inject: (kind, event) =>
      executeFault(
        createFaultExecutionLedger(store),
        `run-${runs++}`,
        schedule(kind, event?.atMs ?? clock.now(), event),
        boundaries,
        clock.now,
      ),
  };
}

/** Time moves only when a test moves it. Packets flow meanwhile. */
function manualClock() {
  let ms = 100;
  const timers = new Set();
  const settle = () => new Promise(setImmediate);
  const clock = {
    now: () => ms,
    at(deadlineMs, wake) {
      const timer = { deadlineMs, wake };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    armed: () => timers.size,
    onTick: () => {},
    async pass(durationMs) {
      const endMs = ms + durationMs;
      await settle();
      while (ms < endMs) {
        ms++;
        clock.onTick(ms);
        for (const timer of [...timers])
          if (timer.deadlineMs <= ms && timers.delete(timer)) timer.wake();
        await settle();
      }
    },
  };
  return clock;
}

const CLAIM = "0b6e1c5e-6a55-4c1f-9d0b-3f2c8d1e7a90";
const OTHER_CLAIM = "7f0d2a44-13cb-4b7e-8a51-c0ffee000001";
const tableOf = (claimId) => `fault_${claimId.replaceAll("-", "_")}`;
const FREE_ROOT = { kind: "noqueue", handle: "0:", root: true };
const PRIO = "prio bands 2 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0";
// Each command that the controls may run, and the name these cases use for it.
const COMMANDS = {
  "list tables": /^nft -j list tables$/u,
  "read counter": /^nft -j list table (?<family>\w+) (?<name>\w+)$/u,
  "create table": /^nft create table (?<family>\w+) (?<name>\w+)$/u,
  "add rule":
    /^nft add chain (?<family>\w+) (?<name>\w+) fault \{ type filter hook (?<hook>output|egress device "lo") priority 0; policy accept; \}; add rule \k<family> \k<name> fault udp dport (?<port>\d+) (?:@th,80,16 & 0x000f == (?<low>\d+))? counter (?:drop|meta priority set 0x(?<priority>[0-9a-f]+))$/u,
  "delete table": /^nft delete table (?<family>\w+) (?<name>\w+)$/u,
  "list qdiscs": /^tc -s -j qdisc show dev lo$/u,
  "add root": new RegExp(
    `^tc qdisc add dev lo root handle (?<handle>[0-9a-f]+:) ${PRIO}$`,
    "u",
  ),
  "add netem":
    /^tc qdisc add dev lo parent (?<parent>[0-9a-f]+:2) netem delay (?<delay>\d+)ms(?: (?<spread>\d+)ms)?$/u,
  "send held":
    /^tc qdisc change dev lo parent (?<parent>[0-9a-f]+:2) netem delay 0ms rate 1gbit$/u,
  "delete root":
    /^tc qdisc del dev lo root handle (?<handle>[0-9a-f]+:) prio$/u,
};

/**
 * What nft and tc do to loopback, as seen with the real ones in the isolated
 * run: `create` and `add` never replace anything, `del` needs the right handle
 * and discards what the qdisc holds.
 */
function fakeKernel(clock) {
  const stranger = { family: "ip", name: "someone_else", stranger: true };
  const kernel = {
    tables: [stranger],
    root: FREE_ROOT,
    netem: null,
    held: [],
    received: Object.fromEntries(ALL_PORTS.map((port) => [port, []])),
    sent: 0,
    traffic: true,
    log: [],
    /** `on[name]` replaces a command and receives the normal one. */
    on: {},
  };
  const find = ({ family, name }) =>
    kernel.tables.find((t) => t.family === family && t.name === name);
  const refuse = (message) => {
    throw new Error(message);
  };
  const effects = {
    "list tables": () => ({
      nftables: [
        { metainfo: { json_schema_version: 1 } },
        ...kernel.tables.map(({ family, name }) => ({
          table: { family, name },
        })),
      ],
    }),
    "read counter": (command) => {
      const { family, name, rule } =
        find(command) ?? refuse("No such file or directory");
      const { packets } = rule;
      return {
        nftables: [
          { metainfo: { json_schema_version: 1 } },
          { table: { family, name } },
          { chain: { family, table: name, name: "fault" } },
          { rule: { expr: [{ match: {} }, { counter: { packets } }] } },
        ],
      };
    },
    "create table": ({ family, name }) => {
      if (find({ family, name })) refuse("File exists");
      kernel.tables.push({ family, name });
    },
    "add rule": ({ family, name, hook, port, low, priority }) => {
      const table = find({ family, name }) ?? refuse("No such file");
      assert.equal(family, hook === "output" ? "ip" : "netdev");
      table.rule = { port: Number(port), low, priority, packets: 0 };
    },
    "delete table": (command) => {
      const table = find(command) ?? refuse("No such file or directory");
      kernel.tables.splice(kernel.tables.indexOf(table), 1);
    },
    "list qdiscs": () => [
      kernel.root,
      ...(kernel.netem
        ? [{ ...kernel.netem, kind: "netem", qlen: kernel.held.length }]
        : []),
    ],
    "add root": ({ handle }) => {
      if (kernel.root !== FREE_ROOT) refuse("NLM_F_REPLACE needed to override");
      kernel.root = { kind: "prio", handle, root: true };
    },
    "add netem": ({ parent, delay, spread = 0 }) => {
      if (parent !== `${kernel.root.handle}2`) refuse("Failed to find qdisc");
      kernel.netem = { parent, delay: Number(delay), spread: Number(spread) };
    },
    "send held": ({ parent }) => {
      if (kernel.netem?.parent !== parent) refuse("Failed to find qdisc");
      kernel.netem = { parent, delay: 0, spread: 0, ordered: true };
    },
    "delete root": ({ handle }) => {
      if (kernel.root.kind !== "prio" || kernel.root.handle !== handle)
        refuse("Invalid handle");
      Object.assign(kernel, { root: FREE_ROOT, netem: null, held: [] });
    },
  };

  kernel.run = async (file, args) => {
    const text = [file, ...args].join(" ");
    const known = args.every((argument) => typeof argument === "string");
    const [name, pattern] = (known &&
      Object.entries(COMMANDS).find(([, known]) => known.test(text))) || [
      `unexpected: ${text}`,
    ];
    kernel.log.push(name);
    if (!pattern) refuse(name);
    const normal = async () => {
      await new Promise((resolve) => clock.at(clock.now() + 1, resolve));
      const reply = effects[name](pattern.exec(text).groups ?? {});
      return reply ? JSON.stringify(reply) : "";
    };
    return kernel.on[name] ? kernel.on[name](normal) : normal();
  };

  function send(port, sequence) {
    const matched = (family) =>
      kernel.tables.find(
        ({ rule, ...table }) =>
          table.family === family &&
          rule?.port === port &&
          (rule.low === undefined || sequence % 16 === Number(rule.low)),
      )?.rule;
    const dropped = matched("netdev");
    if (dropped) return void dropped.packets++;
    const late = matched("ip");
    if (late) late.packets++;
    const { netem } = kernel;
    const packet = { sequence, port, sentMs: clock.now(), dueMs: clock.now() };
    if (netem && late?.priority === netem.parent.replace(":2", "0002")) {
      packet.dueMs += netem.delay + ((sequence % 3) - 1) * netem.spread;
      if (netem.ordered)
        packet.dueMs = Math.max(
          packet.dueMs,
          ...kernel.held.map((h) => h.dueMs),
        );
      kernel.held.push(packet);
    } else kernel.received[port].push(packet);
  }
  clock.onTick = (ms) => {
    kernel.held.sort((a, b) => a.dueMs - b.dueMs);
    while (kernel.held[0]?.dueMs <= ms) {
      const packet = kernel.held.shift();
      kernel.received[packet.port].push(packet);
    }
    if (ms % PACKET_MS || !kernel.traffic) return;
    for (const port of ALL_PORTS) send(port, kernel.sent);
    kernel.sent++;
  };
  return kernel;
}

function rig(options = {}) {
  const clock = manualClock();
  const kernel = fakeKernel(clock);
  const controls = createRtpFaultControls({
    clock,
    run: kernel.run,
    rtpPort,
    ...options,
  });
  return { clock, kernel, controls, ...injector(controls, clock) };
}

const changes = ({ kernel }) =>
  kernel.log.filter((name) => !/^list|^read/u.test(name));
function assertNothingLeft({ clock, kernel }) {
  assert.deepEqual(
    kernel.tables.map(({ name }) => name),
    ["someone_else"],
  );
  assert.equal(kernel.root, FREE_ROOT);
  assert.equal(clock.armed(), 0, "no timer is left armed");
  assert.ok(!kernel.log.some((name) => name.startsWith("unexpected")));
}

/** What the receiver of one port got, against what was sent to it. */
function received({ received, sent }, port) {
  const got = received[port].map(({ sequence }) => sequence);
  const lost = Array.from({ length: sent }, (_, i) => i).filter(
    (sequence) => !got.includes(sequence),
  );
  const late = got.filter((sequence, index) =>
    got.slice(0, index).some((earlier) => earlier > sequence),
  );
  return { lost, late };
}
const INTACT = { lost: [], late: [] };

if (!isolated) {
  for (const kind of KINDS)
    for (const direction of ["caller", "callee"])
      test(`${kind}: impairs only the ${direction} of one channel, and is gone afterwards`, async () => {
        const call = rig();
        await call.clock.pass(100);
        const record = call.inject(kind, { direction });
        await call.clock.pass(30);
        const own = call.kernel.tables.filter(({ stranger }) => !stranger);
        assert.deepEqual(
          own.map(({ name }) => name),
          [tableOf(call.claimIds[0])],
        );
        assert.equal(own[0].rule.port, PORTS[CHANNEL][direction]);
        assert.equal(record.status, "pending");

        await call.clock.pass(1300);
        assert.equal(record.status, "succeeded");
        assert.equal(record.cleanup, "clean");
        const { atMs, ...outcome } = record.outcome;
        assert.ok(atMs <= record.settledAtMs);
        assert.deepEqual(outcome, {
          status: "succeeded",
          kind,
          affectedPackets: kind === "rtp_jitter" ? 10 : 3,
        });
        assertNothingLeft(call);

        for (const port of ALL_PORTS) {
          const { lost, late } = received(call.kernel, port);
          if (port !== PORTS[CHANNEL][direction])
            assert.deepEqual({ lost, late }, INTACT);
          else if (kind === "rtp_loss") {
            assert.deepEqual(
              lost.map((sequence) => sequence % 16),
              [5, 5, 5],
            );
            assert.deepEqual(late, []);
          } else {
            // What was held back when the fault ended still arrived.
            assert.deepEqual(lost, []);
            assert.deepEqual(
              late.map((sequence) => sequence % 16),
              kind === "rtp_reorder" ? [9, 9, 9] : [],
            );
            const delays = call.kernel.received[port]
              .map(({ sentMs, dueMs }) => dueMs - sentMs)
              .filter((delay) => delay > 30); // Less while the queue empties.
            assert.deepEqual(
              [...new Set(delays)].sort(),
              kind === "rtp_reorder" ? [50] : [32, 40, 48],
            );
          }
        }
      });

  test("the options are checked before anything runs", () => {
    const clock = manualClock();
    const options = { clock, run: assert.fail, rtpPort };
    const { rtp_loss, ...rest } = createRtpFaultControls(options);
    assert.deepEqual(Object.keys({ rtp_loss, ...rest }), KINDS);
    for (const [name, change] of [
      ["clock.now", { clock: { at: clock.at } }],
      ["clock.at", { clock: { now: clock.now } }],
      ["run", { run: "nft" }],
      ["rtpPort", { rtpPort: PORTS }],
    ])
      assert.throws(
        () => createRtpFaultControls({ ...options, ...change }),
        new TypeError(`missing_rtp_control_option:${name}`),
      );
    assert.throws(() => createRtpFaultControls(), TypeError);
    for (const requiredPackets of [
      { hangup: 1 },
      ...[0, -1, 1.5, "3", null].map((rtp_loss) => ({ rtp_loss })),
    ])
      assert.throws(
        () => createRtpFaultControls({ ...options, requiredPackets }),
        /invalid_required_packets/u,
      );
  });

  test("a fault counts once its own rule matched the required packets, not before", async () => {
    for (const kind of KINDS) {
      const call = rig({ requiredPackets: { [kind]: 2 } });
      call.kernel.traffic = false;
      const record = call.inject(kind);
      await call.clock.pass(100);
      const { rule } = call.kernel.tables[1];
      assert.equal(rule.packets, 0);
      rule.packets = 1;
      await call.clock.pass(500);
      assert.equal(record.status, "pending");
      rule.packets = 4;
      await call.clock.pass(100);
      assert.equal(record.status, "succeeded");
      assert.equal(record.outcome.affectedPackets, 4);
      assertNothingLeft(call);
    }
  });

  test("without packets the fault is unknown at its deadline, and removed", async () => {
    for (const kind of KINDS) {
      const call = rig();
      call.kernel.traffic = false;
      const record = call.inject(kind);
      await call.clock.pass(RECOVERY_TIMEOUT_MS + 100);
      assert.equal(record.status, "unknown");
      assertNothingLeft(call);
      const reads = call.kernel.log.length;
      await call.clock.pass(200);
      assert.equal(call.kernel.log.length, reads, "nothing is read any more");
    }
  });

  test("an unknown or malformed port is refused before a command runs", async () => {
    const lookups = [
      ...[undefined, null, 0, -1, 65536, 1.5, NaN, "16010", [16010]],
      "16010; flush ruleset",
    ].map((port) => () => port);
    lookups.push(
      () => assert.fail("lookup failed"),
      () => Promise.reject(new Error("lookup failed")),
    );
    for (const kind of KINDS)
      for (const lookup of lookups) {
        const call = rig({ rtpPort: lookup });
        await assert.rejects(
          call.controls[kind].apply(schedule(kind, 100), {
            claimId: CLAIM,
            signal: new AbortController().signal,
          }),
          FaultExecutionCancelled,
        );
        assert.deepEqual(call.kernel.log, []);

        const record = call.inject(kind);
        await call.clock.pass(20);
        assert.equal(record.status, "cancelled");
        assert.equal(record.cleanup, "clean");
        assert.deepEqual(changes(call), []);
        assertNothingLeft(call);
      }
  });

  test("the port is asked for by direction and channel only", async () => {
    const asked = [];
    const call = rig({
      rtpPort: async (query) => {
        asked.push(query);
        return rtpPort(query);
      },
    });
    call.inject("rtp_loss", {
      direction: "callee",
      channelIdHash: OTHER_CHANNEL,
    });
    await call.clock.pass(20);
    assert.deepEqual(asked, [
      { direction: "callee", channelIdHash: OTHER_CHANNEL },
    ]);
    assert.equal(call.kernel.tables[1].rule.port, 16002);
  });

  test("a malformed claim is refused by every function before a command runs", async () => {
    const { signal } = new AbortController();
    for (const kind of KINDS)
      for (const claimId of [
        ...[undefined, null, "", 7, "claim", CLAIM.toUpperCase()],
        ...[`${CLAIM}\n`, ` ${CLAIM}`, `${CLAIM}; flush ruleset`, [CLAIM]],
      ]) {
        const call = rig();
        for (const name of ["affected", "apply", "remove"])
          await assert.rejects(
            call.controls[kind][name](schedule(kind, 100), { claimId, signal }),
            new FaultExecutionCancelled("invalid_claim_id"),
          );
        assert.deepEqual(call.kernel.log, []);
      }
  });

  test("a claim is applied once, and never after its removal", async () => {
    const call = rig();
    const { apply, remove } = call.controls.rtp_loss;
    const trigger = schedule("rtp_loss", 100);
    const { signal } = new AbortController();
    const again = (claimId) =>
      assert.rejects(
        apply(trigger, { claimId, signal }),
        new FaultExecutionCancelled("claim_already_used"),
      );
    const first = apply(trigger, { claimId: CLAIM, signal });
    await again(CLAIM);
    await call.clock.pass(10);
    await first;
    await again(CLAIM);
    const early = remove(trigger, { claimId: OTHER_CLAIM });
    await call.clock.pass(10);
    assert.equal(await early, true);
    await again(OTHER_CLAIM);
    assert.deepEqual(changes(call), ["create table", "add rule"]);
  });

  test("a root qdisc of someone else is refused and stays as it is", async () => {
    // Even one with the handle that this claim would have used.
    const twin = rig();
    const { signal } = new AbortController();
    const applying = twin.controls.rtp_jitter.apply(
      schedule("rtp_jitter", 100),
      { claimId: CLAIM, signal },
    );
    await twin.clock.pass(10);
    await applying;
    const { handle } = twin.kernel.root;
    for (const kind of DELAYING)
      for (const root of [
        { kind: "prio", handle: "1:", root: true },
        { kind: "prio", handle, root: true },
        { kind: "netem", handle: "8001:", root: true },
      ]) {
        const call = rig();
        call.kernel.root = root;
        const trigger = schedule(kind, 100);
        const refused = assert.rejects(
          call.controls[kind].apply(trigger, { claimId: CLAIM, signal }),
          new FaultExecutionCancelled("root_qdisc_in_use"),
        );
        await call.clock.pass(10);
        await refused;
        // A refusal reserves nothing either.
        call.kernel.root = FREE_ROOT;
        const next = call.controls[kind].apply(trigger, {
          claimId: OTHER_CLAIM,
          signal,
        });
        await call.clock.pass(10);
        await next;
        const removed = [CLAIM, OTHER_CLAIM].map((claimId) =>
          call.controls[kind].remove(trigger, { claimId }),
        );
        await call.clock.pass(100);
        assert.deepEqual(await Promise.all(removed), [true, true]);
        assertNothingLeft(call);
        Object.assign(call.kernel, { root, log: [] });

        const record = call.inject(kind);
        await call.clock.pass(20);
        assert.equal(record.status, "cancelled");
        assert.deepEqual(changes(call), []);
        assert.equal(call.kernel.root, root);

        // Loss does not need it.
        const loss = call.inject("rtp_loss");
        await call.clock.pass(1300);
        assert.equal(loss.status, "succeeded");
        assert.equal(call.kernel.root, root);
      }
  });

  test("a claim's qdisc handle is its own, and never one that others get", async () => {
    const { signal } = new AbortController();
    const handles = new Set();
    for (let i = 0; i < 64; i++) {
      const call = rig();
      const context = { claimId: randomUUID(), signal };
      const { apply } = call.controls.rtp_reorder;
      const applied = apply(schedule("rtp_reorder", 100), context);
      await call.clock.pass(10);
      await applied;
      const major = parseInt(call.kernel.root.handle, 16);
      // 1: is what people type. The kernel numbers its own from 8000: up.
      assert.ok(major > 1 && major < 0x8000);
      handles.add(major);
    }
    assert.ok(handles.size > 50);
  });

  test("a loss never takes a root qdisc away, not even one with its handle", async () => {
    const { signal } = new AbortController();
    const context = { claimId: CLAIM, signal };
    const twin = rig();
    const applying = twin.controls.rtp_jitter.apply(
      schedule("rtp_jitter", 100),
      context,
    );
    await twin.clock.pass(10);
    await applying;
    const call = rig();
    const root = { ...twin.kernel.root };
    call.kernel.root = root;
    const { apply, remove } = call.controls.rtp_loss;
    const trigger = schedule("rtp_loss", 100);
    const done = apply(trigger, context).then(() => remove(trigger, context));
    await call.clock.pass(50);
    assert.equal(await done, true);
    assert.equal(call.kernel.tables.length, 1);
    assert.equal(call.kernel.root, root);
  });

  test("another process can remove a fault by its claim", async () => {
    for (const kind of KINDS) {
      const call = rig();
      const trigger = schedule(kind, 100);
      const { signal } = new AbortController();
      const context = { claimId: CLAIM, signal };
      const applied = call.controls[kind].apply(trigger, context);
      await call.clock.pass(10);
      await applied;
      const { clock, kernel } = call;
      const restarted = createRtpFaultControls({
        ...{ clock, run: kernel.run, rtpPort },
      });
      const removed = restarted[kind].remove(trigger, context);
      await clock.pass(300);
      assert.equal(await removed, true);
      assertNothingLeft(call);
    }
  });

  test("a root qdisc that appears after the check is not replaced either", async () => {
    for (const kind of DELAYING) {
      const call = rig();
      const root = { kind: "prio", handle: "1:", root: true };
      call.kernel.on["add root"] = (normal) => {
        call.kernel.root = root;
        return normal();
      };
      const { signal } = new AbortController();
      const refused = assert.rejects(
        call.controls[kind].apply(schedule(kind, 100), {
          claimId: CLAIM,
          signal,
        }),
        new FaultExecutionCancelled("root_qdisc_in_use"),
      );
      await call.clock.pass(30);
      await refused;
      const record = call.inject(kind);
      call.kernel.root = FREE_ROOT; // Again it appears only after the check.
      await call.clock.pass(30);
      assert.equal(record.status, "cancelled");
      assert.equal(call.kernel.root, root);
      assert.equal(call.kernel.tables.length, 1);
      const undone = ["create table", "add root", "delete table"];
      assert.deepEqual(changes(call), [...undone, ...undone]);
      // Its own next fault may use the qdisc once it is free.
      Object.assign(call.kernel, { root: FREE_ROOT, on: {} });
      const next = call.inject(kind);
      await call.clock.pass(1300);
      assert.equal(next.status, "succeeded");
    }
  });

  test("of jitter and reordering at once, the later one is refused without a change", async () => {
    for (const [first, second] of [DELAYING, DELAYING.toReversed()]) {
      const call = rig();
      const running = call.inject(first);
      const refused = call.inject(second);
      await call.clock.pass(40);
      assert.equal(refused.status, "cancelled");
      const installed = ["create table", "add root", "add netem", "add rule"];
      assert.deepEqual(changes(call), installed);
      assert.equal(call.kernel.tables.length, 2);
      // Loss uses no qdisc and may run at the same time.
      const loss = call.inject("rtp_loss", { direction: "callee" });
      await call.clock.pass(1300);
      assert.equal(running.status, "succeeded");
      assert.equal(loss.status, "succeeded");
      assertNothingLeft(call);
      const next = call.inject(second);
      await call.clock.pass(1300);
      assert.equal(next.status, "succeeded");
      assertNothingLeft(call);
    }
  });

  test("the qdisc is reserved from before its first command until its removal", async () => {
    for (const [first, second] of [DELAYING, DELAYING.toReversed()]) {
      const call = rig();
      const release = Promise.withResolvers();
      call.kernel.on["create table"] = async (normal) => {
        await release.promise;
        return normal();
      };
      const running = call.inject(first);
      await call.clock.pass(10);
      for (let attempt = 0; attempt < 2; attempt++) {
        const refused = call.inject(second);
        await call.clock.pass(10);
        assert.equal(refused.status, "cancelled");
        assert.deepEqual(changes(call), ["create table"]);
      }
      release.resolve();
      await call.clock.pass(1300);
      assert.equal(running.status, "succeeded");
      assertNothingLeft(call);
    }
  });

  test("an apply does not start, or stops, once its signal has ended", async () => {
    for (const kind of KINDS)
      for (const started of [false, true]) {
        const call = rig();
        const ending = new AbortController();
        call.kernel.on["create table"] = (normal) => {
          ending.abort();
          return normal();
        };
        if (!started) ending.abort();
        const trigger = schedule(kind, 100);
        const context = { claimId: CLAIM, signal: ending.signal };
        const refused = call.controls[kind].apply(trigger, context).then(
          () => assert.fail("applied"),
          (error) => error instanceof FaultExecutionCancelled,
        );
        await call.clock.pass(20);
        assert.equal(await refused, !started);
        assert.deepEqual(changes(call), started ? ["create table"] : []);
      }
  });

  const installing = (kind) =>
    kind === "rtp_loss"
      ? ["create table", "add rule"]
      : ["create table", "add root", "add netem", "add rule"];

  test("a removal during apply waits for the command under way and leaves nothing", async () => {
    for (const kind of KINDS)
      for (const slow of installing(kind))
        for (const ending of ["replies", "loses its reply", "never ran"]) {
          const call = rig();
          const release = Promise.withResolvers();
          call.kernel.on[slow] = async (normal) => {
            await release.promise;
            if (ending !== "never ran") await normal();
            if (ending !== "replies") throw new Error("killed");
            return "";
          };
          const trigger = schedule(kind, 100);
          const { signal } = new AbortController();
          const applied = call.controls[kind]
            .apply(trigger, { claimId: CLAIM, signal })
            .then(
              () => "applied",
              (error) => error instanceof FaultExecutionCancelled,
            );
          await call.clock.pass(20);
          assert.equal(call.kernel.log.at(-1), slow);
          let removed;
          const removals = [0, 1].map(() =>
            call.controls[kind]
              .remove(trigger, { claimId: CLAIM })
              .then((answer) => (removed = answer)),
          );
          await call.clock.pass(50);
          assert.equal(removed, undefined, "it could still take effect");
          release.resolve();
          await call.clock.pass(300);
          assert.deepEqual(await Promise.all(removals), [true, true]);
          // The last command did what it had to. The removal came after it.
          const complete = slow === "add rule" && ending === "replies";
          assert.equal(await applied, complete ? "applied" : false);
          assertNothingLeft(call);
          const done = changes(call).length;
          const repeated = call.controls[kind].remove(trigger, {
            claimId: CLAIM,
          });
          await call.clock.pass(20);
          assert.equal(await repeated, true);
          assert.equal(changes(call).length, done, "only read back");
        }
  });

  test("an apply that hangs past both deadlines is still cleaned up when it ends", async () => {
    for (const kind of KINDS)
      for (const slow of installing(kind)) {
        const call = rig();
        const release = Promise.withResolvers();
        call.kernel.on[slow] = async (normal) => {
          await release.promise;
          return normal();
        };
        const record = call.inject(kind);
        await call.clock.pass(RECOVERY_TIMEOUT_MS + CLEANUP_TIMEOUT_MS + 50);
        assert.equal(record.status, "unknown");
        assert.equal(record.cleanup, "timeout");
        release.resolve();
        await call.clock.pass(300);
        assertNothingLeft(call);
      }
  });

  test("a removal during a slow port lookup stops the fault before it starts", async () => {
    for (const kind of KINDS) {
      const port = Promise.withResolvers();
      const call = rig({ rtpPort: () => port.promise });
      const trigger = schedule(kind, 100);
      const { signal } = new AbortController();
      const refused = assert.rejects(
        call.controls[kind].apply(trigger, { claimId: CLAIM, signal }),
        FaultExecutionCancelled,
      );
      const removed = call.controls[kind].remove(trigger, { claimId: CLAIM });
      await call.clock.pass(10);
      assert.equal(await removed, true);
      port.resolve(16010);
      await refused;
      assert.deepEqual(changes(call), []);
    }
  });

  test("a failed change is unknown, a failed check before it is a refusal", async () => {
    for (const kind of KINDS)
      for (const failing of [
        ...installing(kind),
        ...(kind === "rtp_loss" ? [] : ["list qdiscs"]),
      ])
        for (const effect of [false, true]) {
          const call = rig();
          call.kernel.on[failing] = async (normal) => {
            delete call.kernel.on[failing];
            if (effect) await normal();
            throw new Error("command failed");
          };
          const record = call.inject(kind);
          await call.clock.pass(300);
          const refused = failing === "list qdiscs";
          assert.equal(record.status, refused ? "cancelled" : "unknown");
          if (refused) assert.deepEqual(changes(call), []);
          assertNothingLeft(call);
          const next = call.inject(kind);
          await call.clock.pass(1300);
          assert.equal(next.status, "succeeded", "nothing stays reserved");
        }
  });

  test("a removal is reported only when it was read back", async () => {
    const failures = {
      "delete table": {
        "is refused": () => Promise.reject(new Error("refused")),
        "says it worked": async () => "",
      },
      "delete root": {
        "is refused": () => Promise.reject(new Error("refused")),
        "says it worked": async () => "",
      },
      "list tables": {
        fails: () => Promise.reject(new Error("no permission")),
        "says nothing": async () => "",
        "is cut off": async () => '{"nftables": [',
        "is something else": async () => "{}",
      },
      "list qdiscs": {
        fails: () => Promise.reject(new Error("no permission")),
        "says nothing": async () => "",
        "has no root": async () => "[]",
      },
    };
    for (const kind of KINDS)
      for (const [name, ways] of Object.entries(failures)) {
        if (kind === "rtp_loss" && /root|qdiscs/u.test(name)) continue;
        for (const [way, reply] of Object.entries(ways)) {
          const call = rig();
          const trigger = schedule(kind, 100);
          const { signal } = new AbortController();
          const context = { claimId: CLAIM, signal };
          const applied = call.controls[kind].apply(trigger, context);
          await call.clock.pass(10);
          await applied;
          call.kernel.on[name] = reply;
          const { remove } = call.controls[kind];
          for (let attempt = 0; attempt < 2; attempt++) {
            const failed = assert.rejects(
              remove(trigger, context),
              `${kind}: ${name} ${way}`,
            );
            await call.clock.pass(300);
            await failed;
          }
          call.kernel.on = {};
          const removed = remove(trigger, context);
          await call.clock.pass(300);
          assert.equal(await removed, true);
          assertNothingLeft(call);
        }
      }
  });

  test("a deletion whose reply was lost still counts once it is read back", async () => {
    for (const kind of KINDS) {
      const call = rig();
      for (const name of ["delete table", "delete root", "send held"])
        call.kernel.on[name] = async (normal) => {
          await normal();
          throw new Error("reply lost");
        };
      const record = call.inject(kind);
      await call.clock.pass(1300);
      assert.equal(record.status, "succeeded");
      assertNothingLeft(call);
    }
  });

  test("an unconfirmed removal makes the fault unknown", async () => {
    for (const kind of KINDS) {
      const call = rig();
      call.kernel.on["delete table"] = async () => "";
      const record = call.inject(kind);
      await call.clock.pass(1300);
      assert.equal(record.status, "unknown");
      assert.equal(call.kernel.tables.length, 2);
    }
  });

  test("a queue that does not empty delays the removal, but does not prevent it", async () => {
    for (const kind of DELAYING)
      for (const [name, reply] of [
        ["send held", () => Promise.reject(new Error("refused"))],
        ["send held", async () => ""],
      ]) {
        const call = rig();
        call.kernel.on[name] = reply;
        const record = call.inject(kind);
        await call.clock.pass(1500);
        assert.equal(record.status, "succeeded");
        assertNothingLeft(call);
      }
  });

  test("a removal takes only the rules of its own claim", async () => {
    const call = rig();
    const trigger = schedule("rtp_loss", 100);
    const { signal } = new AbortController();
    const { apply, remove } = call.controls.rtp_loss;
    const applied = [CLAIM, OTHER_CLAIM].map((claimId) =>
      apply(trigger, { claimId, signal }),
    );
    await call.clock.pass(10);
    await Promise.all(applied);
    const names = () => call.kernel.tables.map(({ name }) => name);
    const own = [CLAIM, OTHER_CLAIM].map(tableOf);
    assert.deepEqual(names(), ["someone_else", ...own]);
    const removed = remove(trigger, { claimId: CLAIM });
    await call.clock.pass(10);
    assert.equal(await removed, true);
    assert.deepEqual(names(), ["someone_else", own[1]]);
  });

  test("the qdisc goes even when someone else has flushed every rule", async () => {
    for (const kind of DELAYING) {
      const call = rig();
      const record = call.inject(kind);
      await call.clock.pass(30);
      call.kernel.tables.length = 1;
      await call.clock.pass(200);
      assert.equal(record.status, "unknown", "its counter is gone");
      assertNothingLeft(call);
    }
  });

  test("an unreadable counter is unknown, and the fault is removed", async () => {
    for (const reply of [
      () => Promise.reject(new Error("no permission")),
      async () => "",
      async () => '{"nftables": []}',
      async () =>
        '{"nftables": [{"rule": {"expr": [{"counter": {"packets": "9"}}]}}]}',
    ])
      for (const kind of KINDS) {
        const call = rig();
        call.kernel.on["read counter"] = reply;
        const record = call.inject(kind);
        await call.clock.pass(300);
        assert.equal(record.status, "unknown");
        assertNothingLeft(call);
      }
  });

  test("the counter is not read before the rule exists or after the signal", async () => {
    for (const moment of ["before", "already", "waiting", "reading"]) {
      const call = rig();
      call.kernel.traffic = false;
      const trigger = schedule("rtp_loss", 100);
      const ending = new AbortController();
      const context = { claimId: CLAIM, signal: ending.signal };
      if (moment === "already") ending.abort();
      const ended = assert.rejects(
        call.controls.rtp_loss.affected(trigger, context),
        /observation_ended/u,
      );
      const reads = () =>
        call.kernel.log.filter((name) => name === "read counter").length;
      await call.clock.pass(50);
      assert.equal(reads(), 0);
      if (["waiting", "reading"].includes(moment)) {
        const applied = call.controls.rtp_loss.apply(trigger, context);
        await call.clock.pass(50);
        await applied;
        assert.ok(reads() >= 2);
        const before = reads();
        // The next read either has not started or has not replied.
        while (reads() === before) await call.clock.pass(1);
        if (moment === "waiting") await call.clock.pass(5);
      }
      const before = reads();
      ending.abort();
      await ended;
      if (moment === "waiting") assert.equal(call.clock.armed(), 0);
      await call.clock.pass(100);
      assert.equal(reads(), before);
      assert.equal(call.clock.armed(), 0);
    }
  });
}

if (isolated) {
  // These cases change the network. Never let them near one that is in use.
  assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
  const routes = readFileSync("/proc/net/route", "utf8").trim().split("\n");
  assert.equal(routes.length, 1, "expected no route");

  const execute = promisify(execFile);
  // While the kernel swaps the root qdisc, it drops whatever is sent to lo.
  const swaps = [];
  const run = async (file, args) => {
    const swap = /^qdisc (add|del) .*\broot\b/u.test(args.join(" "));
    const startMs = performance.now();
    try {
      const { stdout } = await execute(file, args, { timeout: 2000 });
      return stdout;
    } finally {
      if (swap) swaps.push([startMs - originMs, nowMs()]);
    }
  };
  const tc = (text) => run("tc", ["qdisc", ...text.split(" "), "dev", "lo"]);
  const network = async () =>
    (await run("nft", ["list", "ruleset"])) + (await tc("show"));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const clock = createRunClock();
  // The run clock has whole milliseconds. Read its origin between two of them.
  const tick = clock.now();
  while (clock.now() === tick);
  const originMs = performance.now() - clock.now();
  const nowMs = () => performance.now() - originMs;

  const newControls = () => createRtpFaultControls({ clock, run, rtpPort });
  const measurements = [];
  const median = (values) =>
    values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
  const round = (value) => Math.round(value * 100) / 100;

  /** Two channels, both directions: RTP over plain UDP, every 20 ms. */
  async function startTraffic() {
    const streams = Object.entries(PORTS).flatMap(([channelIdHash, ports]) =>
      Object.entries(ports).map(([direction, port], index) => ({
        channelIdHash,
        direction,
        port,
        from: Object.values(ports)[1 - index],
        ssrc: port,
        frames: playbackFrames(`${port}`, 200),
        sentMs: [],
      })),
    );
    const arrivals = Object.fromEntries(ALL_PORTS.map((port) => [port, []]));
    const sockets = {};
    for (const port of ALL_PORTS) {
      const socket = createSocket("udp4");
      socket.on("message", (bytes) => {
        const arrivalMs = nowMs();
        const { sequenceNumber: sequence, payload } = decodeRtpPacket(bytes);
        arrivals[port].push({ sequence, arrivalMs, payload });
        socket.emit("frame");
      });
      socket.bind(port, "127.0.0.1");
      await once(socket, "listening");
      sockets[port] = socket;
    }
    const startedMs = nowMs();
    const traffic = { streams, received: arrivals, sent: 0 };
    let timer;
    const send = () => {
      const sequenceNumber = traffic.sent++;
      for (const { port, from, ssrc, frames, sentMs } of streams) {
        const packet = encodeRtpPacket({
          sequenceNumber,
          timestamp: sequenceNumber * 160,
          ssrc,
          payload: frames[sequenceNumber % frames.length],
        });
        sentMs.push(nowMs());
        sockets[from].send(packet, port, "127.0.0.1");
      }
      const dueMs = startedMs + traffic.sent * PACKET_MS;
      timer = setTimeout(send, Math.max(dueMs - nowMs(), 0));
    };
    send();
    return Object.assign(traffic, {
      /** The next frame that arrives on time, as the event that triggers. */
      async frame(port) {
        for (;;) {
          await once(sockets[port], "frame");
          const { sequence, arrivalMs } = arrivals[port].at(-1);
          if (arrivalMs - startedMs - sequence * PACKET_MS < 2)
            return { atMs: Math.floor(arrivalMs), sequenceNumber: sequence };
        }
      },
      async stop() {
        clearTimeout(timer);
        await sleep(100);
        for (const socket of Object.values(sockets)) {
          socket.close();
          await once(socket, "close");
        }
      },
    });
  }

  function measure(traffic, { port, sentMs }) {
    const delays = traffic.received[port].map(
      ({ sequence, arrivalMs }) => arrivalMs - sentMs[sequence],
    );
    const { lost, late } = received(traffic, port);
    const inSwap = (sequence) =>
      swaps.some(
        ([startMs, endMs]) =>
          sentMs[sequence] >= startMs && sentMs[sequence] <= endMs,
      );
    return {
      lost: lost.filter((sequence) => !inSwap(sequence)),
      lostInSwap: lost.filter(inSwap),
      late,
      delays,
    };
  }

  /** The formal judge, on what the sockets of the channel received. */
  function judge(traffic, record, direction, faultAtMs, recoveredAtMs) {
    const trigger = record.triggerSnapshot;
    const context = { ...scope, channelIdHash: CHANNEL };
    delete context.workerIdHash;
    const packets = traffic.streams
      .filter(({ channelIdHash }) => channelIdHash === CHANNEL)
      .flatMap(({ port, ssrc, direction }) =>
        traffic.received[port].map(({ sequence, arrivalMs, payload }) => ({
          ...context,
          direction,
          source: RTP_SOURCE_BY_DIRECTION[direction],
          ssrc,
          payloadType: 0,
          sequenceNumber: sequence,
          timestamp: sequence * 160,
          arrivalMs,
          payload: new Uint8Array(payload),
        })),
      )
      .sort((a, b) => a.arrivalMs - b.arrivalMs);
    const observed = { direction, channelIdHash: CHANNEL };
    const { ok, faultVerified, reason } = assessRtpFaultMedia({
      trigger,
      dispatchedAtMs: record.dispatchedAtMs ?? undefined,
      fault: { ...observed, atMs: faultAtMs },
      recovery: {
        ...observed,
        atMs: recoveredAtMs,
        // Each direction carries generated frames of its own.
        echoAssessment: "checked_non_echo",
      },
      capture: { ...context, packets },
      nowMs: clock.now(),
    });
    return { ok, faultVerified, reason };
  }

  const pristine = await network();
  const STRANGERS = [
    "table ip someone_else { chain c { type filter hook output priority 10; policy accept; udp dport 16010 accept; }; }",
    'table netdev someone_else { chain c { type filter hook egress device "lo" priority 10; policy accept; udp dport 16000 accept; }; }',
  ];
  for (const rules of STRANGERS) await run("nft", [rules]);
  await run("tc", ["qdisc", "add", "dev", "lo", "clsact"]);
  const before = await network();
  test.after(async () => {
    assert.equal(await network(), before);
    for (const family of ["ip", "netdev"])
      await run("nft", ["delete", "table", family, "someone_else"]);
    await run("tc", ["qdisc", "del", "dev", "lo", "clsact"]);
    assert.equal(await network(), pristine);
    writeFileSync(
      join(process.env.FAULT_RTP_EVIDENCE, "measurements.json"),
      `${JSON.stringify(measurements, null, 2)}\n`,
      { flag: "wx" },
    );
  });

  async function injectInto(kind, direction, setup = before) {
    const { inject, claimIds } = injector(newControls(), clock);
    const traffic = await startTraffic();
    const port = PORTS[CHANNEL][direction];
    await sleep(300);
    const record = inject(kind, { direction, ...(await traffic.frame(port)) });
    await sleep(100);
    const during = await run("nft", ["list", "ruleset"]);
    await record.promise;
    const removedMs = nowMs();
    assert.equal(await network(), setup, "as it was before");
    await sleep(300);
    const recoveredAtMs = clock.now();
    await traffic.stop();
    assert.equal(record.status, "succeeded");
    return {
      ...{ record, traffic, port, during, removedMs, recoveredAtMs },
      claimId: claimIds[0],
    };
  }

  for (const kind of KINDS)
    for (const direction of ["caller", "callee"])
      test(`isolated ${kind}: real packets of the ${direction} are impaired, and no others`, async () => {
        const { record, traffic, port, during, claimId, ...times } =
          await injectInto(kind, direction);
        const { affectedPackets, atMs } = record.outcome;
        const names = [...during.matchAll(/^table \w+ (\w+) \{$/gmu)];
        assert.deepEqual(names.map(([, name]) => name).sort(), [
          tableOf(claimId),
          "someone_else",
          "someone_else",
        ]);
        const measured = {};
        for (const stream of traffic.streams) {
          const { lost, lostInSwap, late, delays } = measure(traffic, stream);
          if (kind === "rtp_loss") assert.deepEqual(lostInSwap, []);
          measured[stream.port] = {
            sent: traffic.sent,
            received: delays.length,
            ...{ lost, lostInSwap, late },
            medianDelayMs: round(median(delays)),
            heldBack: delays.filter((delay) => delay >= 30).length,
            maxDelayMs: round(Math.max(...delays)),
          };
          if (stream.port !== port) {
            assert.deepEqual({ lost, late }, INTACT);
            assert.ok(median(delays) < 5);
            continue;
          }
          const held = delays.filter((delay) => delay >= 30);
          if (kind === "rtp_loss") {
            assert.equal(lost.length, affectedPackets);
            assert.ok(lost.every((sequence) => sequence % 16 === 5));
            assert.deepEqual(late, []);
          } else if (kind === "rtp_reorder") {
            assert.deepEqual(lost, [], "what was held back still arrived");
            assert.equal(late.length, affectedPackets);
            assert.ok(late.every((sequence) => sequence % 16 === 9));
          } else {
            assert.deepEqual({ lost, late }, INTACT);
            assert.ok(held.length >= affectedPackets);
            assert.ok(Math.max(...held) - Math.min(...held) > 2, "it varies");
          }
          const after = traffic.received[port].filter(
            ({ sequence }) => stream.sentMs[sequence] > times.removedMs,
          );
          assert.ok(after.length >= 10);
          const recovered = after.map(
            ({ sequence, arrivalMs }) => arrivalMs - stream.sentMs[sequence],
          );
          assert.ok(median(recovered) < 5, "back to normal");
        }
        const verdict = judge(
          ...[traffic, record, direction, atMs, times.recoveredAtMs],
        );
        measurements.push({
          ...{ kind, direction, port, affectedPackets },
          activeMs: atMs - record.dispatchedAtMs,
          removalMs: record.settledAtMs - atMs,
          verdict,
          ports: measured,
        });
        assert.equal(verdict.faultVerified, true);
        // The judge takes any variation above 1e-9 ms for jitter, so it finds
        // no recovery in a real capture. See the README.
        if (kind !== "rtp_jitter") assert.equal(verdict.ok, true);
      });

  test("isolated: without an injection nothing is lost or reordered, and the judge says so", async () => {
    const traffic = await startTraffic();
    await sleep(300);
    const event = await traffic.frame(16010);
    await sleep(1200);
    const recoveredAtMs = clock.now();
    await traffic.stop();
    for (const stream of traffic.streams) {
      const { lost, late } = measure(traffic, stream);
      assert.deepEqual({ lost, late }, INTACT);
    }
    for (const kind of ["rtp_loss", "rtp_reorder"]) {
      const triggerSnapshot = schedule(kind, event.atMs, event);
      const verdict = judge(
        ...[traffic, { triggerSnapshot }, "caller"],
        ...[event.atMs + 1000, recoveredAtMs],
      );
      assert.equal(verdict.reason, "unverified_rtp_fault");
    }
  });

  test("isolated: of jitter and reordering at once, the later one is refused", async () => {
    for (const [first, second] of [DELAYING, DELAYING.toReversed()]) {
      const { inject } = injector(newControls(), clock);
      const traffic = await startTraffic();
      const running = inject(first);
      const refused = inject(second, { direction: "callee" });
      await refused.promise;
      assert.equal(refused.status, "cancelled");
      const ruleset = await run("nft", ["list", "ruleset"]);
      assert.ok(!ruleset.includes("dport 16000 counter"));
      await running.promise;
      await traffic.stop();
      assert.equal(running.status, "succeeded");
      assert.equal(await network(), before);
    }
  });

  test("isolated: two processes that want the root qdisc at once never share it", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const { signal } = new AbortController();
      const contenders = await Promise.all(
        [CLAIM, OTHER_CLAIM].map(async (claimId) => {
          const { apply, remove } = newControls().rtp_jitter;
          const trigger = schedule("rtp_jitter", clock.now());
          const context = { claimId, signal };
          const reply = await apply(trigger, context).then(
            () => "applied",
            (error) => error,
          );
          return { reply, remove: () => remove(trigger, context) };
        }),
      );
      const refused = contenders.filter(({ reply }) => reply !== "applied");
      assert.equal(refused.length, 1);
      assert.ok(refused[0].reply instanceof FaultExecutionCancelled);
      for (const { remove } of contenders) assert.equal(await remove(), true);
      assert.equal(await network(), before);
    }
  });

  test("isolated: a root qdisc of someone else is refused, unchanged, and no obstacle to loss", async () => {
    await run("tc", [
      ..."qdisc add dev lo root handle 1: prio bands 2 priomap".split(" "),
      ...Array(16).fill("0"),
    ]);
    await run("tc", [
      ..."qdisc add dev lo parent 1:2 handle 20: netem delay 1ms".split(" "),
    ]);
    const occupied = await network();
    assert.notEqual(occupied, before);
    for (const kind of DELAYING) {
      const { inject } = injector(newControls(), clock);
      const record = inject(kind);
      await record.promise;
      assert.equal(record.status, "cancelled");
      assert.equal(await network(), occupied);
    }
    const { record, traffic, port } = await injectInto(
      ...["rtp_loss", "caller", occupied],
    );
    const { lost } = received(traffic, port);
    assert.equal(lost.length, record.outcome.affectedPackets);
    assert.equal(await network(), occupied);
    await run("tc", ["qdisc", "del", "dev", "lo", "root"]);
  });

  test("isolated: a removal at any moment of apply, and once more, leaves nothing", async () => {
    let unfinished = 0;
    for (const kind of KINDS)
      for (let delayMs = 0; delayMs < 30; delayMs++) {
        const { apply, remove } = newControls()[kind];
        const trigger = schedule(kind, clock.now());
        const { signal } = new AbortController();
        const context = { claimId: CLAIM, signal };
        const applied = apply(trigger, context).then(
          () => true,
          () => false,
        );
        await sleep(delayMs);
        assert.equal(await remove(trigger, context), true);
        assert.equal(await network(), before);
        if (!(await applied)) unfinished++;
        assert.equal(await remove(trigger, context), true);
        assert.equal(await network(), before);
      }
    assert.ok(unfinished > 10, "removals did overtake the apply");
    measurements.push({ removalsDuringApply: 90, unfinished });
  });
}
