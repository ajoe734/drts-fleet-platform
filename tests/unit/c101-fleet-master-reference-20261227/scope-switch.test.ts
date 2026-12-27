import { expect, it, vi } from "vitest";
import {
  createRevenueShareRule,
  EMPTY_RULE_FORM,
  listRevenueShareRules,
  type FleetPartnerRevenueShareRuleRecord,
} from "../../../apps/platform-admin-web/app/fleet-partners/fleet-partner-shared";

const scopes = [
  { appliesTo: "all_trips", target: {} },
  { appliesTo: "service_product", target: { serviceProduct: "airport" } },
  { appliesTo: "tenant_program", target: { tenantServiceProgramId: "tp1" } },
  { appliesTo: "platform_source", target: { sourcePlatform: "enterprise" } },
  { appliesTo: "driver_group", target: { driverGroupId: "vm-blue" } },
] as const;

// The form retains text from previous selections when the visible scope changes.
const retained = {
  serviceProduct: "airport",
  tenantServiceProgramId: "tp1",
  sourcePlatform: "enterprise",
  driverGroup: "vm-blue",
};

function visibleScope(row: FleetPartnerRevenueShareRuleRecord) {
  return Object.fromEntries(
    Object.entries({
      serviceProduct: row.serviceProduct,
      tenantServiceProgramId: row.tenantServiceProgramId,
      sourcePlatform: row.sourcePlatform,
      driverGroupId: row.driverGroup,
    }).filter(([, value]) => value !== undefined),
  );
}

type Client = Parameters<typeof createRevenueShareRule>[0];

it.each(scopes)(
  "submits only the selected $appliesTo target",
  async ({ appliesTo, target }) => {
    const post = vi.fn(async (_url: string, { body }: { body: object }) => ({
      ruleId: "new",
      ...body,
    }));
    const row = await createRevenueShareRule(
      { post } as unknown as Client,
      "f",
      {
        ...EMPTY_RULE_FORM,
        ...retained,
        appliesTo,
        rateBps: "850",
        effectiveFrom: "2026-12-25",
      },
    );
    expect(post.mock.calls[0]?.[1].body).toStrictEqual({
      appliesTo,
      ...target,
      formula: "percent_of_gross",
      effectiveFrom: "2026-12-25",
      rateBps: 850,
    });
    expect(row.appliesTo).toBe(appliesTo);
    expect(visibleScope(row)).toEqual(target);
  },
);

it.each(scopes)(
  "reads only the active $appliesTo target on legacy rules",
  async ({ appliesTo, target }) => {
    const { driverGroup, ...other } = retained;
    const legacy = {
      ruleId: "prior",
      appliesTo,
      ...other,
      driverGroupId: driverGroup,
    };
    const client = { getList: async () => [legacy] } as unknown as Client;
    const rows = await listRevenueShareRules(client, "f");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ruleId: "prior", appliesTo });
    expect(visibleScope(rows[0]!)).toEqual(target);
  },
);
