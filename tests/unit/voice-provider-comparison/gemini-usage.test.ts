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
  installUsageObserverOnTransportFactory,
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
    [
      "total omitted, explicit zero response",
      { promptTokenCount: 10, responseTokenCount: 0 },
      30,
    ],
    [
      "Vertex total omitted",
      { promptTokenCount: 10, candidatesTokenCount: 2, ...extras },
      150,
    ],
    ["partial with extras", { totalTokenCount: 12, ...extras }, 240],
    [
      "prompt and extras",
      { promptTokenCount: 10, totalTokenCount: 12, ...extras },
      150,
    ],
    ["Live thoughts outside total", { ...base, thoughtsTokenCount: 3 }, 90],
    [
      "Live tools outside total",
      {
        ...base,
        toolUsePromptTokenCount: 5,
        toolUsePromptTokensDetails: [{ tokenCount: 4 }],
      },
      114,
    ],
    [
      "omitted modality",
      { ...base, responseTokensDetails: [{ tokenCount: 1 }] },
      54,
    ],
    [
      "partial text detail",
      {
        ...base,
        promptTokensDetails: [
          { modality: "TEXT", tokenCount: 4 },
          { modality: "AUDIO" },
        ],
      },
      44,
    ],
    [
      "missing prompt even with cached detail",
      {
        totalTokenCount: 12,
        cachedContentTokenCount: 2,
        cacheTokensDetails: [{ modality: "TEXT", tokenCount: 2 }],
      },
      144,
    ],
    ["uncategorized remainder", { ...base, totalTokenCount: 14 }, 78],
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
    expect(usage.input_tokens + usage.output_tokens).toBe(usage.total_tokens);
    expect(computeUsageCostUsd(provider, usage)).toBe(micros / 1e6);
    expect(
      computeUsageCostUsd(provider, usage, undefined, "gemini-3.8-live"),
    ).toBeGreaterThanOrEqual(micros / 1e6);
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

  it("keeps only numeric counts and the failing index even without the preload", () => {
    const metadata = {
      ...base,
      responseTokensDetails: [
        { modality: "AUDIO", tokenCount: 1 },
        { tokenCount: -3, transcript: "private-synthetic-data" },
      ],
      cacheTokensDetails: [23154, 11936],
      authorization: "private-synthetic-data",
    };
    const meter = new CostMeter({ provider, modelId, capUsd: 2 });
    meter.beginCall("C");
    meter.recordUsageEvent("C", metadata);
    const [rejection] = meter.endCall("C").callSummary.usage_rejections;
    expect(rejection).toMatchObject({
      failed_check: "invalid_token_count",
      field: "responseTokensDetails",
      index: 1,
      fields: {
        responseTokensDetails: {
          entries: [
            { tokenCount: { value: 1 } },
            { tokenCount: { value: -3 }, modality: { present: false } },
          ],
        },
      },
    });
    expect(JSON.stringify(rejection)).not.toMatch(
      /private-synthetic-data|AUDIO|23154|11936/,
    );
    const obs = extractGeminiUsageObservation({ usageMetadata: metadata });
    expect(JSON.stringify(obs)).not.toMatch(
      /private-synthetic-data|23154|11936/,
    );
  });

  it.each([
    [null, "expected_object", "usageMetadata"],
    ["private-synthetic-data", "expected_object", "usageMetadata"],
    [[], "expected_object", "usageMetadata"],
    [{}, "insufficient_counts", "totalTokenCount"],
    [{ promptTokenCount: 10 }, "insufficient_counts", "totalTokenCount"],
    [{ responseTokenCount: 2 }, "insufficient_counts", "totalTokenCount"],
    [
      { ...base, totalTokenCount: 0 },
      "expected_positive_total",
      "totalTokenCount",
    ],
    [
      { promptTokenCount: 0, responseTokenCount: 0 },
      "expected_positive_total",
      "totalTokenCount",
    ],
    [
      { ...base, totalTokenCount: "12" },
      "expected_nonnegative_integer",
      "totalTokenCount",
    ],
    [
      { ...base, promptTokenCount: -1 },
      "expected_nonnegative_integer",
      "promptTokenCount",
    ],
    [
      { ...base, responseTokenCount: 1.5 },
      "expected_nonnegative_integer",
      "responseTokenCount",
    ],
    [
      { ...base, thoughtsTokenCount: null },
      "expected_nonnegative_integer",
      "thoughtsTokenCount",
    ],
    [
      { ...base, toolUsePromptTokenCount: false },
      "expected_nonnegative_integer",
      "toolUsePromptTokenCount",
    ],
    [
      { ...base, candidatesTokenCount: 1 },
      "conflicting_output_counts",
      "candidatesTokenCount",
    ],
    [
      { ...base, ...extras, totalTokenCount: 15 },
      "inconsistent_extra_counts",
      "totalTokenCount",
    ],
    [
      {
        promptTokenCount: 10,
        candidatesTokenCount: 2,
        totalTokenCount: 12,
        ...extras,
      },
      "inconsistent_extra_counts",
      "totalTokenCount",
    ],
    [
      { ...base, cachedContentTokenCount: 11 },
      "cache_exceeds_prompt",
      "cachedContentTokenCount",
    ],
    [
      { ...base, promptTokensDetails: {} },
      "expected_array",
      "promptTokensDetails",
    ],
    [
      { ...base, promptTokensDetails: [null] },
      "expected_detail_object",
      "promptTokensDetails",
    ],
    [
      { ...base, promptTokensDetails: [{}] },
      "empty_detail",
      "promptTokensDetails",
    ],
    [
      { ...base, responseTokensDetails: [{ tokenCount: -1 }] },
      "invalid_token_count",
      "responseTokensDetails",
    ],
    [
      {
        ...base,
        candidatesTokensDetails: [{ modality: "private-synthetic-data" }],
      },
      "invalid_modality",
      "candidatesTokensDetails",
    ],
    [
      { ...base, promptTokensDetails: [{ modality: "IMAGE", tokenCount: 11 }] },
      "details_exceed_count",
      "promptTokensDetails",
    ],
    [
      { ...base, responseTokensDetails: [{ tokenCount: 3 }] },
      "details_exceed_count",
      "responseTokensDetails",
    ],
    [
      { totalTokenCount: 5, responseTokensDetails: [{ tokenCount: 6 }] },
      "details_exceed_count",
      "responseTokensDetails",
    ],
    [
      {
        ...base,
        cacheTokensDetails: [{ tokenCount: 2 }],
        cachedContentTokenCount: 1,
      },
      "details_exceed_count",
      "cacheTokensDetails",
    ],
    [
      { ...base, toolUsePromptTokensDetails: [{ tokenCount: 1 }] },
      "missing_tool_count",
      "toolUsePromptTokenCount",
    ],
    [
      {
        ...base,
        toolUsePromptTokenCount: 1,
        toolUsePromptTokensDetails: [{ tokenCount: 2 }],
      },
      "details_exceed_count",
      "toolUsePromptTokensDetails",
    ],
    [
      {
        ...base,
        responseTokensDetails: [{ tokenCount: 2 }],
        candidatesTokensDetails: [{ tokenCount: 1 }],
      },
      "conflicting_output_details",
      "candidatesTokensDetails",
    ],
    [
      { totalTokenCount: Number.MAX_SAFE_INTEGER + 1 },
      "expected_nonnegative_integer",
      "totalTokenCount",
    ],
    [
      { promptTokenCount: Number.MAX_SAFE_INTEGER, responseTokenCount: 1 },
      "expected_positive_total",
      "totalTokenCount",
    ],
  ] as const)(
    "rejects %j immediately (%s on %s)",
    (metadata, failed_check, field) => {
      expect(parseGeminiUsagePayload(metadata)).toBeNull();
      const meter = new CostMeter({ provider, modelId, capUsd: 2 });
      const hangups: string[] = [];
      meter.beginCall("C", {
        onForceHangup: (reason: string) => hangups.push(reason),
      });
      const obs = extractGeminiUsageObservation({ usageMetadata: metadata });
      const result = meter.recordProviderObservation(
        "C",
        JSON.parse(JSON.stringify(obs)),
      );
      expect(hangups).toEqual(["invalid_usage_report"]);
      expect(result).toMatchObject({
        ok: false,
        hangup: true,
        charged_upper_bound_usd: 0.06,
      });
      expect(meter.spentUsd).toBe(0.06);
      const end = meter.endCall("C");
      expect(end.callSummary.usage_rejections).toMatchObject([
        { failed_check, field },
      ]);
      expect(meter.canStartNextCall("C2").allowed).toBe(false);
      expect(JSON.stringify(meter.getSummary())).not.toContain(
        "private-synthetic-data",
      );
    },
  );

  it.each([
    "turnComplete",
    "close",
    "next usage",
    "separate generationComplete",
  ])("charges periodic usage without covering later output on %s", (finish) => {
    const meter = new CostMeter({ provider, modelId, capUsd: 2 });
    meter.beginCall("C");
    const socket = new EventTarget();
    const mod: {
      createHostedNativeVoiceTransportFactory: (
        target: unknown,
      ) => () => EventTarget;
    } = {
      createHostedNativeVoiceTransportFactory: () => () => socket,
    };
    const restore = installUsageObserverOnTransportFactory({
      hostedWebsocketModule: mod,
      report: (obs: unknown) => meter.recordProviderObservation("C", obs),
    });
    const emit = (frame: unknown) =>
      socket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    try {
      mod.createHostedNativeVoiceTransportFactory({ provider: "gemini" })();
      socket.dispatchEvent(new Event("open"));
      emit({ usageMetadata: { totalTokenCount: 12 } });
      emit({ serverContent: { modelTurn: { parts: [] } } });
      const covered =
        finish === "next usage" || finish === "separate generationComplete";
      if (covered) emit({ usageMetadata: base });
      if (finish === "separate generationComplete") {
        emit({ serverContent: { generationComplete: true } });
      }
      if (finish !== "close") emit({ serverContent: { turnComplete: true } });
      socket.dispatchEvent(new Event("close"));
      const end = meter.endCall("C");
      expect(end.ok).toBe(covered);
      expect(end.callSummary.usage_event_count).toBe(covered ? 2 : 1);
      expect(meter.spentUsd).toBe(covered ? 0.000198 : 0.060144);
    } finally {
      restore();
    }
  });

  it("enforces the shared budget on partial receipts", () => {
    const meter = new CostMeter({ provider, modelId, capUsd: 2 });
    meter.beginCall("C");
    const result = meter.recordUsageEvent("C", { totalTokenCount: 170000 });
    expect(result).toMatchObject({
      ok: false,
      hangup: true,
      event_cost_usd: 2.04,
    });
    expect(meter.stopped).toBe(true);
    expect(meter.endCall("C").ok).toBe(false);
    expect(meter.canStartNextCall("C2").allowed).toBe(false);
  });
});
