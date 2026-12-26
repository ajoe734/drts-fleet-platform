// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { resolve } from "node:path";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CreateVehicleContractCommand,
  VehicleContractRecord,
  VehicleRegistryRecord,
} from "@drts/contracts";
import * as canvas from "@drts/ui-web";
import * as apiClientModule from "@drts/api-client";
import { ApiClient } from "@drts/api-client";
import { t as translate, type Locale } from "../../lib/translations";
import type { PlatformAdminAuthority } from "../../lib/platform-admin-identity";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const appRoot = resolve(__dirname, "../..");

let activeClient: ApiClient;
const activeAuthority: PlatformAdminAuthority = {
  actorId: "pa-reviewer-alice",
  scopes: ["foundation:read", "foundation:write"],
};
const activeSearchParams = new URLSearchParams("tab=contracts");
const locale: Locale = "en";

const tt = (key: string, params?: Record<string, string | number>) =>
  translate(key, locale, params);

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      data,
      meta: {
        requestId: "req-test-contract-period",
        timestamp: new Date().toISOString(),
      },
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

function loadFleetPage() {
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "@drts/api-client": apiClientModule,
    "next/navigation": {
      useSearchParams: () => activeSearchParams,
    },
    "@/lib/admin-client": {
      usePlatformAdminClient: () => activeClient,
      formatDateTime: (value?: string | null) => value ?? "—",
    },
    "@/lib/platform-admin-authority": {
      usePlatformAdminAuthority: () => activeAuthority,
    },
    "@/lib/runtime-config": {
      getRuntimeOpsConsoleOrigin: () => "https://ops.drts.example",
    },
    "@/lib/i18n": {
      useTranslation: () => ({ locale, t: tt }),
    },
  });

  return load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/fleet/page.tsx"),
  ).default;
}

function makeVehicle(
  overrides: Partial<VehicleRegistryRecord> = {},
): VehicleRegistryRecord {
  return {
    vehicleId: "veh-demo-001",
    plateNo: "TAA-1001",
    createdAt: "2026-08-01T00:00:00.000Z",
    operatingArea: "taipei",
    supportedServiceBuckets: ["standard_taxi"],
    dispatchableFlag: true,
    exclusivityApproved: true,
    insuranceStatus: "valid",
    updatedAt: "2026-12-01T00:00:00.000Z",
    supplyLifecycle: {
      contract: {
        contractId: "ctr-001",
        lifecycleStatus: "active",
        startAt: "2026-01-01",
        endAt: "2036-12-31",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      insurance: {
        policyId: "pol-001",
        lifecycleStatus: "active",
        startAt: "2026-01-01",
        endAt: "2036-12-31",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      exclusivity: {
        lifecycleStatus: "active",
        declarationStatus: "submitted",
        declarationFileId: "file-001",
        reviewStatus: "approved",
        providerName: "DRTS",
        effectiveStart: "2026-01-01",
        effectiveEnd: "2036-12-31",
        reviewedAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      dispatch: {
        eligible: true,
        blockedReasons: [],
        evaluatedAt: "2026-12-01T00:00:00.000Z",
      },
      offboarding: {
        status: "none",
        reason: null,
        requestedAt: null,
        effectiveAt: null,
        completedAt: null,
        requestedBy: null,
        debrandingRequired: false,
        debrandingStatus: "not_required",
        debrandingDueAt: null,
        debrandingCompletedAt: null,
        debrandingTicketId: null,
        notes: null,
      },
      lastTrace: null,
    },
    ...overrides,
  };
}

describe("FleetPage create_contract default period", () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const cases = [
    {
      label: "2026-12-30 (day before year-end cutoff)",
      nowIso: "2026-12-30T10:00:00.000Z",
      expectedStartAt: "2026-12-30",
      expectedEndAt: "2027-12-30",
    },
    {
      label: "2026-12-31T00:30Z (Taipei 12/31 08:30)",
      nowIso: "2026-12-31T00:30:00.000Z",
      expectedStartAt: "2026-12-31",
      expectedEndAt: "2027-12-31",
    },
    {
      label: "2027-01-02 (after year rollover)",
      nowIso: "2027-01-02T00:00:00.000Z",
      expectedStartAt: "2027-01-02",
      expectedEndAt: "2028-01-02",
    },
    {
      label: "2028-02-29 (leap day clamped to Feb 28 in non-leap year)",
      nowIso: "2028-02-29T12:00:00.000Z",
      expectedStartAt: "2028-02-29",
      expectedEndAt: "2029-02-28",
    },
    {
      label: "2027-02-28 (non-leap Feb 28 to leap-year Feb 28)",
      nowIso: "2027-02-28T23:59:59.999Z",
      expectedStartAt: "2027-02-28",
      expectedEndAt: "2028-02-28",
    },
  ];

  for (const testCase of cases) {
    it(`sends a valid 1-year contract command for ${testCase.label}`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(testCase.nowIso));

      const capturedCommands: CreateVehicleContractCommand[] = [];
      const vehicles = [
        makeVehicle({ vehicleId: "veh-demo-001", plateNo: "TAA-1001" }),
      ];

      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/api/regulatory-registry/vehicles")) {
            return jsonResponse({ items: vehicles });
          }
          if (
            url.endsWith("/api/regulatory-registry/drivers") ||
            url.endsWith("/api/regulatory-registry/contracts") ||
            url.endsWith("/api/regulatory-registry/exclusivities")
          ) {
            if (
              url.endsWith("/api/regulatory-registry/contracts") &&
              init?.method === "POST"
            ) {
              const command = JSON.parse(
                String(init.body ?? "{}"),
              ) as CreateVehicleContractCommand;
              capturedCommands.push(command);
              const created: VehicleContractRecord = {
                contractId: "ctr-created-001",
                vehicleId: command.vehicleId,
                partnerId: command.partnerId,
                partnerType: command.partnerType,
                contractType: command.contractType,
                operatingAreaId: null,
                serviceScope: command.serviceScope,
                startAt: command.startAt,
                endAt: command.endAt,
                status: "draft",
                lifecycleStatus: "draft",
                approvedBy: null,
                approvedAt: null,
                createdAt: testCase.nowIso,
                updatedAt: testCase.nowIso,
              };
              return jsonResponse(created, 201);
            }
            return jsonResponse({ items: [] });
          }
          return jsonResponse({});
        },
      );

      vi.stubGlobal("fetch", fetchMock);
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
      const promptSpy = vi
        .spyOn(window, "prompt")
        .mockImplementationOnce((_msg, defaultValue) => {
          expect(defaultValue).toBe("veh-demo-001");
          return "veh-demo-001";
        })
        .mockImplementationOnce((_msg, defaultValue) => {
          expect(defaultValue).toBe("partner_demo");
          return "partner_demo";
        });

      activeClient = new ApiClient({ baseUrl: "http://localhost" });
      const FleetPage = loadFleetPage();
      render(React.createElement(FleetPage));

      const createBtn = await screen.findByRole("button", {
        name: /Create contract/i,
      });
      await waitFor(() => {
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).endsWith("/api/regulatory-registry/vehicles"),
          ),
        ).toBe(true);
      });
      await waitFor(() => {
        expect(screen.getByText("Nothing has been recorded yet")).toBeTruthy();
      });

      fireEvent.click(createBtn);

      await waitFor(() => {
        expect(capturedCommands).toHaveLength(1);
      });

      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy).toHaveBeenCalledTimes(2);

      const cmd = capturedCommands[0]!;
      expect(cmd).toEqual({
        vehicleId: "veh-demo-001",
        partnerId: "partner_demo",
        partnerType: "fleet_partner",
        contractType: "standard",
        serviceScope: "standard_taxi",
        startAt: testCase.expectedStartAt,
        endAt: testCase.expectedEndAt,
      });

      expect(cmd.startAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(cmd.endAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(new Date(cmd.startAt).toISOString().slice(0, 10)).toBe(
        cmd.startAt,
      );
      expect(new Date(cmd.endAt).toISOString().slice(0, 10)).toBe(cmd.endAt);
      expect(new Date(cmd.endAt).getTime()).toBeGreaterThan(
        new Date(cmd.startAt).getTime(),
      );

      if (testCase.expectedStartAt === "2028-02-29") {
        expect(cmd.endAt).not.toBe("2029-02-29");
        expect(cmd.endAt).not.toBe("2029-03-01");
      }
    }, 20_000);
  }
});
