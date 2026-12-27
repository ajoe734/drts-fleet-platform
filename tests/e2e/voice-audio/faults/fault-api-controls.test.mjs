import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import {
  createApiObserverCore,
  startApiObserverProxy,
} from "../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { hashOpaqueId } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { createRunClock } from "../scenario/call-source.mjs";
import { createApiFaultControls } from "./fault-api-controls.mjs";
import { createFaultBoundaries } from "./fault-boundaries.mjs";
import {
  cancelFault,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";
import { scheduleFaults } from "./fault-policy.mjs";
import { createOfflineFaultStore } from "./fault-reconciliation.mjs";

// Real HTTP over loopback: a caller, the listener under test around the real
// API observer, and an upstream that answers as apps/api does. The caller is
// not the Worker, and nothing here is a call.

// A case that hangs fails by name.
const test = (name, run) => nodeTest(name, { timeout: 20_000 }, run);

const hashId = createCorrelationHasher(Buffer.alloc(32, 7));
const SESSION = "voice-session-raw-1";
const TOOL_CALL = "provider-call-raw-1";
const OPERATION = "operation-1";
const GENERATION = 3;
const CALL_ID_HASH = hashId("call", "sip-call-raw-1");
const TOKEN = "Bearer very-secret-token";
const SPOKEN = "台北車站 0912345678";
const secrets = [SESSION, TOOL_CALL, "very-secret-token", "0912345678"];

const hex = (character) => character.repeat(64);
const identity = {
  callIdHash: CALL_ID_HASH,
  sessionIdHash: hashId("session", SESSION),
  generation: GENERATION,
  toolCallIdHash: hashId("tool_call", TOOL_CALL),
  operationRef: OPERATION,
};
const authority = {
  ...identity,
  connectionIdHash: hex("c"),
  turnId: "utt_r09_02",
  playbackIdHash: hex("3"),
  providerTurnIdHash: hex("d"),
  apiTurnIdHash: hex("e"),
  itemIdHash: hex("1"),
  taskRef: "task",
  receiptId: "command-1",
  confirmationId: "confirmation",
  proposalVersion: 2,
  playbackGeneration: 7,
};

function schedule(atMs, { replyPending, ...changes }) {
  const source = { ...authority, ...changes };
  const tool = { ...source, toolName: "respond_to_confirmation" };
  const [trigger] = scheduleFaults(
    {
      ...source,
      seed: "api-controls",
      startedAtMs: atMs,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 60_000,
      cleanupTimeoutMs: 5000,
      faults: ["api_timeout"],
      handoff: null,
    },
    [
      {
        ...source,
        eventId: "receipt",
        type: "receipt_committed",
        atMs,
        ...(replyPending && { replyPending }),
        toolEvents: [
          { ...source, type: "argument_delta", sequence: 1 },
          { ...tool, type: "arguments_complete", sequence: 2 },
          { ...tool, type: "tool_dispatched" },
          { ...tool, type: "tool_execution", statusCode: 201, outcome: "ok" },
          ...(replyPending
            ? []
            : [{ ...tool, type: "tool_result_sent", sequence: 3 }]),
        ],
      },
    ],
    atMs,
  );
  assert.equal(trigger.status, "triggered");
  return trigger;
}

/** What apps/api answers, after its SnakeCaseInterceptor. */
const envelope = (data, outcome = "ok") =>
  JSON.stringify({
    data: { tool: "respond_to_confirmation", outcome, data },
    meta: { note: SPOKEN },
  });
const committed = (operation = OPERATION, receipt = "succeeded") => ({
  status: 201,
  headers: { "content-type": "application/json", "x-upstream": "kept" },
  body: envelope(
    receipt ? { operation_ref: operation, receipt_status: receipt } : {},
  ),
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, port: server.address().port };
}

async function until(what, holds) {
  const deadline = performance.now() + 10_000;
  while (!holds()) {
    assert.ok(performance.now() < deadline, `timed out: ${what}`);
    await delay(2);
  }
}

/** The clock of a run, which a test can move past a deadline. */
function jumpingClock() {
  const real = createRunClock();
  const timers = new Set();
  const clock = {
    aheadMs: 0,
    now: () => real.now() + clock.aheadMs,
    at(deadlineMs, wake) {
      const timer = { deadlineMs };
      timer.fire = () => {
        if (timers.delete(timer)) wake();
      };
      timer.disarm = real.at(deadlineMs - clock.aheadMs, timer.fire);
      timers.add(timer);
      return () => {
        timers.delete(timer);
        timer.disarm();
      };
    },
    jumpTo(ms) {
      clock.aheadMs += Math.max(0, ms - clock.now());
      for (const timer of [...timers])
        if (timer.deadlineMs <= clock.now()) {
          timer.disarm();
          timer.fire();
        }
    },
    armed: () => timers.size,
  };
  return clock;
}

/** One run: the upstream, the listener, the other eight controls, a ledger. */
async function rig(t, options = {}) {
  const { answer = () => committed(), wrap = (handle) => handle } = options;
  const clock = jumpingClock();
  const received = [];
  const upstream = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    received.push({ url: req.url, body });
    const { status, headers, body: reply } = await answer(req, body);
    res.writeHead(status, headers).end(reply);
  });
  const upstreamBaseUrl = `http://127.0.0.1:${upstream.port}/api`;
  const core = createApiObserverCore({
    upstreamBaseUrl,
    requireExactShaMatch: false,
  });
  const decided = [];
  const run = { decide: () => {}, clock, core, decided, received };
  const api = createApiFaultControls({
    clock,
    handleRequest: wrap(core.handleRequest),
    hashId,
    callIdHash: (sessionIdHash) =>
      sessionIdHash === identity.sessionIdHash ? CALL_ID_HASH : undefined,
    decide: (reply) => {
      decided.push(reply);
      return run.decide(reply);
    },
    decisionTimeoutMs: 5000,
    ...options.controls,
  });
  const { server, port } = await listen(t, api.listener);

  const idle = () => assert.fail("only api_timeout runs here");
  const playback = {
    media: { transcoded_sha256: hex("7") },
    play: idle,
    started: idle,
  };
  const impairment = { apply: idle, affected: idle, remove: idle };
  const signals = [];
  let connection;
  const boundaries = createFaultBoundaries({
    clock,
    controls: {
      connection: () => connection,
      hangup: { hangup: idle, ended: idle },
      barge_in: playback,
      echo: playback,
      rtp_loss: impairment,
      rtp_jitter: impairment,
      rtp_reorder: impairment,
      provider_disconnect: { close: idle, closed: idle },
      worker_restart: { stop: idle, exited: idle, start: idle, ready: idle },
      api_timeout: {
        hold(trigger, context) {
          signals.push(context.signal);
          return api.api_timeout.hold(trigger, context);
        },
        expired: api.api_timeout.expired,
      },
    },
  });
  const store = createOfflineFaultStore(clock.now);
  let runs = 0;
  return Object.assign(run, {
    api,
    port,
    server,
    signals,
    upstreamBaseUrl,
    ledger: createFaultExecutionLedger(store),
    /** Scheduled, claimed, then executed, as COMPOSE will. */
    inject({ replyPending = true, connected = {}, ...changes } = {}) {
      const trigger = schedule(clock.now(), { replyPending, ...changes });
      connection = { ...trigger, ...connected };
      run.trigger = trigger;
      run.runId = `run-${runs++}`;
      return (run.record = executeFault(
        run.ledger,
        run.runId,
        trigger,
        boundaries,
        clock.now,
      ));
    },
    passDeadline: () => clock.jumpTo(run.trigger.recoveryDeadlineMs),
    /** One tool request, sent the way VoiceApiClient sends it. */
    request({
      session = SESSION,
      endpoint = "tool-executions",
      toolCall = TOOL_CALL,
      generation = GENERATION,
      tool = "respond_to_confirmation",
      signal,
    } = {}) {
      const reply = (async () => {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/callcenter/voice/sessions/${session}/${endpoint}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: TOKEN,
            },
            body: JSON.stringify({
              toolCall: { name: tool, args: { utterance: SPOKEN } },
              trustedContext: {
                providerCallId: toolCall,
                providerConnectionGeneration: generation,
              },
            }),
            signal,
          },
        );
        return {
          status: response.status,
          upstream: response.headers.get("x-upstream"),
          body: await response.text(),
        };
      })();
      const state = { settled: false, reply };
      const settle = () => (state.settled = true);
      reply.then(settle, settle);
      return state;
    },
  });
}

const DELIVERED = {
  status: 201,
  upstream: "kept",
  body: committed().body,
};
const isHeld = (run) => () => run.signals.length > 0;
function assertNothingLeft({ clock, signals }) {
  assert.equal(clock.armed(), 0, "no timer is left armed");
  assert.ok(signals.every(({ aborted }) => aborted));
}
function assertNoSecrets(...values) {
  const text = values.map((value) => inspect(value, { depth: 12 })).join("\n");
  for (const secret of secrets) assert.equal(text.includes(secret), false);
}

test("the committed reply is held until the caller gives up, and only that is a timeout", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const caller = new AbortController();
  const confirm = run.request({ signal: caller.signal });
  await until("the reply is held", isHeld(run));
  await delay(100);
  assert.equal(confirm.settled, false);
  assert.equal(run.record.status, "pending", "waiting alone proves nothing");

  const gaveUpAtMs = run.clock.now();
  caller.abort();
  await assert.rejects(confirm.reply, { name: "AbortError" });
  await run.record.promise;
  assert.equal(run.record.status, "succeeded");
  assert.equal(run.record.cleanup, "clean");
  const { atMs, ...outcome } = run.record.outcome;
  assert.deepEqual(outcome, { status: "succeeded", kind: "api_timeout" });
  assert.ok(atMs >= gaveUpAtMs && atMs <= run.record.settledAtMs);
  assert.deepEqual(run.decided, [identity]);
  assert.equal(run.received.length, 1, "the API saw the write once");

  // The lookup that reconciles the operation is answered at once.
  const lookup = run.request({
    toolCall: "status-1",
    tool: "get_operation_status",
  });
  assert.deepEqual(await lookup.reply, DELIVERED);
  assert.equal(run.decided.length, 1);
  assertNothingLeft(run);
});

test("the caller's own timer is what ends the wait", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const startedAtMs = run.clock.now();
  const confirm = run.request({ signal: AbortSignal.timeout(400) });
  await assert.rejects(confirm.reply, { name: "TimeoutError" });
  await run.record.promise;
  assert.equal(run.record.status, "succeeded");
  assert.ok(run.record.outcome.atMs - startedAtMs >= 399);
  assertNothingLeft(run);
});

test("a hold that comes before the reply takes it without another decision", async (t) => {
  const release = Promise.withResolvers();
  const run = await rig(t, {
    answer: async () => {
      await release.promise;
      return committed();
    },
  });
  const caller = new AbortController();
  const confirm = run.request({ signal: caller.signal });
  await until("the API has the request", () => run.received.length === 1);
  run.inject();
  await until("hold was called", isHeld(run));
  release.resolve();
  await until("the reply reached the listener", () =>
    run.core.getObservations().some(({ status_code }) => status_code === 201),
  );
  await delay(50);
  assert.equal(confirm.settled, false);
  assert.deepEqual(run.decided, []);
  caller.abort();
  await run.record.promise;
  assert.equal(run.record.status, "succeeded");
  await assert.rejects(confirm.reply);
  assertNothingLeft(run);
});

test("a caller that keeps waiting gets the original reply when the injection ends", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const confirm = run.request();
  await until("the reply is held", isHeld(run));
  run.passDeadline();
  assert.deepEqual(await confirm.reply, DELIVERED);
  await run.record.promise;
  assert.equal(run.record.status, "unknown");
  assert.equal(run.record.error.message, "api_timeout_unconfirmed");
  assert.equal(run.record.cleanup, "pending");
  assertNothingLeft(run);
});

test("a reply that comes after the injection ended is not held", async (t) => {
  const run = await rig(t);
  run.inject();
  await until("hold was called", isHeld(run));
  run.passDeadline();
  await run.record.promise;
  assert.equal(run.record.status, "unknown");
  assert.deepEqual(await run.request().reply, DELIVERED);
  assert.deepEqual(run.decided, [identity], "it is an ordinary reply again");
  assertNothingLeft(run);
});

test("a connection that this side closes is not a caller giving up", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const confirm = run.request();
  await until("the reply is held", isHeld(run));
  run.server.closeAllConnections();
  await assert.rejects(confirm.reply);
  await delay(50);
  assert.equal(run.record.status, "pending");
  run.passDeadline();
  await run.record.promise;
  assert.equal(run.record.status, "unknown");
  assertNothingLeft(run);
});

test("a caller that resets the connection has given up as well", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const socket = connect(run.port, "127.0.0.1");
  socket.on("error", () => {});
  const body = JSON.stringify({
    toolCall: { name: "respond_to_confirmation", args: {} },
    trustedContext: {
      providerCallId: TOOL_CALL,
      providerConnectionGeneration: GENERATION,
    },
  });
  socket.write(
    `POST /callcenter/voice/sessions/${SESSION}/tool-executions HTTP/1.1\r\nhost: a\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
  );
  await until("the reply is held", isHeld(run));
  socket.resetAndDestroy();
  await run.record.promise;
  assert.equal(run.record.status, "succeeded");
  assertNothingLeft(run);
});

// Each differs from the trigger in one field only. `asked` is whether another
// hold could still take it, so that there is something to decide.
const OTHERS = {
  "another tool call": {
    request: { toolCall: "provider-call-raw-2" },
    asked: true,
  },
  "another session": {
    request: { session: "voice-session-raw-2" },
    controls: { callIdHash: () => CALL_ID_HASH },
    asked: true,
  },
  "another call": {
    controls: { callIdHash: () => hashId("call", "other") },
    asked: true,
  },
  "an unknown call": { controls: { callIdHash: () => undefined } },
  "another generation": {
    request: { generation: GENERATION - 1 },
    asked: true,
  },
  "another operation": { answer: () => committed("operation-2"), asked: true },
  "a confirmation without an operation": {
    answer: () => committed(undefined, null),
  },
  "an endpoint that runs no tool": { request: { endpoint: "handoffs" } },
  "a tool that is not the confirmation": {
    request: { tool: "get_operation_status" },
  },
  "a refused confirmation": {
    answer: () => ({ ...committed(), status: 409 }),
    status: 409,
  },
  "an ID hashed the observer's way": {
    trigger: { toolCallIdHash: hashOpaqueId(TOOL_CALL) },
    asked: true,
  },
};
for (const [name, other] of Object.entries(OTHERS))
  test(`the reply of ${name} is not held`, async (t) => {
    const { answer, controls } = other;
    const run = await rig(t, { ...(answer && { answer }), controls });
    const record = run.inject(other.trigger);
    await until("hold was called", isHeld(run));
    const { reply } = run.request(other.request);
    assert.deepEqual(await reply, {
      ...DELIVERED,
      status: other.status ?? 201,
      body: answer ? answer().body : DELIVERED.body,
    });
    assert.equal(record.status, "pending", "delivered during the injection");
    assert.equal(run.decided.length, other.asked ? 1 : 0);
    run.passDeadline();
    await record.promise;
    assert.equal(record.status, "unknown");
    assertNothingLeft(run);
  });

test("a trigger of an older connection holds nothing", async (t) => {
  const run = await rig(t);
  run.decide = () =>
    run.inject({ connected: { generation: GENERATION + 1 } }).promise;
  assert.deepEqual(await run.request().reply, DELIVERED);
  assert.equal(run.record.status, "cancelled");
  assert.equal(run.record.reason, "connection_mismatch");
  assert.deepEqual(run.signals, [], "hold was never called");
  assertNothingLeft(run);
});

test("a hold for another tool call does not take the reply that is waiting", async (t) => {
  const run = await rig(t);
  const decision = Promise.withResolvers();
  run.decide = () => decision.promise;
  const confirm = run.request();
  await until("the reply waits", () => run.decided.length === 1);
  const record = run.inject({
    toolCallIdHash: hashId("tool_call", "provider-call-raw-2"),
  });
  await until("hold was called", isHeld(run));
  await delay(50);
  assert.equal(record.status, "pending");
  assert.equal(confirm.settled, false, "its own decision is still open");
  decision.resolve();
  assert.deepEqual(await confirm.reply, DELIVERED);
  run.passDeadline();
  await record.promise;
  assert.equal(record.status, "unknown");
  assertNothingLeft(run);
});

test("one tool call has one reply held, and a repeated one passes", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const caller = new AbortController();
  const first = run.request({ signal: caller.signal });
  await until("the reply is held", isHeld(run));
  assert.deepEqual(await run.request().reply, DELIVERED);
  assert.equal(first.settled, false);
  assert.equal(run.decided.length, 1);
  caller.abort();
  await run.record.promise;
  assert.equal(run.record.status, "succeeded");
  await assert.rejects(first.reply);
  assertNothingLeft(run);
});

test("a second claim cannot take a reply that is already held", async (t) => {
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const caller = new AbortController();
  const confirm = run.request({ signal: caller.signal });
  await until("the reply is held", isHeld(run));
  const first = run.record;
  const second = run.inject();
  await second.promise;
  assert.equal(second.status, "cancelled");
  assert.equal(second.reason, "not_executed");
  assert.equal(confirm.settled, false, "still held for the first claim");
  caller.abort();
  await first.promise;
  assert.equal(first.status, "succeeded");
  await assert.rejects(confirm.reply);
  assertNothingLeft(run);
});

test("a reply that was sent cannot be held, and nothing was injected", async (t) => {
  const run = await rig(t);
  assert.deepEqual(await run.request().reply, DELIVERED);
  assert.equal(run.decided.length, 1);
  // The event still says pending: the listener knows better.
  const late = run.inject();
  await late.promise;
  assert.equal(late.status, "cancelled");
  assert.equal(late.cleanup, "clean");
  assert.equal(late.reason, "not_executed");
  const sent = run.inject({ replyPending: false });
  await sent.promise;
  assert.equal(sent.status, "cancelled");
  assert.equal(sent.reason, "reply_already_sent");
  assertNothingLeft(run);
});

test("the reply waits for the decision, but never longer than its bound", async (t) => {
  const run = await rig(t, { controls: { decisionTimeoutMs: 40_000 } });
  let askedAtMs;
  run.decide = () => {
    askedAtMs = run.clock.now();
    return new Promise(() => {});
  };
  const confirm = run.request();
  await until("the reply waits", () => run.decided.length === 1);
  run.clock.jumpTo(askedAtMs + 20_000);
  await delay(50);
  assert.equal(confirm.settled, false);
  run.clock.jumpTo(askedAtMs + 40_010);
  assert.deepEqual(await confirm.reply, DELIVERED);
  const late = run.inject();
  await late.promise;
  assert.equal(late.status, "cancelled");
  assertNothingLeft(run);
});

test("a decision against the fault releases the reply at once", async (t) => {
  const fail = () => {
    throw new Error(`decision failed ${TOKEN}`);
  };
  for (const decide of [
    () => undefined,
    () => delay(20),
    fail,
    async () => fail(),
  ]) {
    const run = await rig(t, { controls: { decisionTimeoutMs: 60_000 } });
    run.decide = decide;
    assert.deepEqual(await run.request().reply, DELIVERED);
    assertNothingLeft(run);
  }
});

test("a fault cancelled before its dispatch lets the waiting reply go", async (t) => {
  const run = await rig(t);
  run.decide = () => {
    run.inject();
    cancelFault(run.ledger, run.runId, run.trigger, run.clock.now(), "stopped");
    return run.record.promise;
  };
  assert.deepEqual(await run.request().reply, DELIVERED);
  assert.equal(run.record.status, "cancelled");
  assert.equal(run.record.cleanup, "clean");
  assert.deepEqual(run.signals, [], "hold was never called");
  assertNothingLeft(run);
});

test("a caller that gave up before the hold is not a clean cancellation", async (t) => {
  const run = await rig(t);
  run.decide = () => new Promise(() => {});
  const caller = new AbortController();
  const confirm = run.request({ signal: caller.signal });
  await until("the reply waits", () => run.decided.length === 1);
  caller.abort();
  await assert.rejects(confirm.reply);
  await until("the listener stopped waiting", () => run.clock.armed() === 0);
  const late = run.inject();
  await late.promise;
  assert.equal(late.status, "unknown", "the wait may have cost the reply");
  assertNothingLeft(run);
});

test("a caller that gave up while the API still worked is never reported", async (t) => {
  const release = Promise.withResolvers();
  const run = await rig(t, {
    answer: async () => {
      await release.promise;
      return committed();
    },
  });
  const caller = new AbortController();
  const confirm = run.request({ signal: caller.signal });
  await until("the API has the request", () => run.received.length === 1);
  caller.abort();
  await assert.rejects(confirm.reply);
  await delay(50);
  release.resolve();
  await until("the observer has the reply", () =>
    run.core.getObservations().some(({ status_code }) => status_code === 201),
  );
  await delay(50);
  assert.deepEqual(run.decided, [], "there is nobody left to hold it for");
  const record = run.inject();
  await record.promise;
  assert.equal(record.status, "unknown");
  assertNothingLeft(run);
});

test("every other exchange has the bytes of the plain observer proxy", async (t) => {
  const session = `/callcenter/voice/sessions/${SESSION}`;
  const json = { "content-type": "application/json" };
  const replies = {
    "/health": { status: 200, headers: json, body: '{"ok":true}' },
    [session]: { status: 200, headers: json, body: `{ "data": "${SPOKEN}" }` },
    [`${session}/capabilities`]: {
      status: 403,
      headers: { ...json, "x-request-id": "r-1", "cache-control": "no-store" },
      body: '{"error":{"code":"VOICE_DENIED"}}',
    },
    [`${session}/handoffs/h/pbx-media-ack`]: {
      status: 204,
      headers: {},
      body: undefined,
    },
    "/binary": {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from([0, 255, 13, 10, 128, 7]),
    },
    [`${session}/tool-executions`]: committed(),
    "/moved": { status: 302, headers: { location: "/x" }, body: "" },
  };
  const run = await rig(t, {
    answer: ({ url }) => {
      const { headers, ...reply } = replies[url.replace(/^\/api/u, "")] ?? {
        status: 404,
        body: "none",
      };
      // Both are passed on. Fixed, so that whole replies can be compared.
      const fixed = { date: "Thu, 24 Dec 2026 00:00:00 GMT" };
      return {
        ...reply,
        headers: { ...headers, ...fixed, connection: "close" },
      };
    },
  });
  const plain = await startApiObserverProxy({
    upstreamBaseUrl: run.upstreamBaseUrl,
    requireExactShaMatch: false,
  });
  t.after(() => plain.close());
  const exchange = async (port, method, path, body = "") => {
    const socket = connect(port, "127.0.0.1");
    socket.write(
      `${method} ${path} HTTP/1.1\r\nhost: a\r\nconnection: close\r\nauthorization: ${TOKEN}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    const chunks = [];
    for await (const chunk of socket) chunks.push(chunk);
    return Buffer.concat(chunks).toString("latin1");
  };
  // An armed hold must not touch anything but its own reply either.
  const record = run.inject({
    toolCallIdHash: hashId("tool_call", "provider-call-raw-9"),
  });
  await until("hold was called", isHeld(run));
  const cases = [
    ...Object.keys(replies).flatMap((path) => [
      ["GET", path],
      ["POST", path, "{}"],
    ]),
    ["POST", `${session}/tool-executions`, "not json"],
    ["POST", `${session}/tool-executions`, "null"],
    ["GET", "/absent"],
    ["HEAD", "/health"],
  ];
  for (const [method, path, body] of cases) {
    const expected = await exchange(plain.port, method, path, body);
    assert.match(expected, /^HTTP\/1\.1 \d{3} /u);
    assert.equal(await exchange(run.port, method, path, body), expected, path);
  }
  const handoffs = run.core
    .getObservations()
    .filter(({ kind }) => kind === "handoff");
  assert.equal(handoffs.length, 1);
  const { elapsed_ms, ...handoff } = handoffs[0];
  assert.equal(typeof elapsed_ms, "number");
  assert.deepEqual(handoff, {
    kind: "handoff",
    session_sha256: hashOpaqueId(SESSION),
    status_code: 204,
  });
  assert.deepEqual(run.decided, []);
  assert.equal(record.status, "pending");

  const caller = new AbortController();
  const own = run.request({
    toolCall: "provider-call-raw-9",
    signal: caller.signal,
  });
  await until("its own reply is ready", () =>
    run.received.at(-1).body.includes("provider-call-raw-9"),
  );
  await delay(100);
  assert.equal(own.settled, false);
  caller.abort();
  await record.promise;
  assert.equal(record.status, "succeeded");
  await assert.rejects(own.reply);
  assertNothingLeft(run);
});

test("an observer that fails costs its own exchange only", async (t) => {
  let fail = true;
  const run = await rig(t, {
    wrap: (handleRequest) => async (request) => {
      if (fail) throw new Error(`observer failed ${TOKEN}`);
      return handleRequest(request);
    },
  });
  await assert.rejects(run.request().reply);
  fail = false;
  assert.deepEqual(await run.request().reply, DELIVERED);
});

test("tokens, raw identifiers and request text stay out of every result", async (t) => {
  const printed = [];
  for (const stream of [process.stdout, process.stderr]) {
    const { write } = stream;
    t.mock.method(stream, "write", (chunk, ...rest) => {
      printed.push(String(chunk));
      return write.call(stream, chunk, ...rest);
    });
  }
  const run = await rig(t);
  run.decide = () => run.inject().promise;
  const caller = new AbortController();
  const confirm = run.request({ signal: caller.signal });
  await until("the reply is held", isHeld(run));
  caller.abort();
  await assert.rejects(confirm.reply);
  await run.record.promise;
  assert.equal(run.record.status, "succeeded");
  const late = run.inject();
  await late.promise;
  assert.equal(late.status, "unknown", "that reply is gone");
  assertNoSecrets(run.record, late, late.error, run.decided, printed);

  // The controls themselves, without a boundary to clean up after them.
  const ending = new AbortController();
  const context = { claimId: "claim", signal: ending.signal };
  const observed = run.api.api_timeout.expired(run.trigger, context);
  assert.throws(
    () => run.api.api_timeout.hold(run.trigger, context),
    (error) => {
      assertNoSecrets(error);
      return true;
    },
  );
  ending.abort();
  await assert.rejects(observed, (error) => {
    assertNoSecrets(error);
    return true;
  });
  assert.throws(() => run.api.api_timeout.hold(run.trigger, context), {
    name: "FaultExecutionCancelled",
  });
  await assert.rejects(
    run.api.api_timeout.expired(run.trigger, context),
    /injection_ended/u,
  );
});

test("a missing option is refused by name", () => {
  const options = {
    clock: createRunClock(),
    handleRequest: () => {},
    hashId,
    callIdHash: () => {},
    decide: () => {},
    decisionTimeoutMs: 100,
  };
  assert.deepEqual(Object.keys(createApiFaultControls(options)), [
    "listener",
    "api_timeout",
  ]);
  const refused = (changes, name) =>
    assert.throws(() => createApiFaultControls({ ...options, ...changes }), {
      name: "TypeError",
      message: `invalid_api_control_option:${name}`,
    });
  refused({ clock: { now: () => 0 } }, "clock.at");
  refused({ clock: { at: () => {} } }, "clock.now");
  for (const name of ["handleRequest", "hashId", "callIdHash", "decide"])
    refused({ [name]: undefined }, name);
  for (const value of [undefined, 0, -1, 1.5, Infinity, "100"])
    refused({ decisionTimeoutMs: value }, "decisionTimeoutMs");
  assert.throws(() => createApiFaultControls(), TypeError);
});
