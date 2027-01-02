// The only socket injected into the isolated Worker's main(). Only the URL's
// model crosses the boundary. The transport does not forward auth headers or
// open the provider URL. The peer lives in the same network-less namespace.
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";

const host = "127.0.0.1";
const port = 18094;
export function isolatedTransport(url) {
  return openPeer(url);
}

// The native confirmation player opens a fenced child session. Only the
// parent admission identifies a line on the private switch. Never use a
// second argument to isolatedTransport here (it may carry provider headers).
export function isolatedSessionTransport(sessionId) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  const parts = typeof sessionId === "string" ? sessionId.split(":") : [];
  const [parent, kind, confirmation] = parts;
  if (
    !uuid.test(parent) ||
    !(
      parts.length === 1 ||
      (parts.length === 3 && kind === "readback" && uuid.test(confirmation))
    )
  ) {
    throw new Error("invalid_voice_session");
  }
  return (url) => openPeer(url, parent);
}

function openPeer(url, sessionId) {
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
        ...(sessionId && { sessionId }),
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
    !lines.join("\n").trim() ||
    !parts ||
    formatTime(new Date(parts[1] + "T" + parts[2] + ":00+08:00")) !== suffix
  )
    return;
  return { instructions: lines.join("\n"), tools: session.tools };
}

const pcmu = (format) => isDeepStrictEqual(format, { type: "audio/pcmu" });

// Both isolated peers echo the update, including partial updates. The Worker
// toggles create_response while collecting an answer. Only that exact patch
// can inherit the previously acknowledged instructions, tools and output.
function dialogueSession(update, first) {
  const input = update?.audio?.input;
  if (update?.type !== "realtime" || !pcmu(input?.format))
    throw Error("session_drift");
  if (pcmu(update.audio.output?.format)) return update;
  const create_response = input.turn_detection?.create_response;
  const detection = first?.audio.input.turn_detection;
  if (
    !detection ||
    typeof create_response !== "boolean" ||
    !isDeepStrictEqual(update, {
      type: "realtime",
      audio: {
        input: {
          format: first.audio.input.format,
          turn_detection: { ...detection, create_response },
        },
      },
    })
  )
    throw Error("session_drift");
  return first;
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
    !pcmu(session.audio?.input?.format) ||
    !pcmu(session.audio?.output?.format)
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
  listenPort = port,
}) {
  const { createProviderDouble } =
    await import("../asterisk/isolated/provider-double.mjs");
  const peer = createProviderDouble({ reply: true });
  let first, baseline;
  const state = {
    profile,
    peer,
    tools,
    outputBytes: 0,
    get content() {
      return structuredClone(baseline);
    },
    get session() {
      return structuredClone(first);
    },
  };
  let transport;
  let pending = [];
  let bytes = 0;
  const server = createServer((socket) => {
    const fail = () => {
      state.failed = true;
      pending = null;
      transport?.close();
      state.socket?.destroy();
      socket.destroy();
    };
    socket.on("error", fail);
    if (state.socket) return fail();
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
            if (state.failed) return;
            // Use the existing double's VAD and response framing. The first
            // smoke step calls the read-only knowledge tool on this wire.
            const reply = JSON.parse(data);
            if (reply.type === "response.function_call_arguments.done") {
              if (state.rewrite || reply.name !== "request_handoff")
                return fail();
              state.rewrite = {
                from: reply.name,
                to: "search_service_knowledge",
              };
              reply.name = state.rewrite.to;
              reply.arguments = JSON.stringify({ query: "如何查詢服務時間？" });
              data = JSON.stringify(reply);
            }
            if (reply.type === "response.output_audio.delta") {
              state.outputBytes += Buffer.from(reply.delta, "base64").length;
              if (cutReturn) return;
            }
            if (reply.type === "session.created") state.id = reply.session.id;
            if (reply.type === "session.updated") {
              try {
                const session = dialogueSession(reply.session, first);
                const content = sessionContent(session, formatTime);
                if (
                  !content ||
                  !sessionProfile({ ...state, session }) ||
                  (baseline && !isDeepStrictEqual(content, baseline))
                )
                  return fail();
                first ??= session;
                baseline ??= content;
              } catch {
                return fail();
              }
            }
            tools.hook("message", data);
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
        fail();
      }
    });
  });
  server.listen(listenPort, host);
  await once(server, "listening");
  return {
    port: server.address().port,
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
  listenPort = port,
  hasDisclosure,
}) {
  if (typeof hasDisclosure !== "function")
    throw Error("missing_disclosure_observer");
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
  // A DTMF response may win before the separate speech-consent connection
  // opens. Neither socket order nor the model or instructions identify it.
  // This peer has no booking corpus and contributes no business observations.
  const consent = await startProviderPeer({
    port: 0,
    clips: [],
    script: {},
    now,
    onNote: () => {},
  }).catch(async (error) => {
    await peer.close();
    throw error;
  });
  const sockets = new Map();
  const tools = { events: [], failures: [] };
  const state = { tools, notes, ready: false };
  const fail = () => {
    state.failed = true;
    state.ready = false;
    for (const socket of sockets.keys()) socket.destroy();
  };
  const server = createServer((socket) => {
    if (state.failed) return socket.destroy();
    // Freeze the role at accept, including if hello or the update is delayed.
    let early;
    try {
      early = hasDisclosure() !== true;
    } catch {
      fail();
      return socket.destroy();
    }
    if (early && state.opened) {
      fail();
      return socket.destroy();
    }
    sockets.set(socket, null);
    const collector = makeTools();
    const observe = (direction, frame) => {
      const at = collector.events.length;
      collector.hook(direction, frame);
      if (!early) tools.events.push(...collector.events.slice(at));
      if (collector.failures.length) fail();
    };
    let ws,
      first,
      transcription = false,
      main = false;
    // The Worker may hang up while replies are still on their way to it.
    // Writing those fails, but it is the same ordinary close as below.
    socket.on("error", ({ code }) => {
      if (code !== "EPIPE") fail();
    });
    socket.once("close", () => {
      if (main) state.ready = false;
      observe("close");
      ws?.close();
      sockets.delete(socket);
    });
    createInterface({ input: socket }).on("line", (data) => {
      try {
        if (state.failed) return;
        if (!early && hasDisclosure() !== true) return fail();
        if (ws) {
          if (
            early &&
            ![
              "session.update",
              "input_audio_buffer.append",
              "input_audio_buffer.clear",
            ].includes(JSON.parse(data).type)
          )
            return fail();
          observe("sent", data);
          return ws.send(data);
        }
        const hello = JSON.parse(data);
        if (
          !key ||
          hello.key !== key ||
          !profile.matchesModel(hello.model) ||
          !profile.matchesProtocol("ga")
        )
          return fail();
        main = !early && !state.opened;
        if (!early) state.opened = true;
        ws = new WebSocket(early ? consent.url : peer.url, {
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
            if (state.failed) return;
            if (!early && hasDisclosure() !== true) return fail();
            const event = JSON.parse(frame);
            if (event.type === "session.updated") {
              const update = event.session;
              const input = update?.audio?.input;
              // openai-answer-transcript.ts uses an auxiliary input-only
              // socket. It must never become a dialogue or supply its tools.
              if (transcription) return fail();
              if (
                !early &&
                !main &&
                !first &&
                input?.turn_detection === null &&
                pcmu(input.format) &&
                input.transcription?.model &&
                isDeepStrictEqual(update, {
                  type: "realtime",
                  audio: {
                    input: {
                      format: input.format,
                      turn_detection: null,
                      transcription: input.transcription,
                    },
                  },
                })
              ) {
                transcription = true;
              } else {
                const session = dialogueSession(update, first);
                checkSession(session);
                first ??= session;
                if (main && !socket.destroyed) state.ready = true;
              }
            }
            if (
              (early || !first || transcription) &&
              event.type === "response.function_call_arguments.done"
            )
              return fail();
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
    server.listen(listenPort, host);
    await once(server, "listening");
  } catch (error) {
    await Promise.all([peer.close(), consent.close()]);
    throw error;
  }
  return {
    port: server.address().port,
    state,
    open: () => sockets.size + peer.open() + consent.open(),
    async close() {
      // Closing the WebSocket server can resolve before the upgraded sockets'
      // close handlers. Wait for both sides before reporting cleanup.
      const closed = [
        ...sockets.keys(),
        ...[...peer.sessions, ...consent.sessions]
          .filter((session) => !session.closed)
          .map((session) => session.connection.socket),
      ].map(
        (socket) => new Promise((resolve) => socket.once("close", resolve)),
      );
      for (const socket of sockets.keys()) socket.destroy();
      await Promise.all([
        ...closed,
        peer.close(),
        consent.close(),
        new Promise((resolve) => server.close(resolve)),
      ]);
    },
  };
}
