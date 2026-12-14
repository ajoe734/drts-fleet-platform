// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FleetSupplyRenewalTargetsResponse } from "@drts/contracts";
import { NewSupplyRenewalForm } from "../../../apps/fleet-partner-portal-web/components/fleet-supply-workspace";
import { LanguageProvider } from "../../../apps/fleet-partner-portal-web/lib/i18n";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  back: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const draftScope = "fleet-fields:actor-1";
const fleetPartnerId = "fleet-fields";
const driver = {
  name: "林續期",
  mobile: "0912333444",
  professionalDriverLicenseNo: "PDL-UI-001",
  professionalDriverLicenseExpiry: "2025-10-01",
  taxiDriverRegistrationNo: "REG-UI-001",
  taxiDriverRegistrationArea: "台北市",
  taxiDriverRegistrationExpiry: "2025-10-01",
  supportedServiceProductCodes: ["taxi_realtime"],
};
const vehicle = {
  plateNo: "TPE-9001",
  licenseType: "taxi",
  brand: "Toyota",
  model: "Camry",
  modelYear: 2024,
  seatCount: 4,
  luggageCapacity: 2,
  businessArea: "台北市",
  supportedServiceProductCodes: ["taxi_realtime"],
  airportTransferEligible: true,
  fixedFareAllowed: false,
  doorCount: 4,
  color: "White",
};
const targets: FleetSupplyRenewalTargetsResponse = {
  fleetPartnerId,
  drivers: [
    {
      ...driver,
      fleetPartnerId,
      driverId: "drv-1",
      lifecycleStatus: "active",
      licensesValid: false,
      ready: false,
      reasonCodes: ["DRIVER_LICENSE_EXPIRED"],
    },
  ],
  vehicles: [
    {
      ...vehicle,
      fleetPartnerId,
      vehicleId: "veh-1",
      supplyLifecycle: "suspended",
      activeContractId: null,
      activeContractStatus: null,
      activeContractEndAt: null,
      activePolicyId: null,
      activePolicyNo: null,
      activePolicyStatus: null,
      activePolicyEndAt: null,
      ready: false,
      reasonCodes: ["INSURANCE_EXPIRED"],
    },
  ],
};

const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.clearAllMocks();
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

function mount(form: React.ReactElement) {
  return render(<LanguageProvider defaultLocale="zh">{form}</LanguageProvider>);
}

function field(id: string) {
  const input = document.getElementById(`form-${id}`);
  if (
    !(input instanceof HTMLInputElement || input instanceof HTMLSelectElement)
  ) {
    throw new Error(`Missing form field ${id}`);
  }
  return input;
}

function edit(id: string, value: string) {
  const input = field(id);
  expect(input.matches(":disabled, [readonly]")).toBe(false);
  fireEvent.change(input, { target: { value } });
  expect(field(id).value).toBe(value);
}

describe("shared supply draft fields", () => {
  // Use real renewal state. Onboarding's storage hook alone would run the
  // updater synchronously, while React can run it after currentTarget is gone.
  it.each([
    [
      "profile_correction",
      "licenseNo",
      "PDL-UI-008",
      "licenseNo",
      "PDL-UI-009",
    ],
    [
      "profile_correction",
      "registrationNo",
      "REG-UI-008",
      "registrationNo",
      "REG-UI-009",
    ],
    [
      "profile_correction",
      "registrationArea",
      "台中市",
      "registrationArea",
      "台南市",
    ],
    ["insurance_update", "brand", "Toyota-A", "model", "Camry-B"],
    ["contract_update", "model", "Camry-A", "model", "Camry-B"],
  ] as const)(
    "retains deferred %s edits starting with %s",
    (mode, first, one, second, two) => {
      mount(
        <NewSupplyRenewalForm
          draftScope={draftScope}
          initialTargets={targets}
          initialSubmissionType={mode}
        />,
      );
      const kind = mode === "profile_correction" ? "driver" : "vehicle";
      const prefix = `new-renewal-${kind}-`;
      if (kind === "vehicle")
        expect(field(prefix + "plateNo").hasAttribute("readonly")).toBe(true);
      edit(prefix + first, one);
      edit(prefix + second, two);
      if (first !== second) expect(field(prefix + first).value).toBe(one);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
});
