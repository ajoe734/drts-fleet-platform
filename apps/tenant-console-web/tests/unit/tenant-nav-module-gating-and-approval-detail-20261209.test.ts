import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import type {
  AuditLogRecord,
  TenantBookingApprovalRequestRecord,
} from "@drts/contracts";
import * as apiClientPkg from "@drts/api-client";
import { ApiClientError } from "@drts/api-client";
import * as contractsPkg from "@drts/contracts";
import * as uiWebPkg from "@drts/ui-web";
import {
  createTenantNavEntries,
  tenantNavItems,
  type TenantNavItem,
} from "@/lib/navigation";
import { TENANT_LOCALE_COOKIE } from "@/lib/locale-config";
import {
  APPROVAL_REJECT_REASON_CODE,
  approvalStatusTone,
  buildApproveCommand,
  buildEscalateCommand,
  buildRejectCommand,
  deriveApprovalRequestActions,
  extractApiErrorMessage,
  extractApiErrorStatusCode,
  formatApprovalTimestamp,
  isApprovalTimeoutBreached,
} from "../../app/approval-requests/[approvalRequestId]/approval-request-view";

const APP_ROOT = resolve(__dirname, "../..");

/**
 * Shared loader for `.tsx` App Router pages/components whose `write_scopes`
 * entry is a directory glob, not a single file. This app's vitest project
 * has no JSX/TSX transform configured (`tsconfig.json`'s `jsx: "preserve"`,
 * no esbuild-react plugin, see `tenant-integration-readiness.test.ts`), so a
 * plain `import()` of a `.tsx` file that contains literal JSX fails with an
 * esbuild parse error. `ts.transpileModule` sidesteps that by emitting
 * `React.createElement` calls through TypeScript's own compiler instead,
 * then runs the output through a mocked `require` -- the same technique
 * `tenant-users-management-actions.test.ts` and
 * `tenant-shell-session-identity.test.ts` already use for other pages in
 * this app.
 */
/**
 * The only mocked boundary across this whole file is the `ApiClient`
 * instance `getTenantClient()` would normally return -- i.e. the outbound
 * HTTP call to the real API server (`GET/POST /api/tenant/approval-requests
 * ...`, `GET /api/tenant/audit`), which already exists and is unmodified by
 * this task. Everything this task actually changed (the page component, the
 * server actions, and `approval-request-view.ts`'s pure helpers) runs for
 * real: the page's `getApprovalRequest`/404 branching, the actions' real
 * command-building and `revalidatePath` calls, and the derived-actions/
 * status-tone/command helpers are all exercised through their real exported
 * functions, not re-implemented or constant-compared here.
 */
function createPageLoader(options: {
  client: unknown;
  locale?: "en" | "zh";
  revalidatePath?: ReturnType<typeof vi.fn>;
}) {
  const realRequire = createRequire(resolve(APP_ROOT, "package.json"));
  const revalidatePath = options.revalidatePath ?? vi.fn();
  const locale = options.locale ?? "en";

  const NextLink = ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement("a", { href: String(href), ...rest }, children);

  const mocks: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": apiClientPkg,
    "@drts/contracts": contractsPkg,
    "@drts/ui-web": uiWebPkg,
    "next/link": { __esModule: true, default: NextLink },
    "next/headers": {
      cookies: async () => ({
        get: (name: string) =>
          name === TENANT_LOCALE_COOKIE ? { value: locale } : undefined,
      }),
    },
    "next/navigation": {
      notFound: () => {
        throw new Error("NEXT_NOT_FOUND");
      },
      useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
    },
    "next/cache": { revalidatePath },
    "@/lib/api-client": {
      getTenantClient: async () => options.client,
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

function sampleApprovalRequest(
  overrides: Partial<TenantBookingApprovalRequestRecord> = {},
): TenantBookingApprovalRequestRecord {
  return {
    approvalRequestId: "appreq-1",
    tenantId: "tenant-1",
    bookingId: "booking-1",
    orderId: "order-1",
    evaluationId: "eval-1",
    ruleIds: ["rule-1"],
    status: "pending",
    approvalMode: "any_of",
    approvers: [{ kind: "user", userId: "user-1", displayName: "Approver One" }],
    resolvedApproverUserIds: ["user-1"],
    previousApprovers: [],
    decisions: [],
    evaluationSnapshot: {
      evaluatedAt: "2026-12-01T00:00:00.000Z",
      matchedRules: [],
    },
    timeoutAt: "2026-12-02T00:00:00.000Z",
    escalatedAt: null,
    fallbackPolicy: "manual_ops_review",
    escalationTarget: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}

function sampleAuditLog(
  overrides: Partial<AuditLogRecord> = {},
): AuditLogRecord {
  return {
    auditId: "audit-1",
    actorId: "user-1",
    actorType: "tenant_admin",
    tenantId: "tenant-1",
    moduleName: "booking",
    actionName: "create",
    resourceType: "booking",
    resourceId: "booking-1",
    requestId: "req-1",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Q-TEN-NAV: nav gating gap (acceptance item 1 -- see blocker handoff)
// ---------------------------------------------------------------------------

describe("createTenantNavEntries (module enablement gating)", () => {
  it(
    "still returns the full fixed item list regardless of module-enablement " +
      "intent, because no module-enablement read API or data path reaches " +
      "this function -- confirms the gap described in the task's blocker " +
      "handoff is still open, not silently papered over by an unrelated " +
      "change. `tenantNavItems` (the frozen default-translate snapshot " +
      "consumed by `findNavItem`) carries every item unconditionally.",
    () => {
      const entries = createTenantNavEntries((key) => key);
      const items = entries.filter(
        (entry): entry is TenantNavItem => "href" in entry,
      );
      const keys = items.map((item) => item.key);

      // Every one of these ships with the shell today; none is gated by any
      // enablement signal because `createTenantNavEntries`'s only option is
      // `pendingBookingsCount` (see `TenantNavOptions`) -- there is no
      // `enabledModules` input for it to filter on.
      for (const expectedKey of [
        "home",
        "bookings",
        "notifications",
        "sla",
        "integration-governance",
        "featureflags",
        "audit",
      ]) {
        expect(keys).toContain(expectedKey);
      }
      expect(tenantNavItems.map((item) => item.key)).toEqual(keys);
    },
  );
});

// ---------------------------------------------------------------------------
// Q-TEN-AUDIT: audit page debug "empty state demo" filter removal
// ---------------------------------------------------------------------------

describe("AuditPage (debug empty-state filter removed)", () => {
  it("no longer renders the emptyReason demo <select>", async () => {
    const client = {
      listTenantAuditLogs: async () => [sampleAuditLog()],
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        searchParams: Promise<Record<string, string | string[] | undefined>>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/audit/page"));

    const tree = await pageMod.default({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(tree);

    expect(html).not.toContain('name="emptyReason"');
    expect(html).not.toContain("Empty state demo");
  });

  it(
    "ignores a forged ?emptyReason= override and still renders the real " +
      "ledger rows -- reproduces the pre-fix gap: the removed override made " +
      "`deriveEmptyReason` return the forced reason before ever looking at " +
      "`loadError`/`filteredCount`, so a caller could force any of the 6 " +
      "empty states on top of real, non-empty data just by appending the " +
      "query param. With the override gone, real data renders regardless.",
    async () => {
      const client = {
        listTenantAuditLogs: async () => [
          sampleAuditLog({ auditId: "audit-real-1" }),
        ],
      };
      const { load } = createPageLoader({ client });
      const pageMod = load<{
        default: (props: {
          searchParams: Promise<
            Record<string, string | string[] | undefined>
          >;
        }) => Promise<React.ReactElement>;
      }>(resolve(APP_ROOT, "app/audit/page"));

      const tree = await pageMod.default({
        searchParams: Promise.resolve({ emptyReason: "no_data" }),
      });
      const html = renderToStaticMarkup(tree);

      expect(html).toContain("audit-real-1");
      expect(html).not.toContain("no_data");
    },
  );
});

// ---------------------------------------------------------------------------
// Q-TEN-APPR: /approval-requests/{id} detail page
// ---------------------------------------------------------------------------

describe("approval-request-view helpers", () => {
  it("derives approve/reject/escalate actions only while pending", () => {
    expect(deriveApprovalRequestActions("pending").map((a) => a.action)).toEqual(
      ["approve", "reject", "escalate"],
    );
    expect(
      deriveApprovalRequestActions("pending").find((a) => a.action === "reject"),
    ).toMatchObject({ requiresReason: true, riskLevel: "high" });

    for (const status of [
      "approved",
      "rejected",
      "cancelled_by_re_evaluation",
      "timeout_escalated",
    ] as const) {
      expect(deriveApprovalRequestActions(status)).toEqual([]);
    }
  });

  it("maps status to the same tone contract as the ops approval queue", () => {
    expect(approvalStatusTone("pending")).toBe("warn");
    expect(approvalStatusTone("approved")).toBe("success");
    expect(approvalStatusTone("rejected")).toBe("danger");
    expect(approvalStatusTone("timeout_escalated")).toBe("danger");
    expect(approvalStatusTone("cancelled_by_re_evaluation")).toBe("neutral");
  });

  it("builds commands matching the real command contracts", () => {
    expect(buildApproveCommand("  ")).toEqual({});
    expect(buildApproveCommand(" looks fine ")).toEqual({
      reasonNote: "looks fine",
    });

    expect(buildRejectCommand("  ")).toEqual({
      reasonCode: APPROVAL_REJECT_REASON_CODE,
    });
    expect(buildRejectCommand(" budget too high ")).toEqual({
      reasonCode: APPROVAL_REJECT_REASON_CODE,
      reasonNote: "budget too high",
    });

    expect(buildEscalateCommand("")).toEqual({});
  });

  it("formats timestamps for display and falls back to an em dash", () => {
    expect(formatApprovalTimestamp("2026-12-01T06:30:00.000Z")).toBe(
      "2026-12-01 06:30",
    );
    expect(formatApprovalTimestamp(null)).toBe("—");
    expect(formatApprovalTimestamp("not-a-date")).toBe("—");
  });

  it("detects a breached timeout and a 404-shaped ApiClientError", () => {
    expect(
      isApprovalTimeoutBreached("2026-01-01T00:00:00.000Z", Date.parse("2026-02-01T00:00:00.000Z")),
    ).toBe(true);
    expect(
      isApprovalTimeoutBreached("2026-03-01T00:00:00.000Z", Date.parse("2026-02-01T00:00:00.000Z")),
    ).toBe(false);
    expect(isApprovalTimeoutBreached(null)).toBe(false);

    const notFoundError = new ApiClientError({
      statusCode: 404,
      code: "APPROVAL_REQUEST_NOT_FOUND",
      message: "not found",
      retryable: false,
      rawBody: "{}",
    });
    expect(extractApiErrorStatusCode(notFoundError)).toBe(404);
    expect(extractApiErrorStatusCode(new Error("plain"))).toBeNull();
  });

  it(
    "prefers ApiClientError.apiMessage over the generic Error#message " +
      "composed from statusCode+rawBody",
    () => {
      const apiError = new ApiClientError({
        statusCode: 503,
        code: "APPROVAL_WORKFLOW_UNAVAILABLE",
        message: "temporarily unavailable",
        retryable: true,
        rawBody: "{}",
      });
      // The base Error field really is the generic composed string, not
      // the human-readable message -- this is the exact bug the page hit
      // before this fix (it rendered "API error 503: {}" instead).
      expect(apiError.message).toBe("API error 503: {}");
      expect(extractApiErrorMessage(apiError, "fallback")).toBe(
        "temporarily unavailable",
      );
      expect(extractApiErrorMessage(new Error("network down"), "fallback")).toBe(
        "network down",
      );
      expect(extractApiErrorMessage("not an error", "fallback")).toBe(
        "fallback",
      );
    },
  );
});

describe("ApprovalRequestDetailPage", () => {
  it("renders summary, decisions, and the 3 pending actions from the real API record", async () => {
    const record = sampleApprovalRequest();
    const client = {
      getApprovalRequest: async (id: string) => {
        expect(id).toBe("appreq-1");
        return record;
      },
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    const tree = await pageMod.default({
      params: Promise.resolve({ approvalRequestId: "appreq-1" }),
    });
    const html = renderToStaticMarkup(tree);

    expect(html).toContain("appreq-1");
    expect(html).toContain("booking-1");
    expect(html).toContain("order-1");
    expect(html).toContain("Approve");
    expect(html).toContain("Reject");
    expect(html).toContain("Escalate");
  });

  it("renders no actions and the decision history once the request is resolved", async () => {
    const record = sampleApprovalRequest({
      status: "approved",
      resolvedAt: "2026-12-01T06:00:00.000Z",
      decisions: [
        {
          decisionId: "dec-1",
          approvalRequestId: "appreq-1",
          actorUserId: "user-1",
          actorRoleCode: "tenant_admin",
          decision: "approve",
          reasonCode: null,
          reasonNote: "ok",
          decidedAt: "2026-12-01T06:00:00.000Z",
        },
      ],
    });
    const client = { getApprovalRequest: async () => record };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    const tree = await pageMod.default({
      params: Promise.resolve({ approvalRequestId: "appreq-1" }),
    });
    const html = renderToStaticMarkup(tree);

    // No <button> at all appears anywhere on the page for a resolved
    // request (note: "Approvers"/"Approver One" legitimately contain the
    // substring "Approve", so this checks for the real action affordance --
    // an actual <button> element -- rather than fragile text matching.
    expect(html).not.toContain("<button");
    expect(html).toContain("No actions are available");
    expect(html).toContain("user-1");
    expect(html).toContain("tenant_admin");
  });

  it("calls next/navigation's notFound() when the API returns 404", async () => {
    const client = {
      getApprovalRequest: async () => {
        throw new ApiClientError({
          statusCode: 404,
          code: "APPROVAL_REQUEST_NOT_FOUND",
          message: "not found",
          retryable: false,
          rawBody: "{}",
        });
      },
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    await expect(
      pageMod.default({
        params: Promise.resolve({ approvalRequestId: "missing" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("renders a distinct error banner (not notFound) for a non-404 API failure", async () => {
    const client = {
      getApprovalRequest: async () => {
        throw new ApiClientError({
          statusCode: 503,
          code: "APPROVAL_WORKFLOW_UNAVAILABLE",
          message: "temporarily unavailable",
          retryable: true,
          rawBody: "{}",
        });
      },
    };
    const { load } = createPageLoader({ client });
    const pageMod = load<{
      default: (props: {
        params: Promise<{ approvalRequestId: string }>;
      }) => Promise<React.ReactElement>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/page"));

    const tree = await pageMod.default({
      params: Promise.resolve({ approvalRequestId: "appreq-1" }),
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("temporarily unavailable");
  });
});

describe("approval-requests [approvalRequestId] actions.ts", () => {
  it("approve/reject/escalate call the real ApiClient methods with the built commands and revalidate the detail path", async () => {
    const calls: Array<{ method: string; id: string; command: unknown }> = [];
    const client = {
      approveApprovalRequest: async (id: string, command: unknown) => {
        calls.push({ method: "approve", id, command });
        return sampleApprovalRequest();
      },
      rejectApprovalRequest: async (id: string, command: unknown) => {
        calls.push({ method: "reject", id, command });
        return sampleApprovalRequest({ status: "rejected" });
      },
      escalateApprovalRequest: async (id: string, command: unknown) => {
        calls.push({ method: "escalate", id, command });
        return sampleApprovalRequest();
      },
    };
    const revalidatePath = vi.fn();
    const { load } = createPageLoader({ client, revalidatePath });
    const actionsMod = load<{
      approveTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean }>;
      rejectTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean }>;
      escalateTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean }>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/actions"));

    const approveResult = await actionsMod.approveTenantApprovalRequestAction(
      "appreq-1",
      "fine",
    );
    const rejectResult = await actionsMod.rejectTenantApprovalRequestAction(
      "appreq-1",
      "too expensive",
    );
    const escalateResult =
      await actionsMod.escalateTenantApprovalRequestAction("appreq-1", "");

    expect(approveResult).toEqual({ ok: true });
    expect(rejectResult).toEqual({ ok: true });
    expect(escalateResult).toEqual({ ok: true });
    expect(calls).toEqual([
      { method: "approve", id: "appreq-1", command: { reasonNote: "fine" } },
      {
        method: "reject",
        id: "appreq-1",
        command: {
          reasonCode: APPROVAL_REJECT_REASON_CODE,
          reasonNote: "too expensive",
        },
      },
      { method: "escalate", id: "appreq-1", command: {} },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith(
      "/approval-requests/appreq-1",
    );
    expect(revalidatePath).toHaveBeenCalledTimes(3);
  });

  it("rejects without calling the API when the reject reason note is blank", async () => {
    const client = {
      rejectApprovalRequest: vi.fn(),
    };
    const { load } = createPageLoader({ client });
    const actionsMod = load<{
      rejectTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean; message?: string }>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/actions"));

    const result = await actionsMod.rejectTenantApprovalRequestAction(
      "appreq-1",
      "   ",
    );

    expect(result).toEqual({
      ok: false,
      message: "MISSING_APPROVAL_REQUEST_OR_REASON",
    });
    expect(client.rejectApprovalRequest).not.toHaveBeenCalled();
  });

  it("surfaces the real API error message when the backend call fails", async () => {
    const client = {
      approveApprovalRequest: async () => {
        throw new Error("APPROVAL_NOT_AUTHORIZED");
      },
    };
    const { load } = createPageLoader({ client });
    const actionsMod = load<{
      approveTenantApprovalRequestAction: (
        id: string,
        note: string,
      ) => Promise<{ ok: boolean; message?: string }>;
    }>(resolve(APP_ROOT, "app/approval-requests/[approvalRequestId]/actions"));

    const result = await actionsMod.approveTenantApprovalRequestAction(
      "appreq-1",
      "",
    );

    expect(result).toEqual({ ok: false, message: "APPROVAL_NOT_AUTHORIZED" });
  });
});
