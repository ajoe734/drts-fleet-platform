import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import net, { createConnection, createServer } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import {
  isolatedSessionTransport,
  isolatedTransport,
} from "./provider-stage.mjs";
import { createServer as httpServer } from "node:http";
import {
  callerFilter,
  numberedDialplan,
  identifyBridge,
  validateBatchLegs,
  batchRoutes,
  listenBatchSwitch,
} from "./concurrent-calls.mjs";
import { checkBridge, observeBookingApi } from "./drive-call.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
const hash = (x) => createHash("sha256").update(x).digest("hex");
const host = "127.0.0.1";
const lines = Array.from(
  { length: 3 },
  (_, i) => "700" + String(i + 1).repeat(37),
);
const admission = "/api/callcenter/voice/pbx/admissions";
const sessions = "/api/callcenter/voice/sessions/";
const verify = "/api/callcenter/voice/pbx/call-authority/verify";
const capabilities = "/api/callcenter/voice/capabilities";
function example(n = 3) {
  const channels = [],
    joins = [],
    tones = [];
  const calls = lines.slice(0, n).map((dnis, slot) => {
    const providerAccountId = "spike-endpoint";
    const callBinding = randomUUID() + "@compose";
    const fixture = {
      dnis,
      providerAccountId,
      brandId: "brand-" + slot,
      ...Object.fromEntries(
        ["lineBindingId", "scopeId", "driverId", "vehicleId", "runId"].map(
          (k) => [k, randomUUID()],
        ),
      ),
    };
    const caller = {
      id: "leg-" + slot,
      name: "PJSIP/spike-endpoint-" + slot,
      protocol_id: callBinding,
    };
    const media = { id: "media-" + slot, name: "WebSocket/" + slot };
    const bridge = { id: "bridge-" + slot };
    for (const channel of [caller, media]) {
      channels.push({
        channel,
        type: "StasisStart",
        asterisk_id: ENTITY_ID,
        args: channel === caller ? [dnis] : [],
      });
      joins.push({
        channel,
        type: "ChannelEnteredBridge",
        asterisk_id: ENTITY_ID,
        bridge,
      });
    }
    tones.push({ type: "ChannelDtmfReceived", channel: caller, digit: "1" });
    return {
      input: { fixture, callBinding },
      body: { providerAccountId, dnis, providerCallId: caller.id },
      response: {
        session_id: randomUUID(),
        brand_id: fixture.brandId,
        line_binding_id: fixture.lineBindingId,
        carrier_leg_id: randomUUID(),
        call_authority_token: randomUUID(),
      },
      links: { caller: caller.id, media: media.id, bridge: bridge.id },
    };
  });
  const events = [
    ...channels.filter((_, i) => i % 2 === 0),
    ...channels.filter((_, i) => i % 2 === 1).reverse(),
    ...joins.reverse(),
    ...tones,
  ];
  return { calls, events };
}
const route = (slot, dnis) =>
  "exten => media-spike" +
  (slot ? "-" + slot : "") +
  ",1,Stasis(media-spike," +
  dnis +
  ",+886900000123)\n same => n,Hangup()\n";
const original = "[sip-ua-spike]\n" + route(0, lines[0]);
for (const n of [2, 3]) {
  test("pre-seeded dialplan and packet filters for " + n, () => {
    const actual = numberedDialplan(original, lines.slice(0, n));
    assert.equal(
      actual,
      original +
        lines
          .slice(1, n)
          .map((d, i) => route(i + 1, d))
          .join(""),
    );
    for (let i = 0; i < n; i++) {
      const filter = callerFilter(i);
      assert.ok(filter.includes("port " + (15061 + i)));
      assert.ok(filter.includes("port " + [16000, 16002, 16006][i]));
      assert.ok(
        !filter.includes("port 16004") && !filter.includes("port 15060"),
      );
    }
  });
  test("interleaved ARI starts use the actual bridge for " + n, () => {
    const { calls, events } = example(n);
    for (const { input, links } of calls)
      assert.deepEqual(
        identifyBridge(events, input.callBinding, checkBridge),
        links,
      );
    validateBatchLegs(events, calls, checkBridge);
    assert.equal(
      identifyBridge([], calls[0].input.callBinding, checkBridge),
      undefined,
    );
  });
  test(
    "route each API and provider response to its admitted line for " + n,
    () => {
      const { calls, events } = example(n),
        r = batchRoutes(calls, events);
      for (const i of calls.keys()) r.register(i, 18251 + i);
      for (const x of [...calls].reverse()) {
        const slot = r.select("POST", admission, x.body);
        assert.equal(slot.input, x.input);
        r.observe(slot, admission, 201, x.response);
        slot.sessionHash = hash(x.response.session_id);
        slot.links = x.links;
      }
      for (const [i, x] of calls.entries()) {
        const sid = x.response.session_id;
        assert.equal(r.select("GET", sessions + sid, null).slot, i);
        assert.equal(
          r.select("POST", capabilities, {
            voiceSessionId: sid,
            resourceScopeId: x.input.fixture.scopeId,
          }).slot,
          i,
        );
        assert.equal(
          r.select("POST", verify, {
            token: x.response.call_authority_token,
            operation: "admit",
          }).slot,
          i,
        );
        assert.equal(r.provider(sid), 18251 + i);
      }
      r.verify();
      assert.throws(
        () =>
          r.select(
            "POST",
            sessions + calls[0].response.session_id + "/recording-events",
            { voiceSessionId: calls[1].response.session_id },
          ),
        /crossed_session/,
      );
      assert.throws(
        () =>
          r.select("POST", capabilities, {
            voiceSessionId: calls[0].response.session_id,
            resourceScopeId: calls[1].input.fixture.scopeId,
          }),
        /crossed_scope/,
      );
      assert.throws(
        () => r.select("POST", verify, { token: "unrelated" }),
        /unbound_call_authority/,
      );
      assert.throws(
        () => r.select("POST", admission, calls[0].body),
        /reused_admission/,
      );
      assert.throws(
        () => r.select("GET", "/unknown", null),
        /unbound_api_endpoint/,
      );
      assert.throws(
        () =>
          r.observe(r.slots[0], sessions, 200, {
            session: { voiceSessionId: calls[1].response.session_id },
          }),
        /crossed_response/,
      );
    },
  );
}
test("reject mismatched, repeated or externally dialable lines", () => {
  for (const ns of [
    [],
    lines.slice(1),
    [lines[0], lines[0]],
    [lines[0], "110"],
    [...lines, "bad"],
  ]) {
    assert.throws(() => numberedDialplan(original, ns));
  }
  assert.throws(() => numberedDialplan(original + original, lines));
  for (const i of [-1, 3, "1", null]) assert.throws(() => callerFilter(i));
});
for (const [name, mutate] of [
  [
    "duplicate bridge membership",
    ({ events }) =>
      events.push(events.find((e) => e.type === "ChannelEnteredBridge")),
  ],
  ["extra carrier", ({ events }) => events.push(events[0])],
  [
    "reused bridge",
    ({ events }) =>
      events
        .filter(
          (e) =>
            e.type === "ChannelEnteredBridge" && e.bridge.id === "bridge-1",
        )
        .forEach((e) => (e.bridge.id = "bridge-0")),
  ],
  [
    "unowned tone",
    ({ events }) =>
      events.push({ type: "ChannelDtmfReceived", channel: { id: "x" } }),
  ],
  ["missing call", ({ calls }) => calls.pop()],
  ["wrong DTMF", ({ events }) => (events.at(-1).digit = "2")],
  ["duplicate digit", ({ events }) => events.push(events.at(-1))],
  ["wrong identity", ({ events }) => (events[0].asterisk_id = "other")],
  ["missing media", ({ events }) => events.splice(4, 1)],
  ["swapped legs", ({ calls }) => (calls[0].links = calls[1].links)],
]) {
  test("reject " + name, () => {
    const x = example();
    mutate(x);
    assert.throws(() => validateBatchLegs(x.events, x.calls, checkBridge));
  });
}
for (const [name, mutate] of [
  ["no admission", ({ r }) => r.provider(randomUUID())],
  [
    "overlapping ports",
    ({ r }) => {
      r.register(0, 18555);
      r.register(1, 18555);
    },
  ],
  [
    "wrong channel",
    ({ r, calls }) =>
      r.select("POST", admission, {
        ...calls[0].body,
        providerCallId: calls[1].body.providerCallId,
      }),
  ],
  [
    "another DNIS",
    ({ r, calls }) =>
      r.select("POST", admission, { ...calls[0].body, dnis: "999" }),
  ],
  [
    "another line",
    ({ r, calls }) =>
      r.observe(
        r.select("POST", admission, calls[1].body),
        admission,
        201,
        calls[0].response,
      ),
  ],
  [
    "refused admission",
    ({ r, calls }) =>
      r.observe(
        r.select("POST", admission, calls[0].body),
        admission,
        409,
        calls[0].response,
      ),
  ],
  [
    "reused session",
    ({ r, calls }) =>
      calls.forEach((x) =>
        r.observe(r.select("POST", admission, x.body), admission, 201, {
          ...x.response,
          session_id: calls[0].response.session_id,
        }),
      ),
  ],
  [
    "reused authority",
    ({ r, calls }) =>
      calls.forEach((x) =>
        r.observe(r.select("POST", admission, x.body), admission, 201, {
          ...x.response,
          call_authority_token: calls[0].response.call_authority_token,
        }),
      ),
  ],
  [
    "missing provider",
    ({ r, calls }) => {
      const x = calls[0];
      r.observe(
        r.select("POST", admission, x.body),
        admission,
        201,
        x.response,
      );
      r.provider(x.response.session_id);
    },
  ],
]) {
  test("fail closed on " + name, () => {
    const x = example();
    const r = batchRoutes(x.calls, x.events);
    assert.throws(() => mutate({ ...x, r }));
  });
}
async function listen(server, t) {
  server.listen(0, host);
  await once(server, "listening");
  t.after(async () => {
    if (!server.listening) return;
    const done = once(server, "close");
    server.close();
    server.closeAllConnections?.();
    await done;
  });
  return server.address().port;
}
async function inlineObserver(server, t) {
  const candidateSha = hash(randomUUID()).slice(0, 40);
  server.prependListener("request", (_, res) =>
    res.setHeader("x-drts-candidate-sha", candidateSha),
  );
  const port = await listen(server, t);
  const observer = await observeBookingApi({
    baseUrl: "http://" + host + ":" + port + "/api",
    candidateSha,
    port: 0,
    inline: true,
  });
  t.after(() => observer.close());
  assert.equal(observer.port, port);
  return observer;
}
async function post(port, path, body) {
  const reply = await fetch("http://" + host + ":" + port + path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(reply.status, 201);
  return (await reply.json()).data;
}
test(
  "one listener routes interleaved HTTP and split native model handshakes, and releases its ports",
  { timeout: 12000 },
  async (t) => {
    const { calls, events } = example(),
      peers = [];
    const key = randomUUID(),
      received = [];
    for (const [slot, x] of calls.entries()) {
      const server = httpServer(async (req, res) => {
        const parts = [];
        for await (const chunk of req) parts.push(chunk);
        const body = JSON.parse(Buffer.concat(parts).toString());
        const isAdmission = req.url === admission;
        received.push([slot, isAdmission ? body.dnis : body.voiceSessionId]);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: isAdmission
              ? x.response
              : { slot, voice_session_id: x.response.session_id },
          }),
        );
      });
      x.observer = await inlineObserver(server, t);
      peers.push(
        await listen(
          createServer((socket) => {
            let data = "";
            socket.on("data", (buf) => {
              data += buf.toString("utf8");
              if (!data.includes("\n")) return;
              const hello = JSON.parse(data);
              socket.end(
                JSON.stringify({
                  slot,
                  authenticated: hello.key === key,
                  model: hello.model,
                  private: !Object.hasOwn(hello, "sessionId"),
                }),
              );
            });
          }),
          t,
        ),
      );
    }
    const service = await listenBatchSwitch({
      lines: calls,
      events,
      key,
      apiPort: 0,
      mediaPort: 0,
    });
    t.after(() => service.close());
    for (const [i, p] of peers.entries()) service.routes.register(i, p);
    await Promise.all(
      [2, 0, 1].map(async (slot) => {
        const x = calls[slot];
        const { session_id: sessionId } = await post(
          service.apiPort,
          admission,
          x.body,
        );
        assert.equal(sessionId, x.response.session_id);
        const response = await post(service.apiPort, capabilities, {
          voiceSessionId: sessionId,
          resourceScopeId: x.input.fixture.scopeId,
        });
        assert.equal(response.slot, slot);
        const client = createConnection({ host, port: service.mediaPort });
        try {
          await once(client, "connect");
          const hello = JSON.stringify({ sessionId, key, model: "offline" });
          client.write(hello.slice(0, 8));
          client.write(hello.slice(8) + "\n");
          const [result] = await once(client, "data", {
            signal: AbortSignal.timeout(3000),
          });
          assert.deepEqual(JSON.parse(result.toString("utf8")), {
            slot,
            model: "offline",
            authenticated: true,
            private: true,
          });
          const row = service.routes.slots[slot];
          row.links = x.links;
          row.sessionHash = hash(sessionId);
        } finally {
          client.destroy();
        }
      }),
    );
    assert.equal(received.length, 6);
    for (const [i, x] of calls.entries())
      assert.deepEqual(
        received.filter(([slot]) => slot === i).map((v) => v[1]),
        [x.input.fixture.dnis, x.response.session_id],
      );
    service.guard();
    service.routes.verify();
    await service.close();
    await service.close();
    for (const p of [
      service.mediaPort,
      service.apiPort,
      ...service.returnPorts,
    ]) {
      const repeat = createServer();
      repeat.listen(p, host);
      await once(repeat, "listening");
      const done = once(repeat, "close");
      repeat.close();
      await done;
    }
  },
);
const checkpoint = "/recording/checkpoints/read";
const finalize = "/recording/finalize";
const query = "/api/callcenter/voice/recording-confirmation-evidence/query";
function bindingFor({ response: data }) {
  return {
    brandId: data.brand_id,
    callId: randomUUID(),
    legId: data.carrier_leg_id,
    recordingId: hash(JSON.stringify([data.session_id, data.carrier_leg_id])),
  };
}
function active(n = 2) {
  const { events, calls } = example(n);
  const r = batchRoutes(calls, events);
  for (const call of calls)
    r.observe(
      r.select("POST", admission, call.body),
      admission,
      201,
      call.response,
    );
  return { r, calls };
}
test("the API response is snake case, ambiguous or incomplete admissions do not bind a line", () => {
  for (const key of [
    "session_id",
    "brand_id",
    "line_binding_id",
    "carrier_leg_id",
    "call_authority_token",
  ]) {
    const { events, calls } = example();
    const r = batchRoutes(calls, events);
    const { body, response } = calls[0],
      slot = r.select("POST", admission, body);
    const camel = key.replace(/_([a-z])/gu, (_, letter) =>
      letter.toUpperCase(),
    );
    assert.throws(
      () =>
        r.observe(slot, admission, 201, { ...response, [camel]: randomUUID() }),
      /mixed_admission/,
    );
    assert.throws(() =>
      r.observe(slot, admission, 201, { ...response, [key]: undefined }),
    );
    assert.equal(slot.session, undefined);
  }
});
test("matching finalization and admission each use the original API during their own operation", () => {
  const { r, calls } = active(3);
  const receipts = calls.map((line, i) => {
    const claim = {
      sessionId: line.response.session_id,
      callAuthorityToken: randomUUID(),
    };
    return { claim, release: r.beginCallback(i, finalize, claim) };
  });
  for (const i of [1, 2, 0]) {
    const { claim, release } = receipts[i];
    const body = { operation: "finalize", token: claim.callAuthorityToken };
    const x = r.select("POST", verify, body);
    assert.equal(x.slot, i);
    assert.throws(
      () => r.select("POST", verify, { ...body, operation: "admit" }),
      /wrong_operation/,
    );
    assert.throws(() => r.beginCallback(i, finalize, claim), /reused_grant/);
    assert.throws(
      () =>
        r.beginCallback(i, finalize, {
          ...claim,
          callAuthorityToken: calls[i].response.call_authority_token,
        }),
      /reused_grant/,
    );
    assert.throws(
      () => r.beginCallback((i + 1) % 3, finalize, claim),
      /crossed_finalize/,
    );
    assert.throws(
      () =>
        r.observe(x, verify, 200, {
          claims: { session_id: calls[(i + 1) % 3].response.session_id },
        }),
      /wrong_verified_session/,
    );
    r.observe(x, verify, 200, { claims: { session_id: claim.sessionId } });
    release();
    release();
    assert.throws(
      () => r.select("POST", verify, body),
      /unbound_call_authority/,
    );
  }
});
test("recording queries are routed by the admitted scope and carrier, never an unrelated line", () => {
  const { r, calls } = active();
  const scope = bindRecording(r, calls[1]);
  assert.equal(r.select("POST", query, { scope }).slot, 1);
  r.beginCallback(1, checkpoint, { binding: { scope } })();
  assert.throws(
    () => r.beginCallback(0, checkpoint, { binding: { scope } }),
    /crossed_checkpoint/,
  );
  assert.throws(() => r.beginCallback(1, "/other", { binding: { scope } }));
  const other = bindingFor(calls[0]);
  for (const key of ["brandId", "legId", "recordingId", "callId"]) {
    const wrong = { ...scope, [key]: other[key] };
    assert.throws(() => r.select("POST", query, { scope: wrong }));
    assert.throws(() =>
      r.beginCallback(1, checkpoint, { binding: { scope: wrong } }),
    );
  }
  assert.throws(
    () =>
      r.select("POST", query, {
        scope,
        voiceSessionId: calls[0].response.session_id,
      }),
    /crossed_session/,
  );
  assert.throws(
    () =>
      r.observe(r.slots[0], sessions, 200, {
        session: { voice_session_id: calls[1].response.session_id },
      }),
    /crossed_response/,
  );
});
test(
  "worker checkpoint and finalization round trips retain the real API request/response conventions",
  { timeout: 15000 },
  async (t) => {
    const { events, calls } = example();
    const key = randomUUID();
    const received = [];
    let service;
    for (const [slot, line] of calls.entries()) {
      const landing = httpServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks));
        received.push({
          slot,
          path: req.url,
          valid:
            req.url === query
              ? body.scope?.brandId === line.response.brand_id
              : body.operation === "finalize",
        });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: { slot, claims: { session_id: line.response.session_id } },
          }),
        );
      });
      line.observer = await inlineObserver(landing, t);
    }
    const worker = httpServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks));
        const result =
          req.url === finalize
            ? await post(service.apiPort, verify, {
                operation: "finalize",
                token: body.callAuthorityToken,
              })
            : await post(service.apiPort, query, body.binding);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            slot: result.slot,
            ok: req.headers["x-drts-internal-key"] === key,
          }),
        );
      } catch {
        res.destroy();
      }
    });
    service = await listenBatchSwitch({
      lines: calls,
      events,
      key,
      apiPort: 0,
      mediaPort: 0,
      workerPort: await listen(worker, t),
    });
    t.after(() => service.close());
    const routes = service.routes;
    for (const x of calls)
      routes.observe(
        routes.select("POST", admission, x.body),
        admission,
        201,
        x.response,
      );
    await Promise.all(
      [2, 0, 1].flatMap((i) =>
        [checkpoint, finalize].map(async (path) => {
          const line = calls[i];
          const data =
            path === checkpoint
              ? { binding: { scope: bindRecording(routes, line) } }
              : {
                  sessionId: line.response.session_id,
                  callAuthorityToken: randomUUID(),
                };
          const response = await fetch(
            "http://" + host + ":" + service.returnPorts[i] + path,
            {
              method: "POST",
              body: JSON.stringify(data),
              headers: {
                "content-type": "application/json",
                "x-drts-internal-key": key,
              },
              signal: AbortSignal.timeout(4000),
            },
          );
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { slot: i, ok: true });
        }),
      ),
    );
    assert.equal(received.length, 6);
    for (const i of calls.keys())
      assert.deepEqual(
        received
          .filter((x) => x.slot === i && x.valid)
          .map((x) => x.path)
          .sort(),
        [verify, query].sort(),
      );
    service.guard();
    await service.close();
  },
);

function recordingFlow(call) {
  const { response: d, input, body } = call;
  const scope = bindingFor(call);
  const {
    brandId: brand_id,
    callId: call_id,
    legId: leg_id,
    recordingId: recording_id,
  } = scope;
  const row = {
    voice_session_id: d.session_id,
    provider_call_id: body.providerCallId,
    line_binding_id: d.line_binding_id,
    resource_scope_id: input.fixture.scopeId,
    call_id,
  };
  const session = { session: row, recording_context: { brand_id, call_id } };
  const path = sessions + d.session_id;
  const event = path + "/pbx-recording-events";
  const command = { eventType: "recording_consent_received", sequence: 3 };
  const consent = {
    session: row,
    gap: false,
    applied_through_sequence: 3,
    recording_authority_token: randomUUID(),
  };
  const request = {
    operation: "admit",
    token: consent.recording_authority_token,
  };
  const claims = {
    session_id: d.session_id,
    scope: { brand_id, call_id, recording_id, leg_id },
  };
  return { scope, path, session, event, command, consent, request, claims };
}
function recordConsent(r, f) {
  const slot = r.select("GET", f.path, null);
  r.observe(slot, f.path, 200, f.session, { method: "GET" });
  r.observe(r.select("POST", f.event, f.command), f.event, 201, f.consent, {
    method: "POST",
    body: f.command,
  });
  return slot;
}
function verifyRecording(r, f) {
  const x = r.select("POST", verify, f.request);
  r.observe(
    x,
    verify,
    201,
    { claims: f.claims },
    { method: "POST", body: f.request },
  );
  return x;
}
function bindRecording(r, call) {
  const f = recordingFlow(call);
  const x = recordConsent(r, f);
  assert.equal(verifyRecording(r, f), x);
  return f.scope;
}
for (const size of [2, 3]) {
  test(
    "route the second API verification after consent across " +
      size +
      " interleaved calls",
    () => {
      const { r, calls } = active(size);
      const flows = calls.map(recordingFlow);
      for (const f of flows) recordConsent(r, f);
      for (const f of [...flows].reverse()) {
        const x = verifyRecording(r, f);
        assert.equal(x.slot, flows.indexOf(f));
        const wrong = {
          ...f.scope,
          callId: flows[(x.slot + 1) % size].scope.callId,
        };
        assert.equal(r.select("POST", query, { scope: f.scope }), x);
        assert.throws(
          () => r.select("POST", query, { scope: wrong }),
          /crossed_recording/,
        );
        assert.throws(
          () =>
            r.beginCallback(x.slot, checkpoint, { binding: { scope: wrong } }),
          /crossed_recording/,
        );
        r.observe(x, query, 201, { receipt: { scope: f.claims.scope } });
        r.observe(x, query, 201, { receipt: null });
        assert.throws(
          () =>
            r.observe(x, query, 201, {
              receipt: { scope: { ...f.claims.scope, call_id: wrong.callId } },
            }),
          /crossed_receipt/,
        );
      }
    },
  );
}
for (const [name, change] of [
  [
    "event",
    (f) => {
      f.command.eventType = "notice_played";
    },
  ],
  [
    "sequence",
    (f) => {
      f.command.sequence = 4;
    },
  ],
  [
    "gap",
    (f) => {
      f.consent.gap = true;
    },
  ],
  [
    "watermark",
    (f) => {
      f.consent.applied_through_sequence = 2.5;
    },
  ],
  [
    "header",
    (f) => {
      f.consent.recordingAuthorityToken = randomUUID();
    },
  ],
  [
    "endpoint",
    (f) => {
      f.event = f.path + "/other";
    },
  ],
  [
    "binding",
    (f) => {
      f.consent.session = {
        ...f.consent.session,
        line_binding_id: randomUUID(),
      };
    },
  ],
  [
    "channel",
    (f) => {
      f.consent.session = {
        ...f.consent.session,
        provider_call_id: randomUUID(),
      };
    },
  ],
  [
    "call",
    (f) => {
      f.consent.session = { ...f.consent.session, call_id: randomUUID() };
    },
  ],
  [
    "brand",
    (f) => {
      f.session.recording_context.brand_id = randomUUID();
    },
  ],
  [
    "resource",
    (f) => {
      f.session.session.resource_scope_id = randomUUID();
    },
  ],
  [
    "admission reused",
    (f, call) => {
      f.consent.recording_authority_token = call.response.call_authority_token;
    },
  ],
]) {
  test("do not bind a mismatched recording response: " + name, () => {
    const { r, calls } = active();
    const f = recordingFlow(calls[0]);
    change(f, calls[0]);
    assert.throws(
      () => recordConsent(r, f),
      /crossed_call|unbound_recording_consent|reused_grant/,
    );
    assert.throws(
      () => r.select("POST", verify, f.request),
      /unbound_call_authority/,
    );
  });
}
for (const field of ["brand_id", "call_id", "leg_id", "recording_id"]) {
  test("reject a mismatched recording verification " + field, () => {
    const { r, calls } = active();
    const f = recordingFlow(calls[0]);
    recordConsent(r, f);
    f.claims.scope[field] = randomUUID();
    assert.throws(() => verifyRecording(r, f), /crossed_recording/);
    assert.throws(
      () => r.select("POST", query, { scope: f.scope }),
      /crossed_recording/,
    );
  });
}
test("a session alone cannot route a recording lookup", () => {
  const { r, calls } = active();
  const f = recordingFlow(calls[0]);
  recordConsent(r, f);
  assert.throws(
    () => r.select("POST", query, { scope: f.scope }),
    /crossed_recording/,
  );
  assert.throws(
    () => r.beginCallback(0, checkpoint, { binding: { scope: f.scope } }),
    /crossed_recording/,
  );
  assert.throws(() => recordConsent(r, f), /reused_grant/);
  assert.throws(
    () => r.select("POST", verify, { ...f.request, operation: "finalize" }),
    /wrong_operation/,
  );
});
test(
  "each listener relays its own unmodified consent and recording check",
  { timeout: 15000 },
  async (t) => {
    const { calls, events } = example(3);
    const flows = calls.map(recordingFlow);
    const checks = [];
    for (const [i, line] of calls.entries()) {
      const f = flows[i];
      const server = httpServer(async (req, res) => {
        const parts = [];
        for await (const c of req) parts.push(c);
        const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null;
        let data;
        if (req.url === admission) data = line.response;
        else if (req.url === f.path) data = f.session;
        else if (req.url === f.event) data = f.consent;
        else if (req.url === verify) {
          checks.push(
            body.token === f.request.token && body.operation === "admit",
          );
          data = { claims: f.claims };
        } else if (req.url === query)
          data = { receipt: { scope: f.claims.scope } };
        else return res.destroy();
        res.writeHead(req.method === "GET" ? 200 : 201, {
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ data }));
      });
      line.observer = await inlineObserver(server, t);
    }
    const svc = await listenBatchSwitch({
      lines: calls,
      events,
      key: randomUUID(),
      apiPort: 0,
      mediaPort: 0,
    });
    t.after(() => svc.close());
    await Promise.all(
      [2, 0, 1].map(async (i) => {
        const f = flows[i];
        await post(svc.apiPort, admission, calls[i].body);
        const read = await fetch(
          "http://" + host + ":" + svc.apiPort + f.path,
          { signal: AbortSignal.timeout(3000) },
        );
        assert.deepEqual((await read.json()).data, f.session);
        assert.deepEqual(
          await post(svc.apiPort, f.event, f.command),
          f.consent,
        );
        assert.deepEqual(await post(svc.apiPort, verify, f.request), {
          claims: f.claims,
        });
        assert.deepEqual(await post(svc.apiPort, query, { scope: f.scope }), {
          receipt: { scope: f.claims.scope },
        });
      }),
    );
    assert.deepEqual(checks, [true, true, true]);
    svc.guard();
    await svc.close();
  },
);

const pollPath = "/api/callcenter/voice/pbx-carrier-recovery";
const pollBody = () => ({
  instance: { entityId: ENTITY_ID, startedAt: new Date().toISOString() },
  afterHandoffId: null,
});
const emptyPage = () => ({ candidates: [], next_handoff_id: null });

for (const n of [2, 3]) {
  test(
    "coordinate " + n + " admissions with the gateway poll on the original API",
    { timeout: 12000 },
    async (t) => {
      const { calls, events } = example(n);
      const received = [];
      async function endpoint(slot, reply) {
        const server = httpServer(async (req, res) => {
          const parts = [];
          for await (const b of req) parts.push(b);
          received.push({
            slot,
            path: req.url,
            body: JSON.parse(Buffer.concat(parts).toString()),
          });
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: reply }));
        });
        return inlineObserver(server, t);
      }
      const instanceObserver = await endpoint("pbx", emptyPage());
      for (const [i, line] of calls.entries())
        line.observer = await endpoint(i, line.response);
      const service = await listenBatchSwitch({
        instanceObserver,
        lines: calls,
        events,
        key: randomUUID(),
        apiPort: 0,
        mediaPort: 0,
      });
      try {
        const poll = pollBody();
        const results = await Promise.all([
          post(service.apiPort, pollPath, poll),
          ...calls.map((line) => post(service.apiPort, admission, line.body)),
          post(service.apiPort, pollPath, poll),
        ]);
        assert.deepEqual(results, [
          emptyPage(),
          ...calls.map((l) => l.response),
          emptyPage(),
        ]);
        const requests = received.filter((r) => r.slot === "pbx");
        assert.equal(requests.length, 2);
        for (const r of requests)
          assert.deepEqual(r, { slot: "pbx", path: pollPath, body: poll });
        for (const [i, line] of calls.entries())
          assert.deepEqual(
            received.filter((r) => r.slot === i),
            [{ slot: i, path: admission, body: line.body }],
          );
        service.guard();
      } finally {
        await service.close();
      }
    },
  );
}
test("reject mixed, paged and unknown gateway requests", () => {
  const { calls, events } = example();
  const body = pollBody();
  const r = batchRoutes(calls, events, { port: 49220 });
  assert.throws(
    () => batchRoutes(calls, events).select("POST", pollPath, body),
    /unbound_pbx_poll/,
  );
  assert.throws(() => r.select("GET", pollPath, body), /unbound_pbx_poll/);
  assert.throws(
    () => r.select("POST", pollPath + "/extra", body),
    /unbound_api_endpoint/,
  );
  for (const item of [
    null,
    { ...body, afterHandoffId: randomUUID() },
    { ...body, sessionId: randomUUID() },
    ...[
      { entityId: "00:00:00:00:00:00" },
      { startedAt: "unknown" },
      { nodeName: "?" },
      { sessionId: randomUUID() },
    ].map((b) => ({ ...body, instance: { ...body.instance, ...b } })),
  ]) {
    assert.throws(() => r.select("POST", pollPath, item), /unbound_pbx_poll/);
  }
  calls[0].observer = { port: 49220 };
  assert.throws(
    () => batchRoutes(calls, events, calls[0].observer),
    /shared_recovery_observer/,
  );
});
test("do not accept a failed or non-empty PBX recovery page in synthetic booking", () => {
  const { calls, events } = example();
  const r = batchRoutes(calls, events, { port: 49220 });
  const control = r.select("POST", pollPath, pollBody());
  assert.throws(
    () => r.observe(control, pollPath, 401, emptyPage()),
    /unexpected_pbx_recovery/,
  );
  assert.throws(
    () => r.observe(r.slots[0], pollPath, 201, emptyPage()),
    /unexpected_pbx_recovery/,
  );
  for (const data of [
    {},
    { candidates: [] },
    { ...emptyPage(), session_id: randomUUID() },
    { ...emptyPage(), candidates: [{ voice_session_id: randomUUID() }] },
    { ...emptyPage(), next_handoff_id: randomUUID() },
  ]) {
    assert.throws(
      () => r.observe(control, pollPath, 201, data),
      /unexpected_pbx_recovery/,
    );
  }
});

test("the shared listener keeps the exact candidate check and rejects traffic after closure", async (t) => {
  const candidateSha = hash(randomUUID()).slice(0, 40);
  const server = httpServer((_, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "x-drts-candidate-sha": hash("other").slice(0, 40),
    });
    res.end(JSON.stringify({ data: { ok: true } }));
  });
  const port = await listen(server, t);
  const observer = await observeBookingApi({
    baseUrl: "http://" + host + ":" + port + "/api",
    candidateSha,
    port: 0,
    inline: true,
  });
  const request = {
    method: "GET",
    headers: {},
    url: "/api/callcenter/voice/sessions/" + randomUUID(),
  };
  const reply = await observer.forward(request, Buffer.alloc(0));
  assert.ok(reply.statusCode >= 400);
  assert.equal((await observer.readonly()).sha.sha_mismatch_detected, true);
  await assert.rejects(observer.close(), /api_sha_drift/u);
  await assert.rejects(observer.forward(request, Buffer.alloc(0)), {
    name: "AbortError",
  });
});
test("one observer for each loopback API, preserving the response and method", async (t) => {
  const payload = Buffer.from('{"data":{"example":123}}\n');
  const received = [];
  const server = httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([
      req.method,
      req.url,
      req.headers["x-test"],
      Buffer.concat(chunks).toString("utf8"),
    ]);
    res.writeHead(201, { "content-type": "application/json" });
    res.end(payload);
  });
  const observer = await inlineObserver(server, t);
  const body = Buffer.from('{"scope":"a"}');
  const path = "/api/callcenter/voice/pbx-carrier-recovery";
  const response = await observer.forward(
    {
      method: "POST",
      url: path,
      headers: { "x-test": "y", "content-type": "application/json" },
    },
    body,
  );
  assert.deepEqual(received, [["POST", path, "y", body.toString("utf8")]]);
  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.body, payload);
  assert.equal((await observer.readonly()).sha.sha_mismatch_detected, false);
});
for (const baseUrl of [
  "https://example.invalid/api",
  "http://127.0.0.1:18080/elsewhere",
  "http://127.0.0.1:18080/api?x=1",
  "http://127.0.0.1/api",
]) {
  test("refuse a non-local or ambiguous API base " + baseUrl, async () => {
    await assert.rejects(
      observeBookingApi({
        baseUrl,
        candidateSha: hash("candidate").slice(0, 40),
        port: 0,
        inline: true,
      }),
      /invalid_batch_upstream/u,
    );
  });
}

test("a failed tool response cannot look like a successful observation", () => {
  const { r, calls } = active();
  const path = sessions + calls[0].response.session_id + "/tool-executions";
  for (const status of [401, 503, 302, undefined, "200"])
    assert.throws(
      () => r.observe(r.slots[0], path, status, {}),
      /api_response_failed/,
    );
});

test("Worker model hello binds only a main session or its fenced readback to the admission", (t) => {
  const parent = randomUUID();
  for (const unknown of [
    null,
    {},
    "",
    1,
    parent + ":readback",
    parent + ":readback:",
    parent + ":wrong:" + randomUUID(),
    parent + ":readback:" + randomUUID() + ":other",
    "bad:readback:" + randomUUID(),
  ]) {
    assert.throws(
      () => isolatedSessionTransport(unknown),
      /invalid_voice_session/u,
    );
  }

  const hellos = [];
  const transport = t.mock.method(net, "createConnection", (target) => {
    assert.deepEqual(target, { host, port: 18094 });
    const socket = new PassThrough();
    socket.on("data", (data) => hellos.push(JSON.parse(data.toString())));
    return socket;
  });
  syncBuiltinESMExports();
  try {
    for (const start of [
      isolatedTransport,
      isolatedSessionTransport(parent),
      isolatedSessionTransport(parent + ":readback:" + randomUUID()),
    ]) {
      const peer = start(
        "wss://example.invalid/realtime?model=offline&unused=private",
        { headers: { authorization: "ignored" } },
      );
      transport.mock.calls.at(-1).result.emit("connect");
      peer.close();
    }
    const base = { model: "offline" };
    if (process.env.VOICE_MEDIA_INTERNAL_KEY !== undefined)
      base.key = process.env.VOICE_MEDIA_INTERNAL_KEY;
    const bound = { ...base, sessionId: parent };
    assert.deepEqual(hellos, [base, bound, bound]);
  } finally {
    transport.mock.restore();
    syncBuiltinESMExports();
  }
});
