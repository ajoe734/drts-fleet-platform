/**
 * HTTP side of the shared dev airport/Travel run: sessions, prerequisites, SIM
 * supply, the Driver API and canonical readbacks.
 *
 * A missing service product or airport service area is added for this run only;
 * cleanup.ts takes it back.
 */
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PartnerTravelPlan } from "../../../apps/partner-booking-web/lib/partner-booking-form";
import { camelWire, origin } from "../owned-referral-business-journey/protocol";
import type { Ledger, LedgerStore } from "./cleanup";
import {
  demand,
  JourneyStop,
  safeStop,
  SecretGuard,
  type ServiceRole,
} from "./evidence";

// API payloads are checked field by field where they are used.
export type Data = Record<string, any>;
export type Origins = Record<ServiceRole, string>;

export type CallOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH";
  body?: unknown;
  bytes?: Uint8Array;
  /** Application session. The Admin and Ops sites use their own header. */
  bearer?: string;
  headers?: Record<string, string>;
  expect?: number[];
  raw?: boolean;
  timeoutMs?: number;
};
export type CallReply = {
  status: number;
  data: Data;
  headers: Headers;
  bytes: Uint8Array;
};

const RESPONSE_LIMIT = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
/** The API blocks a caller for five minutes after 60 calls to one route, and
 * after 30 calls to an open sign-in route. */
const CALLS_PER_MINUTE = 45;
const SIGN_IN_CALLS_PER_MINUTE = 25;

/** Path without identifiers: safe in logs, and the key the API limits by. */
export function routeOf(path: string): string {
  return path
    .split("?", 1)[0]!
    .split("/")
    .map((part) => (/\d/.test(part) || part.length > 32 ? ":id" : part))
    .join("/");
}

export class SharedDevClient {
  private readonly recent = new Map<string, number[]>();
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly secrets: SecretGuard;

  constructor(
    readonly origins: Origins,
    /** null only for cleanup: it must also work after an unexpected deploy. */
    readonly runtimeSha: string | null,
    private readonly invocation: Record<ServiceRole, string>,
    ports: {
      secrets: SecretGuard;
      fetcher?: typeof fetch;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    demand(
      runtimeSha === null || /^[a-f0-9]{40}$/.test(runtimeSha),
      "FULL_RUNTIME_SHA_REQUIRED",
    );
    for (const value of Object.values(origins)) origin(value);
    this.secrets = ports.secrets;
    for (const value of Object.values(invocation)) this.secrets.add(value);
    this.fetcher = ports.fetcher ?? fetch;
    this.now = ports.now ?? Date.now;
    this.sleep =
      ports.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Credentials for one origin only; a page may also load map providers. */
  headersFor(role: ServiceRole, bearer?: string): Record<string, string> {
    return {
      "X-Serverless-Authorization": `Bearer ${this.invocation[role]}`,
      ...(bearer
        ? {
            [role === "admin" || role === "ops"
              ? "x-drts-authorization"
              : "Authorization"]: `Bearer ${bearer}`,
          }
        : {}),
    };
  }

  /** A page or API answer from another version ends the run. */
  requireRuntime(sha: string | null | undefined, stage: string) {
    if (this.runtimeSha === null || sha === this.runtimeSha) return;
    throw new JourneyStop(sha ? "RUNTIME_SHA_CHANGED" : "RUNTIME_SHA_MISSING", {
      stage,
    });
  }

  private async pace(key: string, limit: number) {
    const recent = (this.recent.get(key) ?? []).filter(
      (at) => at > this.now() - 60_000,
    );
    if (recent.length >= limit) {
      await this.sleep(recent[0]! + 60_500 - this.now());
      recent.shift();
    }
    recent.push(this.now());
    this.recent.set(key, recent);
  }

  async call(
    role: ServiceRole,
    path: string,
    options: CallOptions = {},
  ): Promise<CallReply> {
    const method = options.method ?? "GET";
    const stage = `${method} ${role}:${routeOf(path)}`;
    const target = new URL(path, this.origins[role]);
    demand(target.origin === this.origins[role], "FOREIGN_ORIGIN_REFUSED", {
      stage,
    });
    await this.pace(
      `${options.bearer ?? "anonymous"} ${stage}`,
      !options.bearer && path.startsWith("/api/auth/")
        ? SIGN_IN_CALLS_PER_MINUTE
        : CALLS_PER_MINUTE,
    );
    const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const failed = () =>
      new JourneyStop(signal.aborted ? "REQUEST_TIMEOUT" : "REQUEST_FAILED", {
        stage,
      });
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await this.fetcher(target, {
        method,
        redirect: "manual",
        signal,
        headers: {
          "Content-Type": options.bytes
            ? "application/octet-stream"
            : "application/json",
          ...this.headersFor(role, options.bearer),
          ...options.headers,
        },
        ...(options.bytes
          ? { body: new Uint8Array(options.bytes) }
          : options.body === undefined
            ? {}
            : { body: JSON.stringify(options.body) }),
      });
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      // Native fetch errors can quote the URL and headers.
      throw failed();
    }
    const sha = response.headers.get("x-drts-candidate-sha");
    if (sha || response.ok) this.requireRuntime(sha, stage);
    demand(bytes.length <= RESPONSE_LIMIT, "RESPONSE_TOO_LARGE", { stage });
    let wire: Data | null = null;
    if (!options.raw)
      try {
        wire = camelWire(JSON.parse(new TextDecoder().decode(bytes))) as Data;
      } catch {
        wire = null;
      }
    const expected = options.expect ?? (method === "POST" ? [200, 201] : [200]);
    if (!expected.includes(response.status)) {
      const apiCode: unknown = wire?.error?.code;
      throw new JourneyStop("REQUEST_REFUSED", {
        stage,
        status: response.status,
        ...(typeof apiCode === "string" && /^[A-Z0-9_]{3,80}$/.test(apiCode)
          ? { apiCode }
          : {}),
      });
    }
    if (!options.raw)
      demand(wire && typeof wire === "object", "RESPONSE_NOT_JSON", { stage });
    return {
      status: response.status,
      data: (wire?.data ?? wire ?? {}) as Data,
      headers: response.headers,
      bytes,
    };
  }

  /** API call that needs a same-session proof for exactly this action. */
  async callWithProof(
    path: string,
    bearer: string,
    actionId: string,
    body: unknown = {},
  ): Promise<Data> {
    const proof = (
      await this.call("api", "/api/identity/step-up-proofs", {
        method: "POST",
        bearer,
        body: { method: "POST", path },
      })
    ).data;
    demand(
      proof.required === true &&
        proof.actionId === actionId &&
        typeof proof.stepUpReference === "string",
      "STEP_UP_NOT_ISSUED",
      { stage: actionId },
    );
    this.secrets.add(proof.stepUpReference);
    return (
      await this.call("api", path, {
        method: "POST",
        bearer,
        body,
        headers: { "x-drts-step-up-reference": proof.stepUpReference },
      })
    ).data;
  }
}

export type Sessions = { admin: string; ops: string; tenant: string };
export type SessionRole = keyof Sessions;

const SESSION_IDENTITY = {
  admin: { realm: "platform", actorType: "platform_admin" },
  ops: { realm: "ops", actorType: "ops_user" },
  tenant: { realm: "tenant", actorType: "tenant_admin" },
} as const;

/** Existing deployment exchanges only; nothing here signs an identity. */
export async function openSession(
  client: SharedDevClient,
  ledger: LedgerStore,
  role: SessionRole,
  tenant?: { tenantId: string; actorId: string; assertion: string },
): Promise<string> {
  let issued: Data;
  if (role === "tenant") {
    demand(tenant, "TENANT_AUTHORITY_REQUIRED");
    client.secrets.add(tenant.assertion);
    issued = (
      await client.call("api", "/api/auth/token", {
        method: "POST",
        body: {},
        headers: {
          "x-drts-google-id-token": tenant.assertion,
          "x-actor-type": "tenant_admin",
          "x-actor-id": tenant.actorId,
          "x-realm": "tenant",
          "x-tenant-id": tenant.tenantId,
        },
      })
    ).data;
  } else
    issued = (
      await client.call(role, "/control-plane-proxy/auth/token", {
        method: "POST",
        body: {},
      })
    ).data;
  demand(
    typeof issued.token === "string" && issued.token,
    "SESSION_NOT_ISSUED",
    { stage: role },
  );
  const token = client.secrets.add(issued.token);
  await ledger.update((state) => {
    state.sessions.push({ role, token, sessionId: null });
  });
  const read = (
    await client.call("api", "/api/auth/session", { bearer: token })
  ).data;
  const expected = SESSION_IDENTITY[role];
  demand(
    read.active === true &&
      read.identity?.realm === expected.realm &&
      read.identity.actorType === expected.actorType &&
      typeof read.identity.sessionId === "string" &&
      (role !== "tenant" || read.identity.tenantId === tenant?.tenantId),
    "SESSION_IDENTITY_MISMATCH",
    { stage: role },
  );
  await ledger.update((state) => {
    state.sessions.find((item) => item.token === token)!.sessionId =
      read.identity.sessionId;
  });
  return token;
}

export const AIRPORT_SEARCH = {
  city: "taipei city hall",
  airport: "taoyuan airport",
} as const;
export type Point = { lat: number; lng: number };
/** Places offered by the Travel form's own built-in SIM address provider. */
export const TRAVEL_PLACES = {
  pickup: { query: "taipei 101", label: "Taipei 101" },
  dropoff: { query: "taipei main", label: "Taipei Main Station" },
  stops: [
    { query: "banqiao", label: "Banqiao District Office" },
    { query: "taipei 101", label: "Taipei 101" },
  ],
} as const;
const TRAVEL_POINTS: Point[] = [
  { lat: 25.033964, lng: 121.564468 },
  { lat: 25.011, lng: 121.4636 },
  { lat: 25.047924, lng: 121.517081 },
];
export const MAX_LEAD_MINUTES = 5;
const AIRPORT_PRODUCT = "credit_card_airport_transfer";
const TRAVEL_PRODUCT = "travel_agency_transfer";
type RequiredProduct = typeof AIRPORT_PRODUCT | typeof TRAVEL_PRODUCT;
/** DEFAULT_RUNTIME_SERVICE_PRODUCTS in apps/api service-product.service.ts. */
const AIRPORT_DEFAULT = {
  active: true,
  timing: "reservation",
  defaultBillingMode: "fixed_fare",
};

export const SERVICE_PRODUCTS = "/api/admin/service-products";
export const AREA_DEFINITIONS = "/api/service-area/definitions";
export const AREA_ADMIN = "/api/service-area/admin/service-areas";
/** Ends an area whose runner was lost before cleanup. */
const AREA_LIFETIME_MS = 2 * 3_600_000;
/** Same boundaries as the isolated run; examples, not an operating area. */
const AREA_GEOMETRY = {
  city: {
    type: "polygon",
    coordinates: [
      { lat: 25.0005, lng: 121.4505 },
      { lat: 25.0005, lng: 121.625 },
      { lat: 25.125, lng: 121.625 },
      { lat: 25.125, lng: 121.4505 },
    ],
  },
  airport: {
    type: "circle",
    center: { lat: 25.0797, lng: 121.2342 },
    radiusMeters: 6500,
  },
} as const;

/** Is every expected field unchanged, apart from the time of the last write? */
export const holds = (actual: Data, expected: Data) =>
  Object.entries(expected).every(
    ([key, value]) =>
      key === "updatedAt" || isDeepStrictEqual(actual[key], value),
  );

/** An area as it was asked for, without what publish and retire add to it. */
export const holdsArea = (actual: Data, planned: Data) => {
  const metadata = { ...actual.metadata };
  delete metadata.lifecycle;
  return holds({ ...actual, metadata }, planned);
};

/**
 * Adds a missing shared setting for the time of one run. The ledger has the
 * former value and the planned change before each write, and the new id right
 * after it, so cleanup.ts can take back whatever a stopped run got done.
 */
class SharedSettings {
  constructor(
    private readonly client: SharedDevClient,
    private readonly ledger: LedgerStore,
    private readonly admin: string,
    private readonly runId: string,
  ) {}

  private async call(path: string, method: "GET" | "POST" | "PUT", body = {}) {
    return (
      await this.client.call("api", path, {
        method,
        bearer: this.admin,
        ...(method === "GET" ? {} : { body }),
      })
    ).data;
  }

  async product(serviceProductType: RequiredProduct) {
    const read = async () =>
      ((await this.call(SERVICE_PRODUCTS, "GET")).items as Data[]).filter(
        (item) => item.serviceProductType === serviceProductType,
      );
    const [before = null, ...more] = await read();
    // Somebody else was faster; the second check decides.
    if (before?.active === true || more.length) return;
    const change: Data = before
      ? { active: true, timing: "reservation" }
      : {
          serviceProductType,
          displayName: `SIM shared dev ${serviceProductType}`,
          description: `SIM shared dev acceptance ${this.runId}`,
          timing: "reservation",
          active: true,
          // The API's own values for the Travel product.
          defaultBillingMode: "partner_settlement",
          defaultProofRequirements: ["photo", "signoff"],
        };
    const own: Ledger["products"][number] = {
      serviceProductType,
      serviceProductId: before?.serviceProductId ?? null,
      before,
      change,
      after: null,
    };
    await this.ledger.update((state) => {
      state.products.push(own);
    });
    const { resourceId } = before
      ? await this.call(
          `${SERVICE_PRODUCTS}/${encodeURIComponent(before.serviceProductId)}`,
          "PUT",
          change,
        )
      : await this.call(SERVICE_PRODUCTS, "POST", change);
    demand(
      resourceId && (!before || resourceId === before.serviceProductId),
      "PRODUCT_NOT_SAVED",
      { stage: serviceProductType },
    );
    await this.ledger.update(() => {
      own.serviceProductId = resourceId;
    });
    const [after, ...others] = await read();
    demand(
      after &&
        !others.length &&
        after.serviceProductId === resourceId &&
        holds(after, { ...before, ...change }),
      "PRODUCT_READBACK_MISMATCH",
      { stage: serviceProductType },
    );
    await this.ledger.update(() => {
      own.after = after;
    });
  }

  async area(kind: keyof typeof AREA_GEOMETRY) {
    const from = Date.now() - 60_000;
    const planned: Data = {
      // The API keeps codes in capitals.
      areaCode: `SIM_NONCORE_${kind}_${this.runId}`.toUpperCase(),
      displayName: `SIM shared dev ${kind} boundary ${this.runId}`,
      geometry: AREA_GEOMETRY[kind],
      serviceProductTypes: [AIRPORT_PRODUCT],
      effectiveFrom: new Date(from).toISOString(),
      effectiveUntil: new Date(from + AREA_LIFETIME_MS).toISOString(),
      metadata: {
        source: "shared-dev-noncore-journey-SIM",
        fixture: true,
        runId: this.runId,
        ...(kind === "airport" ? { airportIataCode: "TPE" } : {}),
      },
    };
    const own: Ledger["areas"][number] = { serviceAreaId: null, planned };
    await this.ledger.update((state) => {
      state.areas.push(own);
    });
    const { serviceArea } = await this.call(AREA_ADMIN, "POST", planned);
    demand(
      serviceArea?.serviceAreaId && serviceArea.areaCode === planned.areaCode,
      "AREA_NOT_CREATED",
      { stage: kind },
    );
    await this.ledger.update(() => {
      own.serviceAreaId = serviceArea.serviceAreaId;
    });
    await this.call(
      `${AREA_ADMIN}/${encodeURIComponent(serviceArea.serviceAreaId)}/publish`,
      "POST",
      { reason: `SIM shared dev acceptance ${this.runId}` },
    );
    const published = (
      (await this.call(AREA_DEFINITIONS, "GET")).serviceAreas as Data[]
    ).find((item) => item.serviceAreaId === own.serviceAreaId);
    demand(
      published?.status === "active" && holdsArea(published, planned),
      "AREA_READBACK_MISMATCH",
      { stage: kind },
    );
  }
}

/** `add` is there only when this run may supply the setting itself. */
type Gap = { code: string; add: (() => Promise<void>) | undefined };

/** Read-only. Lists every missing setting at once. */
async function checkPrerequisites(
  client: SharedDevClient,
  admin: string,
  leadMinutes: number,
  settings: SharedSettings,
) {
  const gaps: Gap[] = [];
  const gap = (code: string, add?: () => Promise<void>) =>
    gaps.push({ code, add });
  const read = async (path: string) =>
    (await client.call("api", path, { bearer: admin })).data;
  const nowMs = Date.now();
  const outlastsRun = (end: string | null | undefined) =>
    !end || Date.parse(end) > nowMs + (leadMinutes + 60) * 60_000;
  if (!Number.isInteger(leadMinutes) || leadMinutes > MAX_LEAD_MINUTES)
    gap("BOOKING_LEAD_TIME_TOO_LONG");

  const products: Data[] = (await read(SERVICE_PRODUCTS)).items;
  const productOf = (type: RequiredProduct): Data[] => {
    const saved = products.filter((item) => item.serviceProductType === type);
    // The list has saved records only. Without one, the API books on its own
    // default: airport active at the published tariff, Travel inactive.
    return saved.length || type === TRAVEL_PRODUCT ? saved : [AIRPORT_DEFAULT];
  };
  for (const type of [AIRPORT_PRODUCT, TRAVEL_PRODUCT] as const) {
    const [product, ...more] = productOf(type);
    if (
      product?.active !== true ||
      product.timing !== "reservation" ||
      more.length
    )
      gap(
        `SERVICE_PRODUCT_NOT_ACTIVE:${type}`,
        // A product in use belongs to its owner, whatever its timing.
        !more.length && (!product || product.active === false)
          ? () => settings.product(type)
          : undefined,
      );
  }
  const [airportProduct] = productOf(AIRPORT_PRODUCT);
  const airportBillingMode = String(airportProduct!.defaultBillingMode);
  if (airportBillingMode !== "partner_settlement") {
    // The API refuses an airport booking that no published tariff can price.
    const tariffs: Data[] = (
      await read("/api/platform-admin/multi-taxi/fare-versions")
    ).items;
    if (
      !tariffs.some(
        (item) => item.status === "active" && outlastsRun(item.effectiveUntil),
      )
    )
      gap("AIRPORT_TARIFF_NOT_PUBLISHED");
  }

  const health = await read("/api/geo/health");
  const place = async (q: string): Promise<Point | null> => {
    const { candidates } = await read(
      `/api/geo/search?${new URLSearchParams({ q, limit: "5", surface: "partner_booking" })}`,
    );
    const point = candidates?.[0]?.location;
    return typeof point?.lat === "number" && typeof point.lng === "number"
      ? { lat: point.lat, lng: point.lng }
      : null;
  };
  let points: { city: Point; airport: Point } | null = null;
  if (health.failClosed === true || health.mode === "disabled")
    gap("MAP_PROVIDER_UNAVAILABLE");
  else {
    const city = await place(AIRPORT_SEARCH.city);
    const airport = await place(AIRPORT_SEARCH.airport);
    if (city && airport) points = { city, airport };
    else gap("AIRPORT_ADDRESS_NOT_FOUND");
  }

  const areas = (
    ((await read(AREA_DEFINITIONS)).serviceAreas ?? []) as Data[]
  ).filter(
    (area) =>
      area.status === "active" &&
      area.serviceProductTypes?.includes(AIRPORT_PRODUCT) &&
      Date.parse(area.effectiveFrom) <= nowMs &&
      outlastsRun(area.effectiveUntil),
  );
  const around = async (point: Point | undefined) => {
    // Without a point the run stops anyway; the map is named above.
    if (!point) return areas;
    const { serviceAreaCodes } = await evaluateStops(
      client,
      admin,
      AIRPORT_PRODUCT,
      point,
      point,
    );
    return areas.filter((area) => serviceAreaCodes?.includes(area.areaCode));
  };
  const airportArea = (await around(points?.airport)).find((area) =>
    /^[A-Z]{3}$/.test(String(area.metadata?.airportIataCode ?? "")),
  );
  const [cityArea] = await around(points?.city);
  if (!airportArea)
    gap("AIRPORT_AREA_NOT_CONFIGURED", () => settings.area("airport"));
  if (!cityArea)
    gap("AIRPORT_CITY_AREA_NOT_CONFIGURED", () => settings.area("city"));
  if (points && airportArea && cityArea)
    for (const direction of ["pickup", "dropoff"] as const) {
      const { city, airport } = points;
      const result = await evaluateAirportRoute(
        client,
        admin,
        direction,
        direction === "pickup" ? airport : city,
        direction === "pickup" ? city : airport,
      );
      if (result.decision !== "serviceable")
        gap(`AIRPORT_ROUTE_NOT_SERVICEABLE:${direction}`);
    }
  for (const point of TRAVEL_POINTS) {
    const result = await evaluateStops(
      client,
      admin,
      TRAVEL_PRODUCT,
      TRAVEL_POINTS[0]!,
      point,
    );
    if (result.decision !== "serviceable") {
      gap("TRAVEL_ROUTE_NOT_SERVICEABLE");
      break;
    }
  }
  return {
    gaps,
    /** Complete only without a gap. */
    found: {
      airportBillingMode,
      mapProviderMode: String(health.mode ?? "unknown"),
      airportAreaCode: String(airportArea?.areaCode),
      airportAreaVersion: airportArea?.version as number,
      points: points!,
      leadMinutes,
    },
  };
}

/**
 * Checks everything, adds only what is missing and checks everything again.
 * Nothing is written while a setting is missing that this run cannot add, and
 * an existing setting that fits is used as it is.
 */
export async function requirePrerequisites(
  client: SharedDevClient,
  ledger: LedgerStore,
  admin: string,
  run: { runId: string; leadMinutes: number },
) {
  const settings = new SharedSettings(client, ledger, admin, run.runId);
  const check = () =>
    checkPrerequisites(client, admin, run.leadMinutes, settings);
  const missing = (gaps: Gap[]) => gaps.map(({ code }) => code);
  const before = await check();
  if (!before.gaps.length) return before.found;
  demand(
    before.gaps.every(({ add }) => add),
    "PREREQUISITE_MISSING",
    { stage: "prerequisites", missing: missing(before.gaps) },
  );
  for (const { add } of before.gaps) await add!();
  const after = await check();
  demand(!after.gaps.length, "PREREQUISITE_MISSING", {
    stage: "prerequisites after adding settings",
    missing: missing(after.gaps),
  });
  return after.found;
}

export async function evaluateAirportRoute(
  client: SharedDevClient,
  bearer: string,
  direction: "pickup" | "dropoff",
  pickup: Point,
  dropoff: Point,
): Promise<Data> {
  const route = (
    await client.call("api", "/api/geo/route", {
      method: "POST",
      bearer,
      body: {
        origin: pickup,
        destination: dropoff,
        airportTransfer: { direction },
      },
    })
  ).data;
  return (route.serviceAreaEvaluation ?? {}) as Data;
}

export async function evaluateStops(
  client: SharedDevClient,
  bearer: string,
  serviceProductType: string,
  pickup: Point,
  dropoff: Point,
): Promise<Data> {
  return (
    await client.call("api", "/api/service-area/evaluate", {
      method: "POST",
      bearer,
      body: { serviceProductType, pickup, dropoff },
    })
  ).data;
}

/** One run's identifiers. `SIM` appears in every name a person can see. */
export type RunIdentity = { runId: string; tenantId: string };
export type BookingScope = {
  entrySlug: string;
  partnerId: string;
  programId: string;
  apiKey: string;
};
export type FleetAuthority = { fleetPartnerId: string; bearer: string };
export type SupplyPair = {
  driverId: string;
  vehicleId: string;
  plateNo: string;
  affiliation: "from_approval" | "created_by_run";
};

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

export type ScannerRetryOptions = {
  timeoutMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const DEFAULT_SCANNER_RETRY_TIMEOUT_MS = 60_000;
const DEFAULT_SCANNER_RETRY_INTERVAL_MS = 2_000;

export class SupplyBuilder {
  private pairs = 0;
  private readonly scannerRetry: Required<ScannerRetryOptions>;
  constructor(
    private readonly client: SharedDevClient,
    private readonly ledger: LedgerStore,
    private readonly admin: string,
    private readonly run: RunIdentity,
    scannerRetry: ScannerRetryOptions = {},
  ) {
    this.scannerRetry = {
      timeoutMs: scannerRetry.timeoutMs ?? DEFAULT_SCANNER_RETRY_TIMEOUT_MS,
      intervalMs: scannerRetry.intervalMs ?? DEFAULT_SCANNER_RETRY_INTERVAL_MS,
      now: scannerRetry.now ?? (() => Date.now()),
      sleep:
        scannerRetry.sleep ??
        ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
  }

  private async uploadDocumentBytes(
    fleet: FleetAuthority,
    path: string,
    bytes: Buffer,
  ): Promise<Data> {
    const { timeoutMs, intervalMs, now, sleep } = this.scannerRetry;
    const deadline = now() + timeoutMs;
    for (;;) {
      try {
        return (
          await this.fleetCall(fleet, path, {
            method: "PUT",
            bytes,
          })
        ).data;
      } catch (error) {
        const retryable =
          error instanceof JourneyStop &&
          error.code === "REQUEST_REFUSED" &&
          error.facts.status === 503 &&
          error.facts.apiCode === "DOCUMENT_SCANNER_UNAVAILABLE";
        const remaining = deadline - now();
        if (!retryable || remaining <= 0) throw error;
        await sleep(Math.min(intervalMs, remaining));
      }
    }
  }

  private async adminCall(path: string, body?: unknown): Promise<Data> {
    return (
      await this.client.call("api", path, {
        bearer: this.admin,
        ...(body === undefined ? {} : { method: "POST" as const, body }),
      })
    ).data;
  }

  private async entry(
    kind: "fleet" | "airport" | "travel",
    fleetPartnerId?: string,
  ): Promise<BookingScope> {
    const entrySlug = `sim-noncore-${kind}-${randomUUID()}`;
    // Written first: a lost answer must not leave an unknown open entry.
    await this.ledger.update((state) => {
      state.entries.push({
        entrySlug,
        kind,
        keyId: null,
        apiKey: null,
        partnerUserRefs: [],
      });
    });
    const entry = await this.client.callWithProof(
      "/api/platform-admin/partner-entries",
      this.admin,
      "platform:partner-entries:create",
      {
        tenantId: this.run.tenantId,
        partnerCode: entrySlug,
        partnerType: {
          fleet: "fleet_partner",
          airport: "bank_partner",
          travel: "travel_agency",
        }[kind],
        programId: `program-${entrySlug}`,
        programCode: `SIM-${entrySlug}`,
        entrySlug,
        displayName: `SIM shared dev ${kind} acceptance`,
        businessDispatchSubtype: {
          fleet: "enterprise_dispatch",
          airport: "credit_card_airport_transfer",
          travel: "travel_agency_transfer",
        }[kind],
        authMode: "partner_api_key",
        eligibilityMode: {
          fleet: "none",
          airport: "bank_card_inline",
          travel: "reference_required",
        }[kind],
        entryHost: new URL(this.client.origins.partner).host,
        entryPath: `/${entrySlug}/${kind === "airport" ? "eligibility" : "book"}`,
        status: "active",
        activeFlag: true,
        ...(fleetPartnerId ? { fleetPartnerId } : {}),
      },
    );
    demand(
      entry.entrySlug === entrySlug && entry.tenantId === this.run.tenantId,
      "ENTRY_READBACK_MISMATCH",
      { stage: kind },
    );
    const issued = await this.client.callWithProof(
      `/api/platform-admin/partner-entries/${entrySlug}/credentials/issue`,
      this.admin,
      "platform:partner-credentials:issue",
      {
        purpose: "SIM shared dev airport/Travel acceptance; revoked after run",
        // Bounds a key whose runner was lost before cleanup.
        expiresAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
        ...(kind === "fleet"
          ? {
              ownerRef: entrySlug,
              ownerName: "SIM shared dev acceptance",
              ownerType: "operational_acceptance",
              scopes: ["billing:read", "partner:read", "partner:write"],
            }
          : {}),
      },
    );
    demand(
      typeof issued.plaintextKey === "string" && issued.credential?.keyId,
      "CREDENTIAL_NOT_ISSUED",
      { stage: kind },
    );
    const apiKey = this.client.secrets.add(issued.plaintextKey);
    await this.ledger.update((state) => {
      const own = state.entries.find((item) => item.entrySlug === entrySlug)!;
      own.keyId = issued.credential.keyId;
      own.apiKey = apiKey;
    });
    return {
      entrySlug,
      partnerId: entry.partnerId,
      programId: entry.programId,
      apiKey,
    };
  }

  bookingEntry(kind: "airport" | "travel") {
    return this.entry(kind);
  }

  async fleet(): Promise<FleetAuthority> {
    const fleet = await this.adminCall("/api/admin/fleet-partners", {
      legalName: `SIM shared dev acceptance fleet ${this.run.runId}`,
      displayName: `SIM 共享驗收車隊 ${this.run.runId}`,
      businessRegistrationNo: `SIM-${this.run.runId}`,
      contactName: "SIM Fleet Contact",
      contactPhone: this.client.secrets.add("0900000034"),
      active: true,
      partnershipType: "business_dispatch_fleet",
    });
    demand(fleet.fleetPartnerId, "FLEET_NOT_CREATED");
    const fleetPartnerId = fleet.fleetPartnerId as string;
    const scope = await this.entry("fleet", fleetPartnerId);
    demand(scope.partnerId === fleetPartnerId, "FLEET_ENTRY_BINDING");
    const session = (
      await this.client.call("api", "/api/auth/partner/bootstrap-session", {
        method: "POST",
        body: { entrySlug: scope.entrySlug, apiKey: scope.apiKey },
      })
    ).data;
    demand(
      session.accessToken && session.partnerEntry?.partnerId === fleetPartnerId,
      "FLEET_SESSION_BINDING",
    );
    return {
      fleetPartnerId,
      bearer: this.client.secrets.add(session.accessToken),
    };
  }

  private async fleetCall(
    fleet: FleetAuthority,
    path: string,
    options: CallOptions = {},
  ) {
    return this.client.call("api", path, {
      ...options,
      bearer: fleet.bearer,
      headers: { "x-fleet-partner-id": fleet.fleetPartnerId },
    });
  }

  /** Upload, submit, start and approve one SIM-labelled application. */
  private async approve(
    fleet: FleetAuthority,
    draft: Data,
    documentTypes: readonly string[],
  ): Promise<Data> {
    const submissionId = draft.submission?.submissionId as string;
    demand(submissionId, "SUBMISSION_NOT_CREATED");
    const base = `/api/fleet-partner/supply-submissions/${submissionId}`;
    const read = async () => {
      const { submission } = (await this.fleetCall(fleet, base)).data;
      demand(
        submission?.submissionId === submissionId &&
          submission.fleetPartnerId === fleet.fleetPartnerId,
        "SUBMISSION_BINDING",
      );
      return submission as Data;
    };
    for (const documentType of documentTypes) {
      const expectedRevisionNo = (await read()).revisionNo;
      const originalFileName = `SIM-${documentType}.pdf`;
      const bytes = Buffer.from(
        `%PDF-1.4\n% SIM ${documentType} ${this.run.runId}\n%%EOF\n`,
      );
      const checksumSha256 = createHash("sha256").update(bytes).digest("hex");
      const grant = (
        await this.fleetCall(fleet, `${base}/documents/upload-url`, {
          method: "POST",
          body: {
            expectedRevisionNo,
            documentType,
            originalFileName,
            contentType: "application/pdf",
          },
        })
      ).data;
      const upload = new URL(grant.uploadUrl, this.client.origins.api);
      demand(
        upload.origin === this.client.origins.api,
        "UPLOAD_ORIGIN_UNSUPPORTED",
      );
      const stored = await this.uploadDocumentBytes(
        fleet,
        `${upload.pathname}${upload.search}`,
        bytes,
      );
      demand(stored.scanState === "clean", "DOCUMENT_NOT_CLEAN");
      const confirmed = (
        await this.fleetCall(fleet, `${base}/documents/confirm`, {
          method: "POST",
          body: {
            expectedRevisionNo,
            documentType,
            originalFileName,
            objectKey: grant.objectKey,
            contentType: "application/pdf",
            fileSize: bytes.length,
            checksumSha256,
            effectiveFrom: day(-1),
            effectiveUntil: day(365),
          },
        })
      ).data;
      const download = await this.fleetCall(
        fleet,
        `${base}/documents/${encodeURIComponent(confirmed.documentId)}/download`,
        { raw: true },
      );
      demand(
        createHash("sha256").update(download.bytes).digest("hex") ===
          checksumSha256,
        "DOCUMENT_READBACK_MISMATCH",
      );
    }
    await this.fleetCall(fleet, `${base}/submit`, {
      method: "POST",
      body: { expectedRevisionNo: (await read()).revisionNo },
    });
    for (const action of ["start", "approve"])
      await this.adminCall(
        `/api/admin/supply-review/submissions/${submissionId}/${action}`,
        {
          expectedRevisionNo: (await read()).revisionNo,
          reasonCode: "synthetic_dev_demo",
          comment: "SIM 合成文件、車隊與裝置；非真實營運資格。",
        },
      );
    const approved = await read();
    demand(approved.status === "approved", "SUBMISSION_NOT_APPROVED");
    return approved;
  }

  /** Current affiliations of this driver, as the Admin list reports them. */
  private async affiliations(fleetPartnerId: string, driverId: string) {
    const { items } = await this.adminCall(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/drivers`,
    );
    const now = Date.now();
    return (items as Data[]).filter(
      (item) =>
        item.driverId === driverId &&
        item.fleetPartnerId === fleetPartnerId &&
        Date.parse(item.effectiveFrom) <= now &&
        (!item.effectiveUntil || Date.parse(item.effectiveUntil) > now),
    );
  }

  /**
   * One version creates the affiliation during approval, the other leaves it
   * to a separate Admin action. Read first, so both end with exactly one.
   */
  async ensureAffiliation(
    fleetPartnerId: string,
    driverId: string,
  ): Promise<SupplyPair["affiliation"]> {
    const before = await this.affiliations(fleetPartnerId, driverId);
    if (before.length === 0) {
      await this.adminCall(
        `/api/admin/drivers/${encodeURIComponent(driverId)}/fleet-affiliations`,
        {
          fleetPartnerId,
          affiliationType: "contracted_under",
          effectiveFrom: `${day(-1)}T00:00:00.000Z`,
          effectiveUntil: `${day(365)}T23:59:59.000Z`,
        },
      );
    }
    const after = await this.affiliations(fleetPartnerId, driverId);
    demand(after.length === 1, "AFFILIATION_NOT_UNIQUE");
    return before.length ? "from_approval" : "created_by_run";
  }

  async pair(
    fleet: FleetAuthority,
    subtype: "credit_card_airport_transfer" | "travel_agency_transfer",
  ): Promise<SupplyPair> {
    const number = String(++this.pairs).padStart(2, "0");
    const marker = randomUUID();
    const supportedServiceProductCodes = ["enterprise_dispatch", subtype];
    const driverDraft = (
      await this.fleetCall(
        fleet,
        "/api/fleet-partner/supply-submissions/drivers",
        {
          method: "POST",
          body: {
            name: `SIM 共享驗收司機 ${number}`,
            // Reserved contacts: approval can send a message to both.
            mobile: this.client.secrets.add(`09000000${number}`),
            email: `owned-noncore-${number}@reserved.invalid`,
            professionalDriverLicenseNo: `SIM-DL-${marker}`,
            professionalDriverLicenseExpiry: day(365),
            taxiDriverRegistrationNo: `SIM-REG-${marker}`,
            taxiDriverRegistrationArea: "TPE",
            taxiDriverRegistrationExpiry: day(365),
            supportedServiceProductCodes,
            preferredVehicleSubmissionId: null,
          },
        },
      )
    ).data;
    const driver = await this.approve(fleet, driverDraft, [
      "professional_driver_license",
      "taxi_driver_registration",
    ]);
    const driverId = driver.canonicalDriverId as string;
    demand(driverId, "DRIVER_NOT_REGISTERED");
    await this.ledger.update((state) => {
      state.drivers.push({ driverId });
    });
    const affiliation = await this.ensureAffiliation(
      fleet.fleetPartnerId,
      driverId,
    );
    const plateNo = `SIM-${marker.slice(0, 8).toUpperCase()}`;
    const vehicleDraft = (
      await this.fleetCall(
        fleet,
        "/api/fleet-partner/supply-submissions/vehicles",
        {
          method: "POST",
          body: {
            plateNo,
            licenseType: "business_vehicle",
            brand: "SIM",
            model: "SIM shared dev acceptance vehicle",
            modelYear: new Date().getUTCFullYear(),
            seatCount: 5,
            luggageCapacity: 4,
            businessArea: "TPE",
            supportedServiceProductCodes,
            airportTransferEligible: true,
            fixedFareAllowed: true,
            currentDriverSubmissionId: driver.submissionId,
            doorCount: 4,
            color: "白色",
          },
        },
      )
    ).data;
    const vehicle = await this.approve(fleet, vehicleDraft, [
      "vehicle_registration",
      "insurance_policy",
      "fleet_participation_contract",
    ]);
    const vehicleId = vehicle.canonicalVehicleId as string;
    demand(
      vehicleId && vehicle.canonicalContractId && vehicle.canonicalPolicyId,
      "VEHICLE_NOT_REGISTERED",
    );
    const exclusivity = `/api/regulatory-registry/exclusivities/${encodeURIComponent(vehicleId)}`;
    await this.adminCall(`${exclusivity}/submit-review`, {
      exclusiveProviderName: "SIM shared dev acceptance fleet",
      exclusiveOperatorId: fleet.fleetPartnerId,
      effectiveStart: `${day(-1)}T00:00:00.000Z`,
      effectiveEnd: `${day(365)}T23:59:59.000Z`,
    });
    await this.client.callWithProof(
      `${exclusivity}/approve`,
      this.admin,
      "platform:regulatory-exclusivities:approve",
    );
    await this.adminCall(
      `/api/regulatory-registry/drivers/${encodeURIComponent(driverId)}/work-state`,
      { workState: "available" },
    );
    for (const [kind, id] of [
      ["drivers", driverId],
      ["vehicles", vehicleId],
    ] as const) {
      const readiness = (
        await this.fleetCall(
          fleet,
          `/api/fleet-partner/readiness/${kind}/${encodeURIComponent(id)}`,
        )
      ).data;
      const reasons = (readiness.reasonCodes ?? []).map(String) as string[];
      demand(
        readiness.state === "ready" && reasons.length === 0,
        "SUPPLY_NOT_READY",
        {
          stage: kind,
          missing: reasons.filter((code) => /^[A-Z0-9_]{3,80}$/.test(code)),
        },
      );
    }
    return { driverId, vehicleId, plateNo, affiliation };
  }
}

export const DECLARED_SURNAME = "演練";
type WorkState = "available" | "assigned" | "enroute" | "arrived" | "on_trip";
/** A Driver token lasts 15 minutes; the last vehicle of a tour waits longer. */
const DRIVER_TOKEN_RENEWAL_MS = 10 * 60_000;
export type SentPosition = Point & { recordedAt: string; accuracyM: number };

/** The registered device of one SIM driver, acting through the Driver API. */
export class DriverDevice {
  readonly deviceId: string;
  private bearer = "";
  private refreshToken = "";
  private renewAt = 0;
  private sequence = 0;
  profile: { surname: string; updatedAt: string } | null = null;

  constructor(
    private readonly client: SharedDevClient,
    private readonly ledger: LedgerStore,
    private readonly admin: string,
    readonly pair: SupplyPair,
  ) {
    this.deviceId = `sim-noncore-${randomUUID()}`;
  }

  /** Keeps the newest credentials; every renewal replaces both. */
  private async hold(session: Data) {
    demand(
      session.accessToken && session.refreshToken && session.bindingId,
      "DEVICE_NOT_REGISTERED",
    );
    this.bearer = this.client.secrets.add(session.accessToken);
    this.refreshToken = this.client.secrets.add(session.refreshToken);
    this.renewAt = Date.now() + DRIVER_TOKEN_RENEWAL_MS;
    await this.ledger.update((state) => {
      const own = state.devices.find(
        (item) => item.deviceId === this.deviceId,
      )!;
      own.token = this.bearer;
      own.refreshToken = this.refreshToken;
    });
  }

  private async driverCall(path: string, body?: unknown, method = "POST") {
    if (Date.now() >= this.renewAt)
      await this.hold(
        (
          await this.client.call("api", "/api/auth/driver/device/refresh", {
            method: "POST",
            body: { deviceId: this.deviceId, refreshToken: this.refreshToken },
          })
        ).data,
      );
    return (
      await this.client.call("api", path, {
        bearer: this.bearer,
        ...(body === undefined
          ? {}
          : { method: method as "POST" | "PATCH", body }),
      })
    ).data;
  }

  async register() {
    const { driverId } = this.pair;
    const invite = (
      await this.client.call("api", "/api/auth/driver/device/invite", {
        method: "POST",
        bearer: this.admin,
        body: { driverId },
        headers: { "x-idempotency-key": `${this.deviceId}-invite` },
      })
    ).data;
    demand(invite.activationToken, "DEVICE_NOT_INVITED");
    const activationToken = this.client.secrets.add(invite.activationToken);
    await this.ledger.update((state) => {
      state.devices.push({
        driverId,
        deviceId: this.deviceId,
        activationToken,
        token: null,
        refreshToken: null,
      });
    });
    const session = (
      await this.client.call("api", "/api/auth/driver/device/register", {
        method: "POST",
        body: {
          activationToken,
          deviceId: this.deviceId,
          deviceLabel: "SIM shared dev acceptance device",
        },
      })
    ).data;
    await this.hold(session);
    const saved = await this.driverCall(
      "/api/driver/profile",
      { driverSurname: DECLARED_SURNAME },
      "PATCH",
    );
    const read = await this.driverCall("/api/driver/profile");
    demand(
      read.driverId === driverId &&
        read.driverSurname === DECLARED_SURNAME &&
        read.updatedAt === saved.updatedAt,
      "DRIVER_PROFILE_READBACK",
    );
    this.profile = { surname: DECLARED_SURNAME, updatedAt: read.updatedAt };
  }

  /** One labelled SIM position; never a claim about a physical place. */
  async position(
    point: Point,
    workState: WorkState,
    taskId: string | null = null,
  ): Promise<SentPosition> {
    const item = {
      eventId: randomUUID(),
      deviceId: this.deviceId,
      driverId: this.pair.driverId,
      vehicleId: this.pair.vehicleId,
      taskId,
      sequenceNo: ++this.sequence,
      recordedAt: new Date().toISOString(),
      lat: point.lat,
      lng: point.lng,
      accuracyM: 5,
      workState,
      appState: "foreground",
      transportMode: "foreground",
      networkType: "wifi",
    };
    const reply = await this.driverCall(
      "/api/driver/location-heartbeats/batch",
      { items: [item] },
    );
    const ack = (reply.items as Data[] | undefined)?.find(
      (row) => row.eventId === item.eventId,
    );
    demand(
      ack?.accepted === true && ack.currentLocationUpdated === true,
      "POSITION_NOT_ACCEPTED",
    );
    return {
      ...point,
      recordedAt: item.recordedAt,
      accuracyM: item.accuracyM,
    };
  }

  task(taskId: string) {
    return this.driverCall(`/api/driver/tasks/${encodeURIComponent(taskId)}`);
  }

  taskOrder(taskId: string) {
    return this.driverCall(
      `/api/driver/tasks/${encodeURIComponent(taskId)}/order`,
    );
  }

  /** Send one Driver action and read the stored task back. */
  async act(
    taskId: string,
    action: "accept" | "depart" | "arrived_pickup" | "start" | "complete",
    body: Data,
    expected: Partial<{ status: string }> = {},
  ): Promise<Data> {
    const reply = await this.driverCall(
      `/api/driver/tasks/${encodeURIComponent(taskId)}/${action}`,
      body,
    );
    const read = await this.task(taskId);
    for (const task of [reply, read])
      demand(
        task.taskId === taskId &&
          task.driverId === this.pair.driverId &&
          task.vehicleId === this.pair.vehicleId &&
          (expected.status === undefined || task.status === expected.status),
        "DRIVER_ACTION_READBACK",
        { stage: action },
      );
    return read;
  }

  /** Arrive at, or leave, one canonical stop after pickup. */
  async visit(
    taskId: string,
    sequence: number,
    phase: "arrive" | "leave",
  ): Promise<Data> {
    const before = await this.task(taskId);
    const at = new Date().toISOString();
    const after = await this.act(
      taskId,
      phase === "arrive" ? "arrived_pickup" : "depart",
      phase === "arrive"
        ? { arrivedAt: at, waypointSequence: sequence }
        : { departedAt: at, waypointSequence: sequence },
      { status: "on_trip" },
    );
    const field = phase === "arrive" ? "arrivedAt" : "departedAt";
    demand(
      JSON.stringify(after.waypoints) ===
        JSON.stringify(
          (before.waypoints as Data[]).map((waypoint) =>
            waypoint.sequence === sequence
              ? { ...waypoint, [field]: at }
              : waypoint,
          ),
        ),
      "WAYPOINT_READBACK",
      { stage: `${phase} ${sequence}` },
    );
    return after;
  }
}

export function kilometres(from: Point, to: Point): number {
  const rad = (value: number) => (value * Math.PI) / 180;
  const a =
    Math.sin(rad(to.lat - from.lat) / 2) ** 2 +
    Math.cos(rad(from.lat)) *
      Math.cos(rad(to.lat)) *
      Math.sin(rad(to.lng - from.lng) / 2) ** 2;
  return Math.round(12_742 * Math.asin(Math.sqrt(a)) * 100) / 100;
}

/** Fresh passenger-scoped readback of one booking, order and receipt. */
export class PartnerReader {
  constructor(
    private readonly client: SharedDevClient,
    readonly scope: BookingScope,
    readonly partnerUserRef: string,
    private readonly tenantId: string,
  ) {}

  private async session(): Promise<string> {
    const session = (
      await this.client.call("api", "/api/partner/ingress/handoff", {
        method: "POST",
        body: {
          entrySlug: this.scope.entrySlug,
          apiKey: this.scope.apiKey,
          partnerUserRef: this.partnerUserRef,
        },
      })
    ).data;
    const identity = session.identity ?? {};
    demand(
      identity.realm === "partner" &&
        identity.actorType === "referral_passenger" &&
        identity.tenantId === this.tenantId &&
        identity.partnerEntrySlug === this.scope.entrySlug,
      "PARTNER_SESSION_BINDING",
    );
    return this.client.secrets.add(session.accessToken);
  }

  private async get(bearer: string, path: string) {
    return (
      await this.client.call("api", path, {
        bearer,
        headers: { "x-tenant-id": this.tenantId },
      })
    ).data;
  }

  async read(bookingId: string, orderId: string) {
    const bearer = await this.session();
    const path = `/api/partner/orders/${encodeURIComponent(orderId)}`;
    const order = await this.get(bearer, path);
    const booking = await this.get(
      bearer,
      `/api/partner/bookings/${encodeURIComponent(bookingId)}`,
    );
    const receipt = await this.get(bearer, `${path}/receipt`);
    for (const item of [order, booking, receipt])
      demand(
        item.orderId === orderId && item.bookingId === bookingId,
        "PARTNER_READBACK_BINDING",
      );
    return { order, booking, receipt };
  }

  async eligibility(verificationId: string): Promise<Data> {
    const session = (
      await this.client.call("api", "/api/auth/partner/bootstrap-session", {
        method: "POST",
        body: { entrySlug: this.scope.entrySlug, apiKey: this.scope.apiKey },
      })
    ).data;
    return this.get(
      this.client.secrets.add(session.accessToken),
      `/api/partner/eligibility/${encodeURIComponent(verificationId)}`,
    );
  }

  /** Every booking of this rider; a page may have hidden a created one. */
  async bookings(): Promise<Data[]> {
    const bearer = await this.session();
    const items: Data[] = [];
    for (let page = 1; ; page += 1) {
      const reply = await this.get(
        bearer,
        `/api/partner/bookings?page=${page}&pageSize=20`,
      );
      items.push(...(reply.items as Data[]));
      if (page >= Math.max(1, reply.pagination.totalPages)) {
        demand(
          items.length === reply.pagination.totalItems,
          "BOOKING_LIST_INCOMPLETE",
        );
        return items;
      }
    }
  }
}

export type Allocation = {
  slot: string;
  legId: string;
  batchId: string;
  vehicleId: string;
};

/** Declared SIM tour: two legs, three departures, six vehicles, four people. */
export function buildGroupPlan(
  runId: string,
  windowStart: string,
  windowEnd: string,
  guidePhone: string,
): PartnerTravelPlan {
  const first = ["SIM Traveller One", "SIM Traveller Two"];
  const second = ["SIM Traveller Three", "SIM Traveller Four"];
  const batch = (
    id: string,
    label: string,
    meetingPoint: string,
    slots: [string, string],
  ) => ({
    id: `SIM-batch-${id}`,
    label,
    windowStart,
    windowEnd,
    meetingPoint,
    vehicles: slots.map((slot, index) => ({
      id: `SIM-slot-${slot}`,
      label: `${label} vehicle ${slot}`,
      seats: 5,
      luggageCount: 2,
      rosterPassengers: index === 0 ? first : second,
    })),
  });
  return {
    source: {
      kind: "sim",
      id: `SIM-shared-group-${runId}`,
      revision: "1",
      label: "SIM shared dev whole-group plan",
    },
    groupCode: `SIM-GROUP-${runId}`,
    groupSize: 4,
    itineraryLink: `https://travel.example.test/${runId}`,
    guideName: "SIM Separate Tour Guide",
    guidePhone,
    fareBasis: "included_in_tour",
    legs: [
      {
        id: "SIM-leg-out",
        label: "SIM outbound transfer",
        pickupAddress: "SIM group meeting point",
        dropoffAddress: "SIM group destination",
        viaStops: ["SIM outbound planned stop"],
        signage: "SIM outbound group sign",
        batches: [
          batch("A", "SIM first departure", "SIM first group meeting", [
            "A",
            "B",
          ]),
          batch("C", "SIM later departure", "SIM later group meeting", [
            "C",
            "D",
          ]),
        ],
      },
      {
        id: "SIM-leg-return",
        label: "SIM return transfer",
        pickupAddress: "SIM group destination",
        dropoffAddress: "SIM group meeting point",
        viaStops: ["SIM return planned stop"],
        signage: "SIM return group sign",
        batches: [
          batch("B", "SIM return departure", "SIM return group meeting", [
            "A",
            "B",
          ]),
        ],
      },
    ],
  };
}

export function allocationsOf(plan: PartnerTravelPlan): Allocation[] {
  return plan.legs.flatMap((leg) =>
    leg.batches.flatMap((batch) =>
      batch.vehicles.map((vehicle) => ({
        slot: `${leg.id}/${batch.id}/${vehicle.id}`,
        legId: leg.id,
        batchId: batch.id,
        vehicleId: vehicle.id,
      })),
    ),
  );
}

export type GroupPorts<Booked, Active, Done> = {
  book: (allocation: Allocation) => Promise<Booked>;
  /** Dispatch, assign and accept; every vehicle is under way before a trip. */
  dispatch: (allocation: Allocation, booked: Booked) => Promise<Active>;
  /** Everything up to, not including, completion. */
  drive: (allocation: Allocation, active: Active) => Promise<void>;
  complete: (allocation: Allocation, active: Active) => Promise<Done>;
  readGroup: (stage: string, completedCount: number) => Promise<void>;
};

/** The whole tour stays open until its last real vehicle completes. */
export async function runTravelGroup<Booked, Active, Done>(
  allocations: Allocation[],
  ports: GroupPorts<Booked, Active, Done>,
): Promise<Done[]> {
  const each = async <T>(
    run: (allocation: Allocation, index: number) => Promise<T>,
  ) => {
    const results: T[] = [];
    for (const [index, allocation] of allocations.entries())
      try {
        results.push(await run(allocation, index));
      } catch (error) {
        const stop = safeStop(error, "travel_group");
        throw new JourneyStop(stop.code, {
          ...stop.facts,
          slot: allocation.slot,
        });
      }
    return results;
  };
  const booked = await each((allocation) => ports.book(allocation));
  await ports.readGroup("all_booked_before_dispatch", 0);
  const active = await each((allocation, index) =>
    ports.dispatch(allocation, booked[index]!),
  );
  return each(async (allocation, index) => {
    await ports.drive(allocation, active[index]!);
    if (index === allocations.length - 1)
      await ports.readGroup("last_vehicle_still_on_trip", index);
    const done = await ports.complete(allocation, active[index]!);
    await ports.readGroup(
      index === allocations.length - 1
        ? "all_vehicles_completed"
        : "group_still_open",
      index + 1,
    );
    return done;
  });
}
