/**
 * Shared dev acceptance of airport pickup, airport drop-off, one Travel trip
 * and one Travel tour with two legs, three departures and six vehicles.
 *
 * Steps and assertions follow tests/e2e/pax-review-normal-partner-journey.ts.
 * Its database checks are API or page readbacks here; the ones without such a
 * readback are listed in evidence.ts UNVERIFIED.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from "@playwright/test";
import { PARTNER_LOCALE_COOKIE } from "../../../apps/partner-booking-web/lib/locale-config";
import type { PartnerTravelPlan } from "../../../apps/partner-booking-web/lib/partner-booking-form";
import { TENANT_LOCALE_COOKIE } from "../../../apps/tenant-console-web/lib/locale-config";
import { TENANT_SESSION_COOKIE_NAME } from "../../../packages/tenant-auth/src/constants";
import { camelWire } from "../owned-referral-business-journey/protocol";
import { googleAssertionSource } from "../system-remediation/sr-live-mail-001/fresh-assertion";
import { clientFromEnvironment, emptyLedger, LedgerStore } from "./cleanup";
import {
  ARTIFACT_DIRECTORY,
  demand,
  invoiceStop,
  JourneyStop,
  safeStop,
  SecretGuard,
  type CaseId,
  type CaseReceipt,
  type JourneyRecord,
  type Money,
  type OrderReceipt,
  type ServiceRole,
} from "./evidence";
import {
  AIRPORT_SEARCH,
  allocationsOf,
  buildGroupPlan,
  DriverDevice,
  evaluateAirportRoute,
  evaluateStops,
  kilometres,
  openSession,
  PartnerReader,
  requirePrerequisites,
  runTravelGroup,
  SupplyBuilder,
  TRAVEL_PLACES,
  type Allocation,
  type BookingScope,
  type Data,
  type FleetAuthority,
  type Point,
  type Sessions,
  type SharedDevClient,
} from "./supply";

const MINUTE = 60_000;
/** Below the Playwright limit, so a slow run still writes its own result. */
const JOURNEY_LIMIT = 42 * MINUTE;
const PROOF_IMAGE =
  "apps/driver-app/android/app/src/main/res/drawable-mdpi/splashscreen_logo.png";
const STAGES = {
  accepted: { order: "driver_accepted", label: "Driver accepted" },
  enroute_pickup: {
    order: "enroute_pickup",
    label: "Driver travelling to pickup",
  },
  arrived_pickup: {
    order: "arrived_pickup",
    label: "Driver arrived at pickup",
  },
  on_trip: { order: "on_trip", label: "Passenger on board" },
  completed: { order: "completed", label: "Trip completed" },
} as const;
type Stage = keyof typeof STAGES;

type AirportFacts = {
  direction: "pickup" | "dropoff";
  flightNo: string;
  terminal: string;
  cardTier: string;
  luggageCount: number;
  benefitReference: string;
};
type Booked = {
  scope: BookingScope;
  reader: PartnerReader;
  bookingId: string;
  orderId: string;
  subtype: "credit_card_airport_transfer" | "travel_agency_transfer";
  airport: AirportFacts | null;
  travel: Data | null;
  windowStart: number;
  order: Data;
};
type Active = Booked & {
  device: DriverDevice;
  dispatchJobId: string;
  assignmentId: string;
  taskId: string;
};
type Completed = Active & { task: Data };

const enc = encodeURIComponent;
const taipei = (ms: number) => new Date(ms + 8 * 60 * MINUTE).toISOString();
/** Shortest value a datetime-local input keeps; seconds only when present. */
const localInput = (ms: number) =>
  taipei(ms)
    .slice(0, -1)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "")
    .replace(/:00$/, "");
const twd = (currency: string) => (currency === "NTD" ? "TWD" : currency);
const asMoney = (value: Data): Money => ({
  currency: twd(value.currency),
  amountMinor: value.amountMinor,
});
const required = (name: string) => {
  const value = process.env[name]?.trim();
  demand(value, "ENVIRONMENT_MISSING", { missing: [name] });
  return value;
};

/**
 * A page script can arrive after the load event. React then clears a field
 * that was filled too early, and the browser keeps back the submit without a
 * word. Wait until React holds every control; reading a page needs no such care.
 * Hidden inputs do not count: React never takes over those it adds to a form
 * that posts to the server.
 */
async function interactive(page: Page) {
  await page.waitForFunction(
    () =>
      [
        ...document.querySelectorAll(
          "button, input:not([type=hidden]), select, textarea",
        ),
      ].every((control) =>
        Object.keys(control).some((key) => key.startsWith("__reactProps$")),
      ),
    undefined,
    { timeout: 30_000 },
  );
  // The fields get their final values just after that.
  await page.waitForTimeout(250);
}

/** Fills fields until they keep the values, whatever the page renders. */
async function fillAndKeep(page: Page, fields: [Locator, string][]) {
  await expect(async () => {
    for (const [field, value] of fields)
      if ((await field.inputValue()) !== value) await field.fill(value);
    await page.waitForTimeout(250);
    for (const [field, value] of fields)
      expect(await field.inputValue()).toBe(value);
  }).toPass({ timeout: 20_000 });
}

class Journey {
  private readonly contexts: BrowserContext[] = [];
  private readonly deadline = Date.now() + JOURNEY_LIMIT;
  private runtimeChanged = false;
  private stage = "start";
  areas!: Awaited<ReturnType<typeof requirePrerequisites>>;
  fleet!: FleetAuthority;
  ops!: Page;
  private image = "";
  /** Orders this run already put on an invoice. */
  readonly billed = new Set<string>();

  constructor(
    private readonly browser: Browser,
    readonly client: SharedDevClient,
    readonly ledger: LedgerStore,
    readonly sessions: Sessions,
    readonly supply: SupplyBuilder,
    readonly runId: string,
    readonly tenantId: string,
    readonly leadMinutes: number,
  ) {}

  /** The step name becomes the stage of any failure inside it. */
  async step<T>(name: string, run: () => Promise<T>): Promise<T> {
    this.stage = name;
    if (Date.now() > this.deadline)
      throw new JourneyStop("JOURNEY_TIMEOUT", { stage: name });
    const started = Date.now();
    let outcome = "failed";
    try {
      const value = await run();
      demand(!this.runtimeChanged, "RUNTIME_SHA_CHANGED", { stage: name });
      outcome = "ok";
      return value;
    } catch (error) {
      // A page of another version also fails its own check; name the cause.
      if (this.runtimeChanged)
        throw new JourneyStop("RUNTIME_SHA_CHANGED", { stage: name });
      const stop = safeStop(error, name);
      throw new JourneyStop(stop.code, {
        ...stop.facts,
        stage:
          stop.facts.stage === name ? name : `${name} > ${stop.facts.stage}`,
      });
    } finally {
      console.log(
        `[noncore] ${outcome} ${Math.round((Date.now() - started) / 1000)}s ${name}`,
      );
    }
  }

  async page(
    role: Exclude<ServiceRole, "api">,
    bearer?: string,
    cookies: { name: string; value: string; httpOnly?: boolean }[] = [],
  ): Promise<Page> {
    const origin = this.client.origins[role];
    const context = await this.browser.newContext({
      viewport: { width: 1440, height: 1000 },
      timezoneId: "Asia/Taipei",
      serviceWorkers: "block",
    });
    this.contexts.push(context);
    await context.addCookies(
      cookies.map((cookie) => ({ ...cookie, url: origin })),
    );
    const page = await context.newPage();
    const own = (url: string) => new URL(url).origin === origin;
    // Credentials go to this one site, never to a map provider it loads.
    await page.route("**/*", (route) =>
      own(route.request().url())
        ? route.continue({
            headers: {
              ...route.request().headers(),
              ...this.client.headersFor(role, bearer),
            },
          })
        : route.continue(),
    );
    page.on("response", (response) => {
      const sha = response.headers()["x-drts-candidate-sha"];
      if (own(response.url()) && sha && sha !== this.client.runtimeSha)
        this.runtimeChanged = true;
    });
    return page;
  }

  async open(page: Page, role: ServiceRole, path: string) {
    const response = await page.goto(`${this.client.origins[role]}${path}`);
    this.client.requireRuntime(
      response?.headers()["x-drts-candidate-sha"],
      `${role} page`,
    );
    demand(response?.status() === 200, "PAGE_NOT_AVAILABLE", {
      stage: this.stage,
      ...(response ? { status: response.status() } : {}),
    });
    await interactive(page);
  }

  async api(role: "admin" | "ops" | "tenant", path: string): Promise<Data> {
    return (
      await this.client.call("api", path, {
        bearer: this.sessions[role],
        ...(role === "tenant"
          ? { headers: { "x-tenant-id": this.tenantId } }
          : {}),
      })
    ).data;
  }

  async proofImage() {
    this.image ||= `data:image/png;base64,${(await readFile(PROOF_IMAGE)).toString("base64")}`;
    return this.image;
  }

  async close() {
    await Promise.allSettled(this.contexts.map((context) => context.close()));
  }
}

const exact = { exact: true } as const;

async function choosePlace(
  page: Page,
  title: string,
  query: string,
  label?: string,
) {
  const picker = page
    .locator("[data-address-map-picker]")
    .filter({ has: page.getByText(title, exact) });
  await expect(picker).toHaveCount(1);
  await picker
    .getByRole("textbox", { name: "Search address", ...exact })
    .fill(query);
  await picker.getByRole("button", { name: "Search", ...exact }).click();
  const options = picker.getByRole("listbox").getByRole("button");
  await (label ? options.filter({ hasText: label }) : options).first().click();
}

/** The form's own facts for one selected allocation of an imported plan. */
function planDetails(plan: PartnerTravelPlan, chosen: Allocation): Data {
  const leg = plan.legs.find((item) => item.id === chosen.legId)!;
  const batch = leg.batches.find((item) => item.id === chosen.batchId)!;
  const vehicle = batch.vehicles.find((item) => item.id === chosen.vehicleId)!;
  return {
    subtype: "travel_agency_transfer",
    groupCode: plan.groupCode,
    groupSize: vehicle.rosterPassengers.length,
    itineraryLink: plan.itineraryLink,
    rosterPassengers: vehicle.rosterPassengers,
    meetingPoint: batch.meetingPoint,
    guideName: plan.guideName,
    guidePhone: plan.guidePhone,
    viaStops: leg.viaStops,
    signage: leg.signage,
    planSourceKind: plan.source.kind,
    planSourceId: plan.source.id,
    planSourceRevision: plan.source.revision,
    planSourceLabel: plan.source.label,
    planGroupSize: plan.groupSize,
    planLegId: leg.id,
    planLegLabel: leg.label,
    planLegIndex: plan.legs.indexOf(leg) + 1,
    planLegCount: plan.legs.length,
    planPickupAddress: leg.pickupAddress,
    planDropoffAddress: leg.dropoffAddress,
    planBatchId: batch.id,
    planBatchLabel: batch.label,
    planBatchIndex: leg.batches.indexOf(batch) + 1,
    planBatchCount: leg.batches.length,
    planWindowStart: batch.windowStart,
    planWindowEnd: batch.windowEnd,
    planVehicleId: vehicle.id,
    planVehicleLabel: vehicle.label,
    planVehicleSeats: vehicle.seats,
    planVehicleCount: batch.vehicles.length,
    planVehicleLabels: batch.vehicles.map((item) => item.label),
    planFareBasis: plan.fareBasis,
  };
}

/** Same rule as the isolated run: the first full minute after the lead time. */
const nextWindow = (leadMinutes: number) =>
  Math.ceil((Date.now() + leadMinutes * MINUTE + 30_000) / MINUTE) * MINUTE;

async function submitBooking(
  journey: Journey,
  page: Page,
): Promise<{ bookingId: string; orderId: string; windowStart: number }> {
  await expect(page.getByText("Inside the service area", exact)).toBeVisible();
  const windowStart = nextWindow(journey.leadMinutes);
  await fillAndKeep(page, [
    [
      page.getByLabel("Reservation window start", exact),
      localInput(windowStart),
    ],
    [
      page.getByLabel("Reservation window end", exact),
      localInput(windowStart + 30 * MINUTE),
    ],
  ]);
  const submit = page.getByRole("button", { name: "Create booking", ...exact });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByTestId("partner-booking-confirmation")).toContainText(
    "Booking created and read back",
    { timeout: 30_000 },
  );
  const id = async (name: string) =>
    (await page.getByTestId(name).innerText()).trim();
  const bookingId = await id("partner-booking-id");
  const orderId = await id("partner-order-id");
  demand(
    /^booking-[a-f0-9-]{36}$/.test(bookingId) &&
      /^[a-f0-9-]{36}$/.test(orderId),
    "BOOKING_ID_MISSING",
  );
  return { bookingId, orderId, windowStart };
}

/** Read a new booking back as the rider, and its eligibility as the entry. */
async function readBooked(
  journey: Journey,
  created: Awaited<ReturnType<typeof submitBooking>>,
  scope: BookingScope,
  reader: PartnerReader,
  facts: { airport: AirportFacts | null; travel: Data | null },
): Promise<Booked> {
  const { bookingId, orderId, windowStart } = created;
  await journey.ledger.update((state) => {
    state.orders.push({ orderId, bookingId, entrySlug: scope.entrySlug });
  });
  const subtype = facts.airport
    ? "credit_card_airport_transfer"
    : "travel_agency_transfer";
  const { order, booking } = await reader.read(bookingId, orderId);
  expect(order).toMatchObject({
    tenantId: journey.tenantId,
    businessDispatchSubtype: subtype,
    partnerId: scope.partnerId,
    partnerProgramId: scope.programId,
    partnerEntrySlug: scope.entrySlug,
    reservationWindowStart: new Date(windowStart).toISOString(),
    fixedPrice: true,
  });
  demand(
    order.quotedFare?.amountMinor >= 0 && order.eligibilityVerificationId,
    "QUOTE_OR_ELIGIBILITY_MISSING",
  );
  if (facts.airport) {
    // The card tier is form input only; no read model returns it.
    const { direction, flightNo, terminal, luggageCount, benefitReference } =
      facts.airport;
    const stored = {
      direction,
      flightNo,
      terminal,
      luggageCount,
      benefitReference,
    };
    for (const record of [order, booking]) {
      expect(record).toMatchObject(stored);
      expect(record.partnerBookingDetails).toBeUndefined();
      demand(record.issuerAuthorizationRef, "ISSUER_REFERENCE_MISSING");
    }
  } else if (facts.travel) {
    const contact = {
      name: facts.travel.guideName,
      phone: facts.travel.guidePhone,
    };
    expect(order.partnerBookingDetails).toMatchObject(facts.travel);
    expect(order.onsiteContact).toEqual(contact);
    expect(booking.onsiteContact).toEqual(contact);
  }
  const verification = await reader.eligibility(
    order.eligibilityVerificationId,
  );
  expect(verification).toMatchObject({
    verificationStatus: "eligible",
    partnerEntrySlug: scope.entrySlug,
    partnerProgramId: scope.programId,
    businessDispatchSubtype: subtype,
    ...(facts.airport
      ? {
          benefitReference: facts.airport.benefitReference,
          issuerAuthorizationRef: order.issuerAuthorizationRef,
        }
      : {}),
  });
  return { ...created, ...facts, scope, reader, subtype, order };
}

async function newRider(
  journey: Journey,
  scope: BookingScope,
  label: string,
): Promise<PartnerReader> {
  const partnerUserRef = `SIM-noncore-${label}-${randomUUID()}`;
  await journey.ledger.update((state) => {
    state.entries
      .find((item) => item.entrySlug === scope.entrySlug)!
      .partnerUserRefs.push(partnerUserRef);
  });
  return new PartnerReader(
    journey.client,
    scope,
    partnerUserRef,
    journey.tenantId,
  );
}

const partnerPage = (journey: Journey) =>
  journey.page("partner", undefined, [
    { name: PARTNER_LOCALE_COOKIE, value: "en" },
  ]);

async function bookAirport(
  journey: Journey,
  page: Page,
  scope: BookingScope,
  direction: AirportFacts["direction"],
): Promise<Booked> {
  const reader = await newRider(journey, scope, `airport-${direction}`);
  const facts: AirportFacts = {
    direction,
    flightNo: `SIM-${direction.toUpperCase()}-101`,
    terminal: "SIM Terminal One",
    cardTier: "SIM benefit program",
    luggageCount: 2,
    benefitReference: `SIM-airport-benefit-${randomUUID()}`,
  };
  const fill = (label: string, value: string) =>
    page.getByLabel(label, exact).fill(value);
  await journey.step("airport eligibility page", async () => {
    await journey.open(
      page,
      "partner",
      `/${scope.entrySlug}/eligibility?${new URLSearchParams({ partnerUserRef: reader.partnerUserRef })}`,
    );
    await fill("Last four card digits", "1234");
    await fill("Cardholder name", "SIM Airport Benefit Passenger");
    await fill("Benefit reference (if provided)", facts.benefitReference);
    await fill("Flight number", facts.flightNo);
    await page
      .getByRole("button", { name: "Verify eligibility", ...exact })
      .click();
    const next = page.getByRole("link", {
      name: "Continue to booking",
      ...exact,
    });
    await expect(next).toBeVisible({ timeout: 30_000 });
    const href = new URL(
      (await next.getAttribute("href"))!,
      journey.client.origins.partner,
    );
    expect(href.pathname).toBe(`/${scope.entrySlug}/book`);
    expect(href.searchParams.get("partnerUserRef")).toBe(reader.partnerUserRef);
    expect(href.searchParams.get("eligibilityVerificationId")).toMatch(
      /^elig_[a-f0-9-]{36}$/,
    );
    expect(href.searchParams.has("apiKey")).toBe(false);
    expect(href.searchParams.has("accessToken")).toBe(false);
    await next.click();
    await expect(page.getByLabel("Passenger name", exact)).toBeVisible({
      timeout: 30_000,
    });
    await interactive(page);
  });
  const created = await journey.step("airport booking page", async () => {
    await fill("Passenger name", "SIM Airport Benefit Passenger");
    await fill("Passenger phone", journey.client.secrets.add("0900000036"));
    await fill("Card tier", facts.cardTier);
    await fill("Flight number", facts.flightNo);
    await fill("Terminal", facts.terminal);
    await fill("Luggage count", String(facts.luggageCount));
    await page
      .getByLabel("Pickup / drop-off", exact)
      .selectOption(facts.direction);
    await fill("Notes", "SIM shared dev airport acceptance; no passenger");
    const { city, airport } = AIRPORT_SEARCH;
    const [from, to] =
      direction === "pickup" ? [airport, city] : [city, airport];
    await choosePlace(page, "Pickup address", from);
    await choosePlace(page, "Drop-off address", to);
    return submitBooking(journey, page);
  });
  return journey.step("airport booking readback", async () => {
    const booked = await readBooked(journey, created, scope, reader, {
      airport: facts,
      travel: null,
    });
    const { city, airport } = journey.areas.points;
    const { pickup, dropoff } = booked.order as {
      pickup: Point;
      dropoff: Point;
    };
    demand(
      kilometres(pickup, direction === "pickup" ? airport : city) < 5 &&
        kilometres(dropoff, direction === "pickup" ? city : airport) < 5,
      "AIRPORT_STOPS_READBACK",
    );
    const area = await evaluateAirportRoute(
      journey.client,
      journey.sessions.admin,
      direction,
      pickup,
      dropoff,
    );
    demand(area.decision === "serviceable", "AIRPORT_ROUTE_READBACK");
    return booked;
  });
}

type GroupChoice = { plan: PartnerTravelPlan; chosen: Allocation };

async function bookTravel(
  journey: Journey,
  page: Page,
  scope: BookingScope,
  reader: PartnerReader,
  referenceToken: string,
  group?: GroupChoice,
): Promise<Booked> {
  const fill = (label: string, value: string) =>
    page.getByLabel(label, exact).fill(value);
  const phone = (value: string) => journey.client.secrets.add(value);
  let details: Data = {};
  const created = await journey.step("travel booking page", async () => {
    await journey.open(
      page,
      "partner",
      `/${scope.entrySlug}/book?${new URLSearchParams({ partnerUserRef: reader.partnerUserRef, referenceToken })}`,
    );
    await fill("Passenger name", "SIM Shared Travel Passenger");
    await fill("Passenger phone", phone("0900000036"));
    const selected = {
      leg: page.getByLabel("Selected transfer leg", exact),
      batch: page.getByLabel("Selected departure batch", exact),
      vehicle: page.getByLabel("Selected planned vehicle allocation", exact),
    };
    if (group) {
      const { plan, chosen } = group;
      await page
        .locator("summary")
        .filter({
          hasText: "Import a tour plan supplied by your operator (optional)",
        })
        .click();
      await fill("Tour-plan document (JSON)", JSON.stringify(plan));
      await page
        .getByRole("button", { name: "Use tour plan", ...exact })
        .click();
      await selected.leg.selectOption(chosen.legId);
      await selected.batch.selectOption(chosen.batchId);
      await selected.vehicle.selectOption(chosen.vehicleId);
      await expect(selected.leg).toHaveValue(chosen.legId);
      await expect(selected.batch).toHaveValue(chosen.batchId);
      await expect(selected.vehicle).toHaveValue(chosen.vehicleId);
      details = planDetails(plan, chosen);
    } else {
      details = {
        subtype: "travel_agency_transfer",
        groupCode: `SIM-GROUP-${journey.runId}`,
        groupSize: 2,
        itineraryLink: `https://travel.example.test/${journey.runId}`,
        rosterPassengers: ["SIM Traveller One", "SIM Traveller Two"],
        meetingPoint: "SIM Taipei 101 meeting point",
        guideName: "SIM Separate Tour Guide",
        guidePhone: phone("0900000077"),
        viaStops: ["SIM planned museum stop", "SIM planned hotel stop"],
        signage: "SIM tour group welcome sign",
      };
      await fill("Group / order reference", details.groupCode);
      await fill("Group seats", String(details.groupSize));
      await fill("Itinerary link", details.itineraryLink);
      await fill("Passenger roster", details.rosterPassengers.join("\n"));
      await fill("Meeting point", details.meetingPoint);
      await fill("Luggage count", "2");
      await fill("Tour guide contact name", details.guideName);
      await fill("Tour guide contact phone", details.guidePhone);
      await fill("Planned intermediate stops", details.viaStops.join("\n"));
      await fill("Pickup signage", details.signage);
      await page
        .getByRole("button", { name: "Load simulated tour plan", ...exact })
        .click();
      await expect(selected.leg).toHaveValue("SIM-leg-out");
      await expect(selected.batch).toHaveValue("SIM-batch-A");
      await expect(selected.vehicle).toHaveValue("SIM-slot-A");
      await expect(
        page.getByText("SIM external tour plan", exact),
      ).toBeVisible();
      Object.assign(details, {
        planSourceKind: "sim",
        planSourceId: "SIM-tour-plan",
        planGroupSize: 4,
        planLegId: "SIM-leg-out",
        planLegCount: 2,
        planBatchId: "SIM-batch-A",
        planVehicleId: "SIM-slot-A",
        planVehicleLabel: "SIM planned minibus A",
        planVehicleCount: 2,
        planFareBasis: "included_in_tour",
      });
    }
    await fill("Notes", "SIM shared dev Travel acceptance; no passenger");
    const { pickup, dropoff, stops } = TRAVEL_PLACES;
    await choosePlace(page, "Pickup address", pickup.query, pickup.label);
    await choosePlace(page, "Drop-off address", dropoff.query, dropoff.label);
    for (const [index, stop] of stops.entries()) {
      await page.getByRole("button", { name: "Add stop", ...exact }).click();
      await choosePlace(
        page,
        `Route stops ${index + 1}`,
        stop.query,
        stop.label,
      );
    }
    return submitBooking(journey, page);
  });
  return journey.step("travel booking readback", async () => {
    const booked = await readBooked(journey, created, scope, reader, {
      airport: null,
      travel: details,
    });
    const stops = booked.order.partnerBookingDetails.routeStops as Data[];
    demand(stops?.length === TRAVEL_PLACES.stops.length, "ROUTE_STOPS_MISSING");
    for (const place of [...stops, booked.order.dropoff]) {
      const area = await evaluateStops(
        journey.client,
        journey.sessions.admin,
        "travel_agency_transfer",
        booked.order.pickup,
        place as Point,
      );
      demand(area.decision === "serviceable", "TRAVEL_ROUTE_READBACK");
    }
    return booked;
  });
}

/** What Ops and the driver must both be told about this order. */
const fulfilmentTexts = (booked: Booked): string[] =>
  booked.airport
    ? [
        booked.airport.flightNo,
        booked.airport.terminal,
        String(booked.airport.luggageCount),
      ]
    : [
        booked.travel!.groupCode,
        booked.travel!.meetingPoint,
        ...booked.travel!.rosterPassengers,
        booked.travel!.guideName,
        booked.travel!.guidePhone,
        ...booked.travel!.viaStops,
        booked.travel!.signage,
      ];

/** About 0.33 km from the pickup, so the short SIM trip has a real length. */
const nearPickup = (order: Data): Point => ({
  lat: order.pickup.lat + 0.003,
  lng: order.pickup.lng,
});

async function dispatch(
  journey: Journey,
  booked: Booked,
  device: DriverDevice,
): Promise<Active> {
  const { ops, client } = journey;
  const { orderId, subtype } = booked;
  const { driverId, vehicleId } = device.pair;
  const opsOrigin = client.origins.ops;
  const post = async (path: string, click: Locator) => {
    const [response] = await Promise.all([
      ops.waitForResponse(
        (item) =>
          item.request().method() === "POST" &&
          item.url() === `${opsOrigin}/control-plane-proxy/${path}`,
      ),
      click.click(),
    ]);
    const body = camelWire(await response.json().catch(() => null)) as Data;
    if (response.status() !== 201) {
      const apiCode = body?.error?.code;
      throw new JourneyStop("DISPATCH_REFUSED", {
        stage: path.startsWith("orders/") ? "create" : "assign",
        status: response.status(),
        ...(/^[A-Z0-9_]{3,80}$/.test(String(apiCode)) ? { apiCode } : {}),
      });
    }
    return { sent: response.request().postDataJSON() as Data, data: body.data };
  };
  const created = await journey.step("ops creates dispatch", async () => {
    await device.position(nearPickup(booked.order), "available");
    await journey.open(ops, "ops", `/dispatch/${orderId}`);
    await expect(ops.locator(`[data-ops-order-id="${orderId}"]`)).toBeVisible();
    const create = ops.locator('[data-drt-operation="ops-dispatch-create"]');
    await expect(create).toBeEnabled();
    const { sent, data } = await post(`orders/${orderId}/dispatch`, create);
    expect(sent).toEqual({ mode: "auto" });
    await expect(create).toHaveCount(0);
    demand(data?.dispatchJobId, "DISPATCH_JOB_MISSING");
    await expect(
      ops.getByText(data.dispatchJobId, { exact: false }).first(),
    ).toBeVisible();
    const facts = ops.locator(`[data-ops-fulfillment-order-id="${orderId}"]`);
    await expect(facts).toHaveAttribute(
      "data-ops-fulfillment-subtype",
      subtype,
    );
    for (const text of fulfilmentTexts(booked))
      await expect(facts).toContainText(text);
    if (booked.airport)
      await expect(facts).toContainText(
        booked.airport.direction === "pickup"
          ? /接機|Airport pickup/
          : /送機|Airport drop-off/,
      );
    return data as { dispatchJobId: string };
  });
  const assigned = await journey.step("ops assigns the vehicle", async () => {
    const candidate = ops.locator("select[data-drt-dispatch-candidate]");
    const value = `${driverId}:${vehicleId}`;
    await expect(candidate).toBeVisible();
    demand(
      (await candidate.locator(`option[value="${value}"]`).count()) === 1,
      "CANDIDATE_NOT_OFFERED",
    );
    await candidate.selectOption(value);
    const { sent, data } = await post(
      "dispatch/assign",
      ops.locator('[data-drt-operation="ops-dispatch-assign"]'),
    );
    expect(sent).toMatchObject({
      driverId,
      vehicleId,
      dispatchJobId: created.dispatchJobId,
    });
    demand(data?.assignmentId && data.taskId, "ASSIGNMENT_MISSING");
    await expect(
      ops.locator(`[data-ops-task-id="${data.taskId}"]`),
    ).toBeVisible();
    return data as { assignmentId: string; taskId: string };
  });
  const active: Active = {
    ...booked,
    device,
    dispatchJobId: created.dispatchJobId,
    assignmentId: assigned.assignmentId,
    taskId: assigned.taskId,
  };
  await journey.step("driver accepts", async () => {
    const { taskId } = assigned;
    const task = await device.task(taskId);
    expect(task).toMatchObject({
      orderId,
      assignmentId: assigned.assignmentId,
      driverId,
      vehicleId,
      status: "pending_acceptance",
    });
    await device.act(
      taskId,
      "accept",
      { acceptedAt: new Date().toISOString() },
      { status: "accepted" },
    );
    const told = JSON.stringify(await device.taskOrder(taskId));
    for (const text of [
      ...fulfilmentTexts(booked),
      ...(booked.airport ? [`"direction":"${booked.airport.direction}"`] : []),
      ...((booked.order.partnerBookingDetails?.routeStops ?? []) as Data[]).map(
        (stop) => stop.address as string,
      ),
    ])
      demand(told.includes(text), "DRIVER_ORDER_FACTS_MISSING");
  });
  return active;
}

/** The rider's own page and API must name the same trip at every stage. */
async function readPartnerStage(
  journey: Journey,
  page: Page,
  active: Active,
  stage: Stage,
) {
  await journey.step(`partner reads ${stage}`, async () => {
    const { device, bookingId, orderId, scope, reader } = active;
    const { pair, profile } = device;
    const sent =
      stage === "completed"
        ? null
        : await device.position(
            nearPickup(active.order),
            (
              {
                accepted: "assigned",
                enroute_pickup: "enroute",
                arrived_pickup: "arrived",
                on_trip: "on_trip",
              } as const
            )[stage],
            active.taskId,
          );
    const { order } = await reader.read(bookingId, orderId);
    demand(order.status === STAGES[stage].order, "PARTNER_ORDER_STATUS");
    const { progress } = order;
    expect(progress).toMatchObject({
      orderId,
      orderStatus: order.status,
      availability: "available",
      currentTask: {
        taskId: active.taskId,
        assignmentId: active.assignmentId,
        dispatchJobId: active.dispatchJobId,
        driverId: pair.driverId,
        vehicleId: pair.vehicleId,
        status: stage,
      },
      driver: {
        driverId: pair.driverId,
        driverSurname: profile!.surname,
        driverSurnameProfileUpdatedAt: profile!.updatedAt,
      },
      vehicle: { vehicleId: pair.vehicleId, plateNo: pair.plateNo },
      location: sent
        ? {
            status: "fresh",
            recordedAt: sent.recordedAt,
            accuracyM: sent.accuracyM,
            position: { lat: sent.lat, lng: sent.lng },
          }
        : { status: "not_live", position: null },
    });
    const query = new URLSearchParams({
      bookingId,
      orderId,
      partnerUserRef: reader.partnerUserRef,
    });
    const path = `/${scope.entrySlug}/confirmed`;
    const panel = page.getByTestId("partner-trip-progress");
    const here = new URL(page.url());
    if (
      here.pathname === path &&
      here.searchParams.get("orderId") === orderId &&
      (await panel.count())
    ) {
      const [response] = await Promise.all([
        page.waitForResponse(
          (item) =>
            item.request().isNavigationRequest() &&
            new URL(item.url()).pathname === path,
        ),
        panel.getByRole("link", { name: "Update trip", ...exact }).click(),
      ]);
      demand(response.status() === 200, "PAGE_NOT_AVAILABLE");
      await page.waitForLoadState("domcontentloaded");
    } else await journey.open(page, "partner", `${path}?${query}`);
    const booking = page.getByTestId("partner-persisted-booking");
    await expect(booking).toHaveAttribute("data-booking-id", bookingId);
    await expect(booking).toHaveAttribute("data-order-id", orderId);
    for (const [name, value] of [
      ["order", orderId],
      ["task", active.taskId],
      ["driver", pair.driverId],
      ["vehicle", pair.vehicleId],
    ] as const)
      await expect(panel).toHaveAttribute(`data-${name}-id`, value);
    const field = (label: string) =>
      panel
        .locator("dl > div")
        .filter({ has: page.locator("dt").getByText(label, exact) })
        .locator("dd");
    for (const [label, value] of [
      ["Current trip stage", STAGES[stage].label],
      ["Declared driver surname", profile!.surname],
      ["Vehicle plate", pair.plateNo],
      ...(
        [
          ["Driver accepted at", "acceptedAt"],
          ["Driver departed at", "departedAt"],
          ["Driver arrived at pickup", "arrivedPickupAt"],
          ["Passenger boarded at", "startedAt"],
          ["Trip completed at", "completedAt"],
        ] as const
      ).map(
        ([name, key]) =>
          [name, progress.currentTask[key] || "Not provided"] as const,
      ),
      [
        "GPS sample availability",
        sent
          ? "A fresh sample matches this task and vehicle"
          : "No active trip location is provided",
      ],
    ] as const)
      await expect(field(label)).toHaveText(value);
    if (sent && stage === "on_trip") {
      const snapshot = panel.getByTestId("partner-position-snapshot");
      await expect(snapshot).toHaveAttribute(
        "data-position-recorded-at",
        sent.recordedAt,
      );
      await expect(
        snapshot.getByTestId("partner-driver-coordinate"),
      ).toHaveText(`${sent.lat}, ${sent.lng}`);
    }
  });
}

async function drive(journey: Journey, page: Page, active: Active) {
  const { device, taskId } = active;
  const at = () => new Date().toISOString();
  await readPartnerStage(journey, page, active, "accepted");
  await journey.step("driver departs", () =>
    device.act(
      taskId,
      "depart",
      { departedAt: at() },
      { status: "enroute_pickup" },
    ),
  );
  await readPartnerStage(journey, page, active, "enroute_pickup");
  await journey.step("driver arrives at pickup", () =>
    device.act(
      taskId,
      "arrived_pickup",
      { arrivedAt: at() },
      { status: "arrived_pickup" },
    ),
  );
  await readPartnerStage(journey, page, active, "arrived_pickup");
  await journey.step("trip starts in its reservation window", async () => {
    await page.waitForTimeout(Math.max(0, active.windowStart - Date.now()));
    await device.act(
      taskId,
      "start",
      { startedAt: at() },
      { status: "on_trip" },
    );
  });
  await readPartnerStage(journey, page, active, "on_trip");
  const last =
    (active.order.partnerBookingDetails?.routeStops ?? []).length + 1;
  if (!active.travel) return;
  await journey.step("driver visits every selected stop", async () => {
    for (let sequence = 1; sequence <= last; sequence += 1) {
      await device.visit(taskId, sequence, "arrive");
      if (sequence < last) await device.visit(taskId, sequence, "leave");
    }
  });
}

async function complete(
  journey: Journey,
  page: Page,
  active: Active,
): Promise<Completed> {
  const { device, taskId, order, orderId } = active;
  const task = await journey.step("driver completes with proof", async () => {
    const before = await device.task(taskId);
    const startedAt = Date.parse(before.startedAt);
    // A trip the verdict accepts lasts more than twenty real seconds.
    await page.waitForTimeout(Math.max(0, startedAt + 22_000 - Date.now()));
    const end = order.pickup as Point;
    await device.position(end, "on_trip", taskId);
    const proof = order.proofRequirements as Data;
    demand(
      proof.minPhotoCount > 0 &&
        proof.minPhotoCount <= 5 &&
        proof.expenseProofRequired === false,
      "PROOF_REQUIREMENTS_UNSUPPORTED",
    );
    const image = await journey.proofImage();
    const now = Date.now();
    const done = await device.act(
      taskId,
      "complete",
      {
        completedAt: new Date(now).toISOString(),
        actualDistanceKm: kilometres(nearPickup(order), end),
        actualDurationSec: Math.floor((now - startedAt) / 1000),
        proof: {
          photos: Array.from({ length: proof.minPhotoCount }, () => image),
          ...(proof.signoffRequired
            ? { signatureId: `SIM-SIGNOFF-${journey.runId}` }
            : {}),
        },
      },
      { status: "completed" },
    );
    demand(
      done.fare?.amountMinor >= 0 &&
        done.actualDistanceKm > 0 &&
        done.actualDurationSec > 20 &&
        done.proof?.photos?.length === proof.minPhotoCount,
      "COMPLETION_READBACK",
    );
    return done;
  });
  await readPartnerStage(journey, page, active, "completed");
  const completed: Completed = { ...active, task };
  await journey.step("completed order and receipt readback", async () => {
    const stored = await journey.api("ops", `/api/orders/${enc(orderId)}`);
    expect(stored).toMatchObject({
      orderId,
      bookingId: active.bookingId,
      status: "completed",
      tenantId: journey.tenantId,
      partnerEntrySlug: active.scope.entrySlug,
      businessDispatchSubtype: active.subtype,
    });
    const { receipt } = await active.reader.read(active.bookingId, orderId);
    expect(receipt.completion).toMatchObject({
      taskId,
      assignmentId: active.assignmentId,
      dispatchJobId: active.dispatchJobId,
      actualFare: task.fare,
      completedAt: task.completedAt,
    });
    expect(receipt.payment.availability).toBe("not_recorded");
    await journey.open(
      page,
      "partner",
      `/${active.scope.entrySlug}/receipt?${new URLSearchParams({ partnerUserRef: active.reader.partnerUserRef, bookingId: active.bookingId, orderId })}`,
    );
    for (const reload of [false, true]) {
      if (reload)
        demand((await page.reload())?.status() === 200, "PAGE_NOT_AVAILABLE");
      const shown = page.getByTestId("partner-payment-receipt");
      await expect(shown).toHaveAttribute("data-order-id", orderId);
      await expect(shown).toHaveAttribute("data-booking-id", active.bookingId);
      const trip = shown.getByTestId("partner-task-fare");
      await expect(trip).toHaveAttribute("data-task-id", taskId);
      await expect(
        shown.getByTestId("partner-passenger-payment"),
      ).toHaveAttribute("data-payment-availability", "not_recorded");
      if (active.travel) {
        await expect(page.getByTestId("partner-record-tour-fee")).toContainText(
          "Included in the tour fee",
        );
        await expect(shown.getByTestId("partner-actual-fare")).toHaveCount(0);
        for (const value of [
          task.completedAt,
          String(task.actualDistanceKm),
          String(task.actualDurationSec),
        ])
          await expect(trip).toContainText(value);
        const program = page.getByRole("region", {
          name: "Program details",
          ...exact,
        });
        await expect(program).toContainText(active.travel.planVehicleLabel);
      } else
        await expect(shown.getByTestId("partner-actual-fare")).toHaveText(
          new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: twd(task.fare.currency),
          }).format(task.fare.amountMinor / 100),
        );
    }
  });
  return completed;
}

/** This tenant's invoices for exactly this period. */
async function invoicesFor(journey: Journey, start: string, end: string) {
  const { items } = await journey.api("tenant", "/api/tenant/invoices");
  return (items as Data[]).filter(
    (item) => item.periodStart === start && item.periodEnd === end,
  );
}

/**
 * Sends one period through the tenant's own billing form and returns the ID of
 * the invoice page it opens. When that page does not open, the stop names the
 * step that failed. It is never sent again here: the invoice may exist.
 */
async function submitInvoice(
  journey: Journey,
  page: Page,
  start: number,
  end: number,
): Promise<string> {
  const { tenant } = journey.client.origins;
  await journey.open(page, "tenant", "/billing");
  const form = page.getByRole("form", { name: "Generate invoice", ...exact });
  await fillAndKeep(page, [
    [form.getByLabel("Period start (Taipei time)", exact), localInput(start)],
    [form.getByLabel("Period end (Taipei time)", exact), localInput(end)],
  ]);
  let request: Request | null = null;
  const seen = (sent: Request) => {
    if (sent.method() === "POST" && sent.url() === `${tenant}/billing`)
      request ??= sent;
  };
  page.on("request", seen);
  const alert = form.getByRole("alert");
  const limit = { timeout: 45_000 };
  const opened = page
    .waitForURL(
      (url) =>
        url.origin === tenant &&
        url.pathname === "/invoices" &&
        Boolean(url.searchParams.get("invoiceId")),
      limit,
    )
    .then(
      () => true,
      () => false,
    );
  const refused = alert.waitFor(limit).then(
    () => false,
    () => opened,
  );
  await form
    .getByRole("button", { name: "Generate invoice", ...exact })
    .click();
  const reached = await Promise.race([opened, refused]);
  page.off("request", seen);
  if (reached) return new URL(page.url()).searchParams.get("invoiceId")!;
  const sent = request as Request | null;
  const failed = await alert.isVisible();
  throw invoiceStop({
    sent: sent !== null,
    status: (await sent?.response().catch(() => null))?.status() ?? null,
    shown: failed
      ? "refused"
      : (await form.getByRole("status").isVisible())
        ? "created"
        : null,
    refusalCode: failed ? await alert.getAttribute("data-refusal-code") : null,
    // The site answers a form without a session by redirecting it to sign-in.
    signedOut: [page.url(), sent?.redirectedTo()?.url()].some(
      (url) => url && new URL(url).pathname === "/login",
    ),
    recorded: await invoicesFor(
      journey,
      new Date(start).toISOString(),
      new Date(end).toISOString(),
    ).then(
      (found) => found.length > 0,
      () => null,
    ),
  });
}

/**
 * One ordinary tenant invoice for these orders, read back on both sites. The
 * period starts at the first completion, not at a rounded minute, to keep other
 * work of this tenant off it.
 */
async function invoice(
  journey: Journey,
  orders: { slot: string; done: Completed }[],
): Promise<OrderReceipt[]> {
  const periodStart = Math.min(
    ...orders.map(({ done }) => Date.parse(done.task.completedAt)),
  );
  const periodEnd = Date.now() - 1;
  demand(
    orders.every(({ done }) => Date.parse(done.task.completedAt) < periodEnd),
    "INVOICE_PERIOD_TOO_SHORT",
  );
  const page = await journey.page("tenant", undefined, [
    {
      name: TENANT_SESSION_COOKIE_NAME,
      value: journey.sessions.tenant,
      httpOnly: true,
    },
    { name: TENANT_LOCALE_COOKIE, value: "en" },
  ]);
  const invoiceId = await journey.step("tenant generates the invoice", () =>
    submitInvoice(journey, page, periodStart, periodEnd),
  );
  const issued = await journey.step("tenant reads the invoice", async () => {
    demand((await page.reload())?.status() === 200, "PAGE_NOT_AVAILABLE");
    const record = await journey.api(
      "tenant",
      `/api/tenant/invoices/${enc(invoiceId)}`,
    );
    demand(
      record.invoiceId === invoiceId &&
        record.periodStart === new Date(periodStart).toISOString() &&
        record.periodEnd === new Date(periodEnd).toISOString(),
      "INVOICE_READBACK",
    );
    const amount = (value: Data) =>
      `${value.currency === "TWD" ? "NT$" : value.currency} ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value.amountMinor / 100)}`;
    const selected = page
      .getByText("Selected invoice", exact)
      .locator("xpath=ancestor::section[1]");
    await expect(
      selected.getByText(invoiceId, exact).and(selected.locator("div")),
    ).toBeVisible();
    await expect(
      selected.locator("dl").getByText(amount(record.amount), exact),
    ).toBeVisible();
    const context = page
      .getByText("Cross-app context", exact)
      .locator("xpath=ancestor::section[1]");
    for (const { done } of orders) {
      const line = context
        .getByText(`orderId: ${done.orderId}`, exact)
        .locator("xpath=../..");
      await expect(line).toHaveCount(1);
      await expect(line.getByText(amount(done.task.fare), exact)).toBeVisible();
    }
    return record;
  });
  const invoicesForPeriod = await journey.step(
    "tenant sends the same period again",
    async () => {
      const again = await submitInvoice(journey, page, periodStart, periodEnd);
      demand(again === invoiceId, "INVOICE_REPEATED");
      return (await invoicesFor(journey, issued.periodStart, issued.periodEnd))
        .length;
    },
  );
  const timesInvoiced = await journey.step(
    "tenant sends the same trips with a later end",
    async () => {
      try {
        // An invoice may only open here if it bills other work than ours.
        await submitInvoice(journey, page, periodStart, periodEnd + 1);
      } catch (error) {
        const refused =
          error instanceof JourneyStop &&
          error.code === "INVOICE_API_REFUSED" &&
          error.facts.apiCode === "VALIDATION_ERROR";
        if (!refused) throw error;
      }
      await page.context().close();
      const { items } = await journey.api("tenant", "/api/tenant/invoices");
      const billed = (items as Data[]).flatMap((item) =>
        (item.lines as Data[]).map((line) => line.orderId as string),
      );
      const times = new Map(
        orders.map(({ done: { orderId } }) => [
          orderId,
          billed.filter((id) => id === orderId).length,
        ]),
      );
      demand(
        [...times.values()].every((count) => count === 1),
        "ORDER_BILLED_TWICE",
      );
      return times;
    },
  );
  const lines = issued.lines as Data[];
  demand(
    !lines.some((line) => journey.billed.has(line.orderId)),
    "ORDER_BILLED_TWICE",
  );
  for (const { done } of orders) journey.billed.add(done.orderId);
  // Other work may finish on the same tenant meanwhile; say so, never hide it.
  const otherLineCount = lines.filter(
    (line) => !orders.some(({ done }) => done.orderId === line.orderId),
  ).length;
  const linesSumToTotal =
    lines.reduce((sum, line) => sum + line.amount.amountMinor, 0) ===
      issued.amount.amountMinor &&
    lines.every(
      (line) => twd(line.amount.currency) === twd(issued.amount.currency),
    );
  const opsMoney = (value: Data) =>
    `${value.currency} ${new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value.amountMinor / 100)}`;
  const receipts: OrderReceipt[] = [];
  for (const { slot, done } of orders) {
    const { orderId, order, task } = done;
    const own = lines.filter((line) => line.orderId === orderId);
    demand(own.length === 1, "INVOICE_LINE_MISSING", { slot });
    expect(own[0]).toMatchObject({
      businessDispatchSubtype: done.subtype,
      partnerId: done.scope.partnerId,
      partnerProgramId: done.scope.programId,
      partnerEntrySlug: done.scope.entrySlug,
      eligibilityVerificationId: order.eligibilityVerificationId,
      amount: task.fare,
    });
    await journey.step("ops reads the invoice", async () => {
      const { ops } = journey;
      await journey.open(ops, "ops", `/billing?orderId=${enc(orderId)}`);
      const card = ops.locator(
        `details[data-invoice-id="${issued.invoiceId}"]`,
      );
      await expect(card).toHaveAttribute("open", "");
      const line = card.locator(`tbody tr[data-order-id="${orderId}"]`);
      await expect(line.locator("td").nth(0)).toHaveText(orderId);
      await expect(line.locator("td").nth(2)).toHaveText(
        opsMoney(own[0]!.amount),
      );
      await expect(card.locator("dl dd").last()).toHaveText(
        opsMoney(issued.amount),
      );
      await line.getByRole("link").click();
      await expect(ops).toHaveURL(
        (url) => url.pathname === `/dispatch/${orderId}`,
      );
      await expect(
        ops.locator(`[data-ops-order-id="${orderId}"]`),
      ).toBeVisible();
    });
    receipts.push({
      slot,
      bookingId: done.bookingId,
      orderId,
      businessDispatchSubtype: done.subtype,
      direction: done.airport?.direction ?? null,
      dispatch: {
        dispatchJobId: done.dispatchJobId,
        assignmentId: done.assignmentId,
        taskId: done.taskId,
        driverId: done.device.pair.driverId,
        vehicleId: done.device.pair.vehicleId,
      },
      completion: {
        orderStatus: "completed",
        taskStatus: task.status,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
        stopCount: task.waypoints?.length ?? 0,
        actualDistanceKm: task.actualDistanceKm,
        actualDurationSec: task.actualDurationSec,
      },
      fare: {
        quoted: asMoney(order.quotedFare),
        actual: asMoney(task.fare),
        partnerPage: done.travel ? "included_in_tour" : "amount_shown",
      },
      invoice: {
        invoiceId: issued.invoiceId,
        periodStart: issued.periodStart,
        periodEnd: issued.periodEnd,
        lineAmount: asMoney(own[0]!.amount),
        invoiceAmount: asMoney(issued.amount),
        lineCount: lines.length,
        otherLineCount,
        linesSumToTotal,
        invoicesForPeriod,
        timesInvoiced: timesInvoiced.get(orderId)!,
        tenantPageRead: true,
        opsPageRead: true,
      },
    });
  }
  return receipts;
}

/** Travel is settled through the agency; it must not appear as a card trip. */
async function outsideCardSettlement(journey: Journey, done: Completed[]) {
  await journey.step("travel stays outside card settlement", async () => {
    const own = new Set(done.map((item) => item.orderId));
    const periods = await journey.api(
      "tenant",
      "/api/tenant/settlement-statements",
    );
    const months = new Set(
      done.map((item) => (item.task.completedAt as string).slice(0, 7)),
    );
    const statements: Data[] = [...periods.items];
    for (const month of months)
      statements.push(
        await journey.api(
          "tenant",
          `/api/tenant/settlement-statements/${month}`,
        ),
      );
    for (const statement of statements)
      demand(
        Array.isArray(statement.lines) &&
          !statement.lines.some((line: Data) => own.has(line.tripId)),
        "TRAVEL_ORDER_IN_CARD_SETTLEMENT",
      );
  });
}

async function newDevice(
  journey: Journey,
  subtype: Booked["subtype"],
): Promise<DriverDevice> {
  return journey.step("SIM driver, vehicle and device", async () => {
    const pair = await journey.supply.pair(journey.fleet, subtype);
    const device = new DriverDevice(
      journey.client,
      journey.ledger,
      journey.sessions.admin,
      pair,
    );
    await device.register();
    return device;
  });
}

async function runSingle(
  journey: Journey,
  caseId: Exclude<CaseId, "travel_group">,
  scope: BookingScope,
): Promise<Pick<CaseReceipt, "orders" | "facts">> {
  const airport = caseId !== "travel_single";
  const device = await newDevice(
    journey,
    airport ? "credit_card_airport_transfer" : "travel_agency_transfer",
  );
  const page = await partnerPage(journey);
  const booked = airport
    ? await bookAirport(
        journey,
        page,
        scope,
        caseId === "airport_pickup" ? "pickup" : "dropoff",
      )
    : await bookTravel(
        journey,
        page,
        scope,
        await newRider(journey, scope, "travel"),
        `SIM-roster-reference-${randomUUID()}`,
      );
  await journey.step("partner opens the confirmation link", async () => {
    await page
      .getByTestId("partner-booking-confirmation")
      .getByRole("link", { name: "Booking confirmation", ...exact })
      .click();
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === `/${scope.entrySlug}/confirmed` &&
        url.searchParams.get("orderId") === booked.orderId,
    );
  });
  const active = await dispatch(journey, booked, device);
  await drive(journey, page, active);
  const done = await complete(journey, page, active);
  if (!airport) await outsideCardSettlement(journey, [done]);
  const orders = await invoice(journey, [{ slot: caseId, done }]);
  return {
    orders,
    facts: {
      affiliation: device.pair.affiliation,
      ...(airport ? { billingMode: journey.areas.airportBillingMode } : {}),
    },
  };
}

async function runGroup(
  journey: Journey,
  scope: BookingScope,
): Promise<Pick<CaseReceipt, "orders" | "facts">> {
  const reader = await newRider(journey, scope, "group");
  const referenceToken = `SIM-group-roster-${randomUUID()}`;
  const planned = nextWindow(journey.leadMinutes);
  const plan = buildGroupPlan(
    journey.runId,
    new Date(planned).toISOString(),
    new Date(planned + 60 * MINUTE).toISOString(),
    journey.client.secrets.add("0900000099"),
  );
  const allocations = allocationsOf(plan);
  const devices = new Map<string, DriverDevice>();
  for (const { slot } of allocations)
    devices.set(slot, await newDevice(journey, "travel_agency_transfer"));
  const page = await partnerPage(journey);
  const booked = new Map<string, Booked>();
  const completed = new Set<string>();
  const stages: string[] = [];
  const done = await runTravelGroup<Booked, Active, Completed>(allocations, {
    book: async (chosen) => {
      const result = await bookTravel(
        journey,
        page,
        scope,
        reader,
        referenceToken,
        { plan, chosen },
      );
      booked.set(chosen.slot, result);
      return result;
    },
    dispatch: (chosen, item) =>
      dispatch(journey, item, devices.get(chosen.slot)!),
    drive: (_chosen, active) => drive(journey, page, active),
    complete: async (_chosen, active) => {
      const result = await complete(journey, page, active);
      completed.add(result.orderId);
      return result;
    },
    readGroup: (stage, count) =>
      journey.step(`tour page: ${stage}`, async () => {
        const whole = count === allocations.length;
        const history = await reader.bookings();
        demand(history.length === allocations.length, "GROUP_BOOKING_COUNT");
        await journey.open(
          page,
          "partner",
          `/${scope.entrySlug}/trips?${new URLSearchParams({ partnerUserRef: reader.partnerUserRef })}`,
        );
        const tour = page
          .getByTestId("partner-tour-booking-groups")
          .locator(
            `article[data-plan-source-id="${plan.source.id}"][data-plan-source-revision="${plan.source.revision}"]`,
          );
        await expect(tour).toContainText(plan.groupCode);
        const [shown, hidden] = [
          "All declared slots completed",
          "Tour has outstanding or conflicting slots",
        ];
        await expect(tour).toContainText(whole ? shown! : hidden!);
        await expect(tour).not.toContainText(whole ? hidden! : shown!);
        await expect(tour.locator("li[data-plan-vehicle-id]")).toHaveCount(
          allocations.length,
        );
        for (const { slot, legId, batchId, vehicleId } of allocations) {
          const own = booked.get(slot)!;
          const rows = history.filter((item) => item.orderId === own.orderId);
          demand(
            rows.length === 1 &&
              rows[0]!.bookingId === own.bookingId &&
              (rows[0]!.orderStatus === "completed") ===
                completed.has(own.orderId),
            "GROUP_BOOKING_STATUS",
            { slot },
          );
          expect(rows[0]!.partnerBookingDetails).toMatchObject({
            planSourceId: plan.source.id,
            planLegId: legId,
            planBatchId: batchId,
            planVehicleId: vehicleId,
          });
          await expect(
            tour
              .locator(
                `li[data-plan-leg-id="${legId}"][data-plan-batch-id="${batchId}"][data-plan-vehicle-id="${vehicleId}"]`,
              )
              .getByRole("link", {
                name: `${own.bookingId} / ${own.orderId}`,
                ...exact,
              }),
          ).toHaveCount(1);
        }
        stages.push(stage);
      }),
  });
  await outsideCardSettlement(journey, done);
  const orders = await invoice(
    journey,
    done.map((item, index) => ({ slot: allocations[index]!.slot, done: item })),
  );
  return {
    orders,
    facts: {
      planSourceId: plan.source.id,
      groupReadbacks: stages,
      affiliation: [
        ...new Set([...devices.values()].map((item) => item.pair.affiliation)),
      ],
    },
  };
}

test("airport both ways and Travel single and group on one shared dev version", async ({
  browser,
}) => {
  const guard = new SecretGuard();
  const record: JourneyRecord = {
    cases: [],
    // Stays when the process is killed; replaced by the real end below.
    stop: { code: "JOURNEY_NOT_FINISHED" },
  };
  const save = () => guard.write(`${ARTIFACT_DIRECTORY}/journey.json`, record);
  await save();
  let journey: Journey | null = null;
  try {
    const client = clientFromEnvironment(guard, "journey");
    const tenantId = required("NONCORE_TENANT_ID");
    const leadMinutes = Number(required("NONCORE_LEAD_MINUTES"));
    const runId = `${required("NONCORE_RUN_ID")}-${randomUUID().slice(0, 8)}`;
    const assertion = await googleAssertionSource(
      client.origins.api,
      required("NONCORE_WIF_SERVICE_ACCOUNT"),
      required("NONCORE_WIF_FEDERATED_TOKEN"),
      (value) => void guard.add(value),
    ).next();
    const ledger = new LedgerStore(
      emptyLedger(runId, tenantId),
      required("NONCORE_LEDGER_PATH"),
    );
    const sessions: Sessions = {
      admin: await openSession(client, ledger, "admin"),
      ops: await openSession(client, ledger, "ops"),
      tenant: await openSession(client, ledger, "tenant", {
        tenantId,
        actorId: required("NONCORE_TENANT_ACTOR_ID"),
        assertion,
      }),
    };
    const supply = new SupplyBuilder(client, ledger, sessions.admin, {
      runId,
      tenantId,
    });
    const active = new Journey(
      browser,
      client,
      ledger,
      sessions,
      supply,
      runId,
      tenantId,
      leadMinutes,
    );
    journey = active;
    active.areas = await active.step("prerequisites", () =>
      requirePrerequisites(client, ledger, sessions.admin, {
        runId,
        leadMinutes,
      }),
    );
    active.fleet = await active.step("SIM fleet", () => supply.fleet());
    const airport = await active.step("SIM airport entry", () =>
      supply.bookingEntry("airport"),
    );
    const travel = await active.step("SIM Travel entry", () =>
      supply.bookingEntry("travel"),
    );
    active.ops = await active.page("ops", sessions.ops);
    record.stop = null;
    for (const [caseId, run] of [
      ["airport_pickup", () => runSingle(active, "airport_pickup", airport)],
      ["airport_dropoff", () => runSingle(active, "airport_dropoff", airport)],
      ["travel_single", () => runSingle(active, "travel_single", travel)],
      ["travel_group", () => runGroup(active, travel)],
    ] as const) {
      record.stop = { code: "JOURNEY_NOT_FINISHED", stage: caseId };
      await save();
      try {
        const result = await run();
        record.cases.push({ caseId, status: "completed", ...result });
      } catch (error) {
        const { code, facts } = safeStop(error, caseId);
        record.cases.push({
          caseId,
          status: "failed",
          orders: [],
          failure: { code, ...facts },
        });
        // Later cases would only add records to a version or a time that is
        // already wrong.
        if (code.startsWith("RUNTIME_") || code === "JOURNEY_TIMEOUT")
          throw error;
      }
      await save();
    }
    record.stop = null;
  } catch (error) {
    const { code, facts } = safeStop(error, "journey");
    record.stop = { code, ...facts };
  } finally {
    await journey?.close();
    await save();
  }
  const failed = record.cases.filter((item) => item.status !== "completed");
  if (record.stop) throw new JourneyStop(record.stop.code, record.stop);
  if (failed.length)
    throw new JourneyStop("CASES_FAILED", {
      missing: failed.map(
        (item) => `${item.caseId}:${item.failure?.code}@${item.failure?.stage}`,
      ),
    });
});
