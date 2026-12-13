import { afterEach, describe, expect, it, vi } from "vitest";
import type { DriverTaskRecord, OwnedOrderRecord } from "@drts/contracts";

import {
  commitDriverLocale,
  resetDriverLocale,
} from "../../lib/driver-locale";
import {
  DRIVER_FORWARDED_ROUTE_COPY,
  DRIVER_MISSING_COORDINATE_COPY,
  buildDriverTripNavigationModel,
  buildGoogleMapsWebNavigationUrl,
  formatDriverCoordinate,
  formatDriverNavigationStopLabel,
  getDriverLocationFixState,
  getDriverRouteAuthorityCopy,
  openDriverNavigation,
} from "../../lib/driver-navigation";

function buildTask(
  overrides: Partial<DriverTaskRecord> = {},
): DriverTaskRecord {
  return {
    taskId: "task-001",
    orderId: "order-001",
    dispatchJobId: "dispatch-001",
    assignmentId: "assignment-001",
    driverId: "driver-001",
    vehicleId: "vehicle-001",
    sourcePlatform: null,
    routeProvided: true,
    waypoints: [],
    status: "accepted",
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    ...overrides,
  };
}

function buildOrder(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  return {
    orderId: "order-001",
    orderNo: "ORD-001",
    orderSource: "call_center",
    orderDomain: "owned",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "taxi",
    dispatchSemantics: "exclusive",
    businessDispatchSubtype: null,
    status: "assigned",
    pickup: {
      address: "台北車站",
      lat: 25.0478,
      lng: 121.517,
      geocodeProvider: "drts_geocoder",
      coordinateSource: "operator_selected",
      coordinateAccuracyM: 9,
    },
    dropoff: {
      address: "松山機場",
      lat: 25.0697,
      lng: 121.5525,
      geocodeProvider: "drts_geocoder",
      coordinateSource: "operator_selected",
      coordinateAccuracyM: 11,
    },
    passenger: {
      name: "乘客甲",
      phone: "0900000000",
      count: 1,
    },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: null,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    notes: null,
    quotedFare: null,
    fixedPrice: null,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  } as unknown as OwnedOrderRecord;
}

function buildCanonicalMetadataFixture() {
  const routeStops = [
    {
      address: "重複停靠景點",
      lat: 25.04,
      lng: 121.51,
      geocodeProvider: "first-stop-provider",
      coordinateSource: "provider_candidate" as const,
      coordinateAccuracyM: 5,
    },
    {
      address: "重複停靠景點",
      lat: 25.04,
      lng: 121.51,
      geocodeProvider: "second-stop-provider",
      coordinateSource: "manual_pin" as const,
      coordinateAccuracyM: 7,
    },
  ];
  const order = buildOrder({
    businessDispatchSubtype: "travel_agency_transfer",
    partnerBookingDetails: {
      subtype: "travel_agency_transfer",
      groupCode: "SIM-METADATA",
      groupSize: 1,
      itineraryLink: "https://travel.example.test/metadata",
      rosterPassengers: ["SIM Rider"],
      meetingPoint: "SIM meeting point",
      routeStops,
    },
  });
  const places = [order.pickup, ...routeStops, order.dropoff];
  const task = buildTask({
    waypoints: places
      .map((place, sequence) => ({
        sequence,
        label: `停靠點 ${sequence}`,
        address: place.address,
        lat: place.lat ?? null,
        lng: place.lng ?? null,
        arrivedAt: null,
        departedAt: null,
      }))
      .reverse(),
  });
  return { order, task };
}

describe("driver navigation model", () => {
  it("advances each canonical repeated-place visit only from persisted arrival/departure timestamps", () => {
    const { task, order } = buildCanonicalMetadataFixture();
    task.status = "on_trip";
    task.waypoints.sort((left, right) => left.sequence - right.sequence);
    task.waypoints[0]!.arrivedAt = "2026-11-13T00:00:00.000Z";
    task.waypoints[0]!.departedAt = "2026-11-13T00:01:00.000Z";
    for (const [sequence, action] of [
      [1, "arrived"],
      [1, "depart"],
      [2, "arrived"],
      [2, "depart"],
      [3, "arrived"],
    ] as const) {
      const before = JSON.stringify({ task, order });
      const progress = buildDriverTripNavigationModel({
        task,
        order,
      }).waypointProgress;
      expect(progress).toMatchObject({
        required: true,
        complete: false,
        unavailable: false,
        next: { sequence, action },
      });
      expect(progress.next?.stop.address).toBe(
        task.waypoints[sequence]!.address,
      );
      expect(JSON.stringify({ task, order })).toBe(before);
      task.waypoints[sequence]![
        action === "arrived" ? "arrivedAt" : "departedAt"
      ] = "2026-11-13T00:02:00.000Z";
    }
    expect(
      buildDriverTripNavigationModel({ task, order }).waypointProgress,
    ).toEqual({
      required: true,
      complete: true,
      unavailable: false,
      next: null,
    });
    expect(task.waypoints[1]!.lat).toBe(task.waypoints[2]!.lat);
    expect(task.waypoints[1]!.lng).toBe(task.waypoints[2]!.lng);
    expect(task.waypoints[3]!.departedAt).toBeNull();
  });

  it("does not issue local waypoint actions for forwarded, unrelated, nontravel or stopless orders", () => {
    const { task, order } = buildCanonicalMetadataFixture();
    task.status = "on_trip";
    for (const [candidateTask, candidateOrder] of [
      [{ ...task, sourcePlatform: "SIM-platform" }, order],
      [{ ...task, sourcePlatform: "" }, order],
      [task, { ...order, orderId: "different-order" }],
      [
        task,
        { ...order, businessDispatchSubtype: "insurance_replacement_vehicle" },
      ],
      [
        task,
        {
          ...order,
          partnerBookingDetails: {
            ...order.partnerBookingDetails!,
            subtype: "insurance_replacement_vehicle",
          },
        },
      ],
      [
        task,
        {
          ...order,
          partnerBookingDetails: {
            ...order.partnerBookingDetails!,
            routeStops: [],
          },
        },
      ],
    ] as Array<[DriverTaskRecord, OwnedOrderRecord]>) {
      expect(
        buildDriverTripNavigationModel({
          task: candidateTask,
          order: candidateOrder,
        }).waypointProgress,
      ).toEqual({
        required: false,
        complete: true,
        unavailable: false,
        next: null,
      });
    }
  });

  it("blocks guessed completion and future-stop actions when canonical waypoint readback is incomplete or inconsistent", () => {
    for (const issue of [
      "missing",
      "duplicate-sequence",
      "pickup-not-started",
      "future-arrival",
    ] as const) {
      const { task, order } = buildCanonicalMetadataFixture();
      task.status = "on_trip";
      task.waypoints.sort((left, right) => left.sequence - right.sequence);
      task.waypoints[0]!.arrivedAt = "2026-11-13T00:00:00.000Z";
      task.waypoints[0]!.departedAt = "2026-11-13T00:01:00.000Z";
      if (issue === "missing") task.waypoints.splice(1, 1);
      if (issue === "duplicate-sequence") task.waypoints[2]!.sequence = 1;
      if (issue === "pickup-not-started") task.waypoints[0]!.departedAt = null;
      if (issue === "future-arrival")
        task.waypoints[2]!.arrivedAt = "2026-11-13T00:02:00.000Z";
      expect(
        buildDriverTripNavigationModel({ task, order }).waypointProgress,
      ).toEqual({
        required: true,
        complete: false,
        unavailable: true,
        next: null,
      });
    }
  });

  it("keeps pickup lifecycle distinct from on-trip waypoint controls", () => {
    const { task, order } = buildCanonicalMetadataFixture();
    for (const status of [
      "accepted",
      "enroute_pickup",
      "arrived_pickup",
    ] as const) {
      task.status = status;
      expect(
        buildDriverTripNavigationModel({ task, order }).waypointProgress,
      ).toEqual({
        required: true,
        complete: false,
        unavailable: false,
        next: null,
      });
    }
  });

  it("preserves canonical stop coordinates at each position, including repeated visits", () => {
    const { task, order } = buildCanonicalMetadataFixture();
    const before = JSON.stringify({ task, order });
    const model = buildDriverTripNavigationModel({ task, order });
    expect(model.orderedStops.map((stop) => stop.coordinate)).toEqual([
      { latitude: 25.0478, longitude: 121.517 },
      { latitude: 25.04, longitude: 121.51 },
      { latitude: 25.04, longitude: 121.51 },
      { latitude: 25.0697, longitude: 121.5525 },
    ]);
    expect(JSON.stringify({ task, order })).toBe(before);
  });

  it("preserves the forwarded stop order without resorting by sequence", () => {
    const { task, order } = buildCanonicalMetadataFixture();
    task.sourcePlatform = "grab";
    const before = JSON.stringify(task);
    const model = buildDriverTripNavigationModel({ task, order });
    expect(model.orderedStops.map((stop) => stop.sequence)).toEqual([
      3, 2, 1, 0,
    ]);
    expect(model.authority).toMatchObject({
      kind: "forwarded_platform",
      locked: true,
    });
    expect(JSON.stringify(task)).toBe(before);
  });

  it("keeps the complete canonical stop sequence, including repeated visits, without appending endpoints", async () => {
    const waypoints: DriverTaskRecord["waypoints"] = [
      {
        sequence: 2,
        label: "再次停靠",
        address: "台北車站",
        lat: 25.0478,
        lng: 121.517,
        arrivedAt: null,
        departedAt: null,
      },
      {
        sequence: 0,
        label: "出發",
        address: "台北車站",
        lat: 25.0478,
        lng: 121.517,
        arrivedAt: null,
        departedAt: null,
      },
      {
        sequence: 3,
        label: "終點",
        address: "松山機場",
        lat: 25.0697,
        lng: 121.5525,
        arrivedAt: null,
        departedAt: null,
      },
      {
        sequence: 1,
        label: "中途景點",
        address: "實際選定景點",
        lat: 25.8,
        lng: 121.8,
        arrivedAt: null,
        departedAt: null,
      },
    ];
    const before = JSON.stringify(waypoints);
    const model = buildDriverTripNavigationModel({
      task: buildTask({ waypoints }),
      order: buildOrder(),
    });

    expect(model.orderedStops.map((stop) => stop.label)).toEqual([
      "出發",
      "中途景點",
      "再次停靠",
      "終點",
    ]);
    expect(model.orderedStops.map((stop) => stop.sequence)).toEqual([
      0, 1, 2, 3,
    ]);
    expect(new Set(model.orderedStops.map((stop) => stop.target)).size).toBe(4);
    expect(model.stops.pickup).toBe(model.orderedStops[0]);
    expect(model.stops.dropoff).toBe(model.orderedStops[3]);
    expect(model.hasNavigableRoute).toBe(true);
    expect(JSON.stringify(waypoints)).toBe(before);

    const openURL = vi.fn().mockResolvedValue(undefined);
    for (const stop of model.orderedStops) {
      const result = await openDriverNavigation({
        stop,
        provider: "google",
        platform: "web",
        linking: { canOpenURL: vi.fn().mockResolvedValue(false), openURL },
      });
      expect(result.status).toBe("opened");
    }
    expect(openURL.mock.calls.map(([url]) => url)).toEqual([
      "https://www.google.com/maps/dir/?api=1&destination=25.0478%2C121.517&travelmode=driving",
      "https://www.google.com/maps/dir/?api=1&destination=25.8%2C121.8&travelmode=driving",
      "https://www.google.com/maps/dir/?api=1&destination=25.0478%2C121.517&travelmode=driving",
      "https://www.google.com/maps/dir/?api=1&destination=25.0697%2C121.5525&travelmode=driving",
    ]);
  });

  it("retains an invalid intermediate stop without guessing coordinates or hiding it", async () => {
    const model = buildDriverTripNavigationModel({
      task: buildTask({
        waypoints: [
          {
            sequence: 0,
            label: "出發",
            address: "台北車站",
            lat: 25.0478,
            lng: 121.517,
            arrivedAt: null,
            departedAt: null,
          },
          {
            sequence: 1,
            label: "待確認景點",
            address: "25.8, 121.8",
            lat: 91,
            lng: 121.8,
            arrivedAt: null,
            departedAt: null,
          },
          {
            sequence: 2,
            label: "終點",
            address: "松山機場",
            lat: 25.0697,
            lng: 121.5525,
            arrivedAt: null,
            departedAt: null,
          },
        ],
      }),
      order: buildOrder(),
    });
    expect(model.orderedStops).toHaveLength(3);
    expect(model.orderedStops[1]).toMatchObject({
      address: "25.8, 121.8",
      coordinate: null,
      coordinateLabel: "座標缺失",
    });
    expect(model.hasPickupCoordinate).toBe(true);
    expect(model.hasDropoffCoordinate).toBe(true);
    expect(model.hasNavigableRoute).toBe(false);
    const openURL = vi.fn();
    const stop = model.orderedStops[1];
    if (!stop) throw new Error("Expected the retained intermediate stop");
    expect(
      (
        await openDriverNavigation({
          stop,
          provider: "google",
          platform: "web",
          linking: { openURL },
        })
      ).status,
    ).toBe("missing_coordinates");
    expect(openURL).not.toHaveBeenCalled();
  });

  it("uses the original pickup/dropoff fallback when there are no canonical task waypoints", () => {
    for (const task of [null, buildTask({ waypoints: [] })]) {
      const model = buildDriverTripNavigationModel({
        task,
        order: buildOrder(),
      });
      expect(model.orderedStops).toEqual([
        model.stops.pickup,
        model.stops.dropoff,
      ]);
      expect(model.orderedStops.map((stop) => stop.target)).toEqual([
        "pickup",
        "dropoff",
      ]);
      expect(model.orderedStops.map((stop) => stop.address)).toEqual([
        "台北車站",
        "松山機場",
      ]);
    }
  });

  it("keeps forwarded waypoints in source order and preserves source route authority", () => {
    const task = buildTask({
      sourcePlatform: "grab",
      routeProvided: false,
      waypoints: [
        {
          sequence: 9,
          label: "來源第一站",
          address: "來源地點甲",
          lat: 24,
          lng: 120,
          arrivedAt: null,
          departedAt: null,
        },
        {
          sequence: 2,
          label: "來源第二站",
          address: "來源地點乙",
          lat: 25,
          lng: 121,
          arrivedAt: null,
          departedAt: null,
        },
      ],
    });
    const before = JSON.stringify(task);
    const model = buildDriverTripNavigationModel({ task, order: buildOrder() });
    expect(model.orderedStops.map((stop) => stop.label)).toEqual([
      "來源第一站",
      "來源第二站",
    ]);
    expect(model.orderedStops.map((stop) => stop.sequence)).toEqual([9, 2]);
    expect(model.authority).toMatchObject({
      kind: "forwarded_platform",
      locked: true,
      notice: DRIVER_FORWARDED_ROUTE_COPY,
    });
    expect(JSON.stringify(task)).toBe(before);
  });

  it("renders backend pickup/dropoff coordinates with stable precision", () => {
    const model = buildDriverTripNavigationModel({
      task: buildTask(),
      order: buildOrder(),
    });

    expect(model.hasNavigableRoute).toBe(true);
    expect(model.stops.pickup.coordinate).toEqual({
      latitude: 25.0478,
      longitude: 121.517,
    });
    expect(model.stops.dropoff.coordinateLabel).toBe("25.069700, 121.552500");
    expect(formatDriverCoordinate(model.stops.pickup.coordinate)).toBe(
      "25.047800, 121.517000",
    );
  });

  it("uses coordinates, not address text, when building external navigation URLs", async () => {
    const model = buildDriverTripNavigationModel({
      task: buildTask(),
      order: buildOrder(),
    });
    const openURL = vi.fn().mockResolvedValue(undefined);

    const result = await openDriverNavigation({
      stop: model.stops.pickup,
      provider: "google",
      platform: "ios",
      linking: {
        canOpenURL: vi.fn().mockResolvedValue(false),
        openURL,
      },
    });

    expect(result).toMatchObject({
      status: "opened",
      provider: "google",
      fallback: true,
    });
    expect(openURL).toHaveBeenCalledWith(
      "https://www.google.com/maps/dir/?api=1&destination=25.0478%2C121.517&travelmode=driving",
    );
    expect(openURL.mock.calls[0][0]).not.toContain(
      encodeURIComponent("台北車站"),
    );
  });

  it.each([
    ["android", "google.navigation:q=25.0697,121.5525&mode=d"],
    ["ios", "comgooglemaps://?daddr=25.0697,121.5525&directionsmode=driving"],
  ] as const)(
    "opens the installed Google Maps app on %s and falls back with the same coordinates",
    async (platform, nativeUrl) => {
      const { stops } = buildDriverTripNavigationModel({
        task: buildTask(),
        order: buildOrder(),
      });
      const canOpenURL = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      const openURL = vi.fn().mockResolvedValue(undefined);
      const options = {
        stop: stops.dropoff,
        provider: "google" as const,
        platform,
        linking: { canOpenURL, openURL },
      };
      const webUrl =
        "https://www.google.com/maps/dir/?api=1&destination=25.0697%2C121.5525&travelmode=driving";

      await expect(openDriverNavigation(options)).resolves.toMatchObject({
        status: "opened",
        url: nativeUrl,
        fallback: false,
      });
      await expect(openDriverNavigation(options)).resolves.toMatchObject({
        status: "opened",
        url: webUrl,
        fallback: true,
      });
      expect(canOpenURL.mock.calls).toEqual([[nativeUrl], [nativeUrl]]);
      expect(openURL.mock.calls).toEqual([[nativeUrl], [webUrl]]);
    },
  );

  it("opens Android system navigation with the requested dropoff coordinates", async () => {
    const model = buildDriverTripNavigationModel({
      task: buildTask(),
      order: buildOrder(),
    });
    const openURL = vi.fn().mockResolvedValue(undefined);

    const result = await openDriverNavigation({
      stop: model.stops.dropoff,
      provider: "system",
      platform: "android",
      linking: {
        canOpenURL: vi.fn().mockResolvedValue(true),
        openURL,
      },
    });

    expect(result).toMatchObject({
      status: "opened",
      provider: "system",
      fallback: false,
    });
    expect(openURL).toHaveBeenCalledWith(
      "google.navigation:q=25.0697,121.5525&mode=d",
    );
  });

  it("rejects navigation handoff when coordinates are missing", async () => {
    const model = buildDriverTripNavigationModel({
      task: buildTask(),
      order: buildOrder({
        pickup: {
          address: "台北車站",
          lat: null,
          lng: null,
        },
      } as Partial<OwnedOrderRecord>),
    });
    const openURL = vi.fn().mockResolvedValue(undefined);

    const result = await openDriverNavigation({
      stop: model.stops.pickup,
      provider: "google",
      platform: "ios",
      linking: { openURL },
    });

    expect(result).toEqual({
      status: "missing_coordinates",
      provider: "google",
      message: "這個地點沒有座標，請聯絡派車台。",
    });
    expect(openURL).not.toHaveBeenCalled();
  });

  it("falls back when no external navigation app can open", async () => {
    const model = buildDriverTripNavigationModel({
      task: buildTask(),
      order: buildOrder(),
    });
    const result = await openDriverNavigation({
      stop: model.stops.dropoff,
      provider: "system",
      platform: "android",
      linking: {
        canOpenURL: vi.fn().mockResolvedValue(false),
        openURL: vi.fn().mockRejectedValue(new Error("not installed")),
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      provider: "system",
    });
    expect(result.status === "unavailable" ? result.attemptedUrls : []).toEqual(
      [
        "google.navigation:q=25.0697,121.5525&mode=d",
        buildGoogleMapsWebNavigationUrl({
          latitude: 25.0697,
          longitude: 121.5525,
        }),
      ],
    );
  });
});

describe("driver route authority and degraded states", () => {
  it("separates DRTS-owned route authority from forwarded route authority", () => {
    const owned = getDriverRouteAuthorityCopy(buildTask());
    const forwarded = getDriverRouteAuthorityCopy(
      buildTask({
        sourcePlatform: "grab",
        routeProvided: false,
        routeIntent: "platform_polyline_locked",
      } as Partial<DriverTaskRecord>),
    );

    expect(owned).toEqual({ kind: "drts_owned", locked: false, notice: null });
    expect(forwarded).toEqual({
      kind: "forwarded_platform",
      locked: true,
      notice: "此單路線由平台決定，要改路線請先聯絡派車台。",
    });
  });

  it("keeps driver-facing map copy in plain Traditional Chinese", () => {
    const fixStates = [
      getDriverLocationFixState({ task: buildTask(), location: null }),
      getDriverLocationFixState({
        task: buildTask(),
        location: {
          latitude: 25.0478,
          longitude: 121.517,
          recordedAt: "2026-07-01T00:00:00.000Z",
          accuracyM: 8,
        },
        now: Date.parse("2026-07-01T00:00:30.000Z"),
      }),
      getDriverLocationFixState({
        task: buildTask({ status: "completed" }),
        location: null,
      }),
    ];
    for (const copy of [
      DRIVER_FORWARDED_ROUTE_COPY,
      DRIVER_MISSING_COORDINATE_COPY,
      ...fixStates.flatMap((state) => [state.label, state.detail]),
    ]) {
      // "GPS" is the only Latin text drivers see in these lines.
      expect(copy.replace(/GPS/g, "")).not.toMatch(/[A-Za-z]/);
    }
  });

  it("documents missing and stale driver GPS fixes", () => {
    expect(
      getDriverLocationFixState({ task: buildTask(), location: null }),
    ).toEqual({
      state: "missing",
      label: "GPS 尚未回報",
      detail: "還沒收到你的位置；開啟定位權限後會自動更新。",
    });

    expect(
      getDriverLocationFixState({
        task: buildTask(),
        location: {
          latitude: 25.0478,
          longitude: 121.517,
          recordedAt: "2026-07-01T00:00:00.000Z",
          accuracyM: 8,
        },
        now: Date.parse("2026-07-01T00:00:30.000Z"),
      }),
    ).toEqual({
      state: "fresh",
      label: "GPS 即時回報",
      detail: "最後定位 30 秒前；誤差約 8 公尺。",
    });

    expect(
      getDriverLocationFixState({
        task: buildTask(),
        location: {
          latitude: 25.0478,
          longitude: 121.517,
          recordedAt: "2026-07-01T00:00:00.000Z",
        },
        now: Date.parse("2026-07-01T00:02:30.000Z"),
      }).state,
    ).toBe("stale");
  });

  it.each(["completed", "cancelled", "rejected"] as const)(
    "shows stopped location for a %s task regardless of fix age",
    (status) => {
      const task = buildTask({ status });
      const location = {
        latitude: 25.0478,
        longitude: 121.517,
        recordedAt: "2026-07-01T00:00:00.000Z",
      };

      for (const now of [
        Date.parse("2026-07-01T00:00:30.000Z"),
        Date.parse("2026-07-01T00:02:30.000Z"),
      ]) {
        expect(getDriverLocationFixState({ task, location, now })).toEqual({
          state: "stopped",
          label: "本任務定位已停止",
          detail: "任務已結束，不再回報你的位置。",
        });
      }

      for (const missingLocation of [null, { ...location, latitude: 91 }]) {
        expect(
          getDriverLocationFixState({ task, location: missingLocation }),
        ).toEqual({
          state: "stopped",
          label: "本任務定位已停止",
          detail: "任務已結束，不再回報你的位置。",
        });
      }
    },
  );
});

describe("driver root tab bar navigation", () => {
  it("declares the exact five tabs in correct order", async () => {
    const { DRIVER_TABS } = await import("../../lib/driver-navigation");

    expect(DRIVER_TABS.map((t) => t.title)).toEqual([
      "工作台",
      "任務",
      "行程",
      "平台",
      "設定",
    ]);

    expect(DRIVER_TABS.map((t) => t.key)).toEqual([
      "workbench",
      "jobs",
      "trip",
      "platform",
      "settings",
    ]);

    expect(DRIVER_TABS.map((t) => t.routeName)).toEqual([
      "index",
      "jobs",
      "trip",
      "platform-presence",
      "settings",
    ]);
  });

  it("maps all existing screens to their designated parent tab", async () => {
    const { DRIVER_ROUTE_TAB_MAP, resolveActiveDriverTab } =
      await import("../../lib/driver-navigation");

    expect(DRIVER_ROUTE_TAB_MAP.index).toBe("workbench");
    expect(DRIVER_ROUTE_TAB_MAP.jobs).toBe("jobs");
    expect(DRIVER_ROUTE_TAB_MAP.trip).toBe("trip");
    expect(DRIVER_ROUTE_TAB_MAP["platform-presence"]).toBe("platform");
    expect(DRIVER_ROUTE_TAB_MAP.settings).toBe("settings");

    expect(resolveActiveDriverTab("index")).toBe("workbench");
    expect(resolveActiveDriverTab("/index")).toBe("workbench");
    expect(resolveActiveDriverTab("jobs")).toBe("jobs");
    expect(resolveActiveDriverTab("/jobs")).toBe("jobs");
    expect(resolveActiveDriverTab("trip")).toBe("trip");
    expect(resolveActiveDriverTab("/trip")).toBe("trip");
    expect(resolveActiveDriverTab("platform-presence")).toBe("platform");
    expect(resolveActiveDriverTab("/platform-presence")).toBe("platform");
    expect(resolveActiveDriverTab("settings")).toBe("settings");
    expect(resolveActiveDriverTab("/settings")).toBe("settings");

    // Sub-screens
    expect(resolveActiveDriverTab("sos")).toBe("trip");
    expect(resolveActiveDriverTab("/sos")).toBe("trip");
    expect(resolveActiveDriverTab("earnings")).toBe("settings");
    expect(resolveActiveDriverTab("/earnings")).toBe("settings");
    expect(resolveActiveDriverTab("shift")).toBe("workbench");
    expect(resolveActiveDriverTab("/shift")).toBe("workbench");
    expect(resolveActiveDriverTab("onboarding")).toBe("workbench");
    expect(resolveActiveDriverTab("/onboarding")).toBe("workbench");
  });

  it("respects tab overrides passed through navigation state/params", async () => {
    const { resolveActiveDriverTab } =
      await import("../../lib/driver-navigation");

    expect(resolveActiveDriverTab("earnings", "workbench")).toBe("workbench");
    expect(resolveActiveDriverTab("sos", "workbench")).toBe("workbench");
  });

  it("identifies whether a route is a top-level tab route", async () => {
    const { isDriverTabRoute } = await import("../../lib/driver-navigation");

    expect(isDriverTabRoute("index")).toBe(true);
    expect(isDriverTabRoute("jobs")).toBe(true);
    expect(isDriverTabRoute("trip")).toBe(true);
    expect(isDriverTabRoute("platform-presence")).toBe(true);
    expect(isDriverTabRoute("settings")).toBe(true);

    expect(isDriverTabRoute("earnings")).toBe(false);
    expect(isDriverTabRoute("sos")).toBe(false);
  });
});

// Normal persisted task/order readback shapes for same-task route edits.
function routeHistoryFixture(mirrorOrderHistory = false) {
  const { task, order } = buildCanonicalMetadataFixture();
  task.status = "on_trip";
  task.waypoints.sort((a, b) => a.sequence - b.sequence);
  task.routeRevision = 1;
  task.routeHistory = [
    {
      revision: 1,
      waypoints: task.waypoints.map(
        ({ sequence, label, address, lat, lng }) => ({
          sequence,
          label,
          address,
          lat,
          lng,
        }),
      ),
    },
  ];
  for (const point of task.waypoints) point.routeRevision = 1;
  if (mirrorOrderHistory) {
    order.routeRevision = 1;
    order.routeHistory = structuredClone(task.routeHistory);
  }
  const pickup = task.waypoints[0];
  if (!pickup) throw new Error("Expected fixture pickup");
  pickup.arrivedAt = "2026-11-14T00:00:00.000Z";
  pickup.departedAt = "2026-11-14T00:01:00.000Z";
  return { task, order };
}

function projectEditedRouteReadback(
  task: DriverTaskRecord,
  order: OwnedOrderRecord,
  mirrorOrderHistory = false,
) {
  const details = order.partnerBookingDetails;
  if (
    details?.subtype !== "travel_agency_transfer" ||
    !details.routeStops ||
    !task.routeHistory ||
    !task.routeRevision
  ) {
    throw new Error("Expected complete fixture travel route history");
  }
  const places = [order.pickup, ...details.routeStops, order.dropoff];
  const revision = task.routeRevision + 1;
  const waypoints = task.waypoints.map((point, index) => {
    const place = places[index];
    if (!place) throw new Error("Expected fixture canonical place");
    return {
      sequence: index,
      label: point.label,
      address: place.address,
      lat: place.lat ?? null,
      lng: place.lng ?? null,
    };
  });
  task.routeHistory.push({ revision, waypoints });
  task.routeRevision = revision;
  task.waypoints = task.waypoints.map((point, index) => {
    const current = waypoints[index];
    if (!current) throw new Error("Expected fixture current waypoint");
    return point.arrivedAt != null || point.departedAt != null
      ? point
      : { ...point, ...current, routeRevision: revision };
  });
  if (mirrorOrderHistory) {
    order.routeRevision = revision;
    order.routeHistory = structuredClone(task.routeHistory);
  }
}

function applyProjectedVisit(
  task: DriverTaskRecord,
  sequence: number,
  action: "arrived" | "depart",
) {
  const point = task.waypoints.find((entry) => entry.sequence === sequence);
  if (!point) throw new Error("Expected fixture projected waypoint");
  point[action === "arrived" ? "arrivedAt" : "departedAt"] =
    "2026-11-14T00:02:00.000Z";
}

describe("same-task route history in the normal Driver navigation and phase reader", () => {
  it.each([false, true])(
    "retains visited pickup at its immutable route revision and advances through remaining stops to updated dropoff (mirrorOrderHistory=%s)",
    (mirrorOrderHistory) => {
      const { task, order } = routeHistoryFixture(mirrorOrderHistory);
      const pickupBefore = JSON.stringify(task.waypoints[0]);
      order.pickup = {
        ...order.pickup,
        address: "SIM revised pickup",
        lat: 25.1,
        lng: 121.6,
      };
      order.dropoff = {
        ...order.dropoff,
        address: "SIM revised dropoff",
        lat: 25.12,
        lng: 121.62,
      };
      projectEditedRouteReadback(task, order, mirrorOrderHistory);

      for (const [sequence, action] of [
        [1, "arrived"],
        [1, "depart"],
        [2, "arrived"],
        [2, "depart"],
        [3, "arrived"],
      ] as const) {
        const before = JSON.stringify({ task, order });
        const model = buildDriverTripNavigationModel({ task, order });
        expect(model.waypointProgress).toMatchObject({
          required: true,
          complete: false,
          unavailable: false,
          next: { sequence, action },
        });
        expect(model.stops.pickup.address).toBe("台北車站");
        expect(model.stops.pickup.coordinate).toEqual({
          latitude: 25.0478,
          longitude: 121.517,
        });
        expect(model.stops.dropoff.address).toBe("SIM revised dropoff");
        expect(model.stops.dropoff.coordinate).toEqual({
          latitude: 25.12,
          longitude: 121.62,
        });
        expect(JSON.stringify({ task, order })).toBe(before);
        applyProjectedVisit(task, sequence, action);
      }

      const completedModel = buildDriverTripNavigationModel({ task, order });
      expect(completedModel.waypointProgress).toEqual({
        required: true,
        complete: true,
        unavailable: false,
        next: null,
      });
      expect(JSON.stringify(task.waypoints[0])).toBe(pickupBefore);
    },
  );

  it("keeps the same navigation model on notes-only edits without mutating inputs", () => {
    const { task, order } = routeHistoryFixture(true);
    const model = buildDriverTripNavigationModel({ task, order });
    order.notes = "SIM notes-only edit";
    const before = JSON.stringify({ task, order });
    expect(buildDriverTripNavigationModel({ task, order })).toEqual(model);
    expect(JSON.stringify({ task, order })).toBe(before);
  });

  it.each([
    "missing-task-revision",
    "missing-history",
    "zero-task-revision",
    "non-array-history",
    "duplicate-history-revision",
    "missing-history-point",
    "invalid-history-coordinate",
    "latest-not-current",
    "missing-point-revision",
    "unknown-point-revision",
    "visited-bound-geometry",
    "visited-bound-label",
    "future-bound-old-revision",
    "future-bound-label",
    "order-revision-mismatch",
    "order-history-mismatch",
    "order-partial-history-metadata",
  ] as const)(
    "keeps the normal phase reader unavailable for malformed or mismatched history: %s",
    (issue) => {
      const { task, order } = routeHistoryFixture(true);
      const history = task.routeHistory;
      const pickup = task.waypoints[0];
      const future = task.waypoints[1];
      const first = history?.[0];
      const firstPlace = first?.waypoints[0];
      if (!history || !first || !firstPlace || !pickup || !future) {
        throw new Error("Expected fixture route snapshot");
      }
      if (issue === "missing-task-revision") delete task.routeRevision;
      if (issue === "missing-history") delete task.routeHistory;
      if (issue === "zero-task-revision") task.routeRevision = 0;
      if (issue === "non-array-history") Reflect.set(task, "routeHistory", {});
      if (issue === "duplicate-history-revision") {
        task.routeRevision = 2;
        history.push(structuredClone(first));
      }
      if (issue === "missing-history-point") first.waypoints.pop();
      if (issue === "invalid-history-coordinate") firstPlace.lat = 91;
      if (issue === "latest-not-current") {
        firstPlace.address = "SIM stale current route";
      }
      if (issue === "missing-point-revision") delete pickup.routeRevision;
      if (issue === "unknown-point-revision") pickup.routeRevision = 2;
      if (issue === "visited-bound-geometry") {
        pickup.lng = (pickup.lng ?? 0) + 0.1;
      }
      if (issue === "visited-bound-label") {
        pickup.label = "SIM not its bound label";
      }
      if (issue === "future-bound-old-revision") {
        projectEditedRouteReadback(task, order, true);
        future.routeRevision = 1;
        task.waypoints[1] = future;
      }
      if (issue === "future-bound-label") {
        future.label = "SIM not the latest label";
      }
      if (issue === "order-revision-mismatch") {
        order.routeRevision = 99;
      }
      if (issue === "order-history-mismatch") {
        order.routeHistory![0]!.waypoints[0]!.address = "SIM stale order rev1";
      }
      if (issue === "order-partial-history-metadata") {
        delete order.routeHistory;
      }
      const before = JSON.stringify({ task, order });
      expect(
        buildDriverTripNavigationModel({ task, order }).waypointProgress,
      ).toEqual({
        required: true,
        complete: false,
        unavailable: true,
        next: null,
      });
      expect(JSON.stringify({ task, order })).toBe(before);
    },
  );

  it("does not turn a legacy current-route mismatch into accepted historical progress", () => {
    const { task, order } = buildCanonicalMetadataFixture();
    task.status = "on_trip";
    order.pickup = { ...order.pickup, address: "SIM different legacy pickup" };
    expect(
      buildDriverTripNavigationModel({ task, order }).waypointProgress,
    ).toEqual({
      required: true,
      complete: false,
      unavailable: true,
      next: null,
    });
    expect(task.routeHistory).toBeUndefined();
    expect(task.routeRevision).toBeUndefined();
  });

  afterEach(() => {
    resetDriverLocale();
  });

  it("localizes stop labels and route authority copy for English while keeping custom names intact", () => {
    const forwardedTask = buildTask({
      sourcePlatform: "grab",
      routeProvided: false,
    });
    expect(
      formatDriverNavigationStopLabel({ target: "pickup", label: "上車點" }),
    ).toBe("上車點");
    expect(
      formatDriverNavigationStopLabel({ target: "dropoff", label: "下車點" }),
    ).toBe("下車點");
    expect(
      formatDriverNavigationStopLabel({
        target: "waypoint-1",
        label: "停靠點 2",
      }),
    ).toBe("停靠點 2");
    expect(getDriverRouteAuthorityCopy(forwardedTask).notice).toContain("平台");

    commitDriverLocale("en", "driver-nav-locale");
    expect(
      formatDriverNavigationStopLabel({ target: "pickup", label: "上車點" }),
    ).toBe("Pickup");
    expect(
      formatDriverNavigationStopLabel({ target: "dropoff", label: "下車點" }),
    ).toBe("Drop-off");
    expect(
      formatDriverNavigationStopLabel({
        target: "waypoint-1",
        label: "停靠點 2",
      }),
    ).toBe("Stop 2");
    expect(
      formatDriverNavigationStopLabel({
        target: "waypoint-1",
        label: "台北101大門",
      }),
    ).toBe("台北101大門");
    expect(getDriverRouteAuthorityCopy(forwardedTask).notice).toMatch(
      /platform/i,
    );
  });
});
