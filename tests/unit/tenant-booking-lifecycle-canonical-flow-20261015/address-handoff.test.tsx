// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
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
import {
  ApiClient,
  createTenantBearerClient,
} from "../../../packages/api-client/src/index";
import { NextRequest } from "next/server";
import * as jsxRuntime from "react/jsx-runtime";
import * as contracts from "../../../packages/contracts/src/index";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";
import type { TenantBookingDraftValues } from "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form-utils";
import {
  buildTenantBookingCreateCommand,
  getDefaultDateTimeLocalValue,
  getTenantBookingFieldErrors,
} from "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form-utils";
import type { TenantBookingCreatePageModel } from "../../../apps/tenant-console-web/app/bookings/new/tenant-booking-create-form";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { getTenantRoleScopes } from "../../../apps/api/src/common/auth/auth.constants";
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { JwtAuthService } from "../../../apps/api/src/common/auth/jwt-auth.service";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import AddressesPage from "../../../apps/tenant-console-web/app/addresses/page";
import NewBookingPage from "../../../apps/tenant-console-web/app/bookings/new/page";
import { POST as createTenantBookingRoute } from "../../../apps/tenant-console-web/app/api/bookings/create/route";
import { t as translate } from "../../../apps/tenant-console-web/lib/translations";
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/i18n", () => {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(key, "en", params);
  return { useTranslation: () => ({ locale: "en", t }) };
});
const client = vi.hoisted(() => ({
  get: vi.fn(),
  listPassengers: vi.fn(),
  listAddresses: vi.fn(),
  upsertAddress: vi.fn(),
  listAddressExportView: vi.fn(),
  listCostCenters: vi.fn(),
}));
const getTenantClientForRouteHandler = vi.hoisted(() =>
  vi.fn<() => Promise<ApiClient | null>>(),
);
vi.mock("@/lib/api-client", () => ({
  getTenantClient: async () => client,
  getTenantClientForRouteHandler,
}));
vi.mock("@/lib/server-locale", () => ({ getServerLocale: async () => "en" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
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

describe("tenant address editor → upsertAddressAction → tenant address API", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("saves unchanged and edited coordinates, then sends explicit nulls and reads back the empty fields", async () => {
    // The HTTP fixture echoes accepted address fields on subsequent directory reads.
    // Persistence beyond the tenant API boundary is outside this UI test.
    let stored: contracts.TenantAddressRecord = {
      ...selected,
      lat: 25.033,
      lng: 121.565,
    };
    const writes: contracts.UpsertTenantAddressCommand[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (new URL(url).pathname !== "/api/tenant/addresses")
        throw new Error("Unexpected address API " + url);
      if (init.method === "POST") {
        const command = JSON.parse(String(init.body));
        writes.push(command);
        stored = { ...stored, ...command };
        return Response.json({ data: stored });
      }
      return Response.json({ data: { items: [stored] } });
    });
    const api = new ApiClient({ baseUrl: "https://tenant.example" });
    client.get.mockImplementation(api.get.bind(api));
    client.upsertAddress.mockImplementation(api.upsertAddress.bind(api));
    vi.mocked(revalidatePath).mockClear();

    async function openEditor() {
      cleanup();
      const { container } = render(
        await AddressesPage({
          searchParams: Promise.resolve({
            addressId: selected.addressId,
            compose: "edit",
          }),
        }),
      );
      const lat = container.querySelector<HTMLInputElement>(
        'input:not([type="hidden"])[name="lat"]',
      )!;
      const form = lat.form!;
      expect(
        form.querySelector<HTMLInputElement>('[name="addressId"]')?.value,
      ).toBe(selected.addressId);
      return {
        form,
        lat,
        lng: form.querySelector<HTMLInputElement>('[name="lng"]')!,
      };
    }
    let editor = await openEditor();
    expect(editor.lat.value).toBe("25.033");
    expect(editor.lng.value).toBe("121.565");
    for (const [index, pair] of [
      { lat: 25.033, lng: 121.565 },
      { lat: 25.055, lng: 121.585 },
      // Saving again after re-opening must preserve the manual edit.
      { lat: 25.055, lng: 121.585 },
      { lat: null, lng: null },
    ].entries()) {
      const lat = String(pair.lat ?? "");
      const lng = String(pair.lng ?? "");
      if (editor.lat.value !== lat || editor.lng.value !== lng) {
        fireEvent.change(editor.lat, { target: { value: lat } });
        fireEvent.change(editor.lng, { target: { value: lng } });
      }
      fireEvent.click(editor.form.querySelector('button[type="submit"]')!);
      await waitFor(() =>
        expect(revalidatePath).toHaveBeenNthCalledWith(index + 1, "/addresses"),
      );
      expect(writes).toHaveLength(index + 1);
      expect(writes[index]).toMatchObject({
        addressId: selected.addressId,
        addressText: selected.addressText,
        ...pair,
      });
      editor = await openEditor();
      expect(editor.lat.value).toBe(lat);
      expect(editor.lng.value).toBe(lng);
    }
  });
});

describe("actual tenant-console-web booking validation, command serialization, and route handler preserve airport intent, idempotency, and authority", () => {
  const baseDraft = (
    overrides: Partial<TenantBookingDraftValues> = {},
  ): TenantBookingDraftValues => ({
    businessDispatchSubtype: "credit_card_airport_transfer",
    selectedPassengerId: "",
    pickupAddressId: "",
    dropoffAddressId: "",
    pickupAddress: "Manual pickup",
    pickupLat: "",
    pickupLng: "",
    dropoffAddress: "Manual destination",
    dropoffLat: "",
    dropoffLng: "",
    reservationWindowStart: "2030-02-10T10:00",
    reservationWindowEnd: "2030-02-10T11:00",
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
    ...overrides,
  });

  const apiOrigin = "https://tenant-api.example";
  const bookingPath = "/api/tenant/bookings";
  beforeEach(() => {
    getTenantClientForRouteHandler
      .mockReset()
      .mockResolvedValue(
        createTenantBearerClient(apiOrigin, "tenant-session", tenantId),
      );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<{
    name: string;
    subtype: contracts.BusinessDispatchSubtype;
    direction?: string;
    flightNo?: string;
    error?: string;
    errorField?: "direction" | "flightNo";
  }>([
    {
      name: "missing airport direction",
      subtype: "credit_card_airport_transfer",
      error: "Choose pickup or dropoff",
      errorField: "direction",
    },
    {
      name: "blank airport direction",
      subtype: "credit_card_airport_transfer",
      direction: "",
      error: "Choose pickup or dropoff",
      errorField: "direction",
    },
    {
      name: "literal null airport direction",
      subtype: "credit_card_airport_transfer",
      direction: "null",
      error: "Choose pickup or dropoff",
      errorField: "direction",
    },
    {
      name: "invalid airport direction",
      subtype: "credit_card_airport_transfer",
      direction: "arrival",
      error: "Choose pickup or dropoff",
      errorField: "direction",
    },
    {
      name: "pickup with missing flight",
      subtype: "credit_card_airport_transfer",
      direction: "pickup",
      error: "Flight number is required",
      errorField: "flightNo",
    },
    {
      name: "pickup with blank flight",
      subtype: "credit_card_airport_transfer",
      direction: "pickup",
      flightNo: "   ",
      error: "Flight number is required",
      errorField: "flightNo",
    },
    {
      name: "pickup serializes trimmed direction and flight",
      subtype: "credit_card_airport_transfer",
      direction: "pickup",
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
  ])("$name at the active console boundary", async (scenario) => {
    const draft = baseDraft({
      businessDispatchSubtype: scenario.subtype,
      ...(scenario.direction !== undefined
        ? {
            direction:
              scenario.direction as TenantBookingDraftValues["direction"],
          }
        : {}),
      ...(scenario.flightNo !== undefined
        ? { flightNo: scenario.flightNo }
        : {}),
    });

    const errors = getTenantBookingFieldErrors(draft, {
      includeRequired: true,
      requireCostCenter: false,
    });

    if (scenario.error && scenario.errorField) {
      expect(errors[scenario.errorField]).toContain(scenario.error);
      if (scenario.errorField === "direction") {
        expect(() =>
          buildTenantBookingCreateCommand({ draft, passengers: [] }),
        ).toThrow(scenario.error);
      }
      return;
    }

    expect(errors).toEqual({});
    const command = buildTenantBookingCreateCommand({ draft, passengers: [] });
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

    const idempotencyKey = "console-action-causal-key";
    const body = { ...command, idempotencyKey };
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          error: {
            code: "SERVICE_UNAVAILABLE",
            message: "Booking API unavailable",
            retryable: true,
            trace_id: "booking-outage",
          },
        },
        { status: 503 },
      ),
    );
    vi.stubGlobal("fetch", upstream);
    const res = await createTenantBookingRoute(
      new NextRequest("https://tenant.example/api/bookings/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(body),
      }),
    );
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe(apiOrigin + bookingPath);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer tenant-session");
    expect(headers.get("x-tenant-id")).toBe(tenantId);
    expect(headers.get("X-Request-Id")).toMatch(/\S/);
    expect(headers.get("Idempotency-Key")).toBe(idempotencyKey);
    const sent = JSON.parse(String(init?.body));
    expect(sent).toEqual(body);
    expect(sent).toMatchObject({
      businessDispatchSubtype: scenario.subtype,
      pickup: { address: "Manual pickup" },
      dropoff: { address: "Manual destination" },
      passenger: { name: "Manual passenger", phone: "0912000000" },
      idempotencyKey,
    });
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error).toContain("Booking API unavailable");
    expect(json).not.toHaveProperty("booking");
    expect(json).not.toHaveProperty("receipt");
  });

  describe("mounted airport booking form → tenant BFF", () => {
    afterEach(() => {
      cleanup();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    async function mountAirportForm() {
      router.push.mockClear();
      router.refresh.mockClear();
      client.listCostCenters.mockResolvedValue([
        { code: "OPS", name: "Operations", activeFlag: true },
      ]);
      client.listAddresses.mockResolvedValue([
        {
          ...selected,
          addressId: "airport",
          addressText: "Terminal 1",
          lat: 25.0797,
          lng: 121.2342,
        },
        {
          ...selected,
          addressId: "office",
          addressText: "Office",
          lat: 25.033,
          lng: 121.565,
        },
      ]);
      const create = vi.fn<(init: RequestInit) => Promise<Response>>();
      const upstream = vi.fn<(init: RequestInit) => Promise<Response>>();
      vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
        // Keep the original responses readable for separate API and BFF assertions.
        if (path === "/api/bookings/create")
          return (await create(init)).clone();
        if (path === apiOrigin + bookingPath)
          return (await upstream(init)).clone();
        if (path === "/api/bookings/policy-preview") return Response.json({});
        if (path === "/api/geo/health")
          return Response.json({
            provider: "mock",
            mode: "mock",
            status: "healthy",
          });
        if (path === "/api/geo/evaluate-service-area")
          return Response.json({
            decision: "serviceable",
            stops: [],
            reasonMessages: [],
            reasonCodes: [],
          });
        throw new Error("Unexpected booking fetch " + path);
      });
      render(
        await NewBookingPage({
          searchParams: Promise.resolve({
            subtype: "credit_card_airport_transfer",
            pickupAddressId: "airport",
            dropoffAddressId: "office",
          }),
        }),
      );
      // Wait for the real picker to publish the non-blocking preview before
      // attributing a disabled submit button to the airport fields.
      await screen.findByText("Inside the service area");
      fireEvent.change(screen.getByLabelText(/Passenger name/), {
        target: { value: "Test rider" },
      });
      fireEvent.change(screen.getByLabelText(/Passenger phone/), {
        target: { value: "0912000000" },
      });
      fireEvent.change(screen.getByLabelText(/Cost center/), {
        target: { value: "OPS" },
      });
      const submit = screen.getByRole("button", { name: "Create booking" });
      const direction = screen.getByLabelText(/Airport direction/);
      const flight = screen.getByLabelText(/Flight number/);
      return { create, upstream, submit, direction, flight };
    }

    it.each(["direction", "flight"] as const)(
      "keeps an invalid %s out of the create endpoint",
      async (field) => {
        const { create, submit, direction, flight } = await mountAirportForm();
        if (field === "flight") {
          fireEvent.change(direction, { target: { value: "pickup" } });
          fireEvent.change(flight, { target: { value: "   " } });
        }
        expect(submit).toHaveProperty("disabled", true);
        // Exercise handleSubmit's own guard even when the native button blocks clicks.
        fireEvent.submit(submit.closest("form")!);
        const message =
          field === "direction"
            ? /Choose pickup or dropoff/
            : /Flight number is required/;
        expect(screen.getAllByText(message).length).toBeGreaterThan(0);
        expect(create).not.toHaveBeenCalled();
        expect(router.push).not.toHaveBeenCalled();
      },
    );

    it("reuses the same nonempty key from the first failed create through the unchanged retry and navigation", async () => {
      const { create, submit, direction, flight } = await mountAirportForm();
      // Exercise the form's HTTP contract independently of ApiClient decoding.
      const receipt: contracts.ActionReceipt = {
        actionId: "request-id",
        auditId: "audit-id",
        resourceType: "booking",
        resourceId: "created-booking",
        status: "accepted",
        message:
          "Booking command accepted. External confirmation is still pending.",
      };
      create
        .mockResolvedValueOnce(
          Response.json({ error: "Booking API unavailable" }, { status: 502 }),
        )
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            booking: { bookingId: receipt.resourceId, status: receipt.status },
            receipt,
          }),
        );
      fireEvent.change(flight, { target: { value: " CI101 " } });
      fireEvent.change(direction, { target: { value: "pickup" } });
      expect(submit).toHaveProperty("disabled", false);
      fireEvent.click(submit);
      await screen.findByText("Booking API unavailable");
      expect(create).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(receipt.message)).toBeNull();
      expect(router.push).not.toHaveBeenCalled();
      fireEvent.click(submit);
      await screen.findByText(receipt.message);
      expect(screen.queryByText("Booking API unavailable")).toBeNull();
      await waitFor(
        () =>
          expect(router.push).toHaveBeenCalledWith("/bookings/created-booking"),
        { timeout: 3500 },
      );
      expect(router.push).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(2);
      const first = create.mock.calls[0]![0];
      const key = new Headers(first.headers).get("Idempotency-Key");
      expect(key).toMatch(/\S/);
      for (const [request] of create.mock.calls) {
        expect(request.method).toBe("POST");
        expect(new Headers(request.headers).get("Idempotency-Key")).toBe(key);
        const body = JSON.parse(String(request.body));
        expect(body).toMatchObject({
          idempotencyKey: key,
          direction: "pickup",
          flightNo: "CI101",
        });
        expect(body).toEqual(JSON.parse(String(first.body)));
      }
    }, 15000);

    it("rejects a signed-in writer downgraded to viewer after the form opened", async () => {
      vi.stubEnv("JWT_SECRET", crypto.randomUUID());
      const requireApi = createRequire(resolve("apps/api/package.json"));
      const { Reflector } = requireApi("@nestjs/core");
      const { ExecutionContextHost } = requireApi(
        "@nestjs/core/helpers/execution-context-host",
      );
      const jwt = new JwtAuthService();
      const guard = new BootstrapAuthGuard(new Reflector(), jwt);
      async function sessionClient(role: "tenant_admin" | "tenant_viewer") {
        const { token } = await jwt.issueSessionToken({
          authMode: "jwt_bearer",
          actorType: "tenant_admin",
          actorId: "booking-operator",
          realm: "tenant",
          tenantId,
          sessionId: "booking-session",
          roleFamilies: ["tenant"],
          roles: [role],
          scopes: [...getTenantRoleScopes(role)!],
        });
        return createTenantBearerClient(apiOrigin, token, tenantId);
      }
      function authorize(method: string, headers: HeadersInit) {
        const request = {
          method,
          url: bookingPath,
          headers: Object.fromEntries(new Headers(headers)),
        };
        const handler =
          method === "GET"
            ? OwnedMobilityController.prototype.listTenantBookings
            : OwnedMobilityController.prototype.createTenantBooking;
        return guard.canActivate(
          new ExecutionContextHost([request], OwnedMobilityController, handler),
        );
      }

      const writer = await sessionClient("tenant_admin");
      getTenantClientForRouteHandler.mockResolvedValue(writer);
      expect(await authorize("POST", writer.defaultHeaders)).toBe(true);
      const { create, upstream, submit, direction } = await mountAirportForm();
      fireEvent.change(direction, { target: { value: "dropoff" } });
      expect(submit).toHaveProperty("disabled", false);

      // Reissue the same actor's session with the catalog's read-only grants.
      const viewer = await sessionClient("tenant_viewer");
      getTenantClientForRouteHandler.mockResolvedValue(viewer);
      expect(await authorize("GET", viewer.defaultHeaders)).toBe(true);
      create.mockImplementation((init) =>
        createTenantBookingRoute(
          new NextRequest(
            new Request("https://tenant.example/api/bookings/create", init),
          ),
        ),
      );
      upstream.mockImplementation(async (init) => {
        try {
          await authorize(init.method!, init.headers!);
        } catch (error) {
          if (!(error instanceof ApiRequestError)) throw error;
          return Response.json(error.getResponse(), {
            status: error.getStatus(),
          });
        }
        throw new Error("Viewer reached the booking write handler");
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await act(async () => {
        fireEvent.click(submit);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(getTenantClientForRouteHandler).toHaveBeenCalledTimes(1);
      expect(upstream).toHaveBeenCalledTimes(1);
      const [posted] = upstream.mock.calls[0]!;
      expect(posted.method).toBe("POST");
      expect(new Headers(posted.headers).get("Authorization")).toBe(
        viewer.defaultHeaders.Authorization,
      );
      const denied = await upstream.mock.results[0]!.value;
      expect(denied.status).toBe(403);
      const denial = await denied.json();
      expect(denial).toMatchObject({
        error: {
          code: "AUTH_SCOPE_DENIED",
          details: {
            requiredScopes: ["tenant:write"],
            grantedScopes: expect.arrayContaining(["tenant:read"]),
          },
        },
      });
      expect(denial.error.details.grantedScopes).not.toContain("tenant:write");
      const response = await create.mock.results[0]!.value;
      expect(response.ok).toBe(false);
      const result = await response.json();
      expect(result.error).toBeTruthy();
      expect(result).not.toHaveProperty("booking");
      expect(result).not.toHaveProperty("receipt");
      expect(screen.getByText("Booking creation failed")).toBeTruthy();
      expect(screen.queryByText(/Resource: booking/)).toBeNull();
      // Cover both the 500 ms completed and 1200 ms accepted redirects.
      await act(() => vi.advanceTimersByTimeAsync(1500));
      expect(router.push).not.toHaveBeenCalled();
      expect(router.refresh).not.toHaveBeenCalled();
    }, 15000);
  });

  it("rejects a missing tenant session at the route boundary before contacting the API", async () => {
    getTenantClientForRouteHandler.mockResolvedValueOnce(null);
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", upstream);
    const command = buildTenantBookingCreateCommand({
      draft: baseDraft({ direction: "dropoff" }),
      passengers: [],
    });
    const res = await createTenantBookingRoute(
      new NextRequest("https://tenant.example/api/bookings/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "console-unauthenticated-key",
        },
        body: JSON.stringify(command),
      }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      error: "AUTHENTICATION_REQUIRED",
    });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("actual tenant-console-web booking command panel preserves route intent at the fetch boundary", () => {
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
    const appRoot = resolve("apps/tenant-console-web");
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
      const direction = screen.getByLabelText("Airport direction");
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
    expect(init.method).toBe("POST");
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
      const fetchPort = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchPort);
      const appRoot = resolve("apps/tenant-console-web");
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
      await user.click(screen.getByRole("button", { name: "Update booking" }));
      const direction = screen.getByLabelText(
        "Airport direction",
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
      expect(init.method).toBe("POST");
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
});
