// @vitest-environment jsdom
import { resolve } from "node:path";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import * as contracts from "@drts/contracts";
import * as canvas from "../../../packages/ui-web/src/index";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

afterEach(cleanup);

it("filters by distinct fleet IDs across tabs, including inactive fleets with duplicate names", async () => {
  const rows = [
    ["a1", "fleet-a", "submitted"],
    ["a2", "fleet-a", "submitted"],
    ["b1", "fleet-b", "submitted"],
    ["a3", "fleet-a", "approved"],
    ["b2", "fleet-b", "approved"],
    ["missing", "fleet-gone", "approved"],
  ].map(([submissionId, fleetPartnerId, status]) => ({
    submissionId,
    fleetPartnerId,
    status,
    submissionType: "driver_onboarding",
    fleetPartnerName:
      fleetPartnerId === "fleet-gone" ? "車行 (fleet-gone)" : "大都會同名車行",
    fleetPartnerActive:
      fleetPartnerId === "fleet-gone" ? null : fleetPartnerId === "fleet-b",
  }));
  const app = resolve("apps/platform-admin-web");
  const load = createUiModuleLoader(app, {
    react: React,
    "react/jsx-runtime": jsx,
    "@drts/contracts": contracts,
    "@drts/ui-web": canvas,
    "next/navigation": { useRouter: () => ({}) },
    "next/link": "a",
    "@/lib/admin-client": {
      usePlatformAdminClient: () => ({
        listAdminSupplyReviewSubmissions: async () => rows,
      }),
    },
  });
  const Queue = load<{ default: React.ComponentType }>(
    resolve(app, "app/supply-review/page.tsx"),
  ).default;
  render(<Queue />);
  await screen.findByText("a1");
  const filter = screen.getByLabelText("車行：全部") as HTMLSelectElement;
  const options = Array.from(filter.options);
  expect(options.map((o) => o.value).sort()).toEqual([
    "all",
    "fleet-a",
    "fleet-b",
    "fleet-gone",
  ]);
  expect(options.find((o) => o.value === "fleet-gone")!.label).toBe(
    "車行 (fleet-gone)",
  );
  expect(options.find((o) => o.value === "fleet-a")!.label).toContain("停用中");
  for (const id of ["fleet-a", "fleet-b"]) {
    const label = options.find((o) => o.value === id)!.label;
    expect(label).toContain("大都會同名車行");
    expect(label).toContain(id);
  }
  const select = (value: string) =>
    fireEvent.change(filter, { target: { value } });
  select("fleet-a");
  expect(screen.getByText("a1")).toBeTruthy();
  expect(screen.getByText("a2")).toBeTruthy();
  expect(screen.queryByText("b1")).toBeNull();
  fireEvent.click(screen.getByText("歷史"));
  expect(screen.getByText("a3")).toBeTruthy();
  expect(screen.queryByText("b2")).toBeNull();
  select("fleet-b");
  expect(screen.getByText("b2")).toBeTruthy();
  expect(screen.queryByText("a3")).toBeNull();
  select("fleet-gone");
  expect(screen.getByText("missing")).toBeTruthy();
  expect(screen.queryByText("b2")).toBeNull();
  select("all");
  expect(screen.getByText("a3")).toBeTruthy();
  expect(screen.getByText("b2")).toBeTruthy();
}, 15000);
