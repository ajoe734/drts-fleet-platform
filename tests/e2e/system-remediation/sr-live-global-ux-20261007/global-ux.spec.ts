import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  cases,
  automatedChecks,
  type Deployment,
  type Inventory,
  type Plan,
  type Session,
} from "./model";
import { hash } from "./inventory";
import {
  classifyCase,
  expectedFormat,
  isolatedHeaders,
  newCaseRow,
  stoppedStatus,
  validateControlledViewerSession,
  verifyIdentityReadback,
  type ControlledViewerSession,
} from "./guards";
import {
  keyboardSteps,
  measureContrast,
  measureKeyboard,
  measurePage,
} from "./browser-checks";
import {
  output,
  readJson,
  required,
  writeJson,
  reviewedApplicability,
  selectionFile,
  translationSources,
  type CaseSelection,
} from "./runner";

const inventory = readJson<Inventory>(`${output}/inventory.json`);
const deployment = readJson<Deployment>(`${output}/deployment-before.json`);
const binding = readJson<{
  harnessSha: string;
  runId: string;
  planHash: string;
}>(`${output}/binding.json`);
const plan = readJson<Plan>(required("GLOBAL_UX_PLAN"));
const applicability = reviewedApplicability(binding.harnessSha, inventory);
expect(hash(readFileSync(required("GLOBAL_UX_PLAN")))).toBe(binding.planHash);
// `controlled` runs inside the lent login, `stored` with the provided sessions.
// Without a set every case is registered.
const caseSet = process.env.GLOBAL_UX_CASE_SET as
  | keyof CaseSelection
  | undefined;
const selected =
  caseSet && new Set(readJson<CaseSelection>(selectionFile)[caseSet]);
const sessions =
  caseSet === "controlled"
    ? [controlledSession()]
    : readJson<Session[]>(required("GLOBAL_UX_SESSIONS"));
function controlledSession(): Session {
  const session = JSON.parse(
    required("GLOBAL_UX_CONTROLLED_SESSION"),
  ) as ControlledViewerSession;
  validateControlledViewerSession(session, deployment, inventory);
  return session;
}
const tokens = readJson<Record<string, string>>(required("GLOBAL_UX_TOKENS"));
function tokenFor(target: string): string {
  const token = tokens[target];
  const expiry = token
    ? (
        JSON.parse(
          Buffer.from(token.split(".")[1]!, "base64url").toString(),
        ) as { exp: number }
      ).exp
    : 0;
  if (expiry * 1000 < Date.now() + 600_000)
    tokens[target] = execFileSync(
      "gcloud",
      [
        "auth",
        "print-identity-token",
        `--audiences=${target}`,
        `--impersonate-service-account=${required("GLOBAL_UX_INVOKER_SA")}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  return tokens[target]!;
}
const translations = translationSources(inventory);

for (const c of cases(inventory)) {
  if (selected && !selected.has(c.id)) continue;
  test(c.id, async ({ browser }) => {
    const id = hash(c.id);
    const row = newCaseRow(c, inventory, binding);
    let stage = "recipe-missing";
    let context: Awaited<ReturnType<typeof browser.newContext>> | undefined;
    try {
      const start = classifyCase(c, {
        applicability,
        translations,
        plan,
        sessions,
      });
      if (start.kind === "not_applicable") {
        row.status = "not_applicable";
        row.reason = start.reason;
        return;
      }
      if (start.kind === "stopped") {
        stage = start.reason;
        throw new Error(stage);
      }
      const { recipe, session, translationKeys } = start;
      row.sessionKind = session.kind;
      const target = deployment.services.find(
        (s) => s.app === c.screen.app,
      )!.origin;
      const token = tokenFor(target);
      row.route = recipe.route;
      stage = "identity-readback";
      context = await browser.newContext({
        storageState: session.storageState,
        locale: c.locale,
        timezoneId: "Asia/Taipei",
        viewport: { width: c.width, height: c.width === 390 ? 844 : 960 },
        serviceWorkers: "block",
      });
      const partnerSsr =
        session.app === "partner-booking-web" &&
        session.identity.readerFamily === "partner_normal_ingress_ssr";
      if (!partnerSsr) {
        const identity = await context.request.get(
          new URL(session.identity.path, target).href,
          {
            headers: isolatedHeaders(target, target, token, {}),
            maxRedirects: 0,
          },
        );
        const identityBody: unknown = await identity.json();
        const verifiedReadback = verifyIdentityReadback(session, identityBody, {
          expectedRole: c.role,
          status: identity.status(),
          candidateSha: identity.headers()["x-drts-candidate-sha"],
          expectedRuntimeSha: inventory.runtimeSha,
        });
        expect(verifiedReadback.subject).toBe(session.identity.expectedSubject);
        expect(verifiedReadback.effectiveRoles).toContain(c.role);
      }
      if (partnerSsr && (c.state === "expired" || c.state === "permission")) {
        stage =
          "partner-normal-ingress-negative-session-variant-adapter-missing";
        throw new Error(stage);
      }
      if (c.state === "expired" || c.state === "permission") {
        stage = "negative-session-variant-missing";
        expect(session.variants?.[c.state]).toBeDefined();
      }
      const variant = session.variants?.[c.state];
      if (variant) {
        await context.close();
        context = await browser.newContext({
          storageState: variant,
          locale: c.locale,
          timezoneId: "Asia/Taipei",
          viewport: { width: c.width, height: c.width === 390 ? 844 : 960 },
          serviceWorkers: "block",
        });
      }
      const shortLocale = c.locale === "zh-TW" ? "zh" : "en";
      await context.addCookies([
        {
          name: "drts-locale-v2",
          value: shortLocale,
          url: target,
          secure: true,
          sameSite: "Lax",
        },
      ]);
      await context.addInitScript(
        ({ target, shortLocale }) => {
          if (location.origin === target)
            localStorage.setItem("drts-locale-v2", shortLocale);
        },
        { target, shortLocale },
      );
      await context.route("**/*", async (route) => {
        try {
          const request = route.request();
          // One-origin context: cross-app navigations need their own reviewed case/session.
          if (
            request.isNavigationRequest() &&
            new URL(request.url()).origin !== target
          )
            return route.abort("blockedbyclient");
          const headers = isolatedHeaders(
            request.url(),
            target,
            token,
            request.headers(),
          );
          // Header overrides on route.continue can survive redirects. Fetch one
          // hop only, then let the browser issue a freshly intercepted request.
          const response = await route.fetch({ headers, maxRedirects: 0 });
          await route.fulfill({ response });
        } catch {
          await route.abort("failed").catch(() => {});
        }
      });
      const page = await context.newPage();
      let errors = 0;
      page.on("pageerror", () => errors++);
      page.on("console", (msg) => {
        if (msg.type() === "error") errors++;
      });
      let staleResponses = 0;
      page.on("response", (response) => {
        if (
          new URL(response.url()).origin === target &&
          ["document", "fetch", "xhr"].includes(
            response.request().resourceType(),
          )
        ) {
          if (
            response.headers()["x-drts-candidate-sha"] !== inventory.runtimeSha
          )
            staleResponses++;
        }
      });
      stage = "navigation-runtime-sha";
      const url = new URL(recipe.route, target);
      if (c.screen.app === "bank-console-web")
        url.searchParams.set("locale", shortLocale);
      const response = await page.goto(url.href, {
        waitUntil: "domcontentloaded",
      });
      expect(response?.status()).toBe(recipe.expectedStatus);
      expect(response?.headers()["x-drts-candidate-sha"]).toBe(
        inventory.runtimeSha,
      );
      if (partnerSsr) {
        // Read only the current business document's sanitized SSR projection.
        // No separate preflight, JSON endpoint or new JWT can stand in for it.
        stage = "partner-same-SSR-identity-readback";
        const attributes = [
          "data-partner-principal",
          "data-principal-availability",
          "data-principal-subject",
          "data-principal-actor-type",
          "data-principal-realm",
          "data-principal-roles",
          "data-principal-tenant-id",
          "data-principal-partner-id",
          "data-principal-program-id",
          "data-principal-entry-slug",
        ];
        const principal = await page
          .locator('[data-partner-principal="api_auth_session"]')
          .evaluateAll(
            (nodes, names) =>
              nodes.map((node) =>
                Object.fromEntries(
                  names.map((name) => [name, node.getAttribute(name)]),
                ),
              ),
            attributes,
          );
        if (
          principal.length === 0 ||
          (principal.length === 1 &&
            principal[0]!["data-principal-availability"] === "unavailable")
        )
          stage = "partner-normal-ingress-SSR-principal-unavailable-missing";
        const document = new URL(response!.url());
        const verifiedReadback = verifyIdentityReadback(session, principal, {
          expectedRole: c.role,
          status: response!.status(),
          candidateSha: response!.headers()["x-drts-candidate-sha"],
          expectedRuntimeSha: inventory.runtimeSha,
          documentPath: document.pathname + document.search,
        });
        expect(verifiedReadback.subject).toBe(session.identity.expectedSubject);
        expect(verifiedReadback.effectiveRoles).toContain(c.role);
      }
      await expect(page.locator(recipe.ready)).toBeVisible();
      stage = "state-keyboard-recipe";
      await keyboardSteps(page, recipe.steps[c.locale]);
      const final = new URL(page.url());
      expect(final.origin).toBe(target);
      expect(
        final.pathname +
          (c.screen.route.includes("?screen=")
            ? `?screen=${final.searchParams.get("screen")}`
            : ""),
      ).toBe(recipe.finalPath);
      await expect(page.locator(recipe.stateProof.selector)).toHaveText(
        recipe.stateProof.text[c.locale],
      );
      if (c.state === "loading")
        await expect(
          page.locator("[aria-busy=true], [role=progressbar]").first(),
        ).toBeVisible();
      if (c.state === "validation") {
        await expect(
          page.locator("[role=alert], [aria-live=assertive], :invalid").first(),
        ).toBeVisible();
        expect(recipe.steps[c.locale].some((s) => s.kind === "focus")).toBe(
          true,
        );
      }
      if (recipe.dialog) {
        stage = "dialog-focus-return";
        await keyboardSteps(page, [
          { kind: "tab", target: recipe.dialog.trigger, max: 200 },
          { kind: "press", key: "Enter" },
        ]);
        const dialog = page.locator(recipe.dialog.selector);
        await expect(dialog).toBeVisible();
        expect(
          await dialog.evaluate((el) => el.contains(document.activeElement)),
        ).toBe(true);
        const count = await dialog
          .locator("a[href],button,input,select,textarea,[tabindex]")
          .count();
        for (let i = 0; i <= count + 1; i++) {
          await page.keyboard.press("Tab");
          expect(
            await dialog.evaluate((el) => el.contains(document.activeElement)),
          ).toBe(true);
        }
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(page.locator(recipe.dialog.returnTo)).toBeFocused();
      }
      stage = "semantics-locale-responsive";
      const metrics = await measurePage(page, c.locale, translationKeys);
      stage = "keyboard-focus";
      const focus = await measureKeyboard(page);
      stage = "contrast";
      const contrast = await measureContrast(page);
      writeJson(`${output}/measurements/${id}.json`, {
        metrics,
        focus,
        contrast,
        tool: "Playwright Chromium DOM/computed-style probes; not full WCAG",
        manual: "pending",
      });
      if (contrast.status === "failed") throw new Error(stage);
      stage = "locale-format-probes";
      for (const probe of recipe.formats[c.locale])
        await expect(page.locator(probe.selector)).toHaveText(
          expectedFormat(probe.kind, probe.value, c.locale, probe.options),
        );
      stage = "console-and-runtime-stability";
      row.consoleErrors = errors;
      expect(errors).toBe(0);
      expect(staleResponses).toBe(0);
      stage = "safe-screenshot";
      const screenshot = `screenshots/${id}.png`;
      const destination = path.join(
        required("GLOBAL_UX_ARTIFACT_ROOT"),
        screenshot,
      );
      mkdirSync(path.dirname(destination), { recursive: true });
      const bytes = await page.screenshot({
        fullPage: true,
        mask: [
          ...recipe.mask.map((selector) => page.locator(selector)),
          // The lent member has a real mailbox address, which a page can show.
          ...(caseSet === "controlled"
            ? [
                page.getByText(/[^\s@]+@[^\s@]+\.[^\s@]+/),
                page.locator('input[value*="@"]'),
              ]
            : []),
        ],
      });
      writeFileSync(destination, bytes);
      row.screenshot = screenshot;
      row.screenshotHash = hash(bytes);
      if (contrast.status === "unmeasured") {
        // Keep the masked screenshot, but zero samples cannot establish a pass.
        stage = "contrast-unmeasured-pixel-or-manual-evidence-missing";
        throw new Error(stage);
      }
      // A partial measurement completes only contrast-solid-text. gate() still
      // requires this case's manual contrast evidence for the remaining text.
      row.checks = [...automatedChecks];
      row.status = "passed";
    } catch {
      row.status = stoppedStatus(stage);
      row.reason = stage; // Never serialize Playwright errors (may include DOM text/secrets).
      throw new Error(`Global UX case ${id}: ${stage}; see sanitized evidence`);
    } finally {
      writeJson(`${output}/cases/${id}.json`, row);
      await context?.close();
    }
  });
}
