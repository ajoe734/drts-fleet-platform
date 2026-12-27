// Runs the PBX scenarios inside the network-less container that
// run-isolated.sh starts. It never runs on a host with other traffic.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { applyConfig } from "../sip-ua-preflight/apply-config.mjs";
import {
  encodeWavPcm16,
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { checkExpected, corpusInput, judgeCall } from "./judge-saved.mjs";
import { PbxPeer } from "./pbx-peer.mjs";
import { SCENARIOS } from "./pbx-scenarios.mjs";

const [evidence, stage, ...names] = process.argv.slice(2);
const password = randomBytes(24).toString("hex");
const runKey = randomBytes(32);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function command(name, args) {
  const { status, stdout, stderr, error } = spawnSync(name, args, {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (error) throw error;
  check(status === 0, `${name} ${args[0]} failed: ${stderr.trim()}`);
  return stdout;
}

const daemon = join(stage, "opt/drts-pbx/sbin/asterisk");
const asteriskEnv = {
  ...process.env,
  LD_LIBRARY_PATH: join(stage, "opt/drts-pbx/lib"),
};
const asteriskArgs = ["-C", join(stage, "etc/asterisk.conf")];
const cli = (text) =>
  spawnSync(daemon, [...asteriskArgs, "-rx", text], {
    env: asteriskEnv,
    encoding: "utf8",
    timeout: 5000,
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(name, test, waitMs = 20_000) {
  const deadline = performance.now() + waitMs;
  while (!test()) {
    check(performance.now() < deadline, `runner_timeout:${name}`);
    await sleep(20);
  }
}
const ended = (child) => child.exitCode !== null || child.signalCode !== null;
async function exited(child) {
  if (!ended(child)) {
    await new Promise((resolve) => child.once("exit", resolve));
  }
  return child.exitCode;
}

const [first, interrupt] = ["c02-confirm-kokoro", "c04-correction-kokoro"].map(
  (name) => ulawToPcm16Le(corpusInput(name).ulaw),
);
// A quarter of the corpus noise: audible, and under the worker's voice gate.
// PCMU has no code for most of these samples, so encode them once here.
const noise = ulawToPcm16Le(
  pcm16LeToUlaw(
    Buffer.from(
      Int16Array.from(
        new Int16Array(
          Uint8Array.from(
            ulawToPcm16Le(corpusInput("l01-procedural-noise").ulaw),
          ).buffer,
        ),
        (sample) => Math.round(sample / 4),
      ).buffer,
    ),
  ),
);
const silence = (frames) => Buffer.alloc(frames * 320);

const network = () =>
  command("nft", ["list", "ruleset"]) + command("tc", ["qdisc", "show"]);
const untouched = network();
function impair({ rules, qdisc, delay }) {
  const add = (text) => command("tc", `qdisc add dev lo ${text}`.split(" "));
  if (qdisc) add(qdisc);
  if (delay) add(`parent 1:2 netem ${delay}`);
  if (rules) command("nft", [rules]);
}
/** Removes the impairment and returns how many packets its rule matched. */
function restore({ rules, qdisc }) {
  let matched = null;
  if (rules) {
    const listing = command("nft", ["list", "ruleset"]);
    matched = Number(/counter packets (\d+)/u.exec(listing)?.[1] ?? 0);
    command("nft", ["flush", "ruleset"]);
  }
  if (qdisc) spawnSync("tc", ["qdisc", "del", "dev", "lo", "root"]);
  check(network() === untouched, "impairment_left_behind");
  return matched;
}

async function placeCall(scenario, directory, callerSound) {
  const file = (name) => join(directory, name);
  const children = [];
  function run(name, args, log, stdio) {
    const output = openSync(file(log), "wx");
    const child = spawn(name, args, {
      stdio: [stdio, stdio === "pipe" ? "pipe" : output, output],
    });
    children.push(child);
    return child;
  }
  const peer = new PbxPeer({ password, callerSound, ...scenario });
  try {
    // Without immediate mode, TERM would discard what the kernel still holds.
    const capture = run(
      "tcpdump",
      [
        ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
        file("sip-rtp.pcap"),
        "udp and (port 15060 or port 15061 or portrange 16000-16019)",
      ],
      "capture.log",
      "ignore",
    );
    const captureLog = () => readFileSync(file("capture.log"), "utf8");
    await Promise.all([
      until("capture", () => captureLog().includes("listening on lo")),
      peer.listen(),
    ]);
    const caller = run(
      "python3",
      [
        "-B",
        join(import.meta.dirname, "scripted_caller.py"),
        file("script.json"),
        directory,
      ],
      "caller.log",
      "pipe",
    );
    const progress = new Set();
    createInterface({ input: caller.stdout }).on("line", (line) => {
      // PJLIB prints a banner to stdout before its log level applies.
      if (line.startsWith("{")) progress.add(JSON.parse(line).event);
    });
    const reached = (event) =>
      until(`caller_${event}`, () => {
        if (progress.has(event)) return true;
        check(!ended(caller), `caller_exited_before:${event}`);
        return false;
      });
    await Promise.all([peer.answer(), reached("answered")]);
    await Promise.all([reached("script_done"), peer.finished()]);
    caller.stdin.write("stop\n");
    await reached("stopped");
    await peer.readStatistics();
    caller.stdin.write("hangup\n");
    check((await exited(caller)) === 0, "caller_failed");
    const record = await peer.close();
    // Let the last SIP packet reach the capture.
    await sleep(100);
    capture.kill("SIGTERM");
    check((await exited(capture)) === 0, "capture_failed");
    check(
      /^0 packets dropped by kernel/mu.test(captureLog()),
      "capture_dropped_packets",
    );
    return record;
  } catch (error) {
    // Leaves nothing for the next call, and keeps the first error.
    await peer.close().catch(() => {});
    throw error;
  } finally {
    for (const child of children) {
      if (!ended(child)) child.kill("SIGKILL");
    }
  }
}

async function runScenario(scenario) {
  const directory = join(evidence, scenario.name);
  mkdirSync(directory, { mode: 0o700 });
  const file = (name) => join(directory, name);
  const write = (name, bytes) =>
    writeFileSync(file(name), bytes, { flag: "wx" });
  const script = scenario.script.map((step) => {
    if (!step.wav) return step;
    write(step.wav, encodeWavPcm16({ first, noise, interrupt }[step.label]));
    return { ...step, wav: file(step.wav) };
  });
  write("script.json", JSON.stringify(script));
  let callerSound;
  if (scenario.pbxPlaysCaller) {
    callerSound = file("pbx-playback");
    write(
      "pbx-playback.sln",
      // The PBX drops the worker's audio while it plays, so end on speech.
      Buffer.concat([silence(25), first, silence(50), interrupt]),
    );
  }

  let record;
  try {
    impair(scenario);
    record = await placeCall(scenario, directory, callerSound);
  } finally {
    const impairedPackets = restore(scenario);
    write("impairment.json", JSON.stringify({ impairedPackets }));
  }
  const { ingress, ...log } = record;
  write("pbx-ingress.ulaw", ingress);
  write("peer.json", JSON.stringify(log));
  const { report, wavBytes } = judgeCall(directory, scenario, runKey);
  for (const [track, wav] of Object.entries(wavBytes ?? {})) {
    write(`track-${track}.wav`, wav);
  }
  write("report.json", JSON.stringify(report, null, 2));
  checkExpected(scenario, report);
  return report;
}

process.env.VOICE_SPIKE_ARI_PASSWORD = password;
applyConfig(stage);
delete process.env.VOICE_SPIKE_ARI_PASSWORD;
const consoleLog = openSync(join(evidence, "pbx-console.log"), "wx");
const pbx = spawn(daemon, [...asteriskArgs, "-f"], {
  env: asteriskEnv,
  stdio: ["ignore", consoleLog, consoleLog],
});
const results = [];
let failed = false;
try {
  await until("pbx_boot", () => {
    check(!ended(pbx), "pbx_exited");
    return cli("core waitfullybooted").status === 0;
  });
  // The CLI prints a warning about the missing Ethernet interface first.
  const version = cli("core show version").stdout;
  check(/^Asterisk 22\.12\.0 /mu.test(version), "unexpected_pbx_version");
  writeFileSync(join(evidence, "pbx-version.txt"), version);
  for (const name of names) {
    const scenario = SCENARIOS.find((candidate) => candidate.name === name);
    check(scenario, `unknown_scenario:${name}`);
    try {
      results.push(await runScenario(scenario));
      console.log(`ok   ${name}`);
    } catch (error) {
      failed = true;
      console.log(`FAIL ${name}: ${error.stack}`);
    }
  }
} finally {
  cli("core stop now");
  await exited(pbx);
}
check(command("ss", ["-Hnlutp"]) === "", "sockets_left_behind");
writeFileSync(join(evidence, "results.json"), JSON.stringify(results, null, 2));
for (const entry of readdirSync(evidence, {
  recursive: true,
  withFileTypes: true,
})) {
  check(
    !entry.isFile() ||
      !readFileSync(join(entry.parentPath, entry.name)).includes(password),
    "pbx_credential_in_evidence",
  );
}
process.exitCode = failed ? 1 : 0;
