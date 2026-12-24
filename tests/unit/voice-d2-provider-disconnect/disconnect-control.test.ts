import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it, onTestFinished } from "vitest";
import * as nativeVoice from "../../../apps/voice-media-worker/src/providers/native-voice";
import type { NativeVoiceDuplexEvent } from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  closeObservedNativeProviderConnection,
  subscribeNativeProviderObservation,
} from "../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
import type { NativeProviderObservation } from "../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation";
import {
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  OpenAiRealtimeDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
// @ts-expect-error -- untyped harness module
import { projectToolExecutionObservation } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
// @ts-expect-error -- untyped harness module
import { requestProviderDisconnect } from "../../../tools/voice-d2-live-provider/job-runner.mjs";
// @ts-expect-error -- untyped harness module
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import {
  answerCloseRequest,
  installProviderWireObserver,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-d2-live-provider/provider-wire-observer.mjs";
// @ts-expect-error -- untyped harness module
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import {
  collect,
  fixture,
  headers,
  openAI,
  token,
  vertex,
} from "../voice-w7-provider-wire-20261212/memory";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** A real provider session on in-memory sockets, already set up. */
async function call(provider: "openai" | "gemini") {
  const { factory, url, sockets } = fixture(
    provider === "openai" ? openAI : vertex,
  );
  const session =
    provider === "openai"
      ? new OpenAiRealtimeDuplexSession(
          factory,
          url,
          token,
          DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
        )
      : new GeminiLiveDuplexSession(factory, {
          url,
          headers,
          voice: "Aoede",
          model:
            "projects/offline-project/locations/us-central1/publishers/google/models/offline-model",
        });
  onTestFinished(() => session.terminate());
  const events: NativeVoiceDuplexEvent[] = [];
  session.onEvent((event) => events.push(event));
  const accept = () => {
    const socket = sockets.at(-1)!;
    socket.open();
    socket.frame(
      provider === "openai"
        ? {
            type: "session.created",
            event_id: `created-${sockets.length}`,
            session: { type: "realtime", id: "session" },
          }
        : { setupComplete: {} },
    );
    return socket;
  };
  const connected = session.connect();
  const socket = accept();
  await connected;
  let closes = 0;
  socket.addEventListener("close", () => closes++);
  return {
    session,
    socket,
    sockets,
    accept,
    ended: () =>
      events.flatMap((event) => (event.kind === "ended" ? [event.reason] : [])),
    closes: () => closes,
  };
}

interface ProviderDisconnectRow {
  kind: string;
  closed?: boolean;
  event?: NativeProviderObservation;
}

/** The harness side of one VA-R06 run, as job-runner.mjs wires it. */
function harness(worker: { send(row: object, done: () => void): void }) {
  const bridge = createLiveObservationBridge();
  bridge.beginCase("VA-R06");
  const workerBoot = { provider_disconnect: "not_requested" };
  const api = (name: string, proposal: string, result: object) => {
    bridge.onApiObservation(
      projectToolExecutionObservation({
        requestBodyText: JSON.stringify({
          toolCall: { name, args: { proposal_ref: proposal } },
          trustedContext: {
            providerCallId: `${name}-${proposal}`,
            providerConnectionGeneration: 1,
          },
        }),
        responseBodyText: JSON.stringify({
          data: { tool: name, outcome: "ok", data: {}, ...result },
        }),
        statusCode: 201,
        elapsedMs: 1,
        sessionId: "session",
        caseId: "VA-R06",
      }),
    );
    requestProviderDisconnect({ bridge, worker, workerBoot });
  };
  return {
    bridge,
    workerBoot,
    /** One job committed with a receipt, then another proposal expired. */
    meetPreconditions() {
      const data = { operation_ref: "op-done" };
      api("prepare_booking", "", { data });
      api("respond_to_confirmation", "done", { data });
      api("respond_to_confirmation", "late", {
        outcome: "rejected",
        error_code: "PROPOSAL_EXPIRED",
      });
    },
    lifecycle: (): string[] =>
      bridge
        .getState()
        .timeline.map((event: { event_type: string }) => event.event_type)
        .filter((type: string) => /provider_disc|reconnected/.test(type)),
    verdict: (): string =>
      evaluateAllCases({
        selectedCases: ["VA-R06"],
        dryRun: false,
        provider: "gemini_live",
        events: bridge.getState().evaluationEvents,
        apiObservations: bridge.getState().apiObservations,
      })["VA-R06"].status,
  };
}

/** Joins the harness to the worker modules in this process. JSON stands in for
 * the IPC channel. */
function inProcess() {
  const requests: object[] = [];
  const h = harness({
    send(row, done) {
      requests.push(row);
      answerCloseRequest(JSON.parse(JSON.stringify(row)), {
        close: closeObservedNativeProviderConnection,
        reply: ({ closed }: ProviderDisconnectRow) =>
          (h.workerBoot.provider_disconnect = closed ? "closed" : "not_closed"),
      });
      done();
    },
  });
  onTestFinished(
    installProviderWireObserver({
      subscribe: subscribeNativeProviderObservation,
      report: (event: NativeProviderObservation) =>
        h.bridge.onProviderWireObservation(event),
    }),
  );
  return { ...h, requests };
}

it.each(["openai", "gemini"] as const)(
  "closes the %s connection VA-R06 runs on, once, and the session recovers as from a provider disconnect",
  async (provider) => {
    const h = inProcess();
    const r06 = await call(provider);
    expect(h.lifecycle()).toEqual([]);

    h.meetPreconditions();
    expect(r06.socket.readyState).toBe(3);
    expect(r06.closes()).toBe(1);
    expect(r06.ended()).toEqual(["closed_by_provider"]);
    expect(h.workerBoot.provider_disconnect).toBe("closed");
    expect(h.lifecycle()).toEqual(["provider_disconnected"]);

    const reconnected = r06.session.reconnect();
    const replacement = r06.accept();
    await reconnected;
    h.meetPreconditions();
    expect(h.requests).toHaveLength(1);
    expect(replacement.readyState).toBe(1);
    expect(h.lifecycle()).toEqual([
      "provider_disconnected",
      "session_reconnected",
    ]);
  },
);

it("closes the conversation, not the connection Gemini judges an answer on", async () => {
  const h = inProcess();
  const r06 = await call("gemini");
  const gemini = r06.session as GeminiLiveDuplexSession;
  const judge = async () => {
    const cancel = new AbortController();
    gemini.requestConfirmationDecision(
      {
        requestId: crypto.randomUUID(),
        audio: new Uint8Array(160),
        instructions: "synthetic",
      },
      cancel.signal,
    );
    const socket = r06.accept();
    await Promise.resolve();
    return { socket, cancel };
  };

  const first = await judge();
  first.cancel.abort();
  expect(first.socket.readyState).toBe(3);
  expect(h.lifecycle()).toEqual([]);

  const second = await judge();
  expect(second.socket.readyState).toBe(1);
  h.meetPreconditions();
  expect(r06.closes()).toBe(1);
  expect(r06.ended()).toEqual(["closed_by_provider"]);
  expect(h.lifecycle()).toEqual(["provider_disconnected"]);
});

it("closes only the named open connection and refuses every other name", async () => {
  const unobserved = await call("openai");
  const { events, stop } = collect();
  const other = await call("openai");
  const named = await call("gemini");
  const [otherId, namedId] = events
    .filter((event) => event.event_type === "provider_connected")
    .map((event) => event.connection_sha256) as [string, string];

  for (const unknown of ["", "0".repeat(64), "__proto__", undefined])
    expect(closeObservedNativeProviderConnection(unknown as string)).toBe(
      false,
    );
  expect(closeObservedNativeProviderConnection(namedId)).toBe(true);
  expect(closeObservedNativeProviderConnection(namedId)).toBe(false);
  expect(named.closes()).toBe(1);
  expect(
    events.filter((e) => e.event_type === "provider_disconnected"),
  ).toEqual([
    expect.objectContaining({
      connection_sha256: namedId,
      termination: "close",
    }),
  ]);

  // Without its subscriber a connection cannot be named any more, even after
  // somebody else subscribes.
  stop();
  collect();
  expect(closeObservedNativeProviderConnection(otherId)).toBe(false);
  for (const { socket, session, ended } of [unobserved, other]) {
    expect(socket.readyState).toBe(1);
    expect(session.isConnected()).toBe(true);
    expect(ended()).toEqual([]);
  }
  expect(nativeVoice).not.toHaveProperty(
    closeObservedNativeProviderConnection.name,
  );
});

it("keeps a connection closable until its last subscriber leaves", async () => {
  const first = collect();
  const second = collect();
  const { socket } = await call("openai");
  const id = second.events[0]!.connection_sha256;
  first.stop();
  expect(closeObservedNativeProviderConnection(id)).toBe(true);
  expect(socket.readyState).toBe(3);
});

it("answers only a close request", () => {
  const replies: object[] = [];
  const answer = (message: unknown) =>
    answerCloseRequest(message, {
      close: () => true,
      reply: (row: object) => replies.push(row),
    });
  for (const message of [undefined, null, "close", { kind: "other" }])
    answer(message);
  expect(replies).toEqual([]);
  answer({ kind: "close_provider_connection", connection_sha256: "a" });
  expect(replies).toEqual([
    { kind: "provider_connection_close_result", closed: true },
  ]);
});

/** Runs the real preload and the real worker module in a child, the way
 * job-runner.mjs starts the candidate. Only the socket is a stand-in. */
function spawnWorker(edit = (source: string) => source) {
  const root = mkdtempSync(join(tmpdir(), "d2-provider-disconnect-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, source: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  };
  const modules = "providers/native-voice";
  for (const name of [
    "hosted-native-websocket",
    "native-network-transport",
    "native-provider-observation",
  ]) {
    const { outputText } = ts.transpileModule(
      readFileSync(
        join(REPO_ROOT, "apps/voice-media-worker/src", modules, `${name}.ts`),
        "utf8",
      ),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      },
    );
    write(`${modules}/${name}.js`, edit(outputText));
  }
  write(
    "node_modules/@drts/contracts/index.js",
    "exports.VOICE_AGENT_TOOL_NAMES = [];",
  );
  write(
    "server.js",
    `const hosted = require("./${modules}/hosted-native-websocket.js");
    // Keeps the worker running until its connection closes.
    const alive = setInterval(() => {}, 1000);
    class Socket extends EventTarget {
      readyState = 1;
      bufferedAmount = 0;
      send() {}
      close() {
        this.readyState = 3;
        clearInterval(alive);
        process.send({ kind: "socket_closed" });
        this.dispatchEvent(new Event("close"));
      }
    }
    const target = { provider: "openai", modelId: "offline-model" };
    let socket;
    hosted.createHostedNativeVoiceTransportFactory(
      target,
      {
        expiresAt: Date.now() + 60000,
        signal: new AbortController().signal,
        allowsTarget: () => true,
      },
      function () { return (socket = new Socket()); },
    )(hosted.hostedNativeVoiceEndpoint(target), {
      Authorization: "Bearer synthetic",
    });
    socket.dispatchEvent(new Event("open"));`,
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      join(
        REPO_ROOT,
        "tools/voice-d2-live-provider/provider-wire-observer.mjs",
      ),
      join(root, "server.js"),
    ],
    {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { D2_PROVIDER_WIRE_OBSERVE: "1" },
    },
  );
  onTestFinished(() => void child.kill("SIGKILL"));
  const h = harness(child);
  const rows: string[] = [];
  const answered = new Promise<boolean>((resolve) => {
    child.on("message", (row: ProviderDisconnectRow) => {
      rows.push(row.event?.event_type ?? row.kind);
      if (row.event) h.bridge.onProviderWireObservation(row.event);
      if (row.event?.event_type === "provider_connected") h.meetPreconditions();
      if (row.kind === "provider_connection_close_result")
        resolve(row.closed === true);
    });
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", resolve);
  });
  return { ...h, rows, answered, exited };
}

it("closes the connection in a separate worker process over IPC, and that worker can still exit by itself", async () => {
  const worker = spawnWorker();
  expect(await worker.answered).toBe(true);
  expect(await worker.exited).toBe(0);
  expect(worker.rows).toEqual([
    "provider_connected",
    "provider_disconnected",
    "socket_closed",
    "provider_connection_close_result",
  ]);
  expect(worker.lifecycle()).toEqual(["provider_disconnected"]);
}, 20_000);

it("answers not closed over IPC for a candidate built before the close function", async () => {
  const worker = spawnWorker(
    (source) =>
      `${source}\ndelete exports.closeObservedNativeProviderConnection;`,
  );
  expect(await worker.answered).toBe(false);
  expect(worker.rows).toEqual([
    "provider_connected",
    "provider_connection_close_result",
  ]);
  expect(worker.lifecycle()).toEqual([]);
  expect(worker.verdict()).toBe("not_run");
}, 20_000);
