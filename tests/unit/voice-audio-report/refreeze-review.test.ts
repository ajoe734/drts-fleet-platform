import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import initial from "../../fixtures/voice-customer-service/initial-evidence-ledger.json";
import type { Freeze } from "../voice-release-evidence/coverage";
import {
  runCoverage,
  releaseCostsForReview,
} from "../voice-release-evidence/run-coverage";
import { compareD2Scopes } from "./scope-consistency";
import { runRefreezeReview } from "./refreeze-review";
import { afterEach, expect, it } from "vitest";

const load = createRequire(import.meta.url);
const { buildRetestIndex, matchRetestEvidence } = load("./retest-history.mjs");
const manifest = readFileSync(
  new URL(
    "../../../docs/04-uat/voice-customer-service-release-candidate.md",
    import.meta.url,
  ),
  "utf8",
);
// Use the manifest's baseline fields (§2) as an independent expectation
// for the candidate history (§3). Never pin the test to one generation.
const [current, previous, original] = [
  ...manifest
    .split("## 2.")[1]!
    .split("| `merge_pr`")[0]!
    .matchAll(/merge_sha.*?\| [*]*`([a-f0-9]{40})`/g),
].map((match) => match[1]!) as [string, string, string];
const other = "e".repeat(40);
const fixTaskId = "VOICE-E2E-FAULT-001";
const profile = "d2-live";
const retestScope = ["VA-L03", "VA-B04"];

it("reproduces the original pairing without a release freeze decision", () => {
  const failure = {
    candidateSha: original,
    profile,
    attemptedAt: "2026-12-14T01:00:00.000Z",
    remediation: { fixTaskId, retestScope },
  };
  const histories = new Map(
    retestScope.map((id, i) => [
      id,
      [
        {
          candidateSha: current,
          profile,
          attemptedAt: "2026-12-14T02:00:00.000Z",
          scopeSha256: "b".repeat(64),
          runIdHash: String(i + 1).repeat(64),
          formalStatus: "passed",
          artifactsVerified: true,
          retestOfFixTaskId: fixTaskId,
        },
      ],
    ]),
  );
  const groups = buildRetestIndex(histories, () => true);
  const paired = matchRetestEvidence(failure, groups);
  expect(paired).toHaveLength(1);
  expect(paired[0].candidateSha).toBe(current);
  expect(new Set([original, previous, current, other]).size).toBe(4);
});

const {
  artifactRef,
  digestBytes,
  fixtureFor,
  fixtureSha256,
  LIVE,
  manifestBytes,
  manifestSha256,
  providerInputDeliveryProjection,
  VERSION,
} = load("../../e2e/voice-audio/evidence/format.mjs");
const { transcodeWavToPcmu } = load("../../fixtures/voice-audio-e2e/wav.mjs");
const { encodeWavPcm16 } = load(
  "../../e2e/voice-audio/sip-to-llm-sim/audio-synth.mjs",
);
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

function directory() {
  const path = mkdtempSync(join(tmpdir(), "voice-refreeze-"));
  directories.push(path);
  return path;
}

function release(
  merge_sha: string,
  ledgerSha = merge_sha,
  audioAttempts: unknown[] = [],
  receipts: unknown[] = [],
) {
  const frozen: Freeze = {
    merge_sha,
    pr_candidate_sha: other,
    manifest_ref: "urn:test:private-freeze",
    product_sha256: "f".repeat(64),
    config_version: "config1",
    data_version: "data1",
    product_ref: "product1",
    provider_profile_version: "provider1",
    prompt_version: "prompt1",
  };
  const ledger = {
    ...initial,
    frozen_candidate_f_sha: ledgerSha,
    frozen_candidate_f_manifest_ref: frozen.manifest_ref,
  };
  const dir = directory();
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({
      version: 1,
      ledger,
      frozen,
      receipts,
      artifacts: [],
      audioAttempts,
    }),
  );
  return dir;
}

// Synthetic controller and observations based on reconcile.test.mjs. Keep
// real v2 pins, review receipts, input-delivery bytes and independent WAVs
// so runReport itself must produce the complete two-case retest group.
function snapshot({
  baseline = original,
  candidate = current,
  secondProfile = profile,
  splitScope = false,
  misroute = false,
  task = fixTaskId,
  missing = false,
  extra = false,
  runSuffix = "",
  changeIdentity = "",
  failureIdentities = [] as string[],
  omitChannel = false,
  failures = ["SIP_SIGNALING"],
  remediationScope = retestScope,
  predecessor = null as string | null,
  skipSecondCase = false,
  failedVerdict = "fail",
  reviewOrder = "single",
  secondCaseCharge = 0,
  ceiling = 200,
  failureCharge = null as number | null,
  sharedRun = false,
} = {}) {
  const dir = directory();
  const objects = new Map<string, Buffer>();
  function artifact(bytes: Buffer) {
    const ref = artifactRef(digestBytes(bytes));
    objects.set(ref.uri, bytes);
    return ref;
  }
  const trace = (key: string) => artifact(Buffer.from(key));
  const hash = (key: string) => digestBytes(Buffer.from(key));

  function usage(runKey: string, billedUsdMicros: number) {
    return {
      providerSessions: 1,
      inputAudioMs: 60,
      outputAudioMs: 60,
      inputTokens: 10,
      outputTokens: 8,
      billedUsdMicros,
      trace: trace(runKey + "-usage"),
    };
  }

  function observedRecord(
    runKey: string,
    caseId: string,
    scope: ReturnType<typeof buildScope>,
    failureStage?: string,
  ) {
    // Change only B04. Bind observations and delivery proof to the new
    // execution before computing case, review and run manifests.
    const identity = (field: string) =>
      hash(
        `${runKey}-${field}${caseId === "VA-B04" && changeIdentity === field ? "-other" : ""}`,
      );
    const callIdHash = identity("call");
    const channelIdHash = identity("channel");
    const bridgeIdHash = hash(`${runKey}-bridge`);
    const sessionIdHash = identity("worker");
    const providerSessionIdHash = hash(`${runKey}-provider`);
    const responseIdHash = hash(`${runKey}-response`);

    function wav(durationMs: number, sampleAt: (index: number) => number) {
      const pcm = Buffer.alloc(durationMs * 16);
      for (let i = 0; i < durationMs * 8; i++)
        pcm.writeInt16LE(sampleAt(i), i * 2);
      return encodeWavPcm16(pcm);
    }
    const assistantSample = (index: number) =>
      index >= 160 && index < 320 ? 0 : index % 20 < 10 ? 988 : -988;
    const callerSample = (index: number) => {
      if (index >= 160 && index < 320) return 0;
      const volume = index < 400 * 8 ? 1_980 : 2_940;
      return index % 24 < 12 ? volume : -volume;
    };
    const sourceWav = wav(467, callerSample);
    const track = (direction: string) => ({
      channelIdHash,
      source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
      wav:
        direction === "caller"
          ? artifact(wav(500, callerSample))
          : artifact(wav(400, assistantSample)),
      durationMs: direction === "caller" ? 500 : 400,
      silencePpm: direction === "caller" ? 40_000 : 50_000,
      clippedSamples: 0,
      packets: direction === "caller" ? 24 : 19,
      payloadBytes: direction === "caller" ? 3_840 : 3_040,
      payloadType: 0,
      ssrcHash: hash(`${runKey}-${direction}-ssrc`),
      firstSequence: 65_535,
      lastSequence: direction === "caller" ? 23 : 18,
      firstTimestamp: 4_294_967_136,
      lastTimestamp: direction === "caller" ? 3_680 : 2_880,
      lostPackets: 1,
      jitterUs: 200,
      trace: trace(`${runKey}-${direction}-packets`),
    });
    const providerEvent = (kind: string, atMs: number, details = {}) => ({
      sessionIdHash: providerSessionIdHash,
      kind,
      atMs,
      ...details,
    });
    const caller = track("caller");
    const assistant = track("assistant");
    const correlation = {
      attemptIdHash: identity("attempt"),
      callIdHash,
      channelIdHash,
      workerSessionIdHash: sessionIdHash,
    };
    const observed = {
      sip: {
        callIdHash,
        source: "sip_ua",
        inviteMs: 0,
        answeredMs: 10,
        answerStatus: 200,
        endedMs: 900,
        hangupCause: 16,
        trace: trace(`${runKey}-sip`),
      },
      ari: {
        callIdHash,
        channelIdHash,
        bridgeIdHash,
        externalMediaIdHash: hash(`${runKey}-external`),
        source: "asterisk_ari",
        channelStartedMs: 5,
        bridgeJoinedMs: 12,
        externalMediaStartedMs: 11,
        channelEndedMs: 910,
        timeline: trace(`${runKey}-ari`),
      },
      worker: {
        callIdHash,
        channelIdHash,
        bridgeIdHash,
        sessionIdHash,
        source: "worker_main",
        readyMs: 20,
        trace: trace(`${runKey}-worker`),
      },
      media: {
        callIdHash,
        inputs: [
          {
            source: "synthetic_tts",
            wav: artifact(sourceWav),
            transcoded: artifact(transcodeWavToPcmu(sourceWav).bytes),
            provenance: trace(`${runKey}-provenance`),
            encoding: "PCMU_8000_MONO_20MS",
            transcodeProfileSha256: hash(`${runKey}-transcode`),
          },
        ],
        caller,
        assistant,
        callerCaptureStartedMs: 20,
        assistantCaptureStartedMs: 102,
        assistantOutput: {
          providerSessionIdHash,
          responseIdHash,
          firstCapturedMs: 102,
          captureEndedMs: 162,
          pcmSha256: digestBytes(
            objects.get(assistant.wav.uri)!.subarray(44, 44 + 60 * 16),
          ),
          echoAssessment: "checked_non_echo",
          trace: trace(`${runKey}-output-alignment`),
        },
        firstAssistantAudioMs: 92,
        turnLatenciesMs: [61],
      },
      provider: {
        workerSessionIdHash: sessionIdHash,
        mode: "native_live",
        provider: "openai_realtime",
        model: "fixture-model",
        region: "fixture-region",
        protocol: "fixture-protocol",
        fallback: false,
        events: [
          providerEvent("session_created", 21),
          providerEvent("input_delivered", 40, {
            inputDeliveryIdHash: hash(`${runKey}-ingress-delivery`),
            callerInput: {
              firstCapturedMs: 20,
              captureEndedMs: 40,
              workerIngressStartedMs: 40,
              pcmSha256: digestBytes(
                objects.get(caller.wav.uri)!.subarray(44, 44 + 20 * 16),
              ),
            },
          }),
          providerEvent("input_committed", 41, {
            inputDeliveryIdHash: hash(`${runKey}-ingress-delivery`),
          }),
          providerEvent("response_started", 82, { responseIdHash }),
          providerEvent("audio_delta", 92, { responseIdHash }),
          providerEvent("response_completed", 175, { responseIdHash }),
        ],
        timeline: trace(`${runKey}-provider`),
      },
      privacy: {
        piiRedacted: true,
        recording: "off",
        retentionPolicy: trace(`${runKey}-retention`),
        trace: trace(`${runKey}-redaction`),
      },
      cleanup: {
        openChannels: 0,
        openBridges: 0,
        openExternalMedia: 0,
        openProviderSessions: 0,
        orphanedFixtures: 0,
        orphanedOffers: 0,
        orphanedRecordings: 0,
        trace: trace(`${runKey}-cleanup`),
      },

      tools: [],
      confirmations: [],
      db: {
        namespaceHash: scope.runNamespaceHash,
        workerSessionIdHash: sessionIdHash,
        source: "formal_postgres_postgis",
        migrationSha256: scope.migrationSha256,
        receipts: [],
        unexpectedWrites: 0,
        readback: trace(runKey + "-db"),
      },
      usage: usage(runKey, caseId === "VA-B04" ? secondCaseCharge : 0),
    };
    const delivery = observed.provider.events[1]!;
    Object.assign(delivery, {
      inputDeliveryEvidence: artifact(
        manifestBytes(providerInputDeliveryProjection(observed, delivery)),
      ),
    });
    observed.provider.events.push(providerEvent("session_closed", 901));
    const fixture = fixtureFor(caseId);
    const keys: string[] = [
      ...fixture.critical_evidence_keys,
      ...fixture.negative_cases.map(
        (_: unknown, i: number) => "negative_" + (i + 1),
      ),
    ];
    const checkpoint = trace(runKey + "-sip-check");
    const reviews = [
      {
        raterIdHash: hash(runKey + "-rater"),
        method: "independent_human",
        verdict: failureStage ? failedVerdict : "pass",
        assistantWavSha256: assistant.wav.sha256,
        assessment: trace(runKey + "-assessment"),
      },
    ];
    if (failureStage && reviewOrder !== "single")
      reviews.push({
        ...reviews[0]!,
        raterIdHash: hash(runKey + "-second-rater"),
        verdict: "pass",
        assessment: trace(runKey + "-second-assessment"),
      });
    return {
      assertions: keys.map((key) => ({
        key,
        result: "pass",
        trace: trace(runKey + "-" + key),
      })),
      semanticReviews: reviewOrder === "reverse" ? reviews.reverse() : reviews,
      version: VERSION,
      ...(failureStage
        ? {
            status: "fail",
            failure: {
              firstFailedStage: failureStage,
              lastSuccessfulStage: null,
              trace: checkpoint,
            },
          }
        : { status: "pass", evidenceLabel: LIVE }),
      execution: {
        startedAt: "2026-12-14T00:10:00.000Z",
        endedAt: "2026-12-14T00:10:01.000Z",
        collectorIdHash: hash(`${runKey}-collector`),
        hostedExecution: trace(`${runKey}-execution`),
        correlation,
        observed,
        checkpoints: [
          {
            stage: failureStage ?? "SIP_SIGNALING",
            atMs: failureStage ? 950 : 10,
            result: failureStage ? "fail" : "pass",
            trace: checkpoint,
          },
        ],
      },
    };
  }

  function buildScope(candidateSha: string, profile: string) {
    return {
      candidateSha,
      candidateIdHash: hash(`${candidateSha}-${profile}-candidate`),
      apiImageDigest: `sha256:${hash(`${candidateSha}-${profile}-api`)}`,
      workerImageDigest: `sha256:${hash(`${candidateSha}-${profile}-worker-image`)}`,
      pbxPackageDigest: `sha256:${hash(`${candidateSha}-${profile}-pbx`)}`,
      pbxModuleManifest: trace(`${candidateSha}-${profile}-modules`),
      schemaVersion: "1",
      migrationSha256: hash(`${candidateSha}-${profile}-migration`),
      fixtureSha256,
      dataSha256: hash(`${candidateSha}-${profile}-data`),
      configSha256: hash(`${candidateSha}-${profile}-config`),
      corpusSha256: hash(`${candidateSha}-${profile}-corpus`),
      promptSha256: hash(`${candidateSha}-${profile}-prompt`),
      toolSchemaSha256: hash(`${candidateSha}-${profile}-tools`),
      environment: "isolated_hosted",
      runNamespaceHash: hash(`${candidateSha}-${profile}-namespace`),
      evidenceClass: LIVE,
      provider: "openai_realtime",
      model: "fixture-model",
      region: "fixture-region",
      protocol: "fixture-protocol",
      profile,
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros: ceiling,
      executionAuthorization: trace(`${candidateSha}-${profile}-authorization`),
      budgetReservation: trace(`${candidateSha}-${profile}-reservation`),
      pricingSha256: hash(`${candidateSha}-${profile}-pricing`),
    };
  }

  function attempt(
    candidateSha: string,
    runProfile: string,
    caseId: string,
    number: number,
  ) {
    const runKey = "run" + number;
    // Hold all other scope fields fixed when varying only the profile.
    const scope = { ...buildScope(candidateSha, profile), profile: runProfile };
    if (splitScope && number === failures.length + 2)
      scope.configSha256 = hash("other-config");
    const stage = failures[number - 1];
    const suffix = failureIdentities[number - 1] ?? "";
    const reviewed = stage === "DIALOGUE_SEMANTICS";
    const checkpoint =
      stage && !reviewed ? trace(runKey + "-checkpoint") : undefined;
    const record = checkpoint
      ? {
          version: VERSION,
          status: "fail",
          execution: {
            startedAt: "2026-12-14T00:00:00.000Z",
            endedAt: "2026-12-14T00:00:05.000Z",
            collectorIdHash: hash("collector"),
            hostedExecution: trace("execution"),
            correlation: {
              attemptIdHash: hash("attempt" + suffix),
              callIdHash: hash("call" + suffix),
              ...(!omitChannel && {
                channelIdHash: hash("channel" + suffix),
              }),
              workerSessionIdHash: hash("worker" + suffix),
            },
            observed:
              failureCharge === null
                ? {}
                : { usage: usage(runKey, failureCharge) },
            checkpoints: [
              ...(predecessor
                ? [
                    {
                      stage: predecessor,
                      atMs: 0,
                      result: "pass",
                      trace: trace(runKey + "-previous"),
                    },
                  ]
                : []),
              { stage, atMs: 1, result: "fail", trace: checkpoint },
            ],
          },
          failure: {
            firstFailedStage: stage,
            lastSuccessfulStage: predecessor,
            trace: checkpoint,
          },
        }
      : skipSecondCase && caseId === "VA-B04"
        ? { version: VERSION, status: "not_run" }
        : observedRecord(runKey, caseId, scope, stage);
    const plan = {
      version: VERSION,
      cases: [
        {
          caseId,
          audioSource: "synthetic_tts",
          tools: [],
          geo: false,
          dispatch: "none",
          handoff: "none",
          minIndependentRaters: 1,
        },
      ],
    };
    const pins = {
      scopeSha256: manifestSha256(scope),
      planSha256: manifestSha256(plan),
    };
    const fullRecord = {
      ...record,
      caseId,
      runIdHash: hash(`${runKey}-run${runSuffix}`),
      scopeSha256: pins.scopeSha256,
    };
    const caseSha256 = manifestSha256(fullRecord);
    const run = {
      version: VERSION,
      runIdHash: fullRecord.runIdHash,
      scope,
      planSha256: pins.planSha256,
      cases: [
        {
          caseId,
          caseSha256,
          ...(fullRecord.status === "pass"
            ? {
                review: {
                  reviewerIdHash: hash(`${runKey}-reviewer`),
                  reviewedCaseSha256: caseSha256,
                  candidateSha: scope.candidateSha,
                  verdict: "approved",
                  receipt: trace(`${runKey}-review-receipt`),
                },
              }
            : {}),
        },
      ],
    };
    return {
      candidateSha,
      profile: runProfile,
      attemptedAt: `2026-12-14T0${number}:00:00.000Z`,
      bundle: { run, plan, cases: [fullRecord] },
      pins,
      runSha256: manifestSha256(run),
      // Leave diagnosis pending so a changed case digest cannot signal
      // verdict drift through an unrelated routing comparison.
      ...(reviewed
        ? {}
        : stage
          ? {
              remediation: {
                [caseId]: {
                  layer: "harness",
                  owner: misroute ? "VOICE-E2E-RTP-001" : fixTaskId,
                  fixTaskId,
                  caseSha256,
                  retestScope: remediationScope,
                },
              },
            }
          : { retestOf: { fixTaskId: task } }),
    };
  }
  const audioAttempts = [
    ...failures.map((_, i) => attempt(baseline, profile, "VA-L03", i + 1)),
    attempt(candidate, profile, "VA-L03", failures.length + 1),
    attempt(candidate, secondProfile, "VA-B04", failures.length + 2),
    ...(extra
      ? [
          attempt(previous, profile, "VA-L03", failures.length + 3),
          attempt(previous, profile, "VA-B04", failures.length + 4),
        ]
      : []),
  ];
  if (sharedRun) {
    // One plan and one run manifest cover both successful cases.
    const first = audioAttempts[failures.length]!;
    const [second] = audioAttempts.splice(failures.length + 1, 1);
    const { plan, run, cases } = first.bundle;
    const record = { ...second!.bundle.cases[0]!, runIdHash: run.runIdHash };
    const member = second!.bundle.run.cases[0]!;
    member.caseSha256 = manifestSha256(record);
    member.review!.reviewedCaseSha256 = member.caseSha256;
    cases.push(record);
    run.cases.push(member);
    plan.cases.push(second!.bundle.plan.cases[0]!);
    first.pins.planSha256 = run.planSha256 = manifestSha256(plan);
    first.runSha256 = manifestSha256(run);
  }
  const artifacts = [...objects].map(([immutable_ref, bytes], i) => {
    const file = "object" + i;
    if (!missing || i !== 0) writeFileSync(join(dir, file), bytes);
    return { immutable_ref, sha256: digestBytes(bytes), file };
  });
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({ version: 1, audioAttempts, artifacts }),
  );
  return dir;
}

async function check(audio: string, freeze: string | null, exit = 1) {
  const result = await runRefreezeReview(freeze ? [audio, freeze] : [audio]);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain("private-freeze");
  expect(result.stdout).not.toContain("voice-evidence://");
  const { refreezeReview, ...report } = JSON.parse(result.stdout);
  expect(
    result.status,
    JSON.stringify([report.rejected, report.inputIssues, refreezeReview]),
  ).toBe(exit);
  expect(report.denominator).toBe(86);
  expect(report.cases).toHaveLength(86);
  expect(report.livePasses).toBe(0);
  expect(report.liveAuthorized).toBe(false);
  expect(refreezeReview.full_acceptance_pass_credit).toBe(false);
  expect(refreezeReview.pendingHumanReview).toEqual(
    expect.arrayContaining([
      "severity",
      "fix_inclusion",
      "independent_review",
      "signoff",
    ]),
  );
  expect(refreezeReview.findings).toHaveLength(1);
  const finding = refreezeReview.findings[0];
  expect(finding.versionStatus).toBe(exit === 0 ? "aligned" : "unknown");
  return { review: refreezeReview, report, finding };
}

function attemptsFrom(dir: string): unknown[] {
  return JSON.parse(readFileSync(join(dir, "index.json"), "utf8"))
    .audioAttempts;
}

it("detects a usage-only change on one release run at the exact ceiling", async () => {
  const audio = snapshot();
  const alternate = snapshot({ secondCaseCharge: 200 });
  const before = release(current, current, attemptsFrom(audio));
  const after = release(current, current, attemptsFrom(alternate));
  const same = await check(audio, before, 0);
  const changed = await check(audio, after, 0);
  const otherRead = await check(alternate, after, 0);
  const costs = (report: typeof same.report) =>
    report.scopeReports.find(
      (s: { candidateSha: string }) => s.candidateSha === current,
    ).runCosts;
  const expected = structuredClone(costs(same.report));
  expect(expected).toHaveLength(2);
  expect(expected[1]).toMatchObject({
    billedUsdMicros: 0,
    costCeilingUsdMicros: 200,
    budgetVerified: true,
  });
  expected[1].billedUsdMicros = 200;
  expect(costs(otherRead.report)).toEqual(expected);
  expect(changed.report).toEqual(same.report);
  expect(changed.finding).toEqual(same.finding);
  expect(changed.review.scopeConsistency).toEqual(same.review.scopeConsistency);
  const published = runCoverage([after]);
  expect(published.status).toBe(1);
  expect(JSON.parse(published.stdout).audioRejected).toEqual([]);
  expect(published.stdout).toEqual(runCoverage([before]).stdout);
  expect(JSON.stringify(changed.review) === JSON.stringify(same.review)).toBe(
    false,
  );
  const group = changed.review.costConsistency.groups.find(
    (g: { candidateSha: string }) => g.candidateSha === current,
  );
  expect(same.review.costConsistency.status).toBe("matched");
  expect(changed.review.costConsistency.status).toBe("mismatch");
  expect(group.runs).toEqual([
    { index: 0, status: "matched", fields: [], budgetVerified: true },
    {
      index: 1,
      status: "mismatch",
      fields: ["billedUsdMicros"],
      budgetVerified: false,
    },
  ]);
  const changedRead = runCoverage([after], { forReview: true });
  const originalRead = runCoverage([before], { forReview: true });
  const privateCosts = (read: typeof changedRead) =>
    releaseCostsForReview(read.release!)!.find(
      (s) => s.candidateSha === current,
    )!.runCosts;
  expect(privateCosts(changedRead)).toEqual(expected);
  expect(privateCosts(originalRead)).toEqual(costs(same.report));
  expect(releaseCostsForReview(JSON.parse(changedRead.stdout))).toBeUndefined();
  expect(changedRead.stdout).toEqual(published.stdout);
  expect(JSON.stringify(changedRead.release)).not.toContain("billedUsdMicros");
  for (const value of [
    profile,
    expected[1].runIdHash,
    expected[1].attemptedAt,
    audio,
    after,
    "voice-evidence://",
    "budgetReservation",
    "pricingSha256",
  ]) {
    expect(JSON.stringify(changed.review.costConsistency)).not.toContain(value);
  }
});

it("counts one shared run once and keeps a zero subtotal with missing usage unverified", async () => {
  const audio = snapshot({ sharedRun: true, secondCaseCharge: 73 });
  const attempts = attemptsFrom(audio);
  const { report, review } = await check(
    audio,
    release(current, current, attempts),
    0,
  );
  const { costConsistency } = review;
  expect(costConsistency.status).toBe("matched");
  expect(costConsistency.groups).toHaveLength(2);
  for (const group of costConsistency.groups) {
    const active = group.candidateSha === current;
    const scope = report.scopeReports.find(
      (s: { candidateSha: string }) => s.candidateSha === group.candidateSha,
    );
    expect(scope.runCosts).toMatchObject([
      {
        billedUsdMicros: active ? 73 : 0,
        casesWithUnverifiedUsage: active ? 0 : 1,
        budgetVerified: active,
      },
    ]);
    expect(group.runs).toEqual([
      { index: 0, status: "matched", fields: [], budgetVerified: active },
    ]);
    if (active) {
      for (const caseId of retestScope) {
        const row = report.cases.find(
          (r: { caseId: string }) => r.caseId === caseId,
        );
        expect(row.attempts.at(-1).runIdHash).toBe(scope.runCosts[0].runIdHash);
      }
    }
  }
  const swapped = await check(
    audio,
    release(current, current, attempts.reverse()),
    0,
  );
  expect(swapped.review.costConsistency).toEqual(costConsistency);
});

it.each([
  [null, 0, ["casesWithUnverifiedUsage", "budgetVerified"]],
  [200, 201, ["billedUsdMicros", "budgetExceeded", "budgetVerified"]],
] as const)(
  "compares COST_BUDGET usage %s → %s before a same-scope retry",
  async (from, to, fields) => {
    const options = { baseline: current, failures: ["COST_BUDGET"] };
    const audio = snapshot({ ...options, failureCharge: from });
    const alternate = snapshot({ ...options, failureCharge: to });
    const freeze = release(current, current, attemptsFrom(alternate));
    const { report, review } = await check(audio, freeze);
    expect(report.rejected).toEqual([]);
    expect(report.scopeReports[0].runCosts[0].budgetVerified).toBe(
      from === 200,
    );
    expect(review.scopeConsistency.releaseRejected).toEqual([]);
    expect(review.costConsistency).toMatchObject({
      status: "mismatch",
      groups: [
        {
          runs: [
            { index: 0, status: "mismatch", fields, budgetVerified: false },
            { index: 1, status: "matched", fields: [] },
            { index: 2, status: "matched", fields: [] },
          ],
        },
      ],
    });
    expect(
      report.cases.find((r: { caseId: string }) => r.caseId === "VA-L03")
        .attempts,
    ).toMatchObject([
      { firstFailedStage: "COST_BUDGET", formalStatus: "failed" },
      { formalStatus: "passed" },
    ]);
  },
);

it.each([{ candidate: previous }, { ceiling: 201 }])(
  "never joins the same run hashes across a repinned scope %j",
  async (options) => {
    const audio = snapshot();
    const alternate = snapshot(options);
    const freeze = release(current, current, attemptsFrom(alternate));
    const { review } = await check(audio, freeze, 0);
    expect(review.scopeConsistency.releaseRejected).toEqual([]);
    expect(review.costConsistency.status).toBe("unknown");
    const missing = review.costConsistency.groups.flatMap(
      (group: { runs: { gap?: string }[] }) =>
        group.runs.map((run) => run.gap).filter(Boolean),
    );
    const count = "ceiling" in options ? 3 : 2;
    expect(missing.sort()).toEqual([
      ...Array(count).fill("missing_audio_run"),
      ...Array(count).fill("missing_release_run"),
    ]);
  },
);

it("rejects a surviving cost prefix after the audio reader discards a duplicate", async () => {
  const audio = snapshot();
  const freeze = release(current, current, attemptsFrom(audio));
  const path = join(audio, "index.json");
  const index = JSON.parse(readFileSync(path, "utf8"));
  index.audioAttempts.push(index.audioAttempts[0]);
  writeFileSync(path, JSON.stringify(index));
  const { report, review } = await check(audio, freeze, 2);
  expect(report.rejected).toEqual([{ index: 3, code: "duplicate_run" }]);
  expect(review.costConsistency).toEqual({
    status: "unknown",
    groups: [],
    gaps: ["audio_input_error"],
  });
});

it("detects a verdict-only change on the same failed execution", async () => {
  const failures = ["DIALOGUE_SEMANTICS"];
  const audio = snapshot({ failures });
  const alternate = snapshot({ failures, failedVerdict: "pass" });
  const before = release(current, current, attemptsFrom(audio));
  const after = release(current, current, attemptsFrom(alternate));
  const same = await check(audio, before);
  const changed = await check(audio, after);
  const otherRead = await check(alternate, after);
  const select = (row: { caseId: string }) => row.caseId === "VA-L03";
  const source = same.report.cases.find(select).attempts[0];
  const other = otherRead.report.cases.find(select).attempts[0];
  expect(source).toMatchObject({
    formalStatus: "failed",
    artifactsVerified: true,
    semanticReview: {
      reviews: [{ verdict: "fail", matchesObservedAudio: true }],
    },
  });
  const expected = structuredClone(source);
  expected.semanticReview.reviews[0].verdict = "pass";
  expect(other).toEqual(expected);
  expect(changed.report).toEqual(same.report);
  expect(changed.finding).toEqual(same.finding);
  const published = runCoverage([after]);
  expect(published.status).toBe(1);
  expect(JSON.parse(published.stdout).audioRejected).toEqual([]);
  expect(published.stdout).toEqual(runCoverage([before]).stdout);
  const row = changed.review.scopeConsistency.cases.find(select);
  expect(row).toMatchObject({ status: "matched", executionStatus: "matched" });
  expect(JSON.stringify(changed.review) === JSON.stringify(same.review)).toBe(
    false,
  );
  expect(same.review.scopeConsistency.cases.find(select).semanticStatus).toBe(
    "matched",
  );
  expect(row.semanticStatus).toBe("mismatch");
  expect(row.groups[0].semantic).toEqual({
    status: "mismatch",
    differences: [{ index: 0, fields: ["verdict"] }],
  });
  for (const marker of [
    source.semanticReview.reviews[0].raterIdHash,
    source.semanticReview.observedAssistantWavSha256,
    "independent_human",
    "semanticReview",
    audio,
    after,
    "voice-evidence://",
  ]) {
    expect(published.stdout).not.toContain(marker);
    expect(JSON.stringify(changed.review)).not.toContain(marker);
  }
});

it("keeps rater order immaterial and locates verdict drift before a same-scope pass", async () => {
  const options = { baseline: current, failures: ["DIALOGUE_SEMANTICS"] };
  const audio = snapshot({ ...options, reviewOrder: "forward" });
  const read = async (failedVerdict: string) => {
    const reordered = snapshot({
      ...options,
      failedVerdict,
      reviewOrder: "reverse",
    });
    const freeze = release(current, current, attemptsFrom(reordered));
    const { review } = await check(audio, freeze);
    expect(review.scopeConsistency.gaps).toEqual([]);
    const row = review.scopeConsistency.cases.find(
      (c: { caseId: string }) => c.caseId === "VA-L03",
    );
    expect(row.groups).toMatchObject([
      {
        execution: { status: "matched" },
        audio: { formalStatuses: ["failed", "passed"] },
        release: { formalStatuses: ["failed", "passed"] },
      },
    ]);
    return row.groups[0].semantic;
  };
  expect(await read("fail")).toEqual({ status: "matched", differences: [] });
  expect(await read("pass")).toEqual({
    status: "mismatch",
    differences: [{ index: 0, fields: ["verdict"] }],
  });
});

it.each([
  ["other audio", "mismatch", ["audio_binding", "review_audio"]],
  ["more raters", "mismatch", ["rater_count", "rater_set"]],
  ["minimum", "mismatch", ["minimum_raters"]],
  ["duplicate rater", "unknown", []],
  ["no reviews", "unknown", []],
  ["no media", "unknown", []],
  ["invalid method", "unknown", []],
] as const)(
  "reads a resealed failed case with %s through both readers",
  async (change, status, fields) => {
    const audio = snapshot({ failures: ["DIALOGUE_SEMANTICS"] });
    const attempts = attemptsFrom(audio);
    const first = attempts[0] as {
      bundle: {
        cases: [
          {
            semanticReviews?: {
              assistantWavSha256: string;
              raterIdHash: string;
              method: string;
            }[];
            execution: {
              observed: { media?: { caller: { wav: { sha256: string } } } };
            };
          },
        ];
        plan: { cases: [{ minIndependentRaters: number }] };
        run: { cases: [{ caseSha256: string }]; planSha256: string };
      };
      pins: { planSha256: string };
      runSha256: string;
    };
    const {
      cases: [record],
      plan,
      run,
    } = first.bundle;
    const review = record.semanticReviews![0]!;
    if (change === "other audio")
      review.assistantWavSha256 =
        record.execution.observed.media!.caller.wav.sha256;
    if (change === "more raters")
      record.semanticReviews!.push({ ...review, raterIdHash: "c".repeat(64) });
    if (change === "minimum") plan.cases[0].minIndependentRaters = 2;
    if (change === "duplicate rater")
      record.semanticReviews!.push({ ...review });
    if (change === "no reviews") delete record.semanticReviews;
    if (change === "no media") delete record.execution.observed.media;
    if (change === "invalid method") review.method = "private-method";
    first.pins.planSha256 = run.planSha256 = manifestSha256(plan);
    run.cases[0].caseSha256 = manifestSha256(record);
    first.runSha256 = manifestSha256(run);
    const freeze = release(current, current, attempts);
    const result = await check(audio, freeze);
    const comparison = result.review.scopeConsistency;
    expect(comparison.releaseRejected).toHaveLength(
      change === "invalid method" ? 1 : 0,
    );
    const row = comparison.cases.find(
      (c: { caseId: string }) => c.caseId === "VA-L03",
    );
    expect(row.semanticStatus).toBe(status);
    expect(row.groups[0].semantic).toEqual(
      fields.length
        ? { status, differences: [{ index: 0, fields }] }
        : { status },
    );
    const read = runCoverage([freeze], { forReview: true });
    expect(read.status).toBe(1);
    for (const value of [
      review.assistantWavSha256,
      review.raterIdHash,
      review.method,
      "c".repeat(64),
      "voice-evidence://",
    ]) {
      expect(read.stdout).not.toContain(value);
      expect(JSON.stringify(result.review)).not.toContain(value);
    }
    const publicRow = compareD2Scopes(
      result.report.cases,
      JSON.parse(read.stdout),
      false,
      false,
    ).cases.find((c) => c.caseId === "VA-L03");
    expect(publicRow!.semanticStatus).toBe("unknown");
  },
);

it("detects a different valid retest scope on the same bound run without publishing routing", async () => {
  const audio = snapshot({ task: "VOICE-E2E-RTP-001" });
  const alternate = snapshot({
    task: "VOICE-E2E-RTP-001",
    remediationScope: ["VA-L03"],
  });
  const before = release(current, current, attemptsFrom(audio));
  const after = release(current, current, attemptsFrom(alternate));
  const same = await check(audio, before, 1);
  const changed = await check(audio, after, 1);
  const alternateRead = await check(alternate, after, 1);
  const select = (row: { caseId: string }) => row.caseId === "VA-L03";
  const failure = same.report.cases.find(select).attempts[0];
  const other = alternateRead.report.cases.find(select).attempts[0];
  expect(failure.remediation.retestScope).toEqual(retestScope);
  expect(other.remediation.retestScope).toEqual(["VA-L03"]);
  for (const key of [
    "candidateSha",
    "profile",
    "scopeSha256",
    "runIdHash",
    "attemptedAt",
    "formalStatus",
    "correlation",
    "harnessOutcome",
  ])
    expect(other[key]).toEqual(failure[key]);
  expect(other.artifactsVerified).toBe(true);
  expect(changed.report).toEqual(same.report);
  expect(changed.finding).toEqual(same.finding);
  // All pre-existing diagnostics miss this change: only the new private
  // projection can distinguish two accepted and otherwise equal snapshots.
  const previousDiagnostics = (
    value: typeof changed.review.scopeConsistency,
  ) => {
    const copy = structuredClone(value);
    for (const entry of copy.cases) {
      delete (entry as Partial<typeof entry>).remediationStatus;
      for (const group of entry.groups)
        delete (group as Partial<typeof group>).remediation;
    }
    return copy;
  };
  expect(previousDiagnostics(changed.review.scopeConsistency)).toEqual(
    previousDiagnostics(same.review.scopeConsistency),
  );
  expect(runCoverage([after]).status).toBe(1);
  expect(JSON.parse(runCoverage([after]).stdout).audioRejected).toEqual([]);
  expect(runCoverage([before]).stdout).toBe(runCoverage([after]).stdout);
  const control = same.review.scopeConsistency.cases.find(select);
  const row = changed.review.scopeConsistency.cases.find(select);
  expect(row).toMatchObject({
    status: "matched",
    executionStatus: "matched",
    remediationStatus: "mismatch",
  });
  expect(row.groups[0]).toMatchObject({
    runBinding: "matched",
    remediation: {
      status: "mismatch",
      differences: [{ index: 0, fields: ["retest_scope"] }],
    },
  });
  expect(row.acceptanceStatus).toBe(control.acceptanceStatus);
  expect(control.groups[0].remediation.status).toBe("matched");
  expect(control.remediationStatus).toBe("unknown");
  for (const marker of [
    fixTaskId,
    "VA-B04",
    "retestScope",
    audio,
    after,
    failure.runIdHash,
    failure.correlation.callIdHash,
  ])
    expect(
      JSON.stringify(changed.review.scopeConsistency.cases.find(select)),
    ).not.toContain(marker);
});

it.each([
  ["attempt", "attemptIdHash", "attempt"],
  ["call", "callIdHash", "call"],
  ["channel", "channelIdHash", "channel"],
  ["worker", "workerSessionIdHash", "worker_session"],
] as const)(
  "detects fixed-execution drift in %s without publishing identifiers",
  async (changeIdentity, key, category) => {
    const audio = snapshot();
    const alternate = snapshot({ changeIdentity });
    const before = release(current, current, attemptsFrom(audio));
    const after = release(current, current, attemptsFrom(alternate));
    const same = await check(audio, before, 0);
    const changed = await check(audio, after, 0);
    const alternateRead = await check(alternate, after, 0);
    const b04 = (row: { caseId: string }) => row.caseId === "VA-B04";
    const source = same.report.cases.find(b04).attempts[0];
    const otherSource = alternateRead.report.cases.find(b04).attempts[0];
    expect(source.artifactsVerified).toBe(true);
    expect(otherSource).toMatchObject({
      candidateSha: source.candidateSha,
      profile: source.profile,
      scopeSha256: source.scopeSha256,
      runIdHash: source.runIdHash,
      attemptedAt: source.attemptedAt,
      formalStatus: "passed",
      harnessOutcome: "success",
      firstFailedStage: null,
      lastSuccessfulStage: null,
      artifactsVerified: true,
    });
    expect(otherSource.correlation[key]).not.toBe(source.correlation[key]);
    expect(otherSource.correlation).toEqual({
      ...source.correlation,
      [key]: otherSource.correlation[key],
    });
    expect(changed.report).toEqual(same.report);
    expect(changed.finding).toEqual(same.finding);
    const published = runCoverage([after]);
    expect(published.status).toBe(1);
    expect(JSON.parse(published.stdout).audioRejected).toEqual([]);
    expect(published.stdout).toBe(runCoverage([before]).stdout);
    const comparison = changed.review.scopeConsistency;
    expect(comparison.gaps).toEqual([]);
    const row = comparison.cases.find(b04);
    expect(row).toMatchObject({
      status: "matched",
      stageStatus: "matched",
      outcomeStatus: "matched",
      groups: [{ runBinding: "matched" }],
    });
    for (const marker of [
      "correlation",
      ...Object.keys(source.correlation),
      ...Object.values<string>(source.correlation),
      ...Object.values<string>(otherSource.correlation),
    ]) {
      expect(published.stdout).not.toContain(marker);
      expect(JSON.stringify(comparison)).not.toContain(marker);
    }
    expect(JSON.stringify(changed.review) === JSON.stringify(same.review)).toBe(
      false,
    );
    const control = same.review.scopeConsistency.cases.find(b04);
    expect(control.executionStatus).toBe("matched");
    expect(row.groups[0].acceptance).toEqual(control.groups[0].acceptance);
    expect(row.executionStatus).toBe("mismatch");
    expect(row.semanticStatus).toBe("unknown");
    expect(row.groups[0].execution).toEqual({
      status: "mismatch",
      differences: [{ index: 0, fields: [category] }],
    });
  },
);

it("binds swapped executions to their original positions before a successful retry", async () => {
  const options = {
    baseline: current,
    failures: ["SIP_SIGNALING", "SIP_SIGNALING"],
  };
  const audio = snapshot({ ...options, failureIdentities: ["A", "B"] });
  const swapped = snapshot({ ...options, failureIdentities: ["B", "A"] });
  const after = release(current, current, attemptsFrom(swapped));
  const result = await runRefreezeReview([audio, after]);
  expect(result.status).toBe(1);
  const { cases, rejected, refreezeReview: review } = JSON.parse(result.stdout);
  expect(rejected).toEqual([]);
  expect(review.findings).toHaveLength(2);
  expect(review.scopeConsistency.gaps).toEqual([]);
  const read = runCoverage([after], { forReview: true });
  expect(read.status).toBe(1);
  expect(read.release?.audioRejected).toEqual([]);
  const select = (row: { caseId: string }) => row.caseId === "VA-L03";
  const compare = (release: typeof read.release) =>
    compareD2Scopes(cases, release ?? null, false, false).cases.find(select)!;
  const row = compare(read.release);
  // Both formal readers accept the exchanged failures, but their verified
  // case digests now describe different failure records at each bound run.
  const audioFailures = cases.find(select).attempts.slice(0, 2);
  const alternateResult = await runRefreezeReview([swapped, after]);
  expect(alternateResult.status).toBe(1);
  const alternate = JSON.parse(alternateResult.stdout);
  expect(alternate.rejected).toEqual([]);
  const digests = (attempts: { remediation: { caseSha256: string } }[]) =>
    attempts.map((entry) => entry.remediation.caseSha256);
  expect(digests(audioFailures)).not.toEqual(
    digests(alternate.cases.find(select).attempts.slice(0, 2)),
  );
  expect(
    compareD2Scopes(alternate.cases, read.release!, false, false).cases.find(
      select,
    )!.groups[0]!.remediation.status,
  ).toBe("matched");
  expect(row.remediationStatus).toBe("unknown");
  expect(row.groups[0]!.remediation).toEqual({ status: "unknown" });
  // Simulate a corrupt audio private projection after the formal read: no
  // partial agreement is allowed even if all other routing fields match.
  const missingDigest = structuredClone(alternate.cases);
  delete missingDigest.find(select).byScope[0].attempts[0].remediation
    .caseSha256;
  const missingRow = compareD2Scopes(
    missingDigest,
    read.release!,
    false,
    false,
  ).cases.find(select)!;
  expect(missingRow.groups[0]!.remediation).toEqual({ status: "unknown" });
  expect(JSON.stringify(row)).not.toContain(digests(audioFailures)[0]);
  const fields = ["attempt", "call", "channel", "worker_session"];
  expect(row).toMatchObject({
    status: "matched",
    outcomeStatus: "matched",
    stageStatus: "matched",
    executionStatus: "mismatch",
    groups: [
      {
        runBinding: "matched",
        audio: { formalStatuses: ["failed", "failed", "passed"] },
        execution: {
          status: "mismatch",
          differences: [
            { index: 0, fields },
            { index: 1, fields },
          ],
        },
      },
    ],
  });
  expect(compare(JSON.parse(read.stdout)).executionStatus).toBe("unknown");
  expect(review.scopeConsistency.cases.find(select)).toEqual(row);
});

it("withholds execution agreement when a failed checkpoint lacks channel evidence", async () => {
  const partial = snapshot({ omitChannel: true });
  const freeze = release(current, current, attemptsFrom(partial));
  for (const audio of [partial, snapshot()]) {
    const { review } = await check(audio, freeze, audio === partial ? 1 : 0);
    expect(review.scopeConsistency.gaps).toEqual([]);
    expect(
      review.scopeConsistency.cases.find(
        (row: { caseId: string }) => row.caseId === "VA-L03",
      ),
    ).toMatchObject({
      status: "matched",
      executionStatus: "unknown",
      groups: [
        { execution: { status: "unknown" } },
        { execution: { status: "matched" } },
      ],
    });
  }
});

it.each([
  ["first failure", "RTP_INGRESS", null, "OUTPUT_AUDIO", null],
  [
    "previous success",
    "OUTPUT_AUDIO",
    "SIP_SIGNALING",
    "OUTPUT_AUDIO",
    "RTP_INGRESS",
  ],
  ["no previous success", "OUTPUT_AUDIO", null, "OUTPUT_AUDIO", "RTP_INGRESS"],
] as const)(
  "diagnoses fixed-stage drift in %s",
  async (_, first, last, otherFirst, otherLast) => {
    const audio = snapshot({ failures: [first], predecessor: last });
    const alternate = snapshot({
      failures: [otherFirst],
      predecessor: otherLast,
    });
    const before = release(current, current, attemptsFrom(audio));
    const after = release(current, current, attemptsFrom(alternate));
    const same = await check(audio, before, 0);
    const changed = await check(audio, after, 0);
    const alternateRead = await check(alternate, after, 0);
    const l03 = (row: { caseId: string }) => row.caseId === "VA-L03";
    const source = same.report.cases.find(l03).attempts[0];
    const binding = {
      candidateSha: source.candidateSha,
      profile: source.profile,
      scopeSha256: source.scopeSha256,
      runIdHash: source.runIdHash,
      attemptedAt: source.attemptedAt,
      formalStatus: "failed",
      harnessOutcome: "no_audio",
      artifactsVerified: true,
    };
    const left = { firstFailedStage: first, lastSuccessfulStage: last };
    const right = {
      firstFailedStage: otherFirst,
      lastSuccessfulStage: otherLast,
    };
    expect(source).toMatchObject({ ...binding, ...left });
    const alternateSource = alternateRead.report.cases.find(l03).attempts[0];
    expect(alternateSource).toMatchObject({ ...binding, ...right });
    expect(changed.report).toEqual(same.report);
    expect(changed.finding).toEqual(same.finding);
    const comparison = changed.review.scopeConsistency;
    expect(comparison.denominator).toBe(86);
    expect(comparison.gaps).toEqual([]);
    const row = comparison.cases.find(l03);
    const control = same.review.scopeConsistency.cases.find(l03);
    expect(row).toMatchObject({
      status: "matched",
      outcomeStatus: "matched",
      acceptanceStatus: control.acceptanceStatus,
    });
    expect(row.groups[0].runBinding).toBe("matched");
    expect(row.groups[0].acceptance).toEqual(control.groups[0].acceptance);
    const published = runCoverage([after]);
    expect(published.status).toBe(1);
    expect(JSON.parse(published.stdout).audioRejected).toEqual([]);
    expect({
      identicalRelease: published.stdout === runCoverage([before]).stdout,
      identicalReview:
        JSON.stringify(changed.review) === JSON.stringify(same.review),
    }).toEqual({ identicalRelease: false, identicalReview: false });
    for (const marker of [
      alternateSource.firstFailedTraceSha256,
      alternateSource.lastSuccessfulTraceSha256,
      alternateSource.correlation.attemptIdHash,
      "voice-evidence://",
    ]) {
      if (marker === null) continue;
      expect(published.stdout).not.toContain(marker);
      expect(JSON.stringify(comparison)).not.toContain(marker);
    }
    expect(control.stageStatus).toBe("matched");
    expect(row).toMatchObject({
      stageStatus: "mismatch",
      groups: [
        {
          stage: {
            status: "mismatch",
            differences: [{ index: 0, audio: left, release: right }],
          },
        },
        { stage: { status: "matched", differences: [] } },
      ],
    });
  },
);

it("retains explicit null stages for technical success and an unexecuted attempt", async () => {
  const audio = snapshot({ skipSecondCase: true });
  const freeze = release(current, current, attemptsFrom(audio));
  const { review, report } = await check(audio, freeze, 1);
  expect(report.rejected).toEqual([]);
  expect(review.scopeConsistency.gaps).toEqual([]);
  for (const [id, outcome] of [
    ["VA-L03", "success"],
    ["VA-B04", "not_executed"],
  ]) {
    const select = (row: { caseId: string }) => row.caseId === id;
    expect(report.cases.find(select).attempts.at(-1)).toMatchObject({
      harnessOutcome: outcome,
      firstFailedStage: null,
      lastSuccessfulStage: null,
    });
    const row = review.scopeConsistency.cases.find(select);
    expect(row.executionStatus).toBe(
      id === "VA-B04" ? "not_applicable" : "matched",
    );
    expect(row.stageStatus).toBe("matched");
    expect(row.groups.at(-1).stage).toEqual({
      status: "matched",
      differences: [],
    });
  }
});

it.each([
  ["RTP_INGRESS", "no_audio"],
  ["PROVIDER_AUDIO", "timeout"],
  ["PBX_MEDIA", "failed"],
])("distinguishes fixed-run SIP_SIGNALING from %s", async (stage, outcome) => {
  const audio = snapshot();
  const alternate = snapshot({ failures: [stage] });
  const before = release(current, current, attemptsFrom(audio));
  const after = release(current, current, attemptsFrom(alternate));
  const same = await check(audio, before, 0);
  const changed = await check(audio, after, 0);
  const otherSide = await check(alternate, after, 0);
  const caseId = "VA-L03";
  const first = (report: typeof same.report) =>
    report.cases.find((c: { caseId: string }) => c.caseId === caseId)
      .attempts[0];
  const source = first(same.report);
  expect(source).toMatchObject({
    formalStatus: "failed",
    harnessOutcome: "no_answer",
    artifactsVerified: true,
  });
  expect(first(otherSide.report)).toMatchObject({
    candidateSha: source.candidateSha,
    profile: source.profile,
    scopeSha256: source.scopeSha256,
    runIdHash: source.runIdHash,
    attemptedAt: source.attemptedAt,
    formalStatus: "failed",
    artifactsVerified: true,
    harnessOutcome: outcome,
  });
  expect(changed.report).toEqual(same.report);
  expect(changed.finding).toEqual(same.finding);
  const row = changed.review.scopeConsistency.cases.find(
    (c: { caseId: string }) => c.caseId === caseId,
  );
  expect(row.status).toBe("matched");
  expect(row.groups[0]).toMatchObject({
    runBinding: "matched",
    gaps: [],
    audio: { formalStatuses: ["failed"] },
    release: { formalStatuses: ["failed"] },
  });
  const published = runCoverage([after]);
  expect(published.status).toBe(1);
  const result = JSON.parse(published.stdout);
  expect(result.audioRejected).toEqual([]);
  const item = result.cases
    .find((c: { case_id: string }) => c.case_id === caseId)
    .items.find(
      (i: { level: string }) =>
        i.level === "D2_formal_composition_live_provider",
    );
  expect(item.audioScopes[0].attempts[0]).toEqual({
    runIdHash: source.runIdHash,
    attemptedAt: source.attemptedAt,
    formalStatus: "failed",
    harnessOutcome: outcome,
    firstFailedStage: stage,
    lastSuccessfulStage: null,
    gaps: ["pending_remediation_verification"],
  });
  const sameRow = same.review.scopeConsistency.cases.find(
    (c: { caseId: string }) => c.caseId === caseId,
  );
  expect(sameRow.outcomeStatus).toBe("matched");
  expect(row.groups[0].acceptance).toEqual(sameRow.groups[0].acceptance);
  expect(row.outcomeStatus).toBe("mismatch");
  expect(row.groups[0].outcome).toEqual({
    status: "mismatch",
    differences: [{ index: 0, audio: "no_answer", release: outcome }],
  });
  for (const marker of [
    profile,
    "SIP_SIGNALING",
    source.correlation.callIdHash,
    source.firstFailedTraceSha256,
    fixTaskId,
    audio,
    after,
  ])
    expect(published.stdout).not.toContain(marker);
  for (const marker of [
    "firstFailedTraceSha256",
    "lastSuccessfulTraceSha256",
    "correlation",
    source.runIdHash,
    source.attemptedAt,
    source.correlation.callIdHash,
    source.firstFailedTraceSha256,
  ])
    expect(JSON.stringify(changed.review.scopeConsistency)).not.toContain(
      marker,
    );
});

it("finds swapped failures before a same-scope success without granting a refreeze", async () => {
  const failures = ["OUTPUT_AUDIO", "WORKER_SESSION"];
  const audio = snapshot({ baseline: current, failures });
  const swapped = snapshot({
    baseline: current,
    failures: [...failures].reverse(),
  });
  const read = async (source: string) => {
    const result = await runRefreezeReview([
      audio,
      release(current, current, attemptsFrom(source)),
    ]);
    expect(result.status).toBe(1);
    const { refreezeReview: review, rejected } = JSON.parse(result.stdout);
    expect(rejected).toEqual([]);
    expect(review.scopeConsistency.gaps).toEqual([]);
    expect(review.findings).toHaveLength(2);
    for (const finding of review.findings)
      expect(finding.gaps).toContain("no_new_freeze");
    return review.scopeConsistency.cases.find(
      (c: { caseId: string }) => c.caseId === "VA-L03",
    );
  };
  const same = await read(audio);
  expect(same.groups[0].outcome).toEqual({
    status: "matched",
    differences: [],
  });
  const changed = await read(swapped);
  expect(changed.groups[0].acceptance).toEqual(same.groups[0].acceptance);
  expect(changed).toMatchObject({
    status: "matched",
    outcomeStatus: "mismatch",
    stageStatus: "mismatch",
    groups: [
      {
        runBinding: "matched",
        audio: {
          formalStatuses: ["failed", "failed", "passed"],
          latestFormalStatus: "passed",
        },
        outcome: {
          status: "mismatch",
          differences: [
            { index: 0, audio: "no_audio", release: "timeout" },
            { index: 1, audio: "timeout", release: "no_audio" },
          ],
        },
        stage: {
          status: "mismatch",
          differences: [
            {
              index: 0,
              audio: { firstFailedStage: "OUTPUT_AUDIO" },
              release: { firstFailedStage: "WORKER_SESSION" },
            },
            {
              index: 1,
              audio: { firstFailedStage: "WORKER_SESSION" },
              release: { firstFailedStage: "OUTPUT_AUDIO" },
            },
          ],
        },
      },
    ],
  });
});

it("diagnoses fixed-history artifact gaps even when neither side fully accepts", async () => {
  const audio = snapshot();
  // Identical bundles. Only runReport can attest the local bytes in process.
  const freeze = release(current, current, attemptsFrom(audio));
  const { review, report } = await check(audio, freeze, 0);
  const caseId = "VA-B04";
  const source = report.cases.find(
    (c: { caseId: string }) => c.caseId === caseId,
  );
  const approvals = [
    "pending_d1_approval",
    "pending_d2_approval",
    "pending_d3_approval",
  ];
  expect(source.byScope[0]).toMatchObject({
    gaps: approvals,
    attempts: [{ artifactsVerified: true, gaps: [] }],
  });
  const published = JSON.parse(runCoverage([freeze]).stdout)
    .cases.find((c: { case_id: string }) => c.case_id === caseId)
    .items.find(
      (item: { level: string }) =>
        item.level === "D2_formal_composition_live_provider",
    );
  expect(published.audioScopes[0]).toMatchObject({
    gaps: ["missing_verified_artifacts", ...approvals],
    attempts: [{ runIdHash: source.attempts[0].runIdHash, gaps: [] }],
  });
  const consistency = review.scopeConsistency;
  expect(consistency.cases).toHaveLength(86);
  const row = consistency.cases.find(
    (c: { caseId: string }) => c.caseId === caseId,
  );
  expect(row.status).toBe("matched");
  expect(row.groups[0]).toMatchObject({
    runBinding: "matched",
    gaps: [],
    audio: { formalStatuses: ["passed"], fullyAccepted: false },
    release: { formalStatuses: ["passed"], fullyAccepted: false },
  });
  expect(row.groups[0].acceptance).toEqual({
    status: "mismatch",
    fullyAcceptedMismatch: false,
    scopeGaps: { audioOnly: [], releaseOnly: ["missing_verified_artifacts"] },
    attemptGaps: [],
  });
  expect(row.acceptanceStatus).toBe("mismatch");
  expect(row.semanticStatus).toBe("matched");
  const privateRead = runCoverage([freeze], { forReview: true }).release!;
  const group = privateRead.cases
    .find((c) => c.case_id === caseId)!
    .items.find((item) => item.level === "D2_formal_composition_live_provider")!
    .audioScopes[0]!;
  // A stale summary must not pass solely because individual executions bind.
  group.latestFormalStatus = "failed";
  const stale = compareD2Scopes(
    report.cases,
    privateRead,
    false,
    false,
  ).cases.find((c) => c.caseId === caseId)!;
  expect(stale).toMatchObject({
    status: "mismatch",
    executionStatus: "matched",
    semanticStatus: "unknown",
  });
  const output = JSON.stringify(consistency);
  for (const value of [
    profile,
    source.attempts[0].runIdHash,
    source.attempts[0].attemptedAt,
    fixTaskId,
    audio,
    freeze,
  ])
    expect(output).not.toContain(value);
});

it("locates fixed-history retest gaps on the original failed run", async () => {
  const audio = snapshot();
  const { review } = await check(
    audio,
    release(current, current, attemptsFrom(audio)),
    0,
  );
  const row = review.scopeConsistency.cases.find(
    (c: { caseId: string }) => c.caseId === "VA-L03",
  );
  expect(row.status).toBe("matched");
  const delta = {
    audioOnly: [],
    releaseOnly: ["pending_remediation_verification"],
  };
  expect(row.groups[0]).toMatchObject({
    candidateSha: original,
    status: "matched",
    acceptance: {
      status: "mismatch",
      fullyAcceptedMismatch: false,
      scopeGaps: delta,
      attemptGaps: [{ index: 0, ...delta }],
    },
  });
});

it("keeps matching unresolved failures distinct from a later artifact difference", async () => {
  const audio = snapshot({ task: "VOICE-E2E-RTP-001" });
  const { review } = await check(
    audio,
    release(current, current, attemptsFrom(audio)),
  );
  const row = review.scopeConsistency.cases.find(
    (c: { caseId: string }) => c.caseId === "VA-L03",
  );
  expect(row).toMatchObject({
    status: "matched",
    acceptanceStatus: "mismatch",
    groups: [
      {
        candidateSha: original,
        acceptance: { status: "matched", attemptGaps: [] },
      },
      {
        candidateSha: current,
        acceptance: {
          status: "mismatch",
          scopeGaps: { releaseOnly: ["missing_verified_artifacts"] },
        },
      },
    ],
  });
});

it.each(["lost failure", "changed profile"])(
  "diagnoses fixed-freeze release drift: %s",
  async (change) => {
    const lost = change === "lost failure";
    const audio = snapshot(lost ? { baseline: current } : {});
    const attempts = attemptsFrom(audio);
    const changed = lost
      ? attempts.slice(1)
      : attemptsFrom(snapshot({ secondProfile: "private-alternate" }));
    const before = release(current, current, attempts);
    const after = release(current, current, changed);
    const caseId = lost ? "VA-L03" : "VA-B04";
    const read = (dir: string) => {
      const result = runCoverage([dir]);
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain("private-alternate");
      const output = JSON.parse(result.stdout);
      expect(output.audioRejected).toEqual([]);
      expect(output.merge_sha).toBe(current);
      return output.cases
        .find((c: { case_id: string }) => c.case_id === caseId)
        .items.find(
          (i: { level: string }) =>
            i.level === "D2_formal_composition_live_provider",
        );
    };
    expect(read(before).audioStatuses).toEqual(
      lost ? ["failed", "passed"] : ["passed"],
    );
    expect(read(after).audioStatuses).toEqual(["passed"]);
    const originalReview = await check(audio, before, lost ? 1 : 0);
    const drift = await check(audio, after, lost ? 1 : 0);
    expect(drift.report).toEqual(originalReview.report);
    expect(drift.finding).toEqual(originalReview.finding);
    expect(drift.review.costConsistency.status).toBe("unknown");
    const consistency = drift.review.scopeConsistency;
    expect(consistency).toBeDefined();
    expect(originalReview.review.scopeConsistency.cases).toContainEqual(
      expect.objectContaining({
        caseId,
        status: "matched",
        groups: [expect.objectContaining({ runBinding: "matched", gaps: [] })],
      }),
    );
    expect(consistency.cases).toHaveLength(86);
    expect(JSON.stringify(consistency)).not.toContain("private-alternate");
    const row = consistency.cases.find(
      (c: { caseId: string }) => c.caseId === caseId,
    );
    if (lost) {
      expect(row.groups).toMatchObject([
        {
          audio: {
            attemptCount: 2,
            formalStatuses: ["failed", "passed"],
            latestFormalStatus: "passed",
          },
          release: {
            attemptCount: 1,
            formalStatuses: ["passed"],
            latestFormalStatus: "passed",
          },
          gaps: expect.arrayContaining(["attempt_count_mismatch"]),
        },
      ]);
      expect(row.status).toBe("mismatch");
    } else {
      expect(row.status).toBe("unknown");
      expect(row.groups.map((group: { gaps: string[] }) => group.gaps)).toEqual(
        [["missing_release_scope"], ["missing_audio_scope"]],
      );
    }
  },
);

it("separates run hashes from equal times and formal statuses", async () => {
  const audio = snapshot();
  const changed = attemptsFrom(snapshot({ runSuffix: "-other" }));
  const { review } = await check(audio, release(current, current, changed), 0);
  const row = review.scopeConsistency.cases.find(
    (c: { caseId: string }) => c.caseId === "VA-L03",
  );
  expect(row.audioStatus).toBe("per_scope");
  expect(
    row.groups.map((g: { candidateSha: string }) => g.candidateSha),
  ).toEqual([original, current]);
  for (const group of row.groups) {
    expect(group.audio.formalStatuses).toEqual(group.release.formalStatuses);
    expect(group).toMatchObject({
      status: "mismatch",
      runBinding: "unknown",
      acceptance: { status: "unknown" },
      outcome: { status: "unknown" },
      stage: { status: "unknown" },
      execution: { status: "unknown" },
      semantic: { status: "unknown" },
      gaps: ["run_id_mismatch"],
    });
  }
});

it("does not trust the surviving history after a duplicate run rejection", async () => {
  const audio = snapshot();
  const attempts = attemptsFrom(audio);
  const duplicate = release(current, current, [...attempts, attempts[0]]);
  const { review } = await check(audio, duplicate, 0);
  expect(review.costConsistency).toEqual({
    status: "unknown",
    gaps: ["release_audio_rejected"],
    groups: [],
  });
  expect(review.scopeConsistency.gaps).toEqual(["release_audio_rejected"]);
  expect(review.scopeConsistency.releaseRejected).toEqual([
    { index: 3, code: "duplicate_run" },
  ]);
  expect(
    review.scopeConsistency.cases.filter(
      (row: { status: string }) => row.status === "matched",
    ),
  ).toEqual([]);
  expect(
    review.scopeConsistency.cases.find(
      (row: { caseId: string }) => row.caseId === "VA-B04",
    ),
  ).toMatchObject({
    status: "unknown",
    acceptanceStatus: "unknown",
    outcomeStatus: "unknown",
    stageStatus: "unknown",
    executionStatus: "unknown",
    semanticStatus: "unknown",
    audioStatus: "passed",
    releaseD2: { verified: false, unexecuted: true, status: "not_run" },
    groups: [
      {
        runBinding: "unknown",
        acceptance: { status: "unknown" },
        outcome: { status: "unknown" },
        release: { formalStatuses: ["passed"] },
      },
    ],
  });
});

it("keeps the original Audio-SIP verdict and unexecuted flag separate from matching historical runs", async () => {
  const audio = snapshot();
  const attempts = attemptsFrom(audio);
  const last = attempts[2] as {
    pins: { scopeSha256: string };
    attemptedAt: string;
  };
  const receipt = {
    case_id: "VA-B04",
    level: "D2_formal_composition_live_provider",
    candidate_sha: current,
    provider_path: "audio_sip",
    status: "not_run",
    audio: {
      profile,
      scopeSha256: last.pins.scopeSha256,
      attemptedAt: last.attemptedAt,
    },
  };
  const read = async (receipts: unknown[]) => {
    const { review } = await check(
      audio,
      release(current, current, attempts, receipts),
      0,
    );
    return review.scopeConsistency.cases.find(
      (row: { caseId: string }) => row.caseId === receipt.case_id,
    );
  };
  expect(await read([receipt])).toMatchObject({
    status: "matched",
    audioStatus: "passed",
    releaseD2: {
      providerPath: "audio_sip",
      status: "not_run",
      audioStatus: "passed",
      verified: false,
      unexecuted: true,
      receiptStatuses: ["not_run"],
    },
  });
  expect(await read([receipt, receipt])).toMatchObject({
    status: "unknown",
    acceptanceStatus: "unknown",
    outcomeStatus: "unknown",
    gaps: ["duplicate_receipt"],
    releaseD2: { providerPath: null, receiptStatuses: ["not_run", "not_run"] },
  });
  expect(
    await read([
      {
        ...receipt,
        audio: { ...receipt.audio, attemptedAt: "2026-12-14T00:00:00.000Z" },
      },
    ]),
  ).toMatchObject({
    status: "unknown",
    acceptanceStatus: "unknown",
    outcomeStatus: "unknown",
    gaps: ["audio.unresolved"],
    releaseD2: { audioStatus: null },
  });
});

it("keeps the exact two-case retest when only the release SHA changes", async () => {
  const audio = snapshot();
  const good = await check(audio, release(current), 0);
  const unregistered = await check(audio, release(other));
  expect(good.review).toMatchObject({
    activeMergeSha: current,
    releaseMergeSha: current,
    prCandidateSha: other,
  });
  expect(good.finding).toMatchObject({
    fixTaskId,
    paired: true,
    gaps: [],
    groups: [{ index: 0, gaps: [] }],
  });
  expect(unregistered.finding).toMatchObject({
    paired: true,
    gaps: expect.arrayContaining(["unregistered_freeze"]),
  });
  expect(unregistered.report).toEqual(good.report);
  const { runReport } = await import("./run-report.mjs" as string);
  expect(good.report).toEqual(JSON.parse((await runReport([audio])).stdout));
  const failure = good.report.cases.find(
    (row: { caseId: string }) => row.caseId === "VA-L03",
  ).attempts[0];
  expect(failure.runIdHash).toBe(good.finding.runIdHash);
  expect(
    failure.retestEvidence[0].cases.map(
      (row: { caseId: string }) => row.caseId,
    ),
  ).toEqual(retestScope);
});

it("does not trust an old freeze even with matching ledger and retest", async () => {
  const audio = snapshot({ candidate: previous });
  const old = await check(audio, release(previous));
  expect(old.finding.paired).toBe(true);
  expect(old.finding.gaps).toContain("superseded_freeze");
  const now = await check(audio, release(current));
  expect(now.finding.groups[0].gaps).toContain("superseded_retest");
  expect(now.report).toEqual(old.report);
});

it("does not substitute a reviewed PR head for the active merge or infer an earlier freeze", async () => {
  const frozen = release(current);
  const pr = await check(snapshot({ candidate: other }), frozen);
  expect(pr.finding.groups[0].gaps).toContain("unregistered_retest");
  const unknown = await check(snapshot({ baseline: other }), frozen);
  expect(unknown.finding.gaps).toContain("unknown_failure_baseline");
  const same = await check(snapshot({ baseline: current }), frozen);
  expect(same.finding.paired).toBe(false);
  expect(same.finding.gaps).toContain("no_new_freeze");
});

it("keeps multiple complete groups and only identifies the current one", async () => {
  const { report, finding } = await check(
    snapshot({ extra: true }),
    release(current),
    0,
  );
  const row = report.cases.find(
    (row: { caseId: string }) => row.caseId === "VA-L03",
  );
  const evidence = row.attempts[0].retestEvidence;
  expect(evidence).toHaveLength(2);
  expect(finding.groups).toHaveLength(2);
  for (const { index, gaps } of finding.groups) {
    if (evidence[index].candidateSha === current) expect(gaps).toEqual([]);
    else expect(gaps).toContain("superseded_retest");
  }
});

it.each([
  { splitScope: true },
  { secondProfile: "different-live" },
  { task: "VOICE-E2E-RTP-001" },
])(
  "preserves the matcher's rejection of a split scope, profile or wrong fix %j",
  async (options) => {
    const { finding, report } = await check(
      snapshot(options),
      release(current),
    );
    expect(report.rejected).toEqual([]);
    expect(finding.paired).toBe(false);
    expect(finding.gaps).toContain("missing_complete_retest");
    expect(finding.gaps).toContain("pending_remediation_verification");
  },
);

it("keeps paired history unknown for missing, inconsistent and unreadable freeze data", async () => {
  const audio = snapshot();
  const absent = await check(audio, null);
  expect(absent.finding.paired).toBe(true);
  expect(absent.finding.gaps).toContain("missing_or_invalid_freeze");
  const mismatch = await check(audio, release(current, other));
  expect(mismatch.review.releaseMergeSha).toBeNull();
  expect(mismatch.finding.gaps).toContain("missing_or_invalid_freeze");
  const unreadable = await check(audio, directory(), 2);
  expect(unreadable.finding.gaps).toContain("release_input_error");
  expect(unreadable.report).toEqual(absent.report);
  expect(unreadable.review.scopeConsistency.gaps).toContain(
    "release_input_error",
  );
  expect(unreadable.review.scopeConsistency.cases).toHaveLength(86);
  expect(
    unreadable.review.scopeConsistency.cases.find(
      (row: { caseId: string }) => row.caseId === "VA-B04",
    ),
  ).toMatchObject({
    status: "unknown",
    releaseD2: null,
    gaps: ["missing_release_d2"],
    groups: [{ audio: { latestFormalStatus: "passed" }, release: null }],
  });
});

it("discards a partial release projection on input error even with a valid merge", async () => {
  const audio = snapshot();
  const freeze = release(current, current, attemptsFrom(audio), [
    {
      case_id: "VA-B04",
      level: "D2_formal_composition_live_provider",
      status: "not_run",
      artifact: { immutable_ref: "urn:test:unmapped", sha256: "a".repeat(64) },
    },
  ]);
  const published = runCoverage([freeze]);
  expect(published.status).toBe(2);
  expect(JSON.parse(published.stdout)).toMatchObject({
    merge_sha: current,
    inputIssues: ["receipts[0].artifact.unmapped"],
    audioRejected: [],
  });
  const { review } = await check(audio, freeze, 2);
  expect(review.releaseMergeSha).toBeNull();
  expect(review.costConsistency).toEqual({
    status: "unknown",
    gaps: ["release_input_error"],
    groups: [],
  });
  expect(review.scopeConsistency.gaps).toEqual(["release_input_error"]);
  expect(
    review.scopeConsistency.cases.find(
      (row: { caseId: string }) => row.caseId === "VA-L03",
    ),
  ).toMatchObject({ releaseD2: null, executionStatus: "unknown" });
});

it("preserves the original report's input issues and never credits an incomplete snapshot", async () => {
  const audio = snapshot({ missing: true });
  const { report, finding, review } = await check(
    audio,
    release(current, current, attemptsFrom(audio)),
    2,
  );
  expect(report.inputIssues).not.toHaveLength(0);
  expect(finding.gaps).toContain("audio_input_error");
  expect(finding.gaps).toContain("unverified_failure_artifacts");
  expect(review.costConsistency).toEqual({
    status: "unknown",
    gaps: ["audio_input_error"],
    groups: [],
  });
  expect(review.scopeConsistency.gaps).toEqual(["audio_input_error"]);
  expect(
    review.scopeConsistency.cases.find(
      (row: { caseId: string }) => row.caseId === "VA-B04",
    ),
  ).toMatchObject({
    acceptanceStatus: "unknown",
    outcomeStatus: "unknown",
    stageStatus: "unknown",
    executionStatus: "unknown",
    semanticStatus: "unknown",
    groups: [{ acceptance: { status: "unknown" } }],
  });
  expect(
    review.scopeConsistency.cases.some(
      (row: { status: string }) => row.status === "matched",
    ),
  ).toBe(false);
});

it("retains the full denominator without attempts and propagates fatal reader errors without paths", async () => {
  const dir = directory();
  expect(await runRefreezeReview([])).toMatchObject({ status: 2, stdout: "" });
  const missing = await runRefreezeReview([dir]);
  expect(missing.status).toBe(2);
  expect(missing.stdout).toBe("");
  expect(missing.stderr).not.toContain(dir);
  writeFileSync(
    join(dir, "index.json"),
    JSON.stringify({ version: 1, audioAttempts: [], artifacts: [] }),
  );
  const withFreeze = await runRefreezeReview([dir, release(current)]);
  expect(withFreeze.status).toBe(1);
  expect(JSON.parse(withFreeze.stdout).refreezeReview.gaps).toEqual([
    "no_failure_or_blocker",
  ]);
  const empty = await runRefreezeReview([dir]);
  expect(empty.status).toBe(1);
  const rows = JSON.parse(empty.stdout).refreezeReview.scopeConsistency.cases;
  for (const row of rows) {
    expect(row.acceptanceStatus).toBe(row.status);
    expect(row.outcomeStatus).toBe(row.status);
    expect(row.stageStatus).toBe(row.status);
    expect(row.executionStatus).toBe(row.status);
    expect(row.semanticStatus).toBe(row.status);
  }
  expect(
    rows.filter((row: { status: string }) => row.status === "unknown"),
  ).toHaveLength(77);
  expect(
    rows.filter((row: { status: string }) => row.status === "not_applicable"),
  ).toHaveLength(9);
  for (const id of ["VA-A07", "VA-A08"])
    expect(
      rows.find((row: { caseId: string }) => row.caseId === id),
    ).toMatchObject({
      status: "not_applicable",
      audioStatus: "not_applicable",
      releaseD2: null,
      groups: [],
      gaps: [],
    });
  expect(JSON.parse(empty.stdout)).toMatchObject({
    denominator: 86,
    counts: { not_run: 77, not_applicable: 9 },
    refreezeReview: {
      findings: [],
      gaps: ["missing_or_invalid_freeze", "no_failure_or_blocker"],
    },
  });
});

it("retains the formal diagnosis gaps when the claimed fix belongs to another owner", async () => {
  const { finding } = await check(
    snapshot({ misroute: true }),
    release(current),
  );
  expect(finding.fixTaskId).toBeNull();
  expect(finding.gaps).toContain("misrouted_fix_task");
  expect(finding.gaps).toContain("missing_verified_remediation");
});

it("runs the same two readers at the CLI boundary", () => {
  const entry = fileURLToPath(new URL("./refreeze-review.ts", import.meta.url));
  const audio = snapshot();
  const alternate = snapshot({
    failures: ["RTP_INGRESS"],
    changeIdentity: "call",
  });
  const freeze = release(current, current, attemptsFrom(alternate));
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", entry, audio, freeze],
    {
      timeout: 20000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    denominator: 86,
    refreezeReview: {
      findings: [{ versionStatus: "aligned", fixTaskId }],
      scopeConsistency: {
        denominator: 86,
        cases: expect.arrayContaining([
          expect.objectContaining({
            caseId: "VA-L03",
            status: "matched",
            outcomeStatus: "mismatch",
            stageStatus: "mismatch",
            executionStatus: "matched",
          }),
          expect.objectContaining({
            caseId: "VA-B04",
            outcomeStatus: "matched",
            stageStatus: "matched",
            status: "matched",
            acceptanceStatus: "mismatch",
            executionStatus: "mismatch",
          }),
        ]),
      },
    },
  });
}, 25000);
