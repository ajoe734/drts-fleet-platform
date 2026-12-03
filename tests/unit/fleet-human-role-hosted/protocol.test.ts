import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertNoLeakedSecretsInEvidence,
  maskLines,
  parseInviteIssuedResponse,
  parseSessionResponse,
  requireCandidateShaHeader,
  resolveSiblingScriptPath,
  syntheticEntrySlug,
  syntheticRunId,
  syntheticStaffPassword,
} from "../../e2e/fleet-human-role-hosted/protocol";

describe("syntheticRunId / syntheticEntrySlug", () => {
  it("embeds the short candidate SHA and stays unique across calls", () => {
    const sha = "a".repeat(40);
    const first = syntheticRunId(sha);
    const second = syntheticRunId(sha);
    expect(first).toContain(sha.slice(0, 12));
    expect(first).not.toEqual(second);
  });

  it("builds a stable entry slug from a run id and label", () => {
    expect(syntheticEntrySlug("fhrh-abc-123", "admin")).toBe("fhrh-abc-123-admin");
  });
});

describe("syntheticStaffPassword", () => {
  it("meets the single-factor minimum: long, mixed case, digit and symbol", () => {
    for (let i = 0; i < 20; i += 1) {
      const password = syntheticStaffPassword();
      expect(password.length).toBeGreaterThanOrEqual(16);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[!@#$%^&*\-_=+]/);
    }
  });

  it("never repeats the same password twice in a row", () => {
    expect(syntheticStaffPassword()).not.toEqual(syntheticStaffPassword());
  });
});

describe("maskLines", () => {
  it("emits one ::add-mask:: line per unique non-empty secret", () => {
    expect(maskLines(["a", "a", "", "  ", "b"])).toEqual([
      "::add-mask::a",
      "::add-mask::b",
    ]);
  });

  it("escapes a literal percent so Actions does not treat it as an escape", () => {
    expect(maskLines(["50%off"])).toEqual(["::add-mask::50%25off"]);
  });
});

describe("assertNoLeakedSecretsInEvidence", () => {
  it("passes for evidence containing only ids and status codes", () => {
    expect(() =>
      assertNoLeakedSecretsInEvidence(
        { findings: { invited: "3/3" }, httpCalls: [{ status: 200 }] },
        ["super-secret-token"],
      ),
    ).not.toThrow();
  });

  it("throws when a masked secret value is present verbatim", () => {
    expect(() =>
      assertNoLeakedSecretsInEvidence({ note: "token=super-secret-token" }, ["super-secret-token"]),
    ).toThrow(/leak/);
  });

  it("throws on an '@' character, since this repo is public", () => {
    expect(() => assertNoLeakedSecretsInEvidence({ note: "a@b" }, [])).toThrow(/@/);
  });

  it("throws on a JWT-shaped token even if not in the masked list", () => {
    expect(() =>
      assertNoLeakedSecretsInEvidence({ note: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0" }, []),
    ).toThrow(/JWT/);
  });
});

describe("parseInviteIssuedResponse", () => {
  const valid = {
    data: {
      invitation: { invitationId: "inv_1", roleCode: "fleet_partner_admin" },
      member: { membershipId: "mem_1", principalId: "prin_1" },
      deliveryOutcome: "sent",
    },
  };

  it("extracts the real contract fields from a valid envelope", () => {
    expect(parseInviteIssuedResponse(valid)).toEqual({
      invitationId: "inv_1",
      membershipId: "mem_1",
      principalId: "prin_1",
      roleCode: "fleet_partner_admin",
      deliveryOutcome: "sent",
    });
  });

  it("rejects an envelope missing the member object", () => {
    expect(() =>
      parseInviteIssuedResponse({ data: { invitation: valid.data.invitation, deliveryOutcome: "sent" } }),
    ).toThrow(/contract shape/);
  });

  it("rejects an invalid deliveryOutcome value", () => {
    expect(() =>
      parseInviteIssuedResponse({ ...valid, data: { ...valid.data, deliveryOutcome: "queued" } }),
    ).toThrow(/contract shape/);
  });
});

describe("parseSessionResponse", () => {
  it("extracts the real identity fields from an active session", () => {
    const result = parseSessionResponse({
      data: {
        active: true,
        identity: {
          principalId: "prin_1",
          realm: "partner",
          actorType: "partner_user",
          partnerId: "fleet-123",
          partnerEntrySlug: "entry-1",
        },
      },
    });
    expect(result).toEqual({
      principalId: "prin_1",
      realm: "partner",
      actorType: "partner_user",
      partnerId: "fleet-123",
      partnerEntrySlug: "entry-1",
    });
  });

  it("rejects a response where active is not literally true", () => {
    expect(() =>
      parseSessionResponse({ data: { active: false, identity: { principalId: "p", realm: "partner", actorType: "partner_user" } } }),
    ).toThrow(/contract shape/);
  });
});

describe("resolveSiblingScriptPath", () => {
  it("resolves a sibling file relative to the calling module's own URL", () => {
    const moduleUrl = "file:///repo/tests/e2e/fleet-human-role-hosted/fleet-human-roles.ts";
    expect(resolveSiblingScriptPath(moduleUrl, "./mailbox-invite.py")).toBe(
      "/repo/tests/e2e/fleet-human-role-hosted/mailbox-invite.py",
    );
  });

  it("matches fileURLToPath(import.meta.url) for this very test file, proving it needs no dirname global", () => {
    const thisFile = fileURLToPath(import.meta.url);
    expect(resolveSiblingScriptPath(import.meta.url, "./protocol.test.ts")).toBe(thisFile);
  });
});

describe("requireCandidateShaHeader", () => {
  it("accepts an exact match", () => {
    expect(() => requireCandidateShaHeader("a".repeat(40), "a".repeat(40))).not.toThrow();
  });

  it("rejects a missing or drifted header", () => {
    expect(() => requireCandidateShaHeader(null, "a".repeat(40))).toThrow(/candidate SHA/);
    expect(() => requireCandidateShaHeader("b".repeat(40), "a".repeat(40))).toThrow(/candidate SHA/);
  });
});
