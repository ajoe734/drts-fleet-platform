// The single voice audio E2E entry point. It parses the request, calls
// compose/run-harness.mjs and prints the result. Usage and the stage contract
// are in compose/README.md, "The run.mjs entry point".
//
//   node tests/e2e/voice-audio/run.mjs --candidate <sha> --profile <profile> \
//     --control <control.json> --scope <approved-scope.json>

import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createIsolatedStageFactories } from "./compose/isolated-wiring.mjs";
import { createLifecycleCancellation } from "./compose/lifecycle.mjs";
import {
  EXIT_CODES,
  formatReport,
  runHarness,
} from "./compose/run-harness.mjs";
import { EvidenceError } from "./evidence/format.mjs";

// Starting a call still needs the `provider` stage and `driveCall`, the next part
// of VOICE-E2E-COMPOSE-001. Until then every valid request is refused with
// `missing_stage` at `provider`, before a stage factory is called.
export const wiring = Object.freeze({
  stageFactories: Object.freeze({ ...createIsolatedStageFactories() }),
  driveCall: undefined,
  // Worst case 280 + 10 * 45 + 10 + 4 * 35 = 880 s, inside the 900 s limit of
  // the execution envelope in tools/voice-d2-live-provider. The basis of each
  // limit is in compose/README.md, "Time limits".
  timeouts: Object.freeze({
    acquireMs: 280_000,
    callMs: 45_000,
    drainMs: 10_000,
    releaseMs: 35_000,
  }),
});

function readJson(path, option) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // The parser quotes file content in its message.
    throw new EvidenceError(option, "unreadable_json");
  }
}

function parseRequest(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      candidate: { type: "string" },
      profile: { type: "string" },
      control: { type: "string" },
      scope: { type: "string" },
    },
  });
  for (const name of ["candidate", "profile", "control", "scope"]) {
    if (!values[name]) throw new EvidenceError(`--${name}`, "missing_input");
  }
  return {
    request: { candidateSha: values.candidate, profile: values.profile },
    control: readJson(values.control, "--control"),
    approvedScope: readJson(values.scope, "--scope"),
  };
}

/** Resolves with the exit code once cleanup has finished and the report is out. */
export async function main(
  argv,
  { stageFactories, driveCall, timeouts } = wiring,
) {
  const cancellation = createLifecycleCancellation();
  const stop = (signal) => cancellation.cancel(signal);
  // `on`, not `once`: a repeated signal must not kill the process mid-cleanup.
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, stop);
  try {
    let input = {};
    try {
      input = parseRequest(argv);
    } catch (error) {
      // An empty input is refused below, so the report still gets printed.
      const known = error instanceof EvidenceError;
      console.error(known ? error.message : (error.code ?? error.name));
    }
    const result = await runHarness({
      runId: randomUUID(),
      ...input,
      stageFactories,
      driveCall,
      timeouts,
      cancellation,
    });
    const report = formatReport(result);
    await new Promise((resolve) => process.stdout.write(report, resolve));
    return EXIT_CODES[result.status];
  } finally {
    for (const name of ["SIGINT", "SIGTERM"]) process.off(name, stop);
  }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  // If a pending cleanup ever lets the process drain, that is not a success.
  process.exitCode = EXIT_CODES.failed;
  process.exit(await main(process.argv.slice(2)));
}
