import http from "node:http";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.MAP_BOOKING_AUTHORITY_PORT ?? "3001");

function json(res, status, body) {
  res.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(body));
}

const ctbcEntry = {
  partnerId: "partner-acme",
  partnerCode: "ACME",
  partnerType: "bank",
  programId: "program-acme-airport",
  programCode: "ACME-WE",
  tenantId: "tenant-acme",
  bankCode: "ACME",
  entrySlug: "acme",
  displayName: "艾克米銀行世界卡機場接送",
  businessDispatchSubtype: "credit_card_airport_transfer",
  authMode: "partner_session",
  eligibilityMode: "bank_card_inline",
  entryHost: "acme.partner.invalid",
  entryPath: "/acme",
  themeAccent: "#1B4FA0",
  brandingMetadata: {
    displayName: "艾克米銀行世界卡機場接送",
    themeAccent: "#1B4FA0",
    supportEmail: "airport-service@acme.invalid",
    supportPhone: "0800-000-001",
  },
  eligibilityContract: null,
  status: "active",
  activeFlag: true,
  revokedAt: null,
  revokedBy: null,
  revokeReason: null,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-03T00:00:00.000Z",
  auditMetadata: {
    source: "mock_map_booking_authority",
    requestId: "req-mock-partner-entry",
    createdBy: "codex2",
    updatedBy: "codex2",
  },
};

function createAirportCardEntry({
  slug,
  bankCode,
  displayName,
  programCode,
  themeAccent,
}) {
  return {
    ...ctbcEntry,
    partnerId: `partner-${slug}`,
    partnerCode: bankCode,
    programId: `program-${slug}-airport`,
    programCode,
    tenantId: `tenant-${slug}`,
    bankCode,
    entrySlug: slug,
    displayName,
    entryHost: `${slug}.partner.invalid`,
    entryPath: `/${slug}/program/site`,
    themeAccent,
    brandingMetadata: {
      ...ctbcEntry.brandingMetadata,
      displayName,
      themeAccent,
      supportEmail: `airport-service@${slug}.invalid`,
    },
    auditMetadata: {
      ...ctbcEntry.auditMetadata,
      requestId: `req-mock-partner-entry-${slug}`,
    },
  };
}

const cathayEntry = createAirportCardEntry({
  slug: "contoso",
  bankCode: "CONTOSO",
  displayName: "康拓索銀行 CUBE World 機場接送",
  programCode: "CUBE-WORLD",
  themeAccent: "#0A3621",
});

const taishinEntry = createAirportCardEntry({
  slug: "fabrikam",
  bankCode: "FABRIKAM",
  displayName: "法碧康銀行 Infinite 機場接送",
  programCode: "FABRIKAM-INFINITE",
  themeAccent: "#7C2241",
});

const dbsEntry = createAirportCardEntry({
  slug: "northwind",
  bankCode: "DBS",
  displayName: "北風銀行 Insignia 機場接送",
  programCode: "DBS-INSIGNIA",
  themeAccent: "#9B1B22",
});

const fubonEntry = {
  partnerId: "partner-tailspin",
  partnerCode: "TAILSPIN",
  partnerType: "insurance",
  programId: "program-tailspin-claim",
  programCode: "TAILSPIN-CLAIM",
  tenantId: "tenant-tailspin",
  bankCode: null,
  entrySlug: "tailspin",
  displayName: "泰思賓產險理賠代步",
  businessDispatchSubtype: "insurance_claim_replacement_transport",
  authMode: "partner_session",
  eligibilityMode: "none",
  entryHost: "claim.tailspin.example",
  entryPath: "/tailspin",
  themeAccent: "#0F766E",
  brandingMetadata: {
    displayName: "泰思賓產險理賠代步",
    themeAccent: "#0F766E",
    supportEmail: "claim-service@tailspin.invalid",
    supportPhone: "0800-009-888",
  },
  eligibilityContract: null,
  status: "active",
  activeFlag: true,
  revokedAt: null,
  revokedBy: null,
  revokeReason: null,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-03T00:00:00.000Z",
  auditMetadata: {
    source: "mock_map_booking_authority",
    requestId: "req-mock-partner-entry-tailspin",
    createdBy: "codex2",
    updatedBy: "codex2",
  },
};

const lionEntry = {
  partnerId: "partner-adventureworks",
  partnerCode: "ADVENTUREWORKS",
  partnerType: "travel",
  programId: "program-adventureworks-group",
  programCode: "ADVENTUREWORKS-GROUP",
  tenantId: "tenant-adventureworks",
  bankCode: null,
  entrySlug: "adventureworks",
  displayName: "探索旅遊團體接送",
  businessDispatchSubtype: "travel_group_transfer",
  authMode: "partner_session",
  eligibilityMode: "none",
  entryHost: "booking.adventureworks.example",
  entryPath: "/adventureworks",
  themeAccent: "#C2410C",
  brandingMetadata: {
    displayName: "探索旅遊團體接送",
    themeAccent: "#C2410C",
    supportEmail: "group-transfer@lion.invalid",
    supportPhone: "0800-070-777",
  },
  eligibilityContract: null,
  status: "active",
  activeFlag: true,
  revokedAt: null,
  revokedBy: null,
  revokeReason: null,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-03T00:00:00.000Z",
  auditMetadata: {
    source: "mock_map_booking_authority",
    requestId: "req-mock-partner-entry-lion",
    createdBy: "codex2",
    updatedBy: "codex2",
  },
};

const entries = {
  acme: ctbcEntry,
  contoso: cathayEntry,
  fabrikam: taishinEntry,
  northwind: dbsEntry,
  tailspin: fubonEntry,
  adventureworks: lionEntry,
};

let lastTenantBookingCommand = null;

// Normal airport ServerAction re-reads both original endpoints after POST.
// Echo only the command this explicit HTTP SIM accepted; no production token,
// service decision or durable database result is manufactured by this fixture.
function normalBookingReadFacts() {
  return {
    bookingId: "booking-embed-001",
    businessDispatchSubtype:
      lastTenantBookingCommand?.businessDispatchSubtype ?? null,
    direction: lastTenantBookingCommand?.direction ?? null,
    flightNo: lastTenantBookingCommand?.flightNo ?? null,
    terminal: lastTenantBookingCommand?.terminal ?? null,
    reservationWindowEnd:
      lastTenantBookingCommand?.reservationWindowEnd ?? null,
    mapFallbackReview: lastTenantBookingCommand?.mapFallbackReview ?? null,
  };
}

let mockAddresses = [
  {
    addressId: "addr-001",
    tenantId: "tenant-acme",
    ownerPassengerId: null,
    addressName: "Home",
    addressText: "Taipei 101",
    lat: 25.033,
    lng: 121.565,
    geocodeSource: "provider",
    tags: [],
    activeFlag: true,
  },
];

// Explicit HTTP authority SIM for the hosted UI route suite, not a PG or
// ServiceAreaService assertion. Keep the canonical Geo wire and airport-end
// semantics; the full normal hosted lane separately exercises the real API.
const geoFixtureClock = "2026-11-12T00:00:00.000Z";
const geoFixtureCandidates = [
  {
    candidateId: "mock-taipei-101",
    provider: "mock",
    providerCandidateId: "place-101",
    placeId: "place-101",
    displayName: "Taipei 101",
    address: "No. 7, Section 5, Xinyi Road, Xinyi District, Taipei",
    location: { lat: 25.033964, lng: 121.564468 },
    confidence: "exact",
    accuracyM: 8,
  },
  {
    candidateId: "mock-taipei-main",
    provider: "mock",
    providerCandidateId: "place-main",
    placeId: "place-main",
    displayName: "Taipei Main Station",
    address: "No. 3, Beiping West Road, Zhongzheng District, Taipei",
    location: { lat: 25.047762, lng: 121.517017 },
    confidence: "interpolated",
    accuracyM: 25,
  },
  {
    candidateId: "mock-banqiao",
    provider: "mock",
    providerCandidateId: "place-banqiao",
    placeId: "place-banqiao",
    displayName: "Banqiao District Office",
    address: "No. 161, Section 1, Zhongshan Road, Banqiao District, New Taipei",
    location: { lat: 25.011, lng: 121.4636 },
    confidence: "approximate",
    accuracyM: 120,
  },
  {
    candidateId: "mock-taoyuan-airport-t1",
    provider: "mock",
    providerCandidateId: "mock:place:taoyuan-airport-t1",
    placeId: "mock-place-taoyuan-airport-t1",
    displayName: "Taoyuan Airport Terminal 1",
    address: "桃園市大園區航站南路9號",
    location: { lat: 25.0797, lng: 121.2342 },
    confidence: "exact",
    accuracyM: 30,
  },
];

function geoFixturePoint(value) {
  return (
    value &&
    Number.isFinite(value.lat) &&
    Number.isFinite(value.lng) &&
    value.lat >= -90 &&
    value.lat <= 90 &&
    value.lng >= -180 &&
    value.lng <= 180
  );
}

function geoFixtureDistance(left, right) {
  const radians = (value) => (value * Math.PI) / 180;
  const dLat = radians(right.lat - left.lat);
  const dLng = radians(right.lng - left.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(left.lat)) *
      Math.cos(radians(right.lat)) *
      Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function geoFixtureAirport(point) {
  return geoFixtureDistance(point, { lat: 25.0797, lng: 121.2342 }) <= 6500;
}

function geoFixtureStop(kind, location) {
  let decision = "not_serviceable";
  let serviceAreaCodes = [];
  if (geoFixtureAirport(location)) {
    decision = "serviceable";
    serviceAreaCodes = ["SIM-TPE-AIRPORT"];
  } else if (
    location.lat >= 24.99 &&
    location.lat <= 25.12 &&
    location.lng >= 121.45 &&
    location.lng <= 121.62
  ) {
    const edge =
      location.lat - 24.99 < 0.013 ||
      25.12 - location.lat < 0.013 ||
      location.lng - 121.45 < 0.017 ||
      121.62 - location.lng < 0.017;
    decision = edge ? "manual_review" : "serviceable";
    serviceAreaCodes = ["SIM-TAIPEI-CITY"];
  }
  return {
    kind,
    location,
    decision,
    serviceAreaCodes,
    policyCodes: [],
    geometryVersionRefs: ["SIM-route-v1"],
    reasonCodes: [`SIM_${kind}_${decision}`],
    reasonMessages: [],
  };
}

function geoFixtureAddress(candidate, payload) {
  return {
    address: candidate?.address ?? payload.addressText,
    lat: candidate?.location.lat ?? payload.selectedPoint.lat,
    lng: candidate?.location.lng ?? payload.selectedPoint.lng,
    coordinateSource: candidate ? "provider_candidate" : "manual_pin",
    geocodeConfidence: candidate?.confidence ?? "manual",
    geocodeProvider: "mock",
    coordinateAccuracyM: candidate?.accuracyM ?? null,
    providerCandidateId: candidate?.providerCandidateId ?? null,
    placeId: candidate?.placeId ?? null,
    selectedByActorId: payload.selectedByActorId ?? null,
    selectedAt: geoFixtureClock,
    manualOverrideReason: payload.manualOverrideReason ?? null,
    surface: payload.surface,
    resolvedAt: geoFixtureClock,
  };
}

function geoFixtureJson(res, data, status = 200) {
  json(res, status, {
    data,
    meta: {
      requestId: "req-SIM-canonical-geo",
      timestamp: geoFixtureClock,
    },
  });
}

function geoFixtureBody(req, res, read) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk.toString();
  });
  req.on("end", () => {
    let payload;
    try {
      payload = JSON.parse(body || "{}");
    } catch {
      json(res, 400, {
        error: { code: "VALIDATION_ERROR", message: "Invalid JSON." },
      });
      return;
    }
    read(payload);
  });
}

export async function handleMockMapBookingAuthorityRequest(req, res) {
  if (!req.url) {
    json(res, 400, { error: { code: "BAD_REQUEST", message: "Missing URL." } });
    return;
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  // Both Next instances share this one existing HTTP SIM. The outage base
  // prefix only selects failed external Geo transport; booking/auth stubs stay
  // exactly the normal fixture. No product header or auth rule is added.
  const geoOutage = url.pathname.startsWith("/outage/api/");
  if (geoOutage) url.pathname = url.pathname.slice("/outage".length);
  if (geoOutage && url.pathname.startsWith("/api/geo/")) {
    if (req.method === "GET" && url.pathname === "/api/geo/health") {
      geoFixtureJson(res, {
        provider: "mock",
        mode: "disabled",
        status: "unhealthy",
        environment: "test",
        generatedAt: geoFixtureClock,
        failClosed: true,
        mockAllowed: true,
        requiredSecretNames: [],
        missingSecretNames: [],
      });
    } else {
      json(res, 503, {
        error: {
          code: "GEO_PROVIDER_UNAVAILABLE",
          message: "Explicit SIM Geo provider outage.",
          retryable: true,
        },
      });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/geo/search") {
    const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const requestedLimit = Number(url.searchParams.get("limit") ?? 8);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(20, Math.max(1, requestedLimit))
      : 8;
    const candidates = query
      ? geoFixtureCandidates
          .filter((candidate) =>
            `${candidate.displayName} ${candidate.address}`
              .toLowerCase()
              .includes(query),
          )
          .slice(0, limit)
      : [];
    geoFixtureJson(res, {
      candidates,
      provider: "mock",
      generatedAt: geoFixtureClock,
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/geo/resolve") {
    geoFixtureBody(req, res, (payload) => {
      const candidate = geoFixtureCandidates.find(
        (item) =>
          item.candidateId === payload.candidateId ||
          item.providerCandidateId === payload.providerCandidateId ||
          item.placeId === payload.placeId,
      );
      if (!candidate && !geoFixturePoint(payload.selectedPoint)) {
        json(res, 404, {
          error: {
            code: "GEO_CANDIDATE_NOT_FOUND",
            message: "No SIM candidate matched.",
          },
        });
        return;
      }
      geoFixtureJson(
        res,
        {
          address: geoFixtureAddress(candidate, payload),
          candidate: candidate ?? null,
          provider: "mock",
          resolvedAt: geoFixtureClock,
        },
        201,
      );
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/geo/reverse") {
    geoFixtureBody(req, res, (payload) => {
      if (!geoFixturePoint(payload.location)) {
        json(res, 400, {
          error: { code: "VALIDATION_ERROR", message: "Coordinates required." },
        });
        return;
      }
      geoFixtureJson(
        res,
        {
          address: {
            address: `SIM pinned location (${payload.location.lat}, ${payload.location.lng})`,
            lat: payload.location.lat,
            lng: payload.location.lng,
            coordinateSource: "reverse_geocode",
            geocodeConfidence: "approximate",
            geocodeProvider: "mock",
            surface: payload.surface,
            resolvedAt: geoFixtureClock,
          },
          provider: "mock",
          resolvedAt: geoFixtureClock,
        },
        201,
      );
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/geo/route") {
    geoFixtureBody(req, res, (payload) => {
      const direction = payload.airportTransfer?.direction;
      if (
        !geoFixturePoint(payload.origin) ||
        !geoFixturePoint(payload.destination) ||
        (payload.airportTransfer !== undefined &&
          direction !== "pickup" &&
          direction !== "dropoff")
      ) {
        json(res, 400, {
          error: {
            code: "VALIDATION_ERROR",
            message:
              "Both coordinates and a valid requested airport direction required.",
          },
        });
        return;
      }
      const stops = [
        geoFixtureStop("pickup", payload.origin),
        geoFixtureStop("dropoff", payload.destination),
      ];
      const airportPoint =
        direction === "pickup" ? payload.origin : payload.destination;
      const airportMatched = geoFixtureAirport(airportPoint);
      const decision =
        !airportMatched ||
        stops.some((stop) => stop.decision === "not_serviceable")
          ? "not_serviceable"
          : stops.some((stop) => stop.decision === "manual_review")
            ? "manual_review"
            : "serviceable";
      const serviceAreaEvaluation = {
        decision,
        serviceProductType: "credit_card_airport_transfer",
        evaluatedAt: geoFixtureClock,
        stops,
        serviceAreaCodes: [
          ...new Set(stops.flatMap((stop) => stop.serviceAreaCodes)),
        ],
        geometryVersionRefs: ["SIM-route-v1"],
        reasonCodes: airportMatched
          ? stops.flatMap((stop) => stop.reasonCodes)
          : [
              direction === "pickup"
                ? "AIRPORT_PICKUP_REQUIRED"
                : "AIRPORT_DROPOFF_REQUIRED",
            ],
        reasonMessages: [],
      };
      const distanceMeters = Math.round(
        geoFixtureDistance(payload.origin, payload.destination) * 1.2,
      );
      geoFixtureJson(
        res,
        {
          provider: "mock",
          distanceMeters,
          durationSeconds: Math.round(distanceMeters / 9),
          encodedPolyline: null,
          generatedAt: geoFixtureClock,
          ...(payload.airportTransfer !== undefined
            ? { serviceAreaEvaluation }
            : {}),
        },
        201,
      );
    });
    return;
  }

  if (
    req.method === "GET" &&
    url.pathname.startsWith("/api/partner/entries/")
  ) {
    const entrySlug = url.pathname.split("/").at(-1);
    const entry = entrySlug ? entries[entrySlug] : null;

    if (!entry) {
      json(res, 404, {
        error: {
          code: "NOT_FOUND",
          message: `GET ${url.pathname} is not mocked.`,
          retryable: false,
        },
      });
      return;
    }

    json(res, 200, {
      data: entry,
      meta: {
        requestId: `req-mock-partner-entry-${entry.entrySlug}`,
        timestamp: "2026-07-03T00:00:00.000Z",
      },
    });
    return;
  }

  if (
    req.method === "POST" &&
    url.pathname === "/api/partner/ingress/handoff"
  ) {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const payload = JSON.parse(body || "{}");
      const slug = payload.partnerEntrySlug || "acme";
      const entry = entries[slug] || entries.acme;
      json(res, 200, {
        data: {
          accessToken: "handoff-token",
          tokenType: "Bearer",
          expiresIn: "15m",
          partnerEntrySlug: slug,
          drtsPassengerId: "passenger-embed-001",
          identity: {
            actorType: "referral_passenger",
            actorId: "passenger-embed-001",
            realm: "partner",
            authMode: "jwt_bearer",
            roleFamilies: ["partner"],
            roles: ["partner_booking"],
            scopes: [
              "partner:handoff",
              "partner:eligibility:read",
              "partner:eligibility:write",
              "partner:book",
            ],
            tenantId: entry.tenantId,
            partnerId: entry.partnerId,
            partnerProgramId: entry.programId,
            partnerEntrySlug: slug,
            drtsPassengerId: "passenger-embed-001",
          },
        },
        meta: {
          requestId: "req-mock-handoff",
          timestamp: "2026-07-26T00:00:00.000Z",
        },
      });
    });
    return;
  }

  if (
    req.method === "POST" &&
    url.pathname === "/api/partner/eligibility/verify"
  ) {
    json(res, 200, {
      data: {
        eligibilityVerificationId: "elig-embed-001",
        verificationStatus: "eligible",
      },
      meta: {
        requestId: "req-mock-eligibility",
        timestamp: "2026-07-26T00:00:01.000Z",
      },
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/partner/bookings") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      lastTenantBookingCommand = JSON.parse(body || "{}");
      if (lastTenantBookingCommand.benefitReference === "force-error") {
        json(res, 409, {
          error: {
            code: "PARTNER_BOOKING_CONFLICT",
            message: "sensitive upstream booking detail",
            details: { accessToken: "must-not-leak" },
            retryable: true,
          },
        });
        return;
      }
      json(res, 200, {
        data: {
          bookingId: "booking-embed-001",
          orderId: "order-embed-001",
          serviceBucket: "business_dispatch",
          businessDispatchSubtype: "airport_transfer",
          dispatchSemantics: "reservation",
          status: "created",
          eligibilityVerificationId:
            lastTenantBookingCommand.eligibilityVerificationId ?? null,
          booking: {
            bookingId: "booking-embed-001",
            orderId: "order-embed-001",
            eligibilityVerificationId:
              lastTenantBookingCommand.eligibilityVerificationId ?? null,
            orderStatus: "created",
            reservationWindowStart:
              lastTenantBookingCommand.reservationWindowStart ??
              "2026-07-27T21:30:00.000Z",
          },
          order: {
            orderId: "order-embed-001",
            orderNo: "ORD-EMBED-001",
            status: "created",
            pickup: lastTenantBookingCommand.pickup ?? {
              address: "台北市信義區松仁路 100 號",
              surface: "partner_booking",
            },
            dropoff: lastTenantBookingCommand.dropoff ?? {
              address: "桃園 T2 · 第二航廈 出發接送區",
              surface: "partner_booking",
            },
            etaSnapshot: {
              etaMinutes: 12,
              calculatedAt: "2026-07-26T00:00:04.000Z",
            },
          },
        },
        meta: {
          requestId: "req-mock-create-booking",
          timestamp: "2026-07-26T00:00:02.000Z",
        },
      });
    });
    return;
  }

  if (
    req.method === "GET" &&
    url.pathname === "/api/partner/bookings/booking-embed-001"
  ) {
    json(res, 200, {
      data: {
        ...normalBookingReadFacts(),
        bookingId: "booking-embed-001",
        orderId: "order-embed-001",
        orderStatus: "created",
        reservationWindowStart:
          lastTenantBookingCommand?.reservationWindowStart ??
          "2026-07-27T21:30:00.000Z",
      },
      meta: {
        requestId: "req-mock-booking-read",
        timestamp: "2026-07-26T00:00:03.000Z",
      },
    });
    return;
  }

  if (
    req.method === "GET" &&
    url.pathname === "/api/partner/orders/order-embed-001"
  ) {
    json(res, 200, {
      data: {
        ...normalBookingReadFacts(),
        orderId: "order-embed-001",
        orderNo: "ORD-EMBED-001",
        status: "created",
        pickup: lastTenantBookingCommand?.pickup ?? {
          address: "台北市信義區松仁路 100 號",
          surface: "partner_booking",
        },
        dropoff: lastTenantBookingCommand?.dropoff ?? {
          address: "桃園 T2 · 第二航廈 出發接送區",
          surface: "partner_booking",
        },
        etaSnapshot: {
          etaMinutes: 12,
          calculatedAt: "2026-07-26T00:00:04.000Z",
        },
      },
      meta: {
        requestId: "req-mock-order-read",
        timestamp: "2026-07-26T00:00:04.000Z",
      },
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tenant/cost-centers") {
    json(res, 200, {
      data: [
        {
          costCenterId: "cc-1",
          code: "CC1",
          name: "Default",
          activeFlag: true,
        },
      ],
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tenant/passengers") {
    json(res, 200, {
      data: [
        {
          passengerId: "p-1",
          fullName: "Test Passenger",
          mobile: "0912345678",
          activeFlag: true,
        },
      ],
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/geo/health") {
    json(res, 200, {
      data: {
        provider: "mock",
        mode: "mock",
        status: "healthy",
        environment: "test",
        generatedAt: new Date().toISOString(),
        failClosed: true,
        mockAllowed: true,
        requiredSecretNames: [],
        missingSecretNames: [],
      },
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tenant/addresses") {
    json(res, 200, { data: mockAddresses });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tenant/addresses") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      const payload = JSON.parse(body);

      const idx = mockAddresses.findIndex(
        (a) => a.addressId === payload.addressId,
      );
      if (idx !== -1) {
        mockAddresses[idx] = { ...mockAddresses[idx], ...payload };
        json(res, 200, { data: mockAddresses[idx] });
      } else {
        const newAddress = {
          ...payload,
          addressId: payload.addressId || "addr-" + Date.now(),
        };
        mockAddresses.push(newAddress);
        json(res, 200, { data: newAddress });
      }
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/auth/session") {
    json(res, 200, {
      data: {
        active: true,
        identity: {
          realm: "tenant",
          tenant_id: "tenant-acme",
        },
      },
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/identity/context") {
    json(res, 200, {
      data: {
        id: "mock-identity-id",
        type: "tenant_user",
        realm: "tenant",
        tenant_id: "tenant-acme",
        roles: ["tenant_admin"],
        scopes: ["tenant:read", "tenant:write"],
      },
    });
    return;
  }

  json(res, 404, {
    error: {
      code: "NOT_FOUND",
      message: `${req.method} ${url.pathname} is not mocked.`,
      retryable: false,
    },
  });
}

// Importing this original HTTP SIM for in-memory checks opens no socket.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const server = http.createServer((req, res) => {
    void handleMockMapBookingAuthorityRequest(req, res).catch(() => {
      json(res, 500, {
        error: {
          code: "MOCK_AUTHORITY_ERROR",
          message: "Hosted SIM request failed.",
          retryable: false,
        },
      });
    });
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`mock-map-booking-authority listening on ${PORT}`);
  });
}
