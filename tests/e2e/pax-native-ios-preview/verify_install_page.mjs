/**
 * Verify the public iOS handoff in a fresh, headless Chromium context.
 * Only the simulated browser opens the page. No external handler or device is used.
 * Called by verify_delivery.py before the manifest and IPA checks.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function matchesInstallRequest(rawUrl, expected) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("itms-services://?"))
    return false;
  // Expo puts a semicolon between action and url. Do not rewrite the URL itself.
  const query = rawUrl
    .slice("itms-services://?".length)
    .replace(/^action=download-manifest;url=/, "action=download-manifest&url=");
  const fields = new URLSearchParams(query);
  return (
    fields.get("action") === "download-manifest" &&
    fields.getAll("action").length === 1 &&
    fields.getAll("url").length === 1 &&
    fields.get("url") === expected
  );
}

async function verify(result) {
  const { chromium, devices } = await import("@playwright/test");
  // Read private inputs over stdin so they cannot leak via process listings.
  const { pageURL, expected } = JSON.parse(readFileSync(0, "utf8"));
  if (
    new URL(pageURL).origin !== "https://expo.dev" ||
    new URL(expected).origin !== "https://api.expo.dev"
  )
    throw new Error();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      ...devices["iPhone 15"],
      locale: "en-US",
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Page.enable");
    result.stage = "page";
    const response = await page.goto(pageURL, {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    result.pageStatus = response?.status();
    if (
      result.pageStatus !== 200 ||
      new URL(page.url()).origin !== "https://expo.dev"
    )
      throw new Error();
    result.stage = "install";
    const handoff = new Promise((resolve) =>
      cdp.on("Page.frameRequestedNavigation", ({ url }) => {
        if (url.startsWith("itms-services:"))
          resolve(matchesInstallRequest(url, expected));
      }),
    );
    await page
      .getByRole("button", { name: "Install", exact: true })
      .click({ timeout: 18000 });
    result.installClicked = true;
    result.stage = "handoff";
    const confirm = page.getByRole("button", { name: "Confirm", exact: true });
    const hasDialog = await Promise.race([
      handoff.then(() => false),
      confirm.waitFor({ state: "visible", timeout: 8000 }).then(() => true),
    ]);
    if (hasDialog) {
      await page
        .getByText("How to install on iOS", { exact: true })
        .waitFor({ timeout: 4000 });
      await confirm.click({ timeout: 5000 });
      result.confirmClicked = true;
    }
    result.iosManifestMatches = await Promise.race([
      handoff,
      page.waitForTimeout(10000).then(() => false),
    ]);
    if (!result.iosManifestMatches) throw new Error();
    result.stage = "verified";
  } finally {
    await browser.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = {
    checkedAt: new Date().toISOString(),
    environment: "Playwright Chromium, iPhone 15 emulation",
    stage: "inputs",
  };
  verify(result)
    .catch(() => {
      // Playwright exception text may contain the private installation URL.
      process.exitCode = 1;
    })
    .finally(() => console.log(JSON.stringify(result, null, 2)));
}
