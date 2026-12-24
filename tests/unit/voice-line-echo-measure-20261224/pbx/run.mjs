// Measures known echoes through the pinned PBX, inside the network-less
// container that run-isolated.sh starts. The compiled worker's own gateway,
// ARI client, controller, media socket and readback player take each call, and
// the meter is preloaded exactly as in production:
//   node --require dist/diagnostics/line-level/register.js run.mjs ...
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

import { generateConfig } from "../../../e2e/voice-audio/sip-ua-preflight/config.mjs";

const [evidence, stage, dist, ...lines] = process.argv.slice(2);
const here = import.meta.dirname;
const root = resolve(here, "../../../..");
// The compiled worker is CommonJS, and so is the preload that patches it.
const require = createRequire(import.meta.url);
const { PbxGateway } = require(join(dist, "pbx/pbx-gateway.js"));
const { AriHttpClient } = require(join(dist, "pbx/ari-http-client.js"));
const { muLawToPcm16 } = require(join(dist, "media/audio-codec.js"));
const { createPbxConfirmationReadbackAudioPlayer } = require(
  join(dist, "server/native-confirmation-wiring.js"),
);

const ADDRESS = "127.0.0.1:18088";
const APP = "media-spike";
const password = randomBytes(24).toString("hex");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(name, test, waitMs = 15_000) {
  for (const deadline = performance.now() + waitMs; ; await sleep(10)) {
    const value = await test();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timeout: ${name}`);
  }
}

/** The committed synthetic speech, repeated, stands in for the summary. */
function summary(seconds) {
  const speech = Buffer.concat(
    ["b01-instant-booking", "g04-mall", "b03-change"].map((name) =>
      readFileSync(
        join(root, `tests/fixtures/voice-audio-e2e/seeds/${name}.ulaw`),
      ),
    ),
  );
  const pcm = muLawToPcm16(
    Uint8Array.from(
      { length: seconds * 8_000 },
      (_, i) => speech[i % speech.length],
    ),
  );
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8_000, 24);
  header.writeUInt32LE(16_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcm.buffer)]);
}

/** The worker speaks the protocol of Asterisk 22.6.0 on this leg so far. The
 * pinned 22.12.0 differs in two places, and either one ends the call:
 * - its greeting has more fields (being fixed in #4418);
 * - it answers STOP_MEDIA_BUFFERING with an error unless buffering was
 *   started. MARK_MEDIA reports the same point of the queue.
 * Only these texts are translated. The audio passes as it is. */
const toWorker = (data) =>
  typeof data === "string"
    ? data
        .replace(/ (channel_id|passthrough|unbuffered):\S+/g, "")
        .replace(
          /^MEDIA_MARK_PROCESSED (?:\w+:)?(\S+)\s*$/,
          "MEDIA_BUFFERING_COMPLETED $1",
        )
    : data;
const toPbx = (data) =>
  typeof data === "string"
    ? data.replace(/^STOP_MEDIA_BUFFERING /, "MARK_MEDIA ")
    : data;
function socketTo(url, protocol) {
  const socket = new WebSocket(url, protocol);
  socket.binaryType = "arraybuffer";
  return {
    addEventListener: (type, listener) =>
      socket.addEventListener(type, (event) =>
        listener(type === "message" ? { data: toWorker(event.data) } : {}),
      ),
    send: (data) => socket.send(toPbx(data)),
    close: (code, reason) => socket.close(code, reason),
  };
}

const lineLevel = [];
const print = console.log;
console.log = (line) => {
  lineLevel.push(JSON.parse(line).lineLevel);
  print(line);
};

/** What the leg returned, taken from the gateway without the meter. */
function listen(gateway) {
  const packets = [];
  gateway.on("audio.inbound", ({ chunk }) => {
    const pcm = muLawToPcm16(chunk);
    const mean = pcm.reduce((a, b) => a + b, 0) / pcm.length;
    const power = pcm.reduce((a, b) => a + (b - mean) ** 2, 0) / pcm.length;
    packets.push({ at: performance.now(), level: Math.sqrt(power) });
  });
  return packets;
}

async function measure(ratio, delayMs, seconds) {
  const http = `http://${ADDRESS}`;
  const credentials = { ariUsername: APP, ariPassword: password };
  let sessions = 0;
  const gateway = new PbxGateway(
    {
      stasisAppName: APP,
      carrierEndpointName: "spike-endpoint",
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: http,
      ariWsBaseUrl: `ws://${ADDRESS}`,
      ...credentials,
    },
    new AriHttpClient({ baseUrl: `${http}/ari`, ...credentials }),
    {
      admitCall: async () => ({
        sessionId: `line-${++sessions}`,
        callAuthorityToken: "synthetic",
        lineCapability: { token: "synthetic" },
      }),
    },
    (url) => socketTo(url, "media"),
    (url) => socketTo(url),
  );
  const problems = [];
  gateway.on("call.rejected", ({ reason, error }) =>
    problems.push(`${reason}: ${error}`),
  );
  let ready = 0;
  gateway.on("media.ready", () => ready++);
  gateway.on("call.media_attached", () => ready++);
  const line = listen(gateway);
  gateway.start();
  await until("ARI stream", () => gateway.status.ariConnected);
  const log = openSync(
    join(evidence, `caller-${ratio}-${delayMs}-${seconds}.log`),
    "wx",
  );
  const caller = spawn(
    "python3",
    ["-B", join(here, "echo_caller.py"), ratio, delayMs, `${seconds + 30}`],
    { stdio: ["ignore", "pipe", log] },
  );
  let exited;
  caller.once("exit", (code) => (exited = code ?? -1));
  const events = [];
  createInterface({ input: caller.stdout }).on("line", (line) => {
    // PJLIB prints a banner to stdout before its log level applies.
    if (line.startsWith("{")) events.push(JSON.parse(line));
  });
  try {
    await until("media", () => {
      if (problems.length || exited !== undefined)
        throw new Error(problems.join() || `caller exited ${exited}`);
      return ready === 2 && events.length;
    });
    await sleep(3_000); // The line on its own.
    const heard = lineLevel.length;
    const from = performance.now();
    const played = await createPbxConfirmationReadbackAudioPlayer(
      gateway,
      async () => summary(seconds),
    )(
      { sessionId: `line-${sessions}`, confirmationId: "c", text: "摘要" },
      AbortSignal.timeout((seconds + 10) * 1_000),
    );
    const marker = performance.now();
    if (!played) throw new Error("readback did not complete");
    await until("report", () => lineLevel.length > heard, 15_000);
    const audible = line.filter(({ at, level }) => at > from && level >= 64);
    return {
      markerMs: Math.round(marker - from),
      lastAudibleMs: Math.round((audible.at(-1)?.at ?? from) - from),
      audibleAfterMarker: audible.filter(({ at }) => at > marker).length,
      report: lineLevel.at(-1),
    };
  } finally {
    gateway.stop();
    // The gateway leaves the carrier channel to the PBX when it stops.
    const auth = {
      headers: {
        Authorization: `Basic ${Buffer.from(`${APP}:${password}`).toString("base64")}`,
      },
    };
    for (const kind of ["channels", "bridges"])
      for (const { id } of await (
        await fetch(`${http}/ari/${kind}`, auth)
      ).json())
        await fetch(`${http}/ari/${kind}/${id}`, { method: "DELETE", ...auth });
    await until("caller exit", () => exited !== undefined, 5_000).catch(() =>
      caller.kill("SIGKILL"),
    );
  }
}

(async () => {
  // The configuration of #4400. Its `applyConfig` also demands the modules
  // that #4419 added to the list later and this pinned package lacks.
  const { createDirectories, templates } = generateConfig(stage);
  for (const directory of createDirectories)
    mkdirSync(join(stage, directory), { mode: 0o700, recursive: true });
  for (const [file, text] of Object.entries(templates))
    writeFileSync(
      join(stage, file),
      file === "etc/ari.conf" ? `${text}password=${password}\n` : text,
      { flag: "wx", mode: 0o600 },
    );
  const daemon = join(stage, "opt/drts-pbx/sbin/asterisk");
  const args = ["-C", join(stage, "etc/asterisk.conf")];
  const env = {
    ...process.env,
    LD_LIBRARY_PATH: join(stage, "opt/drts-pbx/lib"),
  };
  const cli = (text) =>
    spawnSync(daemon, [...args, "-rx", text], {
      env,
      encoding: "utf8",
      timeout: 5_000,
    });
  const console_ = openSync(join(evidence, "pbx-console.log"), "wx");
  const pbx = spawn(daemon, [...args, "-f"], {
    env,
    stdio: ["ignore", console_, console_],
  });
  let failed = false;
  try {
    await until(
      "PBX boot",
      () => cli("core waitfullybooted").status === 0,
      20_000,
    );
    // What the PBX itself offers against echo.
    const commands = [
      "core show version",
      "module show",
      "module show like echo",
      "module show like speex",
      "module show like dahdi",
      "core show functions",
      "core show applications",
      "core show help",
      "pjsip show endpoint spike-endpoint",
    ];
    writeFileSync(
      join(evidence, "pbx-capabilities.txt"),
      commands
        .map((command) => `### ${command}\n${cli(command).stdout}`)
        .join("\n"),
    );
    const results = [];
    for (const line of lines) {
      const [ratio, delayMs, seconds = "10"] = line.split("@");
      const started = lineLevel.length;
      try {
        results.push({
          line,
          ...(await measure(ratio, delayMs, Number(seconds))),
        });
      } catch (error) {
        failed = true;
        results.push({
          line,
          error: error.stack,
          seen: lineLevel.slice(started),
        });
        print(`FAIL ${line}: ${error.stack}`);
      }
    }
    writeFileSync(
      join(evidence, "results.json"),
      JSON.stringify(results, null, 2),
    );
  } finally {
    cli("core stop now");
    await until("PBX stop", () => pbx.exitCode !== null, 8_000).catch(() =>
      pbx.kill("SIGKILL"),
    );
  }
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  print(error.stack);
  process.exit(1);
});
