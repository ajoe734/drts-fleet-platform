// Runs real calls through the pinned PBX inside run-isolated.sh's container:
// PJSUA2 -> Asterisk -> formal Worker -> formal API and PostgreSQL. Only the
// provider socket and Google's two identity URLs are stand-ins. Each call gets a
// fresh PBX and Worker. The opt-in failover drill runs two pairs concurrently.

import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { artifactRef, digestBytes } from "../../evidence/format.mjs";
import { createCorrelationHasher } from "../../evidence/validate.mjs";
import { createAriProbes } from "../ari-probes.mjs";
import { createAsteriskDriver } from "../asterisk-driver.mjs";
import { runAsteriskLifecycle } from "../lifecycle.mjs";
import { PINS } from "../readiness.mjs";
import { startRuntime } from "../runtime.mjs";
import {
  checkSignals,
  createSeatProbe,
  seatCases,
  stageSeat,
  startAckGate,
} from "./api-seat.mjs";
import { startAriRelay } from "./ari-relay.mjs";
import { readCapture } from "./capture.mjs";
import { runFailover } from "./failover-run.mjs";
import { startIdentityServer } from "./google-identity.mjs";
import { ENTITY_ID, nodes, prepareStaging } from "./staging.mjs";

const run = promisify(execFile);
const here = import.meta.dirname;
const repo = `${here}/../../../../..`;
// Scoped to this one call. See database.ts.
const { require: requireTs } = createRequire(`${repo}/apps/api/package.json`)(
  "tsx/cjs/api",
);
const {
  VoicePolicyService,
  bindVoiceAudioReadback,
  seedVoiceAudioRun,
  withVoiceAudioDatabase,
} = requireTs("./database.ts", import.meta.filename);
const ALL = ["refusal", "completed", "interrupted", "no-return"];
const [evidence, work, pbxPackage, ...chosen] = process.argv.slice(2);
const selected = chosen.length ? chosen : ALL;
const candidateSha = process.env.VOICE_ISOLATED_CANDIDATE_SHA;
const ENDPOINT = "spike-endpoint";
const APP = "media-spike";
const PORTS = {
  api: 18080,
  ari: 18088,
  relay: 18089,
  identity: 18090,
  worker: 18091,
  gate: 18092,
};
const EMAIL = "voice-media-worker@isolated.invalid";
const api = `http://127.0.0.1:${PORTS.api}`;
const CALLER = "+886900000123"; // Synthetic.
const CALLER_TONE_FRAMES = 6;
// Return frames the UA must hear before the call ends. A reply has 100.
const REPLY_FRAMES = {
  completed: 80,
  interrupted: 20,
  ...Object.fromEntries(seatCases.map((name) => [name, 80])),
};
const NO_RETURN_WAIT_MS = 5000;

const secrets = [];
const secret = (encoding = "hex") => {
  const value = randomBytes(32).toString(encoding);
  secrets.push(value);
  return value;
};
const save = (path, value) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
const log = (path) => openSync(path, "ax", 0o600);
const text = async (command, args) =>
  (await run(command, args, { timeout: 10_000 })).stdout;

/** Every listening socket and process, so that a leftover of any kind shows. */
async function inventory() {
  const sockets = (await text("ss", ["-Hnlut"]))
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(/\s+/u))
    .map((columns) => `${columns[0]} ${columns[4]}`);
  const processes = readdirSync("/proc")
    .filter((name) => /^\d+$/u.test(name))
    .flatMap((pid) => {
      try {
        return [`${pid} ${readFileSync(`/proc/${pid}/comm`, "utf8").trim()}`];
      } catch {
        return []; // It ended while being listed.
      }
    })
    // PostgreSQL starts and ends its own helpers.
    .filter((entry) => !entry.endsWith(" postgres"));
  return [...sockets, ...processes];
}

async function until(what, test, timeoutMs, everyMs = 50) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(`Timed out: ${what}`);
    await delay(everyMs);
  }
}

const exited = (child) => child.exitCode !== null || child.signalCode !== null;
async function stop(child, signal = "SIGTERM", graceMs = 10_000) {
  if (exited(child)) return;
  const exit = once(child, "exit");
  child.kill(signal);
  const timer = new AbortController();
  const late = delay(graceMs, "late", { signal: timer.signal }).catch(() => {});
  if ((await Promise.race([exit, late])) === "late") {
    child.kill("SIGKILL");
    await exit;
  }
  timer.abort();
}

const clock = {
  now: () => performance.now(),
  sleep: (ms, options) => delay(ms, undefined, options),
};
async function runCommand(binary, args, { cwd, env, timeoutMs, signal }) {
  try {
    const { stdout, stderr } = await run(binary, args, {
      cwd,
      env,
      signal,
      timeout: timeoutMs,
    });
    return { exitCode: 0, signal: null, stdout, stderr };
  } catch (error) {
    return {
      exitCode: typeof error.code === "number" ? error.code : null,
      signal: error.signal ?? null,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
      timedOut: error.killed === true,
      truncated: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    };
  }
}

async function stagePbx(name, options) {
  const stage = `${work}/${name}`;
  mkdirSync(stage, { mode: 0o700 });
  await run("tar", ["-xzf", pbxPackage, "-C", stage], { timeout: 30_000 });
  const password = secret();
  process.env.VOICE_SPIKE_ARI_PASSWORD = password;
  prepareStaging(stage, options);
  delete process.env.VOICE_SPIKE_ARI_PASSWORD;
  return { stage, password };
}

function pbxDriver(stage, consolePath) {
  const commands = [];
  const pbx = { transcripts: () => Object.fromEntries(commands) };
  pbx.driver = createAsteriskDriver({
    stagingRoot: stage,
    clock,
    runCommand: async (binary, args, options) => {
      const result = await runCommand(binary, args, options);
      commands.push([args.at(-1), result.stdout]);
      return result;
    },
    spawnProcess: (binary, args, options) => {
      const output = log(consolePath);
      pbx.process = spawn(binary, args, {
        ...options,
        stdio: ["ignore", output, output],
      });
      return pbx.process;
    },
    stopGraceMs: 5000,
  });
  return pbx;
}

// verify_pbx.py checks the archive, manifest, source lock and every ELF file.
// A failure ends the run, so every build record below follows a passed check.
const attestPackage = () =>
  run("python3", ["-B", `${here}/verify_pbx.py`, pbxPackage], {
    timeout: 60_000,
  });
const buildOf = (runNamespaceHash) => ({
  runNamespaceHash,
  sourceCommit: PINS.sourceCommit,
  asteriskVersion: PINS.asteriskVersion,
  pjprojectVersion: PINS.pjprojectVersion,
  srtpVersion: PINS.srtpVersion,
  requiredTimingModule: PINS.requiredTimingModule,
  preflightExitCode: 0,
});

async function startApi(connectionString, fixture, identityOrigin) {
  const output = log(`${evidence}/api.log`);
  const child = spawn(
    process.execPath,
    ["--import", `${here}/google-identity.mjs`, "dist/main.js"],
    {
      cwd: `${repo}/apps/api`,
      stdio: ["ignore", output, output],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        AUTH_MODE: "test",
        API_HOST: "127.0.0.1",
        API_PORT: String(PORTS.api),
        DATABASE_URL: connectionString,
        JWT_KEY_RING_JSON: JSON.stringify([
          {
            kid: "isolated-voice",
            status: "active",
            algorithm: "HS256",
            privateKey: secret(),
          },
        ]),
        CONTROLLED_DOWNLOAD_SIGNING_SECRET: secret(),
        // Without a key the API answers 503 once a call has a caller's number.
        VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION: "isolated",
        VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY: secret("base64"),
        REPORTING_SNAPSHOT_SCHEDULER_ENABLED: "false",
        VOICE_ISOLATED_IDENTITY_ORIGIN: identityOrigin,
        VOICE_PBX_ROUTE_PROFILE_ID: fixture.routeProfileId,
        VOICE_PBX_ROUTE_PROFILE_VERSION: String(fixture.routeProfileVersion),
        VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS: JSON.stringify([
          {
            brandId: fixture.brandId,
            operatorId: fixture.agentId,
            endpointName: fixture.agentEndpoint,
          },
        ]),
        WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS: JSON.stringify([
          {
            principalId: "isolated-voice-media-worker",
            serviceAccountEmail: EMAIL,
            scopes: ["voice:capability:issue"],
            allowedTokenAudiences: [api],
            routeScopes: ["* /api/callcenter/*"],
          },
        ]),
      },
    },
  );
  try {
    await until(
      "the API is healthy",
      async () => {
        if (exited(child)) throw new Error("The API exited during startup");
        return (await fetch(`${api}/api/health`).catch(() => undefined))?.ok;
      },
      60_000,
      200,
    );
  } catch (error) {
    await stop(child);
    throw error;
  }
  return child;
}

/**
 * AUTH_MODE=test relaxes parts of the login for people. The Worker's route must
 * still refuse a missing token and one signed with a key Google never published.
 */
async function identityControl() {
  const stranger = await startIdentityServer({ port: 0, email: EMAIL });
  try {
    const forged = await fetch(
      `${stranger.origin}/identity?audience=${encodeURIComponent(api)}`,
      { headers: { "metadata-flavor": "Google" } },
    );
    const statusWith = async (headers) =>
      (
        await fetch(`${api}/api/callcenter/voice/capabilities`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: "{}",
        })
      ).status;
    return {
      noToken: await statusWith({}),
      forgedToken: await statusWith({
        authorization: `Bearer ${await forged.text()}`,
      }),
    };
  } finally {
    await stranger.close();
  }
}

function startWorker(
  directory,
  password,
  identityOrigin,
  reply,
  apiPort,
  ports = PORTS,
  key = secret(),
) {
  const output = log(`${directory}/worker.log`);
  return spawn(
    process.execPath,
    ["--import", `${here}/google-identity.mjs`, `${here}/worker-entry.mjs`],
    {
      cwd: `${repo}/apps/voice-media-worker`,
      stdio: ["ignore", output, output, "ipc"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        VOICE_MEDIA_PORT: String(ports.worker),
        VOICE_MEDIA_INTERNAL_KEY: key,
        VOICE_ISOLATED_FAILOVER:
          ports === nodes.primary
            ? "primary"
            : ports === nodes.standby
              ? "standby"
              : "",
        // The API serves its routes under /api, and the Worker does not add it.
        VOICE_API_BASE_URL: `http://127.0.0.1:${apiPort}/api`,
        VOICE_API_WORKLOAD_AUDIENCE: api,
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "openai_realtime",
        VOICE_NATIVE_REALTIME_API_KEY: "deterministic-double-no-provider",
        VOICE_PBX_ARI_HTTP_BASE_URL: `http://127.0.0.1:${ports.ari}`,
        VOICE_PBX_ARI_WS_BASE_URL: `ws://127.0.0.1:${ports.relay}`,
        VOICE_PBX_ARI_USERNAME: APP,
        VOICE_PBX_ARI_PASSWORD: password,
        VOICE_PBX_STASIS_APP_NAME: APP,
        VOICE_PBX_CARRIER_ENDPOINT_NAME: ENDPOINT,
        VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
        VOICE_ISOLATED_IDENTITY_ORIGIN: identityOrigin,
        VOICE_ISOLATED_PROVIDER_REPLY: String(reply),
      },
    },
  );
}

/** One fresh PBX and Worker per call, including the optional software seat. */
async function runCall(
  mode,
  { database, fixture, readback, identityOrigin, runKey, priorSeats },
) {
  const directory = `${evidence}/${mode}`;
  mkdirSync(directory, { mode: 0o700 });
  mkdirSync(`${directory}/artifacts`, { mode: 0o700 });
  const hashId = createCorrelationHasher(runKey);
  const runNamespaceHash = hashId("run", randomUUID());
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.parse(startedAt);
  const { stage, password } = await stagePbx(mode, { dnis: fixture.dnis });
  const withSeat = seatCases.includes(mode);
  if (withSeat) stageSeat(stage, fixture.agentEndpoint);
  let gate;
  let probe;
  const pbx = pbxDriver(stage, `${directory}/pbx-console.log`);
  const store = (bytes) => {
    const digest = digestBytes(bytes);
    writeFileSync(`${directory}/artifacts/${digest}`, bytes, { mode: 0o600 });
    return artifactRef(digest);
  };
  const authorization = `Basic ${Buffer.from(`${APP}:${password}`).toString("base64")}`;
  const ari = async ({ method, path, signal }) => {
    const response = await fetch(`http://127.0.0.1:${PORTS.ari}/ari${path}`, {
      method,
      headers: { authorization },
      signal,
    });
    const body = await response.text();
    return {
      status: response.status,
      body: body ? JSON.parse(body) : undefined,
    };
  };

  const events = [];
  const gaps = [];
  let toProbes = () => {};
  let interruptProbes = () => {};
  const facts = { mediaText: [] };
  const relay = await startAriRelay({
    port: PORTS.relay,
    target: PORTS.ari,
    onEvent: (event) => {
      events.push(JSON.parse(event));
      toProbes(event);
    },
    onGap: (reason) => {
      gaps.push(reason);
      interruptProbes();
    },
    onMediaText: (message) => facts.mediaText.push(message),
  });
  const abort = new AbortController();
  const ua = { frames: 0 };
  const children = {};

  function resources() {
    const starts = events
      .filter(({ type }) => type === "StasisStart")
      .map(({ channel }) => channel);
    const ids = (prefix) =>
      starts.filter(({ name }) => name.startsWith(prefix)).map(({ id }) => id);
    return { callers: ids(`PJSIP/${ENDPOINT}-`), media: ids("WebSocket/") };
  }

  const uaDone = async (order) => {
    children.ua.stdin.write(`${order}\n`);
    if (!exited(children.ua)) await once(children.ua, "exit");
    if (children.ua.exitCode !== 0) {
      throw new Error("The UA failed. See ua.log");
    }
    if (probe) await probe.inspect();
    await delay(300); // tcpdump reads the last packets before it is stopped.
    await stop(children.capture);
    const captured = readCapture(readFileSync(`${directory}/sip-rtp.pcap`));
    if (captured.callId !== ua.callId) {
      throw new Error("UA and capture disagree on the Call-ID");
    }
    const side = (name) => {
      const { counters, ssrc, wav } = captured[name];
      if (wav) writeFileSync(`${directory}/${name}.wav`, wav, { mode: 0o600 });
      return {
        ...counters,
        ssrcHash: hashId("ssrc", String(ssrc ?? "none")),
        wavSha256: wav && digestBytes(wav),
      };
    };
    facts.capture = {
      inviteMs: captured.inviteMs - startedAtMs,
      answeredMs: captured.answeredMs - startedAtMs,
      endedMs: captured.endedMs - startedAtMs,
      hangupCause: captured.hangupCause,
      uaToPbx: side("uaToPbx"),
      pbxToUa: side("pbxToUa"),
    };
    facts.trace = store(Buffer.from(JSON.stringify(facts.capture)));
    return {
      sip: {
        callIdHash: hashId("call", captured.callId),
        source: "sip_ua",
        inviteMs: facts.capture.inviteMs,
        answeredMs: facts.capture.answeredMs,
        answerStatus: 200, // readCall accepts no other answer.
        endedMs: facts.capture.endedMs,
        hangupCause: captured.hangupCause,
        trace: facts.trace,
      },
    };
  };

  // What agents still see waiting for this call, as the API's listOpen reads it.
  const openHandoffs = async () => {
    const { rows } = await database.query(
      `SELECT count(*)::int AS open
         FROM voice.handoff h JOIN voice.session s USING (voice_session_id)
        WHERE s.provider_account_id = $1 AND s.provider_call_id = ANY($2)
          AND h.state IN ('queued', 'claimed', 'active')
          AND s.dialog_state <> 'closed' AND s.media_state <> 'ended'`,
      [ENDPOINT, resources().callers],
    );
    return rows[0].open;
  };
  // The Worker reports the hangup to the API on its own time.
  const settle = async (count, timeoutMs = 8000) => {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const value = await count();
      if (value === 0 || performance.now() >= deadline) return value;
      await delay(100);
    }
  };
  const providerStats = async () => {
    const answer = once(children.worker, "message", {
      signal: AbortSignal.timeout(2000),
    });
    children.worker.send("provider-stats");
    return (facts.provider = (await answer)[0]);
  };

  // The handoff the provider's tool call created through the formal API, tied to
  // this call by the caller channel the Worker admitted.
  async function receipt() {
    const [channelId] = resources().callers;
    const started = events.find(
      ({ type, channel }) => type === "StasisStart" && channel.id === channelId,
    );
    const row = await until(
      "the handoff receipt",
      async () => {
        const { rows } = await database.query(
          `SELECT s.voice_session_id AS "sessionId", s.lease_epoch AS lease, s.call_id AS "apiCallId",
                  h.handoff_id AS "handoffId", c.record->>'callerPhone' AS caller
             FROM voice.session s JOIN voice.handoff h USING (voice_session_id)
             JOIN crm.phase1_call_sessions c ON c.call_id = s.call_id
            WHERE s.provider_account_id = $1 AND s.provider_call_id = $2`,
          [ENDPOINT, channelId],
        );
        return rows[0];
      },
      15_000,
    );
    if (started.asterisk_id !== ENTITY_ID) {
      throw new Error("Unexpected PBX entity ID");
    }
    const queued = await readback.handoff({
      sessionId: row.sessionId,
      handoffId: row.handoffId,
      phase: "queued",
      initialLease: row.lease,
      lease: row.lease,
    });
    ua.handoffId = row.handoffId;
    if (withSeat)
      ua.bound = {
        session: row.sessionId,
        carrier: channelId,
        handoff: row.handoffId,
        call: row.apiCallId,
        initialLease: row.lease,
      };
    facts.callerNumber = {
      sentToWorker: started.args[1] === CALLER,
      storedByApi: row.caller === CALLER,
    };
    return {
      callIdHash: hashId("call", ua.callId),
      sameSipCall: started.channel.protocol_id === ua.callId,
      providerCallIdHash: hashId("channel", channelId),
      sessionIdHash: hashId("session", row.sessionId),
      handoffIdHash: hashId("handoff", row.handoffId),
      queued: {
        queueStatus: queued.queueStatus,
        publicStatus: queued.publicStatus,
        owner: queued.owner,
      },
    };
  }

  try {
    const { probes } = createAriProbes({
      runNamespaceHash,
      startedAt,
      application: APP,
      callerEndpoint: ENDPOINT,
      request: ari,
      subscribe: (onMessage, onInterrupted) => {
        toProbes = onMessage;
        interruptProbes = onInterrupted;
      },
      clock,
      hashId,
      storeArtifact: async (bytes) => void store(bytes),
      requestTimeoutMs: 10_000,
      counters: {
        openProviderSessions: () =>
          settle(async () => (await providerStats()).open),
        orphanedFixtures: async () => {
          const running = Object.entries(children).filter(
            ([name, child]) => name !== "worker" && !exited(child),
          );
          const sockets = await text("ss", [
            "-Hnua",
            "sport = :15061 or sport = :16000 or sport = :16001" +
              (withSeat
                ? " or sport = :15071 or sport = :16004 or sport = :16005"
                : ""),
          ]);
          return running.length + sockets.split("\n").filter(Boolean).length;
        },
        orphanedOffers: () => settle(openHandoffs),
        orphanedRecordings: async ({ signal }) => {
          const stored = await ari({
            method: "GET",
            path: "/recordings/stored",
            signal,
          });
          if (stored.status !== 200) throw new Error("Unreadable recordings");
          const files = readdirSync(`${stage}/spool`, {
            recursive: true,
            withFileTypes: true,
          });
          return (
            stored.body.length + files.filter((entry) => entry.isFile()).length
          );
        },
      },
    });

    const result = await runAsteriskLifecycle({
      isolation: {
        environment: "isolated_hosted",
        runNamespaceHash,
        candidateSha,
      },
      build: buildOf(runNamespaceHash),
      driver: pbx.driver,
      readyTimeoutMs: 40_000,
      stopTimeoutMs: 15_000,
      signal: abort.signal,
      probes: {
        ...probes,
        probeRtpCounters: async ({ callIdHash }) => {
          const { callers, media } = resources();
          const side = (counters) => ({
            packets: counters.packets,
            payloadBytes: counters.payloadBytes,
            lostPackets: counters.lostPackets,
            jitterUs: counters.jitterUs,
            ssrcHash: counters.ssrcHash,
          });
          return {
            runNamespaceHash,
            callIdHash,
            channelIdHash: hashId("channel", callers[0]),
            externalMediaIdHash: hashId("channel", media[0]),
            uaToPbx: side(facts.capture.uaToPbx),
            pbxToUa: side(facts.capture.pbxToUa),
            trace: facts.trace,
          };
        },
      },
      ua: {
        async startCall() {
          // The kernel's own record that this PBX process holds the SIP port.
          facts.sipSocket = (
            await text("ss", ["-Hnlup", "sport = :15060"])
          ).trim();
          if (!facts.sipSocket.includes(`pid=${pbx.process.pid},`)) {
            throw new Error("Another process holds the SIP port");
          }
          if (withSeat) {
            gate = await startAckGate({ port: PORTS.gate, target: PORTS.api });
          }
          children.worker = startWorker(
            directory,
            password,
            identityOrigin,
            mode !== "no-return",
            gate?.port ?? PORTS.api,
          );
          let subscribed = false;
          void relay.connected.then(() => (subscribed = true));
          await until(
            "the Worker subscribes to ARI",
            () => {
              if (exited(children.worker)) {
                throw new Error("The Worker exited during startup");
              }
              return subscribed;
            },
            20_000,
          );
          facts.application = await until(
            "the Stasis application",
            async () => {
              const { status, body } = await ari({
                method: "GET",
                path: `/applications/${APP}`,
              });
              return status === 200 && body.name;
            },
            5000,
          );
          // The Worker reads this resource to recover a carrier leg.
          facts.asteriskInfoStatus = (
            await ari({ method: "GET", path: "/asterisk/info" })
          ).status;

          if (withSeat) {
            probe = createSeatProbe({
              api,
              ari,
              priorSeats,
              mode,
              fixture,
              readback,
              gate,
              directory,
              database,
              events,
              ua,
              children,
              hashId,
              until,
            });
            facts.seat = probe.progress;
            await probe.ready();
          }
          const captureLog = `${directory}/capture.log`;
          const captureOutput = log(captureLog);
          children.capture = spawn(
            "tcpdump",
            [
              ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
              `${directory}/sip-rtp.pcap`,
              // Keep the single-dialog decoder scoped to the caller. The seat has its own recording.
              withSeat
                ? "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15061 or port 16000)"
                : "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)",
            ],
            { stdio: ["ignore", captureOutput, captureOutput] },
          );
          await until(
            "the packet capture",
            () => readFileSync(captureLog, "utf8").includes("listening on lo"),
            5000,
          );

          children.ua = spawn(
            "python3",
            ["-B", `${here}/ua.py`, directory, CALLER],
            { stdio: ["pipe", "pipe", log(`${directory}/ua.log`)] },
          );
          // An ended UA is reported by its exit code, not by a broken pipe.
          children.ua.stdin.on("error", () => {});
          createInterface({ input: children.ua.stdout }).on("line", (line) => {
            if (!line.startsWith("{")) return; // PJSIP's own start message.
            const event = JSON.parse(line);
            if (event.event === "answered") {
              ua.callId = event.call_id;
              ua.version = event.ua_version;
            }
            if (event.frames !== undefined) ua.frames = event.frames;
          });
          await until(
            "the call is answered",
            () => {
              if (exited(children.ua)) {
                throw new Error("The UA exited before the answer. See ua.log");
              }
              return ua.callId;
            },
            20_000,
          );
          return { callIdHash: hashId("call", ua.callId), handle: { mode } };
        },
        hangupCall: () => uaDone("hangup"),
        abortCall: () => uaDone("abort"),
      },
      async onCallActive() {
        facts.receipt = await receipt();
        if (mode === "no-return") {
          await until(
            "the provider was asked to reply",
            async () => (await providerStats()).replies > 0,
            10_000,
          );
          await delay(NO_RETURN_WAIT_MS);
          return;
        }
        await until(
          "the reply is heard",
          () => ua.frames >= REPLY_FRAMES[mode],
          10_000,
          5,
        );
        if (probe) await probe.connect();
        if (mode === "interrupted") {
          abort.abort(new Error("synthetic interruption"));
        }
      },
    });
    if (ua.handoffId) {
      const { rows } = await database.query(
        `SELECT extract(epoch FROM h.created_at)::float8 * 1000 - $2 AS "queuedMs",
                extract(epoch FROM h.updated_at)::float8 * 1000 - $2 AS "changedMs",
                h.state, h.queue_status AS "queueStatus",
                s.dialog_state AS "dialogState", s.media_state AS "mediaState",
                s.control_owner AS "controlOwner"
           FROM voice.handoff h JOIN voice.session s USING (voice_session_id)
          WHERE h.handoff_id = $1`,
        [ua.handoffId, startedAtMs],
      );
      facts.receipt.afterHangup = rows[0];
      if (probe && result.ok) await probe.observeEnd();
    }
    return { result, facts };
  } finally {
    try {
      await probe?.cleanup();
    } finally {
      for (const child of Object.values(children)) await stop(child);
      await relay.close();
      await gate?.close();
      save(`${directory}/cli-output.json`, pbx.transcripts());
      save(`${directory}/facts.json`, {
        candidateSha,
        mode,
        startedAt,
        uaVersion: ua.version,
        uaReturnFrames: ua.frames,
        eventTypes: events.map(({ type }) => type),
        eventGaps: gaps,
        ...facts,
      });
    }
  }
}

/** The real binary with one required module left out must never reach a call. */
async function runRefusal(fixture) {
  const directory = `${evidence}/refusal`;
  mkdirSync(directory, { mode: 0o700 });
  const { stage } = await stagePbx("refusal", {
    dnis: fixture.dnis,
    noload: ["res_srtp.so"],
  });
  const pbx = pbxDriver(stage, `${directory}/pbx-console.log`);
  const attempt = async (overrides) => {
    const runNamespaceHash = digestBytes(randomBytes(32));
    return startRuntime({
      isolation: {
        environment: "isolated_hosted",
        runNamespaceHash,
        candidateSha,
      },
      build: { ...buildOf(runNamespaceHash), ...overrides },
      driver: pbx.driver,
      readyTimeoutMs: 40_000,
      stopTimeoutMs: 15_000,
    });
  };
  // The version check comes first and must not start the binary.
  const wrongVersion = await attempt({ asteriskVersion: "22.6.0" });
  const startedForWrongVersion = pbx.process !== undefined;
  const missingModule = await attempt({});
  save(`${directory}/result.json`, {
    wrongVersion,
    startedForWrongVersion,
    missingModule,
    missingModuleExited: exited(pbx.process),
  });
  save(`${directory}/cli-output.json`, pbx.transcripts());
  expect(
    !wrongVersion.ok && !startedForWrongVersion,
    "refusal: a wrong build version was started",
  );
  expect(
    missingModule.reason === "pre_start_rejected" && exited(pbx.process),
    `refusal: a missing module gave ${missingModule.reason ?? "ready"}`,
  );
  return {
    wrongVersion: wrongVersion.reason,
    missingModule: missingModule.reason,
    missingModuleReasons: missingModule.preStart?.reasons,
  };
}

const failures = [];
function fail(prefix, error) {
  failures.push(`${prefix}${error.message}`);
  appendFileSync(`${evidence}/errors.log`, `${prefix}${error.stack}\n`, {
    mode: 0o600,
  });
}
function expect(condition, problem) {
  if (!condition) failures.push(problem);
}

function judgeCall(mode, { result, facts }) {
  const { callerNumber, capture, mediaText, provider, receipt } = facts;
  const check = (condition, problem) =>
    expect(condition, `${mode}: ${problem}`);
  check(
    !(mediaText[0]?.from === "pbx" && mediaText[1]?.text === "HANGUP"),
    "the Worker hung up on the PBX's media greeting",
  );
  check(
    facts.asteriskInfoStatus === 200,
    `/ari/asterisk/info answered ${facts.asteriskInfoStatus}`,
  );
  check(
    capture?.uaToPbx.callerToneFrames >= CALLER_TONE_FRAMES,
    "the caller's tone did not reach the PBX",
  );
  check(
    provider?.inputBytes > 0 && provider.toolResults.length === 1,
    "the caller's audio did not lead to one tool call",
  );
  check(
    receipt?.sameSipCall && receipt.afterHangup,
    "no handoff belongs to this SIP call",
  );
  check(
    callerNumber?.sentToWorker === true,
    "nothing shows that the caller's number reached the Worker",
  );
  check(
    callerNumber?.storedByApi === true,
    "nothing shows that the API stored the caller's number",
  );
  if (seatCases.includes(mode)) {
    check(
      facts.seat?.steps.at(-1) === "verified",
      "missing seat or terminal evidence",
    );
    // The first of the two seat calls has no other call to be mixed up with.
    const seats = selected.filter((name) => seatCases.includes(name));
    try {
      checkSignals(mode, facts.seat?.signals, seats.indexOf(mode) > 0);
    } catch (error) {
      check(
        false,
        `no proof that the API refuses wrong ACKs: ${error.message}`,
      );
    }
  }
  const { state, dialogState, mediaState } = receipt?.afterHangup ?? {};
  check(
    !["queued", "claimed", "active"].includes(state) &&
      dialogState === "closed" &&
      mediaState === "ended",
    `after the hangup the handoff is ${state} in a ${dialogState} call`,
  );
  const left = Object.entries(result.orphanCheck?.counts ?? {})
    .filter(([, count]) => count)
    .map(([name, count]) => `${name}=${count}`);
  check(
    result.zeroOrphans,
    `resources were left behind: ${left.join() || "not counted"}`,
  );
  if (mode === "no-return") {
    check(
      result.reason === "rtp_correlation_failed" &&
        result.correlation.rtp.reasons.join() === "rtp_pbx_to_ua_empty",
      `a silent return leg gave ${result.reason ?? "a pass"}`,
    );
    return;
  }
  check(
    result.ok &&
      result.callOutcome === (seatCases.includes(mode) ? "completed" : mode),
    `lifecycle ${result.status}: ${result.reason}`,
  );
  check(
    capture?.pbxToUa.replyToneFrames >= REPLY_FRAMES[mode],
    "the reply did not reach the caller",
  );
}

const allowed = [...ALL, ...seatCases, "failover"];
if (
  new Set(selected).size !== selected.length ||
  !selected.every((name) => allowed.includes(name))
) {
  throw new Error(`Expected any of: ${allowed.join(" ")}`);
}
await attestPackage();
const before = new Set(await inventory());
const identity = await startIdentityServer({
  port: PORTS.identity,
  email: EMAIL,
});
const summary = {
  candidateSha,
  selected,
  complete: ALL.every((name) => selected.includes(name)),
  // Only both seat calls in one run can show that their ACKs stay apart.
  seatComplete: seatCases.every((name) => selected.includes(name)),
  node: process.version,
  calls: {},
};
try {
  await withVoiceAudioDatabase(process.env, async (databaseRun) => {
    const { database, connectionString } = databaseRun;
    summary.schema = databaseRun.schema;
    const seeded = await seedVoiceAudioRun(databaseRun);
    // The Worker reports its PJSIP endpoint as the provider account.
    const line = await database.withTransaction((tx) =>
      new VoicePolicyService(undefined, database).upsertLineBindingDurable(tx, {
        providerAccountId: ENDPOINT,
        dnis: seeded.dnis,
        brandId: seeded.brandId,
        operatingProfileId: "ordinary_taxi",
        queueId: seeded.queueId,
      }),
    );
    const fixture = {
      ...seeded,
      providerAccountId: ENDPOINT,
      lineBindingId: line.lineBindingId,
    };
    // One failed case must not hide what the others would show.
    const attempt = async (name, body) => {
      try {
        await body();
      } catch (error) {
        fail(`${name}: `, error);
      }
    };
    if (selected.includes("refusal")) {
      await attempt("refusal", async () => {
        summary.refusal = await runRefusal(fixture);
      });
    }
    const modes = selected.filter((name) => name !== "refusal");
    if (!modes.length) return;

    const server = await startApi(connectionString, fixture, identity.origin);
    try {
      summary.identityControl = await identityControl();
      expect(
        Object.values(summary.identityControl).every((code) => code === 401),
        "the API accepted an unproven Worker identity",
      );
      const context = {
        database,
        fixture,
        readback: bindVoiceAudioReadback(databaseRun, fixture),
        identityOrigin: identity.origin,
        runKey: randomBytes(32),
        priorSeats: [],
      };
      // Inspect all effects in the fresh database, before any single-call runs.
      if (modes.includes("failover")) {
        summary.failover = {};
        await attempt("failover", () =>
          runFailover({
            ...context,
            evidence,
            candidateSha,
            here,
            summary: summary.failover,
            stagePbx,
            pbxDriver,
            secret,
            text,
            log,
            stop,
            exited,
            until,
            startWorker: (directory, password, ports, key) =>
              startWorker(
                directory,
                password,
                identity.origin,
                true,
                PORTS.api,
                ports,
                key,
              ),
            app: APP,
            endpoint: ENDPOINT,
          }),
        );
      }
      for (const mode of modes.filter((name) => name !== "failover")) {
        await attempt(mode, async () => {
          const call = await runCall(mode, context);
          const { result, facts } = call;
          save(`${evidence}/${mode}/lifecycle.json`, result);
          summary.calls[mode] = {
            status: result.status,
            reason: result.reason,
            errors: result.errors,
            callOutcome: result.callOutcome,
            zeroOrphans: result.zeroOrphans,
            counts: result.orphanCheck?.counts,
            correlation: result.correlation,
            asteriskInfoStatus: facts.asteriskInfoStatus,
            callerNumber: facts.callerNumber,
            capture: facts.capture,
            provider: facts.provider,
            receipt: facts.receipt,
            ...(facts.seat && { seat: facts.seat }),
          };
          judgeCall(mode, call);
        });
      }
    } finally {
      await stop(server, "SIGTERM", 20_000);
      summary.apiExit = server.exitCode ?? server.signalCode;
    }
  });
} catch (error) {
  fail("", error);
} finally {
  await identity.close();
  summary.leftovers = (await inventory()).filter((entry) => !before.has(entry));
  expect(!summary.leftovers.length, "processes or sockets were left behind");
  summary.failures = failures;
  save(`${evidence}/summary.json`, summary);
}
// Nothing generated for this run may reach the evidence.
for (const entry of readdirSync(evidence, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const bytes = readFileSync(`${entry.parentPath}/${entry.name}`);
  if (secrets.some((value) => bytes.includes(value))) {
    throw new Error(`A run credential reached ${entry.name}`);
  }
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Isolated PBX runs passed for ${candidateSha}: ${selected}`);
}
