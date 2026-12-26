import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertNoLeakedSecrets,
  assertTargetContractAllowed,
  assertTargetExclusivityAllowed,
  assertTargetPolicyAllowed,
  camelWire,
  deidentifyId,
  hashDeidentifiedValue,
  loadResumeBeforeDemoFromReceiptFile,
  RenewalStopError,
  runDemoSupplyRenewal,
  SecretGuard,
  TARGET_EXPIRY_ISO,
} from "../../../operations/verification/renew-demo-supply-expiry";
import {
  buildPreRenewalSeedState,
  createRegistryHttpHarness,
  TEST_ADMIN_ID_TOKEN,
  TEST_ADMIN_ORIGIN,
  TEST_API_ID_TOKEN,
  TEST_API_ORIGIN,
  TEST_RUNTIME_SHA,
  TEST_SESSION_ID,
  TEST_SESSION_TOKEN,
  TEST_STEP_UP_REF,
} from "./test-harness";

function baseOptions(fetcher: typeof fetch, mode: "dry-run" | "apply") {
  return {
    mode,
    apiOrigin: TEST_API_ORIGIN,
    adminOrigin: TEST_ADMIN_ORIGIN,
    apiIdToken: TEST_API_ID_TOKEN,
    adminIdToken: TEST_ADMIN_ID_TOKEN,
    expectedRuntimeSha: TEST_RUNTIME_SHA,
    fetcher,
  };
}

describe("demo supply renewal runner (DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renews all three demo vehicles sequentially, preserves non-expiry fields, protects counterexamples and non-targets, and revokes session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(
      buildPreRenewalSeedState({ includeNonTarget: true }),
    );
    const masked: string[] = [];

    const receipt = await runDemoSupplyRenewal({
      ...baseOptions(harness.fetcher, "apply"),
      emitMask: (v) => masked.push(v),
    });

    expect(receipt.status).toBe("succeeded");
    expect(receipt.failure).toBeNull();
    expect(receipt.completedVehicles).toEqual([
      "veh-demo-001",
      "veh-demo-004",
      "veh-av-demo-001",
    ]);
    expect(receipt.failedVehicleId).toBeNull();
    expect(receipt.untouchedVehicles).toEqual([]);
    expect(receipt.mutationCount).toBe(12); // 3 vehicles * (contract + policy + submit-review + approve)
    expect(receipt.counterexamples.verifiedUnchanged).toBe(true);
    expect(receipt.nonTargetIntegrity.unchanged).toBe(true);
    expect(receipt.nonTargetIntegrity.before?.counts).toEqual({
      vehicles: 1,
      contracts: 1,
      policies: 1,
      exclusivities: 1,
    });
    expect(receipt.session).toEqual({
      opened: true,
      revoked: true,
      revokeVerified: true,
      revokeError: null,
    });
    expect(harness.sessionActive()).toBe(false);
    expect(receipt.runtime.observedRuntimeSha).toBe(TEST_RUNTIME_SHA);

    // Check strict sequential mutation ordering across the three vehicles
    const renewalPosts = harness
      .postRequests()
      .map((r) => r.path)
      .filter((p) => p.startsWith("/api/regulatory-registry/"));
    expect(renewalPosts).toEqual([
      "/api/regulatory-registry/contracts/contract-demo-001/activate",
      "/api/regulatory-registry/policies/policy-demo-001/activate",
      "/api/regulatory-registry/exclusivities/veh-demo-001/submit-review",
      "/api/regulatory-registry/exclusivities/veh-demo-001/approve",
      "/api/regulatory-registry/contracts/contract-demo-004/activate",
      "/api/regulatory-registry/policies/policy-demo-004/activate",
      "/api/regulatory-registry/exclusivities/veh-demo-004/submit-review",
      "/api/regulatory-registry/exclusivities/veh-demo-004/approve",
      "/api/regulatory-registry/contracts/contract-av-demo-001/activate",
      "/api/regulatory-registry/policies/policy-av-demo-001/activate",
      "/api/regulatory-registry/exclusivities/veh-av-demo-001/submit-review",
      "/api/regulatory-registry/exclusivities/veh-av-demo-001/approve",
    ]);

    // Verify approvedBy and reviewerId were preserved (not nulled)
    const afterContracts = harness.service.listContracts();
    for (const id of [
      "contract-demo-001",
      "contract-demo-004",
      "contract-av-demo-001",
    ]) {
      const c = afterContracts.find((item) => item.contractId === id)!;
      expect(c.endAt).toBe(TARGET_EXPIRY_ISO);
      expect(c.approvedBy).toBe("platform-admin-demo-001");
      expect(c.startAt).toBe("2026-01-01T00:00:00.000Z");
    }
    const afterPolicies = harness.service.listPolicies();
    for (const id of [
      "policy-demo-001",
      "policy-demo-004",
      "policy-av-demo-001",
    ]) {
      const p = afterPolicies.find((item) => item.policyId === id)!;
      expect(p.endAt).toBe(TARGET_EXPIRY_ISO);
      expect(p.coverageAmount).toBe(3000000);
      expect(p.startAt).toBe("2026-01-01T00:00:00.000Z");
    }
    const afterExclusivities = harness.service.listExclusivities();
    for (const id of ["veh-demo-001", "veh-demo-004", "veh-av-demo-001"]) {
      const e = afterExclusivities.find((item) => item.vehicleId === id)!;
      expect(e.effectiveEnd).toBe(TARGET_EXPIRY_ISO);
      expect(e.reviewerId).toBe("platform-admin-demo-001");
      expect(e.reviewStatus).toBe("approved");
      expect(e.lifecycleStatus).toBe("active");
    }

    // Verify counterexamples untouched
    const pol002 = afterPolicies.find((p) => p.policyId === "policy-demo-002")!;
    expect(pol002.status).toBe("expired");
    expect(pol002.lifecycleStatus).toBe("expired");
    expect(pol002.endAt).toBe("2026-03-31T23:59:59.000Z");
    const excl002 = afterExclusivities.find(
      (e) => e.vehicleId === "veh-demo-002",
    )!;
    expect(excl002.reviewStatus).toBe("pending");
    expect(excl002.lifecycleStatus).toBe("pending_review");

    // Verify non-target sensitive fields never appear in serialized receipt
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("SENSITIVE-PLATE-9999");
    expect(serialized).not.toContain("SENSITIVE-POL-9999");
    expect(serialized).not.toContain("partner-sensitive-corp");
    expect(serialized).not.toContain("Private Fleet Name");
    expect(serialized).not.toContain(TEST_API_ID_TOKEN);
    expect(serialized).not.toContain(TEST_ADMIN_ID_TOKEN);
    expect(serialized).not.toContain(TEST_SESSION_TOKEN);
    expect(serialized).not.toContain(TEST_SESSION_ID);
    expect(serialized).not.toContain(TEST_STEP_UP_REF);
    expect(masked).toContain(TEST_SESSION_TOKEN);
    expect(masked).toContain(TEST_STEP_UP_REF);
  });

  it("skips all mutations cleanly on idempotent re-run when already at 2036-12-31", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(
      buildPreRenewalSeedState({ includeNonTarget: true }),
    );

    const first = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );
    expect(first.status).toBe("succeeded");
    expect(first.mutationCount).toBe(12);

    const postCountBeforeRerun = harness.postRequests().length;
    const second = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(second.status).toBe("succeeded");
    expect(second.mutationCount).toBe(0);
    expect(second.completedVehicles).toEqual([
      "veh-demo-001",
      "veh-demo-004",
      "veh-av-demo-001",
    ]);
    for (const v of second.vehicles) {
      expect(v.status).toBe("skipped");
      expect(v.contract.action).toBe("skipped_already_target");
      expect(v.policy.action).toBe("skipped_already_target");
      expect(v.exclusivity.action).toBe("skipped_already_target");
      expect(v.readbackVerified).toBe(true);
    }
    const newRegistryPosts = harness
      .postRequests()
      .slice(postCountBeforeRerun)
      .filter((r) => r.path.startsWith("/api/regulatory-registry/"));
    expect(newRegistryPosts).toEqual([]);
    expect(harness.service.listContracts()).toHaveLength(4);
    expect(harness.service.listPolicies()).toHaveLength(5);
    expect(harness.service.listExclusivities()).toHaveLength(5);
    expect(second.session.revokeVerified).toBe(true);
  });

  it("performs zero mutations in dry-run mode", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "dry-run"),
    );

    expect(receipt.status).toBe("dry_run_ready");
    expect(receipt.mutationCount).toBe(0);
    for (const v of receipt.vehicles) {
      expect(v.status).toBe("dry_run_would_renew");
      expect(v.contract.action).toBe("dry_run_would_renew");
      expect(v.policy.action).toBe("dry_run_would_renew");
      expect(v.exclusivity.action).toBe("dry_run_would_renew");
    }
    expect(
      harness
        .postRequests()
        .filter((r) => r.path.startsWith("/api/regulatory-registry/")),
    ).toEqual([]);
    expect(receipt.session.revokeVerified).toBe(true);
  });

  it("stops immediately on mid-flight policy_activate failure without touching later vehicles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setFailOn((req) =>
      req.method === "POST" &&
      req.path === "/api/regulatory-registry/policies/policy-demo-004/activate"
        ? { status: 503, code: "INJECTED_POLICY_FAILURE" }
        : null,
    );

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.completedVehicles).toEqual(["veh-demo-001"]);
    expect(receipt.failedVehicleId).toBe("veh-demo-004");
    expect(receipt.untouchedVehicles).toEqual(["veh-av-demo-001"]);
    expect(receipt.failure).toMatchObject({
      code: "REQUEST_REFUSED",
      vehicleId: "veh-demo-004",
      step: "policy_activate",
      transientlyPendingReview: false,
    });
    expect(receipt.deidentifiedSnapshots.afterDemo).not.toBeNull();
    expect(receipt.session.revokeVerified).toBe(true);

    // Ensure veh-av-demo-001 received zero writes
    const avWrites = harness
      .postRequests()
      .filter((r) => r.path.includes("av-demo-001"));
    expect(avWrites).toEqual([]);
  });

  it("flags transientlyPendingReview=true when exclusivity_approve fails after submit-review", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setFailOn((req) =>
      req.method === "POST" &&
      req.path === "/api/regulatory-registry/exclusivities/veh-demo-001/approve"
        ? { status: 500, code: "INJECTED_APPROVE_FAILURE" }
        : null,
    );

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.completedVehicles).toEqual([]);
    expect(receipt.failedVehicleId).toBe("veh-demo-001");
    expect(receipt.untouchedVehicles).toEqual([
      "veh-demo-004",
      "veh-av-demo-001",
    ]);
    expect(receipt.failure).toMatchObject({
      code: "REQUEST_REFUSED",
      vehicleId: "veh-demo-001",
      step: "exclusivity_approve",
      transientlyPendingReview: true,
    });
    expect(receipt.vehicles[0]?.transientlyPendingReview).toBe(true);
    expect(receipt.vehicles[0]?.failedStep).toBe("exclusivity_approve");
    expect(receipt.session.revokeVerified).toBe(true);
  });

  it("stops immediately if x-drts-candidate-sha changes mid-run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    const wrappedFetcher: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (
        init?.method === "POST" &&
        url.pathname ===
          "/api/regulatory-registry/contracts/contract-demo-004/activate"
      ) {
        harness.setRuntimeSha("2222222222222222222222222222222222222222");
      }
      return harness.fetcher(input, init);
    };

    const receipt = await runDemoSupplyRenewal(
      baseOptions(wrappedFetcher, "apply"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.failure?.code).toBe("RUNTIME_SHA_CHANGED");
    expect(receipt.completedVehicles).toEqual(["veh-demo-001"]);
    expect(receipt.failedVehicleId).toBe("veh-demo-004");
    expect(receipt.untouchedVehicles).toEqual(["veh-av-demo-001"]);
    expect(receipt.session.revokeVerified).toBe(true);
  });

  it("refuses execution with zero mutations on missing contract, unexpected expiry, counterexample violation, or duplicate contract", async () => {
    const cases: Array<{
      name: string;
      mutate: (seed: ReturnType<typeof buildPreRenewalSeedState>) => void;
    }> = [
      {
        name: "missing contract-demo-004",
        mutate: (seed) => {
          seed.contracts = seed.contracts.filter(
            (c) => c.contractId !== "contract-demo-004",
          );
        },
      },
      {
        name: "unexpected expiry date 2028-06-30",
        mutate: (seed) => {
          seed.policies.find((p) => p.policyId === "policy-demo-001")!.endAt =
            "2028-06-30T23:59:59.000Z";
        },
      },
      {
        name: "counterexample veh-demo-003 active policy",
        mutate: (seed) => {
          const p = seed.policies.find(
            (item) => item.policyId === "policy-demo-002",
          )!;
          p.status = "active";
          p.lifecycleStatus = "active";
          p.endAt = "2030-12-31T23:59:59.000Z";
        },
      },
      {
        name: "counterexample veh-demo-002 approved exclusivity",
        mutate: (seed) => {
          const e = seed.exclusivities.find(
            (item) => item.vehicleId === "veh-demo-002",
          )!;
          e.reviewStatus = "approved";
          e.lifecycleStatus = "active";
        },
      },
      {
        name: "duplicate active contract on veh-demo-001",
        mutate: (seed) => {
          const orig = seed.contracts.find(
            (c) => c.contractId === "contract-demo-001",
          )!;
          seed.contracts.push({
            ...orig,
            contractId: "contract-demo-001-extra",
          });
        },
      },
    ];

    for (const tc of cases) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
      const seed = buildPreRenewalSeedState();
      tc.mutate(seed);
      const harness = await createRegistryHttpHarness(seed);

      const receipt = await runDemoSupplyRenewal(
        baseOptions(harness.fetcher, "apply"),
      );

      expect(receipt.status, tc.name).toBe("refused_inventory_mismatch");
      expect(receipt.mutationCount, tc.name).toBe(0);
      expect(receipt.preflight?.ok, tc.name).toBe(false);
      expect(receipt.preflight?.mismatches.length, tc.name).toBeGreaterThan(0);
      expect(
        harness
          .postRequests()
          .filter((r) => r.path.startsWith("/api/regulatory-registry/")),
        tc.name,
      ).toEqual([]);
      expect(receipt.session.revokeVerified, tc.name).toBe(true);
    }
  });

  it("reports extra year-end expiring vehicles (hashed for non-demo) without mutating them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(
      buildPreRenewalSeedState({ includeExtraYearEndVehicles: true }),
    );

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("succeeded");
    expect(receipt.nonTargetIntegrity.unchanged).toBe(true);
    const findings = receipt.preflight?.otherYearEndExpiringFindings ?? [];
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.vehicleRef)).toContain("veh-demo-999");
    expect(findings.map((f) => f.vehicleRef)).toContain(
      deidentifyId("veh-other-yearend"),
    );
    expect(JSON.stringify(receipt)).not.toContain("veh-other-yearend");
    expect(JSON.stringify(receipt)).not.toContain("SECRET-YEAREND-PLATE");

    const extraWrites = harness
      .postRequests()
      .filter(
        (r) => r.path.includes("999") || r.path.includes("veh-other-yearend"),
      );
    expect(extraWrites).toEqual([]);
  });

  it("enforces allowlist guards and secret leak guard directly", () => {
    expect(() =>
      assertTargetContractAllowed("veh-demo-002", "contract-demo-002"),
    ).toThrow(RenewalStopError);
    expect(() =>
      assertTargetContractAllowed("veh-demo-001", "contract-demo-004"),
    ).toThrow(RenewalStopError);
    expect(() =>
      assertTargetPolicyAllowed("veh-demo-003", "policy-demo-002"),
    ).toThrow(RenewalStopError);
    expect(() => assertTargetExclusivityAllowed("veh-demo-002")).toThrow(
      RenewalStopError,
    );
    expect(() => assertTargetExclusivityAllowed("veh-other-001")).toThrow(
      RenewalStopError,
    );

    const guard = new SecretGuard();
    guard.add("super-secret-token-value");
    expect(() =>
      assertNoLeakedSecrets('{"bad":"super-secret-token-value"}', guard),
    ).toThrow(RenewalStopError);
    expect(() =>
      assertNoLeakedSecrets(
        '{"bad":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig"}',
        guard,
      ),
    ).toThrow(RenewalStopError);
    expect(() =>
      assertNoLeakedSecrets('{"bad":"Bearer abcdef123456"}', guard),
    ).toThrow(RenewalStopError);
  });

  it("keeps .github/workflows/shared-dev-demo-supply-renewal.yml compliant with safety and concurrency rules", () => {
    const wfPath = resolve(
      process.cwd(),
      ".github/workflows/shared-dev-demo-supply-renewal.yml",
    );
    const text = readFileSync(wfPath, "utf8");
    expect(text).toContain("group: shared-dev-owned-referral-business-journey");
    expect(text).toContain("cancel-in-progress: false");
    expect(text).toContain('"$GITHUB_REF" != "refs/heads/dev"');
    expect(text).toContain("deployment-guard.py");
    expect(text).toContain("shared-dev-noncore-journey-acceptance.yml");
    expect(text).toContain("shared-dev-finish-line-acceptance.yml");
    expect(text).toContain("dev-owned-operational-fixture-cleanup.yml");
    expect(text).toContain("ci-integ.yml/runs?event=workflow_dispatch");
    expect(text).toContain("resume_from_run_id");
    expect(text).toContain("DEMO_RENEWAL_RESUME_RECEIPT_PATH");
    expect(text).toContain("secrets.DEV_WIF_PROVIDER");
    expect(text).toContain("secrets.DEV_WIF_SERVICE_ACCOUNT");
    expect(text).not.toContain("gcloud run deploy");
    expect(text).not.toContain("deploy-dev.yml@");
    expect(text.match(/timeout-minutes:/g)?.length ?? 0).toBeGreaterThanOrEqual(
      2,
    );
  });

  it("normalizes official snake_case wire responses from harness via camelWire (Finding 1)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    const rawBodies = new Map<string, string>();
    const capturingFetcher: typeof fetch = async (input, init) => {
      const res = await harness.fetcher(input, init);
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      const key = `${init?.method ?? "GET"} ${url.pathname}`;
      const clone = res.clone();
      if (!rawBodies.has(key)) {
        rawBodies.set(key, await clone.text());
      }
      return res;
    };

    const receipt = await runDemoSupplyRenewal(
      baseOptions(capturingFetcher, "apply"),
    );

    expect(receipt.status).toBe("succeeded");
    expect(rawBodies.get("GET /api/auth/session")).toContain('"actor_type"');
    expect(rawBodies.get("GET /api/auth/session")).toContain('"session_id"');
    expect(rawBodies.get("GET /api/regulatory-registry/vehicles")).toContain(
      '"vehicle_id"',
    );
    expect(rawBodies.get("GET /api/regulatory-registry/contracts")).toContain(
      '"end_at"',
    );
    expect(
      rawBodies.get("GET /api/regulatory-registry/exclusivities"),
    ).toContain('"effective_end"');
    expect(rawBodies.get("POST /api/identity/step-up-proofs")).toContain(
      '"step_up_reference"',
    );
    expect(
      camelWire({
        actor_type: "platform_admin",
        nested_obj: [{ end_at: "x" }],
      }),
    ).toEqual({ actorType: "platform_admin", nestedObj: [{ endAt: "x" }] });
  });

  it("captures sessionId before identity verification and revokes session on SESSION_IDENTITY_MISMATCH (Finding 2)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setOmitTokenSessionId(true);
    harness.setSessionIdentityOverride({
      active: true,
      identity: {
        realm: "ops",
        actorType: "ops_operator",
        sessionId: TEST_SESSION_ID,
      },
    });

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "dry-run"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.failure?.code).toBe("SESSION_IDENTITY_MISMATCH");
    expect(receipt.mutationCount).toBe(0);
    expect(receipt.session).toEqual({
      opened: true,
      revoked: true,
      revokeVerified: true,
      revokeError: null,
    });
    expect(harness.sessionActive()).toBe(false);
    const revokeReq = harness.requests.find(
      (r) => r.method === "POST" && r.path === "/api/auth/sessions/revoke",
    );
    expect(revokeReq?.body).toEqual({ sessionId: TEST_SESSION_ID });
  });

  it("derives transientlyPendingReview from afterSnapshot after submit-review lost response (Finding 3a)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setAfterCommitDropOn(
      (req) =>
        req.method === "POST" &&
        req.path ===
          "/api/regulatory-registry/exclusivities/veh-demo-001/submit-review",
    );

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.failure?.step).toBe("exclusivity_submit_review");
    expect(receipt.failure?.transientlyPendingReview).toBe(true);
    expect(receipt.vehicles[0]?.transientlyPendingReview).toBe(true);
    expect(receipt.deidentifiedSnapshots.afterDemo).not.toBeNull();
    expect(receipt.session.revokeVerified).toBe(true);
  });

  it("derives transientlyPendingReview=false from afterSnapshot after approve lost response (Finding 3b)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setAfterCommitDropOn(
      (req) =>
        req.method === "POST" &&
        req.path ===
          "/api/regulatory-registry/exclusivities/veh-demo-001/approve",
    );

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.failure?.step).toBe("exclusivity_approve");
    expect(receipt.failure?.transientlyPendingReview).toBe(false);
    expect(receipt.vehicles[0]?.transientlyPendingReview).toBe(false);
    expect(receipt.deidentifiedSnapshots.afterDemo).not.toBeNull();
    expect(receipt.session.revokeVerified).toBe(true);
  });

  it("reports transientlyPendingReview='unknown' when post-failure readback cannot retrieve afterSnapshot (Finding 3c)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    let submitAttempted = false;
    harness.setFailOn((req) => {
      if (
        req.method === "POST" &&
        req.path ===
          "/api/regulatory-registry/exclusivities/veh-demo-001/submit-review"
      ) {
        submitAttempted = true;
        return { status: 500, code: "INJECTED_SUBMIT_FAILURE" };
      }
      if (
        submitAttempted &&
        req.method === "GET" &&
        req.path.startsWith("/api/regulatory-registry/")
      ) {
        return { status: 503, code: "READBACK_UNAVAILABLE" };
      }
      return null;
    });

    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.deidentifiedSnapshots.afterDemo).toBeNull();
    expect(receipt.failure?.transientlyPendingReview).toBe("unknown");
    expect(receipt.vehicles[0]?.transientlyPendingReview).toBe("unknown");
    expect(receipt.session.revokeVerified).toBe(true);
  });

  it("resumes a target vehicle stuck in pending_review after approve failure using beforeDemo (Finding 4)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setFailOn((req) =>
      req.method === "POST" &&
      req.path === "/api/regulatory-registry/exclusivities/veh-demo-001/approve"
        ? { status: 500, code: "INJECTED_APPROVE_FAILURE" }
        : null,
    );

    const first = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );
    expect(first.status).toBe("failed");
    expect(first.failure?.transientlyPendingReview).toBe(true);
    expect(first.vehicles[0]?.transientlyPendingReview).toBe(true);
    expect(
      harness.service
        .listExclusivities()
        .find((e) => e.vehicleId === "veh-demo-001")?.reviewerId,
    ).toBeNull();

    // Clear failure injection and check dry-run resume first
    harness.setFailOn(null);
    const postCountAfterFirst = harness.postRequests().length;
    const dryResume = await runDemoSupplyRenewal({
      ...baseOptions(harness.fetcher, "dry-run"),
      resumeFromBeforeDemo: first.deidentifiedSnapshots.beforeDemo,
    });
    expect(dryResume.status).toBe("dry_run_ready");
    expect(dryResume.mutationCount).toBe(0);
    expect(dryResume.preflight?.resumableVehicles).toEqual(["veh-demo-001"]);
    expect(dryResume.vehicles[0]?.exclusivity.action).toBe(
      "dry_run_would_resume_approve",
    );

    // Execute apply resume
    const second = await runDemoSupplyRenewal({
      ...baseOptions(harness.fetcher, "apply"),
      resumeFromBeforeDemo: first.deidentifiedSnapshots.beforeDemo,
    });
    expect(second.status).toBe("succeeded");
    expect(second.mutationCount).toBe(9); // veh-demo-001 approve (1) + veh-demo-004 (4) + veh-av-demo-001 (4)
    expect(second.vehicles[0]?.status).toBe("completed");
    expect(second.vehicles[0]?.contract.action).toBe("skipped_already_target");
    expect(second.vehicles[0]?.policy.action).toBe("skipped_already_target");
    expect(second.vehicles[0]?.exclusivity.action).toBe("resumed_approve");
    expect(second.vehicles[0]?.exclusivity.fieldsPreserved).toBe(true);

    const newRegistryPosts = harness
      .postRequests()
      .slice(postCountAfterFirst)
      .map((r) => r.path)
      .filter((p) => p.startsWith("/api/regulatory-registry/"));
    expect(newRegistryPosts).not.toContain(
      "/api/regulatory-registry/exclusivities/veh-demo-001/submit-review",
    );
    expect(newRegistryPosts).toContain(
      "/api/regulatory-registry/exclusivities/veh-demo-001/approve",
    );

    const veh001Excl = harness.service
      .listExclusivities()
      .find((e) => e.vehicleId === "veh-demo-001")!;
    expect(veh001Excl.reviewStatus).toBe("approved");
    expect(veh001Excl.lifecycleStatus).toBe("active");
    expect(veh001Excl.reviewerId).toBe("platform-admin-demo-001");
    expect(veh001Excl.effectiveEnd).toBe(TARGET_EXPIRY_ISO);
    const veh001 = harness.service
      .listVehicles()
      .find((v) => v.vehicleId === "veh-demo-001")!;
    expect(veh001.dispatchableFlag).toBe(true);
    expect(veh001.exclusivityApproved).toBe(true);
  });

  it("resumes cleanly after submit-review committed with lost response (Finding 4 d2)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
    harness.setAfterCommitDropOn(
      (req) =>
        req.method === "POST" &&
        req.path ===
          "/api/regulatory-registry/exclusivities/veh-demo-001/submit-review",
    );

    const first = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );
    expect(first.status).toBe("failed");
    expect(first.failure?.transientlyPendingReview).toBe(true);

    harness.setAfterCommitDropOn(null);
    const second = await runDemoSupplyRenewal({
      ...baseOptions(harness.fetcher, "apply"),
      resumeFromBeforeDemo: first.deidentifiedSnapshots.beforeDemo,
    });
    expect(second.status).toBe("succeeded");
    expect(second.mutationCount).toBe(9);
    expect(second.vehicles[0]?.exclusivity.action).toBe("resumed_approve");
    expect(
      harness.service
        .listExclusivities()
        .find((e) => e.vehicleId === "veh-demo-001")?.reviewerId,
    ).toBe("platform-admin-demo-001");
  });

  it("refuses non-resumable pending_review states with zero mutations (Finding 4 negative cases)", async () => {
    // Capture a clean beforeDemo snapshot first
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const baselineHarness = await createRegistryHttpHarness(
      buildPreRenewalSeedState(),
    );
    const baselineReceipt = await runDemoSupplyRenewal(
      baseOptions(baselineHarness.fetcher, "dry-run"),
    );
    const validBeforeDemo = baselineReceipt.deidentifiedSnapshots.beforeDemo!;

    const cases: Array<{
      name: string;
      expectedCode: "INVENTORY_MISMATCH" | "NON_DEMO_REVIEWER_ID";
      passBeforeDemo: boolean;
      mutateBeforeDemo?: (
        bd: NonNullable<
          typeof baselineReceipt.deidentifiedSnapshots.beforeDemo
        >,
      ) => void;
      mutateSeed: (seed: ReturnType<typeof buildPreRenewalSeedState>) => void;
    }> = [
      {
        name: "pending at target date without resumeFromBeforeDemo",
        expectedCode: "INVENTORY_MISMATCH",
        passBeforeDemo: false,
        mutateSeed: (seed) => {
          const e = seed.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!;
          e.reviewStatus = "pending";
          e.lifecycleStatus = "pending_review";
          e.reviewerId = null;
          e.reviewedAt = null;
          e.effectiveEnd = TARGET_EXPIRY_ISO;
          const v = seed.vehicles.find((x) => x.vehicleId === "veh-demo-001")!;
          v.dispatchableFlag = false;
          v.exclusivityApproved = false;
        },
      },
      {
        name: "pending at non-target date 2026-12-31 with resumeFromBeforeDemo",
        expectedCode: "INVENTORY_MISMATCH",
        passBeforeDemo: true,
        mutateSeed: (seed) => {
          const e = seed.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!;
          e.reviewStatus = "pending";
          e.lifecycleStatus = "pending_review";
          e.reviewerId = null;
          e.reviewedAt = null;
          const v = seed.vehicles.find((x) => x.vehicleId === "veh-demo-001")!;
          v.dispatchableFlag = false;
          v.exclusivityApproved = false;
        },
      },
      {
        name: "pending at target date with drifted exclusiveProviderName",
        expectedCode: "INVENTORY_MISMATCH",
        passBeforeDemo: true,
        mutateSeed: (seed) => {
          const e = seed.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!;
          e.reviewStatus = "pending";
          e.lifecycleStatus = "pending_review";
          e.reviewerId = null;
          e.reviewedAt = null;
          e.effectiveEnd = TARGET_EXPIRY_ISO;
          e.exclusiveProviderName = "Drifted Dispatch";
          const v = seed.vehicles.find((x) => x.vehicleId === "veh-demo-001")!;
          v.dispatchableFlag = false;
          v.exclusivityApproved = false;
        },
      },
      {
        name: "pending at target date with hashed non-demo reviewerId in beforeDemo",
        expectedCode: "NON_DEMO_REVIEWER_ID",
        passBeforeDemo: true,
        mutateBeforeDemo: (bd) => {
          bd.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!.reviewerId = "sha256:abcdef123456";
        },
        mutateSeed: (seed) => {
          const e = seed.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!;
          e.reviewStatus = "pending";
          e.lifecycleStatus = "pending_review";
          e.reviewerId = null;
          e.reviewedAt = null;
          e.effectiveEnd = TARGET_EXPIRY_ISO;
          const v = seed.vehicles.find((x) => x.vehicleId === "veh-demo-001")!;
          v.dispatchableFlag = false;
          v.exclusivityApproved = false;
        },
      },
      {
        name: "pending at target date with raw non-demo reviewerId in beforeDemo",
        expectedCode: "NON_DEMO_REVIEWER_ID",
        passBeforeDemo: true,
        mutateBeforeDemo: (bd) => {
          bd.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!.reviewerId = "real-admin@corp.example";
        },
        mutateSeed: (seed) => {
          const e = seed.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!;
          e.reviewStatus = "pending";
          e.lifecycleStatus = "pending_review";
          e.reviewerId = null;
          e.reviewedAt = null;
          e.effectiveEnd = TARGET_EXPIRY_ISO;
          const v = seed.vehicles.find((x) => x.vehicleId === "veh-demo-001")!;
          v.dispatchableFlag = false;
          v.exclusivityApproved = false;
        },
      },
      {
        name: "pending at target date with extra manual_hold block reason",
        expectedCode: "INVENTORY_MISMATCH",
        passBeforeDemo: true,
        mutateSeed: (seed) => {
          const e = seed.exclusivities.find(
            (x) => x.vehicleId === "veh-demo-001",
          )!;
          e.reviewStatus = "pending";
          e.lifecycleStatus = "pending_review";
          e.reviewerId = null;
          e.reviewedAt = null;
          e.effectiveEnd = TARGET_EXPIRY_ISO;
          // Leaving dispatchableFlag=false without manual hold? Instead expire contract to trigger extra block reason
          seed.contracts.find(
            (c) => c.contractId === "contract-demo-001",
          )!.endAt = "2026-01-02T00:00:00.000Z";
          const v = seed.vehicles.find((x) => x.vehicleId === "veh-demo-001")!;
          v.dispatchableFlag = false;
          v.exclusivityApproved = false;
        },
      },
    ];

    for (const tc of cases) {
      const seed = buildPreRenewalSeedState();
      tc.mutateSeed(seed);
      const harness = await createRegistryHttpHarness(seed);
      const beforeDemo = tc.passBeforeDemo
        ? structuredClone(validBeforeDemo)
        : null;
      if (beforeDemo && tc.mutateBeforeDemo) {
        tc.mutateBeforeDemo(beforeDemo);
      }

      const receipt = await runDemoSupplyRenewal({
        ...baseOptions(harness.fetcher, "apply"),
        resumeFromBeforeDemo: beforeDemo,
      });

      expect(receipt.status, tc.name).toBe("refused_inventory_mismatch");
      expect(receipt.failure?.code, tc.name).toBe(tc.expectedCode);
      expect(receipt.mutationCount, tc.name).toBe(0);
      expect(JSON.stringify(receipt), tc.name).not.toContain(
        "real-admin@corp.example",
      );
      expect(
        harness
          .postRequests()
          .filter((r) => r.path.startsWith("/api/regulatory-registry/")),
        tc.name,
      ).toEqual([]);
    }
  });

  it("loads and validates resume receipts via loadResumeBeforeDemoFromReceiptFile (Finding 4)", () => {
    const dir = mkdtempSync(join(tmpdir(), "demo-resume-receipt-"));
    try {
      const validPath = join(dir, "valid.json");
      writeFileSync(
        validPath,
        JSON.stringify({
          schemaVersion: "demo-supply-renewal-receipt/v1",
          taskId: "DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226",
          deidentifiedSnapshots: {
            beforeDemo: {
              capturedAt: "2026-12-26T00:00:00.000Z",
              vehicles: [],
              contracts: [],
              policies: [],
              exclusivities: [],
            },
          },
        }),
        "utf8",
      );
      expect(loadResumeBeforeDemoFromReceiptFile(validPath).vehicles).toEqual(
        [],
      );

      const badPath = join(dir, "bad.json");
      writeFileSync(badPath, '{"schemaVersion":"wrong"}', "utf8");
      expect(() => loadResumeBeforeDemoFromReceiptFile(badPath)).toThrow(
        RenewalStopError,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hashes non-demo plateNo, policyNo, and approvedBy in beforeDemo/afterDemo while keeping known demo values (Finding 5a)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const seed = buildPreRenewalSeedState();
    seed.vehicles.find((v) => v.vehicleId === "veh-demo-001")!.plateNo =
      "REAL-PLATE-8899";
    seed.policies.find((p) => p.policyId === "policy-demo-001")!.policyNo =
      "REAL-POL-8899";
    seed.contracts.find(
      (c) => c.contractId === "contract-demo-001",
    )!.approvedBy = "alice.lin@company.example";

    const harness = await createRegistryHttpHarness(seed);
    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("succeeded");
    // Service retains real original values
    expect(
      harness.service.listVehicles().find((v) => v.vehicleId === "veh-demo-001")
        ?.plateNo,
    ).toBe("REAL-PLATE-8899");
    expect(
      harness.service
        .listPolicies()
        .find((p) => p.policyId === "policy-demo-001")?.policyNo,
    ).toBe("REAL-POL-8899");
    expect(
      harness.service
        .listContracts()
        .find((c) => c.contractId === "contract-demo-001")?.approvedBy,
    ).toBe("alice.lin@company.example");

    // Receipt hashes non-demo values and preserves known demo values
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain("REAL-PLATE-8899");
    expect(serialized).not.toContain("REAL-POL-8899");
    expect(serialized).not.toContain("alice.lin@company.example");

    expect(
      receipt.deidentifiedSnapshots.beforeDemo?.vehicles.find(
        (v) => v.vehicleId === "veh-demo-001",
      )?.plateNo,
    ).toBe(hashDeidentifiedValue("REAL-PLATE-8899"));
    expect(
      receipt.deidentifiedSnapshots.afterDemo?.policies.find(
        (p) => p.policyId === "policy-demo-001",
      )?.policyNo,
    ).toBe(hashDeidentifiedValue("REAL-POL-8899"));
    expect(
      receipt.deidentifiedSnapshots.afterDemo?.contracts.find(
        (c) => c.contractId === "contract-demo-001",
      )?.approvedBy,
    ).toBe(hashDeidentifiedValue("alice.lin@company.example"));

    // Known demo values on other demo vehicles stay verbatim
    expect(
      receipt.deidentifiedSnapshots.afterDemo?.vehicles.find(
        (v) => v.vehicleId === "veh-demo-004",
      )?.plateNo,
    ).toBe("ABC-1004");
    expect(
      receipt.deidentifiedSnapshots.afterDemo?.policies.find(
        (p) => p.policyId === "policy-demo-004",
      )?.policyNo,
    ).toBe("POL-BIZ-0004");
  });

  it("refuses renewal with zero writes when a target vehicle has a non-demo reviewerId (Finding 5b)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const seed = buildPreRenewalSeedState();
    seed.exclusivities.find((e) => e.vehicleId === "veh-demo-001")!.reviewerId =
      "bob.chen@company.example";

    const harness = await createRegistryHttpHarness(seed);
    const receipt = await runDemoSupplyRenewal(
      baseOptions(harness.fetcher, "apply"),
    );

    expect(receipt.status).toBe("refused_inventory_mismatch");
    expect(receipt.failure?.code).toBe("NON_DEMO_REVIEWER_ID");
    expect(receipt.mutationCount).toBe(0);
    expect(receipt.preflight?.nonDemoReviewerIdVehicles).toEqual([
      "veh-demo-001",
    ]);
    expect(
      receipt.deidentifiedSnapshots.beforeDemo?.exclusivities.find(
        (e) => e.vehicleId === "veh-demo-001",
      )?.reviewerId,
    ).toBe(hashDeidentifiedValue("bob.chen@company.example"));
    expect(JSON.stringify(receipt)).not.toContain("bob.chen@company.example");
    expect(
      harness
        .postRequests()
        .filter((r) => r.path.startsWith("/api/regulatory-registry/")),
    ).toEqual([]);
  });
});
