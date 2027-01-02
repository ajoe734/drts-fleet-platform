// @vitest-environment jsdom
import { resolve } from "node:path";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as contracts from "@drts/contracts";
import * as canvas from "../../../packages/ui-web/src/index";
import { ApiClient } from "../../../packages/api-client/src";
import { FleetPartnerController } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.controller";
import { FleetPartnerService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.service";
import { t as translate } from "../../../apps/platform-admin-web/lib/translations";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const cases = [
  { locale: "zh", fromBps: true, threshold: "", amounts: [6550, 6550, 6550] },
  { locale: "en", fromBps: true, threshold: "3", amounts: [0, 6550, 6550] },
  { locale: "zh", fromBps: false, threshold: "3", amounts: [0, 6550, 6550] },
  { locale: "en", fromBps: false, threshold: "", amounts: [6550, 6550, 6550] },
] as const;

it.each(cases)(
  "reads a monthly bonus in $locale, fromBps=$fromBps, threshold=$threshold",
  async ({ locale, fromBps, threshold, amounts }) => {
    // Share one fleet and one rule over two affiliated drivers. Only trip inputs are synthetic.
    const effectiveFrom = "2026-12-25";
    const trips = Array.from({ length: 4 }, (_, i) => ({
      driverId: "driver-" + (i % 2),
      orderId: "order-" + i,
      completedAt: "2026-12-26T10:00:00.000Z",
      orderSource: "enterprise",
      businessDispatchSubtype: "enterprise_dispatch",
      partnerId: null,
      platformFundedDiscount: { currency: "TWD", amountMinor: 0 },
    }));
    let count = 0;
    const billing = {
      generateDriverStatements: async () => {},
      listSettlementTripsForPeriodMonth: async () => trips.slice(0, count),
      listDriverStatements: () =>
        ["driver-0", "driver-1"].map((driverId) => ({
          driverId,
          lines: trips
            .slice(0, count)
            .filter((x) => x.driverId === driverId)
            .map((x) => ({
              orderId: x.orderId,
              grossEarning: { currency: "TWD", amountMinor: 100000 },
              netAmount: { currency: "TWD", amountMinor: 90000 },
            })),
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
    for (const id of ["driver-0", "driver-1"])
      await fleet.createDriverFleetAffiliation(id, {
        fleetPartnerId,
        affiliationType: "managed_by",
        effectiveFrom,
      });
    const client = new ApiClient({ baseUrl: "http://fleet.test" });
    const commands: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const base = `/api/admin/fleet-partners/${fleetPartnerId}`;
      if (path === base)
        return Response.json(await controller.getFleetPartner(fleetPartnerId));
      if (path === base + "/drivers")
        return Response.json(
          await controller.listFleetPartnerDrivers(fleetPartnerId),
        );
      if (path === base + "/statements")
        return Response.json(
          await controller.listAdminFleetPartnerStatements(fleetPartnerId),
        );
      expect(path).toBe(base + "/revenue-share-rules");
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        commands.push(body);
        return Response.json(
          controller.createRevenueShareRule(fleetPartnerId, body),
          { status: 201 },
        );
      }
      return Response.json(controller.listRevenueShareRules(fleetPartnerId));
    });
    const app = resolve("apps/platform-admin-web");
    const t = (key: string, params?: Record<string, number | string>) =>
      translate(key, locale, params);
    const load = createUiModuleLoader(app, {
      react: React,
      "react/jsx-runtime": jsx,
      "@drts/contracts": contracts,
      "@drts/ui-web": canvas,
      "next/link": "a",
      "next/navigation": { useParams: () => ({ fleetPartnerId }) },
      "@/lib/i18n": { useTranslation: () => ({ locale, t }) },
      "@/lib/admin-client": {
        usePlatformAdminClient: () => client,
        formatDateTime: String,
      },
    });
    const Page = load<{ default: React.ComponentType }>(
      resolve(app, "app/fleet-partners/[fleetPartnerId]/page.tsx"),
    ).default;
    const title = t("fleetPartners.rules.createAction");
    const field = (key: string) =>
      screen
        .getAllByText(t("fleetPartners.rules.form." + key), {
          selector: "label",
        })
        .at(-1)!
        .parentElement!.querySelector<HTMLInputElement>("input,select")!;
    const change = (key: string, value: string) =>
      fireEvent.change(field(key), { target: { value } });
    const act = async () => screen.findByText(title, {}, { timeout: 6000 });
    const cell = async () =>
      (
        await screen.findByText(
          t("fleetPartners.rule.formula.tiered_bonus"),
          { selector: "span" },
          { timeout: 6000 },
        )
      ).nextElementSibling!.textContent!;
    const first = render(<Page />);
    await act();
    change("effectiveFrom", effectiveFrom);
    if (fromBps) change("rateBps", "850");
    change("formula", "tiered_bonus");
    const hasThreshold = !!screen.queryByText(
      t("fleetPartners.rules.form.minimumTrips"),
      { selector: "label" },
    );
    const input = hasThreshold ? "minimumTrips" : "rateBps";
    const inherited = field(input).value;
    const inputLabel =
      field(input).parentElement!.querySelector("label")!.textContent;
    if (threshold) change(input, threshold);
    change("fixedAmountMinor", "6550");
    fireEvent.click(await act());
    const created = await cell();
    first.unmount();
    render(<Page />);
    const fresh = await cell();
    const [stored] = fleet.listRevenueShareRules(fleetPartnerId);
    expect(stored).toMatchObject({
      formula: "tiered_bonus",
      fixedAmountMinor: 6550,
    });
    const monthly = [];
    for (count of [2, 3, 4]) {
      const statements = await fleet.listFleetPartnerStatements(
        fleetPartnerId,
        "2026-12",
      );
      const lines = statements.flatMap((x) => x.lines);
      for (const line of lines)
        expect(line).toMatchObject({
          ruleId: stored!.ruleId,
          formula: "tiered_bonus",
          orderId: null,
        });
      monthly.push({
        count,
        lines: lines.length,
        amount: lines.reduce((sum, x) => sum + x.shareAmount.amountMinor, 0),
      });
    }
    change("formula", "tiered_bonus");
    change(input, "3");
    change("formula", "percent_of_gross");
    const reverse = field("rateBps").value;
    // Compare the submitted rule, its readback and the resulting statements.
    expect(inputLabel).toBe(t("fleetPartners.rules.form.minimumTrips"));
    expect(inherited).toBe("");
    expect(reverse).toBe("");
    expect(commands).toStrictEqual([
      {
        appliesTo: "all_trips",
        formula: "tiered_bonus",
        effectiveFrom,
        fixedAmountMinor: 6550,
        ...(threshold ? { rateBps: 3 } : {}),
      },
    ]);
    expect(stored!.rateBps).toBe(threshold ? 3 : null);
    expect(fresh).toBe(created);
    expect(fresh).not.toMatch(/bps/i);
    expect(fresh).toContain(
      locale === "zh"
        ? (threshold || "1") + " 趟"
        : "Trips ≥ " + (threshold || "1"),
    );
    expect(fresh).toContain("65.50");
    expect(monthly.map((x) => x.amount)).toEqual(amounts);
    expect(monthly.map((x) => x.lines)).toEqual(
      amounts.map((v) => (v ? 1 : 0)),
    );
  },
  25000,
);
