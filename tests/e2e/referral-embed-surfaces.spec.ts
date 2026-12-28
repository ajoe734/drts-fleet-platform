import { expect, test } from "@playwright/test";

// Surface smoke for the standalone Referral Embed host (the third-party /
// community-app embedded ride-hailing webview, served at /embed/[entrySlug]).
// Deployed acceptance must exercise a real partner-scoped route. A root-only
// check can stay green while every usable /embed/[entrySlug] URL returns 404.
// Local runs use a deterministic authority fixture so headers, iframe loading,
// genuine not-found responses, and upstream failures remain controllable.
const externalBaseURL =
  process.env.DRTS_DEV_REFERRAL_EMBED_BASE_URL ??
  process.env.REFERRAL_EMBED_BASE_URL;
const usesLocalFixture = !externalBaseURL;
const deployedEntrySlug =
  process.env.DRTS_REFERRAL_EMBED_ENTRY_SLUG?.trim() ??
  (usesLocalFixture ? "yuhe-residence" : undefined);
const allowedEmbedHost =
  process.env.DRTS_REFERRAL_EMBED_ALLOWED_HOST?.trim() ||
  (usesLocalFixture ? "127.0.0.1:3199" : "app.fabrikam-living.example");
const isLocalAllowedEmbedHost =
  /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(allowedEmbedHost);
const allowedEmbedOrigin = isLocalAllowedEmbedHost
  ? `http://${allowedEmbedHost}`
  : `https://${allowedEmbedHost}`;
const standaloneFallbackConfigured = Boolean(
  process.env.REFERRAL_EMBED_STANDALONE_URL?.trim(),
);
const unknownHostEntrySlug =
  process.env.DRTS_REFERRAL_EMBED_UNKNOWN_HOST_ENTRY_SLUG?.trim();

function configuredEmbedPath(entrySlug: string) {
  return `/embed/${encodeURIComponent(entrySlug)}?entryHost=${encodeURIComponent(allowedEmbedHost)}`;
}

test.describe("referral embed surfaces", () => {
  test("root opens the configured canonical referral entry", async ({
    page,
  }) => {
    test.skip(!deployedEntrySlug, "No deployed canonical entry is configured.");

    const response = await page.goto("/", { waitUntil: "domcontentloaded" });
    expect(response?.ok()).toBeTruthy();
    await expect(page).toHaveURL(
      new RegExp(`/embed/${encodeURIComponent(deployedEntrySlug!)}(?:\\?|$)`),
    );
    await expect(page.locator("body")).toContainText(
      `/embed/${deployedEntrySlug}`,
    );
  });

  test("renders the canonical referral entry", async ({ page }) => {
    const path = deployedEntrySlug
      ? `/embed/${encodeURIComponent(deployedEntrySlug)}`
      : "/";
    const response = await page.goto(path, { waitUntil: "domcontentloaded" });
    expect(response?.ok()).toBeTruthy();

    if (deployedEntrySlug) {
      await expect(page).toHaveURL(
        new RegExp(`/embed/${encodeURIComponent(deployedEntrySlug)}(?:\\?|$)`),
      );
      await expect(page.locator("body")).toContainText(
        `/embed/${deployedEntrySlug}`,
      );
      await expect(page.locator("body")).toContainText("法碧康物業");
      await expect(page.locator("body")).toContainText("社區叫車");
    } else {
      await expect(page.locator("body")).toContainText(
        /Referral Embed|轉介嵌入前台/,
      );
    }
  });

  test("authorized partner host receives frameable headers", async ({
    request,
  }) => {
    test.skip(!deployedEntrySlug, "No deployed canonical entry is configured.");

    const response = await request.get(
      configuredEmbedPath(deployedEntrySlug!),
      { headers: { referer: `${allowedEmbedOrigin}/mobile` } },
    );

    expect(response.ok()).toBeTruthy();
    expect(response.headers()["x-frame-options"]).toBeUndefined();
    expect(response.headers()["content-security-policy"]).toContain(
      `frame-ancestors ${allowedEmbedOrigin}`,
    );
    expect(response.headers()["x-drts-embed-decision"]).toBe("allowed");
  });

  test("unauthorized partner host remains fail-closed", async ({ request }) => {
    const response = await request.get(
      `/embed/${encodeURIComponent(deployedEntrySlug ?? "yuhe-residence")}?entryHost=evil.example`,
      { headers: { referer: "https://evil.example/mobile" } },
    );

    expect(response.status()).toBe(403);
    expect(response.headers()["x-frame-options"]).toBe("DENY");
    expect(response.headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers()["x-drts-embed-decision"]).toBe("blocked");
  });

  test("authorized partner host can load the referral entry in a real iframe", async ({
    page,
    baseURL,
  }) => {
    test.skip(!deployedEntrySlug, "No deployed canonical entry is configured.");

    const iframeUrl = new URL(
      configuredEmbedPath(deployedEntrySlug!),
      baseURL,
    ).toString();
    if (usesLocalFixture) {
      await page.goto(
        `${allowedEmbedOrigin}/embed-host?target=${encodeURIComponent(iframeUrl)}`,
      );
    } else {
      await page.route(`${allowedEmbedOrigin}/**`, async (route) => {
        await route.fulfill({
          contentType: "text/html",
          body: `<iframe title="Referral Embed" src="${iframeUrl}"></iframe>`,
        });
      });
      await page.goto(`${allowedEmbedOrigin}/mobile`);
    }
    await expect(
      page.frameLocator('iframe[title="Referral Embed"]').locator("body"),
    ).toContainText("社區叫車");
  });

  test("legacy browser credential query parameters are ignored", async ({
    page,
  }) => {
    test.skip(!usesLocalFixture, "Requires the local controllable authority.");

    const response = await page.goto(
      `${configuredEmbedPath("yuhe-residence")}&apiKey=spoofed-browser-key&partnerUserRef=spoofed-user`,
      {
        waitUntil: "domcontentloaded",
        referer: `${allowedEmbedOrigin}/mobile`,
      },
    );

    expect(response?.ok()).toBeTruthy();
    await expect(page.locator("body")).toContainText("社區叫車");
    await expect(page.locator("body")).not.toContainText("fallback_to_web");
    await expect(page.locator("body")).not.toContainText("spoofed-browser-key");
    await expect(page.locator("body")).not.toContainText("spoofed-user");
  });

  test("returns 404 only for an authority-confirmed missing entry", async ({
    request,
  }) => {
    test.skip(!usesLocalFixture, "Requires the local controllable authority.");

    const response = await request.get(configuredEmbedPath("missing-entry"), {
      headers: { referer: `${allowedEmbedOrigin}/mobile` },
    });

    expect(response.status()).toBe(404);
  });

  test("renders the degraded error boundary for an authority failure", async ({
    page,
  }) => {
    test.skip(!usesLocalFixture, "Requires the local controllable authority.");

    const response = await page.goto(configuredEmbedPath("authority-down"), {
      waitUntil: "domcontentloaded",
      referer: `${allowedEmbedOrigin}/mobile`,
    });

    expect(response?.status()).toBe(500);
    await expect(page.locator('main[role="alert"]')).toContainText(
      "目前無法載入此轉介入口。",
    );
    await expect(page.getByRole("button", { name: "再試一次" })).toBeVisible();
  });

  test("submits the browser-entered referral booking and reload reads back the same trip", async ({
    page,
  }) => {
    test.skip(!usesLocalFixture, "Requires the local controllable authority.");

    const pickupAddress = "法碧康雲峰 A 棟 1F 迎賓車道";
    const dropoffAddress = "台北榮民總醫院 第二門診大樓";

    await page.goto(
      `${configuredEmbedPath("yuhe-residence")}&screen=book&state=handoff`,
      {
        waitUntil: "domcontentloaded",
        referer: `${allowedEmbedOrigin}/mobile`,
      },
    );
    await page.getByLabel("上車地點").fill(pickupAddress);
    await page.getByLabel("下車地點").fill(dropoffAddress);
    await page.getByLabel("標準車").check();
    await page.getByRole("button", { name: "確認叫車" }).click();

    await expect(page).toHaveURL(/screen=trip/);
    await expect(page.locator("body")).toContainText("RF-0001");
    await expect(page.locator("body")).toContainText("ord_ref_0001");
    await expect(page.locator("body")).toContainText(pickupAddress);
    await expect(page.locator("body")).toContainText(dropoffAddress);
    await expect(page.locator("body")).toContainText("standard");

    await page.reload({ waitUntil: "domcontentloaded" });

    await expect(page.locator("body")).toContainText("RF-0001");
    await expect(page.locator("body")).toContainText("ord_ref_0001");
    await expect(page.locator("body")).toContainText(pickupAddress);
    await expect(page.locator("body")).toContainText(dropoffAddress);
  });

  test("iframe fallback link opens standalone passenger login outside the iframe while keeping X-Frame-Options DENY", async ({
    page,
    context,
    baseURL,
  }) => {
    test.skip(!deployedEntrySlug, "No deployed canonical entry is configured.");
    test.skip(
      usesLocalFixture && !standaloneFallbackConfigured,
      "Requires REFERRAL_EMBED_STANDALONE_URL to be configured for the standalone fallback check.",
    );

    const embedOrigin = new URL(baseURL!).origin;
    const iframeUrl = new URL(
      `${configuredEmbedPath(deployedEntrySlug!)}&state=unsupported`,
      baseURL,
    ).toString();
    const blockedFailures: string[] = [];
    const loginResponses: Array<{
      url: string;
      status: number;
      xFrameOptions: string | undefined;
    }> = [];

    const onRequestFailed = (request: {
      url(): string;
      failure(): { errorText: string } | null;
    }) => {
      if (request.failure()?.errorText === "net::ERR_BLOCKED_BY_RESPONSE") {
        blockedFailures.push(request.url());
      }
    };
    const onResponse = (response: {
      url(): string;
      status(): number;
      request(): { resourceType(): string };
      headers(): Record<string, string>;
    }) => {
      if (
        response.request().resourceType() === "document" &&
        new URL(response.url()).pathname === "/login"
      ) {
        loginResponses.push({
          url: response.url(),
          status: response.status(),
          xFrameOptions: response.headers()["x-frame-options"],
        });
      }
    };

    context.on("requestfailed", onRequestFailed);
    context.on("response", onResponse);

    try {
      if (isLocalAllowedEmbedHost) {
        await page.goto(
          `${allowedEmbedOrigin}/embed-host?target=${encodeURIComponent(iframeUrl)}`,
          { waitUntil: "domcontentloaded" },
        );
      } else {
        const escapedIframeUrl = iframeUrl
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
        await page.route(`${allowedEmbedOrigin}/mobile`, async (route) => {
          await route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html><body><iframe title="Referral Embed" src="${escapedIframeUrl}"></iframe></body></html>`,
          });
        });
        await page.goto(`${allowedEmbedOrigin}/mobile`, {
          waitUntil: "domcontentloaded",
        });
      }

      const frame = page.frameLocator('iframe[title="Referral Embed"]');
      await frame.getByRole("link", { name: "前往獨立叫車網站" }).click();
      await expect(frame.getByText("可改用網站")).toBeVisible();

      const standaloneLink = frame.getByRole("link", {
        name: "前往獨立叫車網站",
      });
      await expect(standaloneLink).toHaveAttribute("target", "_blank");
      await expect(standaloneLink).toHaveAttribute(
        "rel",
        "noopener noreferrer",
      );

      const [standalonePage] = await Promise.all([
        context.waitForEvent("page"),
        standaloneLink.click(),
      ]);
      await standalonePage.waitForLoadState("domcontentloaded");

      const landedUrl = new URL(standalonePage.url());
      expect(landedUrl.origin).not.toBe(embedOrigin);
      expect(landedUrl.pathname).toBe("/login");
      expect(Object.fromEntries(landedUrl.searchParams)).toEqual({
        ref_source: "referral_embed_fallback",
        ref_entry_slug: deployedEntrySlug!,
        ref_entry_host: allowedEmbedHost.toLowerCase(),
      });

      await expect(
        standalonePage.getByRole("button", { name: /手機|電話|Phone/ }).first(),
      ).toBeVisible();
      await expect(
        standalonePage
          .getByRole("button", { name: /信箱|Email|電子郵件|E-mail/i })
          .first(),
      ).toBeVisible();

      expect(blockedFailures).toEqual([]);
      expect(loginResponses.length).toBeGreaterThan(0);
      expect(loginResponses[0]?.status).toBe(200);
      expect(loginResponses[0]?.xFrameOptions?.toUpperCase()).toBe("DENY");
      await standalonePage.close();
    } finally {
      context.off("requestfailed", onRequestFailed);
      context.off("response", onResponse);
    }
  });

  test("canonical no-session iframe entry auto-falls back and preserves known registered entry host to top-level login", async ({
    page,
    context,
    baseURL,
  }) => {
    test.skip(!deployedEntrySlug, "No deployed canonical entry is configured.");
    test.skip(
      process.env.REFERRAL_EMBED_DEMO === "true" ||
        (usesLocalFixture && !standaloneFallbackConfigured) ||
        (!usesLocalFixture &&
          process.env.DRTS_REFERRAL_EXPECT_CANONICAL_FALLBACK !== "true"),
      "Requires non-demo referral embed configured with REFERRAL_EMBED_STANDALONE_URL.",
    );

    const embedOrigin = new URL(baseURL!).origin;
    const iframeUrl = new URL(
      `/embed/${encodeURIComponent(deployedEntrySlug!)}`,
      baseURL,
    ).toString();
    const blockedFailures: string[] = [];
    const loginResponses: Array<{
      url: string;
      status: number;
      xFrameOptions: string | undefined;
    }> = [];

    const onRequestFailed = (request: {
      url(): string;
      failure(): { errorText: string } | null;
    }) => {
      if (request.failure()?.errorText === "net::ERR_BLOCKED_BY_RESPONSE") {
        blockedFailures.push(request.url());
      }
    };
    const onResponse = (response: {
      url(): string;
      status(): number;
      request(): { resourceType(): string };
      headers(): Record<string, string>;
    }) => {
      if (
        response.request().resourceType() === "document" &&
        new URL(response.url()).pathname === "/login"
      ) {
        loginResponses.push({
          url: response.url(),
          status: response.status(),
          xFrameOptions: response.headers()["x-frame-options"],
        });
      }
    };

    context.on("requestfailed", onRequestFailed);
    context.on("response", onResponse);

    try {
      if (isLocalAllowedEmbedHost) {
        await page.goto(
          `${allowedEmbedOrigin}/embed-host?target=${encodeURIComponent(iframeUrl)}`,
          { waitUntil: "domcontentloaded" },
        );
      } else {
        const escapedIframeUrl = iframeUrl
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
        await page.route(`${allowedEmbedOrigin}/mobile`, async (route) => {
          await route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html><body><iframe title="Referral Embed" src="${escapedIframeUrl}"></iframe></body></html>`,
          });
        });
        await page.goto(`${allowedEmbedOrigin}/mobile`, {
          waitUntil: "domcontentloaded",
        });
      }

      const frame = page.frameLocator('iframe[title="Referral Embed"]');
      await expect(frame.getByText("可改用網站")).toBeVisible();

      const standaloneLink = frame.getByRole("link", {
        name: "前往獨立叫車網站",
      });
      await expect(standaloneLink).toHaveAttribute("target", "_blank");
      await expect(standaloneLink).toHaveAttribute(
        "rel",
        "noopener noreferrer",
      );

      const [standalonePage] = await Promise.all([
        context.waitForEvent("page"),
        standaloneLink.click(),
      ]);
      await standalonePage.waitForLoadState("domcontentloaded");

      const landedUrl = new URL(standalonePage.url());
      expect(landedUrl.origin).not.toBe(embedOrigin);
      expect(landedUrl.pathname).toBe("/login");
      expect(landedUrl.searchParams.get("ref_source")).toBe(
        "referral_embed_fallback",
      );
      expect(landedUrl.searchParams.get("ref_entry_slug")).toBe(
        deployedEntrySlug!,
      );
      const entryHostParam = landedUrl.searchParams.get("ref_entry_host");
      expect(entryHostParam).toBeTruthy();
      expect(entryHostParam?.toLowerCase()).not.toBe("unknown-host");

      await expect(
        standalonePage.getByRole("button", { name: /手機|電話|Phone/ }).first(),
      ).toBeVisible();
      await expect(
        standalonePage
          .getByRole("button", { name: /信箱|Email|電子郵件|E-mail/i })
          .first(),
      ).toBeVisible();

      expect(blockedFailures).toEqual([]);
      expect(loginResponses.length).toBeGreaterThan(0);
      expect(loginResponses[0]?.status).toBe(200);
      expect(loginResponses[0]?.xFrameOptions?.toUpperCase()).toBe("DENY");
      await standalonePage.close();
    } finally {
      context.off("requestfailed", onRequestFailed);
      context.off("response", onResponse);
    }
  });

  test("unknown-host unsupported iframe entry completes two-click fallback to top-level login without ref_entry_host", async ({
    page,
    context,
    baseURL,
  }) => {
    test.skip(
      !unknownHostEntrySlug ||
        process.env.REFERRAL_EMBED_DEMO === "true" ||
        !standaloneFallbackConfigured,
      "Requires non-demo referral embed configured with REFERRAL_EMBED_STANDALONE_URL and DRTS_REFERRAL_EMBED_UNKNOWN_HOST_ENTRY_SLUG.",
    );

    const embedOrigin = new URL(baseURL!).origin;
    const startPath = `/embed/${encodeURIComponent(unknownHostEntrySlug!)}?state=unsupported`;
    const iframeUrl = new URL(startPath, baseURL).toString();
    const blockedFailures: string[] = [];
    const docResponses: Array<{
      resourceType: string;
      url: string;
      status: number;
      decision: string | undefined;
      xFrameOptions: string | undefined;
    }> = [];

    const onRequestFailed = (request: {
      url(): string;
      failure(): { errorText: string } | null;
    }) => {
      if (request.failure()?.errorText === "net::ERR_BLOCKED_BY_RESPONSE") {
        blockedFailures.push(request.url());
      }
    };
    const onResponse = (response: {
      url(): string;
      status(): number;
      request(): { resourceType(): string };
      headers(): Record<string, string>;
    }) => {
      const resourceType = response.request().resourceType();
      if (resourceType === "document" || resourceType === "fetch") {
        docResponses.push({
          resourceType,
          url: response.url(),
          status: response.status(),
          decision: response.headers()["x-drts-embed-decision"],
          xFrameOptions: response.headers()["x-frame-options"],
        });
      }
    };

    context.on("requestfailed", onRequestFailed);
    context.on("response", onResponse);

    try {
      if (isLocalAllowedEmbedHost) {
        await page.goto(
          `${allowedEmbedOrigin}/embed-host?target=${encodeURIComponent(iframeUrl)}`,
          { waitUntil: "domcontentloaded" },
        );
      } else {
        const escapedIframeUrl = iframeUrl
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
        await page.route(`${allowedEmbedOrigin}/mobile`, async (route) => {
          await route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html><body><iframe title="Referral Embed" src="${escapedIframeUrl}"></iframe></body></html>`,
          });
        });
        await page.goto(`${allowedEmbedOrigin}/mobile`, {
          waitUntil: "domcontentloaded",
        });
      }

      const frame = page.frameLocator('iframe[title="Referral Embed"]');
      const firstLink = frame.getByRole("link", { name: "前往獨立叫車網站" });
      await expect(firstLink).toBeVisible();
      await expect(firstLink).toHaveAttribute(
        "href",
        `/embed/${unknownHostEntrySlug!}?state=fallback`,
      );
      expect(await firstLink.getAttribute("target")).toBeNull();

      await firstLink.click();
      await expect(frame.getByText("可改用網站")).toBeVisible();
      await expect(frame.getByText(/重新驗證身分後叫車/)).toBeVisible();

      const fallbackResp = docResponses.find((r) => {
        const u = new URL(r.url);
        return (
          u.pathname === `/embed/${unknownHostEntrySlug!}` &&
          u.searchParams.get("state") === "fallback"
        );
      });
      expect(fallbackResp?.status).toBe(200);
      expect(fallbackResp?.decision).toBe("allowed");

      const standaloneLink = frame.getByRole("link", {
        name: "前往獨立叫車網站",
      });
      await expect(standaloneLink).toHaveAttribute("target", "_blank");
      await expect(standaloneLink).toHaveAttribute(
        "rel",
        "noopener noreferrer",
      );

      const [standalonePage] = await Promise.all([
        context.waitForEvent("page"),
        standaloneLink.click(),
      ]);
      await standalonePage.waitForLoadState("domcontentloaded");

      const landedUrl = new URL(standalonePage.url());
      expect(landedUrl.origin).not.toBe(embedOrigin);
      expect(landedUrl.pathname).toBe("/login");
      expect(Object.fromEntries(landedUrl.searchParams)).toEqual({
        ref_source: "referral_embed_fallback",
        ref_entry_slug: unknownHostEntrySlug!,
      });
      expect(landedUrl.searchParams.has("ref_entry_host")).toBe(false);

      await expect(
        standalonePage.getByRole("button", { name: /手機|電話|Phone/ }).first(),
      ).toBeVisible();
      await expect(
        standalonePage
          .getByRole("button", { name: /信箱|Email|電子郵件|E-mail/i })
          .first(),
      ).toBeVisible();

      expect(blockedFailures).toEqual([]);
      const loginDoc = docResponses.find(
        (r) =>
          r.resourceType === "document" && new URL(r.url).pathname === "/login",
      );
      expect(loginDoc?.status).toBe(200);
      expect(loginDoc?.xFrameOptions?.toUpperCase()).toBe("DENY");
      await standalonePage.close();
    } finally {
      context.off("requestfailed", onRequestFailed);
      context.off("response", onResponse);
    }
  });

  test("unknown-host unsupported direct page completes two-click fallback to top-level login without ref_entry_host", async ({
    page,
    context,
    baseURL,
  }) => {
    test.skip(
      !unknownHostEntrySlug ||
        process.env.REFERRAL_EMBED_DEMO === "true" ||
        !standaloneFallbackConfigured,
      "Requires non-demo referral embed configured with REFERRAL_EMBED_STANDALONE_URL and DRTS_REFERRAL_EMBED_UNKNOWN_HOST_ENTRY_SLUG.",
    );

    const embedOrigin = new URL(baseURL!).origin;
    const blockedFailures: string[] = [];
    const docResponses: Array<{
      resourceType: string;
      url: string;
      status: number;
      decision: string | undefined;
      xFrameOptions: string | undefined;
    }> = [];

    const onRequestFailed = (request: {
      url(): string;
      failure(): { errorText: string } | null;
    }) => {
      if (request.failure()?.errorText === "net::ERR_BLOCKED_BY_RESPONSE") {
        blockedFailures.push(request.url());
      }
    };
    const onResponse = (response: {
      url(): string;
      status(): number;
      request(): { resourceType(): string };
      headers(): Record<string, string>;
    }) => {
      const resourceType = response.request().resourceType();
      if (resourceType === "document" || resourceType === "fetch") {
        docResponses.push({
          resourceType,
          url: response.url(),
          status: response.status(),
          decision: response.headers()["x-drts-embed-decision"],
          xFrameOptions: response.headers()["x-frame-options"],
        });
      }
    };

    context.on("requestfailed", onRequestFailed);
    context.on("response", onResponse);

    try {
      const startResponse = await page.goto(
        `/embed/${encodeURIComponent(unknownHostEntrySlug!)}?state=unsupported`,
        { waitUntil: "domcontentloaded" },
      );
      expect(startResponse?.status()).toBe(200);

      const firstLink = page.getByRole("link", { name: "前往獨立叫車網站" });
      await expect(firstLink).toBeVisible();
      await expect(firstLink).toHaveAttribute(
        "href",
        `/embed/${unknownHostEntrySlug!}?state=fallback`,
      );
      expect(await firstLink.getAttribute("target")).toBeNull();

      await firstLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/embed/${unknownHostEntrySlug!}\\?state=fallback$`),
      );
      await expect(page.getByText("可改用網站")).toBeVisible();
      await expect(page.getByText(/重新驗證身分後叫車/)).toBeVisible();

      const fallbackResp = docResponses.find((r) => {
        const u = new URL(r.url);
        return (
          u.pathname === `/embed/${unknownHostEntrySlug!}` &&
          u.searchParams.get("state") === "fallback"
        );
      });
      expect(fallbackResp?.status).toBe(200);
      expect(fallbackResp?.decision).toBe("allowed");

      const standaloneLink = page.getByRole("link", {
        name: "前往獨立叫車網站",
      });
      await expect(standaloneLink).toHaveAttribute("target", "_blank");
      await expect(standaloneLink).toHaveAttribute(
        "rel",
        "noopener noreferrer",
      );

      const [standalonePage] = await Promise.all([
        context.waitForEvent("page"),
        standaloneLink.click(),
      ]);
      await standalonePage.waitForLoadState("domcontentloaded");

      const landedUrl = new URL(standalonePage.url());
      expect(landedUrl.origin).not.toBe(embedOrigin);
      expect(landedUrl.pathname).toBe("/login");
      expect(Object.fromEntries(landedUrl.searchParams)).toEqual({
        ref_source: "referral_embed_fallback",
        ref_entry_slug: unknownHostEntrySlug!,
      });
      expect(landedUrl.searchParams.has("ref_entry_host")).toBe(false);

      await expect(
        standalonePage.getByRole("button", { name: /手機|電話|Phone/ }).first(),
      ).toBeVisible();
      await expect(
        standalonePage
          .getByRole("button", { name: /信箱|Email|電子郵件|E-mail/i })
          .first(),
      ).toBeVisible();

      expect(blockedFailures).toEqual([]);
      const loginDoc = docResponses.find(
        (r) =>
          r.resourceType === "document" && new URL(r.url).pathname === "/login",
      );
      expect(loginDoc?.status).toBe(200);
      expect(loginDoc?.xFrameOptions?.toUpperCase()).toBe("DENY");
      await standalonePage.close();
    } finally {
      context.off("requestfailed", onRequestFailed);
      context.off("response", onResponse);
    }
  });
});
