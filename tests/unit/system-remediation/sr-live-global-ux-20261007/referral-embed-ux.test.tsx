import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { REALM_COLORS } from "@drts/ui-tokens";
import type {
  ReferralPassengerHistoryItem,
  ReferralPassengerReceipt,
  ReferralPassengerTripSnapshot,
} from "@drts/contracts";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({
      children,
      href,
      ...props
    }: {
      children?: ReactNode;
      href: string;
    }) => React.createElement("a", { href, ...props }, children),
  };
});

import {
  PassengerEmbed,
  type PassengerEmbedLiveData,
} from "../../../../apps/referral-embed-web/components/passenger-embed";
import {
  EMBED_TRIP_FALLBACK_SCREENS,
  type EmbedTripFallbackScreen,
} from "../../../../apps/referral-embed-web/lib/embed-fixtures";
import type {
  EmbedContext,
  EmbedScreen,
  EmbedState,
} from "../../../../apps/referral-embed-web/lib/embed-context";
import { buildEmbedTheme } from "../../../../apps/referral-embed-web/lib/embed-presentation";
import { LanguageProvider } from "../../../../apps/referral-embed-web/lib/i18n";
import type { Locale } from "../../../../apps/referral-embed-web/lib/translations";

const DEFAULT_ACCENT = REALM_COLORS.tenant.light.fg;
const theme = buildEmbedTheme(DEFAULT_ACCENT);
const globalsCssPath = resolve(
  process.cwd(),
  "apps/referral-embed-web/app/globals.css",
);

type RgbColor = { r: number; g: number; b: number; a: number };

function parseColor(raw: string): RgbColor | null {
  const value = raw.trim().toLowerCase();
  if (!value || value === "transparent" || value === "inherit") return null;
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (hex.length === 3) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      return { r, g, b, a: 1 };
    }
    if (hex.length === 6) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return { r, g, b, a: 1 };
    }
    return null;
  }
  const match =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(
      value,
    );
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function composite(fg: RgbColor, bg: RgbColor): RgbColor {
  const alpha = fg.a;
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function relativeLuminance(color: RgbColor): number {
  const toLinear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * toLinear(color.r) +
    0.7152 * toLinear(color.g) +
    0.0722 * toLinear(color.b)
  );
}

function contrastRatio(c1: RgbColor, c2: RgbColor): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgb(hex: string) {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

function parseShorthandBackground(style: CSSStyleDeclaration): RgbColor | null {
  const bgColor = parseColor(style.backgroundColor);
  if (bgColor && bgColor.a > 0) return bgColor;
  const bg = parseColor(style.background);
  if (bg && bg.a > 0) return bg;
  return null;
}

function parseGradientStops(raw: string): RgbColor[] | null {
  const value = raw.trim();
  if (!/^linear-gradient\(/i.test(value)) return null;
  const matches = [
    ...value.matchAll(
      /#[0-9a-fA-F]{3,6}|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+(?:\s*,\s*[\d.]+)?\s*\)/g,
    ),
  ];
  const stops = matches
    .map((m) => parseColor(m[0]))
    .filter((c): c is RgbColor => c !== null);
  return stops.length >= 2 ? stops : null;
}

function resolveEffectiveColors(element: HTMLElement): {
  fg: RgbColor;
  bg: RgbColor;
  opacity: number;
  ratio: number;
} {
  const chain: HTMLElement[] = [];
  let cur: HTMLElement | null = element;
  while (cur) {
    chain.push(cur);
    cur = cur.parentElement;
  }

  let effectiveFg: RgbColor | null = null;
  for (const node of chain) {
    const parsed = parseColor(node.style.color);
    if (parsed) {
      effectiveFg = parsed;
      break;
    }
  }
  if (!effectiveFg) {
    throw new Error(
      `No foreground color found for <${element.tagName.toLowerCase()}> ("${element.textContent?.trim().slice(0, 40)}")`,
    );
  }

  // Paint from outermost opaque ancestor inward, modeling CSS group opacity:
  // a node with opacity < 1 paints its own background AND descendant text onto
  // an isolated surface before compositing over the backdrop behind it.
  const outerToInner = [...chain].reverse();
  let effectiveBg: RgbColor | null = null;
  let gradientStops: RgbColor[] | null = null;
  let effectiveOpacity = 1;
  let fgGroupBackdrop: RgbColor | null = null;
  let fgGroupOpacity = 1;

  for (const node of outerToInner) {
    const nodeOpacity =
      node.style.opacity === "" ? 1 : Number(node.style.opacity);
    const prevBg = effectiveBg;
    const rawBg = node.style.backgroundImage || node.style.background;
    const stops = parseGradientStops(rawBg);
    if (stops && stops.every((s) => s.a === 1) && nodeOpacity === 1) {
      gradientStops = stops;
      effectiveBg = stops[0]!;
    } else {
      const parsed = parseShorthandBackground(node.style);
      if (parsed) {
        gradientStops = null;
        if (effectiveBg === null) {
          if (parsed.a === 1 && nodeOpacity === 1) {
            effectiveBg = parsed;
          }
        } else {
          effectiveBg = composite(
            { ...parsed, a: parsed.a * nodeOpacity },
            effectiveBg,
          );
        }
      }
    }
    if (nodeOpacity !== 1) {
      if (prevBg && fgGroupBackdrop === null) {
        fgGroupBackdrop = prevBg;
      }
      effectiveOpacity *= nodeOpacity;
      fgGroupOpacity *= nodeOpacity;
    }
  }
  if (!effectiveBg) {
    throw new Error(
      `No opaque ancestor background found for <${element.tagName.toLowerCase()}> ("${element.textContent?.trim().slice(0, 40)}")`,
    );
  }

  if (gradientStops && effectiveOpacity === 1) {
    let worstBg = gradientStops[0]!;
    let worstRatio = contrastRatio(effectiveFg, worstBg);
    for (const stop of gradientStops.slice(1)) {
      const r = contrastRatio(effectiveFg, stop);
      if (r < worstRatio) {
        worstRatio = r;
        worstBg = stop;
      }
    }
    return {
      fg: effectiveFg,
      bg: worstBg,
      opacity: effectiveOpacity,
      ratio: worstRatio,
    };
  }

  const fgCompositeTarget =
    fgGroupBackdrop && fgGroupOpacity < 1 ? fgGroupBackdrop : effectiveBg;
  const renderedFg = composite(
    { ...effectiveFg, a: effectiveFg.a * effectiveOpacity },
    fgCompositeTarget,
  );

  return {
    fg: renderedFg,
    bg: effectiveBg,
    opacity: effectiveOpacity,
    ratio: contrastRatio(renderedFg, effectiveBg),
  };
}

function makeContext(overrides: Partial<EmbedContext> = {}): EmbedContext {
  return {
    entry: {
      entrySlug: "demo-community",
      displayName: "測試社區",
      entryHost: "partner.example.test",
      brandingMetadata: {
        displayName: "測試社區",
        supportPhone: "02-2944-0985",
      },
    } as EmbedContext["entry"],
    session: {
      handoffId: "unit-handoff",
      recoveryScope: "unit-scope",
      identityActive: true,
      partnerEntrySlug: "demo-community",
      entryHost: "partner.example.test",
    } as EmbedContext["session"],
    state: "handoff",
    screen: "book",
    requestedScreen: "book",
    handoff: { apiKey: null, partnerUserRef: null },
    decision: {
      requestedEntryHost: "partner.example.test",
      block: false,
      blockReason: null,
      xFrameOptions: null,
    } as EmbedContext["decision"],
    accent: DEFAULT_ACCENT,
    strings: {
      appName: "測試社區",
      displayName: "測試社區",
      supportPhone: "02-2944-0985",
    },
    issues: [],
    fallbackEntry: {
      url: "https://passenger.example.test",
      host: "passenger.example.test",
      label: "前往獨立叫車網站",
    } as EmbedContext["fallbackEntry"],
    demoTrip: true,
    ...overrides,
  };
}

function makeTrip(
  canCancel: boolean,
  status = canCancel ? "assigned" : "on_trip",
): ReferralPassengerTripSnapshot {
  return {
    orderId: "60ac512d-0000-4000-8000-000000000001",
    orderNo: "O-60ac512d-0000-4000-8000-000000000001",
    status,
    statusCode: status,
    etaMin: 6,
    cancelWindowMin: 2,
    pickupAddress: "甲地上車點",
    dropoffAddress: "乙地下車點",
    driverName: "測試駕駛",
    driverPhoneMasked: null,
    plateNumber: "TEST-B001",
    vehicleType: "comfort",
    estimatedFare: 405,
    createdAt: "2026-10-23T02:28:00Z",
    updatedAt: "2026-10-23T02:29:00Z",
    rated: false,
    cancellationWindow: {
      canCancel,
      cancelableUntil: canCancel ? "2026-10-23T02:35:00Z" : null,
      asOf: "2026-10-23T02:29:00Z",
    },
  };
}

function makeHistoryItem(
  status: string,
  orderId: string,
): ReferralPassengerHistoryItem {
  return {
    orderId,
    orderNo: `O-${orderId}`,
    status,
    statusCode: status,
    pickupAddress: "甲地上車點",
    dropoffAddress: "乙地下車點",
    vehicleType: "comfort",
    estimatedFare: 405,
    fareTotal: status === "completed" ? 405 : null,
    currency: "TWD",
    createdAt: "2026-10-23T02:28:00Z",
    updatedAt: "2026-10-23T02:45:00Z",
    rated: false,
  } as ReferralPassengerHistoryItem;
}

function makeReceipt(): ReferralPassengerReceipt {
  return {
    orderId: "60ac512d-0000-4000-8000-000000000001",
    orderNo: "O-60ac512d-0000-4000-8000-000000000001",
    status: "completed",
    pickupAddress: "甲地上車點",
    dropoffAddress: "乙地下車點",
    vehicleType: "comfort",
    driverName: "測試駕駛",
    plateNumber: "TEST-B001",
    fareBase: 85,
    fareDistance: 220,
    fareTime: 100,
    fareTotal: 405,
    currency: "TWD",
    createdAt: "2026-10-23T02:28:00Z",
    completedAt: "2026-10-23T02:45:00Z",
  } as ReferralPassengerReceipt;
}

function renderEmbed(
  context: EmbedContext,
  locale: Locale,
  liveData: PassengerEmbedLiveData = null,
): Document {
  const html = renderToStaticMarkup(
    <LanguageProvider defaultLocale={locale}>
      <PassengerEmbed context={context} liveData={liveData} />
    </LanguageProvider>,
  );
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window
    .document;
}

function isVisuallyHiddenOrDisabled(el: HTMLElement): boolean {
  if (
    el.closest(
      "button:disabled, input:disabled, select:disabled, textarea:disabled, fieldset:disabled",
    )
  ) {
    return true;
  }
  let cur: HTMLElement | null = el;
  while (cur) {
    if (
      cur.style.display === "none" ||
      cur.style.visibility === "hidden" ||
      (cur.style.opacity !== "" && Number(cur.style.opacity) === 0)
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function hasDirectText(el: HTMLElement): boolean {
  if (["SCRIPT", "STYLE", "NOSCRIPT", "SVG"].includes(el.tagName)) return false;
  if (el.closest("svg")) return false;
  return [...el.childNodes].some(
    (node) => node.nodeType === 3 && Boolean(node.textContent?.trim()),
  );
}

type Scenario = {
  name: string;
  context: EmbedContext;
  liveData?: PassengerEmbedLiveData;
};

const identityScenarios: Scenario[] = (
  ["reauth", "unsupported", "consent", "fallback"] as Exclude<
    EmbedState,
    "handoff"
  >[]
).map((state) => ({
  name: `state=${state}`,
  context: makeContext({ state }),
}));

const activeScreenScenarios: Scenario[] = [
  {
    name: "handoff-landing",
    context: makeContext({
      state: "handoff",
      screen: "book",
      requestedScreen: null,
      handoff: { apiKey: null, partnerUserRef: null },
    }),
  },
  {
    name: "screen=book",
    context: makeContext({ screen: "book", requestedScreen: "book" }),
  },
  {
    name: "screen=trip (cancelable)",
    context: makeContext({ screen: "trip", requestedScreen: "trip" }),
    liveData: {
      activeTrip: { active: true, trip: makeTrip(true, "assigned") },
      history: null,
      receipt: null,
      selectedOrderId: "60ac512d-0000-4000-8000-000000000001",
    },
  },
  {
    name: "screen=trip (cancel closed)",
    context: makeContext({ screen: "trip", requestedScreen: "trip" }),
    liveData: {
      activeTrip: { active: true, trip: makeTrip(false, "on_trip") },
      history: null,
      receipt: null,
      selectedOrderId: "60ac512d-0000-4000-8000-000000000001",
    },
  },
  {
    name: "screen=trips",
    context: makeContext({ screen: "trips", requestedScreen: "trips" }),
    liveData: {
      activeTrip: null,
      history: {
        items: [
          makeHistoryItem("assigned", "60ac512d-0000-4000-8000-000000000001"),
          makeHistoryItem("completed", "60ac512d-0000-4000-8000-000000000002"),
          makeHistoryItem("cancelled", "60ac512d-0000-4000-8000-000000000003"),
        ],
      },
      receipt: null,
      selectedOrderId: null,
    },
  },
  {
    name: "screen=receipt",
    context: makeContext({ screen: "receipt", requestedScreen: "receipt" }),
    liveData: {
      activeTrip: null,
      history: {
        items: [
          makeHistoryItem("completed", "60ac512d-0000-4000-8000-000000000001"),
        ],
      },
      receipt: makeReceipt(),
      selectedOrderId: "60ac512d-0000-4000-8000-000000000001",
    },
  },
  {
    name: "screen=completed",
    context: makeContext({ screen: "completed", requestedScreen: "completed" }),
    liveData: {
      activeTrip: null,
      history: {
        items: [
          makeHistoryItem("completed", "60ac512d-0000-4000-8000-000000000001"),
        ],
      },
      receipt: null,
      selectedOrderId: "60ac512d-0000-4000-8000-000000000001",
    },
  },
  {
    name: "screen=cancelled",
    context: makeContext({ screen: "cancelled", requestedScreen: "cancelled" }),
    liveData: {
      activeTrip: null,
      history: {
        items: [
          makeHistoryItem("cancelled", "60ac512d-0000-4000-8000-000000000001"),
        ],
      },
      receipt: null,
      selectedOrderId: "60ac512d-0000-4000-8000-000000000001",
    },
  },
  ...(["nosupply", "ineligible", "denied", "degraded"] as EmbedScreen[]).map(
    (screen) => ({
      name: `screen=${screen}`,
      context: makeContext({ screen, requestedScreen: screen }),
    }),
  ),
  ...(EMBED_TRIP_FALLBACK_SCREENS as readonly EmbedTripFallbackScreen[]).map(
    (screen) => ({
      name: `fallback=${screen}`,
      context: makeContext({ screen, requestedScreen: screen }),
    }),
  ),
];

const allScenarios: Scenario[] = [
  ...identityScenarios,
  ...activeScreenScenarios,
];

describe("SR-LIVE-GLOBAL-UX-20261007-DEV-6: referral-embed-web UX", () => {
  for (const locale of ["zh", "en"] as const) {
    const expectedTitle =
      locale === "zh" ? "社區叫車" : "Community ride booking";

    describe(`locale=${locale}`, () => {
      for (const scenario of allScenarios) {
        it(`${scenario.name}: has exactly one visible h1 and non-disabled text contrast >= 4.5:1`, () => {
          const doc = renderEmbed(
            scenario.context,
            locale,
            scenario.liveData ?? null,
          );
          const headings = [...doc.querySelectorAll<HTMLElement>("h1")];
          expect.soft(headings, `${scenario.name} h1 count`).toHaveLength(1);
          if (headings[0]) {
            expect.soft(headings[0].textContent?.trim()).toBe(expectedTitle);
            expect.soft(headings[0].style.fontSize).toBe("14.5px");
            expect.soft(headings[0].style.fontWeight).toBe("700");
            expect.soft(headings[0].style.margin).toBe("0px");
            expect.soft(isVisuallyHiddenOrDisabled(headings[0])).toBe(false);
          }

          const main = doc.querySelector("main");
          expect(main).not.toBeNull();
          const failures: string[] = [];
          for (const el of main!.querySelectorAll<HTMLElement>("*")) {
            if (!hasDirectText(el) || isVisuallyHiddenOrDisabled(el)) continue;
            const info = resolveEffectiveColors(el);
            if (info.ratio < 4.5) {
              const snippet = el.textContent?.trim().slice(0, 40) ?? "";
              failures.push(
                `<${el.tagName.toLowerCase()}> "${snippet}" ratio=${info.ratio.toFixed(2)}:1 fg=rgb(${Math.round(info.fg.r)},${Math.round(info.fg.g)},${Math.round(info.fg.b)}) bg=rgb(${Math.round(info.bg.r)},${Math.round(info.bg.g)},${Math.round(info.bg.b)}) opacity=${info.opacity}`,
              );
            }
          }
          expect(
            failures,
            `${scenario.name} (${locale}) low-contrast elements:\n${failures.join("\n")}`,
          ).toEqual([]);
        });
      }
    });
  }

  it("keeps disabled cancel button styling on theme.faint and theme.surfaceLo", () => {
    const doc = renderEmbed(
      makeContext({ screen: "trip", requestedScreen: "trip" }),
      "zh",
      {
        activeTrip: { active: true, trip: makeTrip(false, "on_trip") },
        history: null,
        receipt: null,
        selectedOrderId: "60ac512d-0000-4000-8000-000000000001",
      },
    );
    const cancelBtn = doc.querySelector<HTMLButtonElement>(
      '[data-drt-operation="referral-cancel"]',
    );
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn?.disabled).toBe(true);
    expect(cancelBtn?.style.color).toBe(rgb(theme.faint));
    expect(cancelBtn?.style.background).toBe(rgb(theme.surfaceLo));
  });

  it("removes inline outline:none from EditableField and ReferralPlaceField inputs and defines >=2px focus-visible ring in globals.css", () => {
    const doc = renderEmbed(
      makeContext({ screen: "book", requestedScreen: "book" }),
      "zh",
    );
    const fieldNames = [
      "pickupAddress",
      "dropoffAddress",
      "scheduledAt",
      "passengerPhone",
    ];
    for (const name of fieldNames) {
      const input = doc.querySelector<HTMLInputElement>(
        `input[name="${name}"]`,
      );
      expect(input, `expected input[name="${name}"]`).not.toBeNull();
      expect
        .soft(
          input?.classList.contains("referral-embed-input"),
          `${name} class`,
        )
        .toBe(true);
      expect.soft(input?.style.outline, `${name} inline outline`).toBe("");
      expect
        .soft(input?.style.outlineStyle, `${name} inline outlineStyle`)
        .toBe("");
      expect
        .soft(input?.style.outlineWidth, `${name} inline outlineWidth`)
        .toBe("");
      expect
        .soft(
          input?.style.getPropertyValue("--referral-focus-ring").toUpperCase(),
          `${name} focus ring token`,
        )
        .toBe(DEFAULT_ACCENT.toUpperCase());
    }

    const css = readFileSync(globalsCssPath, "utf8");
    expect(css).toMatch(
      /\.referral-embed-input:focus:not\(:focus-visible\)\s*\{[^}]*outline:\s*none/i,
    );
    const focusRule =
      /\.referral-embed-input:focus-visible\s*\{[^}]*outline:\s*(\d+(?:\.\d+)?px)\s+solid\s+var\(\s*--referral-focus-ring\s*,\s*(#[0-9a-fA-F]{3,6})\s*\)/i.exec(
        css,
      );
    expect(
      focusRule,
      "expected .referral-embed-input:focus-visible outline rule using --referral-focus-ring",
    ).not.toBeNull();
    expect(Number.parseFloat(focusRule![1]!)).toBeGreaterThanOrEqual(2);
    expect(focusRule![2]!.toUpperCase()).toBe(DEFAULT_ACCENT.toUpperCase());

    const ringColor = parseColor(focusRule![2]!)!;
    const surfaceBg = parseColor(theme.surface)!;
    expect(
      contrastRatio(ringColor, surfaceBg),
      "focus outline contrast against surface",
    ).toBeGreaterThanOrEqual(3);
  });
});
