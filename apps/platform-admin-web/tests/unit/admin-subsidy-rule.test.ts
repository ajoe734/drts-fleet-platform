// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { resolve } from "node:path";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "@drts/api-client";
import * as canvas from "@drts/ui-web";
import { t } from "../../lib/translations";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const root = resolve(__dirname, "../..");
const tt = (key: string, params?: Record<string, string | number>) =>
  t(key, "zh", params);
const base = "/api/platform-admin/subsidy-rules";
const draft = {
  version: 7,
  revision: 1,
  status: "draft",
  kind: "platform_discount_reimbursement",
  effective_from: "2026-12-14T16:00:00.000Z",
  effective_to: null,
};
const edited = {
  ...draft,
  revision: 2,
  effective_to: "2026-12-31T16:00:00.000Z",
};
const published = {
  ...edited,
  status: "published",
  published_at: "2026-12-14T19:23:45.000Z",
  published_by: "principal_admin",
  publish_reason: "核准優惠補差",
  audit_id: "audit-test",
};

// Only the Next shell, identity provider and HTTP boundary are fixtures.
// The pricing page, canvas controls and ApiClient all run unchanged.
async function mount(
  options: {
    tab?: string;
    writable?: boolean;
    empty?: boolean;
    conflict?: boolean;
    loseCreateResponse?: boolean;
  } = {},
) {
  const requests: Array<{
    method: string;
    path: string;
    body: unknown;
    key: string | null;
  }> = [];
  const client = new ApiClient({ baseUrl: "https://admin.example.test" });
  const ok = (data: unknown) => Response.json({ data });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    const method = init.method!;
    const path = pathname + search;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const key = new Headers(init.headers).get("Idempotency-Key");
    requests.push({ method, path, body, key });
    if (method === "GET" && path === "/api/product-rule/catalog")
      return ok({ pricingAuthority: {} });
    if (method === "GET" && path === base)
      return ok({ items: options.empty ? [] : [draft] });
    if (method === "GET" && path === base + "/versions")
      return ok({ items: [published] });
    if (method === "GET") return ok({ items: [] });
    if (method === "POST" && path === base) {
      if (options.loseCreateResponse) throw new Error("Lost response");
      return ok(draft);
    }
    if (method === "PATCH" && path === base + "/7") return ok(edited);
    if (method === "DELETE" && path === base + "/7?revision=1")
      return ok(draft);
    if (method === "POST" && path === base + "/7/publish") {
      return options.conflict
        ? Response.json(
            {
              error: {
                code: "SUBSIDY_PERIOD_OVERLAP",
                message: "Overlap",
                retryable: false,
                trace_id: "test-conflict",
              },
            },
            { status: 409 },
          )
        : ok(published);
    }
    throw new Error("Unexpected request " + path);
  });
  window.history.replaceState(
    null,
    "",
    "/pricing?tab=" + (options.tab ?? "subsidy"),
  );
  const load = createUiModuleLoader(root, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "next/navigation": {
      usePathname: () => "/pricing",
      useSearchParams: () => new URLSearchParams(window.location.search),
    },
    "@/components/assistant/route-context": {
      usePlatformAdminAssistantPage: () => {},
    },
    "@/lib/admin-client": { usePlatformAdminClient: () => client },
    "@/lib/platform-admin-authority": {
      usePlatformAdminAuthority: () => ({
        actorId: "client-actor",
        scopes:
          options.writable === false
            ? ["foundation:read"]
            : ["foundation:read", "foundation:write"],
      }),
    },
    "@/lib/i18n": { useTranslation: () => ({ locale: "zh", t: tt }) },
  });
  const Page = load<{ default: React.ComponentType }>(
    resolve(root, "app/pricing/page.tsx"),
  ).default;
  // Flush the workspace load and the subsequent subsidy request before
  // inspecting controls, including when the test runner is CPU-constrained.
  await act(async () => {
    render(React.createElement(Page));
  });
  return requests;
}

const button = (key: string) =>
  screen.getByRole("button", { name: tt(key) }) as HTMLButtonElement;
const click = (key: string) => fireEvent.click(button(key));
const field = (key: string) =>
  screen.getByLabelText(tt(key)) as HTMLInputElement;
const enter = (key: string, value: string) =>
  fireEvent.change(field(key), { target: { value } });
const publish = "pricing.action.publishSubsidyRule";
const create = "pricing.action.createSubsidyDraft";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("platform subsidy administration", () => {
  it("creates, edits and publishes the reviewed revision in Taipei time, then reads the history API", async () => {
    const requests = await mount({ empty: true });
    expect(button(create).disabled).toBe(false);
    expect(button(publish).disabled).toBe(true);
    expect(document.body.textContent).not.toMatch(/sb_v0[45]|輪椅|夜間機場/);
    click(create);
    enter("pricing.form.effectiveFrom", "2026-12-15T00:00");
    click("common.save");
    await screen.findByRole("button", { name: tt("common.edit") });
    expect(requests.at(-1)).toEqual({
      method: "POST",
      path: base,
      key: expect.stringMatching(/\S/),
      body: { effectiveFrom: draft.effective_from, effectiveTo: null },
    });
    click("common.edit");
    expect(field("pricing.form.effectiveFrom").value).toBe("2026-12-15T00:00");
    enter("pricing.form.effectiveTo", "2026-12-14T00:00");
    click("common.save");
    expect(requests.some((r) => r.method === "PATCH")).toBe(false);
    enter("pricing.form.effectiveTo", "2027-01-01T00:00");
    click("common.save");
    await waitFor(() =>
      expect(
        screen.queryByLabelText(tt("pricing.form.effectiveTo")),
      ).toBeNull(),
    );
    expect(requests.at(-1)).toEqual({
      method: "PATCH",
      path: base + "/7",
      key: expect.stringMatching(/\S/),
      body: {
        revision: 1,
        effectiveFrom: draft.effective_from,
        effectiveTo: edited.effective_to,
      },
    });
    click(publish);
    enter("pricing.subsidy.reason", "  ");
    expect(button("pricing.confirmPublish").disabled).toBe(true);
    enter("pricing.subsidy.reason", " 核准優惠補差 ");
    click("pricing.confirmPublish");
    await screen.findByText("principal_admin");
    expect(requests.at(-1)).toEqual({
      method: "POST",
      path: base + "/7/publish",
      key: expect.stringMatching(/\S/),
      body: { revision: 2, reason: "核准優惠補差" },
    });
    expect(
      screen.queryByRole("button", { name: tt("common.edit") }),
    ).toBeNull();
    click("pricing.tab.history");
    await screen.findByText("核准優惠補差");
    expect(requests.at(-1)?.path).toBe(base + "/versions");
    expect(document.body.textContent).toContain("2026-12-15 03:23:45");
    expect(document.body.textContent).not.toMatch(/sb_v0[45]|輪椅|夜間機場/);
  });
  it("reuses a lost create request's key until the payload changes or the form is reopened", async () => {
    const requests = await mount({ empty: true, loseCreateResponse: true });
    async function save() {
      const count = requests.length;
      await act(async () => {
        click("common.save");
      });
      expect(requests).toHaveLength(count + 1);
      expect(screen.getByText(tt("pricing.subsidy.failed"))).toBeTruthy();
      const request = requests.at(-1);
      expect(request).toMatchObject({
        method: "POST",
        path: base,
        key: expect.stringMatching(/\S/),
      });
      return request!.key;
    }
    click(create);
    enter("pricing.form.effectiveFrom", "2026-12-15T00:00");
    const first = await save();
    expect(await save()).toBe(first);
    enter("pricing.form.effectiveFrom", "2026-12-16T00:00");
    const changed = await save();
    expect(changed).not.toBe(first);
    click("common.cancel");
    click(create);
    enter("pricing.form.effectiveFrom", "2026-12-16T00:00");
    expect(await save()).not.toBe(changed);
  });
  it("confirms deletion of the selected draft only", async () => {
    const requests = await mount();
    fireEvent.click(
      await screen.findByRole("button", { name: tt("pricing.deleteDraft") }),
    );
    expect(requests.some((r) => r.method === "DELETE")).toBe(false);
    click("common.delete");
    await screen.findByText(tt("pricing.subsidy.empty"));
    expect(requests.at(-1)).toMatchObject({
      method: "DELETE",
      path: base + "/7?revision=1",
    });
  });
  it("preserves the draft when publication conflicts", async () => {
    const requests = await mount({ conflict: true });
    expect(button(publish).disabled).toBe(false);
    click(publish);
    enter("pricing.subsidy.reason", "確認");
    click("pricing.confirmPublish");
    await screen.findByText(tt("pricing.subsidy.overlap"));
    expect(field("pricing.subsidy.reason").value).toBe("確認");
    expect(screen.queryByText("principal_admin")).toBeNull();
    await act(async () => {
      click("pricing.confirmPublish");
    });
    enter("pricing.subsidy.reason", "更新理由");
    await act(async () => {
      click("pricing.confirmPublish");
    });
    const keys = requests
      .filter((r) => r.path === base + "/7/publish")
      .map((r) => r.key);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/\S/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(/\S/);
    expect(keys[2]).not.toBe(keys[0]);
  });
  it("shows a read-only user the live draft without permitting changes", async () => {
    await mount({ writable: false });
    await screen.findByText(tt("pricing.status.draft"));
    expect(button(create).disabled).toBe(true);
    expect(button(publish).disabled).toBe(true);
    expect(
      screen.queryByRole("button", { name: tt("common.edit") }),
    ).toBeNull();
  });
});
