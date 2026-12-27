import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  generateOfflineFixtureAudioPack,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/audio-pack.mjs";
import {
  createPersistentLedgerHandle,
  initLedgerFile,
  recordOpenAiTrialVerification,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/ledger-store.mjs";
import {
  BUILD_PROVENANCE_FILENAME,
  buildCleanWorkerForCandidate,
  createLiveVoiceComparisonDriver,
  resolveRepoCandidateSha,
  verifyCompiledWorkerProvenance,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/live-driver.mjs";
import {
  startLocalFakeProviderWsServer,
  startLocalFakeTtsServer,
  startLocalFakeVoiceApiServer,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/local-fake-servers.mjs";
import {
  CostMeter,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  runComparisonForProvider,
  runSameConditionComparison,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/runner.mjs";
import {
  buildSameConditionDescriptor,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/scenarios.mjs";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("voice provider comparison compiled-worker end-to-end (offline loopback)", () => {
  beforeAll(() => {
    // Plant a stale incremental cache file to verify no-cache clean build removes it.
    writeFileSync(
      path.join(REPO_ROOT, "apps/voice-media-worker/tsconfig.tsbuildinfo"),
      "{}",
      "utf8",
    );
    buildCleanWorkerForCandidate(REPO_ROOT);
  }, 180_000);

  it("F1+F3: runs compiled worker against local fake providers for both OpenAI and Gemini with zero paid calls and forwards real usage via preload IPC", async () => {
    const dir = makeTempDir("drts-vpc-e2e-");
    const audioDir = path.join(dir, "audio");
    const manifest = generateOfflineFixtureAudioPack(audioDir);
    const ledgerPath = path.join(dir, "ledger.json");
    initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });

    const fakeApi = await startLocalFakeVoiceApiServer();
    const fakeTts = await startLocalFakeTtsServer();
    const fakeOpenAi = await startLocalFakeProviderWsServer({
      provider: "openai_realtime",
      mode: "normal",
    });
    const fakeGemini = await startLocalFakeProviderWsServer({
      provider: "gemini_live",
      mode: "normal",
    });

    const repoSha = resolveRepoCandidateSha(REPO_ROOT);
    const initDb = await fakeApi.resetDbState();
    const fastTimeouts = {
      call_max_ms: 20_000,
      turn_reply_ms: 2_500,
      confirm_reply_ms: 2_500,
      media_ws_connect_ms: 25_000,
      post_setup_settle_ms: 400,
      audible_rms_threshold: 0.015,
      silence_settle_ms: 400,
      hangup_settle_ms: 200,
    };
    const condition = buildSameConditionDescriptor({
      candidateSha: repoSha,
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: initDb.initialDbStateSha256,
      timeouts: fastTimeouts,
    });

    const ledgerHandle = createPersistentLedgerHandle(ledgerPath);
    const googleLedger = ledgerHandle.createGoogleSharedLedger();
    const driver = createLiveVoiceComparisonDriver({
      repoRoot: REPO_ROOT,
      audioDir,
      apiBaseUrl: fakeApi.baseUrl,
      dbAdapter: fakeApi,
      openaiSecretVersion: "2",
      timeouts: fastTimeouts,
      frameIntervalMs: 5,
      googleLedger,
      localFakeEndpoints: {
        openai_realtime: fakeOpenAi.wsUrl,
        gemini_live: fakeGemini.wsUrl,
        ttsUrl: fakeTts.url,
      },
    });

    try {
      // Stage 1: OpenAI 1-call trial run (enforces strict 1-call limit).
      const trialReport = await runSameConditionComparison({
        condition,
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: 1,
          providers: ["openai_realtime"],
          openaiModelId: "gpt-realtime-2.1",
          openaiSecretVersion: "2",
          ledgerLoaded: true,
          executionStage: "openai-trial",
          openaiTrialVerified: false,
        },
        googleLedger,
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        ],
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) =>
          ledgerHandle.createProviderCostMeter({
            provider,
            modelId,
            maxCallDurationMs: 15_000,
            maxCalls: 1,
            openaiSecretVersion: "2",
            googleLedger,
          }),
        callDriver: driver,
        resetDbState: () => fakeApi.resetDbState(),
      });

      expect(trialReport.same_condition_parity_verified).toBe(true);
      expect(trialReport.providers.openai_realtime.secret_version).toBe("2");
      expect(trialReport.providers.openai_realtime.cost_ledger.call_count).toBe(
        1,
      );
      expect(
        trialReport.providers.openai_realtime.cost_ledger.totals.total_tokens,
      ).toBeGreaterThan(0);
      expect(
        trialReport.providers.openai_realtime.cost_ledger.spent_usd,
      ).toBeGreaterThan(0);
      expect(fakeOpenAi.getStats().receivedAudioFrames).toBeGreaterThan(0);
      expect(
        fakeOpenAi
          .getStats()
          .requestedEndpoints.some((u: string) =>
            u.includes("gpt-realtime-2.1"),
          ),
      ).toBe(true);

      // Verify trial then run Gemini through the exact same compiled worker & audio pack.
      recordOpenAiTrialVerification(ledgerPath, {
        verifiedBy: "offline-e2e-test",
        note: "verified loopback fake usage",
      });
      const handle2 = createPersistentLedgerHandle(ledgerPath);
      const googleLedger2 = handle2.createGoogleSharedLedger();
      const geminiReport = await runSameConditionComparison({
        condition,
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: 1,
          providers: ["gemini_live"],
          geminiModelId: "gemini-live-2.5-flash-native-audio",
          ledgerLoaded: true,
          executionStage: "full",
          openaiTrialVerified: handle2.isOpenAiTrialVerified(),
        },
        googleLedger: googleLedger2,
        providers: [
          {
            provider: "gemini_live",
            modelId: "gemini-live-2.5-flash-native-audio",
          },
        ],
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) =>
          handle2.createProviderCostMeter({
            provider,
            modelId,
            maxCallDurationMs: 15_000,
            maxCalls: 1,
            googleLedger: googleLedger2,
          }),
        callDriver: driver,
        resetDbState: () => fakeApi.resetDbState(),
      });

      expect(geminiReport.same_condition_parity_verified).toBe(true);
      expect(geminiReport.providers.gemini_live.cost_ledger.call_count).toBe(1);
      // Fake Gemini emits real run32 shape: prompt 261 + response 40 + thoughts 112 = 413 ($0.002607)
      expect(
        geminiReport.providers.gemini_live.cost_ledger.totals.total_tokens,
      ).toBeGreaterThanOrEqual(413);
      expect(
        geminiReport.providers.gemini_live.cost_ledger.spent_usd,
      ).toBeGreaterThanOrEqual(0.002607);
      expect(fakeGemini.getStats().receivedAudioFrames).toBeGreaterThan(0);
    } finally {
      await driver.close();
      await fakeOpenAi.close();
      await fakeGemini.close();
      await fakeTts.close();
      await fakeApi.close();
    }
  }, 60_000);

  it("F1: rejects candidate SHA mismatch and runtime audio tampering before passing comparison", async () => {
    const dir = makeTempDir("drts-vpc-reject-");
    const audioDir = path.join(dir, "audio");
    const manifest = generateOfflineFixtureAudioPack(audioDir);
    const fakeApi = await startLocalFakeVoiceApiServer();
    const fakeOpenAi = await startLocalFakeProviderWsServer({
      provider: "openai_realtime",
      mode: "normal",
    });
    const fakeTts = await startLocalFakeTtsServer();

    const initDb = await fakeApi.resetDbState();
    const wrongSha = "0000000000000000000000000000000000000000";
    const driver = createLiveVoiceComparisonDriver({
      repoRoot: REPO_ROOT,
      audioDir,
      apiBaseUrl: fakeApi.baseUrl,
      dbAdapter: fakeApi,
      openaiSecretVersion: "2",
      timeouts: {
        call_max_ms: 20_000,
        turn_reply_ms: 2_000,
        confirm_reply_ms: 2_000,
        media_ws_connect_ms: 25_000,
        post_setup_settle_ms: 300,
        audible_rms_threshold: 0.015,
        silence_settle_ms: 300,
        hangup_settle_ms: 200,
      },
      frameIntervalMs: 5,
      localFakeEndpoints: {
        openai_realtime: fakeOpenAi.wsUrl,
        ttsUrl: fakeTts.url,
      },
    });

    try {
      const wrongCondition = buildSameConditionDescriptor({
        candidateSha: wrongSha,
        audioPackSha256: manifest.audio_pack_sha256,
        initialDbStateSha256: initDb.initialDbStateSha256,
      });
      await expect(
        runComparisonForProvider({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          condition: wrongCondition,
          authorization: {
            mode: "live",
            executePaid: true,
            userConsentRecorded: true,
            openaiKeyVerifiedFree: true,
            approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
            approvedMaxCallsPerProvider: 1,
            providers: ["openai_realtime"],
            openaiModelId: "gpt-realtime-2.1",
            openaiSecretVersion: "2",
            ledgerLoaded: true,
            executionStage: "full",
            openaiTrialVerified: true,
          },
          costMeter: new CostMeter({
            provider: "openai_realtime",
            modelId: "gpt-realtime-2.1",
            capUsd: 5,
          }),
          callDriver: driver,
          resetDbState: () => fakeApi.resetDbState(),
        }),
      ).rejects.toThrow(/candidate_sha_mismatch/);

      // Tamper with an audio file on disk AFTER driver loaded manifest -> must reject on send!
      const repoSha = resolveRepoCandidateSha(REPO_ROOT);
      const realCondition = buildSameConditionDescriptor({
        candidateSha: repoSha,
        audioPackSha256: manifest.audio_pack_sha256,
        initialDbStateSha256: initDb.initialDbStateSha256,
      });
      writeFileSync(
        path.join(audioDir, "UTT_S1_BOOK.ulaw"),
        Buffer.from("tampered-after-load"),
      );
      const tamperReport = await runComparisonForProvider({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        condition: realCondition,
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: 1,
          providers: ["openai_realtime"],
          openaiModelId: "gpt-realtime-2.1",
          openaiSecretVersion: "2",
          ledgerLoaded: true,
          executionStage: "full",
          openaiTrialVerified: true,
        },
        costMeter: new CostMeter({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          capUsd: 5,
        }),
        callDriver: driver,
        resetDbState: () => fakeApi.resetDbState(),
      });
      expect(tamperReport.cost_ledger.stopped).toBe(true);
      expect(tamperReport.scenarios[0].status).toBe("fail");
      expect(tamperReport.scenarios[0].reason).toContain(
        "audio_pack_runtime_mismatch",
      );

      // Stale dist provenance check: wrong candidate_sha MUST be rejected.
      const provPath = path.join(
        REPO_ROOT,
        "apps/voice-media-worker/dist",
        BUILD_PROVENANCE_FILENAME,
      );
      const origProv = JSON.stringify(
        verifyCompiledWorkerProvenance(REPO_ROOT).provenance,
        null,
        2,
      );
      try {
        const fakeProv = JSON.parse(origProv);
        fakeProv.candidate_sha = wrongSha;
        writeFileSync(provPath, JSON.stringify(fakeProv, null, 2) + "\n");
        expect(() => verifyCompiledWorkerProvenance(REPO_ROOT)).toThrow(
          /stale_or_unverified_worker_dist:candidate_sha_mismatch/,
        );
      } finally {
        writeFileSync(provPath, origProv + "\n");
      }
    } finally {
      await driver.close();
      await fakeOpenAi.close();
      await fakeTts.close();
      await fakeApi.close();
    }
  }, 60_000);

  it("F5: force-closes compiled worker provider WebSocket when fake provider stalls past call_max_ms", async () => {
    const dir = makeTempDir("drts-vpc-stall-");
    const audioDir = path.join(dir, "audio");
    const manifest = generateOfflineFixtureAudioPack(audioDir);
    const fakeApi = await startLocalFakeVoiceApiServer();
    const fakeTts = await startLocalFakeTtsServer();
    const stallingProvider = await startLocalFakeProviderWsServer({
      provider: "openai_realtime",
      mode: "stall_forever",
    });

    const repoSha = resolveRepoCandidateSha(REPO_ROOT);
    const initDb = await fakeApi.resetDbState();
    const timeouts = {
      call_max_ms: 6_000,
      turn_reply_ms: 20_000,
      confirm_reply_ms: 20_000,
      media_ws_connect_ms: 25_000,
      post_setup_settle_ms: 300,
      audible_rms_threshold: 0.015,
      silence_settle_ms: 300,
      hangup_settle_ms: 200,
    };
    const condition = buildSameConditionDescriptor({
      candidateSha: repoSha,
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: initDb.initialDbStateSha256,
      timeouts,
    });
    const driver = createLiveVoiceComparisonDriver({
      repoRoot: REPO_ROOT,
      audioDir,
      apiBaseUrl: fakeApi.baseUrl,
      dbAdapter: fakeApi,
      openaiSecretVersion: "2",
      timeouts,
      frameIntervalMs: 5,
      localFakeEndpoints: {
        openai_realtime: stallingProvider.wsUrl,
        ttsUrl: fakeTts.url,
      },
    });

    try {
      const startMs = Date.now();
      const report = await runComparisonForProvider({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        condition,
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: 5,
          providers: ["openai_realtime"],
          openaiModelId: "gpt-realtime-2.1",
          openaiSecretVersion: "2",
          ledgerLoaded: true,
          executionStage: "full",
          openaiTrialVerified: true,
        },
        costMeter: new CostMeter({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          capUsd: 5,
          maxCallDurationMs: 6_000,
          nextCallUpperBoundUsd: 0.2,
        }),
        forceHangupGraceMs: 400,
        callDriver: driver,
        resetDbState: () => fakeApi.resetDbState(),
      });
      const elapsedMs = Date.now() - startMs;
      expect(elapsedMs).toBeLessThan(15_000);
      expect(report.cost_ledger.stopped).toBe(true);
      expect(report.cost_ledger.stop_reason).toBe("call_duration_exceeded");
      expect(stallingProvider.getStats().connectionsOpened).toBeGreaterThan(0);
      // Confirm socket really closed on the provider server side!
      await new Promise((r) => setTimeout(r, 300));
      expect(stallingProvider.getStats().allClosed).toBe(true);
    } finally {
      await driver.close();
      await stallingProvider.close();
      await fakeTts.close();
      await fakeApi.close();
    }
  }, 60_000);

  it("F1 (R3): no-cache clean build leaves no .tsbuildinfo cache and passes provenance verification", () => {
    const workerPkgDir = path.join(REPO_ROOT, "apps/voice-media-worker");
    const tsBuildInfoFiles = readdirSync(workerPkgDir).filter((f) =>
      f.endsWith(".tsbuildinfo"),
    );
    expect(tsBuildInfoFiles).toEqual([]);
    expect(existsSync(path.join(workerPkgDir, "dist/server.js"))).toBe(true);
    const verified = verifyCompiledWorkerProvenance(REPO_ROOT);
    expect(verified.provenance.candidate_sha).toBe(
      resolveRepoCandidateSha(REPO_ROOT),
    );
  });

  it("F6 (R3): blocks S7 provider WebSocket connection BEFORE connect even if kill-switch fails, and records S7 fail without billing", async () => {
    const dir = makeTempDir("drts-vpc-s7-block-");
    const audioDir = path.join(dir, "audio");
    const manifest = generateOfflineFixtureAudioPack(audioDir);
    const fakeApi = await startLocalFakeVoiceApiServer();
    const fakeTts = await startLocalFakeTtsServer();
    const fakeOpenAi = await startLocalFakeProviderWsServer({
      provider: "openai_realtime",
      mode: "normal",
    });

    const repoSha = resolveRepoCandidateSha(REPO_ROOT);
    const initDb = await fakeApi.resetDbState();
    const fastTimeouts = {
      call_max_ms: 20_000,
      turn_reply_ms: 2_000,
      confirm_reply_ms: 2_000,
      media_ws_connect_ms: 25_000,
      post_setup_settle_ms: 300,
      audible_rms_threshold: 0.015,
      silence_settle_ms: 400,
      hangup_settle_ms: 200,
    };
    const condition = buildSameConditionDescriptor({
      candidateSha: repoSha,
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: initDb.initialDbStateSha256,
      timeouts: fastTimeouts,
      maxResponsesPerCall: 1,
    });

    const runFiveCallsPlusS7 = async ({
      breakKillSwitch,
    }: {
      breakKillSwitch: boolean;
    }) => {
      const ledgerPath = path.join(
        dir,
        breakKillSwitch ? "ledger-broken.json" : "ledger-working.json",
      );
      initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(ledgerPath);
      const dbAdapter = {
        ...fakeApi,
        setGlobalKillSwitch: (active: boolean, reason?: string) => {
          if (breakKillSwitch) {
            // Simulate broken kill-switch that fails to pause admission!
            return;
          }
          fakeApi.setGlobalKillSwitch(active, reason);
        },
      };
      const driver = createLiveVoiceComparisonDriver({
        repoRoot: REPO_ROOT,
        audioDir,
        apiBaseUrl: fakeApi.baseUrl,
        dbAdapter,
        openaiSecretVersion: "2",
        timeouts: fastTimeouts,
        frameIntervalMs: 5,
        localFakeEndpoints: {
          openai_realtime: fakeOpenAi.wsUrl,
          ttsUrl: fakeTts.url,
        },
      });
      let s7Invoked = false;
      try {
        const report = await runComparisonForProvider({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          condition,
          authorization: {
            mode: "live",
            executePaid: true,
            userConsentRecorded: true,
            openaiKeyVerifiedFree: true,
            approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
            approvedMaxCallsPerProvider: 5,
            providers: ["openai_realtime"],
            openaiModelId: "gpt-realtime-2.1",
            openaiSecretVersion: "2",
            ledgerLoaded: true,
            executionStage: "full",
            openaiTrialVerified: true,
          },
          costMeter: handle.createProviderCostMeter({
            provider: "openai_realtime",
            modelId: "gpt-realtime-2.1",
            maxCallDurationMs: 20_000,
            maxResponsesPerCall: 1,
            maxCalls: 5,
            openaiSecretVersion: "2",
          }),
          resetDbState: () => dbAdapter.resetDbState(),
          runS7KillSwitch: async (ctx: {
            provider: string;
            modelId: string;
          }) => {
            s7Invoked = true;
            return driver.runS7KillSwitch(ctx);
          },
          callDriver: {
            getObservedCondition: () => driver.getObservedCondition(),
            runCallGroup: async ({
              recordUsage,
            }: {
              recordUsage: (u: Record<string, unknown>) => unknown;
            }) => {
              recordUsage({
                input_tokens: 90,
                output_tokens: 10,
                total_tokens: 100,
              });
              return { connectedToProvider: true, observationsByScenario: {} };
            },
          },
        });
        return { report, s7Invoked, ledger: handle.getState() };
      } finally {
        await driver.close();
      }
    };

    try {
      // 1. Working kill-switch: 0 WS connections, S7 passes, ledger stays at 5 calls.
      const working = await runFiveCallsPlusS7({ breakKillSwitch: false });
      expect(working.s7Invoked).toBe(true);
      expect(working.report.cost_ledger.call_count).toBe(5);
      expect(working.ledger.openai_realtime.calls_dialed).toBe(5);
      expect(fakeOpenAi.getStats().connectionsOpened).toBe(0);
      const workingS7 = working.report.scenarios.find(
        (s: { scenario_id: string }) =>
          s.scenario_id === "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH",
      );
      expect(workingS7.status).toBe("pass");

      // 2. Broken kill-switch: pre-connect egress guard blocks WS BEFORE opening
      //    (connectionsOpened stays 0!), records S7 fail, ledger stays at 5 calls.
      const broken = await runFiveCallsPlusS7({ breakKillSwitch: true });
      expect(broken.s7Invoked).toBe(true);
      expect(broken.report.cost_ledger.call_count).toBe(5);
      expect(broken.ledger.openai_realtime.calls_dialed).toBe(5);
      expect(fakeOpenAi.getStats().connectionsOpened).toBe(0);
      const brokenS7 = broken.report.scenarios.find(
        (s: { scenario_id: string }) =>
          s.scenario_id === "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH",
      );
      expect(brokenS7.status).toBe("fail");
      expect(brokenS7.reason).toBe("s7_provider_egress_blocked_before_connect");
      expect(broken.report.hard_stopped).toBe(true);
      expect(broken.ledger.global_hard_stop.stopped).toBe(true);
    } finally {
      await fakeOpenAi.close();
      await fakeTts.close();
      await fakeApi.close();
    }
  }, 60_000);
});
