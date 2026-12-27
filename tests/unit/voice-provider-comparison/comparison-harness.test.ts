import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateOfflineFixtureAudioPack,
  loadAndVerifyAudioPack,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/audio-pack.mjs";
import {
  buildCleanWorkerForCandidate,
  computeOrdersSnapshotSha256,
  createPostgresDbAdapter,
  MAPS_TOOL_NAMES,
  startGoogleTtsAccountingProxy,
  startVoiceApiAccountingProxy,
  verifyCompiledWorkerProvenance,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/live-driver.mjs";
import {
  CostMeter,
  GoogleSharedBudgetLedger,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  assertSafeComparisonReport,
  sanitizeApiEvent,
  scanReportForLeaks,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/privacy-sanitizer.mjs";
import {
  extractGeminiUsageObservation,
  extractOpenAiUsageObservation,
  installUsageObserverOnTransportFactory,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/provider-usage-preload.mjs";
import {
  runSameConditionComparison,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/runner.mjs";
import {
  buildSameConditionDescriptor,
  buildSideBySideComparisonReport,
  evaluateScenarioOutcome,
  verifySameConditionParity,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/scenarios.mjs";

const VALID_SHA = "deadbeef00000000000000000000000000000000";
const OTHER_SHA = "cafebabe00000000000000000000000000000000";
const VALID_AUDIO_SHA =
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const VALID_DB_SHA =
  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeValidAuth(overrides: Record<string, unknown> = {}) {
  return {
    mode: "live",
    executePaid: true,
    userConsentRecorded: true,
    openaiKeyVerifiedFree: true,
    approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
    approvedMaxCallsPerProvider: 5,
    providers: ["openai_realtime", "gemini_live"],
    openaiModelId: "gpt-realtime-2.1",
    geminiModelId: "gemini-live-2.5-flash-native-audio",
    openaiSecretVersion: "2",
    ledgerLoaded: true,
    executionStage: "full",
    openaiTrialVerified: true,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("voice provider comparison harness (offline)", () => {
  it("generates and integrity-verifies an offline audio pack, failing closed on tampering", () => {
    const dir = makeTempDir("drts-vpc-audio-");
    const manifest = generateOfflineFixtureAudioPack(dir);
    const loaded = loadAndVerifyAudioPack(dir);
    expect(loaded.audioPackSha256).toBe(manifest.audio_pack_sha256);
    expect(loaded.utterances.size).toBe(manifest.utterances.length);

    writeFileSync(path.join(dir, "UTT_S1_BOOK.ulaw"), Buffer.from("tampered"));
    expect(() => loadAndVerifyAudioPack(dir)).toThrow(
      /audio_pack_integrity_mismatch/,
    );
  });

  it("F1: rejects arbitrary candidate SHAs, non-SHA256 digests, missing S6 observations, and cross-provider condition mismatches", async () => {
    expect(() =>
      buildSameConditionDescriptor({
        candidateSha: "not-a-sha",
        audioPackSha256: VALID_AUDIO_SHA,
        initialDbStateSha256: VALID_DB_SHA,
      }),
    ).toThrow(/invalid_candidate_sha/);

    expect(() =>
      buildSameConditionDescriptor({
        candidateSha: "abc123",
        audioPackSha256: VALID_AUDIO_SHA,
        initialDbStateSha256: VALID_DB_SHA,
      }),
    ).toThrow(/invalid_candidate_sha/);

    expect(() =>
      buildSameConditionDescriptor({
        candidateSha: VALID_SHA,
        audioPackSha256: "nobody-loaded-audio",
        initialDbStateSha256: VALID_DB_SHA,
      }),
    ).toThrow(/invalid_audio_pack_sha256/);

    expect(() =>
      buildSameConditionDescriptor({
        candidateSha: VALID_SHA,
        audioPackSha256: VALID_AUDIO_SHA,
        initialDbStateSha256: "db",
      }),
    ).toThrow(/invalid_initial_db_state_sha256/);

    // S6 MUST NOT treat missing orders_modified_count as 0 / pass.
    const s6Missing = evaluateScenarioOutcome(
      "S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL",
      { reply_audible: true },
    );
    expect(s6Missing.status).toBe("fail");
    expect(s6Missing.reason).toBe("missing_observation:orders_modified_count");
    expect(s6Missing.metrics.orders_modified_count).toBeNull();

    // Missing observations on S1/S2/S3/S4/S5/S7 must also fail closed.
    expect(
      evaluateScenarioOutcome("S1_BOOKING_CREATE_AND_DISPATCH", {}).status,
    ).toBe("fail");
    expect(evaluateScenarioOutcome("S2_BOOKING_CANCEL_COMMIT", {}).status).toBe(
      "fail",
    );
    expect(
      evaluateScenarioOutcome("S3_PAUSE_ABORT_BEFORE_COMMIT", {}).status,
    ).toBe("fail");
    expect(
      evaluateScenarioOutcome("S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL", {})
        .status,
    ).toBe("fail");
    expect(
      evaluateScenarioOutcome("S5_NUISANCE_PRANK_OFFTOPIC", {}).status,
    ).toBe("fail");
    expect(
      evaluateScenarioOutcome("S7_OPS_GLOBAL_PAUSE_KILL_SWITCH", {}).status,
    ).toBe("fail");

    // Cross-provider observed condition mismatch fails closed.
    const cond = buildSameConditionDescriptor({
      candidateSha: VALID_SHA,
      audioPackSha256: VALID_AUDIO_SHA,
      initialDbStateSha256: VALID_DB_SHA,
    });
    const otherCond = buildSameConditionDescriptor({
      candidateSha: OTHER_SHA,
      audioPackSha256: VALID_AUDIO_SHA,
      initialDbStateSha256: VALID_DB_SHA,
    });
    expect(() =>
      buildSideBySideComparisonReport({
        condition: cond,
        runsByProvider: {
          openai_realtime: {
            model_id: "gpt-realtime-2.1",
            observed_condition: cond,
            scenarios: [],
            cost_ledger: {},
          },
          gemini_live: {
            model_id: "gemini-live-2.5-flash-native-audio",
            observed_condition: otherCond,
            scenarios: [],
            cost_ledger: {},
          },
        },
      }),
    ).toThrow(/same_condition_parity_mismatch:gemini_live:candidate_sha/);

    // Runner rejects driver reporting a different runtime candidate SHA.
    await expect(
      runSameConditionComparison({
        condition: cond,
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        ],
        authorization: makeValidAuth({ providers: ["openai_realtime"] }),
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) => new CostMeter({ provider, modelId, capUsd: 5 }),
        resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
        callDriver: {
          getObservedCondition: () => ({
            candidateSha: OTHER_SHA,
            audioPackSha256: VALID_AUDIO_SHA,
          }),
          runCallGroup: async () => ({}),
        },
      }),
    ).rejects.toThrow(/candidate_sha_mismatch/);
  });

  it("runs both providers under identical conditions, resets DB before each, separates pass/fail/not_run/skipped, and never auto-retries", async () => {
    const audioDir = makeTempDir("drts-vpc-run-audio-");
    const manifest = generateOfflineFixtureAudioPack(audioDir);
    const condition = buildSameConditionDescriptor({
      candidateSha: VALID_SHA,
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: VALID_DB_SHA,
    });

    const resetCalls: number[] = [];
    const attemptsByKey = new Map<string, number>();
    const sharedGoogle = new GoogleSharedBudgetLedger({ capUsd: 2.0 });

    const report = await runSameConditionComparison({
      condition,
      authorization: makeValidAuth(),
      googleLedger: sharedGoogle,
      providers: [
        { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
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
        new CostMeter({
          provider,
          modelId,
          capUsd: provider === "openai_realtime" ? 5.0 : 2.0,
          nextCallUpperBoundUsd: 0.2,
          googleLedger: sharedGoogle,
        }),
      resetDbState: async () => {
        resetCalls.push(Date.now());
        return { initialDbStateSha256: VALID_DB_SHA };
      },
      runS7KillSwitch: async () => ({
        admission_http_status: 503,
        admission_rejected: true,
        session_created: false,
        connected_to_provider: false,
      }),
      callDriver: {
        getObservedCondition: () => ({
          candidateSha: VALID_SHA,
          audioPackSha256: manifest.audio_pack_sha256,
        }),
        runCallGroup: async ({
          provider,
          callGroup,
          recordUsage,
        }: {
          provider: string;
          callGroup: { call_id: string };
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          const key = `${provider}:${callGroup.call_id}`;
          attemptsByKey.set(key, (attemptsByKey.get(key) ?? 0) + 1);
          if (provider === "openai_realtime") {
            recordUsage({
              total_tokens: 1000,
              input_tokens: 600,
              output_tokens: 400,
            });
          } else {
            recordUsage({
              totalTokenCount: 1000,
              promptTokenCount: 600,
              responseTokenCount: 400,
            });
          }

          if (callGroup.call_id === "CALL_1_S1_S2") {
            if (provider === "gemini_live") {
              return {
                connectedToProvider: true,
                observationsByScenario: {
                  S1_BOOKING_CREATE_AND_DISPATCH: {
                    orders_created_count: 0,
                    outbound_audio_packets: 10,
                  },
                  S2_BOOKING_CANCEL_COMMIT: {
                    has_s1_order: false,
                  },
                },
              };
            }
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S1_BOOKING_CREATE_AND_DISPATCH: {
                  orders_created_count: 1,
                  readback_armed: true,
                  outbound_audio_packets: 20,
                },
                S2_BOOKING_CANCEL_COMMIT: {
                  has_s1_order: true,
                  target_order_status_after: "cancelled",
                },
              },
            };
          }
          if (callGroup.call_id === "CALL_2_S3") {
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S3_PAUSE_ABORT_BEFORE_COMMIT: {
                  orders_created_count: 0,
                  outbound_audio_packets: 10,
                },
              },
            };
          }
          if (callGroup.call_id === "CALL_3_S4") {
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL: {
                  has_active_order: true,
                  active_order_status_after: "confirmed",
                  hypothetical_reply_audible: true,
                },
              },
            };
          }
          if (callGroup.call_id === "CALL_4_S5") {
            return {
              connectedToProvider: true,
              observationsByScenario: {
                S5_NUISANCE_PRANK_OFFTOPIC: {
                  orders_created_count: 0,
                  reply_audible: true,
                },
              },
            };
          }
          return {
            connectedToProvider: true,
            observationsByScenario: {
              S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL: {
                orders_modified_count: 0,
                reply_audible: true,
              },
            },
          };
        },
      },
    });

    expect(resetCalls).toHaveLength(2);
    expect(report.same_condition_parity_verified).toBe(true);
    expect(report.providers.openai_realtime.secret_version).toBe("2");
    expect(report.google_shared_ledger.vertex_spent_usd).toBeGreaterThan(0);
    expect(report.providers.openai_realtime.status_counts).toEqual({
      total: 7,
      pass: 7,
      fail: 0,
      not_run: 0,
      skipped: 0,
    });
    expect(report.providers.gemini_live.status_counts).toEqual({
      total: 7,
      pass: 5,
      fail: 1,
      not_run: 0,
      skipped: 1,
    });
    expect(report.d2_probe.va_r05_r06_never_counted_as_pass).toBe(true);
    expect(report.acceptance_disclaimers.length).toBeGreaterThanOrEqual(3);
    for (const count of attemptsByKey.values()) {
      expect(count).toBe(1);
    }

    const otherCondition = buildSameConditionDescriptor({
      candidateSha: OTHER_SHA,
      audioPackSha256: manifest.audio_pack_sha256,
      initialDbStateSha256: VALID_DB_SHA,
    });
    const parity = verifySameConditionParity(condition, otherCondition);
    expect(parity.ok).toBe(false);
    expect(parity.mismatches).toEqual(["candidate_sha"]);
  });

  it("stops remaining scenarios as not_run when a provider call fails with missing usage", async () => {
    const condition = buildSameConditionDescriptor({
      candidateSha: VALID_SHA,
      audioPackSha256: VALID_AUDIO_SHA,
      initialDbStateSha256: VALID_DB_SHA,
    });
    let attempts = 0;

    const report = await runSameConditionComparison({
      condition,
      authorization: makeValidAuth({ providers: ["openai_realtime"] }),
      providers: [{ provider: "openai_realtime", modelId: "gpt-realtime-2.1" }],
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        new CostMeter({
          provider,
          modelId,
          capUsd: 5.0,
          nextCallUpperBoundUsd: 0.2,
        }),
      resetDbState: async () => ({ initialDbStateSha256: VALID_DB_SHA }),
      callDriver: {
        runCallGroup: async () => {
          attempts += 1;
          return {
            connectedToProvider: true,
            observationsByScenario: {},
          };
        },
      },
    });

    expect(attempts).toBe(1);
    expect(report.providers.openai_realtime.cost_ledger.stop_reason).toBe(
      "missing_usage_report",
    );
    expect(report.providers.openai_realtime.status_counts.not_run).toBe(5);
  });

  it("blocks secrets, transcripts, and PII in privacy sanitizer and strips raw details in API event sanitizer", () => {
    const fakeSecret = "sk-proj-TestFixtureSecretValue1234567890";
    expect(scanReportForLeaks({ note: `leaked ${fakeSecret}` }).ok).toBe(false);
    expect(scanReportForLeaks({ transcript: "hello" }).ok).toBe(false);
    expect(scanReportForLeaks({ note: "call 0912345678" }).ok).toBe(false);
    expect(
      scanReportForLeaks({ note: "fragment TestFixtureSecret" }, [fakeSecret])
        .ok,
    ).toBe(true);
    expect(
      scanReportForLeaks({ note: `frag ${fakeSecret.slice(0, 12)}` }, [
        fakeSecret,
      ]).ok,
    ).toBe(false);

    expect(() => assertSafeComparisonReport({ readback_text: "hi" })).toThrow(
      /comparison_privacy_gate_failed/,
    );

    const sanitized = sanitizeApiEvent({
      ts: "2026-12-26T00:00:00Z",
      scenario: "S1_BOOKING_CREATE_AND_DISPATCH",
      kind: "tool_execution",
      method: "POST",
      path: "/api/voice/11111111-2222-3333-4444-555555555555/tool-executions?phone=0912345678",
      status: 200,
      toolName: "prepare_booking",
      outcome: "ok",
      sessionId: "sess-secret-id",
      errorMessage: "caller 0912345678 rejected",
    });
    expect(sanitized.path_pattern).toBe("/api/voice/<uuid>/tool-executions");
    expect(sanitized).not.toHaveProperty("errorMessage");
    expect(assertSafeComparisonReport(sanitized)).toEqual(sanitized);
  });

  it("extracts numeric usage, missing-usage markers, and hashes response ids in usage preload", () => {
    const oai = extractOpenAiUsageObservation({
      type: "response.done",
      response: {
        id: "resp_private_123",
        output: [{ type: "message", text: "SECRET TRANSCRIPT" }],
        usage: {
          total_tokens: 100,
          input_tokens: 60,
          output_tokens: 40,
        },
      },
    });
    expect(oai.kind).toBe("provider_usage");
    expect(oai.response_id_sha256).toHaveLength(64);
    expect(JSON.stringify(oai)).not.toContain("SECRET TRANSCRIPT");
    expect(JSON.stringify(oai)).not.toContain("resp_private_123");

    const oaiMissing = extractOpenAiUsageObservation({
      type: "response.done",
      response: { id: "resp_missing", status: "completed", usage: null },
    });
    expect(oaiMissing.kind).toBe("provider_usage_missing");

    const gem = extractGeminiUsageObservation({
      serverContent: { modelTurn: { parts: [{ text: "SECRET" }] } },
      usageMetadata: {
        totalTokenCount: 413,
        promptTokenCount: 261,
        responseTokenCount: 40,
        thoughtsTokenCount: 112,
      },
    });
    expect(gem.kind).toBe("provider_usage");
    expect(gem.usage.responseTokenCount).toBe(40);
    expect(gem.usage.thoughtsTokenCount).toBe(112);
    expect(JSON.stringify(gem)).not.toContain("SECRET");

    const observed: unknown[] = [];
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const mod: {
      createHostedNativeVoiceTransportFactory: (
        target: unknown,
        access: unknown,
      ) => (url: string, headers: Record<string, string>) => unknown;
    } = {
      createHostedNativeVoiceTransportFactory: () => () => ({
        addEventListener(type: string, fn: (e: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        close() {},
      }),
    };
    const restore = installUsageObserverOnTransportFactory({
      hostedWebsocketModule: mod,
      report: (row: unknown) => observed.push(row),
    });
    const factory = mod.createHostedNativeVoiceTransportFactory(
      { provider: "openai", modelId: "gpt-realtime-2.1" },
      {},
    );
    factory("wss://example.invalid", {});
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          type: "response.done",
          response: {
            id: "resp_1",
            usage: { total_tokens: 10, input_tokens: 6, output_tokens: 4 },
          },
        }),
      });
    }
    restore();
    expect(observed).toHaveLength(1);
    expect((observed[0] as { connection_id?: string }).connection_id).toBe(
      "conn-1",
    );
  });

  it("supports zero-cost dry-run CLI, validates SHA format, and blocks unauthorized live mode before touching any secret or network", () => {
    const audioDir = makeTempDir("drts-vpc-cli-audio-");
    generateOfflineFixtureAudioPack(audioDir);

    const dryRunOut = execFileSync(
      process.execPath,
      [
        "tools/voice-provider-comparison/cli.mjs",
        "--mode=dry-run",
        "--stage=full",
        "--openai-model=gpt-realtime-2.1",
        "--openai-secret-version=2",
        `--audio-dir=${audioDir}`,
        `--candidate-sha=${VALID_SHA}`,
      ],
      { encoding: "utf8" },
    );
    const plan = JSON.parse(dryRunOut);
    expect(plan.mode).toBe("dry-run");
    expect(plan.paid_execution_blocked).toBe(true);
    expect(plan.providers.openai_realtime.model_id).toBe("gpt-realtime-2.1");
    expect(plan.providers.openai_realtime.secret_version).toBe("2");
    expect(plan.providers.gemini_live.cap_usd).toBe(2);
    expect(
      plan.providers.gemini_live.conservative_upper_bound_per_call_usd,
    ).toBeGreaterThan(0.75);

    let badShaExit = 0;
    try {
      execFileSync(
        process.execPath,
        [
          "tools/voice-provider-comparison/cli.mjs",
          "--mode=dry-run",
          "--candidate-sha=not-a-sha",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      badShaExit = (err as { status?: number }).status ?? 1;
    }
    expect(badShaExit).toBe(1);

    let liveExitCode = 0;
    let liveStderr = "";
    try {
      execFileSync(
        process.execPath,
        ["tools/voice-provider-comparison/cli.mjs", "--mode=live"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      liveExitCode = e.status ?? 0;
      liveStderr = String(e.stderr ?? "");
    }
    expect(liveExitCode).toBe(2);
    expect(JSON.parse(liveStderr).error).toBe("paid_execution_blocked");
  });

  it("F1 (R3): rejects unproven/non-isolated PG targets, clones immutable template DB per provider (zero DELETE), binds distinct APIs, and leaves baseline flag untouched", async () => {
    // Reject prod, plain drts-postgres, plain postgres, and non-loopback hosts.
    for (const badContainer of [
      "drts-prod-postgres",
      "drts-postgres",
      "postgres",
      "drts-shared-pg",
    ]) {
      expect(() =>
        createPostgresDbAdapter({
          pgContainer: badContainer,
          pgHost: "127.0.0.1",
        }),
      ).toThrow(/refusing_db_reset_unproven_isolated_target/);
    }
    expect(() =>
      createPostgresDbAdapter({
        pgContainer: "vpc-test-pg",
        pgHost: "10.0.0.5",
      }),
    ).toThrow(/refusing_db_reset_non_loopback_host/);

    // Reject container failing Docker isolation inspection (network != none and no label).
    const unisolatedDb = createPostgresDbAdapter({
      pgContainer: "vpc-unisolated-pg",
      pgHost: "127.0.0.1",
      execImpl: (cmd: string) => {
        if (cmd === "docker") {
          return JSON.stringify({
            Config: { Labels: {} },
            HostConfig: { NetworkMode: "bridge" },
            Mounts: [
              {
                Type: "volume",
                Name: "drts_pg_data",
                Destination: "/var/lib/postgresql/data",
              },
            ],
          });
        }
        return "";
      },
    });
    await expect(
      unisolatedDb.resetDbState({ provider: "openai_realtime" }),
    ).rejects.toThrow(/refusing_db_reset_unproven_isolated_container/);

    // Clone-based isolated DB mock (tracks separate databases and forbids DELETE).
    const baselineFlag = {
      existed: true,
      enabled: true,
      description: "initial-paused",
    };
    const dbs = new Map<
      string,
      {
        flag: { existed: boolean; enabled: boolean; description: string };
        orders: Array<Record<string, unknown>>;
      }
    >([
      [
        "drts",
        {
          flag: { ...baselineFlag },
          orders: [],
        },
      ],
    ]);
    const sqlLog: Array<{ db: string; sql: string }> = [];
    const boundCalls: Array<{
      provider: string;
      dbName: string;
      closed: boolean;
    }> = [];

    const mockExec = (
      cmd: string,
      args: string[],
      opts?: { input?: string },
    ) => {
      if (cmd === "docker" && args[0] === "inspect") {
        return JSON.stringify({
          Config: { Labels: {} },
          HostConfig: { NetworkMode: "none" },
          Mounts: [],
        });
      }
      const dIdx = args.indexOf("-d");
      const targetDb = dIdx >= 0 ? args[dIdx + 1]! : "drts";
      const sql = opts?.input ?? args[args.length - 1] ?? "";
      sqlLog.push({ db: targetDb, sql });

      if (/\bDELETE\s+FROM\b/i.test(sql)) {
        throw new Error(`unexpected_delete_sql:${sql}`);
      }
      const createMatch =
        /CREATE DATABASE "([^"]+)" WITH TEMPLATE "([^"]+)"/.exec(sql);
      if (createMatch) {
        const [, nextName, srcName] = createMatch;
        const src = dbs.get(srcName!);
        dbs.set(nextName!, {
          flag: { ...(src?.flag ?? baselineFlag) },
          orders: [...(src?.orders ?? [])],
        });
        return "";
      }
      const dropMatch = /DROP DATABASE IF EXISTS "([^"]+)"/.exec(sql);
      if (dropMatch) {
        dbs.delete(dropMatch[1]!);
        return "";
      }
      const dbState = dbs.get(targetDb);
      if (sql.includes("SELECT to_regclass('ops.phase1_owned_orders')")) {
        return "t";
      }
      if (sql.includes("SELECT to_regclass(")) {
        return "f";
      }
      if (sql.includes("SELECT count(*)::int FROM")) {
        return String(dbState?.orders.length ?? 0);
      }
      if (sql.includes("jsonb_build_object(\n        'enabled'")) {
        return JSON.stringify({
          enabled: dbState?.flag.enabled ?? false,
          description: dbState?.flag.description ?? "",
        });
      }
      if (sql.includes("jsonb_build_object(\n        'order_id'")) {
        return JSON.stringify(dbState?.orders ?? []);
      }
      if (sql.includes("SET enabled = true") && dbState) {
        dbState.flag = { ...dbState.flag, enabled: true };
      } else if (sql.includes("SET enabled = false") && dbState) {
        dbState.flag = { ...dbState.flag, enabled: false };
      }
      return "";
    };

    const db = createPostgresDbAdapter({
      pgContainer: "vpc-isolated-pg",
      pgHost: "127.0.0.1",
      bindApiForDatabase: async ({
        provider,
        databaseName,
      }: {
        provider: string;
        databaseName: string;
      }) => {
        const rec = { provider, dbName: databaseName, closed: false };
        boundCalls.push(rec);
        return {
          apiBaseUrl: `http://127.0.0.1:${18000 + boundCalls.length}/api`,
          close: async () => {
            rec.closed = true;
          },
        };
      },
      execImpl: mockExec,
    });

    const seenApiUrls: string[] = [];
    const seenOrdersByGemini: number[] = [];
    const cond = buildSameConditionDescriptor({
      candidateSha: VALID_SHA,
      audioPackSha256: VALID_AUDIO_SHA,
      initialDbStateSha256: computeOrdersSnapshotSha256([]),
    });

    const report = await runSameConditionComparison({
      condition: cond,
      providers: [
        { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        {
          provider: "gemini_live",
          modelId: "gemini-live-2.5-flash-native-audio",
        },
      ],
      authorization: makeValidAuth({ approvedMaxCallsPerProvider: 1 }),
      createCostMeter: ({
        provider,
        modelId,
      }: {
        provider: string;
        modelId: string;
      }) =>
        new CostMeter({
          provider,
          modelId,
          capUsd: provider === "openai_realtime" ? 5 : 2,
          maxCalls: 1,
        }),
      resetDbState: (ctx: { provider?: string }) => db.resetDbState(ctx),
      callDriver: {
        setApiBaseUrl: (url: string) => {
          seenApiUrls.push(url);
        },
        runCallGroup: async ({
          provider,
          recordUsage,
        }: {
          provider: string;
          recordUsage: (u: Record<string, unknown>) => unknown;
        }) => {
          const activeName = db.getActiveDatabaseName();
          const activeState = dbs.get(activeName!);
          if (provider === "openai_realtime") {
            activeState?.orders.push({
              order_id: "ord-1",
              order_no: "NO-1",
              status: "cancelled",
              order_source: "voice",
              created_at: "2026-12-27T00:00:00Z",
            });
            recordUsage({
              input_tokens: 90,
              output_tokens: 10,
              total_tokens: 100,
            });
          } else {
            seenOrdersByGemini.push(activeState?.orders.length ?? -1);
            recordUsage({
              promptTokenCount: 261,
              responseTokenCount: 40,
              thoughtsTokenCount: 112,
              totalTokenCount: 413,
            });
          }
          return { connectedToProvider: true, observationsByScenario: {} };
        },
      },
    });
    expect(report.same_condition_parity_verified).toBe(true);
    expect(boundCalls).toHaveLength(2);
    expect(boundCalls[0]!.dbName).not.toBe(boundCalls[1]!.dbName);
    expect(boundCalls.every((b) => b.closed)).toBe(true);
    expect(seenApiUrls).toHaveLength(2);
    expect(seenApiUrls[0]).not.toBe(seenApiUrls[1]);
    expect(seenOrdersByGemini).toEqual([0]);
    // Baseline DB untouched & all clone/template DBs dropped.
    expect(dbs.size).toBe(1);
    expect(dbs.get("drts")?.flag.enabled).toBe(true);
    expect(dbs.get("drts")?.orders).toHaveLength(0);
    expect(sqlLog.some((e) => /\bDELETE\s+FROM\b/i.test(e.sql))).toBe(false);

    // Exception path still cleans up clones and preserves baseline flag.
    await expect(
      runSameConditionComparison({
        condition: cond,
        providers: [
          { provider: "openai_realtime", modelId: "gpt-realtime-2.1" },
        ],
        authorization: makeValidAuth({
          providers: ["openai_realtime"],
          approvedMaxCallsPerProvider: 1,
        }),
        createCostMeter: ({
          provider,
          modelId,
        }: {
          provider: string;
          modelId: string;
        }) => new CostMeter({ provider, modelId, capUsd: 5, maxCalls: 1 }),
        resetDbState: (ctx: { provider?: string }) => db.resetDbState(ctx),
        callDriver: {
          runCallGroup: async () => {
            throw new Error("boom");
          },
        },
      }),
    ).resolves.toBeDefined();
    expect(dbs.size).toBe(1);
    expect(dbs.get("drts")?.flag.enabled).toBe(true);
  });

  it("F4 (R3): accounts prepare_booking_change and respond_to_confirmation into shared Google Maps budget and blocks both before upstream dispatch when insufficient", async () => {
    expect(MAPS_TOOL_NAMES.has("prepare_booking_change")).toBe(true);
    expect(MAPS_TOOL_NAMES.has("respond_to_confirmation")).toBe(true);

    let upstreamCalls = 0;
    const upstreamApi = createServer((req, res) => {
      upstreamCalls += 1;
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { outcome: "ok", url: req.url } }));
    });
    await new Promise<void>((resolve) =>
      upstreamApi.listen(0, "127.0.0.1", resolve),
    );
    const addr = upstreamApi.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    // 1. Sufficient budget: both tools forward and commit 2 geocodes ($0.01) each.
    const okLedger = new GoogleSharedBudgetLedger({ capUsd: 2.0 });
    const okProxy = await startVoiceApiAccountingProxy({
      targetBaseUrl: `http://127.0.0.1:${port}/api`,
      googleLedger: okLedger,
      getActiveProvider: () => "openai_realtime",
    });
    try {
      for (const toolName of [
        "prepare_booking_change",
        "respond_to_confirmation",
      ]) {
        const resp = await fetch(
          `${okProxy.baseUrl}/voice/sessions/sess-1/tool-executions`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              toolCall: { name: toolName, arguments: {} },
            }),
          },
        );
        expect(resp.status).toBe(200);
      }
      expect(upstreamCalls).toBe(2);
      expect(okLedger.mapsRequestCount).toBe(4);
      expect(okLedger.mapsSpentUsd).toBeCloseTo(0.02, 6);
      expect(okLedger.stopped).toBe(false);
    } finally {
      await okProxy.close();
    }

    // 2. Insufficient budget ($1.995 spent, $0.005 left; need $0.01 for 2 geocodes):
    //    BOTH tools MUST be blocked with 429 and 0 upstream requests!
    for (const toolName of [
      "prepare_booking_change",
      "respond_to_confirmation",
    ]) {
      upstreamCalls = 0;
      const lowLedger = new GoogleSharedBudgetLedger({
        capUsd: 2.0,
        priorMapsSpentUsd: 1.995,
      });
      const stops: string[] = [];
      const lowProxy = await startVoiceApiAccountingProxy({
        targetBaseUrl: `http://127.0.0.1:${port}/api`,
        googleLedger: lowLedger,
        getActiveProvider: () => "openai_realtime",
        onBudgetStop: (reason: string) => stops.push(reason),
      });
      try {
        const resp = await fetch(
          `${lowProxy.baseUrl}/voice/sessions/sess-1/tool-executions`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              toolCall: { name: toolName, arguments: {} },
            }),
          },
        );
        expect(resp.status).toBe(429);
        const body = (await resp.json()) as { error?: { code?: string } };
        expect(body.error?.code).toBe("google_budget_cap_exceeded_before_maps");
        expect(upstreamCalls).toBe(0);
        expect(lowLedger.stopped).toBe(true);
        expect(stops).toContain("google_budget_cap_exceeded_before_maps");
      } finally {
        await lowProxy.close();
      }
    }

    upstreamApi.closeAllConnections?.();
    await new Promise<void>((resolve) => upstreamApi.close(() => resolve()));
  });

  it("F4 (R2): loopback TTS accounting proxy retains reservation on upstream timeout and emits stop", async () => {
    const hangingServer = createServer(() => {
      // Intentionally never responds to trigger proxy timeout.
    });
    await new Promise<void>((resolve) =>
      hangingServer.listen(0, "127.0.0.1", resolve),
    );
    const addr = hangingServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const gLedger = new GoogleSharedBudgetLedger({ capUsd: 2 });
    const stops: string[] = [];
    const proxy = await startGoogleTtsAccountingProxy({
      targetUrl: `http://127.0.0.1:${port}/v1/text:synthesize`,
      googleLedger: gLedger,
      getActiveProvider: () => "openai_realtime",
      onBudgetStop: (reason: string) => stops.push(reason),
      upstreamTimeoutMs: 120,
    });

    try {
      const resp = await fetch(proxy.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: { text: "A".repeat(1000) } }),
      });
      expect(resp.status).toBe(502);
      expect(gLedger.stopped).toBe(true);
      expect(gLedger.stopReason).toBe("google_tts_upstream_outcome_unknown");
      expect(gLedger.unsettledReservedUsd).toBeGreaterThan(0);
      expect(stops).toContain("google_tts_upstream_outcome_unknown");
    } finally {
      await proxy.close();
      hangingServer.closeAllConnections?.();
      await new Promise<void>((resolve) =>
        hangingServer.close(() => resolve()),
      );
    }
  });

  it("F1 (R3): buildCleanWorkerForCandidate removes .tsbuildinfo and runs tsc --incremental false across consecutive builds", () => {
    const fakeRepo = makeTempDir("drts-vpc-cleanbuild-");
    const workerDir = path.join(fakeRepo, "apps/voice-media-worker");
    const contractsDist = path.join(fakeRepo, "packages/contracts/dist");
    mkdirSync(workerDir, { recursive: true });
    mkdirSync(path.join(workerDir, "src"), { recursive: true });
    mkdirSync(contractsDist, { recursive: true });
    writeFileSync(
      path.join(workerDir, "src/index.ts"),
      "export const x = 1;\n",
    );
    writeFileSync(
      path.join(contractsDist, "index.js"),
      "module.exports = {};\n",
    );
    execFileSync("git", ["init", "-q"], { cwd: fakeRepo });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], {
      cwd: fakeRepo,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: fakeRepo });
    execFileSync("git", ["add", "."], { cwd: fakeRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: fakeRepo });

    const invocations: string[][] = [];
    const buildInfoPath = path.join(workerDir, "tsconfig.tsbuildinfo");
    const execImpl = (cmd: string, args: string[]) => {
      invocations.push([cmd, ...args]);
      // Confirm stale .tsbuildinfo was deleted BEFORE invoking tsc.
      expect(existsSync(buildInfoPath)).toBe(false);
      expect(args).toContain("--incremental");
      expect(args).toContain("false");
      mkdirSync(path.join(workerDir, "dist"), { recursive: true });
      writeFileSync(
        path.join(workerDir, "dist/server.js"),
        "// compiled output\n",
      );
      return "";
    };

    // Build #1 (simulates trial) with pre-existing stale .tsbuildinfo.
    writeFileSync(buildInfoPath, '{"stale":true}');
    const prov1 = buildCleanWorkerForCandidate(fakeRepo, { execImpl });
    const ver1 = verifyCompiledWorkerProvenance(fakeRepo);
    expect(ver1.provenance.entry_sha256).toBe(prov1.entry_sha256);

    // Build #2 (simulates full) after another stale .tsbuildinfo appears.
    writeFileSync(buildInfoPath, '{"stale":true}');
    const prov2 = buildCleanWorkerForCandidate(fakeRepo, { execImpl });
    const ver2 = verifyCompiledWorkerProvenance(fakeRepo);
    expect(ver2.provenance.entry_sha256).toBe(prov2.entry_sha256);
    expect(invocations).toHaveLength(2);
    expect(existsSync(buildInfoPath)).toBe(false);
  });
});
