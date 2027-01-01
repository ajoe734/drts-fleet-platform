// The single voice audio E2E entry point. It parses the request, calls
// compose/run-harness.mjs and prints the result. Usage and the stage contract
// are in compose/README.md, "The run.mjs entry point".
//
//   node tests/e2e/voice-audio/run.mjs --candidate <sha> --profile <profile> \
//     --control <control.json> --scope <approved-scope.json>

import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLifecycleCancellation } from "./compose/lifecycle.mjs";
import {
  EXIT_CODES,
  formatReport,
  runHarness,
} from "./compose/run-harness.mjs";
import { EvidenceError } from "./evidence/format.mjs";

// The protected CLI never imports the execution adapters or constructs stages.
const protectedMode = (argv) => argv.some((arg) => arg.startsWith("--d2-"));
const self = fileURLToPath(import.meta.url);
const invoked = process.argv[1] && realpathSync(process.argv[1]) === self;
async function executionWiring() {
  const { driveCall } = await import("./compose/drive-call.mjs");
  const { createIsolatedStageFactories } =
    await import("./compose/isolated-wiring.mjs");
  return Object.freeze({
    stageFactories: Object.freeze({ ...createIsolatedStageFactories() }),
    driveCall,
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
}
export const wiring =
  invoked && protectedMode(process.argv.slice(2))
    ? {}
    : await executionWiring();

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
  { stageFactories, driveCall, timeouts, d2 } = wiring,
) {
  // Only the protected controller checkout runs this command. The scoped
  // credentials and the untrusted candidate never reach a stage factory.
  if (protectedMode(argv)) {
    if (argv[0] !== "--d2-preflight") {
      const cancellation = createLifecycleCancellation();
      const stop = (signal) => cancellation.cancel(signal);
      try {
        if (argv.length === 1 && d2) {
          const { executeD2, finalizeD2 } =
            await import("./compose/d2-execution.mjs");
          if (argv[0] === "--d2-finalize")
            return EXIT_CODES[await finalizeD2(d2)];
          if (argv[0] === "--d2-execute") {
            for (const name of ["SIGINT", "SIGTERM"]) process.on(name, stop);
            return EXIT_CODES[await executeD2(d2, cancellation)];
          }
        }
      } catch {
        // No exception contents, private receipts or job identifiers on stdout.
      } finally {
        for (const name of ["SIGINT", "SIGTERM"]) process.off(name, stop);
      }
      console.error("D2 control refused: invalid_dispatch");
      return EXIT_CODES.blocked;
    }
    let reason = "invalid_dispatch";
    try {
      if (argv.length === 1) {
        const { preflightProtectedD2 } = await import("./ci/d2-sources.mjs");
        const result = await preflightProtectedD2(process.env);
        if (result.ok) {
          reason = "summary_unavailable";
          writeFileSync(
            join(process.env.RUNNER_TEMP, "d2-preflight.json"),
            result.json,
            { mode: 0o600, flag: "wx" },
          );
          return EXIT_CODES.passed;
        }
        reason = result.reason;
      }
    } catch {
      // Never print file names, API bodies, settings or exception messages.
    }
    console.error(`D2 preflight refused: ${reason}`);
    return EXIT_CODES.blocked;
  }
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

if (invoked) {
  // If a pending cleanup ever lets the process drain, that is not a success.
  process.exitCode = EXIT_CODES.failed;
  process.exit(await main(process.argv.slice(2)));
}
