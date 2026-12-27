import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  generateOfflineFixtureAudioPack,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/audio-pack.mjs";
import {
  createPersistentLedgerHandle,
  initLedgerFile,
  loadLedgerFile,
  recordOpenAiTrialVerification,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/ledger-store.mjs";
import {
  BUILD_PROVENANCE_FILENAME,
  buildCleanWorkerForCandidate,
  createLiveVoiceComparisonDriver,
  handleWorkerUsageIpcMessage,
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
  assertSafeComparisonReport,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/privacy-sanitizer.mjs";
import {
  installUsageObserverOnTransportFactory,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/provider-usage-preload.mjs";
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

  it("R5-1: meters and prices compiled OpenAiRealtimeDuplexSession confirmation transcription child connections across both completion orders, deduplicates, and fails closed", async () => {
    const req = createRequire(import.meta.url);
    const hostedWsMod = req(
      path.join(
        REPO_ROOT,
        "apps/voice-media-worker/dist/providers/native-voice/hosted-native-websocket.js",
      ),
    );
    const { OpenAiRealtimeDuplexSession, createOpenAiRealtimeDuplexProfile } =
      req(
        path.join(
          REPO_ROOT,
          "apps/voice-media-worker/dist/providers/native-voice/openai-realtime-duplex-session.js",
        ),
      );

    class FakeSocket extends EventTarget {
      static instances: FakeSocket[] = [];
      readyState = 0;
      bufferedAmount = 0;
      binaryType = "arraybuffer";
      sent: Array<Record<string, unknown>> = [];
      closed = false;
      constructor() {
        super();
        FakeSocket.instances.push(this);
      }
      send(data: string | Uint8Array) {
        if (this.closed) return;
        this.sent.push(
          typeof data === "string"
            ? (JSON.parse(data) as Record<string, unknown>)
            : { binary: true },
        );
      }
      close(code = 1000, reason = "") {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        const ev = new Event("close") as Event & {
          code: number;
          reason: string;
        };
        ev.code = code;
        ev.reason = reason;
        this.dispatchEvent(ev);
      }
      serverOpen() {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      }
      serverMessage(obj: Record<string, unknown>) {
        if (this.closed) return;
        this.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(obj) }),
        );
      }
    }

    const VALID_SHA = "a".repeat(40);
    const VALID_AUDIO_SHA = "b".repeat(64);
    const VALID_DB_SHA = "c".repeat(64);

    const runCase = async ({
      order = "judgment_first" as "judgment_first" | "transcription_first",
      transcriptionModel = "gpt-transcribe",
      includeTranscriptionUsage = true,
      duplicateEvents = false,
      disconnectChildBeforeCompleted = false,
      priorSpentUsd = 0,
    } = {}) => {
      FakeSocket.instances = [];
      const dir = makeTempDir("drts-vpc-r5-tx-");
      const ledgerPath = path.join(dir, "ledger.json");
      initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
      if (priorSpentUsd > 0) {
        const st = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
          openai_realtime: { spent_usd: number };
        };
        st.openai_realtime.spent_usd = priorSpentUsd;
        writeFileSync(ledgerPath, JSON.stringify(st, null, 2) + "\n");
      }

      let activeObserver: ((obs: Record<string, unknown>) => unknown) | null =
        null;
      const restore = installUsageObserverOnTransportFactory({
        hostedWebsocketModule: hostedWsMod,
        report: (obs: Record<string, unknown>) => activeObserver?.(obs),
      });

      try {
        const handle = createPersistentLedgerHandle(ledgerPath);
        const googleLedger = handle.createGoogleSharedLedger();
        const cond = buildSameConditionDescriptor({
          candidateSha: VALID_SHA,
          audioPackSha256: VALID_AUDIO_SHA,
          initialDbStateSha256: VALID_DB_SHA,
        });

        let confirmTranscript: string | undefined;
        let childCommitSentCount = 0;

        const report = await runSameConditionComparison({
          condition: cond,
          providers: [
            { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
          ],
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
          createCostMeter: ({
            provider,
            modelId,
          }: {
            provider: string;
            modelId: string;
          }) =>
            handle.createProviderCostMeter({
              provider,
              modelId,
              capUsd: 5,
              maxCalls: 1,
              openaiSecretVersion: "2",
              googleLedger,
            }),
          resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
          callDriver: {
            runCallGroup: async ({
              recordProviderObservation,
            }: {
              recordProviderObservation: (
                obs: Record<string, unknown>,
              ) => unknown;
            }) => {
              activeObserver = recordProviderObservation;
              const ac = new AbortController();
              const factory =
                hostedWsMod.createHostedNativeVoiceTransportFactory(
                  { provider: "openai", modelId: "gpt-realtime-2.1" },
                  {
                    expiresAt: Date.now() + 60_000,
                    signal: ac.signal,
                    allowsTarget: () => true,
                  },
                  FakeSocket,
                );
              const session = new OpenAiRealtimeDuplexSession(
                factory,
                "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
                "local-fake-token",
                createOpenAiRealtimeDuplexProfile("gpt-realtime-2.1"),
              );
              const events: Array<{ kind: string; callId?: string }> = [];
              session.onEvent((e: { kind: string; callId?: string }) =>
                events.push(e),
              );

              const connectP = session.connect();
              const mainWs = FakeSocket.instances[0]!;
              mainWs.serverOpen();
              await connectP;

              mainWs.serverMessage({
                event_id: "evt_sc",
                type: "session.created",
                session: {
                  type: "realtime",
                  id: "sess_1",
                },
              });
              mainWs.serverMessage({
                event_id: "evt_su",
                type: "session.updated",
                session: {
                  type: "realtime",
                  audio: {
                    input: {
                      format: { type: "audio/pcmu" },
                      transcription: {
                        model: transcriptionModel,
                        languages: ["zh"],
                      },
                    },
                  },
                },
              });

              mainWs.serverMessage({
                event_id: "evt_rc1",
                type: "response.created",
                response: { id: "resp_1", status: "in_progress" },
              });
              const done1 = {
                event_id: "evt_rd1",
                type: "response.done",
                response: {
                  id: "resp_1",
                  status: "completed",
                  output: [],
                  usage: {
                    input_tokens: 90,
                    output_tokens: 10,
                    total_tokens: 100,
                  },
                },
              };
              mainWs.serverMessage(done1);
              if (duplicateEvents) mainWs.serverMessage(done1);

              const confAc = new AbortController();
              session.requestConfirmationDecision(
                {
                  requestId: "req_1",
                  audio: Buffer.alloc(320, 0x7f),
                  instructions: "judge confirm",
                },
                confAc.signal,
              );
              const childWs = FakeSocket.instances[1] ?? null;

              const sendMainJudgment = () => {
                const confArgs = JSON.stringify({
                  proposal_ref: "prop_1",
                  decision: "confirm",
                });
                mainWs.serverMessage({
                  event_id: "evt_rc2",
                  type: "response.created",
                  response: {
                    id: "resp_2",
                    status: "in_progress",
                    metadata: { confirmation_request_id: "req_1" },
                  },
                });
                mainWs.serverMessage({
                  event_id: "evt_fc2",
                  type: "response.function_call_arguments.done",
                  response_id: "resp_2",
                  item_id: "item_fc2",
                  output_index: 1,
                  call_id: "call_c1",
                  name: "respond_to_confirmation",
                  arguments: confArgs,
                });
                const done2 = {
                  event_id: "evt_rd2",
                  type: "response.done",
                  response: {
                    id: "resp_2",
                    status: "completed",
                    metadata: { confirmation_request_id: "req_1" },
                    output: [
                      { id: "item_r2", type: "reasoning" },
                      {
                        id: "item_fc2",
                        type: "function_call",
                        name: "respond_to_confirmation",
                        call_id: "call_c1",
                        arguments: confArgs,
                      },
                    ],
                    usage: {
                      input_tokens: 90,
                      output_tokens: 10,
                      total_tokens: 100,
                    },
                  },
                };
                mainWs.serverMessage(done2);
                if (duplicateEvents) mainWs.serverMessage(done2);
              };

              const sendChildTranscription = () => {
                if (!childWs) return;
                childWs.serverOpen();
                childCommitSentCount = childWs.sent.filter(
                  (f) => f.type === "input_audio_buffer.commit",
                ).length;
                if (childCommitSentCount === 0) {
                  childWs.close(1000, "blocked");
                  return;
                }
                childWs.serverMessage({
                  type: "session.created",
                  session: { id: "transcription" },
                });
                childWs.serverMessage({
                  type: "input_audio_buffer.committed",
                  item_id: "i",
                });
                if (disconnectChildBeforeCompleted) {
                  childWs.close(1006, "drop");
                  return;
                }
                const completed = {
                  type: "conversation.item.input_audio_transcription.completed",
                  item_id: "i",
                  content_index: 0,
                  transcript: "好",
                  ...(includeTranscriptionUsage
                    ? {
                        usage: {
                          type: "tokens",
                          input_tokens: 12,
                          output_tokens: 3,
                          total_tokens: 15,
                          input_token_details: {
                            audio_tokens: 12,
                            text_tokens: 0,
                          },
                        },
                      }
                    : {}),
                };
                if (duplicateEvents) {
                  const origClose = childWs.close.bind(childWs);
                  childWs.close = () => {};
                  childWs.serverMessage(completed);
                  childWs.serverMessage(completed);
                  childWs.close = origClose;
                  origClose(1000, "done");
                } else {
                  childWs.serverMessage(completed);
                }
              };

              if (order === "judgment_first") {
                sendMainJudgment();
                sendChildTranscription();
              } else {
                sendChildTranscription();
                sendMainJudgment();
              }

              if (
                events.some(
                  (e) => e.kind === "tool_proposal" && e.callId === "call_c1",
                )
              ) {
                confirmTranscript =
                  await session.confirmationTranscript("call_c1");
              }

              session.terminate();
              ac.abort();
              return { connectedToProvider: true, observationsByScenario: {} };
            },
          },
        });

        const ledgerState = handle.getState();
        let verifyError: string | null = null;
        try {
          recordOpenAiTrialVerification(ledgerPath, {
            verifiedBy: "r5-test",
            note: "r5",
          });
        } catch (err) {
          verifyError = err instanceof Error ? err.message : String(err);
        }

        const serialized = JSON.stringify(report) + JSON.stringify(ledgerState);
        return {
          report,
          ledgerState,
          call: report.providers.openai_realtime.cost_ledger.calls[0],
          confirmTranscript,
          childCommitSentCount,
          verifyError,
          hasTranscriptLeak:
            serialized.includes('"transcript"') || serialized.includes("好"),
        };
      } finally {
        restore();
      }
    };

    // Order A (judgment first) & Order B (transcription first) & duplicate events.
    for (const opts of [
      { order: "judgment_first" as const },
      { order: "transcription_first" as const },
      { order: "judgment_first" as const, duplicateEvents: true },
    ]) {
      const res = await runCase(opts);
      expect(res.confirmTranscript).toBe("好");
      expect(res.childCommitSentCount).toBe(1);
      expect(res.call.tokens.total_tokens).toBe(215);
      expect(res.call.tokens.input_tokens).toBe(192);
      expect(res.call.tokens.output_tokens).toBe(23);
      expect(res.call.usage_event_count).toBe(2);
      expect(res.call.transcription_usage_count).toBe(1);
      expect(res.call.usage_status).toBe("reported");
      expect(res.call.missing_usage_responses).toBe(0);
      expect(res.call.unmetered_connections).toBe(0);
      expect(res.report.providers.openai_realtime.cost_ledger.spent_usd).toBe(
        0.007142,
      );
      expect(res.ledgerState.openai_realtime.unsettled_reserved_usd).toBe(0);
      expect(res.ledgerState.openai_realtime.trial_call.completed).toBe(true);
      expect(res.verifyError).toBeNull();
      expect(res.hasTranscriptLeak).toBe(false);
    }

    // Missing transcription usage: fails closed, charges $0.05 once, rejects verification.
    const missing = await runCase({ includeTranscriptionUsage: false });
    expect(missing.call.tokens.total_tokens).toBe(200);
    expect(missing.call.usage_status).toBe("partial_missing");
    expect(missing.call.missing_usage_responses).toBe(1);
    expect(missing.call.unmetered_connections).toBe(0);
    expect(missing.report.providers.openai_realtime.cost_ledger.spent_usd).toBe(
      0.05704,
    );
    expect(missing.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(missing.verifyError).toMatch(/partial_missing_transcription_usage/);

    // Child disconnects after commit without completed event.
    const disconnected = await runCase({
      disconnectChildBeforeCompleted: true,
    });
    expect(disconnected.call.usage_status).toBe("partial_missing");
    expect(disconnected.call.missing_usage_responses).toBe(1);
    expect(disconnected.call.unmetered_connections).toBe(0);
    expect(
      disconnected.report.providers.openai_realtime.cost_ledger.stop_reason,
    ).toBe("unreconciled_in_flight_transcription");
    expect(disconnected.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );

    // Unknown transcription model: blocked BEFORE commit frame is ever sent.
    const unknownModel = await runCase({
      transcriptionModel: "gpt-transcribe-unknown",
    });
    expect(unknownModel.childCommitSentCount).toBe(0);
    expect(unknownModel.call.unmetered_connections).toBe(0);
    expect(
      unknownModel.report.providers.openai_realtime.cost_ledger.stopped,
    ).toBe(true);
    expect(
      unknownModel.report.providers.openai_realtime.cost_ledger.stop_reason,
    ).toMatch(/pricing_unavailable_for_transcription_model/);
    expect(unknownModel.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );

    // Insufficient OpenAI budget BEFORE commit (transcription_first so main call is still healthy).
    const lowBudget = await runCase({
      order: "transcription_first",
      priorSpentUsd: 4.52,
    });
    expect(lowBudget.childCommitSentCount).toBe(0);
    expect(lowBudget.call.unmetered_connections).toBe(0);
    expect(lowBudget.report.providers.openai_realtime.cost_ledger.stopped).toBe(
      true,
    );
    expect(
      lowBudget.report.providers.openai_realtime.cost_ledger.stop_reason,
    ).toBe("budget_exhausted_before_transcription");
    expect(
      lowBudget.report.providers.openai_realtime.cost_ledger.spent_usd,
    ).toBeLessThanOrEqual(5.0);
    expect(lowBudget.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
  }, 60_000);

  it("R6-1 + R6-2: gates OpenAI transcription commits via real child-process IPC reservation and charges unpriceable transcription usage strictly once across close/endCall", async () => {
    const workerEntry = path.join(
      REPO_ROOT,
      "apps/voice-media-worker/dist/server.js",
    );
    const preloadPath = path.join(
      REPO_ROOT,
      "tools/voice-provider-comparison/provider-usage-preload.mjs",
    );
    const preloadHref = pathToFileURL(preloadPath).href;

    const childCode = `
const path = require("node:path");
const workerEntry = process.argv[1];
const workerDist = path.dirname(workerEntry);
const mode = process.env.R6_CASE;
const order = process.env.R6_ORDER || "transcription_first";

const hostedWs = require(path.join(workerDist, "providers/native-voice/hosted-native-websocket.js"));
const txMod = require(path.join(workerDist, "providers/native-voice/openai-answer-transcript.js"));

class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = FakeSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.binaryType = "arraybuffer";
    this.sent = [];
    this.closed = false;
    this.commitCount = 0;
    FakeSocket.instances.push(this);
    setTimeout(() => {
      if (this.closed) return;
      this.readyState = FakeSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    }, 10);
  }
  send(data) {
    if (this.readyState !== FakeSocket.OPEN) {
      throw new Error("socket not open");
    }
    const parsed = typeof data === "string" ? JSON.parse(data) : null;
    if (!parsed) return;
    this.sent.push(parsed);
    if (parsed.type !== "input_audio_buffer.commit") return;
    this.commitCount += 1;
    setImmediate(() => {
      if (this.closed) return;
      if (
        mode === "low_budget" ||
        mode === "ipc_disconnect" ||
        mode === "ipc_timeout" ||
        mode === "bad_conn_reply" ||
        mode === "missing_call_id_reply"
      ) {
        return;
      }
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "input_audio_buffer.committed", item_id: "i" }),
        }),
      );
      setImmediate(() => {
        if (this.closed) return;
        const completed = {
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "i",
          content_index: 0,
          transcript: "好",
        };
        if (mode === "malformed_usage") {
          completed.usage = {
            type: "tokens",
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 10,
            input_token_details: { audio_tokens: 12, text_tokens: 0 },
          };
        } else if (mode === "unknown_model") {
          completed.model = "unknown";
          completed.usage = {
            type: "tokens",
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 15,
            input_token_details: { audio_tokens: 12, text_tokens: 0 },
          };
        } else if (mode === "valid_usage") {
          completed.usage = {
            type: "tokens",
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 15,
            input_token_details: { audio_tokens: 12, text_tokens: 0 },
          };
        }
        this.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(completed) }),
        );
      });
    });
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}
FakeSocket.instances = [];

(async () => {
  const ac = new AbortController();
  const factory = hostedWs.createHostedNativeVoiceTransportFactory(
    { provider: "openai", modelId: "gpt-realtime-2.1" },
    { expiresAt: Date.now() + 60000, signal: ac.signal, allowsTarget: () => true },
    FakeSocket,
  );
  if (order === "judgment_first") {
    const mainWs = factory(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
      { Authorization: "Bearer local-fake-token" },
    );
    await new Promise((resolve) => mainWs.addEventListener("open", resolve, { once: true }));
    FakeSocket.instances[0].dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "response.done",
          response: {
            id: "resp_j1",
            usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
          },
        }),
      }),
    );
    mainWs.close(1000, "done");
  }
  const txAc = new AbortController();
  const transcript = await txMod.transcribeAnswer(
    () =>
      factory(
        "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
        { Authorization: "Bearer local-fake-token" },
      ),
    new Uint8Array(320).fill(0x7f),
    { model: "gpt-transcribe", languages: ["zh"] },
    txAc.signal,
  );
  await new Promise((r) => setTimeout(r, 80));
  const sock = FakeSocket.instances.at(-1);
  process.stdout.write(
    JSON.stringify({
      transcript: transcript ?? null,
      commitCount: sock ? sock.commitCount : 0,
    }) + "\\n",
  );
  ac.abort();
  process.exit(0);
})();
`;

    type IpcBehavior =
      | "normal"
      | "disconnect_on_reserve"
      | "drop_reserve"
      | "bad_conn_reply"
      | "missing_call_id_reply";

    const runIpcCase = async ({
      mode,
      order = "transcription_first" as "judgment_first" | "transcription_first",
      priorSpentUsd = 0,
      ipcBehavior = "normal" as IpcBehavior,
      reserveTimeoutMs = null as number | null,
      emitMainUsageFromParent = true,
    }) => {
      const dir = makeTempDir("drts-vpc-r6-ipc-");
      const ledgerPath = path.join(dir, "ledger.json");
      let child: ChildProcess | null = null;
      try {
        initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
        if (priorSpentUsd > 0) {
          const st = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
            openai_realtime: { spent_usd: number };
          };
          st.openai_realtime.spent_usd = priorSpentUsd;
          writeFileSync(ledgerPath, JSON.stringify(st, null, 2) + "\n");
        }
        const handle = createPersistentLedgerHandle(ledgerPath);
        const googleLedger = handle.createGoogleSharedLedger();
        const meter = handle.createProviderCostMeter({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          capUsd: 5,
          maxCalls: 1,
          openaiSecretVersion: "2",
          googleLedger,
        });
        const callId = "CALL_R6_1";
        const beginRes = meter.beginCall(callId, {
          onForceHangup: (reason: string) => {
            if (child?.connected) {
              try {
                child.send({
                  kind: "force_close_provider_connections",
                  reason,
                });
              } catch {
                // ignore
              }
            }
          },
        });
        expect(beginRes.ok).toBe(true);
        if (emitMainUsageFromParent) {
          meter.recordUsageEvent(callId, {
            input_tokens: 90,
            output_tokens: 10,
            total_tokens: 100,
          });
        }

        const ipcMessages: Array<Record<string, unknown>> = [];
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          VOICE_COMPARE_USAGE_OBSERVE: "1",
          VOICE_COMPARE_LOCAL_FAKE_MODE: "1",
          VOICE_COMPARE_LOCAL_PROVIDER_WS_URL: "ws://127.0.0.1:1",
          R6_CASE: mode,
          R6_ORDER: order,
          ...(reserveTimeoutMs
            ? {
                VOICE_COMPARE_TRANSCRIPTION_RESERVE_TIMEOUT_MS:
                  String(reserveTimeoutMs),
              }
            : {}),
        };

        child = spawn(
          process.execPath,
          [
            `--import=${preloadHref}`,
            "--input-type=commonjs",
            "-e",
            childCode,
            workerEntry,
          ],
          { env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
        );

        let stdout = "";
        child.stdout?.on("data", (d) => {
          stdout += String(d);
        });
        child.on("message", (msg: unknown) => {
          if (!msg || typeof msg !== "object") return;
          const rec = msg as Record<string, unknown>;
          if (
            rec.kind === "worker_runtime_identity" ||
            rec.kind === "provider_egress_block_ack"
          ) {
            return;
          }
          ipcMessages.push(rec);
          if (
            ipcBehavior === "disconnect_on_reserve" &&
            rec.kind === "provider_transcription_reserve"
          ) {
            try {
              child?.disconnect();
            } catch {
              // ignore
            }
            return;
          }
          if (
            ipcBehavior === "drop_reserve" &&
            rec.kind === "provider_transcription_reserve"
          ) {
            return;
          }
          if (
            ipcBehavior === "bad_conn_reply" &&
            rec.kind === "provider_transcription_reserve"
          ) {
            if (child?.connected) {
              child.send({
                kind: "provider_transcription_reserve_decision",
                request_id: rec.request_id,
                connection_id: "conn-mismatch",
                call_id: callId,
                ok: true,
                reason: null,
              });
            }
            return;
          }
          if (
            ipcBehavior === "missing_call_id_reply" &&
            rec.kind === "provider_transcription_reserve"
          ) {
            if (child?.connected) {
              child.send({
                kind: "provider_transcription_reserve_decision",
                request_id: rec.request_id,
                connection_id: rec.connection_id,
                call_id: null,
                ok: true,
                reason: null,
              });
            }
            return;
          }
          handleWorkerUsageIpcMessage(child, rec, {
            activeCallId: callId,
            recordObservation: (obs: Record<string, unknown>) =>
              meter.recordProviderObservation(callId, obs),
          });
        });

        const exitCode = await new Promise<number | null>((resolve) => {
          child?.once("exit", (code) => resolve(code));
        });
        expect(exitCode).toBe(0);

        const endRes = meter.endCall(callId, { connectedToProvider: true });
        const ledgerState = handle.getState();
        let verifyError: string | null = null;
        try {
          recordOpenAiTrialVerification(ledgerPath, {
            verifiedBy: "r6-e2e",
            note: mode,
          });
        } catch (err) {
          verifyError = err instanceof Error ? err.message : String(err);
        }
        const childOut = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
          transcript: string | null;
          commitCount: number;
        };
        const persistedSerialized =
          JSON.stringify(endRes.callSummary) +
          JSON.stringify(ledgerState) +
          JSON.stringify(ipcMessages);
        return {
          childOut,
          endRes,
          summary: endRes.callSummary,
          spentUsd: meter.spentUsd,
          stopped: meter.stopped,
          stopReason: meter.stopReason,
          ledgerState,
          verifyError,
          ipcMessages,
          hasTranscriptLeak:
            persistedSerialized.includes('"transcript"') ||
            persistedSerialized.includes("好"),
        };
      } finally {
        if (child && child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    };

    // 1. Sufficient budget in BOTH orders (transcription_first & judgment_first).
    const okTxFirst = await runIpcCase({
      mode: "valid_usage",
      order: "transcription_first",
    });
    expect(okTxFirst.childOut.commitCount).toBe(1);
    expect(okTxFirst.childOut.transcript).toBe("好");
    expect(okTxFirst.summary.usage_status).toBe("reported");
    expect(okTxFirst.summary.transcription_usage_count).toBe(1);
    expect(okTxFirst.summary.unmetered_connections).toBe(0);
    expect(okTxFirst.spentUsd).toBe(0.003622);
    expect(okTxFirst.ledgerState.openai_realtime.unsettled_reserved_usd).toBe(
      0,
    );
    expect(okTxFirst.ledgerState.openai_realtime.trial_call.completed).toBe(
      true,
    );
    expect(okTxFirst.verifyError).toBeNull();
    expect(okTxFirst.hasTranscriptLeak).toBe(false);

    const okJudgmentFirst = await runIpcCase({
      mode: "valid_usage",
      order: "judgment_first",
      emitMainUsageFromParent: false,
    });
    expect(okJudgmentFirst.childOut.commitCount).toBe(1);
    expect(okJudgmentFirst.childOut.transcript).toBe("好");
    expect(okJudgmentFirst.summary.usage_status).toBe("reported");
    expect(okJudgmentFirst.summary.transcription_usage_count).toBe(1);
    expect(okJudgmentFirst.summary.unmetered_connections).toBe(0);
    expect(okJudgmentFirst.spentUsd).toBe(0.003622);
    expect(okJudgmentFirst.verifyError).toBeNull();
    expect(okJudgmentFirst.hasTranscriptLeak).toBe(false);

    // 2. Insufficient budget (Codex2 minimal repro): ZERO commit frames sent!
    const lowBudget = await runIpcCase({
      mode: "low_budget",
      priorSpentUsd: 4.52,
    });
    expect(lowBudget.childOut.commitCount).toBe(0);
    expect(lowBudget.childOut.transcript).toBeNull();
    expect(lowBudget.summary.usage_status).toBe("reported");
    expect(lowBudget.summary.transcription_usage_count).toBe(0);
    expect(lowBudget.summary.unmetered_connections).toBe(0);
    expect(lowBudget.spentUsd).toBe(4.52352);
    expect(lowBudget.stopped).toBe(true);
    expect(lowBudget.stopReason).toBe("budget_exhausted_before_transcription");
    expect(lowBudget.ledgerState.global_hard_stop.stopped).toBe(true);
    expect(lowBudget.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(lowBudget.verifyError).toMatch(
      /budget_exhausted_before_transcription/,
    );

    // 3. IPC disconnect before reply: ZERO commits, fail-closed stop, no retry.
    const ipcDisc = await runIpcCase({
      mode: "ipc_disconnect",
      ipcBehavior: "disconnect_on_reserve",
    });
    expect(ipcDisc.childOut.commitCount).toBe(0);
    expect(ipcDisc.stopped).toBe(true);
    expect(ipcDisc.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );

    // 4. IPC timeout: ZERO commits, blocks with transcription_reservation_timeout.
    const ipcTimeout = await runIpcCase({
      mode: "ipc_timeout",
      ipcBehavior: "drop_reserve",
      reserveTimeoutMs: 200,
    });
    expect(ipcTimeout.childOut.commitCount).toBe(0);
    expect(ipcTimeout.stopped).toBe(true);
    expect(ipcTimeout.stopReason).toBe("transcription_reservation_timeout");
    expect(
      ipcTimeout.ipcMessages.some(
        (m) =>
          m.kind === "provider_transcription_blocked" &&
          m.reason === "transcription_reservation_timeout",
      ),
    ).toBe(true);
    expect(ipcTimeout.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );

    // 5. Mismatched connection_id and missing call_id replies: ZERO commits.
    const badConn = await runIpcCase({
      mode: "bad_conn_reply",
      ipcBehavior: "bad_conn_reply",
      reserveTimeoutMs: 200,
    });
    expect(badConn.childOut.commitCount).toBe(0);
    expect(badConn.stopped).toBe(true);

    const missingCallId = await runIpcCase({
      mode: "missing_call_id_reply",
      ipcBehavior: "missing_call_id_reply",
      reserveTimeoutMs: 200,
    });
    expect(missingCallId.childOut.commitCount).toBe(0);
    expect(missingCallId.stopped).toBe(true);

    // 6. Malformed usage (12/3/10) across close + endCall: charged $0.05 ONCE!
    const malformed = await runIpcCase({ mode: "malformed_usage" });
    expect(malformed.childOut.commitCount).toBe(1);
    expect(malformed.summary.usage_status).toBe("partial_missing");
    expect(malformed.summary.upper_bound_charged_usd).toBe(0.05);
    expect(malformed.summary.unmetered_connections).toBe(0);
    expect(malformed.spentUsd).toBe(0.05352);
    expect(malformed.stopped).toBe(true);
    expect(malformed.stopReason).toBe("invalid_usage_report");
    expect(malformed.ledgerState.global_hard_stop.stopped).toBe(true);
    expect(malformed.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(malformed.verifyError).toMatch(/invalid_usage_report/);
    expect(malformed.hasTranscriptLeak).toBe(false);

    // 7. Unknown completed.model (12/3/15) across close + endCall: charged $0.05 ONCE!
    const unknownModel = await runIpcCase({ mode: "unknown_model" });
    expect(unknownModel.childOut.commitCount).toBe(1);
    expect(unknownModel.summary.usage_status).toBe("partial_missing");
    expect(unknownModel.summary.upper_bound_charged_usd).toBe(0.05);
    expect(unknownModel.summary.unmetered_connections).toBe(0);
    expect(unknownModel.spentUsd).toBe(0.05352);
    expect(unknownModel.stopped).toBe(true);
    expect(unknownModel.stopReason).toBe(
      "pricing_unavailable_for_transcription_model:unknown",
    );
    expect(unknownModel.ledgerState.global_hard_stop.stopped).toBe(true);
    expect(unknownModel.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(unknownModel.verifyError).toMatch(
      /pricing_unavailable_for_transcription_model:unknown/,
    );
    expect(unknownModel.hasTranscriptLeak).toBe(false);

    // 8. Control: omitted usage charges $0.05 once, partial_missing, unmetered_connections 0.
    const omitted = await runIpcCase({ mode: "omitted_usage" });
    expect(omitted.childOut.commitCount).toBe(1);
    expect(omitted.summary.usage_status).toBe("partial_missing");
    expect(omitted.summary.upper_bound_charged_usd).toBe(0.05);
    expect(omitted.summary.unmetered_connections).toBe(0);
    expect(omitted.spentUsd).toBe(0.05352);
    expect(omitted.stopped).toBe(true);
    expect(omitted.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
  }, 60_000);

  it("R7-1: hard-stops and rejects trial verification via real child-process IPC when OpenAI response.done fails with credit_balance_exhausted alongside usage (0/0/0 or 5/0/5), while preserving cancelled/completed flows", async () => {
    const workerEntry = path.join(
      REPO_ROOT,
      "apps/voice-media-worker/dist/server.js",
    );
    const preloadPath = path.join(
      REPO_ROOT,
      "tools/voice-provider-comparison/provider-usage-preload.mjs",
    );
    const preloadHref = pathToFileURL(preloadPath).href;
    const VALID_SHA = "f4a3ba7fe9b911c47856e3eb9785654929089121";
    const VALID_AUDIO_SHA = "a".repeat(64);
    const VALID_DB_SHA = "b".repeat(64);

    const childCode = `
const path = require("node:path");
const workerEntry = process.argv[1];
const workerDist = path.dirname(workerEntry);
const variant = process.env.R7_VARIANT;
const checkBlock = process.env.R7_CHECK_BLOCK === "1";

const hostedWs = require(path.join(workerDist, "providers/native-voice/hosted-native-websocket.js"));

class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = FakeSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.binaryType = "arraybuffer";
    this.sent = [];
    this.closed = false;
    FakeSocket.instances.push(this);
    setTimeout(() => {
      if (this.closed) return;
      this.readyState = FakeSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    }, 10);
  }
  send(data) {
    if (this.readyState !== FakeSocket.OPEN) {
      throw new Error("socket not open");
    }
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}
FakeSocket.instances = [];

function emit(sock, payload) {
  sock.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
}

(async () => {
  const ac = new AbortController();
  const factory = hostedWs.createHostedNativeVoiceTransportFactory(
    { provider: "openai", modelId: "gpt-realtime-2.1" },
    { expiresAt: Date.now() + 60000, signal: ac.signal, allowsTarget: () => true },
    FakeSocket,
  );
  const ws = factory(
    "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    { Authorization: "Bearer local-fake-token" },
  );
  await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
  const sock = FakeSocket.instances[0];

  emit(sock, { type: "response.created", event_id: "e0", response: { id: "r1" } });
  emit(sock, {
    type: "response.done",
    event_id: "e1",
    response: {
      id: "r1",
      status: "completed",
      output: [],
      usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
    },
  });

  emit(sock, { type: "response.created", event_id: "e1b", response: { id: "r2" } });
  if (variant === "failed_usage_0" || variant === "failed_usage_5" || variant === "failed_missing_usage") {
    const usage =
      variant === "failed_usage_0"
        ? { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
        : variant === "failed_usage_5"
          ? { input_tokens: 5, output_tokens: 0, total_tokens: 5 }
          : null;
    emit(sock, {
      type: "response.done",
      event_id: "e2",
      response: {
        id: "r2",
        status: "failed",
        status_details: {
          type: "failed",
          error: {
            type: "insufficient_quota",
            code: "credit_balance_exhausted",
            message: "synthetic sk-1234567890abcdef123456 0912345678",
          },
        },
        output: [],
        usage,
      },
    });
  } else if (variant === "top_level_error") {
    emit(sock, {
      type: "error",
      event_id: "e2",
      error: {
        type: "insufficient_quota",
        code: "credit_balance_exhausted",
        message: "synthetic sk-1234567890abcdef123456 0912345678",
      },
    });
  } else if (variant === "completed_normal") {
    emit(sock, {
      type: "response.done",
      event_id: "e2",
      response: {
        id: "r2",
        status: "completed",
        output: [],
        usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
      },
    });
  } else if (variant === "cancelled_normal") {
    emit(sock, {
      type: "response.done",
      event_id: "e2",
      response: {
        id: "r2",
        status: "cancelled",
        status_details: { type: "cancelled", reason: "turn_detected" },
        output: [],
        usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
      },
    });
  }

  let sendBlockedError = null;
  let reconnectBlockedError = null;
  if (checkBlock) {
    try {
      ws.send(JSON.stringify({ type: "response.create" }));
    } catch (err) {
      sendBlockedError = err && err.message ? err.message : String(err);
    }
    try {
      factory(
        "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
        { Authorization: "Bearer local-fake-token" },
      );
    } catch (err) {
      reconnectBlockedError = err && err.message ? err.message : String(err);
    }
  }

  await new Promise((r) => setTimeout(r, 40));
  ws.close(1000, "done");
  await new Promise((r) => setTimeout(r, 30));
  process.stdout.write(JSON.stringify({ sendBlockedError, reconnectBlockedError, sentCount: sock.sent.length }) + "\\n");
  ac.abort();
  process.exit(0);
})();
`;

    type Variant =
      | "failed_usage_0"
      | "failed_usage_5"
      | "failed_missing_usage"
      | "top_level_error"
      | "completed_normal"
      | "cancelled_normal";

    const runChild = async ({
      variant,
      callId,
      recordObservation,
      recordUsage,
      onChildRef,
      checkBlock = false,
    }: {
      variant: Variant;
      callId: string;
      recordObservation: (o: Record<string, unknown>) => unknown;
      recordUsage: (u: Record<string, unknown>) => unknown;
      onChildRef?: (c: ChildProcess) => void;
      checkBlock?: boolean;
    }) => {
      const child = spawn(
        process.execPath,
        [
          `--import=${preloadHref}`,
          "--input-type=commonjs",
          "-e",
          childCode,
          workerEntry,
        ],
        {
          env: {
            PATH: process.env.PATH,
            VOICE_COMPARE_USAGE_OBSERVE: "1",
            VOICE_COMPARE_LOCAL_FAKE_MODE: "1",
            VOICE_COMPARE_LOCAL_PROVIDER_WS_URL: "ws://127.0.0.1:1",
            R7_VARIANT: variant,
            R7_CHECK_BLOCK: checkBlock ? "1" : "0",
          },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      onChildRef?.(child);
      let stdout = "";
      child.stdout?.on("data", (d) => {
        stdout += String(d);
      });
      child.on("message", (msg: unknown) => {
        if (!msg || typeof msg !== "object") return;
        const rec = msg as Record<string, unknown>;
        if (
          rec.kind === "worker_runtime_identity" ||
          rec.kind === "provider_egress_block_ack" ||
          rec.kind === "provider_connections_force_closed"
        ) {
          return;
        }
        handleWorkerUsageIpcMessage(child, rec, {
          activeCallId: callId,
          recordObservation,
          recordUsage,
        });
      });
      const exitCode = await new Promise<number | null>((resolve) =>
        child.once("exit", resolve),
      );
      const parsed = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
        sendBlockedError: string | null;
        reconnectBlockedError: string | null;
        sentCount: number;
      };
      return { exitCode, ...parsed };
    };

    const runScenario = async (
      stage: "openai-trial" | "full",
      variant: Variant,
    ) => {
      const dir = makeTempDir(`drts-vpc-r7-${stage}-${variant}-`);
      const ledgerPath = path.join(dir, "ledger.json");
      initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(ledgerPath);
      const googleLedger = handle.createGoogleSharedLedger();

      if (stage === "full") {
        const trialMeter = handle.createProviderCostMeter({
          provider: "openai_realtime",
          modelId: "gpt-realtime-2.1",
          capUsd: 5,
          maxCalls: 1,
          openaiSecretVersion: "2",
          googleLedger,
        });
        expect(trialMeter.beginCall("TRIAL_CALL").ok).toBe(true);
        trialMeter.recordUsageEvent("TRIAL_CALL", {
          input_tokens: 90,
          output_tokens: 10,
          total_tokens: 100,
        });
        expect(
          trialMeter.endCall("TRIAL_CALL", { connectedToProvider: true }).ok,
        ).toBe(true);
        recordOpenAiTrialVerification(ledgerPath, {
          verifiedBy: "r7-e2e",
          note: "seed",
        });
      }

      let openaiCalls = 0;
      let geminiCalls = 0;
      let forceHangupCount = 0;
      let activeChild: ChildProcess | null = null;
      const providers =
        stage === "openai-trial"
          ? [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }]
          : [
              { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
              {
                provider: "gemini_live",
                modelId: "gemini-live-2.5-flash-native-audio",
              },
            ];
      const maxCalls = stage === "openai-trial" ? 1 : 3;
      const report = await runSameConditionComparison({
        condition: buildSameConditionDescriptor({
          candidateSha: VALID_SHA,
          audioPackSha256: VALID_AUDIO_SHA,
          initialDbStateSha256: VALID_DB_SHA,
          maxResponsesPerCall: 5,
          mapsDestinationsEnabled: false,
        }),
        providers,
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          openaiSecretVersion: "2",
          approvedMaxCallsPerProvider: maxCalls,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          providers: providers.map((p) => p.provider),
          executionStage: stage,
          ledgerLoaded: true,
          openaiTrialVerified: stage === "full",
          persistentLedgerPath: ledgerPath,
        },
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) =>
          handle.createProviderCostMeter({
            provider,
            modelId,
            capUsd: provider === "openai_realtime" ? 5 : 2,
            maxCalls,
            maxCallDurationMs: 30_000,
            maxResponsesPerCall: 5,
            openaiSecretVersion: provider === "openai_realtime" ? "2" : null,
            googleLedger,
          }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        callDriver: {
          forceHangup: async (_callId: string, reason: string) => {
            forceHangupCount += 1;
            if (activeChild?.connected) {
              try {
                activeChild.send({
                  kind: "force_close_provider_connections",
                  reason,
                });
              } catch {
                // ignore
              }
            }
          },
          runCallGroup: async ({
            provider,
            callGroup,
            recordProviderObservation,
            recordUsage,
          }: {
            provider: string;
            callGroup: { call_id: string };
            recordProviderObservation: (o: Record<string, unknown>) => unknown;
            recordUsage: (u: Record<string, unknown>) => unknown;
          }) => {
            if (provider === "openai_realtime") {
              openaiCalls += 1;
              if (openaiCalls === 1) {
                const res = await runChild({
                  variant,
                  callId: callGroup.call_id,
                  recordObservation: recordProviderObservation,
                  recordUsage,
                  onChildRef: (c) => {
                    activeChild = c;
                  },
                });
                expect(res.exitCode).toBe(0);
                activeChild = null;
                return {
                  connectedToProvider: true,
                  observationsByScenario: {},
                };
              }
              recordUsage({
                input_tokens: 90,
                output_tokens: 10,
                total_tokens: 100,
              });
              return { connectedToProvider: true, observationsByScenario: {} };
            }
            geminiCalls += 1;
            recordProviderObservation({
              kind: "provider_usage",
              provider: "gemini_live",
              usage: {
                promptTokenCount: 261,
                responseTokenCount: 40,
                totalTokenCount: 413,
              },
            });
            return { connectedToProvider: true, observationsByScenario: {} };
          },
        },
      });

      assertSafeComparisonReport(report);
      let verifyError: string | null = null;
      if (stage === "openai-trial") {
        try {
          recordOpenAiTrialVerification(ledgerPath, {
            verifiedBy: "r7-e2e",
            note: "post-trial",
          });
        } catch (err) {
          verifyError = err instanceof Error ? err.message : String(err);
        }
      }

      const ledgerState = loadLedgerFile(ledgerPath);
      const leakedText = JSON.stringify(ledgerState) + JSON.stringify(report);
      expect(leakedText).not.toContain("synthetic");
      expect(leakedText).not.toContain("sk-123456");
      expect(leakedText).not.toContain("0912345678");
      return {
        report,
        ledgerState,
        openaiCalls,
        geminiCalls,
        forceHangupCount,
        verifyError,
      };
    };

    // openai-trial matrix
    const trialFail0 = await runScenario("openai-trial", "failed_usage_0");
    expect(trialFail0.forceHangupCount).toBe(1);
    expect(
      trialFail0.report.providers.openai_realtime.cost_ledger.calls[0]
        .usage_status,
    ).toBe("reported");
    expect(trialFail0.ledgerState.openai_realtime.spent_usd).toBe(0.00352);
    expect(trialFail0.ledgerState.openai_realtime.unsettled_reserved_usd).toBe(
      0,
    );
    expect(trialFail0.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(trialFail0.ledgerState.global_hard_stop.stopped).toBe(true);
    expect(trialFail0.ledgerState.global_hard_stop.reason).toBe(
      "provider_error:credit_balance_exhausted",
    );
    expect(trialFail0.verifyError).toBe(
      "ledger_globally_hard_stopped:provider_error:credit_balance_exhausted",
    );

    const trialFail5 = await runScenario("openai-trial", "failed_usage_5");
    expect(trialFail5.forceHangupCount).toBe(1);
    expect(
      trialFail5.report.providers.openai_realtime.cost_ledger.calls[0]
        .usage_status,
    ).toBe("reported");
    expect(trialFail5.ledgerState.openai_realtime.spent_usd).toBe(0.00368);
    expect(trialFail5.ledgerState.openai_realtime.unsettled_reserved_usd).toBe(
      0,
    );
    expect(trialFail5.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(trialFail5.ledgerState.global_hard_stop.reason).toBe(
      "provider_error:credit_balance_exhausted",
    );
    expect(trialFail5.verifyError).toBe(
      "ledger_globally_hard_stopped:provider_error:credit_balance_exhausted",
    );

    const trialMissing = await runScenario(
      "openai-trial",
      "failed_missing_usage",
    );
    expect(trialMissing.forceHangupCount).toBe(1);
    expect(
      trialMissing.report.providers.openai_realtime.cost_ledger.calls[0]
        .usage_status,
    ).toBe("partial_missing");
    expect(trialMissing.ledgerState.openai_realtime.spent_usd).toBe(0.18352);
    expect(trialMissing.ledgerState.global_hard_stop.reason).toBe(
      "provider_error:credit_balance_exhausted",
    );
    expect(trialMissing.verifyError).toBe(
      "ledger_globally_hard_stopped:provider_error:credit_balance_exhausted",
    );

    const trialTopErr = await runScenario("openai-trial", "top_level_error");
    expect(trialTopErr.forceHangupCount).toBe(1);
    expect(trialTopErr.ledgerState.global_hard_stop.reason).toBe(
      "provider_error:credit_balance_exhausted",
    );
    expect(trialTopErr.verifyError).toBe(
      "ledger_globally_hard_stopped:provider_error:credit_balance_exhausted",
    );

    for (const okVariant of ["completed_normal", "cancelled_normal"] as const) {
      const trialOk = await runScenario("openai-trial", okVariant);
      expect(trialOk.forceHangupCount).toBe(0);
      expect(trialOk.ledgerState.openai_realtime.trial_call.completed).toBe(
        true,
      );
      expect(trialOk.ledgerState.global_hard_stop.stopped).toBe(false);
      expect(trialOk.verifyError).toBeNull();
    }

    // full matrix (prior verified trial, max 3 calls/provider, OpenAI + Gemini)
    for (const [variant, expectedSpent] of [
      ["failed_usage_0", 0.00704],
      ["failed_usage_5", 0.0072],
      ["failed_missing_usage", 0.18704],
      ["top_level_error", 0.18704],
    ] as const) {
      const fullFail = await runScenario("full", variant);
      expect(fullFail.openaiCalls).toBe(1);
      expect(fullFail.geminiCalls).toBe(0);
      expect(fullFail.forceHangupCount).toBe(1);
      expect(fullFail.ledgerState.openai_realtime.spent_usd).toBe(
        expectedSpent,
      );
      expect(fullFail.ledgerState.openai_realtime.unsettled_reserved_usd).toBe(
        0,
      );
      expect(fullFail.ledgerState.google_shared.vertex_spent_usd).toBe(0);
      expect(fullFail.ledgerState.global_hard_stop.stopped).toBe(true);
      expect(fullFail.ledgerState.global_hard_stop.reason).toBe(
        "provider_error:credit_balance_exhausted",
      );
      expect(
        fullFail.report.providers.openai_realtime.status_counts.not_run,
      ).toBe(5);
      expect(fullFail.report.providers.gemini_live.status_counts.not_run).toBe(
        7,
      );
    }

    for (const okVariant of ["completed_normal", "cancelled_normal"] as const) {
      const fullOk = await runScenario("full", okVariant);
      expect(fullOk.openaiCalls).toBe(2);
      expect(fullOk.geminiCalls).toBe(3);
      expect(fullOk.forceHangupCount).toBe(0);
      expect(fullOk.ledgerState.openai_realtime.spent_usd).toBe(0.01072);
      expect(fullOk.ledgerState.google_shared.vertex_spent_usd).toBe(0.007821);
      expect(fullOk.ledgerState.global_hard_stop.stopped).toBe(false);
    }

    // Verify child-side outgoing send and reconnect are immediately blocked after failed response.done.
    for (const variant of ["failed_usage_0", "failed_usage_5"] as const) {
      const blockCheck = await runChild({
        variant,
        callId: "CALL_BLOCK_CHECK",
        checkBlock: true,
        recordObservation: () => ({}),
        recordUsage: () => ({}),
      });
      expect(blockCheck.exitCode).toBe(0);
      expect(blockCheck.sentCount).toBe(0);
      expect(blockCheck.sendBlockedError).toBe(
        "provider_error:credit_balance_exhausted",
      );
      expect(blockCheck.reconnectBlockedError).toBe(
        "provider_egress_blocked:provider_error:credit_balance_exhausted",
      );
    }
  }, 90_000);
});
