import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, it, expect, vi } from "vitest";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";

vi.mock("@playwright/test", () => ({
  test: Object.assign(vi.fn(), {
    describe: vi.fn(),
    afterEach: vi.fn(),
    afterAll: vi.fn(),
  }),
  expect,
}));

import {
  assertReservedRecipientNotAllowed,
  evaluateDownloadResponse,
  foreignDownloads,
  newCrossTenantEvidence,
  newEvidence,
  observeAndEvaluateDownload,
  openEmptyInvoicesPage,
  openInvoicePage,
  readCrossTenantConfig,
  readInvoiceApiResponse,
  readSpecConfig,
  runCrossTenantCheck,
  runInvoiceMailPreflight,
  runReadOnlyPreflight,
  watchTraffic,
} from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/live-invoice-mail.spec";
import { observeInvoiceMailbox } from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/invoice-mailbox-adapter";
import {
  NON_ALLOWLISTED_RECIPIENT,
  SECOND_TENANT,
} from "../../../e2e/system-remediation/sr-live-invoice-mail-20261007/invoice-fixture";
import { liveOrigin } from "../../../e2e/agency-portal-business/shared-dev-password-journey-live";
import {
  SECOND_TENANT_ID,
  SECOND_TENANT_MEMBER,
  SECOND_TENANT_SESSION_ENV,
} from "../../../e2e/shared-dev-second-tenant/second-tenant-session";

const TENANT = "10000000-0000-0000-0000-000000000201";
const SECOND = "20000000-0000-0000-0000-000000000777";
const ENV: Record<string, string | undefined> = {
  DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED: "true",
  DRTS_CANDIDATE_SHA: "a".repeat(40),
  DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
  DRTS_LIVE_MAIL_API_ORIGIN: "https://api.drts-unit.com",
  DRTS_LIVE_MAIL_ALLOWED_TARGETS: "https://api.drts-unit.com",
  DRTS_LIVE_MAIL_TEST_TENANT_ID: TENANT,
  DRTS_LIVE_MAIL_TENANT_ACTOR_ID: "10000000-0000-0000-0000-000000000901",
  DEV_TENANT_CONSOLE_ORIGIN: "https://portal.drts-unit.com",
  RUNNER_TEMP: "/runner-temp",
  DRTS_LIVE_INVOICE_MAIL_ROLE_SESSION_TOKEN: "FAKE-ADMIN",
  DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN: "FAKE-VIEWER",
  DRTS_LIVE_INVOICE_MAIL_AUTHORIZED_RECIPIENT: "fake-box+approve@drts-unit.com",
  DRTS_LIVE_INVOICE_MAIL_INVOICE_ID: "invoice",
  SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT: "FAKE-SECOND",
  DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST:
    " Fake-Box+Approve@drts-unit.com ,,other.org",
};

describe("the browser run", () => {
  // Neither problem shows up in an import from vitest or in `--list`: a module
  // using import.meta anywhere in the imports makes Playwright report "No tests
  // found", and an output directory outside the checkout stops the worker on a
  // hosted runner, where the folders above the checkout are not writable.
  // Each command runs its own test only: with both, the first would need the
  // second tenant's login, and the second would overwrite the mail evidence.
  it.each([
    [0, "evidence-mail.json", "genuine invoice mail provider inbox"],
    [1, "evidence-cross-tenant.json", "another tenant finds neither"],
  ])(
    "starts with the workflow's own command %i and writes only inside the checkout",
    (index, written, title) => {
      const repository = resolve(__dirname, "../../../..");
      const commands = [
        ...readFileSync(
          join(
            repository,
            ".github/workflows/live-invoice-mail-acceptance.yml",
          ),
          "utf8",
        ).matchAll(/pnpm exec playwright (test .+) 2>&1/g),
      ].map((found) => found[1]!);
      expect(commands).toHaveLength(2);
      const command = commands[index]!;
      const root = mkdtempSync(join(tmpdir(), "invoice-mail-run-"));
      try {
        // As deep below the read-only folder as a hosted checkout is below /home.
        const checkout = join(root, "runner/work/project/project");
        const artifacts = join(
          checkout,
          ".artifacts/live-invoice-mail-acceptance",
        );
        mkdirSync(artifacts, { recursive: true });
        const copied = [
          "package.json",
          "playwright.live-invoice-mail.config.ts",
          ...["invoice-mail-20261007", "mail-001", "map-001"].map(
            (name) => `tests/e2e/system-remediation/sr-live-${name}`,
          ),
        ];
        for (const name of copied)
          cpSync(join(repository, name), join(checkout, name), {
            recursive: true,
          });
        symlinkSync(
          join(repository, "node_modules"),
          join(checkout, "node_modules"),
        );
        // Playwright empties its output directory first.
        const earlier = [
          "evidence-bootstrap.json",
          "evidence-mail.json",
          "evidence-cross-tenant.json",
        ].filter((name) => name !== written);
        for (const name of earlier)
          writeFileSync(join(artifacts, name), "from the step before");
        chmodSync(root, 0o555);

        const result = spawnSync(
          join(checkout, "node_modules/.bin/playwright"),
          command.split(" "),
          {
            cwd: checkout,
            encoding: "utf8",
            // No settings and no browser: the worker starts, the test fails.
            env: {
              PATH: process.env.PATH,
              PLAYWRIGHT_BROWSERS_PATH: join(root, "none"),
            },
          },
        );
        const output = result.stdout + result.stderr;
        expect(output).not.toContain("EACCES");
        expect(output).toContain("Running 1 test using 1 worker");
        expect(output).toContain("1 failed");
        expect(output).toContain(title);
        expect(result.status).toBe(1);
        // Written by the spec's own afterAll, so the worker did run it.
        expect(
          JSON.parse(readFileSync(join(artifacts, written), "utf8")),
        ).toMatchObject({ status: "failed", httpCalls: [] });
        for (const name of earlier)
          expect(readFileSync(join(artifacts, name), "utf8")).toBe(
            "from the step before",
          );
        // Nothing was written beside the checkout, at any level.
        for (const folder of [
          "",
          "runner",
          "runner/work",
          "runner/work/project",
        ])
          expect(readdirSync(join(root, folder)), folder).toHaveLength(1);
      } finally {
        chmodSync(root, 0o755);
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe("invoice mail API wire responses", () => {
  it("reads delivery IDs, attempt results and the signed download fields without changing their values", async () => {
    const signedLink =
      "/downloads/tenant-invoice/invoice-1?manifest_hash=abc&sig_v=1&sig=a_b";
    const invoice = {
      tenantId: "tenant-1",
      invoiceId: "invoice-1",
      artifactUrl: signedLink,
      artifactDownloadMetadata: { manifestHash: "abc" },
    };
    const deliveries = [
      {
        deliveryId: "first",
        attempts: [{ acceptedAt: "2026-10-07T10:00:00Z", errorCode: null }],
      },
      {
        deliveryId: "resend",
        attempts: [
          { acceptedAt: null, errorCode: "SMTP_RECIPIENT_NOT_ALLOWLISTED" },
        ],
      },
    ];
    for (const data of [invoice, { deliveryId: "resend", deliveries }]) {
      const response = { json: async () => deepToSnakeCase({ data }) };
      expect(await readInvoiceApiResponse(response)).toEqual({ data });
    }
  });
});

describe("what the browser run takes from bootstrap", () => {
  it("reads the prepared identifiers and nothing about another tenant", () => {
    expect(readSpecConfig(ENV)).toMatchObject({
      apiOrigin: "https://api.drts-unit.com",
      portalOrigin: "https://portal.drts-unit.com",
      tenantId: TENANT,
      invoiceId: "invoice",
      billingStatePath:
        "/runner-temp/live-invoice-mail-private/billing-profile.json",
      allowlist: ["fake-box+approve@drts-unit.com", "other.org"],
    });
    expect(JSON.stringify(readSpecConfig(ENV))).not.toContain("FAKE-SECOND");
  });

  it("needs this card's own authorization", () => {
    expect(() =>
      readSpecConfig({
        ...ENV,
        DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED: "",
        DRTS_LIVE_MAIL_TEST_AUTHORIZED: "true",
      }),
    ).toThrow();
  });

  it("names what bootstrap did not provide, without any value", () => {
    let message = "";
    try {
      readSpecConfig({
        ...ENV,
        DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN: "",
        DRTS_LIVE_INVOICE_MAIL_INVOICE_ID: undefined,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(
      "Bootstrap did not provide: DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN, DRTS_LIVE_INVOICE_MAIL_INVOICE_ID",
    );
  });
});

describe("what the cross-tenant run takes from the second tenant command", () => {
  it("knows the tenant, role and variable under the command's own names", () => {
    expect(SECOND_TENANT).toEqual({
      tenantId: SECOND_TENANT_ID,
      roleCode: SECOND_TENANT_MEMBER.roleCode,
      sessionVariable: SECOND_TENANT_SESSION_ENV,
    });
  });

  it("is given identity tokens for the two origins the command talks to", () => {
    const workflow = readFileSync(
      resolve(
        __dirname,
        "../../../../.github/workflows/live-invoice-mail-acceptance.yml",
      ),
      "utf8",
    );
    for (const service of ["api", "admin"] as const)
      expect(
        new RegExp(
          `id: id_token_second_tenant_${service}\\n[^]*?id_token_audience: (\\S+)`,
        ).exec(workflow)?.[1],
      ).toBe(liveOrigin(service));
  });

  it("reads the lent login and bootstrap's invoice, and needs no other session", () => {
    expect(
      readCrossTenantConfig({
        ...ENV,
        DRTS_LIVE_INVOICE_MAIL_ROLE_SESSION_TOKEN: undefined,
        DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN: undefined,
      }),
    ).toEqual({
      candidateSha: ENV.DRTS_CANDIDATE_SHA,
      portalOrigin: "https://portal.drts-unit.com",
      invoiceId: "invoice",
      token: "FAKE-SECOND",
    });
  });

  it.each([
    ["DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED", ""],
    ["DRTS_LIVE_INVOICE_MAIL_INVOICE_ID", undefined],
    ["SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT", ""],
    ["DRTS_LIVE_MAIL_TEST_TENANT_ID", SECOND_TENANT_ID],
  ])("stops without a usable %s and quotes no value", (name, value) => {
    let message = "";
    try {
      readCrossTenantConfig({ ...ENV, [name]: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("FAKE-");
  });
});

const config = readSpecConfig(ENV);
type Answers = {
  invoice?: object;
  items?: unknown;
  identity?: object | undefined;
  missing?: number;
  missingSend?: number;
};

function fakeRequest(answers: Answers, wire = true) {
  const answer = (status: number, data?: unknown) => ({
    status: () => status,
    json: async () => (wire ? deepToSnakeCase({ data }) : { data }),
  });
  return {
    get: vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/api/auth/session")
        return answer(200, { identity: answers.identity });
      if (path === "/api/tenant/invoices")
        return answer(200, { items: answers.items });
      if (path === "/api/tenant/invoices/invoice")
        return answer(200, answers.invoice);
      return answer(answers.missing ?? 404);
    }),
    post: vi.fn<(url: string) => Promise<unknown>>(async () =>
      answer(answers.missingSend ?? 404),
    ),
  };
}
const own = { tenantId: TENANT, invoiceId: "invoice" };

describe("primary tenant preflight", () => {
  const run = (answers: Answers, wire = true) => {
    const request = fakeRequest(answers, wire);
    const result = runInvoiceMailPreflight(
      request as any,
      config,
      newEvidence(ENV),
    );
    return { request, result };
  };

  it.each([true, false])(
    "accepts the selected invoice among several (wire format: %s)",
    async (wire) => {
      const items = [{ invoiceId: "older" }, own, { invoiceId: "newer" }];
      const { request, result } = run({ invoice: own, items }, wire);
      expect(await result).toEqual(own);
      // The only send asks for an invoice that does not exist.
      expect(request.post).toHaveBeenCalledTimes(1);
      expect(request.post.mock.calls[0]![0]).not.toContain("/invoice/mail");
    },
  );

  it.each([
    [
      { invoice: { ...own, tenantId: SECOND }, items: [own] },
      "does not belong to the test tenant",
    ],
    [
      { invoice: { ...own, invoiceId: "other" }, items: [own] },
      "does not belong to the test tenant",
    ],
    [
      { invoice: own, items: [{ invoiceId: "other" }] },
      "not in the test tenant's own list",
    ],
    [{ invoice: own, items: undefined }, "not in the test tenant's own list"],
  ])(
    "sends nothing when the invoice is not the tenant's own: %j",
    async (answers, message) => {
      const { request, result } = run(answers);
      await expect(result).rejects.toThrow(message);
      expect(request.post).not.toHaveBeenCalled();
    },
  );

  it.each([{ missing: 200 }, { missingSend: 201 }])(
    "fails when an unknown invoice is served: %j",
    async (change) => {
      await expect(
        run({ invoice: own, items: [own], ...change }).result,
      ).rejects.toThrow();
    },
  );
});

describe("read-only preflight", () => {
  const identity = {
    tenantId: TENANT,
    roles: ["tenant_viewer"],
    scopes: ["tenant:billing:read"],
  };
  const run = (answers: Answers, wire = true) => {
    const request = fakeRequest(answers, wire);
    return runReadOnlyPreflight(request as any, config);
  };

  it.each([true, false])(
    "accepts a tenant_viewer with read and without write (wire format: %s)",
    async (wire) => {
      await expect(
        run({ identity, invoice: own }, wire),
      ).resolves.toBeUndefined();
    },
  );

  it.each([
    [{ identity: { ...identity, tenantId: SECOND }, invoice: own }],
    [{ identity: { ...identity, roles: ["tenant_admin"] }, invoice: own }],
    [
      {
        identity: { ...identity, roles: ["tenant_viewer", "tenant_admin"] },
        invoice: own,
      },
    ],
    [{ identity: { ...identity, scopes: [] }, invoice: own }],
    [
      {
        identity: {
          ...identity,
          scopes: ["tenant:billing:read", "tenant:billing:write"],
        },
        invoice: own,
      },
    ],
    [{ identity: undefined, invoice: own }],
    [{ identity, invoice: { ...own, tenantId: SECOND } }],
    [{ identity, invoice: { ...own, invoiceId: "other" } }],
  ])("refuses any other session or invoice: %j", async (answers) => {
    await expect(run(answers)).rejects.toThrow();
  });
});

describe("reserved address", () => {
  it("must be outside a known, non-empty allowlist", () => {
    const domain = NON_ALLOWLISTED_RECIPIENT.split("@")[1]!;
    expect(() =>
      assertReservedRecipientNotAllowed(config.allowlist),
    ).not.toThrow();
    for (const allowlist of [
      [],
      [NON_ALLOWLISTED_RECIPIENT],
      ["other.org", domain],
    ])
      expect(() => assertReservedRecipientNotAllowed(allowlist)).toThrow(
        "allowlisted or unverifiable",
      );
  });
});

describe("foreign download links", () => {
  const mine = ["invoice-a", "invoice-b", "invoice-c"];

  it("allows every invoice the tenant lists, however many there are", () => {
    expect(
      foreignDownloads(
        [
          ...mine.map((id) => `/downloads/tenant-invoice/${id}?sig=x`),
          "https://portal.drts-unit.com/downloads/tenant-invoice/invoice-b?sig=x",
          "https://api.drts-unit.com/api/downloads/tenant-invoice/invoice-c",
          "/invoices?invoiceId=invoice-z",
          "/bookings",
          "/bookings/100%",
          "",
          null,
        ],
        mine,
      ),
    ).toEqual([]);
  });

  it.each([
    ["/downloads/tenant-invoice/invoice-z?sig=x", "invoice-z"],
    [
      "https://api.drts-unit.com/api/downloads/tenant-invoice/invoice-z",
      "invoice-z",
    ],
    ["/downloads/tenant-invoice/%69nvoice-z", "invoice-z"],
    ["/downloads/tenant-invoice/invoice-", "invoice-"],
    ["/downloads/tenant-invoice/invoice-a/other", "unreadable"],
    ["/downloads/report/invoice-a", "unreadable"],
    ["/downloads/", "unreadable"],
    ["/downloads/tenant-invoice/%E0%A4%A", "unreadable"],
  ])("reports a link outside the list: %s", (url, found) => {
    expect(
      foreignDownloads([`/downloads/tenant-invoice/invoice-a`, url], mine),
    ).toEqual([found]);
  });
});

describe("page observation", () => {
  it("counts every write except the reads seen while the page loaded", () => {
    let listener!: (request: any) => void;
    const page = {
      on: vi.fn((_, found) => void (listener = found)),
      off: vi.fn(),
    };
    const request = (method: string, action?: string) =>
      listener({
        url: () => "https://portal.drts-unit.com/x",
        method: () => method,
        headers: () => (action ? { "next-action": action } : {}),
      });
    const traffic = watchTraffic(page as any);
    request("GET");
    request("POST", "read");
    const mutations = traffic.countMutations();
    request("GET");
    request("POST", "read");
    expect(mutations()).toBe(0);
    request("POST", "send");
    request("POST", "send");
    request("POST");
    expect(mutations()).toBe(3);
    for (const method of ["PUT", "PATCH", "DELETE"]) request(method);
    for (const method of ["HEAD", "OPTIONS"]) request(method);
    expect(mutations()).toBe(6);
    expect(traffic.urls).toHaveLength(12);
    traffic.stop();
    expect(page.off).toHaveBeenCalledWith("request", listener);
  });

  const link = (id: string, seconds: number) =>
    `/downloads/tenant-invoice/${id}?expires_at=${new Date(Date.now() + seconds * 1000).toISOString()}`;
  const fakePage = (links: string[], sha = config.candidateSha) => {
    let loads = 0;
    const page = {
      goto: vi.fn<(url: string) => Promise<unknown>>(async () => {
        loads++;
        return {
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": sha }),
        };
      }),
      waitForTimeout: vi.fn<(ms: number) => Promise<void>>(async () => {}),
      locator: () => ({
        getAttribute: async () => links[Math.min(loads, links.length) - 1],
        evaluateAll: async () => [
          links[Math.min(loads, links.length) - 1],
          "/bookings",
        ],
      }),
    };
    return page;
  };

  it("returns the invoice the page shows and all of its links", async () => {
    const page = fakePage([link("invoice-a", 600)]);
    const shown = await openInvoicePage(page as any, config, "invoice-z");
    expect(page.goto.mock.calls[0]![0]).toBe(
      "https://portal.drts-unit.com/invoices?invoiceId=invoice-z",
    );
    expect(shown).toMatchObject({
      selectedInvoiceId: "invoice-a",
      hrefs: [expect.any(String), "/bookings"],
    });
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("waits for a link about to expire and loads the page once more", async () => {
    const page = fakePage([link("invoice-a", 10), link("invoice-a", 900)]);
    await openInvoicePage(page as any, config, "invoice-a");
    expect(page.goto).toHaveBeenCalledTimes(2);
    const [waited] = page.waitForTimeout.mock.calls[0]!;
    expect(waited).toBeGreaterThan(9_000);
    expect(waited).toBeLessThanOrEqual(11_000);
  });

  it("refuses a page of another version", async () => {
    await expect(
      openInvoicePage(
        fakePage([link("a", 600)], "b".repeat(40)) as any,
        config,
        "a",
      ),
    ).rejects.toThrow();
  });
});

describe("another tenant's view of the invoice", () => {
  const crossTenant = readCrossTenantConfig({
    ...ENV,
    DRTS_LIVE_INVOICE_MAIL_INVOICE_ID:
      "invoice-30000000-0000-0000-0000-000000000001",
  });
  const FOREIGN = crossTenant.invoiceId;
  const NO_INVOICES = "No invoices. Code: tenant_invoice_not_provisioned";
  type Answer = { status?: number; sha?: string; body?: unknown };
  /** What the page shows for one address; `asked` is the invoice in it. */
  type Shown = {
    status?: number;
    sha?: string;
    text?: string;
    source?: string;
    links?: string[];
    selected?: string;
    requests?: { method: string; url?: string; action?: string }[];
  };
  interface Portal {
    session: Answer;
    list: Answer;
    direct: Answer;
    shows: (asked: string | null) => Shown;
  }
  const answers = (data: unknown) => ({ body: deepToSnakeCase({ data }) });
  const identity = {
    realm: "tenant",
    tenantId: SECOND_TENANT_ID,
    roles: ["tenant_viewer"],
    scopes: ["tenant:billing:read"],
  };
  const signedIn = (change: object = {}, active = true) =>
    answers({ active, identity: { ...identity, ...change } });
  const invoices = (...ids: string[]) =>
    answers({
      items: ids.map((invoiceId) => ({
        tenantId: SECOND_TENANT_ID,
        invoiceId,
      })),
    });
  const signedLink = (id: string) =>
    `/downloads/tenant-invoice/${id}?expires_at=${new Date(Date.now() + 600_000).toISOString()}`;
  const empty = (change: Shown = {}): Shown => ({
    text: NO_INVOICES,
    links: ["/bookings"],
    ...change,
  });
  /** The product's page falls back to the tenant's own newest invoice. */
  const withOwn = (change: Shown = {}): Shown => ({
    text: "own-1",
    selected: "own-1",
    links: ["/bookings", "/invoices?invoiceId=own-1", signedLink("own-1")],
    requests: [{ method: "POST", action: "read-deliveries" }],
    ...change,
  });
  const emptyPortal: Portal = {
    session: signedIn(),
    list: invoices(),
    direct: { status: 404, body: { error: { code: "NOT_FOUND" } } },
    shows: () => empty(),
  };
  const portalWithInvoices: Portal = {
    ...emptyPortal,
    list: invoices("own-1", "own-2"),
    shows: () => withOwn(),
  };

  const check = async (portal: Portal) => {
    const visited: string[] = [];
    const reads: string[] = [];
    let listener: ((request: any) => void) | undefined;
    let shown: Shown = {};
    const headers = (sha = crossTenant.candidateSha) => ({
      "x-drts-candidate-sha": sha,
    });
    const send = (method: string, url: string, action?: string) =>
      listener?.({
        url: () => url,
        method: () => method,
        headers: () => (action ? { "next-action": action } : {}),
      });
    const page = {
      on: (_: string, found: typeof listener) => void (listener = found),
      off: () => void (listener = undefined),
      waitForTimeout: async () => {},
      request: {
        get: async (url: string) => {
          const { pathname } = new URL(url);
          reads.push(pathname);
          const answer =
            pathname === "/api/auth/session"
              ? portal.session
              : pathname === "/control-plane-proxy/tenant/invoices"
                ? portal.list
                : portal.direct;
          return {
            status: () => answer.status ?? 200,
            headers: () => headers(answer.sha),
            json: async () => {
              if (answer.body === undefined) throw new Error("not JSON");
              return answer.body;
            },
          };
        },
      },
      goto: async (url: string) => {
        visited.push(url.replace(crossTenant.portalOrigin, ""));
        shown = portal.shows(new URL(url).searchParams.get("invoiceId"));
        send("GET", url);
        for (const { method, url: to, action } of shown.requests ?? [])
          send(method, to ?? url, action);
        return {
          status: () => shown.status ?? 200,
          headers: () => headers(shown.sha),
        };
      },
      content: async () =>
        shown.source ?? `${shown.text} ${shown.links?.join(" ")}`,
      getByText: (text: string) => ({
        count: async () => Number(shown.text?.includes(text) ?? false),
      }),
      locator: (selector: string) => ({
        innerText: async () => shown.text ?? "",
        getAttribute: async () =>
          shown.selected ? signedLink(shown.selected) : null,
        count: async () =>
          Number(selector.startsWith("dl") && !!shown.selected),
        evaluateAll: async () => shown.links ?? [],
      }),
    };
    const evidence = newCrossTenantEvidence({ ...ENV, GITHUB_RUN_ID: "42" });
    const failure = await runCrossTenantCheck(
      page as any,
      crossTenant,
      evidence,
    ).then(
      () => null,
      (error: Error) => error,
    );
    const call = (path: string) =>
      evidence.httpCalls.find((item) => item.path === path);
    return { evidence, failure, visited, reads, call };
  };

  it("passes for a tenant without invoices, whose page says so both times", async () => {
    for (const code of ["not_provisioned", "no_data"]) {
      const { evidence, failure, visited, reads, call } = await check({
        ...emptyPortal,
        shows: () => empty({ text: `Code: tenant_invoice_${code}` }),
      });
      expect(failure).toBeNull();
      expect(visited).toEqual(["/invoices", `/invoices?invoiceId=${FOREIGN}`]);
      expect(reads).toEqual([
        "/api/auth/session",
        "/control-plane-proxy/tenant/invoices",
        `/control-plane-proxy/tenant/invoices/${FOREIGN}`,
      ]);
      expect(evidence).toMatchObject({
        candidateSha: crossTenant.candidateSha,
        runId: "42",
        errors: [],
      });
      expect(call("cross_tenant_session")).toMatchObject({
        status: 200,
        served_sha: crossTenant.candidateSha,
        active: true,
        tenant_id: SECOND_TENANT_ID,
        roles: ["tenant_viewer"],
        billing_read: true,
      });
      expect(call("cross_tenant_invoice_list")).toMatchObject({
        status: 200,
        own_only: true,
        tenant_invoice_ids: [],
      });
      expect(call("wrong_tenant_portal")).toMatchObject({
        status: 404,
        error_code: "NOT_FOUND",
        ui_isolated: true,
        page_states: [`tenant_invoice_${code}`, `tenant_invoice_${code}`],
        selected_identity: null,
        forbidden_resource: FOREIGN,
        mutation_count: 0,
        download_ids: [],
        foreign_download_count: 0,
      });
      expect(JSON.stringify(evidence)).not.toContain("FAKE-");
    }
  });

  it("passes for a tenant with invoices of its own, and its mail readback", async () => {
    const { failure, visited, call } = await check(portalWithInvoices);
    expect(failure).toBeNull();
    expect(visited).toEqual([
      "/invoices?invoiceId=own-1",
      `/invoices?invoiceId=${FOREIGN}`,
    ]);
    expect(call("wrong_tenant_portal")).toMatchObject({
      page_states: ["invoice", "invoice"],
      selected_identity: "own-1",
      mutation_count: 0,
      tenant_invoice_ids: ["own-1", "own-2"],
      download_ids: ["own-1"],
      foreign_download_count: 0,
    });
  });

  it.each<[string, Partial<Portal>]>([
    ["no session", { session: { status: 401 } }],
    ["an ended session", { session: signedIn({}, false) }],
    ["the primary tenant's login", { session: signedIn({ tenantId: TENANT }) }],
    [
      "another role",
      { session: signedIn({ roles: ["tenant_viewer", "tenant_admin"] }) },
    ],
    ["no right to read invoices", { session: signedIn({ scopes: [] }) }],
    ["no identity", { session: answers({ active: true }) }],
    [
      "a session read from another version",
      { session: { ...signedIn(), sha: "b".repeat(40) } },
    ],
    [
      "a failed session read, whatever it says",
      { session: { ...signedIn(), status: 500 } },
    ],
    ["a refused list", { list: { status: 403 } }],
    [
      "a failed list, whatever it says",
      { list: { ...invoices(), status: 500 } },
    ],
    ["a list without items", { list: answers({}) }],
    [
      "a foreign invoice in the list",
      { list: answers({ items: [{ tenantId: TENANT, invoiceId: "x" }] }) },
    ],
    ["the invoice listed as its own", { list: invoices(FOREIGN) }],
    [
      "a listed invoice without a number",
      { list: answers({ items: [{ tenantId: SECOND_TENANT_ID }] }) },
    ],
    [
      "a list from another version",
      { list: { ...invoices(), sha: "b".repeat(40) } },
    ],
  ])("opens no page with %s", async (_, change) => {
    const { failure, visited, call } = await check({
      ...emptyPortal,
      ...change,
    });
    expect(failure).not.toBeNull();
    expect(visited).toEqual([]);
    expect(call("wrong_tenant_portal")).toBeUndefined();
  });

  /** Only the second page, where the foreign invoice was asked for. */
  const onAsking =
    (usual: () => Shown, change: Shown) => (asked: string | null) =>
      asked === FOREIGN ? { ...usual(), ...change } : usual();

  it.each<[string, Partial<Portal>, object?]>([
    [
      "the invoice is served",
      { direct: answers({ tenantId: TENANT, invoiceId: FOREIGN }) },
      { status: 200 },
    ],
    [
      "an answer only calls itself not found",
      { direct: { ...emptyPortal.direct, status: 200 } },
      { status: 200, error_code: "NOT_FOUND" },
    ],
    [
      "the invoice is refused in another way",
      { direct: { status: 403, body: { error: { code: "FORBIDDEN" } } } },
      { status: 403 },
    ],
    [
      "the console itself, not the API, answers 404",
      {
        direct: {
          status: 404,
          body: { error: "TENANT_CONSOLE_PROXY_PATH_NOT_ALLOWED" },
        },
      },
      { error_code: null },
    ],
    ["the 404 is no API answer", { direct: { status: 404 } }],
    [
      "another version answers the 404",
      { direct: { ...emptyPortal.direct, sha: "b".repeat(40) } },
    ],
    [
      "the page shows the invoice number",
      { shows: onAsking(empty, { text: `${NO_INVOICES} ${FOREIGN}` }) },
      { ui_isolated: false },
    ],
    [
      "the page links to it",
      { shows: onAsking(empty, { links: [`/invoices?invoiceId=${FOREIGN}`] }) },
      { ui_isolated: false },
    ],
    [
      "the page offers its download",
      { shows: onAsking(empty, { links: [signedLink(FOREIGN)] }) },
      { foreign_download_count: 1 },
    ],
    [
      "the page's source names it before anyone asked",
      { shows: () => empty({ source: `<i hidden>${FOREIGN}</i>` }) },
      { ui_isolated: false },
    ],
    [
      "the page loads a foreign download",
      {
        shows: onAsking(empty, {
          requests: [
            {
              method: "GET",
              url: `https://portal.drts-unit.com${signedLink(FOREIGN)}`,
            },
          ],
        }),
      },
      { foreign_download_count: 1 },
    ],
    [
      "the empty page writes on its first load",
      {
        shows: (asked) =>
          asked
            ? empty()
            : empty({ requests: [{ method: "POST", action: "any" }] }),
      },
      { mutation_count: 1 },
    ],
    [
      "the page sends when the invoice is asked for",
      {
        shows: onAsking(empty, {
          requests: [{ method: "PUT" }, { method: "POST" }],
        }),
      },
      { mutation_count: 2 },
    ],
  ])("fails when %s", async (_, change, recorded = {}) => {
    const { failure, call } = await check({ ...emptyPortal, ...change });
    expect(failure).not.toBeNull();
    // The evidence says what was seen, also when it was wrong.
    expect(call("wrong_tenant_portal")).toMatchObject(recorded);
  });

  it.each<[string, Shown]>([
    ["shows a load error instead", { text: "Invoices could not be loaded." }],
    [
      "only hides invoices behind a filter",
      { text: "Code: tenant_invoice_filtered_empty" },
    ],
    ["is the login page", { text: "Sign in" }],
    ["shows an invoice after all", empty({ selected: "own-1" })],
    ["belongs to another version", empty({ sha: "b".repeat(40) })],
    ["fails", empty({ status: 500 })],
  ])("does not take a page for an empty one when it %s", async (_, shown) => {
    for (const shows of [
      () => shown,
      onAsking(empty, { ...empty(), ...shown }),
    ]) {
      const { failure, call } = await check({ ...emptyPortal, shows });
      expect(failure).not.toBeNull();
      expect(call("wrong_tenant_portal")).toBeUndefined();
    }
  });

  it.each<[string, Shown]>([
    [
      "selects the foreign invoice",
      { selected: FOREIGN, links: [signedLink(FOREIGN)] },
    ],
    ["selects an invoice it never listed", { selected: "own-9" }],
    [
      "sends something other than its readback",
      { requests: [{ method: "POST", action: "send-mail" }] },
    ],
  ])("fails for a tenant with invoices when the page %s", async (_, change) => {
    const { failure } = await check({
      ...portalWithInvoices,
      shows: onAsking(withOwn, change),
    });
    expect(failure).not.toBeNull();
  });

  it("opens the plain page unless an invoice is asked for", async () => {
    const goto = vi.fn<(url: string) => Promise<unknown>>(async () => ({
      status: () => 200,
      headers: () => ({ "x-drts-candidate-sha": crossTenant.candidateSha }),
    }));
    const page = {
      goto,
      locator: () => ({
        innerText: async () => NO_INVOICES,
        count: async () => 0,
        evaluateAll: async () => ["/bookings"],
      }),
    };
    expect(await openEmptyInvoicesPage(page as any, crossTenant)).toEqual({
      state: "tenant_invoice_not_provisioned",
      selectedInvoiceId: null,
      hrefs: ["/bookings"],
    });
    expect(goto.mock.calls[0]![0]).toBe(
      "https://portal.drts-unit.com/invoices",
    );
  });
});

describe("download proof", () => {
  const validManifestHash =
    "3c87d37f1dbea6909f917ce437c390fb8e655a774387d9e69301c0b2283d5b63"; // echo -n '%PDF-test' | sha256sum
  const validQuery = `?signed_at=2026-10-07T19:00:00.000Z&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=${validManifestHash}&sig=valid&sig_v=1`;
  const createMockResponse = (overrides: any = {}) => {
    const { headers: headersOverride, ...otherOverrides } = overrides;
    return {
      headers: () => ({
        "content-type": "application/pdf",
        "x-drts-candidate-sha": "a".repeat(40),
        ...headersOverride,
      }),
      body: async () => Buffer.from("%PDF-test"),
      url: () =>
        "http://portal.invalid/downloads/tenant-invoice/inv1" + validQuery,
      status: () => 200,
      ...otherOverrides,
    };
  };

  it("passes for valid download", async () => {
    const res = createMockResponse();
    const proof = await evaluateDownloadResponse(
      res,
      "a".repeat(40),
      validManifestHash,
      "inv1",
      "tenant1",
    );
    expect(proof.matched).toBe(true);
    expect(proof.manifestHash).toBe(validManifestHash);
  });

  it("throws on wrong candidate SHA", async () => {
    const res = createMockResponse({
      headers: {
        "content-type": "application/pdf",
        "x-drts-candidate-sha": "wrong",
      },
    });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Candidate SHA mismatch");
  });

  it("throws on wrong MIME type", async () => {
    const res = createMockResponse({
      headers: {
        "content-type": "text/plain",
        "x-drts-candidate-sha": "a".repeat(40),
      },
    });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Invalid mime");
  });

  it("throws on invalid PDF magic bytes", async () => {
    const res = createMockResponse({ body: async () => Buffer.from("NOTPDF") });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Invalid PDF magic");
  });

  it("throws on hash mismatch", async () => {
    const res = createMockResponse();
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        "wronghash",
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Hash mismatch");
  });

  it("throws on contradictory hash claim", async () => {
    const res = createMockResponse({
      url: () =>
        `http://portal.invalid/downloads/tenant-invoice/inv1?signed_at=2026-10-07T19:00:00.000Z&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=wrong&sig=valid&sig_v=1`,
    });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Contradictory manifest hash in download link");
  });

  it("throws on duplicate claims", async () => {
    const res = createMockResponse({
      url: () =>
        `http://portal.invalid/downloads/tenant-invoice/inv1?signed_at=2026-10-07T19:00:00.000Z&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=${validManifestHash}&manifest_hash=wrong&sig=valid&sig_v=1`,
    });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Duplicate signed claims");
  });

  it("throws on invalid timestamp format", async () => {
    const res = createMockResponse({
      url: () =>
        `http://portal.invalid/downloads/tenant-invoice/inv1?signed_at=invalid&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=${validManifestHash}&sig=valid&sig_v=1`,
    });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Invalid signed_at");
  });

  it.each([
    ["sig=valid", "sig=", "Missing signed claims in download link: sig"],
    ["&key_id=3", "", "Missing signed claims in download link: key_id"],
    ["sig=valid", "sig=%20", "Invalid sig"],
    ["key_id=3", "key_id=%20", "Invalid key_id"],
    ["19:00:00.000Z", "19:00:00Z", "Invalid signed_at"],
    ["19:15:00.000Z", "19:15:00Z", "Invalid expires_at"],
    ["2026-10-07T19:15:00.000Z", "later", "Invalid expires_at"],
  ])("throws when %s is replaced by '%s'", async (from, to, message) => {
    const url = `http://portal.invalid/downloads/tenant-invoice/inv1${validQuery.replace(from, to)}`;
    await expect(
      evaluateDownloadResponse(
        createMockResponse({ url: () => url }),
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow(message);
  });

  it("throws on invalid sig_v format", async () => {
    const res = createMockResponse({
      url: () =>
        `http://portal.invalid/downloads/tenant-invoice/inv1?signed_at=2026-10-07T19:00:00.000Z&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=${validManifestHash}&sig=valid&sig_v=1a`,
    });
    await expect(
      evaluateDownloadResponse(
        res,
        "a".repeat(40),
        validManifestHash,
        "inv1",
        "tenant1",
      ),
    ).rejects.toThrow("Invalid sig_v");
  });

  it("discards unknown query keys and emits explicit allowlist", async () => {
    const res = createMockResponse({
      url: () =>
        `http://portal.invalid/downloads/tenant-invoice/inv1?signed_at=2026-10-07T19:00:00.000Z&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=${validManifestHash}&sig=valid&sig_v=1&token=SYNTHETIC_TOKEN_SENTINEL`,
    });
    const proof = await evaluateDownloadResponse(
      res,
      "a".repeat(40),
      validManifestHash,
      "inv1",
      "tenant1",
    );
    expect(proof.query).toBe(
      `?manifest_hash=${validManifestHash}&signed_at=2026-10-07T19%3A00%3A00.000Z&expires_at=2026-10-07T19%3A15%3A00.000Z&key_id=3&sig_v=1&sig=REDACTED`,
    );
    expect(proof.query).not.toContain("SYNTHETIC_TOKEN_SENTINEL");
  });
});

describe("observing the browser's own download", () => {
  const validManifestHash =
    "3c87d37f1dbea6909f917ce437c390fb8e655a774387d9e69301c0b2283d5b63";
  const query = `?signed_at=2026-10-07T19:00:00.000Z&expires_at=2026-10-07T19:15:00.000Z&key_id=3&manifest_hash=${validManifestHash}&sig=valid&sig_v=1`;
  const link = "/downloads/tenant-invoice/inv1" + query;
  const folder = mkdtempSync(join(tmpdir(), "invoice-download-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  /** Click delivers `events` in order to whoever was waiting before it. */
  const observe = (
    events: { url: string; mime?: string; saved?: string }[],
  ) => {
    type Waiter = {
      predicate: (event: any) => boolean;
      done: (event: any) => void;
    };
    const waiting: Record<string, Waiter[]> = { response: [], download: [] };
    const waitForEvent = (name: string, options: any) =>
      new Promise((done, failed) => {
        waiting[name]!.push({ predicate: options.predicate, done });
        expect(options.timeout).toBeGreaterThan(0);
        setTimeout(() => failed(new Error(`Timeout: ${name}`)), 100);
      });
    const emit = (name: string, event: object) => {
      for (const { predicate, done } of waiting[name]!)
        if (predicate(event)) done(event);
    };
    const locator = {
      page: () => ({ waitForEvent }),
      click: async () => {
        for (const { url, mime = "application/pdf", saved } of events) {
          emit("response", {
            url: () => url,
            status: () => 200,
            headers: () => ({
              "content-type": mime,
              "x-drts-candidate-sha": "a".repeat(40),
            }),
            // What headless Chromium answers for a saved PDF.
            body: async () => {
              throw new Error("No resource with given identifier found");
            },
          });
          if (saved === undefined) continue;
          const path = join(folder, "saved.pdf");
          writeFileSync(path, saved);
          emit("download", { url: () => url, path: async () => path });
        }
      },
    };
    return observeAndEvaluateDownload(
      { waitForEvent },
      locator,
      link,
      "http://portal.invalid",
      "a".repeat(40),
      validManifestHash,
      "inv1",
      "tenant1",
    );
  };
  const valid = { url: "http://portal.invalid" + link, saved: "%PDF-test" };

  it("checks the file the browser saved and redacts the signature", async () => {
    const proof = await observe([valid]);
    expect(proof).toMatchObject({
      matched: true,
      downloadedHash: validManifestHash,
      downloadedBytes: 9,
      status: 200,
    });
    expect(proof.query).toContain("sig=REDACTED");
  });

  it.each([
    ["another origin", "http://wrong.invalid" + link],
    [
      "another invoice",
      "http://portal.invalid/downloads/tenant-invoice/wrong" + query,
    ],
    [
      "another query",
      "http://portal.invalid/downloads/tenant-invoice/inv1?wrong=1",
    ],
    ["a page prefetch", `http://portal.invalid${link}&_rsc=abc`],
    ["an unreadable URL", "about blank"],
  ])("ignores %s and accepts the clicked link after it", async (_, url) => {
    await expect(observe([{ ...valid, url }])).rejects.toThrow(
      "Timeout: response",
    );
    await expect(
      observe([{ ...valid, url, saved: "%PDF-other" }, valid]),
    ).resolves.toMatchObject({
      matched: true,
    });
  });

  it("fails when nothing, another file or no PDF was saved", async () => {
    await expect(observe([{ url: valid.url }])).rejects.toThrow(
      "Timeout: download",
    );
    await expect(
      observe([{ ...valid, saved: "%PDF-altered" }]),
    ).rejects.toThrow("Hash mismatch");
    await expect(observe([{ ...valid, saved: "" }])).rejects.toThrow(
      "Zero bytes",
    );
    await expect(
      observe([{ url: valid.url, mime: "application/json" }]),
    ).rejects.toThrow("Invalid mime");
  });
});

describe("mailbox observation", () => {
  const folder = mkdtempSync(join(tmpdir(), "invoice-observer-"));
  const path = process.env.PATH;
  afterEach(() => void (process.env.PATH = path));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const config = {
    candidateSha: "a".repeat(40),
    apiOrigin: "https://api.drts-unit.com",
  };
  /** Runs the adapter against a stand-in for `python3 mailbox_observer.py`. */
  const observe = (script: string) => {
    writeFileSync(join(folder, "python3"), `#!${process.execPath}\n${script}`);
    chmodSync(join(folder, "python3"), 0o755);
    process.env.PATH = folder;
    return observeInvoiceMailbox(config, "delivery-1");
  };
  const found = {
    candidate_sha: config.candidateSha,
    delivery_id: "delivery-1",
    matched_content: true,
    uid: "7",
    body_sha256: "c".repeat(64),
    invoice_link: "https://portal.drts-unit.com/invoices?invoiceId=invoice",
  };

  it("passes the request on standard input and returns what was found", async () => {
    const result = await observe(
      `let text = "";
process.stdin.on("data", (chunk) => (text += chunk)).on("end", () =>
  console.log(JSON.stringify({ ...${JSON.stringify(found)}, asked: JSON.parse(text), script: process.argv[2] })));`,
    );
    expect(result).toMatchObject({
      ...found,
      asked: {
        candidate_sha: config.candidateSha,
        api_origin: config.apiOrigin,
        delivery_id: "delivery-1",
        subject: "DRTS monthly invoice",
      },
    });
    expect(result.script).toMatch(
      /sr-live-invoice-mail-20261007\/mailbox_observer\.py$/,
    );
  });

  it.each([
    ["another version", { candidate_sha: "b".repeat(40) }],
    ["another delivery", { delivery_id: "delivery-2" }],
    ["other content", { matched_content: false }],
    ["no message", { uid: null }],
    ["no body hash", { body_sha256: null }],
    ["no link", { invoice_link: null }],
  ])("refuses evidence of %s", async (_, change) => {
    await expect(
      observe(
        `console.log(${JSON.stringify(JSON.stringify({ ...found, ...change }))})`,
      ),
    ).rejects.toThrow("Invalid mailbox evidence");
  });

  it.each([
    [
      "a failure exit",
      `console.log(${JSON.stringify(JSON.stringify(found))}); process.exitCode = 1;`,
      "Mailbox observation failed",
    ],
    ["text", `console.log("FAKE-MAIL-BODY")`, "Invalid mailbox evidence"],
    ["nothing", `console.log("null")`, "Invalid mailbox evidence"],
    [
      "more than an answer can be",
      `console.log(${JSON.stringify(JSON.stringify(found))} + " ".repeat(20_000)); setInterval(() => {}, 1_000);`,
      "Mailbox observation failed",
    ],
  ])("does not quote or accept %s", async (_, script, message) => {
    await expect(observe(script)).rejects.toThrow(
      expect.objectContaining({ message }),
    );
  });

  it("fails when the subprocess cannot start", async () => {
    process.env.PATH = join(folder, "missing");
    await expect(observeInvoiceMailbox(config, "delivery-1")).rejects.toThrow(
      /^Mailbox subprocess (unavailable|input failed)$/,
    );
  });
});
