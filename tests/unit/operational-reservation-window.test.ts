import type { CreateTenantBookingCommand } from "@drts/contracts";
import type { APIRequestContext } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deepToSnakeCase } from "../../apps/api/src/common/snake-case.interceptor";
import { OwnedMobilityController } from "../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import manifest from "../e2e/fixtures/operational-browser-journeys.json";
import {
  runSetup,
  type HttpRequestSetup,
  type Journey,
  type TemplateVariables,
} from "../e2e/operational-document-upload";
import {
  admin,
  harness,
} from "./system-remediation/sr-accept-001/partner-fare-invoice-fixture";

const journey = manifest.journeys.find(
  (item) => item.id === "tenant-ops-dispatch-intent",
) as Journey;
const create = journey.setup![0] as HttpRequestSetup;
const tenantId = "10000000-0000-0000-0000-000000000201";
const bookingUrl = "https://api.example.test/api/tenant/bookings";

// Exercise the real booking policy and captures. Replace HTTP, session identity,
// storage, geo/fare providers and the final dispatch action with in-memory ports.
function setupRequest(runId = "unit") {
  const { mobility } = harness();
  const controller = new OwnedMobilityController(
    mobility,
    mobility.getIdempotencyService(),
  );
  const variables: TemplateVariables = {
    runId,
    tenantSessionToken: "tenant",
    dispatchSessionToken: "dispatch",
  };
  const fetch = vi.fn(
    async (
      url: string,
      options: {
        method: string;
        data?: unknown;
        headers: Record<string, string>;
      },
    ) => {
      let result: unknown;
      if (url === bookingUrl && options.method === "POST") {
        result = await controller.createTenantBooking(
          options.data as CreateTenantBookingCommand,
          admin,
          options.headers["x-tenant-id"],
          undefined,
          undefined,
          options.headers["idempotency-key"],
        );
      } else if (options.method === "GET") {
        result = await controller.getTenantBooking(
          url.split("/").pop()!,
          tenantId,
        );
      }
      return {
        status: () => 200,
        url: () => url,
        headers: () => ({ "x-drts-candidate-sha": "unit" }),
        json: async () => deepToSnakeCase(result),
      };
    },
  );
  const request = { fetch } as unknown as APIRequestContext;
  return {
    context: { request, record: vi.fn() },
    fetch,
    variables,
    controller,
  };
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
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // Two UTC traces per shared release, then minute, midnight and year boundaries.
  it.each([
    ["2026-12-16T14:46:57.415Z", "2026-12-17T14:47:00.000Z"],
    ["2026-12-16T14:45:15.900Z", "2026-12-17T14:46:00.000Z"],
    ["2026-12-17T09:44:39.165Z", "2026-12-18T09:45:00.000Z"],
    ["2026-12-17T09:43:26.649Z", "2026-12-18T09:44:00.000Z"],
    ["2026-12-19T09:19:16.983Z", "2026-12-20T09:20:00.000Z"],
    ["2026-12-19T09:18:03.065Z", "2026-12-20T09:19:00.000Z"],
    ["2026-12-20T06:15:30.000Z", "2026-12-21T06:16:00.000Z"],
    ["2026-12-20T23:59:59.999Z", "2026-12-22T00:00:00.000Z"],
    ["2026-12-30T23:00:00.000Z", "2026-12-31T23:00:00.000Z"],
    ["2026-12-31T23:00:00.001+08:00", "2027-01-01T15:01:00.000Z"],
  ])(
    "creates a booking from the setup POST at %s",
    async (instant, expectedStart) => {
      const now = vi.fn(() => Date.parse(instant));
      // The API sees a later time than the setup clock.
      vi.setSystemTime(Date.parse(instant) + 30_000);
      const { context, fetch, variables } = setupRequest();
      await runSetup({ ...context, now }, journey, variables);
      expect(now).toHaveBeenCalledTimes(1);
      expect(variables).not.toHaveProperty("futureReservationWindowStart");
      const [url, post] = fetch.mock.calls[0]!;
      expect(url).toBe(bookingUrl);
      expect(post.method).toBe("POST");
      expect(post.data).toEqual({
        ...(create.body as CreateTenantBookingCommand),
        reservationWindowStart: expectedStart,
        reservationWindowEnd: new Date(
          Date.parse(expectedStart) + 3_600_000,
        ).toISOString(),
      });
    },
  );

  it.each(["", "-route"])(
    "preserves the %s entry's identity, captures and timeout",
    async (suffix) => {
      vi.stubEnv("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES", undefined);
      vi.stubEnv("MULTI_TAXI_MIN_LEAD_TIME_MINUTES", undefined);
      vi.setSystemTime(new Date("2026-12-31T23:59:00Z"));
      const runId = `${journey.id}${suffix}-unit`;
      const { context, fetch, variables, controller } = setupRequest(runId);
      await runSetup(context, journey, variables);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[0]![1]).toMatchObject({
        headers: {
          authorization: "Bearer tenant",
          "x-tenant-id": tenantId,
          "idempotency-key": `operational-create-${runId}`,
        },
        data: {
          reservationWindowStart: "2027-01-01T23:59:00.000Z",
          reservationWindowEnd: "2027-01-02T00:59:00.000Z",
        },
      });
      expect(fetch.mock.calls[1]![0]).toBe(
        `https://tenant.example.test/control-plane-proxy/tenant/bookings/${variables.tenantBookingId}`,
      );
      expect(fetch.mock.calls[2]).toMatchObject([
        `https://api.example.test/api/orders/${variables.tenantOrderId}/dispatch-timeout`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer dispatch",
            "x-tenant-id": tenantId,
            "idempotency-key": `operational-dispatch-timeout-${runId}`,
          },
          data: { timeoutReasonCode: "matching_timeout" },
        },
      ]);
      await expect(
        controller.getTenantBooking(
          String(variables.tenantBookingId),
          "other-tenant",
        ),
      ).rejects.toMatchObject({
        status: 404,
        response: { error: { code: "BOOKING_NOT_FOUND" } },
      });
    },
  );

  it.each([1, 15])(
    "leaves fixed windows subject to the %i-minute API cutoff",
    async (lead) => {
      vi.stubEnv("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES", String(lead));
      const instant = Date.parse("2026-12-19T09:18:03.065Z");
      vi.setSystemTime(instant);
      const now = vi.fn();
      const cutoff = instant + lead * 60_000;
      for (const start of [instant - 1, cutoff - 1, cutoff]) {
        const body = {
          ...(create.body as CreateTenantBookingCommand),
          reservationWindowStart: new Date(start).toISOString(),
          reservationWindowEnd: new Date(start + 3_600_000).toISOString(),
        };
        const fixed = { ...journey, setup: [{ ...create, body }] };
        const { context, fetch, variables } = setupRequest();
        const result = runSetup({ ...context, now }, fixed, variables);
        if (start === cutoff) {
          await expect(result).resolves.toBeUndefined();
        } else {
          await expect(result).rejects.toMatchObject({
            status: 400,
            response: { error: { code: "TOO_SOON_TO_BOOK" } },
          });
        }
        expect(fetch.mock.calls[0]![1].data).toEqual(body);
      }
      expect(now).not.toHaveBeenCalled();
    },
  );

  it("rejects a partial relative window before sending a request", async () => {
    const body = {
      ...(create.body as CreateTenantBookingCommand),
      reservationWindowEnd: "fixed",
    };
    const { context, fetch, variables } = setupRequest();
    await expect(
      runSetup(
        context,
        { ...journey, setup: [{ ...create, body }] },
        variables,
      ),
    ).rejects.toThrow(/both start and end/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
