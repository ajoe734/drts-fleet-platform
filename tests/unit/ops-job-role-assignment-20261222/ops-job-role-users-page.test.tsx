// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { resolve } from "node:path";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PlatformAdminUserRecord } from "@drts/contracts";
import * as contracts from "../../../packages/contracts/src/index";
import * as sdk from "../../../packages/api-client/src/index";
import * as canvas from "../../../packages/ui-web/src/index";
import {
  t,
  type Locale,
} from "../../../apps/platform-admin-web/lib/translations";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const operator: PlatformAdminUserRecord = {
  userId: "membership-ops",
  canonicalRealm: "ops",
  email: "ops-unit@example.test",
  displayName: "Ops Unit",
  roleCode: "operator",
  status: "active",
  opsJobRoles: [
    {
      roleCode: "ops_manager",
      validFrom: "2026-12-01T00:00:00.000Z",
      validTo: null,
    },
  ],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const admin: PlatformAdminUserRecord = {
  ...operator,
  userId: "membership-platform",
  canonicalRealm: "platform",
  email: "admin-unit@example.test",
  displayName: "Admin Unit",
  roleCode: "admin",
  opsJobRoles: [],
};

/** Real page, labels and API client; only HTTP and the locale hook are fake. */
function mount(locale: Locale) {
  const writes: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        writes.push({
          path: new URL(String(input)).pathname,
          body: JSON.parse(String(init.body)),
        });
        return Response.json({ data: operator });
      }
      return Response.json({ data: { items: [operator, admin] } });
    }),
  );
  const client = new sdk.ApiClient({ baseUrl: "https://unit.invalid" });
  const translate = (key: string, params?: Record<string, string | number>) =>
    t(key, locale, params);
  const translation = { t: translate, locale };
  const appRoot = resolve("apps/platform-admin-web");
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/api-client": sdk,
    "@drts/ui-web": canvas,
    "@/lib/admin-client": {
      usePlatformAdminClient: () => client,
      formatDateTime: (value: string) => value,
    },
    "@/lib/i18n": { useTranslation: () => translation },
    "@/components/break-glass-context": { useBreakGlass: () => ({}) },
  });
  const { default: UsersPage } = load<{ default: React.ComponentType }>(
    resolve(appRoot, "app/users/page.tsx"),
  );
  render(<UsersPage />);
  return { writes, translate };
}

async function openRoleDialog(email: string, label: string) {
  const row = (await screen.findByText(email)).closest("tr")!;
  fireEvent.click(within(row).getByText(label));
  return { row, dialog: screen.getByRole("dialog") };
}

it.each([
  ["en", "Role", "Save"],
  ["zh", "更新角色", "儲存"],
] as const)(
  "shows held job roles and submits only the change in %s",
  async (locale, action, save) => {
    const { writes, translate } = mount(locale);
    const label = (role: string) => translate(`users.opsJobRole.${role}`);
    const { row, dialog } = await openRoleDialog(operator.email, action);
    expect(within(row).getByText(label("ops_manager"))).toBeTruthy();
    for (const role of contracts.OPS_JOB_ROLES) {
      expect(label(role)).not.toContain("opsJobRole");
      expect(
        within(dialog).getByLabelText<HTMLInputElement>(label(role)).checked,
      ).toBe(role === "ops_manager");
    }
    fireEvent.click(within(dialog).getByLabelText(label("ops_manager")));
    fireEvent.click(
      within(dialog).getByLabelText(label("ops_finance_reviewer")),
    );
    fireEvent.change(
      within(dialog).getByLabelText(translate("users.opsJobRole.validTo")),
      { target: { value: "2027-03-31T18:00" } },
    );
    fireEvent.change(dialog.querySelector("textarea")!, {
      target: { value: "rotation" },
    });
    fireEvent.click(within(dialog).getByText(save));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({
      path: "/api/platform-admin/users/membership-ops/role",
      body: {
        roleCode: "operator",
        status: "active",
        reason: "rotation",
        opsJobRoles: {
          assign: ["ops_finance_reviewer"],
          remove: ["ops_manager"],
          validTo: new Date("2027-03-31T18:00").toISOString(),
        },
      },
    });
  },
);

it("offers no job roles to a platform account", async () => {
  mount("en");
  const { dialog } = await openRoleDialog(admin.email, "Role");
  expect(dialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
});

it("sends no job role change when none was made", async () => {
  const { writes } = mount("en");
  const { dialog } = await openRoleDialog(operator.email, "Role");
  fireEvent.change(dialog.querySelector("textarea")!, {
    target: { value: "no change" },
  });
  fireEvent.click(within(dialog).getByText("Save"));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.body).not.toHaveProperty("opsJobRoles");
});
