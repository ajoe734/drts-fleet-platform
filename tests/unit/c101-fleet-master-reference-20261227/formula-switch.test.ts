import { expect, it, vi } from "vitest";
import {
  createRevenueShareRule,
  EMPTY_RULE_FORM,
  formatMoneyMinor,
  listRevenueShareRules,
} from "../../../apps/platform-admin-web/app/fleet-partners/fleet-partner-shared";

type Client = Parameters<typeof createRevenueShareRule>[0];
const effectiveFrom = "2026-12-25";

// Switching formulas leaves both inputs populated. Only tiered bonuses use both.
const cases = [
  {
    formula: "fixed_per_trip",
    inputs: { rateBps: 850, fixedAmountMinor: 4300 },
    expected: { fixedAmountMinor: 4300 },
  },
  {
    formula: "monthly_fixed",
    inputs: { rateBps: 850, fixedAmountMinor: 6500 },
    expected: { fixedAmountMinor: 6500 },
  },
  {
    formula: "percent_of_gross",
    inputs: { rateBps: 850, fixedAmountMinor: 4300 },
    expected: { rateBps: 850 },
  },
  {
    formula: "tiered_bonus",
    inputs: { rateBps: 3, fixedAmountMinor: 6500 },
    expected: { rateBps: 3, fixedAmountMinor: 6500 },
  },
] as const;

it.each(["zh", "en"])(
  "keeps fractional rule and statement amounts in %s without rounding to whole dollars",
  (locale) => {
    expect(formatMoneyMinor(locale, 6550)).toMatch(/65\.50$/);
    expect(formatMoneyMinor(locale, 4301)).toMatch(/43\.01$/);
    expect(formatMoneyMinor(locale, 4300)).toMatch(/43$/);
    expect(formatMoneyMinor(locale, 0)).toMatch(/\$0$/);
    expect(formatMoneyMinor(locale, undefined)).toBe("—");
  },
);

it.each(cases)(
  "submits only the values used by $formula after a formula switch",
  async ({ formula, inputs, expected }) => {
    const post = vi.fn(async (_url: string, { body }: { body: object }) => ({
      ruleId: "new",
      ...body,
    }));
    const rule = await createRevenueShareRule(
      { post } as unknown as Client,
      "fleet",
      {
        ...EMPTY_RULE_FORM,
        appliesTo: "driver_group",
        driverGroup: "vm-blue",
        formula,
        rateBps: String(inputs.rateBps),
        fixedAmountMinor: String(inputs.fixedAmountMinor),
        effectiveFrom,
      },
    );
    expect(post.mock.calls[0]?.[1].body).toStrictEqual({
      appliesTo: "driver_group",
      driverGroupId: "vm-blue",
      formula,
      effectiveFrom,
      ...expected,
    });
    expect(rule).toMatchObject({ ruleId: "new", formula, ...expected });
  },
);

it.each(cases)(
  "reads the active $formula values from a legacy rule with both fields",
  async ({ formula, inputs, expected }) => {
    const legacy = Object.freeze({ ruleId: "prior", formula, ...inputs });
    const client = { getList: async () => [legacy] } as unknown as Client;
    const [rule] = await listRevenueShareRules(client, "fleet");
    expect(rule).toMatchObject({ ruleId: "prior", formula });
    expect({
      rateBps: rule?.rateBps,
      fixedAmountMinor: rule?.fixedAmountMinor,
    }).toEqual(expected);
  },
);
