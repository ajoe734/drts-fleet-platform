import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bankApiGet, bankApiGetList } from "../../lib/server-bank-api";
import { getBankConsoleApiScopes } from "../../lib/session";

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
  // sent, apps/api/src/common/auth/auth.extractor.ts:142-148) would grant a
  // read-only bank_ops_viewer session the full tenant_admin write preset
  // ("tenant:write", "tenant:billing:write", ...). That's the gap under
  // test: a read-only role's call to the real production entrypoint must
  // not carry any write scope.
  it("bank_program_admin receives full tenant write scopes", async () => {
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
    expect(capturedHeaders?.["x-roles"]).toBe("bank_program_admin");
  });

  it("bank_finance receives billing write but not tenant write", async () => {
    await bankApiGet(
      "api/tenant/service-programs",
      "tenant_acme",
      "actor-2",
      "bank_finance",
    );
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes).toContain("tenant:billing:write");
    expect(scopes).not.toContain("tenant:write");
  });

  it("bank_ops_viewer receives no write scope at all", async () => {
    await bankApiGetList(
      "api/tenant/service-programs",
      "tenant_acme",
      "actor-3",
      "bank_ops_viewer",
    );
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.some((scope) => scope.endsWith(":write"))).toBe(false);
  });

  it("omitting the role (unmigrated call site) defaults to the least-privileged scope set, not tenant_admin's full preset", async () => {
    await bankApiGet("api/tenant/service-programs", "tenant_acme", "actor-4");
    const scopes = capturedHeaders?.["x-scopes"]?.split(",") ?? [];
    expect(scopes.some((scope) => scope.endsWith(":write"))).toBe(false);
    expect(capturedHeaders?.["x-roles"]).toBe("bank_ops_viewer");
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
});
