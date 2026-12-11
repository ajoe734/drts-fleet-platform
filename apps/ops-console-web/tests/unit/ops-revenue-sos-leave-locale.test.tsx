// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { LanguageProvider, useTranslation } from "../../lib/i18n";
import OpsLeavePage from "../../app/leave/page";
import {
  buildDefaultVoiceObservationWindow,
  deriveCallbackSlaPresentation,
  loadVoiceCohortAndUsage,
} from "../../app/callcenter/callcenter-metrics-ledger";

const { listDriverLeaves, reviewDriverLeave } = vi.hoisted(() => ({
  listDriverLeaves: vi.fn(),
  reviewDriverLeave: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../lib/api-client", () => ({
  getOpsClient: () => ({ listDriverLeaves, reviewDriverLeave }),
}));

function SwitchLanguage() {
  const { setLocale } = useTranslation();
  return <button onClick={() => setLocale("zh")}>Chinese</button>;
}

beforeEach(() => {
  localStorage.clear();
  listDriverLeaves.mockReset();
  reviewDriverLeave.mockReset();
});
afterEach(cleanup);

it("translates the queue, chips, times, details and conflict when reviewing persisted leave", async () => {
  listDriverLeaves.mockResolvedValue({
    items: [
      {
        leaveId: "leave-123",
        driverId: "driver-9",
        leaveType: "annual",
        status: "pending",
        startTime: "2026-09-10T08:00:00Z",
        endTime: "2026-09-10T13:00:00Z",
        createdAt: "2026-09-09T00:00:00Z",
        impactedShiftIds: [],
        reason: "Family visit",
      },
    ],
  });
  reviewDriverLeave.mockRejectedValue(new Error("LEAVE_OVERLAPPING_REQUEST"));
  render(
    <LanguageProvider defaultLocale="en">
      <SwitchLanguage />
      <OpsLeavePage />
    </LanguageProvider>,
  );
  await screen.findByText("Family visit");
  expect(screen.getByText("Annual leave")).toBeDefined();
  expect(screen.getByText("09/10 (Thu) 16:00–21:00")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(screen.getByText("Request details")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await screen.findByText("The driver already has leave in this period");
  expect(reviewDriverLeave).toHaveBeenCalledWith("leave-123", {
    decision: "reject",
  });
  fireEvent.click(screen.getByRole("button", { name: "Chinese" }));
  expect(screen.getByText("司機於此區間已有生效假單")).toBeDefined();
});

it("formats the backend cohort and callback SLA in the requested locale", async () => {
  const cohort = {
    allCallCoverage: {},
    cohortWindow: { observationWindowClosed: false },
    unattendedEffectiveIntake: { numeratorValidIntakes: 0 },
    costPerSuccessfulDispatch: { status: "pending_observation_window" },
  };
  const client = {
    get: vi
      .fn()
      .mockResolvedValueOnce(cohort)
      .mockResolvedValueOnce({ items: [] }),
  };
  const result = await loadVoiceCohortAndUsage(
    client,
    buildDefaultVoiceObservationWindow(),
    {},
    { serverCohort: null, usageRecords: [] },
    "en",
  );
  expect(result.serverCohort?.costPerSuccessfulDispatchFormatted).toBe(
    "Pending observation window",
  );
  expect(result.serverCohort?.costPerEffectiveIntakeFormatted).toBe(
    "N/A (no valid intakes)",
  );
  expect(
    deriveCallbackSlaPresentation(
      {
        totalCallbacks: 1,
        completedCount: 1,
        breachedCount: 0,
        averageFirstContactSeconds: 90,
      },
      "en",
    ).averageFirstContactMinutes,
  ).toBe("1.5 min");
});
