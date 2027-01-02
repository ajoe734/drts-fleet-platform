// @vitest-environment jsdom
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { JSDOM } from "jsdom";
import type { ReactElement } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REALM_COLORS, STATUS_TONES } from "@drts/ui-tokens";

const repoRoot = process.cwd();
const packagesRoot = resolve(repoRoot, "packages");
const enterpriseRoot = resolve(repoRoot, "apps/enterprise-dispatch-web");
const fleetRoot = resolve(repoRoot, "apps/fleet-partner-portal-web");
const tenantRoot = resolve(repoRoot, "apps/tenant-console-web");

type Locale = "zh" | "en";

type EnterpriseGateKind =
  | "auth-required"
  | "suspended"
  | "approval-pending"
  | "approval-rejected"
  | "quota-blocked"
  | "no-supply"
  | "degraded";

const ENTERPRISE_GATE_KINDS: readonly EnterpriseGateKind[] = [
  "auth-required",
  "suspended",
  "approval-pending",
  "approval-rejected",
  "quota-blocked",
  "no-supply",
  "degraded",
];

type RgbColor = { r: number; g: number; b: number; a: number };

const GATE_ROUTES: Record<EnterpriseGateKind, string> = {
  "auth-required": "/auth-required",
  suspended: "/suspended",
  "approval-pending": "/approval-pending",
  "approval-rejected": "/approval-rejected",
  "quota-blocked": "/quota-blocked",
  "no-supply": "/no-supply",
  degraded: "/degraded",
};

function resolveSourceFile(basePath: string): string | undefined {
  return [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}/index.ts`,
    `${basePath}/index.tsx`,
  ].find((candidate) => {
    if (!existsSync(candidate)) return false;
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function createAppModuleLoader(
  appRoot: string,
  mocks: Record<string, unknown> = {},
) {
  const realRequire = createRequire(resolve(appRoot, "package.json"));
  const cache = new Map<string, unknown>();

  function load<T>(targetPath: string): T {
    const file = resolveSourceFile(targetPath);
    if (!file) {
      throw new Error(`Missing test module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file) as T;
    }
    const mod = { exports: {} as unknown };
    cache.set(file, mod.exports);
    const output = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;

    const requireLocal = (id: string): unknown => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id === "server-only" || id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(appRoot, id.slice(2)));
      if (id === "@drts/ui-web/client") {
        return load(resolve(packagesRoot, "ui-web/src/client.tsx"));
      }
      if (id === "@drts/ui-web") {
        return load(resolve(packagesRoot, "ui-web/src/index.tsx"));
      }
      if (id === "@drts/contracts") {
        return load(resolve(packagesRoot, "contracts/src/index.ts"));
      }
      if (id === "@drts/ui-tokens") {
        return load(resolve(packagesRoot, "ui-tokens/src/index.ts"));
      }
      if (id === "@drts/tenant-auth") {
        return load(resolve(packagesRoot, "tenant-auth/src/route-handlers.ts"));
      }
      if (id.startsWith("@drts/tenant-auth/")) {
        return load(
          resolve(
            packagesRoot,
            "tenant-auth/src",
            id.slice("@drts/tenant-auth/".length),
          ),
        );
      }
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return createRequire(file)(id);
    };

    new Function("require", "module", "exports", output)(
      requireLocal,
      mod,
      mod.exports,
    );
    return mod.exports as T;
  }

  const react = realRequire("react") as {
    createElement: (
      type: unknown,
      props?: Record<string, unknown> | null,
      ...children: unknown[]
    ) => unknown;
  };
  const { renderToStaticMarkup } = realRequire("react-dom/server") as {
    renderToStaticMarkup: (element: unknown) => string;
  };

  return { load, react, renderToStaticMarkup };
}

function createLinkMock(react: {
  createElement: (
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ) => unknown;
}) {
  return {
    __esModule: true,
    default: function MockLink(props: Record<string, unknown>) {
      const { href, children, ...rest } = props;
      return react.createElement(
        "a",
        { href: String(href ?? ""), ...rest },
        children,
      );
    },
  };
}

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

function parseShorthandBackground(style: CSSStyleDeclaration): RgbColor | null {
  const bgColor = parseColor(style.backgroundColor);
  if (bgColor && bgColor.a > 0) return bgColor;
  const bg = parseColor(style.background);
  if (bg && bg.a > 0) return bg;
  return null;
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

  let effectiveBg: RgbColor | null = null;
  for (const node of chain) {
    const parsed = parseShorthandBackground(node.style);
    if (parsed && parsed.a === 1) {
      effectiveBg = parsed;
      break;
    }
  }
  if (!effectiveBg) {
    throw new Error(
      `No opaque ancestor background found for <${element.tagName.toLowerCase()}> ("${element.textContent?.trim().slice(0, 40)}")`,
    );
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

  let opacity = 1;
  for (const node of chain) {
    if (node.style.opacity !== "") {
      opacity *= Number(node.style.opacity);
    }
  }

  const fgWithOpacity: RgbColor = {
    ...effectiveFg,
    a: effectiveFg.a * opacity,
  };
  const renderedFg = composite(fgWithOpacity, effectiveBg);

  return {
    fg: renderedFg,
    bg: effectiveBg,
    opacity,
    ratio: contrastRatio(renderedFg, effectiveBg),
  };
}

function mountHtml(html: string): Document {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window
    .document;
}

function findElementByExactText(
  root: ParentNode,
  selector: string,
  text: string,
): HTMLElement {
  const target = text.trim();
  const match = [...root.querySelectorAll<HTMLElement>(selector)].find(
    (el) => el.textContent?.trim() === target,
  );
  if (!match) {
    throw new Error(`Element ${selector} with text "${target}" not found`);
  }
  return match;
}

function loadEnterpriseHarness(locale: Locale) {
  const temp = createAppModuleLoader(enterpriseRoot);
  const { load, react, renderToStaticMarkup } = createAppModuleLoader(
    enterpriseRoot,
    {
      "next/link": createLinkMock(temp.react),
      "@/lib/server-locale": { getServerLocale: async () => locale },
      "@/components/enterprise-shell": {
        EnterpriseEmbedShell: (props: { children?: unknown }) =>
          temp.react.createElement("div", null, props.children),
      },
    },
  );
  const statePageMod = load<{
    EnterpriseGatePage: (props: {
      kind: EnterpriseGateKind;
    }) => Promise<unknown>;
  }>(resolve(enterpriseRoot, "components/enterprise-state-page.tsx"));
  const entKitMod = load<{
    ERow: (props: {
      t: unknown;
      k: unknown;
      v: unknown;
      mono?: boolean;
      strong?: boolean;
      last?: boolean;
    }) => unknown;
  }>(resolve(enterpriseRoot, "components/ent-kit.tsx"));
  const themeMod = load<{
    enterpriseTheme: {
      bg: string;
      ink: string;
      surface: string;
      surfaceLo: string;
    };
    enterpriseThemeCompact: {
      bg: string;
      ink: string;
      surface: string;
      surfaceLo: string;
    };
    buildEnt: (opts?: { dark?: boolean; density?: "comfy" | "compact" }) => {
      bg: string;
      ink: string;
      surface: string;
      surfaceLo: string;
      mono: string;
      primary: string;
    };
  }>(resolve(enterpriseRoot, "lib/enterprise-theme.ts"));
  const routeConfigMod = load<{
    getEnterpriseGate: (
      kind: EnterpriseGateKind,
      loc: Locale,
    ) => {
      title: string;
      details: Array<{ k: string; v: string }>;
      actions: Array<{ label: string; href: string }>;
    };
  }>(resolve(enterpriseRoot, "lib/enterprise-route-config.ts"));
  const translationsMod = load<{
    t: (
      key: string,
      params?: Record<string, string | number>,
      loc?: Locale,
    ) => string;
  }>(resolve(enterpriseRoot, "lib/translations.ts"));
  const fixturesMod = load<{
    enterpriseTenant: { supportPhone: string };
  }>(resolve(enterpriseRoot, "lib/enterprise-fixtures.ts"));

  return {
    react,
    renderToStaticMarkup,
    ...statePageMod,
    ...entKitMod,
    ...themeMod,
    ...routeConfigMod,
    translate: translationsMod.t,
    enterpriseTenant: fixturesMod.enterpriseTenant,
  };
}

function loadFleetLoginHarness(locale: Locale) {
  const { load, react, renderToStaticMarkup } = createAppModuleLoader(
    fleetRoot,
    {
      "next/navigation": { redirect: vi.fn() },
      "@/lib/server-locale": { getServerLocale: async () => locale },
    },
  );
  const pageMod = load<{
    default: (props: {
      searchParams?: Promise<{
        redirect_uri?: string;
        error?: string;
        session?: string;
      }>;
    }) => Promise<unknown>;
  }>(resolve(fleetRoot, "app/login/page.tsx"));
  const translationsMod = load<{
    t: (key: string, loc?: Locale) => string;
  }>(resolve(fleetRoot, "lib/translations.ts"));
  return {
    react,
    renderToStaticMarkup,
    FleetLoginPage: pageMod.default,
    translateFleet: translationsMod.t,
  };
}

function loadTenantLoginHarness(locale: Locale) {
  const { load, react, renderToStaticMarkup } = createAppModuleLoader(
    tenantRoot,
    {
      "next/navigation": { redirect: vi.fn() },
      "@/lib/server-locale": { getServerLocale: async () => locale },
      "@/lib/api-client": { getTenantSession: async () => null },
    },
  );
  const pageMod = load<{
    default: (props: {
      searchParams?: Promise<{
        redirect_uri?: string;
        return_url?: string;
        error?: string;
        message?: string;
      }>;
    }) => Promise<unknown>;
  }>(resolve(tenantRoot, "app/login/page.tsx"));
  const translationsMod = load<{
    t: (key: string, loc?: Locale) => string;
  }>(resolve(tenantRoot, "lib/translations.ts"));
  return {
    react,
    renderToStaticMarkup,
    TenantLoginPage: pageMod.default,
    ForgotPasswordPage: load<{ default: () => Promise<ReactElement> }>(
      resolve(tenantRoot, "app/forgot-password/page.tsx"),
    ).default,
    translateTenant: translationsMod.t,
  };
}

describe("SR-LIVE-GLOBAL-UX-20261007-DEV-5: public page narrow-screen wrap, contrast, and keyboard focus", () => {
  describe("Enterprise Dispatch gate pages", () => {
    for (const locale of ["en", "zh"] as const) {
      for (const kind of ENTERPRISE_GATE_KINDS) {
        it(`${kind} (${locale}): button row wraps cleanly without forcing min-width overflow and text contrast >= 4.5:1`, async () => {
          const h = loadEnterpriseHarness(locale);
          const gate = h.getEnterpriseGate(kind, locale);
          const el = await h.EnterpriseGatePage({ kind });
          const wrapped = h.react.createElement(
            "div",
            {
              style: {
                background: h.enterpriseTheme.bg,
                color: h.enterpriseTheme.ink,
              },
            },
            el,
          );
          const doc = mountHtml(h.renderToStaticMarkup(wrapped));

          const buttons = gate.actions.map((action) =>
            findElementByExactText(doc, "a", action.label),
          );
          expect(buttons.length).toBeGreaterThanOrEqual(2);
          const buttonRow = buttons[0]!.parentElement as HTMLElement;
          expect.soft(buttonRow.style.display).toBe("flex");
          expect.soft(buttonRow.style.flexWrap).toBe("wrap");

          for (const btn of buttons) {
            expect.soft(btn.style.width).not.toBe("100%");
            expect.soft(btn.style.whiteSpace).not.toBe("nowrap");
            expect.soft(btn.style.flexShrink).not.toBe("0");
            expect.soft(btn.style.minWidth).toBe("0px");
            expect.soft(btn.style.maxWidth).toBe("100%");
            // Ensure flex-basis allows two buttons to wrap inside a 320px inner card width at 390px viewport.
            expect
              .soft(Number.parseFloat(btn.style.flexBasis))
              .toBeGreaterThan(0);
            expect
              .soft(Number.parseFloat(btn.style.flexBasis) * buttons.length)
              .toBeGreaterThan(320);
          }

          for (const detail of gate.details) {
            const keyEl = findElementByExactText(doc, "span", detail.k);
            const keyContrast = resolveEffectiveColors(keyEl);
            expect
              .soft(
                keyContrast.ratio,
                `ERow label "${detail.k}" contrast ${keyContrast.ratio.toFixed(2)}:1`,
              )
              .toBeGreaterThanOrEqual(4.5);
          }

          const supportText = h.translate(
            "state.supportLine",
            { phone: h.enterpriseTenant.supportPhone },
            locale,
          );
          const supportEl = findElementByExactText(doc, "span", supportText);
          const supportContrast = resolveEffectiveColors(supportEl);
          expect
            .soft(
              supportContrast.ratio,
              `support line contrast ${supportContrast.ratio.toFixed(2)}:1`,
            )
            .toBeGreaterThanOrEqual(4.5);

          const routeEl = findElementByExactText(
            doc,
            "span",
            GATE_ROUTES[kind],
          );
          const routeContrast = resolveEffectiveColors(routeEl);
          expect
            .soft(
              routeContrast.ratio,
              `route text "${GATE_ROUTES[kind]}" contrast ${routeContrast.ratio.toFixed(2)}:1`,
            )
            .toBeGreaterThanOrEqual(4.5);
        });
      }
    }

    it("ERow preserves mono/strong/last styling and meets >= 4.5:1 across light, compact, and dark themes", () => {
      const h = loadEnterpriseHarness("zh");
      const themes = [
        { name: "light", t: h.enterpriseTheme },
        { name: "compact", t: h.enterpriseThemeCompact },
        { name: "dark", t: h.buildEnt({ dark: true }) },
      ];

      for (const { name, t } of themes) {
        for (const bg of [t.surface, t.surfaceLo]) {
          const markup = h.renderToStaticMarkup(
            h.react.createElement(
              "div",
              { style: { background: bg } },
              h.react.createElement(h.ERow, {
                t,
                k: "標籤",
                v: "EB-123456",
                mono: true,
                strong: false,
                last: false,
              }),
              h.react.createElement(h.ERow, {
                t,
                k: "合計",
                v: "NT$ 1,200",
                mono: false,
                strong: true,
                last: true,
              }),
            ),
          );
          const doc = mountHtml(markup);
          const rows = [...doc.querySelectorAll<HTMLElement>("div > div")];
          expect(rows).toHaveLength(2);

          const firstKey = rows[0]!.children[0] as HTMLElement;
          const firstVal = rows[0]!.children[1] as HTMLElement;
          const secondKey = rows[1]!.children[0] as HTMLElement;
          const secondVal = rows[1]!.children[1] as HTMLElement;

          expect(
            resolveEffectiveColors(firstKey).ratio,
            `ERow ${name} on ${bg} label`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            resolveEffectiveColors(firstVal).ratio,
            `ERow ${name} on ${bg} value`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            resolveEffectiveColors(secondKey).ratio,
            `ERow ${name} on ${bg} strong label`,
          ).toBeGreaterThanOrEqual(4.5);

          expect(firstVal.style.fontFamily).toContain("JetBrains Mono");
          expect(secondVal.style.fontWeight).toBe("700");
          expect(rows[0]!.style.borderBottomStyle).toBe("solid");
          expect(rows[1]!.style.borderBottomStyle).toBe("none");
        }
      }
    });
  });

  describe("Fleet Partner Portal /login", () => {
    for (const locale of ["zh", "en"] as const) {
      it(`(${locale}): button, opacity-adjusted divider, and security note contrast >= 4.5:1 with unchanged form contract`, async () => {
        const h = loadFleetLoginHarness(locale);
        const element = await h.FleetLoginPage({
          searchParams: Promise.resolve({ redirect_uri: "/drivers" }),
        });
        const doc = mountHtml(h.renderToStaticMarkup(element));

        const googleLabel = h.translateFleet("login.google", locale);
        const googleBtn = findElementByExactText(
          doc,
          'button[type="submit"]',
          googleLabel,
        );
        const btnContrast = resolveEffectiveColors(googleBtn);
        expect(
          btnContrast.ratio,
          `fleet button contrast ${btnContrast.ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);

        const dividerLabel = h.translateFleet("login.password.divider", locale);
        const dividerEl = findElementByExactText(doc, "p", dividerLabel);
        const dividerContrast = resolveEffectiveColors(dividerEl);
        expect(dividerContrast.opacity).toBeCloseTo(0.7, 2);
        expect(
          dividerContrast.ratio,
          `fleet divider contrast @0.7 ${dividerContrast.ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);

        const securityLabel = h.translateFleet("login.securityNote", locale);
        const securityEl = findElementByExactText(doc, "p", securityLabel);
        const securityContrast = resolveEffectiveColors(securityEl);
        expect(
          securityContrast.ratio,
          `fleet security note contrast ${securityContrast.ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);

        const oidcForm = doc.querySelector<HTMLFormElement>(
          'form[action="/api/auth/login"]',
        );
        expect(oidcForm).not.toBeNull();
        expect(oidcForm?.getAttribute("method")?.toUpperCase()).toBe("GET");
        expect(
          oidcForm?.querySelector<HTMLInputElement>(
            'input[type="hidden"][name="redirect_uri"]',
          )?.value,
        ).toBe("/drivers");
        expect(doc.querySelector('a[href="/forgot-password"]')).not.toBeNull();
        expect(doc.body.textContent).toContain(
          h.translateFleet("login.title", locale),
        );
        expect(doc.body.textContent).toContain(
          h.translateFleet("login.subtitle", locale),
        );
      });
    }
  });

  describe("Tenant Console /login", () => {
    for (const locale of ["zh", "en"] as const) {
      it(`(${locale}): tenant_id input keeps visible keyboard focus outline without inline override and preserves form contract`, async () => {
        const h = loadTenantLoginHarness(locale);
        const element = await h.TenantLoginPage({
          searchParams: Promise.resolve({ redirect_uri: "/bookings" }),
        });
        const doc = mountHtml(h.renderToStaticMarkup(element));

        const input = doc.querySelector<HTMLInputElement>(
          'input#tenant_id[name="tenant_id"][type="text"]',
        );
        expect(input).not.toBeNull();
        expect(input?.style.outline).toBe("");
        expect(input?.style.outlineStyle).toBe("");
        expect(input?.style.outlineWidth).toBe("");

        const cssText = [...doc.querySelectorAll("style")]
          .map((el) => el.textContent ?? "")
          .join("\n");
        const focusMatch =
          /#tenant_id:focus-visible\s*\{[^}]*outline:\s*(\d+(?:\.\d+)?px)\s+solid\s+(#[0-9a-fA-F]{3,6})/i.exec(
            cssText,
          );
        expect(
          focusMatch,
          "expected #tenant_id:focus-visible solid outline rule",
        ).not.toBeNull();
        expect(Number.parseFloat(focusMatch![1]!)).toBeGreaterThanOrEqual(2);

        const outlineColor = parseColor(focusMatch![2]!);
        expect(outlineColor).not.toBeNull();
        expect(focusMatch![2]!.toUpperCase()).toBe(
          REALM_COLORS.tenant.dark.fg.toUpperCase(),
        );
        for (const surfaceBg of ["#141B2B", "#0B1220"]) {
          const parsedBg = parseColor(surfaceBg)!;
          expect(
            contrastRatio(outlineColor!, parsedBg),
            `focus outline contrast on ${surfaceBg}`,
          ).toBeGreaterThanOrEqual(3);
        }

        const oidcForm = doc.querySelector<HTMLFormElement>(
          'form[action="/api/auth/tenant/login"]',
        );
        expect(oidcForm).not.toBeNull();
        expect(oidcForm?.getAttribute("method")?.toUpperCase()).toBe("GET");
        expect(
          oidcForm?.querySelector<HTMLInputElement>(
            'input[type="hidden"][name="redirect_uri"]',
          )?.value,
        ).toBe("/bookings");
        expect(doc.querySelector('a[href="/forgot-password"]')).not.toBeNull();
        expect(doc.body.textContent).toContain(
          h.translateTenant("login.title", locale),
        );
        expect(doc.body.textContent).toContain(
          h.translateTenant("login.submit", locale),
        );
        expect(doc.body.textContent).toContain(
          h.translateTenant("login.tenantIdLabel", locale),
        );
      });
    }
  });
});

describe("SR-LIVE-GLOBAL-UX-20261007-DEV-11 portal text contrast", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  for (const locale of ["zh", "en"] as const) {
    it(`uses readable tenant copy and a visible return link (${locale})`, async () => {
      const h = loadTenantLoginHarness(locale);
      const login = mountHtml(
        h.renderToStaticMarkup(await h.TenantLoginPage({})),
      );
      const note = findElementByExactText(
        login,
        "p",
        h.translateTenant("login.securityNote", locale),
      );
      const forgot = mountHtml(
        h.renderToStaticMarkup(await h.ForgotPasswordPage()),
      );
      const back = findElementByExactText(
        forgot,
        'a[href="/login"]',
        h.translateTenant("passwordSetup.backToLogin", locale),
      );
      for (const el of [note, back])
        expect(resolveEffectiveColors(el).ratio).toBeGreaterThanOrEqual(4.5);
    });

    for (const [portal, root, route, href, key] of [
      [
        "fleet",
        fleetRoot,
        "forgot-password",
        "/login",
        "passwordSetup.backToLogin",
      ],
      [
        "fleet",
        fleetRoot,
        "account/security/totp",
        "/account/security",
        "accountSecurity.title",
      ],
      [
        "tenant",
        tenantRoot,
        "account/security/totp",
        "/account/security",
        "accountSecurity.title",
      ],
    ] as const) {
      it(`keeps the ${portal} ${route} return link readable (${locale})`, async () => {
        // Only provide the signed-in page boundary. Never start an enrollment.
        const { load, renderToStaticMarkup } = createAppModuleLoader(root, {
          "@/lib/server-locale": { getServerLocale: async () => locale },
          "@/lib/api-client": { getTenantSession: async () => ({}) },
          "next/headers": {
            cookies: async () => ({
              get: (name: string) =>
                name === "drts_session" ? { value: "fixture" } : undefined,
            }),
          },
          "next/navigation": {
            redirect: () => {
              throw new Error("unexpected redirect");
            },
          },
        });
        const { default: Page } = load<{
          default: () => Promise<ReactElement>;
        }>(resolve(root, "app", route, "page.tsx"));
        const { t } = load<{ t: (key: string, loc: Locale) => string }>(
          resolve(root, "lib/translations.ts"),
        );
        const doc = mountHtml(renderToStaticMarkup(await Page()));
        const back = findElementByExactText(
          doc,
          `a[href="${href}"]`,
          t(key, locale),
        );
        expect(resolveEffectiveColors(back).ratio).toBeGreaterThanOrEqual(4.5);
      });
    }

    it(`renders a readable healthy label after the health response (${locale})`, async () => {
      const h = loadEnterpriseHarness(locale);
      const { load, react } = createAppModuleLoader(enterpriseRoot, {
        "next/link": createLinkMock(h.react),
        "next/navigation": { usePathname: () => "/auth-required" },
        "@/lib/i18n": {
          useTranslation: () => ({
            locale,
            t: (key: string) => h.translate(key, undefined, locale),
          }),
        },
      });
      const { EnterpriseShell } = load<{ EnterpriseShell: unknown }>(
        resolve(enterpriseRoot, "components/enterprise-shell.tsx"),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ status: "healthy" })),
      );
      const page = render(
        react.createElement(EnterpriseShell, {}) as ReactElement,
      );
      const label = await page.findByText(
        h.translate("shell.health.healthy", undefined, locale),
      );
      const chip = label.parentElement!;
      expect(chip.getAttribute("aria-label")).toBe(label.textContent);
      // The header is translucent. The chip must provide its own opaque surface.
      expect(parseShorthandBackground(chip.style)?.a).toBe(1);
      expect(resolveEffectiveColors(label).ratio).toBeGreaterThanOrEqual(4.5);
    });

    for (const mode of ["dark", "light"] as const) {
      it(`keeps both toggle labels and the login failure readable on a ${mode} card (${locale})`, async () => {
        const dark = mode === "dark";
        const root = dark ? tenantRoot : enterpriseRoot;
        const { load } = createAppModuleLoader(root, {
          "next/navigation": { redirect: vi.fn() },
          "next/headers": { cookies: async () => ({ get: () => undefined }) },
          "@/lib/server-locale": { getServerLocale: async () => locale },
          "@/lib/api-client": { getTenantSession: async () => null },
          "@/lib/enterprise-session.server": {
            verifyEnterpriseTenantSession: async () => ({ session: null }),
          },
        });
        const { default: Login } = load<{
          default: (props: object) => Promise<ReactElement>;
        }>(resolve(root, "app/login/page.tsx"));
        const { buildPortalAuthMessages } = load<{
          buildPortalAuthMessages: (l: Locale) => {
            verificationToggleShow: string;
            verificationToggleHide: string;
            genericError: string;
          };
        }>(resolve(root, "lib/portal-auth-messages.ts"));
        const m = buildPortalAuthMessages(locale);
        const post = vi.fn(async () => Response.json({}, { status: 401 }));
        vi.stubGlobal("fetch", post);
        const page = render(await Login({}));
        const button = page.getByRole("button", {
          name: m.verificationToggleShow,
        });
        expect(button.style.color).toBe("inherit");
        expect(resolveEffectiveColors(button).ratio).toBeGreaterThanOrEqual(
          4.5,
        );
        fireEvent.click(button);
        expect(button.getAttribute("aria-expanded")).toBe("true");
        expect(button.textContent).toBe(m.verificationToggleHide);
        expect(resolveEffectiveColors(button).ratio).toBeGreaterThanOrEqual(
          4.5,
        );
        fireEvent.click(button);
        fireEvent.submit(button.closest("form")!);
        const alert = await page.findByRole("alert");
        expect(post).toHaveBeenCalledOnce();
        expect(alert.textContent).toBe(m.genericError);
        expect(alert.getAttribute("aria-live")).toBe("polite");
        expect(button.getAttribute("aria-expanded")).toBe("true");
        expect(parseColor(alert.style.color)).toEqual(
          parseColor(STATUS_TONES.danger[mode].fg),
        );
        expect(resolveEffectiveColors(alert).ratio).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
