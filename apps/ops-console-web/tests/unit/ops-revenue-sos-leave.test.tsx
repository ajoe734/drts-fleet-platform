// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildOpsShellNav,
  isExternalServiceDemoNavVisible,
} from "../../lib/ops-shell-nav";
import {
  LEAVE_OPS_COPY,
  LEAVE_OPS_TRANSLATIONS,
  tLeave,
} from "../../app/leave/translations";
import {
  deriveCallbackSlaPresentation,
  deriveCohortMetricsPresentation,
} from "../../app/callcenter/callcenter-metrics-ledger";
import { LanguageProvider } from "../../lib/i18n";

const state = vi.hoisted(() => ({
  client: null as any,
}));

vi.mock("../../lib/api-client", () => ({
  getOpsClient: () => state.client,
  DEFAULT_OPS_ACTOR_ID: "ops-mounted",
  createOpsDispatchEventSource: () => ({
    addEventListener() {},
    close() {},
  }),
}));

vi.mock("@/lib/api-client", () => ({
  getOpsClient: () => state.client,
  DEFAULT_OPS_ACTOR_ID: "ops-mounted",
  createOpsDispatchEventSource: () => ({
    addEventListener() {},
    close() {},
  }),
}));

// The shared root vitest.config.ts resolves the generic "@" alias to a
// different app (tenant-console-web) when a package has no vitest config of
// its own, so any "@/lib/*" runtime import inside ops-console-web source
// resolves to the wrong module under this harness (webpack/Next.js resolve
// "@/*" correctly in the real app via tsconfig paths — this is a unit-test
// harness quirk only). Redirect it back to this app's own module, same
// workaround already used for "@/lib/i18n" in sos-locale-render.test.tsx.
vi.mock("@/lib/translations", async () => {
  return await import("../../lib/translations");
});

vi.mock("next/navigation", () => ({
  usePathname: () => "/sos",
  useParams: () => ({}),
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
  }),
}));

function LocaleHarness({ children }: { children: React.ReactNode }) {
  return <LanguageProvider defaultLocale="en">{children}</LanguageProvider>;
}

describe("buildOpsShellNav — SOS entry point and /demo dev/demo gating", () => {
  const originalDrtsEnv = process.env.DRTS_ENV;

  afterEach(() => {
    if (originalDrtsEnv === undefined) {
      delete process.env.DRTS_ENV;
    } else {
      process.env.DRTS_ENV = originalDrtsEnv;
    }
  });

  it("gap: SOS pages (board/trips/records/queue) have no main-nav entry point before the fix", () => {
    // Reproduces the reported gap directly against the production nav
    // builder: before this task's fix there was no "sos" key anywhere in
    // the main shell nav, so a user could only reach /sos/* via a deep
    // link, never by navigating the Ops Console.
    delete process.env.DRTS_ENV;
    const nav = buildOpsShellNav("en", []);
    const sosItem = nav.find((item) => item.key === "sos");
    expect(sosItem).toBeDefined();
    expect(sosItem?.href).toBe("/sos");
    expect(sosItem?.matchPaths).toContain("/sos");
    expect(sosItem?.label).toBe("SOS Emergencies");
  });

  it("includes the SOS nav entry in Traditional Chinese with a matching label", () => {
    delete process.env.DRTS_ENV;
    const nav = buildOpsShellNav("zh", []);
    const sosItem = nav.find((item) => item.key === "sos");
    expect(sosItem?.label).toBe("SOS 緊急事件");
  });

  it("gap: /demo is unconditionally present in every runtime tier before the fix", () => {
    for (const tier of [
      undefined,
      "production",
      "staging",
      "preview",
      "garbage-url/not-a-tier",
    ]) {
      if (tier === undefined) {
        delete process.env.DRTS_ENV;
      } else {
        process.env.DRTS_ENV = tier;
      }
      expect(isExternalServiceDemoNavVisible()).toBe(false);
      const nav = buildOpsShellNav("en", []);
      const demoItem = nav.find(
        (item) => item.key === "external-service-demo",
      );
      expect(demoItem).toBeUndefined();
    }
  });

  it("shows /demo only under development/test runtime tiers", () => {
    for (const tier of ["development", "dev", "test"]) {
      process.env.DRTS_ENV = tier;
      expect(isExternalServiceDemoNavVisible()).toBe(true);
      const nav = buildOpsShellNav("en", []);
      const demoItem = nav.find(
        (item) => item.key === "external-service-demo",
      );
      expect(demoItem).toBeDefined();
    }
  });
});

describe("SOS board/trips/records — fetch failure must render an error, not an empty table", () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  it("gap: SosBoardPage swallowed fetch errors into console.error and rendered an empty table before the fix", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const get = vi.fn(async () => {
      throw new Error("Simulated backend outage");
    });
    state.client = { get, post: vi.fn(), patch: vi.fn() };

    const { default: SosBoardPage } = await import("../../app/sos/board/page");
    render(
      <LocaleHarness>
        <SosBoardPage />
      </LocaleHarness>,
    );

    await screen.findByText(
      "The dispatch board could not be loaded. Check the backend connection.",
    );
    expect(screen.getByText("System error")).toBeTruthy();
    consoleError.mockRestore();
  });

  it("gap: SosTripsPage swallowed fetch errors and rendered an empty table before the fix", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const get = vi.fn(async () => {
      throw new Error("Simulated backend outage");
    });
    state.client = { get, post: vi.fn(), patch: vi.fn() };

    const { default: SosTripsPage } = await import("../../app/sos/trips/page");
    render(
      <LocaleHarness>
        <SosTripsPage />
      </LocaleHarness>,
    );

    await screen.findByText(
      "Trips could not be loaded. Check the backend connection.",
    );
    expect(screen.getByText("System error")).toBeTruthy();
    consoleError.mockRestore();
  });

  it("gap: SosRecordsPage swallowed fetch errors and rendered an empty table before the fix", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const get = vi.fn(async () => {
      throw new Error("Simulated backend outage");
    });
    state.client = { get, post: vi.fn(), patch: vi.fn() };

    const { default: SosRecordsPage } = await import(
      "../../app/sos/records/page"
    );
    render(
      <LocaleHarness>
        <SosRecordsPage />
      </LocaleHarness>,
    );

    await screen.findByText(
      "Operations records could not be loaded. Check the backend connection.",
    );
    expect(screen.getByText("System error")).toBeTruthy();
    consoleError.mockRestore();
  });

  it("clears the error banner once a retry succeeds", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    let fail = true;
    const get = vi.fn(async (path: string) => {
      if (fail) throw new Error("Simulated backend outage");
      if (path === "/api/audit") {
        return {
          items: [
            {
              auditId: "aud-1",
              actorId: "ops-1",
              actionName: "incident.acknowledged",
              resourceId: "inc-1",
              createdAt: "2026-07-20T10:01:00.000Z",
            },
          ],
        };
      }
      return { items: [] };
    });
    state.client = { get, post: vi.fn(), patch: vi.fn() };

    const { default: SosRecordsPage } = await import(
      "../../app/sos/records/page"
    );
    const view = render(
      <LocaleHarness>
        <SosRecordsPage />
      </LocaleHarness>,
    );
    await screen.findByText(
      "Operations records could not be loaded. Check the backend connection.",
    );

    fail = false;
    // The component only refetches on mount/SSE event; remount to simulate a
    // manual refresh and assert the banner clears once the fetch succeeds.
    view.unmount();
    render(
      <LocaleHarness>
        <SosRecordsPage />
      </LocaleHarness>,
    );
    await screen.findByText("incident.acknowledged");
    expect(
      screen.queryByText(
        "Operations records could not be loaded. Check the backend connection.",
      ),
    ).toBeNull();
    consoleError.mockRestore();
  });
});

describe("leave/translations.ts — tLeave is now locale-aware (SR-gap: was zh-only)", () => {
  it("gap: produces Traditional Chinese by default, matching historical behavior of the non-scoped call sites", () => {
    expect(tLeave("pageTitle")).toBe("請假審核 · Leave Requests");
    expect(LEAVE_OPS_COPY.pageTitle).toBe("請假審核 · Leave Requests");
  });

  it("produces full English copy when an English locale is passed", () => {
    expect(tLeave("pageTitle", "en")).toBe("Leave Requests");
    expect(tLeave("emptyRequestsTitle", "en")).toBe("No leave requests found");
    expect(tLeave("loadError", "en")).toBe(
      "Could not load leave data. Please reload.",
    );
    expect(tLeave("decisionApproved", "en")).toBe("Decision: Approved");
    expect(tLeave("shiftSuppressionTitle", "en")).toBe(
      "Shift linkage & dispatch eligibility suppression",
    );
  });

  it("produces Traditional Chinese when explicitly requested", () => {
    expect(tLeave("pageTitle", "zh")).toBe("請假審核 · Leave Requests");
    expect(tLeave("decisionApproved", "zh")).toBe("決策：已核准");
  });

  it("every zh key has a distinct, non-empty en translation", () => {
    for (const key of Object.keys(LEAVE_OPS_TRANSLATIONS.zh) as Array<
      keyof typeof LEAVE_OPS_TRANSLATIONS.zh
    >) {
      const enValue = LEAVE_OPS_TRANSLATIONS.en[key];
      expect(enValue).toBeTruthy();
      expect(enValue).not.toBe(LEAVE_OPS_TRANSLATIONS.zh[key]);
    }
  });
});

describe("callcenter-metrics-ledger.ts — cost/SLA labels are now locale-aware (SR-gap: embedded zh strings)", () => {
  it("gap: defaults to the historical embedded Chinese fallback strings when no locale is passed", () => {
    const pres = deriveCohortMetricsPresentation({
      windowStart: "2026-09-01T00:00:00Z",
      windowEnd: "2026-09-02T00:00:00Z",
      observationWindowClosed: false,
      totalRealIngress: 10,
      callsEnteredAi: 10,
      expressedBookingIntent: 10,
      validBookingIntakes: 8,
      immediateDispatchOrders: 8,
      driverAcceptedOrders: 0,
      transferCalls: 0,
      errorBookings: 0,
      totalCostTwd: 0,
    });
    expect(pres.costPerEffectiveIntakeFormatted).toBe("N/A (尚無成本資料)");
    expect(pres.costPerSuccessfulDispatchFormatted).toBe("待觀察窗口結算");
  });

  it("renders fully English cost-ledger labels when locale='en' is passed", () => {
    const pendingWindow = deriveCohortMetricsPresentation(
      {
        windowStart: "2026-09-01T00:00:00Z",
        windowEnd: "2026-09-02T00:00:00Z",
        observationWindowClosed: false,
        totalRealIngress: 10,
        callsEnteredAi: 10,
        expressedBookingIntent: 10,
        validBookingIntakes: 8,
        immediateDispatchOrders: 8,
        driverAcceptedOrders: 0,
        transferCalls: 0,
        errorBookings: 0,
        totalCostTwd: 0,
      },
      "en",
    );
    expect(pendingWindow.costPerEffectiveIntakeFormatted).toBe(
      "N/A (no cost data yet)",
    );
    expect(pendingWindow.costPerSuccessfulDispatchFormatted).toBe(
      "Pending observation window",
    );
    expect(pendingWindow.pendingReason).toContain(
      "Waiting for the fixed observation window to close",
    );

    const noIntakes = deriveCohortMetricsPresentation(
      {
        windowStart: "2026-09-01T00:00:00Z",
        windowEnd: "2026-09-02T00:00:00Z",
        observationWindowClosed: true,
        totalRealIngress: 10,
        callsEnteredAi: 10,
        expressedBookingIntent: 5,
        validBookingIntakes: 0,
        immediateDispatchOrders: 0,
        driverAcceptedOrders: 0,
        transferCalls: 5,
        errorBookings: 0,
        totalCostTwd: 250,
      },
      "en",
    );
    expect(noIntakes.costPerEffectiveIntakeFormatted).toBe(
      "N/A (no valid intakes)",
    );

    const noDispatch = deriveCohortMetricsPresentation(
      {
        windowStart: "2026-09-01T00:00:00Z",
        windowEnd: "2026-09-02T00:00:00Z",
        observationWindowClosed: true,
        totalRealIngress: 10,
        callsEnteredAi: 10,
        expressedBookingIntent: 10,
        validBookingIntakes: 8,
        immediateDispatchOrders: 8,
        driverAcceptedOrders: 0,
        transferCalls: 0,
        errorBookings: 0,
        totalCostTwd: 500,
      },
      "en",
    );
    expect(noDispatch.costPerSuccessfulDispatchFormatted).toBe(
      "N/A (no successful dispatch)",
    );
  });

  it("renders the SLA average-contact-time suffix in English", () => {
    const sla = deriveCallbackSlaPresentation(
      {
        totalCallbacks: 20,
        completedCount: 18,
        breachedCount: 1,
        averageFirstContactSeconds: 180,
      },
      "en",
    );
    expect(sla.averageFirstContactMinutes).toBe("3.0 min");
  });

  it("gap: defaults the SLA average-contact-time suffix to Chinese when no locale is passed", () => {
    const sla = deriveCallbackSlaPresentation({
      totalCallbacks: 20,
      completedCount: 18,
      breachedCount: 1,
      averageFirstContactSeconds: 180,
    });
    expect(sla.averageFirstContactMinutes).toBe("3.0 分鐘");
  });
});
