import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  Agent,
  createServer as httpServer,
  request as httpRequest,
} from "node:http";
import { createServer as tcpServer, createConnection } from "node:net";

import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";

const host = "127.0.0.1";
const requireBatch = (ok, reason) => {
  if (!ok) throw Object.assign(new Error(reason), { code: reason });
};
const digest = (x) => createHash("sha256").update(x).digest("hex");
const id = (x) =>
  typeof x === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(x);
const port = (p) => Number.isSafeInteger(p) && p >= 1024 && p <= 65535;
const one = (list, code) => {
  requireBatch(list.length === 1, code);
  return list[0];
};
// Loopback diagnostics. Leave the SIP basic extension and its ANI rule in
// place. Each additional caller must have a different, pre-seeded line.
const validLine = (value) =>
  typeof value === "string" && /^700[1-9]\d{31,38}$/u.test(value);
export function numberedDialplan(text, lines) {
  if (
    typeof text !== "string" ||
    !Array.isArray(lines) ||
    ![2, 3].includes(lines.length) ||
    !lines.every(validLine) ||
    new Set(lines).size !== lines.length
  )
    throw new Error("invalid_batch_lines");
  const route = (slot) =>
    "exten => media-spike" +
    (slot ? "-" + slot : "") +
    ",1,Stasis(media-spike," +
    lines[slot] +
    ",+886900000123)\n same => n,Hangup()\n";
  const pivot = route(0);
  if (
    text.split(pivot).length !== 2 ||
    text.includes("exten => media-spike-") ||
    lines.slice(1).some((line) => text.includes(line))
  )
    throw new Error("unexpected_batch_dialplan");
  return text.replace(pivot, lines.map((_, i) => route(i)).join(""));
}

// Fixed loopback assignments. 16004 belongs to the seat UA.
export function loopbackCallerPorts(slot) {
  requireBatch(
    Number.isInteger(slot) && slot >= 0 && slot < 3,
    "invalid_ua_slot",
  );
  return { sip: 15061 + slot, rtp: [16000, 16002, 16006][slot] };
}
export function callerFilter(slot) {
  const { sip, rtp } = loopbackCallerPorts(slot);
  return (
    "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port " +
    sip +
    " or port " +
    rtp +
    " or port " +
    (rtp + 1) +
    ")"
  );
}

// Follow the real caller's channel into its bridge. Never pair starts just
// because they were adjacent. The ordinary check still verifies both ARI
// identities, the SIP Call-ID and that both channels joined this bridge.
export function identifyBridge(events, callId, checkBridge) {
  const starts = events.filter((e) => e.type === "StasisStart");
  const entries = events.filter((e) => e.type === "ChannelEnteredBridge");
  const initiators = starts.filter(
    (e) =>
      e.channel?.name?.startsWith("PJSIP/spike-endpoint-") &&
      e.channel.protocol_id === callId,
  );
  if (!initiators.length) return;
  const caller = one(initiators, "multiple_callers");
  const owned = entries.filter((e) => e.channel?.id === caller.channel.id);
  if (!owned.length) return;
  const bridge = one(owned, "multiple_bridges").bridge.id;
  requireBatch(bridge, "missing_bridge");
  const joined = entries.filter((e) => e.bridge?.id === bridge);
  if (joined.length < 2) return;
  const channelIds = new Set(joined.map((e) => e.channel.id));
  requireBatch(
    joined.length === 2 && channelIds.size === 2,
    "foreign_bridge_member",
  );
  const linked = starts.filter((e) => channelIds.has(e.channel?.id));
  if (linked.length < 2) return;
  const result = checkBridge([...linked, ...joined], callId);
  requireBatch(
    result.caller === caller.channel.id && result.bridge === bridge,
    "bridge_changed",
  );
  return result;
}

export function validateBatchLegs(events, records, checkBridge) {
  const channels = new Set(),
    bridges = new Set();
  for (const { input, links } of records) {
    const fresh = identifyBridge(events, input.callBinding, checkBridge);
    requireBatch(
      fresh &&
        fresh.caller === links?.caller &&
        fresh.media === links.media &&
        fresh.bridge === links.bridge,
      "bridge_changed",
    );
    for (const id of [fresh.caller, fresh.media]) {
      requireBatch(id && !channels.has(id), "channel_reuse");
      channels.add(id);
    }
    requireBatch(!bridges.has(fresh.bridge), "bridge_reuse");
    bridges.add(fresh.bridge);
    const digit = one(
      events.filter(
        (e) =>
          e.type === "ChannelDtmfReceived" && e.channel?.id === fresh.caller,
      ),
      "missing_digit",
    );
    requireBatch(
      digit.digit === "1" &&
        (!digit.channel.protocol_id ||
          digit.channel.protocol_id === input.callBinding),
      "crossed_digit",
    );
  }
  requireBatch(
    events.filter((e) => e.type === "StasisStart").length === channels.size &&
      events.filter((e) => e.type === "ChannelDtmfReceived").length ===
        records.length,
    "unowned_media",
  );
}

// The routing table is private to the single network namespace. Only the
// planned DNIS may acquire a slot, and only after observing the matching
// incoming SIP leg. Further traffic is tied to the API's actual admission.
export function batchRoutes(lines, events, instanceObserver) {
  // The gateway periodically asks the original API about the entire PBX.
  // This is not a call. Never send it to a caller's private booking API.
  const recovery = "/api/callcenter/voice/pbx-carrier-recovery";
  const instance = { observer: instanceObserver };
  if (instanceObserver !== undefined)
    requireBatch(
      port(instanceObserver?.port) &&
        lines.every((l) => l.observer?.port !== instanceObserver.port),
      "shared_recovery_observer",
    );
  requireBatch([2, 3].includes(lines.length), "wrong_size");
  const sessions = new Map(),
    grants = new Map(),
    providers = new Set();
  const slots = lines.map(({ input, observer }, slot) => ({
    input,
    observer,
    slot,
  }));
  for (const field of [
    "dnis",
    "brandId",
    "runId",
    "lineBindingId",
    "scopeId",
    "driverId",
    "vehicleId",
  ]) {
    const entries = slots.map(({ input }) => input.fixture[field]);
    requireBatch(
      entries.every(Boolean) && new Set(entries).size === slots.length,
      "reused_" + field,
    );
  }
  const binding = new Set(slots.map((x) => x.input.callBinding));
  requireBatch(
    binding.size === slots.length && !binding.has(undefined),
    "crossed_binding",
  );
  const prefix = "/api/callcenter/voice/";
  const admission = prefix + "pbx/admissions";
  function bySession(sid) {
    requireBatch(id(sid) && sessions.has(sid), "unadmitted_session");
    return sessions.get(sid);
  }
  function select(method, path, body) {
    if (path === recovery) {
      const pbx = body?.instance;
      requireBatch(
        instanceObserver &&
          method === "POST" &&
          pbx?.entityId === ENTITY_ID &&
          typeof pbx.startedAt === "string" &&
          Number.isFinite(Date.parse(pbx.startedAt)) &&
          (pbx.nodeName === undefined ||
            /^drts-pbx-[0-9a-f]{10}$/u.test(pbx.nodeName)) &&
          Object.keys(pbx).every((k) =>
            ["entityId", "startedAt", "nodeName"].includes(k),
          ) &&
          body.afterHandoffId === null &&
          Object.keys(body).length === 2,
        "unbound_pbx_poll",
      );
      return instance;
    }
    if (path === admission) {
      requireBatch(method === "POST" && validLine(body?.dnis), "bad_admission");
      const x = one(
        slots.filter((s) => s.input.fixture.dnis === body.dnis),
        "unknown_line",
      );
      const { fixture, callBinding } = x.input;
      const channel = body.providerCallId;
      requireBatch(
        !x.expecting &&
          !x.session &&
          fixture.providerAccountId === body.providerAccountId &&
          typeof channel === "string" &&
          channel.length > 0 &&
          !providers.has(channel),
        "reused_admission",
      );
      const leg = one(
        events.filter(
          (e) => e.type === "StasisStart" && e.channel?.id === channel,
        ),
        "unbound_admission",
      );
      requireBatch(
        leg.channel.protocol_id === callBinding &&
          leg.channel.name?.startsWith("PJSIP/spike-endpoint-") &&
          leg.args?.[0] === fixture.dnis,
        "crossed_admission",
      );
      providers.add(channel);
      x.expecting = channel;
      return x;
    }
    if (path === prefix + "pbx/call-authority/verify") {
      requireBatch(
        method === "POST" &&
          typeof body?.token === "string" &&
          grants.has(digest(body.token)),
        "unbound_call_authority",
      );
      const grant = grants.get(digest(body.token));
      requireBatch(grant.operation === body.operation, "wrong_operation");
      return grant.line;
    }
    const sessionPath =
      /^\/api\/callcenter\/voice\/sessions\/([^/]+)(?:\/|$)/u.exec(path);
    const capability =
      method === "POST" &&
      [
        prefix + "capabilities",
        prefix + "recording-confirmation-evidence/query",
      ].includes(path);
    requireBatch(sessionPath || capability, "unbound_api_endpoint");
    const x =
      path === prefix + "recording-confirmation-evidence/query"
        ? endpointForRecording(body?.scope)
        : bySession(
            sessionPath?.[1] ?? body?.voiceSessionId ?? body?.sessionId,
          );
    const { fixture } = x.input;
    for (const sid of [
      body?.voiceSessionId,
      body?.sessionId,
      body?.trustedContext?.voiceSessionId,
    ]) {
      if (sid !== undefined) requireBatch(x.session === sid, "crossed_session");
    }
    if (body?.resourceScopeId !== undefined)
      requireBatch(fixture.scopeId === body.resourceScopeId, "crossed_scope");
    return x;
  }
  function endpointForRecording(scope) {
    const x = one(
      slots.filter(
        (s) => s.session && s.input.fixture.brandId === scope?.brandId,
      ),
      "unknown_recording_scope",
    );
    requireBatch(
      x.carrier === scope.legId &&
        scope.recordingId === digest(JSON.stringify([x.session, x.carrier])) &&
        x.recordingVerified &&
        scope.callId === x.callId,
      "crossed_recording",
    );
    return x;
  }
  // This listener sees the API's wire response, before the Worker decodes
  // snake_case. Only inspect routing fields. Forward the original body.
  // The Worker reads the DB identity before offering the recording notice.
  // Keep it separate from both the SIP Call-ID and the PBX channel ID.
  function sessionMatches(x, session) {
    const { fixture } = x.input;
    return (
      session?.voice_session_id === x.session &&
      session.provider_call_id === x.channel &&
      session.line_binding_id === fixture.lineBindingId &&
      session.resource_scope_id === fixture.scopeId &&
      typeof session.call_id === "string" &&
      session.call_id.trim().length > 0
    );
  }
  function scopeMatches(x, scope) {
    return (
      x.callId &&
      scope?.brand_id === x.input.fixture.brandId &&
      scope.call_id === x.callId &&
      scope.leg_id === x.carrier &&
      scope.recording_id === digest(JSON.stringify([x.session, x.carrier])) &&
      Object.keys(scope).length === 4
    );
  }
  function observeRecording(x, path, data, request) {
    const sessionPath = prefix + "sessions/" + x.session;
    if (path === sessionPath && request?.method === "GET") {
      const row = data?.session;
      requireBatch(
        sessionMatches(x, row) &&
          row.call_id === data.recording_context?.call_id &&
          data.recording_context.brand_id === x.input.fixture.brandId &&
          (!x.callId || x.callId === row.call_id) &&
          !slots.some((other) => other !== x && other.callId === row.call_id),
        "crossed_call",
      );
      x.callId = row.call_id;
    }
    if (
      data &&
      (Object.hasOwn(data, "recording_authority_token") ||
        Object.hasOwn(data, "recordingAuthorityToken"))
    ) {
      const sequence = request?.body?.sequence;
      requireBatch(
        path === sessionPath + "/pbx-recording-events" &&
          request?.method === "POST" &&
          request.body?.eventType === "recording_consent_received" &&
          Number.isSafeInteger(sequence) &&
          sequence >= 1 &&
          data.gap === false &&
          Number.isSafeInteger(data.applied_through_sequence) &&
          data.applied_through_sequence >= sequence &&
          sessionMatches(x, data.session) &&
          data.session.call_id === x.callId &&
          !Object.hasOwn(data, "recordingAuthorityToken") &&
          !Object.hasOwn(data, "appliedThroughSequence") &&
          !Object.hasOwn(data.session, "voiceSessionId") &&
          typeof data.recording_authority_token === "string" &&
          data.recording_authority_token.trim().length > 0,
        "unbound_recording_consent",
      );
      // Only route to the original API. It still performs the actual
      // verification. No claim or recording permission is manufactured here.
      const fingerprint = digest(data.recording_authority_token);
      requireBatch(
        !x.pendingRecording && !x.recordingVerified && !grants.has(fingerprint),
        "reused_grant",
      );
      grants.set(fingerprint, { line: x, operation: "admit", recording: true });
      x.pendingRecording = true;
    }
    if (
      path === prefix + "pbx/call-authority/verify" &&
      request?.body?.operation === "admit"
    ) {
      const grant = grants.get(digest(request.body.token));
      if (grant?.recording) {
        requireBatch(
          grant.line === x &&
            x.pendingRecording &&
            scopeMatches(x, data?.claims?.scope),
          "crossed_recording",
        );
        x.pendingRecording = false;
        x.recordingVerified = true;
      }
    }
    if (
      path === prefix + "recording-confirmation-evidence/query" &&
      data?.receipt != null
    )
      requireBatch(
        x.recordingVerified && scopeMatches(x, data.receipt.scope),
        "crossed_receipt",
      );
  }
  function observe(x, path, status, data, request) {
    // No human takeover in this scenario. A nonempty recovery page or a
    // failed query is a real failure. Do not synthesize an empty page.
    if (path === recovery || x === instance) {
      requireBatch(
        instanceObserver &&
          x === instance &&
          path === recovery &&
          status >= 200 &&
          status < 300 &&
          Array.isArray(data?.candidates) &&
          data.candidates.length === 0 &&
          data.next_handoff_id === null &&
          Object.keys(data).length === 2,
        "unexpected_pbx_recovery",
      );
      return;
    }
    if (path === admission) {
      requireBatch(
        x.expecting && status >= 200 && status < 300,
        "admission_denied",
      );
      requireBatch(
        id(data?.session_id) && !sessions.has(data.session_id),
        "unbound_api_session",
      );
      requireBatch(
        data.brand_id === x.input.fixture.brandId &&
          data.line_binding_id === x.input.fixture.lineBindingId,
        "admission_mismatch",
      );
      requireBatch(
        id(data.carrier_leg_id) &&
          !slots.some((other) => other.carrier === data.carrier_leg_id),
        "unbound_api_carrier",
      );
      requireBatch(
        typeof data.call_authority_token === "string" &&
          data.call_authority_token.trim().length > 0,
        "missing_authority",
      );
      for (const key of [
        "sessionId",
        "brandId",
        "lineBindingId",
        "carrierLegId",
        "callAuthorityToken",
      ]) {
        requireBatch(!Object.hasOwn(data, key), "mixed_admission");
      }
      const fingerprint = digest(data.call_authority_token);
      requireBatch(!grants.has(fingerprint), "reused_grant");
      x.channel = x.expecting;
      x.expecting = undefined;
      x.session = data.session_id;
      x.carrier = data.carrier_leg_id;
      sessions.set(x.session, x);
      grants.set(fingerprint, { line: x, operation: "admit" });
    } else {
      requireBatch(
        Number.isInteger(status) && status >= 200 && status < 300,
        "api_response_failed",
      );
      if (path === prefix + "pbx/call-authority/verify")
        requireBatch(
          data?.claims?.session_id === x.session,
          "wrong_verified_session",
        );
      for (const container of [data, data?.session, data?.claims]) {
        for (const field of [
          "session_id",
          "voice_session_id",
          "sessionId",
          "voiceSessionId",
        ]) {
          if (container?.[field] !== undefined)
            requireBatch(container[field] === x.session, "crossed_response");
        }
      }
      observeRecording(x, path, data, request);
    }
  }
  // Only the API on the matching line can initiate its callback. The
  // verifier in that API remains responsible for the actual authorization.
  // Keep only a digest for the duration of the request. Never reuse the
  // admission grant for finalization or infer a session from a token.
  function beginCallback(slot, path, body) {
    const line = slots[slot];
    requireBatch(line && line.session, "callback_before_admission");
    if (path === "/recording/checkpoints/read") {
      requireBatch(
        endpointForRecording(body?.binding?.scope) === line,
        "crossed_checkpoint",
      );
      return () => {};
    }
    requireBatch(
      path === "/recording/finalize" &&
        body?.sessionId === line.session &&
        typeof body.callAuthorityToken === "string" &&
        body.callAuthorityToken.trim().length > 0,
      "crossed_finalize",
    );
    const fingerprint = digest(body.callAuthorityToken);
    requireBatch(!grants.has(fingerprint), "reused_grant");
    const entry = { line, operation: "finalize" };
    grants.set(fingerprint, entry);
    return () => {
      if (grants.get(fingerprint) === entry) grants.delete(fingerprint);
    };
  }
  function register(slot, peerPort) {
    const x = slots[slot];
    requireBatch(
      Number.isInteger(slot) &&
        x &&
        !x.peerPort &&
        port(peerPort) &&
        !slots.some((s) => s.peerPort === peerPort),
      "reused_provider",
    );
    x.peerPort = peerPort;
  }
  function provider(sessionId) {
    const x = bySession(sessionId);
    requireBatch(port(x.peerPort), "unbound_provider");
    x.connections = (x.connections ?? 0) + 1;
    return x.peerPort;
  }
  function verify() {
    requireBatch(
      sessions.size === slots.length &&
        slots.every(
          (x) =>
            !x.pendingRecording &&
            x.connections > 0 &&
            x.channel === x.links?.caller &&
            digest(x.session) === x.sessionHash,
        ),
      "unverified_admission",
    );
  }
  return Object.freeze({
    slots,
    select,
    observe,
    register,
    provider,
    beginCallback,
    verify,
  });
}

const listen = async (server, port) => {
  server.listen(port, host);
  await once(server, "listening");
  return server.address().port;
};
function shutdown(server) {
  if (!server.listening) return Promise.resolve();
  const wait = once(server, "close");
  server.close();
  server.closeAllConnections?.();
  return wait;
}

async function readMessage(stream) {
  const parts = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    requireBatch(length <= 2 * 1024 * 1024, "unexpected_payload");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// The outer listener chooses a per-call observer. Its normal upstream SHA
// verification and its decoding of the response are unchanged.
export async function listenBatchSwitch({
  lines,
  events,
  key,
  apiPort = 18095,
  mediaPort = 18094,
  workerPort = 18091,
  instanceObserver,
  returnPorts = lines.map(() => 0),
}) {
  requireBatch(
    port(workerPort) &&
      returnPorts.length === lines.length &&
      returnPorts.every((p) => p === 0 || port(p)),
    "invalid_return_ports",
  );
  requireBatch(
    key &&
      lines.every(
        (l) =>
          port(l.observer?.port) && typeof l.observer.forward === "function",
      ) &&
      (instanceObserver === undefined ||
        typeof instanceObserver.forward === "function") &&
      new Set(lines.map((l) => l.observer.port)).size === lines.length,
    "missing_observer",
  );
  const routes = batchRoutes(lines, events, instanceObserver);
  // A separate pool for this batch only. Node keys connections by
  // destination port, preserving the per-line upstream boundary.
  const upstreamPool = new Agent({ keepAlive: true, maxFreeSockets: 4 });
  const sockets = new Set();
  let failure,
    closing = false;
  const fail = (error) => {
    if (!closing) failure ??= error;
  };
  const guard = () => {
    if (failure) throw failure;
  };
  const api = httpServer(async (req, res) => {
    try {
      guard();
      const url = req.url;
      requireBatch(
        typeof url === "string" &&
          url.startsWith("/api/callcenter/") &&
          !url.includes("#"),
        "invalid_api_route",
      );
      const path = new URL(url, "http://" + host).pathname;
      const bytes = await readMessage(req);
      const body = bytes.length ? JSON.parse(bytes.toString("utf8")) : null;
      const slot = routes.select(req.method, path, body);
      // The request still traverses the real API observer, once per line,
      // without a second loopback HTTP round trip. Keep the original bound.
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("batch_upstream_timeout")),
          10000,
        );
      });
      const reply = await Promise.race([
        slot.observer.forward(req, bytes),
        timeout,
      ]).finally(() => clearTimeout(timer));
      const data = reply.body;
      requireBatch(
        Buffer.isBuffer(data) && data.length <= 2 * 1024 * 1024,
        "unexpected_payload",
      );
      routes.observe(
        slot,
        path,
        reply.statusCode,
        data.length ? JSON.parse(data.toString("utf8")).data : null,
        { method: req.method, body },
      );
      res.writeHead(reply.statusCode, reply.headers);
      res.end(data);
    } catch (error) {
      fail(error);
      res.destroy();
    }
  });
  const track = (socket) => {
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  };
  // Nothing is forwarded before the Worker's normal local hello. The
  // session is used solely for this routing decision, never as a model.
  const media = tcpServer((client) => {
    track(client);
    let pending = Buffer.alloc(0);
    const handshake = (chunk) => {
      try {
        guard();
        requireBatch(
          pending.length + chunk.length <= 4096,
          "invalid_provider_hello",
        );
        pending = Buffer.concat([pending, chunk]);
        const end = pending.indexOf(10);
        if (end < 0) return;
        requireBatch(end === pending.length - 1, "early_provider_payload");
        const hello = JSON.parse(pending.toString("utf8"));
        requireBatch(
          hello.key === key &&
            typeof hello.model === "string" &&
            hello.model.trim(),
          "invalid_provider_key",
        );
        const peerPort = routes.provider(hello.sessionId);
        client.pause();
        client.off("data", handshake);
        client.setTimeout(0);
        const target = createConnection({ host, port: peerPort });
        track(target);
        const close = () => {
          client.destroy();
          target.destroy();
        };
        client.once("close", close);
        target.once("close", close);
        target.once("error", () => fail(new Error("provider_unavailable")));
        target.write(
          JSON.stringify({ key: hello.key, model: hello.model }) + "\n",
        );
        client.pipe(target).pipe(client);
      } catch (error) {
        fail(error);
        client.destroy();
      }
    };
    client.setTimeout(4000, () => {
      fail(new Error("provider_hello_timeout"));
      client.destroy();
    });
    client.on("data", handshake);
  });
  // One loopback return address per booking API. The receiving Worker
  // still checks the internal key, authority and stored recording data.
  const callbacks = lines.map((_, slot) =>
    httpServer(async (req, res) => {
      let finish;
      try {
        guard();
        requireBatch(
          req.method === "POST" && req.headers["x-drts-internal-key"] === key,
          "unknown_callback",
        );
        const bytes = await readMessage(req);
        finish = routes.beginCallback(
          slot,
          req.url,
          JSON.parse(bytes.toString("utf8")),
        );
        const upstream = httpRequest({
          host,
          port: workerPort,
          method: "POST",
          path: req.url,
          headers: req.headers,
          agent: upstreamPool,
          signal: AbortSignal.timeout(8000),
        });
        const pending = once(upstream, "response");
        upstream.end(bytes);
        const [reply] = await pending;
        const data = await readMessage(reply);
        requireBatch(
          reply.statusCode >= 200 && reply.statusCode < 300,
          "callback_failed",
        );
        res.writeHead(reply.statusCode, reply.headers);
        res.end(data);
      } catch (error) {
        fail(error);
        res.destroy();
      } finally {
        finish?.();
      }
    }),
  );
  for (const server of callbacks) server.on("connection", track);
  let closingResult;
  function close() {
    if (closingResult) return closingResult;
    closing = true;
    closingResult = (async () => {
      const cleanup = [
        shutdown(media),
        shutdown(api),
        ...callbacks.map(shutdown),
      ];
      upstreamPool.destroy();
      for (const socket of sockets) socket.destroy();
      const settled = await Promise.allSettled(cleanup);
      const err = settled.find((x) => x.status === "rejected");
      if (err) throw err.reason;
      guard();
    })();
    return closingResult;
  }
  try {
    const actualApi = await listen(api, apiPort);
    const actualMedia = await listen(media, mediaPort);
    const replies = [];
    for (const [slot, server] of callbacks.entries())
      replies.push(await listen(server, returnPorts[slot]));
    return Object.freeze({
      routes,
      apiPort: actualApi,
      mediaPort: actualMedia,
      returnPorts: replies,
      guard,
      close,
    });
  } catch (error) {
    await close();
    throw error;
  }
}
