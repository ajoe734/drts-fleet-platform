import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createEmptyLedgerState,
  createPersistentLedgerHandle,
  initLedgerFile,
  loadLedgerFile,
  recordOpenAiTrialVerification,
  resolveGlobalHardStop,
  saveLedgerFile,
  // @ts-expect-error -- untyped comparison harness
} from "../../../tools/voice-provider-comparison/ledger-store.mjs";
// @ts-expect-error -- untyped comparison harness
import { runComparisonForProvider } from "../../../tools/voice-provider-comparison/runner.mjs";
// @ts-expect-error -- untyped comparison harness
import { buildSameConditionDescriptor } from "../../../tools/voice-provider-comparison/scenarios.mjs";
import {
  inspectLedgerSource,
  writeCarryForwardAudit,
  // @ts-expect-error -- untyped offline audit
} from "../../../tools/voice-comparison-ledger/carry-forward.mjs";

type Source = { path: string; sha256: string };
let dir: string;
let first: string;
let second: string;
let output: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "voice-audit-"));
  first = path.join(dir, "first.json");
  second = path.join(dir, "second.json");
  output = path.join(dir, "audit.json");
  initLedgerFile(first);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pin(file: string): Source {
  return {
    path: file,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
  };
}

// Reproduce the historical manually carried first line in a synthetic
// fixture only. Use the actual persistent meter for all subsequent entries.
function nextRound(previous = first, next = second) {
  const prior = loadLedgerFile(previous);
  const state = createEmptyLedgerState();
  const g = prior.google_shared;
  state.openai_realtime.spent_usd = prior.openai_realtime.spent_usd;
  Object.assign(state.google_shared, {
    vertex_spent_usd: g.vertex_spent_usd,
    tts_spent_usd: g.tts_spent_usd,
    maps_spent_usd: g.maps_spent_usd,
    tts_chars_total: g.tts_chars_total,
    tts_request_count: g.tts_request_count,
    maps_request_count: g.maps_request_count,
    maps_by_sku: g.maps_by_sku,
  });
  state.entries.push({
    event: "carry_forward_prior_spend",
    prior_ledger_sha256: pin(previous).sha256,
    openai_spent_usd: prior.openai_realtime.spent_usd,
    google_spent_usd: Number(
      (g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd).toFixed(6),
    ),
    note: "historical-only",
  });
  saveLedgerFile(next, state);
}

function openAi(file: string) {
  return createPersistentLedgerHandle(file).createProviderCostMeter({
    provider: "openai_realtime",
    modelId: "gpt-realtime-2.1",
    openaiSecretVersion: file === first ? "1" : "2",
  });
}

function trial(file: string) {
  const meter = openAi(file);
  expect(meter.beginCall("C").ok).toBe(true);
  expect(
    meter.recordUsageEvent("C", {
      input_tokens: 100,
      output_tokens: 0,
      total_tokens: 100,
    }).ok,
  ).toBe(true);
  expect(meter.endCall("C").ok).toBe(true);
  recordOpenAiTrialVerification(file, { verifiedBy: "historical-only" });
}

function geminiMeter(file: string) {
  const handle = createPersistentLedgerHandle(file);
  const google = handle.createGoogleSharedLedger();
  const meter = handle.createProviderCostMeter({
    provider: "gemini_live",
    modelId: "gemini-live-2.5-flash-native-audio",
    googleLedger: google,
  });
  return { google, meter };
}

function gemini(file: string, invalid = false) {
  const { google, meter } = geminiMeter(file);
  expect(meter.beginCall("G").ok).toBe(true);
  expect(
    meter.recordUsageEvent("G", {
      promptTokenCount: 10,
      responseTokenCount: 2,
      totalTokenCount: 12,
    }).ok,
  ).toBe(true);
  // The Vertex charge is already in these two running totals before end_call.
  google.commitMaps(google.reserveMaps({ sku: "geocode" }).reservationId);
  google.commitTts(google.reserveTts({ chars: 3 }).reservationId);
  if (invalid) {
    expect(
      meter.recordUsageEvent("G", {
        promptTokenCount: -5,
        responseTokenCount: 10,
        totalTokenCount: 5,
      }).reason,
    ).toBe("invalid_usage_report");
  }
  expect(meter.endCall("G").ok).toBe(!invalid);
}

function audit(...sources: Source[]) {
  return writeCarryForwardAudit({ sources, output });
}

function reject(sources: Source[], message: RegExp) {
  const before = sources.map((s) => pin(s.path));
  expect(() => audit(...sources)).toThrow(message);
  expect(existsSync(output)).toBe(false);
  expect(sources.map((s) => pin(s.path))).toEqual(before);
}

describe("persistent meter stop reasons", () => {
  function expectStop(reason: string, provider = "openai_realtime") {
    const source = pin(first);
    const ledger = loadLedgerFile(first);
    const pool = provider === "openai_realtime" ? "openai" : "google";
    expect(ledger.entries.at(-1).stop_reason).toBe(reason);
    expect(resolveGlobalHardStop(ledger)).toEqual({
      stopped: true,
      source_provider: provider,
      reason,
    });
    const report = audit(source);
    expect(report.global_hard_stop).toEqual(resolveGlobalHardStop(ledger));
    expect(report.rounds[0][pool].stop_reason).toBe(reason);
    expect(report.blocked_reasons).toContain(reason);
    expect(report.paid_execution_blocked).toBe(true);
    expect(pin(first)).toEqual(source);
  }

  it.each([
    ["openai_realtime", "response_cancel_not_active"],
    ["openai_realtime", "Session.Expired-2:retry"],
    ["gemini_live", "1011"],
  ] as const)("preserves %s provider error %s", (provider, code) => {
    const meter =
      provider === "openai_realtime" ? openAi(first) : geminiMeter(first).meter;
    expect(meter.beginCall("C").ok).toBe(true);
    meter.recordProviderObservation("C", {
      kind: "provider_error",
      provider,
      error_code: code,
      response_failed: true,
    });
    meter.endCall("C", { interrupted: true });
    expectStop(`provider_error:${code}`, provider);
  });

  it.each([
    {
      provider: "openai_realtime",
      modelId: "gpt-realtime-2.1",
      usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
    },
    {
      provider: "gemini_live",
      modelId: "gemini-live-2.5-flash-native-audio",
      usage: {
        promptTokenCount: 10,
        responseTokenCount: 2,
        totalTokenCount: 12,
      },
    },
  ])(
    "preserves the $provider hangup timeout after the response limit",
    async ({ provider, modelId, usage }) => {
      const initialDbStateSha256 = "2".repeat(64);
      const maxResponsesPerCall = 1;
      const costMeter = createPersistentLedgerHandle(
        first,
      ).createProviderCostMeter({
        provider,
        modelId,
        maxResponsesPerCall,
        openaiSecretVersion: "1",
      });
      await runComparisonForProvider({
        provider,
        modelId,
        costMeter,
        condition: buildSameConditionDescriptor({
          candidateSha: "a".repeat(40),
          audioPackSha256: "1".repeat(64),
          initialDbStateSha256,
          maxResponsesPerCall,
        }),
        // Synthetic gate inputs only. The driver and DB never leave this test.
        authorization: {
          mode: "live",
          executePaid: true,
          userConsentRecorded: true,
          openaiKeyVerifiedFree: true,
          openaiSecretVersion: "1",
          openaiTrialVerified: true,
          ledgerLoaded: true,
          providers: [provider],
          approvedCapsUsd: { openai_realtime: 5, gemini_live: 2 },
          approvedMaxCallsPerProvider: 1,
        },
        resetDbState: async () => ({ initialDbStateSha256 }),
        forceHangupGraceMs: 10,
        callDriver: {
          runCallGroup({
            recordUsage,
          }: {
            recordUsage: (event: typeof usage) => void;
          }) {
            recordUsage(usage);
            // Ignore the hangup so the runner must settle the call on timeout.
            return new Promise<never>(() => {});
          },
        },
      });
      expectStop(
        "hangup_grace_exceeded:max_responses_per_call_reached",
        provider,
      );
    },
  );

  it("preserves an unpriced transcription model on reservation", () => {
    const meter = openAi(first);
    meter.beginCall("C");
    meter.reserveTranscription("C", { transcriptionModel: "new-model" });
    meter.endCall("C");
    expectStop("pricing_unavailable_for_transcription_model:new-model");
  });

  it("preserves the missing pricing unit on transcription usage", () => {
    const meter = openAi(first);
    meter.beginCall("C");
    const options = { transcriptionModel: "whisper-1" };
    expect(meter.reserveTranscription("C", options).ok).toBe(true);
    meter.recordTranscriptionUsageEvent(
      "C",
      { type: "tokens", input_tokens: 1, output_tokens: 0, total_tokens: 1 },
      options,
    );
    meter.endCall("C");
    expectStop("pricing_unavailable_for_transcription_model:whisper-1:tokens");
  });

  it.each([
    [
      { kind: "provider_transcription_failed", error_code: "Audio.Error-2" },
      "provider_transcription_failed:Audio.Error-2",
    ],
    [
      {
        kind: "provider_transcription_blocked",
        reason: "provider_egress_blocked:provider_error:server_error",
      },
      "provider_egress_blocked:provider_error:server_error",
    ],
  ] as const)(
    "preserves transcription observations %j",
    (observation, reason) => {
      const meter = openAi(first);
      meter.beginCall("C");
      meter.recordProviderObservation("C", observation);
      meter.endCall("C");
      expectStop(reason);
    },
  );

  it.each([
    ["provider_error:", /invalid_stop_reason/],
    ["provider_error:raw message", /invalid_stop_reason/],
    ["unknown_prefix:code", /invalid_stop_reason/],
    ["provider_error:0912345678", /comparison_privacy_gate_failed/],
  ] as const)("refuses to publish %s", (reason, error) => {
    const source = alter(first, (state) => {
      state.global_hard_stop = {
        stopped: true,
        reason,
        source_provider: "openai_realtime",
      };
    });
    reject([source], error);
  });
});

describe("offline carry-forward audit", () => {
  it("counts each charge once across linked ledgers and never conveys approval", () => {
    trial(first);
    gemini(first);
    nextRound();
    trial(second);
    gemini(second);
    const sources = [pin(first), pin(second)];
    const report = audit(...sources);
    expect(report).toMatchObject({
      monetary_unit: "USD_micros",
      opening_adjustments: [],
      paid_execution_blocked: true,
      approval_inherited: false,
      global_hard_stop: { stopped: false },
      pools: {
        openai: {
          cap: 5000000,
          spent: 6400,
          reserved: 0,
          remaining: 4993600,
          calls: 2,
        },
        google: {
          cap: 2000000,
          spent: 10204,
          vertex: 108,
          tts: 96,
          maps: 10000,
          remaining: 1989796,
          calls: 2,
        },
      },
    });
    expect(report.blocked_reasons).toContain("fresh_approval_required");
    expect(report.blocked_reasons).not.toContain(
      "openai_opening_exceeds_prior_spend",
    );
    expect(report.rounds[1]).toMatchObject({
      sha256: sources[1]!.sha256,
      opening: { sha256: sources[0]!.sha256, openai: 3200, google: 5102 },
      historical_trial: { completed: true, verified: true },
      google: { tts_requests: 2, maps_requests: 2, tts_chars: 6 },
    });
    const text = readFileSync(output, "utf8");
    expect(JSON.parse(text)).toEqual(report);
    expect(text).not.toMatch(
      /historical-only|secret_version|trial_call|verified_by|user_consent_recorded/,
    );
    expect(() => createPersistentLedgerHandle(output)).toThrow(
      /ledger_unsupported_schema/,
    );
    expect(() =>
      recordOpenAiTrialVerification(output, { verifiedBy: "test" }),
    ).toThrow(/ledger_unsupported_schema/);
    expect(readFileSync(output, "utf8")).toBe(text);
    expect([pin(first), pin(second)]).toEqual(sources);
  });

  it("keeps the second-round usage stop and does not add the diagnostic upper bound twice", () => {
    trial(first);
    gemini(first);
    nextRound();
    trial(second);
    gemini(second, true);
    const sources = [pin(first), pin(second)];
    const report = audit(...sources);
    expect(report.pools.google).toMatchObject({
      vertex: 60108,
      spent: 70204,
      reserved: 0,
    });
    expect(resolveGlobalHardStop(report)).toEqual({
      stopped: true,
      source_provider: "gemini_live",
      reason: "invalid_usage_report",
    });
    expect(report.blocked_reasons).toContain("invalid_usage_report");
    expect(report.paid_execution_blocked).toBe(true);
    expect(() => loadLedgerFile(output)).toThrow(/ledger_unsupported_schema/);
    expect([pin(first), pin(second)]).toEqual(sources);
  });

  it("pairs reused IDs across trial and full and supports legacy end-only usage failures", () => {
    trial(first);
    // New processes restart the reservation sequence and can reuse call C.
    for (let i = 0; i < 2; i++) {
      const google =
        createPersistentLedgerHandle(first).createGoogleSharedLedger();
      google.commitMaps(google.reserveMaps({ sku: "geocode" }).reservationId);
    }
    const full = openAi(first);
    expect(full.beginCall("C").ok).toBe(true);
    full.recordUsageEvent("C", {
      input_tokens: 1,
      output_tokens: 0,
      total_tokens: 1,
    });
    full.endCall("C");
    nextRound();
    gemini(second, true);
    const b = alter(second, (state) => {
      state.entries = state.entries.filter(
        (e: { event: string }) => e.event !== "gemini:invalid_usage_report",
      );
    });
    const report = audit(pin(first), b);
    expect(report.pools.openai).toMatchObject({ calls: 2, spent: 3232 });
    expect(report.pools.google).toMatchObject({
      calls: 1,
      maps: 15000,
      spent: 75102,
    });
    expect(report.global_hard_stop.reason).toBe("invalid_usage_report");
  });

  it("can inspect a single round but refuses a missing, mismatched or repeated predecessor", () => {
    trial(first);
    nextRound();
    const a = pin(first),
      b = pin(second);
    expect(inspectLedgerSource(b).opening).toEqual({
      sha256: a.sha256,
      openai: 3200,
      google: 0,
    });
    reject([b], /prior_ledger_required/);
    reject([a, a], /duplicate_source/);
    reject([a, b, b], /duplicate_source/);
    const state = loadLedgerFile(second);
    state.entries[0].prior_ledger_sha256 = "a".repeat(64);
    saveLedgerFile(second, state);
    reject([a, pin(second)], /prior_ledger_sha256_mismatch/);
    state.entries.push(state.entries[0]);
    saveLedgerFile(second, state);
    reject([a, pin(second)], /duplicate_or_misplaced_carry/);
  });
});

// Mutate only synthetic evidence, then pin the changed bytes so these tests
// reach the accounting checks even when the SHA-256 itself matches.
function alter(
  file: string,
  mutate: (state: ReturnType<typeof loadLedgerFile>) => void,
) {
  const state = loadLedgerFile(file);
  mutate(state);
  writeFileSync(file, JSON.stringify(state));
  return pin(file);
}

describe("source evidence, holds and ceilings", () => {
  it("detects a predecessor replaced while the next source is loaded", () => {
    trial(first);
    nextRound();
    const a = pin(first);
    // Simulate an external writer between reads without mocking validation.
    const b = {
      sha256: pin(second).sha256,
      get path() {
        writeFileSync(first, readFileSync(first, "utf8") + "\n");
        return second;
      },
    };
    expect(() => audit(a, b)).toThrow(/source_changed/);
    expect(existsSync(output)).toBe(false);
  });

  it("carries pending call, transcription and uncertain service holds, excluding released reservations", () => {
    const meter = openAi(first);
    expect(meter.beginCall("C").ok).toBe(true);
    expect(
      meter.reserveTranscription("C", { transcriptionModel: "gpt-transcribe" })
        .ok,
    ).toBe(true);
    const google =
      createPersistentLedgerHandle(first).createGoogleSharedLedger();
    google.releaseReservation(
      google.reserveMaps({ sku: "geocode", requestCount: 2 }).reservationId,
    );
    google.retainUncertainReservation(
      google.reserveTts({ chars: 3 }).reservationId,
    );
    nextRound();
    const sources = [pin(first), pin(second)];
    const report = audit(...sources);
    expect(report.pools).toMatchObject({
      openai: {
        spent: 0,
        reserved: 491126,
        committed: 491126,
        remaining: 4508874,
        calls: 1,
      },
      google: { spent: 0, reserved: 48, committed: 48, remaining: 1999952 },
    });
    expect(report.blocked_reasons).toEqual(
      expect.arrayContaining([
        "openai_unsettled_reservation",
        "google_unsettled_reservation",
        "google_upstream_outcome_unknown",
      ]),
    );
    expect(report.paid_execution_blocked).toBe(true);
    expect([pin(first), pin(second)]).toEqual(sources);
  });

  it("keeps a provider-only hard stop even when a later file omits it", () => {
    gemini(first, true);
    const a = alter(first, (state) => {
      state.global_hard_stop = createEmptyLedgerState().global_hard_stop;
    });
    nextRound();
    const report = audit(a, pin(second));
    expect(report.global_hard_stop).toEqual({
      stopped: true,
      source_provider: "gemini_live",
      reason: "invalid_usage_report",
    });
    expect(report.pools.google.spent).toBe(65102);
    expect(report.paid_execution_blocked).toBe(true);
  });

  it("never borrows across pools or reopens a smaller cap", () => {
    trial(first);
    gemini(first);
    nextRound();
    const b = alter(second, (state) => {
      state.openai_realtime.cap_usd = 0.0032;
      state.google_shared.cap_usd = 0.005103;
    });
    const report = audit(pin(first), b);
    expect(report.pools.openai.remaining).toBe(0);
    expect(report.pools.google.remaining).toBe(1);
    expect(report.blocked_reasons).toContain("openai_cap_reached");
    expect(report.blocked_reasons).not.toContain("google_cap_reached");
    expect(report.paid_execution_blocked).toBe(true);
  });

  it.each(["openai_realtime", "google_shared"])(
    "rejects %s cap increases and caps exceeding the existing ceiling",
    (pool) => {
      const a = alter(first, (state) => {
        state[pool].cap_usd = 1;
      });
      nextRound();
      reject([a, pin(second)], /cap_increase/);
      reject(
        [
          alter(first, (state) => {
            state[pool].cap_usd = 5.000001;
          }),
        ],
        /ledger_invalid_(openai|google)_section/,
      );
    },
  );

  it("blocks a Google cap reached entirely by a pending Maps request", () => {
    alter(first, (state) => {
      state.google_shared.cap_usd = 0.005;
    });
    const google =
      createPersistentLedgerHandle(first).createGoogleSharedLedger();
    expect(google.reserveMaps({ sku: "geocode" }).ok).toBe(true);
    const report = audit(pin(first));
    expect(report.pools.google).toMatchObject({
      spent: 0,
      reserved: 5000,
      remaining: 0,
    });
    expect(report.blocked_reasons).toContain("google_cap_reached");
    expect(report.paid_execution_blocked).toBe(true);
  });

  it("catches overlapping reservations above the cap even when both were later released", () => {
    const google =
      createPersistentLedgerHandle(first).createGoogleSharedLedger();
    const maps = google.reserveMaps({ sku: "geocode" });
    const tts = google.reserveTts({ chars: 3 });
    google.releaseReservation(maps.reservationId);
    google.releaseReservation(tts.reservationId);
    const inconsistent = alter(first, (state) => {
      state.google_shared.cap_usd = 0.005047;
    });
    reject([inconsistent], /cap_exceeded/);
  });

  it("includes a prior unpaid hold in the next round's peak commitment", () => {
    const a = createPersistentLedgerHandle(first).createGoogleSharedLedger();
    a.reserveMaps({ sku: "geocode" });
    nextRound();
    const b = createPersistentLedgerHandle(second).createGoogleSharedLedger();
    b.releaseReservation(b.reserveTts({ chars: 3 }).reservationId);
    const source = alter(second, (state) => {
      state.google_shared.cap_usd = 0.005047;
    });
    reject([pin(first), source], /prior_hold_exceeds_cap/);
  });

  it("rejects missing pins, changed bytes, unsupported schemas and a sub-micro amount lost by JSON.parse", () => {
    reject([], /missing_sources/);
    const source = pin(first);
    reject([{ ...source, sha256: "" }], /invalid_sha256/);
    writeFileSync(first, readFileSync(first, "utf8") + " ");
    reject([source], /source_sha256_mismatch/);
    const original = readFileSync(first, "utf8");
    writeFileSync(
      first,
      original.replace('"cap_usd": 5', '"cap_usd": 5.0000000000000001'),
    );
    reject([pin(first)], /invalid_usd_precision/);
    writeFileSync(first, original.replace('"1.0.0"', '"2.0.0"'));
    reject([pin(first)], /ledger_unsupported_schema/);
  });

  it("counts a higher OpenAI opening once and preserves both stops across three rounds", () => {
    const meter = openAi(first);
    meter.beginCall("C");
    meter.recordProviderObservation("C", {
      provider: "openai_realtime",
      kind: "provider_error",
      error_code: "response_cancel_not_active",
      response_failed: true,
    });
    meter.endCall("C");
    nextRound();
    // The legacy opening includes a second conservative charge of 475136.
    alter(second, (state) => {
      state.entries[0].openai_spent_usd = 0.950272;
      state.openai_realtime.spent_usd = 0.950272;
    });
    trial(second);
    const third = path.join(dir, "third.json");
    nextRound(second, third);
    gemini(third, true);

    const sources = [first, second, third].map(pin);
    const report = audit(...sources);
    expect(report.opening_adjustments).toEqual([
      { round: 2, pool: "openai", difference: 475136 },
    ]);
    expect(report.pools.openai).toMatchObject({
      spent: 953472,
      remaining: 4046528,
      calls: 2,
    });
    expect(report.pools.google.spent).toBe(65102);
    expect(report.global_hard_stop.reason).toBe(
      "provider_error:response_cancel_not_active",
    );
    expect(report.blocked_reasons).toEqual(
      expect.arrayContaining([
        "provider_error:response_cancel_not_active",
        "openai_opening_exceeds_prior_spend",
        "invalid_usage_report",
      ]),
    );
    expect(report.paid_execution_blocked).toBe(true);
    expect(report.approval_inherited).toBe(false);
    expect([first, second, third].map(pin)).toEqual(sources);
  });

  it("refuses an OpenAI opening one micro below the prior balance", () => {
    trial(first);
    nextRound();
    const b = alter(second, (state) => {
      state.entries[0].openai_spent_usd = 0.003199;
      state.openai_realtime.spent_usd = 0.003199;
    });
    reject([pin(first), b], /prior_spend_mismatch/);
  });

  it.each([
    [0.005101, 0.000053],
    [0.005103, 0.000055],
  ])(
    "refuses a Google opening of %s when the prior balance is 0.005102",
    (opening, vertex) => {
      gemini(first);
      nextRound();
      const b = alter(second, (state) => {
        state.entries[0].google_spent_usd = opening;
        state.google_shared.vertex_spent_usd = vertex;
      });
      reject([pin(first), b], /prior_spend_mismatch/);
    },
  );

  it("rejects a falsified Google service split even when both pool totals and carried hash agree", () => {
    gemini(first);
    nextRound();
    const b = alter(second, (state) => {
      state.google_shared.tts_chars_total = 4;
      state.google_shared.tts_spent_usd = 0.000064;
      state.google_shared.vertex_spent_usd = 0.000038;
    });
    reject([pin(first), b], /google_breakdown_mismatch/);
  });

  it("refuses an inherited trial record with no corresponding new call", () => {
    trial(first);
    nextRound();
    const b = alter(second, (state) => {
      state.openai_realtime.trial_call =
        loadLedgerFile(first).openai_realtime.trial_call;
    });
    reject([pin(first), b], /trial_verification_mismatch/);
  });

  it("rejects edits to settled charges, running totals, calls, stop state, reservations and usage evidence", () => {
    trial(first);
    gemini(first, true);
    const original = readFileSync(first);
    function invalid(
      mutate: (state: ReturnType<typeof loadLedgerFile>) => void,
      error: RegExp,
    ) {
      writeFileSync(first, original);
      reject([alter(first, mutate)], error);
    }
    invalid(
      (s) => (s.entries[1].charged_usd = 0.003201),
      /running_spend_mismatch/,
    );
    invalid(
      (s) => (s.entries[1].charged_usd = 0.0032001),
      /invalid_usd_precision/,
    );
    invalid(
      (s) => (s.entries[1].spent_usd_total = 0.003199),
      /running_spend_mismatch/,
    );
    invalid(
      (s) => (s.entries.at(-1).google_total_spent_usd = 0.065101),
      /running_spend_mismatch/,
    );
    invalid(
      (s) => (s.entries.at(-2).charged_upper_bound_usd = 0.1),
      /upper_bound/,
    );
    invalid((s) => s.entries.push(s.entries.at(-1)), /unmatched_call/);
    invalid(
      (s) => (s.entries[5].reservation_id = "unknown"),
      /unmatched_google_reservation/,
    );
    invalid(
      (s) => (s.entries[2].event = "unknown"),
      /unsupported_ledger_event/,
    );
    invalid((s) => (s.openai_realtime.spent_usd = 0), /settled_spend_mismatch/);
    invalid(
      (s) => (s.openai_realtime.trial_call.spent_usd = 0),
      /trial_settlement_mismatch/,
    );
    invalid((s) => (s.openai_realtime.calls_dialed = 0), /call_count_mismatch/);
    invalid((s) => (s.google_shared.calls_dialed = 2), /call_count_mismatch/);
    invalid(
      (s) => (s.google_shared.maps_request_count = 0),
      /maps_breakdown_mismatch/,
    );
    invalid(
      (s) => (s.google_shared.tts_request_count = 0),
      /google_breakdown_mismatch/,
    );
    invalid(
      (s) => (s.google_shared.unsettled_reserved_usd = 0.000001),
      /unsettled_reservation_mismatch/,
    );
    invalid((s) => {
      s.global_hard_stop = createEmptyLedgerState().global_hard_stop;
      s.google_shared.stopped = false;
      s.google_shared.stop_reason = null;
    }, /missing_usage_hard_stop/);
  });
});

// No inherited environment, approval file, or credentials. Limit file access
// to the implementation, synthetic receipts and one brand new output path.
function cli(script: string, args: string[], writable = false) {
  return spawnSync(
    process.execPath,
    [
      "--permission",
      `--allow-fs-read=${path.resolve("tools")}`,
      `--allow-fs-read=${dir}`,
      ...(writable ? [`--allow-fs-write=${output}`] : []),
      script,
      ...args,
    ],
    { timeout: 5000, env: {}, encoding: "utf8" },
  );
}

describe("offline CLI and executor boundary", () => {
  const tool = "tools/voice-comparison-ledger/carry-forward.mjs";
  it("replays two pinned files without source writes and the executor refuses the result before authorization", () => {
    trial(first);
    nextRound();
    trial(second);
    gemini(second, true);
    const sources = [pin(first), pin(second)];
    const args = [
      ...sources.map((s) => `--source=${s.sha256}:${s.path}`),
      `--output=${output}`,
    ];
    const run = cli(tool, args, true);
    expect(run.status, run.stderr).toBe(0);
    const receipt = pin(output);
    expect(
      JSON.parse(readFileSync(output, "utf8")).global_hard_stop.reason,
    ).toBe("invalid_usage_report");
    const repeat = cli(tool, args, true);
    expect(repeat.status).toBe(1);
    expect(repeat.stderr).toContain("EEXIST");

    // Exercise the real unarmed gate. It cannot load the audit as a ledger
    // or use historical trial verification from the audit.
    const gate = cli("tools/voice-provider-comparison/cli.mjs", [
      "--mode=live",
      "--stage=full",
      `--ledger-file=${output}`,
    ]);
    expect(gate.status, gate.stderr).toBe(2);
    expect(JSON.parse(gate.stderr)).toMatchObject({
      error: "paid_execution_blocked",
      reasons: expect.arrayContaining([
        "persistent_ledger_not_loaded",
        "openai_trial_verification_required",
        "user_consent_not_recorded",
        expect.stringMatching(/^ledger_unsupported_schema:/),
      ]),
    });
    expect(pin(output)).toEqual(receipt);
    expect([pin(first), pin(second)]).toEqual(sources);
    expect(readdirSync(dir).sort()).toEqual([
      "audit.json",
      "first.json",
      "second.json",
    ]);
  });

  it("refuses to overwrite a source through the same name or a symlink", () => {
    const source = pin(first);
    expect(() =>
      writeCarryForwardAudit({ sources: [source], output: first }),
    ).toThrow(/EEXIST/);
    symlinkSync(first, output);
    expect(() => audit(source)).toThrow(/EEXIST/);
    expect(pin(first)).toEqual(source);
  });

  it("rejects unknown switches and never reads a consent file", () => {
    const result = cli(
      tool,
      [
        `--source=${pin(first).sha256}:${first}`,
        `--output=${output}`,
        "--consent-file=not-an-input",
      ],
      true,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ERR_PARSE_ARGS_UNKNOWN_OPTION");
    expect(existsSync(output)).toBe(false);
  });
});
