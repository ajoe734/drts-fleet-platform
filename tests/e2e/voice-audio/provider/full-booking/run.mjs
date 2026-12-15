import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import postgres from "../../api-db/postgres-run.ts";
import fixtures from "../../api-db/run-fixture.ts";
import { formatSafeStructuredLog } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { cases, profile, reservationMicros, reserve } from "./policy.mjs";
import { corpus } from "./media.mjs";
import { exercise } from "./runtime.mjs";

const env = process.env;
const summary = {
  sim_channel: "full_booking",
  candidate_sha: env.CANDIDATE_SHA,
  run_id: env.RUN_ID,
  passed: false,
  stage: "authorization",
  calls: [],
};
async function main() {
  if (
    !/^[a-f0-9]{40}$/.test(env.CANDIDATE_SHA) ||
    !/^\d+$/.test(env.RUN_ID) ||
    env.CLOUD_RUN_JOB !== "voice-booking-" + env.RUN_ID ||
    env.CLOUD_RUN_TASK_ATTEMPT !== "0" ||
    env.CLOUD_RUN_TASK_COUNT !== "1" ||
    env.CLOUD_RUN_TASK_INDEX !== "0" ||
    env.PROJECT !== profile.project ||
    env.REGION !== profile.region ||
    !env.RUNTIME_SA?.endsWith(
      "@" + profile.project + ".iam.gserviceaccount.com",
    )
  )
    throw Error();
  summary.cumulative_reserved_micros = reserve(env.RUN_NUMBER, env.RUN_ATTEMPT);
  summary.stage = "synthesis";
  const clips = await corpus();
  summary.stage = "calls";
  for (const scenario of cases) {
    const report = {
      ...profile,
      scenario,
      call_id: randomUUID() + "@127.0.0.1",
      candidate_sha: summary.candidate_sha,
      synthetic: true,
      geo: "isolated_geocoding_fixture",
      geo_micros: 0,
      reserved_micros: reservationMicros,
      stage: "migration",
      passed: false,
      api: [],
      tools: [],
      connections: 0,
      usage: [],
      turns: [],
      diagnostics: { codes: [], issues: [] },
      failures: [],
      session: null,
    };
    summary.calls.push(report);
    try {
      await postgres.withVoiceAudioDatabase(env, async (run) => {
        report.schema = run.schema;
        report.stage = "seed";
        const fixture = await fixtures.seedVoiceAudioRun(run);
        await exercise({
          run,
          fixture,
          clips,
          report,
          principal: env.RUNTIME_SA,
        });
      });
      report.stage = "verified";
      report.passed = true;
    } catch {
      // Never serialize an exception, child output or request data.
      report.passed = false;
    }
    report.usage_upper_micros = report.usage.length
      ? report.usage.reduce((sum, u) => sum + u.micros, 0)
      : null;
    if (
      report.budget_stop ||
      (report.connections > 0 && !report.usage.length) ||
      report.usage_upper_micros >= reservationMicros * 0.6
    ) {
      report.passed = false;
      summary.stage = "budget_stop";
      return;
    }
  }
  summary.passed =
    summary.calls.length === cases.length &&
    summary.calls.every((call) => call.passed);
  summary.stage = "finished";
}
try {
  await main();
} catch {
  summary.passed = false;
}
const line = formatSafeStructuredLog(summary);
writeFileSync(3, line + "\n");
process.exit(summary.passed && JSON.parse(line).passed === true ? 0 : 1);
