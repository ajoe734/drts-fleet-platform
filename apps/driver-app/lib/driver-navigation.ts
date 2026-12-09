import {
  DRIVER_TASK_TRANSITIONS,
  type AddressPayload,
  type DriverTaskRecord,
  type OwnedOrderRecord,
  type WaypointRecord,
  type WaypointRouteRevision,
} from "@drts/contracts";
import { driverMessage } from "./locale-presentation";

export type DriverNavigationTarget =
  | "pickup"
  | "dropoff"
  | `waypoint-${number}`;
export type DriverNavigationProvider = "apple" | "google" | "system";
export type DriverNavigationPlatform = "ios" | "android" | "web" | string;

export type DriverNavigationCoordinate = {
  latitude: number;
  longitude: number;
};

export type DriverNavigationStop = {
  target: DriverNavigationTarget;
  sequence: number | null;
  label: string;
  address: string;
  coordinate: DriverNavigationCoordinate | null;
  coordinateLabel: string;
};

export type DriverRouteAuthorityKind = "drts_owned" | "forwarded_platform";

export type DriverRouteAuthorityCopy = {
  kind: DriverRouteAuthorityKind;
  locked: boolean;
  /** One plain line for the driver; null when there is nothing to say. */
  notice: string | null;
};

/** Shown on a stop card and in the alert when a stop cannot be navigated. */
export const DRIVER_MISSING_COORDINATE_COPY =
  "這個地點沒有座標，請聯絡派車台。";

/** Shown on forwarded trips: the source platform decides the route. */
export const DRIVER_FORWARDED_ROUTE_COPY =
  "此單路線由平台決定，要改路線請先聯絡派車台。";

export type DriverTripNavigationModel = {
  stops: Record<"pickup" | "dropoff", DriverNavigationStop>;
  orderedStops: DriverNavigationStop[];
  authority: DriverRouteAuthorityCopy;
  hasPickupCoordinate: boolean;
  hasDropoffCoordinate: boolean;
  hasNavigableRoute: boolean;
  waypointProgress: {
    required: boolean;
    complete: boolean;
    unavailable: boolean;
    next: {
      sequence: number;
      action: "arrived" | "depart";
      stop: DriverNavigationStop;
    } | null;
  };
};

export type DriverNavigationUrlCandidate = {
  provider: DriverNavigationProvider;
  label: string;
  url: string;
  requiresCanOpen: boolean;
  fallback: boolean;
};

export type DriverNavigationOpenResult =
  | {
      status: "opened";
      provider: DriverNavigationProvider;
      url: string;
      fallback: boolean;
    }
  | {
      status: "missing_coordinates";
      provider: DriverNavigationProvider;
      message: string;
    }
  | {
      status: "unavailable";
      provider: DriverNavigationProvider;
      message: string;
      attemptedUrls: string[];
    };

export type DriverNavigationLinking = {
  canOpenURL?: (url: string) => Promise<boolean>;
  openURL: (url: string) => Promise<unknown>;
};

export type DriverLocationFixInput = {
  latitude: number;
  longitude: number;
  recordedAt: string;
  accuracyM?: number | null;
} | null;

export type DriverLocationFixState = {
  state: "fresh" | "stale" | "missing" | "stopped";
  label: string;
  detail: string;
};

const DEFAULT_STALE_FIX_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isValidDriverCoordinate(
  coordinate: DriverNavigationCoordinate | null,
): coordinate is DriverNavigationCoordinate {
  if (!coordinate) {
    return false;
  }

  return (
    Number.isFinite(coordinate.latitude) &&
    Number.isFinite(coordinate.longitude) &&
    coordinate.latitude >= -90 &&
    coordinate.latitude <= 90 &&
    coordinate.longitude >= -180 &&
    coordinate.longitude <= 180
  );
}

function readCoordinateFromRecord(
  value: Record<string, unknown>,
): DriverNavigationCoordinate | null {
  const latitude =
    readNumber(value.lat) ??
    readNumber(value.latitude) ??
    (isRecord(value.coordinate)
      ? (readNumber(value.coordinate.lat) ??
        readNumber(value.coordinate.latitude))
      : null) ??
    (isRecord(value.coordinates)
      ? (readNumber(value.coordinates.lat) ??
        readNumber(value.coordinates.latitude))
      : null);

  const longitude =
    readNumber(value.lng) ??
    readNumber(value.lon) ??
    readNumber(value.longitude) ??
    (isRecord(value.coordinate)
      ? (readNumber(value.coordinate.lng) ??
        readNumber(value.coordinate.lon) ??
        readNumber(value.coordinate.longitude))
      : null) ??
    (isRecord(value.coordinates)
      ? (readNumber(value.coordinates.lng) ??
        readNumber(value.coordinates.lon) ??
        readNumber(value.coordinates.longitude))
      : null);

  if (latitude == null || longitude == null) {
    const coordinates = value.coordinates;
    if (Array.isArray(coordinates) && coordinates.length >= 2) {
      const geoJsonLng = readNumber(coordinates[0]);
      const geoJsonLat = readNumber(coordinates[1]);
      const geoJsonCoordinate =
        geoJsonLat == null || geoJsonLng == null
          ? null
          : {
              latitude: geoJsonLat,
              longitude: geoJsonLng,
            };
      return isValidDriverCoordinate(geoJsonCoordinate)
        ? geoJsonCoordinate
        : null;
    }

    return null;
  }

  const coordinate = { latitude, longitude };
  return isValidDriverCoordinate(coordinate) ? coordinate : null;
}

export function readDriverNavigationCoordinate(
  value: unknown,
): DriverNavigationCoordinate | null {
  return isRecord(value) ? readCoordinateFromRecord(value) : null;
}

export function formatDriverCoordinate(
  coordinate: DriverNavigationCoordinate | null,
): string {
  if (!isValidDriverCoordinate(coordinate)) {
    return driverMessage("m1068");
  }

  return `${coordinate.latitude.toFixed(6)}, ${coordinate.longitude.toFixed(6)}`;
}

function formatCoordinatePairForUrl(
  coordinate: DriverNavigationCoordinate,
): string {
  return `${coordinate.latitude},${coordinate.longitude}`;
}

function encodeCoordinatePairForUrl(
  coordinate: DriverNavigationCoordinate,
): string {
  return encodeURIComponent(formatCoordinatePairForUrl(coordinate));
}

export function buildAppleMapsNavigationUrl(
  coordinate: DriverNavigationCoordinate,
): string {
  return `http://maps.apple.com/?daddr=${formatCoordinatePairForUrl(
    coordinate,
  )}&dirflg=d`;
}

export function buildGoogleMapsWebNavigationUrl(
  coordinate: DriverNavigationCoordinate,
): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeCoordinatePairForUrl(
    coordinate,
  )}&travelmode=driving`;
}

export function buildGoogleMapsAppNavigationUrl(
  coordinate: DriverNavigationCoordinate,
): string {
  return `comgooglemaps://?daddr=${formatCoordinatePairForUrl(
    coordinate,
  )}&directionsmode=driving`;
}

export function buildAndroidGoogleNavigationUrl(
  coordinate: DriverNavigationCoordinate,
): string {
  return `google.navigation:q=${formatCoordinatePairForUrl(coordinate)}&mode=d`;
}

export function buildDriverNavigationCandidates({
  coordinate,
  provider,
  platform,
}: {
  coordinate: DriverNavigationCoordinate | null;
  provider: DriverNavigationProvider;
  platform: DriverNavigationPlatform;
}): DriverNavigationUrlCandidate[] {
  if (!isValidDriverCoordinate(coordinate)) {
    return [];
  }

  if (provider === "apple") {
    return [
      {
        provider,
        label: "Apple Maps",
        url: buildAppleMapsNavigationUrl(coordinate),
        requiresCanOpen: false,
        fallback: false,
      },
    ];
  }

  if (provider === "google") {
    return [
      {
        provider,
        label: "Google Maps app",
        url:
          platform === "android"
            ? buildAndroidGoogleNavigationUrl(coordinate)
            : buildGoogleMapsAppNavigationUrl(coordinate),
        requiresCanOpen: true,
        fallback: false,
      },
      {
        provider,
        label: "Google Maps web",
        url: buildGoogleMapsWebNavigationUrl(coordinate),
        requiresCanOpen: false,
        fallback: true,
      },
    ];
  }

  if (platform === "android") {
    return [
      {
        provider,
        label: "Android navigation",
        url: buildAndroidGoogleNavigationUrl(coordinate),
        requiresCanOpen: true,
        fallback: false,
      },
      {
        provider,
        label: "Google Maps web",
        url: buildGoogleMapsWebNavigationUrl(coordinate),
        requiresCanOpen: false,
        fallback: true,
      },
    ];
  }

  return [
    {
      provider,
      label: "Apple Maps",
      url: buildAppleMapsNavigationUrl(coordinate),
      requiresCanOpen: false,
      fallback: false,
    },
  ];
}

export async function openDriverNavigation({
  stop,
  provider,
  platform,
  linking,
}: {
  stop: Pick<DriverNavigationStop, "coordinate" | "label">;
  provider: DriverNavigationProvider;
  platform: DriverNavigationPlatform;
  linking: DriverNavigationLinking;
}): Promise<DriverNavigationOpenResult> {
  const candidates = buildDriverNavigationCandidates({
    coordinate: stop.coordinate,
    provider,
    platform,
  });

  if (candidates.length === 0) {
    return {
      status: "missing_coordinates",
      provider,
      message: driverMessage("m1751"),
    };
  }

  const attemptedUrls: string[] = [];
  for (const candidate of candidates) {
    attemptedUrls.push(candidate.url);

    if (candidate.requiresCanOpen && linking.canOpenURL) {
      const canOpen = await linking
        .canOpenURL(candidate.url)
        .catch(() => false);
      if (!canOpen) {
        continue;
      }
    }

    try {
      await linking.openURL(candidate.url);
      return {
        status: "opened",
        provider,
        url: candidate.url,
        fallback: candidate.fallback,
      };
    } catch {
      continue;
    }
  }

  return {
    status: "unavailable",
    provider,
    message: driverMessage("m1753"),
    attemptedUrls,
  };
}

export function formatDriverNavigationStopLabel(
  stop: Pick<DriverNavigationStop, "target" | "label">,
): string {
  if (stop.target === "pickup" || stop.label === "上車點") {
    return driverMessage("m0082");
  }
  if (stop.target === "dropoff" || stop.label === "下車點") {
    return driverMessage("m0101");
  }
  const match = /^waypoint-(\d+)$/.exec(stop.target);
  if (match && stop.label === `停靠點 ${Number(match[1]) + 1}`) {
    return driverMessage("m1135", [Number(match[1]) + 1]);
  }
  return stop.label;
}

function buildStop(
  target: "pickup" | "dropoff",
  address: AddressPayload | null | undefined,
): DriverNavigationStop {
  const coordinate = readDriverNavigationCoordinate(address);

  return {
    target,
    sequence: null,
    label: target === "pickup" ? driverMessage("m0082") : driverMessage("m0101"),
    address:
      address?.address?.trim() ||
      (target === "pickup" ? driverMessage("m0968") : driverMessage("m0969")),
    coordinate,
    coordinateLabel: formatDriverCoordinate(coordinate),
  };
}

function buildWaypointStop(
  waypoint: WaypointRecord,
  index: number,
): DriverNavigationStop {
  const coordinate = readDriverNavigationCoordinate(waypoint);

  return {
    target: `waypoint-${index}`,
    sequence: waypoint.sequence,
    label: waypoint.label?.trim() || driverMessage("m1135", [index + 1]),
    address: waypoint.address?.trim() || driverMessage("m0970"),
    coordinate,
    coordinateLabel: formatDriverCoordinate(coordinate),
  };
}

function readOptionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function getDriverRouteAuthorityCopy(
  task: DriverTaskRecord | null,
): DriverRouteAuthorityCopy {
  if (!task?.sourcePlatform) {
    return { kind: "drts_owned", locked: false, notice: null };
  }

  return {
    kind: "forwarded_platform",
    locked:
      readOptionalBoolean((task as { routeLocked?: unknown }).routeLocked) ??
      true,
    notice: driverMessage("m1752"),
  };
}

function matchesOwnedTravelRoute(
  task: DriverTaskRecord | null,
  waypoints: WaypointRecord[],
  places: Array<AddressPayload | undefined>,
  canonicalOrder: OwnedOrderRecord | null,
): boolean {
  const samePlace = (
    point: Pick<WaypointRecord, "address" | "lat" | "lng">,
    place:
      | AddressPayload
      | Pick<WaypointRecord, "address" | "lat" | "lng">
      | undefined,
  ) =>
    place != null &&
    point.address === place.address &&
    point.lat === place.lat &&
    point.lng === place.lng;

  const hasHistory =
    task?.routeRevision !== undefined ||
    task?.routeHistory !== undefined ||
    waypoints.some((point) => point?.routeRevision !== undefined) ||
    canonicalOrder?.routeRevision !== undefined ||
    canonicalOrder?.routeHistory !== undefined;
  if (!hasHistory) {
    // Legacy tasks retain their original exact-current-route reconciliation.
    return (
      waypoints.length === places.length &&
      waypoints.every(
        (point, index) =>
          point.sequence === index && samePlace(point, places[index]),
      )
    );
  }
  const revision = task?.routeRevision;
  const history = task?.routeHistory;
  if (
    !task?.routeProvided ||
    !Number.isSafeInteger(revision) ||
    revision == null ||
    revision < 1 ||
    !Array.isArray(history) ||
    history.length !== revision ||
    waypoints.length !== places.length
  ) {
    return false;
  }

  const completeSnapshot = (snapshot: WaypointRouteRevision, index: number) =>
    snapshot?.revision === index + 1 &&
    Array.isArray(snapshot.waypoints) &&
    snapshot.waypoints.length === places.length &&
    snapshot.waypoints.every(
      (point, sequence) =>
        point != null &&
        point.sequence === sequence &&
        typeof point.label === "string" &&
        typeof point.address === "string" &&
        typeof point.lat === "number" &&
        Number.isFinite(point.lat) &&
        Math.abs(point.lat) <= 90 &&
        typeof point.lng === "number" &&
        Number.isFinite(point.lng) &&
        Math.abs(point.lng) <= 180,
    );
  if (!history.every(completeSnapshot)) return false;

  if (
    (canonicalOrder?.routeRevision !== undefined) !==
    (canonicalOrder?.routeHistory !== undefined)
  ) {
    return false;
  }
  if (
    canonicalOrder?.routeRevision !== undefined &&
    canonicalOrder.routeRevision !== revision
  ) {
    return false;
  }
  if (canonicalOrder?.routeHistory !== undefined) {
    if (
      !Array.isArray(canonicalOrder.routeHistory) ||
      canonicalOrder.routeHistory.length !== history.length ||
      canonicalOrder.routeHistory.some(
        (entry, index) =>
          !entry ||
          entry.revision !== history[index]!.revision ||
          !Array.isArray(entry.waypoints) ||
          entry.waypoints.length !== history[index]!.waypoints.length ||
          entry.waypoints.some(
            (point, seq) =>
              !point ||
              point.sequence !== history[index]!.waypoints[seq]!.sequence ||
              point.label !== history[index]!.waypoints[seq]!.label ||
              !samePlace(point, history[index]!.waypoints[seq]),
          ),
      )
    ) {
      return false;
    }
  }

  const latest = history[history.length - 1];
  if (
    !latest ||
    !latest.waypoints.every((point, index) => samePlace(point, places[index]))
  ) {
    return false;
  }

  return waypoints.every((point, index) => {
    const boundRevision = point?.routeRevision;
    if (
      !point ||
      point.sequence !== index ||
      !Number.isSafeInteger(boundRevision) ||
      boundRevision == null ||
      boundRevision < 1 ||
      boundRevision > revision
    ) {
      return false;
    }
    const visited = point.arrivedAt != null || point.departedAt != null;
    if (!visited && boundRevision !== revision) return false;
    const snapshot = visited ? history[boundRevision - 1] : latest;
    const place = snapshot?.waypoints[index];
    return (
      place != null && point.label === place.label && samePlace(point, place)
    );
  });
}

export function buildDriverTripNavigationModel({
  task,
  order,
}: {
  task: DriverTaskRecord | null;
  order: OwnedOrderRecord | null;
}): DriverTripNavigationModel {
  const waypoints = task?.waypoints ?? [];
  const canonicalOrder =
    task &&
    task.sourcePlatform == null &&
    order?.orderDomain === "owned" &&
    order.orderId === task.orderId
      ? order
      : null;
  const routeStops =
    canonicalOrder?.businessDispatchSubtype === "travel_agency_transfer" &&
    canonicalOrder.partnerBookingDetails?.subtype === "travel_agency_transfer"
      ? canonicalOrder.partnerBookingDetails.routeStops
      : undefined;
  const sortedWaypoints = task?.sourcePlatform
    ? waypoints
    : [...waypoints].sort((left, right) => left.sequence - right.sequence);
  // A task waypoint list already contains the complete route. Do not append
  // order endpoints or deduplicate repeated visits to the same place.
  const orderedStops = waypoints.length
    ? sortedWaypoints.map((waypoint, index) =>
        buildWaypointStop(waypoint, index),
      )
    : [
        buildStop("pickup", order?.pickup),
        buildStop("dropoff", order?.dropoff),
      ];
  const pickup = orderedStops[0] ?? buildStop("pickup", order?.pickup);
  const dropoff =
    orderedStops[orderedStops.length - 1] ??
    buildStop("dropoff", order?.dropoff);

  const waypointProgress: DriverTripNavigationModel["waypointProgress"] = {
    required: Boolean(routeStops?.length),
    complete: !routeStops?.length,
    unavailable: false,
    next: null,
  };
  if (waypointProgress.required) {
    const places = [
      canonicalOrder?.pickup,
      ...(routeStops ?? []),
      canonicalOrder?.dropoff,
    ];
    const routeMatches = matchesOwnedTravelRoute(
      task,
      sortedWaypoints,
      places,
      canonicalOrder,
    );
    waypointProgress.unavailable = !routeMatches;
    if (routeMatches && task?.status === "on_trip") {
      const pickupWaypoint = sortedWaypoints[0];
      if (!pickupWaypoint?.arrivedAt || !pickupWaypoint.departedAt) {
        waypointProgress.unavailable = true;
      } else {
        for (let index = 1; index < sortedWaypoints.length; index += 1) {
          const waypoint = sortedWaypoints[index]!;
          const last = index === sortedWaypoints.length - 1;
          if (
            (!waypoint.arrivedAt && waypoint.departedAt) ||
            (last && waypoint.departedAt)
          ) {
            waypointProgress.unavailable = true;
            break;
          }
          const action = !waypoint.arrivedAt
            ? "arrived"
            : !last && !waypoint.departedAt
              ? "depart"
              : null;
          if (action) {
            if (
              sortedWaypoints
                .slice(index + 1)
                .some((later) => later.arrivedAt || later.departedAt)
            ) {
              waypointProgress.unavailable = true;
            } else {
              waypointProgress.next = {
                sequence: waypoint.sequence,
                action,
                stop: orderedStops[index]!,
              };
            }
            break;
          }
          if (last) waypointProgress.complete = true;
        }
      }
    } else if (
      routeMatches &&
      (task?.status === "proof_pending" || task?.status === "completed")
    ) {
      waypointProgress.complete = sortedWaypoints.every(
        (waypoint, index) =>
          Boolean(waypoint.arrivedAt) &&
          (index === sortedWaypoints.length - 1
            ? waypoint.departedAt == null
            : Boolean(waypoint.departedAt)),
      );
      waypointProgress.unavailable = !waypointProgress.complete;
    }
  }

  return {
    stops: {
      pickup,
      dropoff,
    },
    orderedStops,
    authority: getDriverRouteAuthorityCopy(task),
    hasPickupCoordinate: pickup.coordinate !== null,
    hasDropoffCoordinate: dropoff.coordinate !== null,
    hasNavigableRoute: orderedStops.every((stop) => stop.coordinate !== null),
    waypointProgress,
  };
}

export function getDriverLocationFixState({
  task,
  location,
  now = Date.now(),
  staleAfterMs = DEFAULT_STALE_FIX_MS,
}: {
  task: DriverTaskRecord | null;
  location: DriverLocationFixInput;
  now?: number;
  staleAfterMs?: number;
}): DriverLocationFixState {
  if (task && DRIVER_TASK_TRANSITIONS[task.status].length === 0) {
    return {
      state: "stopped",
      label: driverMessage("m0408"),
      detail: driverMessage("m1754"),
    };
  }

  if (!location || !isValidDriverCoordinate(location)) {
    return {
      state: "missing",
      label: driverMessage("m1687"),
      detail: driverMessage("m1755"),
    };
  }

  const recordedAtMs = Date.parse(location.recordedAt);
  const ageMs = Number.isNaN(recordedAtMs)
    ? Number.POSITIVE_INFINITY
    : now - recordedAtMs;
  const stale = ageMs > staleAfterMs;
  const ageSeconds = Number.isFinite(ageMs)
    ? Math.max(0, Math.round(ageMs / 1000))
    : null;
  const accuracy =
    typeof location.accuracyM === "number"
      ? driverMessage("m1756", [Math.round(location.accuracyM)])
      : "";

  return {
    state: stale ? "stale" : "fresh",
    label: stale ? driverMessage("m1685") : driverMessage("m1686"),
    detail:
      ageSeconds == null
        ? driverMessage("m1757", [accuracy])
        : driverMessage("m1266", [ageSeconds, accuracy]),
  };
}

export type DriverTabKey =
  | "workbench"
  | "jobs"
  | "trip"
  | "platform"
  | "settings";

export type DriverTabDefinition = {
  readonly key: DriverTabKey;
  readonly routeName: string;
  readonly href: string;
  readonly title: string;
  readonly icon: string;
  readonly activeIcon: string;
  readonly accessibilityLabel: string;
  readonly testID: string;
};

export const DRIVER_TABS: readonly DriverTabDefinition[] = [
  {
    key: "workbench",
    routeName: "index",
    href: "/",
    title: "工作台",
    icon: "speedometer-outline",
    activeIcon: "speedometer",
    accessibilityLabel: "工作台分頁",
    testID: "driver-tab-workbench",
  },
  {
    key: "jobs",
    routeName: "jobs",
    href: "/jobs",
    title: "任務",
    icon: "list-outline",
    activeIcon: "list",
    accessibilityLabel: "任務分頁",
    testID: "driver-tab-jobs",
  },
  {
    key: "trip",
    routeName: "trip",
    href: "/trip",
    title: "行程",
    icon: "navigate-outline",
    activeIcon: "navigate",
    accessibilityLabel: "行程分頁",
    testID: "driver-tab-trip",
  },
  {
    key: "platform",
    routeName: "platform-presence",
    href: "/platform-presence",
    title: "平台",
    icon: "layers-outline",
    activeIcon: "layers",
    accessibilityLabel: "平台分頁",
    testID: "driver-tab-platform",
  },
  {
    key: "settings",
    routeName: "settings",
    href: "/settings",
    title: "設定",
    icon: "settings-outline",
    activeIcon: "settings",
    accessibilityLabel: "設定分頁",
    testID: "driver-tab-settings",
  },
] as const;

export const DRIVER_ROUTE_TAB_MAP: Record<string, DriverTabKey> = {
  "": "workbench",
  index: "workbench",
  jobs: "jobs",
  trip: "trip",
  "platform-presence": "platform",
  settings: "settings",
  // Sub-screens
  onboarding: "workbench",
  earnings: "settings",
  shift: "workbench",
  sos: "trip",
};

export function resolveActiveDriverTab(
  routeName: string | undefined | null,
  tabOverride?: DriverTabKey | null,
): DriverTabKey {
  if (tabOverride) {
    return tabOverride;
  }

  if (!routeName) {
    return "workbench";
  }

  const cleanName = routeName.replace(/^\//, "");
  return DRIVER_ROUTE_TAB_MAP[cleanName] ?? "workbench";
}

export function isDriverTabRoute(routeName: string): boolean {
  const cleanName = routeName.replace(/^\//, "");
  return DRIVER_TABS.some((tab) => tab.routeName === cleanName);
}
