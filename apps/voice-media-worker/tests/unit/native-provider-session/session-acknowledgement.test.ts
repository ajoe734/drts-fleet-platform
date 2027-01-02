import { createHash } from "node:crypto";
import {
  VOICE_AGENT_TOOL_NAMES,
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
} from "@drts/contracts";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  composeNativeVoiceDuplexSessionFactoryForProvider,
  createCloudRunRegionReader,
  createRuntimeHostedNativeVoiceAccess,
  type NativeVoiceProviderKind,
} from "../../../src/dialogue/dialogue-provider-composition";
import type { VoiceMediaOutputFence } from "../../../src/media/output-fence";
import { formatTaipeiCurrentTimeContext } from "../../../src/providers/native-voice/current-time-context";
import { subscribeNativeProviderObservation } from "../../../src/providers/native-voice/hosted-native-websocket";
import type {
  NativeProviderObservation,
  NativeProviderSessionObservation,
} from "../../../src/providers/native-voice/native-provider-observation";
// @ts-expect-error -- untyped harness module
import { manifestSha256 } from "../../../../../tests/e2e/voice-audio/evidence/format.mjs";
import { MemorySocket } from "../../../../../tests/unit/voice-w7-provider-wire-20261212/memory";

type Json = Record<string, any>;

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");
const BASELINE = VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n");
const TOKEN = "synthetic-credential";
const PROJECT = "offline-project";
const OPENAI = "openai_realtime";
const GEMINI = "gemini_live";
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function observe() {
  const events: NativeProviderObservation[] = [];
  const sessions: NativeProviderSessionObservation[] = [];
  const stop = subscribeNativeProviderObservation(
    (event) => void events.push(event),
    (session) => void sessions.push(session),
  );
  onTestFinished(stop);
  return { events, sessions, stop };
}

/** `null` keeps the reader that the composition uses by itself. */
type Region = (() => Promise<string | undefined>) | null;

/** The Worker's own composition, access check, transport and session. Only
 * the WebSocket and the platform's region are replaced. */
function compose(
  provider: NativeVoiceProviderKind,
  platformRegion: Region = async () => "us-central1",
  dial: (endpoint: string) => string | undefined = (endpoint) => endpoint,
) {
  const env = {
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
    VOICE_NATIVE_PROVIDER: provider,
    VOICE_NATIVE_REALTIME_API_KEY: TOKEN,
    VOICE_NATIVE_GEMINI_PROJECT: PROJECT,
    VOICE_NATIVE_GEMINI_LOCATION: "europe-west4",
    VOICE_NATIVE_GEMINI_ACCESS_TOKEN: TOKEN,
  };
  const sockets: MemorySocket[] = [];
  vi.stubGlobal(
    "WebSocket",
    class extends MemorySocket {
      readonly url: string | undefined;
      constructor(endpoint: string) {
        super();
        this.url = dial(endpoint);
        sockets.push(this);
      }
    },
  );
  const revoke = new AbortController();
  onTestFinished(() => revoke.abort());
  const create = composeNativeVoiceDuplexSessionFactoryForProvider(provider, {
    env,
    hostedAccess: createRuntimeHostedNativeVoiceAccess(env, revoke.signal)!,
    ...(platformRegion ? { platformRegion } : {}),
  })!;
  const session = create("session", {} as VoiceMediaOutputFence, ["sms_otp"]);
  onTestFinished(() => session.terminate());
  return { session, sockets };
}

const sent = (socket: MemorySocket): Json[] =>
  socket.sent.map((frame) => JSON.parse(frame));
let serverEvents = 0;
const created = () => ({
  type: "session.created",
  event_id: `server-${++serverEvents}`,
  session: { type: "realtime", id: "session", model: "gpt-realtime" },
});
/** The documented reply: the session as the provider now has it. */
const updated = (session: Json) => ({
  type: "session.updated",
  event_id: `server-${++serverEvents}`,
  session: { object: "realtime.session", id: "session", ...session },
});

async function connectOpenAi(
  change: (loaded: Json) => Json = (loaded) => loaded,
  platformRegion?: Region,
) {
  const call = compose(OPENAI, platformRegion);
  const accept = () => {
    const socket = call.sockets.at(-1)!;
    socket.open();
    socket.frame(created());
    const update = sent(socket)[0]!.session as Json;
    socket.frame(updated(change({ model: "gpt-realtime", ...update })));
    return socket;
  };
  const connected = call.session.connect();
  const socket = accept();
  await connected;
  await settle();
  return { ...call, socket, accept };
}

async function connectGemini(dial?: (endpoint: string) => string | undefined) {
  const call = compose(GEMINI, undefined, dial);
  const accept = () => {
    const socket = call.sockets.at(-1)!;
    socket.open();
    socket.frame({ setupComplete: {} });
    return socket;
  };
  const connected = call.session.connect();
  const socket = accept();
  await connected;
  return { ...call, socket, accept };
}

const openAiCall = (id: string) => ({
  type: "response.function_call_arguments.done",
  event_id: `done-${id}`,
  response_id: "response",
  item_id: `item-${id}`,
  output_index: 0,
  call_id: id,
  name: "list_bookings",
  arguments: "{}",
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("OpenAI", () => {
  it("reports what session.updated says is loaded, bound to the connection of the tool pair", async () => {
    const { events, sessions } = observe();
    const { socket } = await connectOpenAi();
    socket.frame(openAiCall("call"));

    const { instructions, tools } = sent(socket)[0]!.session as Json;
    expect(sessions).toStrictEqual([
      {
        provider: "openai",
        connection_sha256: events[0]!.connection_sha256,
        after_sequence: 1,
        acknowledgement: "session.updated",
        endpoint_host: "api.openai.com",
        protocol: "ga",
        model: "gpt-realtime",
        region: "us-central1",
        region_source: "worker_platform",
        instructions_kind: "main_dialogue",
        baseline_instructions_sha256: sha256(BASELINE),
        appended_instructions_chars:
          1 + formatTaipeiCurrentTimeContext(new Date()).length,
        instructions_sha256: sha256(instructions),
        tool_names: VOICE_AGENT_TOOL_NAMES,
        // The definition which the compose readback uses for its pinned value.
        tool_schema_sha256: manifestSha256(
          tools.map(({ name, description, parameters }: Json) => ({
            name,
            description,
            parameters,
          })),
        ),
      },
    ]);
    expect(Object.isFrozen(sessions[0])).toBe(true);
    expect(Object.isFrozen(sessions[0]!.tool_names)).toBe(true);
    const pair = events.find((e) => e.event_type === "arguments_complete")!;
    expect(pair.connection_sha256).toBe(sessions[0]!.connection_sha256);
    expect(pair.sequence).toBeGreaterThan(sessions[0]!.after_sequence);
  });

  it("reports the provider's values where they differ from the request", async () => {
    const { sessions } = observe();
    const loaded = async (change: (session: Json) => Json) => {
      await connectOpenAi(change);
      return sessions.at(-1)!;
    };
    const asSent = await loaded((session) => session);

    const parameters = await loaded((session) => {
      const copy = structuredClone(session);
      copy.tools[3].parameters.properties = {};
      return copy;
    });
    expect(parameters.tool_names).toEqual(asSent.tool_names);
    expect(parameters.tool_schema_sha256).not.toBe(asSent.tool_schema_sha256);

    const fewer = await loaded((session) => ({
      ...session,
      tools: session.tools.slice(1),
    }));
    expect(fewer.tool_names).toEqual(VOICE_AGENT_TOOL_NAMES.slice(1));

    const unknown = await loaded((session) => ({
      ...session,
      tools: [...session.tools, { ...session.tools[0], name: "private-tool" }],
    }));
    expect(unknown).not.toHaveProperty("tool_names");
    expect(unknown).not.toHaveProperty("tool_schema_sha256");

    expect(
      await loaded((session) => ({ ...session, model: "gpt-realtime-other" })),
    ).toMatchObject({ model: "gpt-realtime-other" });

    const appended = await loaded((session) => ({
      ...session,
      instructions: session.instructions + "extra",
    }));
    expect(appended.appended_instructions_chars).toBe(
      asSent.appended_instructions_chars! + 5,
    );

    const replaced = await loaded((session) => ({
      ...session,
      instructions: "You are a helpful assistant.",
    }));
    expect(replaced.instructions_kind).toBe("other");
    expect(replaced).not.toHaveProperty("baseline_instructions_sha256");
    expect(replaced).not.toHaveProperty("instructions_sha256");
  });

  it("leaves out what the reply leaves out", async () => {
    const { sessions } = observe();
    await connectOpenAi(() => ({}));
    expect(sessions).toStrictEqual([
      {
        provider: "openai",
        connection_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        after_sequence: 1,
        acknowledgement: "session.updated",
        endpoint_host: "api.openai.com",
        region: "us-central1",
        region_source: "worker_platform",
      },
    ]);
  });

  it("has no record without an acknowledgement of this connection's own update", async () => {
    const { events, sessions } = observe();
    const { session, sockets } = compose(OPENAI);
    const connected = session.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.frame(created());
    await connected;
    socket.frame({
      type: "error",
      event_id: "refused",
      error: { type: "invalid_request_error", message: "private detail" },
    });
    socket.frame(openAiCall("call"));
    await settle();
    expect(events.map((e) => e.event_type)).toEqual([
      "provider_connected",
      "arguments_complete",
    ]);
    expect(sessions).toEqual([]);

    const update = sent(socket)[0]!.session as Json;
    socket.frame(updated(update));
    // Answers no update of this socket.
    socket.frame(updated(update));
    await settle();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.after_sequence).toBe(2);
  });

  it("records a later update of the same connection again", async () => {
    const { events, sessions } = observe();
    const { session, socket } = await connectOpenAi();
    socket.frame(openAiCall("call"));
    const hold = new AbortController();
    session.beginConfirmationInput!(hold.signal);
    hold.abort();
    const updates = sent(socket).filter((f) => f.type === "session.update");
    expect(updates).toHaveLength(3);
    const loaded = { model: "gpt-realtime", ...updates[0]!.session };
    socket.frame(updated({ ...loaded, ...updates[1]!.session }));
    socket.frame(updated({ ...loaded, ...updates[2]!.session }));
    await settle();
    expect(sessions.map((s) => s.after_sequence)).toEqual([1, 2, 2]);
    expect(new Set(sessions.map((s) => s.tool_schema_sha256)).size).toBe(1);
    expect(new Set(sessions.map((s) => s.connection_sha256))).toEqual(
      new Set([events[0]!.connection_sha256]),
    );
  });

  it("keeps the baseline digest when a reconnect rolls the clock over", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T15:59Z") });
    const { events, sessions } = observe();
    const { session, accept } = await connectOpenAi();
    vi.setSystemTime(new Date("2026-12-31T16:01Z"));
    const again = session.reconnect();
    accept();
    await again;
    await settle();
    const [first, second] = sessions;
    expect(sessions).toHaveLength(2);
    expect(second!.connection_sha256).not.toBe(first!.connection_sha256);
    expect(sessions.map((s) => s.connection_sha256)).toEqual(
      events
        .filter((e) => e.event_type === "provider_connected")
        .map((e) => e.connection_sha256),
    );
    expect(second!.instructions_sha256).not.toBe(first!.instructions_sha256);
    for (const field of [
      "baseline_instructions_sha256",
      "appended_instructions_chars",
      "tool_schema_sha256",
    ] as const)
      expect(second![field]).toBe(first![field]);
  });
});

describe("Gemini", () => {
  it("reports the setup frame that this socket sent and the provider accepted", async () => {
    const { events, sessions } = observe();
    const { socket } = await connectGemini();
    const { setup } = sent(socket)[0]!;
    expect(sessions).toStrictEqual([
      {
        provider: "gemini_vertex",
        connection_sha256: events[0]!.connection_sha256,
        after_sequence: 1,
        acknowledgement: "setupComplete",
        endpoint_host: "europe-west4-aiplatform.googleapis.com",
        protocol: "v1beta1",
        model: "gemini-live-2.5-flash-native-audio",
        region: "europe-west4",
        region_source: "provider_endpoint",
        instructions_kind: "main_dialogue",
        baseline_instructions_sha256: sha256(BASELINE),
        appended_instructions_chars:
          1 + formatTaipeiCurrentTimeContext(new Date()).length,
        instructions_sha256: sha256(setup.systemInstruction.parts[0].text),
        tool_names: VOICE_AGENT_TOOL_NAMES,
        tool_schema_sha256: manifestSha256(
          setup.tools[0].functionDeclarations.map(
            ({ name, description, parametersJsonSchema }: Json) => ({
              name,
              description,
              parameters: parametersJsonSchema,
            }),
          ),
        ),
      },
    ]);
    socket.frame({ setupComplete: {} });
    expect(sessions).toHaveLength(1);
  });

  it("has no record until setupComplete, or if the provider closes first", async () => {
    const { events, sessions } = observe();
    const { session, sockets } = compose(GEMINI);
    const connected = session.connect();
    sockets[0]!.open();
    sockets[0]!.frame({ serverContent: {} });
    sockets[0]!.close();
    await expect(connected).rejects.toThrow();
    expect(events.at(-1)?.event_type).toBe("provider_disconnected");
    expect(sessions).toEqual([]);
  });

  it.each([
    ["another host", () => "ws://127.0.0.1:4010/", "127.0.0.1:4010"],
    [
      "another version of the endpoint",
      (endpoint: string) => endpoint.replace("v1beta1", "v1"),
      "europe-west4-aiplatform.googleapis.com",
    ],
    ["an unknown address", () => undefined, undefined],
  ])(
    "claims no endpoint protocol or region for a socket on %s",
    async (_name, dial, host) => {
      const { sessions } = observe();
      await connectGemini(dial);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.endpoint_host).toBe(host);
      for (const field of ["protocol", "region", "region_source"])
        expect(sessions[0]).not.toHaveProperty(field);
    },
  );

  it("gives the same tool digest as OpenAI for the same catalog", async () => {
    const { sessions } = observe();
    await connectGemini();
    await connectOpenAi();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.tool_schema_sha256).toBe(
      sessions[1]!.tool_schema_sha256,
    );
  });

  it("never derives anything from the booking that a confirmation quotes", async () => {
    const { sessions } = observe();
    const { session, sockets } = await connectGemini();
    const instructions = "臺北市信義區市府路1號 0912345678";
    session.requestConfirmationDecision!(
      { requestId: "request", audio: new Uint8Array(160), instructions },
      new AbortController().signal,
    );
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    sockets[1]!.frame({ setupComplete: {} });
    const isolated = sessions[1]!;
    expect(isolated.connection_sha256).not.toBe(sessions[0]!.connection_sha256);
    expect(isolated).toStrictEqual({
      provider: "gemini_vertex",
      connection_sha256: isolated.connection_sha256,
      after_sequence: 1,
      acknowledgement: "setupComplete",
      endpoint_host: "europe-west4-aiplatform.googleapis.com",
      protocol: "v1beta1",
      model: "gemini-live-2.5-flash-native-audio",
      region: "europe-west4",
      region_source: "provider_endpoint",
      instructions_kind: "other",
      tool_names: ["respond_to_confirmation"],
      tool_schema_sha256: isolated.tool_schema_sha256,
    });
    const text = JSON.stringify(sessions);
    for (const secret of [
      instructions,
      sha256(instructions),
      TOKEN,
      PROJECT,
      VOICE_BASELINE_SYSTEM_INSTRUCTIONS[0]!,
    ])
      expect(text).not.toContain(secret);
  });
});

describe("subscribers", () => {
  it.each([OPENAI, GEMINI] as const)(
    "gives a subscriber without a session observer the same %s events, and asks for no region",
    async (provider) => {
      const platformRegion = vi.fn(async () => "us-central1");
      const run = async () => {
        const call =
          provider === OPENAI
            ? await connectOpenAi(undefined, platformRegion)
            : await connectGemini();
        call.session.terminate();
      };
      const plain: NativeProviderObservation[] = [];
      const stop = subscribeNativeProviderObservation(
        (event) => void plain.push(event),
      );
      await run();
      stop();
      expect(platformRegion).not.toHaveBeenCalled();

      const { events, sessions } = observe();
      await run();
      expect(sessions).toHaveLength(1);
      const shape = (list: NativeProviderObservation[]) =>
        list.map((event) => ({ ...event, connection_sha256: "" }));
      expect(shape(events)).toEqual(shape(plain));
      expect(plain.map((e) => e.sequence)).toEqual([1, 2]);
    },
  );

  it("keeps the call and the other subscribers when a session observer fails", async () => {
    onTestFinished(
      subscribeNativeProviderObservation(
        () => undefined,
        () => {
          throw new Error("observer failure");
        },
      ),
    );
    onTestFinished(
      subscribeNativeProviderObservation(() => undefined, (async () => {
        throw new Error("async observer failure");
      }) as () => void),
    );
    const { sessions } = observe();
    const { session } = await connectOpenAi();
    expect(sessions).toHaveLength(1);
    expect(session.isConnected()).toBe(true);
  });

  it("holds the record, not the call, until the region is known, and drops it after unsubscribing", async () => {
    let answer!: (region: string) => void;
    const region = () =>
      new Promise<string>((resolve) => {
        answer = resolve;
      });
    const kept = observe();
    const left = observe();
    const { session } = await connectOpenAi(undefined, region);
    expect(session.isConnected()).toBe(true);
    expect(kept.sessions).toEqual([]);
    left.stop();
    answer("asia-east1");
    await settle();
    expect(kept.sessions).toMatchObject([{ region: "asia-east1" }]);
    expect(left.sessions).toEqual([]);
  });

  it.each([
    ["unknown", async () => undefined],
    ["refused", async () => Promise.reject(new Error("private detail"))],
  ])("leaves the region out if it is %s", async (_name, region) => {
    const { sessions } = observe();
    await connectOpenAi(undefined, region);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).not.toHaveProperty("region");
    expect(sessions[0]).not.toHaveProperty("region_source");
  });
});

describe("Cloud Run region", () => {
  const google = { "Metadata-Flavor": "Google" };
  const reply = (text: string, init: ResponseInit = { headers: google }) =>
    new Response(text, init);
  const path = "projects/123456789/regions/us-central1";

  it("reads the platform's own answer once", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => reply(path));
    const read = createCloudRunRegionReader(fetchImpl);
    expect(await read()).toBe("us-central1");
    expect(await read()).toBe("us-central1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://metadata.google.internal/computeMetadata/v1/instance/region",
      {
        headers: google,
        redirect: "error",
        signal: expect.any(AbortSignal),
      },
    );
  });

  it.each([
    ["another server", () => reply(path, {})],
    ["an error", () => reply(path, { status: 404, headers: google })],
    ["a zone", () => reply("projects/1/zones/us-central1-a")],
    ["a bare value", () => reply("us-central1")],
    ["extra text", () => reply(`${path}/private`)],
    ["nothing", () => reply("")],
    [
      "no connection",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("takes no region from %s, and asks again", async (_name, answer) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => answer())
      .mockImplementation(async () => reply(path));
    const read = createCloudRunRegionReader(fetchImpl);
    expect(await read()).toBeUndefined();
    expect(await read()).toBe("us-central1");
  });

  it("is what the Worker's composition uses for OpenAI", async () => {
    const fetchImpl = vi.fn(async () => reply("projects/1/regions/asia-east1"));
    vi.stubGlobal("fetch", fetchImpl);
    const { sessions } = observe();
    await connectOpenAi(undefined, null);
    expect(sessions).toMatchObject([{ region: "asia-east1" }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
