import { describe, expect, it } from "vitest";

import { signTestIapJwtAssertion } from "@drts/control-plane-auth";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import {
  isAcceptedIapAudienceList,
  resolveIapExpectedAudience,
} from "../../../apps/api/src/common/auth/iap-expected-audience";
import { IAPSubjectAdapter } from "../../../apps/api/src/modules/auth/iap-subject.adapter";
import { IdentityRepository } from "../../../apps/api/src/modules/identity/identity.repository";
import { SecurityEventsService } from "../../../apps/api/src/modules/security-events/security-events.service";

// STAGING-RELEASE-RAIL-20261130: the staging api has no IAP of its own and
// receives the assertion each IAP console forwards, so it accepts a list of
// exact audiences. A single value keeps today's exact-match behaviour.
const TEST_SECRET = "iap_test_secret_key_32chars_long_min!";
const PLATFORM =
  "/projects/123456789012/locations/us-central1/services/drts-staging-platform-admin-web";
const OPS =
  "/projects/123456789012/locations/us-central1/services/drts-staging-ops-console-web";
const CHANNEL =
  "/projects/123456789012/locations/us-central1/services/drts-staging-channel-partner-portal-web";
const BANK =
  "/projects/123456789012/locations/us-central1/services/drts-staging-bank-console-web";

describe("resolveIapExpectedAudience", () => {
  it("keeps a single value and the legacy fallback chain exactly as before", () => {
    expect(
      resolveIapExpectedAudience({ IAP_EXPECTED_AUDIENCE: PLATFORM }),
    ).toBe(PLATFORM);
    // No trimming or rewriting of a single value.
    expect(
      resolveIapExpectedAudience({ IAP_EXPECTED_AUDIENCE: ` ${PLATFORM} ` }),
    ).toBe(` ${PLATFORM} `);
    expect(
      resolveIapExpectedAudience({
        IAP_EXPECTED_AUDIENCE: "",
        IAP_AUDIENCE: "legacy-iap",
        JWT_AUDIENCE: "jwt",
      }),
    ).toBe("legacy-iap");
    expect(resolveIapExpectedAudience({ JWT_AUDIENCE: "jwt" })).toBe("jwt");
    expect(resolveIapExpectedAudience({})).toBeUndefined();
  });

  it("splits a comma-separated list, trimming entries and dropping empties", () => {
    expect(
      resolveIapExpectedAudience({
        IAP_EXPECTED_AUDIENCE: ` ${PLATFORM}, ${OPS},,${CHANNEL} `,
        IAP_AUDIENCE: "ignored",
      }),
    ).toEqual([PLATFORM, OPS, CHANNEL]);
    expect(resolveIapExpectedAudience({ IAP_EXPECTED_AUDIENCE: "," })).toEqual(
      [],
    );
  });

  it("accepts only an exact listed audience and nothing for an empty or wildcard list", () => {
    expect(isAcceptedIapAudienceList([PLATFORM, OPS], OPS)).toBe(true);
    expect(isAcceptedIapAudienceList([PLATFORM, OPS], BANK)).toBe(false);
    expect(isAcceptedIapAudienceList([PLATFORM, OPS], `${OPS}/`)).toBe(false);
    expect(isAcceptedIapAudienceList([PLATFORM, OPS], undefined)).toBe(false);
    expect(isAcceptedIapAudienceList([], OPS)).toBe(false);
    expect(isAcceptedIapAudienceList(["*", OPS], OPS)).toBe(false);
  });
});

describe("IAPSubjectAdapter with an audience list", () => {
  async function adapterWithOperator() {
    const identityRepo = new IdentityRepository();
    const adapter = new IAPSubjectAdapter(
      identityRepo,
      new SecurityEventsService(),
    );
    const now = new Date().toISOString();
    await identityRepo.upsertWorkforceIdentity(
      {
        principalId: "principal_staging_ops_001",
        sourceRef: "pre_provisioned:ops@platform.drts",
        issuer: "workforce_directory",
        subject: "ops@platform.drts",
        principalType: "human",
        email: "ops@platform.drts",
        emailVerified: true,
        displayName: "Ops",
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
      {
        membershipId: "membership_staging_ops_001",
        sourceRef: "pre_provisioned_membership:ops@platform.drts",
        principalId: "principal_staging_ops_001",
        realm: "ops",
        scopeRef: "platform:control_plane",
        tenantId: null,
        partnerId: null,
        status: "active",
        invitedByPrincipalId: null,
        invitationId: null,
        createdAt: now,
        updatedAt: now,
      },
      [
        {
          roleBindingId: "rb_staging_ops_001",
          sourceRef: "rb_staging_ops_001",
          membershipId: "membership_staging_ops_001",
          roleCode: "operator",
          grantedByPrincipalId: null,
          approvalId: null,
          validFrom: now,
          validTo: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    );
    return adapter;
  }
  const assertionFor = (aud: string) =>
    signTestIapJwtAssertion(
      {
        iss: "https://cloud.google.com/iap",
        exp: Math.floor(Date.now() / 1000) + 3600,
        aud,
        sub: "accounts.google.com:2001",
        email: "ops@platform.drts",
      },
      TEST_SECRET,
    );
  async function resolve(aud: string, expectedAudience: string | string[]) {
    const adapter = await adapterWithOperator();
    return adapter.resolveSubject(
      { "x-goog-iap-jwt-assertion": assertionFor(aud) },
      { expectedAudience, jwtSecretOrPublicKey: TEST_SECRET },
    );
  }
  async function denial(aud: string, expectedAudience: string | string[]) {
    try {
      await resolve(aud, expectedAudience);
    } catch (error) {
      if (error instanceof ApiRequestError) return error;
      throw error;
    }
    return null;
  }

  it.each([PLATFORM, OPS])(
    "accepts the forwarded assertion of each listed console (%s)",
    async (aud) => {
      const result = await resolve(aud, [PLATFORM, OPS]);
      expect(result.principal.email).toBe("ops@platform.drts");
      expect(result.membership.realm).toBe("ops");
    },
  );

  it.each([
    ["an unlisted bank console", BANK, [PLATFORM, OPS]],
    ["an unlisted channel partner portal", CHANNEL, [PLATFORM, OPS]],
    ["an empty list", OPS, []],
    ["a wildcard list", OPS, ["*", PLATFORM]],
  ])("rejects %s with IAP_AUDIENCE_MISMATCH", async (_label, aud, list) => {
    const error = await denial(aud, list as string[]);
    expect(error?.getStatus()).toBe(403);
    expect(error?.code).toBe("IAP_AUDIENCE_MISMATCH");
  });

  it("keeps a single expected audience as an exact match", async () => {
    expect((await resolve(OPS, OPS)).principal.email).toBe("ops@platform.drts");
    const error = await denial(PLATFORM, OPS);
    expect(error?.code).toBe("IAP_AUDIENCE_MISMATCH");
    // A single value is used verbatim (never trimmed or split).
    expect((await denial(OPS, `${OPS} `))?.code).toBe("IAP_AUDIENCE_MISMATCH");
  });
});
