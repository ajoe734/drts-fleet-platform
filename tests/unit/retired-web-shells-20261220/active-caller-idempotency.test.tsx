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
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sharedApi from "@drts/api-client";
import * as contracts from "@drts/contracts";
import type {
  ReportJobRecord,
  ResourceActionDescriptor,
} from "@drts/contracts";
import * as uiTokens from "@drts/ui-tokens";
import * as uiWeb from "@drts/ui-web";
import * as tenantAuthConstants from "../../../packages/tenant-auth/src/constants";
import type { EnterpriseBookingDraftForm } from "../../../apps/enterprise-dispatch-web/lib/enterprise-booking-draft";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

type CapturedRequest = {
  method: string;
  wirePath: string;
  path: string;
  idempotencyKey: string | null;
  headers: Headers;
  body: unknown;
};

function requireValidIdempotencyKey(
  request: CapturedRequest,
  expectedPath: string,
  expectedPrefix: string,
  label: string,
): string {
  expect(request.method, `${label} must use POST`).toBe("POST");
  expect(request.path, `${label} path mismatch`).toBe(expectedPath);
  const key = request.idempotencyKey?.trim() ?? "";
  expect(
    key.length,
    `${label} must send a non-empty Idempotency-Key`,
  ).toBeGreaterThan(0);
  expect(
    key.startsWith(expectedPrefix),
    `${label} Idempotency-Key must start with ${expectedPrefix}`,
  ).toBe(true);
  return key;
}

function assertRetryPreservesIdempotencyKey(
  requests: readonly CapturedRequest[],
  expectedPath: string,
  expectedPrefix: string,
): string {
  expect(requests).toHaveLength(2);
  const firstKey = requireValidIdempotencyKey(
    requests[0]!,
    expectedPath,
    expectedPrefix,
    "initial attempt",
  );
  const secondKey = requireValidIdempotencyKey(
    requests[1]!,
    expectedPath,
    expectedPrefix,
    "retry attempt",
  );
  expect(
    secondKey,
    "retry attempt must preserve the same Idempotency-Key",
  ).toBe(firstKey);
  return firstKey;
}

function assertPostSuccessRotatesIdempotencyKey(
  requests: readonly CapturedRequest[],
  expectedPath: string,
  expectedPrefix: string,
): { retryKey: string; nextIntentKey: string } {
  expect(requests).toHaveLength(3);
  const retryKey = assertRetryPreservesIdempotencyKey(
    requests.slice(0, 2),
    expectedPath,
    expectedPrefix,
  );
  const nextIntentKey = requireValidIdempotencyKey(
    requests[2]!,
    expectedPath,
    expectedPrefix,
    "post-success intent",
  );
  expect(
    nextIntentKey,
    "new intent after success must rotate Idempotency-Key",
  ).not.toBe(retryKey);
  return { retryKey, nextIntentKey };
}

function buildCapturedRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  baseOrigin: string,
  normalizePath: (wirePath: string) => string,
): CapturedRequest {
  const wirePath = new URL(String(input), baseOrigin).pathname;
  const headers = new Headers(init?.headers);
  const body: unknown =
    typeof init?.body === "string" && init.body.length > 0
      ? JSON.parse(init.body)
      : undefined;
  return {
    method: (init?.method ?? "GET").toUpperCase(),
    wirePath,
    path: normalizePath(wirePath),
    idempotencyKey: headers.get("Idempotency-Key"),
    headers,
    body,
  };
}

function createFakeRequest(
  overrides: Partial<CapturedRequest>,
): CapturedRequest {
  return {
    method: "POST",
    wirePath: "/control-plane-proxy/api/tenant/bookings",
    path: "/api/tenant/bookings",
    idempotencyKey: "enterprise-booking-fixed-1",
    headers: new Headers(),
    body: undefined,
    ...overrides,
  };
}

function loadEnterpriseSubmitHarness(router: {
  push: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
}) {
  const appRoot = resolve("apps/enterprise-dispatch-web");
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": sharedApi,
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "next/navigation": {
      useRouter: () => router,
      usePathname: () => "/bookings/review",
    },
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        ...rest
      }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
        React.createElement("a", { href, ...rest }, children),
    },
  });

  const { BookingSubmitButton } = load<{
    BookingSubmitButton: React.ComponentType<{
      draft: EnterpriseBookingDraftForm;
      tenantId?: string;
      locale?: "zh" | "en";
    }>;
  }>(resolve(appRoot, "app/bookings/review/booking-submit-button.tsx"));

  const { createEnterpriseBookingDraft } = load<{
    createEnterpriseBookingDraft: (
      locale: "zh" | "en",
      options?: { entry?: string },
    ) => EnterpriseBookingDraftForm;
  }>(resolve(appRoot, "lib/enterprise-booking-draft.ts"));

  return { BookingSubmitButton, createEnterpriseBookingDraft };
}

function loadTenantReportsHarness(router: {
  push: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
}) {
  const appRoot = resolve("apps/tenant-console-web");
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/api-client": sharedApi,
    "@drts/contracts": contracts,
    "@drts/ui-tokens": uiTokens,
    "@drts/ui-web": uiWeb,
    "@drts/tenant-auth/constants": tenantAuthConstants,
    "next/navigation": {
      useRouter: () => router,
      usePathname: () => "/reports",
    },
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        ...rest
      }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
        React.createElement("a", { href, ...rest }, children),
    },
  });

  const { ReportsManager } = load<{
    ReportsManager: React.ComponentType<{
      jobs: ReportJobRecord[];
      errors: string[];
      emptyReason: contracts.EmptyReason | null;
      generatedAt: string;
      refreshTier: "manual";
      availableActions: ResourceActionDescriptor[];
    }>;
  }>(resolve(appRoot, "app/reports/reports-manager.tsx"));

  const { LanguageProvider } = load<{
    LanguageProvider: React.ComponentType<{
      defaultLocale?: "zh" | "en";
      children: React.ReactNode;
    }>;
  }>(resolve(appRoot, "lib/i18n.tsx"));

  return { ReportsManager, LanguageProvider };
}

describe("active caller idempotency migration (RETIRED-WEB-SHELLS-DECOMMISSION-20261220-DEV-2)", () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    document.cookie = `${tenantAuthConstants.TENANT_CSRF_COOKIE_NAME}=; max-age=0; path=/`;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    document.cookie = `${tenantAuthConstants.TENANT_CSRF_COOKIE_NAME}=; max-age=0; path=/`;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("enterprise-dispatch-web BookingSubmitButton preserves non-empty identical Idempotency-Key across 504 retry", async () => {
    const requests: CapturedRequest[] = [];
    const router = { push: vi.fn(), refresh: vi.fn() };
    let attempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = buildCapturedRequest(
          input,
          init,
          "http://enterprise.invalid",
          (wirePath) => wirePath.replace(/^\/control-plane-proxy(?=\/)/, ""),
        );
        requests.push(req);
        attempt += 1;

        if (attempt === 1) {
          return Response.json(
            {
              error: {
                code: "GATEWAY_TIMEOUT",
                message: "Temporary gateway timeout",
                retryable: true,
              },
            },
            { status: 504 },
          );
        }

        return Response.json({
          data: {
            bookingId: "bk-ent-active-1",
            orderId: "ord-ent-active-1",
            serviceBucket: "business_dispatch",
            businessDispatchSubtype: "enterprise_dispatch",
            dispatchSemantics: "reservation",
            status: "accepted",
          },
          meta: {},
        });
      }),
    );

    const { BookingSubmitButton, createEnterpriseBookingDraft } =
      loadEnterpriseSubmitHarness(router);
    const futureDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const draft: EnterpriseBookingDraftForm = {
      ...createEnterpriseBookingDraft("zh", { entry: "other" }),
      reservationDate: futureDate,
      reservationTime: "14:30",
    };

    render(
      <BookingSubmitButton
        draft={draft}
        tenantId="tenant-active-ent-001"
        locale="zh"
      />,
    );

    const submitButton = await screen.findByTestId("enterprise-booking-submit");
    await waitFor(() => {
      expect(submitButton.getAttribute("data-ready")).toBe("true");
      expect(submitButton.hasAttribute("disabled")).toBe(false);
    });

    // Attempt 1 -> 504 gateway timeout
    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(
        screen.getByTestId("enterprise-booking-submit-error"),
      ).toBeTruthy();
      expect(submitButton.hasAttribute("disabled")).toBe(false);
    });
    expect(requests).toHaveLength(1);
    expect(router.push).not.toHaveBeenCalled();

    // Attempt 2 -> retry same intent through the same mounted button
    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(router.push).toHaveBeenCalledTimes(1);
    });
    expect(router.push).toHaveBeenCalledWith(
      "/bookings/submitted?bookingId=bk-ent-active-1&orderId=ord-ent-active-1&status=accepted&source=enterprise-dispatch-web",
    );
    expect(router.refresh).toHaveBeenCalledTimes(1);

    expect(requests[0]!.wirePath).toBe(
      "/control-plane-proxy/api/tenant/bookings",
    );
    expect(requests[1]!.wirePath).toBe(
      "/control-plane-proxy/api/tenant/bookings",
    );
    expect(requests[0]!.headers.get("x-tenant-id")).toBe(
      "tenant-active-ent-001",
    );
    expect(requests[1]!.headers.get("x-tenant-id")).toBe(
      "tenant-active-ent-001",
    );
    assertRetryPreservesIdempotencyKey(
      requests,
      "/api/tenant/bookings",
      "enterprise-booking-",
    );
  });

  it("tenant-console-web ReportsManager preserves Idempotency-Key across 503 retry and rotates key after success", async () => {
    const requests: CapturedRequest[] = [];
    const router = { push: vi.fn(), refresh: vi.fn() };
    let attempt = 0;

    document.cookie = `${tenantAuthConstants.TENANT_CSRF_COOKIE_NAME}=csrf-active-report-token; path=/`;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = buildCapturedRequest(
          input,
          init,
          window.location.origin,
          (wirePath) =>
            wirePath.replace(/^\/control-plane-proxy(?=\/)/, "/api"),
        );
        requests.push(req);
        attempt += 1;

        if (attempt === 1) {
          return Response.json(
            {
              error: {
                code: "SERVICE_UNAVAILABLE",
                message: "Report worker temporarily unavailable",
                retryable: true,
              },
            },
            { status: 503 },
          );
        }

        return Response.json({
          data: {
            jobId:
              attempt === 2 ? "job-tenant-console-1" : "job-tenant-console-2",
            status: "queued",
          },
          meta: {},
        });
      }),
    );

    const { ReportsManager, LanguageProvider } =
      loadTenantReportsHarness(router);
    const availableActions: ResourceActionDescriptor[] = [
      { action: "create_report_job", enabled: true, riskLevel: "low" },
    ];

    render(
      <LanguageProvider defaultLocale="en">
        <ReportsManager
          jobs={[]}
          errors={[]}
          emptyReason="no_data"
          generatedAt="2026-12-21T00:00:00.000Z"
          refreshTier="manual"
          availableActions={availableActions}
        />
      </LanguageProvider>,
    );

    const queueButton = screen.getByRole("button", { name: "Queue report" });

    // Attempt 1 -> 503 service unavailable
    fireEvent.click(queueButton);
    await waitFor(() => {
      expect(screen.getByText("Report action failed")).toBeTruthy();
      expect(
        screen.getByText(/Report worker temporarily unavailable/),
      ).toBeTruthy();
    });
    expect(requests).toHaveLength(1);
    expect(router.refresh).not.toHaveBeenCalled();

    // Attempt 2 -> retry same intent, succeeds
    fireEvent.click(queueButton);
    await waitFor(() => {
      expect(screen.getByText("Report job queued")).toBeTruthy();
      expect(screen.getByText(/job-tenant-console-1/)).toBeTruthy();
    });
    expect(requests).toHaveLength(2);
    expect(router.refresh).toHaveBeenCalledTimes(1);

    // Attempt 3 -> new intent after success, must send a rotated key
    fireEvent.click(queueButton);
    await waitFor(() => {
      expect(screen.getByText(/job-tenant-console-2/)).toBeTruthy();
    });
    expect(requests).toHaveLength(3);
    expect(router.refresh).toHaveBeenCalledTimes(2);

    for (const req of requests) {
      expect(req.wirePath).toBe("/control-plane-proxy/tenant/reports/jobs");
      expect(req.headers.get("x-csrf-token")).toBe("csrf-active-report-token");
    }

    assertPostSuccessRotatesIdempotencyKey(
      requests,
      "/api/tenant/reports/jobs",
      "tenant-report-",
    );
  });
});

describe("idempotency assertion counterexamples", () => {
  it("rejects retry requests that send a different Idempotency-Key", () => {
    const requests = [
      createFakeRequest({ idempotencyKey: "enterprise-booking-aaa" }),
      createFakeRequest({ idempotencyKey: "enterprise-booking-bbb" }),
    ];
    expect(() =>
      assertRetryPreservesIdempotencyKey(
        requests,
        "/api/tenant/bookings",
        "enterprise-booking-",
      ),
    ).toThrow(/preserve the same Idempotency-Key/);
  });

  it("rejects initial or retry requests with a missing or empty Idempotency-Key", () => {
    const missingFirst = [
      createFakeRequest({ idempotencyKey: null }),
      createFakeRequest({ idempotencyKey: "enterprise-booking-aaa" }),
    ];
    expect(() =>
      assertRetryPreservesIdempotencyKey(
        missingFirst,
        "/api/tenant/bookings",
        "enterprise-booking-",
      ),
    ).toThrow(/non-empty Idempotency-Key/);

    const emptyRetry = [
      createFakeRequest({ idempotencyKey: "enterprise-booking-aaa" }),
      createFakeRequest({ idempotencyKey: "   " }),
    ];
    expect(() =>
      assertRetryPreservesIdempotencyKey(
        emptyRetry,
        "/api/tenant/bookings",
        "enterprise-booking-",
      ),
    ).toThrow(/non-empty Idempotency-Key/);
  });

  it("rejects post-success report creation that reuses the previous Idempotency-Key", () => {
    const reportPath = "/api/tenant/reports/jobs";
    const wirePath = "/control-plane-proxy/tenant/reports/jobs";
    const reusedKey = "tenant-report-same";
    const requests = [
      createFakeRequest({
        wirePath,
        path: reportPath,
        idempotencyKey: reusedKey,
      }),
      createFakeRequest({
        wirePath,
        path: reportPath,
        idempotencyKey: reusedKey,
      }),
      createFakeRequest({
        wirePath,
        path: reportPath,
        idempotencyKey: reusedKey,
      }),
    ];
    expect(() =>
      assertPostSuccessRotatesIdempotencyKey(
        requests,
        reportPath,
        "tenant-report-",
      ),
    ).toThrow(/rotate Idempotency-Key/);
  });

  it("rejects post-success report creation with a missing Idempotency-Key", () => {
    const reportPath = "/api/tenant/reports/jobs";
    const wirePath = "/control-plane-proxy/tenant/reports/jobs";
    const requests = [
      createFakeRequest({
        wirePath,
        path: reportPath,
        idempotencyKey: "tenant-report-first",
      }),
      createFakeRequest({
        wirePath,
        path: reportPath,
        idempotencyKey: "tenant-report-first",
      }),
      createFakeRequest({
        wirePath,
        path: reportPath,
        idempotencyKey: null,
      }),
    ];
    expect(() =>
      assertPostSuccessRotatesIdempotencyKey(
        requests,
        reportPath,
        "tenant-report-",
      ),
    ).toThrow(/non-empty Idempotency-Key/);
  });
});
