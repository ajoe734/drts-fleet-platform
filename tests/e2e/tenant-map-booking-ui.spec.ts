/**
 * MAP-FE-TEN-001 — Tenant console booking map alignment.
 *
 * Drives the real shared `AddressMapPairPicker` embedded in the tenant console
 * booking form (`/bookings/new`) with the geo provider proxy (`/api/geo/*`)
 * stubbed, so the flow is deterministic without a live geo backend:
 *   - search -> candidate selection pins both stops (dispatch-ready coordinates),
 *   - a serviceable evaluation shows the "inside the service area" state,
 *   - a not_serviceable evaluation blocks submission (client half of the
 *     backend serviceability gate — the backend enforces it independently).
 *
 * Run with `playwright.tenant-map-booking.config.ts`, which boots the tenant
 * console dev server. Requires the tenant console page shell to load its
 * directories from the configured backend.
 */
import type { CreateTenantBookingCommand } from "@drts/contracts";
import { expect, test, type Locator, type Page } from "@playwright/test";

const PICKUP_CANDIDATE = {
  candidateId: "cand-pickup-1",
  provider: "mock",
  providerCandidateId: "cand-pickup-1",
  placeId: "place-pickup-1",
  displayName: "Taipei 101",
  address: "台北市信義區信義路五段 7 號",
  normalizedAddress: "台北市信義區信義路五段 7 號",
  location: { lat: 25.0338, lng: 121.5645 },
  confidence: "exact",
  accuracyM: 5,
};

const DROPOFF_CANDIDATE = {
  candidateId: "cand-dropoff-1",
  provider: "mock",
  providerCandidateId: "cand-dropoff-1",
  placeId: "place-dropoff-1",
  displayName: "Taoyuan Airport T1",
  address: "桃園國際機場第一航廈",
  normalizedAddress: "桃園國際機場第一航廈",
  location: { lat: 25.0797, lng: 121.2342 },
  confidence: "exact",
  accuracyM: 5,
};

function serviceabilityResult(
  decision: "serviceable" | "not_serviceable",
  reason: string,
) {
  return {
    decision,
    serviceProductType: "enterprise_dispatch",
    evaluatedAt: "2026-07-01T00:00:00.000Z",
    stops: [],
    serviceAreaCodes: decision === "serviceable" ? ["core"] : [],
    geometryVersionRefs: ["v1"],
    reasonCodes: [`overall_${decision}`],
    reasonMessages: [reason],
  };
}

async function stubGeoProvider(
  page: Page,
  decision: "serviceable" | "not_serviceable" | "outage",
) {
  if (decision === "outage") {
    await page.route("**/api/geo/health", (route) =>
      route.fulfill({
        json: { provider: "mock", mode: "unavailable", status: "unhealthy" },
      }),
    );
  } else {
    await page.route("**/api/geo/health", (route) =>
      route.fulfill({
        json: { provider: "mock", mode: "mock", status: "healthy" },
      }),
    );
  }
  await page.route("**/api/geo/search**", (route) => {
    const url = new URL(route.request().url());
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const candidate = q.includes("air") ? DROPOFF_CANDIDATE : PICKUP_CANDIDATE;
    return route.fulfill({
      json: {
        candidates: [candidate],
        provider: "mock",
        generatedAt: "2026-07-01T00:00:00.000Z",
      },
    });
  });
  await page.route("**/api/geo/reverse", (route) =>
    route.fulfill({
      json: {
        address: {
          address: "Map selection",
          ...route.request().postDataJSON().location,
        },
      },
    }),
  );
  await page.route("**/api/geo/evaluate-service-area", (route) => {
    if (decision === "outage") {
      return route.fulfill({ status: 503, json: { error: "provider outage" } });
    }
    return route.fulfill({
      json: serviceabilityResult(
        decision,
        decision === "serviceable"
          ? "Inside the published service area."
          : "Selected stop is outside the service area.",
      ),
    });
  });
}

function pickers(page: Page) {
  const stops = page.locator("[data-address-map-picker]");
  return { pickup: stops.first(), dropoff: stops.last() };
}

async function chooseCandidate(picker: Locator, name: string) {
  await picker.getByLabel("Search address").fill(name);
  await picker.getByRole("button", { name: "Search", exact: true }).click();
  await picker
    .getByRole("option")
    .getByRole("button", { name: new RegExp(name) })
    .click();
}

async function applyManualPoint(
  picker: Locator,
  lat: string,
  lng: string,
  reason: string,
) {
  await picker
    .getByRole("button", { name: "Enter coordinates manually" })
    .click();
  await picker.getByLabel("Latitude").fill(lat);
  await picker.getByLabel("Longitude").fill(lng);
  await picker.getByLabel("Reason for manual location").fill(reason);
  await picker.getByRole("button", { name: "Use this location" }).click();
}

async function openBooking(
  page: Page,
  decision: Parameters<typeof stubGeoProvider>[1],
) {
  await stubGeoProvider(page, decision);
  const policyPreview = { requested: 0, answered: 0 };
  await page.route("**/api/bookings/policy-preview", async (route) => {
    policyPreview.requested += 1;
    await route.fulfill({ json: {} });
    policyPreview.answered += 1;
  });
  const posts: CreateTenantBookingCommand[] = [];
  await page.route("**/api/bookings/create", async (route) => {
    expect(route.request().method()).toBe("POST");
    posts.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      json: {
        ok: true,
        booking: { bookingId: "BK-123", status: "accepted" },
        receipt: {
          actionId: "map-action",
          auditId: "map-audit",
          resourceType: "booking",
          resourceId: "BK-123",
          status: "accepted",
          message:
            "Booking command accepted. External confirmation is still pending.",
        },
        auditHref: null,
        crossAppLinks: [],
      },
    });
  });
  await page.goto("/bookings/new?subtype=enterprise_dispatch&passengerId=p-1");
  // The passenger shortcut is applied in a client effect after hydration.
  await expect(page.getByLabel("Passenger name")).toHaveValue("Test Passenger");
  await page.getByLabel("Cost center").selectOption("CC1");
  const submit = page.getByRole("button", {
    name: "Create booking",
    exact: true,
  });
  async function submitOnce() {
    // The form requests one policy preview 300 ms after it becomes complete and
    // disables the submit button until the answer is shown. A click that meets
    // that moment is lost without an error, so let the preview finish first.
    // Moving a pin requests no further preview: the address text stays filled
    // in, and the preview does not depend on the coordinates.
    const onlyPreviewDone = { requested: 1, answered: 1 };
    await expect
      .poll(() => policyPreview, {
        message: "policy preview requested and answered before submitting",
      })
      .toEqual(onlyPreviewDone);
    // This label reads "Refreshing" for as long as the button is held back.
    await expect(page.getByText("Auto preview", { exact: true })).toBeVisible();
    await expect(submit).toBeEnabled();
    await submit.click();
    try {
      await expect(
        page.getByText("Booking command accepted.", { exact: false }),
      ).toBeVisible();
    } catch (error) {
      const buttons = await page
        .locator('button[type="submit"]')
        .evaluateAll((found) =>
          (found as HTMLButtonElement[]).map(
            (button) =>
              `"${button.textContent?.trim()}" ${button.disabled ? "disabled" : "enabled"}`,
          ),
        )
        .catch((reason: unknown) => [`unreadable (${String(reason)})`]);
      throw new Error(
        [
          "No booking confirmation after one click on the submit button.",
          `create requests: ${posts.length}`,
          `policy previews: ${policyPreview.requested} requested, ${policyPreview.answered} answered`,
          `submit button: ${buttons.join("; ") || "not on the page"}`,
          error instanceof Error ? error.message : String(error),
        ].join("\n"),
        { cause: error },
      );
    }
    await expect(page).toHaveURL(/\/bookings\/BK-123$/);
    expect(posts).toHaveLength(1);
    // The form stays open for 1.2 s after acceptance, longer than the 300 ms
    // delay, so a preview caused by the last edit would be counted by now.
    expect(policyPreview).toEqual(onlyPreviewDone);
    return posts[0]!;
  }
  return { ...pickers(page), posts, submit, submitOnce };
}

async function displayedPoint(picker: Locator) {
  const text = await picker.getByText(/^Coordinates:/).innerText();
  const match = text.match(/Coordinates:\s*(-?[\d.]+),\s*(-?[\d.]+)/);
  expect(match).toBeTruthy();
  return { lat: Number(match![1]), lng: Number(match![2]) };
}

test.describe("tenant console booking map alignment", () => {
  // `next dev` compiles a page on its first request, and that alone can outlast
  // the redirect check after the first booking. Compile the page the redirect
  // opens before the tests start.
  test.beforeAll(async ({ request }) => {
    const response = await request.get("/bookings/BK-123", {
      headers: { cookie: "drts_tenant_session=mock-session-token" },
    });
    expect(response.ok()).toBe(true);
    expect(response.url()).toMatch(/\/bookings\/BK-123$/);
  });

  test.beforeEach(async ({ context }) => {
    await context.addCookies([
      {
        name: "drts_tenant_session",
        value: "mock-session-token",
        domain: "127.0.0.1",
        path: "/",
      },
      {
        name: "drts_tenant_csrf",
        value: "mock-csrf-token",
        domain: "127.0.0.1",
        path: "/",
      },
      { name: "drts-locale-v2", value: "en", domain: "127.0.0.1", path: "/" },
    ]);
    await context.setExtraHTTPHeaders({ "x-csrf-token": "mock-csrf-token" });
  });

  for (const decision of ["serviceable", "not_serviceable"] as const) {
    test(
      decision + " stops control submission on an otherwise valid booking",
      async ({ page }) => {
        const { pickup, dropoff, posts, submit, submitOnce } =
          await openBooking(page, decision);
        await chooseCandidate(pickup, PICKUP_CANDIDATE.displayName);
        await chooseCandidate(dropoff, DROPOFF_CANDIDATE.displayName);
        if (decision === "not_serviceable") {
          await expect(
            page.getByText("Outside the service area", { exact: true }).first(),
          ).toBeVisible();
          await expect(submit).toBeDisabled();
          expect(posts).toHaveLength(0);
          return;
        }
        await expect(
          page.getByText("Inside the service area", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Outside the service area", { exact: true }),
        ).toHaveCount(0);
        expect(await submitOnce()).toMatchObject({
          pickup: PICKUP_CANDIDATE.location,
          dropoff: DROPOFF_CANDIDATE.location,
        });
      },
    );
  }

  for (const decision of ["outage", "serviceable"] as const) {
    test(
      decision + " provider with two manually confirmed pins",
      async ({ page }) => {
        const { pickup, dropoff, posts, submit, submitOnce } =
          await openBooking(page, decision);
        if (decision === "outage") {
          await expect(
            page.getByText(/Address provider is down/),
          ).toBeVisible();
          await expect(pickup.getByLabel("Search address")).toBeDisabled();
          await expect(
            pickup.getByRole("button", { name: "Search", exact: true }),
          ).toBeDisabled();
          await expect(submit).toBeDisabled();
        }
        await applyManualPoint(pickup, "25.033", "121.565", "Pickup confirmed");
        await applyManualPoint(
          dropoff,
          "25.044",
          "121.575",
          "Dropoff confirmed",
        );
        if (decision === "outage") {
          expect(await displayedPoint(pickup)).toEqual({
            lat: 25.033,
            lng: 121.565,
          });
          expect(await displayedPoint(dropoff)).toEqual({
            lat: 25.044,
            lng: 121.575,
          });
          await expect(submit).toBeDisabled();
          expect(posts).toHaveLength(0);
          return;
        }
        expect(await submitOnce()).toMatchObject({
          pickup: {
            lat: 25.033,
            lng: 121.565,
            manualOverrideReason: "Pickup confirmed",
          },
          dropoff: {
            lat: 25.044,
            lng: 121.575,
            manualOverrideReason: "Dropoff confirmed",
          },
        });
      },
    );
  }

  // Each successful booking navigates away. The address editor's independent
  // save/reload contract is exercised by address-handoff.test.tsx.
  for (const mode of [
    "unchanged",
    "keyboard",
    "drag",
    "manual",
    "map click",
    "clear",
  ] as const) {
    test("saved pickup — " + mode, async ({ page }) => {
      const { pickup, dropoff, posts, submit, submitOnce } = await openBooking(
        page,
        "serviceable",
      );
      await page.getByLabel("Saved pickup").selectOption("addr-001");
      await chooseCandidate(dropoff, DROPOFF_CANDIDATE.displayName);
      await expect(submit).toBeEnabled();
      const original = { lat: 25.033, lng: 121.565 };
      expect(await displayedPoint(pickup)).toEqual(original);

      if (mode === "clear") {
        await pickup
          .getByRole("button", { name: "Clear", exact: true })
          .click();
        await expect(pickup.getByText(/^Coordinates:/)).toHaveCount(0);
        await expect(submit).toBeDisabled();
        expect(posts).toHaveLength(0);
        return;
      }
      if (mode === "unchanged") {
        expect(await submitOnce()).toMatchObject({
          pickupAddressId: "addr-001",
          pickup: { ...original, addressId: "addr-001" },
          dropoff: DROPOFF_CANDIDATE.location,
        });
        return;
      }

      const pin = pickup.locator("g[role=button]");
      const map = pickup.locator("svg[role=img]");
      let reason = "Pin adjusted manually.";
      if (mode === "keyboard") {
        await pin.press("ArrowUp");
      } else if (mode === "manual") {
        await applyManualPoint(pickup, "25.055", "121.585", "   ");
        await expect(
          pickup.getByText("Reason for manual location", { exact: true }),
        ).toHaveCount(2);
        expect(await displayedPoint(pickup)).toEqual(original);
        reason = "Caller confirmed entrance";
        await pickup.getByLabel("Reason for manual location").fill(reason);
        await pickup.getByRole("button", { name: "Use this location" }).click();
        expect(await displayedPoint(pickup)).toEqual({
          lat: 25.055,
          lng: 121.585,
        });
      } else {
        await map.scrollIntoViewIfNeeded();
        const bounds = await map.boundingBox();
        expect(bounds).not.toBeNull();
        if (mode === "drag") {
          await pin.dragTo(map, {
            targetPosition: { x: bounds!.width * 0.7, y: bounds!.height * 0.7 },
          });
        } else {
          await map.click({
            position: { x: bounds!.width * 0.2, y: bounds!.height * 0.2 },
          });
          reason = "agent_map_click";
        }
      }
      await expect.poll(() => displayedPoint(pickup)).not.toEqual(original);
      const moved = await displayedPoint(pickup);
      const command = await submitOnce();
      expect(command).not.toHaveProperty("pickupAddressId");
      expect(command.pickup).not.toHaveProperty("addressId");
      expect(command.pickup).toMatchObject({
        ...moved,
        manualOverrideReason: reason,
      });
      expect(command.dropoff).toMatchObject(DROPOFF_CANDIDATE.location);
    });
  }
});
