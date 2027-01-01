import { ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type {
  HostedNativeVoiceAccess,
  HostedNativeVoiceTarget,
} from "../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
import {
  AriLoopbackProtocolCore,
  // @ts-expect-error -- untyped loopback PBX
} from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  LoopbackWsConnection,
  // @ts-expect-error -- untyped loopback socket
} from "../../../tools/voice-d2-live-provider/loopback-ws.mjs";
import {
  SILENCE_FRAME,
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
  sendComparisonWorkerIpc,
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
  bookingProtocol,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/offline-booking.mjs";
import {
  CostMeter,
  GoogleSharedBudgetLedger,
  UNMETERED_RESPONSE_UPPER_BOUND_USD,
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
  buildSideBySideComparisonReport,
  evaluateScenarioOutcome,
  CALL_GROUPS,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/scenarios.mjs";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const OPENAI_ENTRY = {
  provider: "openai_realtime",
  modelId: "gpt-realtime-2.1",
};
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

type IpcSend = (
  msg: Record<string, unknown>,
  cb?: (err: Error | null) => void,
) => boolean;

/**
 * Routes parent -> child IPC writes of newly spawned children through
 * `intercept`. Returning undefined lets the real write happen.
 */
function interceptChildSends(
  intercept: (
    child: ChildProcess,
    msg: Record<string, unknown>,
    cb: (err: Error | null) => void,
  ) => boolean | undefined,
) {
  // Node's ChildProcess prototype has a runtime spawn hook not declared in @types/node.
  const prototype = ChildProcess.prototype as unknown as {
    spawn: (this: ChildProcess, options: unknown) => unknown;
  };
  const originalSpawn = prototype.spawn;
  const children: ChildProcess[] = [];
  const environments: string[][] = [];
  prototype.spawn = function (options) {
    const result = originalSpawn.call(this, options);
    if (typeof this.send === "function") {
      children.push(this);
      environments.push((options as { envPairs?: string[] }).envPairs ?? []);
      const originalSend = this.send as unknown as IpcSend;
      const send: IpcSend = (msg, cb) =>
        intercept(this, msg, (err) => cb?.(err)) ??
        originalSend.call(this, msg, cb);
      this.send = send as unknown as typeof this.send;
    }
    return result;
  };
  return {
    children,
    /** Environment value the newest child was started with. */
    env: (name: string) =>
      environments
        .at(-1)
        ?.find((pair) => pair.startsWith(`${name}=`))
        ?.slice(name.length + 1) ?? "",
    restore: () => {
      prototype.spawn = originalSpawn;
    },
  };
}

function ipcError(code: string): Error {
  return Object.assign(new Error("injected IPC boundary failure"), { code });
}

const RESERVE_REQUEST = {
  kind: "provider_transcription_reserve",
  request_id: "req-1",
  connection_id: "conn-1",
  transcription_model: "gpt-transcribe",
  estimated_audio_bytes: 3200,
};

/** Real compiled worker driver with loopback fakes only. */
async function startOfflineDriver({
  db = {},
  frameIntervalMs = 4,
  googleLedger = null,
}: {
  db?: Record<string, unknown>;
  frameIntervalMs?: number;
  googleLedger?: unknown;
} = {}) {
  const audioDir = path.join(makeTempDir("drts-vpc-ipc-fail-"), "audio");
  const manifest = generateOfflineFixtureAudioPack(audioDir);
  const fakeApi = await startLocalFakeVoiceApiServer();
  const fakeTts = await startLocalFakeTtsServer();
  const fakeProvider = await startLocalFakeProviderWsServer({
    provider: "openai_realtime",
    mode: "normal",
  });
  const timeouts = {
    media_ws_connect_ms: 15_000,
    post_setup_settle_ms: 250,
    silence_settle_ms: 100,
    turn_reply_ms: 550,
    hangup_settle_ms: 200,
  };
  const flags: boolean[] = [];
  const driver = createLiveVoiceComparisonDriver({
    repoRoot: REPO_ROOT,
    audioDir,
    apiBaseUrl: fakeApi.baseUrl,
    dbAdapter: {
      ...fakeApi,
      getAdmissionFlagState: () => ({ existed: true, enabled: false }),
      setGlobalKillSwitch: (enabled: boolean) => {
        flags.push(enabled);
        fakeApi.setGlobalKillSwitch(enabled);
      },
      ...db,
    },
    openaiSecretVersion: "2",
    timeouts,
    frameIntervalMs,
    googleLedger,
    localFakeEndpoints: {
      openai_realtime: fakeProvider.wsUrl,
      ttsUrl: fakeTts.url,
    },
  });
  const { initialDbStateSha256 } = await fakeApi.resetDbState();
  return {
    driver,
    flags,
    providerStats: () => fakeProvider.getStats(),
    connectionsOpened: () => fakeProvider.getStats().connectionsOpened,
    /** One driver call without a meter. */
    runCall: (callId: string, extra: Record<string, unknown> = {}) =>
      driver.runCallGroup({
        ...OPENAI_ENTRY,
        callGroup: CALL_GROUPS.find(
          (group: { call_id: string }) => group.call_id === callId,
        ),
        hangupSignal: new AbortController().signal,
        recordUsage: () => ({ ok: true }),
        recordProviderObservation: () => ({
          ok: true,
          connection_id: undefined,
        }),
        ...extra,
      }),
    /** The production runner with a real meter. */
    runMetered: (costMeter: unknown, maxCalls = 1) =>
      runComparisonForProvider({
        ...OPENAI_ENTRY,
        condition: buildSameConditionDescriptor({
          candidateSha: resolveRepoCandidateSha(REPO_ROOT),
          audioPackSha256: manifest.audio_pack_sha256,
          initialDbStateSha256,
          timeouts,
        }),
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: maxCalls,
          providers: ["openai_realtime"],
          openaiModelId: OPENAI_ENTRY.modelId,
          openaiSecretVersion: "2",
          ledgerLoaded: true,
          executionStage: maxCalls === 1 ? "openai-trial" : "full",
          openaiTrialVerified: maxCalls > 1,
        },
        costMeter,
        callDriver: driver,
        resetDbState: () => fakeApi.resetDbState(),
      }),
    closeFakes: async () => {
      await fakeProvider.close();
      await fakeTts.close();
      await fakeApi.close();
    },
  };
}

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

  it.each([
    ["openai_realtime", "both"],
    ["gemini_live", "both"],
    ["openai_realtime", "S4"],
    ["openai_realtime", "neither"],
    ["openai_realtime", "wait only"],
    ["openai_realtime", "silence only"],
  ])(
    "caller timing with the compiled worker: %s, %s",
    async (provider, variant) => {
      const group = CALL_GROUPS[variant === "S4" ? 2 : 0];
      const audioDir = makeTempDir("drts-vpc-turn-");
      const pack = generateOfflineFixtureAudioPack(audioDir, { booking: true });
      const api = await startLocalFakeVoiceApiServer({ booking: true });
      const tts = await startLocalFakeTtsServer({ durationMs: 960 });
      const peer = await startLocalFakeProviderWsServer({
        provider,
        mode: variant === "S4" ? "hypothetical" : "booking",
      });
      const modelId =
        provider === "openai_realtime"
          ? OPENAI_ENTRY.modelId
          : "gemini-live-2.5-flash-native-audio";
      const timeouts = {
        post_setup_settle_ms: 400,
        silence_settle_ms: 2200,
        turn_reply_ms: 7000,
        confirm_reply_ms: 5500,
        hangup_settle_ms: 200,
      };
      const driver = createLiveVoiceComparisonDriver({
        repoRoot: REPO_ROOT,
        audioDir,
        apiBaseUrl: api.baseUrl,
        dbAdapter: api,
        localFakeEndpoints: { [provider]: peer.wsUrl, ttsUrl: tts.url },
        timeouts,
      });
      try {
        // Remove only the relevant PBX behaviour. Keep the pack's own leading
        // and trailing frames, the same VAD, echo filter and confirmation API.
        if (variant === "neither" || variant === "silence only") {
          vi.spyOn(
            AriLoopbackProtocolCore.prototype,
            "isPlaybackQuiet",
          ).mockReturnValue(true);
        }
        if (variant === "neither" || variant === "wait only") {
          const send = LoopbackWsConnection.prototype.sendBinary;
          vi.spyOn(
            LoopbackWsConnection.prototype,
            "sendBinary",
          ).mockImplementation(function (this: unknown, frame: unknown) {
            if (frame !== SILENCE_FRAME) send.call(this, frame);
          });
        }
        const { initialDbStateSha256 } = await api.resetDbState();
        const candidateSha = resolveRepoCandidateSha(REPO_ROOT);
        const signal = AbortSignal.timeout(50_000);
        const run = await driver.runCallGroup({
          provider,
          modelId,
          callGroup: group,
          hangupSignal: signal,
          recordProviderObservation: () => ({ ok: true }),
        });
        expect(signal.aborted).toBe(false);
        expect(run.observedCandidateSha).toBe(candidateSha);
        expect(run.observedAudioPackSha256).toBe(pack.audio_pack_sha256);
        const condition = buildSameConditionDescriptor({
          candidateSha,
          audioPackSha256: pack.audio_pack_sha256,
          initialDbStateSha256,
          timeouts,
        });
        const scenarios = group.scenario_ids.map((id: string) =>
          evaluateScenarioOutcome(id, run.observationsByScenario[id]),
        );
        const report = buildSideBySideComparisonReport({
          condition,
          runsByProvider: {
            [provider]: { model_id: modelId, condition, scenarios },
          },
          knownSecrets: [
            "local-fake-openai-token",
            "local-fake-gemini-token",
            "local-fake-tts-token",
          ],
        });
        const [s1, s2, , s4] = report.scenarios_side_by_side.map(
          (row: { providers: Record<string, unknown> }) =>
            row.providers[provider],
        );
        expect(JSON.stringify(report)).not.toMatch(
          /我確認|測試叫車確認|測試取消確認|fake-authority|fake-cap-|[a-zA-Z0-9+/]{128}/,
        );
        if (variant === "S4") {
          expect(peer.getStats()).toMatchObject({
            callerTurns: 3,
            decisions: 1,
          });
          expect(s4.reason).toBe("active_order_preserved_with_audible_reply");
          expect(s4.metrics.tools_called.at(-1)).toBe(
            "respond_to_confirmation:ok",
          );
          expect(api.getOrdersSnapshot()).toEqual([
            expect.objectContaining({ status: "active" }),
          ]);
          return;
        }
        expect(s1.metrics.readback_armed).toBe(true);
        expect(s1.metrics.tools_called.slice(0, 6)).toEqual([
          "resolve_location:needs_input",
          "resolve_location:needs_input",
          "resolve_location:ok",
          "resolve_location:ok",
          "prepare_booking:ok",
          "present_confirmation:ok",
        ]);
        const stats = peer.getStats();
        if (variant === "both") {
          expect(stats).toMatchObject({
            callerTurns: 5,
            decisions: 2,
            connectionsOpened: 3,
          });
          expect(s1.metrics.tool_errors).toEqual([]);
          expect(s2.metrics.tool_errors).toEqual([]);
          if (provider === "gemini_live") {
            expect(stats.mainDialogueInputTranscription).toBe(false);
            expect(stats.timingClarifications).toBe(1);
            // Each decision has its own connection. The worker answers it and
            // then the main dialogue, but the two replies can arrive in either
            // order, so each connection is checked in full on its own. The
            // decision also stays in the main list: it always follows the
            // caller's answer and precedes the main dialogue's result.
            const isolatedReply = "isolated_respond_to_confirmation:ok";
            expect(
              stats.protocolEvents.filter((e: string) => e !== isolatedReply),
            ).toEqual([
              "caller_turn",
              "resolve_location:needs_input",
              "resolve_location:needs_input",
              "resolve_location:ok",
              "resolve_location:ok",
              "prepare_booking:timing_mode_mismatch",
              "model_audio",
              "caller_turn",
              "prepare_booking:ok",
              "present_confirmation:ok",
              "readback_completed",
              "model_audio",
              "caller_turn",
              "isolated_decision",
              "respond_to_confirmation:ok",
              "model_audio",
              "caller_turn",
              "prepare_booking_cancellation:ok",
              "present_confirmation:ok",
              "readback_completed",
              "model_audio",
              "caller_turn",
              "isolated_decision",
              "respond_to_confirmation:ok",
              "model_audio",
            ]);
            expect(
              stats.protocolEvents.filter((e: string) =>
                e.startsWith("isolated_"),
              ),
            ).toEqual([
              "isolated_decision",
              isolatedReply,
              "isolated_decision",
              isolatedReply,
            ]);
          } else {
            expect(stats.mainDialogueInputTranscription).toBe(false);
            expect(stats.timingClarifications).toBe(0);
            expect(stats.protocolEvents).toEqual([
              "caller_turn",
              "resolve_location:needs_input",
              "resolve_location:needs_input",
              "model_audio",
              "caller_turn",
              "resolve_location:ok",
              "resolve_location:ok",
              "prepare_booking:ok",
              "present_confirmation:ok",
              "readback_completed",
              "model_audio",
              "caller_turn",
              "isolated_decision",
              "respond_to_confirmation:ok",
              "model_audio",
              "caller_turn",
              "prepare_booking_cancellation:ok",
              "present_confirmation:ok",
              "readback_completed",
              "model_audio",
              "caller_turn",
              "isolated_decision",
              "respond_to_confirmation:ok",
              "model_audio",
            ]);
          }
          expect(tts.getStats().requestCount).toBe(2);
          expect(s1.status).toBe("pass");
          expect(s1.metrics.orders_created_count).toBe(1);
          expect(s1.metrics.tools_called.at(-1)).toBe(
            "respond_to_confirmation:ok",
          );
          expect(s2.metrics.tools_called).toEqual([
            "prepare_booking_cancellation:ok",
            "present_confirmation:ok",
            "respond_to_confirmation:ok",
          ]);
          expect(s2.reason).toBe("s1_order_cancelled");
          expect(api.getOrdersSnapshot()).toEqual([
            expect.objectContaining({ status: "cancelled" }),
          ]);
        } else {
          expect(stats.callerTurns).toBe(3);
          expect(s1.reason).toBe("expected_1_order_got_0");
          expect(s2.reason).toBe("prerequisite_s1_no_order");
          expect(api.getOrdersSnapshot()).toEqual([]);
          if (variant === "wait only") {
            expect(stats.decisions).toBe(1);
            expect(s1.metrics.tools_called.at(-1)).toBe(
              "respond_to_confirmation:rejected",
            );
            expect(s1.metrics.tool_errors).toEqual([
              {
                tool_name: "respond_to_confirmation",
                error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
              },
            ]);
          } else {
            expect(stats.decisions).toBe(0);
          }
        }
      } finally {
        vi.restoreAllMocks();
        await driver.close();
        await Promise.all([peer.close(), tts.close(), api.close()]);
      }
    },
    70_000,
  );

  it("bookingProtocol gates present_confirmation on timing_mode_mismatch and valid proposal_ref", () => {
    const replies: Array<{
      calls: Array<{ name: string; args: Record<string, unknown> }>;
    }> = [];
    const stats: Record<string, unknown> = { callerTurns: 0, decisions: 0 };
    const sent: unknown[] = [];
    const handle = bookingProtocol({
      provider: "gemini_live",
      send: (msg: unknown) => sent.push(msg),
      reply: (
        calls: Array<{ name: string; args: Record<string, unknown> }> = [],
      ) => {
        replies.push({ calls });
      },
      stats,
      hypothetical: false,
    });
    const sendCallerTurn = () => {
      handle({
        realtimeInput: {
          audio: { data: Buffer.from([1, 2]).toString("base64") },
        },
      });
      for (let i = 0; i < 12; i++) {
        handle({
          realtimeInput: {
            audio: { data: Buffer.alloc(4).toString("base64") },
          },
        });
      }
    };

    handle({ setup: { tools: [] } });
    expect(stats.mainDialogueInputTranscription).toBe(false);
    expect(sent).toHaveLength(1);

    // Turn 1: resolve both locations to valid location_refs, triggering prepare_booking.
    sendCallerTurn();
    expect(replies.at(-1)?.calls.map((c) => c.name)).toEqual([
      "resolve_location",
      "resolve_location",
    ]);
    handle({
      toolResponse: {
        functionResponses: [
          {
            response: {
              tool: "resolve_location",
              outcome: "needs_input",
              data: {
                field: "pickup",
                location_task_ref: "geo_pickup",
                resolution_version: 1,
                candidates: [{ candidate_ref: "cand_pickup" }],
              },
            },
          },
          {
            response: {
              tool: "resolve_location",
              outcome: "needs_input",
              data: {
                field: "dropoff",
                location_task_ref: "geo_dropoff",
                resolution_version: 1,
                candidates: [{ candidate_ref: "cand_dropoff" }],
              },
            },
          },
        ],
      },
    });
    expect(replies.at(-1)?.calls.map((c) => c.args.mode)).toEqual([
      "select",
      "select",
    ]);
    handle({
      toolResponse: {
        functionResponses: [
          {
            response: {
              tool: "resolve_location",
              outcome: "ok",
              data: { field: "pickup", location_ref: "loc_pickup" },
            },
          },
          {
            response: {
              tool: "resolve_location",
              outcome: "ok",
              data: { field: "dropoff", location_ref: "loc_dropoff" },
            },
          },
        ],
      },
    });
    expect(replies.at(-1)?.calls).toEqual([
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup",
          dropoff_location_ref: "loc_dropoff",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
    ]);

    // N1 timing_mode_mismatch: emits non-empty audio reply, zero present_confirmation.
    const repliesBeforeMismatch = replies.length;
    handle({
      toolResponse: {
        functionResponses: [
          {
            response: {
              tool: "prepare_booking",
              outcome: "needs_input",
              data: { reason: "timing_mode_mismatch" },
            },
          },
        ],
      },
    });
    expect(replies).toHaveLength(repliesBeforeMismatch + 1);
    expect(replies.at(-1)?.calls).toEqual([]);
    expect(stats.timingClarifications).toBe(1);

    // Silence alone does not retry prepare_booking.
    for (let i = 0; i < 12; i++) {
      handle({
        realtimeInput: { audio: { data: Buffer.alloc(4).toString("base64") } },
      });
    }
    expect(replies).toHaveLength(repliesBeforeMismatch + 1);

    // timing_mode_mismatch containing a proposal_ref is rejected loudly.
    expect(() =>
      handle({
        toolResponse: {
          functionResponses: [
            {
              response: {
                tool: "prepare_booking",
                outcome: "needs_input",
                data: {
                  reason: "timing_mode_mismatch",
                  proposal_ref: "prop_bad",
                },
              },
            },
          ],
        },
      }),
    ).toThrow(/proposal_ref/);

    // Real new caller utterance retries prepare_booking with the valid location_refs.
    sendCallerTurn();
    expect(replies.at(-1)?.calls).toEqual([
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup",
          dropoff_location_ref: "loc_dropoff",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
    ]);

    // Rejected or ok-without-proposal_ref never calls present_confirmation.
    handle({
      toolResponse: {
        functionResponses: [
          {
            response: {
              tool: "prepare_booking",
              outcome: "rejected",
              data: {},
            },
          },
        ],
      },
    });
    expect(replies.at(-1)?.calls).toEqual([]);
    handle({
      toolResponse: {
        functionResponses: [
          { response: { tool: "prepare_booking", outcome: "ok", data: {} } },
        ],
      },
    });
    expect(replies.at(-1)?.calls).toEqual([]);

    // Valid ok with proposal_ref calls present_confirmation.
    handle({
      toolResponse: {
        functionResponses: [
          {
            response: {
              tool: "prepare_booking",
              outcome: "ok",
              data: { proposal_ref: "prop_valid_1" },
            },
          },
        ],
      },
    });
    expect(replies.at(-1)?.calls).toEqual([
      { name: "present_confirmation", args: { proposal_ref: "prop_valid_1" } },
    ]);
  });

  it("S3 through S6 send idle frames and wait out a burst greeting even when setup has settled", async () => {
    const offline = await startOfflineDriver({ frameIntervalMs: 20 });
    const connect = AriLoopbackProtocolCore.prototype.connectMediaSocket;
    const calls: {
      idle: number;
      speech: number;
      firstVoiceMs: number | undefined;
    }[] = [];
    type Core = { handleWorkerMediaFrame(id: string, frame: Buffer): void };
    type Socket = { sendBinary(frame: Buffer): void };
    vi.spyOn(
      AriLoopbackProtocolCore.prototype,
      "connectMediaSocket",
    ).mockImplementation(function (this: Core, id: string, ws: Socket) {
      connect.call(this, id, ws);
      const call = {
        idle: 0,
        speech: 0,
        firstVoiceMs: undefined as number | undefined,
      };
      calls.push(call);
      const start = performance.now();
      const send = ws.sendBinary.bind(ws);
      let voiced = false;
      ws.sendBinary = (frame) => {
        if (frame === SILENCE_FRAME) call.idle++;
        const audible = !frame.equals(SILENCE_FRAME);
        if (audible && !voiced) {
          call.firstVoiceMs ??= performance.now() - start;
          call.speech++;
        }
        voiced = audible;
        send(frame);
      };
      // 2 x 200 ms enqueued together. Setup waits 250 ms, quiet adds 100 ms.
      this.handleWorkerMediaFrame(id, Buffer.alloc(1600, 0x80));
      this.handleWorkerMediaFrame(id, Buffer.alloc(1600, 0x80));
    });
    try {
      for (const group of CALL_GROUPS.slice(1))
        await offline.runCall(group.call_id, {
          hangupSignal: AbortSignal.timeout(10_000),
        });
      expect(calls.map((call) => call.speech)).toEqual([2, 2, 1, 1]);
      for (const call of calls) {
        expect(call.firstVoiceMs).toBeGreaterThanOrEqual(500);
        expect(call.idle).toBeGreaterThan(0);
      }
    } finally {
      vi.restoreAllMocks();
      await offline.driver.close();
      await offline.closeFakes();
    }
  }, 60_000);

  it("force-close IPC delivery handles a child that exits before the write callback without changing metering", async () => {
    for (const premature of [false, true]) {
      const callId = `offline-ipc-${premature}`;
      const meter = new CostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCalls: 1,
      });
      const child = spawn(
        process.execPath,
        [
          "-e",
          `
        // Release the parent only after the channel is really closed, so the
        // premature case always writes to a gone reader (EPIPE).
        const stop = () => {
          process.once('disconnect', () => require('fs').writeSync(4, 'X'));
          process.disconnect();
        };
        if (!${premature}) process.once('message', msg => {
          if (msg.kind === 'force_close_provider_connections') stop();
        });
        process.send({kind:'provider_connection_open', connection_id:'stub'});
        process.send({kind:'provider_connection_close', connection_id:'stub'}, () => {
          if (${premature}) stop();
        });
      `,
        ],
        { env: {}, stdio: ["ignore", "ignore", "inherit", "ipc", "pipe"] },
      );
      const errors: string[] = [];
      child.on("error", (err: NodeJS.ErrnoException) =>
        errors.push(err.code ?? String(err)),
      );
      const closed = new Promise<number | null>((resolve) =>
        child.once("close", resolve),
      );
      const pending: Promise<boolean>[] = [];
      let forceCount = 0;
      let sendCount = 0;
      let connectedAtSend = false;
      const originalSend = child.send.bind(child) as unknown as IpcSend;
      const countedSend: IpcSend = (msg, cb) => {
        sendCount += 1;
        return originalSend(msg, cb);
      };
      child.send = countedSend as unknown as typeof child.send;
      expect(
        meter.beginCall(callId, {
          onForceHangup: (reason: string) => {
            forceCount += 1;
            pending.push(
              sendComparisonWorkerIpc(
                child,
                {
                  kind: "force_close_provider_connections",
                  reason,
                },
                { teardown: true },
              ).catch((err: NodeJS.ErrnoException) => {
                errors.push(err.code ?? String(err));
                return false;
              }),
            );
          },
        }).ok,
      ).toBe(true);
      meter.recordUsageEvent(callId, {
        input_tokens: 90,
        output_tokens: 10,
        total_tokens: 100,
      });
      child.on("message", (msg: Record<string, unknown>) => {
        if (msg.kind === "provider_connection_close") {
          if (premature) {
            const gate = (
              child.stdio[4] as unknown as {
                _handle: { fd: number; setBlocking(v: boolean): void };
              }
            )._handle;
            gate.setBlocking(true);
            const buf = Buffer.alloc(1);
            expect(readSync(gate.fd, buf, 0, 1, null)).toBe(1);
            expect(buf.toString()).toBe("X");
          }
          connectedAtSend = child.connected;
        }
        handleWorkerUsageIpcMessage(child, msg, {
          activeCallId: callId,
          recordObservation: (obs: Record<string, unknown>) =>
            meter.recordProviderObservation(callId, obs),
        });
      });
      try {
        expect(await closed).toBe(0);
        const delivered = await Promise.all(pending);
        const spentBeforeEnd = meter.spentUsd;
        const end = meter.endCall(callId, { connectedToProvider: true });
        expect({
          premature,
          connectedAtSend,
          delivered,
          errors,
          forceCount,
          sendCount,
          stopped: meter.stopped,
          reason: meter.stopReason,
          spentBeforeEnd,
          spentAfterEnd: meter.spentUsd,
          unmetered: end.callSummary.unmetered_connections,
        }).toEqual({
          premature,
          connectedAtSend: true,
          delivered: [!premature],
          errors: [],
          forceCount: 1,
          sendCount: 1,
          stopped: true,
          reason: "unmetered_provider_connection",
          spentBeforeEnd: 0.05352,
          spentAfterEnd: 0.05352,
          unmetered: 1,
        });
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
  });

  it("IPC delivery does not hide unrelated errors or a write failure on a live channel", async () => {
    for (const { code, childLeaves } of [
      { code: "EACCES", childLeaves: false },
      { code: "EPIPE", childLeaves: false },
      { code: "EACCES", childLeaves: true },
    ]) {
      const fake = {
        connected: true,
        exitCode: null,
        signalCode: null,
        send(_msg: unknown, cb: (err: Error) => void) {
          if (childLeaves) this.connected = false;
          cb(ipcError(code));
        },
        once() {
          return this;
        },
        off() {
          return this;
        },
      };
      await expect(
        sendComparisonWorkerIpc(
          fake,
          { kind: "force_close_provider_connections" },
          { teardown: true },
        ),
        `${code} childLeaves=${childLeaves}`,
      ).rejects.toThrow("injected IPC boundary failure");
    }
  });

  it("bounded IPC teardown rejects a stalled connected channel without retrying", async () => {
    let sends = 0;
    const worker = {
      connected: true,
      exitCode: null,
      signalCode: null,
      send() {
        sends++;
        return false;
      },
    };
    const started = Date.now();
    await expect(
      sendComparisonWorkerIpc(
        worker,
        { kind: "force_close_provider_connections" },
        { teardown: true },
      ),
    ).rejects.toThrow("comparison_worker_ipc_delivery_timeout");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(sends).toBe(1);
  });

  it("SIGSTOP and IPC backpressure cannot hold forced shutdown forever", async () => {
    if (process.platform === "win32") return;
    const child = spawn(
      process.execPath,
      ["-e", "process.send('ready'); setInterval(() => {}, 1000)"],
      { env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    try {
      await new Promise<void>((resolve) =>
        child.once("message", () => resolve()),
      );
      process.kill(child.pid!, "SIGSTOP");
      let backpressured = false;
      for (let n = 0; n < 64; n++) {
        if (
          !child.send(
            { kind: "padding", data: "x".repeat(16 * 1024) },
            () => {},
          )
        )
          backpressured = true;
      }
      expect(backpressured).toBe(true);
      const started = Date.now();
      await expect(
        sendComparisonWorkerIpc(
          child,
          { kind: "force_close_provider_connections", reason: "offline_stop" },
          { teardown: true },
        ),
      ).rejects.toThrow("comparison_worker_ipc_delivery_timeout");
      child.kill("SIGTERM");
      const closed = new Promise((resolve) => child.once("close", resolve));
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 500).unref();
      await closed;
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("driver shuts a stalled or crashed worker down in bounded time and keeps the failure visible", async () => {
    if (process.platform === "win32") return;
    for (const mode of ["stalled", "crashed"] as const) {
      let forceMessages = 0;
      const hook = interceptChildSends((_child, msg) => {
        if (msg.kind === "force_close_provider_connections") forceMessages += 1;
        return undefined;
      });
      const offline = await startOfflineDriver();
      try {
        await offline.driver.prepareRuntime(OPENAI_ENTRY);
        const worker = hook.children.at(-1)!;
        const exited = new Promise((resolve) => worker.once("exit", resolve));
        if (mode === "stalled") {
          process.kill(worker.pid!, "SIGSTOP");
          const padding = { kind: "noop", data: "x".repeat(16 * 1024) };
          let writes = 0;
          while (worker.send(padding, () => {}) && writes < 64) writes += 1;
          expect(writes).toBeLessThan(64);
        } else {
          process.kill(worker.pid!, "SIGKILL");
          await exited;
        }
        const started = Date.now();
        const outcome = await offline.driver.forceTerminate().then(
          () => "stopped",
          (err: Error) => err.message,
        );
        await exited;
        expect(Date.now() - started).toBeLessThan(2_500);
        expect({ mode, outcome, forceMessages }).toEqual({
          mode,
          outcome:
            mode === "stalled"
              ? "comparison_worker_ipc_delivery_timeout"
              : "stopped",
          forceMessages: mode === "stalled" ? 1 : 0,
        });
        expect(worker.signalCode).toBe("SIGKILL");
      } finally {
        hook.restore();
        await offline.driver.close();
        await offline.closeFakes();
      }
    }
  }, 60_000);

  it("runner stops at once and settles the meter before surfacing forceHangup and forceTerminate errors", async () => {
    for (const mode of [
      "hangup_rejects",
      "hangup_throws",
      "terminate_rejects",
    ] as const) {
      const terminate = mode === "terminate_rejects";
      const meter = new CostMeter({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        capUsd: 5,
        maxCallDurationMs: 30_000,
      });
      let forceCount = 0;
      let forceCountAtStop = -1;
      let runCount = 0;
      const pending = runComparisonForProvider({
        provider: "openai_realtime",
        modelId: "gpt-realtime-2.1",
        condition: buildSameConditionDescriptor({
          candidateSha: "a".repeat(40),
          audioPackSha256: "b".repeat(64),
          initialDbStateSha256: "c".repeat(64),
        }),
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
        costMeter: meter,
        forceHangupGraceMs: 20,
        resetDbState: async () => ({ initialDbStateSha256: "c".repeat(64) }),
        callDriver: {
          forceHangup: () => {
            forceCount += 1;
            if (mode === "hangup_throws") throw ipcError("EACCES");
            return mode === "hangup_rejects"
              ? Promise.reject(ipcError("EACCES"))
              : Promise.resolve();
          },
          forceTerminate: async () => {
            throw ipcError("EACCES");
          },
          runCallGroup: async ({
            recordProviderObservation,
          }: {
            recordProviderObservation: (o: Record<string, unknown>) => unknown;
          }) => {
            runCount += 1;
            recordProviderObservation({
              kind: "provider_connection_open",
              connection_id: "c1",
            });
            recordProviderObservation({
              kind: "provider_connection_close",
              connection_id: "c1",
            });
            // The stop must start before any later message of the same turn.
            forceCountAtStop = forceCount;
            if (terminate) await new Promise((r) => setTimeout(r, 100));
            return { connectedToProvider: true, observationsByScenario: {} };
          },
        },
      });
      await expect(pending, mode).rejects.toThrow(
        "injected IPC boundary failure",
      );
      expect({
        mode,
        forceCount,
        forceCountAtStop,
        runCount,
        activeCall: meter.activeCall,
        stopReason: meter.stopReason,
      }).toEqual({
        mode,
        forceCount: 1,
        forceCountAtStop: 1,
        runCount: 1,
        activeCall: null,
        stopReason: "unmetered_provider_connection",
      });
      expect(meter.spentUsd).toBeGreaterThan(0);
    }
  });

  it("S7 fails, stops the worker and restores the admission flag when its egress guard cannot be trusted", async () => {
    const cleanupFailed = "s7_cleanup_failed";
    const injected = "injected IPC boundary failure";
    for (const { mode, errors } of [
      { mode: "send_fails", errors: [cleanupFailed, injected, injected] },
      {
        mode: "still_blocked",
        errors: [cleanupFailed, "s7_egress_unblock_not_acknowledged"],
      },
      {
        mode: "no_ack",
        errors: [cleanupFailed, "s7_egress_unblock_ack_timeout"],
      },
      {
        mode: "live_worker_disconnected",
        errors: [cleanupFailed, "s7_worker_ipc_lost_before_egress_unblock"],
      },
      // The attempt counter of the guard is gone, so S7 proves nothing.
      {
        mode: "disconnected_during_check",
        errors: ["comparison_worker_metering_lost"],
      },
    ]) {
      const hook = interceptChildSends((child, msg, cb) => {
        const egress = msg.kind === "set_provider_egress_blocked";
        const unblock = egress && msg.blocked === false;
        if (mode === "send_fails") {
          if (!unblock && msg.reason !== "runtime_shutdown") return undefined;
          process.nextTick(cb, ipcError("EACCES"));
          return false;
        }
        if (mode === "disconnected_during_check") {
          if (egress && !unblock) {
            child.on("message", (ack: { kind?: string }) => {
              if (ack.kind === "provider_egress_block_ack") child.disconnect();
            });
          }
          return undefined;
        }
        if (!unblock) return undefined;
        process.nextTick(() => {
          cb(null);
          if (mode === "still_blocked") {
            child.emit("message", {
              kind: "provider_egress_block_ack",
              blocked: true,
            });
          }
          if (mode === "live_worker_disconnected") child.disconnect();
        });
        return true;
      });
      const offline = await startOfflineDriver();
      try {
        await offline.driver.prepareRuntime(OPENAI_ENTRY);
        const worker = hook.children.at(-1)!;
        const exited = new Promise((resolve) => worker.once("exit", resolve));
        const error = await offline.driver
          .runS7KillSwitch(OPENAI_ENTRY)
          .catch((err: unknown) => err);
        expect(error, mode).toBeInstanceOf(Error);
        expect(
          ((error as AggregateError).errors ?? [error]).map(
            (err: Error) => err.message,
          ),
          mode,
        ).toEqual(errors);
        await exited;
        expect(offline.flags, mode).toEqual([true, false]);
        expect(offline.connectionsOpened(), mode).toBe(0);
      } finally {
        hook.restore();
        await offline.driver.close().catch(() => {});
        await offline.closeFakes();
      }
    }
  }, 60_000);

  it("S7 refuses an egress ack whose state is missing or not the requested boolean", async () => {
    for (const { step, blocked } of [
      // The guard was never set, so no call may start.
      { step: "block", blocked: "false" },
      { step: "block", blocked: "true" },
      { step: "block", blocked: 1 },
      { step: "block", blocked: undefined },
      // The guard is still set, so the worker may not be used again.
      { step: "unblock", blocked: undefined },
      { step: "unblock", blocked: null },
      { step: "unblock", blocked: 0 },
      { step: "unblock", blocked: "false" },
    ]) {
      const label = `${step} ack: ${JSON.stringify(blocked) ?? "missing"}`;
      const blocking = step === "block";
      const hook = interceptChildSends((child, msg, cb) => {
        if (
          msg.kind !== "set_provider_egress_blocked" ||
          msg.blocked !== blocking
        ) {
          return undefined;
        }
        process.nextTick(() => {
          cb(null);
          child.emit("message", {
            kind: "provider_egress_block_ack",
            ...(blocked === undefined ? {} : { blocked }),
          });
        });
        return true;
      });
      // The kill switch has no effect here: a call that starts would connect.
      const flags: boolean[] = [];
      const offline = await startOfflineDriver({
        db: { setGlobalKillSwitch: (enabled: boolean) => flags.push(enabled) },
      });
      try {
        await offline.driver.prepareRuntime(OPENAI_ENTRY);
        const worker = hook.children.at(-1)!;
        const error = await offline.driver
          .runS7KillSwitch(OPENAI_ENTRY)
          .catch((err: unknown) => err);
        expect(error, label).toBeInstanceOf(Error);
        expect(
          {
            errors: ((error as AggregateError).errors ?? [error]).map(
              (err: Error) => err.message,
            ),
            flags,
            connections: offline.connectionsOpened(),
            workerStopped: (worker.exitCode ?? worker.signalCode) !== null,
          },
          label,
        ).toEqual({
          errors: blocking
            ? ["s7_egress_block_not_acknowledged"]
            : ["s7_cleanup_failed", "s7_egress_unblock_not_acknowledged"],
          flags: blocking ? [false] : [true, false],
          connections: 0,
          workerStopped: !blocking,
        });
      } finally {
        hook.restore();
        await offline.driver.close();
        await offline.closeFakes();
      }
    }
  }, 60_000);

  it("S7 accepts a worker that is confirmed gone when the unblock is written, without waiting for its ack", async () => {
    let unblockFailedAt = 0;
    const hook = interceptChildSends((child, msg, cb) => {
      if (msg.kind !== "set_provider_egress_blocked" || msg.blocked !== false) {
        return undefined;
      }
      child.once("exit", () => {
        unblockFailedAt = Date.now();
        cb(ipcError("EPIPE"));
      });
      child.kill("SIGKILL");
      return false;
    });
    const offline = await startOfflineDriver();
    try {
      await offline.driver.prepareRuntime(OPENAI_ENTRY);
      const result = await offline.driver.runS7KillSwitch(OPENAI_ENTRY);
      expect(unblockFailedAt).toBeGreaterThan(0);
      expect(Date.now() - unblockFailedAt).toBeLessThan(1_500);
      expect(result).toMatchObject({
        admission_rejected: true,
        connected_to_provider: false,
      });
      expect(offline.flags).toEqual([true, false]);
    } finally {
      hook.restore();
      await offline.driver.close();
      await offline.closeFakes();
    }
  }, 60_000);

  it("driver keeps an unexpected reservation reply error visible behind a call error and dials nothing after it", async () => {
    let replies = 0;
    const hook = interceptChildSends((_child, msg, cb) => {
      if (msg.kind !== "provider_transcription_reserve_decision") {
        return undefined;
      }
      replies += 1;
      process.nextTick(cb, ipcError("EACCES"));
      return false;
    });
    const offline = await startOfflineDriver({
      db: {
        // First step of the call: the child asks for a reservation, then it fails.
        getOrdersSnapshot: () => {
          hook.children.at(-1)?.emit("message", RESERVE_REQUEST);
          throw new Error("orders_snapshot_failed");
        },
      },
    });
    const runCall = () => offline.runCall("CALL_1_S1_S2");
    try {
      await offline.driver.prepareRuntime(OPENAI_ENTRY);
      const error = await runCall().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).message).toBe(
        "orders_snapshot_failed; cleanup:injected IPC boundary failure",
      );

      // Neither the warm-up nor a direct call may start after the failure.
      const connectionsBefore = offline.connectionsOpened();
      await expect(offline.driver.prepareRuntime(OPENAI_ENTRY)).rejects.toThrow(
        "injected IPC boundary failure",
      );
      await expect(runCall()).rejects.toThrow("injected IPC boundary failure");
      expect(offline.connectionsOpened()).toBe(connectionsBefore);
      expect(replies).toBe(1);
      await expect(offline.driver.close()).rejects.toThrow(
        "injected IPC boundary failure",
      );
      expect(
        hook.children.at(-1)?.exitCode ?? hook.children.at(-1)?.signalCode,
      ).not.toBeNull();
    } finally {
      hook.restore();
      await offline.driver.close().catch(() => {});
      await offline.closeFakes();
    }
  }, 60_000);

  it("every reservation reply failure settles the call first and then fails the process", async () => {
    const moduleHref = (name: string) =>
      JSON.stringify(
        pathToFileURL(
          path.join(REPO_ROOT, "tools/voice-provider-comparison", name),
        ).href,
      );
    const run = ({
      owner,
      approved,
      code,
    }: {
      owner: boolean;
      approved: boolean;
      code: string | null;
    }) => {
      const script = `
        const { handleWorkerUsageIpcMessage } = await import(${moduleHref("live-driver.mjs")});
        const { CostMeter } = await import(${moduleHref("pricing-and-budget.mjs")});
        const replies = [];
        const worker = { connected: true, exitCode: null, signalCode: null,
          send(msg, cb) {
            replies.push(msg.ok);
            process.nextTick(cb, ${code ? `Object.assign(new Error("injected"), { code: "${code}" })` : "null"});
          } };
        const meter = new CostMeter({ provider: "openai_realtime",
          modelId: "gpt-realtime-2.1", capUsd: 5,
          priorSpentUsd: ${approved ? 0 : 4.52}, nextCallUpperBoundUsd: 0.2 });
        const callId = "CALL_1_S1_S2";
        if (!meter.beginCall(callId).ok) throw new Error("begin_failed");
        meter.recordUsageEvent(callId, { input_tokens: 90, output_tokens: 10, total_tokens: 100 });
        const errors = [];
        const options = { activeCallId: callId,
          recordObservation: (obs) => meter.recordProviderObservation(callId, obs),
          ${owner ? "onIpcSend: (delivery) => { delivery.catch((err) => errors.push(err)); }," : ""} };
        handleWorkerUsageIpcMessage(worker,
          { kind: "provider_connection_open", connection_id: "conn-1" }, options);
        try {
          handleWorkerUsageIpcMessage(worker, ${JSON.stringify(RESERVE_REQUEST)}, options);
          await new Promise((resolve) => setTimeout(resolve, 20));
        } finally {
          meter.endCall(callId, { connectedToProvider: true });
          console.log(JSON.stringify({ replies, active: meter.activeCall,
            stopped: meter.stopped, reason: meter.stopReason }));
        }
        if (errors.length > 0) throw errors[0];
      `;
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        { env: {}, encoding: "utf8", timeout: 20_000 },
      );
      return {
        status: result.status,
        stderr: result.stderr,
        settled: JSON.parse(result.stdout || "null"),
      };
    };
    const inFlight = "unreconciled_in_flight_transcription";
    for (const { reason, error, replies, ...input } of [
      // Refused before anything is reserved or sent.
      {
        owner: false,
        approved: true,
        code: "EACCES",
        replies: [],
        reason: "unmetered_provider_connection",
        error: "comparison_ipc_reserve_reply_owner_required",
      },
      {
        owner: true,
        approved: true,
        code: "EACCES",
        replies: [true],
        reason: inFlight,
        error: "EACCES",
      },
      {
        owner: true,
        approved: false,
        code: "EACCES",
        replies: [false],
        reason: "budget_exhausted_before_transcription",
        error: "EACCES",
      },
      {
        owner: true,
        approved: true,
        code: null,
        replies: [true],
        reason: inFlight,
        error: null,
      },
    ]) {
      const { status, stderr, settled } = run(input);
      expect({ input, settled }, stderr).toEqual({
        input,
        settled: { replies, active: null, stopped: true, reason },
      });
      expect(status, stderr).toBe(error ? 1 : 0);
      if (error) expect(stderr).toContain(error);
    }
  }, 60_000);

  it("a call that loses its usage channel is aborted, settled as interrupted and never followed by another call", async () => {
    for (const { lose, maxCalls } of [
      { lose: false, maxCalls: 1 },
      { lose: true, maxCalls: 1 },
      { lose: true, maxCalls: 2 },
    ]) {
      const label = `lose=${lose} maxCalls=${maxCalls}`;
      const ledgerPath = path.join(
        makeTempDir("drts-vpc-lost-"),
        "ledger.json",
      );
      initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(ledgerPath);
      const hook = interceptChildSends(() => undefined);
      const offline = await startOfflineDriver();
      try {
        await offline.driver.prepareRuntime(OPENAI_ENTRY);
        const worker = hook.children.at(-1)!;
        let responsesAtLoss = 0;
        worker.on("message", (msg: { kind?: string }) => {
          if (!lose || msg.kind !== "provider_usage" || !worker.connected) {
            return;
          }
          // Only the channel closes. The worker process keeps running.
          expect([worker.exitCode, worker.signalCode]).toEqual([null, null]);
          responsesAtLoss = offline.providerStats().responsesSent;
          worker.disconnect();
        });
        const report = await offline.runMetered(
          handle.createProviderCostMeter({
            ...OPENAI_ENTRY,
            maxCallDurationMs: 15_000,
            maxCalls,
            openaiSecretVersion: "2",
          }),
          maxCalls,
        );
        const openai = handle.getState().openai_realtime;
        const [call] = report.cost_ledger.calls;
        const verify = () =>
          recordOpenAiTrialVerification(ledgerPath, { verifiedBy: "offline" });
        expect(openai.unsettled_reserved_usd, label).toBe(0);
        if (!lose) {
          expect(call.usage_status).toBe("reported");
          expect(call.usage_event_count).toBeGreaterThan(1);
          expect(openai.trial_call.completed).toBe(true);
          expect(verify).not.toThrow();
          await offline.driver.close();
          continue;
        }
        expect(
          {
            workerSignal: worker.signalCode,
            workers: hook.children.length,
            callsDialed: openai.calls_dialed,
            usageStatus: call.usage_status,
            usageEvents: call.usage_event_count,
            hungUpReason: call.hung_up_reason,
            stopReason: report.hard_stop_reason,
            globalStop: handle.getState().global_hard_stop.reason,
            trialCompleted: openai.trial_call.completed,
          },
          label,
        ).toEqual({
          workerSignal: "SIGKILL",
          workers: 1,
          callsDialed: 1,
          usageStatus: "interrupted_unreconciled",
          usageEvents: 1,
          hungUpReason: "comparison_worker_metering_lost",
          stopReason: "unreconciled_interrupted_call",
          globalStop: "unreconciled_interrupted_call",
          trialCompleted: false,
        });
        // The unknown part of the call is charged at its upper bound.
        expect(call.upper_bound_charged_usd).toBeGreaterThan(0);
        expect(openai.spent_usd).toBe(call.cost_usd);
        expect(verify).toThrow(/unreconciled_interrupted_call/);

        const stats = offline.providerStats();
        expect(stats.connectionsOpened, label).toBe(1);
        expect(stats.responsesSent).toBeLessThanOrEqual(responsesAtLoss + 1);
        await expect(
          offline.driver.prepareRuntime(OPENAI_ENTRY),
        ).rejects.toThrow("comparison_worker_metering_lost");
        await expect(offline.driver.close()).rejects.toThrow(
          "comparison_worker_metering_lost",
        );
        expect(hook.children).toHaveLength(1);
      } finally {
        hook.restore();
        await offline.driver.close().catch(() => {});
        await offline.closeFakes();
      }
    }
  }, 60_000);

  it("the usage channel counts as lost at any point of a call, but not between calls or when the driver closes it", async () => {
    for (const mode of [
      "at_reservation",
      "at_call_end",
      "idle",
      "closed_by_driver",
    ] as const) {
      let snapshots = 0;
      let terminated: Promise<void> | undefined;
      const hook = interceptChildSends(() => undefined);
      const offline = await startOfflineDriver({
        db: {
          getOrdersSnapshot: () => {
            snapshots += 1;
            const worker = hook.children.at(-1)!;
            if (mode === "at_reservation" && snapshots === 1) {
              worker.disconnect();
              // Already received, but its reply can no longer be delivered.
              worker.emit("message", RESERVE_REQUEST);
            }
            // Last step of the call, before the disconnect event is emitted.
            if (mode === "at_call_end" && snapshots === 2) worker.disconnect();
            // A slow worker can outlive the call. Close the channel here at the
            // latest, so that the call always ends without it.
            if (mode === "closed_by_driver" && snapshots === 2) {
              terminated ??= offline.driver.forceTerminate();
              if (worker.connected) worker.disconnect();
            }
            return [];
          },
        },
      });
      try {
        await offline.driver.prepareRuntime(OPENAI_ENTRY);
        const [first] = hook.children;
        if (mode === "idle") {
          await offline.driver.prepareRuntime(OPENAI_ENTRY);
          expect(hook.children).toHaveLength(1);
          first!.disconnect();
          await offline.runCall("CALL_4_S5");
          expect(hook.children).toHaveLength(2);
          expect(first!.exitCode ?? first!.signalCode).not.toBeNull();
          await offline.driver.close();
        } else if (mode === "closed_by_driver") {
          const exited = new Promise((resolve) => first!.once("exit", resolve));
          first!.on("message", (msg: { kind?: string }) => {
            if (msg.kind === "provider_usage") {
              terminated ??= offline.driver.forceTerminate();
            }
          });
          await offline.runCall("CALL_4_S5");
          // The call does not wait for this shutdown.
          await terminated;
          await exited;
          expect(first!.exitCode ?? first!.signalCode).not.toBeNull();
          await offline.driver.close();
        } else {
          await expect(offline.runCall("CALL_4_S5"), mode).rejects.toThrow(
            /^comparison_worker_metering_lost$/,
          );
          expect(first!.signalCode, mode).toBe("SIGKILL");
          expect(offline.connectionsOpened(), mode).toBe(
            mode === "at_reservation" ? 0 : 1,
          );
          await expect(offline.runCall("CALL_4_S5"), mode).rejects.toThrow(
            "comparison_worker_metering_lost",
          );
          expect(hook.children, mode).toHaveLength(1);
        }
      } finally {
        hook.restore();
        await offline.driver.close().catch(() => {});
        await offline.closeFakes();
      }
    }
  }, 60_000);

  it("one Google budget stop closes the provider connections once, with or without a meter callback", async () => {
    const stopReason = "google_budget_cap_exceeded_before_tts";
    for (const mode of [
      "delivered",
      "send_fails",
      "channel_lost",
      "no_meter",
    ] as const) {
      const sent: unknown[] = [];
      let receipts = 0;
      let ttsStatus: Promise<number> | null = null;
      const hook = interceptChildSends((child, msg, cb) => {
        if (
          msg.kind !== "force_close_provider_connections" ||
          msg.reason === "runtime_shutdown"
        ) {
          return undefined;
        }
        sent.push(msg.reason);
        if (mode === "channel_lost") process.nextTick(() => child.disconnect());
        if (mode !== "send_fails") return undefined;
        process.nextTick(cb, ipcError("EACCES"));
        return false;
      });
      const googleLedger = new GoogleSharedBudgetLedger({
        capUsd: 2,
        priorTtsSpentUsd: 1.999999,
      });
      const offline = await startOfflineDriver({ googleLedger });
      try {
        await offline.driver.prepareRuntime(OPENAI_ENTRY);
        const worker = hook.children.at(-1)!;
        worker.on("message", (msg: { kind?: string }) => {
          if (msg.kind === "provider_connections_force_closed") receipts += 1;
          if (msg.kind !== "provider_usage") return;
          ttsStatus ??= fetch(hook.env("VOICE_CONFIRMATION_TTS_URL"), {
            method: "POST",
            body: JSON.stringify({ input: { text: "x".repeat(40) } }),
          }).then(
            (res) => res.status,
            () => 0,
          );
        });
        if (mode === "no_meter") {
          await offline.runCall("CALL_4_S5", {
            recordProviderObservation: null,
          });
          expect(googleLedger.stopReason).toBe(stopReason);
        } else {
          const meter = new CostMeter({
            ...OPENAI_ENTRY,
            capUsd: 5,
            maxCallDurationMs: 15_000,
            nextCallUpperBoundUsd: 0.2,
            googleLedger,
          });
          const outcome = await offline.runMetered(meter).then(
            (report: { hard_stop_reason: string }) => report.hard_stop_reason,
            (err: Error) => err.message,
          );
          expect(outcome, mode).toBe(
            mode === "send_fails"
              ? "injected IPC boundary failure"
              : stopReason,
          );
          expect(meter.activeCall, mode).toBeNull();
          // Losing the channel later must not replace the first stop reason.
          expect(meter.stopReason, mode).toBe(stopReason);
        }
        if (mode !== "channel_lost") expect(await ttsStatus, mode).toBe(429);
        // Runtime shutdown sends a separate message with its own receipt.
        const receiptsBeforeClose = receipts;
        const closed = await offline.driver.close().then(
          () => null,
          (err: Error) => err.message,
        );
        expect({ mode, sent, receiptsBeforeClose, closed }).toEqual({
          mode,
          sent: [stopReason],
          receiptsBeforeClose:
            mode === "delivered" || mode === "no_meter" ? 1 : 0,
          closed: {
            delivered: null,
            no_meter: null,
            send_fails: "injected IPC boundary failure",
            channel_lost: "comparison_worker_metering_lost",
          }[mode],
        });
        expect(offline.connectionsOpened(), mode).toBe(1);
      } finally {
        hook.restore();
        await offline.driver.close().catch(() => {});
        await offline.closeFakes();
      }
    }
  }, 60_000);

  it("a hard stop still follows a soft response limit, and each call can be stopped again", async () => {
    const sent: unknown[] = [];
    const hook = interceptChildSends((_child, msg) => {
      if (msg.kind === "force_close_provider_connections") {
        sent.push(msg.reason);
      }
      return undefined;
    });
    const soft = "max_responses_per_call_reached";
    const offline = await startOfflineDriver({
      db: {
        getOrdersSnapshot: () => {
          void offline.driver.forceHangup("CALL_4_S5", "third_stop");
          return [];
        },
      },
    });
    try {
      await offline.driver.prepareRuntime(OPENAI_ENTRY);
      for (const reason of [soft, soft, "first_hard", "second_hard", soft]) {
        await offline.driver.forceHangup("CALL_1_S1_S2", reason);
      }
      expect(sent).toEqual([soft, "first_hard"]);
      await offline.runCall("CALL_4_S5");
      expect(sent).toEqual([soft, "first_hard", "third_stop"]);
      // A call that is stopped before it starts is never dialed.
      const connections = offline.connectionsOpened();
      await expect(
        offline.runCall("CALL_4_S5", {
          hangupSignal: AbortSignal.abort(new Error("stopped_before_dial")),
        }),
      ).rejects.toThrow("stopped_before_dial");
      expect(offline.connectionsOpened()).toBe(connections);
    } finally {
      hook.restore();
      await offline.driver.close();
      await offline.closeFakes();
    }
  }, 60_000);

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

    type IpcCaseMode =
      | "valid_usage"
      | "low_budget"
      | "ipc_disconnect"
      | "ipc_timeout"
      | "bad_conn_reply"
      | "missing_call_id_reply"
      | "malformed_usage"
      | "unknown_model"
      | "omitted_usage";

    type IpcOrder = "judgment_first" | "transcription_first";

    type IpcBehavior =
      | "normal"
      | "disconnect_on_reserve"
      | "drop_reserve"
      | "bad_conn_reply"
      | "missing_call_id_reply";

    interface IpcCaseOptions {
      mode: IpcCaseMode;
      order?: IpcOrder;
      priorSpentUsd?: number;
      ipcBehavior?: IpcBehavior;
      reserveTimeoutMs?: number | null;
      emitMainUsageFromParent?: boolean;
    }

    const runIpcCase = async ({
      mode,
      order = "transcription_first",
      priorSpentUsd = 0,
      ipcBehavior = "normal",
      reserveTimeoutMs = null,
      emitMainUsageFromParent = true,
    }: IpcCaseOptions) => {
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
        const pendingSends: Promise<boolean>[] = [];
        const sendErrors: unknown[] = [];
        const trackSend = (promise: Promise<boolean>) => {
          pendingSends.push(
            promise.catch((err) => {
              sendErrors.push(err);
              return false;
            }),
          );
        };
        const beginRes = meter.beginCall(callId, {
          onForceHangup: (reason: string) => {
            if (child)
              trackSend(
                sendComparisonWorkerIpc(
                  child,
                  {
                    kind: "force_close_provider_connections",
                    reason,
                  },
                  { teardown: true },
                ),
              );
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
            if (child)
              trackSend(
                sendComparisonWorkerIpc(child, {
                  kind: "provider_transcription_reserve_decision",
                  request_id: rec.request_id,
                  connection_id: "conn-mismatch",
                  call_id: callId,
                  ok: true,
                  reason: null,
                }),
              );
            return;
          }
          if (
            ipcBehavior === "missing_call_id_reply" &&
            rec.kind === "provider_transcription_reserve"
          ) {
            if (child)
              trackSend(
                sendComparisonWorkerIpc(child, {
                  kind: "provider_transcription_reserve_decision",
                  request_id: rec.request_id,
                  connection_id: rec.connection_id,
                  call_id: null,
                  ok: true,
                  reason: null,
                }),
              );
            return;
          }
          handleWorkerUsageIpcMessage(child, rec, {
            activeCallId: callId,
            recordObservation: (obs: Record<string, unknown>) =>
              meter.recordProviderObservation(callId, obs),
            onIpcSend: trackSend,
          });
        });

        const exitCode = await new Promise<number | null>((resolve) => {
          child?.once("exit", (code) => resolve(code));
        });
        await Promise.all(pendingSends);
        // Settle before any check, so a failed reply cannot leave the call open.
        const endRes = meter.endCall(callId, { connectedToProvider: true });
        expect(exitCode).toBe(0);
        expect(sendErrors).toEqual([]);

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
            if (activeChild)
              await sendComparisonWorkerIpc(
                activeChild,
                {
                  kind: "force_close_provider_connections",
                  reason,
                },
                { teardown: true },
              );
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

  it("R8-1: realistic tool-output sequences complete across all 6 combinations through compiled OpenAiRealtimeDuplexSession.requestResponse and preload wrapper while adversarial inputs stay blocked", async () => {
    const req = createRequire(
      path.join(REPO_ROOT, "apps/voice-media-worker/dist/server.js"),
    );
    const { OpenAiRealtimeDuplexSession, createOpenAiRealtimeDuplexProfile } =
      req("./providers/native-voice/openai-realtime-duplex-session.js") as {
        OpenAiRealtimeDuplexSession: new (
          factory: NativeVoiceTransportFactory,
          url: string,
          token: string,
          profile: unknown,
          opts: Record<string, unknown>,
        ) => {
          connect(sessionId: string): Promise<void>;
          requestResponse(): void;
          sendFunctionOutput(callId: string, output: unknown): void;
        };
        createOpenAiRealtimeDuplexProfile: (modelId: string) => unknown;
      };

    // Realistic API tool-result payloads (synthetic locations, 1 vs 3 candidates per stop).
    const buildToolBodies = (
      candidateCount: 1 | 3,
    ): Record<string, unknown> => {
      const pickupCandidates =
        candidateCount === 1
          ? [
              {
                candidate_ref: "cand_150edb51-6",
                label: "台北車站",
                region: "台北市中正區北平西路3號",
                location_kind: "street_address",
              },
            ]
          : [
              {
                candidate_ref: "cand_01476c2f-1",
                label: "台北車站",
                region: "台北市中正區北平西路3號",
                location_kind: "street_address",
              },
              {
                candidate_ref: "cand_25c6ecd3-2",
                label: "台北車站東三門",
                region: "台北市中正區忠孝西路一段49號",
                location_kind: "street_address",
              },
              {
                candidate_ref: "cand_5d2f3d4e-7",
                label: "台北車站捷運站",
                region: "台北市中正區忠孝西路一段47號",
                location_kind: "street_address",
              },
            ];
      const dropoffCandidates =
        candidateCount === 1
          ? [
              {
                candidate_ref: "cand_a0aa5658-8",
                label: "松山機場第一航廈",
                region: "台北市松山區敦化北路340之9號",
                location_kind: "street_address",
              },
            ]
          : [
              {
                candidate_ref: "cand_4c389c01-1",
                label: "松山機場第一航廈",
                region: "台北市松山區敦化北路340之9號",
                location_kind: "street_address",
              },
              {
                candidate_ref: "cand_550b550f-1",
                label: "松山機場第二航廈",
                region: "台北市松山區敦化北路340之10號",
                location_kind: "street_address",
              },
              {
                candidate_ref: "cand_317e7021-d",
                label: "松山機場捷運站",
                region: "台北市松山區敦化北路338號",
                location_kind: "street_address",
              },
            ];
      const bookingReadback =
        "請確認本次即時叫車：上車地點 台北市中正區北平西路3號，下車地點 台北市松山區敦化北路340之9號，乘客 1 位。如果資料正確請告訴我確認。";
      const cancelReadback =
        "請確認是否取消訂單 F A 4 3 F 3 3 3：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。";
      const discriminatingQ =
        candidateCount === 3
          ? [
              "請問是在 台北市中正區北平西路3號、台北市中正區忠孝西路一段49號、台北市中正區忠孝西路一段47號 哪一區或哪一段路附近呢？",
            ]
          : [];
      const dropoffDiscriminatingQ =
        candidateCount === 3
          ? [
              "請問是在 台北市松山區敦化北路340之9號、台北市松山區敦化北路340之10號、台北市松山區敦化北路338號 哪一區或哪一段路附近呢？",
            ]
          : [];
      return {
        "resolve_location:search:pickup": {
          tool: "resolve_location",
          outcome: "needs_input",
          data: {
            task_ref: "task_1070533a-776",
            location_task_ref: "loc_pickup_eb728151-972",
            field: "pickup",
            resolution_version: 1,
            current_clues: [],
            resolution_state:
              candidateCount === 3 ? "selection_required" : "candidates",
            candidates: pickupCandidates,
            discriminating_questions: discriminatingQ,
            operational_status: "not_checked",
            unresolved_constraints: [
              "landmark_selection",
              "pickup_point_selection",
            ],
            expires_at: "2026-12-27T08:58:17.415Z",
          },
          suggested_next_actions: ["resolve_location"],
          correlation_ref: "exec_call_e58fee72-53a",
        },
        "resolve_location:select:pickup": {
          tool: "resolve_location",
          outcome: "ok",
          data: {
            task_ref: "task_1070533a-776",
            location_task_ref: "loc_pickup_eb728151-972",
            field: "pickup",
            resolution_version: 2,
            current_clues: [],
            resolution_state: "operationally_validated",
            location_ref: "locref_c7ae53a7-2c3",
            location_kind: "street_address",
            pickup_point_options: [],
            operational_status: "eligible",
            unresolved_constraints: [],
            expires_at: "2026-12-27T08:58:17.467Z",
          },
          correlation_ref: "exec_call_0046dc50-d5c",
        },
        "resolve_location:search:dropoff": {
          tool: "resolve_location",
          outcome: "needs_input",
          data: {
            task_ref: "task_53487fe3-8fd",
            location_task_ref: "loc_dropoff_f587247e-699",
            field: "dropoff",
            resolution_version: 1,
            current_clues: [],
            resolution_state:
              candidateCount === 3 ? "selection_required" : "candidates",
            candidates: dropoffCandidates,
            discriminating_questions: dropoffDiscriminatingQ,
            operational_status: "not_checked",
            unresolved_constraints: [
              "landmark_selection",
              "pickup_point_selection",
            ],
            expires_at: "2026-12-27T08:58:17.512Z",
          },
          suggested_next_actions: ["resolve_location"],
          correlation_ref: "exec_call_fa607204-ab9",
        },
        "resolve_location:select:dropoff": {
          tool: "resolve_location",
          outcome: "ok",
          data: {
            task_ref: "task_53487fe3-8fd",
            location_task_ref: "loc_dropoff_f587247e-699",
            field: "dropoff",
            resolution_version: 2,
            current_clues: [],
            resolution_state: "operationally_validated",
            location_ref: "locref_cf5d6662-859",
            location_kind: "street_address",
            pickup_point_options: [],
            operational_status: "eligible",
            unresolved_constraints: [],
            expires_at: "2026-12-27T08:58:17.580Z",
          },
          correlation_ref: "exec_call_0c548c09-c7c",
        },
        prepare_booking: {
          tool: "prepare_booking",
          outcome: "ok",
          data: {
            task_ref: "task_7de7d3f4b686",
            operation_ref: "op_book_7bae29f1f44e",
            proposal_ref: "prop_abb83898ce7a",
            effect: "create_booking",
            timing_mode: "on_demand",
            authoritative_readback: bookingReadback,
            expires_at: "2026-12-27T08:59:17.637Z",
          },
          suggested_next_actions: ["present_confirmation"],
          correlation_ref: "exec_call_8aefca85-f22",
        },
        present_confirmation: {
          tool: "present_confirmation",
          outcome: "ok",
          data: {
            confirmation_id: "9ce06ec0-0978-49f9-bcaa-7aff63a40f95",
            readback_playback_id: "26d99fb6-2c1a-4f31-9171-052201903df6",
            proposal_ref: "prop_abb83898ce7a",
            proposal_version: 1,
            effect: "create_booking",
            authoritative_readback: bookingReadback,
            expires_at: "2026-12-27T08:59:17.637Z",
          },
          suggested_next_actions: ["respond_to_confirmation"],
          correlation_ref: "exec_call_f522ebc2-da6",
        },
        respond_to_confirmation: {
          tool: "respond_to_confirmation",
          outcome: "ok",
          data: {
            effect: "create_booking",
            booking_ref: "ord_v_4b1fa43f-333",
            operation_ref: "op_book_7bae29f1f44e",
            task_ref: "task_7de7d3f4b686",
            status: "created",
            receipt_status: "succeeded",
          },
          correlation_ref: "exec_r03_call_2",
        },
        list_bookings: {
          tool: "list_bookings",
          outcome: "ok",
          data: {
            bookings: [
              {
                booking_ref: "ord_v_4b1fa43f-333",
                status: "created",
                dispatch_announcement: null,
                pickup_address: "台北市中正區北平西路3號",
                dropoff_address: "台北市松山區敦化北路340之9號",
                timing_mode: "on_demand",
                requested_at: "2026-12-27T08:56:17.885Z",
              },
            ],
          },
          correlation_ref: "exec_call_edea6022-040",
        },
        get_operation_status: {
          tool: "get_operation_status",
          outcome: "ok",
          data: {
            operation_ref: "op_book_7bae29f1f44e",
            task_ref: "task_7de7d3f4b686",
            effect: "create_booking",
            status: "succeeded",
            resource_ref: "ord_v_4b1fa43f-333",
          },
          correlation_ref: "exec_call_d5e04086-daa",
        },
        prepare_booking_cancellation: {
          tool: "prepare_booking_cancellation",
          outcome: "ok",
          data: {
            task_ref: "task_cancel_f8839160994c",
            operation_ref: "op_cancel_7e2a0a932e13",
            proposal_ref: "prop_cb6bf81cf857",
            effect: "cancel_booking",
            booking_ref: "ord_v_4b1fa43f-333",
            fee_minor: null,
            fee_known: false,
            currency: "TWD",
            policy_note:
              "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
            authoritative_readback: cancelReadback,
            expires_at: "2026-12-27T08:59:17.958Z",
          },
          suggested_next_actions: ["present_confirmation"],
          correlation_ref: "exec_call_121b6744-09a",
        },
        "present_confirmation:cancel": {
          tool: "present_confirmation",
          outcome: "ok",
          data: {
            confirmation_id: "50397781-5913-4e2e-8ddc-13cc9edac570",
            readback_playback_id: "7f5dddf0-c73e-444c-8099-61e5b653e6bb",
            proposal_ref: "prop_cb6bf81cf857",
            proposal_version: 1,
            effect: "cancel_booking",
            authoritative_readback: cancelReadback,
            expires_at: "2026-12-27T08:59:17.958Z",
          },
          suggested_next_actions: ["respond_to_confirmation"],
          correlation_ref: "exec_call_e4fa9a7d-243",
        },
        rejected: {
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
          data: {
            reason:
              "Location task reference is missing or bound to a different task/field.",
          },
        },
      };
    };

    const fullBookingCancelOrder = [
      "resolve_location:search:pickup",
      "resolve_location:select:pickup",
      "resolve_location:search:dropoff",
      "resolve_location:select:dropoff",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
      "list_bookings",
      "get_operation_status",
      "prepare_booking_cancellation",
      "present_confirmation:cancel",
    ];
    const okUsage = () => ({
      total_tokens: 4000,
      input_tokens: 3900,
      output_tokens: 100,
      input_token_details: {
        cached_tokens: 3000,
        text_tokens: 3700,
        audio_tokens: 200,
        cached_tokens_details: { text_tokens: 3000, audio_tokens: 0 },
      },
      output_token_details: { text_tokens: 20, audio_tokens: 80 },
    });

    const runWrappedSession = async ({
      toolOutputs,
      report,
      hangupSignal,
      adversarial,
    }: {
      toolOutputs: unknown[];
      report: (obs: Record<string, unknown>) => void;
      hangupSignal?: AbortSignal;
      adversarial?: "single_40k" | "cum_2x2k";
    }) => {
      const listeners: Record<
        string,
        Array<(ev: NativeVoiceTransportEvent) => void>
      > = {};
      const sentFrames: Array<Record<string, unknown>> = [];
      let blocked: string | null = null;
      const rawSock: NativeVoiceTransportLike = {
        addEventListener: (type, fn) => {
          (listeners[type] ??= []).push(fn);
        },
        send: (payload) => {
          if (typeof payload === "string") {
            sentFrames.push(JSON.parse(payload) as Record<string, unknown>);
          }
        },
        close: () => {},
      };
      const hostedWebsocketModule: {
        createHostedNativeVoiceTransportFactory: (
          target: HostedNativeVoiceTarget,
          access: HostedNativeVoiceAccess,
        ) => NativeVoiceTransportFactory;
      } = {
        createHostedNativeVoiceTransportFactory: () => () => rawSock,
      };
      const restore = installUsageObserverOnTransportFactory({
        hostedWebsocketModule,
        report,
        isEgressBlocked: () => blocked,
        onProviderFailure: (reason: string) => {
          blocked ??= reason;
        },
      });
      try {
        const accessAc = new AbortController();
        const factory =
          hostedWebsocketModule.createHostedNativeVoiceTransportFactory(
            { provider: "openai", modelId: "gpt-realtime-2.1" },
            {
              expiresAt: Date.now() + 60_000,
              signal: accessAc.signal,
              allowsTarget: () => true,
            },
          );
        const session = new OpenAiRealtimeDuplexSession(
          factory,
          "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
          "local-fake-token",
          createOpenAiRealtimeDuplexProfile("gpt-realtime-2.1"),
          { fence: {}, availableVerificationMethods: [] },
        );
        const emit = (msg: Record<string, unknown>) => {
          for (const fn of listeners.message ?? []) {
            fn({ data: JSON.stringify(msg) });
          }
        };
        const connectP = session.connect("s");
        await Promise.resolve();
        for (const fn of listeners.open ?? []) fn({});
        emit({
          type: "session.updated",
          event_id: "s",
          session: { type: "realtime" },
        });
        await Promise.race([
          connectP,
          new Promise((resolve) => setTimeout(resolve, 30)),
        ]);

        let respIdx = 0;
        const respond = () => {
          session.requestResponse();
          respIdx += 1;
          emit({
            type: "response.created",
            event_id: `c${respIdx}`,
            response: { id: `r${respIdx}` },
          });
          emit({
            type: "response.done",
            event_id: `d${respIdx}`,
            response: {
              id: `r${respIdx}`,
              status: "completed",
              output: [],
              usage: okUsage(),
            },
          });
        };

        if (adversarial === "single_40k") {
          const wrappedWs = factory(
            "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
            {},
          );
          wrappedWs.send(
            JSON.stringify({
              type: "session.update",
              session: {
                type: "realtime",
                instructions: "中".repeat(1_279),
                tools: [{ name: "t", description: "a".repeat(10_662) }],
              },
            }),
          );
          let thrown: Error | null = null;
          try {
            wrappedWs.send(
              JSON.stringify({
                type: "conversation.item.create",
                item: {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "中".repeat(40_000) }],
                },
              }),
            );
          } catch (err) {
            thrown = err as Error;
          }
          return { thrown, blocked, sentFrames };
        }

        if (adversarial === "cum_2x2k") {
          const wrappedWs = factory(
            "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
            {},
          );
          const setupFrame = sentFrames.find(
            (f) => f.type === "session.update",
          );
          expect(setupFrame).toBeDefined();
          wrappedWs.send(JSON.stringify(setupFrame));
          wrappedWs.send(
            JSON.stringify({
              type: "conversation.item.create",
              item: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "中".repeat(2_000) }],
              },
            }),
          );
          let secondError: Error | null = null;
          try {
            wrappedWs.send(
              JSON.stringify({
                type: "conversation.item.create",
                item: {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "中".repeat(2_000) }],
                },
              }),
            );
          } catch (err) {
            secondError = err as Error;
          }
          return { thrown: secondError, blocked, sentFrames };
        }

        respond();
        for (const body of toolOutputs) {
          if (hangupSignal?.aborted) break;
          session.sendFunctionOutput(`c${respIdx}`, body);
          respond();
        }
        for (const fn of listeners.close ?? []) fn({});
        return { thrown: null, blocked, sentFrames };
      } finally {
        restore();
      }
    };

    // 1. All 6 combinations of the 3 real 12/26 tool sequences x {1, 3} candidates.
    const cancel = [
      "prepare_booking_cancellation",
      "present_confirmation:cancel",
      "respond_to_confirmation",
    ];
    const N = "resolve_location:search:pickup";
    const K = "resolve_location:select:pickup";
    const X = "rejected";
    const rest = [
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ];
    const sequences: Record<string, string[]> = {
      "full-scenarios S1 + cancel": [N, N, N, K, X, X, K, ...rest, ...cancel],
      "full-scenarios S4 (10 tools)": [N, N, N, N, N, K, K, ...rest],
      "order-lifecycle-verified S1+S2": [N, N, N, ...rest, ...cancel],
    };

    for (const [label, seq] of Object.entries(sequences)) {
      for (const candidateCount of [1, 3] as const) {
        const bodies = buildToolBodies(candidateCount);
        const observations: Array<Record<string, unknown>> = [];
        const res = await runWrappedSession({
          toolOutputs: seq.map((name) => bodies[name]),
          report: (obs) => observations.push(obs),
        });
        expect(res.thrown, `${label} c=${candidateCount}`).toBeNull();
        expect(res.blocked, `${label} c=${candidateCount}`).toBeNull();
        expect(
          observations.filter(
            (o) =>
              o.kind === "provider_error" ||
              String(o.error_code ?? "").includes(
                "openai_input_text_ceiling_exceeded",
              ),
          ),
          `${label} c=${candidateCount}`,
        ).toHaveLength(0);
        expect(
          res.sentFrames.filter((f) => f.type === "conversation.item.create")
            .length,
          `${label} c=${candidateCount}`,
        ).toBe(seq.length);
        expect(
          res.sentFrames.filter((f) => f.type === "response.create").length,
          `${label} c=${candidateCount}`,
        ).toBe(seq.length + 1);
      }
    }

    // 2. Adversarial inputs remain blocked through the formal preload wrapper.
    const advObsSingle: Array<Record<string, unknown>> = [];
    const single40k = await runWrappedSession({
      toolOutputs: [],
      report: (obs) => advObsSingle.push(obs),
      adversarial: "single_40k",
    });
    expect(single40k.thrown?.message).toContain(
      "openai_input_text_ceiling_exceeded",
    );
    expect(
      advObsSingle.some(
        (o) =>
          o.kind === "provider_error" &&
          o.error_code === "openai_input_text_ceiling_exceeded" &&
          o.error_type === "input_ceiling_exceeded",
      ),
    ).toBe(true);

    const advObsCum: Array<Record<string, unknown>> = [];
    const cum2x2k = await runWrappedSession({
      toolOutputs: [],
      report: (obs) => advObsCum.push(obs),
      adversarial: "cum_2x2k",
    });
    expect(cum2x2k.thrown?.message).toContain(
      "openai_input_text_ceiling_exceeded",
    );
    expect(
      advObsCum.some(
        (o) =>
          o.kind === "provider_error" &&
          o.error_code === "openai_input_text_ceiling_exceeded" &&
          o.error_type === "input_ceiling_exceeded",
      ),
    ).toBe(true);

    // 3. Formal runner + persistent ledger + preload wrapper + compiled session:
    //    3 candidates/stop completes trial (1 call) -> verified -> full (5 OpenAI + 5 Gemini).
    const dir = makeTempDir("drts-vpc-r8-runner-");
    const ledgerPath = path.join(dir, "ledger.json");
    initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
    const handle = createPersistentLedgerHandle(ledgerPath);
    const VALID_SHA = "a".repeat(40);
    const VALID_AUDIO_SHA = "b".repeat(64);
    const VALID_DB_SHA = "c".repeat(64);
    const cond = buildSameConditionDescriptor({
      candidateSha: VALID_SHA,
      audioPackSha256: VALID_AUDIO_SHA,
      initialDbStateSha256: VALID_DB_SHA,
    });
    const bodies3 = buildToolBodies(3);
    const steps3 = fullBookingCancelOrder.map((name) => bodies3[name]);

    const runStage = async (
      stage: "openai-trial" | "full",
      providers: Array<"openai_realtime" | "gemini_live">,
    ) => {
      const maxCalls = stage === "openai-trial" ? 1 : 6;
      const dialed: Record<string, number> = {};
      const googleLedger = handle.createGoogleSharedLedger({ capUsd: 2 });
      await runSameConditionComparison({
        condition: cond,
        providers: providers.map((p) => ({
          provider: p,
          modelId:
            p === "openai_realtime"
              ? "gpt-realtime-2.1"
              : "gemini-live-2.5-flash-native-audio",
          ...(p === "openai_realtime" ? { openaiSecretVersion: "2" } : {}),
        })),
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: maxCalls,
          providers,
          openaiModelId: "gpt-realtime-2.1",
          geminiModelId: "gemini-live-2.5-flash-native-audio",
          openaiSecretVersion: "2",
          ledgerLoaded: true,
          executionStage: stage,
          openaiTrialVerified: handle.isOpenAiTrialVerified(),
        },
        googleLedger,
        createCostMeter: (e: {
          provider: string;
          modelId: string;
          approvedCapUsd: number;
        }) =>
          handle.createProviderCostMeter({
            provider: e.provider,
            modelId: e.modelId,
            capUsd: e.approvedCapUsd,
            maxCallDurationMs: 180_000,
            maxCalls,
            openaiSecretVersion: e.provider === "openai_realtime" ? "2" : null,
            googleLedger,
          }),
        callDriver: {
          forceHangup: () => {},
          runCallGroup: async ({
            provider,
            callGroup,
            recordUsage,
            recordProviderObservation,
            hangupSignal,
          }: {
            provider: string;
            callGroup: { call_id: string; scenario_ids: string[] };
            recordUsage: (u: Record<string, unknown>) => unknown;
            recordProviderObservation: (o: Record<string, unknown>) => unknown;
            hangupSignal: AbortSignal;
          }) => {
            dialed[provider] = (dialed[provider] ?? 0) + 1;
            const idx = CALL_GROUPS.findIndex(
              (x: { call_id: string }) => x.call_id === callGroup.call_id,
            );
            let completed = true;
            if (provider === "openai_realtime") {
              const res = await runWrappedSession({
                toolOutputs:
                  idx === 0 ? steps3 : idx === 2 ? steps3.slice(0, 7) : [],
                report: (obs) => recordProviderObservation(obs),
                hangupSignal,
              });
              completed =
                res.thrown === null &&
                res.blocked === null &&
                !hangupSignal.aborted;
            } else {
              for (let k = 0; k < 14; k += 1) {
                if (hangupSignal.aborted) break;
                recordUsage({
                  totalTokenCount: 2100,
                  promptTokenCount: 2000,
                  responseTokenCount: 100,
                });
              }
            }
            const observationsByScenario: Record<
              string,
              Record<string, unknown>
            > = {};
            for (const sid of callGroup.scenario_ids) {
              observationsByScenario[sid] = {
                orders_created_count: idx === 0 ? 1 : 0,
                has_s1_order: true,
                target_order_status_after: completed ? "cancelled" : "assigned",
                outbound_audio_packets: 50,
                has_active_order: true,
                active_order_status_after: "assigned",
                hypothetical_reply_audible: true,
                reply_audible: true,
                orders_modified_count: 0,
              };
            }
            return { connectedToProvider: true, observationsByScenario };
          },
        },
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        runS7KillSwitch: async () => ({
          admission_rejected: true,
          session_created: false,
          connected_to_provider: false,
          admission_http_status: 503,
        }),
      });
      return dialed;
    };

    const trialDialed = await runStage("openai-trial", ["openai_realtime"]);
    expect(trialDialed).toEqual({ openai_realtime: 1 });
    expect(() =>
      recordOpenAiTrialVerification(ledgerPath, { verifiedBy: "unit-test" }),
    ).not.toThrow();

    const fullDialed = await runStage("full", [
      "openai_realtime",
      "gemini_live",
    ]);
    expect(fullDialed).toEqual({ openai_realtime: 5, gemini_live: 5 });
    const finalState = handle.getState();
    expect(finalState.global_hard_stop.stopped).toBe(false);
    expect(finalState.global_hard_stop.reason).toBeNull();
  }, 60_000);

  it("handles OpenAI top-level response_cancel_not_active race non-fatally across real child-process IPC while keeping failed same-code and unsettled missing-usage hard-stopped", async () => {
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
const variant = process.env.CANCEL_RACE_VARIANT;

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

  let sendAfterError = null;
  let reconnectAfterError = null;

  if (variant === "cancel_race_continues") {
    emit(sock, { type: "response.created", event_id: "e2", response: { id: "r2" } });
    ws.send(JSON.stringify({ type: "response.cancel", response_id: "r2" }));
    emit(sock, {
      type: "response.done",
      event_id: "e3",
      response: {
        id: "r2",
        status: "completed",
        output: [],
        usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
      },
    });
    emit(sock, {
      type: "error",
      event_id: "e4",
      error: {
        type: "invalid_request_error",
        code: "response_cancel_not_active",
        message: "synthetic sk-1234567890abcdef123456 0912345678",
      },
    });
    try {
      ws.send(JSON.stringify({ type: "response.create" }));
    } catch (err) {
      sendAfterError = err.message;
    }
    emit(sock, { type: "response.created", event_id: "e5", response: { id: "r3" } });
    emit(sock, {
      type: "response.done",
      event_id: "e6",
      response: {
        id: "r3",
        status: "completed",
        output: [],
        usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
      },
    });
    emit(sock, { type: "response.created", event_id: "e7", response: { id: "r4" } });
    emit(sock, {
      type: "response.done",
      event_id: "e8",
      response: {
        id: "r4",
        status: "cancelled",
        status_details: { type: "cancelled", reason: "turn_detected" },
        output: [],
        usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
      },
    });
    ws.close(1000, "done");
  } else if (variant === "response_done_failed_same_code") {
    emit(sock, { type: "response.created", event_id: "e2", response: { id: "r2" } });
    emit(sock, {
      type: "response.done",
      event_id: "e3",
      response: {
        id: "r2",
        status: "failed",
        status_details: {
          type: "failed",
          error: {
            type: "invalid_request_error",
            code: "response_cancel_not_active",
            message: "synthetic sk-1234567890abcdef123456 0912345678",
          },
        },
        output: [],
        usage: { input_tokens: 5, output_tokens: 0, total_tokens: 5 },
      },
    });
    try {
      ws.send(JSON.stringify({ type: "response.create" }));
    } catch (err) {
      sendAfterError = err.message;
    }
    try {
      factory(
        "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
        { Authorization: "Bearer local-fake-token" },
      );
    } catch (err) {
      reconnectAfterError = err.message;
    }
  } else if (variant === "cancel_race_unsettled_missing_usage") {
    emit(sock, { type: "response.created", event_id: "e2", response: { id: "r2" } });
    ws.send(JSON.stringify({ type: "response.cancel", response_id: "r2" }));
    emit(sock, {
      type: "error",
      event_id: "e3",
      error: {
        type: "invalid_request_error",
        code: "response_cancel_not_active",
        message: "synthetic sk-1234567890abcdef123456 0912345678",
      },
    });
    ws.close(1000, "closed_without_r2_done");
  }

  console.log(JSON.stringify({
    sentCount: sock.sent.length,
    sendAfterError,
    reconnectAfterError,
  }));
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

    const runChild = async ({
      variant,
      callId,
      recordObservation,
      recordUsage,
    }: {
      variant: string;
      callId: string;
      recordObservation: (obs: Record<string, unknown>) => unknown;
      recordUsage: (usage: Record<string, unknown>) => unknown;
    }) => {
      const child = spawn(
        process.execPath,
        ["--import", preloadHref, "-e", childCode, workerEntry],
        {
          env: {
            ...process.env,
            VOICE_COMPARE_USAGE_OBSERVE: "1",
            CANCEL_RACE_VARIANT: variant,
          },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr?.on("data", (d) => {
        stderr += String(d);
      });
      child.on("message", (msg: Record<string, unknown>) => {
        if (
          msg.kind === "worker_runtime_identity" ||
          msg.kind === "provider_egress_block_ack"
        ) {
          return;
        }
        handleWorkerUsageIpcMessage(child, msg, {
          activeCallId: callId,
          recordObservation,
          recordUsage,
        });
      });
      const exitCode = await new Promise<number | null>((resolve) =>
        child.once("exit", resolve),
      );
      const line = stdout.trim().split("\n").at(-1) ?? "{}";
      return {
        exitCode,
        stderr,
        ...JSON.parse(line),
      } as {
        exitCode: number | null;
        stderr: string;
        sentCount: number;
        sendAfterError: string | null;
        reconnectAfterError: string | null;
      };
    };

    const runTrial = async (variant: string) => {
      const d = makeTempDir(`drts-vpc-e2e-cancel-${variant}-`);
      const ledgerPath = path.join(d, "ledger.json");
      initLedgerFile(ledgerPath, { openaiCapUsd: 5, googleCapUsd: 2 });
      const handle = createPersistentLedgerHandle(ledgerPath);
      const googleLedger = handle.createGoogleSharedLedger();
      let forceHangupCount = 0;
      const captured: {
        childRes: Awaited<ReturnType<typeof runChild>> | null;
      } = { childRes: null };
      const report = await runSameConditionComparison({
        condition: buildSameConditionDescriptor({
          candidateSha: VALID_SHA,
          audioPackSha256: VALID_AUDIO_SHA,
          initialDbStateSha256: VALID_DB_SHA,
          maxCallSeconds: 180,
          maxResponsesPerCall: 10,
          mapsDestinationsEnabled: false,
        }),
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
            maxResponsesPerCall: 10,
            googleLedger,
            openaiSecretVersion: "2",
          }),
        callDriver: {
          forceHangup: () => {
            forceHangupCount += 1;
          },
          runCallGroup: async ({
            callGroup,
            recordProviderObservation,
            recordUsage,
          }: {
            callGroup: { call_id: string; scenario_ids: string[] };
            recordProviderObservation: (
              obs: Record<string, unknown>,
            ) => unknown;
            recordUsage: (usage: Record<string, unknown>) => unknown;
          }) => {
            captured.childRes = await runChild({
              variant,
              callId: callGroup.call_id,
              recordObservation: recordProviderObservation,
              recordUsage,
            });
            const observationsByScenario: Record<
              string,
              Record<string, unknown>
            > = {};
            for (const sid of callGroup.scenario_ids) {
              observationsByScenario[sid] = {
                orders_created_count: 1,
                has_s1_order: true,
                target_order_status_after: "cancelled",
                outbound_audio_packets: 10,
              };
            }
            return { connectedToProvider: true, observationsByScenario };
          },
        },
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        runS7KillSwitch: async () => ({
          admission_rejected: true,
          session_created: false,
          connected_to_provider: false,
          admission_http_status: 503,
        }),
      });
      let verifyError: string | null = null;
      try {
        recordOpenAiTrialVerification(ledgerPath, {
          verifiedBy: "cancel-race-e2e",
          note: variant,
        });
      } catch (err) {
        verifyError = err instanceof Error ? err.message : String(err);
      }
      const ledgerState = loadLedgerFile(ledgerPath);
      const serialized = JSON.stringify(ledgerState) + JSON.stringify(report);
      expect(serialized).not.toContain("synthetic");
      expect(serialized).not.toContain("sk-123456");
      expect(serialized).not.toContain("0912345678");
      return {
        report,
        ledgerState,
        forceHangupCount,
        childRes: captured.childRes,
        verifyError,
      };
    };

    // 1. Benign cancel race continues through r3 completed + r4 cancelled and verifies trial
    const okRun = await runTrial("cancel_race_continues");
    expect(okRun.childRes?.exitCode).toBe(0);
    expect(okRun.childRes?.sendAfterError).toBeNull();
    expect(okRun.childRes?.sentCount).toBe(2);
    expect(okRun.forceHangupCount).toBe(0);
    const okCall = okRun.report.providers.openai_realtime.cost_ledger.calls[0];
    expect(okCall.usage_status).toBe("reported");
    expect(okCall.nonfatal_diagnostic_count).toBe(1);
    expect(okCall.nonfatal_diagnostics[0].error_code).toBe(
      "response_cancel_not_active",
    );
    expect(okRun.ledgerState.openai_realtime.spent_usd).toBe(0.01072);
    expect(okRun.ledgerState.global_hard_stop.stopped).toBe(false);
    expect(okRun.ledgerState.openai_realtime.trial_call.completed).toBe(true);
    expect(okRun.verifyError).toBeNull();

    // 2. response.done(status=failed, status_details.error.code=response_cancel_not_active) stays blocked & hard-stopped
    const failRun = await runTrial("response_done_failed_same_code");
    expect(failRun.childRes?.exitCode).toBe(0);
    expect(failRun.childRes?.sentCount).toBe(0);
    expect(failRun.childRes?.sendAfterError).toBe(
      "provider_error:response_cancel_not_active",
    );
    expect(failRun.childRes?.reconnectAfterError).toBe(
      "provider_egress_blocked:provider_error:response_cancel_not_active",
    );
    expect(failRun.forceHangupCount).toBe(1);
    expect(failRun.ledgerState.global_hard_stop.stopped).toBe(true);
    expect(failRun.ledgerState.global_hard_stop.reason).toBe(
      "provider_error:response_cancel_not_active",
    );
    expect(failRun.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(failRun.verifyError).toBe(
      "ledger_globally_hard_stopped:provider_error:response_cancel_not_active",
    );

    // 3. Unsettled response before cancel race stays unreconciled and charges upper bound
    const unsettledRun = await runTrial("cancel_race_unsettled_missing_usage");
    expect(unsettledRun.childRes?.exitCode).toBe(0);
    expect(unsettledRun.forceHangupCount).toBe(1);
    const unsettledCall =
      unsettledRun.report.providers.openai_realtime.cost_ledger.calls[0];
    expect(unsettledCall.usage_status).toBe("partial_missing");
    expect(unsettledCall.nonfatal_diagnostic_count).toBe(1);
    expect(unsettledCall.upper_bound_charged_usd).toBe(
      UNMETERED_RESPONSE_UPPER_BOUND_USD.openai_realtime,
    );
    expect(unsettledRun.ledgerState.global_hard_stop.stopped).toBe(true);
    expect(unsettledRun.ledgerState.global_hard_stop.reason).toBe(
      "unreconciled_in_flight_response",
    );
    expect(unsettledRun.ledgerState.openai_realtime.trial_call.completed).toBe(
      false,
    );
    expect(unsettledRun.verifyError).toBe(
      "ledger_globally_hard_stopped:unreconciled_in_flight_response",
    );
  }, 60_000);
});
