// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import Link from "next/link";
import { revalidatePath } from "next/cache";
import * as jsxRuntime from "react/jsx-runtime";
import * as contracts from "../../../packages/contracts/src/index";
import * as sharedApi from "../../../packages/api-client/src/index";
import * as uiWeb from "../../../packages/ui-web/src/index";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";
import type { TenantBookingDraftValues } from "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form-utils";
import {
  buildTenantBookingCreateCommand,
  getDefaultDateTimeLocalValue,
} from "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form-utils";
import type { TenantBookingCreatePageModel } from "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import AddressesPage from "../../../apps/tenant-console-web/app/addresses/page";
import NewBookingPage from "../../../apps/tenant-console-web/app/bookings/new/page";
import { t as translate } from "../../../apps/tenant-console-web/lib/translations";
// The real server page is the query consumer under test; the client form is
// not mounted in this socket-free server-element test. Its actual typed builder
// runs below; browser interaction is separately unclaimed.
vi.mock(
  "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form",
  () => ({ TenantBookingCreateForm: () => null }),
);
const client = vi.hoisted(() => ({
  get: vi.fn(),
  listPassengers: vi.fn(),
  listAddresses: vi.fn(),
  listAddressExportView: vi.fn(),
  listCostCenters: vi.fn(),
  getIdentityContext: vi.fn(),
  getProductRuleCatalog: vi.fn(),
  createTenantBooking: vi.fn(),
}));
const portalAuthority = vi.hoisted(() => ({
  getTenantRoleSnapshot: vi.fn(),
  requireCapability: vi.fn((allowed: boolean, message: string) => {
    if (!allowed) throw new Error(message);
  }),
}));
const navigation = vi.hoisted(() => ({
  redirect: vi.fn((href: string): never => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { href });
  }),
}));
vi.mock("@/lib/api-client", () => ({ getTenantClient: async () => client }));
vi.mock("@/lib/server-locale", () => ({ getServerLocale: async () => "en" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => navigation);
// Reuse the existing app-root loader so the portal keeps its own @/ boundary.
// Only original external IO is supplied; the real page and action are executed.
const portalRoot = resolve("apps/tenant-portal-web");
const loadPortalUi = createUiModuleLoader(portalRoot, {
  "react/jsx-runtime": jsxRuntime,
  "@drts/contracts": contracts,
  "@drts/api-client": sharedApi,
  "@drts/ui-web": uiWeb,
  "next/link": { __esModule: true, default: Link },
  "next/cache": { revalidatePath },
  "next/navigation": navigation,
  "@/lib/api-client": { getTenantClient: async () => client },
  "@/lib/rbac": portalAuthority,
});
const { default: PortalNewBookingPage } = loadPortalUi<{
  default(props: {
    searchParams: Promise<{ error?: string; idempotencyKey?: string }>;
  }): Promise<unknown>;
}>(resolve(portalRoot, "app/bookings/new/page.tsx"));
const tenantId = "tenant-demo-001";
const tenant = new TenantPartnerService(new AuditNotificationService());
const addresses = tenant.listAddresses(tenantId);
const selected = addresses.find((address) => address.activeFlag)!;
const passengers = tenant.listPassengers(tenantId);
function links(node: unknown): string[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(links);
  const props = (node as { props?: Record<string, unknown> }).props;
  if (!props) return [];
  return [
    ...(typeof props.href === "string" ? [props.href] : []),
    ...Object.values(props).flatMap(links),
  ];
}
async function model(query: Record<string, string>) {
  const element = await NewBookingPage({
    searchParams: Promise.resolve(query),
  });
  return element.props as {
    pageModel: TenantBookingCreatePageModel;
    addresses: typeof addresses;
    passengers: typeof passengers;
  };
}
beforeEach(() => {
  client.get.mockResolvedValue({ data: { items: addresses } });
  client.listPassengers.mockResolvedValue(passengers);
  client.listAddresses.mockResolvedValue(addresses);
  client.listAddressExportView.mockResolvedValue([]);
  client.listCostCenters.mockResolvedValue([]);
});
describe("actual saved-address page producer → existing booking query consumer → typed command", () => {
  it("keeps the selected master ID through the real rendered Link and new-booking page", async () => {
    const page = await AddressesPage({
      searchParams: Promise.resolve({ addressId: selected.addressId }),
    });
    const href = links(page).find((href) => href.startsWith("/bookings/new?"));
    expect(href).toBeDefined();
    const url = new URL(href!, "https://tenant.example");
    const props = await model(Object.fromEntries(url.searchParams));
    expect(props.pageModel.prefill.pickupAddressId).toBe(selected.addressId);
    expect(props.pageModel.prefill.dropoffAddressId).toBe("");
    const draft: TenantBookingDraftValues = {
      businessDispatchSubtype: "enterprise_dispatch",
      selectedPassengerId: "",
      pickupAddressId: props.pageModel.prefill.pickupAddressId,
      dropoffAddressId: "",
      pickupAddress: selected.addressText,
      pickupLat: "",
      pickupLng: "",
      dropoffAddress: "Manual destination",
      dropoffLat: "",
      dropoffLng: "",
      reservationWindowStart: getDefaultDateTimeLocalValue(180),
      reservationWindowEnd: getDefaultDateTimeLocalValue(240),
      passengerName: "Manual passenger",
      passengerPhone: "0912000000",
      costCenter: "",
      benefitReference: "",
      vehiclePreference: "",
      direction: "",
      flightNo: "",
      terminal: "",
      luggageCount: "",
      notes: "",
      bookedByName: "",
      bookedByEmail: "",
      onsiteContactName: "",
      onsiteContactPhone: "",
      estimatedAmount: "",
      signoffRequired: false,
      expenseProofRequired: false,
    };
    const command = buildTenantBookingCreateCommand({
      draft,
      passengers: props.passengers,
    });
    expect(command.pickupAddressId).toBe(selected.addressId);
    expect(command.pickup.addressId).toBe(selected.addressId);
    expect(command.dropoffAddressId).toBeUndefined();
    expect(command.dropoff.address).toBe("Manual destination");
    expect(client.get).toHaveBeenCalledWith("/api/tenant/addresses");
  });
  it("preserves direct pickup/dropoff query roles and passenger shortcut", async () => {
    const passenger = passengers.find((row) => row.activeFlag)!;
    const props = await model({
      addressId: selected.addressId,
      addressRole: "dropoff",
      passengerId: passenger.passengerId,
    });
    expect(props.pageModel.prefill.pickupAddressId).toBe("");
    expect(props.pageModel.prefill.dropoffAddressId).toBe(selected.addressId);
    expect(props.pageModel.prefill.selectedPassengerId).toBe(
      passenger.passengerId,
    );
    const direct = await model({
      pickupAddressId: selected.addressId,
      dropoffAddressId: selected.addressId,
    });
    expect(direct.pageModel.prefill.pickupAddressId).toBe(selected.addressId);
    expect(direct.pageModel.prefill.dropoffAddressId).toBe(selected.addressId);
  });
  it("keeps missing/inactive references unselected and clear-shortcut/manual flow lawful", async () => {
    for (const query of [{ addressId: "missing-address" }, {}]) {
      const props = await model(query);
      expect(props.pageModel.prefill.pickupAddressId).toBe("");
      expect(props.pageModel.links.clearShortcuts).toBe("/bookings/new");
    }
    client.listAddresses.mockResolvedValue([
      { ...selected, activeFlag: false },
    ]);
    const inactive = await model({ addressId: selected.addressId });
    expect(inactive.pageModel.prefill.pickupAddressId).toBe("");
    expect(inactive.addresses).toHaveLength(0);
    expect(() =>
      tenant.getAddressMasterRecord("another-tenant", selected.addressId),
    ).toThrow(expect.objectContaining({ code: "ADDRESS_NOT_FOUND" }));
  });
});

describe("actual portal page form action preserves declared airport intent", () => {
  beforeEach(() => {
    client.getIdentityContext.mockResolvedValue({
      realm: "tenant",
      actorType: "tenant_admin",
      roles: ["tenant_admin"],
    });
    client.getProductRuleCatalog.mockResolvedValue(null);
    client.createTenantBooking.mockReset();
    client.createTenantBooking.mockResolvedValue({
      bookingId: "created-booking",
    });
    portalAuthority.getTenantRoleSnapshot.mockResolvedValue({
      capabilities: { canWriteTenant: true },
    });
    portalAuthority.requireCapability.mockClear();
    navigation.redirect.mockClear();
    vi.mocked(revalidatePath).mockClear();
  });

  it.each<{
    name: string;
    subtype: string;
    direction?: string;
    flightNo?: string;
    error?: string;
    backendError?: string;
  }>([
    {
      name: "missing airport direction",
      subtype: "credit_card_airport_transfer",
      error: "Choose pickup or dropoff",
    },
    {
      name: "blank airport direction",
      subtype: "credit_card_airport_transfer",
      direction: "",
      error: "Choose pickup or dropoff",
    },
    {
      name: "literal null airport direction",
      subtype: "credit_card_airport_transfer",
      direction: "null",
      error: "Choose pickup or dropoff",
    },
    {
      name: "invalid airport direction",
      subtype: "credit_card_airport_transfer",
      direction: "arrival",
      error: "Choose pickup or dropoff",
    },
    {
      name: "pickup with missing flight",
      subtype: "credit_card_airport_transfer",
      direction: "pickup",
      error: "Flight number is required",
    },
    {
      name: "pickup with blank flight",
      subtype: "credit_card_airport_transfer",
      direction: "pickup",
      flightNo: "   ",
      error: "Flight number is required",
    },
    {
      name: "pickup serializes trimmed direction and flight",
      subtype: "credit_card_airport_transfer",
      direction: " pickup ",
      flightNo: " CI101 ",
    },
    {
      name: "dropoff does not require a flight",
      subtype: "credit_card_airport_transfer",
      direction: "dropoff",
    },
    {
      name: "dropoff preserves an optional flight",
      subtype: "credit_card_airport_transfer",
      direction: "dropoff",
      flightNo: " BR18 ",
    },
    {
      name: "nonairport omits optional direction and flight",
      subtype: "enterprise_dispatch",
    },
    {
      name: "nonairport preserves existing optional fields",
      subtype: "enterprise_dispatch",
      direction: "dropoff",
      flightNo: " BR18 ",
    },
    {
      name: "backend rejection preserves the submitted idempotency key",
      subtype: "credit_card_airport_transfer",
      direction: "dropoff",
      backendError: "Booking API unavailable",
    },
  ])("$name at the real action boundary", async (scenario) => {
    const page = await PortalNewBookingPage({
      searchParams: Promise.resolve({}),
    });
    const pending: unknown[] = [page];
    let action: ((formData: FormData) => Promise<void>) | undefined;
    const controls = new Map<string, Record<string, unknown>>();
    while (pending.length) {
      const node = pending.pop();
      if (Array.isArray(node)) {
        pending.push(...node);
        continue;
      }
      if (!node || typeof node !== "object") continue;
      const element = node as {
        type?: unknown;
        props?: Record<string, unknown>;
      };
      const props = element.props;
      if (!props) continue;
      if (element.type === "form" && typeof props.action === "function") {
        action = props.action as (formData: FormData) => Promise<void>;
      }
      if (typeof props.name === "string") controls.set(props.name, props);
      pending.push(...Object.values(props));
    }
    expect(action).toBeTypeOf("function");
    expect(controls.get("direction")?.defaultValue).toBe("");
    // A static server form must not make optional nonairport fields mandatory.
    // Airport intent/flight conditions run in its actual server action below.
    expect(controls.get("direction")?.required).not.toBe(true);
    expect(controls.get("flightNo")?.required).not.toBe(true);

    const formData = new FormData();
    formData.set("businessDispatchSubtype", scenario.subtype);
    formData.set("pickupAddress", "Manual pickup");
    formData.set("dropoffAddress", "Manual destination");
    formData.set("passengerName", "Manual passenger");
    formData.set("passengerPhone", "0912000000");
    formData.set("reservationWindowStart", "2030-02-10T10:00");
    formData.set("reservationWindowEnd", "2030-02-10T11:00");
    formData.set("idempotencyKey", "portal-action-causal-key");
    if (scenario.direction !== undefined) {
      formData.set("direction", scenario.direction);
    }
    if (scenario.flightNo !== undefined) {
      formData.set("flightNo", scenario.flightNo);
    }
    if (scenario.backendError) {
      client.createTenantBooking.mockRejectedValue(
        new Error(scenario.backendError),
      );
    }
    // Next redirect is nonreturning; this proves the page/action command
    // boundary without claiming browser navigation or any live API request.
    await expect(action!(formData)).rejects.toMatchObject({
      message: "NEXT_REDIRECT",
    });
    expect(portalAuthority.requireCapability).toHaveBeenCalledWith(
      true,
      "Tenant write authority required to create bookings.",
    );
    if (scenario.error || scenario.backendError) {
      if (scenario.backendError) {
        expect(client.createTenantBooking).toHaveBeenCalledTimes(1);
      } else {
        expect(client.createTenantBooking).not.toHaveBeenCalled();
      }
      expect(navigation.redirect).toHaveBeenCalledTimes(1);
      const redirectUrl = new URL(
        navigation.redirect.mock.calls[0]![0],
        "https://tenant.example",
      );
      expect(redirectUrl.pathname).toBe("/bookings/new");
      expect(redirectUrl.searchParams.get("error")).toContain(
        scenario.error ?? scenario.backendError,
      );
      expect(redirectUrl.searchParams.get("idempotencyKey")).toBe(
        "portal-action-causal-key",
      );
      return;
    }
    expect(client.createTenantBooking).toHaveBeenCalledTimes(1);
    const [command, options] = client.createTenantBooking.mock.calls[0]!;
    expect(command).toMatchObject({
      businessDispatchSubtype: scenario.subtype,
      pickup: { address: "Manual pickup" },
      dropoff: { address: "Manual destination" },
      passenger: { name: "Manual passenger", phone: "0912000000" },
    });
    expect(options).toEqual({ idempotencyKey: "portal-action-causal-key" });
    if (scenario.direction) {
      expect(command.direction).toBe(scenario.direction.trim());
    } else {
      expect(command).not.toHaveProperty("direction");
    }
    if (scenario.flightNo?.trim()) {
      expect(command.flightNo).toBe(scenario.flightNo.trim());
    } else {
      expect(command).not.toHaveProperty("flightNo");
    }
    expect(navigation.redirect).toHaveBeenCalledTimes(1);
    expect(navigation.redirect).toHaveBeenCalledWith("/booking-list");
    expect(revalidatePath).toHaveBeenCalledWith("/booking-list");
  });

  it("rechecks write authority after rendering and never mutates when revoked", async () => {
    const page = await PortalNewBookingPage({
      searchParams: Promise.resolve({}),
    });
    const pending: unknown[] = [page];
    let action: ((formData: FormData) => Promise<void>) | undefined;
    while (pending.length) {
      const node = pending.pop();
      if (Array.isArray(node)) {
        pending.push(...node);
        continue;
      }
      if (!node || typeof node !== "object") continue;
      const element = node as {
        type?: unknown;
        props?: Record<string, unknown>;
      };
      if (!element.props) continue;
      if (
        element.type === "form" &&
        typeof element.props.action === "function"
      ) {
        action = element.props.action as (formData: FormData) => Promise<void>;
        break;
      }
      pending.push(...Object.values(element.props));
    }
    expect(action).toBeTypeOf("function");
    portalAuthority.getTenantRoleSnapshot.mockResolvedValue({
      capabilities: { canWriteTenant: false },
    });
    await expect(action!(new FormData())).rejects.toThrow(
      "Tenant write authority required to create bookings.",
    );
    expect(portalAuthority.requireCapability).toHaveBeenCalledWith(
      false,
      "Tenant write authority required to create bookings.",
    );
    expect(client.createTenantBooking).not.toHaveBeenCalled();
    expect(navigation.redirect).not.toHaveBeenCalled();
  });
});

describe.each(["portal", "console"] as const)(
  "actual %s booking command panel preserves route intent at the fetch boundary",
  (surface) => {
    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
    });

    it.each<{
      name: string;
      subtype: contracts.BusinessDispatchSubtype;
      originalDirection: "pickup" | "dropoff" | null;
      originalFlight?: string;
      chooseDirection?: "pickup" | "dropoff";
      changeFlight?: string;
      changeStop?: "pickup" | "dropoff";
      identicalStop?: boolean;
    }>([
      {
        name: "legacy airport notes-only edit",
        subtype: "credit_card_airport_transfer",
        originalDirection: null,
      },
      {
        name: "legacy airport identical normalized addresses",
        subtype: "credit_card_airport_transfer",
        originalDirection: null,
        identicalStop: true,
      },
      {
        name: "identical airport direction and flight",
        subtype: "credit_card_airport_transfer",
        originalDirection: "pickup",
        originalFlight: "CI101",
        chooseDirection: "pickup",
        changeFlight: " CI101 ",
      },
      {
        name: "explicit dropoff route edit without flight",
        subtype: "credit_card_airport_transfer",
        originalDirection: null,
        chooseDirection: "dropoff",
        changeStop: "dropoff",
      },
      {
        name: "explicit pickup route edit with flight",
        subtype: "credit_card_airport_transfer",
        originalDirection: "dropoff",
        chooseDirection: "pickup",
        changeFlight: " CI101 ",
        changeStop: "pickup",
      },
      {
        name: "flight-only edit without invented route change",
        subtype: "credit_card_airport_transfer",
        originalDirection: "pickup",
        originalFlight: "CI101",
        changeFlight: " BR18 ",
      },
      {
        name: "dropoff clears its optional flight without invented route change",
        subtype: "credit_card_airport_transfer",
        originalDirection: "dropoff",
        originalFlight: "BR18",
        changeFlight: "   ",
      },
      {
        name: "nonairport notes-only edit",
        subtype: "enterprise_dispatch",
        originalDirection: null,
      },
      {
        name: "nonairport address edit",
        subtype: "enterprise_dispatch",
        originalDirection: null,
        originalFlight: "BR18",
        changeStop: "pickup",
      },
    ])("$name", async (scenario) => {
      const booking: contracts.BookingRecord = {
        bookingId: "booking-panel-causal",
        orderId: "order-panel-causal",
        tenantId,
        partnerId: null,
        partnerProgramId: null,
        partnerEntrySlug: null,
        eligibilityVerificationId: null,
        issuerAuthorizationRef: null,
        passengerDisclosure: null,
        status: "active",
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: scenario.subtype,
        bookingType: "oneway",
        reservationWindowStart: "2035-02-10T10:00:00.000Z",
        reservationWindowEnd: "2035-02-10T11:00:00.000Z",
        recurrenceRule: null,
        modifiableUntil: "2035-02-10T09:00:00.000Z",
        cancelableUntil: "2035-02-10T09:00:00.000Z",
        pickup: {
          address: "Existing pickup",
          addressId: "saved-pickup",
          lat: 25.1,
          lng: 121.1,
          placeId: "pickup-place",
        },
        dropoff: {
          address: "Existing destination",
          addressId: "saved-dropoff",
          lat: 25.2,
          lng: 121.2,
          placeId: "dropoff-place",
        },
        passenger: { name: "Panel passenger", phone: "0912000000" },
        bookedBy: null,
        onsiteContact: null,
        costCenter: "Existing cost center",
        vehiclePreference: "Sedan",
        benefitReference: null,
        direction: scenario.originalDirection,
        flightNo: scenario.originalFlight ?? null,
        terminal: null,
        luggageCount: null,
        notes: "Existing notes",
        quotedFare: null,
        quotedFareSource: null,
        quotedFareRuleVersion: null,
        manualFareOverride: null,
        approvalState: "not_required",
        approvalRequestIds: [],
        orderStatus: "ready_for_dispatch",
        createdAt: "2026-11-12T00:00:00.000Z",
        updatedAt: "2026-11-12T00:00:00.000Z",
      };
      const refresh = vi.fn();
      const fetchPort = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchPort);
      const appRoot = resolve(`apps/tenant-${surface}-web`);
      const load = createUiModuleLoader(appRoot, {
        react: React,
        "react/jsx-runtime": jsxRuntime,
        "@drts/contracts": contracts,
        "next/link": { __esModule: true, default: Link },
        "next/navigation": { useRouter: () => ({ refresh, push: vi.fn() }) },
        "@/lib/i18n": {
          useTranslation: () => ({
            locale: "en",
            t: (key: string, params?: Record<string, string | number>) =>
              translate(key, "en", params),
          }),
        },
      });
      const { BookingCommandPanel } = load<{
        BookingCommandPanel: React.ComponentType<{
          booking: contracts.BookingRecord;
          allowMutations?: boolean;
        }>;
      }>(resolve(appRoot, "components/booking-command-panel.tsx"));
      render(<BookingCommandPanel booking={booking} allowMutations />);
      fireEvent.click(screen.getByRole("button", { name: "Update booking" }));
      fireEvent.change(screen.getByLabelText("Notes"), {
        target: { value: "Updated notes" },
      });
      if (scenario.subtype === "credit_card_airport_transfer") {
        const direction = screen.getByLabelText(
          surface === "console" ? "Airport direction" : "Direction",
        );
        expect((direction as HTMLSelectElement).value).toBe(
          scenario.originalDirection ?? "",
        );
        if (scenario.chooseDirection) {
          fireEvent.change(direction, {
            target: { value: scenario.chooseDirection },
          });
        }
        if (scenario.changeFlight !== undefined) {
          fireEvent.change(screen.getByLabelText("Flight number"), {
            target: { value: scenario.changeFlight },
          });
        }
      } else {
        expect(screen.queryByLabelText("Direction")).toBeNull();
        expect(screen.queryByLabelText("Airport direction")).toBeNull();
        expect(screen.queryByLabelText("Flight number")).toBeNull();
      }
      if (scenario.identicalStop) {
        fireEvent.change(screen.getByLabelText("Pickup address"), {
          target: { value: ` ${booking.pickup.address} ` },
        });
        fireEvent.change(screen.getByLabelText("Dropoff address"), {
          target: { value: ` ${booking.dropoff.address} ` },
        });
      }
      if (scenario.changeStop) {
        fireEvent.change(
          screen.getByLabelText(
            scenario.changeStop === "pickup"
              ? "Pickup address"
              : "Dropoff address",
          ),
          { target: { value: "Changed route address" } },
        );
      }
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(fetchPort).toHaveBeenCalledTimes(1);
      const [url, init] = fetchPort.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe(`/api/bookings/${booking.bookingId}/update`);
      expect(init.method).toBe(surface === "portal" ? "PATCH" : "POST");
      const payload = JSON.parse(String(init.body));
      expect(payload).toMatchObject({
        notes: "Updated notes",
        costCenter: "Existing cost center",
        vehiclePreference: "Sedan",
      });
      for (const stop of ["pickup", "dropoff"] as const) {
        if (scenario.changeStop === stop) {
          expect(payload[stop]).toEqual({
            ...booking[stop],
            address: "Changed route address",
          });
        } else {
          expect(payload).not.toHaveProperty(stop);
        }
      }
      if (
        scenario.chooseDirection &&
        scenario.chooseDirection !== scenario.originalDirection
      ) {
        expect(payload.direction).toBe(scenario.chooseDirection);
      } else {
        expect(payload).not.toHaveProperty("direction");
      }
      if (
        scenario.changeFlight !== undefined &&
        scenario.changeFlight.trim() !== (scenario.originalFlight ?? "")
      ) {
        expect(payload.flightNo).toBe(scenario.changeFlight.trim() || null);
      } else {
        expect(payload).not.toHaveProperty("flightNo");
      }
      expect(payload).not.toHaveProperty("businessDispatchSubtype");
    });

    it("keeps persisted pickup/dropoff unavailable for blank selection and preserves legacy null", async () => {
      // ui-web already declares Storybook, whose existing test API exposes
      // user-event. Reuse that installed dependency without adding a runner.
      const { userEvent } = createRequire(
        resolve("packages/ui-web/package.json"),
      )("storybook/test");
      for (const originalDirection of [null, "pickup", "dropoff"] as const) {
        const booking: contracts.BookingRecord = {
          bookingId: "booking-panel-causal",
          orderId: "order-panel-causal",
          tenantId,
          partnerId: null,
          partnerProgramId: null,
          partnerEntrySlug: null,
          eligibilityVerificationId: null,
          issuerAuthorizationRef: null,
          passengerDisclosure: null,
          status: "active",
          serviceBucket: "business_dispatch",
          businessDispatchSubtype: "credit_card_airport_transfer",
          bookingType: "oneway",
          reservationWindowStart: "2035-02-10T10:00:00.000Z",
          reservationWindowEnd: "2035-02-10T11:00:00.000Z",
          recurrenceRule: null,
          modifiableUntil: "2035-02-10T09:00:00.000Z",
          cancelableUntil: "2035-02-10T09:00:00.000Z",
          pickup: {
            address: "Existing pickup",
            addressId: "saved-pickup",
            lat: 25.1,
            lng: 121.1,
            placeId: "pickup-place",
          },
          dropoff: {
            address: "Existing destination",
            addressId: "saved-dropoff",
            lat: 25.2,
            lng: 121.2,
            placeId: "dropoff-place",
          },
          passenger: { name: "Panel passenger", phone: "0912000000" },
          bookedBy: null,
          onsiteContact: null,
          costCenter: "Existing cost center",
          vehiclePreference: "Sedan",
          benefitReference: null,
          direction: originalDirection,
          flightNo: "CI101",
          terminal: null,
          luggageCount: null,
          notes: "Existing notes",
          quotedFare: null,
          quotedFareSource: null,
          quotedFareRuleVersion: null,
          manualFareOverride: null,
          approvalState: "not_required",
          approvalRequestIds: [],
          orderStatus: "ready_for_dispatch",
          createdAt: "2026-11-12T00:00:00.000Z",
          updatedAt: "2026-11-12T00:00:00.000Z",
        };
        const refresh = vi.fn();
        const fetchPort = vi.fn(
          async () => new Response("{}", { status: 200 }),
        );
        vi.stubGlobal("fetch", fetchPort);
        const appRoot = resolve(`apps/tenant-${surface}-web`);
        const load = createUiModuleLoader(appRoot, {
          react: React,
          "react/jsx-runtime": jsxRuntime,
          "@drts/contracts": contracts,
          "next/link": { __esModule: true, default: Link },
          "next/navigation": { useRouter: () => ({ refresh, push: vi.fn() }) },
          "@/lib/i18n": {
            useTranslation: () => ({
              locale: "en",
              t: (key: string, params?: Record<string, string | number>) =>
                translate(key, "en", params),
            }),
          },
        });
        const { BookingCommandPanel } = load<{
          BookingCommandPanel: React.ComponentType<{
            booking: contracts.BookingRecord;
            allowMutations?: boolean;
          }>;
        }>(resolve(appRoot, "components/booking-command-panel.tsx"));
        const user = userEvent.setup();
        render(<BookingCommandPanel booking={booking} allowMutations />);
        await user.click(
          screen.getByRole("button", { name: "Update booking" }),
        );
        const direction = screen.getByLabelText(
          surface === "console" ? "Airport direction" : "Direction",
        ) as HTMLSelectElement;
        const blank = screen.getByRole("option", {
          name: "Not set",
        }) as HTMLOptionElement;
        expect(blank.disabled).toBe(originalDirection !== null);
        if (originalDirection === null) {
          await user.selectOptions(direction, "dropoff");
          expect(direction.value).toBe("dropoff");
        }
        // Real user-event honors the native disabled option, unlike a forced
        // change event that could fabricate an impossible browser selection.
        await user.selectOptions(direction, "");
        expect(direction.value).toBe(originalDirection ?? "");
        fireEvent.change(screen.getByLabelText("Notes"), {
          target: { value: "Updated notes with original intent" },
        });
        await user.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
        expect(fetchPort).toHaveBeenCalledTimes(1);
        const [url, init] = fetchPort.mock.calls[0] as unknown as [
          string,
          RequestInit,
        ];
        expect(url).toBe(`/api/bookings/${booking.bookingId}/update`);
        expect(init.method).toBe(surface === "portal" ? "PATCH" : "POST");
        const payload = JSON.parse(String(init.body));
        expect(payload.notes).toBe("Updated notes with original intent");
        expect(payload).not.toHaveProperty("direction");
        expect(payload).not.toHaveProperty("pickup");
        expect(payload).not.toHaveProperty("dropoff");
        expect(payload).not.toHaveProperty("flightNo");
        cleanup();
        vi.unstubAllGlobals();
      }
    });
  },
);
