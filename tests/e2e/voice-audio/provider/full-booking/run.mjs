import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "../../api-db/postgres-run.ts";
import fixtures from "../../api-db/run-fixture.ts";
import { formatSafeStructuredLog } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  B02_PICKUP_TIME,
  B03_PICKUP_TIME,
  assertTaipeiMidnightMargin,
  authorizeBudget,
  callCost,
  cases,
  dev5Branches,
  probeCost,
  probeSpeech,
  profile,
  runMode,
  scheduledDispatchExpectation,
  stopMicros,
  tomorrowTaipeiSlot,
} from "./policy.mjs";
import { corpus, createOtpSynthesizer } from "./caller.mjs";
import db from "./database.ts";
import { exercise } from "./runtime.mjs";
import { renderReadback, writeNotice } from "./media.mjs";
import { noticeDigit } from "./settlement.mjs";
import {
  cutAnswer,
  probeTranscription,
  spokenSummary,
} from "./transcript-probe.mjs";

const env = process.env;
const summary = {
  sim_channel: "full_booking",
  mode: runMode,
  candidate_sha: env.CANDIDATE_SHA,
  run_id: env.RUN_ID,
  passed: false,
  stage: "authorization",
  calls: [],
};
const noticeFolder = await mkdtemp(join(tmpdir(), "voice-notice-"));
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
  summary.prior_micros = authorizeBudget(
    env.RUN_NUMBER,
    env.RUN_ATTEMPT,
    env.PRIOR_MICROS,
  );
  summary.run_micros = 0;
  summary.cumulative_micros = summary.prior_micros;
  const nowMs = Date.now();
  if (runMode === "full_booking") {
    summary.stage = "midnight_guard";
    assertTaipeiMidnightMargin(nowMs);
  }
  summary.stage = "synthesis";
  if (runMode === "transcription_probe") return probe();
  if (runMode !== "full_booking") throw Error();
  const speech = await clearSpeech({ A: [...dev5Branches] });
  const clips = new Map(
    [...speech.clips.A].map(([branch, { frames }]) => [branch, frames]),
  );
  const notice = await writeNotice(noticeFolder);
  const otpSpeaker = createOtpSynthesizer();
  const rawInterCallDelayMs = Number(env.WALKTHROUGH_INTER_CALL_DELAY_MS ?? 0);
  const interCallDelayMs =
    Number.isSafeInteger(rawInterCallDelayMs) &&
    rawInterCallDelayMs > 0 &&
    rawInterCallDelayMs <= 120_000
      ? rawInterCallDelayMs
      : 0;
  let lifecycle = {
    b02PickupAt: tomorrowTaipeiSlot(nowMs, B02_PICKUP_TIME).iso,
    b03PickupAt: tomorrowTaipeiSlot(nowMs, B03_PICKUP_TIME).iso,
  };
  summary.dispatch_expectation = scheduledDispatchExpectation;
  summary.stage = "calls";
  try {
    await postgres.withVoiceAudioDatabase(env, async (run) => {
      // The line records its calls: this notice, then the caller's key.
      const fixture = await fixtures.seedVoiceAudioRun(run, {
        consentEvidenceRef: "synthetic-recording-consent",
        disclosureTextVersion: "synthetic-1",
        noticeAudio: {
          sha256: notice.sha256,
          format: "ulaw",
          expectedDigit: noticeDigit,
        },
      });
      await db.enableReservationSupply(run, fixture);
      for (const scenario of cases) {
        const report = {
          ...profile,
          scenario,
          call_id: randomUUID() + "@127.0.0.1",
          candidate_sha: summary.candidate_sha,
          synthetic: true,
          geo: "isolated_geocoding_fixture",
          geo_micros: 0,
          cost_micros: null,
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
          schema: run.schema,
        };
        summary.calls.push(report);
        try {
          report.stage = "seed";
          if (scenario === "B03") otpSpeaker.warm();
          lifecycle = await exercise({
            run,
            fixture,
            clips,
            notice,
            report,
            principal: env.RUNTIME_SA,
            lifecycle,
            synthesizeOtp: (code) => otpSpeaker.synthesize(code),
          });
          report.stage = "verified";
          report.passed = true;
        } catch {
          // Never serialize an exception, child output or request data.
          report.passed = false;
        }
        try {
          Object.assign(report, callCost(report));
          summary.run_micros += report.cost_micros;
          summary.cumulative_micros += report.cost_micros;
        } catch {
          summary.run_micros = summary.cumulative_micros = null;
          report.budget_stop = true;
        }
        if (report.budget_stop || report.cost_micros >= stopMicros) {
          report.passed = false;
          summary.stage = "budget_stop";
          return;
        }
        if (!report.passed) break;
        if (scenario === "B02" && interCallDelayMs > 0) {
          summary.inter_call_delay_ms = interCallDelayMs;
          await sleep(interCallDelayMs);
        }
      }
    });
  } finally {
    otpSpeaker.close();
  }
  summary.passed =
    summary.calls.length === cases.length &&
    summary.calls.every((call) => call.passed && call.unauthorized_mutation !== true);
  summary.stage = "finished";
}
// Everything the caller will say, checked as the worker will hear and send it.
// An unclear sentence ends the job before any connection or cost.
async function clearSpeech(plan) {
  const wav = await renderReadback(spokenSummary);
  const clips = await corpus(summary, plan, (frames, said) =>
    cutAnswer(frames, said, wav),
  );
  return { clips, wav };
}
// Only the isolated judgments. It leaves `passed` false whatever it finds: the
// job and its check then fail, since neither call was placed.
async function probe() {
  summary.probe = { groups: [] };
  const { clips, wav } = await clearSpeech(probeSpeech);
  summary.stage = "probe";
  try {
    await probeTranscription(summary.probe, { clips, wav });
    summary.stage = summary.probe.complete ? "finished" : "probe_stopped";
  } finally {
    summary.run_micros = probeCost(summary.probe);
    summary.cumulative_micros = summary.prior_micros + summary.run_micros;
  }
}
try {
  await main();
} catch {
  summary.passed = false;
} finally {
  await rm(noticeFolder, { recursive: true, force: true });
}
const line = formatSafeStructuredLog(summary);
writeFileSync(3, line + "\n");
process.exit(summary.passed && JSON.parse(line).passed === true ? 0 : 1);
