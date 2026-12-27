import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../apps/api/src/common/api-envelope";
import { JwtAuthService } from "../../apps/api/src/common/auth/jwt-auth.service";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import { AuthController } from "../../apps/api/src/modules/auth/auth.controller";
import { OidcPkceService } from "../../apps/api/src/modules/auth/oidc-pkce.service";
import { TenantPartnerService } from "../../apps/api/src/modules/tenant-partner/tenant-partner.service";

describe("Fleet invitation retry after a rejected Google callback", () => {
  const callback = "https://fleet.example.test/api/auth/callback";
  const entry = "fleet-demo-001";
  const token = "synthetic-invitation";
  const options = { redirectUri: callback, partnerId: entry };
  const tenant = new TenantPartnerService(new AuditNotificationService());
  const jwt = new JwtAuthService();
  const oidc = new OidcPkceService(jwt, tenant);
  const controller = new AuthController(
    jwt,
    tenant,
    undefined as never,
    undefined,
    undefined,
    undefined,
    undefined,
    oidc,
  );

  beforeEach(() => {
    vi.stubEnv("AUTH_ALLOWED_ORIGINS", new URL(callback).origin);
    vi.stubEnv("OIDC_ISSUER", "https://accounts.google.com");
    vi.stubEnv("OIDC_ENABLED", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("asks Google to let a Fleet user choose their account without changing other portals", () => {
    for (const realm of ["partner", "tenant", "agency"] as const) {
      const url = new URL(
        oidc.generateLoginParameters(realm, options).authorizationUrl,
      );
      expect(url.searchParams.get("prompt")).toBe(
        realm === "partner" ? "select_account" : null,
      );
    }
  });

  it("retains only the invitation binding and its deadline while rotating state, nonce and PKCE", () => {
    vi.useFakeTimers();
    const first = controller.getPartnerInvitationLoginUrl({
      ...options,
      invitationToken: token,
    }).data;
    const original = oidc.verifyStateToken(first.stateToken)!;
    vi.advanceTimersByTime(60_000);
    const retry = controller.getPartnerInvitationLoginUrl(
      options,
      undefined,
      first.stateToken,
    ).data;
    const fresh = oidc.verifyStateToken(retry.stateToken)!;
    expect(fresh).toMatchObject({
      realm: "partner",
      partnerId: entry,
      redirectUri: callback,
      invitationTokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: original.expiresAt,
    });
    expect(retry.expiresInSeconds).toBe(first.expiresInSeconds - 60);
    expect(fresh.state).not.toBe(original.state);
    expect(fresh.nonce).not.toBe(original.nonce);
    expect(fresh.codeVerifier).not.toBe(original.codeVerifier);
    expect(fresh.codeChallenge).not.toBe(original.codeChallenge);
    expect(retry.authorizationUrl).not.toContain(token);
    expect(retry.authorizationUrl).not.toContain(first.stateToken);
    expect(retry.authorizationUrl).not.toContain(original.invitationTokenHash);
    vi.advanceTimersByTime(retry.expiresInSeconds * 1000 + 1);
    expect(() =>
      controller.getPartnerInvitationLoginUrl(
        options,
        undefined,
        retry.stateToken,
      ),
    ).toThrow(ApiRequestError);
  });

  it("never converts another login into an invitation or changes its fleet or callback", () => {
    const first = oidc.generateLoginParameters("partner", {
      ...options,
      invitationToken: token,
    });
    const retry = (
      state: string,
      changes: Partial<typeof options & { invitationToken: string }> = {},
    ) =>
      controller.getPartnerInvitationLoginUrl(
        { ...options, ...changes },
        undefined,
        state,
      );
    expect(() => retry("invalid")).toThrow(ApiRequestError);
    expect(() =>
      retry(oidc.generateLoginParameters("partner", options).stateToken),
    ).toThrow(ApiRequestError);
    expect(() =>
      retry(
        oidc.generateLoginParameters("tenant", {
          ...options,
          invitationToken: token,
        }).stateToken,
      ),
    ).toThrow(ApiRequestError);
    expect(() => retry(first.stateToken, { partnerId: "another" })).toThrow(
      ApiRequestError,
    );
    expect(() =>
      retry(first.stateToken, { redirectUri: callback + "/elsewhere" }),
    ).toThrow(ApiRequestError);
    expect(() =>
      retry(first.stateToken, { invitationToken: "different" }),
    ).toThrow(ApiRequestError);
    expect(() => controller.getPartnerInvitationLoginUrl(options)).toThrow(
      ApiRequestError,
    );
  });
});
