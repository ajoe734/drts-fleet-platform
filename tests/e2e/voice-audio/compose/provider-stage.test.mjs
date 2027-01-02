import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { test } from "node:test";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import {
  createProviderStageFactory,
  listenBooking,
  listenProvider,
  sessionContent,
  sessionProfile,
} from "./provider-stage.mjs";
import { isolatedSystem } from "./isolated-wiring.mjs";

test("provider factory requires all three acquired dependencies and zero spend", async () => {
  const resources = new Map(
    ["api_db", "asterisk", "worker"].map((k) => [k, {}]),
  );
  let opened = 0,
    closed = 0;
  const factory = createProviderStageFactory({
    open: async (input) => {
      opened++;
      assert.equal(input.approvedScope, undefined);
      return {
        close() {
          closed++;
        },
      };
    },
    observeResources: () => ({}),
  });
  const scope = { provider: "deterministic", costCeilingUsdMicros: 0 };
  for (const bad of [
    { provider: "openai_realtime" },
    { costCeilingUsdMicros: 1 },
    { costCeilingUsdMicros: undefined },
  ]) {
    await assert.rejects(
      factory({ approvedScope: { ...scope, ...bad } }).acquireResource({
        resources,
      }),
      { code: "provider_not_authorized" },
    );
  }
  const stage = factory({ approvedScope: scope });
  for (const name of resources.keys()) {
    const incomplete = new Map(resources);
    incomplete.delete(name);
    await assert.rejects(stage.acquireResource({ resources: incomplete }), {
      code: "missing_dependency",
    });
  }
  assert.equal(opened, 0);
  await stage.releaseResource(await stage.acquireResource({ resources }));
  assert.deepEqual([opened, closed], [1, 1]);
});

test("the loaded instructions retain every baseline line and lose only the verified production time context", () => {
  const {
    buildMainDialogueSystemInstructions,
    formatTaipeiCurrentTimeContext,
  } = isolatedSystem.loadProduct().loadCallModules();
  const tools = [{ name: "resolve_location" }];
  const read = (instructions) =>
    sessionContent(
      { type: "realtime", tools, instructions },
      formatTaipeiCurrentTimeContext,
    );
  const first = buildMainDialogueSystemInstructions(
    () => new Date("2026-12-31T15:59:59Z"),
  );
  const second = buildMainDialogueSystemInstructions(
    () => new Date("2026-12-31T16:00:00Z"),
  );
  assert.notEqual(first, second);
  const actual = read(first);
  assert.ok(actual.instructions.length > 0);
  assert.equal(actual.tools, tools);
  assert.deepEqual(actual, read(second));
  assert.notDeepEqual(actual, read("changed\n" + first));
  assert.equal(read(first + " drift"), undefined);
  assert.equal(read(first.slice(0, first.lastIndexOf("\n"))), undefined);
  assert.equal(
    sessionContent(
      { type: "realtime", instructions: first, tools: [] },
      formatTaipeiCurrentTimeContext,
    ),
    undefined,
  );
});

test("an open deterministic socket and acknowledged GA session must agree with the Worker resolver", () => {
  const profile = isolatedSystem
    .loadProduct()
    .loadCallModules()
    .resolveWorkerProfile({
      NODE_ENV: "test",
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_REALTIME_API_KEY: "synthetic",
    });
  const side = { format: { type: "audio/pcmu" } };
  const state = {
    profile,
    model: "gpt-realtime",
    peer: { stats: () => ({ open: 1 }) },
    socket: { remoteAddress: "127.0.0.1" },
    session: { type: "realtime", audio: { input: side, output: side } },
  };
  assert.deepEqual(sessionProfile(state), {
    provider: "deterministic",
    model: "gpt-realtime",
    region: "offline",
    protocol: "ga",
  });
  for (const drift of [
    { model: undefined },
    { model: "wrong" },
    { session: undefined },
    { socket: { remoteAddress: "::1" } },
    { socket: { ...state.socket, destroyed: true } },
    { peer: { stats: () => ({ open: 0 }) } },
    { profile: { ...profile, hostedTransportConfigured: true } },
    { session: { type: "realtime", audio: { input: side } } },
    { profile: { ...profile, matchesProtocol: () => false } },
  ])
    assert.equal(sessionProfile({ ...state, ...drift }), undefined);
});

// The peer, native projection and clock formatter are real. Only the
// Worker's end of the local socket is driven by this test.
async function withSession(kind, exercise, hasDisclosure = () => true) {
  const modules = isolatedSystem.loadProduct().loadCallModules();
  const formatTime = modules.formatTaipeiCurrentTimeContext;
  const instructions = (time) =>
    modules.buildMainDialogueSystemInstructions(() => new Date(time));
  const session = {
    type: "realtime",
    instructions: instructions("2026-12-31T15:59:59Z"),
    tools: [{ name: "resolve_location", parameters: { type: "object" } }],
    audio: {
      input: {
        format: { type: "audio/pcmu" },
        turn_detection: { type: "server_vad", create_response: true },
      },
      output: { format: { type: "audio/pcmu" } },
    },
  };
  const baseline = structuredClone(sessionContent(session, formatTime));
  const profile = modules.resolveWorkerProfile({
    NODE_ENV: "test",
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_PROVIDER: "openai_realtime",
    VOICE_NATIVE_REALTIME_API_KEY: "synthetic",
  });
  const now = () => Math.floor(performance.now());
  const makeTools = () =>
    modules.createNativeToolEvidenceConnection("openai", now);
  const settings = { key: "isolated", profile, listenPort: 0 };
  let checks = 0;
  const peer =
    kind === "provider"
      ? await listenProvider({ ...settings, formatTime, tools: makeTools() })
      : await listenBooking({
          ...settings,
          hasDisclosure,
          clips: [],
          script: {},
          now,
          makeTools,
          checkSession(update) {
            checks++;
            assert.deepEqual(sessionContent(update, formatTime), baseline);
          },
        });
  const sockets = [];
  let exchange;
  async function connect() {
    const socket = createConnection({
      host: "127.0.0.1",
      port: peer.port,
    });
    sockets.push(socket);
    let expired = false;
    socket.setTimeout(5000, () => {
      expired = true;
      socket.destroy();
    });
    const it = createInterface({ input: socket })[Symbol.asyncIterator]();
    const read = async () => {
      const line = await it.next();
      assert.equal(expired, false, "peer timed out");
      return line.value;
    };
    const send = (value) => socket.write(JSON.stringify(value) + "\n");
    send({ key: settings.key, model: "gpt-realtime" });
    assert.equal(await read(), "open");
    assert.equal(JSON.parse(await read()).type, "session.created");
    exchange = async (value) => {
      send(value);
      return read();
    };
    return async (update) => {
      send({ type: "session.update", session: update });
      const ack = await read();
      return ack && JSON.parse(ack).type;
    };
  }
  try {
    await exercise({
      peer,
      session,
      baseline,
      connect,
      update: await connect(),
      exchange,
      first: sockets[0],
      async closeFirst() {
        sockets[0].end();
        for (let i = 0; i < 200 && peer.open(); i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(peer.open(), 0);
      },
      checks: () => checks,
      nextTime: instructions("2026-12-31T16:00:00Z"),
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await peer.close();
    if (peer.open) assert.equal(peer.open(), 0);
    else assert.equal(peer.state.peer.stats().open, 0);
  }
}

for (const kind of ["provider", "booking"]) {
  for (const [field, change] of [
    ["instructions", (s) => (s.instructions = "DRIFT\n" + s.instructions)],
    ["tool parameters", (s) => (s.tools[0].parameters.type = "array")],
    ["input format", (s) => (s.audio.input.format.type = "audio/pcm")],
    ["output format", (s) => (s.audio.output.format.type = "audio/pcma")],
  ])
    test(`${kind} stops on acknowledged-session drift in ${field}`, async () => {
      await withSession(kind, async ({ peer, session, baseline, update }) => {
        assert.equal(await update(session), "session.updated");
        change(session);
        const reply = await update(session);
        if (kind === "provider") {
          assert.deepEqual(peer.state.content, baseline);
          assert.throws(() => peer.activate(), /unconfirmed_session/);
        } else assert.equal(peer.state.ready, false);
        assert.equal(peer.state.failed, true);
        assert.equal(reply, undefined);
      });
    });

  test(`${kind} permits a verified clock rollover and input-only VAD hold and release`, async () => {
    await withSession(
      kind,
      async ({ peer, session, baseline, nextTime, update, checks }) => {
        assert.equal(await update(session), "session.updated");
        assert.equal(
          await update({ ...session, instructions: nextTime }),
          "session.updated",
        );
        for (const create_response of [false, true]) {
          const input = structuredClone(session.audio.input);
          input.turn_detection.create_response = create_response;
          assert.equal(
            await update({ type: "realtime", audio: { input } }),
            "session.updated",
          );
        }
        if (kind === "provider") {
          assert.deepEqual(peer.state.content, baseline);
          peer.activate();
        } else {
          assert.equal(checks(), 4);
          assert.equal(peer.state.ready, true);
        }
        assert.ok(!peer.state.failed);
      },
    );
  });
}

test("the Worker closing during a stream of replies is an ordinary close, not a peer failure", async () => {
  for (let round = 0; round < 6; round++)
    await withSession("booking", async ({ peer, session, update, first }) => {
      assert.equal(await update(session), "session.updated");
      assert.equal(peer.state.ready, true);
      for (let n = 0; n < 30; n++)
        first.write(JSON.stringify({ type: "session.update", session }) + "\n");
      await new Promise((resolve) => setTimeout(resolve, round));
      first.end();
      for (let i = 0; i < 200 && peer.open(); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      // The lost connection still stops the dialogue, as any close does.
      assert.equal(peer.state.ready, false);
      assert.ok(!peer.state.failed);
    });
});

test("any other connection error after the Worker hung up is still a peer failure", async () => {
  for (const [code, failed] of [
    ["EPIPE", undefined],
    ["ECONNRESET", true],
    ["ETIMEDOUT", true],
  ]) {
    const accepted = [];
    const note = ({ socket }) => accepted.push(socket);
    subscribe("net.server.socket", note);
    try {
      await withSession("booking", async ({ peer, session, update, first }) => {
        assert.equal(await update(session), "session.updated");
        const socket = accepted.find((s) => s.remotePort === first.localPort);
        first.end();
        await once(socket, "end");
        socket.destroy(Object.assign(new Error("synthetic"), { code }));
        await new Promise((resolve) => socket.once("close", resolve));
        assert.equal(peer.state.failed, failed, code);
        assert.equal(peer.state.ready, false);
      });
    } finally {
      unsubscribe("net.server.socket", note);
    }
  }
});

test("a new booking dialogue connection must also match the original baseline", async () => {
  await withSession("booking", async ({ peer, session, connect, update }) => {
    assert.equal(await update(session), "session.updated");
    const second = await connect();
    assert.equal(
      await second({
        ...session,
        instructions: "DRIFT\n" + session.instructions,
      }),
      undefined,
    );
    assert.equal(peer.state.failed, true);
  });
});

test("an activated provider rejects a tool change disguised as a VAD hold", async () => {
  await withSession("provider", async ({ peer, session, baseline, update }) => {
    assert.equal(await update(session), "session.updated");
    peer.state.content.tools[0].parameters.type = "array";
    peer.activate();
    const { input } = session.audio;
    input.turn_detection.create_response = false;
    assert.equal(
      await update({ type: "realtime", audio: { input }, tools: [] }),
      undefined,
    );
    assert.equal(peer.state.failed, true);
    assert.deepEqual(peer.state.content, baseline);
  });
});

test("booking rejects drift on the first dialogue acknowledgement", async () => {
  await withSession("booking", async ({ session, peer, update }) => {
    session.instructions += " drift";
    assert.equal(await update(session), undefined);
    assert.equal(peer.state.failed, true);
    assert.equal(peer.state.ready, false);
  });
});

test("input-only answer transcription cannot replace the booking dialogue", async () => {
  await withSession(
    "booking",
    async ({ peer, session, connect, update, checks }) => {
      assert.equal(await update(session), "session.updated");
      const second = await connect();
      assert.equal(
        await second({
          type: "realtime",
          audio: {
            input: {
              format: session.audio.input.format,
              turn_detection: null,
              transcription: { model: "synthetic" },
            },
          },
        }),
        "session.updated",
      );
      assert.equal(checks(), 1);
      assert.equal(peer.state.ready, true);
      assert.equal(await second(session), undefined);
      assert.equal(peer.state.failed, true);
    },
  );
});

test("disclosure isolates the consent dialogue and requires a fresh booking connection", async () => {
  let confirmed = false;
  await withSession(
    "booking",
    async ({ peer, session, connect, update, closeFirst }) => {
      assert.equal(await update(session), "session.updated");
      assert.equal(peer.state.ready, false);
      assert.ok(!peer.state.opened);
      await closeFirst();
      assert.equal(peer.state.ready, false);
      assert.deepEqual(peer.state.notes, []);
      assert.deepEqual(peer.state.tools.events, []);
      confirmed = true;
      const later = await connect();
      assert.equal(peer.state.ready, false);
      assert.equal(await later(session), "session.updated");
      assert.equal(peer.state.ready, true);
      assert.ok(!peer.state.failed);
    },
    () => confirmed,
  );
});
test("disclosure does not retroactively promote a socket opened before confirmation", async () => {
  let confirmed = false;
  await withSession(
    "booking",
    async ({ peer, session, connect, update }) => {
      confirmed = true;
      assert.equal(await update(session), "session.updated");
      assert.equal(peer.state.ready, false);
      const later = await connect();
      assert.equal(await later(session), "session.updated");
      assert.equal(peer.state.ready, true);
    },
    () => confirmed,
  );
});
test("disclosure permits the first real dialogue after DTMF without a consent socket and clears readiness on close", async () => {
  await withSession(
    "booking",
    async ({ peer, session, update, closeFirst }) => {
      assert.equal(await update(session), "session.updated");
      assert.equal(peer.state.ready, true);
      await closeFirst();
      assert.equal(peer.state.ready, false);
    },
    () => true,
  );
});
test("disclosure keeps the booking peer closed to a non-boolean success receipt", async () => {
  await withSession(
    "booking",
    async ({ peer, session, update }) => {
      assert.equal(await update(session), "session.updated");
      assert.equal(peer.state.ready, false);
    },
    () => ({ ok: true }),
  );
});
test("disclosure rejects an early request for a business response", async () => {
  await withSession(
    "booking",
    async ({ peer, session, update, exchange }) => {
      assert.equal(await update(session), "session.updated");
      const message = await exchange({ type: "response.create", response: {} });
      assert.equal(message, undefined);
      assert.equal(peer.state.failed, true);
      assert.equal(peer.state.ready, false);
    },
    () => false,
  );
});
test("disclosure cannot fall back to consent after opening the booking dialogue", async () => {
  let confirmed = true;
  await withSession(
    "booking",
    async ({ peer, session, update }) => {
      assert.equal(await update(session), "session.updated");
      confirmed = false;
      assert.equal(await update(session), undefined);
      assert.equal(peer.state.ready, false);
      assert.equal(peer.state.failed, true);
    },
    () => confirmed,
  );
});
