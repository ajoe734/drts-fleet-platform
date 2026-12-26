/**
 * Shared-dev demo supply expiry renewal tool (DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226).
 *
 * Uses ONLY the official Regulatory Registry HTTP APIs (never direct DB writes,
 * never changing expiry logic) to renew the three active demo vehicles'
 * contracts, insurance policies, and approved exclusivities from
 * 2026-12-31T23:59:59.000Z to 2036-12-31T23:59:59.000Z while preserving all
 * non-expiry fields and keeping counterexample vehicles untouched.
 */
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const TARGET_EXPIRY_ISO = "2036-12-31T23:59:59.000Z";
export const EXPECTED_PRE_EXPIRY_ISO = "2026-12-31T23:59:59.000Z";
export const EVALUATION_CHECK_ISO = "2027-01-02T00:00:00.000Z";
export const YEAR_END_CUTOFF_MS = Date.parse("2027-01-01T00:00:00.000Z");
export const EXCLUSIVITY_APPROVE_ACTION_ID =
  "platform:regulatory-exclusivities:approve";

export type ServiceBucket = "standard_taxi" | "business_dispatch";
export type RenewalMode = "dry-run" | "apply";

export interface TargetDemoVehicleSpec {
  readonly vehicleId: string;
  readonly expectedContractId: string;
  readonly expectedPolicyId: string;
  readonly requiredBuckets: readonly ServiceBucket[];
}

export const TARGET_DEMO_VEHICLES: readonly TargetDemoVehicleSpec[] = [
  {
    vehicleId: "veh-demo-001",
    expectedContractId: "contract-demo-001",
    expectedPolicyId: "policy-demo-001",
    requiredBuckets: ["standard_taxi", "business_dispatch"],
  },
  {
    vehicleId: "veh-demo-004",
    expectedContractId: "contract-demo-004",
    expectedPolicyId: "policy-demo-004",
    requiredBuckets: ["business_dispatch"],
  },
  {
    vehicleId: "veh-av-demo-001",
    expectedContractId: "contract-av-demo-001",
    expectedPolicyId: "policy-av-demo-001",
    requiredBuckets: ["business_dispatch"],
  },
] as const;

export const IMMUTABLE_COUNTEREXAMPLES = {
  expiredInsuranceVehicleId: "veh-demo-003",
  expiredPolicyId: "policy-demo-002",
  pendingExclusivityVehicleId: "veh-demo-002",
} as const;

export const KNOWN_DEMO_INVENTORY_VEHICLE_IDS: ReadonlySet<string> = new Set([
  ...TARGET_DEMO_VEHICLES.map((spec) => spec.vehicleId),
  IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId,
  IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
]);

const TARGET_BY_VEHICLE_ID = new Map(
  TARGET_DEMO_VEHICLES.map((spec) => [spec.vehicleId, spec]),
);

const DEFAULT_TIMEOUT_MS = 25_000;
const RESPONSE_LIMIT_BYTES = 8 * 1024 * 1024;
const FULL_SHA_RE = /^[a-f0-9]{40}$/;

export interface RegistryVehicleRecord {
  vehicleId: string;
  plateNo: string;
  createdAt: string;
  licenseType?: string | null;
  vehicleForm?: string | null;
  operatingArea: string;
  supportedServiceBuckets: string[];
  dispatchableFlag: boolean;
  exclusivityApproved: boolean;
  insuranceStatus: string;
  updatedAt: string;
  supplyLifecycle: {
    contract: {
      contractId: string | null;
      lifecycleStatus: string;
      startAt: string | null;
      endAt: string | null;
      updatedAt: string | null;
    };
    insurance: {
      policyId: string | null;
      lifecycleStatus: string;
      startAt: string | null;
      endAt: string | null;
      updatedAt: string | null;
    };
    exclusivity: {
      lifecycleStatus: string;
      declarationStatus: string;
      declarationFileId: string | null;
      reviewStatus: string;
      operatorId: string | null;
      providerName: string | null;
      effectiveStart: string | null;
      effectiveEnd: string | null;
      reviewedAt: string | null;
      updatedAt: string | null;
    };
    dispatch: {
      eligible: boolean;
      blockedReasons: string[];
      evaluatedAt: string;
    };
    offboarding: Record<string, unknown> & { status: string };
    lastTrace: Record<string, unknown> | null;
  };
}

export interface RegistryContractRecord {
  contractId: string;
  vehicleId: string;
  partnerId: string;
  partnerType: string;
  contractType: string;
  operatingAreaId: string | null;
  serviceScope: string;
  startAt: string;
  endAt: string;
  status: string;
  lifecycleStatus: string;
  approvedBy: string | null;
  approvedAt: string | null;
  sourceSubmissionId?: string | null;
  supersededByContractId?: string | null;
  supersededAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegistryPolicyRecord {
  policyId: string;
  vehicleId: string;
  policyNo: string;
  insuranceType: string;
  insurerName: string;
  coverageAmount: number;
  startAt: string;
  endAt: string;
  status: string;
  lifecycleStatus: string;
  sourceSubmissionId?: string | null;
  supersededByPolicyId?: string | null;
  supersededAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegistryExclusivityRecord {
  vehicleId: string;
  declarationStatus: string;
  declarationFileId: string | null;
  reviewStatus: string;
  lifecycleStatus: string;
  reviewerId: string | null;
  reviewedAt: string | null;
  exclusiveOperatorId?: string | null;
  exclusiveProviderName: string | null;
  effectiveStart: string | null;
  effectiveEnd: string | null;
  terminationReason: string | null;
  updatedAt: string;
}

export interface RegistrySnapshot {
  capturedAt: string;
  vehicles: RegistryVehicleRecord[];
  contracts: RegistryContractRecord[];
  policies: RegistryPolicyRecord[];
  exclusivities: RegistryExclusivityRecord[];
}

export interface DemoOnlySnapshot {
  capturedAt: string;
  vehicles: RegistryVehicleRecord[];
  contracts: RegistryContractRecord[];
  policies: RegistryPolicyRecord[];
  exclusivities: RegistryExclusivityRecord[];
}

export interface OtherYearEndExpiringFinding {
  entityType: "contract" | "policy" | "exclusivity";
  vehicleRef: string;
  recordRef: string;
  status: string;
  lifecycleStatus: string;
  expiryAt: string;
}

export interface PreflightReport {
  ok: boolean;
  mismatches: string[];
  otherYearEndExpiringFindings: OtherYearEndExpiringFinding[];
  totalInventoryCounts: {
    vehicles: number;
    contracts: number;
    policies: number;
    exclusivities: number;
  };
  nonTargetCounts: {
    vehicles: number;
    contracts: number;
    policies: number;
    exclusivities: number;
  };
}

export type ItemActionStatus =
  | "renewed"
  | "skipped_already_target"
  | "dry_run_would_renew"
  | "failed"
  | "not_attempted";

export type RenewalStepName =
  | "contract_activate"
  | "policy_activate"
  | "exclusivity_submit_review"
  | "exclusivity_step_up_proof"
  | "exclusivity_approve"
  | "vehicle_readback";

export interface VehicleRenewalResult {
  vehicleId: string;
  contractId: string;
  policyId: string;
  status:
    | "completed"
    | "skipped"
    | "dry_run_would_renew"
    | "dry_run_already_target"
    | "failed"
    | "untouched";
  contract: {
    action: ItemActionStatus;
    beforeEndAt: string | null;
    afterEndAt: string | null;
    fieldsPreserved: boolean | null;
  };
  policy: {
    action: ItemActionStatus;
    beforeEndAt: string | null;
    afterEndAt: string | null;
    fieldsPreserved: boolean | null;
  };
  exclusivity: {
    action: ItemActionStatus;
    beforeEffectiveEnd: string | null;
    afterEffectiveEnd: string | null;
    fieldsPreserved: boolean | null;
  };
  transientlyPendingReview: boolean;
  failedStep: RenewalStepName | null;
  readbackVerified: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface RenewalFailureDetail {
  code: string;
  vehicleId: string | null;
  step: RenewalStepName | "preflight" | "auth" | "runtime" | "postcheck";
  message: string;
  transientlyPendingReview: boolean;
}

export interface NonTargetDigestSummary {
  counts: {
    vehicles: number;
    contracts: number;
    policies: number;
    exclusivities: number;
  };
  digests: {
    vehiclesSha256: string;
    contractsSha256: string;
    policiesSha256: string;
    exclusivitiesSha256: string;
  };
}

export interface RenewalReceipt {
  schemaVersion: "demo-supply-renewal-receipt/v1";
  taskId: "DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226";
  mode: RenewalMode;
  targetExpiryIso: string;
  evaluationCheckIso: string;
  startedAt: string;
  finishedAt: string;
  status:
    | "succeeded"
    | "dry_run_ready"
    | "refused_inventory_mismatch"
    | "failed";
  runtime: {
    expectedRuntimeSha: string | null;
    observedRuntimeSha: string | null;
    observedRuntimeShas: string[];
  };
  session: {
    opened: boolean;
    revoked: boolean;
    revokeVerified: boolean;
    revokeError: string | null;
  };
  mutationCount: number;
  completedVehicles: string[];
  failedVehicleId: string | null;
  untouchedVehicles: string[];
  vehicles: VehicleRenewalResult[];
  preflight: PreflightReport | null;
  counterexamples: {
    expiredInsuranceVehicleId: string;
    expiredPolicyId: string;
    pendingExclusivityVehicleId: string;
    verifiedUnchanged: boolean | null;
  };
  nonTargetIntegrity: {
    before: NonTargetDigestSummary | null;
    after: NonTargetDigestSummary | null;
    unchanged: boolean | null;
  };
  deidentifiedSnapshots: {
    beforeDemo: DemoOnlySnapshot | null;
    afterDemo: DemoOnlySnapshot | null;
  };
  failure: RenewalFailureDetail | null;
}

export class RenewalStopError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly vehicleId: string | null = null,
    readonly step: RenewalFailureDetail["step"] = "runtime",
  ) {
    super(message);
    this.name = "RenewalStopError";
  }
}

export class SecretGuard {
  private readonly secrets = new Set<string>();

  constructor(private readonly emitMask: (value: string) => void = () => {}) {}

  add(value: string | null | undefined): string {
    if (typeof value !== "string" || value.length === 0) return "";
    if (!this.secrets.has(value)) {
      this.secrets.add(value);
      this.emitMask(value);
    }
    return value;
  }

  findLeak(text: string): string | null {
    for (const secret of this.secrets) {
      if (secret.length >= 6 && text.includes(secret)) {
        return "TRACKED_SECRET_PRESENT";
      }
    }
    if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(text)) {
      return "JWT_PATTERN_PRESENT";
    }
    if (/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(text)) {
      return "BEARER_TOKEN_PRESENT";
    }
    return null;
  }
}

export function assertNoLeakedSecrets(
  serialized: string,
  guard: SecretGuard,
): void {
  const leak = guard.findLeak(serialized);
  if (leak) {
    throw new RenewalStopError(
      "RECEIPT_SECRET_LEAK_BLOCKED",
      `Refusing to emit receipt: ${leak}`,
      null,
      "postcheck",
    );
  }
}

export function deidentifyId(rawId: string): string {
  if (/^veh-(?:av-)?demo-[0-9]+$/.test(rawId)) return rawId;
  if (/^(?:contract|policy)-(?:av-)?demo-[0-9]+$/.test(rawId)) return rawId;
  const digest = createHash("sha256").update(rawId).digest("hex").slice(0, 12);
  return `sha256:${digest}`;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortValue(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableSortValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function sha256Json(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stableSortValue(value)))
    .digest("hex");
}

function normalizeVehicleForDigest(
  vehicle: RegistryVehicleRecord,
): Record<string, unknown> {
  return {
    ...vehicle,
    supportedServiceBuckets: [...vehicle.supportedServiceBuckets],
    supplyLifecycle: {
      ...vehicle.supplyLifecycle,
      dispatch: {
        ...vehicle.supplyLifecycle.dispatch,
        evaluatedAt: "__VOLATILE_EVALUATED_AT__",
      },
    },
  };
}

export function computeNonTargetDigests(
  snapshot: RegistrySnapshot,
): NonTargetDigestSummary {
  const vehicles = snapshot.vehicles
    .filter((v) => !KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(v.vehicleId))
    .map(normalizeVehicleForDigest)
    .sort((a, b) => String(a.vehicleId).localeCompare(String(b.vehicleId)));
  const contracts = snapshot.contracts
    .filter((c) => !KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(c.vehicleId))
    .sort((a, b) => a.contractId.localeCompare(b.contractId));
  const policies = snapshot.policies
    .filter((p) => !KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(p.vehicleId))
    .sort((a, b) => a.policyId.localeCompare(b.policyId));
  const exclusivities = snapshot.exclusivities
    .filter((e) => !KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(e.vehicleId))
    .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));

  return {
    counts: {
      vehicles: vehicles.length,
      contracts: contracts.length,
      policies: policies.length,
      exclusivities: exclusivities.length,
    },
    digests: {
      vehiclesSha256: sha256Json(vehicles),
      contractsSha256: sha256Json(contracts),
      policiesSha256: sha256Json(policies),
      exclusivitiesSha256: sha256Json(exclusivities),
    },
  };
}

export function extractDemoOnlySnapshot(
  snapshot: RegistrySnapshot,
): DemoOnlySnapshot {
  return {
    capturedAt: snapshot.capturedAt,
    vehicles: snapshot.vehicles
      .filter((v) => KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(v.vehicleId))
      .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId)),
    contracts: snapshot.contracts
      .filter((c) => KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(c.vehicleId))
      .sort((a, b) => a.contractId.localeCompare(b.contractId)),
    policies: snapshot.policies
      .filter((p) => KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(p.vehicleId))
      .sort((a, b) => a.policyId.localeCompare(b.policyId)),
    exclusivities: snapshot.exclusivities
      .filter((e) => KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(e.vehicleId))
      .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId)),
  };
}

export function assertTargetContractAllowed(
  vehicleId: string,
  contractId: string,
): TargetDemoVehicleSpec {
  const spec = TARGET_BY_VEHICLE_ID.get(vehicleId);
  if (!spec || spec.expectedContractId !== contractId) {
    throw new RenewalStopError(
      "ALLOWLIST_CONTRACT_REFUSED",
      `Refusing contract mutation outside allowlist: vehicle=${deidentifyId(vehicleId)} contract=${deidentifyId(contractId)}`,
      vehicleId,
      "contract_activate",
    );
  }
  return spec;
}

export function assertTargetPolicyAllowed(
  vehicleId: string,
  policyId: string,
): TargetDemoVehicleSpec {
  const spec = TARGET_BY_VEHICLE_ID.get(vehicleId);
  if (!spec || spec.expectedPolicyId !== policyId) {
    throw new RenewalStopError(
      "ALLOWLIST_POLICY_REFUSED",
      `Refusing policy mutation outside allowlist: vehicle=${deidentifyId(vehicleId)} policy=${deidentifyId(policyId)}`,
      vehicleId,
      "policy_activate",
    );
  }
  return spec;
}

export function assertTargetExclusivityAllowed(
  vehicleId: string,
): TargetDemoVehicleSpec {
  const spec = TARGET_BY_VEHICLE_ID.get(vehicleId);
  if (!spec) {
    throw new RenewalStopError(
      "ALLOWLIST_EXCLUSIVITY_REFUSED",
      `Refusing exclusivity mutation outside allowlist: vehicle=${deidentifyId(vehicleId)}`,
      vehicleId,
      "exclusivity_submit_review",
    );
  }
  return spec;
}

function isValidIsoTimestamp(
  value: string | null | undefined,
): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isAllowedPreOrTargetExpiry(value: string | null | undefined): boolean {
  if (!isValidIsoTimestamp(value)) return false;
  if (value === TARGET_EXPIRY_ISO) return true;
  return Date.parse(value) === Date.parse(EXPECTED_PRE_EXPIRY_ISO);
}

export function validatePreExecutionInventory(
  snapshot: RegistrySnapshot,
): PreflightReport {
  const mismatches: string[] = [];
  const targetMs = Date.parse(TARGET_EXPIRY_ISO);
  const expectedPreMs = Date.parse(EXPECTED_PRE_EXPIRY_ISO);

  for (const spec of TARGET_DEMO_VEHICLES) {
    const vehicles = snapshot.vehicles.filter(
      (v) => v.vehicleId === spec.vehicleId,
    );
    if (vehicles.length !== 1) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: expected 1 record, found ${vehicles.length}`,
      );
      continue;
    }
    const vehicle = vehicles[0]!;
    if (vehicle.supplyLifecycle?.offboarding?.status !== "none") {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: offboarding status is ${String(vehicle.supplyLifecycle?.offboarding?.status)}`,
      );
    }
    if (vehicle.dispatchableFlag !== true) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: dispatchableFlag is ${String(vehicle.dispatchableFlag)}`,
      );
    }

    const vehicleContracts = snapshot.contracts.filter(
      (c) => c.vehicleId === spec.vehicleId,
    );
    const activeNonSupersededContracts = vehicleContracts.filter(
      (c) => c.status !== "terminated" && !c.supersededByContractId,
    );
    const expectedContract = vehicleContracts.find(
      (c) => c.contractId === spec.expectedContractId,
    );
    if (!expectedContract) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: missing expected contract ${spec.expectedContractId}`,
      );
    } else {
      if (expectedContract.vehicleId !== spec.vehicleId) {
        mismatches.push(
          `contract ${spec.expectedContractId}: vehicleId mismatch`,
        );
      }
      if (expectedContract.status !== "active") {
        mismatches.push(
          `contract ${spec.expectedContractId}: expected status=active, got ${expectedContract.status}`,
        );
      }
      if (expectedContract.lifecycleStatus !== "active") {
        mismatches.push(
          `contract ${spec.expectedContractId}: expected lifecycleStatus=active, got ${expectedContract.lifecycleStatus}`,
        );
      }
      if (expectedContract.supersededByContractId) {
        mismatches.push(
          `contract ${spec.expectedContractId}: already superseded`,
        );
      }
      if (!isAllowedPreOrTargetExpiry(expectedContract.endAt)) {
        mismatches.push(
          `contract ${spec.expectedContractId}: unexpected endAt=${expectedContract.endAt}`,
        );
      }
      if (
        !isValidIsoTimestamp(expectedContract.startAt) ||
        Date.parse(expectedContract.startAt) >= targetMs
      ) {
        mismatches.push(
          `contract ${spec.expectedContractId}: invalid startAt=${expectedContract.startAt}`,
        );
      }
    }
    if (
      activeNonSupersededContracts.length !== 1 ||
      activeNonSupersededContracts[0]?.contractId !== spec.expectedContractId
    ) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: expected exactly 1 non-terminated non-superseded contract (${spec.expectedContractId}), found ${activeNonSupersededContracts.length}`,
      );
    }

    const vehiclePolicies = snapshot.policies.filter(
      (p) => p.vehicleId === spec.vehicleId,
    );
    const activeNonSupersededPolicies = vehiclePolicies.filter(
      (p) => p.status !== "cancelled" && !p.supersededByPolicyId,
    );
    const expectedPolicy = vehiclePolicies.find(
      (p) => p.policyId === spec.expectedPolicyId,
    );
    if (!expectedPolicy) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: missing expected policy ${spec.expectedPolicyId}`,
      );
    } else {
      if (expectedPolicy.vehicleId !== spec.vehicleId) {
        mismatches.push(`policy ${spec.expectedPolicyId}: vehicleId mismatch`);
      }
      if (expectedPolicy.status !== "active") {
        mismatches.push(
          `policy ${spec.expectedPolicyId}: expected status=active, got ${expectedPolicy.status}`,
        );
      }
      if (expectedPolicy.lifecycleStatus !== "active") {
        mismatches.push(
          `policy ${spec.expectedPolicyId}: expected lifecycleStatus=active, got ${expectedPolicy.lifecycleStatus}`,
        );
      }
      if (expectedPolicy.supersededByPolicyId) {
        mismatches.push(`policy ${spec.expectedPolicyId}: already superseded`);
      }
      if (!isAllowedPreOrTargetExpiry(expectedPolicy.endAt)) {
        mismatches.push(
          `policy ${spec.expectedPolicyId}: unexpected endAt=${expectedPolicy.endAt}`,
        );
      }
      if (
        !isValidIsoTimestamp(expectedPolicy.startAt) ||
        Date.parse(expectedPolicy.startAt) >= targetMs
      ) {
        mismatches.push(
          `policy ${spec.expectedPolicyId}: invalid startAt=${expectedPolicy.startAt}`,
        );
      }
    }
    if (
      activeNonSupersededPolicies.length !== 1 ||
      activeNonSupersededPolicies[0]?.policyId !== spec.expectedPolicyId
    ) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: expected exactly 1 non-cancelled non-superseded policy (${spec.expectedPolicyId}), found ${activeNonSupersededPolicies.length}`,
      );
    }

    const vehicleExclusivities = snapshot.exclusivities.filter(
      (e) => e.vehicleId === spec.vehicleId,
    );
    if (vehicleExclusivities.length !== 1) {
      mismatches.push(
        `target vehicle ${spec.vehicleId}: expected 1 exclusivity record, found ${vehicleExclusivities.length}`,
      );
    } else {
      const exclusivity = vehicleExclusivities[0]!;
      if (exclusivity.declarationStatus !== "submitted") {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: expected declarationStatus=submitted, got ${exclusivity.declarationStatus}`,
        );
      }
      if (exclusivity.reviewStatus !== "approved") {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: expected reviewStatus=approved, got ${exclusivity.reviewStatus}`,
        );
      }
      if (exclusivity.lifecycleStatus !== "active") {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: expected lifecycleStatus=active, got ${exclusivity.lifecycleStatus}`,
        );
      }
      if (exclusivity.terminationReason !== null) {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: terminationReason must be null`,
        );
      }
      if (
        typeof exclusivity.exclusiveOperatorId !== "string" ||
        exclusivity.exclusiveOperatorId.trim().length === 0
      ) {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: exclusiveOperatorId is missing`,
        );
      }
      if (!isAllowedPreOrTargetExpiry(exclusivity.effectiveEnd)) {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: unexpected effectiveEnd=${String(exclusivity.effectiveEnd)}`,
        );
      }
      if (
        !isValidIsoTimestamp(exclusivity.effectiveStart) ||
        Date.parse(exclusivity.effectiveStart) >= targetMs
      ) {
        mismatches.push(
          `exclusivity ${spec.vehicleId}: invalid effectiveStart=${String(exclusivity.effectiveStart)}`,
        );
      }
    }
  }

  // Counterexample 1: veh-demo-003 expired insurance
  const veh003List = snapshot.vehicles.filter(
    (v) => v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId,
  );
  if (veh003List.length !== 1) {
    mismatches.push(
      `counterexample ${IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId}: expected 1 vehicle, found ${veh003List.length}`,
    );
  } else {
    const veh003 = veh003List[0]!;
    if (veh003.insuranceStatus !== "expired") {
      mismatches.push(
        `counterexample veh-demo-003: expected insuranceStatus=expired, got ${veh003.insuranceStatus}`,
      );
    }
    if (veh003.supplyLifecycle?.insurance?.lifecycleStatus !== "expired") {
      mismatches.push(
        `counterexample veh-demo-003: expected supplyLifecycle.insurance.lifecycleStatus=expired, got ${String(veh003.supplyLifecycle?.insurance?.lifecycleStatus)}`,
      );
    }
    if (veh003.supplyLifecycle?.dispatch?.eligible !== false) {
      mismatches.push(
        "counterexample veh-demo-003: expected dispatch.eligible=false",
      );
    }
    if (
      !veh003.supplyLifecycle?.dispatch?.blockedReasons?.includes(
        "insurance_expired",
      )
    ) {
      mismatches.push(
        "counterexample veh-demo-003: blockedReasons must include insurance_expired",
      );
    }
  }

  const pol002 = snapshot.policies.find(
    (p) => p.policyId === IMMUTABLE_COUNTEREXAMPLES.expiredPolicyId,
  );
  if (!pol002) {
    mismatches.push(
      `counterexample policy ${IMMUTABLE_COUNTEREXAMPLES.expiredPolicyId}: missing`,
    );
  } else {
    if (
      pol002.vehicleId !== IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId
    ) {
      mismatches.push(
        "counterexample policy-demo-002: vehicleId is not veh-demo-003",
      );
    }
    if (pol002.status !== "expired" || pol002.lifecycleStatus !== "expired") {
      mismatches.push(
        `counterexample policy-demo-002: expected expired/expired, got ${pol002.status}/${pol002.lifecycleStatus}`,
      );
    }
    if (
      !isValidIsoTimestamp(pol002.endAt) ||
      Date.parse(pol002.endAt) >= expectedPreMs
    ) {
      mismatches.push(
        `counterexample policy-demo-002: expected endAt before ${EXPECTED_PRE_EXPIRY_ISO}, got ${pol002.endAt}`,
      );
    }
  }
  const activePoliciesFor003 = snapshot.policies.filter(
    (p) =>
      p.vehicleId === IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId &&
      p.lifecycleStatus === "active",
  );
  if (activePoliciesFor003.length > 0) {
    mismatches.push(
      `counterexample veh-demo-003: must have no active policy, found ${activePoliciesFor003.length}`,
    );
  }

  // Counterexample 2: veh-demo-002 pending exclusivity
  const veh002List = snapshot.vehicles.filter(
    (v) =>
      v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  if (veh002List.length !== 1) {
    mismatches.push(
      `counterexample ${IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId}: expected 1 vehicle, found ${veh002List.length}`,
    );
  } else {
    const veh002 = veh002List[0]!;
    if (veh002.exclusivityApproved !== false) {
      mismatches.push(
        `counterexample veh-demo-002: expected exclusivityApproved=false, got ${String(veh002.exclusivityApproved)}`,
      );
    }
    if (
      veh002.supplyLifecycle?.exclusivity?.lifecycleStatus !== "pending_review"
    ) {
      mismatches.push(
        `counterexample veh-demo-002: expected supplyLifecycle.exclusivity.lifecycleStatus=pending_review, got ${String(veh002.supplyLifecycle?.exclusivity?.lifecycleStatus)}`,
      );
    }
    if (veh002.supplyLifecycle?.dispatch?.eligible !== false) {
      mismatches.push(
        "counterexample veh-demo-002: expected dispatch.eligible=false",
      );
    }
    if (
      !veh002.supplyLifecycle?.dispatch?.blockedReasons?.includes(
        "exclusivity_pending_review",
      )
    ) {
      mismatches.push(
        "counterexample veh-demo-002: blockedReasons must include exclusivity_pending_review",
      );
    }
  }
  const excl002List = snapshot.exclusivities.filter(
    (e) =>
      e.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  if (excl002List.length !== 1) {
    mismatches.push(
      `counterexample veh-demo-002: expected 1 exclusivity, found ${excl002List.length}`,
    );
  } else {
    const excl002 = excl002List[0]!;
    if (
      excl002.reviewStatus !== "pending" ||
      excl002.lifecycleStatus !== "pending_review"
    ) {
      mismatches.push(
        `counterexample veh-demo-002 exclusivity: expected pending/pending_review, got ${excl002.reviewStatus}/${excl002.lifecycleStatus}`,
      );
    }
  }

  // Scan non-inventory records expiring on/before YEAR_END_CUTOFF_MS (report only, never mutate)
  const otherYearEndExpiringFindings: OtherYearEndExpiringFinding[] = [];
  for (const contract of snapshot.contracts) {
    if (KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(contract.vehicleId)) continue;
    if (contract.status === "terminated") continue;
    if (
      isValidIsoTimestamp(contract.endAt) &&
      Date.parse(contract.endAt) <= YEAR_END_CUTOFF_MS
    ) {
      otherYearEndExpiringFindings.push({
        entityType: "contract",
        vehicleRef: deidentifyId(contract.vehicleId),
        recordRef: deidentifyId(contract.contractId),
        status: contract.status,
        lifecycleStatus: contract.lifecycleStatus,
        expiryAt: contract.endAt,
      });
    }
  }
  for (const policy of snapshot.policies) {
    if (KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(policy.vehicleId)) continue;
    if (policy.status === "cancelled") continue;
    if (
      isValidIsoTimestamp(policy.endAt) &&
      Date.parse(policy.endAt) <= YEAR_END_CUTOFF_MS
    ) {
      otherYearEndExpiringFindings.push({
        entityType: "policy",
        vehicleRef: deidentifyId(policy.vehicleId),
        recordRef: deidentifyId(policy.policyId),
        status: policy.status,
        lifecycleStatus: policy.lifecycleStatus,
        expiryAt: policy.endAt,
      });
    }
  }
  for (const exclusivity of snapshot.exclusivities) {
    if (KNOWN_DEMO_INVENTORY_VEHICLE_IDS.has(exclusivity.vehicleId)) continue;
    if (
      isValidIsoTimestamp(exclusivity.effectiveEnd) &&
      Date.parse(exclusivity.effectiveEnd) <= YEAR_END_CUTOFF_MS
    ) {
      otherYearEndExpiringFindings.push({
        entityType: "exclusivity",
        vehicleRef: deidentifyId(exclusivity.vehicleId),
        recordRef: deidentifyId(exclusivity.vehicleId),
        status: exclusivity.reviewStatus,
        lifecycleStatus: exclusivity.lifecycleStatus,
        expiryAt: exclusivity.effectiveEnd,
      });
    }
  }

  otherYearEndExpiringFindings.sort((a, b) =>
    `${a.entityType}:${a.vehicleRef}:${a.recordRef}`.localeCompare(
      `${b.entityType}:${b.vehicleRef}:${b.recordRef}`,
    ),
  );

  const nonTarget = computeNonTargetDigests(snapshot);

  return {
    ok: mismatches.length === 0,
    mismatches,
    otherYearEndExpiringFindings,
    totalInventoryCounts: {
      vehicles: snapshot.vehicles.length,
      contracts: snapshot.contracts.length,
      policies: snapshot.policies.length,
      exclusivities: snapshot.exclusivities.length,
    },
    nonTargetCounts: nonTarget.counts,
  };
}

function omitKeys<T extends object>(
  record: T,
  keys: readonly string[],
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!keys.includes(key)) {
      copy[key] = value;
    }
  }
  return copy;
}

function verifyContractPreserved(
  before: RegistryContractRecord,
  after: RegistryContractRecord,
): boolean {
  return (
    after.endAt === TARGET_EXPIRY_ISO &&
    after.status === "active" &&
    after.lifecycleStatus === "active" &&
    isDeepStrictEqual(
      omitKeys(before, ["endAt", "approvedAt", "updatedAt"]),
      omitKeys(after, ["endAt", "approvedAt", "updatedAt"]),
    )
  );
}

function verifyPolicyPreserved(
  before: RegistryPolicyRecord,
  after: RegistryPolicyRecord,
): boolean {
  return (
    after.endAt === TARGET_EXPIRY_ISO &&
    after.status === "active" &&
    after.lifecycleStatus === "active" &&
    isDeepStrictEqual(
      omitKeys(before, ["endAt", "updatedAt"]),
      omitKeys(after, ["endAt", "updatedAt"]),
    )
  );
}

function verifyExclusivityPreserved(
  before: RegistryExclusivityRecord,
  after: RegistryExclusivityRecord,
): boolean {
  return (
    after.effectiveEnd === TARGET_EXPIRY_ISO &&
    after.reviewStatus === "approved" &&
    after.lifecycleStatus === "active" &&
    isDeepStrictEqual(
      omitKeys(before, ["effectiveEnd", "reviewedAt", "updatedAt"]),
      omitKeys(after, ["effectiveEnd", "reviewedAt", "updatedAt"]),
    )
  );
}

function verifyVehiclePreserved(
  before: RegistryVehicleRecord,
  after: RegistryVehicleRecord,
): boolean {
  return (
    after.dispatchableFlag === true &&
    after.exclusivityApproved === true &&
    after.insuranceStatus === "valid" &&
    after.supplyLifecycle.dispatch.eligible === true &&
    after.supplyLifecycle.dispatch.blockedReasons.length === 0 &&
    after.plateNo === before.plateNo &&
    (after.licenseType ?? null) === (before.licenseType ?? null) &&
    (after.vehicleForm ?? null) === (before.vehicleForm ?? null) &&
    after.operatingArea === before.operatingArea &&
    isDeepStrictEqual(
      after.supportedServiceBuckets,
      before.supportedServiceBuckets,
    ) &&
    after.createdAt === before.createdAt
  );
}

function verifyCounterexamplesUnchanged(
  before: RegistrySnapshot,
  after: RegistrySnapshot,
): boolean {
  const veh003Before = before.vehicles.find(
    (v) => v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId,
  );
  const veh003After = after.vehicles.find(
    (v) => v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId,
  );
  const pol002Before = before.policies.find(
    (p) => p.policyId === IMMUTABLE_COUNTEREXAMPLES.expiredPolicyId,
  );
  const pol002After = after.policies.find(
    (p) => p.policyId === IMMUTABLE_COUNTEREXAMPLES.expiredPolicyId,
  );
  const veh002Before = before.vehicles.find(
    (v) =>
      v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  const veh002After = after.vehicles.find(
    (v) =>
      v.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  const excl002Before = before.exclusivities.find(
    (e) =>
      e.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  const excl002After = after.exclusivities.find(
    (e) =>
      e.vehicleId === IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
  );
  if (
    !veh003Before ||
    !veh003After ||
    !pol002Before ||
    !pol002After ||
    !veh002Before ||
    !veh002After ||
    !excl002Before ||
    !excl002After
  ) {
    return false;
  }

  return (
    isDeepStrictEqual(
      normalizeVehicleForDigest(veh003Before),
      normalizeVehicleForDigest(veh003After),
    ) &&
    isDeepStrictEqual(pol002Before, pol002After) &&
    isDeepStrictEqual(
      normalizeVehicleForDigest(veh002Before),
      normalizeVehicleForDigest(veh002After),
    ) &&
    isDeepStrictEqual(excl002Before, excl002After)
  );
}

function validateOrigin(
  rawOrigin: string,
  label: string,
  allowLocalHttp: boolean,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new RenewalStopError(
      "INVALID_ORIGIN",
      `${label} is not a valid URL`,
      null,
      "auth",
    );
  }
  const isLocal =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (
    parsed.protocol !== "https:" &&
    !(allowLocalHttp && parsed.protocol === "http:" && isLocal)
  ) {
    throw new RenewalStopError(
      "INVALID_ORIGIN",
      `${label} must use https://`,
      null,
      "auth",
    );
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new RenewalStopError(
      "INVALID_ORIGIN",
      `${label} must be an origin without path`,
      null,
      "auth",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new RenewalStopError(
      "INVALID_ORIGIN",
      `${label} must not include query or fragment`,
      null,
      "auth",
    );
  }
  return parsed.origin;
}

export interface RunDemoSupplyRenewalOptions {
  mode: RenewalMode;
  apiOrigin: string;
  adminOrigin: string;
  apiIdToken: string;
  adminIdToken: string;
  expectedRuntimeSha?: string | null;
  fetcher?: typeof fetch;
  now?: () => Date;
  allowLocalHttp?: boolean;
  emitMask?: (value: string) => void;
  timeoutMs?: number;
}

interface HttpCallOptions {
  method?: "GET" | "POST";
  role: "api" | "admin";
  path: string;
  body?: unknown;
  bearer?: string;
  headers?: Record<string, string>;
  expect?: readonly number[];
  checkRuntimeSha?: boolean;
  vehicleId?: string | null;
  step?: RenewalFailureDetail["step"];
}

interface HttpCallReply {
  status: number;
  data: Record<string, unknown>;
}

export async function runDemoSupplyRenewal(
  options: RunDemoSupplyRenewalOptions,
): Promise<RenewalReceipt> {
  const nowFn = options.now ?? (() => new Date());
  const startedAt = nowFn().toISOString();
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const secrets = new SecretGuard(options.emitMask);
  const expectedRuntimeSha = options.expectedRuntimeSha?.trim() || null;

  const observedRuntimeShas = new Set<string>();
  let observedRuntimeSha: string | null = null;
  let mutationCount = 0;
  let sessionToken: string | null = null;
  let sessionId: string | null = null;
  let sessionOpened = false;
  let sessionRevoked = false;
  let sessionRevokeVerified = false;
  let sessionRevokeError: string | null = null;
  let beforeSnapshot: RegistrySnapshot | null = null;
  let afterSnapshot: RegistrySnapshot | null = null;
  let preflight: PreflightReport | null = null;
  let failure: RenewalFailureDetail | null = null;
  let activeVehicleId: string | null = null;
  let activeStep: RenewalFailureDetail["step"] = "auth";

  const vehicleResults: VehicleRenewalResult[] = TARGET_DEMO_VEHICLES.map(
    (spec) => ({
      vehicleId: spec.vehicleId,
      contractId: spec.expectedContractId,
      policyId: spec.expectedPolicyId,
      status: "untouched",
      contract: {
        action: "not_attempted",
        beforeEndAt: null,
        afterEndAt: null,
        fieldsPreserved: null,
      },
      policy: {
        action: "not_attempted",
        beforeEndAt: null,
        afterEndAt: null,
        fieldsPreserved: null,
      },
      exclusivity: {
        action: "not_attempted",
        beforeEffectiveEnd: null,
        afterEffectiveEnd: null,
        fieldsPreserved: null,
      },
      transientlyPendingReview: false,
      failedStep: null,
      readbackVerified: false,
      errorCode: null,
      errorMessage: null,
    }),
  );

  let validatedApiOrigin = "";
  let validatedAdminOrigin = "";

  const assertRuntimeHeader = (
    headerSha: string | null,
    step: RenewalFailureDetail["step"],
    vehicleId: string | null,
    isOk: boolean,
  ): void => {
    if (!headerSha && !isOk) return;
    if (!headerSha) {
      if (expectedRuntimeSha !== null) {
        throw new RenewalStopError(
          "RUNTIME_SHA_MISSING",
          "Response omitted x-drts-candidate-sha header",
          vehicleId,
          step,
        );
      }
      return;
    }
    observedRuntimeShas.add(headerSha);
    if (expectedRuntimeSha !== null && headerSha !== expectedRuntimeSha) {
      throw new RenewalStopError(
        "RUNTIME_SHA_CHANGED",
        `Expected runtime SHA ${expectedRuntimeSha}, observed ${headerSha}`,
        vehicleId,
        step,
      );
    }
    if (observedRuntimeSha === null) {
      observedRuntimeSha = headerSha;
    } else if (observedRuntimeSha !== headerSha) {
      throw new RenewalStopError(
        "RUNTIME_SHA_CHANGED",
        `Runtime SHA changed mid-run from ${observedRuntimeSha} to ${headerSha}`,
        vehicleId,
        step,
      );
    }
  };

  const callJson = async (call: HttpCallOptions): Promise<HttpCallReply> => {
    const method = call.method ?? "GET";
    const origin =
      call.role === "api" ? validatedApiOrigin : validatedAdminOrigin;
    const target = new URL(call.path, origin);
    if (target.origin !== origin) {
      throw new RenewalStopError(
        "FOREIGN_ORIGIN_REFUSED",
        `Refusing request outside ${call.role} origin`,
        call.vehicleId ?? null,
        call.step ?? "runtime",
      );
    }
    const idToken =
      call.role === "api" ? options.apiIdToken : options.adminIdToken;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Serverless-Authorization": `Bearer ${idToken}`,
      ...(call.bearer ? { Authorization: `Bearer ${call.bearer}` } : {}),
      ...call.headers,
    };

    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await fetcher(target, {
        method,
        redirect: "manual",
        signal,
        headers,
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      });
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new RenewalStopError(
        signal.aborted ? "REQUEST_TIMEOUT" : "REQUEST_FAILED",
        `HTTP ${method} ${call.path.split("?", 1)[0]} failed`,
        call.vehicleId ?? null,
        call.step ?? "runtime",
      );
    }

    if (call.checkRuntimeSha !== false && call.role === "api") {
      assertRuntimeHeader(
        response.headers.get("x-drts-candidate-sha"),
        call.step ?? "runtime",
        call.vehicleId ?? null,
        response.ok,
      );
    }

    if (bytes.length > RESPONSE_LIMIT_BYTES) {
      throw new RenewalStopError(
        "RESPONSE_TOO_LARGE",
        `Response exceeded ${RESPONSE_LIMIT_BYTES} bytes`,
        call.vehicleId ?? null,
        call.step ?? "runtime",
      );
    }

    let wire: Record<string, unknown> | null = null;
    if (bytes.length > 0) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          wire = parsed as Record<string, unknown>;
        }
      } catch {
        wire = null;
      }
    }

    const expected = call.expect ?? (method === "POST" ? [200, 201] : [200]);
    if (!expected.includes(response.status)) {
      const apiErr = wire?.error as Record<string, unknown> | undefined;
      const apiCode =
        typeof apiErr?.code === "string" &&
        /^[A-Z0-9_]{3,80}$/.test(apiErr.code)
          ? apiErr.code
          : null;
      throw new RenewalStopError(
        "REQUEST_REFUSED",
        `HTTP ${response.status} on ${method} ${call.path}${apiCode ? ` (${apiCode})` : ""}`,
        call.vehicleId ?? null,
        call.step ?? "runtime",
      );
    }

    const unwrapped =
      wire &&
      wire.data &&
      typeof wire.data === "object" &&
      !Array.isArray(wire.data)
        ? (wire.data as Record<string, unknown>)
        : (wire ?? {});

    return {
      status: response.status,
      data: unwrapped,
    };
  };

  const readItems = async <T>(
    path: string,
    vehicleId: string | null,
    step: RenewalFailureDetail["step"],
  ): Promise<T[]> => {
    const reply = await callJson({
      role: "api",
      path,
      ...(sessionToken ? { bearer: sessionToken } : {}),
      vehicleId,
      step,
    });
    const items = reply.data.items;
    if (!Array.isArray(items)) {
      throw new RenewalStopError(
        "INVALID_READBACK_SHAPE",
        `Expected items array from GET ${path}`,
        vehicleId,
        step,
      );
    }
    return items as T[];
  };

  const readSnapshot = async (
    vehicleId: string | null,
    step: RenewalFailureDetail["step"],
  ): Promise<RegistrySnapshot> => {
    const [vehicles, contracts, policies, exclusivities] = await Promise.all([
      readItems<RegistryVehicleRecord>(
        "/api/regulatory-registry/vehicles",
        vehicleId,
        step,
      ),
      readItems<RegistryContractRecord>(
        "/api/regulatory-registry/contracts",
        vehicleId,
        step,
      ),
      readItems<RegistryPolicyRecord>(
        "/api/regulatory-registry/policies",
        vehicleId,
        step,
      ),
      readItems<RegistryExclusivityRecord>(
        "/api/regulatory-registry/exclusivities",
        vehicleId,
        step,
      ),
    ]);
    return {
      capturedAt: nowFn().toISOString(),
      vehicles,
      contracts,
      policies,
      exclusivities,
    };
  };

  let receiptStatus: RenewalReceipt["status"] = "failed";

  try {
    if (options.mode !== "dry-run" && options.mode !== "apply") {
      throw new RenewalStopError(
        "INVALID_MODE",
        `Unsupported mode: ${String(options.mode)}`,
        null,
        "preflight",
      );
    }
    if (expectedRuntimeSha !== null && !FULL_SHA_RE.test(expectedRuntimeSha)) {
      throw new RenewalStopError(
        "INVALID_RUNTIME_SHA",
        "expectedRuntimeSha must be a 40-char lowercase hex SHA",
        null,
        "runtime",
      );
    }
    secrets.add(options.apiIdToken);
    secrets.add(options.adminIdToken);
    if (!options.apiIdToken || !options.adminIdToken) {
      throw new RenewalStopError(
        "MISSING_ID_TOKEN",
        "Both apiIdToken and adminIdToken are required",
        null,
        "auth",
      );
    }
    validatedApiOrigin = validateOrigin(
      options.apiOrigin,
      "apiOrigin",
      Boolean(options.allowLocalHttp),
    );
    validatedAdminOrigin = validateOrigin(
      options.adminOrigin,
      "adminOrigin",
      Boolean(options.allowLocalHttp),
    );

    // 1. Open and verify platform_admin session
    activeStep = "auth";
    const tokenReply = await callJson({
      role: "admin",
      method: "POST",
      path: "/control-plane-proxy/auth/token",
      body: {},
      checkRuntimeSha: false,
      step: "auth",
    });
    const issuedToken = tokenReply.data.token;
    if (typeof issuedToken !== "string" || issuedToken.length === 0) {
      throw new RenewalStopError(
        "SESSION_NOT_ISSUED",
        "Auth token exchange did not return a session token",
        null,
        "auth",
      );
    }
    sessionToken = secrets.add(issuedToken);
    sessionOpened = true;

    const sessionReply = await callJson({
      role: "api",
      path: "/api/auth/session",
      bearer: sessionToken,
      step: "auth",
    });
    const identity = sessionReply.data.identity as
      | Record<string, unknown>
      | undefined;
    if (
      sessionReply.data.active !== true ||
      identity?.realm !== "platform" ||
      identity?.actorType !== "platform_admin" ||
      typeof identity?.sessionId !== "string" ||
      identity.sessionId.length === 0
    ) {
      throw new RenewalStopError(
        "SESSION_IDENTITY_MISMATCH",
        "Issued session is not an active platform_admin session",
        null,
        "auth",
      );
    }
    sessionId = secrets.add(identity.sessionId);

    // 2. Read before snapshot and validate inventory strictly
    activeStep = "preflight";
    beforeSnapshot = await readSnapshot(null, "preflight");
    preflight = validatePreExecutionInventory(beforeSnapshot);
    if (!preflight.ok) {
      receiptStatus = "refused_inventory_mismatch";
      failure = {
        code: "INVENTORY_MISMATCH",
        vehicleId: null,
        step: "preflight",
        message: preflight.mismatches.join("; "),
        transientlyPendingReview: false,
      };
    } else {
      // 3. Process the three target vehicles sequentially
      let hadError = false;
      for (const [index, spec] of TARGET_DEMO_VEHICLES.entries()) {
        const result = vehicleResults[index]!;
        activeVehicleId = spec.vehicleId;

        const preVehicle = beforeSnapshot.vehicles.find(
          (v) => v.vehicleId === spec.vehicleId,
        )!;
        const preContract = beforeSnapshot.contracts.find(
          (c) => c.contractId === spec.expectedContractId,
        )!;
        const prePolicy = beforeSnapshot.policies.find(
          (p) => p.policyId === spec.expectedPolicyId,
        )!;
        const preExclusivity = beforeSnapshot.exclusivities.find(
          (e) => e.vehicleId === spec.vehicleId,
        )!;

        result.contract.beforeEndAt = preContract.endAt;
        result.policy.beforeEndAt = prePolicy.endAt;
        result.exclusivity.beforeEffectiveEnd = preExclusivity.effectiveEnd;

        const contractAlreadyTarget =
          preContract.endAt === TARGET_EXPIRY_ISO &&
          preContract.status === "active" &&
          preContract.lifecycleStatus === "active";
        const policyAlreadyTarget =
          prePolicy.endAt === TARGET_EXPIRY_ISO &&
          prePolicy.status === "active" &&
          prePolicy.lifecycleStatus === "active";
        const exclusivityAlreadyTarget =
          preExclusivity.effectiveEnd === TARGET_EXPIRY_ISO &&
          preExclusivity.reviewStatus === "approved" &&
          preExclusivity.lifecycleStatus === "active";

        if (options.mode === "dry-run") {
          result.contract.action = contractAlreadyTarget
            ? "skipped_already_target"
            : "dry_run_would_renew";
          result.policy.action = policyAlreadyTarget
            ? "skipped_already_target"
            : "dry_run_would_renew";
          result.exclusivity.action = exclusivityAlreadyTarget
            ? "skipped_already_target"
            : "dry_run_would_renew";
          result.status =
            contractAlreadyTarget &&
            policyAlreadyTarget &&
            exclusivityAlreadyTarget
              ? "dry_run_already_target"
              : "dry_run_would_renew";
          continue;
        }

        // Apply mode: skip cleanly if all 3 are already at target
        if (
          contractAlreadyTarget &&
          policyAlreadyTarget &&
          exclusivityAlreadyTarget
        ) {
          result.contract.action = "skipped_already_target";
          result.contract.afterEndAt = preContract.endAt;
          result.contract.fieldsPreserved = true;
          result.policy.action = "skipped_already_target";
          result.policy.afterEndAt = prePolicy.endAt;
          result.policy.fieldsPreserved = true;
          result.exclusivity.action = "skipped_already_target";
          result.exclusivity.afterEffectiveEnd = preExclusivity.effectiveEnd;
          result.exclusivity.fieldsPreserved = true;
          result.readbackVerified = true;
          result.status = "skipped";
          continue;
        }

        let currentStep: RenewalStepName = "contract_activate";
        try {
          // 3a. Contract renewal
          if (contractAlreadyTarget) {
            result.contract.action = "skipped_already_target";
          } else {
            currentStep = "contract_activate";
            activeStep = currentStep;
            assertTargetContractAllowed(spec.vehicleId, preContract.contractId);
            mutationCount += 1;
            await callJson({
              role: "api",
              method: "POST",
              path: `/api/regulatory-registry/contracts/${encodeURIComponent(preContract.contractId)}/activate`,
              bearer: sessionToken,
              body: {
                approvedBy: preContract.approvedBy,
                startAt: preContract.startAt,
                endAt: TARGET_EXPIRY_ISO,
              },
              vehicleId: spec.vehicleId,
              step: currentStep,
            });
            result.contract.action = "renewed";
          }

          // 3b. Insurance policy renewal
          if (policyAlreadyTarget) {
            result.policy.action = "skipped_already_target";
          } else {
            currentStep = "policy_activate";
            activeStep = currentStep;
            assertTargetPolicyAllowed(spec.vehicleId, prePolicy.policyId);
            mutationCount += 1;
            await callJson({
              role: "api",
              method: "POST",
              path: `/api/regulatory-registry/policies/${encodeURIComponent(prePolicy.policyId)}/activate`,
              bearer: sessionToken,
              body: {
                startAt: prePolicy.startAt,
                endAt: TARGET_EXPIRY_ISO,
              },
              vehicleId: spec.vehicleId,
              step: currentStep,
            });
            result.policy.action = "renewed";
          }

          // 3c. Exclusivity renewal (submit-review -> step-up proof -> approve)
          if (exclusivityAlreadyTarget) {
            result.exclusivity.action = "skipped_already_target";
          } else {
            currentStep = "exclusivity_submit_review";
            activeStep = currentStep;
            assertTargetExclusivityAllowed(spec.vehicleId);
            mutationCount += 1;
            await callJson({
              role: "api",
              method: "POST",
              path: `/api/regulatory-registry/exclusivities/${encodeURIComponent(spec.vehicleId)}/submit-review`,
              bearer: sessionToken,
              body: {
                declarationFileId: preExclusivity.declarationFileId,
                exclusiveOperatorId: preExclusivity.exclusiveOperatorId ?? null,
                exclusiveProviderName: preExclusivity.exclusiveProviderName,
                effectiveStart: preExclusivity.effectiveStart,
                effectiveEnd: TARGET_EXPIRY_ISO,
              },
              vehicleId: spec.vehicleId,
              step: currentStep,
            });
            result.transientlyPendingReview = true;

            currentStep = "exclusivity_step_up_proof";
            activeStep = currentStep;
            const approvePath = `/api/regulatory-registry/exclusivities/${encodeURIComponent(spec.vehicleId)}/approve`;
            const proofReply = await callJson({
              role: "api",
              method: "POST",
              path: "/api/identity/step-up-proofs",
              bearer: sessionToken,
              body: {
                method: "POST",
                path: approvePath,
              },
              vehicleId: spec.vehicleId,
              step: currentStep,
            });
            const stepUpReference = proofReply.data.stepUpReference;
            if (
              proofReply.data.required !== true ||
              proofReply.data.actionId !== EXCLUSIVITY_APPROVE_ACTION_ID ||
              typeof stepUpReference !== "string" ||
              stepUpReference.length === 0
            ) {
              throw new RenewalStopError(
                "STEP_UP_NOT_ISSUED",
                `Step-up proof did not authorize ${EXCLUSIVITY_APPROVE_ACTION_ID}`,
                spec.vehicleId,
                currentStep,
              );
            }
            secrets.add(stepUpReference);

            currentStep = "exclusivity_approve";
            activeStep = currentStep;
            assertTargetExclusivityAllowed(spec.vehicleId);
            mutationCount += 1;
            await callJson({
              role: "api",
              method: "POST",
              path: approvePath,
              bearer: sessionToken,
              headers: {
                "x-drts-step-up-reference": stepUpReference,
              },
              body: {
                reviewerId: preExclusivity.reviewerId,
                exclusiveOperatorId: preExclusivity.exclusiveOperatorId ?? null,
              },
              vehicleId: spec.vehicleId,
              step: currentStep,
            });
            result.transientlyPendingReview = false;
            result.exclusivity.action = "renewed";
          }

          // 3d. Immediate readback verification for this vehicle
          currentStep = "vehicle_readback";
          activeStep = currentStep;
          const postVehicleSnap = await readSnapshot(
            spec.vehicleId,
            currentStep,
          );
          const afterVehicle = postVehicleSnap.vehicles.find(
            (v) => v.vehicleId === spec.vehicleId,
          );
          const afterContracts = postVehicleSnap.contracts.filter(
            (c) => c.vehicleId === spec.vehicleId,
          );
          const afterContract = afterContracts.find(
            (c) => c.contractId === spec.expectedContractId,
          );
          const afterPolicies = postVehicleSnap.policies.filter(
            (p) => p.vehicleId === spec.vehicleId,
          );
          const afterPolicy = afterPolicies.find(
            (p) => p.policyId === spec.expectedPolicyId,
          );
          const afterExclusivities = postVehicleSnap.exclusivities.filter(
            (e) => e.vehicleId === spec.vehicleId,
          );
          const afterExclusivity = afterExclusivities[0];

          const preContractCount = beforeSnapshot.contracts.filter(
            (c) => c.vehicleId === spec.vehicleId,
          ).length;
          const prePolicyCount = beforeSnapshot.policies.filter(
            (p) => p.vehicleId === spec.vehicleId,
          ).length;
          const preExclusivityCount = beforeSnapshot.exclusivities.filter(
            (e) => e.vehicleId === spec.vehicleId,
          ).length;

          if (
            !afterVehicle ||
            !afterContract ||
            !afterPolicy ||
            !afterExclusivity
          ) {
            throw new RenewalStopError(
              "READBACK_RECORD_MISSING",
              `Readback missing record for ${spec.vehicleId}`,
              spec.vehicleId,
              currentStep,
            );
          }

          if (
            afterContracts.length !== preContractCount ||
            afterPolicies.length !== prePolicyCount ||
            afterExclusivities.length !== preExclusivityCount
          ) {
            throw new RenewalStopError(
              "READBACK_DUPLICATE_DETECTED",
              `Record count changed for ${spec.vehicleId}`,
              spec.vehicleId,
              currentStep,
            );
          }

          result.contract.afterEndAt = afterContract.endAt;
          result.contract.fieldsPreserved = verifyContractPreserved(
            preContract,
            afterContract,
          );
          result.policy.afterEndAt = afterPolicy.endAt;
          result.policy.fieldsPreserved = verifyPolicyPreserved(
            prePolicy,
            afterPolicy,
          );
          result.exclusivity.afterEffectiveEnd = afterExclusivity.effectiveEnd;
          result.exclusivity.fieldsPreserved = verifyExclusivityPreserved(
            preExclusivity,
            afterExclusivity,
          );

          const vehicleOk = verifyVehiclePreserved(preVehicle, afterVehicle);
          if (
            !result.contract.fieldsPreserved ||
            !result.policy.fieldsPreserved ||
            !result.exclusivity.fieldsPreserved ||
            !vehicleOk
          ) {
            throw new RenewalStopError(
              "READBACK_INVARIANT_FAILED",
              `Readback mismatch for ${spec.vehicleId}: contract=${result.contract.fieldsPreserved} policy=${result.policy.fieldsPreserved} exclusivity=${result.exclusivity.fieldsPreserved} vehicle=${vehicleOk}`,
              spec.vehicleId,
              currentStep,
            );
          }

          result.readbackVerified = true;
          result.status = "completed";
        } catch (err) {
          const stopErr =
            err instanceof RenewalStopError
              ? err
              : new RenewalStopError(
                  "UNEXPECTED_ERROR",
                  err instanceof Error ? err.message : String(err),
                  spec.vehicleId,
                  currentStep,
                );
          result.status = "failed";
          result.failedStep = currentStep;
          result.errorCode = stopErr.code;
          result.errorMessage = stopErr.message;
          if (currentStep === "contract_activate") {
            result.contract.action = "failed";
          } else if (currentStep === "policy_activate") {
            result.policy.action = "failed";
          } else if (
            currentStep === "exclusivity_submit_review" ||
            currentStep === "exclusivity_step_up_proof" ||
            currentStep === "exclusivity_approve"
          ) {
            result.exclusivity.action = "failed";
          }
          failure = {
            code: stopErr.code,
            vehicleId: spec.vehicleId,
            step: currentStep,
            message: stopErr.message,
            transientlyPendingReview: result.transientlyPendingReview,
          };
          hadError = true;
          break;
        }
      }

      activeVehicleId = null;

      // 4. Final readback snapshot (best-effort on failure)
      if (hadError) {
        try {
          afterSnapshot = await readSnapshot(null, "postcheck");
        } catch {
          afterSnapshot = null;
        }
        receiptStatus = "failed";
      } else {
        activeStep = "postcheck";
        afterSnapshot = await readSnapshot(null, "postcheck");
        const counterexamplesOk = verifyCounterexamplesUnchanged(
          beforeSnapshot,
          afterSnapshot,
        );
        const nonTargetBefore = computeNonTargetDigests(beforeSnapshot);
        const nonTargetAfter = computeNonTargetDigests(afterSnapshot);
        const nonTargetOk = isDeepStrictEqual(nonTargetBefore, nonTargetAfter);
        if (!counterexamplesOk || !nonTargetOk) {
          receiptStatus = "failed";
          failure = {
            code: !counterexamplesOk
              ? "COUNTEREXAMPLE_CHANGED"
              : "NON_TARGET_RECORD_CHANGED",
            vehicleId: null,
            step: "postcheck",
            message: !counterexamplesOk
              ? "Counterexample vehicle or record changed unexpectedly"
              : "Non-target record digest changed unexpectedly",
            transientlyPendingReview: false,
          };
        } else {
          receiptStatus =
            options.mode === "dry-run" ? "dry_run_ready" : "succeeded";
        }
      }
    }
  } catch (err) {
    const stopErr =
      err instanceof RenewalStopError
        ? err
        : new RenewalStopError(
            "UNEXPECTED_ERROR",
            err instanceof Error ? err.message : String(err),
            activeVehicleId,
            activeStep,
          );
    receiptStatus = "failed";
    failure = {
      code: stopErr.code,
      vehicleId: stopErr.vehicleId,
      step: stopErr.step,
      message: stopErr.message,
      transientlyPendingReview: vehicleResults.some(
        (v) => v.transientlyPendingReview,
      ),
    };
  } finally {
    if (sessionOpened && sessionToken && sessionId) {
      try {
        await callJson({
          role: "api",
          method: "POST",
          path: "/api/auth/sessions/revoke",
          bearer: sessionToken,
          body: { sessionId },
          checkRuntimeSha: false,
          step: "auth",
        });
        sessionRevoked = true;
        const inactive = await callJson({
          role: "api",
          path: "/api/auth/session",
          bearer: sessionToken,
          expect: [200, 401],
          checkRuntimeSha: false,
          step: "auth",
        });
        sessionRevokeVerified =
          inactive.status === 401 ||
          (inactive.status === 200 && inactive.data.active === false);
        if (!sessionRevokeVerified) {
          sessionRevokeError = "SESSION_STILL_ACTIVE_AFTER_REVOKE";
        }
      } catch (err) {
        sessionRevokeError =
          err instanceof RenewalStopError ? err.code : "SESSION_REVOKE_FAILED";
      }
    }
  }

  const beforeNonTarget = beforeSnapshot
    ? computeNonTargetDigests(beforeSnapshot)
    : null;
  const afterNonTarget = afterSnapshot
    ? computeNonTargetDigests(afterSnapshot)
    : null;
  const nonTargetUnchanged =
    beforeNonTarget && afterNonTarget
      ? isDeepStrictEqual(beforeNonTarget, afterNonTarget)
      : null;
  const counterexamplesUnchanged =
    beforeSnapshot && afterSnapshot
      ? verifyCounterexamplesUnchanged(beforeSnapshot, afterSnapshot)
      : null;

  const receipt: RenewalReceipt = {
    schemaVersion: "demo-supply-renewal-receipt/v1",
    taskId: "DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226",
    mode: options.mode,
    targetExpiryIso: TARGET_EXPIRY_ISO,
    evaluationCheckIso: EVALUATION_CHECK_ISO,
    startedAt,
    finishedAt: nowFn().toISOString(),
    status: receiptStatus,
    runtime: {
      expectedRuntimeSha,
      observedRuntimeSha,
      observedRuntimeShas: [...observedRuntimeShas].sort(),
    },
    session: {
      opened: sessionOpened,
      revoked: sessionRevoked,
      revokeVerified: sessionRevokeVerified,
      revokeError: sessionRevokeError,
    },
    mutationCount,
    completedVehicles: vehicleResults
      .filter((v) => v.status === "completed" || v.status === "skipped")
      .map((v) => v.vehicleId),
    failedVehicleId:
      vehicleResults.find((v) => v.status === "failed")?.vehicleId ?? null,
    untouchedVehicles: vehicleResults
      .filter((v) => v.status === "untouched")
      .map((v) => v.vehicleId),
    vehicles: vehicleResults,
    preflight,
    counterexamples: {
      expiredInsuranceVehicleId:
        IMMUTABLE_COUNTEREXAMPLES.expiredInsuranceVehicleId,
      expiredPolicyId: IMMUTABLE_COUNTEREXAMPLES.expiredPolicyId,
      pendingExclusivityVehicleId:
        IMMUTABLE_COUNTEREXAMPLES.pendingExclusivityVehicleId,
      verifiedUnchanged: counterexamplesUnchanged,
    },
    nonTargetIntegrity: {
      before: beforeNonTarget,
      after: afterNonTarget,
      unchanged: nonTargetUnchanged,
    },
    deidentifiedSnapshots: {
      beforeDemo: beforeSnapshot
        ? extractDemoOnlySnapshot(beforeSnapshot)
        : null,
      afterDemo: afterSnapshot ? extractDemoOnlySnapshot(afterSnapshot) : null,
    },
    failure,
  };

  assertNoLeakedSecrets(JSON.stringify(receipt), secrets);
  return receipt;
}

export function writeSanitizedReceipt(
  outputPath: string,
  receipt: RenewalReceipt,
  guard: SecretGuard = new SecretGuard(),
): void {
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  assertNoLeakedSecrets(serialized, guard);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, serialized, "utf8");
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: pnpm exec tsx operations/verification/renew-demo-supply-expiry.ts",
      "",
      "Required environment variables:",
      "  DEMO_RENEWAL_MODE                  'dry-run' or 'apply'",
      "  DEMO_RENEWAL_API_ORIGIN            https:// origin of drts-dev-api",
      "  DEMO_RENEWAL_ADMIN_ORIGIN          https:// origin of drts-dev-platform-admin-web",
      "  DEMO_RENEWAL_API_ID_TOKEN          Cloud Run ID token for API audience",
      "  DEMO_RENEWAL_ADMIN_ID_TOKEN        Cloud Run ID token for Admin audience",
      "",
      "Optional environment variables:",
      "  DEMO_RENEWAL_EXPECTED_RUNTIME_SHA  40-char SHA expected in x-drts-candidate-sha",
      "  DEMO_RENEWAL_OUT_DIR               Output dir (default: .artifacts/demo-supply-renewal-20261226)",
      "",
      "Target expiry: " + TARGET_EXPIRY_ISO,
    ].join("\n") + "\n",
  );
}

async function runCli(): Promise<number> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printUsage();
    return 0;
  }
  const mode = (process.env.DEMO_RENEWAL_MODE ?? "dry-run").trim();
  const outDir =
    process.env.DEMO_RENEWAL_OUT_DIR?.trim() ||
    ".artifacts/demo-supply-renewal-20261226";
  const outputPath = join(outDir, "receipt.json");
  const emitMask =
    process.env.GITHUB_ACTIONS === "true"
      ? (value: string) => {
          process.stdout.write(`::add-mask::${value}\n`);
        }
      : () => {};

  const receipt = await runDemoSupplyRenewal({
    mode: mode as RenewalMode,
    apiOrigin: process.env.DEMO_RENEWAL_API_ORIGIN?.trim() ?? "",
    adminOrigin: process.env.DEMO_RENEWAL_ADMIN_ORIGIN?.trim() ?? "",
    apiIdToken: process.env.DEMO_RENEWAL_API_ID_TOKEN?.trim() ?? "",
    adminIdToken: process.env.DEMO_RENEWAL_ADMIN_ID_TOKEN?.trim() ?? "",
    expectedRuntimeSha:
      process.env.DEMO_RENEWAL_EXPECTED_RUNTIME_SHA?.trim() || null,
    allowLocalHttp: false,
    emitMask,
  });

  writeSanitizedReceipt(outputPath, receipt);
  process.stdout.write(
    `[demo-supply-renewal] status=${receipt.status} mode=${receipt.mode} mutations=${receipt.mutationCount} completed=${receipt.completedVehicles.join(",") || "none"} receipt=${outputPath}\n`,
  );
  if (receipt.failure) {
    process.stderr.write(
      `[demo-supply-renewal] failure code=${receipt.failure.code} step=${receipt.failure.step} vehicle=${receipt.failure.vehicleId ?? "n/a"} transientlyPendingReview=${String(receipt.failure.transientlyPendingReview)} message=${receipt.failure.message}\n`,
    );
  }
  return receipt.status === "succeeded" || receipt.status === "dry_run_ready"
    ? 0
    : 1;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(
        `[demo-supply-renewal] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
