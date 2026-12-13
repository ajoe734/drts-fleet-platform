import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiClientPkg from "@drts/api-client";
import * as contractsPkg from "@drts/contracts";
import * as uiWebPkg from "@drts/ui-web";
import { TENANT_LOCALE_COOKIE } from "@/lib/locale-config";
import type { Locale } from "@/lib/translations";

const APP_ROOT = resolve(__dirname, "../..");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function apiSuccessEnvelope(data: unknown) {
  return {
    success: true,
    data,
    meta: { requestId: "req-test-1", timestamp: "2026-12-09T12:00:00.000Z" },
  };
}

function apiErrorEnvelope(code: string, message: string, retryable = false) {
  return {
    error: {
      code,
      message,
      retryable,
      traceId: "trace-test-err",
    },
  };
}

function collectElements(
  node: React.ReactNode,
  predicate: (element: React.ReactElement<Record<string, unknown>>) => boolean,
  found: Array<React.ReactElement<Record<string, unknown>>> = [],
  skipExpandTypes: ReadonlySet<unknown> = new Set(),
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node) return found;
  if (Array.isArray(node)) {
    for (const child of node) {
      collectElements(child, predicate, found, skipExpandTypes);
    }
    return found;
  }
  if (!React.isValidElement(node)) return found;
  const element = node as React.ReactElement<Record<string, unknown>>;
  if (predicate(element)) {
    found.push(element);
    return found;
  }
  if (typeof element.type === "function" && !skipExpandTypes.has(element.type)) {
    const rendered = (
      element.type as (p: Record<string, unknown>) => React.ReactNode
    )(element.props);
    collectElements(rendered, predicate, found, skipExpandTypes);
    return found;
  }
  const props = element.props as {
    children?: React.ReactNode;
    actions?: React.ReactNode;
    columns?: Array<{ r?: (row: Record<string, unknown>) => React.ReactNode }>;
    rows?: Array<Record<string, unknown>>;
  };
  if (props.actions) {
    collectElements(props.actions, predicate, found, skipExpandTypes);
  }
  if (Array.isArray(props.columns) && Array.isArray(props.rows)) {
    for (const row of props.rows) {
      for (const col of props.columns) {
        if (typeof col.r === "function") {
          collectElements(col.r(row), predicate, found, skipExpandTypes);
        }
      }
    }
  }
  if (props.children) {
    collectElements(props.children, predicate, found, skipExpandTypes);
  }
  return found;
}

function createUsersTestLoader(options: {
  client: unknown;
  locale?: Locale;
  revalidatePath?: ReturnType<typeof vi.fn>;
  getTenantClientOverride?: () => Promise<unknown>;
}) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const revalidatePath = options.revalidatePath ?? vi.fn();
  const locale = options.locale ?? "en";

  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/contracts": contractsPkg,
    "@drts/ui-web": uiWebPkg,
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === TENANT_LOCALE_COOKIE ? { value: locale } : undefined,
      }),
    },
    "next/navigation": {
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
      redirect: vi.fn((url: string) => {
        throw new Error(`NEXT_REDIRECT:${url}`);
      }),
    },
    "next/cache": {
      revalidatePath,
    },
    "@/lib/api-client": {
      getTenantClient:
        options.getTenantClientOverride ?? (async () => options.client),
    },
  };

  const cache = new Map<string, unknown>();

  function load<T>(targetPath: string): T {
    const file = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`].find(
      existsSync,
    );
    if (!file) {
      throw new Error(`Missing module: ${targetPath}`);
    }
    if (cache.has(file)) {
      return cache.get(file) as T;
    }

    const mod = { exports: {} as Record<string, unknown> };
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
      if (id.endsWith(".css")) return {};
      if (id.startsWith("@/")) return load(resolve(APP_ROOT, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return realRequire(id);
    };

    new Function("require", "module", "exports", output)(
      requireLocal,
      mod,
      mod.exports,
    );
    return mod.exports as T;
  }

  return { load, revalidatePath };
}

function makeFormData(entries: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(entries)) {
    formData.set(key, value);
  }
  return formData;
}

const SAMPLE_ROLES: contractsPkg.TenantRoleCatalogRecord[] = [
  {
    roleCode: "tenant_admin",
    displayName: "Tenant Admin",
    description: "Full admin",
    assignable: true,
  },
  {
    roleCode: "tenant_ops_admin",
    displayName: "Tenant Ops Admin",
    description: "Ops admin",
    assignable: true,
  },
  {
    roleCode: "tenant_finance_admin",
    displayName: "Tenant Finance Admin",
    description: "Finance admin",
    assignable: true,
  },
  {
    roleCode: "tenant_viewer",
    displayName: "Tenant Viewer",
    description: "Read-only viewer",
    assignable: true,
  },
];

const SAMPLE_USERS: contractsPkg.TenantUserRoleRecord[] = [
  {
    userId: "u-admin-1",
    tenantId: "tenant-1",
    email: "admin@acme.test",
    displayName: "Admin One",
    roleCode: "tenant_admin",
    status: "active",
    approvalNotificationOptOut: false,
    invitedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  {
    userId: "u-invited-1",
    tenantId: "tenant-1",
    email: "pending@acme.test",
    displayName: "Pending User",
    roleCode: "tenant_viewer",
    status: "invited",
    approvalNotificationOptOut: false,
    invitedAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  },
  {
    userId: "u-suspended-1",
    tenantId: "tenant-1",
    email: "paused@acme.test",
    displayName: "Paused User",
    roleCode: "tenant_ops_admin",
    status: "suspended",
    approvalNotificationOptOut: false,
    invitedAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
  },
];

describe("TENANT-USERS-MANAGEMENT-ACTIONS-20261209", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("UsersPage UI action wiring", () => {
    it("wires invite, update_role, suspend, and resend_invitation to interactive UserActionControl when backend returns availableActions", async () => {
      const { load } = createUsersTestLoader({
        client: {
          getIdentityContext: async () => ({
            actorId: "u-admin-1",
            actorType: "tenant_admin",
            realm: "tenant",
            tenantId: "tenant-1",
            authMode: "jwt",
            roles: ["tenant_admin"],
            scopes: ["tenant:read", "tenant:write"],
          }),
          listTenantUsers: async () => ({
            items: [
              {
                ...SAMPLE_USERS[0]!,
                availableActions: [
                  { action: "update_role", enabled: true, riskLevel: "medium" },
                  { action: "suspend", enabled: true, riskLevel: "high" },
                ],
              },
              {
                ...SAMPLE_USERS[1]!,
                availableActions: [
                  {
                    action: "resend_invitation",
                    enabled: true,
                    riskLevel: "low",
                  },
                  { action: "update_role", enabled: true, riskLevel: "medium" },
                  { action: "suspend", enabled: true, riskLevel: "high" },
                ],
              },
            ],
            availableActions: [
              { action: "invite", enabled: true, riskLevel: "medium" },
              { action: "refresh", enabled: true, riskLevel: "low" },
            ],
          }),
          listTenantRoles: async () => SAMPLE_ROLES,
        },
      });

      const controlMod = load<{
        UserActionControl: React.ComponentType<Record<string, unknown>>;
      }>(resolve(APP_ROOT, "app/users/user-action-control"));
      const pageMod = load<{
        default: (props: {
          searchParams?: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/users/page"));

      const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
      const controls = collectElements(
        tree,
        (el) => el.type === controlMod.UserActionControl,
      );

      const actionKinds = controls.map((el) => el.props.actionKind);
      expect(actionKinds).toContain("invite");
      expect(actionKinds).toContain("update_role");
      expect(actionKinds).toContain("suspend");
      expect(actionKinds).toContain("resend_invitation");

      // Each UserActionControl renders a real interactive <button> with data-drt-operation
      for (const control of controls) {
        const html = renderToStaticMarkup(control);
        expect(html).toContain("<button");
        expect(html).toContain(
          `data-drt-operation="tenant-user-${String(control.props.actionKind)}"`,
        );
      }

      // Refresh remains an anchor link
      const refreshLinks = collectElements(
        tree,
        (el) =>
          el.type === "a" &&
          typeof el.props.href === "string" &&
          el.props.href.includes("refreshedAt="),
        [],
        new Set([controlMod.UserActionControl]),
      );
      expect(refreshLinks.length).toBeGreaterThanOrEqual(1);
    });

    it("supports canonical action aliases (create_tenant_user, update_tenant_role, resend_invite)", async () => {
      const { load } = createUsersTestLoader({
        client: {
          getIdentityContext: async () => ({
            actorId: "u-admin-1",
            actorType: "tenant_admin",
            realm: "tenant",
            tenantId: "tenant-1",
            authMode: "jwt",
            roles: ["tenant_admin"],
            scopes: ["tenant:read", "tenant:write"],
          }),
          listTenantUsers: async () => ({
            items: [
              {
                ...SAMPLE_USERS[1]!,
                availableActions: [
                  { action: "resend_invite", enabled: true, riskLevel: "low" },
                  {
                    action: "update_tenant_role",
                    enabled: true,
                    riskLevel: "medium",
                  },
                  { action: "suspend", enabled: true, riskLevel: "high" },
                ],
              },
            ],
            availableActions: [
              {
                action: "create_tenant_user",
                enabled: true,
                riskLevel: "medium",
              },
            ],
          }),
          listTenantRoles: async () => SAMPLE_ROLES,
        },
      });

      const controlMod = load<{
        UserActionControl: React.ComponentType<Record<string, unknown>>;
      }>(resolve(APP_ROOT, "app/users/user-action-control"));
      const pageMod = load<{
        default: (props: {
          searchParams?: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/users/page"));

      const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
      const controls = collectElements(
        tree,
        (el) => el.type === controlMod.UserActionControl,
      );

      expect(controls.map((el) => el.props.actionKind).sort()).toEqual([
        "invite",
        "resend_invitation",
        "suspend",
        "update_role",
      ]);
    });

    it("derives interactive fallback actions when GET /api/tenant/users returns plain items without availableActions", async () => {
      const { load } = createUsersTestLoader({
        client: {
          getIdentityContext: async () => ({
            actorId: "u-admin-1",
            actorType: "tenant_admin",
            realm: "tenant",
            tenantId: "tenant-1",
            authMode: "jwt",
            roles: ["tenant_admin"],
            scopes: ["tenant:read", "tenant:write"],
          }),
          listTenantUsers: async () => ({
            items: SAMPLE_USERS,
          }),
          listTenantRoles: async () => SAMPLE_ROLES,
        },
      });

      const controlMod = load<{
        UserActionControl: React.ComponentType<Record<string, unknown>>;
      }>(resolve(APP_ROOT, "app/users/user-action-control"));
      const pageMod = load<{
        default: (props: {
          searchParams?: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/users/page"));

      const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
      const controls = collectElements(
        tree,
        (el) => el.type === controlMod.UserActionControl,
      );

      const inviteControls = controls.filter(
        (el) => el.props.actionKind === "invite",
      );
      expect(inviteControls).toHaveLength(1);
      expect(
        (inviteControls[0]!.props.descriptor as { enabled: boolean }).enabled,
      ).toBe(true);

      const resendControls = controls.filter(
        (el) => el.props.actionKind === "resend_invitation",
      );
      expect(resendControls).toHaveLength(1);
      expect(
        (resendControls[0]!.props.user as { userId: string }).userId,
      ).toBe("u-invited-1");

      // Suspended user has suspend disabled with USER_ALREADY_SUSPENDED
      const suspendedRowSuspend = controls.find(
        (el) =>
          el.props.actionKind === "suspend" &&
          (el.props.user as { userId?: string } | undefined)?.userId ===
            "u-suspended-1",
      );
      expect(suspendedRowSuspend).toBeDefined();
      expect(
        suspendedRowSuspend!.props.descriptor as {
          enabled: boolean;
          disabledReasonCode?: string;
        },
      ).toMatchObject({
        enabled: false,
        disabledReasonCode: "USER_ALREADY_SUSPENDED",
      });

      // Last active admin metadata is passed to the admin row controls
      const adminRowSuspend = controls.find(
        (el) =>
          el.props.actionKind === "suspend" &&
          (el.props.user as { userId?: string } | undefined)?.userId ===
            "u-admin-1",
      );
      expect(adminRowSuspend?.props.isLastActiveAdmin).toBe(true);
      expect(adminRowSuspend?.props.isSelf).toBe(true);
    });

    it("disables all 4 management actions with AUTH_SCOPE_DENIED when identity lacks tenant:write", async () => {
      const { load } = createUsersTestLoader({
        client: {
          getIdentityContext: async () => ({
            actorId: "u-viewer-1",
            actorType: "tenant_admin",
            realm: "tenant",
            tenantId: "tenant-1",
            authMode: "jwt",
            roles: ["tenant_viewer"],
            scopes: ["tenant:read"],
          }),
          listTenantUsers: async () => ({
            items: SAMPLE_USERS,
          }),
          listTenantRoles: async () => SAMPLE_ROLES,
        },
      });

      const controlMod = load<{
        UserActionControl: React.ComponentType<Record<string, unknown>>;
      }>(resolve(APP_ROOT, "app/users/user-action-control"));
      const pageMod = load<{
        default: (props: {
          searchParams?: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/users/page"));

      const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
      const controls = collectElements(
        tree,
        (el) => el.type === controlMod.UserActionControl,
      );

      expect(controls.length).toBeGreaterThanOrEqual(4);
      for (const control of controls) {
        expect(
          control.props.descriptor as {
            enabled: boolean;
            disabledReasonCode?: string;
          },
        ).toMatchObject({
          enabled: false,
          disabledReasonCode: "AUTH_SCOPE_DENIED",
        });
        const html = renderToStaticMarkup(control);
        expect(html).toContain("disabled");
      }
    });

    it("wires the empty-state Invite CTA when only the sole tenant admin exists", async () => {
      const { load } = createUsersTestLoader({
        client: {
          getIdentityContext: async () => ({
            actorId: "u-admin-1",
            actorType: "tenant_admin",
            realm: "tenant",
            tenantId: "tenant-1",
            authMode: "jwt",
            roles: ["tenant_admin"],
            scopes: ["tenant:read", "tenant:write"],
          }),
          listTenantUsers: async () => ({
            items: [SAMPLE_USERS[0]!],
          }),
          listTenantRoles: async () => SAMPLE_ROLES,
        },
      });

      const controlMod = load<{
        UserActionControl: React.ComponentType<Record<string, unknown>>;
      }>(resolve(APP_ROOT, "app/users/user-action-control"));
      const pageMod = load<{
        default: (props: {
          searchParams?: Promise<Record<string, string>>;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/users/page"));

      const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
      const inviteControls = collectElements(
        tree,
        (el) =>
          el.type === controlMod.UserActionControl &&
          el.props.actionKind === "invite",
      );

      // Header Invite + EmptyState Invite CTA are both wired
      expect(inviteControls).toHaveLength(2);
    });
  });

  describe("Server Actions against real ApiClient HTTP contracts", () => {
    function setupActionHarness(locale: Locale = "en") {
      const requests: Array<{
        url: string;
        method: string;
        body: unknown;
        headers: Record<string, string>;
      }> = [];
      const client = apiClientPkg.createTenantBearerClient(
        "http://api.test.internal",
        "tok-tenant-admin",
        "tenant-1",
      );
      const { load, revalidatePath } = createUsersTestLoader({
        client,
        locale,
      });
      const actions = load<{
        inviteTenantUserAction: (formData: FormData) => Promise<{
          ok: boolean;
          action: string;
          code?: string;
          message: string;
          user?: contractsPkg.TenantUserRoleRecord;
          invitation?: contractsPkg.TenantInvitationView | null;
        }>;
        updateTenantUserRoleAction: (formData: FormData) => Promise<{
          ok: boolean;
          action: string;
          code?: string;
          message: string;
          user?: contractsPkg.TenantUserRoleRecord;
        }>;
        suspendTenantUserAction: (formData: FormData) => Promise<{
          ok: boolean;
          action: string;
          code?: string;
          message: string;
          user?: contractsPkg.TenantUserRoleRecord;
        }>;
        resendTenantInvitationAction: (formData: FormData) => Promise<{
          ok: boolean;
          action: string;
          code?: string;
          message: string;
          invitation?: contractsPkg.TenantInvitationView | null;
        }>;
      }>(resolve(APP_ROOT, "app/users/actions"));

      const controlMod = load<{
        dispatchTenantUserAction: (
          kind: "invite" | "update_role" | "suspend" | "resend_invitation",
          formData: FormData,
        ) => Promise<{ ok: boolean; action: string; code?: string; message: string }>;
      }>(resolve(APP_ROOT, "app/users/user-action-control"));

      const stubFetch = (handler: (req: RequestInfo | URL, init?: RequestInit) => Response) => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const headersObj: Record<string, string> = {};
            const rawHeaders = init?.headers;
            if (rawHeaders instanceof Headers) {
              rawHeaders.forEach((v, k) => {
                headersObj[k.toLowerCase()] = v;
              });
            } else if (rawHeaders && typeof rawHeaders === "object") {
              for (const [k, v] of Object.entries(
                rawHeaders as Record<string, string>,
              )) {
                headersObj[k.toLowerCase()] = v;
              }
            }
            requests.push({
              url: String(input),
              method: init?.method ?? "GET",
              body:
                typeof init?.body === "string"
                  ? JSON.parse(init.body)
                  : undefined,
              headers: headersObj,
            });
            return handler(input, init);
          }),
        );
      };

      return { actions, controlMod, revalidatePath, requests, stubFetch };
    }

    it("invites a tenant user via POST /api/tenant/users and revalidates /users", async () => {
      const { actions, revalidatePath, requests, stubFetch } =
        setupActionHarness("en");
      stubFetch(() =>
        jsonResponse(
          apiSuccessEnvelope({
            userId: "tenant_user_new_1",
            tenantId: "tenant-1",
            email: "ops.new@acme.test",
            displayName: "Ops New",
            roleCode: "tenant_ops_admin",
            status: "invited",
            approvalNotificationOptOut: false,
            invitedAt: "2026-12-09T12:00:00.000Z",
            updatedAt: "2026-12-09T12:00:00.000Z",
            invitation: {
              invitationId: "inv-1",
              deliveryStatus: "queued",
              deliveryId: "del-1",
              expiresAt: "2026-12-16T12:00:00.000Z",
              acceptedAt: null,
              revokedAt: null,
            },
          }),
        ),
      );

      const result = await actions.inviteTenantUserAction(
        makeFormData({
          email: "  Ops.New@Acme.Test ",
          displayName: " Ops New ",
          roleCode: "tenant_ops_admin",
        }),
      );

      expect(result.ok).toBe(true);
      expect(result.user?.email).toBe("ops.new@acme.test");
      expect(result.invitation?.invitationId).toBe("inv-1");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        url: "http://api.test.internal/api/tenant/users",
        method: "POST",
        body: {
          email: "ops.new@acme.test",
          displayName: "Ops New",
          roleCode: "tenant_ops_admin",
        },
      });
      expect(requests[0]!.headers.authorization).toBe(
        "Bearer tok-tenant-admin",
      );
      expect(requests[0]!.headers["x-tenant-id"]).toBe("tenant-1");
      expect(revalidatePath).toHaveBeenCalledWith("/users");
      expect(revalidatePath).toHaveBeenCalledWith("/audit");
    });

    it("rejects malformed invite input before calling the backend API", async () => {
      const { actions, requests, stubFetch } = setupActionHarness("en");
      stubFetch(() => jsonResponse(apiSuccessEnvelope({})));

      const badEmail = await actions.inviteTenantUserAction(
        makeFormData({
          email: "not-an-email",
          displayName: "Ops New",
          roleCode: "tenant_ops_admin",
        }),
      );
      expect(badEmail).toMatchObject({
        ok: false,
        action: "invite",
        code: "VALIDATION_ERROR",
      });
      expect(requests).toHaveLength(0);
    });

    it("handles duplicate invitation (409 TENANT_USER_EXISTS) in English and zh-TW", async () => {
      for (const locale of ["en", "zh"] as const) {
        const { actions, stubFetch } = setupActionHarness(locale);
        stubFetch(() =>
          jsonResponse(
            apiErrorEnvelope(
              "TENANT_USER_EXISTS",
              "A tenant user with this email already exists.",
            ),
            409,
          ),
        );

        const result = await actions.inviteTenantUserAction(
          makeFormData({
            email: "admin@acme.test",
            displayName: "Duplicate User",
            roleCode: "tenant_viewer",
          }),
        );

        expect(result).toMatchObject({
          ok: false,
          action: "invite",
          code: "TENANT_USER_EXISTS",
        });
        if (locale === "en") {
          expect(result.message).toContain("already exists");
        } else {
          expect(result.message).toContain("已存在");
        }
      }
    });

    it("handles insufficient permission (403 AUTH_SCOPE_DENIED) and step-up required (403 STEP_UP_REQUIRED)", async () => {
      const { actions, stubFetch } = setupActionHarness("zh");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "AUTH_SCOPE_DENIED",
            "Missing required scope: tenant:write",
          ),
          403,
        ),
      );
      const denied = await actions.inviteTenantUserAction(
        makeFormData({
          email: "viewer.try@acme.test",
          displayName: "Viewer Try",
          roleCode: "tenant_viewer",
        }),
      );
      expect(denied).toMatchObject({
        ok: false,
        action: "invite",
        code: "AUTH_SCOPE_DENIED",
      });
      expect(denied.message).toContain("權限");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "STEP_UP_REQUIRED",
            "Recent step-up authentication is required.",
          ),
          403,
        ),
      );
      const stepUp = await actions.inviteTenantUserAction(
        makeFormData({
          email: "stepup@acme.test",
          displayName: "Step Up",
          roleCode: "tenant_admin",
        }),
      );
      expect(stepUp).toMatchObject({
        ok: false,
        action: "invite",
        code: "STEP_UP_REQUIRED",
      });
      expect(stepUp.message).toContain("Step-up");
    });

    it("updates a tenant user role via POST /api/tenant/users/:userId/role", async () => {
      const { actions, revalidatePath, requests, stubFetch } =
        setupActionHarness("en");
      stubFetch(() =>
        jsonResponse(
          apiSuccessEnvelope({
            ...SAMPLE_USERS[1]!,
            roleCode: "tenant_finance_admin",
            updatedAt: "2026-12-09T12:10:00.000Z",
          }),
        ),
      );

      const result = await actions.updateTenantUserRoleAction(
        makeFormData({
          userId: "u-invited-1",
          roleCode: "tenant_finance_admin",
        }),
      );

      expect(result.ok).toBe(true);
      expect(result.user?.roleCode).toBe("tenant_finance_admin");
      expect(requests[0]).toMatchObject({
        url: "http://api.test.internal/api/tenant/users/u-invited-1/role",
        method: "POST",
        body: { roleCode: "tenant_finance_admin" },
      });
      expect(revalidatePath).toHaveBeenCalledWith("/users");
    });

    it("handles last active admin and self-role-change errors on update_role", async () => {
      const { actions, stubFetch } = setupActionHarness("en");

      for (const [status, code] of [
        [409, "TENANT_LAST_ADMIN_REQUIRED"],
        [400, "CANNOT_REMOVE_LAST_ADMIN"],
      ] as const) {
        stubFetch(() =>
          jsonResponse(
            apiErrorEnvelope(code, "Last active admin required."),
            status,
          ),
        );
        const res = await actions.updateTenantUserRoleAction(
          makeFormData({ userId: "u-admin-1", roleCode: "tenant_viewer" }),
        );
        expect(res).toMatchObject({
          ok: false,
          action: "update_role",
          code,
        });
        expect(res.message.toLowerCase()).toContain("last active");
      }

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "TENANT_SELF_ROLE_CHANGE_DENIED",
            "Tenant users cannot change their own role or account status.",
          ),
          403,
        ),
      );
      const selfRes = await actions.updateTenantUserRoleAction(
        makeFormData({ userId: "u-admin-1", roleCode: "tenant_ops_admin" }),
      );
      expect(selfRes).toMatchObject({
        ok: false,
        action: "update_role",
        code: "TENANT_SELF_ROLE_CHANGE_DENIED",
      });
      expect(selfRes.message.toLowerCase()).toContain("own role");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "SELF_ELEVATION_FORBIDDEN",
            "Self-elevation of roles is forbidden.",
          ),
          403,
        ),
      );
      const elevationRes = await actions.updateTenantUserRoleAction(
        makeFormData({ userId: "u-ops-1", roleCode: "tenant_admin" }),
      );
      expect(elevationRes).toMatchObject({
        ok: false,
        action: "update_role",
        code: "SELF_ELEVATION_FORBIDDEN",
      });
    });

    it("suspends a tenant user via POST /api/tenant/users/:userId/role with status=suspended and handles last-admin / permission errors", async () => {
      const { actions, revalidatePath, requests, stubFetch } =
        setupActionHarness("zh");

      stubFetch(() =>
        jsonResponse(
          apiSuccessEnvelope({
            ...SAMPLE_USERS[1]!,
            status: "suspended",
            updatedAt: "2026-12-09T12:15:00.000Z",
          }),
        ),
      );

      const okRes = await actions.suspendTenantUserAction(
        makeFormData({
          userId: "u-invited-1",
          roleCode: "tenant_viewer",
        }),
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.user?.status).toBe("suspended");
      expect(requests[0]).toMatchObject({
        url: "http://api.test.internal/api/tenant/users/u-invited-1/role",
        method: "POST",
        body: { roleCode: "tenant_viewer", status: "suspended" },
      });
      expect(revalidatePath).toHaveBeenCalledWith("/users");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "TENANT_LAST_ADMIN_REQUIRED",
            "At least one other active tenant administrator is required.",
          ),
          409,
        ),
      );
      const lastAdminRes = await actions.suspendTenantUserAction(
        makeFormData({
          userId: "u-admin-1",
          roleCode: "tenant_admin",
        }),
      );
      expect(lastAdminRes).toMatchObject({
        ok: false,
        action: "suspend",
        code: "TENANT_LAST_ADMIN_REQUIRED",
      });
      expect(lastAdminRes.message).toContain("最後一位");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "TENANT_SCOPE_MISMATCH",
            "Cross-tenant identity mutation is forbidden.",
          ),
          403,
        ),
      );
      const scopeRes = await actions.suspendTenantUserAction(
        makeFormData({
          userId: "u-other-tenant",
          roleCode: "tenant_viewer",
        }),
      );
      expect(scopeRes).toMatchObject({
        ok: false,
        action: "suspend",
        code: "TENANT_SCOPE_MISMATCH",
      });
      expect(scopeRes.message).toContain("權限");
    });

    it("resends an invitation via POST /api/tenant/users/:userId/invitation/resend and handles non-pending / unavailable errors", async () => {
      const { actions, revalidatePath, requests, stubFetch } =
        setupActionHarness("en");

      stubFetch(() =>
        jsonResponse(
          apiSuccessEnvelope({
            invitationId: "inv-resend-2",
            deliveryStatus: "queued",
            deliveryId: "del-2",
            expiresAt: "2026-12-16T12:20:00.000Z",
            acceptedAt: null,
            revokedAt: null,
          }),
        ),
      );

      const okRes = await actions.resendTenantInvitationAction(
        makeFormData({ userId: "u-invited-1" }),
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.invitation?.invitationId).toBe("inv-resend-2");
      expect(requests[0]).toMatchObject({
        url: "http://api.test.internal/api/tenant/users/u-invited-1/invitation/resend",
        method: "POST",
      });
      expect(revalidatePath).toHaveBeenCalledWith("/users");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "TENANT_INVITATION_NOT_PENDING",
            "Only an invited tenant user can receive a replacement invitation.",
          ),
          409,
        ),
      );
      const notPending = await actions.resendTenantInvitationAction(
        makeFormData({ userId: "u-admin-1" }),
      );
      expect(notPending).toMatchObject({
        ok: false,
        action: "resend_invitation",
        code: "TENANT_INVITATION_NOT_PENDING",
      });
      expect(notPending.message.toLowerCase()).toContain("pending invitation");

      stubFetch(() =>
        jsonResponse(
          apiErrorEnvelope(
            "IDENTITY_AUTHORITY_UNAVAILABLE",
            "Tenant invitation delivery requires the identity authority.",
          ),
          503,
        ),
      );
      const unavailable = await actions.resendTenantInvitationAction(
        makeFormData({ userId: "u-invited-1" }),
      );
      expect(unavailable).toMatchObject({
        ok: false,
        action: "resend_invitation",
        code: "IDENTITY_AUTHORITY_UNAVAILABLE",
      });
    });

    it("routes all 4 action kinds through dispatchTenantUserAction to their real API paths", async () => {
      const { controlMod, requests, stubFetch } = setupActionHarness("en");
      stubFetch(() =>
        jsonResponse(
          apiSuccessEnvelope({
            ...SAMPLE_USERS[1]!,
            invitationId: "inv-3",
            deliveryStatus: "queued",
            deliveryId: "del-3",
            expiresAt: "2026-12-16T12:20:00.000Z",
            acceptedAt: null,
            revokedAt: null,
          }),
        ),
      );

      const inviteRes = await controlMod.dispatchTenantUserAction(
        "invite",
        makeFormData({
          email: "d1@acme.test",
          displayName: "D1",
          roleCode: "tenant_viewer",
        }),
      );
      const roleRes = await controlMod.dispatchTenantUserAction(
        "update_role",
        makeFormData({ userId: "u-1", roleCode: "tenant_ops_admin" }),
      );
      const suspendRes = await controlMod.dispatchTenantUserAction(
        "suspend",
        makeFormData({ userId: "u-1", roleCode: "tenant_ops_admin" }),
      );
      const resendRes = await controlMod.dispatchTenantUserAction(
        "resend_invitation",
        makeFormData({ userId: "u-1" }),
      );

      expect([inviteRes.ok, roleRes.ok, suspendRes.ok, resendRes.ok]).toEqual([
        true,
        true,
        true,
        true,
      ]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST http://api.test.internal/api/tenant/users",
        "POST http://api.test.internal/api/tenant/users/u-1/role",
        "POST http://api.test.internal/api/tenant/users/u-1/role",
        "POST http://api.test.internal/api/tenant/users/u-1/invitation/resend",
      ]);
    });

    it("rethrows Next.js login redirects instead of swallowing them as action errors", async () => {
      const { load } = createUsersTestLoader({
        client: null,
        getTenantClientOverride: async () => {
          const redirectError = new Error("NEXT_REDIRECT:/login") as Error & {
            digest?: string;
          };
          redirectError.digest = "NEXT_REDIRECT;replace;/login;307;";
          throw redirectError;
        },
      });
      const actions = load<{
        inviteTenantUserAction: (formData: FormData) => Promise<unknown>;
      }>(resolve(APP_ROOT, "app/users/actions"));

      await expect(
        actions.inviteTenantUserAction(
          makeFormData({
            email: "new@acme.test",
            displayName: "New User",
            roleCode: "tenant_viewer",
          }),
        ),
      ).rejects.toThrow("NEXT_REDIRECT:/login");
    });

    it("extracts domain error codes from raw JSON error bodies even when traceId is omitted", async () => {
      const { actions, stubFetch } = setupActionHarness("en");
      stubFetch(() =>
        jsonResponse(
          {
            error: {
              code: "TENANT_USER_EXISTS",
              message: "Duplicate user email.",
            },
          },
          409,
        ),
      );

      const res = await actions.inviteTenantUserAction(
        makeFormData({
          email: "dup@acme.test",
          displayName: "Dup User",
          roleCode: "tenant_viewer",
        }),
      );
      expect(res).toMatchObject({
        ok: false,
        action: "invite",
        code: "TENANT_USER_EXISTS",
      });
      expect(res.message).toContain("already exists");
    });
  });
});
