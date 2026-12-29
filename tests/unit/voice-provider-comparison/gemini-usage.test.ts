import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPersistentLedgerHandle,
  initLedgerFile,
  loadLedgerFile,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/ledger-store.mjs";
import {
  handleWorkerUsageIpcMessage,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/live-driver.mjs";
import {
  CostMeter,
  computeUsageCostUsd,
  parseGeminiUsagePayload,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/pricing-and-budget.mjs";
import {
  extractGeminiUsageObservation,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/provider-usage-preload.mjs";
import {
  buildSameConditionDescriptor,
  buildSideBySideComparisonReport,
  // @ts-expect-error -- untyped harness module
} from "../../../tools/voice-provider-comparison/scenarios.mjs";

const provider = "gemini_live";
const modelId = "gemini-live-2.5-flash-native-audio";
const base = {
  promptTokenCount: 10,
  responseTokenCount: 2,
  totalTokenCount: 12,
};
const extras = { thoughtsTokenCount: 3, toolUsePromptTokenCount: 5 };

describe("Gemini Live usage receipts (offline)", () => {
  it("persists the rejected third receipt at hangup and in the final report", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gemini-usage-"));
    try {
      const file = path.join(dir, "ledger.json");
      initLedgerFile(file);
      const handle = createPersistentLedgerHandle(file);
      const meter = handle.createProviderCostMeter({ provider, modelId });
      const hangups: string[] = [];
      expect(
        meter.beginCall("C", {
          onForceHangup: (reason: string) => hangups.push(reason),
        }).ok,
      ).toBe(true);
      const marker = "private-synthetic-data";
      const send = (usageMetadata: unknown) => {
        const wire = JSON.stringify(
          extractGeminiUsageObservation({
            usageMetadata,
            transcript: marker,
            raw_audio: marker,
          }),
        );
        handleWorkerUsageIpcMessage(null, JSON.parse(wire), {
          recordObservation: (obs: unknown) =>
            meter.recordProviderObservation("C", obs),
        });
        return wire;
      };
      send(base);
      send(base);
      const wire = send({
        ...base,
        responseTokenCount: 4,
        thoughtsTokenCount: 1,
        promptTokensDetails: [
          { modality: "TEXT", tokenCount: 6, transcript: marker },
        ],
        [marker]: 42,
        authorization: marker,
      });
      expect(hangups).toEqual(["invalid_usage_report"]);
      const beforeEnd = loadLedgerFile(file);
      expect(beforeEnd.global_hard_stop.stopped).toBe(true);
      expect(beforeEnd.google_shared.vertex_spent_usd).toBeCloseTo(0.060108, 7);
      const end = meter.endCall("C");
      expect(end.callSummary.usage_event_count).toBe(2);
      expect(end.callSummary.upper_bound_charged_usd).toBe(0.06);
      expect(
        createPersistentLedgerHandle(file).getGlobalHardStop().stopped,
      ).toBe(true);
      expect(meter.canStartNextCall("C2").allowed).toBe(false);
      const condition = buildSameConditionDescriptor({
        candidateSha: "a".repeat(40),
        audioPackSha256: "b".repeat(64),
        initialDbStateSha256: "c".repeat(64),
      });
      const report = buildSideBySideComparisonReport({
        condition,
        runsByProvider: {
          [provider]: {
            condition,
            model_id: modelId,
            scenarios: [],
            cost_ledger: meter.getSummary(),
          },
        },
        knownSecrets: [marker],
      });
      const call = report.providers.gemini_live.cost_ledger.calls[0];
      expect(call.usage_rejections).toHaveLength(1);
      const [rejection] = call.usage_rejections;
      expect(rejection).toMatchObject({
        failed_check: "prompt_plus_response_exceeds_total",
        field: "totalTokenCount",
        provider_cause: "unknown",
        fields: {
          promptTokenCount: { present: true, type: "number", value: 10 },
          responseTokenCount: { present: true, type: "number", value: 4 },
          candidatesTokenCount: { present: false },
          thoughtsTokenCount: { value: 1 },
          totalTokenCount: { value: 12 },
          promptTokensDetails: {
            type: "array",
            entries: [{ tokenCount: { value: 6 } }],
          },
        },
      });
      expect(beforeEnd.entries.at(-1)).toMatchObject({
        event: "gemini:invalid_usage_report",
        call_id: "C",
        usage_rejection: rejection,
        charged_upper_bound_usd: 0.06,
      });
      expect(
        JSON.stringify([wire, loadLedgerFile(file), report]),
      ).not.toContain(marker);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["Live total excludes thoughts and tools", { ...base, ...extras }, 150],
    [
      "SDK total includes thoughts and tools",
      { ...base, ...extras, totalTokenCount: 20 },
      150,
    ],
    ["total only", { totalTokenCount: 12 }, 144],
    ["prompt omitted", { responseTokenCount: 2, totalTokenCount: 12 }, 144],
    [
      "total omitted, both counts present",
      { promptTokenCount: 10, responseTokenCount: 2, ...extras },
      150,
    ],
    ["response omitted", { promptTokenCount: 10, totalTokenCount: 12 }, 54],
    [
      "detail count omitted",
      { ...base, promptTokensDetails: [{ modality: "TEXT" }] },
      54,
    ],
  ] as const)("prices %s conservatively", (_, metadata, micros) => {
    const obs = extractGeminiUsageObservation({ usageMetadata: metadata });
    const usage = parseGeminiUsagePayload(
      JSON.parse(JSON.stringify(obs)).usage,
    );
    expect(usage).not.toBeNull();
    expect(computeUsageCostUsd(provider, usage)).toBe(micros / 1e6);
  });

  it("stops on malformed details without passing through arbitrary IPC strings", () => {
    const marker = "private-synthetic-data";
    const obs = extractGeminiUsageObservation({
      usageMetadata: {
        ...base,
        promptTokensDetails: [null, { modality: marker, tokenCount: marker }],
        cachedContentTokenCount: { [marker]: 9 },
      },
    });
    const wire = JSON.stringify(obs);
    expect(wire).not.toContain(marker);
    const meter = new CostMeter({ provider, modelId, capUsd: 2 });
    meter.beginCall("C");
    const result = meter.recordProviderObservation("C", JSON.parse(wire));
    const end = meter.endCall("C");
    expect(result).toMatchObject({
      hangup: true,
      reason: "invalid_usage_report",
      charged_upper_bound_usd: 0.06,
    });
    expect(end.callSummary.usage_rejections[0].fields).toMatchObject({
      cachedContentTokenCount: { type: "object" },
      promptTokensDetails: {
        entries: [
          { type: "null" },
          { modality: { type: "string" }, tokenCount: { type: "string" } },
        ],
      },
    });
    expect(JSON.stringify(meter.getSummary())).not.toContain(marker);
  });
});
