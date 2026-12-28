/**
 * VCS-JOURNEYQA-001-DEV-10: the summary of an immediate ordinary taxi states
 * that the meter applies, and no other summary does. The catalog, the wording
 * and the refusals are production code; see offline-call.ts for what is in
 * memory. Confirmation and the stored order are in readback.postgres.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  estimateReadbackMs,
  MAX_READBACK_MS,
} from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import type { UpdateServiceProductCommand } from "../../../apps/api/src/modules/service-product/service-product.types";
import { DROPOFF, PICKUP, place, trip } from "./fixture";
import {
  book,
  LOOKS,
  METER,
  ORDER_ID,
  startCall,
  taxiCatalog,
  type CallOptions,
} from "./offline-call";

/** What the order writer would put on the order, on top of the real defaults. */
const contract = vi.hoisted(() => ({ over: {} as Record<string, unknown> }));
vi.mock(
  "../../../apps/api/src/modules/owned-mobility/voice-order-preparation",
  async (original) => {
    const actual =
      await original<
        typeof import("../../../apps/api/src/modules/owned-mobility/voice-order-preparation")
      >();
    return {
      ...actual,
      newVoiceOrderDefaults: () => ({
        ...actual.newVoiceOrderDefaults(),
        ...contract.over,
      }),
    };
  },
);
afterEach(() => {
  contract.over = {};
});

const FARE = "，預估費率依跳表計費";
/** Any wording about how, or how much, the caller will pay. */
const PRICE = /費|跳表|按表|計價|固定|報價|\d\s*元/u;
const B01 = {
  pickup: "示例市信義區松壽路20號",
  dropoff: "示例市南港區園區街3號",
};
const summary = (
  { pickup, dropoff }: typeof B01,
  { note = "", fare = FARE } = {},
) =>
  `請確認本次即時叫車：上車地點 ${pickup}，下車地點 ${dropoff}${note}，乘客 1 位${fare}。如果資料正確請告訴我確認。`;

describe("an immediate ordinary taxi", () => {
  it.each([
    ["plain", undefined, undefined, ""],
    ["road", "松壽路", undefined, ""],
    ["landmark", undefined, "南港軟體園區二期", "地標：南港軟體園區二期"],
    ["both", "松壽路", "南港軟體園區二期", "地標：南港軟體園區二期"],
  ])("states the meter with %s clues", async (_, road, landmark, said) => {
    const { readback, proposals } = await book(
      trip(
        road ? { road_names: [road] } : undefined,
        landmark ? { landmark } : undefined,
        B01,
      ),
    );
    expect(readback).toBe(
      summary(B01, { note: said && `（乘客描述：${said}）` }),
    );
    expect(estimateReadbackMs(readback)).toBeLessThanOrEqual(MAX_READBACK_MS);
    expect(proposals).toMatchObject([
      { authoritativeReadback: readback, payload: { fareBasis: METER } },
    ]);
  });

  it.each(["ordinary_taxi", "taxi_realtime", " taxi_realtime "])(
    "accepts the preference %s, as the qualification does",
    async (product_preference) => {
      const { readback } = await book(trip(), { product_preference });
      expect(readback).toContain(`${FARE}。`);
    },
  );

  it("keeps the fare and every required detail when shortened", async () => {
    const { readback } = await book(
      trip(
        { entrance_description: `${LOOKS}，在中正路二百號` },
        { entrance_description: LOOKS },
      ),
      { passenger_count: 3, required_capabilities: ["wheelchair"] },
    );
    expect(readback).toBe(
      `即時叫車，上車 ${PICKUP}（乘客描述：在中正路二百號），下車 ${DROPOFF}，乘客 3 位，需求 輪椅${FARE}。其他描述會交給司機。請問正確嗎？`,
    );
    expect(estimateReadbackMs(readback)).toBeLessThanOrEqual(MAX_READBACK_MS);
  });

  // The fare takes 2.3 s. That may not come out of the words that say which
  // place the caller rejects.
  it("asks for a shorter description rather than move a negation", async () => {
    const needs = { required_capabilities: ["wheelchair"] };
    const words = "請停中山路口，旁邊的醫院急診入口是救護車專用";
    const stops = trip({
      entrance_description: `${words}並且經常有車進出，不要停在那裡`,
    });
    const without = await book(stops, needs, { products: null });
    expect(without.readback).toContain(
      `${words}並且經常有車進出，不要停在那裡`,
    );

    const { result, driver, proposals } = await book(stops, needs);
    expect(result).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
      suggested_next_actions: ["resolve_location", "request_handoff"],
    });
    expect(proposals).toHaveLength(0);
    expect(driver.pickup).toContain("急診入口");

    const shorter = await book(
      trip({ entrance_description: `${words}，不要停在那裡` }),
      needs,
    );
    expect(shorter.result.outcome).toBe("ok");
    expect(shorter.readback).toContain(`（乘客描述：${words}，不要停在那裡）`);
    expect(shorter.readback).toContain(`${FARE}。`);
    expect(estimateReadbackMs(shorter.readback)).toBeLessThanOrEqual(
      MAX_READBACK_MS,
    );
    expect(shorter.proposals).toHaveLength(1);
  });

  // Each of these was read without the words that say which entrance is meant,
  // and only because the fare had to fit.
  it.each([
    [
      "請停中山路正門",
      "隔壁醫院的正門是救護車專用而且經常有車進出",
      "別停正門擋住救護車的通路",
    ],
    [
      "請停中山路北門",
      "隔壁醫院的北門是救護車專用而且經常有救護車進出",
      "別停北門請在中山路等我",
    ],
    [
      "請停在醫院北門",
      "對面的急診入口是救護車專用而且每天經常有很多救護車快速進出",
      "不要停在那裡",
    ],
  ])("never reads %s without its reason", async (stop, reason, rejects) => {
    const all = `${stop}，${reason}，${rejects}`;
    const stops = trip({ entrance_description: all });
    const without = await book(
      stops,
      {},
      { products: taxiCatalog({ fixedFareAllowed: true }) },
    );
    expect(without.readback).toContain(`（乘客描述：${all}）`);
    expect(without.readback).not.toMatch(PRICE);

    const { result, proposals } = await book(stops);
    expect(result).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
      suggested_next_actions: ["resolve_location", "request_handoff"],
    });
    expect(proposals).toHaveLength(0);

    const said = `${stop}，${reason.slice(0, 9)}，${rejects}`;
    const shorter = await book(trip({ entrance_description: said }));
    expect(shorter.readback).toContain(`（乘客描述：${said}）`);
    expect(shorter.readback).toContain(`${FARE}。`);
    expect(shorter.proposals).toHaveLength(1);
  });

  // Each of these lost its condition, its only accessible entrance or the side of
  // the road, and only because the fare had to fit.
  it.each([
    [
      "請停中山路口，萬一救護車正在醫院急診室的門口進出，中山路不要停，請繞到醫院後門來接我",
      "請停中山路口，萬一救護車進出，中山路不要停，請繞到醫院後門接我",
    ],
    [
      "請停在醫院的北門，急診室大門是救護車專用的出入口，輪椅乘客只能從北門的無障礙坡道上車",
      "請停在醫院的北門，輪椅乘客只能從北門的無障礙坡道上車",
    ],
    [
      "請停在中山路口，大門前有很多救護車正在進出而且經常有車併排，務必停在對面超商門口接我",
      "請停在中山路口，務必停在對面超商門口接我",
    ],
  ])("never reads a part of %s", async (all, shorter) => {
    for (const metadata of [
      { curbsideStopAllowed: true },
      { curbsideStopAllowed: true, requiresEntranceSelection: true },
    ]) {
      const stops = (entrance_description: string) => {
        const made = trip({ entrance_description });
        made.pickup.place = place("P", PICKUP, metadata);
        return made;
      };
      const without = await book(
        stops(all),
        {},
        { products: taxiCatalog({ fixedFareAllowed: true }) },
      );
      expect(without.readback).toContain(`（乘客描述：${all}）`);

      const { result, proposals, driver } = await book(stops(all));
      expect(result).toMatchObject({
        outcome: "needs_input",
        data: { reason: "readback_too_long" },
        suggested_next_actions: ["resolve_location", "request_handoff"],
      });
      expect(proposals).toHaveLength(0);
      expect(driver.pickup).toContain(all);

      const again = await book(stops(shorter));
      expect(again.readback).toContain(`（乘客描述：${shorter}）`);
      expect(again.readback).toContain(`${FARE}。`);
      expect(again.proposals).toHaveLength(1);
    }
  });

  it("asks for a shorter description rather than leave the fare out", async () => {
    // A need is always read whole. Find one that only fits without the fare.
    const brief = (need: string, fare: string) =>
      estimateReadbackMs(
        `即時叫車，上車 ${PICKUP}（乘客描述：${need}），下車 ${DROPOFF}，乘客 1 位${fare}。請問正確嗎？`,
      );
    let need = "不";
    while (brief(need, FARE) <= MAX_READBACK_MS) need += "不";
    expect(brief(need, "")).toBeLessThanOrEqual(MAX_READBACK_MS);
    const stops = trip({ mobility_constraints: [need] });

    const { result, proposals } = await book(stops);
    expect(result).toMatchObject({
      outcome: "needs_input",
      data: { reason: "readback_too_long" },
      suggested_next_actions: ["resolve_location", "request_handoff"],
    });
    expect(proposals).toHaveLength(0);

    const unknown = await book(stops, {}, { products: null });
    expect(unknown.readback).toContain(need);
    expect(unknown.readback).not.toMatch(PRICE);
  });
});

const unreadable = taxiCatalog();
unreadable.prepareRuntimeProfileServiceProduct = () =>
  Promise.reject(new Error("database unavailable")) as never;

describe("a fare that is not certain is not stated", () => {
  const unsaid = summary({ pickup: PICKUP, dropoff: DROPOFF }, { fare: "" });
  // The words are left out. What the ride is offered on is kept, so that a
  // later change can be found.
  it.each<[string, UpdateServiceProductCommand]>([
    ["a fixed fare", { defaultBillingMode: "fixed_fare" }],
    ["a tenant invoice", { defaultBillingMode: "tenant_invoice" }],
    ["a partner settlement", { defaultBillingMode: "partner_settlement" }],
    [
      "an external platform",
      { defaultBillingMode: "external_platform_settlement" },
    ],
    ["a meter with a fixed fare allowed", { fixedFareAllowed: true }],
    ["no meter required", { meterRequired: false }],
  ])("%s", async (_, over) => {
    const { readback, proposals } = await book(
      trip(),
      {},
      { products: taxiCatalog(over) },
    );
    expect(readback).toBe(unsaid);
    expect(readback).not.toMatch(PRICE);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.payload).toMatchObject({
      fareBasis: { ...METER, ...over },
    });
  });

  const only = (products: NonNullable<CallOptions["products"]> | null) => ({
    products,
  });
  it.each<[string, CallOptions, Record<string, unknown>?]>([
    ["a product that is switched off", only(taxiCatalog({ active: false }))],
    ["other timing", only(taxiCatalog({ timing: "external_defined" }))],
    ["a profile without the product", only(taxiCatalog({}, { active: false }))],
    [
      "an expired policy",
      only(taxiCatalog({}, { effectiveUntil: "2026-02-01T00:00:00.000Z" })),
    ],
    ["no catalog", only(null)],
    ["a catalog that cannot be read", only(unreadable)],
    ["a suspended scope", { scope: { status: "suspended" } }],
    [
      "a profile with its own operator",
      {
        scope: {
          runtimeMapping: {
            runtimeProfileCode: "multi_taxi_direct",
            serviceProductCode: "taxi_reservation",
          },
        },
      },
    ],
    ["another product", {}, { product_preference: "multi_taxi_direct" }],
    [
      "an airport transfer",
      {},
      { product_preference: "credit_card_airport_transfer" },
    ],
  ])("%s", async (_, options, over = {}) => {
    const { result, readback, proposals } = await book(trip(), over, options);
    expect(result.outcome, JSON.stringify(result)).toBe("ok");
    expect(readback).toBe(unsaid);
    expect(readback).not.toMatch(PRICE);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.payload).not.toHaveProperty("fareBasis");
  });

  it.each([
    ["a fixed price", { fixedPrice: true }],
    ["a quote", { quotedFare: { currency: "TWD", amountMinor: 25_000 } }],
  ])("an order written with %s", async (_, over) => {
    contract.over = over;
    const { readback, proposals } = await book(trip());
    expect(readback).toContain("即時叫車");
    expect(readback).not.toMatch(PRICE);
    expect(proposals[0]!.payload).toMatchObject({
      fareBasis: { ...METER, priced: true },
    });
  });

  it("a reservation", async () => {
    const { readback, proposals } = await book(trip(), {
      timing: {
        mode: "scheduled",
        pickup_at: new Date(Date.now() + 86_400_000).toISOString(),
        time_zone: "Asia/Taipei",
      },
    });
    expect(readback).toMatch(/^預約/u);
    expect(readback).not.toMatch(PRICE);
    expect(proposals[0]!.payload).not.toHaveProperty("fareBasis");
  });

  it("a change, even to an immediate ride", async () => {
    const result = await startCall(trip()).tool({
      name: "prepare_booking_change",
      args: {
        booking_ref: ORDER_ID,
        changes: { timing: { mode: "on_demand" } },
      },
    });
    expect(result.outcome, JSON.stringify(result)).toBe("ok");
    const heard = String(result.data.authoritative_readback);
    expect(heard).toContain("改為即時乘車");
    expect(heard).not.toMatch(PRICE);
  });
});
