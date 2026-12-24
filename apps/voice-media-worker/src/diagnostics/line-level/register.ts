// Preload to measure the telephone line. Off unless the worker is started as
//   node --require ./dist/diagnostics/line-level/register.js dist/server.js
// See docs/03-runbooks/voice-line-echo-measurement.md.
import { isMainThread } from "node:worker_threads";
import { PbxGateway } from "../../pbx/pbx-gateway";
import { attachLineLevelMeters } from "./attach";

if (isMainThread) {
  attachLineLevelMeters(PbxGateway.prototype, (line) => console.log(line));
  console.log(JSON.stringify({ lineLevel: { enabled: 1 } }));
}
