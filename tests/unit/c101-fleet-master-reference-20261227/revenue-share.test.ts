import { afterEach, expect, it, vi } from "vitest";
import { FleetPartnerController } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.controller";
import { FleetPartnerService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.service";
import {
  createRevenueShareRule,
  EMPTY_RULE_FORM,
  listRevenueShareRules,
  normalizeRuleRecord,
} from "../../../apps/platform-admin-web/app/fleet-partners/fleet-partner-shared";
import { ApiClient } from "../../../packages/api-client/src";

afterEach(() => {
  vi.unstubAllGlobals();
});

const effectiveFrom = "2026-12-25";

it("reads the group's scope from the persisted rule contract", () => {
  expect(
    normalizeRuleRecord({
      ruleId: "blue",
      appliesTo: "driver_group",
      driverGroupId: "vm-blue",
    }),
  ).toMatchObject({
    ruleId: "blue",
    appliesTo: "driver_group",
    driverGroup: "vm-blue",
  });
});

it("uses the form's group rule only for matching affiliations on the same fleet", async () => {
  const trips = ["blue", "red"].map((color) => ({
    driverId: `driver-${color}`,
    orderId: `order-${color}`,
    completedAt: "2026-12-26T10:00:00.000Z",
    orderSource: "enterprise",
    businessDispatchSubtype: "enterprise_dispatch",
    partnerId: null,
    platformFundedDiscount: { currency: "TWD", amountMinor: 0 },
  }));
  // Synthetic billing inputs only. The service selects the rules and calculates the shares.
  const billing = {
    generateDriverStatements: async () => {},
    listSettlementTripsForPeriodMonth: async () => trips,
    listDriverStatements: () =>
      trips.map(({ driverId, orderId }) => ({
        driverId,
        lines: [
          {
            orderId,
            grossEarning: { currency: "TWD", amountMinor: 100000 },
            netAmount: { currency: "TWD", amountMinor: 90000 },
          },
        ],
      })),
  };
  const fleet = new FleetPartnerService(
    billing as never,
    undefined!,
    undefined!,
  );
  const controller = new FleetPartnerController(
    fleet,
    undefined!,
    undefined!,
    undefined!,
    undefined!,
  );
  const { fleetPartnerId } = await fleet.createFleetPartner({
    legalName: "Synthetic Fleet",
    displayName: "Test Fleet",
    businessRegistrationNo: "SIM-101",
    contactName: "Test",
    contactPhone: "SIM-101",
    partnershipType: "fleet_management",
  });
  for (const color of ["blue", "red"]) {
    await fleet.createDriverFleetAffiliation(`driver-${color}`, {
      fleetPartnerId,
      affiliationType: "managed_by",
      effectiveFrom,
      driverGroupId: `vm-${color}`,
    });
  }
  const client = new ApiClient({
    baseUrl: "http://fleet.test",
  }) as unknown as Parameters<typeof createRevenueShareRule>[0];
  const commands: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(new URL(url).pathname).toBe(
      `/api/admin/fleet-partners/${fleetPartnerId}/revenue-share-rules`,
    );
    if (init.method === "POST") {
      const command = JSON.parse(String(init.body));
      commands.push(command);
      return Response.json(
        controller.createRevenueShareRule(fleetPartnerId, command),
      );
    }
    return Response.json(controller.listRevenueShareRules(fleetPartnerId));
  });
  const form = { ...EMPTY_RULE_FORM, effectiveFrom, rateBps: "500" };
  const general = await createRevenueShareRule(client, fleetPartnerId, form);
  const lines = async () =>
    (await fleet.listFleetPartnerStatements(fleetPartnerId, "2026-12")).flatMap(
      (s) => s.lines,
    );
  const baseLine = {
    ruleId: general.ruleId,
    shareAmount: { amountMinor: 5000 },
  };
  expect(await lines()).toMatchObject([baseLine, baseLine]);

  const group = await createRevenueShareRule(client, fleetPartnerId, {
    ...form,
    appliesTo: "driver_group",
    driverGroup: "vm-blue",
    rateBps: "850",
  });
  expect(commands[1]).toEqual({
    appliesTo: "driver_group",
    driverGroupId: "vm-blue",
    formula: "percent_of_gross",
    rateBps: 850,
    effectiveFrom,
  });
  expect(group.driverGroup).toBe("vm-blue");
  expect(await listRevenueShareRules(client, fleetPartnerId)).toContainEqual(
    group,
  );
  expect(await lines()).toMatchObject([
    {
      orderId: "order-blue",
      ruleId: group.ruleId,
      shareAmount: { amountMinor: 8500 },
      metadata: { appliesTo: "driver_group", driverGroupId: "vm-blue" },
    },
    {
      ...baseLine,
      orderId: "order-red",
      metadata: { appliesTo: "all_trips", driverGroupId: "vm-red" },
    },
  ]);

  for (const scope of [
    { appliesTo: "service_product", serviceProduct: "airport" },
    { appliesTo: "tenant_program", tenantServiceProgramId: "tenant-1" },
    { appliesTo: "platform_source", sourcePlatform: "api" },
  ] as const) {
    const rule = await createRevenueShareRule(client, fleetPartnerId, {
      ...form,
      driverGroup: "vm-blue",
      ...scope,
    });
    expect(rule).toMatchObject(scope);
    expect(commands.at(-1)).not.toHaveProperty("driverGroupId");
  }
});
