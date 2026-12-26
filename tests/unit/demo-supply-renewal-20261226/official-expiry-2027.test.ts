import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EVALUATION_CHECK_ISO,
  IMMUTABLE_COUNTEREXAMPLES,
  TARGET_DEMO_VEHICLES,
  TARGET_EXPIRY_ISO,
  type DemoOnlySnapshot,
  type RenewalReceipt,
  runDemoSupplyRenewal,
} from "../../../operations/verification/renew-demo-supply-expiry";
import {
  buildPreRenewalSeedState,
  createRegistryHttpHarness,
  createRegistryServiceWithState,
  TEST_ADMIN_ID_TOKEN,
  TEST_ADMIN_ORIGIN,
  TEST_API_ID_TOKEN,
  TEST_API_ORIGIN,
  TEST_RUNTIME_SHA,
} from "./test-harness";

interface OfficialVehicleEvaluation {
  vehicleId: string;
  contractStatus: string;
  contractEndAt: string | null;
  insuranceStatus: string;
  insuranceEndAt: string | null;
  exclusivityStatus: string;
  exclusivityEndAt: string | null;
  eligible: boolean;
  blockedReasons: string[];
  buckets: Record<string, boolean>;
}

interface OfficialSnapshotEvaluation {
  evaluatedAt: string;
  targetVehicles: OfficialVehicleEvaluation[];
  counterexamples: {
    vehDemo003: {
      insuranceStatus: string;
      lifecycleStatus: string;
      eligible: boolean;
      blockedReasons: string[];
      standardTaxiDispatchable: boolean;
    };
    vehDemo002: {
      exclusivityApproved: boolean;
      lifecycleStatus: string;
      eligible: boolean;
      blockedReasons: string[];
      standardTaxiDispatchable: boolean;
    };
  };
}

async function evaluateDemoSnapshotWithOfficialRegistry(
  snapshot: DemoOnlySnapshot,
  evaluatedAtIso: string,
): Promise<OfficialSnapshotEvaluation> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(evaluatedAtIso));
  const service = await createRegistryServiceWithState({
    vehicles: snapshot.vehicles,
    contracts: snapshot.contracts,
    policies: snapshot.policies,
    exclusivities: snapshot.exclusivities,
  });

  const vehicles = service.listVehicles();
  const targetVehicles: OfficialVehicleEvaluation[] = TARGET_DEMO_VEHICLES.map(
    (spec) => {
      const vehicle = vehicles.find((v) => v.vehicleId === spec.vehicleId);
      expect(vehicle, `missing vehicle ${spec.vehicleId}`).toBeDefined();
      const buckets = Object.fromEntries(
        spec.requiredBuckets.map((bucket) => [
          bucket,
          service.getVehicleDispatchability(spec.vehicleId, bucket),
        ]),
      );
      return {
        vehicleId: spec.vehicleId,
        contractStatus: vehicle!.supplyLifecycle.contract.lifecycleStatus,
        contractEndAt: vehicle!.supplyLifecycle.contract.endAt,
        insuranceStatus: vehicle!.supplyLifecycle.insurance.lifecycleStatus,
        insuranceEndAt: vehicle!.supplyLifecycle.insurance.endAt,
        exclusivityStatus: vehicle!.supplyLifecycle.exclusivity.lifecycleStatus,
        exclusivityEndAt: vehicle!.supplyLifecycle.exclusivity.effectiveEnd,
        eligible: vehicle!.supplyLifecycle.dispatch.eligible,
        blockedReasons: [...vehicle!.supplyLifecycle.dispatch.blockedReasons],
        buckets,
      };
    },
  );

  const veh003 = vehicles.find(
    (v) => v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId,
  );
  const veh002 = vehicles.find(
    (v) =>
      v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  expect(veh003).toBeDefined();
  expect(veh002).toBeDefined();

  return {
    evaluatedAt: evaluatedAtIso,
    targetVehicles,
    counterexamples: {
      vehDemo003: {
        insuranceStatus: veh003!.insuranceStatus,
        lifecycleStatus: veh003!.supplyLifecycle.insurance.lifecycleStatus,
        eligible: veh003!.supplyLifecycle.dispatch.eligible,
        blockedReasons: [...veh003!.supplyLifecycle.dispatch.blockedReasons],
        standardTaxiDispatchable: service.getVehicleDispatchability(
          "veh-demo-003",
          "standard_taxi",
        ),
      },
      vehDemo002: {
        exclusivityApproved: veh002!.exclusivityApproved,
        lifecycleStatus: veh002!.supplyLifecycle.exclusivity.lifecycleStatus,
        eligible: veh002!.supplyLifecycle.dispatch.eligible,
        blockedReasons: [...veh002!.supplyLifecycle.dispatch.blockedReasons],
        standardTaxiDispatchable: service.getVehicleDispatchability(
          "veh-demo-002",
          "standard_taxi",
        ),
      },
    },
  };
}

async function runSimulatedApplyRenewal(): Promise<RenewalReceipt> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
  const harness = await createRegistryHttpHarness(buildPreRenewalSeedState());
  const receipt = await runDemoSupplyRenewal({
    mode: "apply",
    apiOrigin: TEST_API_ORIGIN,
    adminOrigin: TEST_ADMIN_ORIGIN,
    apiIdToken: TEST_API_ID_TOKEN,
    adminIdToken: TEST_ADMIN_ID_TOKEN,
    expectedRuntimeSha: TEST_RUNTIME_SHA,
    fetcher: harness.fetcher,
  });
  expect(receipt.status).toBe("succeeded");
  expect(receipt.deidentifiedSnapshots.beforeDemo).not.toBeNull();
  expect(receipt.deidentifiedSnapshots.afterDemo).not.toBeNull();
  return receipt;
}

describe("official expiry judgment for demo supply renewal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("blocks all three pre-renewal 2026-12-31 vehicles at 2027-01-02", async () => {
    const receipt = await runSimulatedApplyRenewal();
    const result = await evaluateDemoSnapshotWithOfficialRegistry(
      receipt.deidentifiedSnapshots.beforeDemo!,
      EVALUATION_CHECK_ISO,
    );

    for (const vehicle of result.targetVehicles) {
      expect(vehicle.contractStatus).toBe("expired");
      expect(vehicle.insuranceStatus).toBe("expired");
      expect(vehicle.exclusivityStatus).toBe("expired");
      expect(vehicle.eligible).toBe(false);
      expect(vehicle.blockedReasons).toEqual([
        "contract_expired",
        "insurance_expired",
        "exclusivity_expired",
      ]);
      for (const isDispatchable of Object.values(vehicle.buckets)) {
        expect(isDispatchable).toBe(false);
      }
    }
  });

  it("keeps all three renewed vehicles dispatchable at 2027-01-02 and counterexamples blocked", async () => {
    const receipt = await runSimulatedApplyRenewal();
    const result = await evaluateDemoSnapshotWithOfficialRegistry(
      receipt.deidentifiedSnapshots.afterDemo!,
      EVALUATION_CHECK_ISO,
    );

    for (const vehicle of result.targetVehicles) {
      expect(vehicle.contractStatus).toBe("active");
      expect(vehicle.contractEndAt).toBe(TARGET_EXPIRY_ISO);
      expect(vehicle.insuranceStatus).toBe("active");
      expect(vehicle.insuranceEndAt).toBe(TARGET_EXPIRY_ISO);
      expect(vehicle.exclusivityStatus).toBe("active");
      expect(vehicle.exclusivityEndAt).toBe(TARGET_EXPIRY_ISO);
      expect(vehicle.eligible).toBe(true);
      expect(vehicle.blockedReasons).toEqual([]);
      for (const isDispatchable of Object.values(vehicle.buckets)) {
        expect(isDispatchable).toBe(true);
      }
    }

    expect(result.counterexamples.vehDemo003.insuranceStatus).toBe("expired");
    expect(result.counterexamples.vehDemo003.lifecycleStatus).toBe("expired");
    expect(result.counterexamples.vehDemo003.eligible).toBe(false);
    expect(result.counterexamples.vehDemo003.blockedReasons).toContain(
      "insurance_expired",
    );
    expect(result.counterexamples.vehDemo003.standardTaxiDispatchable).toBe(
      false,
    );

    expect(result.counterexamples.vehDemo002.exclusivityApproved).toBe(false);
    expect(result.counterexamples.vehDemo002.lifecycleStatus).toBe(
      "pending_review",
    );
    expect(result.counterexamples.vehDemo002.eligible).toBe(false);
    expect(result.counterexamples.vehDemo002.blockedReasons).toContain(
      "exclusivity_pending_review",
    );
    expect(result.counterexamples.vehDemo002.standardTaxiDispatchable).toBe(
      false,
    );
  });

  it("still marks all three renewed vehicles expired past 2036-12-31 (expiry logic unchanged)", async () => {
    const receipt = await runSimulatedApplyRenewal();
    const result = await evaluateDemoSnapshotWithOfficialRegistry(
      receipt.deidentifiedSnapshots.afterDemo!,
      "2037-01-02T00:00:00.000Z",
    );

    for (const vehicle of result.targetVehicles) {
      expect(vehicle.contractStatus).toBe("expired");
      expect(vehicle.insuranceStatus).toBe("expired");
      expect(vehicle.exclusivityStatus).toBe("expired");
      expect(vehicle.eligible).toBe(false);
      expect(vehicle.blockedReasons).toEqual([
        "contract_expired",
        "insurance_expired",
        "exclusivity_expired",
      ]);
    }
  });

  it("evaluates a receipt JSON file at 2027-01-02 and writes the official evaluation output", async () => {
    const envReceiptPath =
      process.env.DEMO_SUPPLY_RENEWAL_RECEIPT_PATH?.trim() || "";
    const envOutPath =
      process.env.DEMO_SUPPLY_RENEWAL_OFFICIAL_EVAL_OUT?.trim() || "";
    const useTemp = envReceiptPath.length === 0;
    const tempDir = useTemp
      ? mkdtempSync(join(tmpdir(), "demo-supply-renewal-eval-"))
      : null;

    try {
      const receiptPath = useTemp
        ? join(tempDir!, "receipt.json")
        : envReceiptPath;
      const outPath = useTemp
        ? join(tempDir!, "official-expiry-2027-01-02.json")
        : envOutPath;

      if (useTemp) {
        const simulated = await runSimulatedApplyRenewal();
        writeFileSync(receiptPath, JSON.stringify(simulated, null, 2), "utf8");
      }

      const loaded = JSON.parse(
        readFileSync(receiptPath, "utf8"),
      ) as RenewalReceipt;
      expect(loaded.status).toBe("succeeded");
      expect(loaded.deidentifiedSnapshots.afterDemo).not.toBeNull();

      const evaluation = await evaluateDemoSnapshotWithOfficialRegistry(
        loaded.deidentifiedSnapshots.afterDemo!,
        EVALUATION_CHECK_ISO,
      );

      for (const vehicle of evaluation.targetVehicles) {
        expect(vehicle.eligible).toBe(true);
        expect(vehicle.contractStatus).toBe("active");
        expect(vehicle.insuranceStatus).toBe("active");
        expect(vehicle.exclusivityStatus).toBe("active");
        expect(vehicle.contractEndAt).toBe(TARGET_EXPIRY_ISO);
        expect(vehicle.insuranceEndAt).toBe(TARGET_EXPIRY_ISO);
        expect(vehicle.exclusivityEndAt).toBe(TARGET_EXPIRY_ISO);
        expect(vehicle.blockedReasons).toEqual([]);
        for (const isDispatchable of Object.values(vehicle.buckets)) {
          expect(isDispatchable).toBe(true);
        }
      }
      expect(evaluation.counterexamples.vehDemo003.lifecycleStatus).toBe(
        "expired",
      );
      expect(evaluation.counterexamples.vehDemo003.eligible).toBe(false);
      expect(evaluation.counterexamples.vehDemo002.lifecycleStatus).toBe(
        "pending_review",
      );
      expect(evaluation.counterexamples.vehDemo002.eligible).toBe(false);

      if (outPath) {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(
          outPath,
          `${JSON.stringify(
            {
              runtimeSha: loaded.runtime.observedRuntimeSha,
              sourceMode: loaded.mode,
              evaluation,
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
        const written = JSON.parse(readFileSync(outPath, "utf8")) as {
          evaluation: OfficialSnapshotEvaluation;
        };
        expect(written.evaluation.evaluatedAt).toBe(EVALUATION_CHECK_ISO);
      }
    } finally {
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  it("evaluates a de-identified receipt with hashed non-demo identifiers at 2027-01-02 cleanly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T14:30:00.000Z"));
    const seed = buildPreRenewalSeedState();
    seed.vehicles.find((v) => v.vehicleId === "veh-demo-001")!.plateNo =
      "PRIVATE-PLATE-1234";
    seed.policies.find((p) => p.policyId === "policy-demo-001")!.policyNo =
      "PRIVATE-POL-1234";
    seed.contracts.find(
      (c) => c.contractId === "contract-demo-001",
    )!.approvedBy = "private.approver@example.invalid";

    const harness = await createRegistryHttpHarness(seed);
    const receipt = await runDemoSupplyRenewal({
      mode: "apply",
      apiOrigin: TEST_API_ORIGIN,
      adminOrigin: TEST_ADMIN_ORIGIN,
      apiIdToken: TEST_API_ID_TOKEN,
      adminIdToken: TEST_ADMIN_ID_TOKEN,
      expectedRuntimeSha: TEST_RUNTIME_SHA,
      fetcher: harness.fetcher,
    });
    expect(receipt.status).toBe("succeeded");
    expect(JSON.stringify(receipt)).not.toContain("PRIVATE-PLATE-1234");
    expect(JSON.stringify(receipt)).not.toContain("PRIVATE-POL-1234");
    expect(JSON.stringify(receipt)).not.toContain(
      "private.approver@example.invalid",
    );

    const evaluation = await evaluateDemoSnapshotWithOfficialRegistry(
      receipt.deidentifiedSnapshots.afterDemo!,
      EVALUATION_CHECK_ISO,
    );
    for (const vehicle of evaluation.targetVehicles) {
      expect(vehicle.eligible).toBe(true);
      expect(vehicle.blockedReasons).toEqual([]);
      for (const isDispatchable of Object.values(vehicle.buckets)) {
        expect(isDispatchable).toBe(true);
      }
    }
  });
});
