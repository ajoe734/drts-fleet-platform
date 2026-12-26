import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { ServiceAreaController } from "../../../apps/api/src/modules/service-area/service-area.controller";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductController } from "../../../apps/api/src/modules/service-product/service-product.controller";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { parsePartnerTravelPlan } from "../../../apps/partner-booking-web/lib/partner-booking-form";
import { assertSafeOperationalDriverContactFixture } from "../../e2e/operational-document-upload";
import {
  emptyLedger,
  LedgerStore,
  runCleanup,
} from "../../e2e/shared-dev-noncore-journey/cleanup";
import {
  finalize,
  GROUP_SHAPE,
  JourneyStop,
  registerLedgerSecrets,
  SecretGuard,
  type RuntimeSnapshot,
} from "../../e2e/shared-dev-noncore-journey/evidence";
import {
  allocationsOf,
  buildGroupPlan,
  DriverDevice,
  openSession,
  PartnerReader,
  requirePrerequisites,
  routeOf,
  runTravelGroup,
  SharedDevClient,
  SupplyBuilder,
  type Data,
  type Origins,
} from "../../e2e/shared-dev-noncore-journey/supply";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const TENANT = "10000000-0000-0000-0000-000000000201";
const ORIGINS: Origins = {
  api: "https://api.fake.run.app",
  admin: "https://admin.fake.run.app",
  ops: "https://ops.fake.run.app",
  partner: "https://partner.fake.run.app",
  tenant: "https://tenant.fake.run.app",
};
const ID_TOKENS = {
  api: "fake-id-token-api",
  admin: "fake-id-token-admin",
  ops: "fake-id-token-ops",
  partner: "fake-id-token-partner",
  tenant: "fake-id-token-tenant",
};
const TAIPEI = { lat: 25.0375, lng: 121.5637 };
const AIRPORT = { lat: 25.0797, lng: 121.2342 };
const configuredArea = (
  areaCode: string,
  center: typeof TAIPEI,
  metadata: Data,
): Data => ({
  serviceAreaId: `area-${areaCode}`,
  areaCode,
  displayName: areaCode,
  version: 3,
  status: "active",
  geometry: { type: "circle", center, radiusMeters: 3_000 },
  serviceProductTypes: ["credit_card_airport_transfer"],
  metadata,
  effectiveFrom: "2026-01-01T00:00:00.000Z",
  effectiveUntil: null,
});

type Reply = { status?: number; data?: any; error?: string; raw?: Buffer };
type Call = { role: string; method: string; path: string; headers: Data };

/**
 * A real HTTP server that keeps the state of the few API routes this run
 * uses. Answers are snake_case, as the deployed API writes them. Service
 * products and service areas are the API's own controllers and services.
 */
class FakeSharedDev {
  sha = SHA;
  calls: Call[] = [];
  private readonly productService = new ServiceProductService({
    recordAuditLog: (log: Data) => ({ auditId: randomUUID(), ...log }),
  } as never);
  private readonly areaService = new ServiceAreaService();
  private readonly productApi = new ServiceProductController(
    this.productService,
  );
  private readonly areaApi = new ServiceAreaController(this.areaService);
  /** Saved records only, as in the API's own list. */
  get products(): Data[] {
    return this.productService["records"];
  }
  set products(value: Data[]) {
    this.productService["records"] = value as never;
  }
  get areas(): Data[] {
    return this.areaService["serviceAreas"];
  }
  set areas(value: Data[]) {
    this.areaService["serviceAreas"] = value as never;
  }
  /** What a deployed API without any saved area starts with. */
  readonly seededAreas = this.areaService.listServiceAreas();
  tariffs: Data[] = [{ status: "active", effectiveUntil: null }];
  mapMode = "google";
  serviceable = true;
  approvalCreatesAffiliation = false;
  failDispatchAt = 0;
  hangOn: string | null = null;
  /** Settings requests that this identity has no permission for. */
  refuse: RegExp | null = null;
  readonly entries: Data[] = [];
  readonly credentials: Data[] = [];
  readonly sessions = new Map<string, Data>();
  readonly submissions = new Map<string, Data>();
  readonly affiliations: Data[] = [];
  readonly orders = new Map<string, Data>();
  readonly tasks = new Map<string, Data>();
  readonly devices: Data[] = [];
  readonly workStates = new Map<string, string>();
  readonly driverBodies: Data[] = [];
  /** Changes one correct answer on its way out; the state stays correct. */
  tamper: ((route: string, reply: Reply) => unknown) | null = null;
  private dispatches = 0;
  private server: Server | null = null;

  constructor() {
    this.products = [
      "credit_card_airport_transfer",
      "travel_agency_transfer",
    ].map((serviceProductType) => ({
      serviceProductId: `service-product-${serviceProductType}`,
      serviceProductType,
      displayName: serviceProductType,
      description: null,
      active: true,
      timing: "reservation",
      allowedLicenseTypes: ["business_vehicle"],
      meterRequired: false,
      fixedFareAllowed: true,
      defaultBillingMode: "partner_settlement",
      defaultProofRequirements: ["photo"],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }));
    this.areas = [
      configuredArea("SIM-TPE", AIRPORT, { airportIataCode: "TPE" }),
      configuredArea("SIM-CITY", TAIPEI, {}),
    ];
  }
  private readonly files = new Map<string, Buffer>();

  async start() {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        const body = Buffer.concat(chunks);
        const path = request.url!;
        if (this.hangOn && path.includes(this.hangOn)) return;
        const role = String(request.headers["x-fake-role"]);
        const method = request.method!;
        this.calls.push({ role, method, path, headers: request.headers });
        let reply =
          (await this.settings(`${method} ${path}`, body)) ??
          this.answer(role, method, path, request.headers, body);
        if (this.tamper) {
          reply = { ...reply, data: structuredClone(reply.data) };
          this.tamper(`${method} ${path.split("?")[0]}`, reply);
        }
        const snake = (value: unknown): unknown =>
          Array.isArray(value)
            ? value.map(snake)
            : value && typeof value === "object"
              ? Object.fromEntries(
                  Object.entries(value).map(([key, item]) => [
                    key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
                    snake(item),
                  ]),
                )
              : value;
        response.writeHead(
          reply.status ?? (reply.error ? 409 : method === "POST" ? 201 : 200),
          { "x-drts-candidate-sha": this.sha },
        );
        response.end(
          reply.raw ??
            JSON.stringify(
              reply.error
                ? { error: { code: reply.error, message: "fake refusal" } }
                : { data: snake(reply.data ?? {}) },
            ),
        );
      });
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, "127.0.0.1", resolve),
    );
  }

  async stop() {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  readonly fetcher = ((input: URL, init: RequestInit) => {
    const role = Object.entries(ORIGINS).find(
      ([, value]) => value === input.origin,
    )![0];
    const { port } = this.server!.address() as AddressInfo;
    return fetch(`http://127.0.0.1:${port}${input.pathname}${input.search}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        "x-fake-role": role,
      },
    });
  }) as unknown as typeof fetch;

  private issue(identity: Data): Data {
    const token = `fake-session-${randomUUID()}`;
    this.sessions.set(token, {
      active: true,
      identity: { ...identity, sessionId: `session-${randomUUID()}` },
    });
    return { token, accessToken: token };
  }

  private async settings(key: string, bytes: Buffer): Promise<Reply | null> {
    if (this.refuse?.test(key))
      return { status: 403, error: "AUTH_SCOPE_DENIED" };
    const [products, areas] = [this.productApi, this.areaApi];
    const body = () => JSON.parse(bytes.toString());
    const routes: [RegExp, (id: string) => unknown][] = [
      [
        /^GET \/api\/admin\/service-products$/,
        () => products.listServiceProducts(),
      ],
      [
        /^POST \/api\/admin\/service-products$/,
        () => products.createServiceProduct(body()),
      ],
      [
        /^PUT \/api\/admin\/service-products\/([^/]+)$/,
        (id) => products.updateServiceProduct(id, body()),
      ],
      [/^GET \/api\/service-area\/definitions$/, () => areas.listDefinitions()],
      [
        /^POST \/api\/service-area\/evaluate$/,
        () => areas.evaluateServiceArea(body()),
      ],
      [
        /^POST \/api\/service-area\/admin\/service-areas$/,
        () => areas.createServiceArea(body(), null),
      ],
      [
        /^POST \/api\/service-area\/admin\/service-areas\/([^/]+)\/publish$/,
        (id) => areas.publishServiceArea(id, body(), null),
      ],
      [
        /^POST \/api\/service-area\/admin\/service-areas\/([^/]+)\/retire$/,
        (id) => areas.retireServiceArea(id, body(), null),
      ],
      [
        /^POST \/api\/geo\/route$/,
        () => {
          const { origin, destination, airportTransfer } = body();
          return {
            data: {
              serviceAreaEvaluation:
                this.areaService.evaluateAirportTransferRoute({
                  ...airportTransfer,
                  pickup: origin,
                  dropoff: destination,
                }),
            },
          };
        },
      ],
    ];
    const route = routes.find(([pattern]) => pattern.test(key));
    if (!route) return null;
    try {
      const { data } = (await route[1](key.match(route[0])![1]!)) as {
        data: Data;
      };
      if (!this.serviceable && /evaluate|route/.test(key))
        (data.serviceAreaEvaluation ?? data).decision = "not_serviceable";
      return { data };
    } catch (error) {
      if (!(error instanceof ApiRequestError)) throw error;
      return { status: error.getStatus(), error: error.code };
    }
  }

  private answer(
    role: string,
    method: string,
    url: string,
    headers: Data,
    bytes: Buffer,
  ): Reply {
    const path = url.split("?")[0]!;
    const body = (() => {
      try {
        return JSON.parse(bytes.toString() || "{}") as Data;
      } catch {
        return {};
      }
    })();
    const bearer = String(headers.authorization ?? "").replace("Bearer ", "");
    const session = this.sessions.get(bearer);
    if (path.startsWith("/api/driver/") && !(session?.endsAt > Date.now()))
      return { status: 401, error: "TOKEN_EXPIRED" };
    // The API replaces both credentials and refuses the previous ones.
    const driverSession = (device: Data) => {
      const issued = this.issue({ realm: "driver", actorId: device.driverId });
      this.sessions.get(issued.token)!.endsAt = Date.now() + 15 * 60_000;
      device.token = issued.token;
      device.refreshToken = `fake-refresh-${randomUUID()}`;
      return {
        ...issued,
        refreshToken: device.refreshToken,
        bindingId: device.bindingId,
      };
    };
    const on = (verb: string, pattern: RegExp) =>
      method === verb ? path.match(pattern) : null;
    let m: RegExpMatchArray | null;

    if (on("POST", /^\/control-plane-proxy\/auth\/token$/))
      return {
        data: this.issue(
          role === "admin"
            ? { realm: "platform", actorType: "platform_admin" }
            : { realm: "ops", actorType: "ops_user" },
        ),
      };
    if (
      (m = on("POST", /^\/control-plane-proxy\/orders\/([^/]+)\/dispatch$/))
    ) {
      this.dispatches += 1;
      if (this.dispatches === this.failDispatchAt)
        return { error: "NO_ELIGIBLE_SUPPLY" };
      this.orders.get(m[1]!)!.status = "assigned";
      return { data: { dispatchJobId: `job-${m[1]}` } };
    }
    if (on("POST", /^\/api\/auth\/token$/))
      return {
        data: this.issue({
          realm: "tenant",
          actorType: headers["x-actor-type"],
          tenantId: headers["x-tenant-id"],
        }),
      };
    if (on("GET", /^\/api\/auth\/session$/))
      return session?.active
        ? { data: session }
        : { status: 401, error: "SESSION_REVOKED" };
    if (on("POST", /^\/api\/auth\/sessions\/revoke$/)) {
      session!.active = false;
      return {};
    }
    if (on("GET", /^\/api\/platform-admin\/multi-taxi\/fare-versions$/))
      return { data: { items: this.tariffs } };
    if (on("GET", /^\/api\/geo\/health$/))
      return { data: { mode: this.mapMode, failClosed: false } };
    if (on("GET", /^\/api\/geo\/search$/))
      return {
        data: {
          candidates: [
            { location: url.includes("airport") ? AIRPORT : TAIPEI },
          ],
        },
      };
    if (on("POST", /^\/api\/identity\/step-up-proofs$/)) {
      const actionId = (
        [
          [/partner-entries$/, "platform:partner-entries:create"],
          [/deactivate$/, "platform:partner-entries:deactivate"],
          [/issue$/, "platform:partner-credentials:issue"],
          [/revoke$/, "platform:partner-credentials:revoke"],
          [/approve$/, "platform:regulatory-exclusivities:approve"],
        ] as const
      ).find(([pattern]) => pattern.test(body.path))![1];
      return {
        data: {
          required: true,
          actionId,
          stepUpReference: `step-up:${body.path}`,
        },
      };
    }
    const proven =
      headers["x-drts-step-up-reference"] === `step-up:${path}` ||
      !/(partner-entries|credentials\/issue|revoke|deactivate|approve)$/.test(
        path,
      ) ||
      path.includes("supply-review") ||
      path.includes("driver/device");
    if (method === "POST" && !proven)
      return { status: 403, error: "STEP_UP_REQUIRED" };
    const ENTRIES = "/api/platform-admin/partner-entries";
    if (path === ENTRIES) {
      if (method === "GET") return { data: { items: this.entries } };
      const entry = {
        ...body,
        partnerId: body.fleetPartnerId ?? `partner-${body.entrySlug}`,
      };
      this.entries.push(entry);
      return { data: entry };
    }
    if ((m = on("POST", /partner-entries\/([^/]+)\/credentials\/issue$/))) {
      const credential = {
        keyId: `key-${randomUUID()}`,
        entrySlug: m[1],
        status: "active",
        expiresAt: body.expiresAt,
      };
      this.credentials.push(credential);
      return {
        data: { credential, plaintextKey: `fake-api-key-${randomUUID()}` },
      };
    }
    if ((m = on("GET", /partner-entries\/([^/]+)\/credentials$/)))
      return {
        data: {
          items: this.credentials.filter((item) => item.entrySlug === m![1]),
        },
      };
    if ((m = on("POST", /credentials\/([^/]+)\/revoke$/))) {
      this.credentials.find((item) => item.keyId === m![1])!.status = "revoked";
      return {};
    }
    if ((m = on("POST", /partner-entries\/([^/]+)\/deactivate$/))) {
      const entry = this.entries.find((item) => item.entrySlug === m![1])!;
      Object.assign(entry, { status: "inactive", activeFlag: false });
      return {};
    }
    if (on("POST", /^\/api\/admin\/fleet-partners$/))
      return { data: { ...body, fleetPartnerId: `fleet-${randomUUID()}` } };
    if ((m = on("GET", /^\/api\/admin\/fleet-partners\/([^/]+)\/drivers$/)))
      return {
        data: {
          items: this.affiliations.filter(
            (item) => item.fleetPartnerId === m![1],
          ),
        },
      };
    if (
      (m = on("POST", /^\/api\/admin\/drivers\/([^/]+)\/fleet-affiliations$/))
    ) {
      this.affiliations.push({ ...body, driverId: m[1] });
      return {};
    }
    if (on("POST", /^\/api\/auth\/partner\/bootstrap-session$/))
      return {
        data: {
          ...this.issue({ realm: "partner" }),
          partnerEntry: this.entries.find(
            (item) => item.entrySlug === body.entrySlug,
          ),
        },
      };
    if (
      (m = on(
        "POST",
        /^\/api\/fleet-partner\/supply-submissions\/(drivers|vehicles)$/,
      ))
    ) {
      if (m[1] === "drivers") this.driverBodies.push(body);
      const submission = {
        ...body,
        kind: m[1],
        submissionId: `submission-${randomUUID()}`,
        fleetPartnerId: headers["x-fleet-partner-id"],
        revisionNo: 1,
        status: "draft",
      };
      this.submissions.set(submission.submissionId, submission);
      return { data: { submission } };
    }
    if ((m = path.match(/(submission-[a-f0-9-]+)(?:\/(.*))?$/))) {
      const submission = this.submissions.get(m[1]!)!;
      const rest = m[2] ?? "";
      if (rest === "documents/upload-url")
        return {
          data: {
            uploadUrl: `/api/uploads/${submission.submissionId}/file?signature=fake`,
            objectKey: `object-${randomUUID()}`,
          },
        };
      if (rest === "file") {
        this.files.set(submission.submissionId, bytes);
        return { data: { scanState: "clean" } };
      }
      if (rest === "documents/confirm") {
        submission.revisionNo += 1;
        expect(body.checksumSha256).toBe(
          createHash("sha256")
            .update(this.files.get(submission.submissionId)!)
            .digest("hex"),
        );
        return { data: { documentId: "document-1" } };
      }
      if (rest.endsWith("download"))
        return { raw: this.files.get(submission.submissionId)! };
      if (rest === "approve") {
        submission.status = "approved";
        if (submission.kind === "drivers") {
          submission.canonicalDriverId = `driver-${randomUUID()}`;
          if (this.approvalCreatesAffiliation)
            this.affiliations.push({
              driverId: submission.canonicalDriverId,
              fleetPartnerId: submission.fleetPartnerId,
              affiliationType: "contracted_under",
              effectiveFrom: new Date().toISOString(),
              effectiveUntil: null,
            });
        } else
          Object.assign(submission, {
            canonicalVehicleId: `vehicle-${randomUUID()}`,
            canonicalContractId: "contract",
            canonicalPolicyId: "policy",
          });
      }
      return { data: { submission } };
    }
    if ((m = on("POST", /drivers\/([^/]+)\/work-state$/))) {
      this.workStates.set(m[1]!, body.workState);
      return {};
    }
    if (on("POST", /\/exclusivities\/[^/]+\/(submit-review|approve)$/))
      return {};
    if ((m = on("GET", /readiness\/(drivers|vehicles)\/([^/]+)$/))) {
      const affiliated =
        m[1] === "vehicles" ||
        this.affiliations.some((item) => item.driverId === m![2]);
      return {
        data: {
          state: affiliated ? "ready" : "blocked",
          reasonCodes: affiliated ? [] : ["FLEET_AFFILIATION_MISSING"],
        },
      };
    }
    if (on("POST", /^\/api\/auth\/driver\/device\/invite$/)) {
      const activationToken = `fake-activation-${randomUUID()}`;
      this.devices.push({ driverId: body.driverId, activationToken });
      return { data: { activationToken } };
    }
    if (on("POST", /^\/api\/auth\/driver\/device\/register$/)) {
      const device = this.devices.find(
        (item) => item.activationToken === body.activationToken,
      )!;
      Object.assign(device, {
        bindingId: `binding-${randomUUID()}`,
        profile: {
          driverId: device.driverId,
          updatedAt: "2026-12-25T00:00:00Z",
        },
      });
      return { data: driverSession(device) };
    }
    if (on("POST", /^\/api\/auth\/driver\/device\/refresh$/)) {
      const device = this.devices.find(
        (item) => item.refreshToken === body.refreshToken && !item.revoked,
      );
      return device
        ? { data: driverSession(device) }
        : { status: 401, error: "DRIVER_DEVICE_REFRESH_INVALID" };
    }
    if (on("POST", /^\/api\/auth\/driver\/device\/invite\/revoke$/)) {
      const device = this.devices.find(
        (item) => item.activationToken === body.activationToken,
      )!;
      device.revoked = true;
      if (device.token) this.sessions.get(device.token)!.active = false;
      return { data: { revoked: true } };
    }
    if (path === "/api/driver/profile") {
      const { profile } = this.devices.find((item) => item.token === bearer)!;
      return { data: Object.assign(profile, body) };
    }
    if (on("POST", /^\/api\/partner\/ingress\/handoff$/))
      return {
        data: {
          ...this.issue({ realm: "partner" }),
          identity: {
            realm: "partner",
            actorType: "referral_passenger",
            tenantId: TENANT,
            partnerEntrySlug: body.entrySlug,
          },
        },
      };
    if (on("GET", /^\/api\/partner\/bookings$/)) {
      const items = [...this.orders.values()];
      return {
        data: {
          items,
          pagination: { totalPages: 1, totalItems: items.length },
        },
      };
    }
    if ((m = path.match(/^\/api\/partner\/(orders|bookings)\/([^/]+)/)))
      return {
        data: [...this.orders.values()].find(
          (item) =>
            item[m![1] === "orders" ? "orderId" : "bookingId"] === m![2],
        ),
      };
    if (on("POST", /^\/api\/driver\/location-heartbeats\/batch$/))
      return {
        data: {
          items: (body.items as Data[]).map(({ eventId }) => ({
            eventId,
            accepted: true,
            currentLocationUpdated: true,
          })),
        },
      };
    if ((m = path.match(/^\/api\/driver\/tasks\/([^/]+)(?:\/(.*))?$/))) {
      const task = this.tasks.get(m[1]!)!;
      if (m[2] === "start") task.status = "on_trip";
      const waypoint = (task.waypoints as Data[]).find(
        ({ sequence }) => sequence === body.waypointSequence,
      );
      if (waypoint && m[2] === "arrived_pickup")
        waypoint.arrivedAt = body.arrivedAt;
      if (waypoint && m[2] === "depart") waypoint.departedAt = body.departedAt;
      return { data: task };
    }
    if ((m = path.match(/^\/api\/orders\/([^/]+)(\/cancel)?$/))) {
      const order = this.orders.get(m[1]!)!;
      if (m[2]) order.status = "cancelled";
      return { data: order };
    }
    return { status: 404, error: "FAKE_ROUTE_MISSING" };
  }
}

let fake: FakeSharedDev;
let guard: SecretGuard;
const masked: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
async function start(overrides: Partial<FakeSharedDev> = {}) {
  fake = Object.assign(new FakeSharedDev(), overrides);
  await fake.start();
  cleanups.push(() => fake.stop());
  masked.length = 0;
  guard = new SecretGuard((value) => masked.push(value));
  return new SharedDevClient(ORIGINS, SHA, ID_TOKENS, {
    secrets: guard,
    fetcher: fake.fetcher,
  });
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const stopOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(JourneyStop);
  return error as JourneyStop;
};
const memoryLedger = () =>
  new LedgerStore(emptyLedger("sim-run", TENANT), null);
const writes = () =>
  fake.calls.filter(
    ({ method, path }) =>
      method !== "GET" && !/auth\/token|geo\/route|evaluate/.test(path),
  );

const RUN_ID = "51843935205-1-abcdef12";
const prepare = async (
  client: SharedDevClient,
  leadMinutes = 1,
  ledger = memoryLedger(),
) =>
  requirePrerequisites(
    client,
    ledger,
    await openSession(client, ledger, "admin"),
    { runId: RUN_ID, leadMinutes },
  );

describe("prerequisites that this run cannot add", () => {
  const check = prepare;

  it("accepts the existing configuration without one write", async () => {
    const client = await start();
    await expect(check(client)).resolves.toMatchObject({
      airportBillingMode: "partner_settlement",
      mapProviderMode: "google",
      airportAreaCode: "SIM-TPE",
      airportAreaVersion: 3,
      points: { city: TAIPEI, airport: AIRPORT },
      leadMinutes: 1,
    });
    expect(writes()).toEqual([]);
    expect(
      fake.calls.some(({ path }) => path.includes("admin/service-a")),
    ).toBe(false);
  });

  it("accepts the API's own airport default at the published tariff", async () => {
    const client = await start();
    fake.products.shift();
    await expect(check(client)).resolves.toMatchObject({
      airportBillingMode: "fixed_fare",
    });
  });

  it("stops on a disabled service product and names every missing setting", async () => {
    const client = await start();
    fake.products[0]!.active = false;
    fake.products.splice(1, 1);
    fake.areas = [];
    const stop = await stopOf(check(client, 15));
    expect(stop.code).toBe("PREREQUISITE_MISSING");
    expect(stop.facts.missing).toEqual([
      "BOOKING_LEAD_TIME_TOO_LONG",
      "SERVICE_PRODUCT_NOT_ACTIVE:credit_card_airport_transfer",
      "SERVICE_PRODUCT_NOT_ACTIVE:travel_agency_transfer",
      "AIRPORT_AREA_NOT_CONFIGURED",
      "AIRPORT_CITY_AREA_NOT_CONFIGURED",
    ]);
    // Nothing is added for a run that cannot start.
    expect(writes()).toEqual([]);
  });

  it("stops on a lead time that is not a number", async () => {
    const stop = await stopOf(check(await start(), Number("one")));
    expect(stop.facts.missing).toEqual(["BOOKING_LEAD_TIME_TOO_LONG"]);
  });

  it.each<[string, () => void, string[]]>([
    [
      "a product for immediate trips",
      () => {
        fake.products[0]!.timing = "realtime";
      },
      ["SERVICE_PRODUCT_NOT_ACTIVE:credit_card_airport_transfer"],
    ],
    [
      "two records of one product",
      () => {
        fake.products.push(fake.products[0]!);
      },
      ["SERVICE_PRODUCT_NOT_ACTIVE:credit_card_airport_transfer"],
    ],
    [
      "tariff billing without a tariff",
      () => {
        fake.products[0]!.defaultBillingMode = "fixed_fare";
        fake.tariffs = [{ status: "filed" }, { status: "retired" }];
      },
      ["AIRPORT_TARIFF_NOT_PUBLISHED"],
    ],
    [
      "a tariff that ends within the run",
      () => {
        fake.products.shift();
        fake.tariffs[0]!.effectiveUntil = new Date(
          Date.now() + 30 * 60_000,
        ).toISOString();
      },
      ["AIRPORT_TARIFF_NOT_PUBLISHED"],
    ],
    [
      "no map provider",
      () => {
        fake.mapMode = "disabled";
      },
      ["MAP_PROVIDER_UNAVAILABLE"],
    ],
    [
      "a map provider that refuses every route",
      () => {
        fake.tamper = (route, reply) => {
          if (route.endsWith("/geo/health")) reply.data.failClosed = true;
        };
      },
      ["MAP_PROVIDER_UNAVAILABLE"],
    ],
    // The city is looked up first, then the airport.
    ...[1, 2].map((nth): [string, () => void, string[]] => [
      `address ${nth} unknown to the map`,
      () => {
        let searches = 0;
        fake.tamper = (route, reply) => {
          if (route.endsWith("/geo/search") && (searches += 1) === nth)
            reply.data.candidates = [];
        };
      },
      ["AIRPORT_ADDRESS_NOT_FOUND"],
    ]),
    [
      "routes outside the area",
      () => {
        fake.serviceable = false;
      },
      [
        "AIRPORT_ROUTE_NOT_SERVICEABLE:pickup",
        "AIRPORT_ROUTE_NOT_SERVICEABLE:dropoff",
        "TRAVEL_ROUTE_NOT_SERVICEABLE",
      ],
    ],
  ])("stops on %s", async (_name, change, missing) => {
    const client = await start();
    change();
    expect((await stopOf(check(client))).facts.missing).toEqual(missing);
    expect(writes()).toEqual([]);
  });
});

describe("prerequisites that this run adds and takes back", () => {
  const lacking = async () => {
    const client = await start();
    // Shared dev in run 51843935205: no Travel record, only the API's areas.
    fake.products.pop();
    fake.areas = fake.seededAreas;
    return client;
  };
  const snapshot = () =>
    structuredClone({ products: fake.products, areas: fake.areas });
  const own = () =>
    fake.areas.filter(({ areaCode }) => areaCode.startsWith("SIM_NONCORE_"));
  const travel = () =>
    fake.products.find(
      (item) => item.serviceProductType === "travel_agency_transfer",
    );
  const written = () =>
    writes().map(
      ({ method, path }) =>
        `${method} ${routeOf(path).replace(/^.*(service-)/, "$1")}`,
    );
  const ADD_AREA = ["POST service-areas", "POST service-areas/:id/publish"];

  it("fills in what shared dev lacked in run 51843935205", async () => {
    const client = await lacking();
    const before = snapshot();
    const ledger = memoryLedger();
    const from = Date.now();
    await expect(prepare(client, 1, ledger)).resolves.toMatchObject({
      airportAreaCode: `SIM_NONCORE_AIRPORT_${RUN_ID.toUpperCase()}`,
      points: { city: TAIPEI, airport: AIRPORT },
    });
    expect(written()).toEqual([
      "POST service-products",
      ...ADD_AREA,
      ...ADD_AREA,
    ]);
    expect(travel()).toMatchObject({
      displayName: "SIM shared dev travel_agency_transfer",
      description: `SIM shared dev acceptance ${RUN_ID}`,
      active: true,
      timing: "reservation",
      defaultBillingMode: "partner_settlement",
    });
    expect(own()).toHaveLength(2);
    for (const area of own()) {
      expect(area).toMatchObject({
        status: "active",
        serviceProductTypes: ["credit_card_airport_transfer"],
        metadata: { source: "shared-dev-noncore-journey-SIM", fixture: true },
      });
      expect(area.areaCode).toContain(RUN_ID.toUpperCase());
      expect(area.displayName).toMatch(/^SIM /);
      const [start, end] = [
        Date.parse(area.effectiveFrom),
        Date.parse(area.effectiveUntil),
      ];
      expect(end - start).toBeLessThanOrEqual(2 * 3_600_000);
      expect(end).toBeGreaterThan(from + 61 * 60_000);
    }
    // Everything that was there is still the same.
    const now = snapshot();
    expect(now.products).toEqual(expect.arrayContaining(before.products));
    expect(now.areas).toEqual(expect.arrayContaining(before.areas));

    // The whole check ran once more after the last write.
    const paths = fake.calls.map(({ method, path }) => `${method} ${path}`);
    const last = Math.max(
      ...paths.map((path, index) => (path.endsWith("/publish") ? index : -1)),
    );
    for (const read of [
      "GET /api/admin/service-products",
      "GET /api/geo/health",
      "GET /api/service-area/definitions",
      "POST /api/geo/route",
    ])
      expect(paths.lastIndexOf(read)).toBeGreaterThan(last);

    const cleanup = await runCleanup(client, ledger);
    expect(cleanup.steps.filter((step) => step.code)).toEqual([]);
    expect(cleanup.result).toBe("clean");
    expect(own().map(({ status }) => status)).toEqual(["retired", "retired"]);
    expect(travel()!.active).toBe(false);
    expect(
      cleanup.settings.map(({ kind, action, before, restored }) => ({
        kind,
        action,
        before,
        restored,
      })),
    ).toEqual(
      ["service_product", "service_area", "service_area"].map((kind) => ({
        kind,
        action: "created",
        before: null,
        restored: true,
      })),
    );
    // Read back after the restore, with a word on the record that stays.
    const [product, ...areas] = cleanup.settings;
    expect(product).toMatchObject({
      during: { active: true, serviceProductId: travel()!.serviceProductId },
      readback: { active: false, serviceProductId: travel()!.serviceProductId },
      remains: expect.stringContaining("已停用並留下"),
    });
    for (const { readback, remains } of areas) {
      expect(readback!.status).toBe("retired");
      expect(remains).toContain("已收回並留下");
    }
    expect(guard.findings(JSON.stringify(cleanup))).toEqual([]);
  });

  it("enables a disabled record and puts back exactly its former values", async () => {
    const client = await start();
    Object.assign(travel()!, { active: false, timing: "realtime" });
    const before = structuredClone(travel()!);
    const ledger = memoryLedger();
    await prepare(client, 1, ledger);
    expect(written()).toEqual(["PUT service-products/:id"]);
    expect(travel()).toMatchObject({ active: true, timing: "reservation" });
    const cleanup = await runCleanup(client, ledger);
    expect(cleanup.result).toBe("clean");
    expect(travel()).toEqual({
      ...before,
      updatedAt: expect.any(String),
    });
    expect(cleanup.settings).toEqual([
      expect.objectContaining({
        ref: "travel_agency_transfer",
        action: "enabled",
        before,
        restored: true,
        readback: travel(),
        remains: null,
      }),
    ]);
  });

  it.each<[string, () => void, string[]]>([
    [
      "a disabled airport product",
      () => (fake.products[0]!.active = false),
      ["PUT service-products/:id"],
    ],
    ["an airport area", () => fake.areas.shift(), ADD_AREA],
    ["a city area", () => fake.areas.pop(), ADD_AREA],
    [
      "an airport area with an airport code",
      () => (fake.areas[0]!.metadata = {}),
      ADD_AREA,
    ],
    [
      "an airport area at this airport",
      () => (fake.areas[0]!.geometry.center = { lat: 22.57, lng: 120.35 }),
      ADD_AREA,
    ],
    [
      "an airport area that has not ended",
      () => (fake.areas[0]!.effectiveUntil = "2026-02-01T00:00:00.000Z"),
      ADD_AREA,
    ],
    [
      "an airport area that lasts as long as the run",
      () =>
        (fake.areas[0]!.effectiveUntil = new Date(
          Date.now() + 30 * 60_000,
        ).toISOString()),
      ADD_AREA,
    ],
  ])("adds only %s when that is all it lacks", async (_name, change, adds) => {
    const client = await start();
    change();
    const before = snapshot();
    const ledger = memoryLedger();
    await prepare(client, 1, ledger);
    expect(written()).toEqual(adds);
    expect((await runCleanup(client, ledger)).result).toBe("clean");
    const { products, areas } = snapshot();
    expect(areas).toEqual(expect.arrayContaining(before.areas));
    const untimed = (item: Data) => ({ ...item, updatedAt: null });
    expect(products.map(untimed)).toEqual(before.products.map(untimed));
  });

  it("leaves a product that somebody else enables first", async () => {
    const client = await start();
    travel()!.active = false;
    let lists = 0;
    fake.tamper = (route) => {
      // Between the check and the write.
      if (route === "GET /api/admin/service-products" && (lists += 1) === 1)
        travel()!.active = true;
    };
    const ledger = memoryLedger();
    await prepare(client, 1, ledger);
    expect(writes()).toEqual([]);
    expect(ledger.state.products).toEqual([]);
  });

  it("stops, and can take everything back, when a setting is missing after all", async () => {
    const client = await lacking();
    fake.tamper = (route, reply) => {
      if (route === "POST /api/geo/route")
        reply.data.serviceAreaEvaluation.decision = "not_serviceable";
    };
    const ledger = memoryLedger();
    const stop = await stopOf(prepare(client, 1, ledger));
    expect(stop.code).toBe("PREREQUISITE_MISSING");
    expect(stop.facts).toEqual({
      stage: "prerequisites after adding settings",
      missing: [
        "AIRPORT_ROUTE_NOT_SERVICEABLE:pickup",
        "AIRPORT_ROUTE_NOT_SERVICEABLE:dropoff",
      ],
    });
    expect((await runCleanup(client, ledger)).result).toBe("clean");
    expect(own().map(({ status }) => status)).toEqual(["retired", "retired"]);
    expect(travel()!.active).toBe(false);
  });

  it.each([
    ["POST /api/admin/service-products", /^POST .*service-products$/],
    ["POST /api/service-area/admin/service-areas", /^POST .*service-areas$/],
    [
      "POST /api/service-area/admin/service-areas/:id/publish",
      /^POST .*\/publish$/,
    ],
  ])("stops with the answer when %s is refused", async (route, refuse) => {
    const client = await lacking();
    fake.refuse = refuse;
    const ledger = memoryLedger();
    const stop = await stopOf(prepare(client, 1, ledger));
    expect(stop.code).toBe("REQUEST_REFUSED");
    expect(stop.facts).toEqual({
      stage: route.replace(" ", " api:"),
      status: 403,
      apiCode: "AUTH_SCOPE_DENIED",
    });
    const cleanup = await runCleanup(client, ledger);
    expect(cleanup.result).toBe("clean");
    expect(cleanup.settings.every((item) => item.restored)).toBe(true);
    expect(own().filter(({ status }) => status !== "retired")).toEqual([]);
    expect(travel()?.active ?? false).toBe(false);
  });

  it.each<[string, RegExp, (data: Data) => unknown]>([
    ["PRODUCT_NOT_SAVED", /^POST .*products$/, (d) => delete d.resourceId],
    [
      "PRODUCT_READBACK_MISMATCH",
      /^GET .*products$/,
      (d) => {
        const saved = d.items.find(
          (item: Data) => item.serviceProductType === "travel_agency_transfer",
        );
        if (saved) saved.defaultBillingMode = "fixed_fare";
      },
    ],
    ["AREA_NOT_CREATED", /^POST .*areas$/, (d) => delete d.serviceArea],
    [
      "AREA_READBACK_MISMATCH",
      /^GET .*definitions$/,
      (d) => {
        for (const area of d.serviceAreas) area.effectiveUntil = null;
      },
    ],
  ])("stops with %s after a wrong answer", async (code, route, change) => {
    const client = await lacking();
    const ledger = memoryLedger();
    fake.tamper = (path, reply) => {
      if (route.test(path)) change(reply.data);
    };
    expect((await stopOf(prepare(client, 1, ledger))).code).toBe(code);
    fake.tamper = null;
    expect((await runCleanup(client, ledger)).result).toBe("clean");
    expect(own().filter(({ status }) => status !== "retired")).toEqual([]);
    expect(travel()?.active ?? false).toBe(false);
  });

  // A new product takes one write and each area two. Each is lost once before
  // and once after it took effect. The later process has only the file.
  it.each(
    [1, 2, 3, 4, 5].flatMap((nth) =>
      (["request", "answer"] as const).map((lost) => [nth, lost] as const),
    ),
  )(
    "takes back a run killed at write %i with its %s lost",
    async (nth, lost) => {
      await lacking();
      const directory = await mkdtemp(join(tmpdir(), "noncore-settings-"));
      cleanups.push(() => rm(directory, { recursive: true }));
      const path = join(directory, "ledger.json");
      let sent = 0;
      let ids: (string | null)[] = [];
      const killed = new SharedDevClient(ORIGINS, SHA, ID_TOKENS, {
        secrets: guard,
        fetcher: (async (input: URL, init: RequestInit) => {
          const write = /admin\/service-/.test(input.pathname);
          if (write && init.method !== "GET" && (sent += 1) === nth) {
            const { state } = (await LedgerStore.load(path))!;
            ids = [
              ...state.products.map((item) => item.serviceProductId),
              ...state.areas.map((item) => item.serviceAreaId),
            ];
            if (lost === "answer") await fake.fetcher(input, init);
            throw new TypeError("killed");
          }
          return fake.fetcher(input, init);
        }) as unknown as typeof fetch,
      });
      const stop = await stopOf(
        prepare(killed, 1, new LedgerStore(emptyLedger(RUN_ID, TENANT), path)),
      );
      expect(stop.code).toBe("REQUEST_FAILED");
      // On disk when the request left: its own plan and every id known so far.
      expect(ids).toHaveLength([1, 2, 2, 3, 3][nth - 1]!);
      expect(ids.filter(Boolean)).toHaveLength([0, 1, 2, 2, 3][nth - 1]!);
      const cleanup = await runCleanup(
        new SharedDevClient(ORIGINS, null, ID_TOKENS, {
          secrets: guard,
          fetcher: fake.fetcher,
        }),
        (await LedgerStore.load(path))!,
      );
      expect(cleanup.steps.filter((step) => step.code)).toEqual([]);
      expect(cleanup.settings.every((item) => item.restored)).toBe(true);
      expect(own().filter(({ status }) => status !== "retired")).toEqual([]);
      expect(travel()?.active ?? false).toBe(false);
    },
  );
});

describe("one version, bounded and quiet HTTP", () => {
  it("stops when the deployed version changes midway", async () => {
    const client = await start();
    const admin = await openSession(client, memoryLedger(), "admin");
    fake.sha = OTHER_SHA;
    const stop = await stopOf(
      requirePrerequisites(client, memoryLedger(), admin, {
        runId: RUN_ID,
        leadMinutes: 1,
      }),
    );
    expect(stop.code).toBe("RUNTIME_SHA_CHANGED");
    expect(stop.message).not.toContain(OTHER_SHA);
  });

  it("stops on an answer without a version", async () => {
    const client = await start({ sha: "" });
    expect(
      (await stopOf(openSession(client, memoryLedger(), "ops"))).code,
    ).toBe("RUNTIME_SHA_MISSING");
  });

  it("ends a request that never answers", async () => {
    const client = await start({ hangOn: "/api/geo/health" });
    const stop = await stopOf(
      client.call("api", "/api/geo/health", { timeoutMs: 150 }),
    );
    expect(stop.code).toBe("REQUEST_TIMEOUT");
    expect(stop.facts.stage).toBe("GET api:/api/geo/health");
  });

  it("reports a refusal without its message, ids or credentials", async () => {
    const client = await start();
    const stop = await stopOf(
      client.call("api", `/api/unknown/${randomUUID()}?key=fake-secret`, {
        bearer: "fake-bearer-value",
      }),
    );
    expect(stop.message).toBe(
      "REQUEST_REFUSED GET api:/api/unknown/:id HTTP 404 FAKE_ROUTE_MISSING",
    );
  });

  it("sends each credential to its own site only", async () => {
    const client = await start();
    expect(client.headersFor("ops", "session")).toEqual({
      "X-Serverless-Authorization": `Bearer ${ID_TOKENS.ops}`,
      "x-drts-authorization": "Bearer session",
    });
    expect(client.headersFor("api", "session").Authorization).toBe(
      "Bearer session",
    );
    expect(
      (await stopOf(client.call("api", "//evil.example.test/steal"))).code,
    ).toBe("FOREIGN_ORIGIN_REFUSED");
    expect(fake.calls).toEqual([]);
  });

  it("stays below the API limits instead of being blocked", async () => {
    await start();
    let clock = 0;
    const slept: number[] = [];
    const client = new SharedDevClient(ORIGINS, SHA, ID_TOKENS, {
      secrets: guard,
      fetcher: fake.fetcher,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });
    for (let index = 0; index < 46; index += 1)
      await client.call("api", "/api/geo/health", { bearer: "one-session" });
    expect(slept).toEqual([60_500]);
    await client.call("api", "/api/geo/health", { bearer: "other-session" });
    expect(slept).toHaveLength(1);
  });

  it("removes identifiers from logged routes", () => {
    expect(routeOf(`/api/orders/${randomUUID()}/cancel?x=1`)).toBe(
      "/api/orders/:id/cancel",
    );
  });
});

describe("SIM supply", () => {
  it.each([
    ["approval creates the affiliation", true, "from_approval"],
    ["approval leaves it to Admin", false, "created_by_run"],
  ] as const)("is ready when %s", async (_name, automatic, expected) => {
    const client = await start({ approvalCreatesAffiliation: automatic });
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    const supply = new SupplyBuilder(client, ledger, admin, {
      runId: "sim-run",
      tenantId: TENANT,
    });
    const fleet = await supply.fleet();
    const pair = await supply.pair(fleet, "travel_agency_transfer");
    expect(pair.affiliation).toBe(expected);
    expect(fake.affiliations).toHaveLength(1);
    expect(
      fake.calls.filter(
        ({ method, path }) =>
          method === "POST" && path.endsWith("/fleet-affiliations"),
      ),
    ).toHaveLength(automatic ? 0 : 1);

    // Everything a person can see is labelled, and contacts reach nobody.
    expect(fake.entries[0]!.displayName).toMatch(/^SIM /);
    expect(pair.plateNo).toMatch(/^SIM-/);
    const [driver] = fake.driverBodies;
    expect(driver!.name).toMatch(/^SIM /);
    expect(() =>
      assertSafeOperationalDriverContactFixture(driver, "noncore"),
    ).not.toThrow();
    expect(masked).toContain(driver!.mobile);
    const [vehicle] = [...fake.submissions.values()].filter(
      (item) => item.kind === "vehicles",
    );
    expect(vehicle).toMatchObject({ plateNo: pair.plateNo, brand: "SIM" });
    expect(ledger.state.drivers).toEqual([{ driverId: pair.driverId }]);
  });

  it("refuses two affiliations of one driver", async () => {
    const client = await start({ approvalCreatesAffiliation: true });
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    const supply = new SupplyBuilder(client, ledger, admin, {
      runId: "sim-run",
      tenantId: TENANT,
    });
    const row = {
      driverId: "driver-1",
      fleetPartnerId: "fleet-1",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: null,
    };
    fake.affiliations.push(row, { ...row });
    expect(
      (await stopOf(supply.ensureAffiliation("fleet-1", "driver-1"))).code,
    ).toBe("AFFILIATION_NOT_UNIQUE");
  });

  it("bounds every issued key in time, in case cleanup never runs", async () => {
    const client = await start();
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    const supply = new SupplyBuilder(client, ledger, admin, {
      runId: "sim-run",
      tenantId: TENANT,
    });
    await supply.bookingEntry("airport");
    await supply.bookingEntry("travel");
    expect(fake.credentials).toHaveLength(2);
    for (const { expiresAt } of fake.credentials)
      expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(
        2 * 3_600_000,
      );
  });
});

describe("Driver credentials", () => {
  afterEach(() => void vi.useRealTimers());

  it("are renewed before they end, and the ledger keeps the newest", async () => {
    const client = await start();
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    vi.useFakeTimers({ toFake: ["Date"] });
    const device = new DriverDevice(client, ledger, admin, {
      driverId: "driver-1",
      vehicleId: "vehicle-1",
      plateNo: "SIM-1",
      affiliation: "from_approval",
    });
    await device.register();
    const first = { ...ledger.state.devices[0]! };
    const renewals = () =>
      fake.calls.filter(({ path }) => path.endsWith("/device/refresh")).length;
    await device.position(TAIPEI, "available");
    expect(renewals()).toBe(0);
    // The last vehicle of a tour waits longer than one token lasts.
    for (const expected of [1, 2]) {
      vi.setSystemTime(Date.now() + 16 * 60_000);
      await device.position(TAIPEI, "available");
      await device.position(TAIPEI, "available");
      expect(renewals()).toBe(expected);
    }
    const own = ledger.state.devices[0]!;
    expect(own.token).not.toBe(first.token);
    expect(own).toMatchObject({
      token: fake.devices[0]!.token,
      refreshToken: fake.devices[0]!.refreshToken,
    });
    for (const secret of [first, own])
      for (const value of [secret.token, secret.refreshToken])
        expect(masked).toContain(value);
  });
});

describe("answers that do not match the request", () => {
  /** Every HTTP step of one vehicle, in the order the journey takes them. */
  const walk = async (client: SharedDevClient) => {
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    await openSession(client, ledger, "tenant", {
      tenantId: TENANT,
      actorId: "fake-actor",
      assertion: "fake-google-assertion",
    });
    const supply = new SupplyBuilder(client, ledger, admin, {
      runId: "sim-run",
      tenantId: TENANT,
    });
    const fleet = await supply.fleet();
    const scope = await supply.bookingEntry("travel");
    const pair = await supply.pair(fleet, "travel_agency_transfer");
    const device = new DriverDevice(client, ledger, admin, pair);
    await device.register();
    await device.position(TAIPEI, "available");
    fake.tasks.set("task-1", {
      taskId: "task-1",
      driverId: pair.driverId,
      vehicleId: pair.vehicleId,
      status: "arrived_pickup",
      waypoints: [
        { sequence: 1, arrivedAt: null, departedAt: null },
        { sequence: 2, arrivedAt: null, departedAt: null },
      ],
    });
    await device.act("task-1", "start", {}, { status: "on_trip" });
    await device.visit("task-1", 1, "arrive");
    await device.visit("task-1", 1, "leave");
    fake.orders.set("order-1", { orderId: "order-1", bookingId: "booking-1" });
    const reader = new PartnerReader(client, scope, "SIM-rider", TENANT);
    await reader.read("booking-1", "order-1");
    return reader.bookings();
  };

  it("walks through while every answer matches", async () => {
    await expect(walk(await start())).resolves.toHaveLength(1);
  });

  const other = "somebody-else";
  const SUBMISSION = /^GET .*supply-submissions\/submission-[a-f0-9-]+$/;
  const TASK = /^GET .*tasks\/task-1$/;
  type Row = [string, RegExp, (reply: Reply) => unknown];
  it.each<Row>([
    ["RESPONSE_NOT_JSON", /auth\/token$/, (r) => (r.raw = Buffer.from("<p>"))],
    ["RESPONSE_NOT_JSON", /auth\/token$/, (r) => (r.raw = Buffer.from('"ok"'))],
    [
      "RESPONSE_TOO_LARGE",
      /auth\/token$/,
      (r) => (r.raw = Buffer.alloc(8 * 1024 * 1024 + 1)),
    ],
    ["SESSION_NOT_ISSUED", /auth\/token$/, ({ data }) => delete data.token],
    ["SESSION_NOT_ISSUED", /auth\/token$/, ({ data }) => (data.token = "")],
    ["SESSION_NOT_ISSUED", /auth\/token$/, ({ data }) => (data.token = 1)],
    ...[
      (data: Data) => (data.active = false),
      (data: Data) => delete data.identity,
      (data: Data) => (data.identity.realm = other),
      (data: Data) => (data.identity.actorType = other),
      (data: Data) => delete data.identity.sessionId,
      // Only the Tenant session has one.
      (data: Data) =>
        data.identity.tenantId && (data.identity.tenantId = other),
    ].map(
      (change) =>
        [
          "SESSION_IDENTITY_MISMATCH",
          /^GET .*auth\/session$/,
          ({ data }: Reply) => change(data),
        ] as Row,
    ),
    ["STEP_UP_NOT_ISSUED", /proofs$/, ({ data }) => (data.required = false)],
    ["STEP_UP_NOT_ISSUED", /proofs$/, ({ data }) => (data.actionId = other)],
    [
      "STEP_UP_NOT_ISSUED",
      /proofs$/,
      ({ data }) => delete data.stepUpReference,
    ],
    ["FLEET_NOT_CREATED", /fleet-partners$/, (r) => (r.data = {})],
    [
      "ENTRY_READBACK_MISMATCH",
      /partner-entries$/,
      ({ data }) => (data.entrySlug = other),
    ],
    [
      "ENTRY_READBACK_MISMATCH",
      /partner-entries$/,
      ({ data }) => (data.tenantId = other),
    ],
    ["CREDENTIAL_NOT_ISSUED", /issue$/, ({ data }) => delete data.plaintextKey],
    ["CREDENTIAL_NOT_ISSUED", /issue$/, ({ data }) => delete data.credential],
    [
      "FLEET_ENTRY_BINDING",
      /partner-entries$/,
      ({ data }) => (data.partnerId = other),
    ],
    [
      "FLEET_SESSION_BINDING",
      /bootstrap-session$/,
      ({ data }) => delete data.accessToken,
    ],
    [
      "FLEET_SESSION_BINDING",
      /bootstrap-session$/,
      ({ data }) => (data.partnerEntry.partnerId = other),
    ],
    ["SUBMISSION_NOT_CREATED", /submissions\/drivers$/, (r) => (r.data = {})],
    [
      "SUBMISSION_BINDING",
      SUBMISSION,
      ({ data }) => (data.submission.submissionId = other),
    ],
    [
      "SUBMISSION_BINDING",
      SUBMISSION,
      ({ data }) => (data.submission.fleetPartnerId = other),
    ],
    [
      "UPLOAD_ORIGIN_UNSUPPORTED",
      /upload-url$/,
      ({ data }) => (data.uploadUrl = "https://files.example.test/file"),
    ],
    ["DOCUMENT_NOT_CLEAN", /\/file$/, ({ data }) => (data.scanState = "held")],
    [
      "DOCUMENT_READBACK_MISMATCH",
      /download$/,
      (r) => (r.raw = Buffer.from("another file")),
    ],
    [
      "SUBMISSION_NOT_APPROVED",
      SUBMISSION,
      ({ data }) => (data.submission.status = "in_review"),
    ],
    [
      "DRIVER_NOT_REGISTERED",
      SUBMISSION,
      ({ data }) => delete data.submission.canonicalDriverId,
    ],
    ...["canonicalVehicleId", "canonicalContractId", "canonicalPolicyId"].map(
      (key) =>
        [
          "VEHICLE_NOT_REGISTERED",
          SUBMISSION,
          ({ data }: Reply) => delete data.submission[key],
        ] as Row,
    ),
    ["SUPPLY_NOT_READY", /readiness/, ({ data }) => (data.state = "blocked")],
    [
      "SUPPLY_NOT_READY",
      /readiness\/vehicles/,
      ({ data }) => (data.reasonCodes = ["DOCUMENT_EXPIRED"]),
    ],
    ["DEVICE_NOT_INVITED", /invite$/, (r) => (r.data = {})],
    ["DEVICE_NOT_REGISTERED", /register$/, ({ data }) => delete data.bindingId],
    [
      "DEVICE_NOT_REGISTERED",
      /register$/,
      ({ data }) => delete data.accessToken,
    ],
    [
      "DEVICE_NOT_REGISTERED",
      /register$/,
      ({ data }) => delete data.refreshToken,
    ],
    ...["driverId", "driverSurname", "updatedAt"].map(
      (key) =>
        [
          "DRIVER_PROFILE_READBACK",
          /^GET .*driver\/profile$/,
          ({ data }: Reply) => (data[key] = other),
        ] as Row,
    ),
    ["POSITION_NOT_ACCEPTED", /heartbeats/, ({ data }) => (data.items = [])],
    ...["accepted", "currentLocationUpdated"].map(
      (key) =>
        [
          "POSITION_NOT_ACCEPTED",
          /heartbeats/,
          ({ data }: Reply) => (data.items[0][key] = false),
        ] as Row,
    ),
    ...["taskId", "driverId", "vehicleId", "status"].map(
      (key) =>
        [
          "DRIVER_ACTION_READBACK",
          TASK,
          ({ data }: Reply) => (data[key] = other),
        ] as Row,
    ),
    [
      "DRIVER_ACTION_READBACK",
      /^POST .*start$/,
      ({ data }) => (data.status = "arrived_pickup"),
    ],
    [
      "WAYPOINT_READBACK",
      TASK,
      ({ data }) => (data.waypoints[1].arrivedAt = data.waypoints[0].arrivedAt),
    ],
    ...(
      [
        ["realm", other],
        ["actorType", other],
        ["tenantId", other],
        ["partnerEntrySlug", other],
      ] as const
    ).map(
      ([key, value]) =>
        [
          "PARTNER_SESSION_BINDING",
          /ingress\/handoff$/,
          ({ data }: Reply) => (data.identity[key] = value),
        ] as Row,
    ),
    ...["orders/order-1", "bookings/booking-1", "orders/order-1/receipt"].map(
      (path, index) =>
        [
          "PARTNER_READBACK_BINDING",
          new RegExp(`partner/${path}$`),
          ({ data }: Reply) =>
            (data[index === 1 ? "orderId" : "bookingId"] = other),
        ] as Row,
    ),
    [
      "BOOKING_LIST_INCOMPLETE",
      /partner\/bookings$/,
      ({ data }) => (data.pagination.totalItems = 2),
    ],
  ])("stops with %s after %s (%#)", async (code, route, change) => {
    const client = await start();
    fake.tamper = (path, reply) => {
      if (route.test(path)) change(reply);
    };
    expect((await stopOf(walk(client))).code).toBe(code);
  });

  it("needs a full version and a Tenant authority before the first request", async () => {
    const client = await start();
    expect(
      () =>
        new SharedDevClient(ORIGINS, SHA.slice(1), ID_TOKENS, {
          secrets: guard,
        }),
    ).toThrow("FULL_RUNTIME_SHA_REQUIRED");
    expect(
      (await stopOf(openSession(client, memoryLedger(), "tenant"))).code,
    ).toBe("TENANT_AUTHORITY_REQUIRED");
    expect(fake.calls).toEqual([]);
  });
});

describe("Travel tour", () => {
  const plan = buildGroupPlan(
    "sim-run",
    "2026-12-25T02:00:00.000Z",
    "2026-12-25T03:00:00.000Z",
    "0900000099",
  );

  it("is a plan the booking page accepts, with the declared shape", () => {
    expect(parsePartnerTravelPlan(JSON.stringify(plan))).toEqual(plan);
    const allocations = allocationsOf(plan);
    expect(allocations).toHaveLength(GROUP_SHAPE.vehicles);
    expect(new Set(allocations.map(({ legId }) => legId)).size).toBe(
      GROUP_SHAPE.legs,
    );
    expect(
      new Set(allocations.map(({ legId, batchId }) => `${legId}/${batchId}`))
        .size,
    ).toBe(GROUP_SHAPE.batches);
    expect(new Set(allocations.map(({ slot }) => slot)).size).toBe(
      GROUP_SHAPE.vehicles,
    );
  });

  it("keeps the last vehicle open until every other one has completed", async () => {
    const log: string[] = [];
    const allocations = allocationsOf(plan);
    const name = (slot: string) =>
      String(allocations.findIndex((item) => item.slot === slot) + 1);
    await runTravelGroup(allocations, {
      book: async ({ slot }) => void log.push(`book ${name(slot)}`),
      dispatch: async ({ slot }) => void log.push(`dispatch ${name(slot)}`),
      drive: async ({ slot }) => void log.push(`drive ${name(slot)}`),
      complete: async ({ slot }) => void log.push(`complete ${name(slot)}`),
      readGroup: async (stage, count) => void log.push(`${stage} ${count}`),
    });
    const every = (action: string) =>
      [1, 2, 3, 4, 5, 6].map((n) => `${action} ${n}`);
    expect(log).toEqual([
      ...every("book"),
      "all_booked_before_dispatch 0",
      ...every("dispatch"),
      ...[1, 2, 3, 4, 5].flatMap((n) => [
        `drive ${n}`,
        `complete ${n}`,
        `group_still_open ${n}`,
      ]),
      "drive 6",
      "last_vehicle_still_on_trip 5",
      "complete 6",
      "all_vehicles_completed 6",
    ]);
  });

  it("fails, names the slot and still cleans up when the second vehicle cannot be dispatched", async () => {
    const client = await start({ failDispatchAt: 2 });
    const directory = await mkdtemp(join(tmpdir(), "noncore-supply-"));
    cleanups.push(() => rm(directory, { recursive: true }));
    const ledgerPath = join(directory, "private", "ledger.json");
    const ledger = new LedgerStore(emptyLedger("sim-run", TENANT), ledgerPath);
    const admin = await openSession(client, ledger, "admin");
    const ops = await openSession(client, ledger, "ops");
    await openSession(client, ledger, "tenant", {
      tenantId: TENANT,
      actorId: "fake-actor",
      assertion: "fake-google-assertion",
    });
    const supply = new SupplyBuilder(client, ledger, admin, {
      runId: "sim-run",
      tenantId: TENANT,
    });
    const fleet = await supply.fleet();
    const scope = await supply.bookingEntry("travel");
    const pair = await supply.pair(fleet, "travel_agency_transfer");
    await new DriverDevice(client, ledger, admin, pair).register();
    await ledger.update((state) => {
      state.entries.at(-1)!.partnerUserRefs.push("SIM-rider");
    });

    const allocations = allocationsOf(plan);
    let completions = 0;
    const stop = await stopOf(
      runTravelGroup(allocations, {
        book: async () => {
          const orderId = `order-${randomUUID()}`;
          fake.orders.set(orderId, {
            orderId,
            bookingId: `booking-${orderId}`,
            partnerEntrySlug: scope.entrySlug,
            status: "created",
          });
          // The last page lost its answer: only the API knows this order.
          if (fake.orders.size < allocations.length)
            await ledger.update((state) => {
              state.orders.push({
                orderId,
                bookingId: `booking-${orderId}`,
                entrySlug: scope.entrySlug,
              });
            });
          return orderId;
        },
        dispatch: async (_slot, orderId) => {
          await client.call(
            "ops",
            `/control-plane-proxy/orders/${orderId}/dispatch`,
            { method: "POST", bearer: ops, body: { mode: "auto" } },
          );
          return orderId;
        },
        drive: async () => undefined,
        complete: async () => void (completions += 1),
        readGroup: async () => undefined,
      }),
    );
    expect(stop.facts).toMatchObject({
      apiCode: "NO_ELIGIBLE_SUPPLY",
      slot: allocations[1]!.slot,
    });
    expect(completions).toBe(0);

    // What a later process can do with only the file the run left behind.
    const saved = await LedgerStore.load(ledgerPath);
    const cleanup = await runCleanup(client, saved!);
    expect(cleanup.steps.filter((item) => item.code)).toEqual([]);
    expect(cleanup.result).toBe("clean");
    expect([...fake.orders.values()].map((order) => order.status)).toEqual(
      allocations.map(() => "cancelled"),
    );
    expect(fake.credentials.map((item) => item.status)).toEqual([
      "revoked",
      "revoked",
    ]);
    expect(fake.entries.map((item) => item.status)).toEqual([
      "inactive",
      "inactive",
    ]);
    expect(fake.devices.every((item) => item.revoked)).toBe(true);
    expect([...fake.workStates.values()]).toEqual(["offline"]);
    for (const { token } of saved!.state.sessions)
      expect(fake.sessions.get(token)!.active).toBe(false);

    const artifacts = join(directory, "artifacts");
    const runtime = Object.fromEntries(
      Object.entries(ORIGINS).map(([role, value]) => [
        role,
        { service: role, revision: `${role}-1`, sha: SHA, origin: value },
      ]),
    ) as RuntimeSnapshot;
    registerLedgerSecrets(guard, saved!.state);
    await guard.write(join(artifacts, "journey.json"), {
      cases: [
        {
          caseId: "travel_group",
          status: "failed",
          orders: [],
          failure: { code: stop.code, ...stop.facts },
        },
      ],
      stop: null,
    });
    await guard.write(join(artifacts, "cleanup.json"), cleanup);
    for (const phase of ["before", "after"])
      await writeFile(
        join(artifacts, `runtime-${phase}.json`),
        JSON.stringify(runtime),
      );
    const receipt = await finalize({
      directory: artifacts,
      runtimeSha: SHA,
      definitionSha: OTHER_SHA,
      runUrl: null,
      guard,
    });
    expect(receipt.result).toBe("failed");
    expect(receipt.reasons).toEqual([
      "airport_pickup:CASE_MISSING",
      "airport_dropoff:CASE_MISSING",
      "travel_single:CASE_MISSING",
      "travel_group:CASE_FAILED:REQUEST_REFUSED",
    ]);
    const text = await readFile(join(artifacts, "receipt.json"), "utf8");
    for (const secret of [
      ...Object.values(ID_TOKENS),
      ...saved!.state.sessions.map((item) => item.token),
      ...saved!.state.entries.map((item) => item.apiKey!),
      ...saved!.state.devices.flatMap((item) => [
        item.activationToken,
        item.token!,
        item.refreshToken!,
      ]),
    ])
      expect(text).not.toContain(secret);
  });

  it("retries PUT document upload on transient 503 DOCUMENT_SCANNER_UNAVAILABLE", async () => {
    const client = await start();
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    let remainingOutages = 2;
    let retriedPath: string | null = null;
    fake.tamper = (route, reply) => {
      if (
        /^PUT \/api\/uploads\/submission-[a-f0-9-]+\/file$/.test(route) &&
        remainingOutages > 0 &&
        (!retriedPath || retriedPath === route)
      ) {
        retriedPath = route;
        remainingOutages -= 1;
        reply.status = 503;
        reply.error = "DOCUMENT_SCANNER_UNAVAILABLE";
      }
    };
    let clock = 0;
    const sleeps: number[] = [];
    const supply = new SupplyBuilder(
      client,
      ledger,
      admin,
      { runId: "run-scanner-retry", tenantId: TENANT },
      {
        timeoutMs: 10_000,
        intervalMs: 2_000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    const fleet = await supply.fleet();
    const pair = await supply.pair(fleet, "travel_agency_transfer");
    expect(pair.driverId).toBeTruthy();
    expect(remainingOutages).toBe(0);
    expect(retriedPath).toBeTruthy();
    const targetPrefix = retriedPath!.slice(4);
    const retriedPuts = fake.calls.filter(
      (call) =>
        call.method === "PUT" && call.path.split("?")[0] === targetPrefix,
    ).length;
    expect(retriedPuts).toBeGreaterThanOrEqual(3);
    expect(sleeps).toEqual([2_000, 2_000]);
  });

  it("fails immediately without retry on non-scanner upload errors", async () => {
    for (const [status, error] of [
      [422, "DOCUMENT_SCAN_REJECTED"],
      [503, "DOCUMENT_STORAGE_UNAVAILABLE"],
    ] as const) {
      const client = await start();
      const ledger = memoryLedger();
      const admin = await openSession(client, ledger, "admin");
      fake.calls = [];
      fake.tamper = (route, reply) => {
        if (/^PUT \/api\/uploads\/submission-[a-f0-9-]+\/file$/.test(route)) {
          reply.status = status;
          reply.error = error;
        }
      };
      const sleeps: number[] = [];
      const supply = new SupplyBuilder(
        client,
        ledger,
        admin,
        { runId: `run-no-retry-${status}`, tenantId: TENANT },
        {
          timeoutMs: 10_000,
          intervalMs: 2_000,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      const fleet = await supply.fleet();
      const stopped = await stopOf(
        supply.pair(fleet, "travel_agency_transfer"),
      );
      expect(stopped.code).toBe("REQUEST_REFUSED");
      expect(stopped.facts).toMatchObject({ status, apiCode: error });
      const putCount = fake.calls.filter(
        (call) =>
          call.method === "PUT" && call.path.startsWith("/api/uploads/"),
      ).length;
      expect(putCount).toBe(1);
      expect(sleeps).toEqual([]);
      await fake.stop();
    }
  });

  it("stops retrying PUT document upload once the scanner retry budget expires", async () => {
    const client = await start();
    const ledger = memoryLedger();
    const admin = await openSession(client, ledger, "admin");
    fake.calls = [];
    fake.tamper = (route, reply) => {
      if (/^PUT \/api\/uploads\/submission-[a-f0-9-]+\/file$/.test(route)) {
        reply.status = 503;
        reply.error = "DOCUMENT_SCANNER_UNAVAILABLE";
      }
    };
    let clock = 0;
    const sleeps: number[] = [];
    const supply = new SupplyBuilder(
      client,
      ledger,
      admin,
      { runId: "run-scanner-exhaust", tenantId: TENANT },
      {
        timeoutMs: 5_000,
        intervalMs: 2_000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    const fleet = await supply.fleet();
    const stopped = await stopOf(supply.pair(fleet, "travel_agency_transfer"));
    expect(stopped.code).toBe("REQUEST_REFUSED");
    expect(stopped.facts).toMatchObject({
      status: 503,
      apiCode: "DOCUMENT_SCANNER_UNAVAILABLE",
    });
    expect(sleeps).toEqual([2_000, 2_000, 1_000]);
  });
});
