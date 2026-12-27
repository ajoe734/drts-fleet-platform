// @vitest-environment jsdom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FleetSupplyRenewalTargetsResponse,
  SupplyDocumentRecord,
  SupplyRenewalSubmissionType,
  SupplySubmissionRecord,
} from "@drts/contracts";
import {
  NewSupplyRenewalForm,
  NewVehicleSubmissionForm,
  SupplySubmissionDetailView,
} from "../../../apps/fleet-partner-portal-web/components/fleet-supply-workspace";
import { LanguageProvider as FleetLanguageProvider } from "../../../apps/fleet-partner-portal-web/lib/i18n";
import type { SupplySubmissionDetail } from "../../../apps/fleet-partner-portal-web/lib/fleet-portal-supply";
import SupplyReviewDetailPage from "../../../apps/platform-admin-web/app/supply-review/[submissionId]/page";
import { buildSideBySideDiff } from "../../../apps/platform-admin-web/app/supply-review/supply-review-shared";
import { LanguageProvider as AdminLanguageProvider } from "../../../apps/platform-admin-web/lib/i18n";

const navMocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  back: vi.fn(),
  submissionId: "sub-ren-ui-001",
}));

const adminClientState = vi.hoisted(() => ({
  client: null as any,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: navMocks.push,
    refresh: navMocks.refresh,
    back: navMocks.back,
  }),
  useParams: () => ({ submissionId: navMocks.submissionId }),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
  }: {
    children: React.ReactNode;
    href: string;
  }) => <a href={href}>{children}</a>,
}));

vi.mock("@/lib/admin-client", () => ({
  usePlatformAdminClient: () => adminClientState.client,
}));

const sampleTargets: FleetSupplyRenewalTargetsResponse = {
  fleetPartnerId: "fleet-ui-001",
  vehicles: [
    {
      vehicleId: "veh-canon-001",
      fleetPartnerId: "fleet-ui-001",
      plateNo: "TPE-9001",
      licenseType: "taxi",
      brand: "Toyota",
      model: "Camry Hybrid",
      modelYear: 2024,
      seatCount: 4,
      luggageCapacity: 2,
      businessArea: "台北市",
      supportedServiceProductCodes: ["taxi_realtime"],
      airportTransferEligible: true,
      fixedFareAllowed: true,
      doorCount: 4,
      color: "White",
      supplyLifecycle: "suspended",
      activeContractId: "contract-canon-001",
      activeContractStatus: "active",
      activeContractEndAt: "2028-12-31T23:59:59.000Z",
      activePolicyId: "policy-canon-001",
      activePolicyNo: "POL-OLD-001",
      activePolicyStatus: "expired",
      activePolicyEndAt: "2025-12-31T23:59:59.000Z",
      ready: false,
      reasonCodes: ["INSURANCE_EXPIRED"],
    },
  ],
  drivers: [
    {
      driverId: "drv-canon-001",
      fleetPartnerId: "fleet-ui-001",
      name: "林續期",
      mobile: "0912333444",
      professionalDriverLicenseNo: "PDL-UI-001",
      professionalDriverLicenseExpiry: "2025-10-01",
      taxiDriverRegistrationNo: "REG-UI-001",
      taxiDriverRegistrationArea: "台北市",
      taxiDriverRegistrationExpiry: "2025-10-01",
      supportedServiceProductCodes: ["taxi_realtime"],
      lifecycleStatus: "active",
      licensesValid: false,
      ready: false,
      reasonCodes: ["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED"],
    },
  ],
};

describe("BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025: Fleet & Platform Renewal UI", () => {
  beforeEach(() => {
    localStorage.clear();
    navMocks.push.mockReset();
    navMocks.refresh.mockReset();
    navMocks.back.mockReset();
    adminClientState.client = null;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows plate-collision renewal routing banner and link when vehicle onboarding hits PLATE_ALREADY_EXISTS", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: "PLATE_ALREADY_EXISTS",
            message:
              "A vehicle draft or canonical vehicle with this plate number is already registered.",
          },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetcher);

    render(
      <FleetLanguageProvider defaultLocale="zh">
        <NewVehicleSubmissionForm draftScope="fleet-ui-001:actor-1" />
      </FleetLanguageProvider>,
    );

    const plateInput = await screen.findByLabelText(/車牌/);
    fireEvent.change(plateInput, { target: { value: "TPE-9001" } });

    const submitBtn = screen.getByRole("button", { name: /建立草稿/ });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() =>
      expect(
        screen.getByRole("region", { name: /此車牌已存在於車隊核可車輛主檔/ }),
      ).toBeDefined(),
    );

    const renewalLink = screen.getByRole("link", {
      name: /前往既有供給續期送審 \(TPE-9001\)/,
    });
    expect(renewalLink.getAttribute("href")).toBe(
      "/supply/renewals/new?plateNo=TPE-9001",
    );
  });

  it("creates vehicle insurance_update and driver profile_correction drafts via NewSupplyRenewalForm with read-only plate and canonical target selection", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          data: {
            submission: {
              submissionId: "sub-veh-ren-001",
              fleetPartnerId: "fleet-ui-001",
              submissionType: "insurance_update",
              status: "draft",
              revisionNo: 1,
              subjectVehicleId: "veh-canon-001",
              canonicalVehicleId: "veh-canon-001",
            },
            vehicleDraft: {
              submissionId: "sub-veh-ren-001",
              plateNo: "TPE-9001",
              licenseType: "taxi",
              brand: "Toyota",
              model: "Camry Hybrid",
              modelYear: 2024,
              seatCount: 4,
              luggageCapacity: 2,
              businessArea: "台北市",
              supportedServiceProductCodes: ["taxi_realtime"],
              airportTransferEligible: true,
              fixedFareAllowed: true,
              currentDriverSubmissionId: null,
              doorCount: 4,
              color: "White",
            },
            driverDraft: null,
            documents: [],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            submission: {
              submissionId: "sub-drv-ren-001",
              fleetPartnerId: "fleet-ui-001",
              submissionType: "profile_correction",
              status: "draft",
              revisionNo: 1,
              subjectDriverId: "drv-canon-001",
              canonicalDriverId: "drv-canon-001",
            },
            driverDraft: {
              submissionId: "sub-drv-ren-001",
              name: "林續期",
              mobile: "0912333444",
              professionalDriverLicenseNo: "PDL-UI-001",
              professionalDriverLicenseExpiry: "2030-10-01",
              taxiDriverRegistrationNo: "REG-UI-001",
              taxiDriverRegistrationArea: "台北市",
              taxiDriverRegistrationExpiry: "2030-10-01",
              supportedServiceProductCodes: ["taxi_realtime"],
              preferredVehicleSubmissionId: null,
            },
            vehicleDraft: null,
            documents: [],
          },
        }),
      );
    vi.stubGlobal("fetch", fetcher);

    render(
      <FleetLanguageProvider defaultLocale="zh">
        <NewSupplyRenewalForm
          draftScope="fleet-ui-001:actor-1"
          initialTargets={sampleTargets}
          initialPlateNo="TPE-9001"
        />
      </FleetLanguageProvider>,
    );

    // Shows canonical summary for TPE-9001 and read-only plate field
    expect(
      screen.getByText(/目前主檔效期與派工狀態 \(veh-canon-001 · TPE-9001\)/),
    ).toBeDefined();
    const plateField = screen.getByDisplayValue("TPE-9001") as HTMLInputElement;
    expect(plateField.readOnly).toBe(true);

    // Submit vehicle insurance_update draft creation
    const createBtn = screen.getByRole("button", { name: /建立草稿/ });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "/control-plane-proxy/fleet-partner/supply-submissions/renewals",
    );
    const vehicleCreateBody = JSON.parse(
      String(fetcher.mock.calls[0]?.[1]?.body),
    );
    expect(vehicleCreateBody).toMatchObject({
      submissionType: "insurance_update",
      subjectVehicleId: "veh-canon-001",
      vehicleDraft: expect.objectContaining({
        plateNo: "TPE-9001",
        brand: "Toyota",
      }),
    });
    expect(navMocks.push).toHaveBeenCalledWith(
      "/supply/submissions/sub-veh-ren-001",
    );

    // Switch to driver license renewal (profile_correction)
    const typeSelect = screen.getByLabelText(/續期送審類型/);
    fireEvent.change(typeSelect, { target: { value: "profile_correction" } });

    expect(
      await screen.findByText(/目前主檔效期與派工狀態 \(drv-canon-001\)/),
    ).toBeDefined();

    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    const driverCreateBody = JSON.parse(
      String(fetcher.mock.calls[1]?.[1]?.body),
    );
    expect(driverCreateBody).toMatchObject({
      submissionType: "profile_correction",
      subjectDriverId: "drv-canon-001",
      driverDraft: expect.objectContaining({
        name: "林續期",
        professionalDriverLicenseNo: "PDL-UI-001",
      }),
    });
    expect(navMocks.push).toHaveBeenCalledWith(
      "/supply/submissions/sub-drv-ren-001",
    );
  });

  it("updates both driver license and registration expiry dates sequentially in NewSupplyRenewalForm and creates a single profile_correction draft", async () => {
    const targetsWithMultipleDrivers: FleetSupplyRenewalTargetsResponse = {
      ...sampleTargets,
      drivers: [
        {
          driverId: "drv-other-000",
          fleetPartnerId: "fleet-ui-001",
          name: "王其他",
          mobile: "0912000111",
          professionalDriverLicenseNo: "PDL-OTHER-000",
          professionalDriverLicenseExpiry: "2024-01-01",
          taxiDriverRegistrationNo: "REG-OTHER-000",
          taxiDriverRegistrationArea: "新北市",
          taxiDriverRegistrationExpiry: "2024-02-01",
          supportedServiceProductCodes: ["taxi_realtime"],
          lifecycleStatus: "active",
          licensesValid: false,
          ready: false,
          reasonCodes: ["DRIVER_LICENSE_EXPIRED"],
        },
        ...sampleTargets.drivers,
      ],
    };

    const fetcher = vi.fn().mockResolvedValueOnce(
      Response.json({
        data: {
          submission: {
            submissionId: "sub-drv-ren-dates-001",
            fleetPartnerId: "fleet-ui-001",
            submissionType: "profile_correction",
            status: "draft",
            revisionNo: 1,
            subjectDriverId: "drv-canon-001",
            canonicalDriverId: "drv-canon-001",
          },
          driverDraft: {
            submissionId: "sub-drv-ren-dates-001",
            name: "林續期",
            mobile: "0912333444",
            professionalDriverLicenseNo: "PDL-UI-001",
            professionalDriverLicenseExpiry: "2030-06-15",
            taxiDriverRegistrationNo: "REG-UI-001",
            taxiDriverRegistrationArea: "台北市",
            taxiDriverRegistrationExpiry: "2031-03-20",
            supportedServiceProductCodes: ["taxi_realtime"],
            preferredVehicleSubmissionId: null,
          },
          vehicleDraft: null,
          documents: [],
        },
      }),
    );
    vi.stubGlobal("fetch", fetcher);

    const { container } = render(
      <FleetLanguageProvider defaultLocale="zh">
        <NewSupplyRenewalForm
          draftScope="fleet-ui-001:actor-1"
          initialTargets={targetsWithMultipleDrivers}
        />
      </FleetLanguageProvider>,
    );

    const typeSelect = container.querySelector(
      "#form-new-renewal-submissionType",
    ) as HTMLSelectElement;
    expect(typeSelect).not.toBeNull();
    fireEvent.change(typeSelect, { target: { value: "profile_correction" } });

    const driverSelect = container.querySelector(
      "#form-new-renewal-subjectDriverId",
    ) as HTMLSelectElement;
    expect(driverSelect).not.toBeNull();
    fireEvent.change(driverSelect, { target: { value: "drv-canon-001" } });

    expect(
      await screen.findByText(/目前主檔效期與派工狀態 \(drv-canon-001\)/),
    ).toBeDefined();

    const licenseExpiryInput = container.querySelector(
      "#form-new-renewal-driver-licenseExpiry",
    ) as HTMLInputElement;
    const registrationExpiryInput = container.querySelector(
      "#form-new-renewal-driver-registrationExpiry",
    ) as HTMLInputElement;
    expect(licenseExpiryInput.value).toBe("2025-10-01");
    expect(registrationExpiryInput.value).toBe("2025-10-01");

    fireEvent.change(licenseExpiryInput, { target: { value: "2030-06-15" } });
    fireEvent.change(registrationExpiryInput, {
      target: { value: "2031-03-20" },
    });

    expect(licenseExpiryInput.value).toBe("2030-06-15");
    expect(registrationExpiryInput.value).toBe("2031-03-20");

    const createBtn = screen.getByRole("button", { name: /建立草稿/ });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "/control-plane-proxy/fleet-partner/supply-submissions/renewals",
    );
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe("POST");
    const requestHeaders = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
    expect(requestHeaders.get("idempotency-key")).toBeTruthy();

    const driverCreateBody = JSON.parse(
      String(fetcher.mock.calls[0]?.[1]?.body),
    );
    expect(driverCreateBody).toMatchObject({
      submissionType: "profile_correction",
      subjectDriverId: "drv-canon-001",
      driverDraft: expect.objectContaining({
        name: "林續期",
        professionalDriverLicenseNo: "PDL-UI-001",
        professionalDriverLicenseExpiry: "2030-06-15",
        taxiDriverRegistrationNo: "REG-UI-001",
        taxiDriverRegistrationExpiry: "2031-03-20",
      }),
    });
    expect(navMocks.push).toHaveBeenCalledTimes(1);
    expect(navMocks.push).toHaveBeenCalledWith(
      "/supply/submissions/sub-drv-ren-dates-001",
    );
    expect(navMocks.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    "insurance_update",
    "contract_update",
    "profile_correction",
  ] as const)(
    "posts the edited %s draft once for the selected target and opens the returned submission",
    async (submissionType) => {
      const isDriver = submissionType === "profile_correction";
      const targets: FleetSupplyRenewalTargetsResponse = {
        ...sampleTargets,
        drivers: [
          ...sampleTargets.drivers,
          { ...sampleTargets.drivers[0]!, driverId: "drv-2", name: "陳續期" },
        ],
        vehicles: [
          ...sampleTargets.vehicles,
          {
            ...sampleTargets.vehicles[0]!,
            vehicleId: "veh-2",
            plateNo: "TPE-9002",
          },
        ],
      };
      const submissionId = `sub-edited-${submissionType}`;
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json({
          data: {
            submission: { submissionId, submissionType, status: "draft" },
          },
        }),
      );
      vi.stubGlobal("fetch", fetcher);
      const { container } = render(
        <FleetLanguageProvider defaultLocale="zh">
          <NewSupplyRenewalForm
            draftScope="fleet-ui-001:actor-1"
            initialTargets={targets}
            initialSubmissionType={submissionType}
          />
        </FleetLanguageProvider>,
      );
      function change(id: string, value: string) {
        const input = container.querySelector(`#form-new-renewal-${id}`)!;
        expect(input.matches(":disabled, [readonly]")).toBe(false);
        fireEvent.change(input, { target: { value } });
      }
      if (isDriver) {
        change("subjectDriverId", "drv-2");
        change("driver-licenseNo", "PDL-UI-009");
        change("driver-licenseExpiry", "2030-06-15");
        change("driver-registrationNo", "REG-UI-009");
        change("driver-registrationArea", "台南市");
        change("driver-registrationExpiry", "2031-03-20");
      } else {
        change("subjectVehicleId", "veh-2");
        expect(
          screen.getByDisplayValue("TPE-9002").hasAttribute("readonly"),
        ).toBe(true);
        change("vehicle-brand", "Toyota-A");
        change("vehicle-model", "Camry-B");
      }

      expect(fetcher).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /建立草稿/ }));
      await waitFor(() => expect(navMocks.refresh).toHaveBeenCalledTimes(1));
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [url, request] = fetcher.mock.calls[0]!;
      expect(url).toBe(
        "/control-plane-proxy/fleet-partner/supply-submissions/renewals",
      );
      expect(request?.method).toBe("POST");
      expect(new Headers(request?.headers).get("idempotency-key")).toBeTruthy();
      expect(JSON.parse(String(request?.body))).toEqual(
        isDriver
          ? {
              submissionType,
              subjectDriverId: "drv-2",
              driverDraft: expect.objectContaining({
                name: "陳續期",
                professionalDriverLicenseNo: "PDL-UI-009",
                professionalDriverLicenseExpiry: "2030-06-15",
                taxiDriverRegistrationNo: "REG-UI-009",
                taxiDriverRegistrationArea: "台南市",
                taxiDriverRegistrationExpiry: "2031-03-20",
              }),
            }
          : {
              submissionType,
              subjectVehicleId: "veh-2",
              vehicleDraft: expect.objectContaining({
                plateNo: "TPE-9002",
                brand: "Toyota-A",
                model: "Camry-B",
              }),
            },
      );
      expect(navMocks.push).toHaveBeenCalledTimes(1);
      expect(navMocks.push).toHaveBeenCalledWith(
        `/supply/submissions/${submissionId}`,
      );
    },
  );

  it("recovers original renewal submission from NewSupplyRenewalForm when create ACK is lost and retry receives 409 ACTIVE_RENEWAL_SUBMISSION_EXISTS", async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(
        new TypeError("Simulated response lost after actual service commit"),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "ACTIVE_RENEWAL_SUBMISSION_EXISTS",
              message:
                "An active insurance_update submission already exists for this target (sub-veh-ren-ack-001).",
              details: {
                existingSubmissionId: "sub-veh-ren-ack-001",
                existingStatus: "draft",
              },
            },
          },
          { status: 409 },
        ),
      );
    vi.stubGlobal("fetch", fetcher);

    render(
      <FleetLanguageProvider defaultLocale="zh">
        <NewSupplyRenewalForm
          draftScope="fleet-ui-001:actor-1"
          initialTargets={sampleTargets}
        />
      </FleetLanguageProvider>,
    );

    const createBtn = screen.getByRole("button", { name: /建立草稿/ });
    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(/Simulated response lost after actual service commit/),
      ).toBeDefined();
    });

    const firstHeaders = new Headers(fetcher.mock.calls[0]?.[1]?.headers);
    const firstKey = firstHeaders.get("idempotency-key");
    expect(firstKey).toBeTruthy();

    await act(async () => {
      fireEvent.click(createBtn);
    });

    await waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(
        screen.getByText(
          /An active insurance_update submission already exists for this target/,
        ),
      ).toBeDefined();
    });

    const secondHeaders = new Headers(fetcher.mock.calls[1]?.[1]?.headers);
    expect(secondHeaders.get("idempotency-key")).toBe(firstKey);
    expect(navMocks.push).toHaveBeenCalledWith(
      "/supply/submissions/sub-veh-ren-ack-001",
    );
    const recoveryLink = screen.getByRole("link", {
      name: /開啟送件 \(sub-veh-ren-ack-001\)/,
    });
    expect(recoveryLink.getAttribute("href")).toBe(
      "/supply/submissions/sub-veh-ren-ack-001",
    );
  });

  function contractFixture() {
    const initialDetail: SupplySubmissionDetail = {
      submission: {
        submissionId: "sub-veh-ren-002",
        fleetPartnerId: "fleet-ui-001",
        submissionType: "contract_update",
        status: "draft",
        revisionNo: 1,
        subjectDriverId: null,
        subjectVehicleId: "veh-canon-001",
        submittedBy: null,
        submittedAt: null,
        reviewStartedBy: null,
        reviewStartedAt: null,
        reviewedBy: null,
        reviewedAt: null,
        reviewReasonCode: null,
        reviewComment: null,
        canonicalDriverId: null,
        canonicalVehicleId: "veh-canon-001",
        canonicalContractId: "contract-canon-001",
        canonicalPolicyId: "policy-canon-001",
        createdAt: "2026-10-25T10:00:00.000Z",
        updatedAt: "2026-10-25T10:00:00.000Z",
      },
      driverDraft: null,
      vehicleDraft: {
        submissionId: "sub-veh-ren-002",
        plateNo: "TPE-9001",
        licenseType: "taxi",
        brand: "Toyota",
        model: "Camry Hybrid",
        modelYear: 2024,
        seatCount: 4,
        luggageCapacity: 2,
        businessArea: "台北市",
        supportedServiceProductCodes: ["taxi_realtime"],
        airportTransferEligible: true,
        fixedFareAllowed: true,
        currentDriverSubmissionId: null,
        doorCount: 4,
        color: "White",
      },
      documents: [],
      reviewEvents: [],
    };

    const uploadedDoc: SupplyDocumentRecord = {
      documentId: "doc-contract-001",
      fleetPartnerId: "fleet-ui-001",
      submissionId: "sub-veh-ren-002",
      documentType: "fleet_participation_contract",
      fileObjectKey: "fleet-supply/fleet-ui-001/sub-veh-ren-002/contract.pdf",
      originalFileName: "renewed-contract.pdf",
      contentType: "application/pdf",
      fileSize: 12,
      checksumSha256: "b".repeat(64),
      effectiveFrom: "2026-01-01",
      effectiveUntil: "2031-12-31",
      reviewStatus: "pending",
      reviewComment: null,
      uploadedBy: "actor-1",
      uploadedAt: "2026-10-25T10:05:00.000Z",
    };

    return { initialDetail, uploadedDoc };
  }

  function pendingDetail() {
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    return { response, resolve };
  }

  function uploadFixture(
    type: SupplyRenewalSubmissionType = "contract_update",
  ) {
    const { initialDetail, uploadedDoc } = contractFixture();
    const { submission } = initialDetail;
    submission.submissionType = type;
    if (type === "profile_correction") {
      const driver = sampleTargets.drivers[0]!;
      submission.canonicalVehicleId = null;
      submission.canonicalDriverId = driver.driverId;
      submission.subjectDriverId = driver.driverId;
      submission.subjectVehicleId = null;
      initialDetail.driverDraft = {
        ...driver,
        submissionId: submission.submissionId,
        preferredVehicleSubmissionId: null,
      };
      initialDetail.vehicleDraft = null;
    }
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const view = (detail: SupplySubmissionDetail) => (
      <FleetLanguageProvider defaultLocale="zh">
        <SupplySubmissionDetailView initialDetail={detail} source="live" />
      </FleetLanguageProvider>
    );
    const page = render(view(initialDetail));
    const field = (id: string) =>
      page.container.querySelector<HTMLInputElement | HTMLSelectElement>(
        "#upload-" + id,
      )!;
    const upload = screen.getByRole<HTMLButtonElement>("button", {
      name: /建立 upload intent 並確認/,
    });
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: /^送審/,
    });
    const documents: SupplyDocumentRecord[] = [];
    const detail = () => ({
      ...initialDetail,
      submission: { ...submission, revisionNo: documents.length + 1 },
      documents: [...documents],
    });
    const select = (documentType: SupplyDocumentRecord["documentType"]) => {
      const name = documentType + ".pdf";
      fireEvent.change(field("doc-type"), { target: { value: documentType } });
      fireEvent.change(field("file"), {
        target: {
          files: [
            new File(["contract-pdf"], name, { type: "application/pdf" }),
          ],
        },
      });
      fireEvent.change(field("effective-from"), {
        target: { value: uploadedDoc.effectiveFrom },
      });
      fireEvent.change(field("effective-until"), {
        target: { value: uploadedDoc.effectiveUntil },
      });
      return {
        ...uploadedDoc,
        documentType,
        documentId: documentType,
        fileObjectKey: "proof/" + name,
        originalFileName: name,
      };
    };
    const start = async (
      doc: SupplyDocumentRecord,
      reply?: Promise<Response>,
    ) => {
      documents.push(doc);
      request
        .mockResolvedValueOnce(
          Response.json({
            data: {
              submissionId: submission.submissionId,
              objectKey: doc.fileObjectKey,
              uploadUrl:
                "/api/fleet-partner/supply-submissions/" +
                submission.submissionId +
                "/documents/content",
              method: "PUT",
              headers: {},
            },
          }),
        )
        .mockResolvedValueOnce(Response.json({ data: { scan_state: "clean" } }))
        .mockResolvedValueOnce(Response.json({ data: doc }))
        .mockReturnValueOnce(
          reply ?? Promise.resolve(Response.json({ data: detail() })),
        );
      fireEvent.click(upload);
      await waitFor(() =>
        expect(request).toHaveBeenCalledTimes(4 * documents.length),
      );
    };
    return {
      select,
      start,
      view,
      page,
      field,
      request,
      upload,
      submit,
      detail,
    };
  }

  describe.each(["normal", "delayed"])("%s detail response", (timing) => {
    it.each([
      [
        "profile_correction",
        "professional_driver_license",
        "taxi_driver_registration",
      ],
      [
        "contract_update",
        "fleet_participation_contract",
        "vehicle_registration",
      ],
      ["insurance_update", "insurance_policy", null],
    ] as const)(
      "keeps the confirmed %s revision until the next file and submit",
      async (type, first, second) => {
        const {
          select,
          start,
          field,
          request,
          upload,
          submit,
          detail,
          page,
          view,
        } = uploadFixture(type);
        const save = screen.getByRole<HTMLButtonElement>("button", {
          name: /儲存草稿/,
        });
        const revision = () =>
          screen.getByText("版本").nextElementSibling?.textContent;
        const types = second ? [first, second] : [first];
        for (const documentType of types) {
          const previous = detail();
          const doc = select(documentType);
          const held = timing === "delayed" ? pendingDetail() : null;
          await start(doc, held?.response);
          if (held) {
            for (const id of [
              "doc-type",
              "file",
              "effective-from",
              "effective-until",
            ]) {
              expect(field(id).disabled).toBe(true);
            }
            expect(upload.disabled).toBe(true);
            expect(submit.disabled).toBe(true);
            expect(save.disabled).toBe(true);
            if (previous.documents.length) {
              expect(
                screen.getByRole<HTMLButtonElement>("button", { name: "刪除" })
                  .disabled,
              ).toBe(true);
            }
            await act(async () =>
              held.resolve(Response.json({ data: detail() })),
            );
          }
          await waitFor(() => expect(field("doc-type").disabled).toBe(false));
          expect(field("file").disabled).toBe(false);
          expect(revision()).toBe(String(previous.submission.revisionNo + 1));
          if (previous.documents.length) {
            // The router refresh triggered by the first file can arrive after the second GET.
            page.rerender(view(previous));
            expect(revision()).toBe("3");
          }
          for (const row of detail().documents) {
            expect(
              screen
                .getByRole("link", { name: row.originalFileName })
                .getAttribute("href"),
            ).toContain(`/documents/${row.documentId}/download`);
          }
        }
        const next = detail();
        next.submission.status = "submitted";
        next.submission.revisionNo++;
        request
          .mockResolvedValueOnce(Response.json({ data: next }))
          .mockResolvedValueOnce(Response.json({ data: next }));
        await act(async () => {
          fireEvent.click(submit);
        });
        const writes = request.mock.calls
          .filter(([, init]) => init.method === "POST")
          .map(([url, init]) => {
            const body = JSON.parse(init.body);
            return [
              url.split("/").pop(),
              body.expectedRevisionNo,
              body.documentType,
            ];
          });
        expect(writes).toEqual([
          ["upload-url", 1, first],
          ["confirm", 1, first],
          ...(second
            ? [
                ["upload-url", 2, second],
                ["confirm", 2, second],
              ]
            : []),
          ["submit", second ? 3 : 2, undefined],
        ]);
        expect(
          request.mock.calls.filter(([, init]) => init.method === "PUT"),
        ).toHaveLength(types.length);
      },
    );
  });

  it("retries only the failed detail read and surfaces a later writer's real revision conflict", async () => {
    const { select, start, request, upload, detail, field } = uploadFixture();
    const doc = select("fleet_participation_contract");
    await start(
      doc,
      Promise.resolve(
        Response.json(
          { error: { message: "initial read failed" } },
          { status: 503 },
        ),
      ),
    );
    expect(await screen.findByText("initial read failed")).toBeDefined();
    expect(field("doc-type").disabled).toBe(true);
    expect(field("file").disabled).toBe(true);
    expect(upload.disabled).toBe(false);
    request.mockResolvedValueOnce(Response.json({ data: detail() }));
    fireEvent.click(upload);
    expect(await screen.findByText(doc.originalFileName)).toBeDefined();
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[4]![1].method ?? "GET").toBe("GET");
    expect(field("file").disabled).toBe(false);
    select("vehicle_registration");
    request.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "SUBMISSION_REVISION_CONFLICT",
            message: "changed by another editor",
          },
        },
        { status: 409 },
      ),
    );
    fireEvent.click(upload);
    expect(await screen.findByText("changed by another editor")).toBeDefined();
    expect(request).toHaveBeenCalledTimes(6);
    expect(JSON.parse(request.mock.calls[5]![1].body).expectedRevisionNo).toBe(
      2,
    );
    expect(field("file").disabled).toBe(false);
    expect(screen.getByText(doc.originalFileName)).toBeDefined();
  });

  it.each(["switch", "unmount"])(
    "ignores a late document read after %s",
    async (action) => {
      const { view, page, select, start, field, detail } = uploadFixture();
      const held = pendingDetail();
      const doc = select("fleet_participation_contract");
      await start(doc, held.response);
      if (action === "switch") {
        const { initialDetail: other } = contractFixture();
        other.submission.submissionId = "second-request";
        page.rerender(view(other));
        expect(field("doc-type").disabled).toBe(false);
        select("vehicle_registration");
      } else page.unmount();
      await act(async () => {
        held.resolve(Response.json({ data: detail() }));
      });
      expect(screen.queryByText(doc.originalFileName)).toBeNull();
      expect(navMocks.refresh).not.toHaveBeenCalled();
      if (action === "switch")
        expect(field("doc-type").value).toBe("vehicle_registration");
    },
  );

  it("saves renewal draft via /renewal endpoint, uploads proof via C125, and submits from SupplySubmissionDetailView", async () => {
    const { initialDetail, uploadedDoc } = contractFixture();
    const fetcher = vi
      .fn()
      // 1. Save renewal draft PUT .../renewal
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...initialDetail,
            submission: { ...initialDetail.submission, revisionNo: 2 },
          },
        }),
      )
      // 2. Refresh detail GET
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...initialDetail,
            submission: { ...initialDetail.submission, revisionNo: 2 },
          },
        }),
      )
      // 3. Upload intent POST .../documents/upload-url
      .mockResolvedValueOnce(
        Response.json({
          data: {
            submissionId: "sub-veh-ren-002",
            objectKey: uploadedDoc.fileObjectKey,
            uploadUrl:
              "/api/fleet-partner/supply-submissions/sub-veh-ren-002/documents/content?objectKey=key-c",
            method: "PUT",
            headers: { "content-type": "application/pdf" },
          },
        }),
      )
      // 4. Upload bytes PUT
      .mockResolvedValueOnce(Response.json({ data: { scan_state: "clean" } }))
      // 5. Confirm upload POST .../documents/confirm
      .mockResolvedValueOnce(Response.json({ data: uploadedDoc }))
      // 6. Finalize canonical readback GET
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...initialDetail,
            submission: { ...initialDetail.submission, revisionNo: 3 },
            documents: [uploadedDoc],
          },
        }),
      )
      // 7. Submit POST .../submit
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...initialDetail,
            submission: {
              ...initialDetail.submission,
              status: "submitted",
              revisionNo: 4,
            },
            documents: [uploadedDoc],
          },
        }),
      )
      // 8. Refresh detail GET after submit
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...initialDetail,
            submission: {
              ...initialDetail.submission,
              status: "submitted",
              revisionNo: 4,
            },
            documents: [uploadedDoc],
          },
        }),
      );
    vi.stubGlobal("fetch", fetcher);

    render(
      <FleetLanguageProvider defaultLocale="zh">
        <SupplySubmissionDetailView
          initialDetail={initialDetail}
          source="live"
        />
      </FleetLanguageProvider>,
    );

    // Default document type for contract_update is fleet_participation_contract
    const docTypeSelect = screen.getByLabelText(
      /文件類型/,
    ) as HTMLSelectElement;
    expect(docTypeSelect.value).toBe("fleet_participation_contract");

    // Plate input is read-only for contract_update
    const plateField = screen.getByDisplayValue("TPE-9001") as HTMLInputElement;
    expect(plateField.readOnly).toBe(true);

    // Save draft calls PUT .../renewal
    const saveBtn = await screen.findByRole("button", { name: /儲存草稿/ });
    await waitFor(() =>
      expect((saveBtn as HTMLButtonElement).disabled).toBe(false),
    );
    await act(async () => {
      fireEvent.click(saveBtn);
    });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "/control-plane-proxy/fleet-partner/supply-submissions/sub-veh-ren-002/renewal",
    );
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe("PUT");

    // Upload contract proof via C125
    const file = new File(["contract-pdf"], "renewed-contract.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(screen.getByLabelText(/檔名/), {
      target: { files: [file] },
    });
    fireEvent.change(screen.getByLabelText(/生效起/), {
      target: { value: "2026-01-01" },
    });
    fireEvent.change(screen.getByLabelText(/到期/), {
      target: { value: "2031-12-31" },
    });

    const uploadBtn = screen.getByRole("button", {
      name: /建立 upload intent 並確認/,
    });
    await act(async () => {
      fireEvent.click(uploadBtn);
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(6));
    expect(await screen.findByText("renewed-contract.pdf")).toBeDefined();

    // Submit renewal for review
    const submitBtn = screen.getByRole("button", { name: /^送審/ });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(8));
    expect(fetcher.mock.calls[6]?.[0]).toBe(
      "/control-plane-proxy/fleet-partner/supply-submissions/sub-veh-ren-002/submit",
    );
  });

  it("renders renewal target diff and executes review/approve in Platform Admin SupplyReviewDetailPage", async () => {
    navMocks.submissionId = "sub-ren-admin-001";
    const submission: SupplySubmissionRecord = {
      submissionId: "sub-ren-admin-001",
      fleetPartnerId: "fleet-ui-001",
      submissionType: "insurance_update",
      status: "in_review",
      revisionNo: 3,
      subjectDriverId: null,
      subjectVehicleId: "veh-canon-001",
      submittedBy: "fleet-manager-1",
      submittedAt: "2026-10-25T10:10:00.000Z",
      reviewStartedBy: "platform-reviewer-1",
      reviewStartedAt: "2026-10-25T10:15:00.000Z",
      reviewedBy: null,
      reviewedAt: null,
      reviewReasonCode: null,
      reviewComment: null,
      canonicalDriverId: null,
      canonicalVehicleId: "veh-canon-001",
      canonicalContractId: "contract-canon-001",
      canonicalPolicyId: "policy-canon-001",
      createdAt: "2026-10-25T10:00:00.000Z",
      updatedAt: "2026-10-25T10:15:00.000Z",
    };

    const approveMock = vi.fn(async () => ({
      ...submission,
      status: "approved",
      revisionNo: 4,
      canonicalPolicyId: "policy-canon-renewed-002",
      reviewedBy: "platform-reviewer-1",
      reviewedAt: "2026-10-25T10:20:00.000Z",
    }));

    adminClientState.client = {
      getAdminSupplyReviewSubmission: vi.fn(async () => ({
        submission,
        vehicleDraft: {
          submissionId: submission.submissionId,
          plateNo: "TPE-9001",
          licenseType: "taxi",
          brand: "Toyota",
          model: "Camry Hybrid",
          modelYear: 2024,
          seatCount: 4,
          luggageCapacity: 2,
          businessArea: "台北市",
          supportedServiceProductCodes: ["taxi_realtime"],
          airportTransferEligible: true,
          fixedFareAllowed: true,
          currentDriverSubmissionId: null,
          doorCount: 4,
          color: "White",
        },
        driverDraft: null,
        documents: [
          {
            documentId: "doc-ins-new-001",
            fleetPartnerId: "fleet-ui-001",
            submissionId: submission.submissionId,
            documentType: "insurance_policy",
            fileObjectKey: "key-ins",
            originalFileName: "renewed-policy-2030.pdf",
            contentType: "application/pdf",
            fileSize: 1024,
            checksumSha256: "c".repeat(64),
            effectiveFrom: "2026-01-01",
            effectiveUntil: "2030-12-31",
            reviewStatus: "pending",
            reviewComment: null,
            uploadedBy: "fleet-manager-1",
            uploadedAt: "2026-10-25T10:05:00.000Z",
          },
        ],
        canonicalVehicle: {
          vehicleId: "veh-canon-001",
          plateNo: "TPE-9001",
          operatingArea: "台北市",
          supportedServiceBuckets: ["standard_taxi"],
          dispatchableFlag: false,
          insuranceStatus: "expired",
          supplyLifecycle: {
            insurance: {
              endAt: "2025-12-31T23:59:59.000Z",
            },
            contract: {
              endAt: "2028-12-31T23:59:59.000Z",
            },
          },
        },
      })),
      approveAdminSupplySubmission: approveMock,
    };

    // Verify buildSideBySideDiff directly includes renewed insurance date against expired canonical date
    const diffRows = buildSideBySideDiff(
      "sub-ren-admin-001",
      "insurance_update",
      {
        submissionId: "sub-ren-admin-001",
        plateNo: "TPE-9001",
        licenseType: "taxi",
        brand: "Toyota",
        model: "Camry Hybrid",
        modelYear: 2024,
        seatCount: 4,
        luggageCapacity: 2,
        businessArea: "台北市",
        supportedServiceProductCodes: ["taxi_realtime"],
        airportTransferEligible: true,
        fixedFareAllowed: true,
        currentDriverSubmissionId: null,
        doorCount: 4,
        color: "White",
      },
      null,
      {
        vehicleId: "veh-canon-001",
        plateNo: "TPE-9001",
        insuranceStatus: "expired",
        supplyLifecycle: {
          insurance: { endAt: "2025-12-31T23:59:59.000Z" },
        },
      },
      null,
      [
        {
          documentId: "doc-ins-new-001",
          fleetPartnerId: "fleet-ui-001",
          submissionId: "sub-ren-admin-001",
          documentType: "insurance_policy",
          fileObjectKey: "key-ins",
          originalFileName: "renewed-policy-2030.pdf",
          contentType: "application/pdf",
          fileSize: 1024,
          checksumSha256: "c".repeat(64),
          effectiveFrom: "2026-01-01",
          effectiveUntil: "2030-12-31",
          reviewStatus: "pending",
          reviewComment: null,
          uploadedBy: "fleet-manager-1",
          uploadedAt: "2026-10-25T10:05:00.000Z",
        },
      ],
    );
    const insuranceRow = diffRows.find((r) => r.label.includes("保險到期"));
    expect(insuranceRow).toEqual({
      label: "保險到期 · insurance until",
      submitted: "2030-12-31",
      canonical: "2025-12-31",
      changed: true,
    });

    render(
      <AdminLanguageProvider defaultLocale="zh">
        <SupplyReviewDetailPage />
      </AdminLanguageProvider>,
    );

    await screen.findByText(/同車續保更新/);
    expect(screen.getAllByText(/veh-canon-001/).length).toBeGreaterThan(0);
    expect(screen.getByText("2030-12-31")).toBeDefined();

    const approveBtn = await screen.findByRole("button", {
      name: /核可並更新資料/,
    });
    fireEvent.click(approveBtn);

    const confirmBtn = await screen.findByRole("button", {
      name: /確認核可/,
    });
    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    await waitFor(() =>
      expect(approveMock).toHaveBeenCalledWith(
        "sub-ren-admin-001",
        expect.objectContaining({
          expectedRevisionNo: 3,
          reasonCode: "manual_screening",
        }),
      ),
    );
    expect(await screen.findByText("policy-canon-renewed-002")).toBeDefined();
  });
});
