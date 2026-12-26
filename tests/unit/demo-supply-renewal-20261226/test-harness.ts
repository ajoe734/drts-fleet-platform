import { EventEmitter } from "node:events";

import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import type { RegulatoryRegistryRepository } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import {
  EXPECTED_PRE_EXPIRY_ISO,
  EXCLUSIVITY_APPROVE_ACTION_ID,
  type RegistryContractRecord,
  type RegistryExclusivityRecord,
  type RegistryPolicyRecord,
  type RegistrySnapshot,
  type RegistryVehicleRecord,
} from "../../../operations/verification/renew-demo-supply-expiry";

export const TEST_API_ORIGIN = "https://drts-dev-api.example.run.app";
export const TEST_ADMIN_ORIGIN =
  "https://drts-dev-platform-admin-web.example.run.app";
export const TEST_RUNTIME_SHA = "1111111111111111111111111111111111111111";
export const TEST_API_ID_TOKEN = "mock-api-cloud-run-id-token-abcdef";
export const TEST_ADMIN_ID_TOKEN = "mock-admin-cloud-run-id-token-123456";
export const TEST_SESSION_TOKEN = "mock-platform-admin-session-token-xyz789";
export const TEST_SESSION_ID = "sess-platform-admin-test-001";
export const TEST_STEP_UP_REF = "stepup-ref-exclusivity-approve-001";

export interface SeedStateInput {
  vehicles: RegistryVehicleRecord[];
  contracts: RegistryContractRecord[];
  policies: RegistryPolicyRecord[];
  exclusivities: RegistryExclusivityRecord[];
}

export function createStubRepository(
  seed: SeedStateInput,
): RegulatoryRegistryRepository {
  return {
    isEnabled: () => false,
    listLatestDriverLocations: async () => [],
    loadState: async () => ({
      vehicles: structuredClone(seed.vehicles),
      drivers: [],
      supplyPairs: [],
      contracts: structuredClone(seed.contracts),
      policies: structuredClone(seed.policies),
      exclusivities: structuredClone(seed.exclusivities),
    }),
    persistChanges: async () => undefined,
  } as unknown as RegulatoryRegistryRepository;
}

export async function createRegistryServiceWithState(
  seed: SeedStateInput,
): Promise<RegulatoryRegistryService> {
  const auditService = new AuditNotificationService();
  const repo = createStubRepository(seed);
  const service = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    auditService,
    new DriverProfileService(auditService),
    repo,
  );
  await service.onModuleInit();
  return service;
}

function emptyOffboarding() {
  return {
    status: "none" as const,
    reason: null,
    requestedAt: null,
    effectiveAt: null,
    completedAt: null,
    requestedBy: null,
    debrandingRequired: false,
    debrandingStatus: "not_required" as const,
    debrandingDueAt: null,
    debrandingCompletedAt: null,
    debrandingTicketId: null,
    notes: null,
  };
}

function emptyLifecycle(evaluatedAt: string) {
  return {
    contract: {
      contractId: null,
      lifecycleStatus: "missing",
      startAt: null,
      endAt: null,
      updatedAt: null,
    },
    insurance: {
      policyId: null,
      lifecycleStatus: "missing",
      startAt: null,
      endAt: null,
      updatedAt: null,
    },
    exclusivity: {
      lifecycleStatus: "missing",
      declarationStatus: "missing",
      declarationFileId: null,
      reviewStatus: "draft",
      operatorId: null,
      providerName: null,
      effectiveStart: null,
      effectiveEnd: null,
      reviewedAt: null,
      updatedAt: null,
    },
    dispatch: {
      eligible: false,
      blockedReasons: ["manual_hold"],
      evaluatedAt,
    },
    offboarding: emptyOffboarding(),
    lastTrace: null,
  };
}

/**
 * Builds the pre-renewal shared-dev-like dataset (matching local audit findings
 * from DEV-FIX-FDD492CA42ACBD32): 3 active demo vehicles expiring 2026-12-31,
 * 2 immutable counterexamples (veh-demo-003 expired, veh-demo-002 pending),
 * and optionally a non-target vehicle with sensitive-looking identifiers.
 */
export function buildPreRenewalSeedState(
  options: {
    includeNonTarget?: boolean;
    includeExtraYearEndVehicles?: boolean;
  } = {},
): SeedStateInput {
  const seedTs = "2026-01-01T00:00:00.000Z";
  const vehicles: RegistryVehicleRecord[] = [
    {
      vehicleId: "veh-demo-001",
      plateNo: "ABC-1001",
      licenseType: "multi_purpose_taxi",
      operatingArea: "taichung-port",
      supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
      dispatchableFlag: true,
      exclusivityApproved: true,
      insuranceStatus: "valid",
      createdAt: seedTs,
      updatedAt: seedTs,
      supplyLifecycle: emptyLifecycle(seedTs),
    },
    {
      vehicleId: "veh-demo-002",
      plateNo: "ABC-1002",
      licenseType: "taxi",
      operatingArea: "taichung-port",
      supportedServiceBuckets: ["standard_taxi"],
      dispatchableFlag: false,
      exclusivityApproved: false,
      insuranceStatus: "valid",
      createdAt: seedTs,
      updatedAt: seedTs,
      supplyLifecycle: emptyLifecycle(seedTs),
    },
    {
      vehicleId: "veh-demo-003",
      plateNo: "ABC-1003",
      licenseType: "taxi",
      operatingArea: "taichung-port",
      supportedServiceBuckets: ["standard_taxi"],
      dispatchableFlag: true,
      exclusivityApproved: true,
      insuranceStatus: "expired",
      createdAt: seedTs,
      updatedAt: "2026-03-31T23:59:59.000Z",
      supplyLifecycle: emptyLifecycle("2026-03-31T23:59:59.000Z"),
    },
    {
      vehicleId: "veh-demo-004",
      plateNo: "ABC-1004",
      licenseType: "business_vehicle",
      operatingArea: "taichung-port",
      supportedServiceBuckets: ["business_dispatch"],
      dispatchableFlag: true,
      exclusivityApproved: true,
      insuranceStatus: "valid",
      createdAt: seedTs,
      updatedAt: seedTs,
      supplyLifecycle: emptyLifecycle(seedTs),
    },
    {
      vehicleId: "veh-av-demo-001",
      plateNo: "ABC-AV01",
      licenseType: "business_vehicle",
      operatingArea: "taichung-port",
      supportedServiceBuckets: ["business_dispatch"],
      dispatchableFlag: true,
      exclusivityApproved: true,
      insuranceStatus: "valid",
      createdAt: seedTs,
      updatedAt: seedTs,
      supplyLifecycle: emptyLifecycle(seedTs),
    },
  ];

  const contracts: RegistryContractRecord[] = [
    {
      contractId: "contract-demo-001",
      vehicleId: "veh-demo-001",
      partnerId: "partner-demo-001",
      partnerType: "enterprise_partner",
      contractType: "service_fleet_contract",
      operatingAreaId: "taichung-port",
      serviceScope: "standard_taxi",
      startAt: seedTs,
      endAt: EXPECTED_PRE_EXPIRY_ISO,
      status: "active",
      lifecycleStatus: "active",
      approvedBy: "platform-admin-demo-001",
      approvedAt: seedTs,
      createdAt: seedTs,
      updatedAt: seedTs,
    },
    {
      contractId: "contract-demo-004",
      vehicleId: "veh-demo-004",
      partnerId: "partner-demo-004",
      partnerType: "enterprise_partner",
      contractType: "service_fleet_contract",
      operatingAreaId: "taichung-port",
      serviceScope: "business_dispatch",
      startAt: seedTs,
      endAt: EXPECTED_PRE_EXPIRY_ISO,
      status: "active",
      lifecycleStatus: "active",
      approvedBy: "platform-admin-demo-001",
      approvedAt: seedTs,
      createdAt: seedTs,
      updatedAt: seedTs,
    },
    {
      contractId: "contract-av-demo-001",
      vehicleId: "veh-av-demo-001",
      partnerId: "partner-demo-004",
      partnerType: "enterprise_partner",
      contractType: "service_fleet_contract",
      operatingAreaId: "taichung-port",
      serviceScope: "business_dispatch",
      startAt: seedTs,
      endAt: EXPECTED_PRE_EXPIRY_ISO,
      status: "active",
      lifecycleStatus: "active",
      approvedBy: "platform-admin-demo-001",
      approvedAt: seedTs,
      createdAt: seedTs,
      updatedAt: seedTs,
    },
  ];

  const policies: RegistryPolicyRecord[] = [
    {
      policyId: "policy-demo-001",
      vehicleId: "veh-demo-001",
      policyNo: "POL-TAXI-0001",
      insuranceType: "passenger_liability",
      insurerName: "Demo Insurance",
      coverageAmount: 3000000,
      startAt: seedTs,
      endAt: EXPECTED_PRE_EXPIRY_ISO,
      status: "active",
      lifecycleStatus: "active",
      createdAt: seedTs,
      updatedAt: seedTs,
    },
    {
      policyId: "policy-demo-002",
      vehicleId: "veh-demo-003",
      policyNo: "POL-TAXI-EXPIRED-0001",
      insuranceType: "passenger_liability",
      insurerName: "Demo Insurance",
      coverageAmount: 2500000,
      startAt: "2025-01-01T00:00:00.000Z",
      endAt: "2026-03-31T23:59:59.000Z",
      status: "expired",
      lifecycleStatus: "expired",
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2026-03-31T23:59:59.000Z",
    },
    {
      policyId: "policy-demo-004",
      vehicleId: "veh-demo-004",
      policyNo: "POL-BIZ-0004",
      insuranceType: "passenger_liability",
      insurerName: "Demo Insurance",
      coverageAmount: 3000000,
      startAt: seedTs,
      endAt: EXPECTED_PRE_EXPIRY_ISO,
      status: "active",
      lifecycleStatus: "active",
      createdAt: seedTs,
      updatedAt: seedTs,
    },
    {
      policyId: "policy-av-demo-001",
      vehicleId: "veh-av-demo-001",
      policyNo: "POL-BIZ-AV01",
      insuranceType: "passenger_liability",
      insurerName: "Demo Insurance",
      coverageAmount: 3000000,
      startAt: seedTs,
      endAt: EXPECTED_PRE_EXPIRY_ISO,
      status: "active",
      lifecycleStatus: "active",
      createdAt: seedTs,
      updatedAt: seedTs,
    },
  ];

  const exclusivities: RegistryExclusivityRecord[] = [
    {
      vehicleId: "veh-demo-001",
      declarationStatus: "submitted",
      declarationFileId: "file-demo-001",
      reviewStatus: "approved",
      lifecycleStatus: "active",
      reviewerId: "platform-admin-demo-001",
      reviewedAt: seedTs,
      exclusiveOperatorId: "partner-demo-001",
      exclusiveProviderName: "Acme Dispatch",
      effectiveStart: seedTs,
      effectiveEnd: EXPECTED_PRE_EXPIRY_ISO,
      terminationReason: null,
      updatedAt: seedTs,
    },
    {
      vehicleId: "veh-demo-002",
      declarationStatus: "submitted",
      declarationFileId: "file-demo-002",
      reviewStatus: "pending",
      lifecycleStatus: "pending_review",
      reviewerId: null,
      reviewedAt: null,
      exclusiveOperatorId: "partner-demo-001",
      exclusiveProviderName: "Acme Dispatch",
      effectiveStart: "2026-04-01T00:00:00.000Z",
      effectiveEnd: EXPECTED_PRE_EXPIRY_ISO,
      terminationReason: null,
      updatedAt: "2026-04-01T00:00:00.000Z",
    },
    {
      vehicleId: "veh-demo-004",
      declarationStatus: "submitted",
      declarationFileId: "file-demo-004",
      reviewStatus: "approved",
      lifecycleStatus: "active",
      reviewerId: "platform-admin-demo-001",
      reviewedAt: seedTs,
      exclusiveOperatorId: "partner-demo-004",
      exclusiveProviderName: "Acme Dispatch",
      effectiveStart: seedTs,
      effectiveEnd: EXPECTED_PRE_EXPIRY_ISO,
      terminationReason: null,
      updatedAt: seedTs,
    },
    {
      vehicleId: "veh-av-demo-001",
      declarationStatus: "submitted",
      declarationFileId: "file-av-demo-001",
      reviewStatus: "approved",
      lifecycleStatus: "active",
      reviewerId: "platform-admin-demo-001",
      reviewedAt: seedTs,
      exclusiveOperatorId: "partner-demo-004",
      exclusiveProviderName: "Acme Dispatch",
      effectiveStart: seedTs,
      effectiveEnd: EXPECTED_PRE_EXPIRY_ISO,
      terminationReason: null,
      updatedAt: seedTs,
    },
  ];

  if (options.includeNonTarget) {
    vehicles.push({
      vehicleId: "veh-other-001",
      plateNo: "SENSITIVE-PLATE-9999",
      licenseType: "taxi",
      operatingArea: "taipei-city",
      supportedServiceBuckets: ["standard_taxi"],
      dispatchableFlag: true,
      exclusivityApproved: true,
      insuranceStatus: "valid",
      createdAt: seedTs,
      updatedAt: seedTs,
      supplyLifecycle: emptyLifecycle(seedTs),
    });
    contracts.push({
      contractId: "contract-other-001",
      vehicleId: "veh-other-001",
      partnerId: "partner-sensitive-corp",
      partnerType: "enterprise_partner",
      contractType: "service_fleet_contract",
      operatingAreaId: "taipei-city",
      serviceScope: "standard_taxi",
      startAt: seedTs,
      endAt: "2030-12-31T23:59:59.000Z",
      status: "active",
      lifecycleStatus: "active",
      approvedBy: "admin-other-001",
      approvedAt: seedTs,
      createdAt: seedTs,
      updatedAt: seedTs,
    });
    policies.push({
      policyId: "policy-other-001",
      vehicleId: "veh-other-001",
      policyNo: "SENSITIVE-POL-9999",
      insuranceType: "passenger_liability",
      insurerName: "Private Insurer Corp",
      coverageAmount: 5000000,
      startAt: seedTs,
      endAt: "2030-12-31T23:59:59.000Z",
      status: "active",
      lifecycleStatus: "active",
      createdAt: seedTs,
      updatedAt: seedTs,
    });
    exclusivities.push({
      vehicleId: "veh-other-001",
      declarationStatus: "submitted",
      declarationFileId: "file-other-001",
      reviewStatus: "approved",
      lifecycleStatus: "active",
      reviewerId: "admin-other-001",
      reviewedAt: seedTs,
      exclusiveOperatorId: "partner-sensitive-corp",
      exclusiveProviderName: "Private Fleet Name",
      effectiveStart: seedTs,
      effectiveEnd: "2030-12-31T23:59:59.000Z",
      terminationReason: null,
      updatedAt: seedTs,
    });
  }

  if (options.includeExtraYearEndVehicles) {
    vehicles.push(
      {
        vehicleId: "veh-demo-999",
        plateNo: "ABC-9999",
        licenseType: "taxi",
        operatingArea: "taichung-port",
        supportedServiceBuckets: ["standard_taxi"],
        dispatchableFlag: true,
        exclusivityApproved: true,
        insuranceStatus: "valid",
        createdAt: seedTs,
        updatedAt: seedTs,
        supplyLifecycle: emptyLifecycle(seedTs),
      },
      {
        vehicleId: "veh-other-yearend",
        plateNo: "SECRET-YEAREND-PLATE",
        licenseType: "taxi",
        operatingArea: "taipei-city",
        supportedServiceBuckets: ["standard_taxi"],
        dispatchableFlag: true,
        exclusivityApproved: true,
        insuranceStatus: "valid",
        createdAt: seedTs,
        updatedAt: seedTs,
        supplyLifecycle: emptyLifecycle(seedTs),
      },
    );
    contracts.push(
      {
        contractId: "contract-demo-999",
        vehicleId: "veh-demo-999",
        partnerId: "partner-demo-999",
        partnerType: "enterprise_partner",
        contractType: "service_fleet_contract",
        operatingAreaId: "taichung-port",
        serviceScope: "standard_taxi",
        startAt: seedTs,
        endAt: EXPECTED_PRE_EXPIRY_ISO,
        status: "active",
        lifecycleStatus: "active",
        approvedBy: "platform-admin-demo-001",
        approvedAt: seedTs,
        createdAt: seedTs,
        updatedAt: seedTs,
      },
      {
        contractId: "contract-other-yearend",
        vehicleId: "veh-other-yearend",
        partnerId: "partner-secret-yearend",
        partnerType: "enterprise_partner",
        contractType: "service_fleet_contract",
        operatingAreaId: "taipei-city",
        serviceScope: "standard_taxi",
        startAt: seedTs,
        endAt: EXPECTED_PRE_EXPIRY_ISO,
        status: "active",
        lifecycleStatus: "active",
        approvedBy: "admin-secret",
        approvedAt: seedTs,
        createdAt: seedTs,
        updatedAt: seedTs,
      },
    );
  }

  return { vehicles, contracts, policies, exclusivities };
}

export interface LoggedRequest {
  method: string;
  origin: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

export interface RegistryHttpHarness {
  service: RegulatoryRegistryService;
  requests: LoggedRequest[];
  postRequests: () => LoggedRequest[];
  sessionActive: () => boolean;
  setRuntimeSha: (sha: string) => void;
  setOmitTokenSessionId: (omit: boolean) => void;
  setSessionIdentityOverride: (
    override: { active?: boolean; identity?: Record<string, unknown> } | null,
  ) => void;
  setAfterCommitDropOn: (
    matcher: ((req: LoggedRequest) => boolean) | null,
  ) => void;
  setFailOn: (
    matcher:
      | ((req: LoggedRequest) => { status: number; code: string } | null)
      | null,
  ) => void;
  fetcher: typeof fetch;
}

export async function createRegistryHttpHarness(
  seed: SeedStateInput,
): Promise<RegistryHttpHarness> {
  const service = await createRegistryServiceWithState(seed);
  const requests: LoggedRequest[] = [];
  let runtimeSha = TEST_RUNTIME_SHA;
  let active = false;
  let omitTokenSessionId = false;
  let sessionIdentityOverride: {
    active?: boolean;
    identity?: Record<string, unknown>;
  } | null = null;
  let afterCommitDropOn: ((req: LoggedRequest) => boolean) | null = null;
  let stepUpIssuedFor: string | null = null;
  let failOn:
    | ((req: LoggedRequest) => { status: number; code: string } | null)
    | null = null;

  const jsonResponse = (
    status: number,
    payload: unknown,
    includeSha = true,
  ): Response =>
    new Response(JSON.stringify(deepToSnakeCase(payload)), {
      status,
      headers: {
        "content-type": "application/json",
        ...(includeSha ? { "x-drts-candidate-sha": runtimeSha } : {}),
      },
    });

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const req: LoggedRequest = {
      method,
      origin: url.origin,
      path: url.pathname,
      body,
    };
    requests.push(req);

    // Cloud Run IAM check
    const expectedIdToken =
      url.origin === TEST_ADMIN_ORIGIN
        ? TEST_ADMIN_ID_TOKEN
        : TEST_API_ID_TOKEN;
    if (
      headers.get("x-serverless-authorization") !== `Bearer ${expectedIdToken}`
    ) {
      return jsonResponse(403, { error: { code: "INVALID_INVOKER" } }, false);
    }

    // Admin proxy auth token exchange
    if (
      url.origin === TEST_ADMIN_ORIGIN &&
      method === "POST" &&
      url.pathname === "/control-plane-proxy/auth/token"
    ) {
      active = true;
      return jsonResponse(
        200,
        {
          data: {
            token: TEST_SESSION_TOKEN,
            expiresIn: "8h",
            ...(omitTokenSessionId ? {} : { sessionId: TEST_SESSION_ID }),
          },
        },
        false,
      );
    }

    if (url.origin !== TEST_API_ORIGIN) {
      return jsonResponse(404, { error: { code: "NOT_FOUND" } }, false);
    }

    // App session bearer check
    if (headers.get("authorization") !== `Bearer ${TEST_SESSION_TOKEN}`) {
      return jsonResponse(401, { error: { code: "AUTH_REQUIRED" } });
    }

    if (method === "GET" && url.pathname === "/api/auth/session") {
      if (!active) {
        return jsonResponse(401, { error: { code: "SESSION_REVOKED" } });
      }
      if (sessionIdentityOverride) {
        return jsonResponse(200, {
          data: {
            active: sessionIdentityOverride.active ?? true,
            identity: sessionIdentityOverride.identity ?? {
              realm: "platform",
              actorType: "platform_admin",
              sessionId: TEST_SESSION_ID,
            },
          },
        });
      }
      return jsonResponse(200, {
        data: {
          active: true,
          identity: {
            realm: "platform",
            actorType: "platform_admin",
            sessionId: TEST_SESSION_ID,
          },
        },
      });
    }

    if (method === "POST" && url.pathname === "/api/auth/sessions/revoke") {
      active = false;
      return jsonResponse(200, { data: { revoked: true } });
    }

    if (!active) {
      return jsonResponse(401, { error: { code: "SESSION_REVOKED" } });
    }

    if (failOn) {
      const injected = failOn(req);
      if (injected) {
        return jsonResponse(injected.status, {
          error: { code: injected.code },
        });
      }
    }

    // Official reads
    if (
      method === "GET" &&
      url.pathname === "/api/regulatory-registry/vehicles"
    ) {
      return jsonResponse(200, { data: { items: service.listVehicles() } });
    }
    if (
      method === "GET" &&
      url.pathname === "/api/regulatory-registry/contracts"
    ) {
      return jsonResponse(200, {
        data: { items: await service.listContractsFromPersistence() },
      });
    }
    if (
      method === "GET" &&
      url.pathname === "/api/regulatory-registry/policies"
    ) {
      return jsonResponse(200, { data: { items: service.listPolicies() } });
    }
    if (
      method === "GET" &&
      url.pathname === "/api/regulatory-registry/exclusivities"
    ) {
      return jsonResponse(200, {
        data: { items: service.listExclusivities() },
      });
    }

    // Step-up proof
    if (method === "POST" && url.pathname === "/api/identity/step-up-proofs") {
      const targetPath = String(body?.path ?? "");
      if (
        body?.method === "POST" &&
        /^\/api\/regulatory-registry\/exclusivities\/[^/]+\/approve$/.test(
          targetPath,
        )
      ) {
        stepUpIssuedFor = targetPath;
        return jsonResponse(201, {
          data: {
            required: true,
            actionId: EXCLUSIVITY_APPROVE_ACTION_ID,
            stepUpReference: TEST_STEP_UP_REF,
          },
        });
      }
      return jsonResponse(400, { error: { code: "UNSUPPORTED_STEP_UP" } });
    }

    // Contract activate
    const contractMatch =
      /^\/api\/regulatory-registry\/contracts\/([^/]+)\/activate$/.exec(
        url.pathname,
      );
    if (method === "POST" && contractMatch) {
      const contractId = decodeURIComponent(contractMatch[1]!);
      const updated = await service.activateContract(
        contractId,
        (body ?? {}) as never,
      );
      if (afterCommitDropOn?.(req)) {
        throw new TypeError("connection lost after commit");
      }
      return jsonResponse(201, { data: updated });
    }

    // Policy activate
    const policyMatch =
      /^\/api\/regulatory-registry\/policies\/([^/]+)\/activate$/.exec(
        url.pathname,
      );
    if (method === "POST" && policyMatch) {
      const policyId = decodeURIComponent(policyMatch[1]!);
      const updated = await service.activateInsurancePolicy(
        policyId,
        (body ?? {}) as never,
      );
      if (afterCommitDropOn?.(req)) {
        throw new TypeError("connection lost after commit");
      }
      return jsonResponse(201, { data: updated });
    }

    // Exclusivity submit-review
    const exclSubmitMatch =
      /^\/api\/regulatory-registry\/exclusivities\/([^/]+)\/submit-review$/.exec(
        url.pathname,
      );
    if (method === "POST" && exclSubmitMatch) {
      const vehicleId = decodeURIComponent(exclSubmitMatch[1]!);
      const updated = await service.submitExclusivityReview(
        vehicleId,
        (body ?? {}) as never,
      );
      if (afterCommitDropOn?.(req)) {
        throw new TypeError("connection lost after commit");
      }
      return jsonResponse(201, { data: updated });
    }

    // Exclusivity approve (enforces step-up header)
    const exclApproveMatch =
      /^\/api\/regulatory-registry\/exclusivities\/([^/]+)\/approve$/.exec(
        url.pathname,
      );
    if (method === "POST" && exclApproveMatch) {
      if (
        headers.get("x-drts-step-up-reference") !== TEST_STEP_UP_REF ||
        stepUpIssuedFor !== url.pathname
      ) {
        return jsonResponse(403, { error: { code: "STEP_UP_REQUIRED" } });
      }
      stepUpIssuedFor = null;
      const vehicleId = decodeURIComponent(exclApproveMatch[1]!);
      const updated = await service.approveExclusivity(
        vehicleId,
        (body ?? {}) as never,
      );
      if (afterCommitDropOn?.(req)) {
        throw new TypeError("connection lost after commit");
      }
      return jsonResponse(201, { data: updated });
    }

    return jsonResponse(404, { error: { code: "ROUTE_NOT_FOUND" } });
  };

  return {
    service,
    requests,
    postRequests: () => requests.filter((r) => r.method === "POST"),
    sessionActive: () => active,
    setRuntimeSha: (sha) => {
      runtimeSha = sha;
    },
    setOmitTokenSessionId: (omit) => {
      omitTokenSessionId = omit;
    },
    setSessionIdentityOverride: (override) => {
      sessionIdentityOverride = override;
    },
    setAfterCommitDropOn: (matcher) => {
      afterCommitDropOn = matcher;
    },
    setFailOn: (matcher) => {
      failOn = matcher;
    },
    fetcher,
  };
}

export function snapshotFromService(
  service: RegulatoryRegistryService,
  capturedAt = new Date().toISOString(),
): RegistrySnapshot {
  return {
    capturedAt,
    vehicles: service.listVehicles() as unknown as RegistryVehicleRecord[],
    contracts: service.listContracts() as unknown as RegistryContractRecord[],
    policies: service.listPolicies() as unknown as RegistryPolicyRecord[],
    exclusivities:
      service.listExclusivities() as unknown as RegistryExclusivityRecord[],
  };
}
