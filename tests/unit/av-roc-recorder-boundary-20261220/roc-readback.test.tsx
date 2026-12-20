import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import {
  buildUiReadModelList,
  buildUiReadModelResource,
} from "../../../apps/api/src/common/ui-read-model";
import { RocRefreshBanner } from "../../../apps/roc-console-web/components/roc-screen-primitives";
import {
  FALLBACK_ALERTS,
  FALLBACK_PROVIDER_HEALTH,
  FALLBACK_TAKEOVERS,
  FALLBACK_VEHICLES,
} from "../../../apps/roc-console-web/lib/roc-fixtures";
import {
  getRocEvidencePageData,
  getRocReportsPageData,
  getRocVehicleDetailPageData,
} from "../../../apps/roc-console-web/lib/roc-page-data";

const get = vi.hoisted(() => vi.fn());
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
