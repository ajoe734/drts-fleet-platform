// The only socket injected into the isolated Worker's main(). Only the URL's
// model crosses the boundary. The transport does not forward auth headers or
// open the provider URL. The peer lives in the same network-less namespace.
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";

const host = "127.0.0.1";
const port = 18094;
export function isolatedTransport(url) {
  const listeners = new Map();
  const emit = (type, event = {}) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const socket = createConnection({ host, port });
  const send = (data) => socket.write(data + "\n");
  socket.on("error", () => emit("error"));
  socket.on("close", () => emit("close"));
  socket.once("connect", () => {
    send(
      JSON.stringify({
        key: process.env.VOICE_MEDIA_INTERNAL_KEY,
        model: new URL(url).searchParams.get("model"),
      }),
    );
  });
  createInterface({ input: socket }).on("line", (data) => {
    if (data === "open") emit("open");
    else emit("message", { data });
  });
  return {
    send,
    close: () => socket.end(),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
}

// Read what the running adapter sent and the peer acknowledged. Only the
// production clock formatter's two trailing lines may vary between runs.
export function sessionContent(session, formatTime) {
  if (
    session?.type !== "realtime" ||
    !Array.isArray(session.tools) ||
    !session.tools.length ||
    typeof session.instructions !== "string"
  )
    return;
  const lines = session.instructions.split("\n");
  const suffix = lines.splice(-2).join("\n");
  const parts =
    /^目前時間（Asia\/Taipei，\+08:00）：(\d{4}-\d\d-\d\d)（星期.）(\d\d:\d\d)。/u.exec(
      suffix,
    );
  if (
    !parts ||
    formatTime(new Date(parts[1] + "T" + parts[2] + ":00+08:00")) !== suffix
  )
    return;
  return { instructions: lines.join("\n"), tools: session.tools };
}

// This is a deterministic session, even though the wire and the Worker's
// requested model are native. Never infer a hosted region or a live provider.
export function sessionProfile({ profile, model, session, socket, peer }) {
  if (
    !peer?.stats().open ||
    socket?.remoteAddress !== host ||
    socket.destroyed ||
    profile.provider !== "openai_realtime" ||
    !profile.routeEnabled ||
    profile.hostedTransportConfigured ||
    !profile.matchesModel(model) ||
    !profile.matchesProtocol("ga") ||
    session?.type !== "realtime" ||
    session.audio?.input?.format?.type !== "audio/pcmu" ||
    session.audio?.output?.format?.type !== "audio/pcmu"
  )
    return;
  return {
    provider: "deterministic",
    model,
    region: "offline",
    protocol: "ga",
  };
}

/** One local peer per run. Hold input until the seven session pins have
 * passed. In particular a freeze or a mismatch cannot start a tool call. */
export async function listenProvider({
  key,
  profile,
  tools,
  formatTime,
  cutReturn = false,
}) {
  const { createProviderDouble } =
    await import("../asterisk/isolated/provider-double.mjs");
  const peer = createProviderDouble({ reply: true });
  const state = { profile, peer, tools, outputBytes: 0 };
  let transport;
  let pending = [];
  let bytes = 0;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (state.socket) {
      state.failed = true;
      return socket.destroy();
    }
    state.socket = socket;
    const write = (data) => socket.write(data + "\n");
    socket.on("close", () => {
      transport?.close();
      tools.hook("close");
    });
    createInterface({ input: socket }).on("line", (data) => {
      try {
        const event = JSON.parse(data);
        if (!transport) {
          if (!key || event.key !== key) throw Error();
          state.model = event.model;
          transport = peer.transportFactory();
          transport.addEventListener("open", () => {
            tools.hook("open");
            write("open");
          });
          transport.addEventListener("message", ({ data }) => {
            // Use the existing double's VAD and response framing. The first
            // smoke step calls the read-only knowledge tool on this wire.
            const reply = JSON.parse(data);
            if (reply.type === "response.function_call_arguments.done") {
              reply.name = "search_service_knowledge";
              reply.arguments = JSON.stringify({ query: "如何查詢服務時間？" });
              data = JSON.stringify(reply);
            }
            if (reply.type === "response.output_audio.delta") {
              state.outputBytes += Buffer.from(reply.delta, "base64").length;
              if (cutReturn) return;
            }
            tools.hook("message", data);
            if (reply.type === "session.created") state.id = reply.session.id;
            if (reply.type === "session.updated") {
              state.session = reply.session;
              state.content = sessionContent(reply.session, formatTime);
            }
            write(data);
          });
          return;
        }
        if (pending && event.type !== "session.update") {
          bytes += data.length;
          if (bytes > 512_000) throw Error();
          pending.push(data);
          return;
        }
        tools.hook("sent", data);
        transport.send(data);
      } catch {
        state.failed = true;
        socket.destroy();
      }
    });
  });
  server.listen(port, host);
  await once(server, "listening");
  return {
    state,
    activate() {
      if (
        !pending ||
        state.failed ||
        !state.id ||
        !state.content ||
        !sessionProfile(state)
      )
        throw Error("unconfirmed_session");
      for (const data of pending) {
        tools.hook("sent", data);
        transport.send(data);
      }
      pending = null;
    },
    async close() {
      state.socket?.destroy();
      transport?.close();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (peer.stats().open) throw Error("provider_leak");
    },
  };
}

export function createProviderStageFactory({ open, observeResources }) {
  return ({ runId, candidateSha, approvedScope }) => ({
    timeoutMs: 15_000,
    async acquireResource(ctx) {
      if (
        approvedScope.provider !== "deterministic" ||
        approvedScope.costCeilingUsdMicros !== 0
      )
        throw Object.assign(Error(), { code: "provider_not_authorized" });
      for (const id of ["api_db", "asterisk", "worker"]) {
        if (!ctx.resources?.get(id))
          throw Object.assign(Error(), { code: "missing_dependency" });
      }
      return open({ runId, candidateSha, ctx });
    },
    observeResources,
    releaseResource: (resource) => resource.close(),
  });
}

// A fresh B01 dialog may also open native sockets for playback or transcription.
// Each socket has its own projection. Only a corpus match can advance the
// existing FAULT peer's conversation. No worker API or DB command is supplied.
export async function listenBooking({
  key,
  clips,
  script,
  now,
  makeTools,
  profile,
  checkSession,
}) {
  const { startProviderPeer } =
    await import("../faults/isolated/provider-peer.mjs");
  const notes = [];
  const peer = await startProviderPeer({
    port: 0,
    clips,
    script,
    now,
    onNote: (note) => notes.push(note),
  });
  const sockets = new Map();
  const tools = { events: [], failures: [] };
  const state = { tools, notes, ready: false };
  const server = createServer((socket) => {
    sockets.set(socket, null);
    const collector = makeTools();
    const observe = (direction, frame) => {
      const at = collector.events.length;
      collector.hook(direction, frame);
      tools.events.push(...collector.events.slice(at));
      if (collector.failures.length) state.failed = true;
    };
    let ws,
      main = false;
    const fail = () => {
      state.failed = true;
      socket.destroy();
    };
    socket.on("error", fail);
    socket.once("close", () => {
      observe("close");
      ws?.close();
      sockets.delete(socket);
    });
    createInterface({ input: socket }).on("line", (data) => {
      try {
        if (ws) {
          observe("sent", data);
          return ws.send(data);
        }
        const hello = JSON.parse(data);
        if (!key || hello.key !== key || !profile.matchesModel(hello.model))
          return fail();
        main = !state.opened;
        state.opened = true;
        ws = new WebSocket(peer.url, {
          headers: { authorization: "Bearer scripted" },
        });
        sockets.set(socket, ws);
        ws.onopen = () => {
          observe("open");
          socket.write("open\n");
        };
        ws.onerror = fail;
        ws.onclose = () => socket.end();
        ws.onmessage = ({ data: frame }) => {
          try {
            const event = JSON.parse(frame);
            if (main && !state.ready && event.type === "session.updated") {
              checkSession(event.session);
              state.ready = true;
            }
            observe("message", frame);
            socket.write(frame + "\n");
          } catch {
            fail();
          }
        };
      } catch {
        fail();
      }
    });
  });
  try {
    server.listen(port, host);
    await once(server, "listening");
  } catch (error) {
    await peer.close();
    throw error;
  }
  return {
    state,
    open: () => sockets.size + peer.open(),
    async close() {
      for (const socket of sockets.keys()) socket.destroy();
      await Promise.all([
        peer.close(),
        new Promise((resolve) => server.close(resolve)),
      ]);
    },
  };
}
