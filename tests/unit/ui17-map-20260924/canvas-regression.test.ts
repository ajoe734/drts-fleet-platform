// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { resolve } from "node:path";
import * as apiClient from "../../../packages/api-client/src/index";
import * as contracts from "../../../packages/contracts/src/index";
import * as ui from "../../../packages/ui-web/src/index";
import * as uiClient from "../../../packages/ui-web/src/client";
import * as tokens from "../../../packages/ui-tokens/src/index";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";
import { afterEach, describe, test, expect, vi } from "vitest";
import { evaluateAddressSubmitGate } from "../../../packages/ui-web/src/address-map-app-support";
import {
  buildCallcenterMapOrderCommand,
  getCallcenterMapBookingGate,
} from "../../../apps/ops-console-web/app/callcenter/map-booking";
import {
  createDefaultPartnerBookingDraft,
  getPartnerMapSubmitGate,
  type PartnerBookingDraftValues,
  type PartnerBookingSubmission,
  type PartnerBookingActionResult,
} from "../../../apps/partner-booking-web/lib/partner-booking-form";

import {
  createPartnerSessionFromAccessToken,
  getPublicPartnerEntry,
} from "../../../apps/partner-booking-web/lib/api-client";
// The root TS project has no partner-specific @/ paths. Load the real
// server action with Vitest and keep the submitted payload contract typed.
const { submitPartnerProgramBooking } = await vi.importActual<{
  submitPartnerProgramBooking(input: {
    siteSession: ReturnType<typeof createPartnerSessionFromAccessToken>;
    tenantSlug: string;
    locale: "en";
    partnerUserRef: null;
    referenceToken: null;
    eligibilityVerificationId: null;
    submission: PartnerBookingSubmission;
  }): Promise<PartnerBookingActionResult>;
}>("../../../apps/partner-booking-web/lib/submit-partner-booking");

// Resolve the embedded airport error mapper with its own app aliases.
vi.mock(
  "@/lib/api-client",
  () => import("../../../apps/partner-booking-web/lib/api-client"),
);
vi.mock(
  "@/lib/translations",
  () => import("../../../apps/partner-booking-web/lib/translations"),
);

describe("UI17-MAP-20260924 gate behavior regressions", () => {
  const validAddress = {
    address: "Taipei 101",
    coordinateSource: "provider_candidate" as const,
    lat: 25.033,
    lng: 121.5654,
  };
  const invalidAddress = {
    address: "No Pin",
    coordinateSource: "provider_candidate" as const,
  };

  test("tenant outage request prevention logic / provider_down with pins", () => {
    // When provider is down but we HAVE valid pins (like Concierge explicitly allows)
    // evaluateAddressSubmitGate itself should return dispatch_manual_review_required
    const gate = evaluateAddressSubmitGate({
      pickup: validAddress,
      dropoff: validAddress,
      serviceability: { decision: "serviceable", reasonCodes: ["ok"] } as any,
      providerState: {
        available: false,
        degraded: true,
        reasonCode: "provider_unhealthy",
      },
    });
    expect(gate.blocking).toBe(false);
    expect(gate.code).toBe("dispatch_manual_review_required");
  });

  test("provider down with missing pins blocks on coordinates_required first", () => {
    // When provider is down and we DONT have pins, it blocks immediately
    const gate = evaluateAddressSubmitGate({
      pickup: invalidAddress as any,
      dropoff: validAddress,
      serviceability: { decision: "serviceable", reasonCodes: ["ok"] } as any,
      providerState: {
        available: false,
        degraded: true,
        reasonCode: "provider_unhealthy",
      },
    });
    expect(gate.blocking).toBe(true);
    expect(gate.code).toBe("coordinates_required");
  });

  test("invalid manual pins or missing reason (coordinates_required)", () => {
    // Missing lat/lng
    const gate = evaluateAddressSubmitGate({
      pickup: {
        address: "Manual Point",
        coordinateSource: "manual_pin",
        lat: NaN,
        lng: 121.5,
      },
      dropoff: validAddress,
      serviceability: { decision: "serviceable", reasonCodes: ["ok"] } as any,
    });
    expect(gate.blocking).toBe(true);
    expect(gate.code).toBe("coordinates_required");
  });

  test("outside service area takes precedence over provider outage", () => {
    const gate = evaluateAddressSubmitGate({
      pickup: validAddress,
      dropoff: validAddress,
      serviceability: {
        decision: "not_serviceable",
        reasonCodes: ["out_of_area"],
      } as any,
      providerState: {
        available: false,
        degraded: true,
        reasonCode: "provider_unhealthy",
      },
    });
    expect(gate.blocking).toBe(true);
    expect(gate.code).toBe("outside_service_area");
  });

  test("healthy manual pins are fully ready if serviceable", () => {
    const gate = evaluateAddressSubmitGate({
      pickup: {
        ...validAddress,
        coordinateSource: "manual_pin",
      },
      dropoff: validAddress,
      serviceability: { decision: "serviceable", reasonCodes: ["ok"] } as any,
      providerState: {
        available: true,
        degraded: false,
        reasonCode: "available",
      },
    });
    expect(gate.blocking).toBe(false);
    expect(gate.code).toBe("ready");
  });
});

import {
  evaluateTenantSubmitGate,
  evaluateManualApply,
} from "../../../packages/ui-web/src/address-map-app-support";

describe("R7b/R7c real component/handler regressions", () => {
  const validAddress = {
    address: "Taipei 101",
    coordinateSource: "provider_candidate" as const,
    lat: 25.033,
    lng: 121.5654,
  };

  test("evaluateTenantSubmitGate: strictly blocks on provider outage with valid pins", () => {
    const gate = evaluateTenantSubmitGate(
      validAddress as any,
      validAddress as any,
      { decision: "serviceable", reasonCodes: ["ok"] } as any,
      { available: false, degraded: true, reasonCode: "provider_unhealthy" },
    );
    expect(gate.blocking).toBe(true);
    expect(gate.code).toBe("provider_outage");
  });

  test("evaluateManualApply: rejects invalid lat/lng and blank reason", () => {
    const labels = {
      manualInvalid: "Invalid",
      manualReasonLabel: "Reason required",
      pinAdjustHint: "Pin adjusted",
    } as any;

    // Invalid lat
    expect(
      evaluateManualApply(
        "NaN",
        "121.5",
        "reason",
        true,
        labels,
        "",
        null,
        "A1",
        "tenant_console",
      ).error,
    ).toBe("Invalid");

    // Blank reason
    expect(
      evaluateManualApply(
        "25.0",
        "121.5",
        "   ",
        true,
        labels,
        "",
        null,
        "A1",
        "tenant_console",
      ).error,
    ).toBe("Reason required");

    // Valid
    const valid = evaluateManualApply(
      "25.0",
      "121.5",
      "   reason   ",
      true,
      labels,
      "Query",
      null,
      "A1",
      "tenant_console",
    );
    expect(valid.error).toBeUndefined();
    expect(valid.address?.manualOverrideReason).toBe("reason");
    expect(valid.reason).toBe("reason");
  });

  test("active ops callcenter map gate allows manual_review with provenance, blocks outside/missing/error, and preserves order coordinates", () => {
    const providerPickup = {
      ...validAddress,
      geocodeProvider: "mock-geo",
      providerCandidateId: "cand-101",
      pinnedByActorId: "agent-001",
      pinnedAt: "2026-12-20T00:00:00.000Z",
    };
    const manualDropoff = {
      address: "Taipei Main Station",
      coordinateSource: "manual_pin" as const,
      lat: 25.0478,
      lng: 121.517,
      manualOverrideReason: "caller confirmed entrance",
      pinnedByActorId: "agent-001",
      pinnedAt: "2026-12-20T00:01:00.000Z",
    };
    const evalBase = {
      serviceProductType: "taxi_realtime" as const,
      evaluatedAt: "2026-12-20T00:02:00.000Z",
      stops: [],
      serviceAreaCodes: ["TPE"],
      geometryVersionRefs: ["boundary:TPE:v1"],
      reasonCodes: [],
      reasonMessages: [],
    };

    expect(
      getCallcenterMapBookingGate({
        pickup: providerPickup,
        dropoff: manualDropoff,
        serviceability: { ...evalBase, decision: "manual_review" },
        previewStatus: "ready",
      }),
    ).toEqual({
      canSubmit: true,
      decision: "manual_review",
    });

    expect(
      getCallcenterMapBookingGate({
        pickup: providerPickup,
        dropoff: manualDropoff,
        serviceability: { ...evalBase, decision: "not_serviceable" },
        previewStatus: "ready",
      }),
    ).toEqual({
      canSubmit: false,
      reason: "serviceability_blocked",
    });

    expect(
      getCallcenterMapBookingGate({
        pickup: { address: "Text only pickup" },
        dropoff: manualDropoff,
        serviceability: { ...evalBase, decision: "serviceable" },
        previewStatus: "ready",
      }),
    ).toEqual({
      canSubmit: false,
      reason: "pickup_coordinates_required",
    });

    expect(
      getCallcenterMapBookingGate({
        pickup: providerPickup,
        dropoff: manualDropoff,
        serviceability: null,
        previewStatus: "error",
      }),
    ).toEqual({
      canSubmit: false,
      reason: "serviceability_preview_unavailable",
    });

    expect(
      buildCallcenterMapOrderCommand({
        callId: "call-001",
        agentId: "agent-001",
        pickup: providerPickup,
        dropoff: manualDropoff,
        passengerName: " Test Passenger ",
        passengerPhone: "",
        fallbackPassengerPhone: "0912345678",
        notes: " gate 1 ",
      }),
    ).toMatchObject({
      callId: "call-001",
      agentId: "agent-001",
      pickup: providerPickup,
      dropoff: manualDropoff,
      passenger: {
        name: "Test Passenger",
        phone: "0912345678",
      },
      notes: "gate 1",
    });
  });

  describe("active partner booking", () => {
    const providerDown = {
      available: false,
      degraded: true,
      reasonCode: "provider_unhealthy" as const,
    };
    const draft: Pick<
      PartnerBookingDraftValues,
      "pickupAddress" | "dropoffAddress"
    > = {
      pickupAddress: "Taipei 101",
      dropoffAddress: "Taoyuan Airport T1",
    };
    const notServiceable = {
      decision: "not_serviceable" as const,
      serviceProductType: "credit_card_airport_transfer" as const,
      evaluatedAt: "2026-12-20T00:00:00.000Z",
      stops: [],
      serviceAreaCodes: [],
      geometryVersionRefs: [],
      reasonCodes: ["out_of_area"],
      reasonMessages: [],
    };
    const serviceable = {
      ...notServiceable,
      decision: "serviceable" as const,
      serviceAreaCodes: ["TPE"],
      reasonCodes: ["ok"],
    };

    test("allows outage fallback with pins, blocks outside the area and requires coordinates", () => {
      expect(
        getPartnerMapSubmitGate({
          draft,
          pickup: validAddress,
          dropoff: validAddress,
          serviceability: serviceable,
          providerState: providerDown,
        }),
      ).toEqual({
        blocking: false,
        code: "dispatch_manual_review_required",
      });

      expect(
        getPartnerMapSubmitGate({
          draft,
          pickup: validAddress,
          dropoff: validAddress,
          serviceability: notServiceable,
          providerState: providerDown,
        }),
      ).toEqual({
        blocking: true,
        code: "outside_service_area",
      });

      expect(
        getPartnerMapSubmitGate({
          draft: { pickupAddress: "", dropoffAddress: "" },
          pickup: null,
          dropoff: null,
          serviceability: null,
          providerState: providerDown,
        }),
      ).toEqual({
        blocking: true,
        code: "coordinates_required",
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    test.each(["degraded", "healthy", "outside"] as const)(
      "serializes the %s map decision at the partner booking POST",
      async (scenario) => {
        const entry = {
          tenantId: "tenant-map",
          partnerId: "partner-map",
          programId: "program-map",
          entrySlug: "sim-airport",
          businessDispatchSubtype: "credit_card_airport_transfer",
          status: "active",
          activeFlag: true,
          eligibilityMode: "none",
        };
        const record = {
          bookingId: "booking-map",
          orderId: "order-map",
          tenantId: entry.tenantId,
          partnerId: entry.partnerId,
          partnerProgramId: entry.programId,
          partnerEntrySlug: entry.entrySlug,
          eligibilityVerificationId: null,
          businessDispatchSubtype: entry.businessDispatchSubtype,
          flightNo: "SIM101",
          terminal: "T1",
          direction: "dropoff" as const,
        };
        const posts: unknown[] = [];
        const ok = (data: unknown) =>
          Response.json({ data, meta: { requestId: "map-review" } });
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          const path = new URL(url, "https://partner.example").pathname;
          if (init?.method === "POST") {
            posts.push({ path, body: JSON.parse(String(init.body)) });
            return ok({ booking: record, order: record });
          }
          if (path === "/api/partner/entries/sim-airport") return ok(entry);
          if (
            path === "/api/partner/bookings/booking-map" ||
            path === "/api/partner/orders/order-map"
          )
            return ok(record);
          throw new Error("Unexpected partner request " + path);
        });
        const siteSession = createPartnerSessionFromAccessToken(
          "sim-session",
          await getPublicPartnerEntry(entry.entrySlug),
        );
        const dropoff = {
          ...validAddress,
          address: draft.dropoffAddress,
          lat: 25.0797,
          lng: 121.2342,
        };
        const result = await submitPartnerProgramBooking({
          siteSession,
          tenantSlug: entry.entrySlug,
          locale: "en",
          partnerUserRef: null,
          referenceToken: null,
          eligibilityVerificationId: null,
          submission: {
            draft: {
              ...createDefaultPartnerBookingDraft("2099-06-05T08:00:00Z"),
              ...draft,
              passengerName: "Map passenger",
              passengerPhone: "0912000000",
              cardTier: "SIM",
              direction: record.direction,
              flightNo: record.flightNo,
              terminal: record.terminal,
            },
            pickup: validAddress,
            dropoff,
            idempotencyKey: "sim-map-" + scenario,
            serviceability:
              scenario === "outside" ? notServiceable : serviceable,
            providerState:
              scenario === "healthy"
                ? { available: true, degraded: false, reasonCode: "available" }
                : providerDown,
          },
        });
        if (scenario === "outside") {
          expect(result).toMatchObject({
            ok: false,
            errorCode: "PARTNER_BOOKING_INVALID",
          });
          expect(posts).toHaveLength(0);
          return;
        }
        expect(result).toMatchObject({
          ok: true,
          confirmation: {
            bookingId: record.bookingId,
            orderId: record.orderId,
          },
        });
        expect(posts).toMatchObject([
          {
            path: "/api/partner/bookings",
            body: { pickup: validAddress, dropoff },
          },
        ]);
        if (scenario === "healthy") {
          expect(posts[0]).not.toHaveProperty("body.mapFallbackReview");
        } else {
          expect(posts[0]).toHaveProperty("body.mapFallbackReview", {
            reasonCode: "dispatch_manual_review_required",
            providerAvailable: false,
            providerDegraded: true,
            providerReasonCode: "provider_unhealthy",
          });
        }
      },
    );
  });
});

describe("mounted Ops callcenter booking", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("recovers from a service-area POST refusal with a reasoned manual pickup and the original dropoff", async () => {
    const callId = "sim-map-call";
    const now = new Date().toISOString();
    const session: contracts.CallSessionRecord = {
      callId,
      callType: "booking",
      callerPhone: "0912000000",
      agentId: "AGENT-OPS-001",
      agentIdentityAnnounced: true,
      agentIdentityAnnouncedAt: now,
      status: "active",
      startedAt: now,
      endedAt: null,
      recordingId: null,
      providerRecordingRef: null,
      recordingUrl: null,
      linkedOrderId: null,
      linkedCaseNo: null,
      lastEtaQuotedMinutes: null,
      lastEtaQuotedAt: null,
      callbackTask: null,
      recordingState: "pending",
      flags: [],
    };
    const pickup = { lat: 25.0478, lng: 121.517 };
    const dropoff = { lat: 25.011, lng: 121.4636 };
    const orders: contracts.CreateCallCenterOrderCommand[] = [];
    const refusal = "Pickup is outside the supported service area.";
    const ok = (data: unknown) => Response.json({ data });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.stubGlobal("__DRTS_RUNTIME_CONFIG__", {
      apiBaseUrl: "https://ops.example",
    });
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const url = new URL(input, "https://ops.example");
      switch (url.pathname) {
        case "/api/callcenter/sessions":
          return ok({ items: [session] });
        case "/api/callcenter/callbacks":
          return ok({ items: [] });
        case "/api/geo/health":
          return ok({ provider: "mock", mode: "mock", status: "healthy" });
        case "/api/geo/search": {
          const query = url.searchParams.get("q");
          return ok({
            candidates: [
              {
                displayName: query,
                address: query,
                candidateId: query,
                providerCandidateId: query,
                provider: "mock",
                confidence: "exact",
                location: query === "Station" ? pickup : dropoff,
              },
            ],
          });
        }
        case "/api/geo/route":
          return ok({ durationSeconds: 900 });
        case "/api/service-area/evaluate":
          // Both previews allow submission. Only the order authority rejects the first pickup.
          return ok({
            decision: "serviceable",
            serviceProductType: "taxi_realtime",
            evaluatedAt: now,
            stops: [],
            serviceAreaCodes: ["TPE"],
            geometryVersionRefs: [],
            reasonCodes: [],
            reasonMessages: [],
          });
        case "/api/call-center/orders":
          if (init.method !== "POST") throw new Error("Expected an order POST");
          orders.push(JSON.parse(String(init.body)));
          if (orders.length === 1) {
            return Response.json(
              {
                error: {
                  code: "SERVICE_AREA_NOT_SERVICEABLE",
                  message: refusal,
                  details: { path: "pickup" },
                  retryable: false,
                  traceId: "sim-area",
                },
              },
              { status: 400 },
            );
          }
          return ok({
            callId,
            orderId: "order-recovered",
            recordingId: null,
            orderSource: "callcenter",
            status: "pending_dispatch",
          });
        default:
          // Unrelated overlays, voice metrics and AI suggestions are unavailable.
          return Response.json(
            {
              error: {
                code: "UNAVAILABLE",
                message: "External read unavailable",
              },
            },
            { status: 503 },
          );
      }
    });
    const appRoot = resolve("apps/ops-console-web");
    const load = createUiModuleLoader(appRoot, {
      react: React,
      "react/jsx-runtime": jsxRuntime,
      "@drts/contracts": contracts,
      "@drts/ui-web": ui,
      "@drts/ui-web/client": uiClient,
      "@drts/ui-tokens": tokens,
      "@drts/api-client": apiClient,
      "next/navigation": {
        useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
      },
    });
    const { default: CallcenterPage } = load<{ default: React.ComponentType }>(
      resolve(appRoot, "app/callcenter/page.tsx"),
    );
    const { container } = render(React.createElement(CallcenterPage));
    const submit = await screen.findByRole("button", {
      name: /Create phone booking/,
    });
    const form = submit.closest("form")!;
    const picker = (stop: string) =>
      within(
        container.querySelector<HTMLElement>(
          '[data-address-map-picker="callcenter-' + stop + '-map"]',
        )!,
      );
    for (const [stop, query] of [
      ["pickup", "Station"],
      ["dropoff", "Office"],
    ] as const) {
      const controls = picker(stop);
      fireEvent.change(controls.getByLabelText("Search address"), {
        target: { value: query },
      });
      fireEvent.click(controls.getByRole("button", { name: "Search" }));
      fireEvent.click(
        await controls.findByRole("button", { name: new RegExp(query) }),
      );
    }
    await waitFor(() => expect(submit).toHaveProperty("disabled", false));
    fireEvent.change(form.querySelector("input[required]")!, {
      target: { value: "Map rider" },
    });
    expect(form.checkValidity()).toBe(true);
    fireEvent.click(submit);
    await screen.findByText(refusal, { exact: false });
    expect(orders).toMatchObject([
      {
        callId,
        pickup: { ...pickup, coordinateSource: "provider_candidate" },
        dropoff,
      },
    ]);
    expect(
      container.querySelector('a[href="/dispatch/order-recovered"]'),
    ).toBeNull();
    const controls = picker("pickup");
    fireEvent.click(
      controls.getByRole("button", { name: "Enter coordinates manually" }),
    );
    const reason = "Caller confirmed the entrance across the street";
    for (const [label, value] of [
      ["Latitude", "25.033"],
      ["Longitude", "121.565"],
      ["Reason for manual location", reason],
    ] as const) {
      fireEvent.change(controls.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(
      controls.getByRole("button", { name: "Use this location" }),
    );
    await waitFor(() => expect(submit).toHaveProperty("disabled", false));
    fireEvent.click(submit);
    await screen.findByText("Phone booking created from " + callId + ".");
    expect(screen.queryByText(refusal, { exact: false })).toBeNull();
    expect(
      container.querySelector('a[href="/dispatch/order-recovered"]'),
    ).toBeTruthy();
    expect(orders).toHaveLength(2);
    expect(orders[1]).toMatchObject({
      callId,
      pickup: {
        lat: 25.033,
        lng: 121.565,
        coordinateSource: "manual_pin",
        manualOverrideReason: reason,
      },
      dropoff: orders[0]!.dropoff,
    });
  }, 20000);
});
