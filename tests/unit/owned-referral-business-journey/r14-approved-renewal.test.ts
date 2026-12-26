import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ts from "typescript";
import type { Page } from "@playwright/test";
import type { SupplyDispatchBlockReason } from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { SupplyReviewService } from "../../../apps/api/src/modules/fleet-partner/supply-review.service";
import type { CreateDriverSupplySubmissionCommand } from "../../../apps/api/src/modules/fleet-partner/supply-submission.types";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import {
  assertSafeOperationalDriverContactFixture,
  getOperationalDocumentFixture,
} from "../../e2e/operational-document-upload";
import { createFixture as createFleetFixture } from "../fleet-portal-verified-principal-canonical-caller-flow-20261015/services";
import { byteStream } from "../helpers/fleet-document-fixture";
import {
  Evidence,
  JourneyFailure,
  NativeTransport,
  assertOwnPair,
  object,
  records,
  requireFact,
  text,
  type CallOptions,
  type Role,
} from "../../e2e/owned-referral-business-journey/protocol";
import {
  R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES,
  R14_ALL_STAGE_A_DOC_TYPES,
  R14_ALLOWLISTED_READINESS_REASON_CODES,
  R14_DRIVER_DOC_TYPES,
  R14_PRIOR_TARGET_MANIFEST_SCHEMA,
  R14_REPOSITORY,
  R14_SCANNER_COLD_START_BUDGET_MS,
  R14_STAGE_A_SCHEMA,
  R14_STAGE_B_EXCEPTION_HOLD_RECOVERY_STEP_CODES,
  R14_STAGE_B_RECOVERY_ONLY_STEP_CODES,
  R14_STAGE_B_REDISPATCH_ONLY_STEP_CODES,
  R14_STAGE_B_SCHEMA,
  R14_STAGE_B_STEP_CODES,
  R14StageBSteps,
  assertR14DriverFleetAffiliationUniqueActive,
  assertR14StageAReadinessReady,
  buildR14StageAProjection,
  captureR14UiPost,
  classifyR14DispatchState,
  clickUploadUntilScannerReady,
  formatR14AllowlistedDispatchFailureReason,
  formatR14AllowlistedDispatchStateCode,
  formatR14AllowlistedReadinessCode,
  observeR14DocumentUpload,
  parseR14PriorTargetManifest,
  resolveR14DispatchFailureReason,
  runR14StageBRenewalLifecycle,
  type R14DispatchExceptionHoldSummary,
  type R14DispatchJobState,
  type R14DispatchStateObservation,
  type R14DocumentUploadSpec,
  type R14ExpectedContext,
  type R14OfficialArtifactMetadata,
  type R14RedispatchCommand,
  type R14ReleaseExceptionHoldCommand,
  type R14ReopenDispatchCommand,
  type R14StageADocumentFact,
  type R14StageAProjection,
  type R14StageBPorts,
  type R14UiPostReceipt,
  type R14VerifiedAdminRole,
  type R14VerifiedFleetRole,
} from "../../e2e/owned-referral-business-journey/r14-approved-renewal";
import { RunFinalizer } from "../../e2e/owned-referral-business-journey/run-finalization";

const definitionSha = "a".repeat(40);
const runtimeSha = "b".repeat(40);
const stageADate = "2026-11-22";
const stageBDate = "2026-11-23";
const renewedFrom = "2026-11-22";
const renewedUntil = "2027-11-23";
const entrySlug = "yuhe-residence";
const subject = "referral-demo-yuhe-residence";
const fleetPartnerId = "fleet-demo-001";
const tenantId = "10000000-0000-0000-0000-000000000201";
const nonce = "owned-referral-45000000101-11111111-2222-3333-4444-555555555555";
const driverId = "drv_11111111-2222-3333-4444-555555555555";
const vehicleId = "veh_66666666-7777-8888-9999-000000000000";
const plateNo = "SIM-1234ABCD";
const driverSubmissionId = "11111111-2222-4333-8444-555555555501";
const vehicleSubmissionId = "11111111-2222-4333-8444-555555555502";
const priorContractId = "contract_11111111-2222-4333-8444-555555555503";
const priorPolicyId = "policy_11111111-2222-4333-8444-555555555504";
const renewedContractId = "contract_99999999-2222-4333-8444-555555555503";
const renewedPolicyId = "policy_99999999-2222-4333-8444-555555555504";

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const expectedStageBContext: R14ExpectedContext = {
  definitionSha,
  runtimeSha,
  currentUtcDate: stageBDate,
  entrySlug,
  subject,
  fleetPartnerId,
  tenantId,
};

const fleetRole: R14VerifiedFleetRole = {
  fleetPartnerId,
  tenantId,
  actorId: "key_fleet_submitter_001",
};

const adminRole: R14VerifiedAdminRole = {
  principalId: "usr_platform_admin_001",
  membershipId: "mem_platform_admin_001",
  sessionId: "ses_platform_admin_001",
  scopes: ["supply:review", "regulatory:write", "audit:read"],
};

function makeStageADocuments(
  effectiveUntil = stageADate,
): R14StageADocumentFact[] {
  return R14_ALL_STAGE_A_DOC_TYPES.map((documentType, index) => {
    const digest = sha256(`stage-a-doc-${index + 1}-${documentType}`);
    const submissionId = R14_DRIVER_DOC_TYPES.includes(documentType)
      ? driverSubmissionId
      : vehicleSubmissionId;
    return {
      documentId: `doc_stage_a_${index + 1}_${documentType}`,
      submissionId,
      documentType,
      effectiveFrom: "2026-11-21",
      effectiveUntil,
      sha256: digest,
      readbackSha256: digest,
      scanState: "clean",
      bytes: 248,
      reviewStatus: "approved",
    };
  });
}

function makeStageATarget(approvedUtcDate = stageADate): R14StageAProjection {
  return {
    schema: R14_STAGE_A_SCHEMA,
    stage: "stageA",
    repository: R14_REPOSITORY,
    definitionSha,
    runtimeSha,
    entrySlug,
    subject,
    fleetPartnerId,
    tenantId,
    nonce,
    approvedUtcDate,
    driverId,
    vehicleId,
    plateNo,
    driverSubmissionId,
    vehicleSubmissionId,
    canonicalContractId: priorContractId,
    canonicalPolicyId: priorPolicyId,
    contractEndAt: `${approvedUtcDate}T23:59:59.000Z`,
    policyEndAt: `${approvedUtcDate}T23:59:59.000Z`,
    professionalDriverLicenseExpiry: approvedUtcDate,
    taxiDriverRegistrationExpiry: approvedUtcDate,
    exclusivityEffectiveEnd: `${renewedUntil}T23:59:59.000Z`,
    documents: makeStageADocuments(approvedUtcDate),
    approvals: {
      driver: {
        submissionId: driverSubmissionId,
        status: "approved",
        submittedBy: fleetRole.actorId,
        reviewedBy: adminRole.principalId,
        approvedAt: `${approvedUtcDate}T10:15:00.000Z`,
        revisionNo: 4,
      },
      vehicle: {
        submissionId: vehicleSubmissionId,
        status: "approved",
        submittedBy: fleetRole.actorId,
        reviewedBy: adminRole.principalId,
        approvedAt: `${approvedUtcDate}T10:16:00.000Z`,
        revisionNo: 5,
        sourceContractSubmissionId: vehicleSubmissionId,
        sourcePolicySubmissionId: vehicleSubmissionId,
      },
    },
    cleanup: {
      driverWorkStateOffline: true,
      driverBindingRevoked: true,
      fleetSessionCleaned: true,
      mainOrderCompleted: true,
      secondSupplyProvisioned: true,
      cleanupErrors: [],
    },
  };
}

const officialArtifact: R14OfficialArtifactMetadata = {
  runId: 45000000101,
  artifactId: 14000000101,
  artifactName: `owned-referral-business-${runtimeSha}-45000000101`,
  headSha: definitionSha,
  headBranch: "dev",
  archiveBytes: 54321,
  archiveSha256: sha256("official-archive"),
  memberCount: 34,
  journeyEvidenceBytes: 4321,
  journeyEvidenceSha256: sha256("journey-evidence"),
  runtimeBeforeSha256: sha256("runtime-before"),
  runtimeAfterSha256: sha256("runtime-after"),
  bookingJournalSha256: sha256("booking-journal"),
};

function makeReceipt(
  path: string,
  body: Record<string, unknown>,
  data: Record<string, unknown>,
  requestId: string,
): R14UiPostReceipt {
  return {
    path: `/control-plane-proxy${path}`,
    status: 200,
    runtimeSha,
    requestId,
    idempotencyKey: null,
    idempotentReplay: false,
    body,
    data,
    meta: { requestId },
  };
}

function expiredAuthRefusal() {
  return {
    status: 403,
    headers: new Headers({ "x-drts-candidate-sha": runtimeSha }),
    data: {
      error: {
        code: "DRIVER_CERT_INVALID",
        details: {
          driverId,
          lifecycleStatus: "active",
          eligibilityBlockedReasons: ["licenses_invalid"],
        },
      },
    },
  };
}

export function createStageBPorts(): R14StageBPorts & {
  actions: string[];
  releaseHoldCalls: R14ReleaseExceptionHoldCommand[];
  reopenDispatchCalls: R14ReopenDispatchCommand[];
  redispatchCalls: R14RedispatchCommand[];
  state: {
    driverWorkState: string;
    driverRenewed: boolean;
    contractRenewed: boolean;
    insuranceRenewed: boolean;
    driverBound: boolean;
    heartbeatSent: boolean;
    jobStatus: string;
    orderStatus: string;
    activeDispatchJobId: string;
    priorFailedJobId: string | null;
    lastDispatchFailureReason: string | null;
    reservationHoldStatus: string | null;
    exceptionHold: R14DispatchExceptionHoldSummary | null;
    otherOpenJobIds: string[];
    submissions: Map<
      string,
      {
        submission: Record<string, unknown>;
        driverDraft: Record<string, unknown> | null;
        vehicleDraft: Record<string, unknown> | null;
        documents: Array<Record<string, unknown>>;
        reviewEvents: Array<Record<string, unknown>>;
      }
    >;
  };
} {
  const actions: string[] = [];
  const releaseHoldCalls: R14ReleaseExceptionHoldCommand[] = [];
  const reopenDispatchCalls: R14ReopenDispatchCommand[] = [];
  const redispatchCalls: R14RedispatchCommand[] = [];
  const target = makeStageATarget();
  const submissions = new Map<
    string,
    {
      submission: Record<string, unknown>;
      driverDraft: Record<string, unknown> | null;
      vehicleDraft: Record<string, unknown> | null;
      documents: Array<Record<string, unknown>>;
      reviewEvents: Array<Record<string, unknown>>;
    }
  >();

  submissions.set(driverSubmissionId, {
    submission: {
      submissionId: driverSubmissionId,
      fleetPartnerId,
      submissionType: "driver_onboarding",
      status: "approved",
      revisionNo: 4,
      canonicalDriverId: driverId,
      submittedBy: fleetRole.actorId,
      reviewedBy: adminRole.principalId,
      reviewedAt: `${stageADate}T10:15:00.000Z`,
      updatedAt: `${stageADate}T10:15:00.000Z`,
    },
    driverDraft: {
      submissionId: driverSubmissionId,
      email: "owned-first@reserved.invalid",
      mobile: "+886900000091",
      professionalDriverLicenseExpiry: stageADate,
      taxiDriverRegistrationExpiry: stageADate,
    },
    vehicleDraft: null,
    documents: target.documents
      .filter((d) => d.submissionId === driverSubmissionId)
      .map((d) => ({
        ...d,
        fleetPartnerId,
        checksumSha256: d.sha256,
        fileSize: d.bytes,
      })),
    reviewEvents: [],
  });
  submissions.set(vehicleSubmissionId, {
    submission: {
      submissionId: vehicleSubmissionId,
      fleetPartnerId,
      submissionType: "vehicle_onboarding",
      status: "approved",
      revisionNo: 5,
      canonicalVehicleId: vehicleId,
      canonicalContractId: priorContractId,
      canonicalPolicyId: priorPolicyId,
      submittedBy: fleetRole.actorId,
      reviewedBy: adminRole.principalId,
      reviewedAt: `${stageADate}T10:16:00.000Z`,
      updatedAt: `${stageADate}T10:16:00.000Z`,
    },
    driverDraft: null,
    vehicleDraft: {
      submissionId: vehicleSubmissionId,
      plateNo,
    },
    documents: target.documents
      .filter((d) => d.submissionId === vehicleSubmissionId)
      .map((d) => ({
        ...d,
        fleetPartnerId,
        checksumSha256: d.sha256,
        fileSize: d.bytes,
      })),
    reviewEvents: [],
  });

  const state = {
    driverWorkState: "offline",
    driverRenewed: false,
    contractRenewed: false,
    insuranceRenewed: false,
    driverBound: false,
    heartbeatSent: false,
    jobStatus: "reserved",
    orderStatus: "preassigned",
    activeDispatchJobId: "job_stage_b_main_001",
    priorFailedJobId: null as string | null,
    lastDispatchFailureReason: null as string | null,
    reservationHoldStatus: "none" as string | null,
    exceptionHold: null as R14DispatchExceptionHoldSummary | null,
    otherOpenJobIds: [] as string[],
    submissions,
  };

  let createdCounter = 0;
  let docCounter = 0;

  return {
    actions,
    releaseHoldCalls,
    reopenDispatchCalls,
    redispatchCalls,
    state,
    expected: expectedStageBContext,
    officialArtifact,
    target,
    fleetRole,
    adminRole,
    renewedEffectiveFrom: renewedFrom,
    renewedEffectiveUntil: renewedUntil,
    orderId: "order_stage_b_main_001",
    dispatchJobId: "job_stage_b_main_001",
    readFleetSession: async () => ({
      active: true,
      identity: {
        realm: "partner",
        authMode: "jwt_bearer",
        actorType: "partner_api_key",
        partnerId: fleetPartnerId,
        tenantId,
        actorId: fleetRole.actorId,
        scopes: ["billing:read", "partner:read", "partner:write"],
      },
    }),
    readAdminBrowserSession: async () => ({
      active: true,
      identity: {
        realm: "platform",
        authMode: "jwt_bearer",
        actorType: "platform_admin",
        principalId: adminRole.principalId,
        membershipId: adminRole.membershipId,
        sessionId: adminRole.sessionId,
        scopes: [...adminRole.scopes],
      },
    }),
    restoreDriverAvailable: async (id) => {
      expect(id).toBe(driverId);
      state.driverWorkState = "available";
      actions.push("restore-available");
    },
    rebindDriverSession: async (id) => {
      expect(id).toBe(driverId);
      if (
        !state.driverRenewed ||
        !state.contractRenewed ||
        !state.insuranceRenewed
      )
        throw new JourneyFailure(
          "driver-auth-session",
          403,
          "DRIVER_CERT_INVALID",
        );
      state.driverBound = true;
      actions.push("rebind-driver");
    },
    probeExpiredDriverAuth: async (id) => {
      expect(id).toBe(driverId);
      expect(state.driverRenewed).toBe(false);
      actions.push("expired-driver-auth-refusal");
      return expiredAuthRefusal();
    },
    sendInitialDriverHeartbeat: async () => {
      if (!state.driverBound)
        throw new Error("heartbeat requires fresh Driver binding");
      state.heartbeatSent = true;
      actions.push("initial-driver-heartbeat");
    },
    readRegistryDriver: async (id) => ({
      driverId: id,
      workState: state.driverWorkState,
      lifecycleStatus: "active",
      licensesValid: state.driverRenewed,
      dispatchEligible:
        state.driverWorkState === "available" && state.driverRenewed,
      professionalDriverLicenseExpiry: state.driverRenewed
        ? renewedUntil
        : stageADate,
      taxiDriverRegistrationExpiry: state.driverRenewed
        ? renewedUntil
        : stageADate,
      eligibilityBlockedReasons: state.driverRenewed
        ? []
        : ["licenses_invalid"],
    }),
    readRegistryVehicle: async (id) => {
      const allVehicleReady = state.contractRenewed && state.insuranceRenewed;
      const blockedReasons: SupplyDispatchBlockReason[] = [];
      if (!state.contractRenewed) blockedReasons.push("contract_expired");
      if (!state.insuranceRenewed) blockedReasons.push("insurance_expired");
      return {
        vehicleId: id,
        plateNo,
        dispatchableFlag: allVehicleReady,
        exclusivityApproved: true,
        insuranceStatus: state.insuranceRenewed ? "valid" : "expired",
        supplyLifecycle: {
          contract: {
            contractId: state.contractRenewed
              ? renewedContractId
              : priorContractId,
            lifecycleStatus: state.contractRenewed ? "active" : "expired",
            endAt: `${state.contractRenewed ? renewedUntil : stageADate}T23:59:59.000Z`,
          },
          insurance: {
            policyId: state.insuranceRenewed ? renewedPolicyId : priorPolicyId,
            lifecycleStatus: state.insuranceRenewed ? "active" : "expired",
            endAt: `${state.insuranceRenewed ? renewedUntil : stageADate}T23:59:59.000Z`,
          },
          offboarding: { status: "none" },
          dispatch: {
            eligible: allVehicleReady,
            blockedReasons,
          },
        },
      };
    },
    readRegistryContracts: async () => [
      {
        contractId: priorContractId,
        vehicleId,
        partnerId: fleetPartnerId,
        partnerType: "fleet_partner",
        contractType: "fleet_participation_contract",
        startAt: `${target.documents.find((d) => d.documentType === "fleet_participation_contract")!.effectiveFrom}T00:00:00.000Z`,
        sourceSubmissionId: vehicleSubmissionId,
        status: state.contractRenewed ? "terminated" : "active",
        lifecycleStatus: "expired",
        endAt: `${stageADate}T23:59:59.000Z`,
        supersededByContractId: state.contractRenewed
          ? renewedContractId
          : null,
        supersededAt: state.contractRenewed
          ? `${stageBDate}T02:00:00.000Z`
          : null,
      },
      ...(state.contractRenewed
        ? [
            {
              contractId: renewedContractId,
              vehicleId,
              sourceSubmissionId: "sub_renewal_contract_update",
              status: "active",
              lifecycleStatus: "active",
              endAt: `${renewedUntil}T23:59:59.000Z`,
              supersededByContractId: null,
              supersededAt: null,
            },
          ]
        : []),
    ],
    readRegistryPolicies: async () => [
      {
        policyId: priorPolicyId,
        vehicleId,
        sourceSubmissionId: vehicleSubmissionId,
        status: "expired",
        lifecycleStatus: "expired",
        endAt: `${stageADate}T23:59:59.000Z`,
        supersededByPolicyId: state.insuranceRenewed ? renewedPolicyId : null,
        supersededAt: state.insuranceRenewed
          ? `${stageBDate}T02:05:00.000Z`
          : null,
      },
      ...(state.insuranceRenewed
        ? [
            {
              policyId: renewedPolicyId,
              vehicleId,
              sourceSubmissionId: "sub_renewal_insurance_update",
              status: "active",
              lifecycleStatus: "active",
              endAt: `${renewedUntil}T23:59:59.000Z`,
              supersededByPolicyId: null,
              supersededAt: null,
            },
          ]
        : []),
    ],
    readRenewalTargets: async () => ({
      fleetPartnerId,
      drivers: [
        {
          driverId,
          fleetPartnerId,
          ready: state.driverRenewed,
          reasonCodes: state.driverRenewed
            ? []
            : ["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED"],
        },
      ],
      vehicles: [
        {
          vehicleId,
          fleetPartnerId,
          plateNo,
          affiliations: [
            {
              affiliationId: "aff_original_unit",
              vehicleId,
              fleetPartnerId,
              affiliationType: "contracted_under",
              status: "active",
              sourceSubmissionId: vehicleSubmissionId,
              effectiveFrom: `${target.documents.find((d) => d.documentType === "fleet_participation_contract")!.effectiveFrom}T00:00:00.000Z`,
              effectiveUntil: target.contractEndAt,
            },
            ...(state.contractRenewed
              ? [
                  {
                    affiliationId: "aff_renewed_unit",
                    vehicleId,
                    fleetPartnerId,
                    affiliationType: "contracted_under",
                    status: "active",
                    sourceSubmissionId: "sub_renewal_contract_update",
                    effectiveFrom: `${renewedFrom}T00:00:00.000Z`,
                    effectiveUntil: `${renewedUntil}T23:59:59.000Z`,
                  },
                ]
              : []),
          ],
          ready: state.contractRenewed && state.insuranceRenewed,
          reasonCodes: [
            ...(state.contractRenewed
              ? []
              : [
                  "CONTRACT_INACTIVE",
                  "VEHICLE_DOCUMENT_MISSING",
                  "VEHICLE_AFFILIATION_MISSING",
                ]),
            ...(state.insuranceRenewed ? [] : ["INSURANCE_EXPIRED"]),
          ],
        },
      ],
    }),
    readDriverReadiness: async (id) => ({
      subjectType: "driver",
      subjectId: id,
      state: state.driverRenewed ? "ready" : "not_ready",
      reasonCodes: state.driverRenewed
        ? []
        : ["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED"],
    }),
    readVehicleReadiness: async (id) => {
      const reasons = [
        ...(state.contractRenewed
          ? []
          : [
              "CONTRACT_INACTIVE",
              "VEHICLE_DOCUMENT_MISSING",
              "VEHICLE_AFFILIATION_MISSING",
            ]),
        ...(state.insuranceRenewed ? [] : ["INSURANCE_EXPIRED"]),
      ];
      return {
        subjectType: "vehicle",
        subjectId: id,
        state: reasons.length === 0 ? "ready" : "not_ready",
        reasonCodes: reasons,
      };
    },
    readFleetSubmission: async (submissionId) => {
      const record = submissions.get(submissionId);
      if (!record) throw new Error(`missing submission ${submissionId}`);
      return structuredClone(record);
    },
    readFleetRenewalSubmissions: async (submissionType, subjectId) =>
      structuredClone(
        [...submissions.values()].filter(
          ({ submission }) =>
            submission.submissionType === submissionType &&
            [submission.subjectDriverId, submission.subjectVehicleId].includes(
              subjectId,
            ),
        ),
      ),
    readPreRenewalCandidates: async () => [
      {
        driverId: "drv-demo-001",
        vehicleId: "veh-demo-001",
        serviceBuckets: ["business_dispatch"],
        etaMinutes: 8,
      },
    ],
    openFleetRenewalNew: async (submissionType, subjectId) => {
      actions.push(`fleet-open-new:${submissionType}:${subjectId}`);
    },
    createFleetRenewalDraft: async (submissionType, subjectId) => {
      createdCounter++;
      const submissionId = `sub_renewal_${submissionType}`;
      actions.push(`fleet-create:${submissionType}:${submissionId}`);
      const isDriver = submissionType === "profile_correction";
      const detail = {
        submission: {
          submissionId,
          fleetPartnerId,
          submissionType,
          status: "draft",
          revisionNo: 1,
          subjectDriverId: isDriver ? subjectId : null,
          subjectVehicleId: isDriver ? null : subjectId,
          canonicalDriverId: isDriver ? subjectId : null,
          canonicalVehicleId: isDriver ? null : subjectId,
          canonicalContractId: isDriver ? null : priorContractId,
          canonicalPolicyId: isDriver ? null : priorPolicyId,
          submittedBy: null,
          reviewedBy: null,
          updatedAt: `${stageBDate}T01:00:00.000Z`,
        },
        driverDraft: isDriver
          ? {
              ...submissions.get(driverSubmissionId)!.driverDraft,
              submissionId,
              professionalDriverLicenseExpiry: renewedUntil,
              taxiDriverRegistrationExpiry: renewedUntil,
            }
          : null,
        vehicleDraft: isDriver ? null : { submissionId, plateNo },
        documents: [],
        reviewEvents: [],
      };
      submissions.set(submissionId, detail);
      return makeReceipt(
        "/fleet-partner/supply-submissions/renewals",
        { submissionType },
        structuredClone(detail),
        `req-create-${createdCounter}`,
      );
    },
    uploadFleetRenewalDocument: async (spec: R14DocumentUploadSpec) => {
      docCounter++;
      const detail = submissions.get(spec.submissionId)!;
      const documentId = `doc_renewed_${docCounter}_${spec.documentType}`;
      const digest = sha256(`renewed-bytes-${documentId}`);
      const docRecord = {
        documentId,
        submissionId: spec.submissionId,
        documentType: spec.documentType,
        effectiveFrom: spec.effectiveFrom,
        effectiveUntil: spec.effectiveUntil,
        checksumSha256: digest,
        fileSize: 312,
        reviewStatus: "pending",
      };
      detail.documents.push(docRecord);
      detail.submission.revisionNo = Number(detail.submission.revisionNo) + 1;
      actions.push(`fleet-upload:${spec.submissionType}:${spec.documentType}`);
      return makeReceipt(
        `/fleet-partner/supply-submissions/${spec.submissionId}/documents/confirm`,
        {
          expectedRevisionNo: spec.expectedRevisionNo,
          documentType: spec.documentType,
          effectiveFrom: spec.effectiveFrom,
          effectiveUntil: spec.effectiveUntil,
        },
        structuredClone(docRecord),
        `req-upload-${docCounter}`,
      );
    },
    readbackFleetDocument: async (_submissionId, documentId) => {
      const digest = sha256(`renewed-bytes-${documentId}`);
      return {
        sha256: digest,
        readbackSha256: digest,
        bytes: 312,
        scanState: "clean",
      };
    },
    submitFleetRenewal: async (submissionId, expectedRevisionNo) => {
      const detail = submissions.get(submissionId)!;
      detail.submission.status = "submitted";
      detail.submission.submittedBy = fleetRole.actorId;
      detail.submission.revisionNo = expectedRevisionNo + 1;
      detail.reviewEvents.push({
        eventId: `evt-submit-${submissionId}`,
        submissionId,
        eventType: "submitted",
        actorId: fleetRole.actorId,
      });
      actions.push(`fleet-submit:${submissionId}`);
      return makeReceipt(
        `/fleet-partner/supply-submissions/${submissionId}/submit`,
        { expectedRevisionNo },
        structuredClone(detail),
        `req-submit-${submissionId}`,
      );
    },
    openAdminSupplyReview: async (submissionId) => {
      actions.push(`admin-open:${submissionId}`);
    },
    startAdminSupplyReview: async (submissionId, expectedRevisionNo) => {
      const detail = submissions.get(submissionId)!;
      detail.submission.status = "in_review";
      detail.submission.reviewStartedBy = adminRole.principalId;
      detail.submission.revisionNo = expectedRevisionNo + 1;
      detail.reviewEvents.push({
        eventId: `evt-start-${submissionId}`,
        submissionId,
        eventType: "review_started",
        actorId: adminRole.principalId,
      });
      actions.push(`admin-start:${submissionId}`);
      return makeReceipt(
        `/admin/supply-review/submissions/${submissionId}/start`,
        { expectedRevisionNo },
        structuredClone(detail.submission),
        `req-start-${submissionId}`,
      );
    },
    approveAdminSupplyReview: async (submissionId, expectedRevisionNo) => {
      const detail = submissions.get(submissionId)!;
      detail.submission.status = "approved";
      detail.submission.reviewedBy = adminRole.principalId;
      detail.submission.reviewedAt = `${stageBDate}T02:10:00.000Z`;
      detail.submission.revisionNo = expectedRevisionNo + 1;
      for (const doc of detail.documents) doc.reviewStatus = "approved";
      detail.reviewEvents.push({
        eventId: `evt-approve-${submissionId}`,
        submissionId,
        eventType: "approved",
        actorId: adminRole.principalId,
      });
      const subType = detail.submission.submissionType;
      if (subType === "profile_correction") {
        state.driverRenewed = true;
      } else if (subType === "contract_update") {
        state.contractRenewed = true;
        detail.submission.canonicalContractId = renewedContractId;
      } else if (subType === "insurance_update") {
        state.insuranceRenewed = true;
        detail.submission.canonicalPolicyId = renewedPolicyId;
      }
      actions.push(`admin-approve:${submissionId}`);
      return makeReceipt(
        `/admin/supply-review/submissions/${submissionId}/approve`,
        { expectedRevisionNo },
        structuredClone(detail.submission),
        `req-approve-${submissionId}`,
      );
    },
    readAudit: async (submissionId) => [
      {
        auditId: `audit-${submissionId}`,
        resourceId: submissionId,
        moduleName: "fleet-partner",
        actionName: "create_supply_submission_renewal",
        actorId: fleetRole.actorId,
      },
    ],
    readDispatchJobState: async (targetOrderId, targetJobId) => ({
      orderId: targetOrderId,
      dispatchJobId: targetJobId,
      jobOrderId: targetOrderId,
      orderStatus: state.orderStatus,
      jobStatus: state.jobStatus,
      lastDispatchFailureReason: state.lastDispatchFailureReason,
      reservationHoldStatus: state.reservationHoldStatus,
      exceptionHold: state.exceptionHold ? { ...state.exceptionHold } : null,
      otherOpenJobIds: [...state.otherOpenJobIds],
    }),
    releaseOrderExceptionHold: async (command) => {
      releaseHoldCalls.push(command);
      actions.push("release-exception-hold");
      if (
        state.orderStatus !== "exception_hold" ||
        state.reservationHoldStatus !== "exception_hold"
      ) {
        throw new JourneyFailure("ops-api", 409, "ORDER_NOT_IN_EXCEPTION_HOLD");
      }
      state.orderStatus = "ready_for_dispatch";
      state.reservationHoldStatus = "requested";
      if (state.exceptionHold) {
        state.exceptionHold = { ...state.exceptionHold, hasResolution: true };
      }
      return {
        orderId: command.orderId,
        status: state.orderStatus,
        reservationHoldStatus: state.reservationHoldStatus,
      };
    },
    reopenOrderDispatch: async (command) => {
      reopenDispatchCalls.push(command);
      actions.push("reopen-dispatch");
      if (state.orderStatus !== "ready_for_dispatch") {
        throw new JourneyFailure(
          "ops-api",
          409,
          "ORDER_NOT_READY_FOR_DISPATCH",
        );
      }
      state.priorFailedJobId = state.activeDispatchJobId;
      const nextJobId = "job_stage_b_reopened_002";
      state.activeDispatchJobId = nextJobId;
      if (state.heartbeatSent) {
        state.jobStatus = "reserved";
        state.orderStatus = "preassigned";
      } else {
        state.jobStatus = "failed";
        state.orderStatus = "exception_hold";
        state.reservationHoldStatus = "exception_hold";
        state.exceptionHold = {
          reasonCode: "no_eligible_supply",
          dispatchJobId: nextJobId,
          hasResolution: false,
          hasOverrideRequest: false,
        };
      }
      return {
        dispatchJobId: nextJobId,
        status: state.jobStatus,
        orderId: command.orderId,
      };
    },
    redispatchOrder: async (command) => {
      redispatchCalls.push(command);
      actions.push(`redispatch:${command.reasonCode}`);
      const nextJobId = "job_stage_b_redispatched_002";
      state.activeDispatchJobId = nextJobId;
      state.jobStatus = "matching";
      state.orderStatus = "redispatch_required";
      state.lastDispatchFailureReason = command.reasonCode;
      return {
        dispatchJobId: nextJobId,
        status: "matching",
        orderId: command.orderId,
      };
    },
    readPostRenewalCandidates: async (activeJobId) => {
      expect(activeJobId).toBe(state.activeDispatchJobId);
      return state.driverRenewed &&
        state.contractRenewed &&
        state.insuranceRenewed &&
        state.heartbeatSent
        ? [
            {
              driverId,
              vehicleId,
              serviceBuckets: ["business_dispatch"],
              eligibilityDecision: "eligible",
              hardReasonCodes: [],
              etaMinutes: 6,
            },
          ]
        : [];
    },
  };
}

describe("R14 manifest & Stage A provenance validation", () => {
  it("validates zero-candidate Stage A and uniquely valid Stage B manifests", () => {
    const stageAManifest = parseR14PriorTargetManifest(
      JSON.stringify({
        schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
        decision: "stageA",
        repository: R14_REPOSITORY,
        definitionSha,
        runtimeSha,
        evaluatedUtcDate: stageBDate,
        candidateCount: 0,
        officialArtifact: null,
        target: null,
      }),
      expectedStageBContext,
    );
    expect(stageAManifest.decision).toBe("stageA");
    expect(stageAManifest.target).toBeNull();

    const stageBManifest = parseR14PriorTargetManifest(
      JSON.stringify({
        schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
        decision: "stageB",
        repository: R14_REPOSITORY,
        definitionSha,
        runtimeSha,
        evaluatedUtcDate: stageBDate,
        candidateCount: 1,
        officialArtifact,
        target: makeStageATarget(stageADate),
      }),
      expectedStageBContext,
    );
    expect(stageBManifest.decision).toBe("stageB");
    if (stageBManifest.decision === "stageB") {
      expect(stageBManifest.target.driverId).toBe(driverId);
      expect(stageBManifest.target.vehicleId).toBe(vehicleId);
      expect(stageBManifest.target.documents).toHaveLength(5);
    }
  });

  it("builds Stage A projection on same UTC day and rejects rollover or secret leakage", () => {
    const stageAContext: R14ExpectedContext = {
      ...expectedStageBContext,
      currentUtcDate: stageADate,
    };
    const target = makeStageATarget(stageADate);
    const projection = buildR14StageAProjection(target, stageAContext);
    expect(projection.approvedUtcDate).toBe(stageADate);
    expect(projection.documents).toHaveLength(5);

    // If UTC day changed before Stage A approval persisted, fail closed.
    expect(() =>
      buildR14StageAProjection(target, expectedStageBContext),
    ).toThrow(/utc-day-changed-before-approval/);

    // Stage B manifest rejects a target whose approvedUtcDate has not rolled over.
    expect(() =>
      parseR14PriorTargetManifest(
        JSON.stringify({
          schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
          decision: "stageB",
          repository: R14_REPOSITORY,
          definitionSha,
          runtimeSha,
          evaluatedUtcDate: stageADate,
          candidateCount: 1,
          officialArtifact,
          target,
        }),
        stageAContext,
      ),
    ).toThrow(/utc-rollover-not-reached/);

    // Secret material inside target is rejected.
    expect(() =>
      buildR14StageAProjection(
        {
          ...target,
          nonce: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123456",
        },
        stageAContext,
      ),
    ).toThrow(/secret-value/);
  });
});

describe("R14 Stage B controlled helper ports", () => {
  it("restores available setup, proves expiry denial, executes 3 typed Fleet/Admin UI renewals, and verifies supersession + dispatch recovery", async () => {
    const ports = createStageBPorts();
    const result = await runR14StageBRenewalLifecycle(ports);

    expect(result.schema).toBe(R14_STAGE_B_SCHEMA);
    expect(result.driverId).toBe(driverId);
    expect(result.vehicleId).toBe(vehicleId);
    expect(result.renewedContractId).toBe(renewedContractId);
    expect(result.renewedPolicyId).toBe(renewedPolicyId);
    expect(result.preRenewalSetup.absentFromNormalDispatchCandidates).toBe(
      true,
    );
    expect(result.preRenewalSetup.driverAuthRefusal).toBe(
      "DRIVER_CERT_INVALID",
    );
    expect(result.postRenewalVerification).toEqual({
      sameCanonicalDriverId: true,
      sameCanonicalVehicleId: true,
      priorContractSupersededBy: renewedContractId,
      priorPolicySupersededBy: renewedPolicyId,
      driverReadinessState: "ready",
      vehicleReadinessState: "ready",
      driverDispatchEligible: true,
      vehicleDispatchEligible: true,
      activeDispatchJobId: "job_stage_b_main_001",
      dispatchRecoveryAction: "reused",
      orderStatusBeforeAssign: "preassigned",
      dispatchJobStatusBeforeAssign: "reserved",
      preRecoveryOrderStatus: "preassigned",
      preRecoveryJobStatus: "reserved",
      preRecoveryFailureReason: "NONE",
      redispatchReasonCode: null,
      presentInNormalDispatchCandidates: true,
      driverSessionRestored: true,
      initialHeartbeatAccepted: true,
      renewedAffiliationId: "aff_renewed_unit",
    });
    expect(ports.actions).toEqual([
      "restore-available",
      "expired-driver-auth-refusal",
      `fleet-open-new:profile_correction:${driverId}`,
      "fleet-create:profile_correction:sub_renewal_profile_correction",
      "fleet-upload:profile_correction:professional_driver_license",
      "fleet-upload:profile_correction:taxi_driver_registration",
      "fleet-submit:sub_renewal_profile_correction",
      "admin-open:sub_renewal_profile_correction",
      "admin-start:sub_renewal_profile_correction",
      "admin-approve:sub_renewal_profile_correction",
      `fleet-open-new:contract_update:${vehicleId}`,
      "fleet-create:contract_update:sub_renewal_contract_update",
      "fleet-upload:contract_update:fleet_participation_contract",
      "fleet-upload:contract_update:vehicle_registration",
      "fleet-submit:sub_renewal_contract_update",
      "admin-open:sub_renewal_contract_update",
      "admin-start:sub_renewal_contract_update",
      "admin-approve:sub_renewal_contract_update",
      `fleet-open-new:insurance_update:${vehicleId}`,
      "fleet-create:insurance_update:sub_renewal_insurance_update",
      "fleet-upload:insurance_update:insurance_policy",
      "fleet-submit:sub_renewal_insurance_update",
      "admin-open:sub_renewal_insurance_update",
      "admin-start:sub_renewal_insurance_update",
      "admin-approve:sub_renewal_insurance_update",
      "rebind-driver",
      "initial-driver-heartbeat",
    ]);
  });

  it("requires current affiliation rows even when a readiness double omits the affiliation reason", async () => {
    const ports = createStageBPorts();
    const targets = await ports.readRenewalTargets();
    delete records(targets.vehicles)[0]!.affiliations;
    ports.readRenewalTargets = async () => targets;
    const readiness = await ports.readVehicleReadiness(vehicleId);
    readiness.reasonCodes = records(targets.vehicles)[0]!.reasonCodes = [
      "CONTRACT_INACTIVE",
      "INSURANCE_EXPIRED",
      "VEHICLE_DOCUMENT_MISSING",
    ];
    ports.readVehicleReadiness = async () => readiness;
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      /vehicle-affiliation-expiry-provenance-invalid/,
    );
    expect(ports.actions).toEqual(["restore-available"]);
    expect(ports.state.submissions.size).toBe(2);
  });

  it.each([
    "missing",
    "revoked",
    "foreign-fleet",
    "wrong-source",
    "wrong-date",
    "ambiguous",
    "lost-history",
  ])(
    "rejects %s renewed affiliation before restoring driver authority",
    async (failure) => {
      const ports = createStageBPorts();
      const read = ports.readRenewalTargets;
      ports.readRenewalTargets = async () => {
        const result = await read();
        if (!ports.state.insuranceRenewed) return result;
        const vehicle = records(result.vehicles)[0]!;
        const rows = records(vehicle.affiliations);
        vehicle.affiliations = rows;
        const renewed = rows.find(
          (a) => a.sourceSubmissionId === "sub_renewal_contract_update",
        )!;
        if (failure === "missing")
          vehicle.affiliations = rows.filter((a) => a !== renewed);
        if (failure === "revoked") renewed.status = "inactive";
        if (failure === "foreign-fleet")
          renewed.fleetPartnerId = "fleet-foreign";
        if (failure === "wrong-source")
          renewed.sourceSubmissionId = vehicleSubmissionId;
        if (failure === "wrong-date")
          renewed.effectiveUntil = `${stageADate}T23:59:59.000Z`;
        if (failure === "ambiguous")
          rows.push({ ...renewed, affiliationId: "aff-duplicate" });
        if (failure === "lost-history") vehicle.affiliations = [renewed];
        return result;
      };
      await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
        /renewed-affiliation-provenance-invalid/,
      );
      expect(ports.state.driverBound).toBe(false);
      expect(ports.state.heartbeatSent).toBe(false);
    },
  );

  it.each([
    "manual_hold",
    "contract_missing",
    "contract_draft",
    "contract_terminated",
    "insurance_missing",
    "insurance_pending",
    "insurance_cancelled",
    "exclusivity_missing",
    "exclusivity_pending_review",
    "exclusivity_expired",
    "exclusivity_revoked",
    "exclusivity_rejected",
    "exclusivity_operator_unbound",
    "exclusivity_other_operator",
    "offboarding_pending_debranding",
  ] satisfies SupplyDispatchBlockReason[])(
    "rejects Registry %s alongside both expiry reasons before renewal writes",
    async (reason) => {
      const ports = createStageBPorts();
      const vehicle = await ports.readRegistryVehicle(vehicleId);
      object(object(vehicle.supplyLifecycle).dispatch).blockedReasons = [
        "contract_expired",
        "insurance_expired",
        reason,
      ];
      ports.readRegistryVehicle = async () => vehicle;
      await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
        "r14-stage-b:vehicle-pre-renewal-registry-state-invalid",
      );
      expect(ports.actions).toEqual(["restore-available"]);
      expect(ports.state.submissions.size).toBe(2);
      expect(ports.state.driverBound).toBe(false);
    },
  );

  it.each([
    ["exclusivity not approved", "vehicle", "exclusivityApproved", false],
    ["insurance not expired", "vehicle", "insuranceStatus", "valid"],
    ["contract not expired", "contract", "lifecycleStatus", "active"],
    ["policy not expired", "insurance", "lifecycleStatus", "active"],
    ["offboarding completed", "offboarding", "status", "completed"],
    ["dispatch already eligible", "dispatch", "eligible", true],
    ["missing reasons", "dispatch", "blockedReasons", undefined],
    [
      "unknown reason",
      "dispatch",
      "blockedReasons",
      ["contract_expired", "insurance_expired", "unknown_hold"],
    ],
    [
      "legacy reasons",
      "dispatch",
      "blockedReasons",
      ["contract_inactive", "insurance_invalid"],
    ],
  ])(
    "retains %s rejection before renewal writes",
    async (_label, section, field, value) => {
      const ports = createStageBPorts();
      const vehicle = await ports.readRegistryVehicle(vehicleId);
      const container =
        section === "vehicle"
          ? vehicle
          : object(object(vehicle.supplyLifecycle)[String(section)]);
      container[String(field)] = value;
      ports.readRegistryVehicle = async () => vehicle;
      await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
        "r14-stage-b:vehicle-pre-renewal-registry-state-invalid",
      );
      expect(ports.actions).toEqual(["restore-available"]);
      expect(ports.state.submissions.size).toBe(2);
    },
  );

  it("checks expiry and candidate absence before auth refusal, then all canonical/readiness reads before binding", async () => {
    const ports = createStageBPorts();
    const reads = new Set<string>();
    const methods = [
      "readRegistryDriver",
      "readRegistryVehicle",
      "readRegistryContracts",
      "readRegistryPolicies",
      "readDriverReadiness",
      "readVehicleReadiness",
    ] as const;
    const trackRead =
      <T>(method: string, read: (id: string) => Promise<T>) =>
      async (id: string) => {
        reads.add(
          `${ports.state.insuranceRenewed ? "after" : "before"}:${method}`,
        );
        return read(id);
      };
    ports.readRegistryDriver = trackRead(
      "readRegistryDriver",
      ports.readRegistryDriver,
    );
    ports.readRegistryVehicle = trackRead(
      "readRegistryVehicle",
      ports.readRegistryVehicle,
    );
    ports.readRegistryContracts = trackRead(
      "readRegistryContracts",
      ports.readRegistryContracts,
    );
    ports.readRegistryPolicies = trackRead(
      "readRegistryPolicies",
      ports.readRegistryPolicies,
    );
    ports.readDriverReadiness = trackRead(
      "readDriverReadiness",
      ports.readDriverReadiness,
    );
    ports.readVehicleReadiness = trackRead(
      "readVehicleReadiness",
      ports.readVehicleReadiness,
    );
    const readPre = ports.readPreRenewalCandidates;
    ports.readPreRenewalCandidates = async () => {
      reads.add("pre-candidates");
      return readPre();
    };
    const probe = ports.probeExpiredDriverAuth;
    ports.probeExpiredDriverAuth = async (id) => {
      expect([...reads]).toEqual([
        ...methods.map((m) => `before:${m}`),
        "pre-candidates",
      ]);
      return probe(id);
    };
    const rebind = ports.rebindDriverSession;
    ports.rebindDriverSession = async (id) => {
      for (const method of methods)
        expect(reads.has(`after:${method}`)).toBe(true);
      await rebind(id);
    };
    await runR14StageBRenewalLifecycle(ports);
  });

  it.each([
    "wrong-code",
    "wrong-subject",
    "wrong-runtime",
    "suspended",
    "unrelated-hold",
    "missing-details",
    "wrong-status",
    "transport",
  ])("fails closed on %s auth refusal before any renewal", async (failure) => {
    const ports = createStageBPorts();
    const refusal = expiredAuthRefusal();
    if (failure === "wrong-code") refusal.data.error.code = "FORBIDDEN";
    if (failure === "wrong-subject")
      refusal.data.error.details.driverId = "drv_foreign";
    if (failure === "wrong-runtime")
      refusal.headers.set("x-drts-candidate-sha", "c".repeat(40));
    if (failure === "suspended")
      refusal.data.error.details.lifecycleStatus = "suspended";
    if (failure === "unrelated-hold")
      refusal.data.error.details.eligibilityBlockedReasons.push("manual_hold");
    if (failure === "missing-details")
      refusal.data.error.details = {} as typeof refusal.data.error.details;
    if (failure === "wrong-status") refusal.status = 200;
    ports.probeExpiredDriverAuth = async () => {
      if (failure === "transport")
        throw new JourneyFailure("publicApi:transport");
      return refusal;
    };
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      failure === "transport"
        ? /publicApi:transport/
        : /expired-driver-auth-refusal-invalid/,
    );
    expect(ports.state.submissions.size).toBe(2);
    expect(ports.state.driverBound).toBe(false);
    expect(ports.state.heartbeatSent).toBe(false);
  });

  it("rejects wrong session/realm/scope, same actor, unrelated hold, foreign target, stale revision, unknown ACK, missing approval, remaining hold, and terminal job", async () => {
    const negativeCases: Array<{
      label: string;
      mutate: (ports: ReturnType<typeof createStageBPorts>) => void;
      expected: RegExp;
    }> = [
      {
        label: "wrong Fleet realm/scope",
        mutate: (p) => {
          p.readFleetSession = async () => ({
            active: true,
            identity: {
              realm: "partner",
              authMode: "jwt_bearer",
              actorType: "partner_api_key",
              partnerId: fleetPartnerId,
              tenantId,
              actorId: fleetRole.actorId,
              scopes: ["billing:read"],
            },
          });
        },
        expected: /r14-fleet:session-realm-tenant-or-scope-invalid/,
      },
      {
        label: "reviewer same as Fleet submitter",
        mutate: (p) => {
          p.adminRole = { ...adminRole, principalId: fleetRole.actorId };
        },
        expected: /r14-admin:session-realm-or-distinct-actor-invalid/,
      },
      {
        label: "driver still offline after setup",
        mutate: (p) => {
          p.restoreDriverAvailable = async () => {};
        },
        expected: /r14-stage-b:driver-pre-renewal-registry-state-invalid/,
      },
      {
        label: "unrelated manual suspension hold on vehicle",
        mutate: (p) => {
          p.readVehicleReadiness = async (id) => ({
            subjectType: "vehicle",
            subjectId: id,
            state: "suspended",
            reasonCodes: ["INSURANCE_EXPIRED", "MANUALLY_SUSPENDED"],
          });
        },
        expected: /r14-stage-b:vehicle-pre-renewal-readiness-reasons-invalid/,
      },
      {
        label: "expired pair unexpectedly present in pre-renewal candidates",
        mutate: (p) => {
          p.readPreRenewalCandidates = async () => [{ driverId, vehicleId }];
        },
        expected: /r14-stage-b:expired-pair-present-in-pre-renewal-candidates/,
      },
      {
        label: "foreign target returned on renewal draft creation",
        mutate: (p) => {
          const orig = p.createFleetRenewalDraft;
          p.createFleetRenewalDraft = async (type, subjectId) => {
            const res = await orig(type, subjectId);
            if (type === "insurance_update") {
              (
                res.data.submission as Record<string, unknown>
              ).canonicalVehicleId = "veh_foreign_999";
            }
            return res;
          };
        },
        expected: /r14-stage-b:insurance_update:target-vehicle-mismatch/,
      },
      {
        label: "stale revision on submit",
        mutate: (p) => {
          const orig = p.submitFleetRenewal;
          p.submitFleetRenewal = async (submissionId, expectedRevisionNo) => {
            const res = await orig(submissionId, expectedRevisionNo);
            return { ...res, body: { expectedRevisionNo: 999 } };
          };
        },
        expected: /submit-expected-revision-mismatch/,
      },
      {
        label: "unknown ACK on UI POST",
        mutate: (p) => {
          p.startAdminSupplyReview = async () => {
            throw new JourneyFailure("r14-ui-post:ack-unknown");
          };
        },
        expected: /r14-ui-post:ack-unknown/,
      },
      {
        label: "approval absent on canonical readback",
        mutate: (p) => {
          const orig = p.approveAdminSupplyReview;
          p.approveAdminSupplyReview = async (id, rev) => {
            const res = await orig(id, rev);
            p.state.submissions.get(id)!.submission.status = "in_review";
            return res;
          };
        },
        expected: /canonical-approval-readback-invalid/,
      },
      {
        label: "remaining readiness hold after all three approvals",
        mutate: (p) => {
          const orig = p.readVehicleReadiness;
          p.readVehicleReadiness = async (id) =>
            p.state.insuranceRenewed
              ? {
                  subjectType: "vehicle",
                  subjectId: id,
                  state: "not_ready",
                  reasonCodes: ["INSURANCE_EXPIRED"],
                }
              : orig(id);
        },
        expected: /r14-stage-b:post-renewal-readiness-holds-remained/,
      },
      {
        label: "terminal dispatch job before post-renewal assignment",
        mutate: (p) => {
          p.state.jobStatus = "failed";
        },
        expected: /r14-stage-b:dispatch-job-or-order-terminal-before-assign/,
      },
    ];

    for (const { label, mutate, expected } of negativeCases) {
      const ports = createStageBPorts();
      mutate(ports);
      await expect(runR14StageBRenewalLifecycle(ports), label).rejects.toThrow(
        expected,
      );
      expect(ports.state.driverBound).toBe(false);
      expect(ports.state.heartbeatSent).toBe(false);
    }
  });
});

describe("R14 Playwright-shaped UI POST capture", () => {
  it("captures single Fleet or Admin same-origin POST with durable before-forward custody and rejects duplicate/wrong-runtime", async () => {
    for (const [count, responseSha, includeRequestHeaderId, shouldPass] of [
      [1, runtimeSha, false, true],
      [1, runtimeSha, true, true],
      [2, runtimeSha, true, false],
      [1, "wrong-runtime", true, false],
    ] as const) {
      const listeners: Array<
        (request: { url(): string; method(): string }) => void
      > = [];
      let deliver!: (response: unknown) => void;
      let predicate!: (response: never) => boolean;
      let routeHandler!: (route: never) => Promise<void>;
      const sequence: string[] = [];
      const page = {
        on: (
          _event: string,
          listener: (request: { url(): string; method(): string }) => void,
        ) => {
          listeners.push(listener);
        },
        off: (
          _event: string,
          listener: (request: { url(): string; method(): string }) => void,
        ) => {
          listeners.splice(listeners.indexOf(listener), 1);
        },
        waitForResponse: (matches: (response: never) => boolean) => {
          predicate = matches;
          return new Promise((resolve) => {
            deliver = resolve;
          });
        },
        route: async (_matcher: unknown, handler: typeof routeHandler) => {
          routeHandler = handler;
        },
        unroute: async () => {},
      } as unknown as Page;

      const request = {
        url: () =>
          "https://fleet.example/control-plane-proxy/fleet-partner/supply-submissions/renewals",
        method: () => "POST",
        headers: () => ({
          ...(includeRequestHeaderId ? { "x-request-id": "req-r14-001" } : {}),
          "idempotency-key": "idem-r14-001",
        }),
        postData: () =>
          JSON.stringify({
            submissionType: "insurance_update",
            subjectVehicleId: vehicleId,
          }),
        postDataJSON: () => ({
          submissionType: "insurance_update",
          subjectVehicleId: vehicleId,
        }),
      };
      const response = {
        url: request.url,
        request: () => request,
        status: () => 201,
        headers: () => ({ "x-drts-candidate-sha": responseSha }),
        json: async () => ({
          data: {
            submission: {
              submissionId: "sub_renewal_001",
              status: "draft",
            },
          },
          meta: { request_id: "req-r14-001" },
        }),
      };

      const run = captureR14UiPost(
        page,
        "https://fleet.example",
        "/fleet-partner/supply-submissions/renewals",
        runtimeSha,
        async () => {
          for (let n = 0; n < count; n++) {
            listeners.forEach((listener) => listener(request));
            await routeHandler({
              request: () => request,
              fallback: async () => {
                sequence.push("forward");
                if (predicate(response as never)) deliver(response);
              },
              abort: async () => {},
            } as never);
          }
        },
        async (_intent, forward) => {
          sequence.push("durable-intent");
          await forward();
        },
      );

      if (shouldPass) {
        await expect(run).resolves.toMatchObject({
          requestId: "req-r14-001",
          idempotencyKey: "idem-r14-001",
          status: 201,
        });
      } else {
        await expect(run).rejects.toThrow();
      }
      expect(listeners).toHaveLength(0);
      expect(sequence.slice(0, 2)).toEqual(["durable-intent", "forward"]);
    }
  });
});

function extractActualR14Caller(sourceText: string) {
  const source = ts.createSourceFile(
    "owned-business.spec.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let closure: ts.ArrowFunction | undefined;
  let insideRecoveryElse = false;
  let normalCalls = 0;
  let recoveryCalls = 0;
  let secondSupplyCalls = 0;

  function visit(node: ts.Node, normal = false) {
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(source) === "RECOVERY_ONLY"
    ) {
      ts.forEachChild(node.thenStatement, (child) => visit(child, false));
      if (node.elseStatement) visit(node.elseStatement, true);
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "runExistingR14"
    ) {
      closure = node.initializer as ts.ArrowFunction;
      insideRecoveryElse = normal;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "runExistingR14"
    ) {
      if (normal) normalCalls++;
      else recoveryCalls++;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "provisionSupply" &&
      node.arguments[0]?.getText(source) === "extraSupply"
    ) {
      if (normal) secondSupplyCalls++;
    }
    ts.forEachChild(node, (child) => visit(child, normal));
  }
  visit(source);

  expect(closure, "actual R14 normal caller node missing").toBeDefined();
  expect(
    insideRecoveryElse,
    "R14 caller must run only in original FULL branch",
  ).toBe(true);
  expect(normalCalls).toBe(2);
  expect(recoveryCalls).toBe(0);
  expect(secondSupplyCalls).toBe(1);

  const printed = ts.transpileModule(
    `const runExistingR14 = ${closure!.getText(source)};`,
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.None,
      },
    },
  ).outputText;
  return new Function(
    "bindings",
    `with (bindings) { ${printed} return runExistingR14; }`,
  ) as (bindings: Record<string, unknown>) => (
    phase: "provision" | "dispatch",
    dispatchContext?: {
      orderId: string;
      dispatchJobId: string;
      initialJobStatus: string;
      preCandidates: Array<Record<string, unknown>>;
    },
  ) => Promise<{
    dispatchJobId: string;
    candidates: Array<Record<string, unknown>>;
  }>;
}

// Execute the shipped binding, first-heartbeat gate, dispatch continuation and
// cleanup with the caller. Only browser/network I/O is supplied by the fixture.
function extractActualDriverFlow(sourceText: string) {
  const source = ts.createSourceFile(
    "owned-business.spec.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const arrows = new Map<string, string>();
  let initialHeartbeat: ts.Statement | undefined;
  let cleanup: ts.IfStatement | undefined;
  let dispatchStatements: ts.Statement[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ["bindDriverDeviceSession", "heartbeat"].includes(
        node.name.getText(source),
      )
    ) {
      arrows.set(node.name.getText(source), node.initializer!.getText(source));
    }
    if (
      ts.isCallExpression(node) &&
      node.getText(source) === 'heartbeat(null, "available", 1)' &&
      ts.isAwaitExpression(node.parent) &&
      ts.isExpressionStatement(node.parent.parent)
    ) {
      const statement = node.parent.parent;
      initialHeartbeat = ts.isIfStatement(statement.parent)
        ? statement.parent
        : statement;
    }
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(source) === "bindingId && deviceId"
    )
      cleanup = node;
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "effectiveDispatch"
    ) {
      const statement = node.parent.parent as ts.VariableStatement;
      const block = statement.parent as ts.Block;
      const start = block.statements.indexOf(statement);
      const end = block.statements.findIndex(
        (s, index) =>
          index > start && s.getText(source).startsWith("const taskList ="),
      );
      dispatchStatements = [...block.statements.slice(start, end)];
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(arrows.size).toBe(2);
  expect(initialHeartbeat).toBeDefined();
  expect(cleanup).toBeDefined();
  expect(dispatchStatements.length).toBeGreaterThan(0);
  const compiled = ts.transpileModule(
    `
    const bindDriverDeviceSession = ${arrows.get("bindDriverDeviceSession")};
    const heartbeat = ${arrows.get("heartbeat")};
    return {
      bindDriverDeviceSession, heartbeat,
      initialHeartbeat: async () => { ${initialHeartbeat!.getText(source)} },
      dispatchAndAssign: async () => { ${dispatchStatements.map((s) => s.getText(source)).join("\n")} },
      cleanup: async () => { ${cleanup!.getText(source)} },
    };`,
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.None,
      },
    },
  ).outputText;
  return new Function("bindings", `with (bindings) { ${compiled} }`) as (
    bindings: Record<string, unknown>,
  ) => {
    bindDriverDeviceSession: (...args: unknown[]) => Promise<void>;
    heartbeat: (...args: unknown[]) => Promise<void>;
    initialHeartbeat: () => Promise<void>;
    dispatchAndAssign: () => Promise<void>;
    cleanup: () => Promise<void>;
  };
}

describe("actual normal caller AST wiring (old RED -> new GREEN)", () => {
  const specPath = resolve(
    "tests/e2e/owned-referral-business-journey/owned-business.spec.ts",
  );
  const currentSource = process.env.R14_TEST_CALLER_GIT_REF
    ? execFileSync(
        "git",
        [
          "show",
          `${process.env.R14_TEST_CALLER_GIT_REF}:tests/e2e/owned-referral-business-journey/owned-business.spec.ts`,
        ],
        { encoding: "utf8" },
      )
    : readFileSync(specPath, "utf8");

  // Execute both shipped call sites and stop at the first Fleet request. The
  // captured POST body goes through the real in-memory Fleet services below.
  function driverProvisioning() {
    const source = ts.createSourceFile(
      specPath,
      currentSource,
      ts.ScriptTarget.Latest,
      true,
    );
    let provision: ts.Expression | undefined;
    const calls: ts.CallExpression[] = [];
    function visit(node: ts.Node) {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === "provisionSupply"
      )
        provision = node.initializer;
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(source) === "provisionSupply"
      )
        calls.push(node);
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(calls.map((c) => c.arguments[0]?.getText(source))).toEqual([
      "firstSupply",
      "extraSupply",
    ]);
    const { outputText } = ts.transpileModule(
      `const provisionSupply = ${provision!.getText(source)};
       return {
         first: () => ${calls[0]!.getText(source)},
         second: () => ${calls[1]!.getText(source)},
         withContact: (contact) => provisionSupply(firstSupply, nonce, contact, currentUtcDate),
       };`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    );
    const stop = new Error("captured Fleet request");
    const call = vi.fn().mockRejectedValue(stop);
    const guard = vi.fn(assertSafeOperationalDriverContactFixture);
    const run = new Function("bindings", `with (bindings) { ${outputText} }`)({
      firstSupply: {},
      extraSupply: {},
      nonce,
      phone: "0900000101",
      currentUtcDate: stageADate,
      start: () => "2026-11-21",
      future: () => renewedUntil,
      assertSafeOperationalDriverContactFixture: guard,
      call,
    }) as {
      first: () => Promise<void>;
      second: () => Promise<void>;
      withContact: (contact: {
        email?: string;
        mobile?: string;
      }) => Promise<void>;
    };
    return { run, call, guard, stop };
  }

  it.each([
    { mobile: "0900000091" },
    { email: "owned@example.org", mobile: "0900000091" },
    { email: "owned@reserved.invalid" },
    { email: "owned@reserved.invalid", mobile: "0900000101" },
  ])(
    "rejects unsafe driver contact %j before any Fleet request",
    async (contact) => {
      const { run, call } = driverProvisioning();
      await expect(run.withContact(contact)).rejects.toThrow(
        /driver onboarding fixture/,
      );
      expect(call).not.toHaveBeenCalled();
    },
  );

  it("submits both FULL driver bodies with distinct guarded contacts when onboarding notifications are enabled", async ({
    onTestFinished,
  }) => {
    vi.stubEnv("DRIVER_ONBOARDING_NOTIFICATIONS_ENABLED", "true");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${stageADate}T10:00:00Z`));
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    const { run, call, guard, stop } = driverProvisioning();
    const {
      supplySubmissionService: service,
      supplyDocumentService: documents,
    } = createFleetFixture();
    const actor = fleetRole.actorId;
    const contacts = [];
    const pdf = getOperationalDocumentFixture();
    for (const [provision, until] of [
      [run.first, stageADate],
      [run.second, renewedUntil],
    ] as const) {
      call.mockClear();
      guard.mockClear();
      await expect(provision()).rejects.toBe(stop);
      expect(call).toHaveBeenCalledExactlyOnceWith(
        "fleet",
        "/control-plane-proxy/fleet-partner/supply-submissions/drivers",
        expect.objectContaining({ method: "POST" }),
      );
      const body: CreateDriverSupplySubmissionCommand =
        call.mock.calls[0]![2].body;
      const draft = await service.createDriverDraft(
        fleetPartnerId,
        actor,
        body,
      );
      const id = draft.submission.submissionId;
      for (const [index, documentType] of R14_DRIVER_DOC_TYPES.entries()) {
        const intent = {
          expectedRevisionNo: index + 1,
          documentType,
          originalFileName: pdf.originalFileName,
          contentType: pdf.contentType,
        };
        const { objectKey } = await documents.createUploadUrl(
          fleetPartnerId,
          id,
          actor,
          intent,
        );
        await documents.uploadContent(
          fleetPartnerId,
          id,
          objectKey,
          byteStream(pdf.bytes),
          "application/octet-stream",
        );
        await documents.confirmUpload(fleetPartnerId, id, actor, {
          ...intent,
          objectKey,
          fileSize: pdf.fileSize,
          checksumSha256: pdf.sha256,
          effectiveFrom: stageADate,
          effectiveUntil: until,
        });
      }
      const result = await service.submitSupplySubmission(
        fleetPartnerId,
        id,
        actor,
        { expectedRevisionNo: 3 },
      );
      expect(result.submission).toMatchObject({
        status: "submitted",
        revisionNo: 4,
      });
      expect(guard).toHaveBeenCalledOnce();
      expect(guard.mock.calls[0]![0]).toBe(body);
      expect(guard).toHaveBeenCalledBefore(call);
      expect(body.mobile).toMatch(/^09000000\d{2}$/);
      expect(body.email).toMatch(/@[^@]+\.invalid$/);
      const safe = guard.mock.results[0]!;
      if (safe.type !== "return")
        throw new Error("Driver contact check failed");
      expect(result.driverDraft).toMatchObject({
        ...safe.value,
        professionalDriverLicenseExpiry: until,
        taxiDriverRegistrationExpiry: until,
      });
      contacts.push(safe.value);
    }
    expect(contacts[0]!.email).not.toBe(contacts[1]!.email);
    expect(contacts[0]!.mobile).not.toBe(contacts[1]!.mobile);
    const prior =
      createStageBPorts().state.submissions.get(driverSubmissionId)!;
    expect(prior.driverDraft).toMatchObject(contacts[0]!);
  });

  it("defers the Stage B first heartbeat until the renewal helper restores Driver authority", async () => {
    const flow = extractActualDriverFlow(currentSource)({
      r14Manifest: { decision: "stageB" },
      deviceId: undefined,
      driverId,
      vehicleId,
      randomUUID: () => "event_before_renewal",
      now: () => `${stageBDate}T02:15:00.000Z`,
      pickup: { lat: 25, lng: 121 },
      object,
      records,
      requireFact,
      call: async () => {
        throw new JourneyFailure("driver:request", 403, "DRIVER_CERT_INVALID");
      },
    });
    await expect(flow.initialHeartbeat()).resolves.toBeUndefined();
  });

  it("fails RED on old source without runExistingR14 and passes GREEN on new source for both Stage A and Stage B", async () => {
    const oldSourceSimulated = currentSource.replace(
      /const runExistingR14\b/g,
      "const legacyRemovedR14",
    );
    expect(() => extractActualR14Caller(oldSourceSimulated)).toThrow(
      /actual R14 normal caller node missing/,
    );

    const compileCaller = extractActualR14Caller(currentSource);

    // 1. Stage A zero-target execution: provisions fresh firstSupply with todayUtc() and keeps preCandidates.
    const stageATrace: string[] = [];
    const stageAEvidence = new Evidence();
    const firstSupplyStageA: Record<string, unknown> = {};
    const stageABindings: Record<string, unknown> = {
      todayUtc: () => stageADate,
      start: () => "2026-11-21",
      future: () => renewedUntil,
      definition: definitionSha,
      runtime: runtimeSha,
      ENTRY: entrySlug,
      SUBJECT: subject,
      FLEET: fleetPartnerId,
      TENANT: tenantId,
      nonce,
      phone: "0900000101",
      process: { env: {} },
      R14_PRIOR_TARGET_MANIFEST_PATH: "manifest.json",
      r14ExpectedContext: undefined,
      r14Manifest: undefined,
      r14StageADraft: null,
      r14StageB: undefined,
      firstSupply: firstSupplyStageA,
      parseR14PriorTargetManifest,
      assertR14StageAReadinessReady,
      buildR14StageAProjection,
      call: async (role: Role, path: string) => {
        if (
          role === "fleet" &&
          path ===
            `/control-plane-proxy/fleet-partner/readiness/drivers/${encodeURIComponent(driverId)}`
        ) {
          return { subjectId: driverId, state: "ready", reasonCodes: [] };
        }
        if (
          role === "fleet" &&
          path ===
            `/control-plane-proxy/fleet-partner/readiness/vehicles/${encodeURIComponent(vehicleId)}`
        ) {
          return { subjectId: vehicleId, state: "ready", reasonCodes: [] };
        }
        throw new Error(`unexpected Stage A call: ${role} ${path}`);
      },
      readFile: async () =>
        JSON.stringify({
          schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
          decision: "stageA",
          repository: R14_REPOSITORY,
          definitionSha,
          runtimeSha,
          evaluatedUtcDate: stageADate,
          candidateCount: 0,
          officialArtifact: null,
          target: null,
        }),
      provisionSupply: async (
        supply: Record<string, unknown>,
        _nonce: string,
        _contact: { email: string; mobile: string },
        effectiveUntilDate: string,
      ) => {
        stageATrace.push(`provision:${effectiveUntilDate}`);
        const target = makeStageATarget(effectiveUntilDate);
        Object.assign(supply, {
          driverId: target.driverId,
          vehicleId: target.vehicleId,
          plateNo: target.plateNo,
          driverSubmissionId: target.driverSubmissionId,
          vehicleSubmissionId: target.vehicleSubmissionId,
          canonicalContractId: target.canonicalContractId,
          canonicalPolicyId: target.canonicalPolicyId,
          exclusivityEffectiveEnd: target.exclusivityEffectiveEnd,
          documents: target.documents,
          driverApproval: target.approvals.driver,
          vehicleApproval: target.approvals.vehicle,
        });
      },
      adminControl: async (path: string) => {
        if (path === "/regulatory-registry/contracts") {
          return {
            items: [
              {
                contractId: priorContractId,
                vehicleId,
                sourceSubmissionId: vehicleSubmissionId,
                endAt: `${stageADate}T23:59:59.000Z`,
              },
            ],
          };
        }
        return {
          items: [
            {
              policyId: priorPolicyId,
              vehicleId,
              sourceSubmissionId: vehicleSubmissionId,
              endAt: `${stageADate}T23:59:59.000Z`,
            },
          ],
        };
      },
      requireFact: (cond: unknown, msg: string) => {
        if (!cond) throw new Error(msg);
      },
      text: (v: unknown) => {
        if (typeof v !== "string" || !v) throw new Error("missing text");
        return v;
      },
      records: (v: unknown) => (Array.isArray(v) ? v : []),
      evidence: stageAEvidence,
    };

    const stageACaller = compileCaller(stageABindings);
    await stageACaller("provision");
    const stageADispatch = await stageACaller("dispatch", {
      orderId: "order_stage_a_001",
      dispatchJobId: "job_stage_a_001",
      initialJobStatus: "reserved",
      preCandidates: [{ driverId, vehicleId }],
    });
    expect(stageATrace).toEqual([`provision:${stageADate}`]);
    expect(stageADispatch).toEqual({
      dispatchJobId: "job_stage_a_001",
      candidates: [{ driverId, vehicleId }],
    });
    expect(stageAEvidence.events.map((e) => e.stage)).toEqual([
      "r14-stage-a-driver-readiness",
      "r14-stage-a-vehicle-readiness",
      "r14-stage-a-today-expiry-supply-approved",
    ]);
    expect(stageAEvidence.events[0]).toEqual({
      stage: "r14-stage-a-driver-readiness",
      driverId,
      code: "ready:NONE",
      result: "observed",
    });
    expect(stageAEvidence.events[1]).toEqual({
      stage: "r14-stage-a-vehicle-readiness",
      vehicleId,
      code: "ready:NONE",
      result: "observed",
    });

    // Stage A readiness wiring negative cases: removing assertR14StageAReadinessReady
    // from runExistingR14("provision") MUST make these fail.
    for (const negative of [
      {
        label: "driver not_ready",
        driverReadiness: {
          subjectId: driverId,
          state: "not_ready",
          reasonCodes: ["DRIVER_AFFILIATION_MISSING"],
        },
        vehicleReadiness: {
          subjectId: vehicleId,
          state: "ready",
          reasonCodes: [],
        },
        expectedError: "r14-stage-a:driver-readiness-not-ready",
        expectedEvent: {
          stage: "r14-stage-a-driver-readiness",
          driverId,
          code: "not_ready:DRIVER_AFFILIATION_MISSING",
          result: "observed",
        },
      },
      {
        label: "driver not_ready empty reasons",
        driverReadiness: {
          subjectId: driverId,
          state: "not_ready",
          reasonCodes: [],
        },
        vehicleReadiness: {
          subjectId: vehicleId,
          state: "ready",
          reasonCodes: [],
        },
        expectedError: "r14-stage-a:driver-readiness-not-ready",
        expectedEvent: {
          stage: "r14-stage-a-driver-readiness",
          driverId,
          code: "not_ready:NONE",
          result: "observed",
        },
      },
      {
        label: "driver ready with leftover reasonCode",
        driverReadiness: {
          subjectId: driverId,
          state: "ready",
          reasonCodes: ["DRIVER_AFFILIATION_MISSING"],
        },
        vehicleReadiness: {
          subjectId: vehicleId,
          state: "ready",
          reasonCodes: [],
        },
        expectedError: "r14-stage-a:driver-readiness-not-ready",
        expectedEvent: {
          stage: "r14-stage-a-driver-readiness",
          driverId,
          code: "ready:DRIVER_AFFILIATION_MISSING",
          result: "observed",
        },
      },
      {
        label: "vehicle not_ready",
        driverReadiness: {
          subjectId: driverId,
          state: "ready",
          reasonCodes: [],
        },
        vehicleReadiness: {
          subjectId: vehicleId,
          state: "not_ready",
          reasonCodes: ["VEHICLE_AFFILIATION_MISSING"],
        },
        expectedError: "r14-stage-a:vehicle-readiness-not-ready",
        expectedEvent: {
          stage: "r14-stage-a-vehicle-readiness",
          vehicleId,
          code: "not_ready:VEHICLE_AFFILIATION_MISSING",
          result: "observed",
        },
      },
      {
        label: "driver subjectId mismatch",
        driverReadiness: {
          subjectId: "drv_foreign",
          state: "ready",
          reasonCodes: [],
        },
        vehicleReadiness: {
          subjectId: vehicleId,
          state: "ready",
          reasonCodes: [],
        },
        expectedError: "r14-stage-a:driver-readiness-not-ready",
        expectedEvent: {
          stage: "r14-stage-a-driver-readiness",
          driverId,
          code: "ready:NONE",
          result: "observed",
        },
      },
      {
        label: "vehicle subjectId mismatch",
        driverReadiness: {
          subjectId: driverId,
          state: "ready",
          reasonCodes: [],
        },
        vehicleReadiness: {
          subjectId: "veh_foreign",
          state: "ready",
          reasonCodes: [],
        },
        expectedError: "r14-stage-a:vehicle-readiness-not-ready",
        expectedEvent: {
          stage: "r14-stage-a-vehicle-readiness",
          vehicleId,
          code: "ready:NONE",
          result: "observed",
        },
      },
    ] as const) {
      const negativeEvidence = new Evidence();
      const negativeBindings: Record<string, unknown> = {
        ...stageABindings,
        r14ExpectedContext: undefined,
        r14Manifest: undefined,
        r14StageADraft: null,
        firstSupply: {},
        evidence: negativeEvidence,
        provisionSupply: async (
          supply: Record<string, unknown>,
          _nonce: string,
          _contact: { email: string; mobile: string },
          effectiveUntilDate: string,
        ) => {
          const target = makeStageATarget(effectiveUntilDate);
          Object.assign(supply, {
            driverId: target.driverId,
            vehicleId: target.vehicleId,
            plateNo: target.plateNo,
            driverSubmissionId: target.driverSubmissionId,
            vehicleSubmissionId: target.vehicleSubmissionId,
            canonicalContractId: target.canonicalContractId,
            canonicalPolicyId: target.canonicalPolicyId,
            exclusivityEffectiveEnd: target.exclusivityEffectiveEnd,
            documents: target.documents,
            driverApproval: target.approvals.driver,
            vehicleApproval: target.approvals.vehicle,
          });
        },
        call: async (role: Role, path: string) => {
          if (
            role === "fleet" &&
            path ===
              `/control-plane-proxy/fleet-partner/readiness/drivers/${encodeURIComponent(driverId)}`
          ) {
            return negative.driverReadiness;
          }
          if (
            role === "fleet" &&
            path ===
              `/control-plane-proxy/fleet-partner/readiness/vehicles/${encodeURIComponent(vehicleId)}`
          ) {
            return negative.vehicleReadiness;
          }
          throw new Error(`unexpected Stage A negative call: ${role} ${path}`);
        },
      };
      await expect(
        compileCaller(negativeBindings)("provision"),
        negative.label,
      ).rejects.toThrow(negative.expectedError);
      expect(negativeBindings.r14StageADraft, negative.label).toBeNull();
      expect(negativeEvidence.events, negative.label).toContainEqual(
        negative.expectedEvent,
      );
      expect(
        negativeEvidence.events.map((e) => e.stage),
        negative.label,
      ).not.toContain("r14-stage-a-today-expiry-supply-approved");
    }
    stageABindings.driverId = driverId;
    stageABindings.vehicleId = vehicleId;
    stageABindings.deviceId = "stage-a-device";
    stageABindings.randomUUID = () => "event_stage_a";
    stageABindings.now = () => `${stageADate}T12:00:00.000Z`;
    stageABindings.pickup = { lat: 25, lng: 121 };
    stageABindings.object = object;
    stageABindings.call = async (
      role: Role,
      path: string,
      options: CallOptions,
    ) => {
      expect(role).toBe("driver");
      expect(path).toBe("/api/driver/location-heartbeats/batch");
      expect(records(object(options.body).items)[0]).toMatchObject({
        deviceId: "stage-a-device",
        driverId,
        vehicleId,
        sequenceNo: 1,
      });
      stageATrace.push("initial-heartbeat");
      return { items: [{ accepted: true, currentLocationUpdated: true }] };
    };
    await extractActualDriverFlow(currentSource)(
      stageABindings,
    ).initialHeartbeat();
    expect(stageATrace).toEqual([
      `provision:${stageADate}`,
      "initial-heartbeat",
    ]);

    // 2. Stage B exercises the actual caller, binding, heartbeat, assignment and
    // cleanup. External auth refuses the exact expired subject until approval.
    for (const failure of [
      "none",
      "wrong-code",
      "wrong-subject",
      "wrong-runtime",
      "transport",
      "probe-revoke",
      "readiness",
      "binding",
      "heartbeat",
    ] as const) {
      const stageBTrace: string[] = [];
      const simulated = createStageBPorts();
      simulated.orderId = "order_stage_b_001";
      simulated.dispatchJobId = "job_stage_b_001";
      simulated.state.activeDispatchJobId = "job_stage_b_001";
      const readSimulatedCandidates = simulated.readPostRenewalCandidates;
      const stageBEvidence = new Evidence();
      const firstSupplyStageB: Record<string, unknown> = {};
      const fakePage = {
        url: () => "https://fleet.example/supply/submissions/sub_renewal_001",
        goto: async () => ({
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": runtimeSha }),
        }),
        close: async () => {
          stageBTrace.push("page-close");
        },
        getByText: () => ({ count: async () => 0 }),
        getByRole: () => ({
          click: async () => {
            stageBTrace.push("button-click");
          },
        }),
        locator: () => ({
          selectOption: async (val: string) => {
            stageBTrace.push(`select:${val}`);
          },
          fill: async (val: string) => {
            stageBTrace.push(`fill:${val}`);
          },
          setInputFiles: async () => {
            stageBTrace.push("set-files");
          },
          click: async () => {
            stageBTrace.push("locator-click");
          },
          value: plateNo,
          visible: true,
        }),
      };

      const stageBBindings: Record<string, unknown> = {
        ...stageABindings,
        todayUtc: () => stageBDate,
        r14ExpectedContext: undefined,
        r14Manifest: undefined,
        r14StageADraft: null,
        r14StageB: undefined,
        firstSupply: firstSupplyStageB,
        deviceId: undefined,
        bindingId: undefined,
        invitation: undefined,
        driverId,
        vehicleId,
        orderId: "order_stage_b_001",
        initialDispatchJobId: "job_stage_b_001",
        dispatchJobId: "job_stage_b_001",
        dispatched: { status: "reserved" },
        candidates: { items: [] },
        object,
        records,
        text,
        requireFact,
        assertOwnPair,
        mask: () => {},
        randomUUID: () => "event_001",
        now: () => `${stageBDate}T02:15:00.000Z`,
        pickup: { lat: 25, lng: 121 },
        evidence: stageBEvidence,
        fleet: { metadata: { actorId: fleetRole.actorId } },
        identity: {
          membershipId: adminRole.membershipId,
          scopes: adminRole.scopes,
        },
        principalId: adminRole.principalId,
        adminSessionId: adminRole.sessionId,
        uiMutationAttempts: [],
        origins: {
          fleet: "https://fleet.example",
          admin: "https://admin.example",
        },
        context: { newPage: async () => fakePage },
        installR14FleetPageRoute: async () => {
          stageBTrace.push("install-fleet-route");
        },
        installVerifiedRoleRoute: async () => {
          stageBTrace.push("install-admin-route");
        },
        captureR14UiPost,
        observeR14DocumentUpload,
        R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES,
        R14StageBSteps,
        readFile: async () =>
          JSON.stringify({
            schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
            decision: "stageB",
            repository: R14_REPOSITORY,
            definitionSha,
            runtimeSha,
            evaluatedUtcDate: stageBDate,
            candidateCount: 1,
            officialArtifact,
            target: makeStageATarget(stageADate),
          }),
        provisionSupply: async () => {
          throw new Error("Stage B must not provision fresh firstSupply");
        },
        adminControl: async (path: string) => {
          stageBTrace.push(`adminControl:${path}`);
          return {};
        },
        getOrder: async () => ({
          orderId: "order_stage_b_001",
          status: simulated.state.orderStatus,
          lastDispatchFailureReason: simulated.state.lastDispatchFailureReason,
          reservationHoldStatus: simulated.state.reservationHoldStatus,
          exceptionHold: simulated.state.exceptionHold
            ? {
                reasonCode: simulated.state.exceptionHold.reasonCode,
                dispatchJobId: simulated.state.exceptionHold.dispatchJobId,
                resolution: simulated.state.exceptionHold.hasResolution
                  ? { resolution: "release_to_dispatch" }
                  : null,
                overrideRequest: simulated.state.exceptionHold
                  .hasOverrideRequest
                  ? { status: "pending_approval" }
                  : null,
              }
            : null,
        }),
        finalizer: {
          checkpoint: async (phaseName: string) => {
            stageBTrace.push(`checkpoint:${phaseName}`);
          },
          guardOperation: async <T>(
            fn: (assertOpen: () => void) => Promise<T>,
          ) => fn(() => {}),
          checkpointOwned: async () => {},
        },
        runR14StageBRenewalLifecycle: async (ports: R14StageBPorts) => {
          expect(ports.target.driverId).toBe(driverId);
          expect(ports.target.vehicleId).toBe(vehicleId);
          expect(ports.orderId).toBe("order_stage_b_001");
          expect(ports.dispatchJobId).toBe("job_stage_b_001");
          stageBTrace.push("runR14StageBRenewalLifecycle");
          // UI submission/review and Registry are simulated externally. Keep
          // production lifecycle decisions and actual caller's auth/heartbeat.
          simulated.probeExpiredDriverAuth = ports.probeExpiredDriverAuth;
          simulated.rebindDriverSession = ports.rebindDriverSession;
          simulated.sendInitialDriverHeartbeat =
            ports.sendInitialDriverHeartbeat;
          simulated.readPostRenewalCandidates = ports.readPostRenewalCandidates;
          if (ports.onReadinessObserved) {
            simulated.onReadinessObserved = ports.onReadinessObserved;
          }
          if (ports.onDispatchStateObserved) {
            simulated.onDispatchStateObserved = ports.onDispatchStateObserved;
          }
          if (ports.readInitialDispatchState) {
            simulated.readInitialDispatchState = ports.readInitialDispatchState;
          }
          if (ports.releaseOrderExceptionHold) {
            simulated.releaseOrderExceptionHold =
              ports.releaseOrderExceptionHold;
          }
          if (ports.reopenOrderDispatch) {
            simulated.reopenOrderDispatch = ports.reopenOrderDispatch;
          }
          if (ports.exceptionHoldReleaseTraceId) {
            simulated.exceptionHoldReleaseTraceId =
              ports.exceptionHoldReleaseTraceId;
          }
          if (ports.reopenDispatchIdempotencyKey) {
            simulated.reopenDispatchIdempotencyKey =
              ports.reopenDispatchIdempotencyKey;
          }
          if (ports.redispatchOrder) {
            simulated.redispatchOrder = ports.redispatchOrder;
          }
          if (ports.redispatchIdempotencyKey) {
            simulated.redispatchIdempotencyKey = ports.redispatchIdempotencyKey;
          }
          if (failure === "readiness") {
            const readReadiness = simulated.readVehicleReadiness;
            simulated.readVehicleReadiness = async (id) =>
              simulated.state.insuranceRenewed
                ? {
                    subjectId: id,
                    state: "not_ready",
                    reasonCodes: ["INSURANCE_EXPIRED"],
                  }
                : readReadiness(id);
          }
          return runR14StageBRenewalLifecycle(simulated);
        },
      };

      const fetcher: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        let status = 200;
        let payload: Record<string, unknown> = {};
        let responseRuntime = runtimeSha;
        if (path === "/api/auth/driver/device/invite") {
          expect(body.driverId).toBe(driverId);
          stageBTrace.push("invite");
          payload = { activationToken: "synthetic-invitation" };
        } else if (path === "/api/auth/driver/device/invite/revoke") {
          expect(body.activationToken).toBe("synthetic-invitation");
          stageBTrace.push("probe-invitation-revoked");
          if (failure === "probe-revoke")
            throw new Error("probe revoke transport failed");
        } else if (path === "/api/auth/driver/device/register") {
          if (!simulated.state.driverRenewed) {
            stageBTrace.push("register-expired:403");
            if (failure === "transport")
              throw new Error("registration transport failed");
            const refusal = expiredAuthRefusal();
            if (failure === "wrong-code") refusal.data.error.code = "FORBIDDEN";
            if (failure === "wrong-subject")
              refusal.data.error.details.driverId = "drv_foreign";
            if (failure === "wrong-runtime") responseRuntime = "c".repeat(40);
            return new Response(JSON.stringify(refusal.data), {
              status: 403,
              headers: { "x-drts-candidate-sha": responseRuntime },
            });
          }
          expect(simulated.state.contractRenewed).toBe(true);
          expect(simulated.state.insuranceRenewed).toBe(true);
          stageBTrace.push("register-renewed:200");
          if (failure === "binding") status = 503;
          else {
            simulated.state.driverBound = true;
            payload = {
              driverId,
              deviceId: body.deviceId,
              bindingId: "rebound-binding",
              accessToken: "synthetic-access",
              refreshToken: "synthetic-refresh",
            };
          }
        } else if (path === "/api/auth/session") {
          expect(simulated.state.driverBound).toBe(true);
          payload = {
            active: true,
            identity: { realm: "driver", actorId: driverId },
          };
          stageBTrace.push("fresh-driver-session");
        } else if (path === "/api/driver/location-heartbeats/batch") {
          expect(simulated.state.driverBound).toBe(true);
          const event = body.items[0];
          expect(event).toMatchObject({
            deviceId: `${nonce}-r14-stage-b-device`,
            driverId,
            vehicleId,
            sequenceNo: 1,
            taskId: null,
          });
          stageBTrace.push("initial-heartbeat");
          if (failure === "heartbeat") status = 503;
          else simulated.state.heartbeatSent = true;
          payload = {
            items: [{ accepted: true, currentLocationUpdated: true }],
          };
        } else if (path === "/api/auth/driver/device/revoke") {
          expect(body).toEqual({
            bindingId: "rebound-binding",
            deviceId: `${nonce}-r14-stage-b-device`,
          });
          stageBTrace.push("driver-binding-revoked");
        } else throw new Error(`unexpected actual Driver I/O: ${path}`);
        return new Response(JSON.stringify({ data: payload }), {
          status,
          headers: { "x-drts-candidate-sha": responseRuntime },
        });
      };
      const origins = {
        api: "https://api.example",
        fleet: "https://fleet.example",
        admin: "https://admin.example",
        ops: "https://ops.example",
        referral: "https://referral.example",
      };
      const tx = new NativeTransport(origins, runtimeSha, {}, fetcher);
      stageBBindings.tx = tx;
      firstSupplyStageB.transport = tx;
      stageBBindings.call = async (
        role: Role,
        path: string,
        options?: CallOptions,
      ) => object((await tx.call(role, path, options)).data);
      stageBBindings.opsControl = async (
        path: string,
        options?: CallOptions,
      ) => {
        if (path.startsWith("/dispatch/tasks?orderId=")) {
          return {
            items: [
              ...(simulated.state.priorFailedJobId
                ? [
                    {
                      dispatchJobId: simulated.state.priorFailedJobId,
                      orderId: "order_stage_b_001",
                      status: "failed",
                    },
                  ]
                : []),
              {
                dispatchJobId: simulated.state.activeDispatchJobId,
                orderId: "order_stage_b_001",
                status: simulated.state.jobStatus,
              },
            ],
          };
        }
        if (path.endsWith("/resolve-exception-hold")) {
          const body = (options?.body ?? {}) as Record<string, unknown>;
          stageBTrace.push("exception-hold-released");
          return simulated.releaseOrderExceptionHold!({
            orderId: "order_stage_b_001",
            resolution: body.resolution as "release_to_dispatch",
            reason: String(body.reason ?? ""),
            traceId: String(body.traceId ?? ""),
          });
        }
        if (path.endsWith("/orders/order_stage_b_001/dispatch")) {
          const body = (options?.body ?? {}) as Record<string, unknown>;
          stageBTrace.push("dispatch-reopened");
          return simulated.reopenOrderDispatch!({
            orderId: "order_stage_b_001",
            mode: body.mode as "auto",
            idempotencyKey: String(options?.headers?.["Idempotency-Key"] ?? ""),
          });
        }
        if (path.endsWith("/candidates?includeIneligible=true")) {
          stageBTrace.push("post-renewal-candidates");
          return {
            items: await readSimulatedCandidates(
              simulated.state.activeDispatchJobId,
            ),
          };
        }
        expect(path).toBe("/dispatch/assign");
        expect(simulated.state.heartbeatSent).toBe(true);
        stageBTrace.push("dispatch-assign");
      };
      stageBBindings.cleanup = async (
        _label: string,
        action: () => Promise<void>,
      ) => {
        try {
          await action();
        } catch {
          stageBTrace.push("cleanup-failure-retained");
        }
      };
      const flow = extractActualDriverFlow(currentSource)(stageBBindings);
      stageBBindings.bindDriverDeviceSession = flow.bindDriverDeviceSession;
      stageBBindings.heartbeat = flow.heartbeat;

      const stageBCaller = compileCaller(stageBBindings);
      stageBBindings.runExistingR14 = stageBCaller;
      await stageBCaller("provision");
      expect(firstSupplyStageB.driverId).toBe(driverId);
      expect(firstSupplyStageB.vehicleId).toBe(vehicleId);
      expect(firstSupplyStageB.plateNo).toBe(plateNo);

      expect(stageBTrace).not.toContain("invite");
      await flow.initialHeartbeat();
      expect(stageBTrace).not.toContain("initial-heartbeat");
      stageBTrace.push("main-booking");
      if (failure === "none") {
        await flow.dispatchAndAssign();
        expect(stageBBindings.deviceId).toBe(`${nonce}-r14-stage-b-device`);
        expect(stageBBindings.bindingId).toBe("rebound-binding");
        expect(stageBBindings.invitation).toBe("synthetic-invitation");
        expect(
          stageBTrace.filter(
            (s) =>
              !s.startsWith("adminControl:") &&
              !s.startsWith("checkpoint:") &&
              !s.startsWith("install-") &&
              s !== "page-close",
          ),
        ).toEqual([
          "main-booking",
          "runR14StageBRenewalLifecycle",
          "invite",
          "register-expired:403",
          "probe-invitation-revoked",
          "invite",
          "register-renewed:200",
          "fresh-driver-session",
          "initial-heartbeat",
          "post-renewal-candidates",
          "dispatch-assign",
        ]);
        expect(stageBEvidence.events.map((e) => e.stage)).toEqual([
          "r14-stage-b-retained-target-available-setup",
          "r14-stage-b-pre-renewal-driver-readiness",
          "r14-stage-b-pre-renewal-vehicle-readiness",
          "r14-stage-b-pre-renewal-initial-dispatch-state",
          "r14-stage-b-post-renewal-driver-readiness",
          "r14-stage-b-post-renewal-vehicle-readiness",
          "r14-stage-b-post-renewal-before-rebind-dispatch-state",
          "r14-stage-b-post-heartbeat-recheck-dispatch-state",
          "r14-stage-b-expiry-denial-and-renewal-dispatch-restored",
        ]);
        expect(stageBEvidence.events[1]).toEqual({
          stage: "r14-stage-b-pre-renewal-driver-readiness",
          driverId,
          code: "not_ready:DRIVER_LICENSE_EXPIRED,DRIVER_REGISTRATION_EXPIRED",
          result: "observed",
        });
        expect(stageBEvidence.events[2]).toEqual({
          stage: "r14-stage-b-pre-renewal-vehicle-readiness",
          vehicleId,
          code: "not_ready:CONTRACT_INACTIVE,VEHICLE_DOCUMENT_MISSING,VEHICLE_AFFILIATION_MISSING,INSURANCE_EXPIRED",
          result: "observed",
        });
        expect(stageBEvidence.events[3]).toEqual({
          stage: "r14-stage-b-pre-renewal-initial-dispatch-state",
          orderId: "order_stage_b_001",
          code: "order=preassigned|job=reserved|reason=NONE",
          result: "observed",
        });
        expect(stageBEvidence.events[4]).toEqual({
          stage: "r14-stage-b-post-renewal-driver-readiness",
          driverId,
          code: "ready:NONE",
          result: "observed",
        });
        expect(stageBEvidence.events[5]).toEqual({
          stage: "r14-stage-b-post-renewal-vehicle-readiness",
          vehicleId,
          code: "ready:NONE",
          result: "observed",
        });
      } else {
        await expect(flow.dispatchAndAssign(), failure).rejects.toThrow();
        if (failure === "readiness") {
          expect(stageBEvidence.events).toContainEqual({
            stage: "r14-stage-b-post-renewal-vehicle-readiness",
            vehicleId,
            code: "not_ready:INSURANCE_EXPIRED",
            result: "observed",
          });
        }
        expect(stageBTrace).not.toContain("dispatch-assign");
        expect(stageBTrace).not.toContain("post-renewal-candidates");
        if (!["binding", "heartbeat"].includes(failure))
          expect(simulated.state.driverBound).toBe(false);
      }
      expect(stageBTrace.filter((s) => s === "page-close")).toHaveLength(2);
      await flow.cleanup();
      if (failure === "none" || failure === "heartbeat")
        expect(stageBTrace).toContain("driver-binding-revoked");
      if (failure === "binding")
        expect(
          stageBTrace.filter((s) => s === "probe-invitation-revoked"),
        ).toHaveLength(2);
      if (failure === "probe-revoke")
        expect(stageBBindings.invitation).toBe("synthetic-invitation");
    }
  });

  it("verifies approval-provisioned unique active own-fleet driver affiliation without manual POST for both first and second supply so real readiness is ready on Stage A and strictly expired on Stage B", async ({
    onTestFinished,
  }) => {
    const stageADateRun = "2026-12-24";
    const stageBDateRun = "2026-12-25";
    const stageAStart = "2026-12-23";
    const stageAFuture = "2027-12-25";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${stageADateRun}T13:57:00.000Z`));
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const source = ts.createSourceFile(
      specPath,
      currentSource,
      ts.ScriptTarget.Latest,
      true,
    );
    let provision: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === "provisionSupply"
      )
        provision = node.initializer;
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(provision, "actual provisionSupply missing").toBeDefined();

    const { outputText } = ts.transpileModule(
      `const provisionSupply = ${provision!.getText(source)}; return provisionSupply;`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    );
    const runProvisionSupply = new Function(
      "bindings",
      `with (bindings) { ${outputText} }`,
    ) as (
      bindings: Record<string, unknown>,
    ) => (
      supply: Record<string, unknown>,
      runNonce: string,
      contact: { email: string; mobile: string },
      effectiveUntilDate?: string,
    ) => Promise<void>;

    const fixture = createFleetFixture();
    // Wire FleetPartnerService matching FleetPartnerModule DI (createFleetFixture
    // constructs SupplyReviewService with only 2 args; keep shared fixture untouched).
    const supplyReviewService = new SupplyReviewService(
      fixture.regulatoryRegistryService,
      fixture.supplySubmissionRepository,
      undefined,
      fixture.fleetPartnerService,
    );
    await fixture.supplySubmissionService.onModuleInit();
    await supplyReviewService.onModuleInit();

    const pdf = getOperationalDocumentFixture();
    const adminCalls: Array<{ path: string; method: string; body: unknown }> =
      [];
    const actor = fleetRole.actorId;
    const reviewer = adminRole.principalId;

    const call = async (
      role: Role,
      path: string,
      options: CallOptions = {},
    ) => {
      const method = options.method ?? "GET";
      const body = (options.body ?? {}) as Record<string, unknown>;
      if (
        role === "fleet" &&
        path ===
          "/control-plane-proxy/fleet-partner/supply-submissions/drivers" &&
        method === "POST"
      ) {
        return fixture.supplySubmissionService.createDriverDraft(
          fleetPartnerId,
          actor,
          body as never,
        );
      }
      if (
        role === "fleet" &&
        path ===
          "/control-plane-proxy/fleet-partner/supply-submissions/vehicles" &&
        method === "POST"
      ) {
        return fixture.supplySubmissionService.createVehicleDraft(
          fleetPartnerId,
          actor,
          body as never,
        );
      }
      const subDetailMatch =
        role === "fleet" &&
        method === "GET" &&
        /^\/control-plane-proxy\/fleet-partner\/supply-submissions\/([^/]+)$/.exec(
          path,
        );
      if (subDetailMatch) {
        return fixture.supplySubmissionService.getSupplySubmissionDetail(
          fleetPartnerId,
          decodeURIComponent(subDetailMatch[1]!),
        );
      }
      const subSubmitMatch =
        role === "fleet" &&
        method === "POST" &&
        /^\/control-plane-proxy\/fleet-partner\/supply-submissions\/([^/]+)\/submit$/.exec(
          path,
        );
      if (subSubmitMatch) {
        return fixture.supplySubmissionService.submitSupplySubmission(
          fleetPartnerId,
          decodeURIComponent(subSubmitMatch[1]!),
          actor,
          body as never,
        );
      }
      const reviewStartMatch =
        role === "admin" &&
        method === "POST" &&
        /^\/control-plane-proxy\/admin\/supply-review\/submissions\/([^/]+)\/start$/.exec(
          path,
        );
      if (reviewStartMatch) {
        return supplyReviewService.startSubmissionReview(
          decodeURIComponent(reviewStartMatch[1]!),
          body as never,
          reviewer,
        );
      }
      const reviewApproveMatch =
        role === "admin" &&
        method === "POST" &&
        /^\/control-plane-proxy\/admin\/supply-review\/submissions\/([^/]+)\/approve$/.exec(
          path,
        );
      if (reviewApproveMatch) {
        return supplyReviewService.approveSubmission(
          decodeURIComponent(reviewApproveMatch[1]!),
          body as never,
          reviewer,
        );
      }
      throw new Error(
        `unexpected provisionSupply call: ${role} ${method} ${path}`,
      );
    };

    const adminControl = async (path: string, options: CallOptions = {}) => {
      const method = options.method ?? "GET";
      const body = (options.body ?? {}) as Record<string, unknown>;
      adminCalls.push({ path, method, body });
      const listFleetDriversMatch =
        method === "GET" &&
        /^\/admin\/fleet-partners\/([^/]+)\/drivers$/.exec(path);
      if (listFleetDriversMatch) {
        return {
          items: fixture.fleetPartnerService.listFleetPartnerDrivers(
            decodeURIComponent(listFleetDriversMatch[1]!),
          ),
        };
      }
      const exclSubmitMatch =
        method === "POST" &&
        /^\/regulatory-registry\/exclusivities\/([^/]+)\/submit-review$/.exec(
          path,
        );
      if (exclSubmitMatch) {
        return fixture.regulatoryRegistryService.submitExclusivityReview(
          decodeURIComponent(exclSubmitMatch[1]!),
          body as never,
        );
      }
      const exclApproveMatch =
        method === "POST" &&
        /^\/regulatory-registry\/exclusivities\/([^/]+)\/approve$/.exec(path);
      if (exclApproveMatch) {
        return fixture.regulatoryRegistryService.approveExclusivity(
          decodeURIComponent(exclApproveMatch[1]!),
          body as never,
        );
      }
      const workStateMatch =
        method === "POST" &&
        /^\/regulatory-registry\/drivers\/([^/]+)\/work-state$/.exec(path);
      if (workStateMatch) {
        return fixture.regulatoryRegistryService.updateDriverWorkState(
          decodeURIComponent(workStateMatch[1]!),
          body as never,
        );
      }
      throw new Error(`unexpected adminControl call: ${method} ${path}`);
    };

    const uploadOperationalDocument = async (
      _req: unknown,
      _origin: string,
      uploadUrlPath: string,
      intent: Record<string, unknown>,
      _confirmUrlPath: string,
      confirm: Record<string, unknown>,
    ) => {
      const match =
        /^\/control-plane-proxy\/fleet-partner\/supply-submissions\/([^/]+)\/documents\/upload-url$/.exec(
          uploadUrlPath,
        );
      if (!match) {
        throw new Error(`unexpected uploadUrlPath: ${uploadUrlPath}`);
      }
      const subId = decodeURIComponent(match[1]!);
      const originalFileName =
        (intent.originalFileName as string | undefined) ?? pdf.originalFileName;
      const { objectKey } = await fixture.supplyDocumentService.createUploadUrl(
        fleetPartnerId,
        subId,
        actor,
        {
          expectedRevisionNo: intent.expectedRevisionNo as number,
          documentType: intent.documentType as never,
          originalFileName,
          contentType: pdf.contentType,
        },
      );
      await fixture.supplyDocumentService.uploadContent(
        fleetPartnerId,
        subId,
        objectKey,
        byteStream(pdf.bytes),
        "application/octet-stream",
      );
      const confirmed = await fixture.supplyDocumentService.confirmUpload(
        fleetPartnerId,
        subId,
        actor,
        {
          expectedRevisionNo: confirm.expectedRevisionNo as number,
          documentType: confirm.documentType as never,
          originalFileName,
          contentType: pdf.contentType,
          objectKey,
          fileSize: pdf.fileSize,
          checksumSha256: pdf.sha256,
          effectiveFrom: confirm.effectiveFrom as string,
          effectiveUntil: confirm.effectiveUntil as string,
        },
      );
      return {
        documentId: confirmed.documentId,
        objectKey,
        sha256: pdf.sha256,
        readbackSha256: pdf.sha256,
        putScanState: "clean",
        fileSize: pdf.fileSize,
      };
    };

    const firstSupply: Record<string, unknown> = {};
    const provisionFn = runProvisionSupply({
      firstSupply,
      FLEET: fleetPartnerId,
      origins: { fleet: "https://fleet.example" },
      request: {},
      start: () => stageAStart,
      future: () => stageAFuture,
      now: () => new Date().toISOString(),
      randomUUID,
      object,
      text,
      integer: (value: unknown) => {
        if (typeof value !== "number" || !Number.isInteger(value)) {
          throw new Error("integer expected");
        }
        return value;
      },
      requireFact,
      assertR14DriverFleetAffiliationUniqueActive,
      assertSafeOperationalDriverContactFixture,
      uploadOperationalDocument,
      operationalRequestHeaders: () => ({}),
      evidence: new Evidence(),
      call,
      adminControl,
      stepUp: async () => "step-up-ref",
      bindDriverDeviceSession: async () => {},
    });
    await provisionFn(
      firstSupply,
      nonce,
      { email: "owned-first@reserved.invalid", mobile: "0900000091" },
      stageADateRun,
    );

    // Second supply shares the exact same provisionSupply function and must also
    // verify the unique approval-provisioned affiliation without any manual POST.
    const secondSupply: Record<string, unknown> = {};
    await provisionFn(
      secondSupply,
      `${nonce}-second`,
      { email: "owned-second@reserved.invalid", mobile: "0900000092" },
      stageAFuture,
    );

    const provisionedDriverId = text(firstSupply.driverId);
    const provisionedVehicleId = text(firstSupply.vehicleId);
    const provisionedPlateNo = text(firstSupply.plateNo);
    const provisionedDriverSubId = text(firstSupply.driverSubmissionId);
    const provisionedVehicleSubId = text(firstSupply.vehicleSubmissionId);
    const provisionedContractId = text(firstSupply.canonicalContractId);
    const provisionedPolicyId = text(firstSupply.canonicalPolicyId);
    const secondDriverId = text(secondSupply.driverId);
    const secondVehicleId = text(secondSupply.vehicleId);

    // Zero manual fleet-affiliations POSTs; readback GET issued for both supplies.
    expect(
      adminCalls.filter(
        (c) => c.method === "POST" && c.path.includes("/fleet-affiliations"),
      ),
    ).toEqual([]);
    expect(
      adminCalls.filter(
        (c) =>
          c.method === "GET" &&
          c.path === `/admin/fleet-partners/${fleetPartnerId}/drivers`,
      ),
    ).toHaveLength(2);

    // Both drivers each have exactly one affiliation row in fleet-demo-001.
    const allFleetAffiliations =
      fixture.fleetPartnerService.listFleetPartnerDrivers(fleetPartnerId);
    expect(
      allFleetAffiliations.filter((a) => a.driverId === provisionedDriverId),
    ).toHaveLength(1);
    expect(
      allFleetAffiliations.filter((a) => a.driverId === secondDriverId),
    ).toHaveLength(1);

    // Stage A day: both first and second supply readiness must be ready with zero reasons.
    vi.setSystemTime(new Date(`${stageADateRun}T13:58:00.000Z`));
    const driverReadinessStageA =
      await fixture.supplyReadinessService.getDriverReadiness(
        fleetPartnerId,
        provisionedDriverId,
      );
    const vehicleReadinessStageA =
      await fixture.supplyReadinessService.getVehicleReadiness(
        fleetPartnerId,
        provisionedVehicleId,
      );
    const secondDriverReadinessStageA =
      await fixture.supplyReadinessService.getDriverReadiness(
        fleetPartnerId,
        secondDriverId,
      );
    const secondVehicleReadinessStageA =
      await fixture.supplyReadinessService.getVehicleReadiness(
        fleetPartnerId,
        secondVehicleId,
      );
    expect(driverReadinessStageA).toMatchObject({
      subjectId: provisionedDriverId,
      state: "ready",
      reasonCodes: [],
    });
    expect(vehicleReadinessStageA).toMatchObject({
      subjectId: provisionedVehicleId,
      state: "ready",
      reasonCodes: [],
    });
    expect(secondDriverReadinessStageA).toMatchObject({
      subjectId: secondDriverId,
      state: "ready",
      reasonCodes: [],
    });
    expect(secondVehicleReadinessStageA).toMatchObject({
      subjectId: secondVehicleId,
      state: "ready",
      reasonCodes: [],
    });
    assertR14StageAReadinessReady(
      driverReadinessStageA as unknown as Record<string, unknown>,
      vehicleReadinessStageA as unknown as Record<string, unknown>,
      { driverId: provisionedDriverId, vehicleId: provisionedVehicleId },
    );

    // Advance to next real UTC day (Stage B).
    vi.setSystemTime(new Date(`${stageBDateRun}T00:15:00.000Z`));
    const driverReadinessStageB =
      await fixture.supplyReadinessService.getDriverReadiness(
        fleetPartnerId,
        provisionedDriverId,
      );
    const vehicleReadinessStageB =
      await fixture.supplyReadinessService.getVehicleReadiness(
        fleetPartnerId,
        provisionedVehicleId,
      );
    expect(driverReadinessStageB).toMatchObject({
      subjectId: provisionedDriverId,
      state: "not_ready",
      reasonCodes: ["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED"],
    });

    const stageATarget = buildR14StageAProjection(
      {
        definitionSha,
        runtimeSha,
        entrySlug,
        subject,
        fleetPartnerId,
        tenantId,
        nonce,
        approvedUtcDate: stageADateRun,
        driverId: provisionedDriverId,
        vehicleId: provisionedVehicleId,
        plateNo: provisionedPlateNo,
        driverSubmissionId: provisionedDriverSubId,
        vehicleSubmissionId: provisionedVehicleSubId,
        canonicalContractId: provisionedContractId,
        canonicalPolicyId: provisionedPolicyId,
        contractEndAt: `${stageADateRun}T23:59:59.000Z`,
        policyEndAt: `${stageADateRun}T23:59:59.000Z`,
        professionalDriverLicenseExpiry: stageADateRun,
        taxiDriverRegistrationExpiry: stageADateRun,
        exclusivityEffectiveEnd: text(firstSupply.exclusivityEffectiveEnd),
        documents: firstSupply.documents as R14StageADocumentFact[],
        approvals: {
          driver:
            firstSupply.driverApproval as R14StageAProjection["approvals"]["driver"],
          vehicle:
            firstSupply.vehicleApproval as R14StageAProjection["approvals"]["vehicle"],
        },
        cleanup: {
          driverWorkStateOffline: true,
          driverBindingRevoked: true,
          fleetSessionCleaned: true,
          mainOrderCompleted: true,
          secondSupplyProvisioned: true,
          cleanupErrors: [],
        },
      },
      {
        definitionSha,
        runtimeSha,
        currentUtcDate: stageADateRun,
        entrySlug,
        subject,
        fleetPartnerId,
        tenantId,
      },
    );

    const passedPreRenewal = new Error("stage-b-pre-renewal-guards-passed");
    const renewalTargets = await fixture.controller.listSupplyRenewalTargets(
      fleetPartnerId,
      "req-stage-b-targets",
    );
    const realPorts: R14StageBPorts = {
      expected: {
        definitionSha,
        runtimeSha,
        currentUtcDate: stageBDateRun,
        entrySlug,
        subject,
        fleetPartnerId,
        tenantId,
      },
      officialArtifact: {
        ...officialArtifact,
        runId: 51599072036,
        artifactId: 17774752181,
      },
      target: stageATarget,
      fleetRole,
      adminRole,
      renewedEffectiveFrom: stageBDateRun,
      renewedEffectiveUntil: stageAFuture,
      orderId: "order_stage_b_repro",
      dispatchJobId: "job_stage_b_repro",
      readFleetSession: async () => ({
        active: true,
        identity: {
          realm: "partner",
          authMode: "jwt_bearer",
          actorType: "partner_api_key",
          partnerId: fleetPartnerId,
          tenantId,
          actorId: fleetRole.actorId,
          scopes: ["partner:read", "partner:write"],
        },
      }),
      readAdminBrowserSession: async () => ({
        active: true,
        identity: {
          realm: "platform",
          authMode: "jwt_bearer",
          actorType: "platform_admin",
          principalId: adminRole.principalId,
          membershipId: adminRole.membershipId,
          sessionId: adminRole.sessionId,
        },
      }),
      restoreDriverAvailable: async () => {
        fixture.regulatoryRegistryService.updateDriverWorkState(
          provisionedDriverId,
          { workState: "available" },
        );
      },
      probeExpiredDriverAuth: async () => ({
        status: 403,
        headers: new Headers({ "x-drts-candidate-sha": runtimeSha }),
        data: {
          error: {
            code: "DRIVER_CERT_INVALID",
            details: {
              driverId: provisionedDriverId,
              lifecycleStatus: "active",
              eligibilityBlockedReasons: ["licenses_invalid"],
            },
          },
        },
      }),
      rebindDriverSession: async () => {},
      sendInitialDriverHeartbeat: async () => {},
      readRegistryDriver: async (id) => ({
        ...fixture.regulatoryRegistryService
          .listDrivers()
          .find((d) => d.driverId === id)!,
      }),
      readRegistryVehicle: async (id) => ({
        ...fixture.regulatoryRegistryService
          .listVehicles()
          .find((v) => v.vehicleId === id)!,
      }),
      readRegistryContracts: async (id) =>
        fixture.regulatoryRegistryService
          .listContracts()
          .filter((c) => c.vehicleId === id)
          .map((c) => ({ ...c })),
      readRegistryPolicies: async (id) =>
        fixture.regulatoryRegistryService
          .listPolicies()
          .filter((p) => p.vehicleId === id)
          .map((p) => ({ ...p })),
      readRenewalTargets: async () =>
        renewalTargets.data as unknown as Record<string, unknown>,
      readDriverReadiness: async () =>
        driverReadinessStageB as unknown as Record<string, unknown>,
      readVehicleReadiness: async () =>
        vehicleReadinessStageB as unknown as Record<string, unknown>,
      readFleetSubmission: async (id) =>
        (await fixture.supplySubmissionService.getSupplySubmissionDetail(
          fleetPartnerId,
          id,
        )) as unknown as Record<string, unknown>,
      readPreRenewalCandidates: async () => [],
      openFleetRenewalNew: async () => {
        throw passedPreRenewal;
      },
      createFleetRenewalDraft: vi.fn(),
      uploadFleetRenewalDocument: vi.fn(),
      readbackFleetDocument: vi.fn(),
      submitFleetRenewal: vi.fn(),
      openAdminSupplyReview: vi.fn(),
      startAdminSupplyReview: vi.fn(),
      approveAdminSupplyReview: vi.fn(),
      readAudit: vi.fn(),
      readDispatchJobState: vi.fn(),
      readPostRenewalCandidates: vi.fn(),
    };
    await expect(runR14StageBRenewalLifecycle(realPorts)).rejects.toBe(
      passedPreRenewal,
    );

    // Same guards on the real submission API: the create commits, its answer is
    // lost, and only the real list and creation audit are left to go by.
    const stopped = async (ports: Partial<R14StageBPorts>) => {
      const events: Array<Record<string, unknown>> = [];
      const error: unknown = await runR14StageBRenewalLifecycle({
        ...realPorts,
        openFleetRenewalNew: async () => undefined,
        readFleetRenewalSubmissions: async (submissionType, subjectId) =>
          (
            await fixture.controller.listSupplySubmissions(fleetPartnerId, {
              submissionType,
              subjectDriverId: subjectId,
            })
          ).data.items,
        readAudit: async () =>
          fixture.auditNotificationService
            .getAuditLogsSnapshot()
            .map((audit) => ({ ...audit })),
        ...ports,
        steps: new R14StageBSteps((event) => events.push({ ...event })),
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      return { error, events };
    };
    const createDraft = (actorId: string) =>
      fixture.supplySubmissionService.createRenewalDraft(
        fleetPartnerId,
        actorId,
        {
          submissionType: "profile_correction",
          subjectDriverId: provisionedDriverId,
        },
      );
    const answerLost = Object.assign(new Error("lost"), {
      name: "TimeoutError",
    });
    let createdId = "";
    const lostCreate = vi.fn(async () => {
      const created = await createDraft(fleetRole.actorId);
      createdId = created.submission.submissionId;
      // The row itself names no creator or run, so it cannot prove ownership.
      expect(JSON.stringify(created)).not.toContain(fleetRole.actorId);
      throw answerLost;
    });
    const firstRun = await stopped({ createFleetRenewalDraft: lostCreate });
    expect(firstRun.error).toBe(answerLost);
    expect(lostCreate).toHaveBeenCalledOnce();
    expect(custodyEvents(firstRun.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED",
        submissionId: createdId,
        result: "retained",
      },
    ]);

    // The next run finds that draft before it writes; the API would refuse too.
    const secondCreate = vi.fn();
    const nextRun = await stopped({ createFleetRenewalDraft: secondCreate });
    expect(secondCreate).not.toHaveBeenCalled();
    expect(custodyEvents(nextRun.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "EXISTING_ACTIVE_RENEWAL",
        submissionId: createdId,
        result: "retained",
      },
    ]);
    await expect(createDraft("key_next_run")).rejects.toMatchObject({
      code: "ACTIVE_RENEWAL_SUBMISSION_EXISTS",
    });
  });

  it("validates unique active driver fleet affiliation readback and fails closed on zero, duplicate, or invalid lists", () => {
    const asOf = "2026-12-24T14:00:00.000Z";
    const expected = { driverId, fleetPartnerId, asOf };
    const activeRow = {
      affiliationId: "fleet-aff-001",
      driverId,
      fleetPartnerId,
      affiliationType: "contracted_under",
      effectiveFrom: "2026-12-24T10:00:00.000Z",
      effectiveUntil: null,
      driverGroupId: null,
    };

    expect(
      assertR14DriverFleetAffiliationUniqueActive(
        { items: [activeRow] },
        expected,
      ),
    ).toEqual(activeRow);

    const futureEndRow = {
      ...activeRow,
      affiliationId: "fleet-aff-002",
      effectiveUntil: "2027-12-24T23:59:59.000Z",
    };
    expect(
      assertR14DriverFleetAffiliationUniqueActive(
        { items: [futureEndRow] },
        expected,
      ),
    ).toEqual(futureEndRow);

    for (const emptyCase of [
      [],
      [{ ...activeRow, driverId: "drv_other" }],
      [{ ...activeRow, fleetPartnerId: "fleet-other" }],
      [{ ...activeRow, effectiveUntil: "2026-12-24T13:59:59.000Z" }],
      [{ ...activeRow, effectiveFrom: "2026-12-24T14:00:01.000Z" }],
    ]) {
      expect(() =>
        assertR14DriverFleetAffiliationUniqueActive(
          { items: emptyCase },
          expected,
        ),
      ).toThrow("r14-stage-a:driver-affiliation-missing");
    }

    expect(() =>
      assertR14DriverFleetAffiliationUniqueActive(
        { items: [activeRow, futureEndRow] },
        expected,
      ),
    ).toThrow("r14-stage-a:driver-affiliation-duplicate");

    expect(() =>
      assertR14DriverFleetAffiliationUniqueActive({ items: "bad" }, expected),
    ).toThrow("r14-stage-a:driver-affiliation-list-invalid");

    expect(() =>
      assertR14DriverFleetAffiliationUniqueActive(
        { items: [{ ...activeRow, affiliationType: "unknown_type" }] },
        expected,
      ),
    ).toThrow("r14-stage-a:driver-affiliation-shape-invalid");
  });

  it("keeps Stage A and Stage B readiness rejection guards strict and records only allowlisted reasonCodes beforehand", async () => {
    expect(R14_ALLOWLISTED_READINESS_REASON_CODES.size).toBe(17);
    expect(
      formatR14AllowlistedReadinessCode({
        state: "not_ready",
        reasonCodes: [
          "DRIVER_AFFILIATION_MISSING",
          "DRIVER_AFFILIATION_MISSING",
          "Bearer secret.jwt.token",
          123,
        ],
      }),
    ).toBe("not_ready:DRIVER_AFFILIATION_MISSING,UNALLOWLISTED");
    expect(
      formatR14AllowlistedReadinessCode({
        state: "ready",
        reasonCodes: [],
      }),
    ).toBe("ready:NONE");
    expect(
      formatR14AllowlistedReadinessCode({
        state: "not_ready",
        reasonCodes: "invalid",
      }),
    ).toBe("not_ready:INVALID");

    const stageAObs: Array<Record<string, unknown>> = [];
    expect(() =>
      assertR14StageAReadinessReady(
        {
          subjectId: driverId,
          state: "not_ready",
          reasonCodes: ["DRIVER_AFFILIATION_MISSING"],
        },
        { subjectId: vehicleId, state: "ready", reasonCodes: [] },
        { driverId, vehicleId },
        { onReadinessObserved: (obs) => stageAObs.push({ ...obs }) },
      ),
    ).toThrow("r14-stage-a:driver-readiness-not-ready");
    expect(stageAObs).toEqual([
      {
        phase: "stage-a",
        subjectType: "driver",
        subjectId: driverId,
        code: "not_ready:DRIVER_AFFILIATION_MISSING",
      },
      {
        phase: "stage-a",
        subjectType: "vehicle",
        subjectId: vehicleId,
        code: "ready:NONE",
      },
    ]);

    expect(() =>
      assertR14StageAReadinessReady(
        { subjectId: driverId, state: "ready", reasonCodes: [] },
        {
          subjectId: vehicleId,
          state: "not_ready",
          reasonCodes: ["VEHICLE_AFFILIATION_MISSING"],
        },
        { driverId, vehicleId },
      ),
    ).toThrow("r14-stage-a:vehicle-readiness-not-ready");

    const stageBObs: Array<Record<string, unknown>> = [];
    const ports = createStageBPorts();
    ports.onReadinessObserved = (obs) => stageBObs.push({ ...obs });
    ports.readDriverReadiness = async () => ({
      subjectType: "driver",
      subjectId: driverId,
      state: "not_ready",
      reasonCodes: [
        "DRIVER_LICENSE_EXPIRED",
        "DRIVER_REGISTRATION_EXPIRED",
        "DRIVER_AFFILIATION_MISSING",
      ],
    });
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      "r14-stage-b:driver-pre-renewal-readiness-reasons-invalid",
    );
    expect(stageBObs).toContainEqual({
      phase: "stage-b-pre-renewal",
      subjectType: "driver",
      subjectId: driverId,
      code: "not_ready:DRIVER_LICENSE_EXPIRED,DRIVER_REGISTRATION_EXPIRED,DRIVER_AFFILIATION_MISSING",
    });
  });
});

// ---------------------------------------------------------------------------
// Stage B step receipts. The shipped caller closure, failure handler, evidence
// builder and supply/session cleanup run unchanged against the real lifecycle,
// UI POST capture and finalizer. Only the browser and the server are simulated.
// ---------------------------------------------------------------------------

type StageBFault =
  | "none"
  | "draft-click-timeout"
  | "draft-answer-lost"
  | "draft-answer-lost-before-write"
  | "detail-navigation-race"
  | "detail-form-not-ready"
  | "file-input-timeout"
  | "upload-never-started"
  | "upload-intent-answer-lost"
  | "upload-content-rejected"
  | "confirm-answer-lost"
  | "submit-answer-lost"
  | "review-page-timeout"
  | "review-start-answer-lost"
  | "review-approve-answer-lost";

const FLEET_ORIGIN = "https://fleet.example";
const ADMIN_ORIGIN = "https://admin.example";
const RENEWALS_PATH =
  "/control-plane-proxy/fleet-partner/supply-submissions/renewals";
// Everything a Playwright timeout message could carry into a receipt.
const PRIVATE_TIMEOUT_TEXT =
  "Timeout 15000ms exceeded at https://fleet.example/supply?token=private-token for 王小明 +886900000091";
const timeoutError = () =>
  Object.assign(new Error(PRIVATE_TIMEOUT_TEXT), { name: "TimeoutError" });

/** Extracts the journey's own failure handler, evidence builder and cleanup. */
function extractActualReceiptFlow(sourceText: string) {
  const source = ts.createSourceFile(
    "owned-business.spec.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  let failureFacts = "";
  let journeyEvidence = "";
  let failureHandler = "";
  let ownCleanup = "";
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.getText(source);
      if (name === "closedPdfFailureFacts") failureFacts = node.getText(source);
      if (name === "journeyEvidence") journeyEvidence = node.getText(source);
      if (name === "finalizationPlan") {
        const statements = [...node.body!.statements];
        const from = statements.findIndex((statement) =>
          statement.getText(source).startsWith("const ownDriverForCleanup"),
        );
        expect(from).toBeGreaterThan(0);
        ownCleanup = statements
          .slice(from)
          .map((statement) => statement.getText(source))
          .join("\n");
      }
    }
    if (
      ts.isCatchClause(node) &&
      node.block.getText(source).includes('"unexpected-consumer-failure-class"')
    )
      failureHandler = node.block.getText(source);
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const part of [
    failureFacts,
    journeyEvidence,
    failureHandler,
    ownCleanup,
  ])
    expect(part).not.toBe("");
  const { outputText } = ts.transpileModule(
    `${failureFacts}
     ${journeyEvidence}
     return {
       fail: (error) => ${failureHandler},
       journeyEvidence,
       ownCleanup: async (cleanup) => { ${ownCleanup} },
     };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  );
  return new Function("bindings", `with (bindings) { ${outputText} }`) as (
    bindings: Record<string, unknown>,
  ) => {
    fail: (error: unknown) => void;
    journeyEvidence: (summary: unknown) => Record<string, unknown>;
    ownCleanup: (
      cleanup: (stage: string, work: () => Promise<unknown>) => Promise<void>,
    ) => Promise<void>;
  };
}

/** One browser page: Playwright events, routes and waiters over a fake server. */
type SimulatedServerAnswer = {
  status: number;
  data?: unknown;
  error?: unknown;
  headers?: Record<string, string>;
  rawBody?: string;
};

function createSimulatedPage(
  serve: (
    method: string,
    path: string,
    body: Record<string, unknown>,
  ) => Promise<SimulatedServerAnswer | "lost">,
  sent: string[],
  options: {
    onWait?: (ms: number) => void;
    onWaitForResponse?: (timeoutMs?: number) => void;
  } = {},
) {
  type Listener = (value: unknown) => void;
  const listeners = new Map<string, Set<Listener>>();
  const routes: Array<{
    matches: (url: URL) => boolean;
    handler: (route: unknown) => Promise<void>;
  }> = [];
  const waiters = new Set<{
    matches: (response: unknown) => boolean;
    resolve: (response: unknown) => void;
    reject: (error: unknown) => void;
  }>();
  const emit = (event: string, value: unknown) =>
    [...(listeners.get(event) ?? [])].forEach((listener) => listener(value));

  const send = async (
    method: string,
    url: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<{ ok: boolean; status: number; data: unknown } | null> => {
    const raw = JSON.stringify(body);
    const request = {
      url: () => url,
      method: () => method,
      headers: () => headers,
      postData: () => raw,
      postDataJSON: () => JSON.parse(raw) as unknown,
    };
    emit("request", request);
    let outcome: "forwarded" | "aborted" = "forwarded";
    const route = routes.find((item) => item.matches(new URL(url)));
    if (route) {
      outcome = "aborted";
      await route.handler({
        request: () => request,
        fallback: async () => {
          outcome = "forwarded";
        },
        abort: async () => {
          outcome = "aborted";
        },
      });
    }
    if (outcome === "aborted") {
      emit("requestfailed", request);
      return null;
    }
    const path = new URL(url).pathname;
    sent.push(`${method} ${path}`);
    const answer = await serve(method, path, body);
    if (answer === "lost") return null;
    const responseHeaders = {
      "x-drts-candidate-sha": runtimeSha,
      ...(answer.headers ?? {}),
    };
    const response = {
      url: () => url,
      request: () => request,
      status: () => answer.status,
      headers: () => responseHeaders,
      json: async () =>
        answer.rawBody !== undefined
          ? (JSON.parse(answer.rawBody) as unknown)
          : answer.error !== undefined
            ? { error: answer.error, meta: {} }
            : { data: answer.data, meta: {} },
    };
    emit("response", response);
    for (const waiter of [...waiters])
      if (waiter.matches(response)) {
        waiters.delete(waiter);
        waiter.resolve(response);
      }
    return {
      ok: answer.status < 300,
      status: answer.status,
      data: answer.data,
    };
  };

  return {
    state: { url: "about:blank", closed: false },
    listeners,
    routes,
    send,
    /** Stands in for the 15 s bound once the page has nothing left to do. */
    expireWaiters() {
      for (const waiter of [...waiters]) {
        waiters.delete(waiter);
        waiter.reject(timeoutError());
      }
    },
    async waitForTimeout(ms: number) {
      options.onWait?.(ms);
    },
    on(event: string, listener: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    off(event: string, listener: Listener) {
      listeners.get(event)?.delete(listener);
    },
    async route(
      matches: (url: URL) => boolean,
      handler: (route: unknown) => Promise<void>,
    ) {
      routes.push({ matches, handler });
    },
    async unroute(_matches: unknown, handler: unknown) {
      const index = routes.findIndex((item) => item.handler === handler);
      if (index >= 0) routes.splice(index, 1);
    },
    waitForResponse(
      matches: (response: unknown) => boolean,
      waitOptions?: { timeout?: number },
    ) {
      options.onWaitForResponse?.(waitOptions?.timeout);
      return new Promise((resolve, reject) => {
        waiters.add({ matches, resolve, reject });
      });
    },
  };
}

type SimulatedStageB = ReturnType<typeof createStageBPorts>;

/** Parses the journey source once; every run then gets its own bindings. */
const compileActualStageB = (sourceText: string) => ({
  caller: extractActualR14Caller(sourceText),
  receipt: extractActualReceiptFlow(sourceText),
});

async function runActualStageBCaller(
  compiled: ReturnType<typeof compileActualStageB>,
  options: {
    fault?: StageBFault;
    /** Type whose steps the fault hits; the others run normally. */
    faultType?: string;
    /** Drops the step records, as the caller before this change did. */
    withoutSteps?: boolean;
    prepare?: (simulated: SimulatedStageB) => void;
    onOpsControl?: (
      path: string,
      options?: CallOptions,
    ) => Promise<Record<string, unknown> | undefined>;
    serveOverride?: (context: {
      method: string;
      path: string;
      body: Record<string, unknown>;
      submissionType: string;
      submissionId: string;
      simulated: SimulatedStageB;
      origCreateDraft: SimulatedStageB["createFleetRenewalDraft"];
      defaultServe: () => Promise<SimulatedServerAnswer | "lost">;
    }) => Promise<SimulatedServerAnswer | "lost" | undefined>;
    onWait?: (ms: number) => void;
    onWaitForResponse?: (timeoutMs?: number) => void;
    /** Extra confirm POST injected after PUT succeeds to test duplicate-confirm guard. */
    doubleConfirmOnFirstUpload?: boolean;
  } = {},
) {
  const fault = options.fault ?? "none";
  const faultType = options.faultType ?? "profile_correction";
  const simulated = createStageBPorts();
  const origCreateDraft = simulated.createFleetRenewalDraft;
  options.prepare?.(simulated);
  const evidence = new Evidence();
  const persisted = new Map<string, Record<string, unknown>>();
  const sent: string[] = [];
  const inputs = new Map<string, string>();
  let closedPages = 0;
  let submissionId = "";
  let submissionType = "";
  let doubleConfirmInjected = false;
  const hit = (candidate: StageBFault) =>
    fault === candidate && submissionType === faultType;
  const revision = () =>
    Number(
      simulated.state.submissions.get(submissionId)!.submission.revisionNo,
    );

  // The simulated API writes through the same ports the lifecycle reads back.
  const serve = async (
    method: string,
    path: string,
    body: Record<string, unknown>,
  ): Promise<SimulatedServerAnswer | "lost"> => {
    const defaultServe = async (): Promise<SimulatedServerAnswer | "lost"> => {
      if (method === "POST" && path === RENEWALS_PATH) {
        if (hit("draft-answer-lost-before-write")) return "lost";
        const receipt = await origCreateDraft(
          body.submissionType as "profile_correction",
          String(body.subjectDriverId ?? body.subjectVehicleId),
        );
        if (hit("draft-answer-lost")) return "lost";
        submissionId = String(object(receipt.data.submission).submissionId);
        return { status: 201, data: receipt.data };
      }
      if (path.endsWith("/documents/upload-url"))
        return hit("upload-intent-answer-lost")
          ? "lost"
          : { status: 201, data: { objectKey: "private-object-key" } };
      if (path.endsWith("/documents/content"))
        return hit("upload-content-rejected")
          ? { status: 503, error: { code: "SCANNER_NOT_READY" } }
          : { status: 200, data: {} };
      if (path.endsWith("/documents/confirm")) {
        const receipt = await simulated.uploadFleetRenewalDocument({
          ...(body as unknown as R14DocumentUploadSpec),
          submissionId,
          submissionType: submissionType as "profile_correction",
        });
        return hit("confirm-answer-lost")
          ? "lost"
          : { status: 200, data: receipt.data };
      }
      const action = path.split("/").at(-1);
      const receipt = await (action === "submit"
        ? simulated.submitFleetRenewal(submissionId, revision())
        : action === "start"
          ? simulated.startAdminSupplyReview(submissionId, revision())
          : simulated.approveAdminSupplyReview(submissionId, revision()));
      const lost =
        action === "submit"
          ? hit("submit-answer-lost")
          : action === "start"
            ? hit("review-start-answer-lost")
            : hit("review-approve-answer-lost");
      return lost ? "lost" : { status: 200, data: receipt.data };
    };
    if (options.serveOverride) {
      const overridden = await options.serveOverride({
        method,
        path,
        body,
        submissionType,
        submissionId,
        simulated,
        origCreateDraft,
        defaultServe,
      });
      if (overridden !== undefined) return overridden;
    }
    return defaultServe();
  };

  const createPage = () => {
    const page = createSimulatedPage(serve, sent, {
      ...(options.onWait ? { onWait: options.onWait } : {}),
      ...(options.onWaitForResponse
        ? { onWaitForResponse: options.onWaitForResponse }
        : {}),
    });
    const api = (path: string) => `${FLEET_ORIGIN}/control-plane-proxy${path}`;
    const documents = () =>
      `/fleet-partner/supply-submissions/${submissionId}/documents`;
    const activeUploadIntents = new Set<string>();

    const createDraft = async () => {
      if (hit("draft-click-timeout")) throw timeoutError();
      const driver = submissionType === "profile_correction";
      const created = await page.send(
        "POST",
        `${FLEET_ORIGIN}${RENEWALS_PATH}`,
        {
          submissionType,
          ...(driver
            ? {
                subjectDriverId: driverId,
                driverDraft: { name: "王小明", mobile: "+886900000091" },
              }
            : { subjectVehicleId: vehicleId }),
        },
        { "idempotency-key": `supply-renewal-fixture-${submissionType}` },
      );
      // The page's own client-side route to the new draft.
      if (created?.ok && !hit("detail-navigation-race") && submissionId)
        page.state.url = `${FLEET_ORIGIN}/supply/submissions/${submissionId}`;
    };
    const uploadDocument = async () => {
      if (hit("upload-never-started")) {
        page.expireWaiters();
        return;
      }
      const docKey = `${submissionId}:${inputs.get("#upload-doc-type") ?? ""}`;
      if (!activeUploadIntents.has(docKey)) {
        const intent = await page.send(
          "POST",
          api(`${documents()}/upload-url`),
          {},
        );
        if (!intent?.ok) {
          if (intent === null) page.expireWaiters();
          return;
        }
        activeUploadIntents.add(docKey);
      }
      const stored = await page.send(
        "PUT",
        api(`${documents()}/content?objectKey=private-object-key`),
        {},
      );
      if (!stored?.ok) {
        if (stored === null) page.expireWaiters();
        return;
      }
      activeUploadIntents.delete(docKey);
      const confirmBody = {
        expectedRevisionNo: revision(),
        documentType: inputs.get("#upload-doc-type"),
        effectiveFrom: inputs.get("#upload-effective-from"),
        effectiveUntil: inputs.get("#upload-effective-until"),
      };
      const confirmed = await page.send(
        "POST",
        api(`${documents()}/confirm`),
        confirmBody,
      );
      if (options.doubleConfirmOnFirstUpload && !doubleConfirmInjected) {
        doubleConfirmInjected = true;
        await page.send("POST", api(`${documents()}/confirm`), confirmBody);
      }
      if (confirmed === null) page.expireWaiters();
    };
    const review = (action: string) =>
      page.send(
        "POST",
        `${ADMIN_ORIGIN}/control-plane-proxy/admin/supply-review/submissions/${submissionId}/${action}`,
        { expectedRevisionNo: revision() },
      );
    const press = async (work: () => Promise<unknown>) => {
      await work();
      page.expireWaiters();
    };

    return Object.assign(page, {
      url: () => page.state.url,
      goto: async (url: string) => {
        if (
          (hit("detail-navigation-race") &&
            url.includes("/supply/submissions/")) ||
          (hit("review-page-timeout") && url.includes("/supply-review/"))
        )
          throw timeoutError();
        const query = new URL(url).searchParams.get("submissionType");
        if (query) submissionType = query;
        page.state.url = url;
        return {
          status: () => 200,
          headers: () => ({ "x-drts-candidate-sha": runtimeSha }),
        };
      },
      close: async () => {
        page.state.closed = true;
        closedPages++;
      },
      getByText: () => ({}),
      getByRole: (_role: string, { name }: { name: RegExp }) => ({
        click: () =>
          name.test("建立草稿")
            ? press(createDraft)
            : name.test("確認核可")
              ? press(() => review("approve"))
              : uploadDocument(),
      }),
      locator: (selector: string) => ({
        selectOption: async (value: string) => {
          if (selector === "#upload-doc-type" && hit("detail-form-not-ready"))
            throw timeoutError();
          inputs.set(selector, value);
        },
        fill: async (value: string) => {
          inputs.set(selector, value);
        },
        setInputFiles: async () => {
          if (hit("file-input-timeout")) throw timeoutError();
        },
        click: async () => {
          if (selector.includes("fleet-submit"))
            await press(() =>
              page.send(
                "POST",
                api(`/fleet-partner/supply-submissions/${submissionId}/submit`),
                { expectedRevisionNo: revision() },
              ),
            );
          else if (selector.includes("admin-start-review"))
            await press(() => review("start"));
        },
      }),
    });
  };
  const pages: Array<ReturnType<typeof createPage>> = [];

  const cleanupErrors: string[] = [];
  const bindings: Record<string, unknown> = {
    todayUtc: () => stageBDate,
    start: () => renewedFrom,
    future: () => renewedUntil,
    definition: definitionSha,
    runtime: runtimeSha,
    ENTRY: entrySlug,
    SUBJECT: subject,
    FLEET: fleetPartnerId,
    TENANT: tenantId,
    RECOVERY_ONLY: false,
    LOW_RATING_MATRIX_SCOPE: "scope",
    nonce,
    process: { env: {} },
    R14_PRIOR_TARGET_MANIFEST_PATH: "manifest.json",
    r14ExpectedContext: undefined,
    r14Manifest: undefined,
    r14StageADraft: null,
    r14StageB: undefined,
    firstSupply: {},
    extraSupply: {},
    driverId,
    vehicleId,
    deviceId: undefined,
    bindingId: undefined,
    invitation: undefined,
    orderId: "order_stage_b_main_001",
    referralSessionId: undefined,
    opsSessionId: undefined,
    exactSevenState: undefined,
    r08Run: undefined,
    completed: false,
    mainError: undefined,
    displayObservations: undefined,
    dailyReportDownloads: undefined,
    sixMonthOperationsDownloads: undefined,
    bookingState: { journal: undefined, routeError: undefined },
    browserRatingState: { current: undefined },
    supplementalReports: [],
    lowRatings: [],
    cancellations: [],
    uiMutationAttempts: [],
    cleanupErrors,
    evidence,
    JourneyFailure,
    object,
    records,
    text,
    requireFact,
    hash: sha256,
    parseR14PriorTargetManifest,
    captureR14UiPost,
    clickUploadUntilScannerReady,
    R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES,
    R14_SCANNER_COLD_START_BUDGET_MS,
    observeR14DocumentUpload,
    R14StageBSteps: options.withoutSteps
      ? class {
          constructor() {
            return new R14StageBSteps(() => undefined);
          }
        }
      : R14StageBSteps,
    getOperationalDocumentFixture,
    fleet: {
      metadata: { actorId: fleetRole.actorId },
      cleanup: async () => undefined,
    },
    identity: {
      membershipId: adminRole.membershipId,
      scopes: adminRole.scopes,
    },
    principalId: adminRole.principalId,
    adminSessionId: adminRole.sessionId,
    origins: { fleet: FLEET_ORIGIN, admin: ADMIN_ORIGIN },
    tx: {},
    context: {
      newPage: async () => {
        const page = createPage();
        pages.push(page);
        return page;
      },
      close: async () => undefined,
    },
    installR14FleetPageRoute: async () => undefined,
    installVerifiedRoleRoute: async () => undefined,
    expect: () => ({
      toHaveCount: async () => undefined,
      toHaveValue: async () => undefined,
      toBeVisible: async () => undefined,
    }),
    readFile: async () =>
      JSON.stringify({
        schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
        decision: "stageB",
        repository: R14_REPOSITORY,
        definitionSha,
        runtimeSha,
        evaluatedUtcDate: stageBDate,
        candidateCount: 1,
        officialArtifact,
        target: makeStageATarget(stageADate),
      }),
    adminControl: async () => ({}),
    getOrder: async () => ({
      orderId: simulated.orderId,
      status: simulated.state.orderStatus,
      lastDispatchFailureReason: simulated.state.lastDispatchFailureReason,
      reservationHoldStatus: simulated.state.reservationHoldStatus,
      exceptionHold: simulated.state.exceptionHold
        ? {
            reasonCode: simulated.state.exceptionHold.reasonCode,
            dispatchJobId: simulated.state.exceptionHold.dispatchJobId,
            resolution: simulated.state.exceptionHold.hasResolution
              ? { resolution: "release_to_dispatch" }
              : null,
            overrideRequest: simulated.state.exceptionHold.hasOverrideRequest
              ? { status: "pending_approval" }
              : null,
          }
        : null,
    }),
    opsControl: async (path: string, callOptions?: CallOptions) => {
      if (options.onOpsControl) {
        const overridden = await options.onOpsControl(path, callOptions);
        if (overridden !== undefined) return overridden;
      }
      if (path.startsWith("/dispatch/tasks?orderId=")) {
        return {
          items: [
            ...(simulated.state.priorFailedJobId
              ? [
                  {
                    dispatchJobId: simulated.state.priorFailedJobId,
                    orderId: simulated.orderId,
                    status: "failed",
                  },
                ]
              : []),
            {
              dispatchJobId: simulated.state.activeDispatchJobId,
              orderId: simulated.orderId,
              status: simulated.state.jobStatus,
            },
            ...simulated.state.otherOpenJobIds.map((id) => ({
              dispatchJobId: id,
              orderId: simulated.orderId,
              status: "matching",
            })),
          ],
        };
      }
      if (path.endsWith("/resolve-exception-hold")) {
        const body = (callOptions?.body ?? {}) as Record<string, unknown>;
        return simulated.releaseOrderExceptionHold!({
          orderId: simulated.orderId,
          resolution: body.resolution as "release_to_dispatch",
          reason: String(body.reason ?? ""),
          traceId: String(body.traceId ?? ""),
        });
      }
      if (
        path === `/orders/${encodeURIComponent(simulated.orderId)}/dispatch`
      ) {
        const body = (callOptions?.body ?? {}) as Record<string, unknown>;
        return simulated.reopenOrderDispatch!({
          orderId: simulated.orderId,
          mode: body.mode as "auto",
          idempotencyKey: String(
            callOptions?.headers?.["Idempotency-Key"] ?? "",
          ),
        });
      }
      if (path.endsWith("/redispatch")) {
        const body = (callOptions?.body ?? {}) as Record<string, unknown>;
        return simulated.redispatchOrder!({
          orderId: simulated.orderId,
          previousDispatchJobId: simulated.dispatchJobId,
          reasonCode: body.reasonCode as R14RedispatchCommand["reasonCode"],
          reasonNote: String(body.reasonNote ?? ""),
          expectedAssignmentVersion: body.expectedAssignmentVersion as 0,
          idempotencyKey: String(
            callOptions?.headers?.["Idempotency-Key"] ??
              body.idempotencyKey ??
              "",
          ),
        });
      }
      if (path.endsWith("/candidates?includeIneligible=true")) {
        const jobId = decodeURIComponent(
          path.split("/dispatch/tasks/")[1]!.split("/candidates")[0]!,
        );
        return { items: await simulated.readPostRenewalCandidates(jobId) };
      }
      throw new Error(`unexpected simulated opsControl: ${path}`);
    },
    call: async (role: Role, path: string) => {
      const url = new URL(path, FLEET_ORIGIN);
      if (
        role === "fleet" &&
        url.pathname === "/control-plane-proxy/fleet-partner/supply-submissions"
      ) {
        const type = url.searchParams.get("submissionType")!;
        const driver = url.searchParams.get("subjectDriverId");
        const vehicle = url.searchParams.get("subjectVehicleId");
        // Exactly one subject filter, and the right one for the type.
        expect(type === "profile_correction" ? driver : vehicle).toBeTruthy();
        expect(type === "profile_correction" ? vehicle : driver).toBeNull();
        return {
          items: await simulated.readFleetRenewalSubmissions!(
            type as "profile_correction",
            (driver ?? vehicle)!,
          ),
        };
      }
      if (role === "api" && url.pathname === "/api/auth/sessions/revoke")
        return {};
      throw new Error(`unexpected simulated call: ${role} ${path}`);
    },
    runR14StageBRenewalLifecycle: (ports: R14StageBPorts) =>
      runR14StageBRenewalLifecycle({
        ...simulated,
        ...Object.fromEntries(
          (
            [
              "readFleetRenewalSubmissions",
              "openFleetRenewalNew",
              "createFleetRenewalDraft",
              "uploadFleetRenewalDocument",
              "submitFleetRenewal",
              "openAdminSupplyReview",
              "startAdminSupplyReview",
              "approveAdminSupplyReview",
              "readInitialDispatchState",
              "readDispatchJobState",
              "releaseOrderExceptionHold",
              "reopenOrderDispatch",
              "redispatchOrder",
              "readPostRenewalCandidates",
              "onReadinessObserved",
              "onDispatchStateObserved",
              "exceptionHoldReleaseTraceId",
              "reopenDispatchIdempotencyKey",
              "redispatchIdempotencyKey",
              "steps",
            ] as const
          )
            // Also when undefined: a port the caller forgot must stay missing.
            .map((key) => [key, ports[key]]),
        ),
      } as R14StageBPorts),
  };
  const receipt = compiled.receipt(bindings);
  const finalizer = new RunFinalizer({
    definitionSha,
    runtimeSha,
    nonce,
    checkpointFile: "cancellations/run-finalization-facts.json",
    persist: async (path, value) => {
      persisted.set(path, JSON.parse(JSON.stringify(value)));
    },
    custody: () => ({ orders: [], supply: [], sessions: [] }),
    secrets: () => [],
    onCleaned: (stage) => evidence.record({ stage, result: "cleaned" }),
    onFailed: (stage, error) => {
      cleanupErrors.push(stage);
      evidence.failure(error);
    },
    plan: (cleanup) => receipt.ownCleanup(cleanup),
    artifacts: [
      {
        name: "journey-evidence-persist",
        path: "journey-evidence.json",
        build: (summary) => receipt.journeyEvidence(summary),
      },
    ],
  });
  bindings.finalizer = finalizer;

  const caller = compiled.caller(bindings);
  let error: unknown;
  let dispatchResult:
    | { dispatchJobId: string; candidates: Array<Record<string, unknown>> }
    | undefined;
  try {
    await caller("provision");
    dispatchResult = (await caller("dispatch", {
      orderId: "order_stage_b_main_001",
      dispatchJobId: "job_stage_b_main_001",
      initialJobStatus: "reserved",
      preCandidates: [],
    })) as {
      dispatchJobId: string;
      candidates: Array<Record<string, unknown>>;
    };
  } catch (caught) {
    error = caught;
    receipt.fail(caught);
  }
  await finalizer.run(error ? "failed" : "completed");
  const written = persisted.get("journey-evidence.json")!;
  return {
    error,
    dispatchResult,
    pages,
    closedPages,
    sent,
    simulated,
    receipt: written,
    events: written.events as Array<Record<string, unknown>>,
    facts: persisted.get("cancellations/run-finalization-facts.json")!,
    draftPosts: sent.filter((item) => item === `POST ${RENEWALS_PATH}`).length,
  };
}

const stepEvents = (events: Array<Record<string, unknown>>) =>
  events.filter((event) => String(event.stage).startsWith("r14-stage-b-step:"));
const stepsWithCode = (
  events: Array<Record<string, unknown>>,
  ...codes: string[]
) =>
  stepEvents(events)
    .filter((event) => codes.includes(String(event.code)))
    .map((event) => String(event.stage).replace("r14-stage-b-step:", ""));
const lastVerified = (events: Array<Record<string, unknown>>) =>
  events
    .filter((event) =>
      String(event.stage).startsWith("r14-stage-b-last-verified:"),
    )
    .map((event) =>
      String(event.stage).replace("r14-stage-b-last-verified:", ""),
    );
const custodyEvents = (events: Array<Record<string, unknown>>) =>
  events.filter((event) =>
    String(event.stage).startsWith("r14-stage-b-renewal-custody:"),
  );

const ORIGINAL_CLEANUP = [
  "own-synthetic-driver-offline",
  "own-Fleet-session-key-entry-cleanup",
  "own-Admin-session-revoked",
  "browser-context-closed",
];

describe("R14 Stage B step receipts from the actual caller", () => {
  const shipped = compileActualStageB(
    process.env.R14_TEST_CALLER_GIT_REF
      ? execFileSync(
          "git",
          [
            "show",
            `${process.env.R14_TEST_CALLER_GIT_REF}:tests/e2e/owned-referral-business-journey/owned-business.spec.ts`,
          ],
          { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
        )
      : readFileSync(
          resolve(
            "tests/e2e/owned-referral-business-journey/owned-business.spec.ts",
          ),
          "utf8",
        ),
  );

  const afterDraftFaults = [
    "draft-answer-lost",
    "detail-navigation-race",
    "detail-form-not-ready",
    "upload-intent-answer-lost",
  ] as const satisfies readonly StageBFault[];
  // Everything the hosted receipt held, minus per-step timings.
  const comparable = (receipt: Record<string, unknown>) =>
    JSON.stringify({ ...receipt, finalization: null }, (key, value) =>
      key === "phaseElapsedMs" ? undefined : value,
    );

  it("reproduces the hosted failure: without step records four different timeouts leave one identical receipt", async () => {
    const runs = [];
    for (const fault of afterDraftFaults)
      runs.push(
        await runActualStageBCaller(shipped, {
          fault,
          withoutSteps: true,
        }),
      );
    expect(new Set(runs.map((run) => comparable(run.receipt))).size).toBe(1);
    const { receipt, events } = runs[0]!;
    // The same shape as run 51868383202: one forwarded create, a bare
    // TimeoutError and clean-up, with nothing that names the step.
    expect(receipt).toMatchObject({
      completed: false,
      r14StageA: null,
      r14StageB: null,
      cleanupErrors: [],
      uiMutationAttempts: [
        {
          action: "renewal.create.profile_correction",
          custody: "durable-before-forward",
        },
      ],
    });
    expect(events.map((event) => event.stage)).toEqual([
      "r14-stage-b-retained-target-available-setup",
      "r14-stage-b-pre-renewal-driver-readiness",
      "r14-stage-b-pre-renewal-vehicle-readiness",
      "r14-stage-b-pre-renewal-initial-dispatch-state",
      "unexpected-consumer-failure",
      "unexpected-consumer-failure-class",
      ...ORIGINAL_CLEANUP,
    ]);
    expect(events).toContainEqual({
      stage: "unexpected-consumer-failure-class",
      nativeFailureClass: "TimeoutError",
      nativeCauseCode: "UNKNOWN",
      result: "failed",
    });
  });

  it("leaves a different, step-naming receipt for each of those four timeouts", async () => {
    const receipts = new Set<string>();
    for (const fault of afterDraftFaults) {
      const run = await runActualStageBCaller(shipped, { fault });
      expect(run.receipt.r14StageB, fault).toBeNull();
      expect(stepsWithCode(run.events, "FAILED"), fault).not.toEqual([]);
      receipts.add(comparable(run.receipt));
    }
    expect(receipts.size).toBe(afterDraftFaults.length);
  });

  const doc = "profile_correction:professional_driver_license";
  const draftId = "sub_renewal_profile_correction";
  it.each([
    {
      fault: "draft-click-timeout",
      last: "profile_correction:existing-draft-check",
      failed: [
        "profile_correction:draft-request",
        "profile_correction:draft-create",
      ],
      custody: { code: "DRAFT_NOT_SENT", result: "unexecuted" },
      drafts: 0,
    },
    {
      fault: "draft-answer-lost",
      last: "profile_correction:draft-request",
      failed: [
        "profile_correction:draft-response",
        "profile_correction:draft-create",
      ],
      custody: {
        code: "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED",
        submissionId: draftId,
        result: "retained",
      },
      drafts: 1,
    },
    {
      fault: "draft-answer-lost-before-write",
      last: "profile_correction:draft-request",
      failed: [
        "profile_correction:draft-response",
        "profile_correction:draft-create",
      ],
      custody: { code: "WRITE_UNKNOWN_NONE_VISIBLE", result: "retained" },
      drafts: 1,
    },
    {
      fault: "detail-navigation-race",
      last: "profile_correction:draft-create",
      failed: [`${doc}:detail-navigation`, `${doc}:document-upload`],
      drafts: 1,
    },
    {
      fault: "detail-form-not-ready",
      last: `${doc}:detail-navigation`,
      failed: [`${doc}:detail-form-ready`, `${doc}:document-upload`],
      drafts: 1,
    },
    {
      fault: "file-input-timeout",
      last: `${doc}:detail-form-ready`,
      failed: [`${doc}:file-date-input`, `${doc}:document-upload`],
      drafts: 1,
    },
    {
      fault: "upload-never-started",
      last: `${doc}:file-date-input`,
      failed: [`${doc}:document-confirm-request`, `${doc}:document-upload`],
      other: {
        NOT_REQUESTED: [`${doc}:upload-intent`, `${doc}:upload-content`],
      },
      drafts: 1,
    },
    {
      fault: "upload-intent-answer-lost",
      last: `${doc}:file-date-input`,
      failed: [`${doc}:document-confirm-request`, `${doc}:document-upload`],
      other: {
        UNRESOLVED: [`${doc}:upload-intent`],
        NOT_REQUESTED: [`${doc}:upload-content`],
      },
      drafts: 1,
    },
    {
      fault: "upload-content-rejected",
      last: `${doc}:upload-intent`,
      failed: [
        `${doc}:upload-content`,
        `${doc}:document-confirm-request`,
        `${doc}:document-upload`,
      ],
      drafts: 1,
    },
    {
      fault: "confirm-answer-lost",
      last: `${doc}:document-confirm-request`,
      failed: [`${doc}:document-confirm-response`, `${doc}:document-upload`],
      drafts: 1,
    },
    {
      fault: "submit-answer-lost",
      last: "profile_correction:submit-request",
      failed: [
        "profile_correction:submit-response",
        "profile_correction:submission-submit",
      ],
      drafts: 1,
    },
    {
      fault: "review-page-timeout",
      last: "profile_correction:submission-submit",
      failed: ["profile_correction:review-page-ready"],
      custody: {
        code: "ACKNOWLEDGED_SUBMITTED",
        submissionId: draftId,
        result: "retained",
      },
      drafts: 1,
    },
    {
      fault: "review-start-answer-lost",
      last: "profile_correction:review-start-request",
      failed: [
        "profile_correction:review-start-response",
        "profile_correction:review-start",
      ],
      custody: {
        code: "ACKNOWLEDGED_SUBMITTED",
        submissionId: draftId,
        result: "retained",
      },
      drafts: 1,
    },
    {
      fault: "review-approve-answer-lost",
      last: "profile_correction:review-approve-request",
      failed: [
        "profile_correction:review-approve-response",
        "profile_correction:review-approve",
      ],
      custody: {
        code: "ACKNOWLEDGED_IN_REVIEW",
        submissionId: draftId,
        result: "retained",
      },
      drafts: 1,
    },
  ] as const)(
    "keeps the last verified step, the draft and the original cleanup when $fault",
    async (expected) => {
      const run = await runActualStageBCaller(shipped, {
        fault: expected.fault,
      });
      // The original error still reaches the journey's own failure handler.
      if (expected.fault === "upload-content-rejected") {
        expect(run.error).toBeInstanceOf(JourneyFailure);
        expect((run.error as JourneyFailure).stage).toBe(
          "r14-ui-upload:content-put-503-not-scanner",
        );
        expect((run.error as JourneyFailure).status).toBe(503);
      } else {
        expect((run.error as Error).message).toBe(PRIVATE_TIMEOUT_TEXT);
      }
      expect(lastVerified(run.events)).toEqual([expected.last]);
      expect(stepsWithCode(run.events, "FAILED")).toEqual(expected.failed);
      for (const code of ["UNRESOLVED", "NOT_REQUESTED"] as const)
        expect(stepsWithCode(run.events, code), code).toEqual(
          (expected as { other?: Partial<Record<typeof code, string[]>> })
            .other?.[code] ?? [],
        );
      expect(custodyEvents(run.events)).toEqual([
        {
          stage: "r14-stage-b-renewal-custody:profile_correction",
          ...("custody" in expected
            ? expected.custody
            : {
                code: "ACKNOWLEDGED_DRAFT",
                submissionId: draftId,
                result: "retained",
              }),
        },
      ]);
      // Never a second draft, whatever the outcome of the first.
      expect(run.draftPosts).toBe(expected.drafts);

      // No success verdict of any kind.
      expect(run.receipt).toMatchObject({
        completed: false,
        r14StageA: null,
        r14StageB: null,
        cleanupErrors: [],
        finalization: { reason: "failed", wholeRunPassed: false },
      });
      expect(run.events.map((event) => event.stage)).not.toContain(
        "r14-stage-b-expiry-denial-and-renewal-dispatch-restored",
      );
      // Original failure class and cleanup evidence, after the step records.
      if (expected.fault === "upload-content-rejected") {
        expect(run.events.map((event) => event.stage).slice(-5)).toEqual([
          "r14-ui-upload:content-put-503-not-scanner",
          ...ORIGINAL_CLEANUP,
        ]);
      } else {
        expect(run.events.map((event) => event.stage).slice(-6)).toEqual([
          "unexpected-consumer-failure",
          "unexpected-consumer-failure-class",
          ...ORIGINAL_CLEANUP,
        ]);
      }
      expect(run.closedPages).toBe(2);
      // Every started step is closed, so nothing is left looking like progress.
      const names = stepsWithCode(run.events, "STARTED");
      expect(
        stepsWithCode(run.events, "VERIFIED", "FAILED", "UNRESOLVED").sort(),
      ).toEqual([...names].sort());
    },
  );

  it("records a rejected write with its HTTP status and no secret, URL, name or phone", async () => {
    const run = await runActualStageBCaller(shipped, {
      fault: "upload-content-rejected",
    });
    const failed = stepEvents(run.events).filter(
      (event) => event.code === "FAILED",
    );
    expect(failed[0]).toMatchObject({
      stage: `r14-stage-b-step:${doc}:upload-content`,
      status: 503,
    });
    expect(failed[1]).toMatchObject({ nativeFailureClass: "JourneyFailure" });
    const allowedKeys = new Set([
      "stage",
      "code",
      "result",
      "status",
      "submissionId",
      "documentId",
      "nativeFailureClass",
      "phaseElapsedMs",
    ]);
    const recorded = run.events.filter((event) =>
      /^r14-stage-b-(step|last-verified|renewal-custody):/.test(
        String(event.stage),
      ),
    );
    expect(recorded.length).toBeGreaterThan(10);
    for (const event of recorded)
      for (const key of Object.keys(event))
        expect(allowedKeys.has(key), key).toBe(true);
    expect(JSON.stringify(run.receipt.events)).not.toMatch(
      /private-|https?:|王小明|0900000091|Timeout 15000ms|Bearer/,
    );
  });

  it("records every step of a normal renewal, creates each draft once and still yields the Stage B result", async () => {
    // Session restore and candidates stay simulated; the shipped caller's own
    // versions are covered by the binding test above.
    const run = await runActualStageBCaller(shipped);
    expect(run.error).toBeUndefined();
    expect(run.draftPosts).toBe(3);
    expect(run.receipt.r14StageB).toMatchObject({
      schema: R14_STAGE_B_SCHEMA,
      renewedContractId,
      renewedPolicyId,
    });
    expect(
      stepsWithCode(run.events, "FAILED", "UNRESOLVED", "NOT_REQUESTED"),
    ).toEqual([]);
    expect(lastVerified(run.events)).toEqual([]);
    expect(custodyEvents(run.events)).toEqual([]);
    const verified = stepsWithCode(run.events, "VERIFIED");
    expect(verified.filter((step) => step.startsWith(`${doc}:`))).toEqual([
      `${doc}:detail-navigation`,
      `${doc}:detail-form-ready`,
      `${doc}:file-date-input`,
      `${doc}:upload-intent`,
      `${doc}:upload-content`,
      `${doc}:document-confirm-request`,
      `${doc}:document-confirm-response`,
      `${doc}:document-upload`,
      `${doc}:document-readback`,
    ]);
    // A reusable run executes every step code except the recovery-only steps.
    const expectedReusableSteps = R14_STAGE_B_STEP_CODES.filter(
      (step) =>
        !(R14_STAGE_B_RECOVERY_ONLY_STEP_CODES as readonly string[]).includes(
          step,
        ),
    );
    expect(new Set(verified.map((step) => step.split(":").at(-1)))).toEqual(
      new Set(expectedReusableSteps),
    );
    // Routes and listeners of finished writes do not leak into later ones.
    for (const page of run.pages) {
      expect(page.routes).toEqual([]);
      for (const set of page.listeners.values()) expect(set.size).toBe(0);
    }
  });

  it("keeps finished renewals visible when a later one fails", async () => {
    const run = await runActualStageBCaller(shipped, {
      fault: "draft-answer-lost",
      faultType: "contract_update",
    });
    expect(run.draftPosts).toBe(2);
    expect(custodyEvents(run.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "APPROVED_VERIFIED",
        submissionId: draftId,
        result: "retained",
      },
      {
        stage: "r14-stage-b-renewal-custody:contract_update",
        code: "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED",
        submissionId: "sub_renewal_contract_update",
        result: "retained",
      },
    ]);
    expect(run.receipt.r14StageB).toBeNull();
  });

  it("stops on a draft left by an earlier run without sending a create", async () => {
    const run = await runActualStageBCaller(shipped, {
      prepare: (simulated) => addRenewal(simulated, "sub_left_by_earlier_run"),
    });
    expect((run.error as Error).message).toBe(
      "r14-stage-b:profile_correction:existing-active-renewal-unattributed",
    );
    expect(run.draftPosts).toBe(0);
    expect(run.receipt.uiMutationAttempts).toEqual([]);
    expect(custodyEvents(run.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "EXISTING_ACTIVE_RENEWAL",
        submissionId: "sub_left_by_earlier_run",
        result: "retained",
      },
    ]);
    expect(run.receipt.r14StageB).toBeNull();
  });
});

function addRenewal(
  ports: SimulatedStageB,
  submissionId: string,
  overrides: Record<string, unknown> = {},
) {
  ports.state.submissions.set(submissionId, {
    submission: {
      submissionId,
      fleetPartnerId,
      submissionType: "profile_correction",
      status: "draft",
      revisionNo: 1,
      subjectDriverId: driverId,
      canonicalDriverId: driverId,
      ...overrides,
    },
    driverDraft: null,
    vehicleDraft: null,
    documents: [],
    reviewEvents: [],
  });
}

describe("R14 renewal draft ownership and duplicate-write guard", () => {
  /** Runs the lifecycle with recorded steps and counts create attempts. */
  async function run(
    change: (
      ports: SimulatedStageB,
      create: R14StageBPorts["createFleetRenewalDraft"],
    ) => void,
  ) {
    const ports = createStageBPorts();
    const events: Array<Record<string, unknown>> = [];
    ports.steps = new R14StageBSteps((event) => events.push({ ...event }));
    const create = ports.createFleetRenewalDraft;
    change(ports, create);
    const counted = vi.fn(ports.createFleetRenewalDraft);
    ports.createFleetRenewalDraft = counted;
    const error: unknown = await runR14StageBRenewalLifecycle(ports).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return { error, events, creates: counted.mock.calls.length };
  }
  const custody = (events: Array<Record<string, unknown>>) =>
    custodyEvents(events).map(({ code, submissionId }) => [code, submissionId]);

  it.each(["draft", "submitted", "in_review", "needs_revision"])(
    "does not create next to an active renewal in status %s",
    async (status) => {
      const result = await run((ports) =>
        addRenewal(ports, "sub_active", { status }),
      );
      expect((result.error as Error).message).toBe(
        "r14-stage-b:profile_correction:existing-active-renewal-unattributed",
      );
      expect(result.creates).toBe(0);
      expect(custody(result.events)).toEqual([
        ["EXISTING_ACTIVE_RENEWAL", "sub_active"],
      ]);
    },
  );

  it("creates normally when only closed, foreign-subject or other-type renewals exist", async () => {
    const result = await run((ports) => {
      for (const status of ["approved", "rejected", "withdrawn"])
        addRenewal(ports, `sub_closed_${status}`, { status });
      // Rows a server that ignores the filters would also return.
      addRenewal(ports, "sub_other_driver", {
        subjectDriverId: "drv_other",
        canonicalDriverId: "drv_other",
      });
      addRenewal(ports, "sub_other_type", { submissionType: "driver_update" });
      const all = [...ports.state.submissions.values()];
      const read = ports.readFleetRenewalSubmissions!;
      ports.readFleetRenewalSubmissions = async (type, id) =>
        type === "profile_correction" ? all : read(type, id);
    });
    expect(result.error).toBeUndefined();
    expect(result.creates).toBe(3);
  });

  it.each([
    ["lookup missing", undefined, "existing-renewal-lookup-required"],
    ["lookup not a list", {}, "existing-renewal-lookup-invalid"],
    ["row without submission", [{}], "existing-renewal-lookup-invalid"],
    [
      "row of another fleet",
      [
        {
          submission: {
            submissionId: "sub_foreign",
            fleetPartnerId: "fleet-foreign",
            submissionType: "profile_correction",
            status: "draft",
          },
        },
      ],
      "existing-renewal-lookup-invalid",
    ],
  ])(
    "creates nothing when the draft check is unusable: %s",
    async (...args) => {
      const [, rows, stage] = args;
      const result = await run((ports) => {
        if (rows === undefined) delete ports.readFleetRenewalSubmissions;
        else ports.readFleetRenewalSubmissions = async () => rows;
      });
      expect((result.error as Error).message).toBe(
        `r14-stage-b:profile_correction:${stage}`,
      );
      expect(result.creates).toBe(0);
    },
  );

  it("creates nothing when the draft check itself fails", async () => {
    const lookupError = timeoutError();
    const result = await run((ports) => {
      ports.readFleetRenewalSubmissions = async () => {
        throw lookupError;
      };
    });
    expect(result.error).toBe(lookupError);
    expect(result.creates).toBe(0);
    expect(lastVerified(result.events)).toEqual([
      "profile_correction:renewal-form-ready",
    ]);
  });

  it("rejects an idempotent replay that answers with an older closed draft", async () => {
    const result = await run((ports, create) => {
      addRenewal(ports, "sub_replayed", { status: "withdrawn" });
      ports.createFleetRenewalDraft = async (type, id) => {
        const receipt = await create(type, id);
        const data = structuredClone(receipt.data);
        object(data.submission).submissionId = "sub_replayed";
        return { ...receipt, data };
      };
    });
    expect((result.error as Error).message).toBe(
      "r14-stage-b:profile_correction:draft-creation-invalid",
    );
    expect(result.creates).toBe(1);
    expect(custody(result.events)).toEqual([
      ["ACKNOWLEDGED_UNVERIFIED", "sub_replayed"],
    ]);
  });

  const lost = timeoutError();
  it.each<{
    label: string;
    after: (ports: SimulatedStageB) => void;
    expected: Array<[string, string | undefined]>;
  }>([
    {
      label:
        "a single draft matching actor, revision 1 and creation audit (still unattributed without run proof)",
      after: () => undefined,
      expected: [
        ["WRITE_UNKNOWN_DRAFT_UNATTRIBUTED", "sub_renewal_profile_correction"],
      ],
    },
    {
      label: "a draft created by another key",
      after: (ports) => {
        ports.readAudit = async (id) => [
          {
            resourceId: id,
            actionName: "create_supply_submission_renewal",
            actorId: "key_other_run",
          },
        ];
      },
      expected: [
        ["WRITE_UNKNOWN_DRAFT_UNATTRIBUTED", "sub_renewal_profile_correction"],
      ],
    },
    {
      label: "a draft without a creation audit",
      after: (ports) => {
        ports.readAudit = async () => [];
      },
      expected: [
        ["WRITE_UNKNOWN_DRAFT_UNATTRIBUTED", "sub_renewal_profile_correction"],
      ],
    },
    {
      label: "an audit read that fails",
      after: (ports) => {
        ports.readAudit = async () => {
          throw new Error("audit unavailable");
        };
      },
      expected: [
        ["WRITE_UNKNOWN_DRAFT_UNATTRIBUTED", "sub_renewal_profile_correction"],
      ],
    },
    {
      label: "a draft somebody already changed",
      after: (ports) => {
        ports.state.submissions.get(
          "sub_renewal_profile_correction",
        )!.submission.revisionNo = 2;
      },
      expected: [
        ["WRITE_UNKNOWN_DRAFT_UNATTRIBUTED", "sub_renewal_profile_correction"],
      ],
    },
    {
      label: "two active drafts",
      after: (ports) => addRenewal(ports, "sub_second_active"),
      expected: [
        ["WRITE_UNKNOWN_MULTIPLE_ACTIVE", "sub_renewal_profile_correction"],
        ["WRITE_UNKNOWN_MULTIPLE_ACTIVE", "sub_second_active"],
      ],
    },
    {
      label: "no visible draft",
      after: (ports) => {
        ports.state.submissions.delete("sub_renewal_profile_correction");
      },
      expected: [["WRITE_UNKNOWN_NONE_VISIBLE", undefined]],
    },
    {
      label: "a draft list that fails",
      after: (ports) => {
        ports.readFleetRenewalSubmissions = async () => {
          throw new Error("list unavailable");
        };
      },
      expected: [["WRITE_UNKNOWN_LOOKUP_FAILED", undefined]],
    },
  ])(
    "stops after a lost create answer and only reports: $label",
    async ({ after, expected }) => {
      const result = await run((ports, create) => {
        ports.createFleetRenewalDraft = async (type, id) => {
          await create(type, id);
          after(ports);
          throw lost;
        };
      });
      expect(result.error).toBe(lost);
      expect(result.creates).toBe(1);
      expect(custody(result.events)).toEqual(expected);
      expect(stepsWithCode(result.events, "STARTED")).not.toContain(
        "profile_correction:professional_driver_license:document-upload",
      );
    },
  );
});

describe("R14 UI POST capture after it gives up", () => {
  const url = `${FLEET_ORIGIN}${RENEWALS_PATH}`;
  const capture = (
    page: ReturnType<typeof createSimulatedPage>,
    click: () => Promise<void>,
    beforeForward: (
      intent: unknown,
      forward: () => Promise<void>,
    ) => Promise<void> = async (_intent, forward) => forward(),
    events: Array<Record<string, unknown>> = [],
  ) =>
    captureR14UiPost(
      page as unknown as Page,
      FLEET_ORIGIN,
      "/fleet-partner/supply-submissions/renewals",
      runtimeSha,
      click,
      beforeForward,
      {
        steps: new R14StageBSteps((event) => events.push({ ...event })),
        scope: { submissionType: "profile_correction" },
        request: "draft-request",
        response: "draft-response",
      },
    );

  it("blocks a late click or page retry after an unknown outcome", async () => {
    const sent: string[] = [];
    const page = createSimulatedPage(async () => "lost", sent);
    await expect(
      capture(page, async () => {
        await page.send("POST", url, {});
        page.expireWaiters();
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(sent).toHaveLength(1);
    expect(await page.send("POST", url, {})).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("blocks the first click when it lands only after the timeout, without recording a write", async () => {
    const sent: string[] = [];
    const page = createSimulatedPage(async () => "lost", sent);
    const beforeForward = vi.fn(
      async (_intent: unknown, forward: () => Promise<void>) => forward(),
    );
    await expect(
      capture(
        page,
        async () => {
          throw timeoutError();
        },
        beforeForward,
      ),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(await page.send("POST", url, {})).toBeNull();
    expect(sent).toEqual([]);
    expect(beforeForward).not.toHaveBeenCalled();
  });

  it("never forwards a write whose custody finished only after the timeout", async () => {
    const sent: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const page = createSimulatedPage(async () => "lost", sent);
    let finishCustody!: () => void;
    const custodyWritten = new Promise<void>((done) => {
      finishCustody = done;
    });
    let posting: Promise<unknown> | undefined;
    await expect(
      capture(
        page,
        async () => {
          posting = page.send("POST", url, {});
          await Promise.resolve();
          page.expireWaiters();
        },
        async (_intent, forward) => {
          await custodyWritten;
          await forward();
        },
        events,
      ),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    finishCustody();
    expect(await posting).toBeNull();
    expect(sent).toEqual([]);
    // "Request failed" therefore means the draft was not sent.
    expect(stepsWithCode(events, "FAILED")).toEqual([
      "profile_correction:draft-request",
    ]);
    expect(stepsWithCode(events, "STARTED")).toEqual([
      "profile_correction:draft-request",
    ]);
  });

  it("keeps the HTTP status of a refused create", async () => {
    const events: Array<Record<string, unknown>> = [];
    const page = createSimulatedPage(
      async () => ({ status: 409, data: {} }),
      [],
    );
    await expect(
      capture(
        page,
        async () => {
          await page.send("POST", url, {});
        },
        undefined,
        events,
      ),
    ).rejects.toThrow("r14-ui-post:status-or-runtime-mismatch");
    expect(events.at(-1)).toMatchObject({
      stage: "r14-stage-b-step:profile_correction:draft-response",
      code: "FAILED",
      status: 409,
      nativeFailureClass: "JourneyFailure",
    });
  });
});

describe("R14 Stage B step records", () => {
  it("fits every step and custody name into the journey's event allowlist", () => {
    const evidence = new Evidence();
    const steps = new R14StageBSteps((event) => evidence.record(event));
    const scopes = [
      {},
      { submissionType: "profile_correction" },
      ...R14_ALL_STAGE_A_DOC_TYPES.map((documentType) => ({
        submissionType: R14_DRIVER_DOC_TYPES.includes(documentType)
          ? "profile_correction"
          : documentType === "insurance_policy"
            ? "insurance_update"
            : "contract_update",
        documentType,
      })),
    ] as const;
    for (const scope of scopes)
      for (const step of R14_STAGE_B_STEP_CODES) {
        const typed = scope as Parameters<R14StageBSteps["enter"]>[1];
        steps.enter(step, typed);
        steps.finish();
        steps.stop(new Error("x"), []);
      }
    expect(evidence.events.every((event) => event.stage.length <= 100)).toBe(
      true,
    );
  });

  it("drops unsafe facts and reduces any error to a known class name", () => {
    const events: Array<Record<string, unknown>> = [];
    const steps = new R14StageBSteps(
      (event) => events.push({ ...event }),
      () => 0,
    );
    steps
      .begin("draft-response")
      .failed(
        Object.assign(new Error("Bearer private"), { name: "Bearer private" }),
        { status: Number.NaN, submissionId: "Bearer private", documentId: "" },
      );
    expect(events.at(-1)).toEqual({
      stage: "r14-stage-b-step:draft-response",
      code: "FAILED",
      nativeFailureClass: "UNKNOWN",
      phaseElapsedMs: 0,
      result: "failed",
    });
  });
});

describe("R14 same-actor concurrent draft creation and X-Idempotent-Replay guards", () => {
  const shipped = compileActualStageB(
    readFileSync(
      resolve(
        "tests/e2e/owned-referral-business-journey/owned-business.spec.ts",
      ),
      "utf8",
    ),
  );
  const runACreate = async (
    simulated: SimulatedStageB,
    origCreateDraft: SimulatedStageB["createFleetRenewalDraft"],
    draftId: string,
  ) => {
    const receipt = await origCreateDraft("profile_correction", driverId);
    const created = simulated.state.submissions.get(
      "sub_renewal_profile_correction",
    )!;
    simulated.state.submissions.delete("sub_renewal_profile_correction");
    const cloned = structuredClone(created);
    cloned.submission.submissionId = draftId;
    simulated.state.submissions.set(draftId, cloned);
    const data = structuredClone(receipt.data);
    object(data.submission).submissionId = draftId;
    // Update the creation audit resourceId to match draftId with the exact same
    // Fleet actorId as run B.
    const originalAudit = await simulated.readAudit(
      "sub_renewal_profile_correction",
    );
    const prevReadAudit = simulated.readAudit;
    simulated.readAudit = async (id) =>
      id === draftId
        ? originalAudit.map((entry) => ({
            ...entry,
            resourceId: draftId,
            actorId: fleetRole.actorId,
          }))
        : prevReadAudit(id);
    return data;
  };
  const withEmptyPreflightThenReal = (simulated: SimulatedStageB) => {
    const realList = simulated.readFleetRenewalSubmissions!;
    let calls = 0;
    simulated.readFleetRenewalSubmissions = async (type, id) => {
      calls++;
      if (calls === 1) return [];
      return realList(type, id);
    };
  };

  it("stops on same-actor concurrent 201 X-Idempotent-Replay without upload, resume or cleanup of A draft", async () => {
    let runADraftSnapshot: unknown;
    const run = await runActualStageBCaller(shipped, {
      prepare: withEmptyPreflightThenReal,
      serveOverride: async ({ method, path, simulated, origCreateDraft }) => {
        if (method === "POST" && path === RENEWALS_PATH) {
          const data = await runACreate(
            simulated,
            origCreateDraft,
            "sub_run_a_draft",
          );
          runADraftSnapshot = structuredClone(
            simulated.state.submissions.get("sub_run_a_draft"),
          );
          return {
            status: 201,
            data,
            headers: { "X-Idempotent-Replay": "true" },
          };
        }
        return undefined;
      },
    });
    expect(run.error).toBeInstanceOf(JourneyFailure);
    expect((run.error as JourneyFailure).stage).toBe(
      "r14-stage-b:profile_correction:draft-create-idempotent-replay-unattributed",
    );
    expect((run.error as JourneyFailure).status).toBe(201);
    expect(run.draftPosts).toBe(1);
    expect(run.sent.some((item) => item.includes("/documents/"))).toBe(false);
    expect(run.sent.some((item) => item.includes("/submit"))).toBe(false);
    expect(run.sent.some((item) => item.includes("/supply-review/"))).toBe(
      false,
    );
    expect(custodyEvents(run.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "REPLAYED_DRAFT_UNATTRIBUTED",
        submissionId: "sub_run_a_draft",
        result: "retained",
      },
    ]);
    // Route remains sealed so a late second create POST cannot leave the browser.
    expect(
      await run.pages[0]!.send("POST", `${FLEET_ORIGIN}${RENEWALS_PATH}`, {}),
    ).toBeNull();
    expect(run.draftPosts).toBe(1);
    // A's draft is untouched, Stage B has no success projection, cleanup ran.
    expect(run.simulated.state.submissions.get("sub_run_a_draft")).toEqual(
      runADraftSnapshot,
    );
    expect(run.receipt.r14StageB).toBeNull();
    expect(run.receipt.completed).toBe(false);
    expect(run.events.map((event) => event.stage).slice(-4)).toEqual(
      ORIGINAL_CLEANUP,
    );
  });

  it("classifies same-actor concurrent 409 as WRITE_UNKNOWN_DRAFT_UNATTRIBUTED, never OWN_DRAFT_VERIFIED", async () => {
    let runADraftSnapshot: unknown;
    const run = await runActualStageBCaller(shipped, {
      prepare: withEmptyPreflightThenReal,
      serveOverride: async ({ method, path, simulated, origCreateDraft }) => {
        if (method === "POST" && path === RENEWALS_PATH) {
          await runACreate(simulated, origCreateDraft, "sub_run_a_draft");
          runADraftSnapshot = structuredClone(
            simulated.state.submissions.get("sub_run_a_draft"),
          );
          return {
            status: 409,
            error: { code: "ACTIVE_RENEWAL_SUBMISSION_EXISTS" },
          };
        }
        return undefined;
      },
    });
    expect((run.error as Error | undefined)?.message).toBe(
      "r14-ui-post:status-or-runtime-mismatch",
    );
    expect(run.draftPosts).toBe(1);
    expect(run.sent.some((item) => item.includes("/documents/"))).toBe(false);
    expect(run.sent.some((item) => item.includes("/submit"))).toBe(false);
    expect(run.sent.some((item) => item.includes("/supply-review/"))).toBe(
      false,
    );
    expect(
      stepEvents(run.events).find(
        (event) =>
          event.stage ===
            "r14-stage-b-step:profile_correction:draft-response" &&
          event.code === "FAILED",
      ),
    ).toMatchObject({ status: 409 });
    expect(custodyEvents(run.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED",
        submissionId: "sub_run_a_draft",
        result: "retained",
      },
    ]);
    expect(
      await run.pages[0]!.send("POST", `${FLEET_ORIGIN}${RENEWALS_PATH}`, {}),
    ).toBeNull();
    expect(run.draftPosts).toBe(1);
    expect(run.simulated.state.submissions.get("sub_run_a_draft")).toEqual(
      runADraftSnapshot,
    );
    expect(run.receipt.r14StageB).toBeNull();
    expect(run.receipt.completed).toBe(false);
    expect(run.events.map((event) => event.stage).slice(-4)).toEqual(
      ORIGINAL_CLEANUP,
    );
  });

  it("classifies same-actor concurrent timeout as WRITE_UNKNOWN_DRAFT_UNATTRIBUTED, never OWN_DRAFT_VERIFIED", async () => {
    let runADraftSnapshot: unknown;
    const run = await runActualStageBCaller(shipped, {
      prepare: withEmptyPreflightThenReal,
      serveOverride: async ({ method, path, simulated, origCreateDraft }) => {
        if (method === "POST" && path === RENEWALS_PATH) {
          await runACreate(simulated, origCreateDraft, "sub_run_a_draft");
          runADraftSnapshot = structuredClone(
            simulated.state.submissions.get("sub_run_a_draft"),
          );
          return "lost";
        }
        return undefined;
      },
    });
    expect((run.error as Error | undefined)?.name).toBe("TimeoutError");
    expect(run.draftPosts).toBe(1);
    expect(run.sent.some((item) => item.includes("/documents/"))).toBe(false);
    expect(run.sent.some((item) => item.includes("/submit"))).toBe(false);
    expect(run.sent.some((item) => item.includes("/supply-review/"))).toBe(
      false,
    );
    expect(
      stepEvents(run.events).find(
        (event) =>
          event.stage ===
            "r14-stage-b-step:profile_correction:draft-response" &&
          event.code === "FAILED",
      ),
    ).toMatchObject({ nativeFailureClass: "TimeoutError" });
    expect(custodyEvents(run.events)).toEqual([
      {
        stage: "r14-stage-b-renewal-custody:profile_correction",
        code: "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED",
        submissionId: "sub_run_a_draft",
        result: "retained",
      },
    ]);
    expect(
      await run.pages[0]!.send("POST", `${FLEET_ORIGIN}${RENEWALS_PATH}`, {}),
    ).toBeNull();
    expect(run.draftPosts).toBe(1);
    expect(run.simulated.state.submissions.get("sub_run_a_draft")).toEqual(
      runADraftSnapshot,
    );
    expect(run.receipt.r14StageB).toBeNull();
    expect(run.receipt.completed).toBe(false);
    expect(run.events.map((event) => event.stage).slice(-4)).toEqual(
      ORIGINAL_CLEANUP,
    );
  });

  it("parses X-Idempotent-Replay in captureR14UiPost and seals route on replay or invalid header", async () => {
    const url = `${FLEET_ORIGIN}${RENEWALS_PATH}`;
    const runCapture = (headers: Record<string, string>) => {
      const sent: string[] = [];
      const page = createSimulatedPage(
        async () => ({ status: 201, data: { ok: true }, headers }),
        sent,
      );
      return captureR14UiPost(
        page as unknown as Page,
        FLEET_ORIGIN,
        "/fleet-partner/supply-submissions/renewals",
        runtimeSha,
        async () => {
          await page.send("POST", url, {});
        },
        async (_intent, forward) => forward(),
      ).then(
        (receipt) => ({ receipt, page, sent }),
        (error: unknown) => ({ error, page, sent }),
      );
    };

    const fresh = await runCapture({});
    expect("receipt" in fresh && fresh.receipt.idempotentReplay).toBe(false);
    expect(fresh.page.routes).toEqual([]);

    const replay = await runCapture({ "X-Idempotent-Replay": "true" });
    expect("receipt" in replay && replay.receipt.idempotentReplay).toBe(true);
    expect(replay.page.routes).toHaveLength(1);
    expect(await replay.page.send("POST", url, {})).toBeNull();
    expect(replay.sent).toHaveLength(1);

    const invalid = await runCapture({ "x-idempotent-replay": "maybe" });
    expect("error" in invalid && (invalid.error as Error).message).toBe(
      "r14-ui-post:idempotent-replay-header-invalid",
    );
    expect(invalid.page.routes).toHaveLength(1);
    expect(await invalid.page.send("POST", url, {})).toBeNull();
    expect(invalid.sent).toHaveLength(1);
  });
});

describe("R14 scanner cold-start 503 DOCUMENT_SCANNER_UNAVAILABLE upload retry", () => {
  const shipped = compileActualStageB(
    readFileSync(
      resolve(
        "tests/e2e/owned-referral-business-journey/owned-business.spec.ts",
      ),
      "utf8",
    ),
  );
  const subId = "sub_scan_retry_001";
  const uploadUrlPath = `/control-plane-proxy/fleet-partner/supply-submissions/${subId}/documents/upload-url`;
  const contentPath = `/control-plane-proxy/fleet-partner/supply-submissions/${subId}/documents/content`;

  it("retries 503 DOCUMENT_SCANNER_UNAVAILABLE within 60s, reuses intent, sends confirm POST once and completes Stage B", async () => {
    let contentPuts = 0;
    const waited: number[] = [];
    const timeouts: Array<number | undefined> = [];
    const run = await runActualStageBCaller(shipped, {
      onWait: (ms) => waited.push(ms),
      onWaitForResponse: (timeoutMs) => timeouts.push(timeoutMs),
      serveOverride: async ({ method, path, submissionType }) => {
        if (
          method === "PUT" &&
          submissionType === "profile_correction" &&
          path.endsWith("/documents/content")
        ) {
          contentPuts++;
          // Simulate ~27s cold start on the first document upload only.
          if (contentPuts <= 27) {
            return {
              status: 503,
              error: { code: "DOCUMENT_SCANNER_UNAVAILABLE" },
            };
          }
          return { status: 200, data: {} };
        }
        return undefined;
      },
    });
    expect(run.error).toBeUndefined();
    expect(contentPuts).toBeGreaterThan(27);
    expect(waited).toHaveLength(27);
    expect(waited.every((ms) => ms === 1_000)).toBe(true);
    // captureR14UiPost for upload confirm got the extended 60s + 15s budget.
    expect(timeouts).toContain(R14_SCANNER_COLD_START_BUDGET_MS + 15_000);
    // Draft create still sends exactly 1 POST per renewal type (3 total).
    expect(run.draftPosts).toBe(3);
    // Each required document sends exactly 1 upload-url intent and 1 confirm POST.
    const uploadUrlPosts = run.sent.filter((item) =>
      item.endsWith("/documents/upload-url"),
    );
    const confirmPosts = run.sent.filter((item) =>
      item.endsWith("/documents/confirm"),
    );
    expect(uploadUrlPosts).toHaveLength(confirmPosts.length);
    expect(confirmPosts).toHaveLength(R14_ALL_STAGE_A_DOC_TYPES.length);
    expect(run.receipt.r14StageB).toMatchObject({
      schema: R14_STAGE_B_SCHEMA,
      renewedContractId,
      renewedPolicyId,
    });
  });

  it("still blocks a duplicate confirm POST sent after scanner cold-start recovery", async () => {
    let contentPuts = 0;
    const run = await runActualStageBCaller(shipped, {
      doubleConfirmOnFirstUpload: true,
      serveOverride: async ({ method, path, submissionType }) => {
        if (
          method === "PUT" &&
          submissionType === "profile_correction" &&
          path.endsWith("/documents/content")
        ) {
          contentPuts++;
          if (contentPuts <= 2) {
            return {
              status: 503,
              error: { code: "DOCUMENT_SCANNER_UNAVAILABLE" },
            };
          }
          return { status: 200, data: {} };
        }
        return undefined;
      },
    });
    expect((run.error as Error | undefined)?.message).toBe(
      "r14-ui-post:duplicate-post-not-forwarded",
    );
    const confirmPosts = run.sent.filter((item) =>
      item.endsWith("/documents/confirm"),
    );
    expect(confirmPosts).toHaveLength(1);
    expect(run.receipt.r14StageB).toBeNull();
  });

  it.each([
    {
      label: "different 503 error code",
      answer: { status: 503, error: { code: "SERVICE_UNAVAILABLE" } },
      expectedError: "r14-ui-upload:content-put-503-not-scanner",
    },
    {
      label: "503 missing error code",
      answer: { status: 503, error: {} },
      expectedError: "r14-ui-upload:content-put-503-not-scanner",
    },
    {
      label: "503 non-JSON body",
      answer: { status: 503, rawBody: "not-json" },
      expectedError: "r14-ui-upload:content-put-503-not-scanner",
    },
    {
      label: "non-503 status 500",
      answer: { status: 500, error: { code: "DOCUMENT_SCANNER_UNAVAILABLE" } },
      expectedError: "r14-ui-upload:content-put-rejected",
    },
  ])(
    "fails immediately without retry on $label",
    async ({ answer, expectedError }) => {
      const sent: string[] = [];
      let clicks = 0;
      let waits = 0;
      const page = createSimulatedPage(
        async (method, path) => {
          if (method === "PUT" && path === contentPath) {
            if ("rawBody" in answer && answer.rawBody === "not-json") {
              return { status: 503, rawBody: "{" };
            }
            return answer;
          }
          return { status: 200, data: {} };
        },
        sent,
        { onWait: () => waits++ },
      );
      await expect(
        clickUploadUntilScannerReady(
          page as unknown as Page,
          FLEET_ORIGIN,
          subId,
          async () => {
            clicks++;
            await page.send(
              "PUT",
              `${FLEET_ORIGIN}${contentPath}?objectKey=k`,
              {},
            );
          },
        ),
      ).rejects.toThrow(expectedError);
      expect(clicks).toBe(1);
      expect(waits).toBe(0);
      expect(
        sent.filter((item) => item.endsWith("/documents/confirm")),
      ).toEqual([]);
    },
  );

  it("fails immediately when upload-url intent POST returns non-2xx", async () => {
    const sent: string[] = [];
    let clicks = 0;
    let waits = 0;
    const page = createSimulatedPage(
      async (method, path) => {
        if (method === "POST" && path === uploadUrlPath)
          return {
            status: 503,
            error: { code: "DOCUMENT_SCANNER_UNAVAILABLE" },
          };
        return { status: 200, data: {} };
      },
      sent,
      { onWait: () => waits++ },
    );
    await expect(
      clickUploadUntilScannerReady(
        page as unknown as Page,
        FLEET_ORIGIN,
        subId,
        async () => {
          clicks++;
          await page.send("POST", `${FLEET_ORIGIN}${uploadUrlPath}`, {});
        },
      ),
    ).rejects.toThrow("r14-ui-upload:upload-intent-rejected");
    expect(clicks).toBe(1);
    expect(waits).toBe(0);
  });

  it("fails when 503 DOCUMENT_SCANNER_UNAVAILABLE exceeds the 60s budget", async () => {
    let clock = 0;
    const waited: number[] = [];
    let clicks = 0;
    const sent: string[] = [];
    const page = createSimulatedPage(async (method, path) => {
      if (method === "PUT" && path === contentPath) {
        return {
          status: 503,
          error: { code: "DOCUMENT_SCANNER_UNAVAILABLE" },
        };
      }
      return { status: 200, data: {} };
    }, sent);
    await expect(
      clickUploadUntilScannerReady(
        page as unknown as Page,
        FLEET_ORIGIN,
        subId,
        async () => {
          clicks++;
          await page.send(
            "PUT",
            `${FLEET_ORIGIN}${contentPath}?objectKey=k`,
            {},
          );
        },
        {
          now: () => clock,
          wait: async (ms) => {
            waited.push(ms);
            clock += ms;
          },
        },
      ),
    ).rejects.toThrow("r14-ui-upload:scanner-not-ready-within-budget");
    // 60_000 ms budget with 1_000 ms delay stops at 60 attempts (59 waits).
    expect(clicks).toBe(60);
    expect(waited).toHaveLength(59);
    expect(clock).toBe(59_000);
    expect(sent.filter((item) => item.endsWith("/documents/confirm"))).toEqual(
      [],
    );
  });

  it("fails the full Stage B caller and seals confirm route when scanner stays 503 past 60s", async () => {
    let virtualNow = 1_000_000;
    const realNow = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => virtualNow);
    try {
      const run = await runActualStageBCaller(shipped, {
        onWait: (ms) => {
          virtualNow += ms;
        },
        serveOverride: async ({ method, path, submissionType }) => {
          if (
            method === "PUT" &&
            submissionType === "profile_correction" &&
            path.endsWith("/documents/content")
          ) {
            return {
              status: 503,
              error: { code: "DOCUMENT_SCANNER_UNAVAILABLE" },
            };
          }
          return undefined;
        },
      });
      expect(run.error).toBeInstanceOf(JourneyFailure);
      expect((run.error as JourneyFailure).stage).toBe(
        "r14-ui-upload:scanner-not-ready-within-budget",
      );
      expect((run.error as JourneyFailure).status).toBe(503);
      expect(
        run.sent.filter((item) => item.endsWith("/documents/confirm")),
      ).toEqual([]);
      expect(run.receipt.r14StageB).toBeNull();
      expect(run.receipt.completed).toBe(false);
      // Confirm POST route remains sealed after failure.
      expect(run.pages[0]!.routes).toHaveLength(1);
      expect(run.events.map((event) => event.stage).slice(-4)).toEqual(
        ORIGINAL_CLEANUP,
      );
    } finally {
      spy.mockRestore();
      expect(Date.now).toBe(realNow);
    }
  });
});

function createRealOwnedMobilityFixture(
  initialCandidates: Array<Record<string, unknown>> = [],
) {
  let eligibleCandidates = [...initialCandidates];
  const regulatoryRegistryService = {
    assertCurrentMatchingSuppressionClear: vi.fn(() => undefined),
    prepareMatchingSuppressions: vi.fn(() => undefined),
    getEligibleCandidates: vi.fn(() => [...eligibleCandidates]),
    getVehicleDispatchability: vi.fn(() => true),
    getDriverAvailability: vi.fn(() => true),
    getVehicleLicenseType: vi.fn(() => "multi_purpose_taxi"),
    getVehiclePassengerDisclosureProfile: vi.fn(() => null),
    getDriverPublicRegistrationCredential: vi.fn(() => null),
    listVehicles: vi.fn(() => [
      { vehicleId, plateNo, operatingArea: "TPE" },
      {
        vehicleId: "veh-unrelated-001",
        plateNo: "SIM-OTHER01",
        operatingArea: "TPE",
      },
    ]),
    listDrivers: vi.fn(() => [
      { driverId, name: "Synthetic Renewed Driver" },
      { driverId: "drv-unrelated-001", name: "Synthetic Unrelated Driver" },
    ]),
    listSupplyPairs: vi.fn(() =>
      eligibleCandidates.map((c) => ({
        vehicleId: c.vehicleId,
        driverId: c.driverId,
        etaMinutes: c.etaMinutes,
      })),
    ),
  };
  const auditNotificationService = {
    recordNotification: vi.fn(),
    recordAuditLog: vi.fn(),
  };
  const callcenterService = new CallcenterService(
    auditNotificationService as never,
  );
  const taskEventsService = new OwnedMobilityTaskEventsService(
    new EventEmitter() as never,
  );
  const opsDispatchEventsService = new OpsDispatchEventsService(
    new EventEmitter() as never,
  );
  const service = new OwnedMobilityService(
    regulatoryRegistryService as never,
    auditNotificationService as never,
    callcenterService,
    taskEventsService,
    opsDispatchEventsService,
  );
  return {
    service,
    setCandidates: (next: Array<Record<string, unknown>>) => {
      eligibleCandidates = [...next];
    },
    readState: async (
      orderId: string,
      dispatchJobId: string,
    ): Promise<R14DispatchJobState> => {
      const order = service.getOrder(orderId);
      const jobs = await service.listDispatchJobsForRead(undefined, orderId);
      const job = jobs.find((item) => item.dispatchJobId === dispatchJobId);
      requireFact(
        job && job.orderId === orderId,
        "r14-stage-b:dispatch-job-missing-or-scope-mismatch",
      );
      return {
        orderId: order.orderId,
        dispatchJobId: job.dispatchJobId,
        jobOrderId: job.orderId,
        orderStatus: order.status,
        jobStatus: job.status,
        lastDispatchFailureReason: order.lastDispatchFailureReason,
        reservationHoldStatus: order.reservationHoldStatus,
        exceptionHold: order.exceptionHold
          ? {
              reasonCode: order.exceptionHold.reasonCode,
              dispatchJobId: order.exceptionHold.dispatchJobId,
              hasResolution: order.exceptionHold.resolution !== null,
              hasOverrideRequest: order.exceptionHold.overrideRequest !== null,
            }
          : null,
        dispatchAttemptCount: order.dispatchAttemptCount,
        otherOpenJobIds: jobs
          .filter(
            (item) =>
              item.dispatchJobId !== dispatchJobId &&
              R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES.has(item.status),
          )
          .map((item) => item.dispatchJobId),
      };
    },
  };
}

const ownEligibleCandidate = () => ({
  driverId,
  vehicleId,
  etaMinutes: 6,
  operatingArea: "TPE",
  serviceBuckets: ["business_dispatch", "standard_taxi"],
});

const unrelatedEligibleCandidate = () => ({
  driverId: "drv-unrelated-001",
  vehicleId: "veh-unrelated-001",
  etaMinutes: 9,
  operatingArea: "TPE",
  serviceBuckets: ["business_dispatch", "standard_taxi"],
});

const OPS_ACTOR_IDENTITY = {
  actorId: "ops-r14-test-001",
  actorType: "ops_user" as const,
  realm: "ops" as const,
  roles: ["ops_admin", "ops_dispatcher"],
  permissions: ["dispatch:write"],
  scopes: ["*"],
};

async function createImmediateReferralOrder(
  fixture: ReturnType<typeof createRealOwnedMobilityFixture>,
) {
  const start = new Date().toISOString();
  vi.spyOn(
    fixture.service as unknown as {
      resolveTenantBookingFareQuote: () => unknown;
    },
    "resolveTenantBookingFareQuote",
  ).mockReturnValue({
    quotedFare: { currency: "TWD", amountMinor: 50000 },
    quotedFareRuleVersion: "r14-test-tariff",
  });
  return fixture.service.createTenantBooking(
    {
      businessDispatchSubtype: "enterprise_dispatch",
      direction: "pickup",
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      reservationWindowStart: start,
      reservationWindowEnd: new Date(
        Date.parse(start) + 3_600_000,
      ).toISOString(),
      passenger: { name: "Synthetic Test", phone: "0900000099" },
    } as never,
    tenantId,
    undefined,
    "req-immediate-referral",
    undefined,
    undefined,
    { isImmediateReferral: true } as never,
  );
}

describe("R14 isolated real OwnedMobilityService reproductions and same-order recovery", () => {
  it("recovers an immediate referral reservation exception_hold/failed (no_eligible_supply) via release_to_dispatch + reopen dispatch on the same order", async () => {
    const fixture = createRealOwnedMobilityFixture([]);
    const order = await createImmediateReferralOrder(fixture);
    expect(fixture.service.getOrder(order.orderId).dispatchSemantics).toBe(
      "reservation",
    );
    const initial = await fixture.service.dispatchOrder(
      order.orderId,
      { mode: "auto" },
      "req-initial-hold",
      "idem-initial-hold-001",
      { required: true },
    );
    expect(initial.status).toBe("failed");
    const initialState = await fixture.readState(
      order.orderId,
      initial.dispatchJobId,
    );
    expect(initialState).toMatchObject({
      orderId: order.orderId,
      dispatchJobId: initial.dispatchJobId,
      jobOrderId: order.orderId,
      orderStatus: "exception_hold",
      jobStatus: "failed",
      lastDispatchFailureReason: null,
      reservationHoldStatus: "exception_hold",
      exceptionHold: {
        reasonCode: "no_eligible_supply",
        dispatchJobId: initial.dispatchJobId,
        hasResolution: false,
        hasOverrideRequest: false,
      },
      otherOpenJobIds: [],
    });

    const observations: R14DispatchStateObservation[] = [];
    const ports = createStageBPorts();
    ports.orderId = order.orderId;
    ports.dispatchJobId = initial.dispatchJobId;
    ports.readInitialDispatchState = fixture.readState;
    ports.readDispatchJobState = fixture.readState;
    ports.onDispatchStateObserved = (obs) => observations.push(obs);
    ports.exceptionHoldReleaseTraceId = "trace-r14-hold-release-001";
    ports.reopenDispatchIdempotencyKey = "idem-r14-hold-reopen-001";
    ports.releaseOrderExceptionHold = async (command) => {
      const released = await fixture.service.resolveExceptionHold(
        command.orderId,
        {
          resolution: command.resolution,
          reason: command.reason,
          traceId: command.traceId,
        },
        OPS_ACTOR_IDENTITY as never,
        "req-release-hold",
      );
      return {
        orderId: released.orderId,
        status: released.status,
        reservationHoldStatus: released.reservationHoldStatus,
      };
    };
    ports.reopenOrderDispatch = async (command) => {
      // Simulate renewed pair becoming eligible and located before reopening dispatch.
      fixture.setCandidates([ownEligibleCandidate()]);
      const reopened = await fixture.service.dispatchOrder(
        command.orderId,
        { mode: command.mode },
        "req-reopen-dispatch",
        command.idempotencyKey,
        { required: true },
      );
      return {
        dispatchJobId: reopened.dispatchJobId,
        status: reopened.status,
      };
    };
    ports.readPostRenewalCandidates = async (jobId) =>
      (await fixture.service.listDispatchCandidates(
        jobId,
        true,
      )) as unknown as Array<Record<string, unknown>>;

    const result = await runR14StageBRenewalLifecycle(ports);
    const activeJobId = result.postRenewalVerification.activeDispatchJobId;
    expect(activeJobId).not.toBe(initial.dispatchJobId);
    expect(result.postRenewalVerification).toMatchObject({
      activeDispatchJobId: activeJobId,
      dispatchRecoveryAction: "exception_hold_released",
      orderStatusBeforeAssign: "preassigned",
      dispatchJobStatusBeforeAssign: "reserved",
      preRecoveryOrderStatus: "exception_hold",
      preRecoveryJobStatus: "failed",
      preRecoveryFailureReason: "no_eligible_supply",
      redispatchReasonCode: null,
    });
    expect(observations).toEqual([
      {
        phase: "stage-b-pre-renewal-initial",
        orderId: order.orderId,
        dispatchJobId: initial.dispatchJobId,
        code: "order=exception_hold|job=failed|reason=no_eligible_supply|hold=exception_hold",
        action: "observed",
      },
      {
        phase: "stage-b-post-renewal-before-rebind",
        orderId: order.orderId,
        dispatchJobId: initial.dispatchJobId,
        code: "order=exception_hold|job=failed|reason=no_eligible_supply|hold=exception_hold",
        action: "release-and-dispatch-required",
      },
      {
        phase: "stage-b-post-heartbeat-recheck",
        orderId: order.orderId,
        dispatchJobId: initial.dispatchJobId,
        code: "order=exception_hold|job=failed|reason=no_eligible_supply|hold=exception_hold",
        action: "release-and-dispatch-required",
      },
      {
        phase: "stage-b-post-reopen-readback",
        orderId: order.orderId,
        dispatchJobId: activeJobId,
        code: "order=preassigned|job=reserved|reason=NONE",
        action: "released-and-dispatched",
      },
    ]);

    // Old failed job coexists with the new reserved job; F2 treats only active jobs as open.
    const jobsAfter = await fixture.service.listDispatchJobsForRead(
      undefined,
      order.orderId,
    );
    expect(jobsAfter).toHaveLength(2);
    expect(
      jobsAfter.find((j) => j.dispatchJobId === initial.dispatchJobId)?.status,
    ).toBe("failed");
    expect(jobsAfter.find((j) => j.dispatchJobId === activeJobId)?.status).toBe(
      "reserved",
    );

    // Idempotent replay of the reopen dispatch key returns the same job without creating a third.
    const replayed = await fixture.service.dispatchOrder(
      order.orderId,
      { mode: "auto" },
      "req-reopen-replay",
      "idem-r14-hold-reopen-001",
      { required: true },
    );
    expect(replayed.dispatchJobId).toBe(activeJobId);
    expect(
      await fixture.service.listDispatchJobsForRead(undefined, order.orderId),
    ).toHaveLength(2);

    // Assign on the reopened job and verify the Driver task binds to the new job on the same order.
    const assigned = await fixture.service.assignDispatch(
      { dispatchJobId: activeJobId, driverId, vehicleId },
      "req-assign-hold",
      "idem-assign-hold-001",
      { required: true },
    );
    const assignedTask = fixture.service.getDriverTask(assigned.taskId);
    expect(assignedTask.orderId).toBe(order.orderId);
    expect(assignedTask.dispatchJobId).toBe(activeJobId);
    expect(assignedTask.assignmentId).toBe(assigned.assignmentId);
  });

  it("stops after one release + reopen without retrying when an immediate referral still has zero eligible supply", async () => {
    const fixture = createRealOwnedMobilityFixture([]);
    const order = await createImmediateReferralOrder(fixture);
    const initial = await fixture.service.dispatchOrder(
      order.orderId,
      { mode: "auto" },
      "req-initial-hold-empty",
      "idem-initial-hold-empty-001",
      { required: true },
    );
    const releaseSpy = vi.fn(
      async (command: R14ReleaseExceptionHoldCommand) => {
        const released = await fixture.service.resolveExceptionHold(
          command.orderId,
          {
            resolution: command.resolution,
            reason: command.reason,
            traceId: command.traceId,
          },
          OPS_ACTOR_IDENTITY as never,
          "req-release-empty",
        );
        return {
          orderId: released.orderId,
          status: released.status,
          reservationHoldStatus: released.reservationHoldStatus,
        };
      },
    );
    const reopenSpy = vi.fn(async (command: R14ReopenDispatchCommand) => {
      const reopened = await fixture.service.dispatchOrder(
        command.orderId,
        { mode: command.mode },
        "req-reopen-empty",
        command.idempotencyKey,
        { required: true },
      );
      return {
        dispatchJobId: reopened.dispatchJobId,
        status: reopened.status,
      };
    });
    const ports = createStageBPorts();
    ports.orderId = order.orderId;
    ports.dispatchJobId = initial.dispatchJobId;
    ports.readInitialDispatchState = fixture.readState;
    ports.readDispatchJobState = fixture.readState;
    ports.releaseOrderExceptionHold = releaseSpy;
    ports.reopenOrderDispatch = reopenSpy;
    ports.exceptionHoldReleaseTraceId = "trace-r14-hold-release-empty";
    ports.reopenDispatchIdempotencyKey = "idem-r14-hold-reopen-empty";
    const readCandidates = vi.fn(ports.readPostRenewalCandidates);
    ports.readPostRenewalCandidates = readCandidates;

    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      /r14-stage-b:reopened-dispatch-not-reusable/,
    );
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(reopenSpy).toHaveBeenCalledTimes(1);
    expect(readCandidates).not.toHaveBeenCalled();
  });

  it("rejects non-recoverable immediate referral exception_hold records on real OwnedMobilityService without drafts, rebind, release, or reopen", async () => {
    const cases: Array<{
      label: string;
      mutate: (
        fixture: ReturnType<typeof createRealOwnedMobilityFixture>,
        orderId: string,
      ) => Promise<void> | void;
      expectedReasonCode: string;
    }> = [
      {
        label: "driver_rejected_in_window",
        mutate: (fixture, orderId) => {
          const live = (
            fixture.service as unknown as {
              orders: Array<{
                orderId: string;
                exceptionHold: { reasonCode: string };
              }>;
            }
          ).orders.find((o) => o.orderId === orderId)!;
          live.exceptionHold.reasonCode = "driver_rejected_in_window";
        },
        expectedReasonCode: "driver_rejected_in_window",
      },
      {
        label: "manual_escalation",
        mutate: (fixture, orderId) => {
          const live = (
            fixture.service as unknown as {
              orders: Array<{
                orderId: string;
                exceptionHold: { reasonCode: string };
              }>;
            }
          ).orders.find((o) => o.orderId === orderId)!;
          live.exceptionHold.reasonCode = "manual_escalation";
        },
        expectedReasonCode: "manual_escalation",
      },
      {
        label: "confirmation_window_expired",
        mutate: (fixture, orderId) => {
          const live = (
            fixture.service as unknown as {
              orders: Array<{
                orderId: string;
                exceptionHold: { reasonCode: string };
              }>;
            }
          ).orders.find((o) => o.orderId === orderId)!;
          live.exceptionHold.reasonCode = "confirmation_window_expired";
        },
        expectedReasonCode: "confirmation_window_expired",
      },
      {
        label: "pending overrideRequest via requestExceptionOverride",
        mutate: async (fixture, orderId) => {
          await fixture.service.requestExceptionOverride(
            orderId,
            {
              reason: "pending escalation",
              overrideType: "release_to_dispatch",
            },
            OPS_ACTOR_IDENTITY as never,
            "req-override",
          );
        },
        expectedReasonCode: "no_eligible_supply",
      },
      {
        label: "mismatched exceptionHold.dispatchJobId",
        mutate: (fixture, orderId) => {
          const live = (
            fixture.service as unknown as {
              orders: Array<{
                orderId: string;
                exceptionHold: { dispatchJobId: string | null };
              }>;
            }
          ).orders.find((o) => o.orderId === orderId)!;
          live.exceptionHold.dispatchJobId = "job_other_order_999";
        },
        expectedReasonCode: "no_eligible_supply",
      },
      {
        label: "already resolved exceptionHold.resolution",
        mutate: (fixture, orderId) => {
          const live = (
            fixture.service as unknown as {
              orders: Array<{
                orderId: string;
                exceptionHold: { resolution: Record<string, unknown> | null };
              }>;
            }
          ).orders.find((o) => o.orderId === orderId)!;
          live.exceptionHold.resolution = {
            resolution: "release_to_dispatch",
            actorType: "ops_user",
            actorId: "ops-prior",
            reason: "prior resolution",
            traceId: "trace-prior",
            resolvedAt: new Date().toISOString(),
            downstreamReviewerLabels: [],
            downstreamStages: [],
          };
        },
        expectedReasonCode: "no_eligible_supply",
      },
    ];

    for (const testCase of cases) {
      const fixture = createRealOwnedMobilityFixture([]);
      const order = await createImmediateReferralOrder(fixture);
      const initial = await fixture.service.dispatchOrder(
        order.orderId,
        { mode: "auto" },
        "req-initial-reject",
        `idem-reject-${randomUUID()}`,
        { required: true },
      );
      await testCase.mutate(fixture, order.orderId);

      const observations: R14DispatchStateObservation[] = [];
      const ports = createStageBPorts();
      ports.orderId = order.orderId;
      ports.dispatchJobId = initial.dispatchJobId;
      ports.readInitialDispatchState = fixture.readState;
      ports.readDispatchJobState = fixture.readState;
      ports.onDispatchStateObserved = (obs) => observations.push(obs);
      const draftSpy = vi.spyOn(ports, "createFleetRenewalDraft");
      const releaseSpy = vi.fn();
      const reopenSpy = vi.fn();
      ports.releaseOrderExceptionHold = releaseSpy;
      ports.reopenOrderDispatch = reopenSpy;

      await expect(
        runR14StageBRenewalLifecycle(ports),
        testCase.label,
      ).rejects.toThrow(/r14-stage-b:dispatch-order-exception-hold/);
      expect(draftSpy, testCase.label).not.toHaveBeenCalled();
      expect(ports.state.driverBound, testCase.label).toBe(false);
      expect(releaseSpy, testCase.label).not.toHaveBeenCalled();
      expect(reopenSpy, testCase.label).not.toHaveBeenCalled();
      expect(observations, testCase.label).toEqual([
        {
          phase: "stage-b-pre-renewal-initial",
          orderId: order.orderId,
          dispatchJobId: initial.dispatchJobId,
          code: `order=exception_hold|job=failed|reason=${testCase.expectedReasonCode}|hold=exception_hold`,
          action: "rejected",
        },
      ]);
    }
  });

  it("reproduces realtime zero-candidate no_supply/delayed_queue (attempt 0) and recovers on the same order via idempotent redispatch", async () => {
    const fixture = createRealOwnedMobilityFixture([]);
    const order = fixture.service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Synthetic Test", phone: "0900000099" },
    });
    const initial = await fixture.service.dispatchOrder(
      order.orderId,
      { mode: "auto" },
      "req-initial",
      "idem-initial-001",
    );
    expect(initial.status).toBe("no_supply");
    const initialState = await fixture.readState(
      order.orderId,
      initial.dispatchJobId,
    );
    expect(initialState).toMatchObject({
      orderId: order.orderId,
      dispatchJobId: initial.dispatchJobId,
      orderStatus: "delayed_queue",
      jobStatus: "no_supply",
      lastDispatchFailureReason: "no_eligible_supply",
      otherOpenJobIds: [],
    });

    const observations: R14DispatchStateObservation[] = [];
    const ports = createStageBPorts();
    ports.orderId = order.orderId;
    ports.dispatchJobId = initial.dispatchJobId;
    ports.readInitialDispatchState = fixture.readState;
    ports.readDispatchJobState = fixture.readState;
    ports.onDispatchStateObserved = (obs) => observations.push(obs);
    ports.redispatchIdempotencyKey = "idem-r14-no-supply-attempt0";
    ports.redispatchOrder = async (command) => {
      // Simulate renewal completing right before redispatch so the real matcher finds the pair.
      fixture.setCandidates([ownEligibleCandidate()]);
      const res = await fixture.service.redispatchOrder(
        command.orderId,
        {
          reasonCode: command.reasonCode,
          reasonNote: command.reasonNote,
          expectedAssignmentVersion: command.expectedAssignmentVersion,
          idempotencyKey: command.idempotencyKey,
        },
        "req-redispatch",
        command.idempotencyKey,
        { required: true },
      );
      return {
        dispatchJobId: res.dispatchJobId,
        status: res.status,
      };
    };
    ports.readPostRenewalCandidates = async (jobId) =>
      (await fixture.service.listDispatchCandidates(
        jobId,
        true,
      )) as unknown as Array<Record<string, unknown>>;

    const result = await runR14StageBRenewalLifecycle(ports);
    const activeJobId = result.postRenewalVerification.activeDispatchJobId;
    expect(activeJobId).not.toBe(initial.dispatchJobId);
    expect(result.postRenewalVerification).toMatchObject({
      activeDispatchJobId: activeJobId,
      dispatchRecoveryAction: "redispatched",
      orderStatusBeforeAssign: "redispatch_required",
      dispatchJobStatusBeforeAssign: "matching",
      preRecoveryOrderStatus: "delayed_queue",
      preRecoveryJobStatus: "no_supply",
      preRecoveryFailureReason: "no_eligible_supply",
      redispatchReasonCode: "no_supply_available",
    });

    // Idempotent replay of the exact redispatch command returns the same job without creating a third.
    const replayed = await fixture.service.redispatchOrder(
      order.orderId,
      {
        reasonCode: "no_supply_available",
        reasonNote: "R14 Stage B post-renewal recovery (no_supply_available)",
        expectedAssignmentVersion: 0,
        idempotencyKey: "idem-r14-no-supply-attempt0",
      },
      "req-redispatch-replay",
      "idem-r14-no-supply-attempt0",
      { required: true },
    );
    expect(replayed.dispatchJobId).toBe(activeJobId);

    const jobsAfter = await fixture.service.listDispatchJobsForRead(
      undefined,
      order.orderId,
    );
    expect(jobsAfter).toHaveLength(2);
    expect(
      jobsAfter.find((j) => j.dispatchJobId === initial.dispatchJobId)?.status,
    ).toBe("closed");
    expect(jobsAfter.find((j) => j.dispatchJobId === activeJobId)?.status).toBe(
      "matching",
    );

    // Assign on the active redispatched job and verify Driver task binds to the new job on the same order.
    const assigned = await fixture.service.assignDispatch(
      { dispatchJobId: activeJobId, driverId, vehicleId },
      "req-assign",
      "idem-assign-001",
      { required: true },
    );
    const assignedTask = fixture.service.getDriverTask(assigned.taskId);
    expect(assignedTask.orderId).toBe(order.orderId);
    expect(assignedTask.dispatchJobId).toBe(activeJobId);
    expect(assignedTask.assignmentId).toBe(assigned.assignmentId);
    expect(observations.map((o) => `${o.phase}:${o.action}`)).toEqual([
      "stage-b-pre-renewal-initial:observed",
      "stage-b-post-renewal-before-rebind:redispatch-required",
      "stage-b-post-heartbeat-recheck:redispatch-required",
      "stage-b-post-redispatch-readback:redispatched",
    ]);
  });

  it("reproduces escalated no_supply/no_supply (attempt >= 1) and recovers on the same order", async () => {
    const fixture = createRealOwnedMobilityFixture([]);
    const order = fixture.service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Synthetic Test", phone: "0900000099" },
    });
    const first = await fixture.service.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    expect(first.status).toBe("no_supply");
    expect(fixture.service.getOrder(order.orderId).status).toBe(
      "delayed_queue",
    );

    const escalated = await fixture.service.redispatchOrder(
      order.orderId,
      {
        reasonCode: "no_supply_available",
        expectedAssignmentVersion: 0,
        idempotencyKey: "idem-escalate-001",
      },
      "req-escalate",
      "idem-escalate-001",
      { required: true },
    );
    expect(escalated.status).toBe("no_supply");
    const escalatedState = await fixture.readState(
      order.orderId,
      escalated.dispatchJobId,
    );
    expect(escalatedState).toMatchObject({
      orderStatus: "no_supply",
      jobStatus: "no_supply",
      lastDispatchFailureReason: "no_eligible_supply",
    });

    const ports = createStageBPorts();
    ports.orderId = order.orderId;
    ports.dispatchJobId = escalated.dispatchJobId;
    ports.readInitialDispatchState = fixture.readState;
    ports.readDispatchJobState = fixture.readState;
    ports.redispatchIdempotencyKey = "idem-r14-no-supply-escalated";
    ports.redispatchOrder = async (command) => {
      fixture.setCandidates([ownEligibleCandidate()]);
      const res = await fixture.service.redispatchOrder(
        command.orderId,
        {
          reasonCode: command.reasonCode,
          reasonNote: command.reasonNote,
          expectedAssignmentVersion: command.expectedAssignmentVersion,
          idempotencyKey: command.idempotencyKey,
        },
        "req-redispatch-escalated",
        command.idempotencyKey,
        { required: true },
      );
      return { dispatchJobId: res.dispatchJobId, status: res.status };
    };
    ports.readPostRenewalCandidates = async (jobId) =>
      (await fixture.service.listDispatchCandidates(
        jobId,
        true,
      )) as unknown as Array<Record<string, unknown>>;

    const result = await runR14StageBRenewalLifecycle(ports);
    expect(result.postRenewalVerification).toMatchObject({
      dispatchRecoveryAction: "redispatched",
      preRecoveryOrderStatus: "no_supply",
      preRecoveryJobStatus: "no_supply",
      redispatchReasonCode: "no_supply_available",
      dispatchJobStatusBeforeAssign: "matching",
    });
    expect(result.postRenewalVerification.activeDispatchJobId).not.toBe(
      escalated.dispatchJobId,
    );
  });

  it("reproduces realtime matching timeout (>90s sweep -> timed_out/dispatch_timeout) and recovers on the same order", async () => {
    const startMs = Date.parse(`${stageBDate}T04:17:38.000Z`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startMs);
    try {
      const fixture = createRealOwnedMobilityFixture([
        unrelatedEligibleCandidate(),
      ]);
      const order = fixture.service.createPassengerOrder({
        pickup: { address: "Taipei Main Station" },
        dropoff: { address: "Taipei 101" },
        passenger: { name: "Synthetic Test", phone: "0900000099" },
      });
      const initial = await fixture.service.dispatchOrder(order.orderId, {
        mode: "auto",
      });
      expect(initial.status).toBe("matching");
      expect(fixture.service.getOrder(order.orderId).status).toBe(
        "ready_for_dispatch",
      );

      // Advance >90s (attempt 3 took ~182s across 3 UI renewals) and run real scheduler sweep.
      vi.setSystemTime(startMs + 182_000);
      const sweep = await fixture.service.runDispatchSchedulerSweep(
        new Date(startMs + 182_000),
      );
      expect(sweep.matchingTimeouts).toBe(1);

      const timedOutState = await fixture.readState(
        order.orderId,
        initial.dispatchJobId,
      );
      expect(timedOutState).toMatchObject({
        orderStatus: "dispatch_timeout",
        jobStatus: "timed_out",
        lastDispatchFailureReason: "matching_timeout",
        otherOpenJobIds: [],
      });

      const ports = createStageBPorts();
      ports.orderId = order.orderId;
      ports.dispatchJobId = initial.dispatchJobId;
      ports.readDispatchJobState = fixture.readState;
      ports.redispatchIdempotencyKey = "idem-r14-timeout-001";
      ports.redispatchOrder = async (command) => {
        fixture.setCandidates([ownEligibleCandidate()]);
        const res = await fixture.service.redispatchOrder(
          command.orderId,
          {
            reasonCode: command.reasonCode,
            reasonNote: command.reasonNote,
            expectedAssignmentVersion: command.expectedAssignmentVersion,
            idempotencyKey: command.idempotencyKey,
          },
          "req-redispatch-timeout",
          command.idempotencyKey,
          { required: true },
        );
        return { dispatchJobId: res.dispatchJobId, status: res.status };
      };
      ports.readPostRenewalCandidates = async (jobId) =>
        (await fixture.service.listDispatchCandidates(
          jobId,
          true,
        )) as unknown as Array<Record<string, unknown>>;

      const result = await runR14StageBRenewalLifecycle(ports);
      const activeJobId = result.postRenewalVerification.activeDispatchJobId;
      expect(activeJobId).not.toBe(initial.dispatchJobId);
      expect(result.postRenewalVerification).toMatchObject({
        dispatchRecoveryAction: "redispatched",
        orderStatusBeforeAssign: "redispatch_required",
        dispatchJobStatusBeforeAssign: "matching",
        preRecoveryOrderStatus: "dispatch_timeout",
        preRecoveryJobStatus: "timed_out",
        preRecoveryFailureReason: "matching_timeout",
        redispatchReasonCode: "dispatch_timeout",
      });

      const assigned = await fixture.service.assignDispatch({
        dispatchJobId: activeJobId,
        driverId,
        vehicleId,
      });
      const assignedTask = fixture.service.getDriverTask(assigned.taskId);
      expect(assignedTask.dispatchJobId).toBe(activeJobId);
      expect(assignedTask.orderId).toBe(order.orderId);
      expect(assignedTask.assignmentId).toBe(assigned.assignmentId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects cancelled orders and stale expectedAssignmentVersion: 0 on real OwnedMobilityService without side effects", async () => {
    // 1. Cancelled order is rejected before rebind, heartbeat, or redispatch.
    const cancelledFixture = createRealOwnedMobilityFixture([]);
    const cancelledOrder = cancelledFixture.service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Synthetic Test", phone: "0900000099" },
    });
    const cancelledJob = await cancelledFixture.service.dispatchOrder(
      cancelledOrder.orderId,
      { mode: "auto" },
    );
    await cancelledFixture.service.cancelOwnedOrder(cancelledOrder.orderId, {
      reason: "test cancel",
    });

    const cancelPorts = createStageBPorts();
    cancelPorts.orderId = cancelledOrder.orderId;
    cancelPorts.dispatchJobId = cancelledJob.dispatchJobId;
    cancelPorts.readDispatchJobState = cancelledFixture.readState;
    cancelPorts.redispatchOrder = vi.fn();
    await expect(runR14StageBRenewalLifecycle(cancelPorts)).rejects.toThrow(
      /r14-stage-b:dispatch-job-or-order-terminal-before-assign/,
    );
    expect(cancelPorts.state.driverBound).toBe(false);
    expect(cancelPorts.state.heartbeatSent).toBe(false);
    expect(cancelPorts.redispatchOrder).not.toHaveBeenCalled();

    // 2. Concurrent assignment (assignmentVersion === 1) rejects expectedAssignmentVersion: 0 with 409 STALE_REDISPATCH_EVENT.
    const raceFixture = createRealOwnedMobilityFixture([
      unrelatedEligibleCandidate(),
    ]);
    const raceOrder = raceFixture.service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Synthetic Test", phone: "0900000099" },
    });
    const raceJob = await raceFixture.service.dispatchOrder(raceOrder.orderId, {
      mode: "auto",
    });
    await raceFixture.service.handleDispatchTimeout(
      raceOrder.orderId,
      "matching_timeout",
    );

    const racePorts = createStageBPorts();
    racePorts.orderId = raceOrder.orderId;
    racePorts.dispatchJobId = raceJob.dispatchJobId;
    racePorts.readDispatchJobState = raceFixture.readState;
    racePorts.redispatchIdempotencyKey = "idem-r14-stale-race";
    racePorts.redispatchOrder = async (command) => {
      // Another actor wins an assignment right before our redispatch hits the API.
      await raceFixture.service.assignDispatch({
        dispatchJobId: raceJob.dispatchJobId,
        driverId: "drv-unrelated-001",
        vehicleId: "veh-unrelated-001",
      });
      return raceFixture.service.redispatchOrder(
        command.orderId,
        {
          reasonCode: command.reasonCode,
          reasonNote: command.reasonNote,
          expectedAssignmentVersion: command.expectedAssignmentVersion,
          idempotencyKey: command.idempotencyKey,
        },
        "req-stale-race",
        command.idempotencyKey,
        { required: true },
      );
    };
    await expect(runR14StageBRenewalLifecycle(racePorts)).rejects.toMatchObject(
      {
        code: "STALE_REDISPATCH_EVENT",
        status: 409,
      },
    );
    expect(
      await raceFixture.service.listDispatchJobsForRead(
        undefined,
        raceOrder.orderId,
      ),
    ).toHaveLength(1);
  });
});

describe("R14 Stage B dispatch state classification, race recovery, and fail-closed matrix", () => {
  it("reuses valid matching/reserved/queued jobs directly without calling redispatch", async () => {
    for (const [orderStatus, jobStatus] of [
      ["ready_for_dispatch", "matching"],
      ["preassigned", "reserved"],
      ["created", "queued"],
    ] as const) {
      const ports = createStageBPorts();
      ports.state.orderStatus = orderStatus;
      ports.state.jobStatus = jobStatus;
      const result = await runR14StageBRenewalLifecycle(ports);
      expect(ports.redispatchCalls).toEqual([]);
      expect(result.postRenewalVerification).toMatchObject({
        activeDispatchJobId: "job_stage_b_main_001",
        dispatchRecoveryAction: "reused",
        orderStatusBeforeAssign: orderStatus,
        dispatchJobStatusBeforeAssign: jobStatus,
        redispatchReasonCode: null,
      });
    }
  });

  it("handles a race into timed_out/dispatch_timeout after rebind with exactly one redispatch", async () => {
    const ports = createStageBPorts();
    const readBase = ports.readDispatchJobState;
    let reads = 0;
    ports.readDispatchJobState = async (o, j) => {
      reads++;
      if (reads === 1) {
        return readBase(o, j);
      }
      if (reads === 2) {
        ports.state.orderStatus = "dispatch_timeout";
        ports.state.jobStatus = "timed_out";
        ports.state.lastDispatchFailureReason = "matching_timeout";
      }
      return readBase(o, j);
    };
    const result = await runR14StageBRenewalLifecycle(ports);
    expect(ports.redispatchCalls).toHaveLength(1);
    expect(ports.redispatchCalls[0]?.reasonCode).toBe("dispatch_timeout");
    expect(result.postRenewalVerification.dispatchRecoveryAction).toBe(
      "redispatched",
    );
    expect(result.postRenewalVerification.activeDispatchJobId).toBe(
      "job_stage_b_redispatched_002",
    );
  });

  it("fails closed when the order becomes cancelled between pre-rebind check and post-heartbeat recheck", async () => {
    const ports = createStageBPorts();
    const readBase = ports.readDispatchJobState;
    let reads = 0;
    ports.readDispatchJobState = async (o, j) => {
      reads++;
      if (reads === 2) {
        ports.state.orderStatus = "cancelled";
        ports.state.jobStatus = "closed";
      }
      return readBase(o, j);
    };
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      /r14-stage-b:dispatch-job-or-order-terminal-before-assign/,
    );
    expect(ports.redispatchCalls).toEqual([]);
  });

  it.each([
    {
      label: "cancelled order",
      state: { orderStatus: "cancelled", jobStatus: "closed" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "completed order",
      state: { orderStatus: "completed", jobStatus: "closed" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "proof_pending order",
      state: { orderStatus: "proof_pending", jobStatus: "assigned" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "exception_hold orderStatus without hold record",
      state: { orderStatus: "exception_hold", jobStatus: "failed" },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold reservationHoldStatus",
      state: {
        orderStatus: "redispatch_required",
        jobStatus: "queued",
        reservationHoldStatus: "exception_hold",
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold driver_rejected_in_window",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "driver_rejected_in_window",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold manual_escalation",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "manual_escalation",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold confirmation_window_expired",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "confirmation_window_expired",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold no_eligible_supply with pending overrideRequest",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: true,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold no_eligible_supply already resolved",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: true,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold no_eligible_supply for another job",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_foreign_002",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold no_eligible_supply with non-failed job",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "reserved",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold with secret reasonCode masked",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "Bearer secret-hold-reason",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      },
      stage: "r14-stage-b:dispatch-order-exception-hold",
    },
    {
      label: "exception_hold with concurrent other open job conflict",
      state: {
        orderStatus: "exception_hold",
        jobStatus: "failed",
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
        otherOpenJobIds: ["job_concurrent_002"],
      },
      stage: "r14-stage-b:dispatch-state-conflict",
    },
    {
      label: "assigned active trip",
      state: { orderStatus: "assigned", jobStatus: "assigned" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "driver_accepted active trip",
      state: { orderStatus: "driver_accepted", jobStatus: "assigned" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "enroute_pickup active trip",
      state: { orderStatus: "enroute_pickup", jobStatus: "assigned" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "arrived_pickup active trip",
      state: { orderStatus: "arrived_pickup", jobStatus: "assigned" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "on_trip active trip",
      state: { orderStatus: "on_trip", jobStatus: "assigned" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "recording_pending order",
      state: { orderStatus: "recording_pending", jobStatus: "matching" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "dispatch_failed order",
      state: { orderStatus: "dispatch_failed", jobStatus: "failed" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "closed job on open order",
      state: { orderStatus: "ready_for_dispatch", jobStatus: "closed" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "redispatch_required job",
      state: {
        orderStatus: "redispatch_required",
        jobStatus: "redispatch_required",
      },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "cross-family mismatch no_supply + dispatch_timeout",
      state: { orderStatus: "dispatch_timeout", jobStatus: "no_supply" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "cross-family mismatch timed_out + delayed_queue",
      state: { orderStatus: "delayed_queue", jobStatus: "timed_out" },
      stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    },
    {
      label: "foreign orderId",
      state: {
        orderId: "order_foreign_999",
        orderStatus: "ready_for_dispatch",
        jobStatus: "matching",
      },
      stage: "r14-stage-b:dispatch-state-scope-mismatch",
    },
    {
      label: "foreign dispatchJobId",
      state: {
        dispatchJobId: "job_foreign_999",
        orderStatus: "ready_for_dispatch",
        jobStatus: "matching",
      },
      stage: "r14-stage-b:dispatch-state-scope-mismatch",
    },
    {
      label: "foreign jobOrderId",
      state: {
        jobOrderId: "order_foreign_999",
        orderStatus: "ready_for_dispatch",
        jobStatus: "matching",
      },
      stage: "r14-stage-b:dispatch-state-scope-mismatch",
    },
    {
      label: "concurrent other open job conflict",
      state: {
        orderStatus: "delayed_queue",
        jobStatus: "no_supply",
        otherOpenJobIds: ["job_concurrent_002"],
      },
      stage: "r14-stage-b:dispatch-state-conflict",
    },
    {
      label: "unknown/secret status and failure reason",
      state: {
        orderStatus: "Bearer secret-order-status",
        jobStatus: "https://leak.example/status",
        lastDispatchFailureReason: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
      },
      stage: "r14-stage-b:dispatch-job-or-order-unknown-status",
    },
  ])(
    "rejects $label without rebinding or redispatching",
    async ({ state, stage }) => {
      const ports = createStageBPorts();
      const observations: R14DispatchStateObservation[] = [];
      ports.onDispatchStateObserved = (obs) => observations.push(obs);
      ports.readDispatchJobState = async () => state;
      await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(stage);
      expect(ports.state.driverBound).toBe(false);
      expect(ports.state.heartbeatSent).toBe(false);
      expect(ports.redispatchCalls).toEqual([]);
      expect(observations).toHaveLength(1);
      expect(observations[0]?.action).toBe("rejected");
      expect(observations[0]?.code).not.toMatch(/Bearer|https?:|eyJ/);
      expect(formatR14AllowlistedDispatchFailureReason("Bearer secret")).toBe(
        "UNALLOWLISTED",
      );
      expect(formatR14AllowlistedDispatchStateCode(state)).toBe(
        observations[0]?.code,
      );
      expect(
        classifyR14DispatchState(state, {
          orderId: ports.orderId,
          dispatchJobId: ports.dispatchJobId,
        }),
      ).toEqual({ decision: "reject", stage });
    },
  );

  it("rejects bad redispatch receipts, missing port, and non-reusable post-redispatch states with NO retry loop", async () => {
    // Missing port
    const missingPort = createStageBPorts();
    missingPort.state.orderStatus = "delayed_queue";
    missingPort.state.jobStatus = "no_supply";
    delete missingPort.redispatchOrder;
    await expect(runR14StageBRenewalLifecycle(missingPort)).rejects.toThrow(
      /r14-stage-b:redispatch-port-required/,
    );

    // Same dispatchJobId returned
    const sameJob = createStageBPorts();
    sameJob.state.orderStatus = "delayed_queue";
    sameJob.state.jobStatus = "no_supply";
    sameJob.redispatchOrder = vi.fn(async () => ({
      dispatchJobId: sameJob.dispatchJobId,
      status: "matching",
    }));
    await expect(runR14StageBRenewalLifecycle(sameJob)).rejects.toThrow(
      /r14-stage-b:redispatch-new-job-id-invalid/,
    );
    expect(sameJob.redispatchOrder).toHaveBeenCalledTimes(1);

    // Wrong orderId in receipt
    const wrongOrder = createStageBPorts();
    wrongOrder.state.orderStatus = "delayed_queue";
    wrongOrder.state.jobStatus = "no_supply";
    wrongOrder.redispatchOrder = vi.fn(async () => ({
      dispatchJobId: "job_new_002",
      status: "matching",
      orderId: "order_foreign",
    }));
    await expect(runR14StageBRenewalLifecycle(wrongOrder)).rejects.toThrow(
      /r14-stage-b:redispatch-order-mismatch/,
    );

    // Post-redispatch still no_supply -> fail immediately without retrying
    const stillNoSupply = createStageBPorts();
    stillNoSupply.state.orderStatus = "delayed_queue";
    stillNoSupply.state.jobStatus = "no_supply";
    const redispatchSpy = vi.fn(async (command: R14RedispatchCommand) => {
      stillNoSupply.redispatchCalls.push(command);
      return { dispatchJobId: "job_new_002", status: "no_supply" };
    });
    stillNoSupply.redispatchOrder = redispatchSpy;
    await expect(runR14StageBRenewalLifecycle(stillNoSupply)).rejects.toThrow(
      /r14-stage-b:redispatched-job-not-reusable/,
    );
    expect(redispatchSpy).toHaveBeenCalledTimes(1);

    // Post-redispatch conflict (other open job)
    const postConflict = createStageBPorts();
    postConflict.state.orderStatus = "dispatch_timeout";
    postConflict.state.jobStatus = "timed_out";
    postConflict.redispatchOrder = vi.fn(async () => {
      postConflict.state.orderStatus = "redispatch_required";
      postConflict.state.jobStatus = "matching";
      postConflict.state.otherOpenJobIds = ["job_extra_open"];
      return { dispatchJobId: "job_new_002", status: "matching" };
    });
    await expect(runR14StageBRenewalLifecycle(postConflict)).rejects.toThrow(
      /r14-stage-b:dispatch-state-conflict/,
    );
  });

  it("rejects bad exception_hold release/reopen ports and receipts without retrying", async () => {
    const setupHold = () => {
      const p = createStageBPorts();
      p.state.orderStatus = "exception_hold";
      p.state.reservationHoldStatus = "exception_hold";
      p.state.jobStatus = "failed";
      p.state.exceptionHold = {
        reasonCode: "no_eligible_supply",
        dispatchJobId: p.dispatchJobId,
        hasResolution: false,
        hasOverrideRequest: false,
      };
      return p;
    };

    const missingRelease = setupHold();
    delete missingRelease.releaseOrderExceptionHold;
    await expect(runR14StageBRenewalLifecycle(missingRelease)).rejects.toThrow(
      /r14-stage-b:release-exception-hold-port-required/,
    );

    const wrongReleaseOrder = setupHold();
    wrongReleaseOrder.releaseOrderExceptionHold = vi.fn(async () => ({
      orderId: "order_foreign",
      status: "ready_for_dispatch",
      reservationHoldStatus: "requested",
    }));
    await expect(
      runR14StageBRenewalLifecycle(wrongReleaseOrder),
    ).rejects.toThrow(/r14-stage-b:exception-hold-release-invalid/);

    const stillHeld = setupHold();
    stillHeld.releaseOrderExceptionHold = vi.fn(async (cmd) => ({
      orderId: cmd.orderId,
      status: "exception_hold",
      reservationHoldStatus: "exception_hold",
    }));
    await expect(runR14StageBRenewalLifecycle(stillHeld)).rejects.toThrow(
      /r14-stage-b:exception-hold-release-invalid/,
    );

    const missingReopen = setupHold();
    delete missingReopen.reopenOrderDispatch;
    await expect(runR14StageBRenewalLifecycle(missingReopen)).rejects.toThrow(
      /r14-stage-b:reopen-dispatch-port-required/,
    );

    const sameReopenJob = setupHold();
    sameReopenJob.reopenOrderDispatch = vi.fn(async () => ({
      dispatchJobId: sameReopenJob.dispatchJobId,
      status: "reserved",
    }));
    await expect(runR14StageBRenewalLifecycle(sameReopenJob)).rejects.toThrow(
      /r14-stage-b:reopen-dispatch-new-job-id-invalid/,
    );
    expect(sameReopenJob.reopenOrderDispatch).toHaveBeenCalledTimes(1);

    const wrongReopenOrder = setupHold();
    wrongReopenOrder.reopenOrderDispatch = vi.fn(async () => ({
      dispatchJobId: "job_reopen_002",
      status: "reserved",
      orderId: "order_foreign",
    }));
    await expect(
      runR14StageBRenewalLifecycle(wrongReopenOrder),
    ).rejects.toThrow(/r14-stage-b:reopen-dispatch-order-mismatch/);

    const reopenNotReusable = setupHold();
    reopenNotReusable.reopenOrderDispatch = vi.fn(async (cmd) => {
      reopenNotReusable.state.orderStatus = "exception_hold";
      reopenNotReusable.state.reservationHoldStatus = "exception_hold";
      reopenNotReusable.state.jobStatus = "failed";
      reopenNotReusable.state.exceptionHold = {
        reasonCode: "no_eligible_supply",
        dispatchJobId: "job_reopen_002",
        hasResolution: false,
        hasOverrideRequest: false,
      };
      return {
        dispatchJobId: "job_reopen_002",
        status: "failed",
        orderId: cmd.orderId,
      };
    });
    await expect(
      runR14StageBRenewalLifecycle(reopenNotReusable),
    ).rejects.toThrow(/r14-stage-b:reopened-dispatch-not-reusable/);
    expect(reopenNotReusable.reopenOrderDispatch).toHaveBeenCalledTimes(1);

    expect(
      resolveR14DispatchFailureReason({
        orderStatus: "preassigned",
        jobStatus: "reserved",
        lastDispatchFailureReason: null,
        reservationHoldStatus: "requested",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_old",
          hasResolution: true,
          hasOverrideRequest: false,
        },
      }),
    ).toBeNull();
    expect(
      formatR14AllowlistedDispatchStateCode({
        orderStatus: "exception_hold",
        jobStatus: "failed",
        lastDispatchFailureReason: null,
        reservationHoldStatus: "exception_hold",
        exceptionHold: {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        },
      }),
    ).toBe(
      "order=exception_hold|job=failed|reason=no_eligible_supply|hold=exception_hold",
    );
  });

  it("stops before any renewal draft when readInitialDispatchState observes a terminal order", async () => {
    const ports = createStageBPorts();
    ports.state.orderStatus = "cancelled";
    ports.state.jobStatus = "closed";
    ports.readInitialDispatchState = ports.readDispatchJobState;
    const createSpy = vi.spyOn(ports, "createFleetRenewalDraft");
    await expect(runR14StageBRenewalLifecycle(ports)).rejects.toThrow(
      /r14-stage-b:dispatch-job-or-order-terminal-before-assign/,
    );
    expect(createSpy).not.toHaveBeenCalled();
    expect(ports.state.driverBound).toBe(false);
    expect(ports.redispatchCalls).toEqual([]);
  });
});

describe("R14 actual owned-business.spec.ts caller redispatch and active dispatchJobId propagation", () => {
  const sourceText = readFileSync(
    resolve("tests/e2e/owned-referral-business-journey/owned-business.spec.ts"),
    "utf8",
  );
  const shipped = compileActualStageB(sourceText);

  it.each([
    {
      label: "no_supply + delayed_queue",
      orderStatus: "delayed_queue",
      jobStatus: "no_supply",
      lastDispatchFailureReason: "no_eligible_supply",
      expectedReasonCode: "no_supply_available",
    },
    {
      label: "timed_out + dispatch_timeout",
      orderStatus: "dispatch_timeout",
      jobStatus: "timed_out",
      lastDispatchFailureReason: "matching_timeout",
      expectedReasonCode: "dispatch_timeout",
    },
  ])(
    "recovers $label through the compiled caller, verifies all step codes, and propagates active dispatchJobId",
    async ({
      orderStatus,
      jobStatus,
      lastDispatchFailureReason,
      expectedReasonCode,
    }) => {
      const opsCalls: Array<{ path: string; options?: CallOptions }> = [];
      const run = await runActualStageBCaller(shipped, {
        prepare: (sim) => {
          sim.state.orderStatus = orderStatus;
          sim.state.jobStatus = jobStatus;
          sim.state.lastDispatchFailureReason = lastDispatchFailureReason;
        },
        onOpsControl: async (path, callOptions) => {
          opsCalls.push(
            callOptions === undefined
              ? { path }
              : { path, options: callOptions },
          );
          return undefined;
        },
      });
      expect(run.error).toBeUndefined();
      expect(run.draftPosts).toBe(3);
      expect(
        opsCalls.some(
          (c) => c.path === "/dispatch/tasks?orderId=order_stage_b_main_001",
        ),
      ).toBe(true);
      const redispatchCall = opsCalls.find(
        (c) => c.path === "/orders/order_stage_b_main_001/redispatch",
      );
      expect(redispatchCall).toBeDefined();
      expect(redispatchCall?.options?.method).toBe("POST");
      expect(redispatchCall?.options?.headers?.["Idempotency-Key"]).toBe(
        `${nonce}-r14-stage-b-redispatch`,
      );
      expect(redispatchCall?.options?.body).toMatchObject({
        reasonCode: expectedReasonCode,
        expectedAssignmentVersion: 0,
        idempotencyKey: `${nonce}-r14-stage-b-redispatch`,
      });
      expect(
        opsCalls.some(
          (c) =>
            c.path ===
            "/dispatch/tasks/job_stage_b_redispatched_002/candidates?includeIneligible=true",
        ),
      ).toBe(true);
      expect(
        opsCalls.some((c) =>
          c.path.includes("job_stage_b_main_001/candidates"),
        ),
      ).toBe(false);
      expect(run.dispatchResult?.dispatchJobId).toBe(
        "job_stage_b_redispatched_002",
      );
      expect(run.receipt.r14StageB).toMatchObject({
        schema: R14_STAGE_B_SCHEMA,
        postRenewalVerification: {
          activeDispatchJobId: "job_stage_b_redispatched_002",
          dispatchRecoveryAction: "redispatched",
          preRecoveryOrderStatus: orderStatus,
          preRecoveryJobStatus: jobStatus,
          preRecoveryFailureReason: lastDispatchFailureReason,
          redispatchReasonCode: expectedReasonCode,
        },
      });
      const verified = stepsWithCode(run.events, "VERIFIED");
      const expectedSteps = R14_STAGE_B_STEP_CODES.filter(
        (step) =>
          !(
            R14_STAGE_B_EXCEPTION_HOLD_RECOVERY_STEP_CODES as readonly string[]
          ).includes(step),
      );
      expect(new Set(verified.map((step) => step.split(":").at(-1)))).toEqual(
        new Set(expectedSteps),
      );
      expect(run.events).toContainEqual({
        stage: "r14-stage-b-post-redispatch-readback-dispatch-state",
        orderId: "order_stage_b_main_001",
        code: `order=redispatch_required|job=matching|reason=${expectedReasonCode}`,
        result: "observed",
      });
    },
  );

  it("recovers reservation exception_hold/failed through the compiled caller with old failed job coexistence and returns the new active job", async () => {
    const opsCalls: Array<{ path: string; options?: CallOptions }> = [];
    const run = await runActualStageBCaller(shipped, {
      prepare: (sim) => {
        sim.state.orderStatus = "exception_hold";
        sim.state.reservationHoldStatus = "exception_hold";
        sim.state.jobStatus = "failed";
        sim.state.lastDispatchFailureReason = null;
        sim.state.exceptionHold = {
          reasonCode: "no_eligible_supply",
          dispatchJobId: "job_stage_b_main_001",
          hasResolution: false,
          hasOverrideRequest: false,
        };
      },
      onOpsControl: async (path, callOptions) => {
        opsCalls.push(
          callOptions === undefined ? { path } : { path, options: callOptions },
        );
        return undefined;
      },
    });
    expect(run.error).toBeUndefined();
    expect(run.draftPosts).toBe(3);
    const releaseCall = opsCalls.find(
      (c) => c.path === "/orders/order_stage_b_main_001/resolve-exception-hold",
    );
    expect(releaseCall?.options).toMatchObject({
      method: "POST",
      body: {
        resolution: "release_to_dispatch",
        traceId: `${nonce}-r14-stage-b-release-hold`,
      },
    });
    const reopenCall = opsCalls.find(
      (c) => c.path === "/orders/order_stage_b_main_001/dispatch",
    );
    expect(reopenCall?.options).toMatchObject({
      method: "POST",
      body: { mode: "auto" },
      headers: {
        "Idempotency-Key": `${nonce}-r14-stage-b-dispatch-after-renewal`,
      },
    });
    expect(
      opsCalls.some(
        (c) =>
          c.path ===
          "/dispatch/tasks/job_stage_b_reopened_002/candidates?includeIneligible=true",
      ),
    ).toBe(true);
    expect(
      opsCalls.some((c) => c.path.includes("job_stage_b_main_001/candidates")),
    ).toBe(false);
    // Kills return-old-job mutant: runExistingR14("dispatch") must return the new active job.
    expect(run.dispatchResult?.dispatchJobId).toBe("job_stage_b_reopened_002");
    expect(run.receipt.r14StageB).toMatchObject({
      schema: R14_STAGE_B_SCHEMA,
      postRenewalVerification: {
        activeDispatchJobId: "job_stage_b_reopened_002",
        dispatchRecoveryAction: "exception_hold_released",
        orderStatusBeforeAssign: "preassigned",
        dispatchJobStatusBeforeAssign: "reserved",
        preRecoveryOrderStatus: "exception_hold",
        preRecoveryJobStatus: "failed",
        preRecoveryFailureReason: "no_eligible_supply",
        redispatchReasonCode: null,
      },
    });
    expect(run.events).toContainEqual({
      stage: "r14-stage-b-pre-renewal-initial-dispatch-state",
      orderId: "order_stage_b_main_001",
      code: "order=exception_hold|job=failed|reason=no_eligible_supply|hold=exception_hold",
      result: "observed",
    });
    expect(run.events).toContainEqual({
      stage: "r14-stage-b-post-reopen-readback-dispatch-state",
      orderId: "order_stage_b_main_001",
      code: "order=preassigned|job=reserved|reason=NONE",
      result: "observed",
    });
    const verified = stepsWithCode(run.events, "VERIFIED");
    const expectedSteps = R14_STAGE_B_STEP_CODES.filter(
      (step) =>
        !(R14_STAGE_B_REDISPATCH_ONLY_STEP_CODES as readonly string[]).includes(
          step,
        ),
    );
    expect(new Set(verified.map((step) => step.split(":").at(-1)))).toEqual(
      new Set(expectedSteps),
    );
  });

  it("rejects active concurrent open jobs in the compiled caller (kills caller-no-conflict)", async () => {
    const run = await runActualStageBCaller(shipped, {
      onOpsControl: async (path) => {
        if (path === "/dispatch/tasks?orderId=order_stage_b_main_001") {
          return {
            items: [
              {
                dispatchJobId: "job_stage_b_main_001",
                orderId: "order_stage_b_main_001",
                status: "reserved",
              },
              {
                dispatchJobId: "job_other_active_002",
                orderId: "order_stage_b_main_001",
                status: "matching",
              },
            ],
          };
        }
        return undefined;
      },
    });
    expect(run.error).toBeInstanceOf(JourneyFailure);
    expect((run.error as JourneyFailure).stage).toBe(
      "r14-stage-b:dispatch-state-conflict",
    );
    expect(run.draftPosts).toBe(0);
    expect(run.receipt.r14StageB).toBeNull();
  });

  it("rejects foreign-order closed jobs in the compiled caller (kills caller-no-orderscope)", async () => {
    const run = await runActualStageBCaller(shipped, {
      onOpsControl: async (path) => {
        if (path === "/dispatch/tasks?orderId=order_stage_b_main_001") {
          return {
            items: [
              {
                dispatchJobId: "job_stage_b_main_001",
                orderId: "order_stage_b_main_001",
                status: "reserved",
              },
              {
                dispatchJobId: "job_foreign_closed_999",
                orderId: "order_foreign_999",
                status: "closed",
              },
            ],
          };
        }
        return undefined;
      },
    });
    expect(run.error).toBeInstanceOf(JourneyFailure);
    expect((run.error as JourneyFailure).stage).toBe(
      "r14-stage-b:dispatch-state-scope-mismatch",
    );
    expect(run.draftPosts).toBe(0);
    expect(run.receipt.r14StageB).toBeNull();
  });

  it("rejects reservationHoldStatus exception_hold on non-held orderStatus in the compiled caller (kills caller-no-hold)", async () => {
    const run = await runActualStageBCaller(shipped, {
      prepare: (sim) => {
        sim.state.orderStatus = "redispatch_required";
        sim.state.jobStatus = "queued";
        sim.state.reservationHoldStatus = "exception_hold";
        sim.state.exceptionHold = null;
      },
    });
    expect(run.error).toBeInstanceOf(JourneyFailure);
    expect((run.error as JourneyFailure).stage).toBe(
      "r14-stage-b:dispatch-order-exception-hold",
    );
    expect(run.draftPosts).toBe(0);
    expect(run.receipt.r14StageB).toBeNull();
  });

  it("wires compiled runExistingR14 exception_hold recovery straight into POST /dispatch/assign and assertCurrentTask", async () => {
    const assignedBodies: Array<Record<string, unknown>> = [];
    const sim = createStageBPorts();
    sim.state.orderStatus = "exception_hold";
    sim.state.reservationHoldStatus = "exception_hold";
    sim.state.jobStatus = "failed";
    sim.state.lastDispatchFailureReason = null;
    sim.state.exceptionHold = {
      reasonCode: "no_eligible_supply",
      dispatchJobId: "job_stage_b_main_001",
      hasResolution: false,
      hasOverrideRequest: false,
    };
    const run = await runActualStageBCaller(shipped, {
      prepare: (target) => {
        target.state.orderStatus = sim.state.orderStatus;
        target.state.reservationHoldStatus = sim.state.reservationHoldStatus;
        target.state.jobStatus = sim.state.jobStatus;
        target.state.lastDispatchFailureReason =
          sim.state.lastDispatchFailureReason;
        target.state.exceptionHold = sim.state.exceptionHold;
      },
    });
    expect(run.error).toBeUndefined();
    const flow = extractActualDriverFlow(sourceText)({
      orderId: "order_stage_b_main_001",
      driverId,
      vehicleId,
      dispatched: { status: "failed" },
      initialDispatchJobId: "job_stage_b_main_001",
      candidates: { items: [] },
      records,
      text,
      requireFact,
      assertOwnPair,
      runExistingR14: async () => run.dispatchResult!,
      opsControl: async (path: string, callOptions?: CallOptions) => {
        expect(path).toBe("/dispatch/assign");
        assignedBodies.push(callOptions?.body as Record<string, unknown>);
      },
      nonce: "nonce-hold-e2e",
    });
    await flow.dispatchAndAssign();
    expect(assignedBodies).toEqual([
      {
        dispatchJobId: "job_stage_b_reopened_002",
        driverId,
        vehicleId,
      },
    ]);
  });

  it("keeps r14StageB null, retains de-identified dispatch state events, stops before drafts on terminal initial state, and runs cleanup", async () => {
    const run = await runActualStageBCaller(shipped, {
      prepare: (sim) => {
        sim.state.orderStatus = "cancelled";
        sim.state.jobStatus = "closed";
      },
    });
    expect(run.error).toBeInstanceOf(JourneyFailure);
    expect((run.error as JourneyFailure).stage).toBe(
      "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
    );
    expect(run.draftPosts).toBe(0);
    expect(run.receipt.r14StageB).toBeNull();
    expect(run.receipt.completed).toBe(false);
    expect(run.events).toContainEqual({
      stage: "r14-stage-b-pre-renewal-initial-dispatch-state",
      orderId: "order_stage_b_main_001",
      code: "order=cancelled|job=closed|reason=NONE",
      result: "failed",
    });
    expect(run.events.map((event) => event.stage).slice(-4)).toEqual(
      ORIGINAL_CLEANUP,
    );
  });

  it("propagates the effective redispatched dispatchJobId from runExistingR14 into POST /dispatch/assign and assertCurrentTask in owned-business.spec.ts", async () => {
    let assignedBody: Record<string, unknown> | undefined;
    const flow = extractActualDriverFlow(sourceText)({
      orderId: "order_stage_b_main_001",
      driverId,
      vehicleId,
      dispatched: { status: "no_supply" },
      initialDispatchJobId: "job_initial_001",
      candidates: { items: [] },
      records,
      text,
      requireFact,
      assertOwnPair,
      runExistingR14: async () => ({
        dispatchJobId: "job_redispatched_002",
        candidates: [
          {
            driverId,
            vehicleId,
            serviceBuckets: ["business_dispatch"],
            eligibilityDecision: "eligible",
            hardReasonCodes: [],
            etaMinutes: 5,
          },
        ],
      }),
      opsControl: async (path: string, callOptions?: CallOptions) => {
        expect(path).toBe("/dispatch/assign");
        assignedBody = callOptions?.body as Record<string, unknown>;
      },
      nonce: "nonce-prop-test",
    });
    await flow.dispatchAndAssign();
    expect(assignedBody).toEqual({
      dispatchJobId: "job_redispatched_002",
      driverId,
      vehicleId,
    });

    // Also compile and execute the shipped assertCurrentTask closure against both
    // the new effective job (passes) and the old initial job (fails).
    const parsed = ts.createSourceFile(
      "owned-business.spec.ts",
      sourceText,
      ts.ScriptTarget.Latest,
      true,
    );
    let assertFnText = "";
    const findAssert = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(parsed) === "assertCurrentTask" &&
        node.initializer
      ) {
        assertFnText = node.initializer.getText(parsed);
      }
      ts.forEachChild(node, findAssert);
    };
    findAssert(parsed);
    expect(assertFnText).not.toBe("");
    const compiledAssert = ts.transpileModule(`return (${assertFnText});`, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.None,
      },
    }).outputText;
    const makeAssert = (taskDispatchJobId: string) =>
      (
        new Function("bindings", `with (bindings) { ${compiledAssert} }`)({
          taskId: "task_001",
          assignmentId: "asgn_001",
          dispatchJobId: "job_redispatched_002",
          ownTask: {
            orderId: "order_stage_b_main_001",
            driverId,
            vehicleId,
            taskId: "task_001",
          },
          assertTask: () => undefined,
          requireFact,
          call: async () => ({
            taskId: "task_001",
            orderId: "order_stage_b_main_001",
            driverId,
            vehicleId,
            assignmentId: "asgn_001",
            dispatchJobId: taskDispatchJobId,
          }),
        }) as () => Promise<Record<string, unknown>>
      )();
    await expect(makeAssert("job_redispatched_002")).resolves.toMatchObject({
      dispatchJobId: "job_redispatched_002",
    });
    await expect(makeAssert("job_initial_001")).rejects.toThrow(
      /stable own dispatch assignment/,
    );
  });
});
