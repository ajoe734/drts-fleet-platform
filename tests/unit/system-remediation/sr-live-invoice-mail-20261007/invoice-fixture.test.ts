/** Edge cases of the fixture steps; bootstrap.test.ts runs them all together. */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import {
  NON_ALLOWLISTED_RECIPIENT,
  captureBillingProfile,
  closedMonths,
  fixtureErrorCode,
  listTenantInvoiceIds,
  overrideBillingEmail,
  privateStatePath,
  restoreBillingProfile,
  selectInvoice,
} from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/invoice-fixture";
import {
  provisionViewer,
  restoreApproveAccount,
} from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/session-bootstrap";
import { APPROVER_DISPLAY_NAME } from "../../../e2e/system-remediation/sr-live-mail-001/approval-profile";

const TENANT = "10000000-0000-0000-0000-000000000201";
const OTHER = "20000000-0000-0000-0000-000000000777";
const APPROVE = "fake-box+approve@drts-unit.com";
const INVITE = "fake-box+invite@drts-unit.com";
const USER = "tenant_user_30000000-0000-0000-0000-000000000001";
const DELIVERY = "40000000-0000-0000-0000-000000000001";
const NOW = new Date("2026-12-25T00:00:00Z");
const api = {
  apiOrigin: "https://api.drts-unit.com",
  candidateSha: "a".repeat(40),
  tenantId: TENANT,
  token: "FAKE-ADMIN",
};
const wait = async () => {};

type Answer = {
  data?: unknown;
  status?: number;
  code?: string;
  pdf?: string;
  type?: string;
};
type Route = Answer | ((body: any) => Answer);
let folder: string;
let calls: { route: string; body: any }[];
let sha: string;

/** Answers in the API's wire format; an unlisted route is a 404. */
function serve(routes: Record<string, Route>) {
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const route = `${init.method ?? "GET"} ${new URL(input).pathname.replace("/api/", "")}`;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ route, body });
    const found =
      routes[route] ??
      (route === "POST identity/step-up-proofs"
        ? {
            data: {
              required: true,
              actionId: body.actionId,
              stepUpReference: "FAKE-PROOF",
            },
          }
        : { status: 404, code: "NOT_FOUND" });
    const answer = typeof found === "function" ? found(body) : found;
    const headers = { "x-drts-candidate-sha": sha };
    if (answer.pdf !== undefined)
      return new Response(answer.pdf, {
        headers: {
          ...headers,
          "content-type": answer.type ?? "application/pdf",
        },
      });
    return Response.json(
      answer.code
        ? { error: { code: answer.code, message: `about ${APPROVE}` } }
        : deepToSnakeCase({ data: answer.data }),
      { status: answer.status ?? 200, headers },
    );
  });
}
const sentTo = (route: string) =>
  calls.filter((call) => call.route === route).map(({ body }) => body);
const fails = (action: Promise<unknown>, code: string) =>
  expect(action).rejects.toMatchObject({
    code,
    message: `Invoice mail fixture failed; code=${code}.`,
  });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "invoice-fixture-"));
  calls = [];
  sha = api.candidateSha;
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(folder, { recursive: true, force: true });
});

describe("closed months", () => {
  it("lists whole UTC months, newest first, never the current one", () => {
    expect(closedMonths(new Date("2027-01-01T00:00:00Z"), 3)).toEqual([
      {
        periodStart: "2026-12-01T00:00:00.000Z",
        periodEnd: "2026-12-31T23:59:59.999Z",
      },
      {
        periodStart: "2026-11-01T00:00:00.000Z",
        periodEnd: "2026-11-30T23:59:59.999Z",
      },
      {
        periodStart: "2026-10-01T00:00:00.000Z",
        periodEnd: "2026-10-31T23:59:59.999Z",
      },
    ]);
    // Taipei is already in January; the December period is still open in UTC.
    expect(
      closedMonths(new Date("2027-01-01T07:59:59+08:00"), 1)[0]!.periodStart,
    ).toBe("2026-11-01T00:00:00.000Z");
    expect(closedMonths(NOW)).toHaveLength(12);
  });
});

describe("invoice selection", () => {
  const hash = (text: string) =>
    createHash("sha256").update(text).digest("hex");
  const invoice = (invoiceId: string, changes: object = {}) => ({
    invoiceId,
    tenantId: TENANT,
    status: "issued",
    artifactUrl: `/downloads/tenant-invoice/${invoiceId}?sig=FAKE`,
    artifactDownloadMetadata: { manifestHash: hash(`%PDF-${invoiceId}`) },
    availableActions: [{ action: "download_artifact", enabled: true }],
    ...changes,
  });
  const pdf = (invoiceId: string) => ({
    [`GET downloads/tenant-invoice/${invoiceId}`]: { pdf: `%PDF-${invoiceId}` },
  });
  const GENERATE = "POST tenant/invoices/generate";
  const noTrips = { status: 400, code: "VALIDATION_ERROR" };

  it("takes the first existing invoice whose file really downloads", async () => {
    const items = [
      invoice("draft", { status: "draft" }),
      invoice("off", {
        availableActions: [
          { action: "download_artifact", enabled: false },
          { action: "send_mail", enabled: true },
        ],
      }),
      invoice("no-actions", { availableActions: undefined }),
      invoice("gone"),
      invoice("altered"),
      invoice("other-link", {
        artifactUrl: "/downloads/tenant-invoice/good?sig=FAKE",
        artifactDownloadMetadata: { manifestHash: hash("%PDF-good") },
      }),
      invoice("no-link", { artifactUrl: null }),
      invoice("web-page"),
      invoice("empty", {
        artifactDownloadMetadata: { manifestHash: hash("") },
      }),
      invoice("no-hash", { artifactDownloadMetadata: null }),
      invoice("good"),
      invoice("later"),
    ];
    serve({
      "GET tenant/invoices": { data: { items } },
      "GET downloads/tenant-invoice/altered": { pdf: "%PDF-something-else" },
      "GET downloads/tenant-invoice/web-page": {
        pdf: "%PDF-web-page",
        type: "text/html",
      },
      "GET downloads/tenant-invoice/empty": { pdf: "" },
      ...pdf("draft"),
      ...pdf("off"),
      ...pdf("no-hash"),
      ...pdf("good"),
      ...pdf("later"),
    });
    expect(await selectInvoice(api, "primary", NOW)).toEqual({
      tenantId: TENANT,
      invoiceId: "good",
      manifestHash: hash("%PDF-good"),
      source: "existing",
      tenantInvoiceIds: items.map(({ invoiceId }) => invoiceId),
    });
    expect(sentTo(GENERATE)).toEqual([]);
  });

  it("otherwise generates from the newest closed month with trips", async () => {
    const items: object[] = [];
    serve({
      "GET tenant/invoices": () => ({ data: { items } }),
      [GENERATE]: (body) => {
        if (!body.periodStart.startsWith("2026-09")) return noTrips;
        items.push(invoice("new"));
        return { status: 201, data: invoice("new") };
      },
      ...pdf("new"),
    });
    expect(await selectInvoice(api, "primary", NOW)).toMatchObject({
      invoiceId: "new",
      source: "generated",
      tenantInvoiceIds: ["new"],
    });
    expect(sentTo(GENERATE)).toEqual(
      closedMonths(NOW, 3).map((period) => ({ tenantId: TENANT, ...period })),
    );
  });

  it.each(["primary", "second_tenant"] as const)(
    "ends with a fixed code when no closed month has trips (%s)",
    async (scope) => {
      serve({
        "GET tenant/invoices": { data: { items: [] } },
        [GENERATE]: noTrips,
      });
      await fails(
        selectInvoice(api, scope, NOW),
        `${scope}_invoice_no_eligible_trips`,
      );
      // It only ever read the list and asked for the twelve closed months.
      expect(new Set(calls.map(({ route }) => route))).toEqual(
        new Set(["GET tenant/invoices", GENERATE]),
      );
      expect(sentTo(GENERATE)).toHaveLength(12);
    },
  );

  it.each([
    [{ status: 500, code: "INTERNAL_ERROR" }, "generate_failed", 1],
    [{ status: 403, code: "VALIDATION_ERROR" }, "generate_failed", 1],
    [{ status: 400, code: "PERIOD_NOT_CLOSED" }, "generate_failed", 1],
    [{ status: 201, data: invoice("broken") }, "not_downloadable", 12],
    [
      { status: 201, data: invoice("foreign", { tenantId: OTHER }) },
      "not_downloadable",
      12,
    ],
  ])(
    "does not call another failure missing trips: %j",
    async (answer, code, tries) => {
      serve({
        "GET tenant/invoices": { data: { items: [] } },
        [GENERATE]: answer,
        ...pdf("foreign"),
      });
      await fails(
        selectInvoice(api, "primary", NOW),
        `primary_invoice_${code}`,
      );
      expect(sentTo(GENERATE)).toHaveLength(tries);
    },
  );

  it("refuses a list it cannot trust", async () => {
    for (const [data, code] of [
      [{}, "list_unavailable"],
      [
        { items: [invoice("a", { tenantId: OTHER })] },
        "list_not_tenant_scoped",
      ],
      [{ items: [invoice("a"), invoice("")] }, "list_not_tenant_scoped"],
    ] as const) {
      serve({ "GET tenant/invoices": { data } });
      await fails(listTenantInvoiceIds(api), `primary_invoice_${code}`);
    }
    serve({ "GET tenant/invoices": { status: 500, data: { items: [] } } });
    await fails(listTenantInvoiceIds(api), "primary_invoice_list_unavailable");
    serve({
      "GET tenant/invoices": { data: { items: [] } },
      [GENERATE]: { status: 201, data: invoice("unlisted") },
      ...pdf("unlisted"),
    });
    await fails(
      selectInvoice(api, "primary", NOW),
      "primary_invoice_not_listed",
    );
  });

  it("stops when another version answers", async () => {
    serve({ "GET tenant/invoices": { data: { items: [] } } });
    sha = "b".repeat(40);
    await fails(listTenantInvoiceIds(api), "deployed_candidate_changed");
  });
});

describe("private state", () => {
  it("lives in the runner's temporary folder, outside the workspace", () => {
    expect(privateStatePath({ RUNNER_TEMP: folder }, "billing-profile")).toBe(
      join(folder, "live-invoice-mail-private/billing-profile.json"),
    );
    for (const [RUNNER_TEMP, code] of [
      [undefined, "private_state_folder_missing"],
      ["temp", "private_state_folder_missing"],
      [process.cwd(), "private_state_folder_inside_workspace"],
      [
        join(process.cwd(), ".artifacts"),
        "private_state_folder_inside_workspace",
      ],
    ])
      expect(() =>
        privateStatePath({ RUNNER_TEMP }, "approve-account"),
      ).toThrow(`code=${code}.`);
  });

  it("reports any other error without its text", () => {
    expect(fixtureErrorCode(new Error(APPROVE))).toBe("unexpected_error");
  });
});

describe("billing profile", () => {
  const PROFILE = "GET tenant/billing/profile";
  const UPDATE = "POST tenant/billing/profile";
  const original = {
    tenantId: TENANT,
    invoiceTitle: "FAKE-TITLE",
    email: "fake-original@drts-unit.com",
    updatedAt: "2026-12-01T00:00:00Z",
  };
  const path = () => join(folder, "private/billing.json");
  /** Stores what it is given; `stored` is what a later read returns. */
  const server = (stored: any = { ...original }) => {
    serve({
      [PROFILE]: () => ({ data: stored }),
      [UPDATE]: (body) => {
        stored = { tenantId: TENANT, updatedAt: "2026-12-25", ...body };
        return { status: 201, data: stored };
      },
    });
    return () => stored;
  };

  it("saves the original once, readable only by the runner, then changes only the address", async () => {
    const stored = server();
    expect(await captureBillingProfile(api, path(), APPROVE)).toEqual({
      storedBefore: true,
    });
    const saved = readFileSync(path(), "utf8");
    expect(statSync(path()).mode & 0o777).toBe(0o600);
    expect(statSync(join(path(), "..")).mode & 0o777).toBe(0o700);

    await overrideBillingEmail(api, path(), "changed@drts-unit.com");
    expect(sentTo(UPDATE)).toEqual([
      { invoiceTitle: "FAKE-TITLE", email: "changed@drts-unit.com" },
    ]);
    // A second capture would record the changed address as the original.
    await fails(
      captureBillingProfile(api, path(), APPROVE),
      "billing_profile_original_not_saved",
    );
    expect(readFileSync(path(), "utf8")).toBe(saved);
    expect(readdirSync(join(path(), ".."))).toEqual(["billing.json"]);

    expect(await restoreBillingProfile(api, path(), wait)).toEqual({
      status: "restored",
      storedBefore: true,
    });
    expect(stored()).toMatchObject({
      invoiceTitle: original.invoiceTitle,
      email: original.email,
    });
  });

  it.each([
    ["unreadable", { status: 500, code: "INTERNAL_ERROR" }],
    ["unreadable", { data: { ...original, tenantId: OTHER } }],
    ["unreadable", { data: { ...original, taxId: 42 } }],
    ["not_restorable", { data: { ...original, email: "" } }],
    ["not_restorable", { data: { ...original, invoiceTitle: undefined } }],
    // The update API trims, so these could not be written back unchanged.
    ["not_restorable", { data: { ...original, address: " FAKE " } }],
    ["not_restorable", { data: { ...original, taxId: "" } }],
    ["left_by_interrupted_run", { data: { ...original, email: APPROVE } }],
    [
      "left_by_interrupted_run",
      { data: { ...original, email: NON_ALLOWLISTED_RECIPIENT.toUpperCase() } },
    ],
  ])("is not changed when the original is %s: %j", async (code, answer) => {
    serve({ [PROFILE]: answer });
    await fails(
      captureBillingProfile(api, path(), APPROVE),
      `billing_profile_${code}`,
    );
    expect(existsSync(path())).toBe(false);
    await fails(
      overrideBillingEmail(api, path(), APPROVE),
      "billing_profile_original_unreadable",
    );
    expect(sentTo(UPDATE)).toEqual([]);
  });

  it("is only written with a step-up proof and only counts when read back", async () => {
    server();
    await captureBillingProfile(api, path(), APPROVE);
    serve({
      [PROFILE]: { data: original },
      [UPDATE]: { status: 201, data: original },
    });
    await fails(
      overrideBillingEmail(api, path(), APPROVE),
      "billing_profile_readback_mismatch",
    );
    expect(sentTo("POST identity/step-up-proofs")).toEqual([
      { actionId: "tenant:billing:profile:update" },
    ]);
    serve({ "POST identity/step-up-proofs": { data: { required: false } } });
    await fails(overrideBillingEmail(api, path(), APPROVE), "step_up_refused");
  });

  it("is restored only from this tenant's own readable state", async () => {
    server();
    expect(await restoreBillingProfile(api, path(), wait)).toEqual({
      status: "not_changed",
    });
    const file = join(folder, "state.json");
    for (const text of ["{", JSON.stringify({ tenantId: OTHER })]) {
      writeFileSync(file, text);
      await fails(
        restoreBillingProfile(api, file, wait),
        "billing_profile_original_unreadable",
      );
    }
    expect(calls).toEqual([]);
  });

  it("is not written back when the run ended before its first change", async () => {
    server();
    await captureBillingProfile(api, path(), APPROVE);
    expect(await restoreBillingProfile(api, path(), wait)).toMatchObject({
      status: "restored",
    });
    expect(sentTo(UPDATE)).toEqual([]);
  });

  it("is written again after a failed write even if it already reads right", async () => {
    const stored = server();
    await captureBillingProfile(api, path(), APPROVE);
    let shown = { ...stored(), email: APPROVE };
    let refusals = 1;
    serve({
      [PROFILE]: () => ({ data: shown }),
      [UPDATE]: (body) => {
        shown = { ...shown, ...body };
        return refusals-- > 0
          ? { status: 500, code: "INTERNAL_ERROR" }
          : { status: 201, data: shown };
      },
    });
    const waits: number[] = [];
    await restoreBillingProfile(api, path(), async (ms) => {
      waits.push(ms);
    });
    expect(sentTo(UPDATE)).toHaveLength(2);
    expect(waits).toEqual([2_000]);
  });
});

describe("+approve account", () => {
  const USERS = "GET tenant/users";
  const ROLE = `POST tenant/users/${USER}/role`;
  const SESSIONS = "GET tenant/sessions";
  const account = {
    userId: USER,
    tenantId: TENANT,
    email: APPROVE,
    displayName: APPROVER_DISPLAY_NAME,
    roleCode: "tenant_viewer",
    status: "active",
  };
  const token = (claims: object) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.FAKE`;
  const viewer = token({ sub: USER, principalId: "principal_1" });
  const state = (changes: object = {}) => {
    const file = join(folder, "approve.json");
    writeFileSync(
      file,
      JSON.stringify({
        tenantId: TENANT,
        email: APPROVE,
        userId: USER,
        ...changes,
      }),
    );
    return file;
  };
  const server = (users: object[] | null, sessions: object[] | null = []) => {
    let current = users as (typeof account)[];
    serve({
      [USERS]: () => ({ data: { items: current } }),
      [ROLE]: (body) => {
        current = current.map((user) =>
          user.userId === USER ? { ...user, ...body } : user,
        );
        return { status: 201, data: current.find((u) => u.userId === USER) };
      },
      [SESSIONS]: () => ({ data: { items: sessions } }),
      "POST tenant/sessions/s-1/revoke": () => {
        sessions = sessions!.map((item: any) =>
          item.sessionId === "s-1" ? { ...item, status: "revoked" } : item,
        );
        return { status: 201, data: { revoked: true } };
      },
    });
  };
  const changed = () =>
    calls.filter(
      ({ route }) =>
        route.startsWith("POST") && !route.endsWith("step-up-proofs"),
    );
  const deps = { mask: () => {}, onSessionIssued: () => {}, wait };

  it("is the only address the flow accepts", async () => {
    server([{ ...account, email: INVITE, roleCode: "tenant_ops_admin" }]);
    const file = join(folder, "new.json");
    for (const email of [INVITE, "fake-box@drts-unit.com", `x ${APPROVE}`])
      await fails(
        provisionViewer(api, file, email, deps),
        "approve_alias_invalid",
      );
    await fails(
      restoreApproveAccount(api, state({ email: INVITE }), viewer, wait),
      "approve_alias_invalid",
    );
    expect(calls).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("gets its role back and loses only its own sessions", async () => {
    server(
      [account],
      [
        { sessionId: "s-1", principalId: "principal_1", status: "active" },
        { sessionId: "s-2", principalId: "principal_2", status: "active" },
        { sessionId: "s-3", principalId: "principal_1", status: "revoked" },
      ],
    );
    const retried = vi.fn(wait);
    expect(await restoreApproveAccount(api, state(), viewer, retried)).toEqual({
      status: "restored",
      role: "tenant_ops_admin",
      activeSessions: 0,
    });
    expect(retried).not.toHaveBeenCalled();
    expect(changed().map(({ route }) => route)).toEqual([
      ROLE,
      "POST tenant/sessions/s-1/revoke",
    ]);
    // Status is not sent: an invited account must not become active here.
    expect(sentTo(ROLE)).toEqual([{ roleCode: "tenant_ops_admin" }]);
  });

  it("does not claim revoked sessions it cannot see", async () => {
    const own = { sessionId: "s-9", principalId: "principal_1" };
    for (const [sessions, held, code] of [
      [[], viewer, "approve_sessions_unreadable"],
      [
        [{ ...own, principalId: USER, status: "revoked" }],
        viewer,
        "approve_sessions_unreadable",
      ],
      [
        [{ ...own, status: "revoked" }],
        token({ sub: "tenant_user_other", principalId: "principal_1" }),
        "approve_sessions_unreadable",
      ],
      [[{ ...own, status: "revoked" }], "FAKE", "approve_sessions_unreadable"],
      [null, viewer, "approve_sessions_unreadable"],
      // Two missing identifiers are not a match.
      [
        [{ sessionId: "s-1", status: "active" }],
        token({ sub: USER }),
        "approve_sessions_unreadable",
      ],
      [[{ ...own, status: "active" }], viewer, "approve_session_revoke_failed"],
    ] as const) {
      server([account], sessions as object[] | null);
      await fails(restoreApproveAccount(api, state(), held, wait), code);
      expect(sentTo("POST tenant/sessions/s-1/revoke")).toEqual([]);
    }
    server([account]);
    expect(
      await restoreApproveAccount(api, state(), undefined, wait),
    ).toMatchObject({ status: "restored", activeSessions: null });
  });

  it.each([
    ["approve_account_missing", [], {}],
    [
      "approve_account_replaced",
      [account],
      { userId: `${USER.slice(0, -1)}2` },
    ],
    ["approve_directory_unavailable", null, {}],
    ["approve_account_not_owned", [{ ...account, displayName: "Someone" }], {}],
    ["approve_account_not_owned", [{ ...account, tenantId: OTHER }], {}],
    ["approve_account_not_owned", [{ ...account, userId: "../other" }], {}],
    [
      "approve_account_unexpected_state",
      [{ ...account, roleCode: "tenant_admin" }],
      {},
    ],
    ["approve_original_unreadable", [account], { tenantId: OTHER }],
  ])(
    "is not touched when it is no longer the same one: %s",
    async (code, users, saved) => {
      server(users);
      await fails(restoreApproveAccount(api, state(saved), viewer, wait), code);
      expect(changed()).toEqual([]);
    },
  );

  it("is not used when creating it names no account", async () => {
    serve({
      [USERS]: { data: { items: [] } },
      "POST tenant/users": { data: { invitation: { deliveryId: DELIVERY } } },
    });
    await fails(
      provisionViewer(api, join(folder, "new.json"), APPROVE, deps),
      "viewer_invitation_failed",
    );
  });

  it("only counts as signed out when no session of its own is active", async () => {
    const own = { sessionId: "s-1", principalId: "principal_1" };
    serve({
      [USERS]: {
        data: { items: [{ ...account, roleCode: "tenant_ops_admin" }] },
      },
      [SESSIONS]: { data: { items: [{ ...own, status: "active" }] } },
      "POST tenant/sessions/s-1/revoke": { data: { revoked: true } },
    });
    await fails(
      restoreApproveAccount(api, state(), viewer, wait),
      "approve_sessions_still_active",
    );
  });

  it("only counts as restored when the directory shows the role", async () => {
    server([account]);
    serve({
      [USERS]: { data: { items: [account] } },
      [ROLE]: { data: { ...account, roleCode: "tenant_ops_admin" } },
    });
    await fails(
      restoreApproveAccount(api, state(), undefined, wait),
      "approve_role_not_restored",
    );
  });

  it("is left alone when it already has its role back", async () => {
    server([{ ...account, roleCode: "tenant_ops_admin" }]);
    expect(
      await restoreApproveAccount(api, state(), undefined, wait),
    ).toMatchObject({ status: "restored" });
    expect(changed()).toEqual([]);
  });

  it("is left alone when creating it never reached the API", async () => {
    server([]);
    const file = state({ userId: null });
    expect(await restoreApproveAccount(api, file, undefined, wait)).toEqual({
      status: "not_changed",
    });
  });

  describe("as a viewer", () => {
    const identity = {
      realm: "tenant",
      tenantId: TENANT,
      actorId: USER,
      roles: ["tenant_viewer"],
      scopes: ["tenant:billing:read"],
    };
    const provision = async (
      session: object,
      changes: {
        receipt?: object;
        acceptance?: string;
        login?: Answer;
        invitation?: Answer;
      } = {},
    ) => {
      let current = { ...account, roleCode: "tenant_ops_admin" };
      serve({
        [USERS]: () => ({ data: { items: [current] } }),
        [ROLE]: (body) => {
          current = { ...current, ...body };
          return { status: 201, data: current };
        },
        [`POST tenant/users/${USER}/invitation/resend`]: changes.invitation ?? {
          data: { deliveryId: DELIVERY },
        },
        "POST auth/tenant/password-login": changes.login ?? {
          data: { accessToken: viewer },
        },
        "GET auth/session": { data: session },
      });
      const issued: string[] = [];
      const result = provisionViewer(api, join(folder, "new.json"), APPROVE, {
        ...deps,
        onSessionIssued: (value) => void issued.push(value),
        pollReceipt: async () => (changes.receipt ?? { status: "sent" }) as any,
        observeMailbox: async () => ({
          acceptance: changes.acceptance ?? "accepted",
        }),
      });
      return { result, issued };
    };

    it("must be re-invited, and logs in with a password made for this run", async () => {
      const { result } = await provision({ active: true, identity });
      expect(await result).toEqual({
        token: viewer,
        userId: USER,
        role: "tenant_viewer",
        scopes: ["tenant:billing:read"],
      });
      expect(sentTo(ROLE)).toEqual([
        { roleCode: "tenant_viewer", status: "invited" },
      ]);
      const [login] = sentTo("POST auth/tenant/password-login");
      expect(login).toMatchObject({ email: APPROVE, tenantId: TENANT });
      expect(login.password.length).toBeGreaterThan(15);
    });

    it.each([
      [{ scopes: ["tenant:billing:read", "tenant:billing:write"] }],
      [{ scopes: [] }],
      [{ roles: ["tenant_viewer", "tenant_admin"] }],
      [{ roles: ["tenant_ops_admin"] }],
      [{ actorId: "tenant_user_other" }],
      [{ tenantId: OTHER }],
      [{ realm: "platform" }],
      [{ roles: undefined }],
      [{ scopes: undefined }],
      [undefined],
    ])("is refused, but handed to cleanup, with %j", async (change) => {
      const { result, issued } = await provision({
        active: Boolean(change),
        identity: { ...identity, ...change },
      });
      await fails(result, "viewer_session_invalid");
      expect(issued).toEqual([viewer]);
    });

    it.each([
      [{ invitation: { data: {} } }, "viewer_invitation_failed"],
      [{ receipt: { status: "failed" } }, "viewer_invitation_not_sent"],
      [{ receipt: { status: "queued" } }, "viewer_invitation_not_sent"],
      [{ acceptance: "denied" }, "viewer_invitation_not_accepted"],
      [{ login: { status: 401, code: "MFA_REQUIRED" } }, "viewer_login_failed"],
      [{ login: { data: { accessToken: "a b" } } }, "viewer_login_failed"],
      [{ login: { data: {} } }, "viewer_login_failed"],
    ])(
      "needs the real mail, acceptance and login: %j",
      async (change, code) => {
        const { result } = await provision({ active: true, identity }, change);
        await fails(result, code);
      },
    );
  });
});
