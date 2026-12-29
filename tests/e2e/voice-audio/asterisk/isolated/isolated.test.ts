import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error -- untyped harness module
import { generateConfig } from "../../sip-ua-preflight/config.mjs";
// @ts-expect-error -- untyped harness module
import { buildSip200Ok } from "../../sip-to-llm-sim/pbx-sip-ari-bridge.mjs";
import {
  buildSipAck,
  buildSipBye,
  buildSipInvite,
  encodeRtpPacket,
  parseSipMessage,
  // @ts-expect-error -- untyped harness module
} from "../../sip-to-llm-sim/sip-rtp-ua.mjs";
// @ts-expect-error -- untyped harness module
import { frameReader, startAriRelay } from "./ari-relay.mjs";
// @ts-expect-error -- untyped harness module
import { CALLER_HZ, hangupCause, readCapture } from "./capture.mjs";
import {
  redirectGoogleIdentity,
  startIdentityServer,
  // @ts-expect-error -- untyped harness module
} from "./google-identity.mjs";
import {
  createProviderDouble,
  REPLY_FRAMES,
  REPLY_HZ,
  tone,
  // @ts-expect-error -- untyped harness module
} from "./provider-double.mjs";
// @ts-expect-error -- untyped harness module
import { amendTemplate, ENTITY_ID, prepareStaging } from "./staging.mjs";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An unmasked server frame, as Asterisk sends them. */
function frame(payload: string, { opcode = 1, final = true } = {}) {
  const body = Buffer.from(payload);
  const head =
    body.length < 126
      ? Buffer.from([0, body.length])
      : Buffer.from([0, 126, body.length >> 8, body.length & 0xff]);
  head[0] = (final ? 0x80 : 0) | opcode;
  return Buffer.concat([head, body]);
}

describe("frameReader", () => {
  test("finds the same frames however the stream is cut", () => {
    const stream = Buffer.concat([
      frame("short"),
      frame("x".repeat(400)),
      frame("", { opcode: 8 }),
    ]);
    for (const size of [1, 3, stream.length]) {
      const seen: [number, string][] = [];
      const read = frameReader(
        ({ opcode, payload }: { opcode: number; payload: Buffer }) =>
          seen.push([opcode, payload.toString()]),
      );
      for (let at = 0; at < stream.length; at += size) {
        read(stream.subarray(at, at + size));
      }
      expect(seen).toEqual([
        [1, "short"],
        [1, "x".repeat(400)],
        [8, ""],
      ]);
    }
  });
});

describe("startAriRelay", () => {
  const UPGRADE = "HTTP/1.1 101 Switching Protocols\r\n\r\n";

  async function relayTo(answer: (socket: Socket, request: string) => void) {
    const pbx: Socket[] = [];
    const server = createServer((socket) => {
      pbx.push(socket);
      socket.on("error", () => {});
      socket.once("data", (chunk) => answer(socket, chunk.toString("latin1")));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => {
      for (const socket of pbx) socket.destroy();
      server.close();
    });
    const events: string[] = [];
    const gaps: string[] = [];
    const media: object[] = [];
    const relay = await startAriRelay({
      port: 0,
      target: (server.address() as AddressInfo).port,
      onEvent: (event: string) => events.push(event),
      onGap: (reason: string) => gaps.push(reason),
      onMediaText: (message: object) => media.push(message),
    });
    cleanups.push(() => relay.close());
    const worker = connect(relay.port, "127.0.0.1");
    cleanups.push(() => worker.destroy());
    const received: Buffer[] = [];
    worker.on("data", (chunk) => received.push(chunk));
    worker.on("error", () => {});
    return { pbx, events, gaps, media, relay, worker, received };
  }

  test("copies events, and keeps reading after the Worker closes", async () => {
    const { pbx, events, gaps, relay, worker, received } = await relayTo(
      (socket) => {
        socket.write(UPGRADE);
        socket.write(frame('{"n":', { final: false }));
        socket.write(frame("1}", { opcode: 0 }));
      },
    );
    worker.write("GET /ari/events?app=a&subscribeAll=true HTTP/1.1\r\n\r\n");
    await relay.connected;
    await vi.waitFor(() => expect(events).toEqual(['{"n":1}']));
    await vi.waitFor(() =>
      expect(Buffer.concat(received)).toEqual(
        Buffer.concat([
          Buffer.from(UPGRADE),
          frame('{"n":', { final: false }),
          frame("1}", { opcode: 0 }),
        ]),
      ),
    );

    const ended = once(worker, "end");
    worker.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
    await ended;
    pbx[0]!.write(frame('{"n":2}'));
    await vi.waitFor(() => expect(events).toEqual(['{"n":1}', '{"n":2}']));
    expect(gaps).toEqual([]);

    pbx[0]!.destroy();
    await vi.waitFor(() => expect(gaps).toEqual(["pbx_closed"]));
  });

  test("reports a stream that would lose events", async () => {
    const { gaps, relay, worker } = await relayTo((socket) =>
      socket.write(UPGRADE),
    );
    worker.write("GET /ari/events?app=a HTTP/1.1\r\n\r\n");
    await relay.connected;
    expect(gaps).toEqual(["no_subscribe_all"]);
  });

  test("copies a media socket's text from both sides, and no audio", async () => {
    const seen: Buffer[] = [];
    const answer = Buffer.concat([
      Buffer.from(UPGRADE),
      frame("MEDIA_START x"),
      frame("audio", { opcode: 2 }),
    ]);
    const { events, gaps, media, worker, received } = await relayTo(
      (socket) => {
        socket.on("data", (chunk) => seen.push(chunk));
        socket.write(answer);
      },
    );
    worker.write("GET /media/abc HTTP/1.1\r\n\r\n");
    await vi.waitFor(() => expect(Buffer.concat(received)).toEqual(answer));

    // "HANGUP" as a client sends it, masked with 1, 2, 3, 4.
    const masked = Buffer.from("HANGUP").map(
      (byte, at) => byte ^ ((at % 4) + 1),
    );
    const hangup = Buffer.concat([
      Buffer.from([0x81, 0x86, 1, 2, 3, 4]),
      masked,
    ]);
    worker.write(hangup);
    await vi.waitFor(() => expect(Buffer.concat(seen)).toEqual(hangup));
    expect(media).toEqual([
      { from: "pbx", text: "MEDIA_START x" },
      { from: "worker", text: "HANGUP" },
    ]);
    expect([events, gaps]).toEqual([[], []]);
  });

  test.each([1, 23])(
    "disables Nagle on the PBX media socket and preserves masked audio split after frame %i",
    async (split) => {
      const noDelay = vi.spyOn(Socket.prototype, "setNoDelay");
      cleanups.push(() => noDelay.mockRestore());
      const seen: Buffer[] = [];
      const { pbx, worker, received, media, events, gaps } = await relayTo(
        (socket) => {
          socket.on("data", (chunk) => seen.push(chunk));
          socket.write(UPGRADE);
        },
      );
      worker.write("GET /media/isolated HTTP/1.1\r\n\r\n");
      await vi.waitFor(() =>
        expect(Buffer.concat(received).toString()).toBe(UPGRADE),
      );
      // Check the destination and setting before audio, independent of ACK timing.
      expect(noDelay.mock.calls).toEqual([[true]]);
      expect(noDelay.mock.contexts).toEqual([
        expect.objectContaining({ remotePort: pbx[0]!.localPort }),
      ]);

      const frames = Array.from({ length: 50 }, (_, index) => {
        const mask = Buffer.from([53, 90, 47, 22]);
        const payload = Buffer.alloc(160, index).map(
          (byte, at) => byte ^ mask[at % 4]!,
        );
        return Buffer.concat([
          Buffer.from([0x82, 0xfe, 0, 160]),
          mask,
          payload,
        ]);
      });
      const first = Buffer.concat(frames.slice(0, split));
      worker.write(first);
      await vi.waitFor(() => expect(Buffer.concat(seen)).toEqual(first));
      worker.write(Buffer.concat(frames.slice(split)));
      await vi.waitFor(() =>
        expect(Buffer.concat(seen)).toEqual(Buffer.concat(frames)),
      );
      expect([media, events, gaps]).toEqual([[], [], []]);
    },
  );

  test("passes other requests through unchanged and unread", async () => {
    const request = "GET /ari/channels HTTP/1.1\r\nHost: pbx\r\n\r\nbody";
    const seen: string[] = [];
    const { events, gaps, media, worker, received } = await relayTo(
      (socket, text) => {
        seen.push(text);
        socket.on("data", (chunk) => seen.push(chunk.toString("latin1")));
        socket.end("HTTP/1.1 200 OK\r\n\r\n[]");
      },
    );
    const closed = once(worker, "close");
    worker.write(request);
    await closed;
    expect(seen.join("")).toBe(request);
    expect(Buffer.concat(received).toString()).toBe(
      "HTTP/1.1 200 OK\r\n\r\n[]",
    );
    expect([events, gaps, media]).toEqual([[], [], []]);
  });
});

describe("the identity stand-in", () => {
  const METADATA =
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
  const KEYS = "https://www.googleapis.com/oauth2/v3/certs";

  test("serves a signed token and its key at the two Google URLs only", async () => {
    const server = await startIdentityServer({
      port: 0,
      email: "worker@isolated.invalid",
    });
    cleanups.push(() => server.close());
    const requested: string[] = [];
    const redirected = redirectGoogleIdentity(
      (input: string, init?: object) => {
        requested.push(input);
        return input.startsWith(server.origin) ? fetch(input, init) : undefined;
      },
      server.origin,
    );

    const headers = { "metadata-flavor": "Google" };
    const url = `${METADATA}?audience=http%3A%2F%2Fapi`;
    const token = await (await redirected(url, { headers })).text();
    const { keys } = await (await redirected(KEYS)).json();
    const [head, body, signature] = token.split(".");
    expect(
      verify(
        "sha256",
        Buffer.from(`${head}.${body}`),
        createPublicKey({ key: keys[0], format: "jwk" }),
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(body, "base64url").toString())).toMatchObject(
      {
        iss: "https://accounts.google.com",
        aud: "http://api",
        email: "worker@isolated.invalid",
      },
    );

    expect((await redirected(url)).status).toBe(404);
    for (const other of [`${KEYS}?x=1`, `${METADATA}x`, "http://api/health"]) {
      redirected(other);
      expect(requested.at(-1)).toBe(other);
    }
  });
});

describe("createProviderDouble", () => {
  type Event = { type: string; delta?: string; name?: string };
  const FRAME = 160;

  async function converse(reply: boolean, audio: Buffer) {
    const provider = createProviderDouble({ reply });
    const socket = provider.transportFactory();
    const events: Event[] = [];
    socket.addEventListener("message", ({ data }: { data: string }) =>
      events.push(JSON.parse(data)),
    );
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    for (let at = 0; at < audio.length; at += FRAME) {
      socket.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: audio.subarray(at, at + FRAME).toString("base64"),
        }),
      );
    }
    await settle();
    if (events.some(({ name }) => name === "request_handoff")) {
      const output = JSON.stringify({ outcome: "accepted" });
      const item = { type: "function_call_output", output };
      socket.send(JSON.stringify({ type: "conversation.item.create", item }));
      socket.send(JSON.stringify({ type: "response.create" }));
      await settle();
    }
    const open = provider.stats().open;
    socket.close();
    const returned = events
      .filter(({ type }) => type === "response.output_audio.delta")
      .reduce(
        (sum, { delta }) => sum + Buffer.from(delta!, "base64").length,
        0,
      );
    return { events, returned, open, stats: provider.stats() };
  }
  const silence = (frames: number) => Buffer.alloc(frames * FRAME, 0xff);
  const turn = Buffer.concat([tone(650, 10), silence(20)]);

  test("asks for an agent once per call, then speaks", async () => {
    const { events, returned, open, stats } = await converse(
      true,
      Buffer.concat([turn, turn]),
    );
    expect(
      events.filter(({ name }) => name === "request_handoff"),
    ).toHaveLength(1);
    expect(returned).toBe(REPLY_FRAMES * FRAME);
    expect(open).toBe(1);
    expect(stats).toEqual({
      opened: 1,
      inputBytes: 2 * turn.length,
      toolResults: ["accepted"],
      replies: 1,
      open: 0,
    });
  });

  test("without a reply it does the same turn but returns no audio", async () => {
    const { returned, stats } = await converse(false, turn);
    expect(returned).toBe(0);
    expect(stats).toMatchObject({ toolResults: ["accepted"], replies: 1 });
  });

  test("silence from the caller leads to nothing", async () => {
    const { events, stats } = await converse(true, silence(40));
    expect(events.map(({ type }) => type)).toEqual(["session.created"]);
    expect(stats).toMatchObject({ toolResults: [], replies: 0 });
  });
});

describe("readCapture", () => {
  const UA = 15061;
  const PBX = 15060;
  type Datagram = [atMs: number, from: number, to: number, payload: Buffer];

  function pcap(datagrams: Datagram[]) {
    const header = Buffer.alloc(24);
    header.writeUInt32LE(0xa1b2c3d4, 0);
    header.writeUInt32LE(1, 20);
    const records = datagrams.map(([atMs, from, to, payload]) => {
      const frame = Buffer.alloc(42);
      frame.writeUInt16BE(0x0800, 12);
      frame[14] = 0x45;
      frame[23] = 17;
      frame.writeUInt32BE(0x7f000001, 26);
      frame.writeUInt32BE(0x7f000001, 30);
      frame.writeUInt16BE(from, 34);
      frame.writeUInt16BE(to, 36);
      frame.writeUInt16BE(8 + payload.length, 38);
      const record = Buffer.alloc(16);
      record.writeUInt32LE(1000 + Math.floor(atMs / 1000), 0);
      record.writeUInt32LE((atMs % 1000) * 1000, 4);
      record.writeUInt32LE(frame.length + payload.length, 8);
      record.writeUInt32LE(frame.length + payload.length, 12);
      return Buffer.concat([record, frame, payload]);
    });
    return Buffer.concat([header, ...records]);
  }

  function call({ reply, reason = "" }: { reply: boolean; reason?: string }) {
    const party = {
      targetHost: "127.0.0.1",
      targetPort: PBX,
      localHost: "127.0.0.1",
      localSipPort: UA,
      localRtpPort: 16000,
      fromUser: "synthetic-caller",
      toUser: "media-spike",
      callId: "synthetic-call",
      branch: "z9hG4bK1",
      tag: "a",
      fromTag: "a",
      toTag: "b",
    };
    const invite = buildSipInvite(party);
    const answer = buildSip200Ok(parseSipMessage(invite), {
      localHost: "127.0.0.1",
      localSipPort: PBX,
      localRtpPort: 16010,
      toTag: "b",
    });
    const bye = buildSipBye(party).replace(
      "Content-Length",
      `${reason}Content-Length`,
    );
    const rtp = (ssrc: number, at: number, index: number, clip: Buffer) =>
      encodeRtpPacket({
        sequenceNumber: index,
        // The PBX sends nothing while it has no audio, then marks the next packet.
        timestamp: (index + (index >= 5 ? at : 0)) * FRAME,
        ssrc,
        payload: clip.subarray(index * FRAME, (index + 1) * FRAME),
        marker: index === 5 && at > 0,
      });
    const FRAME = 160;
    const datagrams: Datagram[] = [
      [0, UA, PBX, Buffer.from(invite)],
      [10, PBX, UA, Buffer.from(answer)],
      [12, UA, PBX, Buffer.from(buildSipAck(party))],
      [1000, UA, PBX, Buffer.from(bye)],
      [
        1001,
        PBX,
        UA,
        Buffer.from(
          `SIP/2.0 200 OK\r\nCall-ID: synthetic-call\r\nCSeq: 2 BYE\r\n\r\n`,
        ),
      ],
    ];
    for (let index = 0; index < 10; index += 1) {
      const callerClip = tone(CALLER_HZ, 10);
      datagrams.push([
        20 + index * 20,
        16000,
        16010,
        rtp(1, 0, index, callerClip),
      ]);
      if (!reply) continue;
      const pause = index >= 5 ? 15 : 0;
      datagrams.push([
        25 + (index + pause) * 20,
        16010,
        16000,
        rtp(2, 15, index, tone(REPLY_HZ, 10)),
      ]);
    }
    return pcap(datagrams.sort((a, b) => a[0] - b[0]));
  }

  test("reads both directions, and a pause of the PBX is not loss", () => {
    const { callId, inviteMs, answeredMs, endedMs, uaToPbx, pbxToUa } =
      readCapture(call({ reply: true }));
    expect(callId).toBe("synthetic-call");
    expect([answeredMs - inviteMs, endedMs - inviteMs]).toEqual([10, 1000]);
    const clean = { packets: 10, payloadBytes: 1600, lostPackets: 0 };
    expect(uaToPbx.counters).toMatchObject({
      ...clean,
      pauses: 0,
      callerToneFrames: 10,
      replyToneFrames: 0,
    });
    expect(pbxToUa.counters).toMatchObject({
      ...clean,
      pauses: 1,
      callerToneFrames: 0,
      replyToneFrames: 10,
    });
    expect(uaToPbx.ssrc).not.toBe(pbxToUa.ssrc);
    // The pause is silence in the track: 25 frames of 16-bit samples.
    expect(pbxToUa.wav).toHaveLength(44 + 25 * 320);
  });

  test("a silent return leg has zero counters and no track", () => {
    const { pbxToUa } = readCapture(call({ reply: false }));
    expect(pbxToUa.counters).toMatchObject({ packets: 0, payloadBytes: 0 });
    expect([pbxToUa.ssrc, pbxToUa.wav]).toEqual([undefined, undefined]);
  });

  test("takes the hangup cause from the BYE", () => {
    const reason = 'Reason: Q.850;cause=31;text="Normal"\r\n';
    expect(readCapture(call({ reply: true })).hangupCause).toBe(16);
    expect(readCapture(call({ reply: true, reason })).hangupCause).toBe(31);
    expect(hangupCause('SIP;cause=200, Q.850 ;text="x" ;cause=41')).toBe(41);
    expect(hangupCause("SIP;cause=200")).toBe(16);
  });
});

describe("prepareStaging", () => {
  function stage() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "isolated-staging-")));
    cleanups.push(() => rmSync(root, { recursive: true }));
    vi.stubEnv("VOICE_SPIKE_ARI_PASSWORD", "synthetic-password");
    cleanups.push(() => vi.unstubAllEnvs());
    // The package layout only: empty of binaries, but the right names.
    const { requiredFiles, libraryLinks } = generateConfig(root);
    for (const file of requiredFiles) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "fixture", { mode: 0o755 });
    }
    for (const [file, target] of Object.entries(libraryLinks)) {
      symlinkSync(target as string, join(root, file));
    }
    return root;
  }
  const read = (root: string, file: string) =>
    readFileSync(join(root, "etc", file), "utf8");

  test("passes the dialled number and the caller to the Worker", () => {
    const root = stage();
    prepareStaging(root, { dnis: "886200000001" });
    expect(read(root, "extensions.conf")).toContain(
      "Stasis(media-spike,886200000001,${CALLERID(num)})",
    );
    expect(read(root, "asterisk.conf")).toContain(`entityid=${ENTITY_ID}\n`);
    expect(read(root, "modules.conf")).not.toContain("noload=res_srtp.so");
    // ARI lists stored recordings from here, and fails when it is missing.
    expect(readdirSync(join(root, "spool/recording"))).toEqual([]);
  });

  test("leaves a named module out", () => {
    const root = stage();
    prepareStaging(root, { dnis: "886200000001", noload: ["res_srtp.so"] });
    expect(read(root, "modules.conf")).toContain(
      "autoload=yes\nnoload=res_srtp.so\n",
    );
  });

  test("refuses values that could change another setting", () => {
    const root = stage();
    for (const dnis of ["", "12", "1".repeat(43), "123)", "123\n"]) {
      expect(() => prepareStaging(root, { dnis })).toThrow("Invalid synthetic");
    }
    expect(() =>
      prepareStaging(root, { dnis: "123", noload: ["a.so\nload=b.so"] }),
    ).toThrow("Invalid module name");
  });

  test("a template that no longer matches is an error", () => {
    expect(amendTemplate("a=1\n", "a=1", "a=2")).toBe("a=2\n");
    for (const text of ["b=1", "a=1 a=1"]) {
      expect(() => amendTemplate(text, "a=1", "a=2")).toThrow("Unexpected");
    }
  });
});

test("verify_pbx.py refuses a package that is not the pinned one", () => {
  const root = mkdtempSync(join(tmpdir(), "isolated-package-"));
  cleanups.push(() => rmSync(root, { recursive: true }));
  const file = join(root, "drts-pbx.tar.gz");
  writeFileSync(file, "not the package");
  const script = join(import.meta.dirname, "verify_pbx.py");
  const { status, stderr } = spawnSync("python3", ["-B", script, file], {
    encoding: "utf8",
  });
  expect(status).toBe(1);
  expect(stderr).toBe(
    "PBX package refused: PBX package archive size mismatch\n",
  );
});
