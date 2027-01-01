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
  DEV5_POLICY,
  assertTaipeiMidnightMargin,
  authorizeBudget,
  authorizeCallBudget,
  callCost,
  cases,
  coarseStageFor,
  dev5Branches,
  probeCost,
  probeSpeech,
  profile,
  runMode,
  scheduledDispatchExpectation,
  stopMicros,
  tomorrowTaipeiSlot,
} from "./policy.mjs";
import { resolveObservedUsageMicros } from "./supervise.mjs";
import {
  corpus,
  createOtpSynthesizer,
  createSenseRecognizer,
} from "./caller.mjs";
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
const rawDeadlineAtMs = Number(env.FULL_BOOKING_DEADLINE_AT_MS);
const deadlineAtMs =
  Number.isSafeInteger(rawDeadlineAtMs) && rawDeadlineAtMs > 0
    ? rawDeadlineAtMs
    : null;
const runAbort = new AbortController();
let deadlineHit = false;
let deadlineObservedStage = "startup";
let deadlineDetailStage = "authorization";
const reportProgress = (patch) => {
  if (!process.connected || typeof process.send !== "function") return;
  try {
    process.send({ type: "progress", ...patch });
  } catch {
    // Supervisor may already have closed IPC during teardown.
  }
};
const setStage = (detailStage) => {
  summary.stage = detailStage;
  const coarse = coarseStageFor(detailStage);
  if (!deadlineHit && coarse) {
    deadlineObservedStage = coarse;
    deadlineDetailStage = detailStage;
  }
  reportProgress({ stage: coarse ?? undefined, detail_stage: detailStage });
};
const deadlineExceeded = () =>
  deadlineHit ||
  runAbort.signal.aborted ||
  (deadlineAtMs !== null && Date.now() >= deadlineAtMs);
const triggerDeadline = () => {
  if (!deadlineHit) {
    deadlineHit = true;
    const coarse = coarseStageFor(summary.stage);
    if (coarse && coarse !== "cleanup") {
      deadlineObservedStage = coarse;
      deadlineDetailStage = summary.stage;
    }
  }
  runAbort.abort();
};
const onSigterm = () => triggerDeadline();
process.on("SIGTERM", onSigterm);
const remainingBudgetMs = () =>
  deadlineAtMs === null ? Infinity : Math.max(0, deadlineAtMs - Date.now());
const noticeFolder = await mkdtemp(join(tmpdir(), "voice-notice-"));
async function main() {
  setStage("authorization");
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
    { policy: DEV5_POLICY },
  );
  summary.run_micros = 0;
  summary.cumulative_micros = summary.prior_micros;
  reportProgress({ prior_micros: summary.prior_micros });
  const nowMs = Date.now();
  if (runMode === "full_booking") {
    setStage("midnight_guard");
    assertTaipeiMidnightMargin(nowMs);
  }
  setStage("synthesis");
  if (runMode === "transcription_probe") return probe();
  if (runMode !== "full_booking") throw Error();
  const speech = await clearSpeech({ A: [...dev5Branches] });
  if (deadlineExceeded()) {
    triggerDeadline();
    return;
  }
  if (summary.caller) reportProgress({ caller: summary.caller });
  const clips = new Map();
  const clipDigests = new Map();
  for (const [branch, { frames, wireSha256 }] of speech.clips.A) {
    if (typeof wireSha256 !== "string" || !/^[a-f0-9]{64}$/.test(wireSha256))
      throw Error("clip_bytes_mismatch");
    clips.set(branch, frames);
    clipDigests.set(branch, wireSha256);
  }
  const notice = await writeNotice(noticeFolder);
  const otpSpeaker = createOtpSynthesizer();
  const senseRecognizer = createSenseRecognizer(undefined, {
    signal: runAbort.signal,
  });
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
  setStage("calls");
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
      for (const [callIndex, scenario] of cases.entries()) {
        if (deadlineExceeded()) {
          triggerDeadline();
          break;
        }
        try {
          authorizeCallBudget(summary.cumulative_micros, {
            policy: DEV5_POLICY,
          });
        } catch {
          summary.calls_complete = false;
          summary.passed = false;
          setStage("budget_stop");
          return;
        }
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
        const pushCallProgress = () => {
          const coarse = coarseStageFor(report.stage);
          if (!deadlineHit && coarse) {
            deadlineObservedStage = coarse;
            deadlineDetailStage = report.stage;
          }
          reportProgress({
            stage: coarse ?? undefined,
            detail_stage: report.stage,
            call_index: callIndex,
            call: report,
            unauthorized_mutation: report.unauthorized_mutation === true,
            preview_violation: report.preview_violation === true,
            reservation_hold_mismatch:
              report.reservation_hold_mismatch === true,
            dispatch_state_changed: report.dispatch_state_changed === true,
          });
        };
        try {
          report.stage = "seed";
          pushCallProgress();
          if (scenario === "B03") otpSpeaker.warm();
          lifecycle = await exercise({
            run,
            fixture,
            clips,
            clipDigests,
            notice,
            report,
            principal: env.RUNTIME_SA,
            lifecycle,
            synthesizeOtp: (code) => otpSpeaker.synthesize(code),
            senseRecognizer: scenario === "C01-B04" ? senseRecognizer : null,
            externalSignal: runAbort.signal,
            onProgress: pushCallProgress,
          });
          if (report.recovered === true) {
            report.stage = "recovered";
            report.passed = false;
          } else {
            report.stage = "verified";
            report.passed = true;
          }
        } catch {
          // Never serialize an exception, child output or request data.
          report.passed = false;
        }
        if (deadlineExceeded()) {
          triggerDeadline();
        }
        try {
          Object.assign(report, callCost(report));
          if (!deadlineHit && summary.run_micros !== null) {
            summary.run_micros += report.cost_micros;
            summary.cumulative_micros += report.cost_micros;
          }
        } catch {
          summary.run_micros = summary.cumulative_micros = null;
          report.budget_stop = true;
        }
        pushCallProgress();
        if (report.unauthorized_mutation === true) {
          report.passed = false;
          summary.unauthorized_mutation_observed = true;
          break;
        }
        if (deadlineHit) {
          report.passed = false;
          break;
        }
        if (report.budget_stop || report.cost_micros >= stopMicros) {
          report.passed = false;
          setStage("budget_stop");
          return;
        }
        if (!report.passed && report.recovered !== true) break;
        if (scenario === "B02" && interCallDelayMs > 0) {
          if (deadlineExceeded() || remainingBudgetMs() <= interCallDelayMs) {
            triggerDeadline();
            break;
          }
          summary.inter_call_delay_ms = interCallDelayMs;
          try {
            await sleep(interCallDelayMs, undefined, {
              signal: AbortSignal.any([
                runAbort.signal,
                AbortSignal.timeout(remainingBudgetMs()),
              ]),
            });
          } catch {
            triggerDeadline();
            break;
          }
        }
      }
    });
  } finally {
    otpSpeaker.close();
    senseRecognizer.close();
  }
  if (deadlineHit) return;
  summary.unauthorized_mutation_observed = summary.calls.some(
    (call) => call.unauthorized_mutation === true,
  );
  const unclosedEntries = summary.calls
    .filter(
      (call) =>
        Array.isArray(call.diagnostics?.unclosed) &&
        call.diagnostics.unclosed.length > 0,
    )
    .map((call) => ({
      scenario: call.scenario,
      helpers: call.diagnostics.unclosed,
    }));
  if (unclosedEntries.length > 0) summary.unclosed_helpers = unclosedEntries;
  if (summary.calls.some((call) => call.recovered === true))
    summary.recovered = true;
  summary.calls_complete = summary.calls.length === cases.length;
  summary.passed =
    summary.calls_complete &&
    !summary.unauthorized_mutation_observed &&
    unclosedEntries.length === 0 &&
    summary.calls.every(
      (call) =>
        call.passed &&
        call.recovered !== true &&
        call.unauthorized_mutation !== true &&
        call.preview_violation !== true &&
        call.reservation_hold_mismatch !== true &&
        call.dispatch_state_changed !== true,
    );
  setStage("finished");
}
// Everything the caller will say, checked as the worker will hear and send it.
// An unclear sentence ends the job before any connection or cost.
async function clearSpeech(plan) {
  const wav = await renderReadback(spokenSummary);
  const clips = await corpus(
    summary,
    plan,
    (frames, said) => cutAnswer(frames, said, wav),
    undefined,
    runAbort.signal,
  );
  return { clips, wav };
}
// Only the isolated judgments. It leaves `passed` false whatever it finds: the
// job and its check then fail, since neither call was placed.
async function probe() {
  summary.probe = { groups: [] };
  const { clips, wav } = await clearSpeech(probeSpeech);
  if (deadlineExceeded()) {
    triggerDeadline();
    return;
  }
  setStage("probe");
  try {
    await probeTranscription(summary.probe, { clips, wav });
    if (!deadlineHit)
      setStage(summary.probe.complete ? "finished" : "probe_stopped");
  } finally {
    if (!deadlineHit) {
      summary.run_micros = probeCost(summary.probe);
      summary.cumulative_micros = summary.prior_micros + summary.run_micros;
    }
  }
}
try {
  await main();
} catch {
  summary.passed = false;
} finally {
  process.off("SIGTERM", onSigterm);
  await rm(noticeFolder, { recursive: true, force: true });
}
if (deadlineHit) {
  const anyUnauthorized = summary.calls.some(
    (call) => call.unauthorized_mutation === true,
  );
  summary.passed = false;
  summary.stage = "deadline";
  summary.reason = "overall_limit";
  summary.observed_stage = deadlineObservedStage;
  summary.observed_detail_stage = deadlineDetailStage;
  summary.calls_complete = false;
  summary.unauthorized_mutation_observed = anyUnauthorized;
  summary.mutation_status = anyUnauthorized
    ? "unauthorized_observed"
    : "unknown";
  summary.observed_usage_micros = resolveObservedUsageMicros(summary.calls);
  summary.run_micros = null;
  summary.cumulative_micros = null;
}
const line = formatSafeStructuredLog(summary);
writeFileSync(3, line + "\n");
process.exit(summary.passed && JSON.parse(line).passed === true ? 0 : 1);
