// @vitest-environment jsdom
import { resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as apiClient from "@drts/api-client";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import { enterpriseDispatchBookingRecord } from "../fixtures/dispatch-booking-fixture";

const appRoot = resolve(__dirname, "../..");
const loadUi = createUiModuleLoader(appRoot, {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "@drts/api-client": apiClient,
  "@drts/contracts": contracts,
  "@drts/ui-tokens": uiTokens,
  "@drts/ui-web": uiWeb,
  "@drts/ui-web/client": uiWeb,
  "next/navigation": { useRouter: () => ({}) },
});
const { LanguageProvider } = loadUi<typeof import("@/lib/i18n")>(
  resolve(appRoot, "lib/i18n"),
);
const { EnterpriseBookingDetail, EnterpriseBookingHistory } = loadUi<
  typeof import("@/components/enterprise-booking-lifecycle")
>(resolve(appRoot, "components/enterprise-booking-lifecycle"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("shows the translated trip outcome and receipt entry in booking details", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      data: {
        ...enterpriseDispatchBookingRecord,
        status: "completed",
        orderStatus: "completed",
      },
    }),
  );
  render(
    React.createElement(LanguageProvider, {
      defaultLocale: "en",
      children: React.createElement(EnterpriseBookingDetail, {
        bookingId: enterpriseDispatchBookingRecord.bookingId,
        tenantId: enterpriseDispatchBookingRecord.tenantId,
      }),
    }),
  );
  expect(await screen.findByText("Booked by")).toBeDefined();
  expect(screen.getByText("Completed")).toBeDefined();
  expect(
    screen.getByRole("link", { name: "My bookings" }).getAttribute("href"),
  ).toBe("/bookings");
  expect(
    screen.getByRole("link", { name: "View receipt" }).getAttribute("href"),
  ).toBe(`/receipts/${enterpriseDispatchBookingRecord.bookingId}`);
});

it("renders the English dispatch outcome on the actual history row", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      data: {
        items: [
          { ...enterpriseDispatchBookingRecord, orderStatus: "no_supply" },
        ],
        pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
      },
    }),
  );
  render(
    React.createElement(LanguageProvider, {
      defaultLocale: "en",
      children: React.createElement(EnterpriseBookingHistory, {
        tenantId: enterpriseDispatchBookingRecord.tenantId,
      }),
    }),
  );
  expect(await screen.findByText("No available vehicle")).toBeDefined();
});
