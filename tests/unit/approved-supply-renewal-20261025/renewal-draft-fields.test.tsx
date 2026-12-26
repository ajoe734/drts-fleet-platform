// @vitest-environment jsdom
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SERVICE_PRODUCT_TYPES,
  type FleetSupplyRenewalTargetsResponse,
} from "@drts/contracts";
import {
  NewDriverSubmissionForm,
  NewSupplyRenewalForm,
  NewVehicleSubmissionForm,
  SupplySubmissionDetailView,
} from "../../../apps/fleet-partner-portal-web/components/fleet-supply-workspace";
import type { SupplySubmissionDetail } from "../../../apps/fleet-partner-portal-web/lib/fleet-portal-supply";
import { LanguageProvider } from "../../../apps/fleet-partner-portal-web/lib/i18n";
import SupplyReviewDetailPage from "../../../apps/platform-admin-web/app/supply-review/[submissionId]/page";
import { LanguageProvider as AdminLanguageProvider } from "../../../apps/platform-admin-web/lib/i18n";

const router = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  back: vi.fn(),
}));
const admin = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useParams: () => ({ submissionId: "sub-fields" }),
}));
vi.mock("@/lib/admin-client", () => ({
  usePlatformAdminClient: () => admin.client,
}));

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

const submissions = "/control-plane-proxy/fleet-partner/supply-submissions";
const submissionId = "sub-fields";
const driverDetail: SupplySubmissionDetail = {
  submission: {
    submissionId,
    fleetPartnerId,
    submissionType: "profile_correction",
    status: "needs_revision",
    revisionNo: 3,
    subjectDriverId: "drv-1",
    subjectVehicleId: null,
    canonicalDriverId: "drv-1",
    canonicalVehicleId: null,
    canonicalContractId: null,
    canonicalPolicyId: null,
    submittedBy: "actor-1",
    submittedAt: "2026-11-01T00:00:00Z",
    reviewStartedBy: null,
    reviewStartedAt: null,
    reviewedBy: null,
    reviewedAt: null,
    reviewReasonCode: null,
    reviewComment: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-02T00:00:00Z",
  },
  driverDraft: { submissionId, ...driver, preferredVehicleSubmissionId: null },
  vehicleDraft: null,
  documents: [],
  reviewEvents: [],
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

async function saveDetail(saved: SupplySubmissionDetail) {
  const url = `${submissions}/${submissionId}`;
  fetcher
    .mockResolvedValueOnce(Response.json({ data: saved }))
    .mockResolvedValueOnce(Response.json({ data: saved }));
  const save = screen.getByRole("button", { name: /儲存草稿/ });
  expect(save.matches(":disabled")).toBe(false);
  fireEvent.click(save);
  await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenNthCalledWith(
    1,
    `${url}/renewal`,
    expect.objectContaining({ method: "PUT" }),
  );
  expect(fetcher.mock.calls[1]?.[0]).toBe(url);
  expect(fetcher.mock.calls[1]?.[1]?.method ?? "GET").toBe("GET");
  return JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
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

  it.each([
    {
      kind: "driver",
      Form: NewDriverSubmissionForm,
      edits: {
        name: driver.name,
        mobile: driver.mobile,
        email: "driver@example.test",
        licenseNo: driver.professionalDriverLicenseNo,
        licenseExpiry: "2030-06-15",
        registrationNo: driver.taxiDriverRegistrationNo,
        registrationArea: "台南市",
        registrationExpiry: "2031-03-20",
      },
      expected: {
        ...driver,
        email: "driver@example.test",
        preferredVehicleSubmissionId: null,
        professionalDriverLicenseExpiry: "2030-06-15",
        taxiDriverRegistrationArea: "台南市",
        taxiDriverRegistrationExpiry: "2031-03-20",
      },
    },
    {
      kind: "vehicle",
      Form: NewVehicleSubmissionForm,
      edits: {
        plateNo: vehicle.plateNo,
        brand: vehicle.brand,
        model: vehicle.model,
        licenseType: "rental",
        modelYear: "2025",
        seatCount: "6",
        luggageCapacity: "0",
        doorCount: "5",
        businessArea: "台南市",
        color: "Blue",
      },
      expected: {
        ...vehicle,
        licenseType: "rental",
        modelYear: 2025,
        seatCount: 6,
        luggageCapacity: 0,
        doorCount: 5,
        businessArea: "台南市",
        color: "Blue",
        currentDriverSubmissionId: null,
        airportTransferEligible: false,
      },
    },
  ])(
    "restores only the same $kind onboarding draft and clears it on success",
    async ({ kind, Form, edits, expected }) => {
      const form = <Form draftScope={draftScope} />;
      const key = `supply-draft:v1:${draftScope}:${kind}`;
      const prefix = `new-${kind}-`;
      const first = mount(form);
      for (const [id, value] of Object.entries(edits)) edit(prefix + id, value);
      expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(expected);
      first.unmount();
      const other = mount(<Form draftScope="fleet-fields:actor-2" />);
      expect(
        field(prefix + (kind === "driver" ? "licenseNo" : "brand")).value,
      ).toBe("");
      other.unmount();
      mount(form);
      for (const [id, value] of Object.entries(edits))
        expect(field(prefix + id).value).toBe(value);
      expect(fetcher).not.toHaveBeenCalled();
      fetcher.mockResolvedValueOnce(
        Response.json({ data: { submission: { submissionId } } }),
      );
      fireEvent.click(screen.getByRole("button", { name: /建立草稿/ }));
      await waitFor(() =>
        expect(router.push).toHaveBeenCalledWith(
          `/supply/submissions/${submissionId}`,
        ),
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(
        `${submissions}/${kind}s`,
        expect.objectContaining({ method: "POST" }),
      );
      expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual(
        expected,
      );
      expect(sessionStorage.getItem(key)).toBeNull();
    },
  );

  it("saves a needs_revision driver correction with separate dates and an empty vehicle reference", async () => {
    mount(
      <SupplySubmissionDetailView initialDetail={driverDetail} source="live" />,
    );
    edit("detail-licenseNo", "PDL-UI-009");
    edit("detail-licenseExpiry", "2030-06-15");
    edit("detail-registrationNo", "REG-UI-009");
    edit("detail-registrationArea", "台南市");
    edit("detail-registrationExpiry", "2031-03-20");
    edit("detail-preferredVehicle", "sub-vehicle");
    edit("detail-preferredVehicle", "");
    const driverDraft = {
      ...driverDetail.driverDraft!,
      professionalDriverLicenseNo: "PDL-UI-009",
      professionalDriverLicenseExpiry: "2030-06-15",
      taxiDriverRegistrationNo: "REG-UI-009",
      taxiDriverRegistrationArea: "台南市",
      taxiDriverRegistrationExpiry: "2031-03-20",
    };
    const body = await saveDetail({
      ...driverDetail,
      driverDraft,
      submission: { ...driverDetail.submission, revisionNo: 4 },
    });
    expect(body).toEqual({ expectedRevisionNo: 3, driverDraft });
    expect(field("detail-registrationArea").value).toBe("台南市");
  });

  it("saves a withdrawn vehicle renewal with its original plate, booleans, numbers and nullable fields", async () => {
    const detail: SupplySubmissionDetail = {
      ...driverDetail,
      submission: {
        ...driverDetail.submission,
        submissionType: "insurance_update",
        status: "withdrawn",
        subjectDriverId: null,
        canonicalDriverId: null,
        subjectVehicleId: "veh-1",
        canonicalVehicleId: "veh-1",
      },
      driverDraft: null,
      vehicleDraft: {
        submissionId,
        ...vehicle,
        currentDriverSubmissionId: "sub-driver",
      },
    };
    mount(<SupplySubmissionDetailView initialDetail={detail} source="live" />);
    const plate = field("detail-plateNo");
    expect(plate.hasAttribute("readonly")).toBe(true);
    fireEvent.change(plate, { target: { value: "OTHER-123" } });
    edit("detail-brand", "Toyota-A");
    edit("detail-model", "Camry-B");
    edit("detail-modelYear", "");
    edit("detail-doorCount", "");
    edit("detail-currentDriver", "");
    edit("detail-seatCount", "6");
    edit("detail-luggageCapacity", "0");
    fireEvent.click(screen.getByRole("checkbox", { name: "機場接送資格" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "固定價可行" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "商務派車" }));
    const vehicleDraft = {
      submissionId,
      ...vehicle,
      brand: "Toyota-A",
      model: "Camry-B",
      modelYear: null,
      doorCount: null,
      currentDriverSubmissionId: null,
      seatCount: 6,
      luggageCapacity: 0,
      airportTransferEligible: false,
      fixedFareAllowed: true,
      supportedServiceProductCodes: ["taxi_realtime", "business_dispatch"],
    };
    const body = await saveDetail({
      ...detail,
      vehicleDraft,
      submission: { ...detail.submission, revisionNo: 4 },
    });
    expect(body).toEqual({ expectedRevisionNo: 3, vehicleDraft });
    expect(field("detail-plateNo").value).toBe(vehicle.plateNo);
    expect(field("detail-model").value).toBe("Camry-B");
  });

  it("keeps submitted onboarding email read-only and prevents draft saves", () => {
    const submitted: SupplySubmissionDetail = {
      ...driverDetail,
      submission: {
        ...driverDetail.submission,
        submissionType: "driver_onboarding",
        status: "submitted",
        subjectDriverId: submissionId,
        canonicalDriverId: null,
      },
      driverDraft: {
        ...driverDetail.driverDraft!,
        email: "driver@example.test",
      },
    };
    mount(
      <SupplySubmissionDetailView initialDetail={submitted} source="live" />,
    );
    expect(field("detail-email").hasAttribute("readonly")).toBe(true);
    const save = screen.getByRole("button", { name: /儲存草稿/ });
    expect(save.matches(":disabled")).toBe(true);
    fireEvent.click(save);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

type Locale = "en" | "zh";
type RenewalKind = "driver" | "vehicle";

const portalProducts: Record<Locale, string[]> = {
  zh: ["即時叫車", "商務派車", "機場接送", "保險代步", "旅行社接送"],
  en: [
    "Realtime",
    "Business dispatch",
    "Airport transfer",
    "Insurance replacement",
    "Travel partner",
  ],
};
// taxi_realtime already is one of the five portal options.
const formalNames: Record<
  (typeof SERVICE_PRODUCT_TYPES)[number],
  Record<Locale, string>
> = {
  taxi_realtime: { zh: "即時叫車", en: "Realtime" },
  taxi_reservation: { zh: "計程車預約", en: "Taxi reservation" },
  enterprise_dispatch: { zh: "企業派車", en: "Enterprise dispatch" },
  credit_card_airport_transfer: {
    zh: "信用卡機場接送",
    en: "Credit card airport transfer",
  },
  insurance_replacement_vehicle: {
    zh: "保險代步車",
    en: "Insurance replacement vehicle",
  },
  travel_agency_transfer: {
    zh: "旅行社旅客接送",
    en: "Travel agency transfer",
  },
  third_party_forwarded_order: {
    zh: "第三方平台轉派單",
    en: "Third-party forwarded order",
  },
};

function renewalTargets(
  ...codeLists: string[][]
): FleetSupplyRenewalTargetsResponse {
  return {
    ...targets,
    drivers: codeLists.map((codes, index) => ({
      ...targets.drivers[0]!,
      driverId: `drv-${index + 1}`,
      supportedServiceProductCodes: codes,
    })),
    vehicles: codeLists.map((codes, index) => ({
      ...targets.vehicles[0]!,
      vehicleId: `veh-${index + 1}`,
      supportedServiceProductCodes: codes,
    })),
  };
}

function mountRenewal(
  kind: RenewalKind,
  initialTargets: FleetSupplyRenewalTargetsResponse,
  locale: Locale = "zh",
) {
  return render(
    <LanguageProvider defaultLocale={locale}>
      <NewSupplyRenewalForm
        draftScope={draftScope}
        initialTargets={initialTargets}
        initialSubmissionType={
          kind === "driver" ? "profile_correction" : "contract_update"
        }
      />
    </LanguageProvider>,
  );
}

function products(): Array<[name: string, checked: boolean]> {
  const group = screen.getByRole("group", {
    name: /支援服務產品|Supported service products/,
  });
  return within(group)
    .getAllByRole<HTMLInputElement>("checkbox")
    .map((box) => [box.closest("label")!.textContent!.trim(), box.checked]);
}

function toggle(name: string) {
  fireEvent.click(screen.getByRole("checkbox", { name }));
}

async function createdCodes(kind: RenewalKind): Promise<string[]> {
  fetcher.mockResolvedValueOnce(
    Response.json({ data: { submission: { submissionId } } }),
  );
  fireEvent.click(screen.getByRole("button", { name: /建立草稿/ }));
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toBe(`${submissions}/renewals`);
  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  return body[`${kind}Draft`].supportedServiceProductCodes;
}

describe.each(["driver", "vehicle"] as const)(
  "original service products on the %s renewal form",
  (kind) => {
    it.each(
      SERVICE_PRODUCT_TYPES.flatMap((code) =>
        (["zh", "en"] as const).map((locale) => ({ code, locale })),
      ),
    )("lists and checks an original $code in $locale", ({ code, locale }) => {
      mountRenewal(kind, renewalTargets([code]), locale);
      const name = formalNames[code][locale];
      const shown = products();
      expect(shown.filter(([, checked]) => checked)).toEqual([[name, true]]);
      // The five portal options stay first and in order.
      expect(shown.slice(0, 5).map(([label]) => label)).toEqual(
        portalProducts[locale],
      );
      expect(shown).toHaveLength(code === "taxi_realtime" ? 5 : 6);
      // Every option can be told apart by its name.
      expect(new Set(shown.map(([label]) => label)).size).toBe(shown.length);
    });

    it("submits untouched original codes exactly as they were, known or not", async () => {
      const codes = ["standard_taxi", "enterprise_dispatch", "taxi_realtime"];
      mountRenewal(kind, renewalTargets(codes));
      expect(products().filter(([, checked]) => checked)).toEqual([
        ["即時叫車", true],
        ["standard_taxi", true],
        ["企業派車", true],
      ]);
      expect(await createdCodes(kind)).toEqual(codes);
    });

    it("keeps the original codes while another option is switched on and off", async () => {
      mountRenewal(kind, renewalTargets(["enterprise_dispatch"]));
      toggle("商務派車");
      toggle("即時叫車");
      toggle("商務派車");
      expect(products().filter(([, checked]) => checked)).toEqual([
        ["即時叫車", true],
        ["企業派車", true],
      ]);
      expect(await createdCodes(kind)).toEqual([
        "enterprise_dispatch",
        "taxi_realtime",
      ]);
    });

    it("lets an original code be removed on purpose and put back", async () => {
      mountRenewal(
        kind,
        renewalTargets(["taxi_realtime", "enterprise_dispatch"]),
      );
      toggle("企業派車");
      expect(products()).toContainEqual(["企業派車", false]);
      toggle("企業派車");
      expect(products()).toContainEqual(["企業派車", true]);
      toggle("企業派車");
      expect(await createdCodes(kind)).toEqual(["taxi_realtime"]);
    });

    it("does not carry one target's codes over to the next target", () => {
      mountRenewal(
        kind,
        renewalTargets(["enterprise_dispatch"], ["taxi_reservation"]),
      );
      toggle("企業派車");
      const subject =
        kind === "driver" ? "subjectDriverId" : "subjectVehicleId";
      edit(`new-renewal-${subject}`, kind === "driver" ? "drv-2" : "veh-2");
      expect(products().map(([label]) => label)).toEqual([
        ...portalProducts.zh,
        "計程車預約",
      ]);
      expect(products().filter(([, checked]) => checked)).toEqual([
        ["計程車預約", true],
      ]);
    });
  },
);

describe("original service products on a saved renewal draft", () => {
  it("shows and saves the original code together with an added one", async () => {
    const saved = {
      ...driverDetail.driverDraft!,
      supportedServiceProductCodes: ["enterprise_dispatch"],
    };
    mount(
      <SupplySubmissionDetailView
        initialDetail={{ ...driverDetail, driverDraft: saved }}
        source="live"
      />,
    );
    expect(products().filter(([, checked]) => checked)).toEqual([
      ["企業派車", true],
    ]);
    toggle("機場接送");
    const driverDraft = {
      ...saved,
      supportedServiceProductCodes: ["enterprise_dispatch", "airport_transfer"],
    };
    const body = await saveDetail({
      ...driverDetail,
      driverDraft,
      submission: { ...driverDetail.submission, revisionNo: 4 },
    });
    expect(body).toEqual({ expectedRevisionNo: 3, driverDraft });
  });
});

describe.each(["zh", "en"] as const)(
  "renewal comparison on the review page (%s)",
  (locale) => {
    const text = {
      zh: {
        name: "司機姓名",
        mobile: "行動電話",
        licenseNo: "職業駕照號碼",
        licenseExpiry: "駕照到期日",
        registrationNo: "執照號碼",
        registrationArea: "執照區域",
        registrationExpiry: "執照到期日",
        products: "支援產品",
        missing: "原值未提供",
        onlyDiff: "只看差異",
        all: "看全部",
      },
      en: {
        name: "Driver Name · name",
        mobile: "Mobile Phone · mobile",
        licenseNo: "Pro License No. · license no",
        licenseExpiry: "License Expiry · license expiry",
        registrationNo: "Taxi Reg. No. · registration no",
        registrationArea: "Taxi Reg. Area · registration area",
        registrationExpiry: "Taxi Reg. Expiry · registration expiry",
        products: "Supported Products · products",
        missing: "Original value not provided",
        onlyDiff: "View Diff Only",
        all: "View All",
      },
    }[locale];

    async function openReview(changes: Record<string, unknown> = {}) {
      admin.client = {
        getAdminSupplyReviewSubmission: vi.fn(async () => ({
          submission: { ...driverDetail.submission, status: "in_review" },
          driverDraft: {
            ...driverDetail.driverDraft!,
            supportedServiceProductCodes: ["enterprise_dispatch"],
            ...changes,
          },
          vehicleDraft: null,
          documents: [],
          // Exactly the driver fields SupplyReviewService#getSubmission returns.
          canonicalDriver: {
            driverId: "drv-1",
            name: driver.name,
            supportedServiceBuckets: ["business_dispatch"],
            workState: "available",
            licensesValid: false,
            lifecycleStatus: "active",
            licenseExpiry: driver.professionalDriverLicenseExpiry,
            professionalDriverLicenseExpiry:
              driver.professionalDriverLicenseExpiry,
            taxiDriverRegistrationExpiry: driver.taxiDriverRegistrationExpiry,
          },
        })),
      };
      render(
        <AdminLanguageProvider defaultLocale={locale}>
          <SupplyReviewDetailPage />
        </AdminLanguageProvider>,
      );
      await screen.findByText(text.name);
    }

    function reviewRows() {
      return Array.from(
        document.querySelectorAll<HTMLElement>("[data-diff-state]"),
      ).map((cell) => [
        cell.textContent,
        cell.dataset.diffState,
        cell.nextElementSibling?.nextElementSibling?.textContent,
      ]);
    }

    const notProvided = [
      [text.mobile, "not_provided", text.missing],
      [text.licenseNo, "not_provided", text.missing],
      [text.registrationNo, "not_provided", text.missing],
      [text.registrationArea, "not_provided", text.missing],
    ];

    it("marks nothing as different when the renewal repeats the current record", async () => {
      await openReview();
      expect(reviewRows()).toEqual([
        [text.name, "same", driver.name],
        [text.mobile, "not_provided", text.missing],
        [text.licenseNo, "not_provided", text.missing],
        [text.licenseExpiry, "same", "2025-10-01"],
        [text.registrationNo, "not_provided", text.missing],
        [text.registrationArea, "not_provided", text.missing],
        [text.registrationExpiry, "same", "2025-10-01"],
        [text.products, "same", "business_dispatch"],
      ]);
    });

    it("filters to real differences and keeps the rows it cannot compare", async () => {
      await openReview({
        professionalDriverLicenseExpiry: "2030-06-15",
        supportedServiceProductCodes: ["taxi_realtime"],
      });
      fireEvent.click(screen.getByText(text.onlyDiff));
      expect(reviewRows()).toEqual([
        notProvided[0],
        notProvided[1],
        [text.licenseExpiry, "different", "2025-10-01"],
        notProvided[2],
        notProvided[3],
        [text.products, "different", "business_dispatch"],
      ]);
      fireEvent.click(screen.getByText(text.all));
      expect(reviewRows()).toHaveLength(8);
    });
  },
);
