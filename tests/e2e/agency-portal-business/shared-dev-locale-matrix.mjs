// Extends the existing shared-agency locale probe with the remaining 11-path
// matrix gaps from the original manual §3.2-§3.4: the 8 authenticated entries
// not yet covered by shared-dev-locale.mjs (applicable-state + 360/768 narrow
// width), illegal-cookie fallback, cross-tab persistence, post-logout
// persistence, pager query preservation and invite-token query preservation.
// Runs inside the same shared Cloud Run probe/session as shared-dev-locale.mjs;
// no new deployment, mock, seeded data or second test service.
/* global document, getComputedStyle, innerWidth */
import { api, check, visit } from "./shared-dev-trip-record.mjs";
import { language } from "./shared-dev-locale.mjs";

export const MATRIX_COPY = {
  en: {
    lang: "en",
    home: "Home",
    drivers: "Driver Qualifications & Expiry",
    vehicles: "Vehicle Qualifications & Expiry",
    complaints: "Monthly Complaint Statistics",
    dailyDispatch: "Daily Dispatch Report",
    operations: "Six-Month Operations Summary",
    tripRecords: "Trip Records",
    tripExports: "Controlled Exports",
    inviteTitle: "Accept Agency Account Invitation",
    inviteCta: "Accept invitation with Google",
  },
  zh: {
    lang: "zh-Hant",
    home: "首頁",
    drivers: "駕駛資格與到期",
    vehicles: "車輛資格與到期",
    complaints: "投訴月統計",
    dailyDispatch: "每日派遣報表",
    operations: "六個月營運統計",
    tripRecords: "行程紀錄",
    tripExports: "受控匯出",
    inviteTitle: "接受機關帳號邀請",
    inviteCta: "以 Google 帳號接受邀請",
  },
};

// The 8 authenticated entries from the original manual's 11-path table that
// shared-dev-locale.mjs does not already cover with a bilingual heading
// check (#1 /login, #2 /invite and #10 /trip-records/[recordId] are already
// covered there). Order matches the manual's #3-#11 numbering minus #10.
export const AUTHENTICATED_PATHS = [
  { key: "home", path: "/", titleKey: "home" },
  { key: "drivers", path: "/qualifications/drivers", titleKey: "drivers" },
  { key: "vehicles", path: "/qualifications/vehicles", titleKey: "vehicles" },
  { key: "complaints", path: "/reports/complaints", titleKey: "complaints" },
  {
    key: "dailyDispatch",
    path: "/reports/daily-dispatch",
    titleKey: "dailyDispatch",
  },
  { key: "operations", path: "/reports/operations", titleKey: "operations" },
  { key: "tripRecords", path: "/trip-records", titleKey: "tripRecords" },
  {
    key: "tripExports",
    path: "/trip-records/exports",
    titleKey: "tripExports",
  },
];

// #3-#11 "applicable" state: the page loads under the bound session and the
// bilingual heading renders for the given locale (reuses shared-dev-locale.mjs
// language(), which already asserts <html lang> and route/query preservation).
// This is the normal/happy-path shell only: this probe does not yet have a
// live-data-independent way to force each of these 8 pages into its own
// empty/error state (unlike /reports/operations's query-validation 400s,
// already covered by shared-dev-locale.mjs's rejection()), so that gap is
// named explicitly here rather than implied as covered.
export async function pathApplicable(page, cfg, entry, locale, expectImpl) {
  await visit(page, entry.path, cfg);
  await language(page, locale, MATRIX_COPY[locale][entry.titleKey], expectImpl);
  return {
    path: entry.path,
    locale,
    status: "applicable",
    coverageGaps: ["empty", "error"],
  };
}

// Real Tab-order keyboard focus, not just a bounding-box: focus the element,
// Tab away and back, then read the actual post-focus DOM state. Mirrors the
// existing /login,/invite viewportAndFocus() check in shared-dev-locale.mjs.
async function focusedVisibleInBounds(page, locator) {
  await locator.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return {
      focused: document.activeElement === element,
      outlineVisible:
        (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
        (style.boxShadow && style.boxShadow !== "none"),
      inBounds: bounds.left >= 0 && bounds.right <= innerWidth + 1,
    };
  });
}

// §3.3 narrow viewport + keyboard focus: the page itself must not scroll
// horizontally, and the language switch (and, for authenticated shell pages,
// the logout button) must stay reachable by keyboard and visibly focused at
// the given width, not merely present somewhere in the DOM.
export async function narrowShellViewport(
  page,
  width,
  { requireLogout = false } = {},
) {
  await page.setViewportSize({ width, height: 900 });
  const noHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= innerWidth + 1,
  );
  check(noHorizontalOverflow, "page-horizontal-overflow-at-width");
  const switcher = page.getByRole("button", {
    name: /切換語言至|Switch language to/,
  });
  const switcherFocus = await focusedVisibleInBounds(page, switcher);
  check(
    switcherFocus.focused &&
      switcherFocus.outlineVisible &&
      switcherFocus.inBounds,
    "language-switch-not-visible-or-focusable-in-viewport",
  );
  const facts = { width, noHorizontalOverflow, languageSwitchVisible: true };
  if (requireLogout) {
    const logout = page.getByRole("button", { name: /^(登出|Sign out)$/ });
    const logoutFocus = await focusedVisibleInBounds(page, logout);
    check(
      logoutFocus.focused && logoutFocus.outlineVisible && logoutFocus.inBounds,
      "logout-button-not-visible-or-focusable-in-viewport",
    );
    facts.logoutVisible = true;
  }
  return facts;
}

// §3.4 item 7: an illegal locale cookie value must fall back to zh, not 500.
// Exercised against the public /login entry so it needs no session.
export async function illegalLocaleCookieFallback(page, cfg, path) {
  await page
    .context()
    .addCookies([{ name: "drts-locale-v2", value: "fr", url: cfg.origin }]);
  const response = await page.goto(`${cfg.origin}${path}`, {
    waitUntil: "domcontentloaded",
  });
  check(response?.status() === 200, "illegal-locale-cookie-must-not-500");
  check(
    (await page.locator("html").getAttribute("lang")) === "zh-Hant",
    "illegal-locale-cookie-must-fall-back-to-zh",
  );
  return { path, cookieValue: "fr", fellBackTo: "zh-Hant", httpStatus: 200 };
}

// §3.4 item 6 (cross-tab half): the locale cookie is read by the server on
// every fresh load, so a second page/tab in the same context must render the
// same locale without repeating the LanguageSwitch click.
export async function crossTabLocalePersistence(page, cfg, path, locale) {
  const second = await page.context().newPage();
  try {
    await visit(second, path, cfg);
    const expectedLang = locale === "zh" ? "zh-Hant" : "en";
    check(
      (await second.locator("html").getAttribute("lang")) === expectedLang,
      "cross-tab-locale-not-persisted",
    );
    return { path, locale, crossTabPersisted: true };
  } finally {
    await second.close();
  }
}

// §3.4 item 6 (logout half): sign-out clears only the session cookie
// (components/logout-button.tsx); the separate drts-locale-v2 cookie must
// still select the same locale on the /login landing page. Uses "en", not
// "zh": zh is also the no-cookie/illegal-cookie fallback, so a zh assertion
// here could not tell "locale correctly persisted" apart from "the logout
// cleared the locale cookie too and it fell back to the default".
export async function postLogoutLocalePersistence(page, cfg, expectImpl) {
  await visit(page, "/", cfg);
  await language(page, "en", MATRIX_COPY.en.home, expectImpl);
  await Promise.all([
    page.waitForURL(`${cfg.origin}/login`),
    page.getByRole("button", { name: "Sign out", exact: true }).click(),
  ]);
  check(
    (await page.locator("html").getAttribute("lang")) === "en",
    "post-logout-locale-not-persisted",
  );
  // logout-button.tsx navigates to /login even if its own fetch call fails
  // (.catch(() => null)); re-probe a protected path to confirm the session
  // was actually invalidated server-side, not just that the UI moved on.
  const readback = await redirectUriBounce(page, cfg, "/");
  check(
    (await page.locator("html").getAttribute("lang")) === "en",
    "post-logout-protected-readback-locale-not-persisted",
  );
  return {
    localeBeforeLogout: "en",
    localeAfterLogout: "en",
    protectedPathRedirect: readback.redirectedTo,
    loggedOut: true,
  };
}

// §3.2 permission state for the 8 newly-covered paths: no session cookie must
// bounce to /login with redirect_uri set to the exact literal return path
// requireAgencyToken/loadAgencyData were called with (lib/session.server.ts);
// none of these pages forward their query string into redirect_uri.
export async function redirectUriBounce(page, cfg, path) {
  const response = await page.goto(`${cfg.origin}${path}`, {
    waitUntil: "domcontentloaded",
  });
  check(response?.status() === 200, "redirect-bounce-http-200");
  const expected = `/login?redirect_uri=${encodeURIComponent(path)}`;
  const current = new URL(page.url());
  check(
    `${current.pathname}${current.search}` === expected,
    "redirect-bounce-uri-mismatch",
  );
  return { path, redirectedTo: expected, noSessionCookie: true };
}

// §3.4 item 4: the invite CTA href must keep carrying whatever token query
// value the page was opened with across a language switch. Uses a synthetic,
// non-functional token to test the DOM/href behaviour only; it never submits
// the CTA, so it does not attempt to complete an invitation or OIDC login
// (see §3.7, where a real invite/SMTP round trip is tracked separately).
export async function inviteTokenPreservedAcrossLocale(page, cfg, expectImpl) {
  const token = "matrix-harness-placeholder-token";
  await visit(page, `/invite?token=${token}`, cfg);
  for (const locale of ["en", "zh"]) {
    await language(page, locale, MATRIX_COPY[locale].inviteTitle, expectImpl);
    const href = await page
      .getByRole("link", { name: MATRIX_COPY[locale].inviteCta, exact: true })
      .getAttribute("href");
    check(
      href === `/api/auth/agency/login?token=${token}`,
      "invite-token-not-preserved-across-locale",
    );
  }
  return {
    token,
    syntheticPlaceholderToken: true,
    loginAttempted: false,
    status: "verified",
  };
}

// §3.4 item 8 (Pager, for the two paths newly covered here): only exercised
// when the live agency dataset actually has a second page. A single-page
// dataset means this specific requirement was not actually verified, so it
// is recorded as `status: "pending"` (the one value probe()'s record()
// treats specially, see shared-dev-trip-record.mjs) with the observed
// total/pageSize, not faked or silently folded into "pass".
export async function pagerQueryPreservation(
  page,
  cfg,
  { apiPath, uiPath, titleKey, locale, nextLocale, expectImpl },
) {
  const probeResult = await api(page, apiPath);
  check(
    Number.isSafeInteger(probeResult.total) &&
      Number.isSafeInteger(probeResult.page_size),
    "pager-preservation-needs-paginated-contract",
  );
  if (probeResult.total <= probeResult.page_size) {
    return {
      path: uiPath,
      status: "pending",
      subcaseStatus: "not-applicable",
      reason: "single-page-dataset",
      total: probeResult.total,
      pageSize: probeResult.page_size,
    };
  }
  await visit(page, uiPath, cfg);
  await language(page, locale, MATRIX_COPY[locale][titleKey], expectImpl);
  const next = page.getByRole("link", { name: /^(下一頁|Next)$/ });
  const href = await next.getAttribute("href");
  check(typeof href === "string" && href.length > 0, "pager-next-link-missing");
  const nextUrl = new URL(href, cfg.origin);
  check(
    nextUrl.searchParams.get("page") === "2",
    "pager-next-link-missing-page-2",
  );
  await Promise.all([
    page.waitForURL((url) => url.searchParams.get("page") === "2"),
    next.click(),
  ]);
  await language(
    page,
    nextLocale,
    MATRIX_COPY[nextLocale][titleKey],
    expectImpl,
  );
  check(
    new URL(page.url()).searchParams.get("page") === "2",
    "pager-page-lost-after-locale-switch",
  );
  return {
    path: uiPath,
    status: "verified",
    total: probeResult.total,
    pageSize: probeResult.page_size,
    page2QueryPreservedAcrossLocale: true,
  };
}
