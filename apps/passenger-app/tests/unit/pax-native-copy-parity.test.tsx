import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FareQuoteResponse,
  FareVersion,
  PassengerAccount,
  PassengerBookingSettingsResponse,
  PassengerDispatchDisclosureSnapshot,
  PassengerPaymentMethod,
} from "@drts/contracts";
import {
  PassengerBookingClient,
  PassengerPaymentClient,
  mapNativePassengerRidePresentation,
  type FetchOptions,
  type FetchResponse,
  type NativePassengerRideAuthority,
} from "@drts/passenger-client";

// Only React Native host primitives and outbound HTTP/callback boundaries are
// mocked; production NativeBookingScreen, NativeP5Screen, PassengerBookingClient,
// PassengerPaymentClient, and mapNativePassengerRidePresentation execute directly.
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Modal: "Modal",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
}));

import { NativeBookingScreen } from "../../components/booking/native-booking-screen";
import {
  NativeP5Screen,
  type NativeP5ScreenActions,
} from "../../components/ride/native-p5-screen";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface Node {
  props: Record<string, unknown>;
  children: Array<string | Node>;
  findByProps(props: Record<string, unknown>): Node;
  findAllByProps(props: Record<string, unknown>): Node[];
}

interface Rendered {
  root: Node;
  unmount(): void;
}

const mounted: Rendered[] = [];

afterEach(async () => {
  await act(async () => {
    for (const rendered of mounted.splice(0)) rendered.unmount();
  });
});

function collectText(node: string | Node): string {
  if (typeof node === "string") return node;
  return node.children.map(collectText).join(" ");
}

function textOf(rendered: Rendered, testID?: string): string {
  const target = testID ? rendered.root.findByProps({ testID }) : rendered.root;
  return collectText(target).replace(/\s+/g, " ").trim();
}

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function press(rendered: Rendered, testID: string) {
  await act(async () => {
    const button = rendered.root.findByProps({ testID });
    if (button.props.disabled) return;
    await (button.props.onPress as () => unknown)();
  });
  await flush();
}

const ORIGIN = "https://api.example.invalid";
const NOW = Date.parse("2026-10-14T16:00:00.000Z");

function ok(data: unknown): FetchResponse {
  return { ok: true, status: 200, json: async () => ({ data }) };
}

function createBookingFixture(options?: {
  feeAcknowledgementVersion?: string;
}) {
  const state: {
    account: PassengerAccount;
    fare: FareVersion;
    settings: PassengerBookingSettingsResponse;
    cards: PassengerPaymentMethod[];
    quote: FareQuoteResponse;
  } = {
    account: {
      drtsPassengerId: "PASSENGER-PARITY",
      displayName: "Parity Passenger",
      contactPhone: "0900000000",
      contactPhoneVerified: true,
      feeAcknowledgementVersion: options?.feeAcknowledgementVersion ?? "7",
      status: "active",
      createdAt: "2026-10-01T00:00:00Z",
    },
    fare: {
      version: "7",
      effectiveAt: "2023-04-01T00:00:00Z",
      baseFare: 85,
      baseDistanceMeters: 1250,
      distanceRate: 5,
      distanceIncrementMeters: 200,
      delayRate: 5,
      delayIncrementSeconds: 60,
      nightSurcharge: 20,
      nightSurchargeWindowStart: "23:00",
      nightSurchargeWindowEnd: "06:00",
      additionalFees: {},
    },
    settings: { minLeadTimeMinutes: 30, requireSmsVerification: false },
    cards: [
      {
        paymentMethodId: "CARD-PARITY",
        last4: "4242",
        cardType: "VISA",
        expiryMonth: "12",
        expiryYear: "2035",
        isDefault: true,
      },
    ],
    quote: {
      serviceAreaResult: "serviceable",
      estimatedMin: 200,
      estimatedMax: 300,
      fareVersion: "7",
      fareSnapshotId: "QUOTE-PARITY",
      expiresAt: new Date(NOW + 300_000).toISOString(),
    },
  };

  const fetchFn = async (
    url: string,
    fetchOptions: FetchOptions = {},
  ): Promise<FetchResponse> => {
    const path = url.slice(`${ORIGIN}/api/passenger-app/`.length);
    if (path === "me" && fetchOptions.method === "GET") {
      return ok({ account: state.account });
    }
    if (path === "me" && fetchOptions.method === "PATCH") {
      state.account = {
        ...state.account,
        ...JSON.parse(fetchOptions.body ?? "{}"),
      };
      return ok({ account: state.account });
    }
    if (path === "fares") return ok({ current_version: state.fare });
    if (path === "settings") {
      return ok({
        min_lead_time_minutes: state.settings.minLeadTimeMinutes,
        require_sms_verification: state.settings.requireSmsVerification,
      });
    }
    if (path === "payment-methods") return ok({ methods: state.cards });
    if (path.startsWith("geo/search?")) {
      const pickup = path.includes("Pickup");
      const id = pickup ? "PICK" : "DROP";
      return ok({
        candidates: [
          {
            candidate_id: id,
            provider: "captured-geo",
            display_name: pickup ? "台北市信義區市府路1號" : "台北車站",
            address: pickup ? "台北市信義區市府路1號" : "台北車站",
            confidence: "exact",
            location: {
              lat: pickup ? 25.04 : 25.05,
              lng: pickup ? 121.56 : 121.57,
            },
          },
        ],
        provider: "captured-geo",
        generated_at: new Date(NOW).toISOString(),
      });
    }
    if (path === "geo/resolve") {
      const body = JSON.parse(fetchOptions.body ?? "{}") as {
        addressText: string;
        selectedPoint: { lat: number; lng: number };
      };
      return ok({
        address: {
          address: body.addressText,
          ...body.selectedPoint,
          coordinate_source: "provider_candidate",
          geocode_confidence: "exact",
          resolved_at: new Date(NOW).toISOString(),
        },
        provider: "captured-geo",
        resolved_at: new Date(NOW).toISOString(),
      });
    }
    if (path === "quotes") return ok(state.quote);
    if (path === "rides" && fetchOptions.method === "POST") {
      return ok({
        ride: {
          order: {
            order_id: "ORDER-PARITY",
            order_no: "ORD-PARITY-01",
            status: "requested",
          },
        },
      });
    }
    throw new Error(`Unexpected passenger-app fetch: ${path}`);
  };

  return {
    client: new PassengerBookingClient({ baseUrl: ORIGIN, fetchFn }),
    paymentClient: new PassengerPaymentClient({ baseUrl: ORIGIN, fetchFn }),
  };
}

async function mountBooking(options?: { feeAcknowledgementVersion?: string }) {
  const fixture = createBookingFixture(options);
  let rendered!: Rendered;
  await act(async () => {
    rendered = create(
      <NativeBookingScreen
        client={fixture.client}
        paymentClient={fixture.paymentClient}
        mode="configured"
        map={{ status: "unavailable" }}
        newRequestId={() => "REQ-PARITY-1"}
        now={() => NOW}
        onCreated={vi.fn()}
        onAccount={vi.fn()}
        onPaymentMethods={vi.fn()}
        onSessionUnavailable={vi.fn()}
        onSupport={vi.fn()}
      />,
    ) as unknown as Rendered;
  });
  await flush();
  mounted.push(rendered);
  return rendered;
}

async function openConfirmationSheet() {
  const rendered = await mountBooking({ feeAcknowledgementVersion: "7" });
  await act(async () => {
    (
      rendered.root.findByProps({ testID: "booking-origin-query" }).props
        .onChangeText as (value: string) => void
    )("Pickup");
  });
  await press(rendered, "booking-origin-search");
  await press(rendered, "booking-origin-candidate-PICK");
  await act(async () => {
    (
      rendered.root.findByProps({ testID: "booking-destination-query" }).props
        .onChangeText as (value: string) => void
    )("Dropoff");
  });
  await press(rendered, "booking-destination-search");
  await press(rendered, "booking-destination-candidate-DROP");
  await press(rendered, "booking-quote");
  return rendered;
}

function completedRideAuthority(): NativePassengerRideAuthority {
  const assignment: PassengerDispatchDisclosureSnapshot = {
    snapshotId: "SNAP-PARITY",
    runtimeProfileCode: "multi_taxi_direct",
    orderId: "ORDER-PARITY",
    bookingId: null,
    dispatchJobId: "JOB-PARITY",
    assignmentId: "ASSIGN-PARITY",
    assignmentVersion: 1,
    vehicle: {
      vehicleId: "VEH-PARITY",
      make: "Toyota",
      model: "Corolla",
      plateNo: "TDA-0001",
      modelYear: 2025,
      doorCount: 4,
      color: "Yellow",
      profileVersion: 1,
    },
    driver: {
      driverId: "DRV-PARITY",
      displayName: "王大明",
      registrationMaskedDisplay: "••••4280",
      registrationStatus: "verified_active",
      registrationEffectiveUntil: "2027-01-01T00:00:00Z",
      credentialVersion: 1,
    },
    rating: {
      displayState: "rated",
      averageRating: 4.9,
      ratingCount: 10,
      aggregateVersion: 1,
    },
    eta: {
      minutes: 0,
      calculatedAt: "2026-10-14T15:30:00Z",
      locationFreshness: "fresh",
    },
    routeFare: {
      routeSnapshotId: "ROUTE-PARITY",
      quoteSnapshotId: "QUOTE-PARITY",
      orderId: "ORDER-PARITY",
      pickup: {
        address: "台北市信義區市府路1號",
        lat: 25.04,
        lng: 121.56,
        coordinateSource: "provider_candidate",
        geocodeConfidence: "exact",
        resolvedAt: "2026-10-14T15:00:00Z",
      },
      dropoff: {
        address: "台北車站",
        lat: 25.05,
        lng: 121.57,
        coordinateSource: "provider_candidate",
        geocodeConfidence: "exact",
        resolvedAt: "2026-10-14T15:00:00Z",
      },
      estimatedDistanceMeters: 4200,
      estimatedDurationSeconds: 720,
      encodedPolyline: null,
      chargingMode: "meter_estimate",
      estimatedFareMinor: 20000,
      payableFareMinor: 20000,
      currency: "TWD",
      farePolicyId: "POLICY-7",
      farePolicyVersion: "7",
      fareChangeRuleId: "RULE-1",
      fareChangeRuleVersion: "1",
      fareChangeRuleDisplayText: "依計費表實收",
      passengerConfirmedAt: "2026-10-14T15:05:00Z",
      generatedAt: "2026-10-14T15:00:00Z",
    },
    createdAt: "2026-10-14T15:10:00Z",
    supersededAt: null,
  };

  return {
    order: {
      orderId: "ORDER-PARITY",
      orderNo: "ORD-PARITY-99",
      status: "completed",
      timingMode: "scheduled",
      requestedPickupAt: "2026-10-14T15:00:00Z",
      pickup: { address: "台北市信義區市府路1號" },
      dropoff: { address: "台北車站" },
      cancelableUntil: null,
      cancelledAt: null,
      completedAt: "2026-10-14T15:30:00Z",
    },
    assignment,
    rating: null,
    payment: null,
    receipt: null,
    actions: {
      canCancel: false,
      canRate: true,
      canContact: false,
      canReadReceipt: false,
    },
  };
}

async function mountCompletedRide(overrides?: Partial<NativeP5ScreenActions>) {
  const authority = completedRideAuthority();
  const presentation = mapNativePassengerRidePresentation(
    authority,
    authority.order.orderId,
    { nowMs: NOW, connectionState: "connected" },
  );
  const actions: NativeP5ScreenActions = {
    retryAuthority: vi.fn(async () => {}),
    retryReceipt: vi.fn(async () => {}),
    requestCancel: vi.fn(async () => {}),
    submitRating: vi.fn(async () => {}),
    downloadReceipt: vi.fn(async () => {}),
    contactSupport: vi.fn(),
    openSupport: vi.fn(),
    openHistory: vi.fn(),
    ...overrides,
  };
  let rendered!: Rendered;
  await act(async () => {
    rendered = create(
      <NativeP5Screen presentation={presentation} actions={actions} />,
    ) as unknown as Rendered;
  });
  await flush();
  mounted.push(rendered);
  return { rendered, actions };
}

describe("PAX-NATIVE-COPY-PARITY-20261209: E-19a / E-19b native booking copy parity", () => {
  it("renders verbatim E-19a first-use acknowledgement button and footer copy", async () => {
    const rendered = await mountBooking({ feeAcknowledgementVersion: "6" });
    const acknowledgeButton = rendered.root.findByProps({
      testID: "booking-acknowledge-fees",
    });

    expect(acknowledgeButton.props.accessibilityLabel).toBe("我已閱讀並同意");
    expect(textOf(rendered, "booking-acknowledge-fees")).toBe("我已閱讀並同意");
    expect(textOf(rendered)).toContain("下單前將再次顯示費用摘要供您確認");
  });

  it("renders verbatim E-19b heading, full-fee link, four rules, checkbox, and dispute-record footer", async () => {
    const rendered = await openConfirmationSheet();
    const sheetText = textOf(rendered, "booking-e19b");

    expect(textOf(rendered, "booking-fee-rules-heading")).toBe("費用規則");
    expect(sheetText).toContain("車資依核定運價計費（含延滯計時）");
    expect(sheetText).toContain("預約費、取消費、等待費：不另收");
    expect(sheetText).toContain("國道通行費經您同意行駛後實收");
    expect(sheetText).toContain("車內汙損清潔費實支實付");

    const fullFeesButton = rendered.root.findByProps({
      testID: "booking-confirm-fees",
    });
    expect(fullFeesButton.props.accessibilityLabel).toBe(
      "查看完整費用與優惠說明",
    );
    expect(textOf(rendered, "booking-confirm-fees")).toBe(
      "查看完整費用與優惠說明",
    );

    const checkbox = rendered.root.findByProps({
      testID: "booking-confirm-checkbox",
    });
    expect(textOf(rendered, "booking-confirm-checkbox")).toBe(
      "我已確認費用與優惠說明",
    );
    expect(checkbox.props.accessibilityLabel).toBe("我已確認費用與優惠說明");
    expect(
      rendered.root.findByProps({ testID: "booking-submit" }).props.disabled,
    ).toBe(true);

    expect(textOf(rendered, "booking-confirmation-footer")).toBe(
      "系統將記錄您的確認時間，作為爭議處理依據",
    );

    await press(rendered, "booking-confirm-checkbox");
    expect(
      rendered.root.findByProps({ testID: "booking-submit" }).props.disabled,
    ).toBe(false);
  });
});

describe("PAX-NATIVE-COPY-PARITY-20261209: E-18 / E-18b native rating copy parity", () => {
  it("renders verbatim star labels (1 很差 .. 5 非常滿意) and updates selected score label", async () => {
    const { rendered } = await mountCompletedRide();
    const expected = [
      [1, "很差"],
      [2, "不滿意"],
      [3, "普通"],
      [4, "滿意"],
      [5, "非常滿意"],
    ] as const;

    for (const [score, label] of expected) {
      expect(textOf(rendered, `native-score-${score}`)).toContain(label);
      await press(rendered, `native-score-${score}`);
      expect(textOf(rendered, "native-rating-score-label")).toBe(
        `${score} ${label}`,
      );
    }
  });

  it("renders verbatim E-18b low-score support prompt (default on) only for scores <= 2", async () => {
    const { rendered } = await mountCompletedRide();

    expect(
      rendered.root.findAllByProps({ testID: "native-rating-contact" }),
    ).toHaveLength(0);

    await press(rendered, "native-score-2");
    const contactToggle = rendered.root.findByProps({
      testID: "native-rating-contact",
    });
    expect(contactToggle.props.accessibilityLabel).toBe("需要客服與您聯繫嗎？");
    expect(
      (contactToggle.props.accessibilityState as { checked: boolean }).checked,
    ).toBe(true);
    expect(textOf(rendered, "native-rating-contact")).toContain(
      "需要客服與您聯繫嗎？",
    );
    expect(textOf(rendered, "native-rating-contact")).toContain(
      "開啟後送出將自動建立客訴案件",
    );

    await press(rendered, "native-score-3");
    expect(
      rendered.root.findAllByProps({ testID: "native-rating-contact" }),
    ).toHaveLength(0);
  });

  it("renders verbatim E-18 immutability and driver-anonymity notice before and after submission", async () => {
    const { rendered, actions } = await mountCompletedRide();
    const notice =
      "評分送出後不可修改；評分以匿名方式提供駕駛，並用於駕駛服務品質管理";

    expect(textOf(rendered, "native-rating-card")).toContain(notice);

    await press(rendered, "native-score-4");
    await press(rendered, "native-submit-rating");
    expect(actions.submitRating).toHaveBeenCalledWith({
      rideId: "ORDER-PARITY",
      rating: 4,
      contactRequested: false,
    });
    expect(textOf(rendered)).toContain(notice);
  });
});
