// The switch itself: compiled files, preloaded into a plain Node process, with
// the estimate on its own thread. The gateway is a stand-in here. The compiled
// worker on the pinned PBX is covered by pbx/run-isolated.sh.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { returned, speech } from "./line";

const SOURCES = [
  "media/audio-codec",
  "diagnostics/line-level/attach",
  "diagnostics/line-level/estimate-echo",
  "diagnostics/line-level/estimate-worker",
  "diagnostics/line-level/line-level-meter",
  "diagnostics/line-level/register",
];
const GATEWAY = `
class PbxGateway extends require("node:events") {
  start() {}
  sendAudio(id, chunk, onTransmitted) { onTransmitted?.(); }
  flush() {}
  capturePlaybackFence() { return {}; }
  async awaitPlaybackBoundary() {}
}
exports.PbxGateway = PbxGateway;`;
/** 5 s of readback, all at once, and its echo at the pace of a leg. */
const CALL = `
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PbxGateway } = require(join(process.argv[1], "pbx/pbx-gateway.js"));
let now = 5000;
performance.now = () => now;
const frames = (name) => {
  const all = new Uint8Array(readFileSync(join(process.argv[1], name)));
  return Array.from({ length: all.length / 160 }, (_, i) => all.slice(i * 160, i * 160 + 160));
};
const gateway = new PbxGateway();
gateway.start();
gateway.emit("media.started", { sessionId: "s", format: process.argv[2] });
const played = frames("played.ulaw");
gateway.capturePlaybackFence("s");
for (const frame of played) gateway.sendAudio("s", frame);
(async () => {
  for (const [i, chunk] of frames("returned.ulaw").entries()) {
    if (i === played.length) { gateway.awaitPlaybackBoundary("s"); await null; await null; }
    gateway.emit("audio.inbound", { sessionId: "s", chunk });
    now += 20;
  }
  gateway.emit("media.closed", { sessionId: "s" });
  const log = console.log;
  const wait = setTimeout(() => {}, process.argv[2] === "ulaw" && process.execArgv.includes("--require") ? 10000 : 300);
  console.log = (line) => { log(line); clearTimeout(wait); };
})();`;

let directory: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "line-level-"));
  const write = (name: string, content: string | Uint8Array) => {
    mkdirSync(dirname(join(directory, name)), { recursive: true });
    writeFileSync(join(directory, name), content);
  };
  for (const source of SOURCES)
    write(
      `${source}.js`,
      ts.transpileModule(
        readFileSync(`apps/voice-media-worker/src/${source}.ts`, "utf8"),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
          },
        },
      ).outputText,
    );
  write("pbx/pbx-gateway.js", GATEWAY);
  const played = speech(["r05-barge-in", "b03-change"]).slice(0, 40_000);
  write("played.ulaw", pcm16ToMuLaw(played));
  write(
    "returned.ulaw",
    pcm16ToMuLaw(returned(played, { ratio: 0.05, delayMs: 300 }, 1_000)),
  );
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const run = (preload: boolean, format: string) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      ...(preload
        ? ["--require", join(directory, "diagnostics/line-level/register.js")]
        : []),
      "-e",
      CALL,
      directory,
      format,
    ],
    { encoding: "utf8", timeout: 20_000, env: {} },
  );
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).lineLevel);
};

it("prints nothing without the preload", () => {
  expect(run(false, "ulaw")).toEqual([]);
});

it("says it is on once, then reports from its own thread", () => {
  const [enabled, report, ...more] = run(true, "ulaw");
  expect(enabled).toEqual({ enabled: 1 });
  expect(more).toEqual([]);
  expect(report).toMatchObject({ call: 1, readback: 1, playedMs: 5_000 });
  expect(report.echo.pct).toBeCloseTo(5, 0);
  expect(Math.abs(report.echo.delayMs - 300)).toBeLessThanOrEqual(3);
});

it("leaves a leg with another codec alone", () => {
  expect(run(true, "alaw")).toEqual([{ enabled: 1 }]);
});
