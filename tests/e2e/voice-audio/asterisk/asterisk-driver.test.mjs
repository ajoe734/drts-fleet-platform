// Offline unit and integration tests for VOICE-E2E-ASTERISK-001-DEV-14.
// CLI outputs built below are SYNTHETIC DATA modeled after Asterisk 22.12.0 source
// files (cited in README.md). cli-output-22.12.0.json instead holds stdout of the
// pinned package, recorded once in a loopback-only container (README.md, "Recorded
// CLI output") and only replayed here. None of these tests starts Asterisk, a SIP UA,
// Docker, or any network service, and none of these synthetic results counts as
// `pinned_runtime_and_ari` or `hosted_pbx_lifecycle` evidence.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  EvidenceError,
} from "../evidence/format.mjs";
import { generateConfig } from "../sip-ua-preflight/config.mjs";
import { createAsteriskDriver } from "./asterisk-driver.mjs";
import { NORMAL_CLEARING_CAUSE, runAsteriskLifecycle } from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";
import { startRuntime, stopRuntime } from "./runtime.mjs";

const SYNTHETIC_STAGE_ROOT = "/tmp/drts-synthetic-pbx-stage";
const SYNTHETIC_PLAN = generateConfig(SYNTHETIC_STAGE_ROOT);
const SYNTHETIC_DAEMON = `${SYNTHETIC_STAGE_ROOT}/opt/drts-pbx/sbin/asterisk`;
const SYNTHETIC_LIB_DIR = `${SYNTHETIC_STAGE_ROOT}/opt/drts-pbx/lib`;
const SYNTHETIC_CONF = `${SYNTHETIC_STAGE_ROOT}/etc/asterisk.conf`;
const SYNTHETIC_CTL = `${SYNTHETIC_STAGE_ROOT}/run/asterisk.ctl`;

// Limits for the normal stops in this file. runtime.mjs times a stop with the real
// clock, not the injected one, so a short limit fails at random on a loaded
// machine. FakeProcess exits as soon as it is signalled, so these are never waited
// out. No case here checks a stop deadline.
const STOP_GRACE_MS = 5_000;
const STOP_TIMEOUT_MS = 10_000;

function h(label) {
  return digestBytes(Buffer.from(label));
}
const sha = (label) => h(label).slice(0, 40);
const artifact = (label) => artifactRef(h(label));

let nsSeq = 0;
function freshNamespace() {
  nsSeq += 1;
  return h(`asterisk-driver-ns-${nsSeq}`);
}

let nextPid = 4100;
class FakeProcess extends EventEmitter {
  constructor({ exitOn = ["SIGTERM"], pid } = {}) {
    super();
    this.calls = [];
    this.exitOn = exitOn;
    this.pid = pid ?? nextPid++;
  }

  kill(signal) {
    this.calls.push(signal);
    if (this.exitOn.includes(signal)) {
      setImmediate(() => this.emit("exit", null, signal));
    }
  }
}

function virtualClock(stepOnSleep = true) {
  let t = 0;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
    },
    sleep(ms, options) {
      if (options?.signal?.aborted) {
        return new Promise(() => {});
      }
      return new Promise((resolve) => {
        if (options?.signal) {
          options.signal.addEventListener("abort", () => {}, { once: true });
        }
        setImmediate(() => {
          if (!options?.signal?.aborted) {
            if (stepOnSleep) {
              t += ms;
            }
            resolve();
          }
        });
      });
    },
  };
}

function isolation(runNamespaceHash) {
  return {
    environment: "isolated_hosted",
    runNamespaceHash,
    candidateSha: sha(`candidate-${runNamespaceHash}`),
  };
}

function validBuild(runNamespaceHash) {
  return {
    runNamespaceHash,
    sourceCommit: PINS.sourceCommit,
    asteriskVersion: PINS.asteriskVersion,
    pjprojectVersion: PINS.pjprojectVersion,
    srtpVersion: PINS.srtpVersion,
    requiredTimingModule: PINS.requiredTimingModule,
    preflightExitCode: 0,
  };
}

// ---------------------------------------------------------------------------
// Synthetic Asterisk 22.12.0 CLI output builders (SYNTHETIC DATA ONLY)
// ---------------------------------------------------------------------------

function syntheticCoreVersion(version = PINS.asteriskVersion) {
  return `Asterisk ${version} built by synthetic @ builder on a x86_64 running Linux on 2026-12-23 00:00:00 UTC\n`;
}

function syntheticModuleLine(
  module,
  status = "Running",
  useCount = 0,
  supportLevel = "core",
  description = "Synthetic test module",
) {
  const col1 = module.padEnd(30, " ");
  const col2 = description.slice(0, 40).padEnd(40, " ");
  const col3 = String(useCount).padEnd(10, " ");
  const col4 = status.padEnd(11, " ");
  const col5 = supportLevel.padStart(13, " ");
  return `${col1} ${col2} ${col3} ${col4} ${col5}\n`;
}

function syntheticModuleShow(entries) {
  const header =
    "Module                         Description                              Use Count  Status      Support Level\n";
  const body = entries
    .map((entry) =>
      typeof entry === "string"
        ? syntheticModuleLine(entry)
        : syntheticModuleLine(
            entry.name,
            entry.status ?? "Running",
            entry.useCount ?? 0,
            entry.supportLevel ?? "core",
            entry.description ?? "Synthetic test module",
          ),
    )
    .join("");
  return `${header}${body}${entries.length} modules loaded\n`;
}

function syntheticTimingTest({
  iface = "timerfd",
  rate = 50,
  elapsedMs = 1000,
  ticks = 50,
} = {}) {
  return (
    `Attempting to test a timer with ${rate} ticks per second.\n` +
    `Using the '${iface}' timing module for this test.\n` +
    `It has been ${elapsedMs} milliseconds, and we got ${ticks} timer ticks\n`
  );
}

function syntheticPjsipTransports(
  rows = [
    {
      id: "spike-transport",
      type: "udp",
      cos: 0,
      tos: 0,
      bindAddress: "127.0.0.1:15060",
    },
  ],
  { reportedCount = rows.length } = {},
) {
  const header =
    "Transport:  <TransportId........>  <Type>  <cos>  <tos>  <BindAddress..................>\n";
  const sep = `${"=".repeat(90)}\n\n`;
  const body = rows
    .map(
      (r) =>
        `Transport:  ${r.id.padEnd(21, " ")}  ${r.type.padStart(6, " ")}  ${String(r.cos).padStart(5, " ")}  ${String(r.tos).padStart(5, " ")}  ${r.bindAddress}\n`,
    )
    .join("");
  return `\n${header}${sep}${body}\nObjects found: ${reportedCount}\n\n`;
}

// Verbatim child header lines emitted by Asterisk 22.12.0
// `cli_endpoint_print_header` when `pjsip_cli.c:152` sets `context.recurse = 1`.
const SYNTHETIC_ENDPOINT_CHILD_HEADERS = Object.freeze([
  "    I/OAuth:  <AuthId/UserName...........................................................>",
  "        Aor:  <Aor............................................>  <MaxContact>",
  "      Contact:  <Aor/ContactUri..........................> <Hash....> <Status> <RTT(ms)..>",
  "  Transport:  <TransportId........>  <Type>  <cos>  <tos>  <BindAddress..................>",
  "   Identify:  <Identify/Endpoint.........................................................>",
  "        Match:  <criteria.........................>",
  "    Channel:  <ChannelId......................................>  <State.....>  <Time.....>",
  "        Exten: <DialedExten...........>  CLCID: <ConnectedLineCID.......>",
]);

function syntheticPjsipEndpoint({
  id = "spike-endpoint",
  state = "Not in use",
  channels = "0 of inf",
  transport = "spike-transport",
  context = "sip-ua-spike",
  includeChildren = true,
  childHeaders = SYNTHETIC_ENDPOINT_CHILD_HEADERS,
  includeSeparator = true,
  extraParams = [],
} = {}) {
  const header = [
    " Endpoint:  <Endpoint/CID.....................................>  <State.....>  <Channels.>",
    ...childHeaders,
  ]
    .map((line) => `${line}\n`)
    .join("");
  const sep = includeSeparator ? `${"=".repeat(90)}\n\n` : "\n";
  const row = ` Endpoint:  ${id.padEnd(48, " ")}  ${state.padEnd(12, " ")}  ${channels}\n`;
  const children = includeChildren
    ? `  Transport:  ${transport.padEnd(21, " ")}     udp      0      0  127.0.0.1:15060\n` +
      `   Identify:  spike-identify/${id}\n` +
      `        Match: 127.0.0.1/32\n`
    : "";
  const params = [
    ["context", context],
    ["direct_media", "no"],
    ["media_encryption", "no"],
    ["transport", transport],
    ...extraParams,
  ]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => ` ${k.padEnd(35, " ")} : ${v}\n`)
    .join("");
  return (
    `\n${header}${sep}${row}${children}\n` +
    ` ParameterName                       : ParameterValue\n` +
    ` ${"=".repeat(54)}\n` +
    `${params}\n`
  );
}

function syntheticDialplanShow({
  context = "sip-ua-spike",
  registrar = "pbx_config",
  extension = "media-spike",
  extraExtensions = [],
  footerCounts,
} = {}) {
  const header = `[ Context '${context}' created by '${registrar}' ]\n`;
  const primary =
    `  '${extension}' =>     1. Stasis(media-spike,caller)                  [extensions.conf:2]\n` +
    `                    2. Hangup()                                      [extensions.conf:3]\n`;
  const extras = extraExtensions
    .map(
      (ext) =>
        `  '${ext}' =>     1. Hangup()                                      [extensions.conf:10]\n`,
    )
    .join("");
  const extCount = footerCounts?.extCount ?? 1 + extraExtensions.length;
  const prioCount = footerCounts?.prioCount ?? 2 + extraExtensions.length;
  const ctxCount = footerCounts?.ctxCount ?? 1;
  const extWord = extCount === 1 ? "extension" : "extensions";
  const prioWord = prioCount === 1 ? "priority" : "priorities";
  const ctxWord = ctxCount === 1 ? "context" : "contexts";
  return `${header}${primary}${extras}\n-= ${extCount} ${extWord} (${prioCount} ${prioWord}) in ${ctxCount} ${ctxWord}. =-\n`;
}

function syntheticCliResponses(overrides = {}) {
  return {
    "core show version": {
      exitCode: 0,
      stdout: syntheticCoreVersion(),
      stderr: "",
    },
    "module show": {
      exitCode: 0,
      stdout: syntheticModuleShow(PINS.requiredModules),
      stderr: "",
    },
    "pjsip show transports": {
      exitCode: 0,
      stdout: syntheticPjsipTransports(),
      stderr: "",
    },
    "pjsip show endpoint spike-endpoint": {
      exitCode: 0,
      stdout: syntheticPjsipEndpoint(),
      stderr: "",
    },
    "dialplan show sip-ua-spike": {
      exitCode: 0,
      stdout: syntheticDialplanShow(),
      stderr: "",
    },
    "timing test": {
      exitCode: 0,
      stdout: syntheticTimingTest(),
      stderr: "",
    },
    ...overrides,
  };
}

function makeHarness({
  responses = syntheticCliResponses(),
  clock = virtualClock(),
  processOptions = {},
  driverOverrides = {},
  runCommandImpl,
  spawnProcessImpl,
} = {}) {
  const spawnCalls = [];
  const commandCalls = [];
  const procs = [];

  const spawnProcess =
    spawnProcessImpl ??
    ((binary, args, options) => {
      spawnCalls.push({ binary, args, options });
      const proc = new FakeProcess(processOptions);
      procs.push(proc);
      return proc;
    });

  const runCommand =
    runCommandImpl ??
    (async (binary, args, options) => {
      commandCalls.push({ binary, args, options });
      const cliCommand = args[args.length - 1];
      const entry = responses[cliCommand];
      if (typeof entry === "function") {
        return entry(cliCommand, { binary, args, options, commandCalls });
      }
      if (!entry) {
        return { exitCode: 1, stdout: "", stderr: "unknown synthetic command" };
      }
      return entry;
    });

  const driver = createAsteriskDriver({
    stagingRoot: SYNTHETIC_STAGE_ROOT,
    spawnProcess,
    runCommand,
    clock,
    stopGraceMs: STOP_GRACE_MS,
    ...driverOverrides,
  });

  return { driver, spawnCalls, commandCalls, procs, clock };
}

// ---------------------------------------------------------------------------
// 1. Import & config validation
// ---------------------------------------------------------------------------

test("createAsteriskDriver validates stagingRoot via generateConfig and rejects invalid configs", () => {
  const clock = virtualClock();
  const base = {
    stagingRoot: SYNTHETIC_STAGE_ROOT,
    spawnProcess: () => new FakeProcess(),
    runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    clock,
  };

  for (const badRoot of [
    "",
    "relative/stage",
    "/tmp/has space",
    "/tmp/../escape",
    "/tmp/./dot",
    `/${"a".repeat(100)}`,
    123,
  ]) {
    assert.throws(() =>
      createAsteriskDriver({ ...base, stagingRoot: badRoot }),
    );
  }

  assert.throws(
    () => createAsteriskDriver({ ...base, spawnProcess: "nope" }),
    EvidenceError,
  );
  assert.throws(
    () => createAsteriskDriver({ ...base, runCommand: null }),
    EvidenceError,
  );
  assert.throws(
    () => createAsteriskDriver({ ...base, clock: { now: () => 0 } }),
    EvidenceError,
  );
  assert.throws(
    () => createAsteriskDriver({ ...base, commandTimeoutMs: 0 }),
    EvidenceError,
  );
  assert.throws(
    () => createAsteriskDriver({ ...base, timingTestTimeoutMs: -5 }),
    EvidenceError,
  );
  assert.throws(
    () => createAsteriskDriver({ ...base, extraUnknown: true }),
    EvidenceError,
  );
});

test("createAsteriskDriver returns a plain unfrozen runtime.md driver object", () => {
  const { driver, spawnCalls, commandCalls } = makeHarness({
    driverOverrides: { pollIntervalMs: 10, stopGraceMs: 25 },
  });

  assert.equal(Object.getPrototypeOf(driver), Object.prototype);
  assert.equal(Object.isFrozen(driver), false);
  assert.deepEqual(Object.keys(driver).sort(), [
    "now",
    "pollIntervalMs",
    "probePreStart",
    "sleep",
    "spawn",
    "stopGraceMs",
  ]);
  assert.equal(typeof driver.spawn, "function");
  assert.equal(typeof driver.probePreStart, "function");
  assert.equal(typeof driver.now, "function");
  assert.equal(typeof driver.sleep, "function");
  assert.equal(spawnCalls.length, 0);
  assert.equal(commandCalls.length, 0);
});

// ---------------------------------------------------------------------------
// 2. Controlled spawn(authorizedIdentity) & handle binding
// ---------------------------------------------------------------------------

test("spawn pins daemon, config, cwd and LD_LIBRARY_PATH to the single private staging and binds authorizedIdentity", () => {
  const ns = freshNamespace();
  const iso = Object.freeze(isolation(ns));
  const { driver, spawnCalls } = makeHarness();

  const handle = driver.spawn(iso);
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0], {
    binary: SYNTHETIC_DAEMON,
    args: ["-f", "-C", SYNTHETIC_CONF],
    options: {
      cwd: SYNTHETIC_STAGE_ROOT,
      env: { LD_LIBRARY_PATH: SYNTHETIC_LIB_DIR },
    },
  });
  assert.ok(
    SYNTHETIC_PLAN.requiredFiles.includes("opt/drts-pbx/sbin/asterisk"),
  );
  assert.equal(handle.environment, "isolated_hosted");
  assert.equal(handle.runNamespaceHash, ns);
  assert.equal(handle.candidateSha, iso.candidateSha);
  assert.ok(Number.isSafeInteger(handle.pid) && handle.pid > 0);
  assert.equal(Object.isFrozen(handle), true);
  assert.throws(() => {
    handle.environment = "production";
  }, TypeError);
});

test("spawn rejects invalid/non-isolated identity, invalid raw child, and reused raw child", async () => {
  const ns = freshNamespace();
  const iso = isolation(ns);

  const { driver: d1, spawnCalls: c1 } = makeHarness();
  assert.throws(
    () => d1.spawn({ ...iso, environment: "production" }),
    EvidenceError,
  );
  assert.throws(
    () => d1.spawn({ ...iso, runNamespaceHash: "bad" }),
    EvidenceError,
  );
  assert.equal(c1.length, 0);

  const { driver: d2 } = makeHarness({ spawnProcessImpl: () => null });
  assert.throws(() => d2.spawn(iso), EvidenceError);

  const { driver: d3 } = makeHarness({
    spawnProcessImpl: () => ({ pid: 1234, once() {}, kill() {} }),
  });
  assert.throws(() => d3.spawn(iso), EvidenceError);

  const sharedRaw = new FakeProcess();
  const { driver: d4 } = makeHarness({ spawnProcessImpl: () => sharedRaw });
  d4.spawn(iso);
  assert.throws(() => d4.spawn(isolation(freshNamespace())), EvidenceError);

  await assert.rejects(
    () => d4.probePreStart(new FakeProcess()),
    (err) =>
      err instanceof EvidenceError &&
      err.path === "asteriskDriver.child" &&
      err.code === "unknown_process_handle",
  );
});

test("spawn rejects reusing the same raw child across distinct driver instances (even after SIGTERM exit)", async () => {
  const shared = new FakeProcess();
  const ns1 = freshNamespace();
  const { driver: driver1 } = makeHarness({
    spawnProcessImpl: () => shared,
  });
  const started1 = await startRuntime({
    isolation: isolation(ns1),
    build: validBuild(ns1),
    driver: driver1,
    readyTimeoutMs: 10000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(started1.ok, true);
  assert.equal(started1.status, "ready");
  const stopped1 = await stopRuntime(ns1);
  assert.equal(stopped1.status, "stopped");
  assert.deepEqual(shared.calls, ["SIGTERM"]);

  const driver2 = createAsteriskDriver({
    stagingRoot: "/tmp/drts-synthetic-pbx-stage-2",
    spawnProcess: () => shared,
    runCommand: async (_bin, args) => syntheticCliResponses()[args.at(-1)],
    clock: virtualClock(),
  });
  assert.throws(
    () => driver2.spawn(isolation(freshNamespace())),
    (err) =>
      err instanceof EvidenceError &&
      err.path === "asteriskDriver.rawChild" &&
      err.code === "process_handle_reused",
  );

  const ns2 = freshNamespace();
  const started2 = await startRuntime({
    isolation: isolation(ns2),
    build: validBuild(ns2),
    driver: driver2,
    readyTimeoutMs: 10000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(started2.ok, false);
  assert.equal(started2.status, "failed");
  assert.deepEqual(shared.calls, ["SIGTERM"]);
});

// ---------------------------------------------------------------------------
// 3. Direct integration with startRuntime & runAsteriskLifecycle
// ---------------------------------------------------------------------------

test("driver plugs directly into startRuntime, queries staging socket with -r before -s, and stops cleanly", async () => {
  const ns = freshNamespace();
  const iso = isolation(ns);
  const { driver, commandCalls, procs } = makeHarness();

  const started = await startRuntime({
    isolation: iso,
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 10000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  assert.equal(started.ok, true);
  assert.equal(started.status, "ready");
  assert.equal(commandCalls.length, 6);
  for (const call of commandCalls) {
    assert.equal(call.binary, SYNTHETIC_DAEMON);
    assert.deepEqual(call.args.slice(0, 6), [
      "-C",
      SYNTHETIC_CONF,
      "-r",
      "-s",
      SYNTHETIC_CTL,
      "-x",
    ]);
    assert.equal(call.options.cwd, SYNTHETIC_STAGE_ROOT);
    assert.deepEqual(call.options.env, {
      LD_LIBRARY_PATH: SYNTHETIC_LIB_DIR,
    });
    assert.equal(
      call.options.timeoutMs,
      call.args[6] === "timing test" ? 5000 : 2000,
    );
    assert.ok(call.options.signal instanceof AbortSignal);
    assert.equal(call.options.signal.aborted, false);
  }
  assert.deepEqual(
    commandCalls.map((c) => c.args[6]),
    [
      "core show version",
      "module show",
      "pjsip show transports",
      "pjsip show endpoint spike-endpoint",
      "dialplan show sip-ua-spike",
      "timing test",
    ],
  );

  const stopped = await stopRuntime(ns);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, "stopped");
  assert.deepEqual(procs[0].calls, ["SIGTERM"]);
});

test("startRuntime retries when poll 1 socket is unavailable and reaches ready on poll 2", async () => {
  const ns = freshNamespace();
  let versionAttempts = 0;
  const responses = syntheticCliResponses({
    "core show version": () => {
      versionAttempts += 1;
      if (versionAttempts === 1) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Unable to connect to remote asterisk (does ${SYNTHETIC_CTL} exist?)\n`,
        };
      }
      return { exitCode: 0, stdout: syntheticCoreVersion(), stderr: "" };
    },
  });
  const { driver } = makeHarness({ responses });

  const started = await startRuntime({
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 10000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  assert.equal(started.ok, true);
  assert.equal(started.status, "ready");
  assert.equal(versionAttempts, 2);

  const stopped = await stopRuntime(ns);
  assert.equal(stopped.status, "stopped");
});

function makeIds(tag) {
  return {
    callIdHash: h(`call-${tag}`),
    channelIdHash: h(`channel-${tag}`),
    bridgeIdHash: h(`bridge-${tag}`),
    externalMediaIdHash: h(`media-${tag}`),
  };
}

function makeLifecycleRequest(
  ns,
  driver,
  {
    signal,
    onCallActive,
    cause = NORMAL_CLEARING_CAUSE,
    initiatedBy = "ua",
  } = {},
) {
  const ids = makeIds(ns);
  return {
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 10000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
    signal,
    onCallActive,
    ua: {
      startCall: async () => ({
        callIdHash: ids.callIdHash,
        handle: { id: "ua" },
      }),
      hangupCall: async () => ({
        sip: {
          callIdHash: ids.callIdHash,
          source: "sip_ua",
          inviteMs: 80,
          answeredMs: 120,
          answerStatus: 200,
          endedMs: 2520,
          hangupCause: cause,
          trace: artifact(`sip-${ns}`),
        },
      }),
      abortCall: async () => ({
        sip: {
          callIdHash: ids.callIdHash,
          source: "sip_ua",
          inviteMs: 80,
          answeredMs: 120,
          answerStatus: 200,
          endedMs: 2520,
          hangupCause: cause,
          trace: artifact(`sip-abort-${ns}`),
        },
      }),
    },
    probes: {
      probeInCall: async () => ({
        runNamespaceHash: ns,
        ari: {
          callIdHash: ids.callIdHash,
          channelIdHash: ids.channelIdHash,
          bridgeIdHash: ids.bridgeIdHash,
          externalMediaIdHash: ids.externalMediaIdHash,
          source: "asterisk_ari",
          channelStartedMs: 100,
          bridgeJoinedMs: 140,
          externalMediaStartedMs: 180,
        },
      }),
      probeRtpCounters: async () => ({
        runNamespaceHash: ns,
        callIdHash: ids.callIdHash,
        channelIdHash: ids.channelIdHash,
        externalMediaIdHash: ids.externalMediaIdHash,
        uaToPbx: {
          packets: 120,
          payloadBytes: 19200,
          lostPackets: 0,
          jitterUs: 450,
          ssrcHash: h("ssrc-ua"),
        },
        pbxToUa: {
          packets: 118,
          payloadBytes: 18880,
          lostPackets: 0,
          jitterUs: 520,
          ssrcHash: h("ssrc-pbx"),
        },
        trace: artifact(`rtp-${ns}`),
      }),
      probeHangup: async () => ({
        runNamespaceHash: ns,
        callIdHash: ids.callIdHash,
        channelIdHash: ids.channelIdHash,
        cause,
        causeText:
          cause === NORMAL_CLEARING_CAUSE
            ? "Normal Clearing"
            : "Normal, Unspecified",
        initiatedBy,
        endedMs: 2510,
      }),
      probePostHangup: async () => ({
        runNamespaceHash: ns,
        wait: {
          timeoutMs: 5000,
          waitedMs: 40,
          timedOut: false,
          settledAtMs: 35,
        },
        releasedResourceIds: {
          channelIdHash: ids.channelIdHash,
          bridgeIdHash: ids.bridgeIdHash,
          externalMediaIdHash: ids.externalMediaIdHash,
        },
        cleanup: {
          openChannels: 0,
          openBridges: 0,
          openExternalMedia: 0,
          openProviderSessions: 0,
          orphanedFixtures: 0,
          orphanedOffers: 0,
          orphanedRecordings: 0,
          trace: artifact(`cleanup-${ns}`),
        },
      }),
      probeChannelEnd: async () => ({
        runNamespaceHash: ns,
        callIdHash: ids.callIdHash,
        channelIdHash: ids.channelIdHash,
        channelEndedMs: 2520,
        timeline: artifact(`ari-timeline-${ns}`),
      }),
    },
  };
}

test("driver plugs directly into runAsteriskLifecycle for completed call", async () => {
  const ns = freshNamespace();
  const { driver } = makeHarness();
  const result = await runAsteriskLifecycle(makeLifecycleRequest(ns, driver));

  assert.equal(result.ok, true);
  assert.equal(result.status, "pass");
  assert.equal(result.callOutcome, "completed");
  assert.equal(result.zeroOrphans, true);
  assert.equal(result.runtime.finalStatus, "stopped");
});

test("driver plugs directly into runAsteriskLifecycle for interrupted call", async () => {
  const ns = freshNamespace();
  const { driver } = makeHarness();
  const abort = new AbortController();
  const result = await runAsteriskLifecycle(
    makeLifecycleRequest(ns, driver, {
      signal: abort.signal,
      cause: 31,
      initiatedBy: "abort",
      onCallActive: async () => {
        abort.abort("synthetic-interrupt");
      },
    }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.status, "pass");
  assert.equal(result.callOutcome, "interrupted");
  assert.equal(result.zeroOrphans, true);
  assert.equal(result.runtime.finalStatus, "stopped");
});

test("pre-ready AbortSignal cancels cleanly without calling UA", async () => {
  const ns = freshNamespace();
  const abort = new AbortController();
  const responses = syntheticCliResponses({
    "core show version": () => {
      abort.abort("pre-ready-cancel");
      return { exitCode: 1, stdout: "", stderr: "starting" };
    },
  });
  const { driver, procs } = makeHarness({ responses });

  let uaCalled = false;
  const req = makeLifecycleRequest(ns, driver, { signal: abort.signal });
  req.ua.startCall = async () => {
    uaCalled = true;
    throw new Error("should not run");
  };

  const result = await runAsteriskLifecycle(req);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "cancelled_before_ready");
  assert.equal(uaCalled, false);
  assert.equal(result.runtime.finalStatus, "cancelled");
  assert.deepEqual(procs[0].calls, ["SIGTERM"]);
});

// ---------------------------------------------------------------------------
// 4. Negative controls judged by checkPreStart (driver does not duplicate PINS)
// ---------------------------------------------------------------------------

test("checkPreStart rejects wrong core show version passed through by driver", async () => {
  const ns = freshNamespace();
  const { driver } = makeHarness({
    responses: syntheticCliResponses({
      "core show version": {
        exitCode: 0,
        stdout: syntheticCoreVersion("22.6.0"),
        stderr: "",
      },
    }),
  });

  const started = await startRuntime({
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  assert.equal(started.ok, false);
  assert.equal(started.reason, "pre_start_rejected");
  assert.ok(
    started.preStart.reasons.some((r) => r.includes("pinned Asterisk version")),
  );
});

test("checkPreStart rejects missing required module", async () => {
  const ns = freshNamespace();
  const missing = PINS.requiredModules.filter((m) => m !== "res_srtp.so");
  const { driver } = makeHarness({
    responses: syntheticCliResponses({
      "module show": {
        exitCode: 0,
        stdout: syntheticModuleShow(missing),
        stderr: "",
      },
    }),
  });

  const started = await startRuntime({
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  assert.equal(started.ok, false);
  assert.equal(started.reason, "pre_start_rejected");
  assert.ok(
    started.preStart.reasons.some((r) => r.includes("required module set")),
  );
});

test("checkPreStart rejects extra unexpected Running module", async () => {
  const ns = freshNamespace();
  const extra = [...PINS.requiredModules, "res_timing_pthread.so"];
  const { driver } = makeHarness({
    responses: syntheticCliResponses({
      "module show": {
        exitCode: 0,
        stdout: syntheticModuleShow(extra),
        stderr: "",
      },
    }),
  });

  const started = await startRuntime({
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  assert.equal(started.ok, false);
  assert.equal(started.reason, "pre_start_rejected");
  assert.ok(
    started.preStart.reasons.some((r) => r.includes("required module set")),
  );
});

test("driver excludes Not Running modules so checkPreStart rejects them", async () => {
  const ns = freshNamespace();
  const entries = PINS.requiredModules.map((name) =>
    name === "res_srtp.so" ? { name, status: "Not Running" } : { name },
  );
  const { driver } = makeHarness({
    responses: syntheticCliResponses({
      "module show": {
        exitCode: 0,
        stdout: syntheticModuleShow(entries),
        stderr: "",
      },
    }),
  });

  const child = driver.spawn(isolation(ns));
  const record = await driver.probePreStart(child);
  assert.ok(record);
  assert.equal(record.moduleShow.includes("res_srtp.so"), false);
  assert.equal(record.moduleShow.length, PINS.requiredModules.length - 1);

  const ns2 = freshNamespace();
  const { driver: d2 } = makeHarness({
    responses: syntheticCliResponses({
      "module show": {
        exitCode: 0,
        stdout: syntheticModuleShow(entries),
        stderr: "",
      },
    }),
  });
  const started = await startRuntime({
    isolation: isolation(ns2),
    build: validBuild(ns2),
    driver: d2,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  assert.equal(started.ok, false);
  assert.equal(started.reason, "pre_start_rejected");
});

test("driver emits empty moduleShow when all modules are Not Running and checkPreStart rejects", async () => {
  const ns = freshNamespace();
  const entries = PINS.requiredModules.map((name) => ({
    name,
    status: "Not Running",
  }));
  const { driver } = makeHarness({
    responses: syntheticCliResponses({
      "module show": {
        exitCode: 0,
        stdout: syntheticModuleShow(entries),
        stderr: "",
      },
    }),
  });

  const started = await startRuntime({
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });

  assert.equal(started.ok, false);
  assert.equal(started.reason, "pre_start_rejected");
  assert.ok(
    started.preStart.reasons.some((r) => r.includes("invalid_list_size")),
  );
});

for (const [iface, expectedModule] of [
  ["pthread", "res_timing_pthread.so"],
  ["DAHDI", "res_timing_dahdi.so"],
  ["kqueue", "res_timing_kqueue.so"],
]) {
  test(`timing test reporting '${iface}' maps to ${expectedModule} (never PINS) and checkPreStart rejects`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "timing test": {
          exitCode: 0,
          stdout: syntheticTimingTest({ iface }),
          stderr: "",
        },
      }),
    });

    const child = driver.spawn(isolation(ns));
    const record = await driver.probePreStart(child);
    assert.ok(record);
    assert.equal(record.timingTest.module, expectedModule);

    const ns2 = freshNamespace();
    const { driver: d2 } = makeHarness({
      responses: syntheticCliResponses({
        "timing test": {
          exitCode: 0,
          stdout: syntheticTimingTest({ iface }),
          stderr: "",
        },
      }),
    });
    const started = await startRuntime({
      isolation: isolation(ns2),
      build: validBuild(ns2),
      driver: d2,
      readyTimeoutMs: 5000,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(started.ok, false);
    assert.equal(started.reason, "pre_start_rejected");
    assert.ok(
      started.preStart.reasons.some((r) => r.includes("pinned timing module")),
    );
  });
}

test("module show parses module names longer than 30 characters", async () => {
  const ns = freshNamespace();
  const longName = "res_pjsip_outbound_authenticator_digest.so";
  assert.ok(longName.length > 30);
  const { driver } = makeHarness();
  const child = driver.spawn(isolation(ns));
  const record = await driver.probePreStart(child);
  assert.ok(record);
  assert.equal(record.moduleShow.includes(longName), true);
});

// ---------------------------------------------------------------------------
// 5. Timeouts, non-zero exits, signals, truncations, malformed CLI output
// ---------------------------------------------------------------------------

test("CLI command timeout via sleep, timedOut flag, or late clock return never reports ready", async () => {
  // (a) sleep expires before runCommand resolves
  {
    const ns = freshNamespace();
    const { driver, procs } = makeHarness({
      driverOverrides: { commandTimeoutMs: 50 },
      runCommandImpl: () => new Promise(() => {}),
    });
    const started = await startRuntime({
      isolation: isolation(ns),
      build: validBuild(ns),
      driver,
      readyTimeoutMs: 200,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(started.ok, false);
    assert.equal(started.reason, "ready_timeout");
    assert.deepEqual(procs[0].calls, ["SIGTERM"]);
  }

  // (b) result.timedOut === true
  {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "timing test": {
          exitCode: 0,
          timedOut: true,
          stdout: syntheticTimingTest(),
          stderr: "",
        },
      }),
    });
    const child = driver.spawn(isolation(ns));
    assert.equal(await driver.probePreStart(child), undefined);
  }

  // (c) fractional sub-ms clock: exact timeoutMs passes, timeoutMs + 0.1 fails
  {
    const nsPass = freshNamespace();
    const clockPass = virtualClock(false);
    const { driver: dPass } = makeHarness({
      clock: clockPass,
      driverOverrides: { timingTestTimeoutMs: 100 },
      runCommandImpl: async (_bin, args) => {
        const cmd = args[args.length - 1];
        if (cmd === "timing test") clockPass.advance(100);
        return syntheticCliResponses()[cmd];
      },
    });
    const okRecord = await dPass.probePreStart(dPass.spawn(isolation(nsPass)));
    assert.ok(okRecord);
    assert.equal(okRecord.timingTest.waitedMs, 100);

    const nsFail = freshNamespace();
    const clockFail = virtualClock(false);
    const { driver: dFail } = makeHarness({
      clock: clockFail,
      driverOverrides: { timingTestTimeoutMs: 100 },
      runCommandImpl: async (_bin, args) => {
        const cmd = args[args.length - 1];
        if (cmd === "timing test") clockFail.advance(100.1);
        return syntheticCliResponses()[cmd];
      },
    });
    const lateRecord = await dFail.probePreStart(
      dFail.spawn(isolation(nsFail)),
    );
    assert.equal(lateRecord, undefined);
  }
});

test("CLI command timeout passes timeoutMs and aborts AbortSignal while normal completion does not", async () => {
  // (a) 5 timed-out probes abort all 5 CLI calls and leave 0 open clients
  {
    let openClients = 0;
    let abortCount = 0;
    const seen = [];
    const { driver } = makeHarness({
      driverOverrides: { commandTimeoutMs: 25 },
      runCommandImpl: (_bin, _args, options) => {
        openClients += 1;
        seen.push(options);
        options.signal.addEventListener(
          "abort",
          () => {
            openClients -= 1;
            abortCount += 1;
          },
          { once: true },
        );
        return new Promise(() => {});
      },
    });
    const child = driver.spawn(isolation(freshNamespace()));
    for (let i = 0; i < 5; i += 1) {
      assert.equal(await driver.probePreStart(child), undefined);
    }
    assert.equal(abortCount, 5);
    assert.equal(openClients, 0);
    assert.equal(seen.length, 5);
    for (const options of seen) {
      assert.equal(options.timeoutMs, 25);
      assert.equal(options.signal.aborted, true);
    }
  }

  // (b) timing test timeout aborts only timing test, not earlier completed commands
  {
    const seen = [];
    const { driver } = makeHarness({
      driverOverrides: { commandTimeoutMs: 25, timingTestTimeoutMs: 40 },
      runCommandImpl: (_bin, args, options) => {
        const cmd = args.at(-1);
        seen.push({ cmd, options });
        if (cmd === "timing test") {
          return new Promise(() => {});
        }
        return Promise.resolve(syntheticCliResponses()[cmd]);
      },
    });
    const child = driver.spawn(isolation(freshNamespace()));
    assert.equal(await driver.probePreStart(child), undefined);
    assert.equal(seen.length, 6);
    for (const entry of seen.slice(0, 5)) {
      assert.equal(entry.options.timeoutMs, 25);
      assert.equal(entry.options.signal.aborted, false);
    }
    assert.equal(seen[5].cmd, "timing test");
    assert.equal(seen[5].options.timeoutMs, 40);
    assert.equal(seen[5].options.signal.aborted, true);
  }

  // (c) normal completion never aborts any signal
  {
    let abortCount = 0;
    const seen = [];
    const { driver } = makeHarness({
      driverOverrides: { commandTimeoutMs: 25, timingTestTimeoutMs: 40 },
      runCommandImpl: async (_bin, args, options) => {
        const cmd = args.at(-1);
        seen.push({ cmd, options });
        options.signal.addEventListener(
          "abort",
          () => {
            abortCount += 1;
          },
          { once: true },
        );
        return syntheticCliResponses()[cmd];
      },
    });
    const child = driver.spawn(isolation(freshNamespace()));
    const record = await driver.probePreStart(child);
    assert.ok(record);
    assert.equal(abortCount, 0);
    assert.equal(seen.length, 6);
    for (const entry of seen.slice(0, 5)) {
      assert.equal(entry.options.timeoutMs, 25);
      assert.equal(entry.options.signal.aborted, false);
    }
    assert.equal(seen[5].cmd, "timing test");
    assert.equal(seen[5].options.timeoutMs, 40);
    assert.equal(seen[5].options.signal.aborted, false);
  }
});

for (const [label, override] of [
  [
    "non-zero exitCode 1",
    { exitCode: 1, stdout: syntheticCoreVersion(), stderr: "err" },
  ],
  [
    "non-zero exitCode 2",
    { exitCode: 2, stdout: syntheticCoreVersion(), stderr: "err" },
  ],
  [
    "killed by signal",
    {
      exitCode: 0,
      signal: "SIGKILL",
      stdout: syntheticCoreVersion(),
      stderr: "",
    },
  ],
  [
    "explicit truncated flag",
    {
      exitCode: 0,
      truncated: true,
      stdout: syntheticCoreVersion(),
      stderr: "",
    },
  ],
  [
    "missing trailing newline",
    { exitCode: 0, stdout: syntheticCoreVersion().trimEnd(), stderr: "" },
  ],
  [
    "cut mid-line",
    { exitCode: 0, stdout: "Asterisk 22.12.0 built by\n", stderr: "" },
  ],
  [
    "No such command",
    {
      exitCode: 0,
      stdout: "No such command 'core show version'\n",
      stderr: "",
    },
  ],
  ["empty stdout", { exitCode: 0, stdout: "", stderr: "" }],
  ["rejected command", () => Promise.reject(new Error("ECONNREFUSED"))],
]) {
  test(`core show version failure (${label}) returns undefined and never reports ready`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({ "core show version": override }),
    });
    const started = await startRuntime({
      isolation: isolation(ns),
      build: validBuild(ns),
      driver,
      readyTimeoutMs: 200,
      stopTimeoutMs: STOP_TIMEOUT_MS,
    });
    assert.equal(started.ok, false);
    assert.equal(started.reason, "ready_timeout");
  });
}

for (const [label, stdout] of [
  [
    "missing footer",
    syntheticModuleShow(PINS.requiredModules).replace(
      /\d+ modules loaded\n$/,
      "",
    ),
  ],
  [
    "footer count mismatch",
    syntheticModuleShow(PINS.requiredModules).replace(
      `${PINS.requiredModules.length} modules loaded`,
      `${PINS.requiredModules.length - 1} modules loaded`,
    ),
  ],
  [
    "missing trailing newline",
    syntheticModuleShow(PINS.requiredModules).trimEnd(),
  ],
  [
    "invalid status",
    syntheticModuleShow([
      ...PINS.requiredModules.slice(0, -1),
      { name: "res_srtp.so", status: "Pending" },
    ]),
  ],
  [
    "duplicate module name",
    syntheticModuleShow([...PINS.requiredModules, "res_srtp.so"]),
  ],
  ["No such command", "No such command 'module show'\n"],
]) {
  test(`module show malformed/truncated output (${label}) returns undefined`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "module show": { exitCode: 0, stdout, stderr: "" },
      }),
    });
    assert.equal(
      await driver.probePreStart(driver.spawn(isolation(ns))),
      undefined,
    );
  });
}

for (const [label, stdout] of [
  [
    "cut before ticks line",
    "Attempting to test a timer with 50 ticks per second.\nUsing the 'timerfd' timing module for this test.\n",
  ],
  ["missing trailing newline", syntheticTimingTest().trimEnd()],
  [
    "Failed to open timing fd",
    "Attempting to test a timer with 50 ticks per second.\nFailed to open timing fd\n",
  ],
  [
    "Timer failed to acknowledge",
    "Attempting to test a timer with 50 ticks per second.\nUsing the 'timerfd' timing module for this test.\nTimer failed to acknowledge.\n",
  ],
  [
    "poll timed out",
    "Attempting to test a timer with 50 ticks per second.\nUsing the 'timerfd' timing module for this test.\npoll() timed out!  This is bad.\nIt has been 1000 milliseconds, and we got 0 timer ticks\n",
  ],
  ["zero ticks", syntheticTimingTest({ ticks: 0 })],
  ["unknown timing interface", syntheticTimingTest({ iface: "mystery" })],
]) {
  test(`timing test failure/unknown format (${label}) returns undefined`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "timing test": { exitCode: 0, stdout, stderr: "" },
      }),
    });
    assert.equal(
      await driver.probePreStart(driver.spawn(isolation(ns))),
      undefined,
    );
  });
}

test("pjsip show endpoint accepts 1-line header and reduced child-header subset", async () => {
  for (const childHeaders of [
    [],
    [
      SYNTHETIC_ENDPOINT_CHILD_HEADERS[3],
      SYNTHETIC_ENDPOINT_CHILD_HEADERS[4],
      SYNTHETIC_ENDPOINT_CHILD_HEADERS[5],
    ],
  ]) {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "pjsip show endpoint spike-endpoint": {
          exitCode: 0,
          stdout: syntheticPjsipEndpoint({ childHeaders }),
          stderr: "",
        },
      }),
    });
    const record = await driver.probePreStart(driver.spawn(isolation(ns)));
    assert.ok(record);
    assert.equal(record.pjsip.endpointLoaded, true);
  }
});

for (const [label, stdout] of [
  ["missing trailing double newline", syntheticPjsipEndpoint().slice(0, -1)],
  [
    "missing header separator ===",
    syntheticPjsipEndpoint({ includeSeparator: false }),
  ],
  [
    "unknown header line before ===",
    syntheticPjsipEndpoint({
      childHeaders: [
        ...SYNTHETIC_ENDPOINT_CHILD_HEADERS,
        "   Unknown:  <Mystery..........>",
      ],
    }),
  ],
  [
    "duplicate child header before ===",
    syntheticPjsipEndpoint({
      childHeaders: [
        SYNTHETIC_ENDPOINT_CHILD_HEADERS[3],
        SYNTHETIC_ENDPOINT_CHILD_HEADERS[3],
      ],
    }),
  ],
  [
    "cut before ParameterName table",
    syntheticPjsipEndpoint().split("ParameterName")[0],
  ],
  ["Unable to find object", "Unable to find object spike-endpoint.\n\n"],
  ["Invalid endpoint state", syntheticPjsipEndpoint({ state: "Invalid" })],
  [
    "mismatched transport",
    syntheticPjsipEndpoint({ transport: "other-transport" }),
  ],
  ["mismatched context", syntheticPjsipEndpoint({ context: "other-context" })],
]) {
  test(`pjsip show endpoint failure (${label}) returns undefined`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "pjsip show endpoint spike-endpoint": {
          exitCode: 0,
          stdout,
          stderr: "",
        },
      }),
    });
    assert.equal(
      await driver.probePreStart(driver.spawn(isolation(ns))),
      undefined,
    );
  });
}

for (const [label, stdout] of [
  ["missing footer", syntheticDialplanShow().replace(/-= .* =-\n$/, "")],
  ["missing trailing newline", syntheticDialplanShow().trimEnd()],
  [
    "extension count mismatch",
    syntheticDialplanShow({
      footerCounts: { extCount: 2, prioCount: 2, ctxCount: 1 },
    }),
  ],
  [
    "priority count mismatch",
    syntheticDialplanShow({
      footerCounts: { extCount: 1, prioCount: 3, ctxCount: 1 },
    }),
  ],
  [
    "There is no existence of",
    "There is no existence of 'sip-ua-spike' context\n",
  ],
  ["wrong context", syntheticDialplanShow({ context: "wrong-context" })],
  [
    "missing media-spike extension",
    syntheticDialplanShow({ extension: "other-exten" }),
  ],
]) {
  test(`dialplan show failure (${label}) returns undefined`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "dialplan show sip-ua-spike": { exitCode: 0, stdout, stderr: "" },
      }),
    });
    assert.equal(
      await driver.probePreStart(driver.spawn(isolation(ns))),
      undefined,
    );
  });
}

// ---------------------------------------------------------------------------
// 6. Negative controls: transportBound requires live transport evidence
// ---------------------------------------------------------------------------

for (const [label, stdout] of [
  ["No objects found", "No objects found.\n\n"],
  [
    "missing Objects found footer",
    syntheticPjsipTransports().replace(/Objects found: \d+\n\n$/, ""),
  ],
  [
    "Objects found 1 with zero Transport rows (find_state_by_transport NULL)",
    syntheticPjsipTransports([], { reportedCount: 1 }),
  ],
  [
    "only another transport listed",
    syntheticPjsipTransports([
      {
        id: "other-transport",
        type: "udp",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:15060",
      },
    ]),
  ],
  [
    "ws transport (non-bindable)",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "ws",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:15060",
      },
    ]),
  ],
  [
    "wss transport (non-bindable)",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "wss",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:15060",
      },
    ]),
  ],
  [
    "tcp instead of configured udp",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "tcp",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:15060",
      },
    ]),
  ],
  [
    "Unknown transport type",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "Unknown",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:15060",
      },
    ]),
  ],
  [
    "zero port 127.0.0.1:0",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "udp",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:0",
      },
    ]),
  ],
  [
    "wildcard 0.0.0.0:0",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "udp",
        cos: 0,
        tos: 0,
        bindAddress: "0.0.0.0:0",
      },
    ]),
  ],
  [
    "wrong port 127.0.0.1:5060",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "udp",
        cos: 0,
        tos: 0,
        bindAddress: "127.0.0.1:5060",
      },
    ]),
  ],
  [
    "wrong address 0.0.0.0:15060",
    syntheticPjsipTransports([
      {
        id: "spike-transport",
        type: "udp",
        cos: 0,
        tos: 0,
        bindAddress: "0.0.0.0:15060",
      },
    ]),
  ],
  [
    "raw etc/pjsip.conf text echoed",
    SYNTHETIC_PLAN.templates["etc/pjsip.conf"],
  ],
]) {
  test(`transportBound is never inferred true when pjsip show transports reports: ${label}`, async () => {
    const ns = freshNamespace();
    const { driver } = makeHarness({
      responses: syntheticCliResponses({
        "pjsip show transports": { exitCode: 0, stdout, stderr: "" },
      }),
    });
    const record = await driver.probePreStart(driver.spawn(isolation(ns)));
    assert.equal(record, undefined);
  });
}

// ---------------------------------------------------------------------------
// Recorded stdout of the pinned package
// ---------------------------------------------------------------------------

const RECORDED_CLI = Object.fromEntries(
  Object.entries(
    JSON.parse(
      readFileSync(new URL("cli-output-22.12.0.json", import.meta.url), "utf8"),
    ),
  ).map(([command, lines]) => [
    command,
    { exitCode: 0, stdout: lines.join("\n"), stderr: "" },
  ]),
);
const NO_ETHERNET_NOTICE = `${RECORDED_CLI["core show version"].stdout.split("\n")[0]}\n`;

async function startWith(responses) {
  const ns = freshNamespace();
  const { driver } = makeHarness({ responses });
  const started = await startRuntime({
    isolation: isolation(ns),
    build: validBuild(ns),
    driver,
    readyTimeoutMs: 5000,
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
  if (started.ok) {
    assert.equal((await stopRuntime(ns)).ok, true);
  }
  return started;
}

test("recorded output of the pinned package passes the driver and checkPreStart", async () => {
  const started = await startWith(syntheticCliResponses(RECORDED_CLI));
  assert.equal(started.ok, true, JSON.stringify(started));
});

test("the no-Ethernet notice is accepted once and only as the first line", async () => {
  const plain = syntheticCoreVersion();
  for (const [stdout, ready] of [
    [`${NO_ETHERNET_NOTICE}${plain}`, true],
    [`${NO_ETHERNET_NOTICE}${NO_ETHERNET_NOTICE}${plain}`, false],
    [`${plain}${NO_ETHERNET_NOTICE}`, false],
    [`No ethernet interface found\n${plain}`, false],
    [NO_ETHERNET_NOTICE, false],
  ]) {
    const started = await startWith(
      syntheticCliResponses({
        "core show version": { exitCode: 0, stdout, stderr: "" },
      }),
    );
    assert.equal(started.ok, ready, JSON.stringify(stdout));
  }
});

test("a built-in module that is missing, stopped or renamed is still rejected", async () => {
  const recorded = RECORDED_CLI["module show"].stdout;
  for (const stdout of [
    recorded
      .replace(/^udptl .*\n/mu, "")
      .replace(/^\d+(?= modules loaded$)/mu, (count) => count - 1),
    recorded.replace(/^(udptl .*)Running {4}/mu, "$1Not Running"),
    recorded.replace(/^udptl {3}/mu, "udptl.so"),
  ]) {
    assert.notEqual(stdout, recorded);
    const started = await startWith(
      syntheticCliResponses({
        "module show": { exitCode: 0, stdout, stderr: "" },
      }),
    );
    assert.equal(started.ok, false);
    assert.equal(started.reason, "pre_start_rejected");
    assert.ok(
      started.preStart.reasons.some((r) => r.includes("required module set")),
      JSON.stringify(started.preStart),
    );
  }
});
