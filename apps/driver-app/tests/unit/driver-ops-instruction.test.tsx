import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ActionReceipt,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  UiRefreshMetadata,
  UnifiedDriverTaskView,
} from "@drts/contracts";

vi.mock("react-native", () => {
  const primitives = Object.fromEntries(
    [
      "ActivityIndicator",
      "Pressable",
      "ScrollView",
      "Text",
      "TextInput",
      "View",
      "KeyboardAvoidingView",
    ].map((name) => [name, name]),
  );
  return {
    ...primitives,
    Platform: {
      OS: "ios",
      select: (value: Record<string, unknown>) => value.ios ?? value.default,
    },
    StyleSheet: {
      create: <T extends Record<string, unknown>>(styles: T) => styles,
      flatten: (value: unknown) => value,
    },
  };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

import {
  DriverActionReceiptBanner,
  DriverMatchingSuppressionBanner,
  DriverOpsInstructionList,
  DriverRefreshMetadataBar,
  getAuthorizedTaskActionDescriptor,
  isForwardedTaskActionAuthorized,
  resolveEffectiveRefreshMetadata,
} from "../../components/ops-instruction/driver-ops-instruction";
import {
  DRIVER_JOBS_CACHE_STALE_AFTER_MS,
  buildCachedJobsRefreshMetadata,
} from "../../lib/driver-jobs-cache";
import { commitDriverLocale, resetDriverLocale } from "../../lib/driver-locale";

interface RenderedTreeHandle {
  toJSON(): unknown;
  unmount(): void;
  root: {
    findAllByType(type: unknown): Array<{
      props: {
        disabled?: boolean;
        onPress?: () => void;
      };
    }>;
  };
}

function asRenderedTree(renderer: ReturnType<typeof create>): RenderedTreeHandle {
  return renderer as unknown as RenderedTreeHandle;
}

function collectText(renderer: ReturnType<typeof create>): string {
  const parts: string[] = [];
  const visit = (node: unknown) => {
    if (typeof node === "string" || typeof node === "number") {
      parts.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node && typeof node === "object" && "children" in node) {
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(visit);
    }
  };
  visit(asRenderedTree(renderer).toJSON());
  return parts.join(" ");
}

describe("Driver App Ops Instruction, Suppression, ActionReceipt & Refresh Metadata", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetDriverLocale();
    vi.restoreAllMocks();
  });

  it("rejects forwarded actions when backend ResourceActionDescriptor is missing or disabled", () => {
    const missingDescriptorTask: Pick<
      UnifiedDriverTaskView,
      "orderDomain" | "availableActions"
    > = {
      orderDomain: "forwarded",
      availableActions: undefined,
    };
    expect(isForwardedTaskActionAuthorized(null, "accept")).toBe(false);
    expect(isForwardedTaskActionAuthorized(missingDescriptorTask, "accept")).toBe(
      false,
    );
    expect(isForwardedTaskActionAuthorized(missingDescriptorTask, "reject")).toBe(
      false,
    );

    const disabledTask: Pick<
      UnifiedDriverTaskView,
      "orderDomain" | "availableActions"
    > = {
      orderDomain: "forwarded",
      availableActions: [
        {
          action: "accept",
          enabled: false,
          disabledReasonCode: "MATCHING_SUPPRESSED",
          riskLevel: "low",
        },
        {
          action: "reject",
          enabled: true,
          riskLevel: "medium",
        },
      ],
    };
    expect(isForwardedTaskActionAuthorized(disabledTask, "accept")).toBe(false);
    expect(isForwardedTaskActionAuthorized(disabledTask, "reject")).toBe(true);
    expect(isForwardedTaskActionAuthorized(disabledTask, "start")).toBe(false);
    expect(isForwardedTaskActionAuthorized(disabledTask, "complete")).toBe(false);
    expect(getAuthorizedTaskActionDescriptor(disabledTask, "accept")?.disabledReasonCode).toBe(
      "MATCHING_SUPPRESSED",
    );
  });

  it("renders DriverMatchingSuppressionBanner as strictly read-only without driver lift affordances", async () => {
    const suppressions: DriverMatchingSuppression[] = [
      {
        suppressionId: "incident:INC-000101",
        driverId: "drv-ui-1",
        platformCode: null,
        reason: "incident_hold",
        reasonMessage: "Active incident review",
        status: "active",
        createdAt: "2026-12-14T01:00:00.000Z",
        releasedAt: null,
        createdByActorId: "ops-01",
        expiresAt: "2026-12-15T01:00:00.000Z",
        releaseAction: null,
        auditId: "aud-101",
      },
    ];

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(DriverMatchingSuppressionBanner, { suppressions }),
      );
    });

    const text = collectText(renderer);
    expect(text).toContain("incident_hold");
    expect(text).toContain("Active incident review");
    expect(text).toContain("aud-101");
    expect(asRenderedTree(renderer).root.findAllByType("Pressable")).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it("renders DriverOpsInstructionList and invokes callback only for enabled backend actions", async () => {
    const onActionPress = vi.fn();
    const instructions: DriverOpsInstruction[] = [
      {
        instructionId: "inst:platform:drv-ui-1:uber:reauth_required",
        kind: "reauth_required",
        severity: "warning",
        title: "Re-authentication required (uber)",
        message: "Sign in to Uber before receiving offers.",
        driverId: "drv-ui-1",
        platformCode: "uber",
        effectiveAt: "2026-12-14T01:00:00.000Z",
        availableActions: [
          { action: "reauth", enabled: true, riskLevel: "medium" },
          { action: "go_online", enabled: false, riskLevel: "low" },
        ],
      },
    ];

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(DriverOpsInstructionList, {
          instructions,
          onActionPress,
        }),
      );
    });

    const text = collectText(renderer);
    expect(text).toContain("Re-authentication required (uber)");
    expect(text).toContain("reauth_required");

    const buttons = asRenderedTree(renderer).root.findAllByType("Pressable");
    expect(buttons).toHaveLength(2);
    expect(buttons[1]?.props.disabled).toBe(true);

    act(() => {
      buttons[0]?.props.onPress?.();
    });
    expect(onActionPress).toHaveBeenCalledTimes(1);
    expect(onActionPress).toHaveBeenCalledWith(
      instructions[0],
      instructions[0]!.availableActions[0],
    );
    act(() => renderer.unmount());
  });

  it("renders honest failed and completed ActionReceipts with audit IDs", async () => {
    const failedReceipt: ActionReceipt = {
      actionId: "act-fwd-lost-1",
      auditId: "aud-fwd-lost-1",
      resourceType: "forwarded_order",
      resourceId: "fwd-9",
      status: "failed",
      message: "Offer was already assigned to another driver.",
    };

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(DriverActionReceiptBanner, {
          receipt: failedReceipt,
        }),
      );
    });

    const text = collectText(renderer);
    expect(text).toContain("未成功");
    expect(text).toContain("act-fwd-lost-1");
    expect(text).toContain("aud-fwd-lost-1");
    expect(text).toContain("Offer was already assigned to another driver.");
    act(() => renderer.unmount());
  });

  it("derives stale UiRefreshMetadata for expired snapshots and offline job cache", async () => {
    const fetchedAt = "2026-12-14T00:00:00.000Z";
    const staleNowMs =
      Date.parse(fetchedAt) + DRIVER_JOBS_CACHE_STALE_AFTER_MS + 10_000;

    const cachedRefresh = buildCachedJobsRefreshMetadata(
      { fetchedAt },
      staleNowMs,
    );
    expect(cachedRefresh).toMatchObject({
      source: "cache",
      dataFreshness: "stale",
      staleAfterMs: DRIVER_JOBS_CACHE_STALE_AFTER_MS,
      lastSuccessfulRefreshAt: fetchedAt,
    });

    const effective = resolveEffectiveRefreshMetadata(
      {
        generatedAt: fetchedAt,
        staleAfterMs: 15_000,
        dataFreshness: "fresh",
        source: "live",
      },
      null,
      Date.parse(fetchedAt) + 30_000,
    );
    expect(effective.dataFreshness).toBe("stale");

    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(DriverRefreshMetadataBar, {
          refresh: cachedRefresh,
        }),
      );
    });
    expect(collectText(renderer)).toContain("已過期");
    act(() => renderer.unmount());
  });

  it("renders accurate bilingual source labels and auto-transitions fresh -> stale when staleAfterMs elapses (R5-I)", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-14T08:00:00.000Z");
    vi.setSystemTime(new Date(baseMs));

    const expectedZh: Array<[UiRefreshMetadata["source"], string]> = [
      ["live", "線上連線"],
      ["cache", "本機暫存"],
      ["sandbox", "模擬測試"],
      ["static", "固定設定"],
    ];
    const expectedEn: Array<[UiRefreshMetadata["source"], string]> = [
      ["live", "Live"],
      ["cache", "Cache"],
      ["sandbox", "Sandbox"],
      ["static", "Static"],
    ];
    const forbiddenLegacyTexts = [
      "答錯",
      "撤回申請",
      "平台回應前請勿開始行程",
      "每 15 秒自動更新",
    ];

    await commitDriverLocale("zh-TW", "drv-r5i-test");
    for (const [source, label] of expectedZh) {
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(
          React.createElement(DriverRefreshMetadataBar, {
            refresh: {
              generatedAt: new Date(baseMs).toISOString(),
              staleAfterMs: 30_000,
              dataFreshness: "fresh",
              source,
            },
          }),
        );
      });
      const text = collectText(renderer);
      expect(text).toContain(label);
      for (const bad of forbiddenLegacyTexts) {
        expect(text).not.toContain(bad);
      }
      act(() => renderer.unmount());
    }

    await commitDriverLocale("en", "drv-r5i-test");
    for (const [source, label] of expectedEn) {
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(
          React.createElement(DriverRefreshMetadataBar, {
            refresh: {
              generatedAt: new Date(baseMs).toISOString(),
              staleAfterMs: 30_000,
              dataFreshness: "fresh",
              source,
            },
          }),
        );
      });
      const text = collectText(renderer);
      expect(text).toContain(label);
      act(() => renderer.unmount());
    }

    await commitDriverLocale("zh-TW", "drv-r5i-test");
    let expiryRenderer!: ReturnType<typeof create>;
    await act(async () => {
      expiryRenderer = create(
        React.createElement(DriverRefreshMetadataBar, {
          refresh: {
            generatedAt: new Date(baseMs).toISOString(),
            staleAfterMs: 30_000,
            dataFreshness: "fresh",
            source: "live",
          },
        }),
      );
    });
    expect(collectText(expiryRenderer)).toContain("即時");
    expect(collectText(expiryRenderer)).not.toContain("已過期");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(collectText(expiryRenderer)).toContain("已過期");
    act(() => expiryRenderer.unmount());
  });
});
