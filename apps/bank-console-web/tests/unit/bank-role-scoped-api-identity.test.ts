import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bankApiGet, bankApiGetList } from "../../lib/server-bank-api";
import {
  loadBankAuditData,
  loadBankProgramsData,
  loadBankStatementsData,
} from "../../lib/bank-dev-read-models";
import {
  getBankConsoleApiRoleCode,
  getBankConsoleApiScopes,
  type BankConsoleRole,
} from "../../lib/session";

vi.mock("server-only", () => ({}));

function envelope<T>(data: T) {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("bank console API identity is scoped to the signed-in bank role", () => {
  let capturedHeaders: Record<string, string> | null = null;

  beforeEach(() => {
    capturedHeaders = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        if (url.hostname === "metadata.google.internal") {
          return new Response("metadata unavailable", { status: 404 });
        }
        capturedHeaders = Object.fromEntries(new Headers(init?.headers));
        return envelope({ items: [] });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Prior behaviour: buildDefaultHeaders hard-coded x-actor-type:
  // tenant_admin for every bank console role, so the API (which derives
  // scopes from AUTH_SCOPE_PRESETS[actorType] when no x-scopes header is
  // sent, apps/api/src/common/auth/auth.extractor.ts:136-145) would grant a
  // read-only bank_ops_viewer session the full tenant_admin write preset
  // ("tenant:write", "tenant:billing:write", ...). That's the gap under
  // test: a read-only role's call to the real production entrypoint must
  // not carry any write scope.
  it("bank_program_admin receives full tenant write scopes and the canonical tenant_admin role code", async () => {
    await bankApiGet(
      "api/tenant/service-programs",
      "tenant_acme",
      "actor-1",
      "bank_program_admin",
    );
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes).toContain("tenant:write");
    expect(scopes).toContain("tenant:billing:write");
    expect(capturedHeaders?.["x-actor-type"]).toBe("tenant_admin");
    // x-roles must carry the canonical IAM tenant role code the API/audit
    // trail understands (bank-user-identity.ts's BANK_CANONICAL_TENANT_ROLES),
    // not the BFF-internal role name.
    expect(capturedHeaders?.["x-roles"]).toBe("tenant_admin");
  });

  it("bank_finance receives billing write but not tenant write, under the canonical tenant_finance_admin role code", async () => {
    await bankApiGet(
      "api/tenant/service-programs",
      "tenant_acme",
      "actor-2",
      "bank_finance",
    );
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes).toContain("tenant:billing:write");
    expect(scopes).not.toContain("tenant:write");
    expect(capturedHeaders?.["x-roles"]).toBe("tenant_finance_admin");
  });

  it("bank_ops_viewer receives no write scope at all, under the canonical tenant_viewer role code", async () => {
    await bankApiGetList(
      "api/tenant/service-programs",
      "tenant_acme",
      "actor-3",
      "bank_ops_viewer",
    );
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.some((scope) => scope.endsWith(":write"))).toBe(false);
    expect(capturedHeaders?.["x-roles"]).toBe("tenant_viewer");
  });

  it("omitting the role (unmigrated call site) defaults to the least-privileged scope set, not tenant_admin's full preset", async () => {
    await bankApiGet("api/tenant/service-programs", "tenant_acme", "actor-4");
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes.some((scope) => scope.endsWith(":write"))).toBe(false);
    expect(capturedHeaders?.["x-roles"]).toBe("tenant_viewer");
  });
});

describe("getBankConsoleApiRoleCode", () => {
  it("maps every known bank console role to its canonical IAM tenant role code", () => {
    expect(getBankConsoleApiRoleCode("bank_program_admin")).toBe(
      "tenant_admin",
    );
    expect(getBankConsoleApiRoleCode("bank_finance")).toBe(
      "tenant_finance_admin",
    );
    expect(getBankConsoleApiRoleCode("bank_ops_viewer")).toBe(
      "tenant_viewer",
    );
  });

  it("fails closed to tenant_viewer for an unrecognized role value", () => {
    const unknownRole = "bank_unknown_future_role" as BankConsoleRole;
    expect(getBankConsoleApiRoleCode(unknownRole)).toBe("tenant_viewer");
  });
});

describe("getBankConsoleApiScopes", () => {
  it("grants bank_program_admin every tenant write scope", () => {
    const scopes = getBankConsoleApiScopes("bank_program_admin");
    expect(scopes).toContain("tenant:write");
    expect(scopes).toContain("tenant:billing:write");
  });

  it("grants bank_finance billing writes but withholds tenant writes", () => {
    const scopes = getBankConsoleApiScopes("bank_finance");
    expect(scopes).toContain("tenant:billing:write");
    expect(scopes).not.toContain("tenant:write");
  });

  it("withholds every write scope from bank_ops_viewer", () => {
    const scopes = getBankConsoleApiScopes("bank_ops_viewer");
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.some((scope) => scope.endsWith(":write"))).toBe(false);
  });

  it("fails closed to the read-only tenant_viewer scope set for an unrecognized role value, instead of sending an empty x-scopes", () => {
    const unknownRole = "bank_unknown_future_role" as BankConsoleRole;
    const scopes = getBankConsoleApiScopes(unknownRole);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.some((scope) => scope.endsWith(":write"))).toBe(false);
    expect(scopes).toEqual(getBankConsoleApiScopes("bank_ops_viewer"));
  });
});

describe("getBankConsoleApiScopes fail-closed on a missing IAM catalog entry", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("@drts/contracts");
    vi.resetModules();
  });

  it("throws rather than sending an empty x-scopes header when the IAM catalog has no scopes for the resolved tenant role code", async () => {
    vi.doMock("@drts/contracts", async () => {
      const actual =
        await vi.importActual<typeof import("@drts/contracts")>(
          "@drts/contracts",
        );
      return { ...actual, getIamTenantRoleScopes: () => null };
    });
    const { getBankConsoleApiScopes: getScopesWithDriftedCatalog } =
      await import("../../lib/session");
    expect(() => getScopesWithDriftedCatalog("bank_ops_viewer")).toThrow(
      /no registered IAM scopes/,
    );
  });
});

// All write scopes that any bank console role can carry at all
// (tenant_admin's full preset, per IAM_TENANT_ROLE_POLICY_DEFINITIONS). Used
// below to assert that a role's call sites never leak a write scope the
// role's canonical tenant role code does not actually hold.
const ALL_TENANT_WRITE_SCOPES = [
  "identity:sessions:write",
  "tenant:write",
  "tenant:webhooks:write",
  "tenant:sla:write",
  "tenant:billing:write",
  "reports:write",
];

const EXPECTED_WRITE_SCOPES_BY_ROLE: Record<BankConsoleRole, string[]> = {
  bank_program_admin: [
    "identity:sessions:write",
    "tenant:write",
    "tenant:webhooks:write",
    "tenant:sla:write",
    "tenant:billing:write",
    "reports:write",
  ],
  bank_finance: ["tenant:billing:write", "reports:write"],
  bank_ops_viewer: [],
};

const EXPECTED_ROLE_CODE_BY_ROLE: Record<BankConsoleRole, string> = {
  bank_program_admin: "tenant_admin",
  bank_finance: "tenant_finance_admin",
  bank_ops_viewer: "tenant_viewer",
};

// Regression coverage for the gap the first review round found: every
// production call site of bankApiGetList lives inside bank-dev-read-models.ts
// loaders (loadCoreBankData, loadBankStatementsData, loadBankProgramsData),
// which all receive the signed-in BankConsoleRole as an argument but, before
// this fix, never forwarded it to bankApiGetList -- so every real page load
// sent the DEFAULT_BANK_API_ROLE (bank_ops_viewer) fallback regardless of who
// was actually signed in. These tests call the real, exported loader
// functions (not bankApiGetList directly) so a regression that re-drops the
// role argument inside bank-dev-read-models.ts is caught even if
// server-bank-api.ts itself is untouched.
describe("bank console read-model loaders forward the signed-in role to every underlying API call", () => {
  let capturedHeadersByPath: Map<string, Record<string, string>>;

  beforeEach(() => {
    capturedHeadersByPath = new Map();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        if (url.hostname === "metadata.google.internal") {
          return new Response("metadata unavailable", { status: 404 });
        }
        capturedHeadersByPath.set(
          url.pathname,
          Object.fromEntries(new Headers(init?.headers)),
        );
        return envelope({ items: [] });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function assertEveryCallCarriesRole(role: BankConsoleRole) {
    const expectedWriteScopes = EXPECTED_WRITE_SCOPES_BY_ROLE[role];
    const expectedRoleCode = EXPECTED_ROLE_CODE_BY_ROLE[role];
    expect(capturedHeadersByPath.size).toBeGreaterThan(0);
    for (const [path, headers] of capturedHeadersByPath) {
      expect(headers["x-roles"], `x-roles for ${path}`).toBe(expectedRoleCode);
      const scopes = headers["x-scopes"]?.split(",") ?? [];
      for (const writeScope of ALL_TENANT_WRITE_SCOPES) {
        const shouldHaveScope = expectedWriteScopes.includes(writeScope);
        expect(
          scopes.includes(writeScope),
          `${path} x-scopes should ${shouldHaveScope ? "" : "not "}contain ${writeScope}`,
        ).toBe(shouldHaveScope);
      }
    }
  }

  const roles: BankConsoleRole[] = [
    "bank_program_admin",
    "bank_finance",
    "bank_ops_viewer",
  ];

  for (const role of roles) {
    it(`loadBankStatementsData sends every underlying call as ${role}`, async () => {
      await loadBankStatementsData("tenant_acme", role);
      assertEveryCallCarriesRole(role);
    });

    it(`loadBankProgramsData sends every underlying call as ${role}`, async () => {
      await loadBankProgramsData("tenant_acme", role);
      assertEveryCallCarriesRole(role);
    });

    it(`loadBankAuditData sends every underlying call as ${role}`, async () => {
      await loadBankAuditData("tenant_acme", role);
      assertEveryCallCarriesRole(role);
    });
  }
});
