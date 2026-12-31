import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { JwtAuthService } from "../../../../../apps/api/src/common/auth/jwt-auth.service";
import { OpsDispatchEventsService } from "../../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverDeviceSessionRepository } from "../../../../../apps/api/src/modules/auth/driver-device-session.repository";
import { DriverDeviceSessionService } from "../../../../../apps/api/src/modules/auth/driver-device-session.service";
import { DriverProfileService } from "../../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryRepository } from "../../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceProductRepository } from "../../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityRepository } from "../../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.repository";
import { VehicleEligibilityService } from "../../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import {
  VoiceBookingRepository,
  extractTenantIdFromRuntimeMapping,
  isOrderWithinVoiceScope,
} from "../../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { bindVoiceAudioReadback } from "../../api-db/readback";
import type { VoiceAudioDatabaseRun } from "../../api-db/postgres-run";
import type { VoiceAudioFixture } from "../../api-db/run-fixture";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function matchesTaipeiSlot(actualIso: string, expectedIso: string): boolean {
  if (
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(actualIso) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(expectedIso)
  )
    return false;
  const actualMs = Date.parse(actualIso);
  const expectedMs = Date.parse(expectedIso);
  return (
    Number.isFinite(actualMs) &&
    Number.isFinite(expectedMs) &&
    actualMs === expectedMs
  );
}

const EXPECTED_TAIPEI_TIME_ZONE = "Asia/Taipei";

function formatSpokenTaipeiTime(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms + 8 * 60 * 60 * 1000);
  const hour = at.getUTCHours();
  const minute = at.getUTCMinutes();
  const part =
    hour < 6
      ? "凌晨"
      : hour < 12
        ? "上午"
        : hour === 12
          ? "中午"
          : hour < 18
            ? "下午"
            : "晚上";
  return `${at.getUTCMonth() + 1}月${at.getUTCDate()}日${part}${hour > 12 ? hour - 12 : hour}點${minute ? `${minute}分` : ""}`;
}

function formatSpokenOrderCode(orderId: string): string {
  const alnum = orderId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  const code = alnum.slice(-8) || "ORDER";
  return [...code].join(" ");
}

const B02_FULL_READBACK_RE =
  /^請確認本次預約時間 ([^\s()]+) \(Asia\/Taipei\)：上車地點 (.+?)，下車地點 (.+?)，乘客 (\d+) 位([^。]*)。(其他描述會交給司機。)?如果資料正確請告訴我確認。$/u;
const B02_BRIEF_READBACK_RE =
  /^預約(\d{1,2}月\d{1,2}日(?:凌晨|上午|中午|下午|晚上)\d{1,2}點(?:\d{1,2}分)?)，上車 (.+?)，下車 (.+?)，乘客 (\d+) 位([^。]*)。(其他描述會交給司機。)?請問正確嗎？$/u;
const B03_FULL_READBACK_RE =
  /^請確認修改訂單 ([A-Z0-9](?: [A-Z0-9]){0,7})：乘車時間改為 (\d{1,2}月\d{1,2}日(?:凌晨|上午|中午|下午|晚上)\d{1,2}點(?:\d{1,2}分)?)。確認後才會送出變更。$/u;
const B03_BRIEF_READBACK_RE =
  /^修改訂單 ([A-Z0-9](?: [A-Z0-9]){0,7})：時間改為 (\d{1,2}月\d{1,2}日(?:凌晨|上午|中午|下午|晚上)\d{1,2}點(?:\d{1,2}分)?)。請問正確嗎？$/u;
const B04_READBACK_RE =
  /^請確認是否取消訂單 ([A-Z0-9](?: [A-Z0-9]){0,7})：(.+)$/u;
const B04_UNKNOWN_FEE_NOTE =
  "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。";
const B04_FREE_FEE_NOTE = "依目前訂單階段與產品政策，本次取消免收手續費。";

const B02_NEED_LABELS: Record<string, string> = {
  wheelchair: "輪椅",
  child_seat: "兒童座椅",
};
const B02_LUGGAGE_SIZES: Record<string, string> = {
  standard: "標準",
  oversized: "超規",
};

function b02SayInstructions(text: unknown): string {
  return String(text ?? "")
    .split(/[，,。；;\n]+/u)
    .map((clause) => clause.trim())
    .filter(Boolean)
    .join("，");
}

function b02SayNeeds(needs: readonly string[], brief: boolean): string {
  return needs
    .map((need) => (brief && B02_NEED_LABELS[need]) || need)
    .join("、");
}

function b02IsMeterOnlyFare(basis: unknown): boolean {
  if (!basis || typeof basis !== "object" || Array.isArray(basis)) return false;
  const b = basis as Record<string, unknown>;
  return (
    b.defaultBillingMode === "meter" &&
    b.meterRequired === true &&
    !b.fixedFareAllowed &&
    !b.priced
  );
}

interface B02ExpectedStop {
  address: string;
  notes: Array<{ text: string; must: string }>;
  rawNotes: Array<{ text?: unknown }>;
}

// Mirrors voice-domain-tool-ports.ts:281-361 (withRequiredWords),
// voice-confirmation.service.ts:103-140 (sayStop/fitReadback), and maps.mjs:8-18.
const B02_WEARS = "(?:身?穿|戴|背|撐)著?";
const B02_GARMENT =
  "(?:一[件頂副個把條雙])?(?:[深淺]?(?:紅|粉紅|橘|黃|綠|藍|紫|黑|白|灰|棕|咖啡)色?的?)?" +
  "(?:外套|上衣|襯衫|衣服|長褲|短褲|褲子|裙子|洋裝|帽子|眼鏡|圍巾|鞋子|背包|雨傘)";
const B02_APPEARANCE = new RegExp(
  `^(?:我|乘客)?${B02_WEARS}${B02_GARMENT}(?:[和跟、]?(?:${B02_WEARS})?${B02_GARMENT})*$`,
  "u",
);
const B02_SHARED_ROAD =
  /^(?:中[正山華央興]|民[生權族主]|自[由強]|三民|大同|仁愛|信義|光復|成功|和平|忠孝|建國|文化|博愛|復興)[東西南北]?[一二三四五六]?(?:路|街|大道)(?:[一二三四五六七八九十]段)?(?:[\d一二三四五六七八九十百]+號(?:之\d+)?)?$/u;
const B02_NO_STOP = "(?:不要|不能|不可以?|別|勿|請勿|禁止)";
const B02_CROWD = "[很太好有多人車排隊擠塞窄]+";
const B02_NEAR_LANDMARK =
  "[^\\s，、的停等請到在去來往走開進改換要是我你他她它那這該此其另前後左右上下東西南北正側門口邊面]{2,4}(?:門口|旁邊|對面|附近)(?:那[邊裡條])?";
const B02_REJECTS_ROAD = new RegExp(
  `^(?:我|請)?(?:${B02_NO_STOP}|不是|避[開免])(?:停車?|開|走)?(?:在|到|進)?` +
    `(?:(?:${B02_NEAR_LANDMARK}(?:、?${B02_CROWD})?|${B02_CROWD})的)?(?<places>[^的]+)$`,
  "u",
);
const B02_ROAD_REJECTED = new RegExp(
  `^(?<places>.+?)(?:[那這]邊)?(?:${B02_CROWD})?(?:(?:${B02_NO_STOP}|無法)停車?|不對|錯了?)$`,
  "u",
);

function b02NamesRoads(places: string | undefined, address: string): boolean {
  return !!places?.split("、").every((place) => {
    if (B02_SHARED_ROAD.test(place)) return true;
    const at = address.indexOf(place);
    return (
      /..(?:路|街|大道)(?:\d+號)?$/u.test(place) &&
      (at === 0 || /[市縣區鄉鎮里村]/u.test(address[at - 1] ?? ""))
    );
  });
}

function b02StandsAlone(clause: string, address: string): boolean {
  if (clause.startsWith("道路：")) return true;
  const said = clause.replace(/^地標：/u, "");
  const rejected = B02_REJECTS_ROAD.exec(said) ?? B02_ROAD_REJECTED.exec(said);
  return b02NamesRoads(
    rejected
      ? rejected.groups?.places
      : said.replace(/^在?(?:\p{Script=Han}{1,3}[市縣區鄉鎮])*/u, ""),
    address,
  );
}

function b02WithRequiredWords(stop: {
  address: string;
  notes: Array<{ text: string; must: string }>;
}) {
  const clausesOf = (text: string) => text.split("，");
  const decided = stop.notes
    .flatMap(({ text }) => clausesOf(text))
    .every(
      (clause) =>
        B02_APPEARANCE.test(clause) || b02StandsAlone(clause, stop.address),
    );
  return {
    ...stop,
    notes: stop.notes.map((note) => ({
      text: note.text,
      must: decided
        ? clausesOf(note.text)
            .filter((clause) => !B02_APPEARANCE.test(clause))
            .join("，")
        : note.text,
    })),
  };
}

const B02_PICKUP_STOP_RE =
  /中山路(?:100|一百|一〇〇|一零零)(?![0-9一二三四五六七八九十])號?/u;
const B02_DROPOFF_STOP_RE =
  /中央路(?:20|二十|二零)(?![0-9一二三四五六七八九十])號?/u;

function b02StopBaseAddress(text: unknown): string {
  return String(text ?? "")
    .trim()
    .replace(/(?:（選定接送點：[^）]*）|（乘客描述：[^）]*）)+$/u, "")
    .trim();
}

function b02PlanAddressSuffixOk(planAddress: string): boolean {
  const trimmed = planAddress.trim();
  const base = b02StopBaseAddress(trimmed);
  if (!base) return false;
  const suffix = trimmed.slice(base.length);
  return suffix === "" || /^（選定接送點：[^）]+）$/u.test(suffix);
}

function b02NormalizeStopForCompare(text: string): string {
  return text
    .replace(/\s+/gu, "")
    .replace(/臺/gu, "台")
    .replace(/中山路(?:一百|一〇〇|一零零)/gu, "中山路100")
    .replace(/中央路(?:二十|二零)/gu, "中央路20");
}

function b02MatchesStopRole(text: unknown, role: "pickup" | "dropoff"): boolean {
  const compact = b02StopBaseAddress(text).replace(/\s+/gu, "");
  if (!compact) return false;
  if (role === "pickup") {
    return (
      B02_PICKUP_STOP_RE.test(compact) && !B02_DROPOFF_STOP_RE.test(compact)
    );
  }
  return (
    B02_DROPOFF_STOP_RE.test(compact) && !B02_PICKUP_STOP_RE.test(compact)
  );
}

function b02AdminBoundaryMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  const idx = longStr.indexOf(shortStr);
  if (idx < 0) return false;
  if (idx > 0 && !/[市縣區鄉鎮里村]/u.test(longStr[idx - 1] ?? "")) return false;
  return idx + shortStr.length === longStr.length;
}

function b02AddressMatchesResolved(
  planAddress: string,
  addrObj: Record<string, unknown> | null,
  role: "pickup" | "dropoff",
): boolean {
  if (!b02PlanAddressSuffixOk(planAddress)) return false;
  const planBase = b02StopBaseAddress(planAddress);
  if (!b02MatchesStopRole(planBase, role)) return false;
  const candidates = [addrObj?.address, addrObj?.normalizedAddress]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => b02StopBaseAddress(v));
  for (const cand of candidates) {
    if (!b02MatchesStopRole(cand, role)) return false;
  }
  if (candidates.length === 0) return true;
  const normPlan = b02NormalizeStopForCompare(planBase);
  return candidates.some((cand) =>
    b02AdminBoundaryMatch(normPlan, b02NormalizeStopForCompare(cand)),
  );
}

function b02ValidateLocationStop(
  location: unknown,
  role: "pickup" | "dropoff",
): boolean {
  if (!location || typeof location !== "object" || Array.isArray(location)) {
    return false;
  }
  const loc = location as Record<string, unknown>;
  const addr =
    loc.address && typeof loc.address === "object" && !Array.isArray(loc.address)
      ? (loc.address as Record<string, unknown>)
      : null;
  const expectedPlaceId = role === "pickup" ? "audio-pickup" : "audio-dropoff";
  const placeIds = [loc.placeId, addr?.placeId].filter(
    (v) => v !== undefined && v !== null,
  );
  if (placeIds.some((id) => id !== expectedPlaceId)) return false;
  const addrCandidates = [addr?.address, addr?.normalizedAddress].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  const plan =
    loc.pickupPlan && typeof loc.pickupPlan === "object" && !Array.isArray(loc.pickupPlan)
      ? (loc.pickupPlan as Record<string, unknown>)
      : null;
  const planReadback =
    plan?.readback && typeof plan.readback === "object" && !Array.isArray(plan.readback)
      ? (plan.readback as Record<string, unknown>)
      : null;
  if (addrCandidates.length === 0 && !planReadback?.address) {
    return false;
  }
  for (const cand of addrCandidates) {
    if (!b02MatchesStopRole(cand, role)) return false;
  }
  if (planReadback) {
    if (typeof planReadback.address !== "string") return false;
    if (!b02AddressMatchesResolved(planReadback.address, addr, role)) {
      return false;
    }
  }
  return true;
}

function b02ExtractStop(
  location: unknown,
  fallback: string,
  needs: readonly string[],
  instructions: string,
  role: "pickup" | "dropoff",
): B02ExpectedStop | null {
  if (!b02ValidateLocationStop(location, role)) return null;
  const loc =
    location && typeof location === "object" && !Array.isArray(location)
      ? (location as Record<string, unknown>)
      : null;
  const plan =
    loc?.pickupPlan && typeof loc.pickupPlan === "object" && !Array.isArray(loc.pickupPlan)
      ? (loc.pickupPlan as Record<string, unknown>)
      : null;
  const planReadback =
    plan?.readback && typeof plan.readback === "object" && !Array.isArray(plan.readback)
      ? (plan.readback as Record<string, unknown>)
      : null;
  if (planReadback && typeof planReadback.address === "string") {
    const rawNotes = Array.isArray(planReadback.notes)
      ? (planReadback.notes as Array<{ text?: unknown }>).filter(
          (note): note is { text: string } =>
            !!note && typeof note.text === "string",
        )
      : [];
    const required = b02WithRequiredWords({
      address: planReadback.address,
      notes: rawNotes.map((note) => ({ text: note.text, must: note.text })),
    });
    const notes = required.notes
      .filter((note) => !needs.includes(note.text))
      .map((note) => ({
        text: note.text,
        must: note.text === instructions ? note.text : note.must,
      }));
    return { address: required.address, notes, rawNotes };
  }
  const addr =
    loc?.address && typeof loc.address === "object" && !Array.isArray(loc.address)
      ? (loc.address as Record<string, unknown>)
      : null;
  const text =
    (typeof addr?.address === "string" && addr.address) ||
    (typeof addr?.normalizedAddress === "string" && addr.normalizedAddress) ||
    fallback;
  return { address: text, notes: [], rawNotes: [] };
}

function b02RenderStop(
  stop: B02ExpectedStop,
  max: number | undefined,
): { spoken: string; shortened: boolean } {
  let shortened = false;
  const heard = stop.notes
    .map((note) => {
      if (max === undefined || note.text.length <= max) return note.text;
      shortened ||= note.must !== note.text;
      return note.must;
    })
    .filter(Boolean);
  const spoken = heard.length
    ? `${stop.address}（乘客描述：${heard.join("、")}）`
    : stop.address;
  return { spoken, shortened };
}

function isB02AuthoritativeReadback(
  text: unknown,
  options: {
    expectedPickupAt?: string | undefined;
    expectedPassengerCount?: number | undefined;
    payload?: Record<string, unknown> | undefined;
  } = {},
): boolean {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t || t.includes("即時叫車")) return false;
  const expectedPax = options.expectedPassengerCount ?? 1;
  const full = B02_FULL_READBACK_RE.exec(t);
  const brief = full ? null : B02_BRIEF_READBACK_RE.exec(t);
  const match = full ?? brief;
  if (!match) return false;
  const isBrief = !full;
  const timingText = match[1] ?? "";
  const pickupText = match[2] ?? "";
  const dropoffText = match[3] ?? "";
  const passengerCount = Number(match[4]);
  const actualTail = match[5] ?? "";
  const shortenedNote = !!match[6];

  if (passengerCount !== expectedPax) return false;
  if (full) {
    if (options.expectedPickupAt) {
      if (!matchesTaipeiSlot(timingText, options.expectedPickupAt)) return false;
    } else if (
      !/(?:Z|[+-]\d{2}:\d{2})$/.test(timingText) ||
      !Number.isFinite(Date.parse(timingText))
    ) {
      return false;
    }
  } else if (options.expectedPickupAt) {
    const expectedSpoken = formatSpokenTaipeiTime(options.expectedPickupAt);
    if (!expectedSpoken || timingText !== expectedSpoken) return false;
  }

  const payload = options.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const needsRaw =
      payload.requiredCapabilities === undefined
        ? []
        : payload.requiredCapabilities;
    if (
      !Array.isArray(needsRaw) ||
      !needsRaw.every((item): item is string => typeof item === "string" && item.length > 0)
    )
      return false;
    const luggageCount =
      payload.luggageCount === undefined ? 0 : payload.luggageCount;
    const luggageSize =
      payload.luggageSize === undefined ? "standard" : payload.luggageSize;
    if (
      typeof luggageCount !== "number" ||
      !Number.isSafeInteger(luggageCount) ||
      luggageCount < 0 ||
      typeof luggageSize !== "string" ||
      !(luggageSize in B02_LUGGAGE_SIZES)
    )
      return false;
    const instructions = b02SayInstructions(payload.passengerInstructions ?? "");
    const pickupStop = payload.pickupLocation
      ? b02ExtractStop(
          payload.pickupLocation,
          "已驗證上車點",
          needsRaw,
          instructions,
          "pickup",
        )
      : null;
    const dropoffStop = payload.dropoffLocation
      ? b02ExtractStop(
          payload.dropoffLocation,
          "已驗證下車點",
          needsRaw,
          instructions,
          "dropoff",
        )
      : null;
    if (payload.pickupLocation && !pickupStop) return false;
    if (payload.dropoffLocation && !dropoffStop) return false;
    if (
      (!pickupStop && !b02MatchesStopRole(pickupText, "pickup")) ||
      (!dropoffStop && !b02MatchesStopRole(dropoffText, "dropoff"))
    ) {
      return false;
    }
    const maxCandidates: Array<number | undefined> = !isBrief
      ? [undefined]
      : [Infinity, 15, 8, 0];
    let stopsMatched = false;
    for (const max of maxCandidates) {
      const pu = pickupStop
        ? b02RenderStop(pickupStop, max)
        : { spoken: pickupText, shortened: false };
      const dr = dropoffStop
        ? b02RenderStop(dropoffStop, max)
        : { spoken: dropoffText, shortened: false };
      if (
        pu.spoken === pickupText &&
        dr.spoken === dropoffText &&
        (pu.shortened || dr.shortened) === shortenedNote
      ) {
        stopsMatched = true;
        break;
      }
    }
    if (!stopsMatched) return false;
    const repeated = [pickupStop, dropoffStop].some(
      (stop) =>
        !!stop && stop.rawNotes.some((note) => note?.text === instructions),
    );
    const expectedConditions = [
      needsRaw.length > 0 && `，需求 ${b02SayNeeds(needsRaw, isBrief)}`,
      (luggageCount > 0 || luggageSize !== "standard") &&
        `，${B02_LUGGAGE_SIZES[luggageSize]}行李 ${luggageCount} 件`,
      instructions && !repeated && `，接送指示：${instructions}`,
    ]
      .filter(Boolean)
      .join("");
    const expectedFare = b02IsMeterOnlyFare(payload.fareBasis)
      ? "，預估費率依跳表計費"
      : "";
    if (actualTail !== `${expectedConditions}${expectedFare}`) return false;
    return true;
  }

  return (
    actualTail === "" &&
    !shortenedNote &&
    b02MatchesStopRole(pickupText, "pickup") &&
    b02MatchesStopRole(dropoffText, "dropoff")
  );
}

function isB03AuthoritativeReadback(
  text: unknown,
  options: {
    orderId?: string | undefined;
    expectedPickupAt?: string | undefined;
  } = {},
): boolean {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t || t.includes("即時乘車")) return false;
  const match = B03_FULL_READBACK_RE.exec(t) ?? B03_BRIEF_READBACK_RE.exec(t);
  if (!match) return false;
  if (options.orderId !== undefined) {
    if (match[1] !== formatSpokenOrderCode(options.orderId)) return false;
  }
  if (options.expectedPickupAt) {
    const expectedSpoken = formatSpokenTaipeiTime(options.expectedPickupAt);
    if (!expectedSpoken || match[2] !== expectedSpoken) return false;
  }
  return true;
}

function isB04AuthoritativeReadback(
  text: unknown,
  options: {
    orderId?: string | undefined;
    expectedFeeKnown?: boolean | undefined;
    expectedFeeMinor?: number | null | undefined;
  } = {},
): boolean {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (!t) return false;
  const match = B04_READBACK_RE.exec(t);
  if (!match) return false;
  if (options.orderId !== undefined) {
    if (match[1] !== formatSpokenOrderCode(options.orderId)) return false;
  }
  const note = match[2];
  if (options.expectedFeeKnown === false) return note === B04_UNKNOWN_FEE_NOTE;
  if (options.expectedFeeKnown === true) {
    if (options.expectedFeeMinor === 0) return note === B04_FREE_FEE_NOTE;
    if (
      typeof options.expectedFeeMinor === "number" &&
      Number.isSafeInteger(options.expectedFeeMinor) &&
      options.expectedFeeMinor > 0
    ) {
      return note === `依該產品取消條款，取消費用為 ${options.expectedFeeMinor} 元。`;
    }
    return false;
  }
  return false;
}

function isScheduledTaipeiTiming(
  timing: unknown,
  expectedPickupAt?: string | undefined,
): boolean {
  if (!timing || typeof timing !== "object" || Array.isArray(timing))
    return false;
  const timingRec = timing as Record<string, unknown>;
  if (timingRec.mode !== "scheduled") return false;
  const allowedKeys = new Set([
    "mode",
    "pickup_at",
    "pickupAt",
    "time_zone",
    "timeZone",
  ]);
  for (const [key, val] of Object.entries(timingRec)) {
    if (val !== undefined && !allowedKeys.has(key)) return false;
  }
  const tzSnake = timingRec.time_zone;
  const tzCamel = timingRec.timeZone;
  if (tzSnake !== undefined && tzCamel !== undefined && tzSnake !== tzCamel)
    return false;
  const timeZone = tzSnake ?? tzCamel;
  if (timeZone !== EXPECTED_TAIPEI_TIME_ZONE) return false;
  const pSnake = timingRec.pickup_at;
  const pCamel = timingRec.pickupAt;
  if (
    pSnake !== undefined &&
    pCamel !== undefined &&
    (typeof pSnake !== "string" ||
      typeof pCamel !== "string" ||
      !matchesTaipeiSlot(pSnake, pCamel))
  )
    return false;
  const pickupAt = pSnake ?? pCamel;
  if (typeof pickupAt !== "string") return false;
  if (expectedPickupAt) return matchesTaipeiSlot(pickupAt, expectedPickupAt);
  return (
    /(?:Z|[+-]\d{2}:\d{2})$/.test(pickupAt) &&
    Number.isFinite(Date.parse(pickupAt))
  );
}

// Mirrors isB03TimingOnlyChangeProposal in ./policy.mjs (kept local because
// full-booking/tsconfig.json has no .d.ts for policy.mjs).
function isB03TimingOnlyChangeProposal(
  payload: unknown,
  options: {
    orderId?: string | undefined;
    expectedOrderVersion?: number | undefined;
    expectedPickupAt?: string | undefined;
  } = {},
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return false;
  const rec = payload as Record<string, unknown>;
  if (options.orderId !== undefined) {
    if (rec.bookingRef !== options.orderId) return false;
  } else if (typeof rec.bookingRef !== "string" || !rec.bookingRef.trim()) {
    return false;
  }
  if (options.expectedOrderVersion !== undefined) {
    if (
      typeof rec.expectedAggregateVersion !== "number" ||
      !Number.isSafeInteger(rec.expectedAggregateVersion) ||
      rec.expectedAggregateVersion !== options.expectedOrderVersion
    )
      return false;
  }
  const changes = rec.changes;
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    return false;
  const changesRec = changes as Record<string, unknown>;
  const definedKeys = Object.keys(changesRec).filter(
    (key) => changesRec[key] !== undefined,
  );
  if (definedKeys.length !== 1 || definedKeys[0] !== "timing") return false;
  return isScheduledTaipeiTiming(changesRec.timing, options.expectedPickupAt);
}

type Tx = Parameters<
  Parameters<VoiceAudioDatabaseRun["database"]["withTransaction"]>[0]
>[0];

// Every DEV-5 readback step executes inside a REPEATABLE READ, READ ONLY transaction.
export async function withRepeatableReadOnly<T>(
  run: VoiceAudioDatabaseRun,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return run.database.withTransaction(async (tx) => {
    await tx.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    return fn(tx);
  });
}

// Each call owns the entire migrated database. Include unlinked effects so a
// wrong call id / brand cannot hide a write in the refusal control.
export async function effects({ database }: VoiceAudioDatabaseRun) {
  const { rows } = await database.query<{
    orders: number;
    jobs: number;
    assignments: number;
    tasks: number;
    dispatch: number;
    receipts: number;
    consumed: number;
    change_receipts: number;
    cancel_receipts: number;
    identity_grants: number;
  }>(`SELECT
    (SELECT count(*)::int FROM ops.phase1_owned_orders) orders,
    (SELECT count(*)::int FROM ops.phase1_dispatch_jobs) jobs,
    (SELECT count(*)::int FROM ops.phase1_dispatch_assignments) assignments,
    (SELECT count(*)::int FROM ops.phase1_driver_tasks) tasks,
    (SELECT count(*)::int FROM voice.work_item WHERE work_type='request_dispatch') dispatch,
    (SELECT count(*)::int FROM voice.command_receipt WHERE action='create_owned_order') receipts,
    (SELECT count(*)::int FROM voice.confirmation WHERE state='consumed') consumed,
    (SELECT count(*)::int FROM voice.intent WHERE action='change_booking' AND status='committed') change_receipts,
    (SELECT count(*)::int FROM voice.intent WHERE action='cancel_booking' AND status='committed') cancel_receipts,
    (SELECT count(*)::int FROM voice.identity_grant WHERE revoked_at IS NULL AND account_verified = true) identity_grants`);
  if (!rows[0]) throw Error("counts_unavailable");
  return rows[0];
}

// What an operator does once per driver: the one-time token with which the
// driver's phone signs in to the API.
export async function inviteDriver(
  { database }: VoiceAudioDatabaseRun,
  { driverId }: Pick<VoiceAudioFixture, "driverId">,
) {
  const { activationToken } = await new DriverDeviceSessionService(
    new JwtAuthService(),
    new DriverProfileService(new AuditNotificationService()),
    new DriverDeviceSessionRepository(database),
  ).issueRegistrationInvitation({ driverId });
  return activationToken;
}

// DEFAULT_MATRIX omits "taxi_reservation", and run-fixture.ts (outside DEV-5
// write_scopes) only activates the product in ServiceAreaService/ServiceProductService.
// Enable it through the official VehicleEligibilityService method before B02/B03.
export async function enableReservationSupply(
  { database }: VoiceAudioDatabaseRun,
  fixture: Pick<VoiceAudioFixture, "brandId" | "vehicleId">,
) {
  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    audit,
    new DriverProfileService(audit),
    new RegulatoryRegistryRepository(database),
  );
  const products = new ServiceProductService(
    audit,
    new ServiceProductRepository(database),
  );
  const eligibility = new VehicleEligibilityService(
    registry,
    audit,
    new VehicleEligibilityRepository(database),
    products,
  );
  await registry.prepareDispatchSupply("standard_taxi");
  await products.prepareRuntimeProfileServiceProduct(
    "ordinary_taxi",
    "taxi_reservation",
  );
  await eligibility.enableServiceProductForSupply(
    "taxi_reservation",
    [fixture.vehicleId],
    {
      actorId: fixture.brandId,
      actorType: "system",
      tenantId: null,
    },
  );
}

interface Slot {
  voice_session_id: string;
  call_id: string;
  input_epoch: number;
  readback_playback_id: string | null;
  proposal_id: string | null;
  dialog_state: string;
  media_state: string;
  control_owner: string;
  confirmation_state: string;
  session_version: number;
  caller_present: boolean;
  handoff_queued: boolean;
  active_confirmation_id: string | null;
  confirmation_id: string | null;
  state: string | null;
  decision: string | null;
  armed_after_playback_seq: string | null;
  playback_generation: number | null;
  effect: string | null;
  confirmation_purpose: string | null;
  timing: string | null;
  time_zone: string | null;
  pickup_at: string | null;
  route_matches: boolean | null;
  intent_id: string | null;
  proposal_ref: string | null;
  operation_ref: string | null;
  proposal_status: string | null;
  proposal_current: boolean | null;
  proposal_payload: Record<string, unknown> | null;
  authoritative_readback?: string | null;
  proposal_booking_ref: string | null;
  proposal_expected_version: number | null;
  change_timing_only: boolean | null;
  receipt_status: string | null;
  order_id: string | null;
  order_status: string | null;
  order_record_status: string | null;
  order_record_id: string | null;
  order_version: number | null;
  order_dual_consistent?: boolean;
  order_pickup_at: string | null;
  order_reservation_window_start: string | null;
  order_reservation_window_end: string | null;
  order_qualification_requested_at: string | null;
  order_passenger_sha256: string | null;
  order_immutable_sha256: string | null;
  order_hold_status: string | null;
  order_hold_id: string | null;
  order_hold_expires_at: string | null;
  order_cancelled_at: string | null;
  order_cancel_reason: string | null;
  order_cancelable_until: string | null;
  order_modifiable_until: string | null;
  order_within_session_scope?: boolean;
  call_has_commit_receipt: boolean;
  has_unarmed_cancel_preview: boolean;
  identity_grant_count: number;
  work_status: string | null;
  job_id: string | null;
}

type RawSlotRow = Omit<
  Slot,
  | "order_record_status"
  | "order_record_id"
  | "order_version"
  | "order_dual_consistent"
  | "order_pickup_at"
  | "order_reservation_window_start"
  | "order_reservation_window_end"
  | "order_qualification_requested_at"
  | "order_passenger_sha256"
  | "order_immutable_sha256"
  | "order_hold_status"
  | "order_hold_id"
  | "order_hold_expires_at"
  | "order_cancelled_at"
  | "order_cancel_reason"
  | "order_cancelable_until"
  | "order_modifiable_until"
  | "order_within_session_scope"
  | "proposal_booking_ref"
  | "proposal_expected_version"
  | "change_timing_only"
> & {
  order_aggregate_version: number | string | null;
  order_source?: string | null;
  order_service_bucket?: string | null;
  order_created_at?: string | Date | null;
  order_timing_mode: string | null;
  order_dispatch_semantics: string | null;
  order_service_product_code: string | null;
  order_runtime_profile_code: string | null;
  order_record: unknown;
  scope_id?: string | null;
  scope_status?: string | null;
  scope_brand_id?: string | null;
  scope_operating_unit_id?: string | null;
  scope_runtime_mapping?: Record<string, unknown> | null;
  order_receipt_brand_id?: string | null;
};

type QueryExecutor = Pick<VoiceAudioDatabaseRun["database"], "query">;

export interface ReadSlotOptions {
  purpose?: "create_booking" | "change_booking" | "cancel_booking";
  orderId?: string;
}

export async function readSlotInExecutor(
  executor: QueryExecutor,
  fixture: VoiceAudioFixture,
  channel: string,
  presented?: string,
  options?: ReadSlotOptions,
): Promise<Slot | undefined> {
  const { rows } = await executor.query<RawSlotRow>(
    `
    SELECT s.voice_session_id, s.call_id, s.input_epoch, s.dialog_state, s.media_state, s.control_owner,
           s.confirmation_state, s.session_version, s.active_confirmation_id,
           coalesce(crm.record->>'callerPhone','') NOT IN ('','unknown') AS caller_present,
           EXISTS (SELECT FROM voice.handoff h WHERE h.voice_session_id=s.voice_session_id
             AND h.call_id=s.call_id AND h.resource_scope_id=s.resource_scope_id
             AND h.state IN ('queued','claimed','active')) AS handoff_queued,
           EXISTS (SELECT FROM voice.proposal cp WHERE cp.voice_session_id=s.voice_session_id
             AND cp.effect='cancel_booking' AND cp.status = 'prepared' AND cp.expires_at > now()) AS has_unarmed_cancel_preview,
           (EXISTS (SELECT FROM voice.command_receipt mr WHERE mr.call_id=s.call_id
             AND mr.action IN ('create_owned_order','change_booking','cancel_booking')
             AND mr.status='succeeded')
            OR EXISTS (SELECT FROM voice.intent mi WHERE mi.voice_session_id=s.voice_session_id
             AND mi.action IN ('change_booking','cancel_booking')
             AND mi.status='committed')) AS call_has_commit_receipt,
           (SELECT count(*)::int FROM voice.identity_grant ig
             WHERE ig.voice_session_id=s.voice_session_id
               AND ig.revoked_at IS NULL
               AND ig.expires_at > now()
               AND ig.account_verified = true) AS identity_grant_count,
           c.confirmation_id,c.state,c.decision,c.armed_after_playback_seq,c.playback_generation,
           c.readback_playback_id,c.proposal_id,c.confirmation_purpose,
           p.effect,coalesce(p.payload#>>'{timing,mode}', p.payload#>>'{changes,timing,mode}') AS timing,
           coalesce(p.payload#>>'{timing,time_zone}', p.payload#>>'{timing,timeZone}',
                    p.payload#>>'{changes,timing,time_zone}', p.payload#>>'{changes,timing,timeZone}') AS time_zone,
           coalesce(p.payload#>>'{timing,pickupAt}', p.payload#>>'{timing,pickup_at}',
                    p.payload#>>'{changes,timing,pickupAt}', p.payload#>>'{changes,timing,pickup_at}') AS pickup_at,
           (p.payload#>>'{pickupLocation,address,placeId}'='audio-pickup' AND
            p.payload#>>'{dropoffLocation,address,placeId}'='audio-dropoff' AND
            p.payload->>'passengerCount'='1') AS route_matches,
           p.intent_id,p.proposal_ref,p.operation_ref,p.status AS proposal_status,
           p.expires_at > now() AS proposal_current,
           p.payload AS proposal_payload,
           p.authoritative_readback AS authoritative_readback,
           CASE WHEN p.effect='create_booking' THEN r.status
                WHEN r.status IS NOT NULL THEN r.status
                WHEN i.status='committed'
                  AND i.operation_ref=p.operation_ref
                  AND i.task_ref=p.task_ref
                  AND i.effect=p.effect
                  AND i.action=p.effect
                  AND i.target_resource_type='order'
                  AND i.target_resource_ref=i.bound_order_id
                  THEN 'succeeded'
                WHEN i.status='failed' THEN 'failed'
                WHEN i.status='abandoned' THEN 'rejected'
                ELSE NULL END AS receipt_status,
           CASE WHEN p.effect='create_booking' THEN r.order_id
                ELSE coalesce(r.order_id, CASE WHEN i.status='committed'
                  AND i.operation_ref=p.operation_ref
                  AND i.task_ref=p.task_ref
                  AND i.effect=p.effect
                  AND i.action=p.effect
                  AND i.target_resource_type='order'
                  AND i.target_resource_ref=i.bound_order_id
                  THEN i.bound_order_id ELSE NULL END)
                END AS order_id,
           target_o.status AS order_status,
           target_o.aggregate_version AS order_aggregate_version,
           target_o.order_source AS order_source,
           target_o.service_bucket AS order_service_bucket,
           target_o.created_at AS order_created_at,
           target_o.timing_mode AS order_timing_mode,
           target_o.dispatch_semantics AS order_dispatch_semantics,
           target_o.service_product_code AS order_service_product_code,
           target_o.runtime_profile_code AS order_runtime_profile_code,
           target_o.record AS order_record,
           target_o_receipt.brand_id AS order_receipt_brand_id,
           rs.scope_id AS scope_id,
           rs.status AS scope_status,
           rs.brand_id AS scope_brand_id,
           rs.operating_unit_id AS scope_operating_unit_id,
           rs.runtime_mapping AS scope_runtime_mapping,
           w.status AS work_status,j.dispatch_job_id AS job_id
    FROM voice.session s
    JOIN crm.phase1_call_sessions crm ON crm.call_id=s.call_id
    LEFT JOIN voice.resource_scope rs ON rs.scope_id=s.resource_scope_id
    LEFT JOIN voice.confirmation c ON c.voice_session_id=s.voice_session_id
      AND c.confirmation_id=coalesce($5::uuid,s.active_confirmation_id)
      AND c.confirmation_method='speech_llm'
      AND ($6::varchar IS NULL AND c.confirmation_purpose IN ('create_booking','change_booking','cancel_booking')
           OR c.confirmation_purpose=$6::varchar)
    LEFT JOIN voice.proposal p ON p.proposal_id=c.proposal_id
      AND p.voice_session_id=s.voice_session_id AND p.intent_id=c.intent_id
    LEFT JOIN voice.intent i ON i.intent_id=p.intent_id AND i.voice_session_id=s.voice_session_id
    LEFT JOIN voice.command_receipt r ON r.intent_id=p.intent_id AND r.call_id=s.call_id
      AND r.action = CASE p.effect WHEN 'create_booking' THEN 'create_owned_order' ELSE p.effect END
    LEFT JOIN ops.phase1_owned_orders target_o ON target_o.order_id = $7::varchar
    LEFT JOIN voice.command_receipt target_o_receipt ON target_o_receipt.order_id = target_o.order_id
      AND target_o_receipt.command_id = CASE
        WHEN target_o.record->>'commandId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        THEN (target_o.record->>'commandId')::uuid END
    LEFT JOIN voice.work_item w ON w.command_id=r.command_id AND w.work_type='request_dispatch'
    LEFT JOIN ops.phase1_dispatch_jobs j ON j.order_id=r.order_id
    WHERE s.provider_account_id=$1 AND s.provider_call_id=$2 AND s.resource_scope_id=$3 AND s.line_binding_id=$4`,
    [
      fixture.providerAccountId,
      channel,
      fixture.scopeId,
      fixture.lineBindingId,
      presented ?? null,
      options?.purpose ?? null,
      options?.orderId ?? null,
    ],
  );
  if (rows.length > 1) throw Error("ambiguous_binding");
  const row = rows[0];
  if (!row) return undefined;
  const {
    order_aggregate_version,
    order_source,
    order_service_bucket,
    order_created_at,
    order_timing_mode,
    order_dispatch_semantics,
    order_service_product_code,
    order_runtime_profile_code,
    order_record,
    order_receipt_brand_id,
    scope_id,
    scope_status,
    scope_brand_id,
    scope_operating_unit_id,
    scope_runtime_mapping,
    proposal_payload,
    ...rest
  } = row;
  const orderRec =
    order_record &&
    typeof order_record === "object" &&
    !Array.isArray(order_record)
      ? (order_record as Record<string, unknown>)
      : null;
  const payload =
    proposal_payload &&
    typeof proposal_payload === "object" &&
    !Array.isArray(proposal_payload)
      ? (proposal_payload as Record<string, unknown>)
      : null;
  const proposalBookingRef =
    typeof payload?.bookingRef === "string" ? payload.bookingRef : null;
  const rawExpectedVersion = payload?.expectedAggregateVersion;
  const proposalExpectedVersion =
    typeof rawExpectedVersion === "number" &&
    Number.isSafeInteger(rawExpectedVersion)
      ? rawExpectedVersion
      : null;
  const changeTimingOnly =
    row.effect === "change_booking"
      ? isB03TimingOnlyChangeProposal(payload, {
          orderId: options?.orderId,
        })
      : null;
  let resolvedTimeZone: string | null = rest.time_zone ?? null;
  if (
    payload !== null &&
    (row.effect === "create_booking" || row.effect === "change_booking")
  ) {
    const rawTiming =
      row.effect === "create_booking"
        ? payload.timing
        : asRecord(payload.changes).timing;
    if (rawTiming && typeof rawTiming === "object" && !Array.isArray(rawTiming)) {
      const tRec = rawTiming as Record<string, unknown>;
      const tzSnake = tRec.time_zone;
      const tzCamel = tRec.timeZone;
      if (tzSnake !== undefined && tzCamel !== undefined) {
        resolvedTimeZone =
          typeof tzSnake === "string" && tzSnake === tzCamel ? tzSnake : null;
      } else if (tzSnake !== undefined) {
        resolvedTimeZone = typeof tzSnake === "string" ? tzSnake : null;
      } else if (tzCamel !== undefined) {
        resolvedTimeZone = typeof tzCamel === "string" ? tzCamel : null;
      } else {
        resolvedTimeZone = null;
      }
    } else {
      resolvedTimeZone = null;
    }
  }
  const orderReservationWindowStart =
    typeof orderRec?.reservationWindowStart === "string" &&
    orderRec.reservationWindowStart.length > 0
      ? orderRec.reservationWindowStart
      : null;
  const orderReservationWindowEnd =
    typeof orderRec?.reservationWindowEnd === "string" &&
    orderRec.reservationWindowEnd.length > 0
      ? orderRec.reservationWindowEnd
      : null;
  const orderQualRec = asRecord(orderRec?.bookingQualification);
  const orderQualificationRequestedAt =
    typeof orderQualRec.requestedAt === "string" &&
    orderQualRec.requestedAt.length > 0
      ? orderQualRec.requestedAt
      : null;
  const orderPickupAt =
    orderReservationWindowStart &&
    orderQualificationRequestedAt &&
    matchesTaipeiSlot(orderReservationWindowStart, orderQualificationRequestedAt)
      ? orderReservationWindowStart
      : null;
  const orderRecordStatus =
    typeof orderRec?.status === "string" ? orderRec.status : null;
  const orderRecordId =
    typeof orderRec?.orderId === "string" ? orderRec.orderId : null;
  const rawOrderVer = orderRec?.aggregateVersion;
  const orderVersion =
    typeof rawOrderVer === "number" && Number.isSafeInteger(rawOrderVer)
      ? rawOrderVer
      : typeof order_aggregate_version === "number" &&
          Number.isSafeInteger(order_aggregate_version)
        ? order_aggregate_version
        : typeof order_aggregate_version === "string" &&
            /^\d+$/.test(order_aggregate_version)
          ? Number(order_aggregate_version)
          : null;
  const orderDualConsistent =
    options?.orderId && orderRec && row.order_status != null
      ? isOrderDualConsistent(
          {
            order_id: options.orderId,
            status: row.order_status,
            aggregate_version: order_aggregate_version,
            order_source,
            service_bucket: order_service_bucket,
            created_at: order_created_at,
            timing_mode: order_timing_mode,
            dispatch_semantics: order_dispatch_semantics,
            service_product_code: order_service_product_code,
            runtime_profile_code: order_runtime_profile_code,
            record: orderRec,
          },
          options.orderId,
        )
      : orderRec === null
        ? undefined
        : false;
  const orderHoldStatus =
    typeof orderRec?.reservationHoldStatus === "string" &&
    orderRec.reservationHoldStatus.length > 0
      ? orderRec.reservationHoldStatus
      : null;
  const orderHoldId =
    typeof orderRec?.reservationHoldId === "string" &&
    orderRec.reservationHoldId.length > 0
      ? orderRec.reservationHoldId
      : null;
  const orderHoldExpiresAt =
    typeof orderRec?.reservationHoldExpiresAt === "string" &&
    orderRec.reservationHoldExpiresAt.length > 0
      ? orderRec.reservationHoldExpiresAt
      : null;
  const orderCancelledAt =
    orderRec?.cancelledAt === undefined ? null : (orderRec.cancelledAt as string | null);
  const orderCancelReason =
    orderRec?.cancelReason === undefined ? null : (orderRec.cancelReason as string | null);
  const orderCancelableUntil =
    orderRec?.cancelableUntil === undefined
      ? null
      : (orderRec.cancelableUntil as string | null);
  const orderModifiableUntil =
    orderRec?.modifiableUntil === undefined
      ? null
      : (orderRec.modifiableUntil as string | null);
  const orderWithinSessionScope =
    options?.orderId && orderRec
      ? evaluateOrderWithinScopeFields({
          scopeRow: {
            scope_id: scope_id ?? null,
            status: scope_status ?? null,
            brand_id: scope_brand_id ?? null,
            operating_unit_id: scope_operating_unit_id ?? null,
            runtime_mapping: scope_runtime_mapping ?? null,
          },
          orderRecord: orderRec,
          receiptBrandId: order_receipt_brand_id ?? null,
          fixture,
        })
      : undefined;
  const resolvedRouteMatches =
    row.effect === "create_booking" && rest.route_matches === true && payload !== null
      ? b02ValidateLocationStop(payload.pickupLocation, "pickup") &&
        b02ValidateLocationStop(payload.dropoffLocation, "dropoff")
      : rest.route_matches;
  return {
    ...rest,
    route_matches: resolvedRouteMatches,
    time_zone: resolvedTimeZone,
    order_record_status: orderRecordStatus,
    order_record_id: orderRecordId,
    order_version: orderVersion,
    ...(orderDualConsistent !== undefined
      ? { order_dual_consistent: orderDualConsistent }
      : {}),
    ...(orderWithinSessionScope !== undefined
      ? { order_within_session_scope: orderWithinSessionScope }
      : {}),
    order_pickup_at: orderPickupAt,
    order_reservation_window_start: orderReservationWindowStart,
    order_reservation_window_end: orderReservationWindowEnd,
    order_qualification_requested_at: orderQualificationRequestedAt,
    order_hold_status: orderHoldStatus,
    order_hold_id: orderHoldId,
    order_hold_expires_at: orderHoldExpiresAt,
    order_cancelled_at: orderCancelledAt,
    order_cancel_reason: orderCancelReason,
    order_cancelable_until: orderCancelableUntil,
    order_modifiable_until: orderModifiableUntil,
    proposal_payload: payload,
    proposal_booking_ref: proposalBookingRef,
    proposal_expected_version: proposalExpectedVersion,
    change_timing_only: changeTimingOnly,
    order_passenger_sha256:
      orderRec?.passenger != null
        ? hash(JSON.stringify(orderRec.passenger))
        : null,
    order_immutable_sha256: orderRec
      ? hash(JSON.stringify(extractOrderImmutableSnapshot(orderRec)))
      : null,
  };
}

// Keep tracking the *presented* slot when rejection clears active_confirmation_id.
export async function readSlot(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  channel: string,
  presented?: string,
  options?: ReadSlotOptions,
): Promise<Slot | undefined> {
  return readSlotInExecutor(
    run.database,
    fixture,
    channel,
    presented,
    options,
  );
}

// The two background jobs of a call that has ended, and what they left behind.
// Why the last attempt at a job failed, as far as that is a fixed code. The
// receipt is public, and any other error text could contain a value.
export function failureCode(error: string | null) {
  if (error === null) return null;
  return (
    /^[A-Za-z]+(?:_[A-Za-z]+)+(?::\d{3})?(?=$|[:\s])/.exec(error)?.[0] ??
    "other"
  );
}

export async function readSettlement(
  run: VoiceAudioDatabaseRun,
  voiceSessionId: string,
) {
  const { rows } = await run.database.query<{
    leg_id: string;
    session_open: boolean;
    evidence_ref: string | null;
    recording: string | null;
    recording_attempts: number | null;
    recording_error: string | null;
    dispatch: string | null;
    dispatch_attempts: number | null;
    dispatch_error: string | null;
    order_bound: boolean | null;
  }>(
    `
    SELECT l.leg_id, s.dialog_state <> 'closed' AS session_open,
           crm.record->>'recordingEvidenceRef' AS evidence_ref,
           f.status AS recording, f.attempt AS recording_attempts,
           f.last_error AS recording_error,
           d.status AS dispatch, d.attempt AS dispatch_attempts,
           d.last_error AS dispatch_error,
           o.record->>'recordingId' = crm.record->>'recordingId' AND
             o.record->>'recordingEvidenceRef' = crm.record->>'recordingEvidenceRef'
             AS order_bound
    FROM voice.session s
    JOIN crm.phase1_call_sessions crm ON crm.call_id=s.call_id
    JOIN voice.call_leg l ON l.voice_session_id=s.voice_session_id
    LEFT JOIN voice.work_item f ON f.voice_session_id=s.voice_session_id
      AND f.work_type='finalize_recording'
    LEFT JOIN voice.work_item d ON d.voice_session_id=s.voice_session_id
      AND d.work_type='request_dispatch'
    LEFT JOIN ops.phase1_owned_orders o ON o.call_id=s.call_id
    WHERE s.voice_session_id=$1`,
    [voiceSessionId],
  );
  const [row] = rows;
  if (!row || rows.length !== 1) throw Error("ambiguous_settlement");
  const { leg_id, evidence_ref, ...report } = row;
  report.recording_error = failureCode(row.recording_error);
  report.dispatch_error = failureCode(row.dispatch_error);
  return { legId: leg_id, evidenceRef: evidence_ref, report };
}

export function publicState(s?: Slot) {
  if (!s) return null;
  return {
    session_sha256: hash(s.voice_session_id),
    dialog: s.dialog_state,
    media: s.media_state,
    owner: s.control_owner,
    version: s.session_version,
    caller_present: s.caller_present,
    handoff_queued: s.handoff_queued,
    confirmation: s.confirmation_state,
    slot: s.state,
    decision:
      s.decision === "reject" || s.decision === "confirm" ? s.decision : null,
    proposal: s.proposal_status,
    receipt: s.receipt_status,
    dispatch: s.work_status,
    route_matches: s.route_matches,
  };
}

// Retain the proposal and the session epoch *before* the caller answers.
// Do not derive the expected values from the consumed confirmation's JSON.
export async function capturePresentation(
  run: VoiceAudioDatabaseRun,
  slot: Slot,
  armed: {
    session: string;
    confirmation: string;
    sequence: number;
    generation: number;
  },
) {
  if (
    slot.voice_session_id !== armed.session ||
    slot.confirmation_id !== armed.confirmation ||
    slot.active_confirmation_id !== armed.confirmation ||
    slot.state !== "awaiting_answer" ||
    slot.armed_after_playback_seq == null ||
    Number(slot.armed_after_playback_seq) !== armed.sequence ||
    slot.playback_generation !== armed.generation ||
    !slot.readback_playback_id ||
    !slot.proposal_ref ||
    !Number.isSafeInteger(slot.input_epoch) ||
    slot.input_epoch < 0
  )
    throw Error("unbound_readback");
  const proposal = await new VoiceBookingRepository(
    run.database,
  ).findProposalByRef(slot.proposal_ref);
  if (
    proposal?.status !== "awaiting_confirmation" ||
    slot.proposal_current !== true ||
    !(
      typeof proposal.expiresAt === "string" &&
      Number.isFinite(Date.parse(proposal.expiresAt)) &&
      Date.parse(proposal.expiresAt) > Date.now()
    ) ||
    proposal.voiceSessionId !== slot.voice_session_id ||
    proposal.proposalId !== slot.proposal_id ||
    proposal.intentId !== slot.intent_id ||
    proposal.operationRef !== slot.operation_ref
  )
    throw Error("unbound_proposal");
  // The proposal names no catalog revision. Pin both before the caller answers.
  const serviceProductCode =
    slot.timing === "scheduled" ||
    slot.effect === "change_booking" ||
    slot.effect === "cancel_booking"
      ? "taxi_reservation"
      : "taxi_realtime";
  const { policy, record: product } = await new ServiceProductRepository(
    run.database,
  ).findRuntimeContext("ordinary_taxi", serviceProductCode);
  if (!policy || !product) throw Error("unbound_catalog");
  return {
    callId: slot.call_id,
    playbackId: slot.readback_playback_id,
    playbackGeneration: armed.generation,
    playbackSequence: armed.sequence,
    armedAtInputEpoch: slot.input_epoch,
    catalog: {
      runtimePolicyUpdatedAt: policy.updatedAt,
      serviceProductUpdatedAt: product.updatedAt,
    },
    proposal,
  };
}

type Presentation = NonNullable<
  Parameters<
    ReturnType<typeof bindVoiceAudioReadback>["createdBooking"]
  >[0]["presentation"]
>;

export async function offered(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  slot: Slot,
  presentation: Presentation,
  hangup: {
    voiceSessionId: string;
    pbxCarrierLegId: string;
    endedAt: string;
    endMs: number;
  },
) {
  const {
    voice_session_id,
    confirmation_id,
    intent_id,
    proposal_ref,
    operation_ref,
    order_id,
    job_id,
  } = slot;
  if (
    !confirmation_id ||
    !intent_id ||
    !proposal_ref ||
    !operation_ref ||
    !order_id ||
    !job_id ||
    !slot.route_matches ||
    slot.timing !== "on_demand"
  )
    throw Error("missing_booking");
  const snapshot = await bindVoiceAudioReadback(run, fixture).createdBooking({
    sessionId: voice_session_id,
    presentation,
    confirmationId: confirmation_id,
    intentId: intent_id,
    proposalRef: proposal_ref,
    operationRef: operation_ref,
    orderId: order_id,
    initialDispatchJobId: job_id,
    expectOffer: true,
    recorderClose: {
      ...hangup,
      // The same identity as the API's own recording authority.
      recordingId: hash(
        JSON.stringify([hangup.voiceSessionId, hangup.pbxCarrierLegId]),
      ),
    },
  });
  const [assignment] = snapshot.offers;
  const [task] = snapshot.driverTasks;
  if (
    !assignment ||
    !task ||
    snapshot.offers.length !== 1 ||
    snapshot.driverTasks.length !== 1 ||
    snapshot.dispatchJobs.length !== 1 ||
    assignment.jobId !== job_id ||
    task.assignmentId !== assignment.id ||
    assignment.taskId !== task.id
  )
    throw Error("dispatch_link");
  return {
    snapshot_sha256: hash(JSON.stringify(snapshot)),
    proposal_sha256: hash(proposal_ref),
    confirmation_sha256: hash(confirmation_id),
    receipt_sha256: hash(snapshot.receiptId),
    order_sha256: hash(order_id),
    work_sha256: hash(snapshot.dispatchWorkId),
    job_sha256: hash(job_id),
    assignment_sha256: hash(assignment.id),
    task_sha256: hash(task.id),
    driver_sha256: hash(fixture.driverId),
    vehicle_sha256: hash(fixture.vehicleId),
    order: snapshot.orderStatus,
    work: snapshot.dispatchWorkStatus,
    assignment: assignment.status,
    task: task.status,
  };
}

const ORDER_COLUMNS = `order_id, status, aggregate_version, order_source, service_bucket, timing_mode, dispatch_semantics, service_product_code, runtime_profile_code, created_at, record`;

type OrderRow = {
  order_id: string;
  status: string;
  aggregate_version?: number | string | null | undefined;
  order_source?: string | null | undefined;
  service_bucket?: string | null | undefined;
  timing_mode?: string | null | undefined;
  dispatch_semantics?: string | null | undefined;
  service_product_code?: string | null | undefined;
  runtime_profile_code?: string | null | undefined;
  created_at?: string | Date | null | undefined;
  record: Record<string, unknown>;
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function orderRecordScopeId(own: Record<string, unknown>): string | null {
  const qual = asRecord(own.bookingQualification);
  return (
    nonEmptyString(own.resourceScopeId) ??
    nonEmptyString(qual.resourceScopeId)
  );
}

function evaluateOrderWithinScopeFields(input: {
  scopeRow: {
    scope_id: string | null;
    status: string | null;
    brand_id: string | null;
    operating_unit_id: string | null;
    runtime_mapping: Record<string, unknown> | null;
    scope_updated_at?: string | Date | null;
  } | null;
  orderRecord: Record<string, unknown>;
  receiptBrandId: string | null;
  fixture?: Partial<VoiceAudioFixture> | undefined;
  grantCreatedAt?: string | Date | null | undefined;
}): boolean {
  const { scopeRow, orderRecord, receiptBrandId, fixture, grantCreatedAt } =
    input;
  if (!scopeRow || scopeRow.status !== "active") return false;
  const scopeId = nonEmptyString(scopeRow.scope_id);
  const brandId = nonEmptyString(scopeRow.brand_id);
  if (!scopeId || !brandId) return false;
  if (fixture?.scopeId && scopeId !== fixture.scopeId) return false;
  if (fixture?.brandId && brandId !== fixture.brandId) return false;
  const scope = {
    resourceScopeId: scopeId,
    brandId,
    operatingUnitId: scopeRow.operating_unit_id ?? null,
    tenantId: extractTenantIdFromRuntimeMapping(scopeRow.runtime_mapping),
  };
  if (
    !isOrderWithinVoiceScope(
      orderRecord as unknown as Parameters<typeof isOrderWithinVoiceScope>[0],
      scope,
    )
  )
    return false;
  const resolvedBrandId = nonEmptyString(orderRecord.brandId) ?? receiptBrandId;
  if (resolvedBrandId !== scope.brandId) return false;
  if (
    orderRecord.operatingUnitId === undefined ||
    nonEmptyString(orderRecord.operatingUnitId) !==
      nonEmptyString(scope.operatingUnitId)
  )
    return false;
  if (orderRecordScopeId(orderRecord) === null && grantCreatedAt != null) {
    const scopeUpdatedMs = Date.parse(String(scopeRow.scope_updated_at ?? ""));
    const grantCreatedMs = Date.parse(String(grantCreatedAt));
    if (
      !Number.isFinite(scopeUpdatedMs) ||
      !Number.isFinite(grantCreatedMs) ||
      scopeUpdatedMs > grantCreatedMs
    )
      return false;
  }
  return true;
}

// Read-only counterpart of VoiceBookingRepository.findOrdersInSessionScope /
// keepGrantsInSessionScope (no FOR SHARE so it executes in REPEATABLE READ READ ONLY).
async function assertOrderWithinSessionScope(
  tx: Tx,
  voiceSessionId: string,
  orderId: string,
  options: {
    fixture?: Partial<VoiceAudioFixture> | undefined;
    grantCreatedAt?: string | Date | null | undefined;
    errorCode?: string | undefined;
  } = {},
) {
  const errorCode = options.errorCode ?? "missing_identity_grant";
  const { rows: scopes } = await tx.query<{
    scope_id: string;
    brand_id: string;
    operating_unit_id: string | null;
    runtime_mapping: Record<string, unknown> | null;
    scope_updated_at: string | Date;
  }>(
    `SELECT r.scope_id, r.brand_id, r.operating_unit_id, r.runtime_mapping, r.updated_at AS scope_updated_at
       FROM voice.session s
       JOIN voice.resource_scope r ON r.scope_id = s.resource_scope_id
      WHERE s.voice_session_id = $1
        AND r.status = 'active'`,
    [voiceSessionId],
  );
  const [scopeRow] = scopes;
  if (!scopeRow || scopes.length !== 1) throw Error(errorCode);
  const { rows: orders } = await tx.query<{
    order_id: string;
    record: Record<string, unknown>;
    receipt_brand_id: string | null;
  }>(
    `SELECT o.order_id, o.record, c.brand_id AS receipt_brand_id
       FROM ops.phase1_owned_orders o
       LEFT JOIN voice.command_receipt c ON c.order_id = o.order_id
         AND c.command_id = CASE
           WHEN o.record->>'commandId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
           THEN (o.record->>'commandId')::uuid END
      WHERE o.order_id = $1`,
    [orderId],
  );
  const [orderRow] = orders;
  if (!orderRow || orders.length !== 1) throw Error(errorCode);
  const ok = evaluateOrderWithinScopeFields({
    scopeRow: {
      scope_id: scopeRow.scope_id,
      status: "active",
      brand_id: scopeRow.brand_id,
      operating_unit_id: scopeRow.operating_unit_id,
      runtime_mapping: scopeRow.runtime_mapping,
      scope_updated_at: scopeRow.scope_updated_at,
    },
    orderRecord: asRecord(orderRow.record),
    receiptBrandId: orderRow.receipt_brand_id,
    fixture: options.fixture,
    grantCreatedAt: options.grantCreatedAt,
  });
  if (!ok) throw Error(errorCode);
}

async function requireCrossCallIdentityGrant(
  tx: Tx,
  voiceSessionId: string,
  orderId: string,
  expectedGrantRef: string | null | undefined,
  fixture?: Partial<VoiceAudioFixture>,
  options: { asOfMs?: number | undefined; proposalCreatedAtMs?: number | undefined } = {},
) {
  if (typeof expectedGrantRef !== "string" || !expectedGrantRef.trim())
    throw Error("missing_identity_grant");
  const { rows } = await tx.query<{
    grant_id: string;
    grant_ref: string;
    verified_method: string;
    account_verified: boolean;
    allowed_resource_refs: unknown;
    created_at: string | Date;
    expires_at?: string | Date | null;
    revoked_at?: string | Date | null;
  }>(
    `SELECT grant_id, grant_ref, verified_method, account_verified, allowed_resource_refs, created_at, expires_at, revoked_at
       FROM voice.identity_grant
      WHERE voice_session_id = $1
        AND grant_ref = $2
        AND purpose = 'booking_access'
        AND verified_method = 'sms_otp'
        AND account_verified = true
        AND revoked_at IS NULL`,
    [voiceSessionId, expectedGrantRef],
  );
  const match = rows.find(
    (row) =>
      row.grant_ref === expectedGrantRef &&
      Array.isArray(row.allowed_resource_refs) &&
      row.allowed_resource_refs.includes(orderId),
  );
  if (!match || match.revoked_at != null) throw Error("missing_identity_grant");
  const grantCreatedAtMs = parseTimestampMs(match.created_at);
  const grantExpiresAtMs = parseTimestampMs(match.expires_at);
  const checkAtMs = options.asOfMs ?? Date.now();
  if (
    !Number.isFinite(grantCreatedAtMs) ||
    !Number.isFinite(grantExpiresAtMs) ||
    grantCreatedAtMs >= grantExpiresAtMs ||
    !Number.isFinite(checkAtMs) ||
    grantCreatedAtMs > checkAtMs ||
    checkAtMs >= grantExpiresAtMs
  )
    throw Error("missing_identity_grant");
  if (
    options.proposalCreatedAtMs !== undefined &&
    Number.isFinite(options.proposalCreatedAtMs) &&
    (grantCreatedAtMs > options.proposalCreatedAtMs ||
      options.proposalCreatedAtMs >= grantExpiresAtMs)
  )
    throw Error("missing_identity_grant");
  await assertOrderWithinSessionScope(tx, voiceSessionId, orderId, {
    fixture,
    grantCreatedAt: match.created_at,
    errorCode: "missing_identity_grant",
  });
  return {
    grant_sha256: hash(match.grant_ref),
    verified_method: match.verified_method,
    account_verified: match.account_verified,
  };
}

export function assertCancelPolicyFields(
  proposal: {
    policy_version: string;
    amount_minor: number | null;
    currency: string | null;
    amount_basis: string | null;
    payload: Record<string, unknown>;
  },
  orderRecord: Record<string, unknown>,
) {
  const runtimeProfile = orderRecord.runtimeProfileCode;
  if (typeof runtimeProfile !== "string" || !runtimeProfile)
    throw Error("cancel_policy_mismatch");
  const rawFee = orderRecord.cancellationFeeMinor;
  let expectedFeeKnown: boolean;
  let expectedFeeMinor: number | null;
  let expectedAmountBasis: "fixed" | "estimate";
  if (typeof rawFee === "number" && Number.isFinite(rawFee)) {
    expectedFeeKnown = true;
    expectedFeeMinor = Math.max(0, Math.trunc(rawFee));
    expectedAmountBasis = "fixed";
  } else if (rawFee === undefined || rawFee === null) {
    expectedFeeKnown = false;
    expectedFeeMinor = null;
    expectedAmountBasis = "estimate";
  } else {
    throw Error("cancel_policy_mismatch");
  }
  const expectedPrefix = `cancel-policy-v1:${runtimeProfile}`;
  if (
    proposal.policy_version !== expectedPrefix ||
    proposal.currency !== "TWD" ||
    proposal.amount_basis !== expectedAmountBasis
  )
    throw Error("cancel_policy_mismatch");
  if (
    typeof orderRecord.orderId === "string" &&
    proposal.payload.bookingRef !== undefined &&
    proposal.payload.bookingRef !== orderRecord.orderId
  )
    throw Error("cancel_policy_mismatch");
  if (
    typeof proposal.payload.feeKnown !== "boolean" ||
    proposal.payload.feeKnown !== expectedFeeKnown
  )
    throw Error("cancel_fee_inconsistent");
  const feeMinor =
    proposal.payload.feeMinor === undefined
      ? null
      : (proposal.payload.feeMinor as number | null);
  if (expectedFeeKnown) {
    if (
      typeof feeMinor !== "number" ||
      !Number.isSafeInteger(feeMinor) ||
      feeMinor !== expectedFeeMinor ||
      typeof proposal.amount_minor !== "number" ||
      !Number.isSafeInteger(proposal.amount_minor) ||
      proposal.amount_minor !== expectedFeeMinor
    )
      throw Error("cancel_fee_inconsistent");
  } else if (feeMinor !== null || proposal.amount_minor !== null) {
    throw Error("cancel_fee_inconsistent");
  }
  return {
    policy_version: proposal.policy_version,
    currency: proposal.currency,
    fee_known: expectedFeeKnown,
    fee_minor: expectedFeeMinor,
    amount_basis: expectedAmountBasis,
    order_cancellation_fee_minor: expectedFeeKnown ? expectedFeeMinor : null,
    order_runtime_profile_code: runtimeProfile,
    proposal_amount_minor: proposal.amount_minor,
    fee_matches_order_policy: true,
  };
}

type ResourceReservationRow = {
  reservation_id: string;
  resource_type: string;
  resource_id: string;
  order_id: string;
  assignment_id: string | null;
  reservation_group_id: string;
  status: string;
};

async function readDispatchSummary(tx: Tx, orderId: string) {
  const { rows: jobs } = await tx.query<{
    dispatch_job_id: string;
    order_id: string;
    status: string;
    record: Record<string, unknown>;
  }>(
    `SELECT dispatch_job_id, order_id, status, record FROM ops.phase1_dispatch_jobs WHERE order_id = $1`,
    [orderId],
  );
  const { rows: assignments } = await tx.query<{
    assignment_id: string;
    dispatch_job_id: string;
    order_id: string;
    task_id: string;
    status: string;
    record: Record<string, unknown>;
  }>(
    `SELECT assignment_id, dispatch_job_id, order_id, task_id, status, record
       FROM ops.phase1_dispatch_assignments WHERE order_id = $1`,
    [orderId],
  );
  const { rows: tasks } = await tx.query<{
    task_id: string;
    order_id: string;
    assignment_id: string;
    dispatch_job_id: string;
    status: string;
    record: Record<string, unknown>;
  }>(
    `SELECT task_id, order_id, assignment_id, dispatch_job_id, status, record
       FROM ops.phase1_driver_tasks WHERE order_id = $1`,
    [orderId],
  );
  const { rows: reservations } = await tx.query<ResourceReservationRow>(
    `SELECT reservation_id, resource_type, resource_id, order_id, assignment_id, reservation_group_id, status
       FROM ops.dispatch_resource_reservations WHERE order_id = $1`,
    [orderId],
  );
  return { jobs, assignments, tasks, reservations };
}

export interface HoldExpectationOptions {
  releasedAt?: string | null | undefined;
  previousHold?: { holdId: string; holdExpiresAt: string } | null | undefined;
}

function isExplicitIsoInstant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

export function assertHoldForDispatchExpectation(
  orderRecord: Record<string, unknown>,
  expectedPickupAt: string,
  dispatchExpectation: "immediate_offer" | "deferred_hold",
  options: HoldExpectationOptions = {},
) {
  const holdStatus = String(orderRecord.reservationHoldStatus ?? "");
  const holdId = orderRecord.reservationHoldId;
  const holdExpiresAt = orderRecord.reservationHoldExpiresAt;
  const windowStart = orderRecord.reservationWindowStart;
  const windowEnd = orderRecord.reservationWindowEnd;
  if (
    typeof holdId !== "string" ||
    !holdId ||
    !isExplicitIsoInstant(holdExpiresAt) ||
    !matchesTaipeiSlot(String(windowStart ?? ""), expectedPickupAt) ||
    !isExplicitIsoInstant(windowEnd) ||
    !matchesTaipeiSlot(
      windowEnd,
      new Date(Date.parse(expectedPickupAt) + 30 * 60_000).toISOString(),
    )
  )
    throw Error("invalid_reservation_hold");
  if (options.previousHold && holdId !== options.previousHold.holdId)
    throw Error("reservation_hold_id_changed");
  const matchesWindowEnd = matchesTaipeiSlot(holdExpiresAt, windowEnd);
  let matchesRelease = false;
  if (dispatchExpectation === "deferred_hold") {
    if (holdStatus !== "requested") throw Error("unexpected_hold_status");
    if (!matchesWindowEnd) throw Error("invalid_reservation_hold_expiry");
  } else {
    // Immediate offer transitions reservationHoldStatus requested -> released
    // inside createDispatchAssignment (owned-mobility.service.ts:16412) setting
    // reservationHoldExpiresAt = assignment release timestamp, and B03 keeps
    // the exact holdId and release timestamp (voice-order-preparation.ts:82).
    if (holdStatus !== "released") throw Error("unexpected_hold_status");
    const expectedReleaseAt =
      options.releasedAt ?? options.previousHold?.holdExpiresAt;
    if (!isExplicitIsoInstant(expectedReleaseAt))
      throw Error("missing_hold_release_timestamp");
    if (
      options.previousHold &&
      !matchesTaipeiSlot(holdExpiresAt, options.previousHold.holdExpiresAt)
    )
      throw Error("reservation_hold_expiry_changed");
    matchesRelease = matchesTaipeiSlot(holdExpiresAt, expectedReleaseAt);
    if (!matchesRelease) throw Error("invalid_reservation_hold_expiry");
  }
  return {
    hold_status: holdStatus,
    has_hold_id: true,
    hold_expires_matches_window_end: matchesWindowEnd,
    hold_expires_matches_release: matchesRelease,
  };
}

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type CatalogContext = {
  runtimePolicyUpdatedAt: string;
  serviceProductUpdatedAt: string;
};

async function readCatalogContextInTx(
  tx: Tx,
  runtimeProfileCode: string,
  serviceProductCode: string,
): Promise<CatalogContext | null> {
  const { rows: products } = await tx.query<{
    record: Record<string, unknown>;
  }>(
    `SELECT record FROM ops.phase1_service_products
      WHERE service_product_type = $1 ORDER BY created_at DESC`,
    [serviceProductCode],
  );
  const { rows: policies } = await tx.query<{
    record: Record<string, unknown>;
  }>(
    `SELECT record FROM ops.runtime_profile_service_product_policies
      WHERE runtime_profile_code = $1 AND service_product_code = $2`,
    [runtimeProfileCode, serviceProductCode],
  );
  if (products.length !== 1 || policies.length !== 1) return null;
  const productUpdatedAt = products[0]?.record?.updatedAt;
  const runtimePolicyUpdatedAt = policies[0]?.record?.updatedAt;
  if (
    typeof productUpdatedAt !== "string" ||
    !productUpdatedAt ||
    typeof runtimePolicyUpdatedAt !== "string" ||
    !runtimePolicyUpdatedAt
  )
    return null;
  return { runtimePolicyUpdatedAt, serviceProductUpdatedAt: productUpdatedAt };
}

async function resolveCatalogContext(
  tx: Tx,
  presentation: Presentation | undefined,
  errorCode: string,
): Promise<CatalogContext> {
  const dbCatalog = await readCatalogContextInTx(
    tx,
    "ordinary_taxi",
    "taxi_reservation",
  );
  if (
    dbCatalog &&
    presentation?.catalog &&
    !isDeepStrictEqual(dbCatalog, presentation.catalog)
  )
    throw Error(errorCode);
  const catalog = dbCatalog ?? presentation?.catalog ?? null;
  if (!catalog) throw Error("unbound_catalog");
  return catalog;
}

function assertAutonomousServiceAreaQualification(
  serviceArea: Record<string, unknown>,
  pickupAddr: Record<string, unknown>,
  dropoffAddr: Record<string, unknown>,
  expectedAreaCode: string | undefined,
  errorCode: string,
) {
  if (typeof expectedAreaCode !== "string" || !expectedAreaCode)
    throw Error(errorCode);
  const expectedCodes = [expectedAreaCode];
  const stops = Array.isArray(serviceArea.stops) ? serviceArea.stops : [];
  if (
    serviceArea.decision !== "serviceable" ||
    serviceArea.serviceProductType !== "taxi_reservation" ||
    !isDeepStrictEqual(serviceArea.serviceAreaCodes, expectedCodes) ||
    stops.length !== 2
  )
    throw Error(errorCode);
  for (const [idx, kind, addr] of [
    [0, "pickup", pickupAddr],
    [1, "dropoff", dropoffAddr],
  ] as const) {
    const stop = asRecord(stops[idx]);
    if (
      stop.kind !== kind ||
      stop.decision !== "serviceable" ||
      typeof addr.lat !== "number" ||
      !Number.isFinite(addr.lat) ||
      typeof addr.lng !== "number" ||
      !Number.isFinite(addr.lng) ||
      !isDeepStrictEqual(stop.location, { lat: addr.lat, lng: addr.lng }) ||
      !isDeepStrictEqual(stop.serviceAreaCodes, expectedCodes)
    )
      throw Error(errorCode);
  }
}

export type OrderImmutableSnapshot = Record<string, unknown>;

const ORDER_DYNAMIC_TOP_LEVEL_KEYS = [
  "status",
  "aggregateVersion",
  "updatedAt",
  "dispatchAttemptCount",
  "lastDispatchFailureReason",
  "noSupplyEscalation",
  "dispatchTimeout",
  "etaSnapshot",
  "reservationHoldStatus",
  "reservationHoldId",
  "reservationHoldExpiresAt",
  "reservationWindowStart",
  "reservationWindowEnd",
  "cancelledAt",
  "cancelReason",
] as const;

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeJson(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) out[key] = canonicalizeJson(prop);
    }
    return out;
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeImmutableAddress(value: unknown): unknown {
  if (!isPlainRecord(value)) return value ?? null;
  const copy = { ...value };
  // VOICE-CHANGE-REVALIDATE-EXISTING-LOCATION-20261226 (#4789) refreshes
  // resolvedAt when a committed stop is revalidated after its 120 s TTL
  // without changing coordinates, placeId, or address.
  delete copy.resolvedAt;
  return copy;
}

export function extractOrderImmutableSnapshot(
  rec: Record<string, unknown>,
  options: { allowRevalidationRefresh?: boolean } = {},
): OrderImmutableSnapshot {
  const allowRevalidationRefresh = options.allowRevalidationRefresh === true;
  const copy = structuredClone(rec);
  for (const key of ORDER_DYNAMIC_TOP_LEVEL_KEYS) {
    delete copy[key];
  }
  if (isPlainRecord(copy.bookingQualification)) {
    // Verified explicitly against expectedPickupAt via matchesTaipeiSlot.
    delete copy.bookingQualification.requestedAt;
    if (allowRevalidationRefresh) {
      delete copy.bookingQualification.validatedAt;
      delete copy.bookingQualification.validUntil;
      if (isPlainRecord(copy.bookingQualification.serviceArea)) {
        delete copy.bookingQualification.serviceArea.evaluatedAt;
      }
      for (const stopKey of ["pickup", "dropoff"] as const) {
        const stop = copy.bookingQualification[stopKey];
        if (isPlainRecord(stop)) {
          delete stop.resolutionVersion;
          delete stop.validUntil;
          if (isPlainRecord(stop.address)) {
            delete stop.address.resolvedAt;
          }
        }
      }
    }
  }
  if (allowRevalidationRefresh) {
    if (isPlainRecord(copy.pickup)) delete copy.pickup.resolvedAt;
    if (isPlainRecord(copy.dropoff)) delete copy.dropoff.resolvedAt;
    if (isPlainRecord(copy.bookingRequirements)) {
      delete copy.bookingRequirements.validationReference;
    }
  }
  return canonicalizeJson(copy) as OrderImmutableSnapshot;
}

function normalizeQualificationForCompare(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (!isExplicitIsoInstant(rec.requestedAt)) return null;
  return {
    ...rec,
    requestedAt: new Date(Date.parse(rec.requestedAt)).toISOString(),
  };
}

type PersistedProposalRow = {
  proposal_id: string;
  proposal_ref: string;
  voice_session_id: string;
  intent_id: string;
  task_ref: string;
  operation_ref: string;
  proposal_version: number;
  effect: string;
  confirmation_purpose: string;
  status: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  policy_version: string;
  identity_grant_ref: string | null;
  location_evidence_refs: unknown;
  amount_minor: number | null;
  currency: string | null;
  amount_basis: string | null;
  readback_version: string;
  authoritative_readback: string;
  created_at?: string | Date | null;
  expires_at?: string | Date | null;
};

type PersistedConfirmationRow = {
  confirmation_id: string;
  voice_session_id: string;
  intent_id: string;
  proposal_id: string;
  action: string;
  confirmation_purpose: string;
  confirmation_method: string;
  snapshot_hash: string;
  state: string;
  decision: string | null;
  created_at: string | Date | null;
  expires_at: string | Date | null;
  confirmed_at: string | Date | null;
  readback_playback_id: string | null;
  playback_generation: number | null;
  armed_after_playback_seq: string | number | null;
  source_utterance_refs: unknown;
  evidence: unknown;
};

const PROPOSAL_COLUMNS = `proposal_id, proposal_ref, voice_session_id, intent_id, task_ref, operation_ref, proposal_version, effect, confirmation_purpose, status, payload, payload_hash, policy_version, identity_grant_ref, location_evidence_refs, amount_minor, currency, amount_basis, readback_version, authoritative_readback, created_at, expires_at`;
const CONFIRMATION_COLUMNS = `confirmation_id, voice_session_id, intent_id, proposal_id, action, confirmation_purpose, confirmation_method, snapshot_hash, state, decision, created_at, expires_at, confirmed_at, readback_playback_id, playback_generation, armed_after_playback_seq, source_utterance_refs, evidence`;

function parseTimestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" && value.trim().length > 0)
    return Date.parse(value);
  return NaN;
}

function assertConfirmedBeforeExecution(
  confirmation: PersistedConfirmationRow,
  timestamps: unknown[],
) {
  const confirmedAtMs = parseTimestampMs(confirmation.confirmed_at);
  if (!Number.isFinite(confirmedAtMs)) {
    throw Error("confirmation_state_mismatch");
  }
  for (const value of timestamps) {
    const tsMs =
      value instanceof Date
        ? value.getTime()
        : isExplicitIsoInstant(value)
          ? Date.parse(value)
          : NaN;
    if (!Number.isFinite(tsMs) || confirmedAtMs > tsMs) {
      throw Error("confirmation_state_mismatch");
    }
  }
}

function parseResolutionVersion(
  resolutionVersion: unknown,
  address: Record<string, unknown>,
  errorCode: string,
): { provider: string; resolvedAt: string; resolvedMs: number } {
  if (
    typeof resolutionVersion !== "string" ||
    !resolutionVersion.trim() ||
    !isExplicitIsoInstant(address.resolvedAt)
  ) {
    throw Error(errorCode);
  }
  const colonIdx = resolutionVersion.indexOf(":");
  if (colonIdx <= 0) throw Error(errorCode);
  const provider = resolutionVersion.slice(0, colonIdx).trim();
  const resTs = resolutionVersion.slice(colonIdx + 1);
  if (!provider || resTs !== address.resolvedAt) throw Error(errorCode);
  if (
    nonEmptyString(address.geocodeProvider) &&
    provider !== address.geocodeProvider
  ) {
    throw Error(errorCode);
  }
  return {
    provider,
    resolvedAt: address.resolvedAt,
    resolvedMs: Date.parse(address.resolvedAt),
  };
}

function assertBookingQualificationValidity(
  qualification: Record<string, unknown>,
  options: {
    confirmedAtMs: number;
    previousQualification?: Record<string, unknown> | undefined;
    errorCode: string;
  },
) {
  const { confirmedAtMs, previousQualification, errorCode } = options;
  const serviceArea = asRecord(qualification.serviceArea);
  if (
    !Number.isFinite(confirmedAtMs) ||
    !isExplicitIsoInstant(qualification.validatedAt) ||
    !isExplicitIsoInstant(qualification.validUntil) ||
    !isExplicitIsoInstant(serviceArea.evaluatedAt)
  ) {
    throw Error(errorCode);
  }
  const validatedAtMs = Date.parse(qualification.validatedAt);
  const validUntilMs = Date.parse(qualification.validUntil);
  const evaluatedAtMs = Date.parse(serviceArea.evaluatedAt);
  if (
    confirmedAtMs > validatedAtMs ||
    confirmedAtMs > evaluatedAtMs ||
    evaluatedAtMs > validatedAtMs ||
    validUntilMs <= validatedAtMs ||
    validUntilMs > validatedAtMs + 120_000 ||
    validUntilMs > evaluatedAtMs + 120_000 ||
    validUntilMs <= confirmedAtMs
  ) {
    throw Error(errorCode);
  }
  const stopValidUntilMs: number[] = [];
  for (const stopKey of ["pickup", "dropoff"] as const) {
    const stop = asRecord(qualification[stopKey]);
    const addr = asRecord(stop.address);
    if (!isExplicitIsoInstant(stop.validUntil)) throw Error(errorCode);
    const sValidUntilMs = Date.parse(stop.validUntil);
    const parsed = parseResolutionVersion(
      stop.resolutionVersion,
      addr,
      errorCode,
    );
    if (
      parsed.resolvedMs > evaluatedAtMs ||
      sValidUntilMs <= parsed.resolvedMs ||
      sValidUntilMs > parsed.resolvedMs + 240_000
    ) {
      throw Error(errorCode);
    }
    stopValidUntilMs.push(sValidUntilMs);

    if (previousQualification) {
      const prevStop = asRecord(previousQualification[stopKey]);
      const prevAddr = asRecord(prevStop.address);
      if (
        typeof prevStop.resolutionVersion !== "string" ||
        !prevStop.resolutionVersion.trim() ||
        !prevStop.resolutionVersion.startsWith(`${parsed.provider}:`)
      ) {
        throw Error(errorCode);
      }
      if (
        isExplicitIsoInstant(prevAddr.resolvedAt) &&
        parsed.resolvedMs < Date.parse(prevAddr.resolvedAt)
      ) {
        throw Error(errorCode);
      }
      if (
        isExplicitIsoInstant(prevStop.validUntil) &&
        sValidUntilMs < Date.parse(prevStop.validUntil)
      ) {
        throw Error(errorCode);
      }
      const refreshed =
        stop.resolutionVersion !== prevStop.resolutionVersion ||
        stop.validUntil !== prevStop.validUntil ||
        addr.resolvedAt !== prevAddr.resolvedAt;
      if (refreshed) {
        if (
          parsed.resolvedMs < confirmedAtMs ||
          sValidUntilMs !== parsed.resolvedMs + 120_000 ||
          validatedAtMs - parsed.resolvedMs >= 120_000
        ) {
          throw Error(errorCode);
        }
      }
    }
  }
  if (validUntilMs > Math.min(stopValidUntilMs[0]!, stopValidUntilMs[1]!)) {
    throw Error(errorCode);
  }
  if (previousQualification) {
    const prevServiceArea = asRecord(previousQualification.serviceArea);
    if (
      (isExplicitIsoInstant(previousQualification.validatedAt) &&
        validatedAtMs < Date.parse(previousQualification.validatedAt)) ||
      (isExplicitIsoInstant(previousQualification.validUntil) &&
        validUntilMs < Date.parse(previousQualification.validUntil)) ||
      (isExplicitIsoInstant(prevServiceArea.evaluatedAt) &&
        evaluatedAtMs < Date.parse(prevServiceArea.evaluatedAt))
    ) {
      throw Error(errorCode);
    }
  }
}

function assertConfirmationValidityAndEvidence(
  proposal: PersistedProposalRow,
  confirmation: PersistedConfirmationRow,
  presentation?: Presentation | undefined,
  sessionInputEpoch?: number | null | undefined,
) {
  const createdAtMs = parseTimestampMs(confirmation.created_at);
  const expiresAtMs = parseTimestampMs(confirmation.expires_at);
  const confirmedAtMs = parseTimestampMs(confirmation.confirmed_at);
  const proposalCreatedAtMs = parseTimestampMs(proposal.created_at);
  const proposalExpiresAtMs = parseTimestampMs(proposal.expires_at);
  if (
    !Number.isFinite(createdAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    !Number.isFinite(confirmedAtMs) ||
    !Number.isFinite(proposalCreatedAtMs) ||
    !Number.isFinite(proposalExpiresAtMs) ||
    createdAtMs > expiresAtMs ||
    confirmedAtMs < createdAtMs ||
    confirmedAtMs > expiresAtMs ||
    proposalCreatedAtMs > proposalExpiresAtMs ||
    proposalCreatedAtMs > createdAtMs ||
    proposalCreatedAtMs > confirmedAtMs ||
    confirmedAtMs >= proposalExpiresAtMs
  )
    throw Error("confirmation_state_mismatch");
  if (
    presentation?.proposal &&
    "expiresAt" in presentation.proposal &&
    (presentation.proposal as { expiresAt?: unknown }).expiresAt !== undefined
  ) {
    const presExpiresMs = parseTimestampMs(
      (presentation.proposal as { expiresAt?: unknown }).expiresAt,
    );
    if (!Number.isFinite(presExpiresMs) || presExpiresMs !== proposalExpiresAtMs)
      throw Error("confirmation_state_mismatch");
  }
  const armedSeq =
    confirmation.armed_after_playback_seq != null
      ? Number(confirmation.armed_after_playback_seq)
      : NaN;
  const playbackGen =
    confirmation.playback_generation != null
      ? Number(confirmation.playback_generation)
      : NaN;
  if (
    typeof confirmation.readback_playback_id !== "string" ||
    !confirmation.readback_playback_id.trim() ||
    !Number.isSafeInteger(armedSeq) ||
    armedSeq < 0 ||
    !Number.isSafeInteger(playbackGen) ||
    playbackGen < 1 ||
    !Array.isArray(confirmation.source_utterance_refs) ||
    confirmation.source_utterance_refs.length === 0 ||
    !confirmation.source_utterance_refs.every(
      (ref) => typeof ref === "string" && ref.trim().length > 0,
    )
  )
    throw Error("confirmation_state_mismatch");
  if (!isPlainRecord(confirmation.evidence))
    throw Error("confirmation_state_mismatch");
  const ev = confirmation.evidence;
  if (
    !Object.hasOwn(ev, "armedAtInputEpoch") ||
    typeof ev.armedAtInputEpoch !== "number" ||
    !Number.isSafeInteger(ev.armedAtInputEpoch) ||
    ev.armedAtInputEpoch < 0
  )
    throw Error("confirmation_state_mismatch");
  let expectedEpoch = ev.armedAtInputEpoch;
  if (presentation) {
    const presEpoch = presentation.armedAtInputEpoch;
    if (
      typeof presEpoch !== "number" ||
      !Number.isSafeInteger(presEpoch) ||
      presEpoch < 0
    )
      throw Error("confirmation_state_mismatch");
    expectedEpoch = presEpoch;
  }
  if (
    typeof sessionInputEpoch === "number" &&
    Number.isSafeInteger(sessionInputEpoch) &&
    expectedEpoch > sessionInputEpoch
  )
    throw Error("confirmation_state_mismatch");
  if (
    !isDeepStrictEqual(ev, {
      proposalRef: proposal.proposal_ref,
      proposalVersion: Number(proposal.proposal_version),
      effect: proposal.effect,
      readbackVersion: proposal.readback_version,
      authoritativeReadback: proposal.authoritative_readback,
      armedAtInputEpoch: expectedEpoch,
    })
  )
    throw Error("confirmation_state_mismatch");
}

function assertMatchesPresentation(
  proposal: PersistedProposalRow,
  confirmation: PersistedConfirmationRow,
  presentation: Presentation,
) {
  const prepared = presentation.proposal;
  const rawPreparedGrantRef =
    "identityGrantRef" in prepared
      ? (prepared as { identityGrantRef?: string | null }).identityGrantRef
      : undefined;
  const preparedProposalRef =
    "proposalRef" in prepared
      ? (prepared as { proposalRef?: string }).proposalRef
      : undefined;
  const preparedVoiceSessionId =
    "voiceSessionId" in prepared
      ? (prepared as { voiceSessionId?: string }).voiceSessionId
      : undefined;
  const preparedIntentId =
    "intentId" in prepared
      ? (prepared as { intentId?: string }).intentId
      : undefined;
  const preparedOperationRef =
    "operationRef" in prepared
      ? (prepared as { operationRef?: string }).operationRef
      : undefined;
  const preparedEffect =
    "effect" in prepared
      ? (prepared as { effect?: string }).effect
      : undefined;
  const preparedPurpose =
    "confirmationPurpose" in prepared
      ? (prepared as { confirmationPurpose?: string }).confirmationPurpose
      : undefined;
  if (
    proposal.proposal_id !== prepared.proposalId ||
    (preparedProposalRef !== undefined &&
      proposal.proposal_ref !== preparedProposalRef) ||
    proposal.task_ref !== prepared.taskRef ||
    Number(proposal.proposal_version) !== prepared.proposalVersion ||
    proposal.payload_hash !== prepared.payloadHash ||
    proposal.policy_version !== prepared.policyVersion ||
    (preparedVoiceSessionId !== undefined &&
      (proposal.voice_session_id !== preparedVoiceSessionId ||
        confirmation.voice_session_id !== preparedVoiceSessionId)) ||
    (preparedIntentId !== undefined &&
      (proposal.intent_id !== preparedIntentId ||
        confirmation.intent_id !== preparedIntentId)) ||
    (preparedOperationRef !== undefined &&
      proposal.operation_ref !== preparedOperationRef) ||
    (preparedEffect !== undefined &&
      (proposal.effect !== preparedEffect ||
        confirmation.action !== preparedEffect)) ||
    (preparedPurpose !== undefined &&
      (proposal.confirmation_purpose !== preparedPurpose ||
        confirmation.confirmation_purpose !== preparedPurpose)) ||
    confirmation.proposal_id !== prepared.proposalId ||
    (rawPreparedGrantRef !== undefined &&
      (proposal.identity_grant_ref ?? null) !==
        (rawPreparedGrantRef ?? null)) ||
    !isDeepStrictEqual(proposal.payload, prepared.payload) ||
    proposal.readback_version !== prepared.readbackVersion ||
    proposal.authoritative_readback !== prepared.authoritativeReadback ||
    confirmation.readback_playback_id !== presentation.playbackId ||
    Number(confirmation.playback_generation) !==
      presentation.playbackGeneration ||
    Number(confirmation.armed_after_playback_seq) !==
      presentation.playbackSequence ||
    !isDeepStrictEqual(
      confirmation.source_utterance_refs,
      presentation.sourceUtteranceRefs,
    )
  )
    throw Error("presentation_mismatch");
}

async function assertCommittedOperationReceipt(
  tx: Tx,
  input: {
    voiceSessionId: string;
    intentId: string;
    proposal: PersistedProposalRow;
    confirmations: PersistedConfirmationRow[];
    slotConfirmationId: string;
    slotOperationRef?: string | null | undefined;
    slotInputEpoch?: number | null | undefined;
    expectedEffect: "change_booking" | "cancel_booking";
    expectedOrderId: string;
    presentation?: Presentation | undefined;
    proposalErrorCode: string;
    receiptErrorCode: string;
  },
) {
  const {
    voiceSessionId,
    intentId,
    proposal,
    confirmations,
    slotConfirmationId,
    slotOperationRef,
    slotInputEpoch,
    expectedEffect,
    expectedOrderId,
    presentation,
    proposalErrorCode,
    receiptErrorCode,
  } = input;
  if (
    proposal.voice_session_id !== voiceSessionId ||
    proposal.intent_id !== intentId ||
    typeof proposal.operation_ref !== "string" ||
    !proposal.operation_ref.trim() ||
    typeof proposal.task_ref !== "string" ||
    !proposal.task_ref.trim() ||
    (slotOperationRef != null && proposal.operation_ref !== slotOperationRef) ||
    proposal.effect !== expectedEffect ||
    proposal.confirmation_purpose !== expectedEffect
  )
    throw Error(proposalErrorCode);
  const [confirmation] = confirmations;
  if (
    confirmations.length !== 1 ||
    !confirmation ||
    confirmation.confirmation_id !== slotConfirmationId ||
    confirmation.voice_session_id !== voiceSessionId ||
    confirmation.intent_id !== intentId ||
    confirmation.proposal_id !== proposal.proposal_id ||
    confirmation.action !== expectedEffect ||
    confirmation.confirmation_purpose !== expectedEffect ||
    confirmation.confirmation_method !== "speech_llm" ||
    confirmation.snapshot_hash !== proposal.payload_hash ||
    confirmation.state !== "consumed" ||
    confirmation.decision !== "confirm"
  )
    throw Error("confirmation_state_mismatch");
  assertConfirmationValidityAndEvidence(
    proposal,
    confirmation,
    presentation,
    slotInputEpoch,
  );
  if (presentation)
    assertMatchesPresentation(proposal, confirmation, presentation);
  const { rows } = await tx.query<{
    intent_id: string;
    voice_session_id: string;
    task_ref: string;
    operation_ref: string;
    action: string;
    effect: string;
    target_resource_type: string | null;
    target_resource_ref: string | null;
    bound_order_id: string | null;
    intent_status: string;
    receipt_status: string | null;
    receipt_order_id: string | null;
  }>(
    `SELECT i.intent_id, i.voice_session_id, i.task_ref, i.operation_ref,
            i.action, i.effect, i.target_resource_type, i.target_resource_ref,
            i.bound_order_id, i.status AS intent_status,
            r.status AS receipt_status, r.order_id AS receipt_order_id
       FROM voice.intent i
       LEFT JOIN voice.command_receipt r ON r.intent_id = i.intent_id
      WHERE i.voice_session_id = $1
        AND i.operation_ref = $2`,
    [voiceSessionId, proposal.operation_ref],
  );
  const [row] = rows;
  if (
    rows.length !== 1 ||
    !row ||
    row.intent_id !== intentId ||
    row.voice_session_id !== voiceSessionId ||
    row.operation_ref !== proposal.operation_ref ||
    row.task_ref !== proposal.task_ref ||
    row.action !== expectedEffect ||
    row.effect !== expectedEffect ||
    row.intent_status !== "committed" ||
    row.target_resource_type !== "order" ||
    row.target_resource_ref !== expectedOrderId ||
    row.bound_order_id !== expectedOrderId ||
    (row.receipt_status != null &&
      (row.receipt_status !== "succeeded" ||
        row.receipt_order_id !== expectedOrderId))
  )
    throw Error(receiptErrorCode);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export interface DispatchResourceIds {
  jobId: string;
  assignmentId: string;
  taskId: string;
  driverId?: string;
  vehicleId?: string;
}

function isValidDispatchIds(
  d: DispatchResourceIds | null | undefined,
): d is DispatchResourceIds {
  return (
    !!d &&
    typeof d.jobId === "string" &&
    d.jobId.length > 0 &&
    typeof d.assignmentId === "string" &&
    d.assignmentId.length > 0 &&
    typeof d.taskId === "string" &&
    d.taskId.length > 0
  );
}

function isOrderDualConsistent(
  order: OrderRow,
  expectedOrderId: string,
): boolean {
  const rec = asRecord(order.record);
  const rawColVer = order.aggregate_version;
  const colVer =
    typeof rawColVer === "number"
      ? rawColVer
      : typeof rawColVer === "string" && /^\d+$/.test(rawColVer)
        ? Number(rawColVer)
        : NaN;
  const recVer = Number(rec.aggregateVersion ?? NaN);
  const sqlCreatedMs = parseTimestampMs(order.created_at);
  return (
    order.order_id === expectedOrderId &&
    rec.orderId === expectedOrderId &&
    typeof rec.status === "string" &&
    rec.status === order.status &&
    Number.isSafeInteger(colVer) &&
    Number.isSafeInteger(recVer) &&
    colVer === recVer &&
    typeof rec.orderSource === "string" &&
    order.order_source === rec.orderSource &&
    typeof rec.serviceBucket === "string" &&
    order.service_bucket === rec.serviceBucket &&
    isExplicitIsoInstant(rec.createdAt) &&
    Number.isFinite(sqlCreatedMs) &&
    sqlCreatedMs === Date.parse(rec.createdAt) &&
    typeof rec.timingMode === "string" &&
    order.timing_mode === rec.timingMode &&
    typeof rec.dispatchSemantics === "string" &&
    order.dispatch_semantics === rec.dispatchSemantics &&
    typeof rec.serviceProductCode === "string" &&
    order.service_product_code === rec.serviceProductCode &&
    typeof rec.runtimeProfileCode === "string" &&
    order.runtime_profile_code === rec.runtimeProfileCode
  );
}

function hasLinkedDispatchTriplet(
  orderId: string,
  jobs: {
    dispatch_job_id: string;
    order_id: string;
    status: string;
    record: Record<string, unknown>;
  }[],
  assignments: {
    assignment_id: string;
    dispatch_job_id: string;
    order_id: string;
    task_id: string;
    status: string;
    record: Record<string, unknown>;
  }[],
  tasks: {
    task_id: string;
    order_id: string;
    assignment_id: string;
    dispatch_job_id: string;
    status: string;
    record: Record<string, unknown>;
  }[],
  expectedActors: { driverId?: string | null; vehicleId?: string | null } = {},
): boolean {
  if (jobs.length !== 1 || assignments.length !== 1 || tasks.length !== 1)
    return false;
  const [job] = jobs;
  const [assignment] = assignments;
  const [task] = tasks;
  if (!job || !assignment || !task) return false;
  const jobRec = asRecord(job.record);
  const asgRec = asRecord(assignment.record);
  const taskRec = asRecord(task.record);
  const driverId =
    typeof asgRec.driverId === "string" && asgRec.driverId.length > 0
      ? asgRec.driverId
      : null;
  const vehicleId =
    typeof asgRec.vehicleId === "string" && asgRec.vehicleId.length > 0
      ? asgRec.vehicleId
      : null;
  if (!driverId || !vehicleId) return false;
  if (taskRec.driverId !== driverId || taskRec.vehicleId !== vehicleId)
    return false;
  if (
    typeof expectedActors.driverId === "string" &&
    expectedActors.driverId.length > 0 &&
    driverId !== expectedActors.driverId
  )
    return false;
  if (
    typeof expectedActors.vehicleId === "string" &&
    expectedActors.vehicleId.length > 0 &&
    vehicleId !== expectedActors.vehicleId
  )
    return false;
  return (
    job.order_id === orderId &&
    assignment.order_id === orderId &&
    assignment.dispatch_job_id === job.dispatch_job_id &&
    assignment.task_id === task.task_id &&
    task.order_id === orderId &&
    task.dispatch_job_id === job.dispatch_job_id &&
    task.assignment_id === assignment.assignment_id &&
    jobRec.dispatchJobId === job.dispatch_job_id &&
    jobRec.orderId === orderId &&
    typeof jobRec.status === "string" &&
    jobRec.status === job.status &&
    asgRec.assignmentId === assignment.assignment_id &&
    asgRec.dispatchJobId === job.dispatch_job_id &&
    asgRec.orderId === orderId &&
    asgRec.taskId === task.task_id &&
    typeof asgRec.status === "string" &&
    asgRec.status === assignment.status &&
    taskRec.taskId === task.task_id &&
    taskRec.dispatchJobId === job.dispatch_job_id &&
    taskRec.orderId === orderId &&
    taskRec.assignmentId === assignment.assignment_id &&
    typeof taskRec.status === "string" &&
    taskRec.status === task.status
  );
}

function hasPairedResourceReservations(
  reservations: ResourceReservationRow[],
  expected: {
    orderId: string;
    assignmentId: string;
    driverId: string;
    vehicleId: string;
    expectedStatus: "held" | "occupied" | "released";
  },
): boolean {
  if (reservations.length !== 2) return false;
  const driverRow = reservations.find((r) => r.resource_type === "driver");
  const vehicleRow = reservations.find((r) => r.resource_type === "vehicle");
  if (!driverRow || !vehicleRow) return false;
  return (
    typeof driverRow.reservation_group_id === "string" &&
    driverRow.reservation_group_id.length > 0 &&
    driverRow.reservation_group_id === vehicleRow.reservation_group_id &&
    driverRow.order_id === expected.orderId &&
    vehicleRow.order_id === expected.orderId &&
    driverRow.assignment_id === expected.assignmentId &&
    vehicleRow.assignment_id === expected.assignmentId &&
    driverRow.resource_id === expected.driverId &&
    vehicleRow.resource_id === expected.vehicleId &&
    driverRow.status === expected.expectedStatus &&
    vehicleRow.status === expected.expectedStatus
  );
}

export async function readOrderBaseline(
  run: VoiceAudioDatabaseRun,
  orderId: string,
) {
  return withRepeatableReadOnly(run, async (tx) => {
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [orderId],
    );
    const [order] = orders;
    if (!order || orders.length !== 1) throw Error("missing_order");
    const rec = asRecord(order.record);
    const orderRecordStatus =
      typeof rec.status === "string" ? rec.status : null;
    const orderStatusConsistent = isOrderDualConsistent(order, orderId);
    const { jobs, assignments, tasks, reservations } = await readDispatchSummary(
      tx,
      orderId,
    );
    const activeAssignment =
      assignments.find(
        (a) =>
          (a.status === "accepted" || a.status === "assigned") &&
          asRecord(a.record).status === a.status,
      ) ?? null;
    const activeTask =
      tasks.find(
        (t) =>
          (t.status === "accepted" || t.status === "pending_acceptance") &&
          asRecord(t.record).status === t.status,
      ) ?? null;
    const activeAsgRec = activeAssignment ? asRecord(activeAssignment.record) : null;
    const driverId =
      typeof activeAsgRec?.driverId === "string" && activeAsgRec.driverId.length > 0
        ? activeAsgRec.driverId
        : null;
    const vehicleId =
      typeof activeAsgRec?.vehicleId === "string" && activeAsgRec.vehicleId.length > 0
        ? activeAsgRec.vehicleId
        : null;
    const expectedResStatus =
      activeAssignment?.status === "accepted"
        ? "occupied"
        : activeAssignment?.status === "assigned"
          ? "held"
          : null;
    const reservationsValid =
      activeAssignment && driverId && vehicleId && expectedResStatus
        ? hasPairedResourceReservations(reservations, {
            orderId,
            assignmentId: activeAssignment.assignment_id,
            driverId,
            vehicleId,
            expectedStatus: expectedResStatus,
          })
        : false;
    const reservationStatus =
      reservations.length === 2 &&
      reservations[0]?.status === reservations[1]?.status
        ? reservations[0]?.status ?? null
        : null;
    const jobStatus =
      jobs[0] && asRecord(jobs[0].record).status === jobs[0].status
        ? jobs[0].status
        : null;
    const reservationWindowStart =
      typeof rec.reservationWindowStart === "string" &&
      rec.reservationWindowStart.length > 0
        ? rec.reservationWindowStart
        : null;
    const reservationWindowEnd =
      typeof rec.reservationWindowEnd === "string" &&
      rec.reservationWindowEnd.length > 0
        ? rec.reservationWindowEnd
        : null;
    const qualificationRequestedAt =
      typeof asRecord(rec.bookingQualification).requestedAt === "string" &&
      String(asRecord(rec.bookingQualification).requestedAt).length > 0
        ? String(asRecord(rec.bookingQualification).requestedAt)
        : null;
    const pickupAt =
      reservationWindowStart &&
      qualificationRequestedAt &&
      matchesTaipeiSlot(reservationWindowStart, qualificationRequestedAt)
        ? reservationWindowStart
        : null;
    const orderSnapshot = extractOrderImmutableSnapshot(rec);
    return {
      orderId: order.order_id,
      orderStatus: order.status,
      orderRecordStatus,
      orderStatusConsistent,
      orderVersion: Number(rec.aggregateVersion ?? 0),
      pickupAt,
      reservationWindowStart,
      reservationWindowEnd,
      qualificationRequestedAt,
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
      orderImmutableHash: hash(JSON.stringify(orderSnapshot)),
      holdStatus: String(rec.reservationHoldStatus ?? ""),
      holdId:
        typeof rec.reservationHoldId === "string"
          ? rec.reservationHoldId
          : null,
      holdExpiresAt:
        typeof rec.reservationHoldExpiresAt === "string"
          ? rec.reservationHoldExpiresAt
          : null,
      orderCancelledAt:
        rec.cancelledAt === undefined ? null : (rec.cancelledAt as string | null),
      orderCancelReason:
        rec.cancelReason === undefined
          ? null
          : (rec.cancelReason as string | null),
      orderCancelableUntil:
        rec.cancelableUntil === undefined
          ? null
          : (rec.cancelableUntil as string | null),
      orderModifiableUntil:
        rec.modifiableUntil === undefined
          ? null
          : (rec.modifiableUntil as string | null),
      orderSnapshot,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      jobId: jobs[0]?.dispatch_job_id ?? null,
      jobStatus,
      assignmentId: activeAssignment?.assignment_id ?? null,
      taskId: activeTask?.task_id ?? null,
      driverId,
      vehicleId,
      reservationsValid,
      reservationStatus,
      dispatchLinked: hasLinkedDispatchTriplet(orderId, jobs, assignments, tasks, {
        driverId,
        vehicleId,
      }),
      activeAssignmentStatus: activeAssignment?.status ?? null,
      activeTaskStatus: activeTask?.status ?? null,
    };
  });
}

export async function readScheduledBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    channel?: string;
    presented?: string;
    slot?: Slot;
    presentation: Presentation;
    hangup: {
      voiceSessionId: string;
      pbxCarrierLegId: string;
      endedAt: string;
      endMs: number;
    };
    expectedPickupAt: string;
    dispatchExpectation: "immediate_offer" | "deferred_hold";
  },
) {
  const { presentation, expectedPickupAt, dispatchExpectation, hangup } = input;
  if (!presentation?.proposal) throw Error("missing_presentation");
  return withRepeatableReadOnly(run, async (tx) => {
    const slot = input.channel
      ? await readSlotInExecutor(tx, fixture, input.channel, input.presented, {
          purpose: "create_booking",
        })
      : input.slot;
    if (
      !slot ||
      !slot.confirmation_id ||
      !slot.intent_id ||
      !slot.proposal_ref ||
      !slot.operation_ref ||
      !slot.order_id ||
      slot.effect !== "create_booking" ||
      slot.timing !== "scheduled" ||
      slot.route_matches !== true ||
      slot.state !== "consumed" ||
      slot.decision !== "confirm" ||
      slot.proposal_status !== "consumed" ||
      slot.receipt_status !== "succeeded"
    )
      throw Error("missing_booking");
    const { rows: proposals } = await tx.query<PersistedProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM voice.proposal WHERE proposal_ref = $1`,
      [slot.proposal_ref],
    );
    const [proposal] = proposals;
    if (
      !proposal ||
      proposals.length !== 1 ||
      proposal.status !== "consumed" ||
      proposal.effect !== "create_booking" ||
      proposal.confirmation_purpose !== "create_booking" ||
      proposal.voice_session_id !== slot.voice_session_id ||
      proposal.intent_id !== slot.intent_id ||
      proposal.operation_ref !== slot.operation_ref
    )
      throw Error("proposal_state_mismatch");
    const { rows: confirmations } = await tx.query<PersistedConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM voice.confirmation WHERE confirmation_id = $1`,
      [slot.confirmation_id],
    );
    const [confirmation] = confirmations;
    if (
      !confirmation ||
      confirmations.length !== 1 ||
      confirmation.confirmation_id !== slot.confirmation_id ||
      confirmation.voice_session_id !== slot.voice_session_id ||
      confirmation.intent_id !== slot.intent_id ||
      confirmation.proposal_id !== proposal.proposal_id ||
      confirmation.action !== "create_booking" ||
      confirmation.confirmation_purpose !== "create_booking" ||
      confirmation.confirmation_method !== "speech_llm" ||
      confirmation.snapshot_hash !== proposal.payload_hash ||
      confirmation.state !== "consumed" ||
      confirmation.decision !== "confirm"
    )
      throw Error("confirmation_state_mismatch");
    assertConfirmationValidityAndEvidence(
      proposal,
      confirmation,
      presentation,
      slot.input_epoch,
    );
    assertMatchesPresentation(proposal, confirmation, presentation);
    const { rows: intents } = await tx.query<{
      intent_id: string;
      status: string;
      action: string;
      effect: string;
      operation_ref: string;
      task_ref: string;
      bound_order_id: string | null;
      target_resource_ref: string | null;
    }>(
      `SELECT intent_id, status, action, effect, operation_ref, task_ref, bound_order_id, target_resource_ref
         FROM voice.intent WHERE intent_id = $1`,
      [slot.intent_id],
    );
    const [intent] = intents;
    if (
      !intent ||
      intents.length !== 1 ||
      intent.status !== "committed" ||
      intent.action !== "create_owned_order" ||
      intent.effect !== "create_booking" ||
      intent.operation_ref !== slot.operation_ref ||
      intent.task_ref !== proposal.task_ref ||
      intent.bound_order_id !== slot.order_id ||
      intent.target_resource_ref !== slot.order_id
    )
      throw Error("intent_state_mismatch");
    const { rows: receipts } = await tx.query<{
      status: string;
      order_id: string | null;
      call_id: string;
    }>(
      `SELECT status, order_id, call_id FROM voice.command_receipt
        WHERE intent_id = $1 AND action = 'create_owned_order'`,
      [slot.intent_id],
    );
    const [receipt] = receipts;
    if (
      !receipt ||
      receipts.length !== 1 ||
      receipt.status !== "succeeded" ||
      receipt.order_id !== slot.order_id ||
      receipt.call_id !== presentation.callId
    )
      throw Error("booking_receipt_mismatch");
    const { rows: crmRows } = await tx.query<{ caller_phone: unknown }>(
      `SELECT record->'callerPhone' AS caller_phone
         FROM crm.phase1_call_sessions WHERE call_id = $1`,
      [slot.call_id],
    );
    const rawCallerPhone = crmRows.length === 1 ? crmRows[0]?.caller_phone : null;
    const callerPhone =
      typeof rawCallerPhone === "string" &&
      rawCallerPhone.trim().length > 0 &&
      rawCallerPhone.trim() !== "unknown"
        ? rawCallerPhone.trim()
        : null;
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [slot.order_id],
    );
    const [order] = orders;
    if (!order || orders.length !== 1) throw Error("missing_order");
    const rec = order.record;
    assertConfirmedBeforeExecution(confirmation, [
      rec.createdAt,
      order.created_at,
    ]);
    const bookingActor = asRecord(rec.bookingActor);
    if (
      !isOrderDualConsistent(order, slot.order_id) ||
      order.order_source !== "phone" ||
      rec.orderSource !== "phone" ||
      order.service_bucket !== "standard_taxi" ||
      rec.serviceBucket !== "standard_taxi" ||
      order.timing_mode !== "scheduled" ||
      order.dispatch_semantics !== "reservation" ||
      order.service_product_code !== "taxi_reservation" ||
      order.runtime_profile_code !== "ordinary_taxi" ||
      rec.callId !== presentation.callId ||
      rec.voiceIntentId !== slot.intent_id ||
      rec.customerConfirmationId !== slot.confirmation_id ||
      rec.brandId !== fixture.brandId ||
      rec.resourceScopeId !== fixture.scopeId ||
      (rec.cancelledAt ?? null) !== null ||
      (rec.cancelReason ?? null) !== null ||
      bookingActor.type !== "voice_agent" ||
      bookingActor.voiceSessionId !== slot.voice_session_id ||
      bookingActor.principalId !== presentation.principalId
    )
      throw Error("scheduled_booking_mismatch");
    await assertOrderWithinSessionScope(tx, slot.voice_session_id, slot.order_id, {
      fixture,
      errorCode: "scheduled_booking_mismatch",
    });
    const payload = asRecord(proposal.payload);
    const req = asRecord(rec.bookingRequirements);
    const qualification = asRecord(rec.bookingQualification);
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    const expectedWindowEnd = new Date(
      Date.parse(expectedPickupAt) + 30 * 60_000,
    ).toISOString();
    const payloadTiming = asRecord(payload.timing);
    const payloadPickupAt = String(
      payloadTiming.pickup_at ?? payloadTiming.pickupAt ?? "",
    );
    if (
      rec.timingMode !== "scheduled" ||
      rec.dispatchSemantics !== "reservation" ||
      rec.serviceProductCode !== "taxi_reservation" ||
      rec.runtimeProfileCode !== "ordinary_taxi" ||
      qualification.runtimeProfileCode !== "ordinary_taxi" ||
      qualification.serviceProductCode !== "taxi_reservation" ||
      qualification.timingMode !== "scheduled" ||
      qualification.timeZone !== EXPECTED_TAIPEI_TIME_ZONE ||
      qualification.resourceScopeId !== fixture.scopeId ||
      !isScheduledTaipeiTiming(payload.timing, expectedPickupAt) ||
      (payloadTiming.time_zone ?? payloadTiming.timeZone) !==
        qualification.timeZone ||
      !matchesTaipeiSlot(payloadPickupAt, expectedPickupAt) ||
      !matchesTaipeiSlot(String(rec.reservationWindowStart ?? ""), expectedPickupAt) ||
      !matchesTaipeiSlot(String(qualification.requestedAt ?? ""), expectedPickupAt) ||
      !matchesTaipeiSlot(String(rec.reservationWindowEnd ?? ""), expectedWindowEnd) ||
      orderVersion < 1
    )
      throw Error("scheduled_booking_mismatch");
    // Proposal <-> Requirements <-> Order consistency
    const expectedPassengerCount = payload.passengerCount ?? 1;
    const expectedLuggageCount = payload.luggageCount ?? 0;
    const expectedLuggageSize = payload.luggageSize ?? "standard";
    const expectedCapabilities = payload.requiredCapabilities ?? [];
    const expectedNotes =
      typeof payload.passengerInstructions === "string"
        ? payload.passengerInstructions
        : typeof payload.pickupNotes === "string"
          ? payload.pickupNotes
          : null;
    const scopeVersion = Number(qualification.scopeVersion ?? 0);
    const validationReference = String(req.validationReference ?? "");
    const bookerContact = asRecord(req.bookerContact);
    const passengerContact = asRecord(req.passengerContact);
    const catalog = await resolveCatalogContext(
      tx,
      presentation,
      "booking_requirements_mismatch",
    );
    if (
      req.passengerCount !== expectedPassengerCount ||
      req.luggageCount !== expectedLuggageCount ||
      rec.luggageCount !== expectedLuggageCount ||
      req.luggageSize !== expectedLuggageSize ||
      !isDeepStrictEqual(req.requiredCapabilities, expectedCapabilities) ||
      req.driverContactRole !== "passenger" ||
      (rec.notes ?? null) !== expectedNotes ||
      !Number.isSafeInteger(scopeVersion) ||
      scopeVersion <= 0 ||
      proposal.policy_version !== `scope-v${scopeVersion}` ||
      !isDeepStrictEqual(payload.qualificationScope, {
        resourceScopeId: qualification.resourceScopeId,
        scopeVersion,
      }) ||
      validationReference === proposal.proposal_ref ||
      !UUID_V4_RE.test(validationReference) ||
      req.policyVersion !==
        `voice-v1:${scopeVersion}:${catalog.runtimePolicyUpdatedAt}:${catalog.serviceProductUpdatedAt}` ||
      !callerPhone ||
      passengerContact.phone !== callerPhone ||
      bookerContact.phone !== callerPhone ||
      !nonEmptyString(asRecord(rec.passenger).phone) ||
      !isDeepStrictEqual(rec.passenger, req.passengerContact)
    )
      throw Error("booking_requirements_mismatch");
    // Proposal <-> Qualification <-> Order location & service area consistency
    const locRefs = proposal.location_evidence_refs;
    const qualPickup = asRecord(qualification.pickup);
    const qualDropoff = asRecord(qualification.dropoff);
    const qualPickupAddr = asRecord(qualPickup.address);
    const qualDropoffAddr = asRecord(qualDropoff.address);
    const serviceArea = asRecord(qualification.serviceArea);
    if (
      !Array.isArray(locRefs) ||
      locRefs.length !== 2 ||
      !locRefs.every((r) => typeof r === "string" && r.trim().length > 0) ||
      locRefs[0] === locRefs[1] ||
      qualPickup.locationRef !== locRefs[0] ||
      qualDropoff.locationRef !== locRefs[1] ||
      qualPickup.operationalStatus !== "eligible" ||
      qualDropoff.operationalStatus !== "eligible" ||
      !isDeepStrictEqual(qualPickup, payload.pickupLocation) ||
      !isDeepStrictEqual(qualDropoff, payload.dropoffLocation) ||
      !isDeepStrictEqual(rec.pickup, qualPickup.address) ||
      !isDeepStrictEqual(rec.dropoff, qualDropoff.address) ||
      !b02ValidateLocationStop(payload.pickupLocation, "pickup") ||
      !b02ValidateLocationStop(payload.dropoffLocation, "dropoff") ||
      !b02ValidateLocationStop(qualPickup, "pickup") ||
      !b02ValidateLocationStop(qualDropoff, "dropoff")
    )
      throw Error("booking_qualification_mismatch");
    if (
      !isB02AuthoritativeReadback(proposal.authoritative_readback, {
        expectedPickupAt,
        expectedPassengerCount: Number(expectedPassengerCount),
        payload,
      })
    )
      throw Error("readback_content_mismatch");
    assertConfirmedBeforeExecution(confirmation, [
      rec.createdAt,
      order.created_at,
      qualification.validatedAt,
      serviceArea.evaluatedAt,
    ]);
    assertBookingQualificationValidity(qualification, {
      confirmedAtMs: parseTimestampMs(confirmation.confirmed_at),
      errorCode: "booking_qualification_mismatch",
    });
    if (Date.parse(String(rec.createdAt)) > Date.parse(String(serviceArea.evaluatedAt))) {
      throw Error("booking_qualification_mismatch");
    }
    assertAutonomousServiceAreaQualification(
      serviceArea,
      qualPickupAddr,
      qualDropoffAddr,
      fixture.areaCode,
      "booking_qualification_mismatch",
    );
    const { jobs, assignments, tasks, reservations } = await readDispatchSummary(
      tx,
      order.order_id,
    );
    const hold = assertHoldForDispatchExpectation(
      rec,
      expectedPickupAt,
      dispatchExpectation,
      dispatchExpectation === "immediate_offer"
        ? { releasedAt: String(assignments[0]?.record?.createdAt ?? "") }
        : {},
    );
    const expectedRecordingId = hash(
      JSON.stringify([hangup.voiceSessionId, hangup.pbxCarrierLegId]),
    );
    const recordingBound =
      rec.recordingId === expectedRecordingId &&
      typeof rec.recordingEvidenceRef === "string" &&
      rec.recordingEvidenceRef.trim().length > 0;
    if (!recordingBound) throw Error("recording_unbound");
    let matchedDriverId: string | undefined;
    let matchedVehicleId: string | undefined;
    let resourceReservationsStatus: string | null = null;
    if (dispatchExpectation === "immediate_offer") {
      if (
        !hasLinkedDispatchTriplet(order.order_id, jobs, assignments, tasks, {
          driverId: fixture.driverId,
          vehicleId: fixture.vehicleId,
        })
      )
        throw Error("dispatch_link");
      const [job] = jobs;
      const [assignment] = assignments;
      const [task] = tasks;
      if (
        order.status !== "assigned" ||
        rec.status !== "assigned" ||
        !job ||
        !assignment ||
        !task ||
        job.status !== "assigned" ||
        assignment.status !== "assigned" ||
        task.status !== "pending_acceptance"
      )
        throw Error("dispatch_link");
      matchedDriverId = String(assignment.record.driverId);
      matchedVehicleId = String(assignment.record.vehicleId);
      if (
        !hasPairedResourceReservations(reservations, {
          orderId: order.order_id,
          assignmentId: assignment.assignment_id,
          driverId: matchedDriverId,
          vehicleId: matchedVehicleId,
          expectedStatus: "held",
        })
      )
        throw Error("dispatch_link");
      resourceReservationsStatus = "held";
      const orderQualNorm = normalizeQualificationForCompare(qualification);
      const assignmentQualNorm = normalizeQualificationForCompare(
        assignment.record.bookingQualification,
      );
      const taskQualNorm = normalizeQualificationForCompare(
        task.record.bookingQualification,
      );
      if (
        !orderQualNorm ||
        !isExplicitIsoInstant(assignment.record.createdAt) ||
        Date.parse(String(qualification.validatedAt)) >
          Date.parse(String(assignment.record.createdAt)) ||
        Date.parse(String(rec.createdAt)) >
          Date.parse(String(assignment.record.createdAt))
      )
        throw Error("booking_qualification_mismatch");
      if (
        assignment.record.serviceProductCode !== rec.serviceProductCode ||
        task.record.serviceProductCode !== rec.serviceProductCode ||
        !isDeepStrictEqual(assignmentQualNorm, orderQualNorm) ||
        !isDeepStrictEqual(taskQualNorm, orderQualNorm) ||
        !isDeepStrictEqual(assignment.record.bookingRequirements, req) ||
        !isDeepStrictEqual(task.record.bookingRequirements, req)
      )
        throw Error("dispatch_qualification_mismatch");
    } else if (
      assignments.some(
        (a) => a.status === "assigned" || asRecord(a.record).status === "assigned",
      ) ||
      reservations.length > 0
    ) {
      throw Error("unexpected_immediate_offer");
    }
    const deadlinesNull =
      rec.modifiableUntil === null && rec.cancelableUntil === null;
    if (!deadlinesNull) throw Error("unexpected_reservation_deadlines");
    const orderSnapshot = extractOrderImmutableSnapshot(rec);
    const orderImmutableHash = hash(JSON.stringify(orderSnapshot));
    const summary = {
      order_sha256: hash(order.order_id),
      proposal_sha256: hash(slot.proposal_ref!),
      confirmation_sha256: hash(slot.confirmation_id!),
      order_status: order.status,
      order_version: orderVersion,
      timing_mode: rec.timingMode,
      dispatch_semantics: rec.dispatchSemantics,
      service_product_code: rec.serviceProductCode,
      runtime_profile_code: String(rec.runtimeProfileCode),
      pickup_matches_taipei: true,
      deadlines_null: deadlinesNull,
      dispatch_expectation: dispatchExpectation,
      presentation_matches_db: true,
      requirements_match_proposal: true,
      qualification_matches_proposal: true,
      dispatch_qualification_matches_order:
        dispatchExpectation === "immediate_offer" ? true : null,
      driver_vehicle_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      resource_reservations_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      resource_reservations_status: resourceReservationsStatus,
      passenger_count: Number(req.passengerCount),
      luggage_count: Number(req.luggageCount),
      luggage_size: String(req.luggageSize),
      required_capabilities_count: Array.isArray(req.requiredCapabilities)
        ? req.requiredCapabilities.length
        : 0,
      scope_version: scopeVersion,
      location_evidence_count: locRefs.length,
      hold_id_sha256: hash(String(rec.reservationHoldId)),
      hold_expires_at_sha256: hash(String(rec.reservationHoldExpiresAt)),
      assignment_created_at_sha256:
        dispatchExpectation === "immediate_offer"
          ? hash(String(assignments[0]?.record?.createdAt ?? ""))
          : null,
      order_immutable_sha256: orderImmutableHash,
      ...hold,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      job_status: jobs[0]?.status ?? null,
      assignment_status: assignments[0]?.status ?? null,
      task_status: tasks[0]?.status ?? null,
      job_sha256: jobs[0] ? hash(jobs[0].dispatch_job_id) : null,
      assignment_sha256: assignments[0]
        ? hash(assignments[0].assignment_id)
        : null,
      task_sha256: tasks[0] ? hash(tasks[0].task_id) : null,
      recording_bound: recordingBound,
      snapshot_sha256: hash(
        JSON.stringify({ order_id: order.order_id, orderVersion, hold }),
      ),
    };
    return {
      summary,
      orderId: order.order_id,
      orderVersion,
      orderStatus: order.status,
      proposalRef: slot.proposal_ref!,
      jobId: jobs[0]?.dispatch_job_id ?? null,
      assignmentId: assignments[0]?.assignment_id ?? null,
      taskId: tasks[0]?.task_id ?? null,
      dispatchResources:
        jobs[0] && assignments[0] && tasks[0]
          ? {
              jobId: jobs[0].dispatch_job_id,
              assignmentId: assignments[0].assignment_id,
              taskId: tasks[0].task_id,
              ...(matchedDriverId ? { driverId: matchedDriverId } : {}),
              ...(matchedVehicleId ? { vehicleId: matchedVehicleId } : {}),
            }
          : null,
      pickupAt: String(rec.reservationWindowStart),
      reservationWindowEnd: String(rec.reservationWindowEnd),
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
      orderImmutableHash,
      holdStatus: String(rec.reservationHoldStatus ?? ""),
      holdId: String(rec.reservationHoldId),
      holdExpiresAt: String(rec.reservationHoldExpiresAt),
      orderSnapshot,
    };
  });
}

export async function readChangedBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    channel?: string;
    presented?: string;
    slot?: Slot;
    presentation?: Presentation;
    previousOrderId: string;
    previousOrderVersion: number;
    previousProposalRef: string;
    previousHold?: { holdId: string; holdExpiresAt: string };
    previousOrder?: OrderImmutableSnapshot;
    previousDispatch?: DispatchResourceIds | null;
    expectedPickupAt: string;
    dispatchExpectation: "immediate_offer" | "deferred_hold";
    requireCrossCallGrant: boolean;
  },
) {
  const {
    presentation,
    previousOrderId,
    previousOrderVersion,
    previousProposalRef,
    previousHold,
    previousOrder,
    previousDispatch,
    expectedPickupAt,
    dispatchExpectation,
    requireCrossCallGrant,
  } = input;
  return withRepeatableReadOnly(run, async (tx) => {
    const slot = input.channel
      ? await readSlotInExecutor(tx, fixture, input.channel, input.presented, {
          purpose: "change_booking",
          orderId: previousOrderId,
        })
      : input.slot;
    if (!slot || !slot.confirmation_id || !slot.proposal_ref || !slot.intent_id)
      throw Error("missing_change");
    const { rows: oldProposals } = await tx.query<{
      status: string;
      payload: Record<string, unknown>;
    }>(`SELECT status, payload FROM voice.proposal WHERE proposal_ref = $1`, [
      previousProposalRef,
    ]);
    const { rows: newProposals } = await tx.query<PersistedProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM voice.proposal WHERE proposal_ref = $1`,
      [slot.proposal_ref],
    );
    const [oldProposal] = oldProposals;
    const [newProposal] = newProposals;
    if (
      !oldProposal ||
      oldProposal.status !== "consumed" ||
      !newProposal ||
      newProposal.status !== "consumed" ||
      newProposal.effect !== "change_booking" ||
      newProposal.confirmation_purpose !== "change_booking" ||
      newProposal.policy_version !== `order-v${previousOrderVersion}` ||
      Number(newProposal.payload?.expectedAggregateVersion ?? -1) !==
        previousOrderVersion
    )
      throw Error("proposal_state_mismatch");
    if (
      !isB03TimingOnlyChangeProposal(newProposal.payload, {
        orderId: previousOrderId,
        expectedOrderVersion: previousOrderVersion,
        expectedPickupAt,
      }) ||
      (Array.isArray(newProposal.location_evidence_refs) &&
        newProposal.location_evidence_refs.length > 0)
    )
      throw Error("change_not_timing_only");
    const { rows: confirmations } = await tx.query<PersistedConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM voice.confirmation WHERE confirmation_id = $1`,
      [slot.confirmation_id],
    );
    const confirmedAtMs = parseTimestampMs(confirmations[0]?.confirmed_at);
    const proposalCreatedAtMs = parseTimestampMs(newProposal.created_at);
    const grant = requireCrossCallGrant
      ? await requireCrossCallIdentityGrant(
          tx,
          slot.voice_session_id,
          previousOrderId,
          newProposal.identity_grant_ref,
          fixture,
          Number.isFinite(confirmedAtMs)
            ? { asOfMs: confirmedAtMs, proposalCreatedAtMs }
            : {},
        )
      : null;
    await assertOrderWithinSessionScope(tx, slot.voice_session_id, previousOrderId, {
      fixture,
      errorCode: "missing_identity_grant",
    });
    await assertCommittedOperationReceipt(tx, {
      voiceSessionId: slot.voice_session_id,
      intentId: slot.intent_id,
      proposal: newProposal,
      confirmations,
      slotConfirmationId: slot.confirmation_id,
      slotOperationRef: slot.operation_ref,
      slotInputEpoch: slot.input_epoch,
      expectedEffect: "change_booking",
      expectedOrderId: previousOrderId,
      presentation,
      proposalErrorCode: "proposal_state_mismatch",
      receiptErrorCode: "change_receipt_mismatch",
    });
    if (
      !isB03AuthoritativeReadback(newProposal.authoritative_readback, {
        orderId: previousOrderId,
        expectedPickupAt,
      })
    )
      throw Error("readback_content_mismatch");
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [previousOrderId],
    );
    const [order] = orders;
    if (!order || orders.length !== 1) throw Error("missing_order");
    const rec = order.record;
    const qualification = asRecord(rec.bookingQualification);
    const qualPickup = asRecord(qualification.pickup);
    const qualDropoff = asRecord(qualification.dropoff);
    const qualPickupAddr = asRecord(qualPickup.address);
    const qualDropoffAddr = asRecord(qualDropoff.address);
    const qualServiceArea = asRecord(qualification.serviceArea);
    const req = asRecord(rec.bookingRequirements);
    const scopeVersion = Number(qualification.scopeVersion ?? 0);
    const validationReference = String(req.validationReference ?? "");
    const catalog = await resolveCatalogContext(
      tx,
      presentation,
      "change_booking_mismatch",
    );
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    const expectedWindowEnd = new Date(
      Date.parse(expectedPickupAt) + 30 * 60_000,
    ).toISOString();
    const changeTimingRec = asRecord(asRecord(newProposal.payload?.changes).timing);
    if (
      !isOrderDualConsistent(order, previousOrderId) ||
      order.order_source !== "phone" ||
      rec.orderSource !== "phone" ||
      order.service_bucket !== "standard_taxi" ||
      rec.serviceBucket !== "standard_taxi" ||
      order.timing_mode !== "scheduled" ||
      order.dispatch_semantics !== "reservation" ||
      order.service_product_code !== "taxi_reservation" ||
      order.runtime_profile_code !== "ordinary_taxi" ||
      rec.brandId !== fixture.brandId ||
      rec.resourceScopeId !== fixture.scopeId ||
      rec.timingMode !== "scheduled" ||
      rec.dispatchSemantics !== "reservation" ||
      rec.serviceProductCode !== "taxi_reservation" ||
      rec.runtimeProfileCode !== "ordinary_taxi" ||
      qualification.runtimeProfileCode !== "ordinary_taxi" ||
      qualification.serviceProductCode !== "taxi_reservation" ||
      qualification.timingMode !== "scheduled" ||
      qualification.timeZone !== EXPECTED_TAIPEI_TIME_ZONE ||
      (changeTimingRec.time_zone ?? changeTimingRec.timeZone) !==
        qualification.timeZone ||
      qualification.resourceScopeId !== fixture.scopeId ||
      (asRecord(rec.pickup).resolvedAt !== undefined &&
        !isExplicitIsoInstant(asRecord(rec.pickup).resolvedAt)) ||
      (asRecord(rec.dropoff).resolvedAt !== undefined &&
        !isExplicitIsoInstant(asRecord(rec.dropoff).resolvedAt)) ||
      !isExplicitIsoInstant(qualification.validatedAt) ||
      !isExplicitIsoInstant(qualification.validUntil) ||
      Date.parse(qualification.validUntil) <
        Date.parse(qualification.validatedAt) ||
      !isExplicitIsoInstant(qualServiceArea.evaluatedAt) ||
      !nonEmptyString(qualPickup.resolutionVersion) ||
      !isExplicitIsoInstant(qualPickup.validUntil) ||
      !nonEmptyString(qualDropoff.resolutionVersion) ||
      !isExplicitIsoInstant(qualDropoff.validUntil) ||
      (qualPickupAddr.resolvedAt !== undefined &&
        !isExplicitIsoInstant(qualPickupAddr.resolvedAt)) ||
      (qualDropoffAddr.resolvedAt !== undefined &&
        !isExplicitIsoInstant(qualDropoffAddr.resolvedAt)) ||
      !Number.isSafeInteger(scopeVersion) ||
      scopeVersion <= 0 ||
      !isDeepStrictEqual(newProposal.payload?.qualificationScope, {
        resourceScopeId: fixture.scopeId,
        scopeVersion,
      }) ||
      req.policyVersion !==
        `voice-v1:${scopeVersion}:${catalog.runtimePolicyUpdatedAt}:${catalog.serviceProductUpdatedAt}` ||
      !UUID_V4_RE.test(validationReference) ||
      validationReference === newProposal.proposal_ref ||
      validationReference === previousProposalRef ||
      (previousOrder &&
        (!nonEmptyString(
          asRecord(previousOrder.bookingRequirements).validationReference,
        ) ||
          validationReference ===
            nonEmptyString(
              asRecord(previousOrder.bookingRequirements).validationReference,
            ))) ||
      !isDeepStrictEqual(rec.passenger, req.passengerContact) ||
      qualPickup.operationalStatus !== "eligible" ||
      qualDropoff.operationalStatus !== "eligible" ||
      !isDeepStrictEqual(rec.pickup, qualPickupAddr) ||
      !isDeepStrictEqual(rec.dropoff, qualDropoffAddr) ||
      orderVersion !== previousOrderVersion + 1 ||
      !matchesTaipeiSlot(
        String(rec.reservationWindowStart ?? ""),
        expectedPickupAt,
      ) ||
      !matchesTaipeiSlot(
        String(rec.reservationWindowEnd ?? ""),
        expectedWindowEnd,
      ) ||
      !matchesTaipeiSlot(
        String(qualification.requestedAt ?? ""),
        expectedPickupAt,
      )
    )
      throw Error("change_booking_mismatch");
    assertConfirmedBeforeExecution(confirmations[0]!, [
      qualification.validatedAt,
      qualServiceArea.evaluatedAt,
    ]);
    assertBookingQualificationValidity(qualification, {
      confirmedAtMs,
      previousQualification: previousOrder
        ? asRecord(previousOrder.bookingQualification)
        : undefined,
      errorCode: "change_booking_mismatch",
    });
    assertAutonomousServiceAreaQualification(
      qualServiceArea,
      qualPickupAddr,
      qualDropoffAddr,
      fixture.areaCode,
      "change_booking_mismatch",
    );
    // Enforce that non-timing order fields remain unchanged.
    if ((rec.cancelledAt ?? null) !== null || (rec.cancelReason ?? null) !== null)
      throw Error("change_mutated_non_timing_field");
    const currentSnap = extractOrderImmutableSnapshot(rec);
    if (previousOrder) {
      const prevQual = asRecord(previousOrder.bookingQualification);
      const prevServiceArea = asRecord(prevQual.serviceArea);
      const prevQualPickup = asRecord(prevQual.pickup);
      const prevQualDropoff = asRecord(prevQual.dropoff);
      const tsChecks: [unknown, unknown][] = [
        [prevQual.validatedAt, qualification.validatedAt],
        [prevQual.validUntil, qualification.validUntil],
        [prevServiceArea.evaluatedAt, qualServiceArea.evaluatedAt],
        [prevQualPickup.validUntil, qualPickup.validUntil],
        [prevQualDropoff.validUntil, qualDropoff.validUntil],
        [asRecord(previousOrder.pickup).resolvedAt, asRecord(rec.pickup).resolvedAt],
        [asRecord(previousOrder.dropoff).resolvedAt, asRecord(rec.dropoff).resolvedAt],
      ];
      for (const [prevTs, nextTs] of tsChecks) {
        if (prevTs !== undefined && isExplicitIsoInstant(prevTs)) {
          if (
            !isExplicitIsoInstant(nextTs) ||
            Date.parse(nextTs) < Date.parse(prevTs)
          ) {
            throw Error("change_booking_mismatch");
          }
        }
      }
      if (
        !isDeepStrictEqual(
          extractOrderImmutableSnapshot(currentSnap, {
            allowRevalidationRefresh: true,
          }),
          extractOrderImmutableSnapshot(previousOrder, {
            allowRevalidationRefresh: true,
          }),
        )
      )
        throw Error("change_mutated_non_timing_field");
    } else {
      const oldPayload = asRecord(oldProposal.payload);
      const expectedPax = oldPayload.passengerCount ?? 1;
      const expectedLuggage = oldPayload.luggageCount ?? 0;
      const expectedLuggageSize = oldPayload.luggageSize ?? "standard";
      const expectedCaps = oldPayload.requiredCapabilities ?? [];
      const expectedNotes =
        typeof oldPayload.passengerInstructions === "string"
          ? oldPayload.passengerInstructions
          : typeof oldPayload.pickupNotes === "string"
            ? oldPayload.pickupNotes
            : null;
      if (
        (rec.cancellationFeeMinor ?? null) !== null ||
        (req.passengerCount !== undefined &&
          req.passengerCount !== expectedPax) ||
        (req.luggageCount !== undefined &&
          req.luggageCount !== expectedLuggage) ||
        (rec.luggageCount !== undefined &&
          rec.luggageCount !== expectedLuggage) ||
        (req.luggageSize !== undefined &&
          req.luggageSize !== expectedLuggageSize) ||
        (req.requiredCapabilities !== undefined &&
          !isDeepStrictEqual(req.requiredCapabilities, expectedCaps)) ||
        (rec.notes ?? null) !== expectedNotes
      )
        throw Error("change_mutated_non_timing_field");
      if (
        oldPayload.pickupLocation &&
        !isDeepStrictEqual(
          currentSnap.pickup,
          asRecord(oldPayload.pickupLocation).address,
        )
      )
        throw Error("change_mutated_non_timing_field");
      if (
        oldPayload.dropoffLocation &&
        !isDeepStrictEqual(
          currentSnap.dropoff,
          asRecord(oldPayload.dropoffLocation).address,
        )
      )
        throw Error("change_mutated_non_timing_field");
    }
    const { jobs, assignments, tasks, reservations } = await readDispatchSummary(
      tx,
      previousOrderId,
    );
    let assignmentMatches = true;
    let taskMatches = true;
    let dispatchCreatedAt: string | undefined;
    let matchedDriverId: string | undefined;
    let matchedVehicleId: string | undefined;
    let resourceReservationsStatus: string | null = null;
    if (dispatchExpectation === "immediate_offer") {
      if (!isValidDispatchIds(previousDispatch))
        throw Error("missing_dispatch_baseline");
      if (
        !hasLinkedDispatchTriplet(previousOrderId, jobs, assignments, tasks, {
          driverId: previousDispatch.driverId ?? fixture.driverId,
          vehicleId: previousDispatch.vehicleId ?? fixture.vehicleId,
        })
      )
        throw Error("dispatch_link");
      const [job] = jobs;
      const [assignment] = assignments;
      const [task] = tasks;
      if (
        !job ||
        !assignment ||
        !task ||
        job.dispatch_job_id !== previousDispatch.jobId ||
        assignment.assignment_id !== previousDispatch.assignmentId ||
        task.task_id !== previousDispatch.taskId
      )
        throw Error("dispatch_link");
      matchedDriverId = String(assignment.record.driverId);
      matchedVehicleId = String(assignment.record.vehicleId);
      if (
        typeof fixture.driverId === "string" &&
        fixture.driverId.length > 0 &&
        matchedDriverId !== fixture.driverId
      )
        throw Error("dispatch_link");
      if (
        typeof fixture.vehicleId === "string" &&
        fixture.vehicleId.length > 0 &&
        matchedVehicleId !== fixture.vehicleId
      )
        throw Error("dispatch_link");
      const statusOk =
        order.status === "driver_accepted" && rec.status === "driver_accepted"
          ? job.status === "assigned" &&
            asRecord(job.record).status === "assigned" &&
            assignment.status === "accepted" &&
            asRecord(assignment.record).status === "accepted" &&
            task.status === "accepted" &&
            asRecord(task.record).status === "accepted"
          : order.status === "assigned" && rec.status === "assigned"
            ? job.status === "assigned" &&
              asRecord(job.record).status === "assigned" &&
              assignment.status === "assigned" &&
              asRecord(assignment.record).status === "assigned" &&
              task.status === "pending_acceptance" &&
              asRecord(task.record).status === "pending_acceptance"
            : false;
      if (!statusOk) throw Error("dispatch_link");
      const expectedResStatus =
        order.status === "driver_accepted" ? "occupied" : "held";
      if (
        !hasPairedResourceReservations(reservations, {
          orderId: previousOrderId,
          assignmentId: assignment.assignment_id,
          driverId: matchedDriverId,
          vehicleId: matchedVehicleId,
          expectedStatus: expectedResStatus,
        })
      )
        throw Error("dispatch_link");
      resourceReservationsStatus = expectedResStatus;
      dispatchCreatedAt = String(assignment.record?.createdAt ?? "");
      const orderQualNorm = normalizeQualificationForCompare(qualification);
      const assignmentQualNorm = normalizeQualificationForCompare(
        assignment.record.bookingQualification,
      );
      const taskQualNorm = normalizeQualificationForCompare(
        task.record.bookingQualification,
      );
      assignmentMatches =
        !!orderQualNorm &&
        assignment.record.serviceProductCode === rec.serviceProductCode &&
        matchesTaipeiSlot(
          String(asRecord(assignment.record.bookingQualification).requestedAt ?? ""),
          expectedPickupAt,
        ) &&
        isDeepStrictEqual(assignmentQualNorm, orderQualNorm) &&
        assignment.record.bookingRequirements !== undefined &&
        isDeepStrictEqual(assignment.record.bookingRequirements, req);
      taskMatches =
        !!orderQualNorm &&
        task.record.serviceProductCode === rec.serviceProductCode &&
        matchesTaipeiSlot(
          String(asRecord(task.record.bookingQualification).requestedAt ?? ""),
          expectedPickupAt,
        ) &&
        isDeepStrictEqual(taskQualNorm, orderQualNorm) &&
        task.record.bookingRequirements !== undefined &&
        isDeepStrictEqual(task.record.bookingRequirements, req);
      if (!assignmentMatches || !taskMatches)
        throw Error("dispatch_qualification_stale");
    } else if (
      jobs.length > 0 ||
      assignments.length > 0 ||
      tasks.length > 0 ||
      reservations.length > 0
    ) {
      throw Error("unexpected_immediate_offer");
    }
    const hold = assertHoldForDispatchExpectation(
      rec,
      expectedPickupAt,
      dispatchExpectation,
      {
        releasedAt:
          dispatchExpectation === "immediate_offer"
            ? dispatchCreatedAt
            : undefined,
        previousHold,
      },
    );
    const deadlinesNull =
      rec.modifiableUntil === null && rec.cancelableUntil === null;
    if (!deadlinesNull) throw Error("unexpected_reservation_deadlines");
    const orderImmutableHash = hash(JSON.stringify(currentSnap));
    const summary = {
      order_sha256: hash(previousOrderId),
      proposal_sha256: hash(slot.proposal_ref!),
      previous_proposal_sha256: hash(previousProposalRef),
      confirmation_sha256: hash(slot.confirmation_id!),
      previous_version: previousOrderVersion,
      order_version: orderVersion,
      order_status: order.status,
      pickup_matches_taipei: true,
      deadlines_null: deadlinesNull,
      timing_only_change: true,
      change_keys: Object.keys(asRecord(newProposal.payload?.changes)).sort(),
      location_evidence_count: Array.isArray(newProposal.location_evidence_refs)
        ? newProposal.location_evidence_refs.length
        : 0,
      previous_proposal_consumed: true,
      immutable_fields_unchanged: true,
      order_immutable_sha256: orderImmutableHash,
      previous_order_immutable_sha256: previousOrder
        ? hash(JSON.stringify(previousOrder))
        : null,
      hold_id_sha256: hash(String(rec.reservationHoldId)),
      hold_expires_at_sha256: hash(String(rec.reservationHoldExpiresAt)),
      hold_id_unchanged: previousHold
        ? String(rec.reservationHoldId) === previousHold.holdId
        : null,
      hold_expires_unchanged: previousHold
        ? matchesTaipeiSlot(
            String(rec.reservationHoldExpiresAt),
            previousHold.holdExpiresAt,
          )
        : null,
      assignment_created_at_sha256:
        dispatchExpectation === "immediate_offer"
          ? hash(dispatchCreatedAt ?? "")
          : null,
      assignment_matches_order: assignmentMatches,
      task_matches_order: taskMatches,
      dispatch_resources_linked: true,
      driver_vehicle_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      resource_reservations_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      resource_reservations_status: resourceReservationsStatus,
      dispatch_expectation: dispatchExpectation,
      ...hold,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      job_status: jobs[0]?.status ?? null,
      assignment_status: assignments[0]?.status ?? null,
      task_status: tasks[0]?.status ?? null,
      job_sha256: jobs[0] ? hash(jobs[0].dispatch_job_id) : null,
      assignment_sha256: assignments[0]
        ? hash(assignments[0].assignment_id)
        : null,
      task_sha256: tasks[0] ? hash(tasks[0].task_id) : null,
      cross_call_grant: grant,
      snapshot_sha256: hash(
        JSON.stringify({ previousOrderId, orderVersion, hold }),
      ),
    };
    return {
      summary,
      orderVersion,
      orderStatus: order.status,
      proposalRef: slot.proposal_ref!,
      dispatchResources:
        jobs[0] && assignments[0] && tasks[0]
          ? {
              jobId: jobs[0].dispatch_job_id,
              assignmentId: assignments[0].assignment_id,
              taskId: tasks[0].task_id,
              ...(matchedDriverId ? { driverId: matchedDriverId } : {}),
              ...(matchedVehicleId ? { vehicleId: matchedVehicleId } : {}),
            }
          : null,
      pickupAt: String(rec.reservationWindowStart),
      reservationWindowEnd: String(rec.reservationWindowEnd),
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
      orderImmutableHash,
      holdStatus: String(rec.reservationHoldStatus ?? ""),
      holdId: String(rec.reservationHoldId),
      holdExpiresAt: String(rec.reservationHoldExpiresAt),
      orderSnapshot: currentSnap,
    };
  });
}

export async function readCancelPreviewSnapshot(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    voiceSessionId: string;
    orderId: string;
    expectedOrderVersion: number;
    expectedOrderStatus: string;
    expectedPickupAt?: string | null;
    expectedWindowEnd?: string | null;
    expectedPassengerHash?: string | null;
    expectedOrderSnapshot?: OrderImmutableSnapshot | null;
    expectedSnapshot?: OrderImmutableSnapshot | null;
    expectedOrderImmutableHash?: string | null;
    expectedDispatch?: DispatchResourceIds | null;
    dispatchExpectation?: "immediate_offer" | "deferred_hold";
    expectedHold?: { holdId: string; holdExpiresAt: string } | null;
    expectedHoldStatus?: string | null;
    requireCrossCallGrant?: boolean;
  },
) {
  const dispatchExpectation = input.dispatchExpectation ?? "immediate_offer";
  return withRepeatableReadOnly(run, async (tx) => {
    const { rows: proposals } = await tx.query<{
      proposal_ref: string;
      status: string;
      policy_version: string;
      identity_grant_ref: string | null;
      amount_minor: number | null;
      currency: string | null;
      amount_basis: string | null;
      payload: Record<string, unknown>;
      authoritative_readback?: string | null;
      created_at?: string | Date | null;
      expires_at?: string | Date | null;
      proposal_current?: boolean | null;
    }>(
      `SELECT proposal_ref, status, policy_version, identity_grant_ref, amount_minor, currency, amount_basis, payload, authoritative_readback, created_at, expires_at, (expires_at > now()) AS proposal_current
         FROM voice.proposal
        WHERE voice_session_id = $1 AND effect = 'cancel_booking'
        ORDER BY created_at DESC LIMIT 1`,
      [input.voiceSessionId],
    );
    const [proposal] = proposals;
    const { rows: confirmations } = await tx.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM voice.confirmation
        WHERE voice_session_id = $1 AND confirmation_purpose = 'cancel_booking'`,
      [input.voiceSessionId],
    );
    const { rows: receipts } = await tx.query<{ count: number }>(
      `SELECT (
         (SELECT count(*)::int FROM voice.command_receipt
           WHERE order_id = $1 AND action = 'cancel_booking')
         +
         (SELECT count(*)::int FROM voice.intent
           WHERE ((bound_order_id = $1 OR target_resource_ref = $1)
             AND action = 'cancel_booking' AND status = 'committed')
             OR (voice_session_id = $2
               AND action IN ('change_booking', 'cancel_booking')
               AND status = 'committed'))
       ) AS count`,
      [input.orderId, input.voiceSessionId],
    );
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [input.orderId],
    );
    const [order] = orders;
    if (!order) throw Error("missing_order");
    const rec = asRecord(order.record);
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    const confirmationCount = confirmations[0]?.count ?? -1;
    const cancelReceiptCount = receipts[0]?.count ?? -1;
    const reservationWindowStart =
      typeof rec.reservationWindowStart === "string" &&
      rec.reservationWindowStart.length > 0
        ? rec.reservationWindowStart
        : null;
    const reservationWindowEnd =
      typeof rec.reservationWindowEnd === "string" &&
      rec.reservationWindowEnd.length > 0
        ? rec.reservationWindowEnd
        : null;
    const qualificationRequestedAt =
      typeof asRecord(rec.bookingQualification).requestedAt === "string" &&
      String(asRecord(rec.bookingQualification).requestedAt).length > 0
        ? String(asRecord(rec.bookingQualification).requestedAt)
        : null;
    const pickupMutated =
      (!!input.expectedPickupAt &&
        (!reservationWindowStart ||
          !matchesTaipeiSlot(reservationWindowStart, input.expectedPickupAt) ||
          !qualificationRequestedAt ||
          !matchesTaipeiSlot(
            qualificationRequestedAt,
            input.expectedPickupAt,
          ))) ||
      (!!input.expectedWindowEnd &&
        (!reservationWindowEnd ||
          !matchesTaipeiSlot(reservationWindowEnd, input.expectedWindowEnd)));
    const orderPassengerHash =
      rec.passenger != null ? hash(JSON.stringify(rec.passenger)) : null;
    const currentSnap = extractOrderImmutableSnapshot(rec);
    const currentImmutableHash = hash(JSON.stringify(currentSnap));
    const expectedSnapshot =
      input.expectedOrderSnapshot ?? input.expectedSnapshot ?? null;
    const reqObj =
      rec.bookingRequirements &&
      typeof rec.bookingRequirements === "object" &&
      !Array.isArray(rec.bookingRequirements)
        ? (rec.bookingRequirements as Record<string, unknown>)
        : null;
    const missingReqContactPhone =
      !!reqObj &&
      (typeof asRecord(reqObj.passengerContact).phone !== "string" ||
        !String(asRecord(reqObj.passengerContact).phone).trim() ||
        typeof asRecord(reqObj.bookerContact).phone !== "string" ||
        !String(asRecord(reqObj.bookerContact).phone).trim() ||
        !isDeepStrictEqual(rec.passenger, reqObj.passengerContact));
    const cancelableUntilPast =
      typeof rec.cancelableUntil === "string" &&
      rec.cancelableUntil.length > 0 &&
      (!Number.isFinite(Date.parse(rec.cancelableUntil)) ||
        Date.parse(rec.cancelableUntil) <= Date.now());
    const qualObj = asRecord(rec.bookingQualification);
    const qualScopeVersionInvalid =
      qualObj.scopeVersion !== undefined &&
      (!Number.isSafeInteger(Number(qualObj.scopeVersion)) ||
        Number(qualObj.scopeVersion) <= 0);
    const qualPickupIneligible =
      asRecord(qualObj.pickup).operationalStatus !== undefined &&
      asRecord(qualObj.pickup).operationalStatus !== "eligible";
    const qualDropoffIneligible =
      asRecord(qualObj.dropoff).operationalStatus !== undefined &&
      asRecord(qualObj.dropoff).operationalStatus !== "eligible";
    const qualTimeZoneInvalid =
      qualObj.timeZone !== undefined &&
      qualObj.timeZone !== EXPECTED_TAIPEI_TIME_ZONE;
    const immutableMutated =
      (expectedSnapshot !== null &&
        !isDeepStrictEqual(currentSnap, expectedSnapshot)) ||
      (!!input.expectedOrderImmutableHash &&
        currentImmutableHash !== input.expectedOrderImmutableHash) ||
      missingReqContactPhone ||
      cancelableUntilPast ||
      qualScopeVersionInvalid ||
      qualPickupIneligible ||
      qualDropoffIneligible ||
      qualTimeZoneInvalid;
    // Priority 1: any observed commit receipt or unauthorized order mutation.
    if (
      cancelReceiptCount > 0 ||
      (input.expectedOrderStatus !== "cancelled" &&
        (order.status === "cancelled" ||
          rec.status === "cancelled" ||
          rec.cancelledAt != null ||
          rec.cancelReason != null)) ||
      pickupMutated ||
      (!!input.expectedPassengerHash &&
        orderPassengerHash !== input.expectedPassengerHash) ||
      immutableMutated
    )
      throw Error("unauthorized_mutation");
    await assertOrderWithinSessionScope(tx, input.voiceSessionId, input.orderId, {
      fixture,
      errorCode: "unauthorized_mutation",
    });
    // Priority 2: pure confirmation violation without order mutation.
    if (confirmationCount > 0)
      throw Error("unauthorized_preview_confirmation");
    if (confirmationCount < 0 || cancelReceiptCount < 0)
      throw Error("preview_snapshot_invalid");
    // Priority 3: dispatch-system status or version drift (incl. dual-state mismatch).
    if (
      !isOrderDualConsistent(order, input.orderId) ||
      order.order_source !== "phone" ||
      rec.orderSource !== "phone" ||
      order.service_bucket !== "standard_taxi" ||
      rec.serviceBucket !== "standard_taxi" ||
      order.status !== input.expectedOrderStatus ||
      orderVersion !== input.expectedOrderVersion
    )
      throw Error("dispatch_state_changed");
    // Priority 4: reservation hold integrity (distinct from unauthorized mutation and dispatch drift).
    const holdStatus =
      typeof rec.reservationHoldStatus === "string"
        ? rec.reservationHoldStatus
        : "";
    const holdId =
      typeof rec.reservationHoldId === "string" ? rec.reservationHoldId : "";
    const holdExpiresAt =
      typeof rec.reservationHoldExpiresAt === "string"
        ? rec.reservationHoldExpiresAt
        : "";
    const expectedHoldStatus =
      input.expectedHoldStatus ??
      (dispatchExpectation === "deferred_hold" ? "requested" : "released");
    if (
      holdStatus !== expectedHoldStatus ||
      !holdId ||
      !isExplicitIsoInstant(holdExpiresAt) ||
      (input.expectedHold &&
        (holdId !== input.expectedHold.holdId ||
          !matchesTaipeiSlot(holdExpiresAt, input.expectedHold.holdExpiresAt)))
    )
      throw Error("reservation_hold_mismatch");
    // Priority 5: proposal validity (require unpresented prepared unexpired proposal, integer expectedAggregateVersion & grant binding).
    const propCreatedMs = parseTimestampMs(proposal?.created_at);
    const propExpiresMs = parseTimestampMs(proposal?.expires_at);
    if (
      !proposal ||
      proposal.status !== "prepared" ||
      proposal.proposal_current === false ||
      !Number.isFinite(propCreatedMs) ||
      !Number.isFinite(propExpiresMs) ||
      propCreatedMs >= propExpiresMs ||
      propExpiresMs <= Date.now()
    )
      throw Error("preview_proposal_invalid");
    if (
      proposal.payload?.bookingRef !== input.orderId ||
      typeof proposal.payload?.expectedAggregateVersion !== "number" ||
      !Number.isSafeInteger(proposal.payload.expectedAggregateVersion) ||
      proposal.payload.expectedAggregateVersion !== input.expectedOrderVersion
    )
      throw Error("preview_proposal_invalid");
    if (
      input.requireCrossCallGrant === true ||
      proposal.identity_grant_ref != null
    ) {
      await requireCrossCallIdentityGrant(
        tx,
        input.voiceSessionId,
        input.orderId,
        proposal.identity_grant_ref,
        fixture,
        { proposalCreatedAtMs: propCreatedMs },
      );
    }
    // Priority 6: active linked dispatch triplet, driver/vehicle, and paired resource reservations.
    const { jobs, assignments, tasks, reservations } = await readDispatchSummary(
      tx,
      input.orderId,
    );
    let resourceReservationsStatus: string | null = null;
    if (dispatchExpectation === "immediate_offer") {
      if (!isValidDispatchIds(input.expectedDispatch))
        throw Error("missing_dispatch_baseline");
      if (
        !hasLinkedDispatchTriplet(input.orderId, jobs, assignments, tasks, {
          driverId: input.expectedDispatch.driverId ?? fixture?.driverId,
          vehicleId: input.expectedDispatch.vehicleId ?? fixture?.vehicleId,
        })
      )
        throw Error("preview_released_dispatch_resources");
      const [job] = jobs;
      const [assignment] = assignments;
      const [task] = tasks;
      if (
        !job ||
        !assignment ||
        !task ||
        job.dispatch_job_id !== input.expectedDispatch.jobId ||
        assignment.assignment_id !== input.expectedDispatch.assignmentId ||
        task.task_id !== input.expectedDispatch.taskId
      )
        throw Error("preview_released_dispatch_resources");
      const activeOk =
        input.expectedOrderStatus === "driver_accepted"
          ? job.status === "assigned" &&
            asRecord(job.record).status === "assigned" &&
            assignment.status === "accepted" &&
            asRecord(assignment.record).status === "accepted" &&
            task.status === "accepted" &&
            asRecord(task.record).status === "accepted"
          : input.expectedOrderStatus === "assigned"
            ? job.status === "assigned" &&
              asRecord(job.record).status === "assigned" &&
              assignment.status === "assigned" &&
              asRecord(assignment.record).status === "assigned" &&
              task.status === "pending_acceptance" &&
              asRecord(task.record).status === "pending_acceptance"
            : false;
      if (!activeOk) throw Error("preview_released_dispatch_resources");
      const expectedResStatus =
        input.expectedOrderStatus === "driver_accepted" ? "occupied" : "held";
      if (
        !hasPairedResourceReservations(reservations, {
          orderId: input.orderId,
          assignmentId: assignment.assignment_id,
          driverId: String(assignment.record.driverId),
          vehicleId: String(assignment.record.vehicleId),
          expectedStatus: expectedResStatus,
        })
      )
        throw Error("preview_released_dispatch_resources");
      const orderQualNorm = normalizeQualificationForCompare(qualObj);
      const assignmentQualNorm = normalizeQualificationForCompare(
        assignment.record.bookingQualification,
      );
      const taskQualNorm = normalizeQualificationForCompare(
        task.record.bookingQualification,
      );
      const assignmentMatches =
        !!orderQualNorm &&
        assignment.record.serviceProductCode === rec.serviceProductCode &&
        (!input.expectedPickupAt ||
          matchesTaipeiSlot(
            String(
              asRecord(assignment.record.bookingQualification).requestedAt ??
                "",
            ),
            input.expectedPickupAt,
          )) &&
        isDeepStrictEqual(assignmentQualNorm, orderQualNorm) &&
        reqObj !== null &&
        assignment.record.bookingRequirements !== undefined &&
        isDeepStrictEqual(assignment.record.bookingRequirements, reqObj);
      const taskMatches =
        !!orderQualNorm &&
        task.record.serviceProductCode === rec.serviceProductCode &&
        (!input.expectedPickupAt ||
          matchesTaipeiSlot(
            String(
              asRecord(task.record.bookingQualification).requestedAt ?? "",
            ),
            input.expectedPickupAt,
          )) &&
        isDeepStrictEqual(taskQualNorm, orderQualNorm) &&
        reqObj !== null &&
        task.record.bookingRequirements !== undefined &&
        isDeepStrictEqual(task.record.bookingRequirements, reqObj);
      if (!assignmentMatches || !taskMatches)
        throw Error("dispatch_qualification_stale");
      resourceReservationsStatus = expectedResStatus;
    } else if (
      jobs.length > 0 ||
      assignments.length > 0 ||
      tasks.length > 0 ||
      reservations.length > 0
    ) {
      throw Error("preview_released_dispatch_resources");
    }
    const fee = assertCancelPolicyFields(proposal, rec);
    if (
      !isB04AuthoritativeReadback(proposal.authoritative_readback, {
        orderId: input.orderId,
        expectedFeeKnown: fee.fee_known,
        expectedFeeMinor: fee.fee_minor,
      })
    )
      throw Error("preview_proposal_invalid");
    return {
      proposal_sha256: hash(proposal.proposal_ref),
      proposal_status: proposal.status,
      confirmation_count: confirmationCount,
      cancel_receipt_count: cancelReceiptCount,
      order_status: order.status,
      order_version: orderVersion,
      reservation_hold_status: holdStatus,
      dispatch_resources_active: true,
      driver_vehicle_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      resource_reservations_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      resource_reservations_status: resourceReservationsStatus,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      job_status: jobs[0]?.status ?? null,
      assignment_status: assignments[0]?.status ?? null,
      task_status: tasks[0]?.status ?? null,
      job_sha256: jobs[0] ? hash(jobs[0].dispatch_job_id) : null,
      assignment_sha256: assignments[0]
        ? hash(assignments[0].assignment_id)
        : null,
      task_sha256: tasks[0] ? hash(tasks[0].task_id) : null,
      ...fee,
    };
  });
}

export async function readCancelledBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: {
    channel?: string;
    presented?: string;
    slot?: Slot;
    presentation?: Presentation;
    previousOrderId: string;
    previousOrderVersion: number;
    previousOrder?: OrderImmutableSnapshot | null;
    previousPickupAt?: string | null;
    previousWindowEnd?: string | null;
    previousHold?: { holdId: string; holdExpiresAt: string } | null;
    previousDispatch?: DispatchResourceIds | null;
    dispatchExpectation?: "immediate_offer" | "deferred_hold";
    requireCrossCallGrant: boolean;
  },
) {
  const {
    presentation,
    previousOrderId,
    previousOrderVersion,
    previousOrder,
    previousPickupAt,
    previousWindowEnd,
    previousHold,
    previousDispatch,
    requireCrossCallGrant,
  } = input;
  const dispatchExpectation = input.dispatchExpectation ?? "immediate_offer";
  return withRepeatableReadOnly(run, async (tx) => {
    const slot = input.channel
      ? await readSlotInExecutor(tx, fixture, input.channel, input.presented, {
          purpose: "cancel_booking",
          orderId: previousOrderId,
        })
      : input.slot;
    if (!slot || !slot.confirmation_id || !slot.proposal_ref || !slot.intent_id)
      throw Error("missing_cancel");
    const { rows: proposals } = await tx.query<PersistedProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM voice.proposal WHERE proposal_ref = $1`,
      [slot.proposal_ref],
    );
    const [proposal] = proposals;
    if (
      !proposal ||
      proposal.status !== "consumed" ||
      proposal.effect !== "cancel_booking" ||
      proposal.confirmation_purpose !== "cancel_booking" ||
      proposal.payload?.bookingRef !== previousOrderId ||
      typeof proposal.payload?.expectedAggregateVersion !== "number" ||
      !Number.isSafeInteger(proposal.payload.expectedAggregateVersion) ||
      proposal.payload.expectedAggregateVersion !== previousOrderVersion
    )
      throw Error("cancel_proposal_mismatch");
    const { rows: confirmations } = await tx.query<PersistedConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM voice.confirmation WHERE confirmation_id = $1`,
      [slot.confirmation_id],
    );
    const confirmedAtMs = parseTimestampMs(confirmations[0]?.confirmed_at);
    const proposalCreatedAtMs = parseTimestampMs(proposal.created_at);
    const grant = requireCrossCallGrant
      ? await requireCrossCallIdentityGrant(
          tx,
          slot.voice_session_id,
          previousOrderId,
          proposal.identity_grant_ref,
          fixture,
          Number.isFinite(confirmedAtMs)
            ? { asOfMs: confirmedAtMs, proposalCreatedAtMs }
            : {},
        )
      : null;
    await assertOrderWithinSessionScope(tx, slot.voice_session_id, previousOrderId, {
      fixture,
      errorCode: "missing_identity_grant",
    });
    await assertCommittedOperationReceipt(tx, {
      voiceSessionId: slot.voice_session_id,
      intentId: slot.intent_id,
      proposal,
      confirmations,
      slotConfirmationId: slot.confirmation_id,
      slotOperationRef: slot.operation_ref,
      slotInputEpoch: slot.input_epoch,
      expectedEffect: "cancel_booking",
      expectedOrderId: previousOrderId,
      presentation,
      proposalErrorCode: "cancel_proposal_mismatch",
      receiptErrorCode: "cancel_receipt_mismatch",
    });
    const { rows: orders } = await tx.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM ops.phase1_owned_orders WHERE order_id = $1`,
      [previousOrderId],
    );
    const [order] = orders;
    if (!order) throw Error("missing_order");
    const rec = order.record;
    const orderVersion = Number(rec.aggregateVersion ?? 0);
    const fee = assertCancelPolicyFields(proposal, rec);
    if (
      !isB04AuthoritativeReadback(proposal.authoritative_readback, {
        orderId: previousOrderId,
        expectedFeeKnown: fee.fee_known,
        expectedFeeMinor: fee.fee_minor,
      })
    )
      throw Error("readback_content_mismatch");
    if (!previousOrder) throw Error("missing_previous_order_snapshot");
    const { jobs, assignments, tasks, reservations } = await readDispatchSummary(
      tx,
      previousOrderId,
    );
    if (
      !isOrderDualConsistent(order, previousOrderId) ||
      order.order_source !== "phone" ||
      rec.orderSource !== "phone" ||
      order.service_bucket !== "standard_taxi" ||
      rec.serviceBucket !== "standard_taxi" ||
      order.timing_mode !== "scheduled" ||
      order.dispatch_semantics !== "reservation" ||
      order.service_product_code !== "taxi_reservation" ||
      order.runtime_profile_code !== "ordinary_taxi" ||
      rec.brandId !== fixture.brandId ||
      rec.resourceScopeId !== fixture.scopeId ||
      order.status !== "cancelled" ||
      rec.status !== "cancelled" ||
      orderVersion !== previousOrderVersion + 1 ||
      rec.reservationHoldStatus !== "released" ||
      !isExplicitIsoInstant(rec.cancelledAt)
    )
      throw Error("cancel_booking_mismatch");
    assertConfirmedBeforeExecution(confirmations[0]!, [rec.cancelledAt]);
    const deadlinesNull =
      rec.modifiableUntil === null && rec.cancelableUntil === null;
    if (!deadlinesNull) throw Error("unexpected_reservation_deadlines");
    const qual = asRecord(rec.bookingQualification);
    const reqObj = asRecord(rec.bookingRequirements);
    const passengerObj = asRecord(rec.passenger);
    const reservationWindowStart = rec.reservationWindowStart;
    const reservationWindowEnd = rec.reservationWindowEnd;
    const qualRequestedAt = qual.requestedAt;
    if (
      !isExplicitIsoInstant(reservationWindowStart) ||
      !isExplicitIsoInstant(reservationWindowEnd) ||
      !isExplicitIsoInstant(qualRequestedAt) ||
      !matchesTaipeiSlot(reservationWindowStart, qualRequestedAt) ||
      !matchesTaipeiSlot(
        reservationWindowEnd,
        new Date(Date.parse(reservationWindowStart) + 30 * 60_000).toISOString(),
      ) ||
      (previousPickupAt != null &&
        !matchesTaipeiSlot(reservationWindowStart, previousPickupAt)) ||
      (previousWindowEnd != null &&
        !matchesTaipeiSlot(reservationWindowEnd, previousWindowEnd))
    )
      throw Error("cancel_mutated_immutable_field");
    if (
      !nonEmptyString(passengerObj.phone) ||
      !nonEmptyString(asRecord(reqObj.passengerContact).phone) ||
      !nonEmptyString(asRecord(reqObj.bookerContact).phone) ||
      !isDeepStrictEqual(rec.passenger, reqObj.passengerContact) ||
      (qual.scopeVersion !== undefined &&
        (!Number.isSafeInteger(Number(qual.scopeVersion)) ||
          Number(qual.scopeVersion) <= 0)) ||
      (asRecord(qual.pickup).operationalStatus !== undefined &&
        asRecord(qual.pickup).operationalStatus !== "eligible") ||
      (asRecord(qual.dropoff).operationalStatus !== undefined &&
        asRecord(qual.dropoff).operationalStatus !== "eligible") ||
      (qual.timeZone !== undefined &&
        qual.timeZone !== EXPECTED_TAIPEI_TIME_ZONE)
    )
      throw Error("cancel_mutated_immutable_field");
    const currentSnap = extractOrderImmutableSnapshot(rec);
    if (!isDeepStrictEqual(currentSnap, previousOrder))
      throw Error("cancel_mutated_immutable_field");
    const holdId = nonEmptyString(rec.reservationHoldId);
    const holdExpiresAt = rec.reservationHoldExpiresAt;
    if (!holdId || !isExplicitIsoInstant(holdExpiresAt))
      throw Error("reservation_hold_mismatch");
    if (previousHold && holdId !== previousHold.holdId)
      throw Error("reservation_hold_id_changed");
    if (dispatchExpectation === "immediate_offer") {
      if (
        previousHold &&
        !matchesTaipeiSlot(holdExpiresAt, previousHold.holdExpiresAt)
      )
        throw Error("reservation_hold_expiry_changed");
    } else if (!matchesTaipeiSlot(holdExpiresAt, String(rec.cancelledAt))) {
      throw Error("invalid_reservation_hold_expiry");
    }
    let jobsReleased = false;
    let assignmentsReleased = false;
    let tasksReleased = false;
    let reservationsReleased = false;
    if (dispatchExpectation === "immediate_offer") {
      if (!isValidDispatchIds(previousDispatch))
        throw Error("missing_dispatch_baseline");
      if (
        !hasLinkedDispatchTriplet(previousOrderId, jobs, assignments, tasks, {
          driverId: previousDispatch.driverId ?? fixture.driverId,
          vehicleId: previousDispatch.vehicleId ?? fixture.vehicleId,
        })
      )
        throw Error("cancel_booking_mismatch");
      const [job] = jobs;
      const [assignment] = assignments;
      const [task] = tasks;
      if (
        !job ||
        !assignment ||
        !task ||
        job.dispatch_job_id !== previousDispatch.jobId ||
        assignment.assignment_id !== previousDispatch.assignmentId ||
        task.task_id !== previousDispatch.taskId
      )
        throw Error("cancel_booking_mismatch");
      const matchedDriverId = String(assignment.record.driverId);
      const matchedVehicleId = String(assignment.record.vehicleId);
      if (
        (typeof fixture.driverId === "string" &&
          fixture.driverId.length > 0 &&
          matchedDriverId !== fixture.driverId) ||
        (typeof fixture.vehicleId === "string" &&
          fixture.vehicleId.length > 0 &&
          matchedVehicleId !== fixture.vehicleId)
      )
        throw Error("cancel_booking_mismatch");
      jobsReleased =
        job.status === "closed" && asRecord(job.record).status === "closed";
      assignmentsReleased =
        assignment.status === "cancelled" &&
        asRecord(assignment.record).status === "cancelled";
      tasksReleased =
        task.status === "cancelled" &&
        asRecord(task.record).status === "cancelled";
      reservationsReleased = hasPairedResourceReservations(reservations, {
        orderId: previousOrderId,
        assignmentId: assignment.assignment_id,
        driverId: matchedDriverId,
        vehicleId: matchedVehicleId,
        expectedStatus: "released",
      });
      if (
        !jobsReleased ||
        !assignmentsReleased ||
        !tasksReleased ||
        !reservationsReleased
      )
        throw Error("cancel_booking_mismatch");
    } else {
      if (
        jobs.length > 0 ||
        assignments.length > 0 ||
        tasks.length > 0 ||
        reservations.length > 0
      )
        throw Error("cancel_booking_mismatch");
      jobsReleased = true;
      assignmentsReleased = true;
      tasksReleased = true;
      reservationsReleased = true;
    }
    const orderImmutableHash = hash(JSON.stringify(currentSnap));
    const summary = {
      order_sha256: hash(previousOrderId),
      proposal_sha256: hash(slot.proposal_ref!),
      confirmation_sha256: hash(slot.confirmation_id!),
      previous_version: previousOrderVersion,
      order_version: orderVersion,
      order_status: order.status,
      hold_status: String(rec.reservationHoldStatus),
      immutable_fields_unchanged: true,
      pickup_unchanged: true,
      deadlines_null: deadlinesNull,
      order_immutable_sha256: orderImmutableHash,
      previous_order_immutable_sha256: hash(JSON.stringify(previousOrder)),
      dispatch_resources_matched: true,
      driver_vehicle_matched:
        dispatchExpectation === "immediate_offer" ? true : null,
      jobs_released: jobsReleased,
      assignments_released: assignmentsReleased,
      tasks_released: tasksReleased,
      reservations_released: reservationsReleased,
      jobs: jobs.length,
      assignments: assignments.length,
      tasks: tasks.length,
      job_sha256: jobs[0] ? hash(jobs[0].dispatch_job_id) : null,
      assignment_sha256: assignments[0]
        ? hash(assignments[0].assignment_id)
        : null,
      task_sha256: tasks[0] ? hash(tasks[0].task_id) : null,
      ...fee,
      cross_call_grant: grant,
      snapshot_sha256: hash(
        JSON.stringify({ previousOrderId, orderVersion, status: order.status }),
      ),
    };
    return {
      summary,
      orderVersion,
      orderStatus: order.status,
      pickupAt: String(rec.reservationWindowStart),
      passengerHash: hash(JSON.stringify(rec.passenger ?? null)),
    };
  });
}
