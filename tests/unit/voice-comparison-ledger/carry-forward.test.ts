import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
function nextRound() {
  const prior = loadLedgerFile(first);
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
    prior_ledger_sha256: pin(first).sha256,
    openai_spent_usd: prior.openai_realtime.spent_usd,
    google_spent_usd: Number(
      (g.vertex_spent_usd + g.tts_spent_usd + g.maps_spent_usd).toFixed(6),
    ),
    note: "historical-only",
  });
  saveLedgerFile(second, state);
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

function gemini(file: string, invalid = false) {
  const handle = createPersistentLedgerHandle(file);
  const google = handle.createGoogleSharedLedger();
  const meter = handle.createProviderCostMeter({
    provider: "gemini_live",
    modelId: "gemini-live-2.5-flash-native-audio",
    googleLedger: google,
  });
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
