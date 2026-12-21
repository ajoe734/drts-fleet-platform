import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  buildUiReadModelList,
  buildUiReadModelResource,
} from "../../../apps/api/src/common/ui-read-model";
import {
  submitRocWriteAction,
  receiptTrackingNumber,
} from "../../../apps/roc-console-web/lib/action-runtime";
import { RocRefreshBanner } from "../../../apps/roc-console-web/components/roc-screen-primitives";
import { supportsRocEvidenceClaim } from "../../../apps/roc-console-web/lib/roc-evidence-boundary";
import {
  FALLBACK_ALERTS,
  FALLBACK_PROVIDER_HEALTH,
  FALLBACK_TAKEOVERS,
  FALLBACK_VEHICLES,
} from "../../../apps/roc-console-web/lib/roc-fixtures";
import {
  getRocAlertsPageData,
  getRocTakeoverPageData,
  getRocEvidencePageData,
  getRocReportsPageData,
  getRocVehicleDetailPageData,
} from "../../../apps/roc-console-web/lib/roc-page-data";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../../../apps/roc-console-web/lib/api-client", () => ({
  getRocClient: () => ({ post }),
}));
vi.mock("../../../apps/roc-console-web/lib/api-client.server", () => ({
  getServerRocClient: async () => ({ get }),
}));

const options = { source: "sandbox", staleAfterMs: 5000 } as const;
const responses = {
  "/api/roc/takeovers": buildUiReadModelList(FALLBACK_TAKEOVERS, options),
  "/api/roc/vehicles": buildUiReadModelList(FALLBACK_VEHICLES, options),
  "/api/roc/alerts": buildUiReadModelList(FALLBACK_ALERTS, options),
  "/api/roc/provider-health": buildUiReadModelResource(
    FALLBACK_PROVIDER_HEALTH,
    options,
  ),
};
beforeEach(() => {
  get
    .mockReset()
    .mockImplementation(
      async (path: keyof typeof responses) => responses[path],
    );
});

it("labels even a fresh, successful sandbox read as simulation", async () => {
  const data = await getRocEvidencePageData();
  expect(data.usingFallback).toBe(false);
  expect(data.refresh).toMatchObject({
    source: "sandbox",
    dataFreshness: "fresh",
  });
  const html = renderToStaticMarkup(<RocRefreshBanner {...data} locale="zh" />);
  expect(html).toContain("模擬");
  expect(html).toContain("不可用於實車驗收");
});

it("keeps sealed fixture files in simulation even on a successful vehicle lookup", async () => {
  const data = await getRocVehicleDetailPageData("AV-7720");
  expect(data.usingFallback).toBe(false);
  expect(data.evidenceFiles).toContainEqual(
    expect.objectContaining({
      source: "device_recorded",
      status: "sealed",
      evidenceScope: "simulation",
    }),
  );
});

it("does not infer recorder capture from an absent ROC response", async () => {
  get.mockResolvedValueOnce(
    buildUiReadModelList(
      [
        {
          ...FALLBACK_TAKEOVERS[0],
          teslaEvent: null,
          rocTakeoverResponse: null,
        },
      ],
      options,
    ),
  );
  const data = await getRocEvidencePageData();
  expect(data.evidence[0].sources).toEqual([
    "not_exposed_by_provider",
    "operator_reported",
  ]);
});

it("keeps ready report packages scoped to simulation", async () => {
  const data = await getRocReportsPageData();
  expect(data.reports).toContainEqual(
    expect.objectContaining({
      status: "ready",
      evidenceScope: "simulation",
    }),
  );
});

it("preserves backend freeze descriptors, three sources and investigation links", async () => {
  const data = await getRocEvidencePageData();
  const item = data.evidence[0];
  expect(item).toMatchObject({
    evidenceScope: "simulation",
    investigationLink: FALLBACK_TAKEOVERS[0].investigationLink,
    sources: ["tesla_provided", "operator_reported", "roc_assessed"],
  });
  expect(item.availableActions).toMatchObject([
    {
      path: "/api/roc/alerts/roc-alert-discrepancy-tko_0215/start-evidence-freeze",
      descriptor: {
        action: "start-evidence-freeze",
        enabled: true,
        requiresReason: true,
      },
    },
  ]);
  expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
});

it("forwards the freeze request and preserves the server receipt or rejection", async () => {
  const data = await getRocEvidencePageData();
  const item = data.evidence[0].availableActions[0];
  const request = { ...item, action: item.descriptor };
  const receipt = {
    actionId: "freeze-001",
    auditId: "audit-freeze-001",
    resourceType: item.resourceType,
    resourceId: item.resourceId,
    status: "completed",
    message: "Evidence freeze started",
  };
  post
    .mockResolvedValueOnce(receipt)
    .mockRejectedValueOnce(new Error("denied"));
  const result = await submitRocWriteAction(request);
  expect(post).toHaveBeenCalledWith(item.path, {
    body: { reason: item.reason },
  });
  expect(result).toEqual(receipt);
  expect(receiptTrackingNumber(result)).toBe(receipt.auditId);
  await expect(submitRocWriteAction(request)).rejects.toThrow("denied");
});

it.each(["live", "cache", "static"] as const)(
  "does not trust %s refresh or self-declared real_vehicle labels",
  async (source) => {
    get.mockImplementation(async (path: keyof typeof responses) => {
      const response = responses[path];
      return {
        ...response,
        refresh: { ...response.refresh, source },
        ...("items" in response && {
          items: response.items.map((item) => ({
            ...item,
            evidenceScope: "real_vehicle",
          })),
        }),
      };
    });
    const data = await getRocEvidencePageData();
    expect(data.usingFallback).toBe(false);
    expect(data.evidence[0].evidenceScope).toBe("unverified");
    expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
    expect(supportsRocEvidenceClaim(data, "simulation")).toBe(false);
    const html = renderToStaticMarkup(
      <RocRefreshBanner {...data} locale="en" />,
    );
    expect(html).toContain("Source unverified");
    expect(html).toContain("cannot be used for real vehicle acceptance");
  },
);

it("retains stale warnings and limits mixed fallback reads to simulation", async () => {
  get.mockImplementation(async (path: keyof typeof responses) => {
    if (path === "/api/roc/alerts") throw new Error("offline");
    const response = responses[path];
    return {
      ...response,
      refresh: { ...response.refresh, source: "live", dataFreshness: "stale" },
    };
  });
  const data = await getRocEvidencePageData();
  expect(data.usingFallback).toBe(true);
  expect(data.refresh.source).toBe("live");
  expect(data.evidence[0].evidenceScope).toBe("simulation");
  expect(supportsRocEvidenceClaim(data, "real_vehicle")).toBe(false);
  const html = renderToStaticMarkup(<RocRefreshBanner {...data} locale="en" />);
  expect(html).toContain("Simulation only");
  expect(html).toContain("sample records");
  expect(html).toContain("not fully fresh");
  expect(data.evidence.flatMap((item) => item.availableActions)).toEqual([]);
});

it("does not offer writes from fallback alerts or matched fixture subjects", async () => {
  get.mockRejectedValue(new Error("offline"));
  const alerts = await getRocAlertsPageData();
  expect(alerts.alerts.length).toBeGreaterThan(0);
  expect(alerts.alerts.flatMap((item) => item.availableActions)).toEqual([]);

  get.mockImplementation(async (path: keyof typeof responses) => {
    if (path === "/api/roc/alerts") return responses[path];
    throw new Error("offline");
  });
  const takeover = await getRocTakeoverPageData();
  const vehicle = await getRocVehicleDetailPageData("AV-7732");
  const evidence = await getRocEvidencePageData();
  for (const page of [takeover, vehicle]) {
    expect(page.alerts.length).toBeGreaterThan(0);
    expect(page.alerts.flatMap((item) => item.availableActions)).toEqual([]);
  }
  expect(evidence.evidence.flatMap((item) => item.availableActions)).toEqual(
    [],
  );
});
