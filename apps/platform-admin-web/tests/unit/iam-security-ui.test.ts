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
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PlatformAdminIamClient,
  createPlatformAdminIamClient,
} from "../../lib/platform-admin-iam-client";
import * as apiClientModule from "@drts/api-client";
import type { ApiClient } from "@drts/api-client";
import type {
  AccessReviewCampaignRecord,
  AccessReviewEvidenceRecord,
  AccessReviewItemRecord,
} from "@drts/contracts";
import * as canvas from "@drts/ui-web";
import { t as translate, type Locale } from "../../lib/translations";
import { createUiModuleLoader } from "../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

function createMockApiClient(): ApiClient {
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  } as unknown as ApiClient;
}

describe("PlatformAdminIamClient", () => {
  it("should fetch session inventory and support session revocation", async () => {
    const mockApi = createMockApiClient();
    vi.mocked(mockApi.get).mockResolvedValueOnce([
      {
        sessionId: "sess_101",
        principalId: "usr_001",
        realm: "platform",
        status: "active",
        authTime: "2026-08-13T00:00:00Z",
        authMethods: ["pwd", "mfa"],
        tokenVersion: 1,
        idleExpiresAt: "2026-08-13T01:00:00Z",
        absoluteExpiresAt: "2026-08-13T08:00:00Z",
        revokedAt: null,
        revokedByPrincipalId: null,
        revokeReason: null,
        deviceSummary: {},
        riskSummary: {},
        createdAt: "2026-08-13T00:00:00Z",
        updatedAt: "2026-08-13T00:00:00Z",
      },
    ]);
    vi.mocked(mockApi.post).mockResolvedValueOnce({
      revoked: true,
      sessionId: "sess_101",
      session: null,
    });

    const client = createPlatformAdminIamClient(mockApi);
    const sessions = await client.listSessions({ actorId: "usr_001" });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/identity/sessions?actorId=usr_001",
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe("sess_101");

    const revokeRes = await client.revokeSession("sess_101", {
      reason: "security_audit",
      isCompromised: true,
    });
    expect(mockApi.post).toHaveBeenCalledWith(
      "/identity/sessions/sess_101/revoke",
      {
        body: { reason: "security_audit", isCompromised: true },
      },
    );
    expect(revokeRes.revoked).toBe(true);
  });

  it("should handle privileged role requests and step-up approvals", async () => {
    const mockApi = createMockApiClient();
    const reqRecord = {
      requestId: "req_881",
      tenantId: null,
      realm: "platform" as const,
      targetUserId: "usr_target_01",
      requestedRoleCode: "superadmin",
      previousRoleCode: "operator",
      requesterPrincipalId: "usr_req_01",
      requesterActorType: "platform_admin",
      reason: "Need superadmin for fix",
      status: "pending" as const,
      validFrom: "2026-08-13T02:00:00Z",
      version: 1,
      createdAt: "2026-08-13T02:00:00Z",
      updatedAt: "2026-08-13T02:00:00Z",
    };

    vi.mocked(mockApi.get).mockResolvedValueOnce({ items: [reqRecord] });
    vi.mocked(mockApi.post).mockResolvedValueOnce({
      ...reqRecord,
      status: "approved",
    });

    const client = new PlatformAdminIamClient(mockApi);
    const requests = await client.listPrivilegedRoleRequests();

    expect(mockApi.get).toHaveBeenCalledWith(
      "/identity/privileged-role-requests",
    );
    expect(requests).toHaveLength(1);

    const approved = await client.approvePrivilegedRoleRequest("req_881", {
      approvalRequestId: "req_881",
      mutation: { reasonCode: "STEP_UP_APPROVED", expectedVersion: 1 },
    });
    expect(mockApi.post).toHaveBeenCalledWith(
      "/identity/privileged-role-requests/req_881/approve",
      {
        body: {
          approvalRequestId: "req_881",
          mutation: { reasonCode: "STEP_UP_APPROVED", expectedVersion: 1 },
        },
      },
    );
    expect(approved.status).toBe("approved");
  });

  it("should handle access review campaigns, decisions, and overdue sweeps", async () => {
    const mockApi = createMockApiClient();
    const campaign = {
      campaignId: "cmp_301",
      title: "Q3 Platform Audit",
      realm: "platform" as const,
      reviewerPrincipalId: "usr_rev_01",
      status: "active" as const,
      deadlineAt: "2026-08-20T00:00:00Z",
      overduePolicy: "auto_revoke" as const,
      createdAt: "2026-08-13T00:00:00Z",
      updatedAt: "2026-08-13T00:00:00Z",
    };

    vi.mocked(mockApi.get).mockResolvedValueOnce({ campaigns: [campaign] });
    vi.mocked(mockApi.post).mockResolvedValueOnce({ swept: 2, autoRevoked: 1 });

    const client = new PlatformAdminIamClient(mockApi);
    const list = await client.listAccessReviews({ realm: "platform" });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/platform-admin/access-reviews?realm=platform",
    );
    expect(list).toHaveLength(1);

    const sweepResult = await client.triggerOverdueSweep();
    expect(mockApi.post).toHaveBeenCalledWith(
      "/platform-admin/access-reviews/overdue-sweep",
    );
    expect(sweepResult.autoRevoked).toBe(1);
  });

  it("should handle break-glass request, approval, activation, and close", async () => {
    const mockApi = createMockApiClient();
    const grant = {
      grantId: "bg_grant_99",
      requesterId: "usr_req_01",
      approverId: null,
      requestedScopes: ["platform:superadmin"],
      grantedScopes: ["platform:superadmin"],
      reasonCode: "INCIDENT_OUTAGE",
      reasonText: "Outage resolution required",
      proofReference: "proof_11",
      status: "requested" as const,
      requestedAt: "2026-08-13T03:00:00Z",
      approvedAt: null,
      activatedAt: null,
      expiresAt: null,
      closedAt: null,
      closedById: null,
      closeReason: null,
      sessionId: null,
      postUseReviewRequired: true,
      postUseReviewedAt: null,
      version: 1,
    };

    vi.mocked(mockApi.post).mockResolvedValueOnce(grant); // request
    vi.mocked(mockApi.post).mockResolvedValueOnce({
      grant: { ...grant, status: "active", sessionId: "sess_bg_1" },
      accessToken: "token_bg_secret",
      expiresAt: "2026-08-13T04:00:00Z",
      sessionBanner: "BREAK_GLASS_ACTIVE",
    }); // activate
    vi.mocked(mockApi.post).mockResolvedValueOnce({
      ...grant,
      status: "closed",
    }); // close

    const client = new PlatformAdminIamClient(mockApi);

    const reqRes = await client.requestBreakGlass({
      requestedScopes: ["platform:superadmin"],
      reasonCode: "INCIDENT_OUTAGE",
      reasonText: "Outage resolution required",
      proofReference: "proof_11",
      mutation: { reasonCode: "REQUEST", expectedVersion: 1 },
    });
    expect(reqRes.grantId).toBe("bg_grant_99");

    const actRes = await client.activateBreakGlass("bg_grant_99", {
      requestId: "bg_grant_99",
      requestedScope: ["platform:superadmin"],
      requestedDurationMinutes: 30,
      mutation: { reasonCode: "ACTIVATE", expectedVersion: 1 },
    });
    expect(actRes.sessionBanner).toBe("BREAK_GLASS_ACTIVE");

    const closeRes = await client.closeBreakGlass("bg_grant_99", {
      mutation: { reasonCode: "CLOSE", expectedVersion: 1 },
    });
    expect(closeRes.status).toBe("closed");
  });
});

describe("AccessReviewPanel decisions", () => {
  const appRoot = resolve(__dirname, "../..");
  const campaign: AccessReviewCampaignRecord = {
    campaignId: "arc_1",
    title: "Quarterly review",
    realm: "operations",
    tenantId: null,
    targetRoleFamily: null,
    reviewerPrincipalId: "reviewer-1",
    status: "active",
    deadlineAt: "2027-01-31T00:00:00.000Z",
    overduePolicy: "auto_revoke",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
  };
  const item = (
    key: string,
    overrides: Partial<AccessReviewItemRecord>,
  ): AccessReviewItemRecord => ({
    reviewId: `ar_${key}`,
    campaignId: campaign.campaignId,
    targetPrincipalId: `principal-${key}`,
    membershipId: `membership-${key}`,
    roleBindingId: `binding-${key}`,
    tenantId: null,
    roleCode: "tenant_admin",
    status: "pending",
    sessionRevoked: false,
    version: 3,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
    ...overrides,
  });
  const reducible = item("reducible", {
    remediation: {
      removeBlockedReason: null,
      reducibleRoleCodes: ["tenant_finance_admin", "tenant_viewer"],
      reduceBlockedReason: null,
    },
  });

  const pastDecision: AccessReviewEvidenceRecord = {
    evidenceId: "evd_1",
    campaignId: campaign.campaignId,
    reviewId: "ar_past",
    actorPrincipalId: "reviewer-1",
    targetPrincipalId: "principal-past",
    tenantId: null,
    decision: "auto_revoke_overdue",
    beforeState: {},
    afterState: {},
    sessionRevoked: true,
    reasonCode: "OVERDUE",
    reasonText: null,
    createdAt: campaign.createdAt,
  };

  /** The API as the page sees it: real client, real component, fake network. */
  function openPanel(
    locale: Locale,
    items: AccessReviewItemRecord[],
    decide: (body: Record<string, unknown>) => {
      status: number;
      body: unknown;
      items?: AccessReviewItemRecord[];
    } = () => ({ status: 500, body: {} }),
    stepUp?: Response,
  ) {
    let listed = items;
    const requests: Array<{
      method: string;
      path: string;
      body: unknown;
      proof: string | null;
    }> = [];
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        const path = `${url.pathname}${url.search}`;
        const proof = new Headers(init?.headers).get(
          "x-drts-step-up-reference",
        );
        requests.push({ method, path, body, proof });
        const ok = (data: unknown) =>
          Response.json({ data, meta: { requestId: "r" } });
        if (path === "/platform-admin/access-reviews")
          return ok({ campaigns: [campaign] });
        if (url.pathname === "/platform-admin/access-reviews/evidence")
          return ok({ evidence: [pastDecision] });
        if (path === "/platform-admin/access-reviews/campaigns/arc_1")
          return ok({ campaign, items: listed });
        if (method === "POST" && path === "/identity/step-up-proofs")
          return stepUp ?? ok({ required: true, stepUpReference: "stepup_1" });
        if (method === "POST" && url.pathname.endsWith("/decision")) {
          const answer = decide(body);
          listed = answer.items ?? listed;
          return Response.json(answer.body, { status: answer.status });
        }
        throw new Error(`Unexpected request ${method} ${path}`);
      },
    );
    const client = new apiClientModule.ApiClient({
      baseUrl: "http://localhost",
    });
    const load = createUiModuleLoader(appRoot, {
      react: React,
      "react/jsx-runtime": jsxRuntime,
      "@drts/ui-web": canvas,
      // The component tells API errors apart with instanceof.
      "@drts/api-client": apiClientModule,
      "@/components/break-glass-context": { useBreakGlass: () => ({}) },
      "@/lib/admin-client": {
        usePlatformAdminClient: () => client,
        formatDateTime: (value?: string | null) => value ?? "",
      },
      "@/lib/i18n": {
        useTranslation: () => ({
          locale,
          t: (key: string) => translate(key, locale),
        }),
      },
    });
    const { AccessReviewPanel } = load<{
      AccessReviewPanel: React.ComponentType;
    }>(resolve(appRoot, "app/users/users-governance-components.tsx"));
    render(React.createElement(AccessReviewPanel));
    return requests;
  }

  const openItems = async (name: string) =>
    fireEvent.click(await screen.findByRole("button", { name }));
  const row = async (account: string) =>
    within((await screen.findByText(account)).closest("tr")!);
  const options = (select: HTMLElement) =>
    within(select)
      .getAllByRole("option")
      .map((option) => (option as HTMLOptionElement).value);

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("offers only the reducible roles, sends the chosen one and shows the result", async () => {
    const requests = openPanel("en", [reducible], () => ({
      status: 200,
      body: { data: {}, meta: { requestId: "r" } },
      items: [
        {
          ...reducible,
          status: "reduced",
          reducedRoleCode: "tenant_viewer",
          version: 4,
          remediation: {
            removeBlockedReason: "already_remediated",
            reducibleRoleCodes: [],
            reduceBlockedReason: "already_remediated",
          },
        },
      ],
    }));
    await openItems("Review accounts");
    fireEvent.click(
      (await row("principal-reducible")).getByRole("button", {
        name: "Reduce",
      }),
    );

    const dialog = within(
      screen.getByRole("dialog", { name: "Reduce this role" }),
    );
    const select = dialog.getByRole("combobox", { name: "New role" });
    expect(options(select)).toEqual([
      "",
      "tenant_finance_admin",
      "tenant_viewer",
    ]);
    const confirm = dialog.getByRole("button", { name: "Confirm" });
    // Nothing is preselected: the old behaviour silently chose "viewer".
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(select, { target: { value: "tenant_viewer" } });
    fireEvent.click(confirm);

    expect(
      await screen.findByText("Role reduced. The person has been signed out."),
    ).toBeTruthy();
    expect(requests.filter(({ method }) => method === "POST")).toEqual([
      {
        method: "POST",
        path: "/identity/step-up-proofs",
        body: { actionId: "platform:access-reviews:decide" },
        proof: null,
      },
      {
        method: "POST",
        path: "/platform-admin/access-reviews/ar_reducible/decision",
        proof: "stepup_1",
        body: {
          reviewId: "ar_reducible",
          decision: "reduce",
          reducedRoleCode: "tenant_viewer",
          mutation: {
            reasonCode: "ACCESS_REVIEW_REDUCE",
            expectedVersion: 3,
            note: null,
          },
        },
      },
    ]);
    const decided = await row("principal-reducible");
    expect(decided.getByText("now Tenant Viewer")).toBeTruthy();
    expect(decided.queryAllByRole("button")).toHaveLength(0);
  });

  it.each([
    [
      "en",
      "Review accounts",
      { certify: "Keep", reduce: "Reduce", remove: "Remove" },
      "Cannot reduce: there is no role with fewer permissions in this realm.",
      "Cannot change: this service account's role is set in the environment configuration. Change it there.",
    ],
    [
      "zh",
      "審查帳號",
      { certify: "保留", reduce: "降級", remove: "移除" },
      "無法降級：這個範圍內沒有權限更少的角色。",
      "無法變更：這個服務帳號的角色由環境設定管理，請修改環境設定。",
    ],
  ] as const)(
    "disables what cannot be done and says why (%s)",
    async (locale, openLabel, labels, noLowerRole, environmentManaged) => {
      openPanel(locale, [
        item("lowest", {
          roleCode: "tenant_viewer",
          remediation: {
            removeBlockedReason: null,
            reducibleRoleCodes: [],
            reduceBlockedReason: "no_lower_role",
          },
        }),
        item("workload", {
          roleCode: "operator",
          remediation: {
            removeBlockedReason: "environment_managed",
            reducibleRoleCodes: [],
            reduceBlockedReason: "environment_managed",
          },
        }),
      ]);
      await openItems(openLabel);

      const disabled = (scope: Awaited<ReturnType<typeof row>>) =>
        (["certify", "reduce", "remove"] as const).filter(
          (decision) =>
            (
              scope.getByRole("button", {
                name: labels[decision],
              }) as HTMLButtonElement
            ).disabled,
        );
      const lowest = await row("principal-lowest");
      expect(disabled(lowest)).toEqual(["reduce"]);
      expect(lowest.getByText(noLowerRole)).toBeTruthy();
      const workload = await row("principal-workload");
      expect(disabled(workload)).toEqual(["reduce", "remove"]);
      expect(workload.getByText(environmentManaged)).toBeTruthy();
    },
  );

  const refusal = (code: string) => ({
    error: { code, message: "refused", retryable: false, trace_id: "trace" },
  });
  it.each([
    [
      "the last administrator",
      refusal("IAM_LAST_ADMIN_PROTECTION"),
      409,
      "這是最後一位管理員。請先將管理員角色交給其他人。",
      false,
    ],
    [
      // Nest's own exceptions carry no code.
      "a version conflict",
      { message: "Concurrency conflict", error: "Conflict", status_code: 409 },
      409,
      "其他人已更新這筆資料。清單已重新載入，請確認後再決定。",
      true,
    ],
    [
      "another reviewer",
      { message: "Only the reviewer", error: "Forbidden", status_code: 403 },
      403,
      "只有這個審查活動指定的審查人可以決定。",
      false,
    ],
    [
      "an answer that says nothing about the outcome",
      {},
      504,
      "無法確認這項決定是否完成。清單已重新載入，請先查看狀態再決定是否重試。",
      true,
    ],
  ] as const)(
    "explains %s and reloads only when the list is outdated",
    async (_name, body, status, message, reloads) => {
      const requests = openPanel("zh", [reducible], () => ({ status, body }));
      await openItems("審查帳號");
      fireEvent.click(
        (await row("principal-reducible")).getByRole("button", {
          name: "移除",
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: "確認" }));

      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.queryByText("已移除角色，對方已被登出。")).toBeNull();
      await waitFor(() => {
        expect(
          requests.filter(({ path }) => path.endsWith("/campaigns/arc_1")),
        ).toHaveLength(reloads ? 2 : 1);
      });
      expect(
        screen.queryByRole("dialog", { name: "移除這個角色" }) === null,
      ).toBe(reloads);
    },
  );

  it("shows the whole page in Chinese, including the form for a new campaign", async () => {
    openPanel("zh", [reducible]);
    await screen.findByRole("button", { name: "審查帳號" });
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("users.governance.accessReview.newCampaign", "zh"),
      }),
    );

    let text = document.body.textContent ?? "";
    // What the API stored is shown as it is.
    for (const stored of [
      ...Object.values(campaign),
      ...Object.values(pastDecision),
    ])
      if (typeof stored === "string") text = text.replaceAll(stored, " ");
    expect(text.match(/[A-Za-z]{2,}/g)).toBeNull();
    for (const label of ["營運", "進行中", "逾期自動移除", "建立審查活動"])
      expect(text).toContain(label);
  });

  it("asks for a new sign-in and sends no decision when the last one is too old", async () => {
    const requests = openPanel(
      "zh",
      [reducible],
      undefined,
      Response.json(refusal("STEP_UP_REQUIRED"), { status: 403 }),
    );
    await openItems("審查帳號");
    fireEvent.click(
      (await row("principal-reducible")).getByRole("button", { name: "移除" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "確認" }));

    expect(await screen.findByText("請重新登入，再做一次決定。")).toBeTruthy();
    expect(
      requests.filter(({ path }) => path.endsWith("/decision")),
    ).toHaveLength(0);
  });
});
