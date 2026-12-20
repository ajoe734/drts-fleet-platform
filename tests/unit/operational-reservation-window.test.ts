import type { CreateTenantBookingCommand } from "@drts/contracts";
import type { APIRequestContext } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OwnedMobilityController } from "../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import manifest from "../e2e/fixtures/operational-browser-journeys.json";
import { runSetup, type Journey } from "../e2e/operational-document-upload";
import {
  admin,
  harness,
} from "./system-remediation/sr-accept-001/partner-fare-invoice-fixture";

const journey = manifest.journeys.find(
  (item) => item.id === "tenant-ops-dispatch-intent",
) as Journey;

function setupRequest() {
  const fetch = vi.fn(
    async (
      url: string,
      options: {
        method: string;
        data?: unknown;
        headers: Record<string, string>;
      },
    ) => ({
      status: () => 200,
      url: () => url,
      headers: () => ({ "x-drts-candidate-sha": "unit" }),
      json: async () => ({
        data:
          options.method === "GET"
            ? { order_id: "order-unit" }
            : { booking_id: "booking-unit" },
      }),
    }),
  );
  return { request: { fetch } as unknown as APIRequestContext, fetch };
}

describe("operational tenant reservation window", () => {
  beforeEach(() => {
    vi.stubEnv("DRTS_DEV_API_BASE_URL", "https://api.example.test");
    vi.stubEnv(
      "DRTS_DEV_TENANT_CONSOLE_BASE_URL",
      "https://tenant.example.test",
    );
    vi.stubEnv("DRTS_CANDIDATE_SHA", "unit");
    vi.stubEnv("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES", "1");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // UTC request instants from the two traces per shared release, plus midnight.
  it.each([
    "2026-12-16T14:46:57.415Z",
    "2026-12-16T14:45:15.900Z",
    "2026-12-17T09:44:39.165Z",
    "2026-12-17T09:43:26.649Z",
    "2026-12-19T09:19:16.983Z",
    "2026-12-19T09:18:03.065Z",
    "2026-12-20T23:59:59.999Z",
  ])("creates a booking from the setup POST at %s", async (instant) => {
    const now = vi.fn(() => Date.parse(instant));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(instant));
    const { request, fetch } = setupRequest();
    const context = { request, record: vi.fn(), now };
    await runSetup(context, journey, {
      runId: "unit",
      tenantSessionToken: "tenant",
      dispatchSessionToken: "dispatch",
    });
    const [url, post] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/api/tenant/bookings");
    expect(post.method).toBe("POST");
    const { mobility } = harness();
    const controller = new OwnedMobilityController(
      mobility,
      mobility.getIdempotencyService(),
    );
    const body = post.data as CreateTenantBookingCommand;
    const result = await controller.createTenantBooking(
      body,
      admin,
      post.headers["x-tenant-id"],
      undefined,
      undefined,
      post.headers["idempotency-key"],
    );
    expect(result.data.bookingId).toBeTruthy();
    expect(
      Date.parse(body.reservationWindowEnd) -
        Date.parse(body.reservationWindowStart),
    ).toBe(3600000);
    expect(now).toHaveBeenCalledTimes(1);
  });
});
