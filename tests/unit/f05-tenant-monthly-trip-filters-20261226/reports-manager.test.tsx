// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ReportsManager } from "../../../apps/tenant-console-web/app/reports/reports-manager";
import { LanguageProvider } from "../../../apps/tenant-console-web/lib/i18n";

const create = vi.hoisted(() => vi.fn(async () => ({ jobId: "job-new" })));
vi.mock("@/lib/browser-api-client", () => ({
  createBrowserApiClient: () => ({ createTenantReportJob: create }),
}));
vi.mock(
  "@/lib/i18n",
  async () => import("../../../apps/tenant-console-web/lib/i18n"),
);
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(() => {
  cleanup();
  create.mockClear();
  vi.restoreAllMocks();
});

it.each(["zh", "en"] as const)(
  "shows the tenant passenger ID and preserves both filter keys when creating and rerunning (%s)",
  async (locale) => {
    const filters = { passengerId: "passenger-demo-002", period: "2026-12" };
    const timestamp = "2026-12-20T03:00:00Z";
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <LanguageProvider defaultLocale={locale}>
        <ReportsManager
          jobs={[
            {
              jobId: "job-old",
              jobType: "monthly_trip_report",
              format: "csv",
              filters,
              status: "failed",
              artifact: null,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]}
          errors={[]}
          emptyReason={null}
          generatedAt={timestamp}
          refreshTier="manual"
          availableActions={[
            { action: "create_report_job", enabled: true, riskLevel: "low" },
          ]}
        />
      </LanguageProvider>,
    );
    const passenger = screen.getByPlaceholderText("passenger-demo-001");
    const summary = screen.getByText(/passenger-demo-002/);
    expect(summary.textContent).toContain(
      locale === "zh" ? "乘客主檔 ID" : "Passenger ID",
    );
    fireEvent.change(passenger, { target: { value: " passenger-demo-001 " } });
    fireEvent.click(
      screen.getByRole("button", {
        name: locale === "zh" ? "排入報表佇列" : "Queue report",
      }),
    );
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({
            passengerUserId: "passenger-demo-001",
          }),
        }),
        expect.anything(),
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: locale === "zh" ? "重跑" : "Rerun" }),
    );
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        { jobType: "monthly_trip_report", format: "csv", filters },
        expect.anything(),
      ),
    );
  },
);
