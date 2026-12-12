// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpsShellNav } from "../../lib/ops-shell-nav";
import { OpsShell } from "../../components/ops-shell";
import { LanguageProvider } from "../../lib/i18n";

const state = vi.hoisted(() => ({ pathname: "/dashboard" }));
vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("../../lib/api-client", () => ({
  getOpsClient: () => ({ get: async () => ({ items: [] }) }),
  createOpsDispatchEventSource: () => ({
    addEventListener() {},
    close() {},
  }),
}));
vi.mock("../../components/ops-health-footer", () => ({
  OpsHealthFooter: () => null,
}));
// The root Vitest config's @ alias targets tenant-console-web.
vi.mock("@/lib/translations", async () => import("../../lib/translations"));

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("Ops navigation", () => {
  it.each(["production", "staging", "preview", "unknown", ""])(
    "hides the demo link in %s, even when NODE_ENV is development",
    (env) => {
      vi.stubEnv("DRTS_ENV", env);
      vi.stubEnv("NODE_ENV", "development");
      expect(buildOpsShellNav("en").some((item) => item.href === "/demo")).toBe(
        false,
      );
    },
  );

  it.each(["dev", "development", "demo"])(
    "shows the demo link in %s",
    (env) => {
      vi.stubEnv("DRTS_ENV", env);
      expect(buildOpsShellNav("en").some((item) => item.href === "/demo")).toBe(
        true,
      );
    },
  );

  it("uses NODE_ENV only when the deployment environment is absent", () => {
    vi.stubEnv("DRTS_ENV", undefined);
    vi.stubEnv("NODE_ENV", "production");
    expect(buildOpsShellNav("en").some((item) => item.href === "/demo")).toBe(
      false,
    );
    vi.stubEnv("NODE_ENV", "development");
    expect(buildOpsShellNav("en").some((item) => item.href === "/demo")).toBe(
      true,
    );
  });

  it.each(["/dashboard", "/sos", "/sos/board", "/sos/trips", "/sos/records"])(
    "keeps all SOS entries and a route back to Ops at %s",
    (pathname) => {
      vi.stubEnv("DRTS_ENV", "production");
      state.pathname = pathname;
      render(
        <LanguageProvider defaultLocale="en">
          <OpsShell
            nav={buildOpsShellNav("en")}
            brandLabel="DRTS"
            brandSubLabel="Ops"
          >
            <main>Content</main>
          </OpsShell>
        </LanguageProvider>,
      );
      const hrefs = screen
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"));
      for (const href of [
        "/dashboard",
        "/dispatch",
        "/sos",
        "/sos/board",
        "/sos/trips",
        "/sos/records",
      ]) {
        expect(hrefs.filter((value) => value === href)).toHaveLength(1);
      }
      expect(hrefs).not.toContain("/demo");
    },
  );
});
