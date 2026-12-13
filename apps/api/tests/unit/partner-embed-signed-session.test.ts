import { randomUUID } from "node:crypto";

import * as jwt from "jsonwebtoken";
import { afterEach, describe, expect, it } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

const ENTRY_SLUG = "acme";
const INGRESS_KEY_ENV = "PARTNER_INGRESS_KEY_ACME";
const ISSUER_KEY_ENV = "PARTNER_ISSUER_SESSION_KEY_ACME";
const ISSUER_SECRET = "bank-issuer-shared-secret-test-only";

function buildService(): TenantPartnerService {
  process.env[INGRESS_KEY_ENV] = "pk_test_acme_ingress_secret";
  return new TenantPartnerService(new AuditNotificationService());
}

function signIssuerSession(
  secret: string,
  overrides: {
    entrySlug?: string;
    partnerUserRef?: string;
    jti?: string;
    exp?: number;
  } = {},
): string {
  const payload = {
    entrySlug: overrides.entrySlug ?? ENTRY_SLUG,
    partnerUserRef: overrides.partnerUserRef ?? "cardholder-legit-001",
    jti: overrides.jti ?? randomUUID(),
    ...(overrides.exp !== undefined ? { exp: overrides.exp } : {}),
  };
  const options: jwt.SignOptions =
    overrides.exp === undefined ? { expiresIn: "5m" } : {};
  return jwt.sign(payload, secret, { algorithm: "HS256", ...options });
}

/**
 * Baseline reproduction: on origin/dev, `issuePartnerIngressHandoff` with
 * `allowInternalBootstrap: true` minted a live referral_passenger session for
 * *any* query-string `partnerUserRef` with no bank-signed proof at all. This
 * suite proves that gap is closed: strict (production/staging) environments
 * now require a verified, entry-bound, single-use, bank-issuer-signed embed
 * session, while the dev/demo bootstrap path remains available and
 * identifiable outside strict environments.
 */
describe("partner embed signed-session enforcement (PARTNER-EMBED-SIGNED-SESSION-REQUIRED-20261209)", () => {
  const originalDrtsEnv = process.env.DRTS_ENV;

  afterEach(() => {
    delete process.env[INGRESS_KEY_ENV];
    delete process.env[ISSUER_KEY_ENV];
    if (originalDrtsEnv === undefined) {
      delete process.env.DRTS_ENV;
    } else {
      process.env.DRTS_ENV = originalDrtsEnv;
    }
  });

  it("reproduces the gap: bare partnerUserRef alone still bootstraps a session outside strict environments (demo path)", async () => {
    const service = buildService();

    const resolution = await service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "demo-cardholder-001" },
      "req-demo-001",
      { allowInternalBootstrap: true },
    );

    expect(resolution).toMatchObject({
      partnerEntry: { entrySlug: ENTRY_SLUG },
      identity: { actorType: "referral_passenger", partnerEntrySlug: ENTRY_SLUG },
    });
  });

  it("fails closed in strict (production) mode when only a bare partnerUserRef is supplied -- no issuer session at all", async () => {
    const service = buildService();
    process.env.DRTS_ENV = "production";

    const attempt = service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "victim-user-ref" },
      "req-strict-001",
      { allowInternalBootstrap: true },
    );

    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError);
    await attempt.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_SESSION_REQUIRED" },
      });
    });
  });

  it("fails closed in strict mode when an issuer session is presented but no verification key is configured for the entry", async () => {
    const service = buildService();
    process.env.DRTS_ENV = "production";
    // Deliberately leave ISSUER_KEY_ENV unset.
    const issuerSession = signIssuerSession(ISSUER_SECRET);

    const attempt = service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "ignored", issuerSession },
      "req-strict-002",
      { allowInternalBootstrap: true },
    );

    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError);
    await attempt.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(503);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_KEY_NOT_CONFIGURED" },
      });
    });
  });

  it("accepts a valid bank-issuer-signed embed session and binds identity to its verified claims, not the raw query partnerUserRef", async () => {
    const service = buildService();
    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";

    const issuerSession = signIssuerSession(ISSUER_SECRET, {
      partnerUserRef: "cardholder-legit-001",
    });

    const resolution = await service.issuePartnerIngressHandoff(
      {
        entrySlug: ENTRY_SLUG,
        // An attacker-controlled query string value that must be ignored in
        // favor of the verified signed claim.
        partnerUserRef: "attacker-supplied-ref",
        issuerSession,
      },
      "req-strict-valid-001",
      { allowInternalBootstrap: true },
    );

    expect(resolution.partnerEntry.entrySlug).toBe(ENTRY_SLUG);
    expect(resolution.identity.actorType).toBe("referral_passenger");

    // The resolved drtsPassengerId must match the *verified* partnerUserRef's
    // identity link, not the spoofed one from the raw query string.
    const legitDirect = await service.issuePartnerIngressHandoff(
      {
        entrySlug: ENTRY_SLUG,
        apiKey: "pk_test_acme_ingress_secret",
        partnerUserRef: "cardholder-legit-001",
      },
      "req-legit-lookup-001",
    );
    expect(resolution.drtsPassengerId).toBe(legitDirect.drtsPassengerId);

    const spoofedDirect = await service.issuePartnerIngressHandoff(
      {
        entrySlug: ENTRY_SLUG,
        apiKey: "pk_test_acme_ingress_secret",
        partnerUserRef: "attacker-supplied-ref",
      },
      "req-spoofed-lookup-001",
    );
    expect(resolution.drtsPassengerId).not.toBe(spoofedDirect.drtsPassengerId);
  });

  it("rejects an expired issuer session in strict mode", async () => {
    const service = buildService();
    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";

    const expiredSession = signIssuerSession(ISSUER_SECRET, {
      exp: Math.floor(Date.now() / 1000) - 60,
    });

    const attempt = service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "ignored", issuerSession: expiredSession },
      "req-expired-001",
      { allowInternalBootstrap: true },
    );

    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError);
    await attempt.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_SESSION_EXPIRED" },
      });
    });
  });

  it("rejects an issuer session signed with the wrong secret (forged signature)", async () => {
    const service = buildService();
    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";

    const forgedSession = signIssuerSession("not-the-configured-secret");

    const attempt = service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "ignored", issuerSession: forgedSession },
      "req-forged-001",
      { allowInternalBootstrap: true },
    );

    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError);
    await attempt.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_SESSION_INVALID" },
      });
    });
  });

  it("rejects an issuer session signed for a different partner entry (cross-entry replay)", async () => {
    const service = buildService();
    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";

    const wrongEntrySession = signIssuerSession(ISSUER_SECRET, {
      entrySlug: "contoso",
    });

    const attempt = service.issuePartnerIngressHandoff(
      {
        entrySlug: ENTRY_SLUG,
        partnerUserRef: "ignored",
        issuerSession: wrongEntrySession,
      },
      "req-cross-entry-001",
      { allowInternalBootstrap: true },
    );

    await expect(attempt).rejects.toBeInstanceOf(ApiRequestError);
    await attempt.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_SESSION_INVALID" },
      });
    });
  });

  it("enforces single-use: replaying the same valid issuer session a second time is rejected", async () => {
    const service = buildService();
    process.env[ISSUER_KEY_ENV] = ISSUER_SECRET;
    process.env.DRTS_ENV = "production";

    const issuerSession = signIssuerSession(ISSUER_SECRET, {
      jti: "jti-single-use-001",
    });

    const first = await service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "ignored", issuerSession },
      "req-replay-first",
      { allowInternalBootstrap: true },
    );
    expect(first.partnerEntry.entrySlug).toBe(ENTRY_SLUG);

    const replay = service.issuePartnerIngressHandoff(
      { entrySlug: ENTRY_SLUG, partnerUserRef: "ignored", issuerSession },
      "req-replay-second",
      { allowInternalBootstrap: true },
    );

    await expect(replay).rejects.toBeInstanceOf(ApiRequestError);
    await replay.catch((error: ApiRequestError) => {
      expect(error.getStatus()).toBe(401);
      expect(error.getResponse()).toMatchObject({
        error: { code: "PARTNER_ISSUER_SESSION_REPLAYED" },
      });
    });
  });
});
