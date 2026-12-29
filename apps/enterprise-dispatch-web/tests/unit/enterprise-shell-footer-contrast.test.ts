// @vitest-environment node
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as sharedApi from "@drts/api-client";
import * as contracts from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";
import { resolve } from "node:path";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";
import type { EnterpriseShellSessionContext } from "@/lib/api-client";
import * as enterpriseThemeModule from "@/lib/enterprise-theme";
import { buildEnt, type EntTheme } from "@/lib/enterprise-theme";

const APP_ROOT = resolve(__dirname, "../..");
const TENANT_NAME = "星辰精密工業";
const WCAG_AA_MIN_CONTRAST = 4.5;

function parseCssColor(raw: string): [number, number, number] {
  const value = raw.trim();
  const hex3 = /^#([0-9a-f]{3})$/i.exec(value);
  if (hex3?.[1]) {
    const [r, g, b] = hex3[1].split("").map((ch) => parseInt(ch + ch, 16));
    return [r!, g!, b!];
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex6?.[1]) {
    const h = hex6[1];
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ];
  }
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(value);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  throw new Error(`Unsupported CSS color value: "${raw}"`);
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linearize = (channel: number) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(parseCssColor(fg));
  const l2 = relativeLuminance(parseCssColor(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function normalizeColor(raw: string): string {
  const [r, g, b] = parseCssColor(raw);
  return `#${[r, g, b]
    .map((c) => c.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
}

function parseInlineStyle(styleAttr: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const decl of styleAttr.split(";")) {
    const idx = decl.indexOf(":");
    if (idx === -1) continue;
    const key = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function extractTagStyle(tagHtml: string): Record<string, string> {
  const match = /\bstyle="([^"]*)"/i.exec(tagHtml);
  if (!match?.[1]) {
    throw new Error(`Missing style attribute on tag: ${tagHtml}`);
  }
  return parseInlineStyle(match[1]);
}

function createLoader(options?: { dark?: boolean; pathname?: string }) {
  const dark = options?.dark ?? false;
  const pathname = options?.pathname ?? "/";
  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": sharedApi,
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "next/navigation": {
      usePathname: () => pathname,
      useRouter: () => ({ refresh: () => undefined }),
    },
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        ...rest
      }: {
        href: string;
        children?: React.ReactNode;
        [key: string]: unknown;
      }) => React.createElement("a", { href, ...rest }, children),
    },
  };
  if (dark) {
    mocks["@/lib/enterprise-theme"] = {
      ...enterpriseThemeModule,
      enterpriseTheme: buildEnt({ dark: true }),
    };
  }
  return createUiModuleLoader(APP_ROOT, mocks);
}

function renderWithLanguage(
  loadUi: ReturnType<typeof createLoader>,
  locale: "zh" | "en",
  element: React.ReactElement,
): string {
  const { LanguageProvider } = loadUi<typeof import("@/lib/i18n")>(
    resolve(APP_ROOT, "lib/i18n.tsx"),
  );
  return renderToStaticMarkup(
    React.createElement(LanguageProvider, {
      defaultLocale: locale,
      children: element,
    }),
  );
}

function createAuthenticatedSession(
  tenantName: string,
): EnterpriseShellSessionContext {
  return {
    status: "authenticated",
    tenantId: "tenant-contrast-01",
    tenantName,
    userName: "測試人員",
    userRole: "tenant_admin",
    quota: {
      status: "unavailable",
      usedRides: null,
      limitRides: null,
      periodKey: null,
      source: "none",
    },
  };
}

function extractShellFooterMetrics(html: string) {
  const shellTagMatch = /<div\b[^>]*data-testid="enterprise-shell"[^>]*>/i.exec(
    html,
  );
  if (!shellTagMatch) {
    throw new Error("Could not find enterprise-shell container in markup");
  }
  const shellStyle = extractTagStyle(shellTagMatch[0]);
  const shellBackground = shellStyle["background"];
  if (!shellBackground) {
    throw new Error(
      `Missing background style on enterprise-shell: ${shellTagMatch[0]}`,
    );
  }

  const footerMatch = /(<footer\b[^>]*>)([\s\S]*?)<\/footer>/i.exec(html);
  if (!footerMatch?.[1] || footerMatch[2] === undefined) {
    throw new Error("Could not find <footer> element in rendered markup");
  }
  const footerOpenTag = footerMatch[1];
  const footerInner = footerMatch[2];
  const footerStyle = extractTagStyle(footerOpenTag);
  const linkCount = (footerInner.match(/<a\b/gi) ?? []).length;

  const spanMatches = [
    ...footerInner.matchAll(/<span(?:\s[^>]*)?>([\s\S]*?)<\/span>/gi),
  ];
  const lines = spanMatches.map((m) => {
    const fullSpan = m[0];
    const openTag = fullSpan.slice(0, fullSpan.indexOf(">") + 1);
    const hasStyle = /\bstyle="/i.test(openTag);
    const spanStyle = hasStyle ? extractTagStyle(openTag) : {};
    const effectiveColor = spanStyle["color"] ?? footerStyle["color"];
    if (!effectiveColor) {
      throw new Error(`Missing effective color for footer line: ${fullSpan}`);
    }
    return {
      text: (m[1] ?? "").trim(),
      color: normalizeColor(effectiveColor),
      contrast: contrastRatio(effectiveColor, shellBackground),
    };
  });

  return {
    shellBackground: normalizeColor(shellBackground),
    footerStyle,
    linkCount,
    lines,
  };
}

function extractEmbedBadgeMetrics(html: string) {
  const badgeMatch =
    /(<div\b[^>]*>)([\s\S]*?<span\b[^>]*>webview<\/span>[\s\S]*?)<\/div>/i.exec(
      html,
    );
  if (!badgeMatch?.[1] || badgeMatch[2] === undefined) {
    throw new Error(
      "Could not find EnterpriseEmbedShell webview badge in rendered markup",
    );
  }
  // Ensure we match the innermost div opening tag directly enclosing the badge spans.
  const allOpenDivs = [...badgeMatch[0].matchAll(/<div\b[^>]*>/gi)];
  const innermostOpenTag = allOpenDivs[allOpenDivs.length - 1]![0];
  const innermostStart = badgeMatch[0].lastIndexOf(innermostOpenTag);
  const innermostInner = badgeMatch[0].slice(
    innermostStart + innermostOpenTag.length,
    badgeMatch[0].lastIndexOf("</div>"),
  );

  const badgeStyle = extractTagStyle(innermostOpenTag);
  const badgeBackground = badgeStyle["background"];
  if (!badgeBackground) {
    throw new Error(
      `Missing background style on embed webview badge: ${innermostOpenTag}`,
    );
  }

  const spanMatches = [
    ...innermostInner.matchAll(/<span(?:\s[^>]*)?>([\s\S]*?)<\/span>/gi),
  ];
  const spans = spanMatches.map((m) => {
    const fullSpan = m[0];
    const openTag = fullSpan.slice(0, fullSpan.indexOf(">") + 1);
    const hasStyle = /\bstyle="/i.test(openTag);
    const spanStyle = hasStyle ? extractTagStyle(openTag) : {};
    const effectiveColor = spanStyle["color"] ?? badgeStyle["color"] ?? null;
    return {
      text: (m[1] ?? "").trim(),
      style: spanStyle,
      color: effectiveColor ? normalizeColor(effectiveColor) : null,
      contrast: effectiveColor
        ? contrastRatio(effectiveColor, badgeBackground)
        : null,
    };
  });

  return {
    badgeBackground: normalizeColor(badgeBackground),
    badgeStyle,
    spans,
  };
}

function assertFooterContrast(
  label: string,
  metrics: ReturnType<typeof extractShellFooterMetrics>,
  theme: EntTheme,
  expectedLines: [string, string],
) {
  expect(metrics.shellBackground, `${label} shell background`).toBe(
    normalizeColor(theme.bg),
  );
  expect(metrics.footerStyle["display"], `${label} footer display`).toBe(
    "flex",
  );
  expect(
    metrics.footerStyle["justify-content"],
    `${label} footer justify-content`,
  ).toBe("space-between");
  expect(metrics.footerStyle["font-size"], `${label} footer font-size`).toBe(
    "11px",
  );
  expect(metrics.linkCount, `${label} footer link count`).toBe(0);
  expect(metrics.lines, `${label} footer line count`).toHaveLength(2);

  for (const [idx, expectedText] of expectedLines.entries()) {
    const line = metrics.lines[idx]!;
    expect(line.text, `${label} footer line ${idx + 1} copy`).toBe(
      expectedText,
    );
    expect
      .soft(
        line.contrast,
        `${label} footer line ${idx + 1} (${line.color} on ${metrics.shellBackground}) = ${line.contrast.toFixed(2)}:1`,
      )
      .toBeGreaterThanOrEqual(WCAG_AA_MIN_CONTRAST);
    expect
      .soft(line.color, `${label} footer line ${idx + 1} should use theme.ink2`)
      .toBe(normalizeColor(theme.ink2));
  }
}

describe("DEV-FIX-251C2C0656881E8F enterprise-shell contrast", () => {
  it("renders light theme EnterpriseShell footer lines with >= 4.5:1 contrast using ink2 in zh and en", () => {
    const theme = buildEnt({ dark: false });
    const loadUi = createLoader({ dark: false });
    const { EnterpriseShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const zhHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: createAuthenticatedSession(TENANT_NAME),
        children: "body",
      }),
    );
    assertFooterContrast("light/zh", extractShellFooterMetrics(zhHtml), theme, [
      `© 2026 ${TENANT_NAME} · 企業派車前台`,
      "接送服務由 智慧運輸科技 DRTS 營運",
    ]);

    const enHtml = renderWithLanguage(
      loadUi,
      "en",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: createAuthenticatedSession(TENANT_NAME),
        children: "body",
      }),
    );
    assertFooterContrast("light/en", extractShellFooterMetrics(enHtml), theme, [
      `© 2026 ${TENANT_NAME} · Enterprise dispatch portal`,
      "Dispatch service operated by Smart Mobility Technology DRTS",
    ]);
  });

  it("renders dark theme EnterpriseShell footer lines with >= 4.5:1 contrast using ink2", () => {
    const theme = buildEnt({ dark: true });
    const loadUi = createLoader({ dark: true });
    const { EnterpriseShell } = loadUi<
      typeof import("@/components/enterprise-shell")
    >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

    const zhHtml = renderWithLanguage(
      loadUi,
      "zh",
      React.createElement(EnterpriseShell, {
        env: "dev",
        sessionContext: createAuthenticatedSession(TENANT_NAME),
        children: "body",
      }),
    );
    assertFooterContrast("dark/zh", extractShellFooterMetrics(zhHtml), theme, [
      `© 2026 ${TENANT_NAME} · 企業派車前台`,
      "接送服務由 智慧運輸科技 DRTS 營運",
    ]);
  });

  it("renders EnterpriseEmbedShell webview status text with >= 4.5:1 contrast while keeping the neutral dot decorative", () => {
    const cases: Array<{
      label: string;
      dark: boolean;
      locale: "zh" | "en";
      expectedStatus: string;
    }> = [
      {
        label: "light/zh",
        dark: false,
        locale: "zh",
        expectedStatus: `· 內嵌於 ${TENANT_NAME} app`,
      },
      {
        label: "light/en",
        dark: false,
        locale: "en",
        expectedStatus: `embedded in ${TENANT_NAME} app`,
      },
      {
        label: "dark/zh",
        dark: true,
        locale: "zh",
        expectedStatus: `· 內嵌於 ${TENANT_NAME} app`,
      },
      {
        label: "dark/en",
        dark: true,
        locale: "en",
        expectedStatus: `embedded in ${TENANT_NAME} app`,
      },
    ];

    for (const c of cases) {
      const theme = buildEnt({ dark: c.dark });
      const loadUi = createLoader({ dark: c.dark });
      const { EnterpriseEmbedShell } = loadUi<
        typeof import("@/components/enterprise-shell")
      >(resolve(APP_ROOT, "components/enterprise-shell.tsx"));

      const html = renderWithLanguage(
        loadUi,
        c.locale,
        React.createElement(EnterpriseEmbedShell, {
          tenantName: TENANT_NAME,
          state: "neutral",
          children: "embed",
        }),
      );
      const badge = extractEmbedBadgeMetrics(html);

      expect(badge.badgeBackground, `${c.label} badge background`).toBe(
        normalizeColor(theme.surface),
      );
      expect(badge.spans, `${c.label} badge span count`).toHaveLength(3);

      const [dotSpan, webviewSpan, statusSpan] = badge.spans as [
        (typeof badge.spans)[number],
        (typeof badge.spans)[number],
        (typeof badge.spans)[number],
      ];

      // Neutral status dot (line 654) is a pure non-text decorative indicator.
      expect(dotSpan.text, `${c.label} dot span should be empty`).toBe("");
      expect(dotSpan.style["width"], `${c.label} dot width`).toBe("6px");
      expect(dotSpan.style["height"], `${c.label} dot height`).toBe("6px");
      expect(
        normalizeColor(dotSpan.style["background"]!),
        `${c.label} neutral dot retains theme.faint`,
      ).toBe(normalizeColor(theme.faint));

      expect(webviewSpan.text, `${c.label} webview label`).toBe("webview");
      expect
        .soft(
          webviewSpan.contrast,
          `${c.label} webview label (${webviewSpan.color} on ${badge.badgeBackground})`,
        )
        .toBeGreaterThanOrEqual(WCAG_AA_MIN_CONTRAST);

      expect(statusSpan.text, `${c.label} embed status copy`).toBe(
        c.expectedStatus,
      );
      expect
        .soft(
          statusSpan.contrast,
          `${c.label} embed status (${statusSpan.color} on ${badge.badgeBackground}) = ${statusSpan.contrast?.toFixed(2)}:1`,
        )
        .toBeGreaterThanOrEqual(WCAG_AA_MIN_CONTRAST);
    }
  });

  it("keeps buildEnt faint tokens unchanged and confirms light muted is below 4.5:1 on bg", () => {
    const light = buildEnt({ dark: false });
    const dark = buildEnt({ dark: true });

    expect(light.faint).toBe("#9AA3B4");
    expect(dark.faint).toBe("#697388");
    expect(contrastRatio(light.muted, light.bg)).toBeLessThan(
      WCAG_AA_MIN_CONTRAST,
    );
    expect(contrastRatio(light.ink2, light.bg)).toBeGreaterThanOrEqual(
      WCAG_AA_MIN_CONTRAST,
    );
    expect(contrastRatio(dark.ink2, dark.bg)).toBeGreaterThanOrEqual(
      WCAG_AA_MIN_CONTRAST,
    );
  });
});
