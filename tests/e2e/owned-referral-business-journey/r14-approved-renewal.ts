import { createHash } from "node:crypto";
import type { Page, Request, Response, Route } from "@playwright/test";
import type {
  DispatchJobStatus,
  ExceptionHoldReasonCode,
  OwnedOrderStatus,
  RedispatchReasonCode,
  SupplyDispatchBlockReason,
  SupplyDocumentType,
  SupplyReadinessReasonCode,
  SupplyRenewalSubmissionType,
} from "@drts/contracts";
import {
  JourneyFailure,
  assertOwnPair,
  camelWire,
  integer,
  object as protocolObject,
  records as protocolRecords,
  requireFact,
  text,
  type CallResult,
  type NativeTransport,
  type ObjectData,
  type SafeEvent,
} from "./protocol";
import type { UiPostIntent } from "./r04-current-month-governance";

function object(value: unknown, stage?: string): ObjectData {
  if (stage !== undefined) {
    requireFact(
      Boolean(value && typeof value === "object" && !Array.isArray(value)),
      stage,
    );
  }
  return protocolObject(value);
}

function records(value: unknown, stage?: string): ObjectData[] {
  if (stage !== undefined) {
    requireFact(Array.isArray(value), stage);
  }
  return protocolRecords(value);
}

export const R14_REPOSITORY = "ajoe734/drts-fleet-platform";
export const R14_PRIOR_TARGET_MANIFEST_PATH =
  ".artifacts/owned-referral-business-journey/r14-prior-owned-target.json";
export const R14_PRIOR_TARGET_MANIFEST_SCHEMA =
  "r14-prior-owned-target-manifest-v1";
export const R14_STAGE_A_SCHEMA = "r14-stage-a-owned-target-v1";
export const R14_STAGE_B_SCHEMA = "r14-stage-b-owned-renewal-v1";

export const R14_DRIVER_DOC_TYPES: readonly SupplyDocumentType[] = [
  "professional_driver_license",
  "taxi_driver_registration",
];
export const R14_VEHICLE_DOC_TYPES: readonly SupplyDocumentType[] = [
  "vehicle_registration",
  "fleet_participation_contract",
  "insurance_policy",
];
export const R14_ALL_STAGE_A_DOC_TYPES: readonly SupplyDocumentType[] = [
  ...R14_DRIVER_DOC_TYPES,
  ...R14_VEHICLE_DOC_TYPES,
];

const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{3,128}$/;
const JWT_LIKE_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const FORBIDDEN_SECRET_KEYS = new Set([
  "token",
  "accessToken",
  "refreshToken",
  "idToken",
  "secret",
  "apiKey",
  "plaintextKey",
  "invitation",
  "registrationCode",
  "activationToken",
  "cookie",
  "authorization",
  "x-drts-authorization",
  "x-serverless-authorization",
]);

export type R14StageADocumentFact = Readonly<{
  documentId: string;
  submissionId: string;
  documentType: SupplyDocumentType;
  effectiveFrom: string;
  effectiveUntil: string;
  sha256: string;
  readbackSha256: string;
  scanState: "clean";
  bytes: number;
  reviewStatus: "approved";
}>;

export type R14StageAApprovalFact = Readonly<{
  submissionId: string;
  status: "approved";
  submittedBy: string;
  reviewedBy: string;
  approvedAt: string;
  revisionNo: number;
}>;

export type R14StageAVehicleApprovalFact = R14StageAApprovalFact &
  Readonly<{
    sourceContractSubmissionId: string;
    sourcePolicySubmissionId: string;
  }>;

export type R14StageACleanupFact = Readonly<{
  driverWorkStateOffline: boolean;
  driverBindingRevoked: boolean;
  fleetSessionCleaned: boolean;
  mainOrderCompleted: boolean;
  secondSupplyProvisioned: boolean;
  cleanupErrors: readonly string[];
}>;

export type R14StageAProjection = Readonly<{
  schema: typeof R14_STAGE_A_SCHEMA;
  stage: "stageA";
  repository: typeof R14_REPOSITORY;
  definitionSha: string;
  runtimeSha: string;
  entrySlug: string;
  subject: string;
  fleetPartnerId: string;
  tenantId: string;
  nonce: string;
  approvedUtcDate: string;
  driverId: string;
  vehicleId: string;
  plateNo: string;
  driverSubmissionId: string;
  vehicleSubmissionId: string;
  canonicalContractId: string;
  canonicalPolicyId: string;
  contractEndAt: string;
  policyEndAt: string;
  professionalDriverLicenseExpiry: string;
  taxiDriverRegistrationExpiry: string;
  exclusivityEffectiveEnd: string;
  documents: readonly R14StageADocumentFact[];
  approvals: Readonly<{
    driver: R14StageAApprovalFact;
    vehicle: R14StageAVehicleApprovalFact;
  }>;
  cleanup: R14StageACleanupFact;
}>;

export type R14OfficialArtifactMetadata = Readonly<{
  runId: number;
  artifactId: number;
  artifactName: string;
  headSha: string;
  headBranch: string;
  archiveBytes: number;
  archiveSha256: string;
  memberCount: number;
  journeyEvidenceBytes: number;
  journeyEvidenceSha256: string;
  runtimeBeforeSha256: string;
  runtimeAfterSha256: string;
  bookingJournalSha256: string;
}>;

export type R14PriorTargetManifest =
  | Readonly<{
      schema: typeof R14_PRIOR_TARGET_MANIFEST_SCHEMA;
      decision: "stageA";
      repository: typeof R14_REPOSITORY;
      definitionSha: string;
      runtimeSha: string;
      evaluatedUtcDate: string;
      candidateCount: 0;
      officialArtifact: null;
      target: null;
    }>
  | Readonly<{
      schema: typeof R14_PRIOR_TARGET_MANIFEST_SCHEMA;
      decision: "stageB";
      repository: typeof R14_REPOSITORY;
      definitionSha: string;
      runtimeSha: string;
      evaluatedUtcDate: string;
      candidateCount: 1;
      officialArtifact: R14OfficialArtifactMetadata;
      target: R14StageAProjection;
    }>;

export type R14ExpectedContext = Readonly<{
  definitionSha: string;
  runtimeSha: string;
  currentUtcDate: string;
  entrySlug: string;
  subject: string;
  fleetPartnerId: string;
  tenantId: string;
}>;

export type R14VerifiedFleetRole = Readonly<{
  fleetPartnerId: string;
  tenantId: string;
  actorId: string;
}>;

export type R14VerifiedAdminRole = Readonly<{
  principalId: string;
  membershipId: string;
  sessionId: string;
  scopes: readonly string[];
}>;

export type R14UiPostReceipt = Readonly<{
  path: string;
  status: number;
  runtimeSha: string | undefined;
  requestId: string;
  idempotencyKey: string | null;
  idempotentReplay?: boolean;
  body: ObjectData;
  data: ObjectData;
  meta: ObjectData;
}>;

export type R14TypedRenewalSubmissionSummary = Readonly<{
  submissionType: SupplyRenewalSubmissionType;
  submissionId: string;
  subjectId: string;
  submittedBy: string;
  reviewStartedBy: string;
  reviewedBy: string;
  approvedAt: string;
  finalRevisionNo: number;
  createRequestId: string;
  submitRequestId: string;
  startReviewRequestId: string;
  approveRequestId: string;
  documents: readonly R14StageADocumentFact[];
}>;

export type R14StageBProjection = Readonly<{
  schema: typeof R14_STAGE_B_SCHEMA;
  stage: "stageB";
  repository: typeof R14_REPOSITORY;
  definitionSha: string;
  runtimeSha: string;
  evaluatedUtcDate: string;
  sourceRunId: number;
  sourceArtifactId: number;
  sourceArchiveSha256: string;
  sourceJourneyEvidenceSha256: string;
  fleetPartnerId: string;
  tenantId: string;
  driverId: string;
  vehicleId: string;
  plateNo: string;
  priorDriverSubmissionId: string;
  priorVehicleSubmissionId: string;
  priorContractId: string;
  priorPolicyId: string;
  renewedContractId: string;
  renewedPolicyId: string;
  renewedEffectiveFrom: string;
  renewedEffectiveUntil: string;
  preRenewalSetup: Readonly<{
    driverWorkState: "available";
    driverLicensesValid: false;
    driverDispatchEligible: false;
    driverBlockedReasons: readonly string[];
    driverReadinessReasons: readonly string[];
    vehicleDispatchEligible: false;
    vehicleInsuranceStatus: "expired";
    vehicleContractStatus: "expired";
    vehicleBlockedReasons: readonly string[];
    vehicleReadinessReasons: readonly string[];
    expiredAffiliationId: string;
    affiliationSourceSubmissionId: string;
    affiliationBasisDocumentId: string;
    absentFromNormalDispatchCandidates: true;
    driverAuthRefusal: "DRIVER_CERT_INVALID";
    dispatchJobId: string;
    orderId: string;
  }>;
  renewals: Readonly<{
    profileCorrection: R14TypedRenewalSubmissionSummary;
    contractUpdate: R14TypedRenewalSubmissionSummary;
    insuranceUpdate: R14TypedRenewalSubmissionSummary;
  }>;
  postRenewalVerification: Readonly<{
    sameCanonicalDriverId: true;
    sameCanonicalVehicleId: true;
    priorContractSupersededBy: string;
    priorPolicySupersededBy: string;
    driverReadinessState: "ready";
    vehicleReadinessState: "ready";
    driverDispatchEligible: true;
    vehicleDispatchEligible: true;
    activeDispatchJobId: string;
    dispatchRecoveryAction:
      | "reused"
      | "exception_hold_released"
      | "redispatched";
    orderStatusBeforeAssign: string;
    dispatchJobStatusBeforeAssign: string;
    preRecoveryOrderStatus: string;
    preRecoveryJobStatus: string;
    preRecoveryFailureReason: string;
    redispatchReasonCode: R14DispatchRecoveryReasonCode | null;
    presentInNormalDispatchCandidates: true;
    driverSessionRestored: true;
    initialHeartbeatAccepted: true;
    renewedAffiliationId: string;
  }>;
}>;

function assertNoSecretMaterial(value: unknown, stage: string): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretMaterial(item, stage);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as ObjectData)) {
      requireFact(!FORBIDDEN_SECRET_KEYS.has(key), `${stage}:secret-key`);
      assertNoSecretMaterial(item, stage);
    }
    return;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    requireFact(
      !JWT_LIKE_RE.test(trimmed) && !/^Bearer\s+/i.test(trimmed),
      `${stage}:secret-value`,
    );
  }
}

export function validateR14StageATarget(
  rawTarget: unknown,
  expected: R14ExpectedContext,
  options?: { allowSameUtcDate?: boolean },
): R14StageAProjection {
  requireFact(
    SHA40_RE.test(expected.definitionSha) &&
      SHA40_RE.test(expected.runtimeSha) &&
      DATE_ONLY_RE.test(expected.currentUtcDate),
    "r14-target:expected-context-invalid",
  );
  const target = object(rawTarget, "r14-target:object-required");
  assertNoSecretMaterial(target, "r14-target");

  requireFact(
    target.schema === R14_STAGE_A_SCHEMA &&
      target.stage === "stageA" &&
      target.repository === R14_REPOSITORY &&
      target.definitionSha === expected.definitionSha &&
      target.runtimeSha === expected.runtimeSha &&
      target.entrySlug === expected.entrySlug &&
      target.subject === expected.subject &&
      target.fleetPartnerId === expected.fleetPartnerId &&
      target.tenantId === expected.tenantId &&
      typeof target.nonce === "string" &&
      target.nonce.trim().length > 0,
    "r14-target:identity-binding-mismatch",
  );

  const approvedUtcDate = text(
    target.approvedUtcDate,
    "r14-target:approvedUtcDate",
  );
  requireFact(
    DATE_ONLY_RE.test(approvedUtcDate),
    "r14-target:approvedUtcDate-format",
  );
  if (options?.allowSameUtcDate) {
    requireFact(
      approvedUtcDate === expected.currentUtcDate,
      "r14-stage-a:utc-day-changed-before-approval",
    );
  } else {
    requireFact(
      approvedUtcDate < expected.currentUtcDate,
      "r14-target:utc-rollover-not-reached",
    );
  }

  const driverId = text(target.driverId, "r14-target:driverId");
  const vehicleId = text(target.vehicleId, "r14-target:vehicleId");
  const plateNo = text(target.plateNo, "r14-target:plateNo");
  const driverSubmissionId = text(
    target.driverSubmissionId,
    "r14-target:driverSubmissionId",
  );
  const vehicleSubmissionId = text(
    target.vehicleSubmissionId,
    "r14-target:vehicleSubmissionId",
  );
  const canonicalContractId = text(
    target.canonicalContractId,
    "r14-target:canonicalContractId",
  );
  const canonicalPolicyId = text(
    target.canonicalPolicyId,
    "r14-target:canonicalPolicyId",
  );

  requireFact(
    [
      driverId,
      vehicleId,
      plateNo,
      driverSubmissionId,
      vehicleSubmissionId,
      canonicalContractId,
      canonicalPolicyId,
    ].every((id) => SAFE_ID_RE.test(id)) &&
      driverId !== vehicleId &&
      driverSubmissionId !== vehicleSubmissionId &&
      canonicalContractId !== canonicalPolicyId &&
      plateNo.startsWith("SIM-"),
    "r14-target:canonical-ids-invalid",
  );

  const expectedEndIso = `${approvedUtcDate}T23:59:59.000Z`;
  const exclusivityEffectiveEnd = text(
    target.exclusivityEffectiveEnd,
    "r14-target:exclusivityEffectiveEnd",
  );
  requireFact(
    target.professionalDriverLicenseExpiry === approvedUtcDate &&
      target.taxiDriverRegistrationExpiry === approvedUtcDate &&
      target.contractEndAt === expectedEndIso &&
      target.policyEndAt === expectedEndIso &&
      exclusivityEffectiveEnd.endsWith("T23:59:59.000Z") &&
      DATE_ONLY_RE.test(exclusivityEffectiveEnd.slice(0, 10)) &&
      exclusivityEffectiveEnd.slice(0, 10) > expected.currentUtcDate,
    "r14-target:expiry-dates-invalid",
  );

  const rawDocs = records(target.documents, "r14-target:documents");
  requireFact(rawDocs.length === 5, "r14-target:five-documents-required");
  const seenTypes = new Set<string>();
  const seenIds = new Set<string>();
  const documents: R14StageADocumentFact[] = rawDocs.map((doc) => {
    const documentId = text(doc.documentId, "r14-target:documentId");
    const submissionId = text(doc.submissionId, "r14-target:docSubmissionId");
    const documentType = text(
      doc.documentType,
      "r14-target:documentType",
    ) as SupplyDocumentType;
    const effectiveFrom = text(doc.effectiveFrom, "r14-target:effectiveFrom");
    const effectiveUntil = text(
      doc.effectiveUntil,
      "r14-target:effectiveUntil",
    );
    const sha256 = text(doc.sha256, "r14-target:docSha256");
    const readbackSha256 = text(
      doc.readbackSha256,
      "r14-target:docReadbackSha256",
    );
    const bytes = integer(doc.bytes, "r14-target:docBytes");

    requireFact(
      SAFE_ID_RE.test(documentId) && !seenIds.has(documentId),
      "r14-target:duplicate-or-invalid-documentId",
    );
    seenIds.add(documentId);
    requireFact(
      R14_ALL_STAGE_A_DOC_TYPES.includes(documentType) &&
        !seenTypes.has(documentType),
      "r14-target:invalid-or-duplicate-documentType",
    );
    seenTypes.add(documentType);

    const expectedSubId = R14_DRIVER_DOC_TYPES.includes(documentType)
      ? driverSubmissionId
      : vehicleSubmissionId;
    requireFact(
      submissionId === expectedSubId &&
        DATE_ONLY_RE.test(effectiveFrom) &&
        effectiveFrom <= approvedUtcDate &&
        effectiveUntil === approvedUtcDate &&
        SHA64_RE.test(sha256) &&
        sha256 === readbackSha256 &&
        doc.scanState === "clean" &&
        doc.reviewStatus === "approved" &&
        bytes > 0,
      "r14-target:document-provenance-invalid",
    );
    return {
      documentId,
      submissionId,
      documentType,
      effectiveFrom,
      effectiveUntil,
      sha256,
      readbackSha256,
      scanState: "clean",
      bytes,
      reviewStatus: "approved",
    };
  });

  const approvals = object(target.approvals, "r14-target:approvals");
  const driverApp = object(approvals.driver, "r14-target:driverApproval");
  const vehicleApp = object(approvals.vehicle, "r14-target:vehicleApproval");
  for (const [label, app, expectedSubId] of [
    ["driver", driverApp, driverSubmissionId],
    ["vehicle", vehicleApp, vehicleSubmissionId],
  ] as const) {
    const submittedBy = text(app.submittedBy, `r14-target:${label}SubmittedBy`);
    const reviewedBy = text(app.reviewedBy, `r14-target:${label}ReviewedBy`);
    const approvedAt = text(app.approvedAt, `r14-target:${label}ApprovedAt`);
    const revisionNo = integer(app.revisionNo, `r14-target:${label}RevisionNo`);
    requireFact(
      app.submissionId === expectedSubId &&
        app.status === "approved" &&
        SAFE_ID_RE.test(submittedBy) &&
        SAFE_ID_RE.test(reviewedBy) &&
        submittedBy !== reviewedBy &&
        approvedAt.startsWith(approvedUtcDate) &&
        revisionNo >= 1,
      `r14-target:${label}-approval-invalid`,
    );
  }
  requireFact(
    vehicleApp.sourceContractSubmissionId === vehicleSubmissionId &&
      vehicleApp.sourcePolicySubmissionId === vehicleSubmissionId,
    "r14-target:vehicle-source-submission-mismatch",
  );

  const cleanup = object(target.cleanup, "r14-target:cleanup");
  const cleanupErrors = Array.isArray(cleanup.cleanupErrors)
    ? cleanup.cleanupErrors.map((item) => text(item))
    : null;
  requireFact(
    cleanup.driverWorkStateOffline === true &&
      cleanup.driverBindingRevoked === true &&
      cleanup.fleetSessionCleaned === true &&
      cleanup.mainOrderCompleted === true &&
      cleanup.secondSupplyProvisioned === true &&
      cleanupErrors !== null &&
      cleanupErrors.length === 0,
    "r14-target:cleanup-facts-invalid",
  );

  return {
    schema: R14_STAGE_A_SCHEMA,
    stage: "stageA",
    repository: R14_REPOSITORY,
    definitionSha: expected.definitionSha,
    runtimeSha: expected.runtimeSha,
    entrySlug: expected.entrySlug,
    subject: expected.subject,
    fleetPartnerId: expected.fleetPartnerId,
    tenantId: expected.tenantId,
    nonce: text(target.nonce),
    approvedUtcDate,
    driverId,
    vehicleId,
    plateNo,
    driverSubmissionId,
    vehicleSubmissionId,
    canonicalContractId,
    canonicalPolicyId,
    contractEndAt: expectedEndIso,
    policyEndAt: expectedEndIso,
    professionalDriverLicenseExpiry: approvedUtcDate,
    taxiDriverRegistrationExpiry: approvedUtcDate,
    exclusivityEffectiveEnd,
    documents,
    approvals: {
      driver: {
        submissionId: driverSubmissionId,
        status: "approved",
        submittedBy: text(driverApp.submittedBy),
        reviewedBy: text(driverApp.reviewedBy),
        approvedAt: text(driverApp.approvedAt),
        revisionNo: integer(driverApp.revisionNo),
      },
      vehicle: {
        submissionId: vehicleSubmissionId,
        status: "approved",
        submittedBy: text(vehicleApp.submittedBy),
        reviewedBy: text(vehicleApp.reviewedBy),
        approvedAt: text(vehicleApp.approvedAt),
        revisionNo: integer(vehicleApp.revisionNo),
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

export function parseR14PriorTargetManifest(
  raw: string | Buffer,
  expected: R14ExpectedContext,
): R14PriorTargetManifest {
  const content = typeof raw === "string" ? raw : raw.toString("utf8");
  requireFact(
    content.length > 0 && content.length <= 256 * 1024,
    "r14-manifest:bounds",
  );
  let parsed: ObjectData;
  try {
    parsed = object(JSON.parse(content), "r14-manifest:json-object");
  } catch {
    throw new Error("r14-manifest:invalid-json");
  }
  assertNoSecretMaterial(parsed, "r14-manifest");
  requireFact(
    parsed.schema === R14_PRIOR_TARGET_MANIFEST_SCHEMA &&
      parsed.repository === R14_REPOSITORY &&
      parsed.definitionSha === expected.definitionSha &&
      parsed.runtimeSha === expected.runtimeSha &&
      parsed.evaluatedUtcDate === expected.currentUtcDate,
    "r14-manifest:header-binding-mismatch",
  );

  if (parsed.decision === "stageA") {
    requireFact(
      parsed.candidateCount === 0 &&
        parsed.officialArtifact === null &&
        parsed.target === null,
      "r14-manifest:stage-a-shape-invalid",
    );
    return {
      schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
      decision: "stageA",
      repository: R14_REPOSITORY,
      definitionSha: expected.definitionSha,
      runtimeSha: expected.runtimeSha,
      evaluatedUtcDate: expected.currentUtcDate,
      candidateCount: 0,
      officialArtifact: null,
      target: null,
    };
  }

  requireFact(
    parsed.decision === "stageB" && parsed.candidateCount === 1,
    "r14-manifest:decision-invalid",
  );
  const art = object(parsed.officialArtifact, "r14-manifest:officialArtifact");
  const runId = integer(art.runId, "r14-manifest:runId");
  const artifactId = integer(art.artifactId, "r14-manifest:artifactId");
  const artifactName = text(art.artifactName, "r14-manifest:artifactName");
  const headSha = text(art.headSha, "r14-manifest:headSha");
  const headBranch = text(art.headBranch, "r14-manifest:headBranch");
  const archiveBytes = integer(art.archiveBytes, "r14-manifest:archiveBytes");
  const archiveSha256 = text(art.archiveSha256, "r14-manifest:archiveSha256");
  const memberCount = integer(art.memberCount, "r14-manifest:memberCount");
  const journeyEvidenceBytes = integer(
    art.journeyEvidenceBytes,
    "r14-manifest:journeyEvidenceBytes",
  );
  const journeyEvidenceSha256 = text(
    art.journeyEvidenceSha256,
    "r14-manifest:journeyEvidenceSha256",
  );
  const runtimeBeforeSha256 = text(
    art.runtimeBeforeSha256,
    "r14-manifest:runtimeBeforeSha256",
  );
  const runtimeAfterSha256 = text(
    art.runtimeAfterSha256,
    "r14-manifest:runtimeAfterSha256",
  );
  const bookingJournalSha256 = text(
    art.bookingJournalSha256,
    "r14-manifest:bookingJournalSha256",
  );

  requireFact(
    runId > 0 &&
      artifactId > 0 &&
      artifactName ===
        `owned-referral-business-${expected.runtimeSha}-${runId}` &&
      headSha === expected.definitionSha &&
      headBranch.trim().length > 0 &&
      archiveBytes > 0 &&
      memberCount >= 4 &&
      journeyEvidenceBytes > 0 &&
      [
        archiveSha256,
        journeyEvidenceSha256,
        runtimeBeforeSha256,
        runtimeAfterSha256,
        bookingJournalSha256,
      ].every((digest) => SHA64_RE.test(digest)),
    "r14-manifest:official-artifact-metadata-invalid",
  );

  const target = validateR14StageATarget(parsed.target, expected);
  return {
    schema: R14_PRIOR_TARGET_MANIFEST_SCHEMA,
    decision: "stageB",
    repository: R14_REPOSITORY,
    definitionSha: expected.definitionSha,
    runtimeSha: expected.runtimeSha,
    evaluatedUtcDate: expected.currentUtcDate,
    candidateCount: 1,
    officialArtifact: {
      runId,
      artifactId,
      artifactName,
      headSha,
      headBranch,
      archiveBytes,
      archiveSha256,
      memberCount,
      journeyEvidenceBytes,
      journeyEvidenceSha256,
      runtimeBeforeSha256,
      runtimeAfterSha256,
      bookingJournalSha256,
    },
    target,
  };
}

export function buildR14StageAProjection(
  input: Omit<R14StageAProjection, "schema" | "stage" | "repository">,
  expected: R14ExpectedContext,
): R14StageAProjection {
  return validateR14StageATarget(
    {
      schema: R14_STAGE_A_SCHEMA,
      stage: "stageA",
      repository: R14_REPOSITORY,
      ...input,
    },
    expected,
    { allowSameUtcDate: true },
  );
}

export function verifyR14FleetSession(
  session: ObjectData,
  expected: R14VerifiedFleetRole,
): void {
  const identity = object(session.identity, "r14-fleet:identity");
  const scopes = Array.isArray(identity.scopes)
    ? identity.scopes.map((s) => String(s))
    : [];
  const hasPartnerWrite =
    scopes.includes("partner:read") && scopes.includes("partner:write");
  const hasFleetWrite =
    scopes.includes("fleet:read") && scopes.includes("fleet:supply:write");
  requireFact(
    session.active === true &&
      identity.realm === "partner" &&
      identity.authMode === "jwt_bearer" &&
      ["partner_api_key", "partner_user"].includes(
        String(identity.actorType),
      ) &&
      identity.partnerId === expected.fleetPartnerId &&
      identity.tenantId === expected.tenantId &&
      identity.actorId === expected.actorId &&
      (hasPartnerWrite || hasFleetWrite),
    "r14-fleet:session-realm-tenant-or-scope-invalid",
  );
}

export function verifyR14AdminSession(
  session: ObjectData,
  expected: R14VerifiedAdminRole,
  fleetActorId: string,
): void {
  const identity = object(session.identity, "r14-admin:identity");
  requireFact(
    session.active === true &&
      identity.realm === "platform" &&
      identity.actorType === "platform_admin" &&
      identity.authMode === "jwt_bearer" &&
      identity.principalId === expected.principalId &&
      identity.membershipId === expected.membershipId &&
      identity.sessionId === expected.sessionId &&
      identity.principalId !== fleetActorId,
    "r14-admin:session-realm-or-distinct-actor-invalid",
  );
}

export async function installR14FleetPageRoute(
  page: Page,
  fleetOrigin: string,
  tx: NativeTransport,
): Promise<void> {
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin !== fleetOrigin) return route.continue();
    return route.continue({
      headers: { ...route.request().headers(), ...tx.headers("fleet", url) },
    });
  });
}

/**
 * Closed list of Stage B step codes. The caller records each one as it happens,
 * so a failed run still shows where it stopped. A step record is diagnostic
 * only: the acceptance result stays the success-only `r14StageB` projection.
 */
export const R14_STAGE_B_STEP_CODES = [
  "session-authority",
  "driver-available",
  "pre-renewal-readback",
  "pre-renewal-candidates",
  "expired-driver-refusal",
  "initial-dispatch-state",
  "renewal-form-ready",
  "renewal-page-navigation",
  "renewal-form-input",
  "existing-draft-check",
  "draft-create",
  "draft-request",
  "draft-response",
  "document-upload",
  "detail-navigation",
  "detail-form-ready",
  "file-date-input",
  "upload-intent",
  "upload-content",
  "document-confirm-request",
  "document-confirm-response",
  "document-readback",
  "submission-submit",
  "submit-request",
  "submit-response",
  "review-page-ready",
  "review-start",
  "review-start-request",
  "review-start-response",
  "review-approve",
  "review-approve-request",
  "review-approve-response",
  "approval-readback",
  "post-renewal-readback",
  "dispatch-state-readback",
  "driver-session-restore",
  "driver-heartbeat",
  "dispatch-state-recheck",
  "dispatch-hold-release",
  "dispatch-reopen",
  "dispatch-reopen-check",
  "dispatch-redispatch",
  "dispatch-redispatch-check",
  "post-renewal-candidates",
] as const;
export type R14StageBStepCode = (typeof R14_STAGE_B_STEP_CODES)[number];
export const R14_STAGE_B_EXCEPTION_HOLD_RECOVERY_STEP_CODES = [
  "dispatch-hold-release",
  "dispatch-reopen",
  "dispatch-reopen-check",
] as const;
export const R14_STAGE_B_REDISPATCH_ONLY_STEP_CODES = [
  "dispatch-redispatch",
  "dispatch-redispatch-check",
] as const;
export const R14_STAGE_B_RECOVERY_ONLY_STEP_CODES = [
  ...R14_STAGE_B_EXCEPTION_HOLD_RECOVERY_STEP_CODES,
  ...R14_STAGE_B_REDISPATCH_ONLY_STEP_CODES,
] as const;

export type R14StageBStepScope = Readonly<{
  submissionType?: SupplyRenewalSubmissionType;
  documentType?: SupplyDocumentType;
}>;

/** HTTP status and own record IDs only; never a body, URL, message or name. */
export type R14StageBStepFacts = Readonly<{
  status?: number;
  submissionId?: string;
  documentId?: string;
}>;

/** What is known about one renewal submission when Stage B stops. */
export type R14RenewalCustodyCode =
  | "DRAFT_NOT_SENT"
  | "EXISTING_ACTIVE_RENEWAL"
  | "REPLAYED_DRAFT_UNATTRIBUTED"
  | "WRITE_UNKNOWN_NONE_VISIBLE"
  | "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED"
  | "WRITE_UNKNOWN_MULTIPLE_ACTIVE"
  | "WRITE_UNKNOWN_LOOKUP_FAILED"
  | "ACKNOWLEDGED_UNVERIFIED"
  | "ACKNOWLEDGED_DRAFT"
  | "ACKNOWLEDGED_SUBMITTED"
  | "ACKNOWLEDGED_IN_REVIEW"
  | "ACKNOWLEDGED_APPROVED"
  | "APPROVED_VERIFIED";

export type R14RenewalCustody = Readonly<{
  submissionType: SupplyRenewalSubmissionType;
  code: R14RenewalCustodyCode;
  submissionIds: readonly string[];
}>;

const R14_STEP_FAILURE_CLASSES = new Set([
  "Error",
  "TypeError",
  "ReferenceError",
  "RangeError",
  "SyntaxError",
  "TimeoutError",
  "AbortError",
]);

// Playwright messages can quote page text, URLs and field values, so only a
// known class name is kept.
function r14StepFailureClass(error: unknown): string {
  try {
    if (error instanceof JourneyFailure) return "JourneyFailure";
    const name = (error as { name?: unknown } | null)?.name;
    if (typeof name === "string" && R14_STEP_FAILURE_CLASSES.has(name))
      return name;
  } catch {
    // An accessor failure stays unknown.
  }
  return "UNKNOWN";
}

function safeR14StepFacts(facts: R14StageBStepFacts): R14StageBStepFacts {
  const { status, submissionId, documentId } = facts;
  return {
    ...(status !== undefined && Number.isSafeInteger(status) ? { status } : {}),
    ...(submissionId !== undefined && SAFE_ID_RE.test(submissionId)
      ? { submissionId }
      : {}),
    ...(documentId !== undefined && SAFE_ID_RE.test(documentId)
      ? { documentId }
      : {}),
  };
}

export type R14StageBStepHandle = Readonly<{
  verified(facts?: R14StageBStepFacts): void;
  failed(error?: unknown, facts?: R14StageBStepFacts): void;
  unresolved(): void;
}>;

/**
 * Records Stage B steps through the journey's own allowlisted event sink.
 * `enter` moves the lifecycle's main step forward: a main step is VERIFIED only
 * when the lifecycle has passed all its checks and reaches the next one.
 * `run`/`begin` record the browser steps inside a main step.
 */
export class R14StageBSteps {
  private main: {
    handle: R14StageBStepHandle;
    scope: R14StageBStepScope;
    facts: R14StageBStepFacts;
  } | null = null;
  private lastVerified: string | null = null;
  private readonly failedSteps = new Set<string>();

  constructor(
    private readonly sink: (event: SafeEvent) => void,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  private name(step: R14StageBStepCode, scope: R14StageBStepScope) {
    return [scope.submissionType, scope.documentType, step]
      .filter(Boolean)
      .join(":");
  }

  begin(
    step: R14StageBStepCode,
    scope: R14StageBStepScope = {},
  ): R14StageBStepHandle {
    const name = this.name(step, scope);
    const startedAt = this.clock();
    let open = true;
    const close = (
      code: "VERIFIED" | "FAILED" | "UNRESOLVED",
      result: NonNullable<SafeEvent["result"]>,
      facts: R14StageBStepFacts,
      failure?: Pick<SafeEvent, "nativeFailureClass">,
    ) => {
      if (!open) return;
      open = false;
      if (code === "VERIFIED") this.lastVerified = name;
      if (code === "FAILED") this.failedSteps.add(name);
      this.sink({
        stage: `r14-stage-b-step:${name}`,
        code,
        ...safeR14StepFacts(facts),
        ...failure,
        phaseElapsedMs: Math.max(0, Math.floor(this.clock() - startedAt)),
        result,
      });
    };
    this.failedSteps.delete(name);
    this.sink({
      stage: `r14-stage-b-step:${name}`,
      code: "STARTED",
      result: "observed",
    });
    return {
      verified: (facts = {}) => close("VERIFIED", "observed", facts),
      failed: (error, facts = {}) =>
        close(
          "FAILED",
          "failed",
          facts,
          error === undefined
            ? undefined
            : { nativeFailureClass: r14StepFailureClass(error) },
        ),
      unresolved: () => close("UNRESOLVED", "retained", {}),
    };
  }

  async run<T>(
    step: R14StageBStepCode,
    scope: R14StageBStepScope,
    work: (note: (facts: R14StageBStepFacts) => void) => Promise<T>,
  ): Promise<T> {
    const handle = this.begin(step, scope);
    let facts: R14StageBStepFacts = {};
    try {
      const value = await work((more) => {
        facts = { ...facts, ...more };
      });
      handle.verified(facts);
      return value;
    } catch (error) {
      handle.failed(error, facts);
      throw error;
    }
  }

  /** A request the page should have sent but never did. */
  notRequested(step: R14StageBStepCode, scope: R14StageBStepScope) {
    this.sink({
      stage: `r14-stage-b-step:${this.name(step, scope)}`,
      code: "NOT_REQUESTED",
      result: "unexecuted",
    });
  }

  enter(step: R14StageBStepCode, scope: R14StageBStepScope = {}) {
    this.main?.handle.verified(this.main.facts);
    this.main = { handle: this.begin(step, scope), scope, facts: {} };
  }

  /** Scope of the open main step, for browser steps that only get an ID. */
  get scope(): R14StageBStepScope {
    return this.main?.scope ?? {};
  }

  note(facts: R14StageBStepFacts) {
    if (this.main) this.main.facts = { ...this.main.facts, ...facts };
  }

  finish() {
    this.main?.handle.verified(this.main.facts);
    this.main = null;
  }

  hasFailed(step: R14StageBStepCode, scope: R14StageBStepScope) {
    return this.failedSteps.has(this.name(step, scope));
  }

  /** Closes the open main step, then names the last verified one and what is retained. */
  stop(error: unknown, custody: Iterable<R14RenewalCustody>) {
    this.main?.handle.failed(error, this.main.facts);
    this.main = null;
    this.sink({
      stage: `r14-stage-b-last-verified:${this.lastVerified ?? "none"}`,
      result: "retained",
    });
    for (const item of custody) {
      const stage = `r14-stage-b-renewal-custody:${item.submissionType}`;
      const result =
        item.code === "DRAFT_NOT_SENT" ? "unexecuted" : ("retained" as const);
      const ids = item.submissionIds.filter((id) => SAFE_ID_RE.test(id));
      if (ids.length === 0) this.sink({ stage, code: item.code, result });
      for (const submissionId of ids.slice(0, 5))
        this.sink({ stage, code: item.code, submissionId, result });
    }
  }
}

export type R14UiPostTrace = Readonly<{
  steps: R14StageBSteps;
  scope: R14StageBStepScope;
  request: R14StageBStepCode;
  response: R14StageBStepCode;
}>;

/**
 * One click on the detail page makes three writes: upload intent, file content,
 * then confirm. Only the confirm is awaited, so watch the first two passively;
 * otherwise every upload problem looks like the same confirm timeout.
 */
export function observeR14DocumentUpload(
  page: Pick<Page, "on" | "off">,
  origin: string,
  submissionId: string,
  steps: R14StageBSteps,
  scope: R14StageBStepScope,
): () => void {
  const base = `/control-plane-proxy/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}/documents`;
  const watched = [
    { method: "POST", path: `${base}/upload-url`, step: "upload-intent" },
    { method: "PUT", path: `${base}/content`, step: "upload-content" },
  ] as const;
  const seen = new Set<R14StageBStepCode>();
  const open = new Map<Request, R14StageBStepHandle>();
  const onRequest = (request: Request) => {
    const url = new URL(request.url());
    const match = watched.find(
      (item) =>
        item.method === request.method() &&
        url.origin === origin &&
        url.pathname === item.path,
    );
    if (!match) return;
    seen.add(match.step);
    open.set(request, steps.begin(match.step, scope));
  };
  const onResponse = (response: Response) => {
    const handle = open.get(response.request());
    if (!handle) return;
    open.delete(response.request());
    const status = response.status();
    if (status >= 200 && status < 300) handle.verified({ status });
    else handle.failed(undefined, { status });
  };
  const onRequestFailed = (request: Request) => {
    open.get(request)?.failed();
    open.delete(request);
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  return () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onRequestFailed);
    for (const handle of open.values()) handle.unresolved();
    open.clear();
    for (const item of watched)
      if (!seen.has(item.step)) steps.notRequested(item.step, scope);
  };
}

export async function captureR14UiPost(
  page: Page,
  origin: string,
  path: string,
  runtimeSha: string,
  click: () => Promise<void>,
  beforeForward: (
    intent: UiPostIntent,
    forward: () => Promise<void>,
  ) => Promise<void>,
  trace?: R14UiPostTrace,
  timeoutMs = 15_000,
): Promise<R14UiPostReceipt & Readonly<{ idempotentReplay: boolean }>> {
  const url = `${origin}/control-plane-proxy${path}`;
  const target = new URL(url);
  let count = 0;
  let intercepted = 0;
  let custodied: UiPostIntent | undefined;
  let headerRequestId: string | null = null;
  // Set once this call gives up. From then on nothing may be sent any more, so
  // "request step failed" really means the write never left the browser.
  let sealed = false;
  let responseStatus: number | undefined;
  let traced = trace?.steps.begin(trace.request, trace.scope);
  let rejectRouteFailure!: (error: unknown) => void;
  const routeFailure = new Promise<never>((_resolve, reject) => {
    rejectRouteFailure = reject;
  });
  void routeFailure.catch(() => undefined);

  const exact = (request: Pick<Request, "url" | "method">) => {
    const actual = new URL(request.url());
    return (
      request.method() === "POST" &&
      actual.origin === target.origin &&
      actual.pathname === target.pathname
    );
  };
  const onRequest = (request: Request) => {
    if (exact(request)) count++;
  };
  const matcher = (candidate: URL) =>
    candidate.origin === target.origin &&
    candidate.pathname === target.pathname;
  const onRoute = async (route: Route) => {
    const request = route.request();
    if (!exact(request)) return route.fallback();
    if (sealed) return route.abort().catch(() => undefined);
    try {
      intercepted++;
      requireFact(
        intercepted === 1,
        "r14-ui-post:duplicate-post-not-forwarded",
      );
      const headers = new Headers(request.headers());
      const rawBody = request.postData() ?? "";
      const bodySha256 = createHash("sha256").update(rawBody).digest("hex");
      headerRequestId = headers.get("x-request-id");
      const idempotencyKey = headers.get("idempotency-key");
      const correlationId =
        headerRequestId ?? idempotencyKey ?? `r14-${bodySha256.slice(0, 24)}`;
      const intent: UiPostIntent = {
        url: request.url(),
        path: new URL(request.url()).pathname,
        method: "POST",
        requestId: correlationId,
        idempotencyKey,
        bodySha256,
        bodyBytes: Buffer.byteLength(rawBody),
      };
      custodied = intent;
      await beforeForward(intent, async () => {
        requireFact(!sealed, "r14-ui-post:late-post-not-forwarded");
        traced?.verified();
        traced = trace?.steps.begin(trace.response, trace.scope);
        await route.fallback();
      });
    } catch (error) {
      await route.abort().catch(() => undefined);
      rejectRouteFailure(error);
    }
  };

  try {
    page.on("request", onRequest);
    await page.route(matcher, onRoute);
    const waiting = page.waitForResponse(
      (response) =>
        exact(response.request()) &&
        new URL(response.url()).pathname === target.pathname,
      { timeout: timeoutMs },
    );
    void waiting.catch(() => undefined);
    await Promise.race([click(), routeFailure]);
    const response: Response = await Promise.race([waiting, routeFailure]);
    responseStatus = response.status();
    requireFact(
      count === 1 && intercepted === 1 && custodied !== undefined,
      "r14-ui-post:exactly-one-custodied-post-required",
    );
    requireFact(
      [200, 201].includes(response.status()) &&
        response.headers()["x-drts-candidate-sha"] === runtimeSha,
      "r14-ui-post:status-or-runtime-mismatch",
    );
    const payload = object(camelWire(await response.json()));
    requireFact(
      payload.data !== null &&
        typeof payload.data === "object" &&
        payload.meta !== null &&
        typeof payload.meta === "object" &&
        payload.error === undefined,
      "r14-ui-post:envelope-invalid",
    );
    const metaObj = object(payload.meta);
    const responseRequestId =
      typeof metaObj.requestId === "string" && metaObj.requestId.trim()
        ? metaObj.requestId.trim()
        : custodied.requestId;
    if (headerRequestId && typeof metaObj.requestId === "string") {
      requireFact(
        metaObj.requestId === headerRequestId,
        "r14-ui-post:request-id-mismatch",
      );
    }
    requireFact(
      custodied.url === response.request().url() &&
        custodied.bodySha256 ===
          createHash("sha256")
            .update(response.request().postData() ?? "")
            .digest("hex"),
      "r14-ui-post:response-body-binding-mismatch",
    );
    const rawReplayHeader = new Headers(response.headers()).get(
      "x-idempotent-replay",
    );
    const normalizedReplay = rawReplayHeader?.trim().toLowerCase();
    requireFact(
      normalizedReplay === undefined ||
        normalizedReplay === "" ||
        normalizedReplay === "true" ||
        normalizedReplay === "false",
      "r14-ui-post:idempotent-replay-header-invalid",
    );
    const idempotentReplay = normalizedReplay === "true";
    const receipt = {
      path: new URL(response.url()).pathname,
      status: response.status(),
      runtimeSha: response.headers()["x-drts-candidate-sha"],
      requestId: responseRequestId,
      idempotencyKey: custodied.idempotencyKey,
      idempotentReplay,
      body: object(response.request().postDataJSON()),
      data: object(payload.data),
      meta: metaObj,
    };
    if (idempotentReplay) {
      // Keep the route sealed so a replayed create can never be followed by a
      // second POST on the same endpoint.
      sealed = true;
    } else {
      await page.unroute(matcher, onRoute);
    }
    traced?.verified({ status: responseStatus });
    return receipt;
  } catch (error) {
    // The sealed route stays installed: a late click or a page retry must not
    // send a second write while the outcome of the first one is unknown.
    sealed = true;
    traced?.failed(
      error,
      responseStatus === undefined ? {} : { status: responseStatus },
    );
    throw error;
  } finally {
    page.off("request", onRequest);
  }
}

// The shared scanner scales to zero. While its engine loads (about 27 s
// measured) every content PUT answers 503 DOCUMENT_SCANNER_UNAVAILABLE and the
// page asks the user to retry, so the confirm POST is not sent. Same bound as
// the shared upload helper.
export const R14_SCANNER_COLD_START_BUDGET_MS = 60_000;
const R14_UPLOAD_ATTEMPT_TIMEOUT_MS = 15_000;
const R14_SCANNER_RETRY_DELAY_MS = 1_000;

export type R14ScannerRetryOptions = Readonly<{
  budgetMs?: number;
  retryDelayMs?: number;
  attemptTimeoutMs?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}>;

/**
 * Re-click upload only while the content PUT returns 503 with error code
 * DOCUMENT_SCANNER_UNAVAILABLE (scanner cold start), bounded by 60 s.
 * Every other error fails immediately. Never retries draft creation or confirm POST.
 */
export async function clickUploadUntilScannerReady(
  page: Pick<Page, "waitForResponse" | "waitForTimeout">,
  origin: string,
  submissionId: string,
  click: () => Promise<void>,
  options: R14ScannerRetryOptions = {},
): Promise<void> {
  const targetOrigin = new URL(origin).origin;
  const basePath = `/control-plane-proxy/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}/documents`;
  const uploadUrlPath = `${basePath}/upload-url`;
  const contentPath = `${basePath}/content`;
  const budgetMs = options.budgetMs ?? R14_SCANNER_COLD_START_BUDGET_MS;
  const retryDelayMs = options.retryDelayMs ?? R14_SCANNER_RETRY_DELAY_MS;
  const attemptTimeoutMs =
    options.attemptTimeoutMs ?? R14_UPLOAD_ATTEMPT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms: number) => page.waitForTimeout(ms));
  const deadline = now() + budgetMs;

  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new JourneyFailure(
        "r14-ui-upload:scanner-not-ready-within-budget",
        503,
      );
    }
    const attemptTimeout = Math.min(attemptTimeoutMs, remaining);
    const outcome = page.waitForResponse(
      (response) => {
        const url = new URL(response.url());
        if (url.origin !== targetOrigin) return false;
        const method = response.request().method();
        if (method === "PUT" && url.pathname === contentPath) return true;
        if (
          method === "POST" &&
          url.pathname === uploadUrlPath &&
          (response.status() < 200 || response.status() >= 300)
        ) {
          return true;
        }
        return false;
      },
      { timeout: attemptTimeout },
    );
    void outcome.catch(() => undefined);
    await click();
    const response = await outcome;
    if (response.request().method() === "POST") {
      throw new JourneyFailure(
        "r14-ui-upload:upload-intent-rejected",
        response.status(),
      );
    }
    const status = response.status();
    if (status >= 200 && status < 300) return;
    if (status !== 503) {
      throw new JourneyFailure("r14-ui-upload:content-put-rejected", status);
    }
    const payload = await response.json().catch(() => null);
    const errorCode =
      payload !== null &&
      typeof payload === "object" &&
      (payload as { error?: unknown }).error !== null &&
      typeof (payload as { error?: unknown }).error === "object"
        ? (payload as { error: { code?: unknown } }).error.code
        : undefined;
    if (errorCode !== "DOCUMENT_SCANNER_UNAVAILABLE") {
      throw new JourneyFailure(
        "r14-ui-upload:content-put-503-not-scanner",
        503,
      );
    }
    if (now() + retryDelayMs >= deadline) {
      throw new JourneyFailure(
        "r14-ui-upload:scanner-not-ready-within-budget",
        503,
      );
    }
    await wait(retryDelayMs);
  }
}

export type R14DocumentUploadSpec = Readonly<{
  submissionId: string;
  submissionType: SupplyRenewalSubmissionType;
  documentType: SupplyDocumentType;
  expectedRevisionNo: number;
  effectiveFrom: string;
  effectiveUntil: string;
}>;

export type R14DocumentDownloadProof = Readonly<{
  sha256: string;
  readbackSha256: string;
  bytes: number;
  scanState: "clean";
}>;

export type R14StageBPorts = {
  expected: R14ExpectedContext;
  officialArtifact: R14OfficialArtifactMetadata;
  target: R14StageAProjection;
  fleetRole: R14VerifiedFleetRole;
  adminRole: R14VerifiedAdminRole;
  renewedEffectiveFrom: string;
  renewedEffectiveUntil: string;
  orderId: string;
  dispatchJobId: string;
  readFleetSession(): Promise<ObjectData>;
  readAdminBrowserSession(): Promise<ObjectData>;
  restoreDriverAvailable(driverId: string): Promise<void>;
  probeExpiredDriverAuth(
    driverId: string,
  ): Promise<Pick<CallResult, "status" | "headers" | "data">>;
  rebindDriverSession(driverId: string): Promise<void>;
  sendInitialDriverHeartbeat(): Promise<void>;
  readRegistryDriver(driverId: string): Promise<ObjectData>;
  readRegistryVehicle(vehicleId: string): Promise<ObjectData>;
  readRegistryContracts(vehicleId: string): Promise<ObjectData[]>;
  readRegistryPolicies(vehicleId: string): Promise<ObjectData[]>;
  readRenewalTargets(): Promise<ObjectData>;
  readDriverReadiness(driverId: string): Promise<ObjectData>;
  readVehicleReadiness(vehicleId: string): Promise<ObjectData>;
  readFleetSubmission(submissionId: string): Promise<ObjectData>;
  /**
   * Fleet-scoped list of this subject's renewal submissions of one type, in any
   * status. Optional only for callers that stop before the first renewal write;
   * without it no draft is created.
   */
  readFleetRenewalSubmissions?(
    submissionType: SupplyRenewalSubmissionType,
    subjectId: string,
  ): Promise<unknown>;
  readPreRenewalCandidates(): Promise<ObjectData[]>;
  openFleetRenewalNew(
    submissionType: SupplyRenewalSubmissionType,
    subjectId: string,
    plateNo: string,
  ): Promise<void>;
  createFleetRenewalDraft(
    submissionType: SupplyRenewalSubmissionType,
    subjectId: string,
  ): Promise<R14UiPostReceipt>;
  uploadFleetRenewalDocument(
    spec: R14DocumentUploadSpec,
  ): Promise<R14UiPostReceipt>;
  readbackFleetDocument(
    submissionId: string,
    documentId: string,
  ): Promise<R14DocumentDownloadProof>;
  submitFleetRenewal(
    submissionId: string,
    expectedRevisionNo: number,
  ): Promise<R14UiPostReceipt>;
  openAdminSupplyReview(submissionId: string): Promise<void>;
  startAdminSupplyReview(
    submissionId: string,
    expectedRevisionNo: number,
  ): Promise<R14UiPostReceipt>;
  approveAdminSupplyReview(
    submissionId: string,
    expectedRevisionNo: number,
  ): Promise<R14UiPostReceipt>;
  readAudit(submissionId: string): Promise<ObjectData[]>;
  readInitialDispatchState?(
    orderId: string,
    dispatchJobId: string,
  ): Promise<R14DispatchJobState>;
  readDispatchJobState(
    orderId: string,
    dispatchJobId: string,
  ): Promise<R14DispatchJobState>;
  releaseOrderExceptionHold?(
    command: R14ReleaseExceptionHoldCommand,
  ): Promise<R14ReleaseExceptionHoldReceipt>;
  reopenOrderDispatch?(
    command: R14ReopenDispatchCommand,
  ): Promise<R14ReopenDispatchReceipt>;
  redispatchOrder?(
    command: R14RedispatchCommand,
  ): Promise<R14RedispatchReceipt>;
  readPostRenewalCandidates(dispatchJobId: string): Promise<ObjectData[]>;
  onReadinessObserved?: (observation: R14ReadinessObservation) => void;
  onDispatchStateObserved?: (observation: R14DispatchStateObservation) => void;
  exceptionHoldReleaseTraceId?: string;
  reopenDispatchIdempotencyKey?: string;
  redispatchIdempotencyKey?: string;
  steps?: R14StageBSteps;
};

export const R14_ALLOWLISTED_READINESS_REASON_CODES: ReadonlySet<string> =
  new Set<SupplyReadinessReasonCode>([
    "DRIVER_LICENSE_MISSING",
    "DRIVER_LICENSE_EXPIRED",
    "DRIVER_REGISTRATION_MISSING",
    "DRIVER_REGISTRATION_EXPIRED",
    "VEHICLE_DOCUMENT_MISSING",
    "INSURANCE_MISSING",
    "INSURANCE_EXPIRED",
    "CONTRACT_MISSING",
    "CONTRACT_INACTIVE",
    "DRIVER_REGISTRY_MISSING",
    "VEHICLE_REGISTRY_MISSING",
    "DRIVER_AFFILIATION_MISSING",
    "VEHICLE_AFFILIATION_MISSING",
    "SERVICE_PRODUCT_NOT_SUPPORTED",
    "TRAINING_REQUIRED",
    "FLEET_PARTNER_INACTIVE",
    "MANUALLY_SUSPENDED",
  ]);

export type R14ReadinessObservation = Readonly<{
  phase: "stage-a" | "stage-b-pre-renewal" | "stage-b-post-renewal";
  subjectType: "driver" | "vehicle";
  subjectId: string;
  code: string;
}>;

export function formatR14AllowlistedReadinessCode(
  readiness: ObjectData,
): string {
  const state =
    readiness.state === "ready" ||
    readiness.state === "not_ready" ||
    readiness.state === "suspended"
      ? readiness.state
      : "unknown";
  if (!Array.isArray(readiness.reasonCodes)) {
    return `${state}:INVALID`;
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  let sawUnallowlisted = false;
  for (const raw of readiness.reasonCodes) {
    if (
      typeof raw === "string" &&
      R14_ALLOWLISTED_READINESS_REASON_CODES.has(raw)
    ) {
      if (!seen.has(raw)) {
        seen.add(raw);
        parts.push(raw);
      }
    } else {
      sawUnallowlisted = true;
    }
  }
  if (sawUnallowlisted) {
    parts.push("UNALLOWLISTED");
  }
  return `${state}:${parts.length > 0 ? parts.join(",") : "NONE"}`;
}

export function assertR14DriverFleetAffiliationUniqueActive(
  affiliationList: ObjectData,
  expected: Readonly<{
    driverId: string;
    fleetPartnerId: string;
    asOf: string;
  }>,
): ObjectData {
  const asOfMs = Date.parse(expected.asOf);
  requireFact(
    SAFE_ID_RE.test(expected.driverId) &&
      SAFE_ID_RE.test(expected.fleetPartnerId) &&
      Number.isFinite(asOfMs),
    "r14-stage-a:driver-affiliation-expected-invalid",
  );
  const items = records(
    affiliationList.items,
    "r14-stage-a:driver-affiliation-list-invalid",
  );
  const activeMatches = items.filter((item) => {
    if (
      item.driverId !== expected.driverId ||
      item.fleetPartnerId !== expected.fleetPartnerId
    ) {
      return false;
    }
    if (typeof item.effectiveFrom !== "string") {
      return false;
    }
    const effectiveFromMs = Date.parse(item.effectiveFrom);
    if (!Number.isFinite(effectiveFromMs) || effectiveFromMs > asOfMs) {
      return false;
    }
    if (item.effectiveUntil == null) {
      return true;
    }
    if (typeof item.effectiveUntil !== "string") {
      return false;
    }
    const effectiveUntilMs = Date.parse(item.effectiveUntil);
    return Number.isFinite(effectiveUntilMs) && effectiveUntilMs >= asOfMs;
  });
  requireFact(
    activeMatches.length > 0,
    "r14-stage-a:driver-affiliation-missing",
  );
  requireFact(
    activeMatches.length === 1,
    "r14-stage-a:driver-affiliation-duplicate",
  );
  const affiliation = activeMatches[0];
  requireFact(
    affiliation !== undefined &&
      typeof affiliation.affiliationId === "string" &&
      SAFE_ID_RE.test(affiliation.affiliationId) &&
      (affiliation.affiliationType === "contracted_under" ||
        affiliation.affiliationType === "managed_by"),
    "r14-stage-a:driver-affiliation-shape-invalid",
  );
  return affiliation;
}

const ALLOWED_EXPIRED_DRIVER_READINESS_REASONS = new Set([
  "DRIVER_LICENSE_EXPIRED",
  "DRIVER_REGISTRATION_EXPIRED",
]);
const ALLOWED_EXPIRED_VEHICLE_REGISTRY_REASONS: ReadonlySet<string> =
  new Set<SupplyDispatchBlockReason>(["contract_expired", "insurance_expired"]);
const ALLOWED_EXPIRED_VEHICLE_READINESS_REASONS = new Set([
  "INSURANCE_EXPIRED",
  "CONTRACT_INACTIVE",
  "VEHICLE_DOCUMENT_MISSING",
]);
const REUSABLE_DISPATCH_JOB_STATUSES = new Set([
  "matching",
  "reserved",
  "queued",
]);
const REUSABLE_ORDER_STATUSES = new Set([
  "created",
  "ready_for_dispatch",
  "preassigned",
  "redispatch_required",
]);

export const R14_ALLOWLISTED_ORDER_STATUSES: ReadonlySet<string> =
  new Set<OwnedOrderStatus>([
    "created",
    "recording_pending",
    "ready_for_dispatch",
    "preassigned",
    "assigned",
    "driver_accepted",
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
    "proof_pending",
    "completed",
    "cancelled",
    "redispatch_required",
    "dispatch_failed",
    "dispatch_timeout",
    "no_supply",
    "delayed_queue",
    "exception_hold",
  ]);

export const R14_ALLOWLISTED_DISPATCH_JOB_STATUSES: ReadonlySet<string> =
  new Set<DispatchJobStatus>([
    "matching",
    "reserved",
    "queued",
    "assigned",
    "failed",
    "timed_out",
    "no_supply",
    "redispatch_required",
    "closed",
  ]);

export const R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES: ReadonlySet<string> =
  new Set<DispatchJobStatus>([
    "matching",
    "reserved",
    "queued",
    "assigned",
    "redispatch_required",
  ]);

export const R14_ALLOWLISTED_DISPATCH_FAILURE_REASONS: ReadonlySet<string> =
  new Set<
    | ExceptionHoldReasonCode
    | RedispatchReasonCode
    | "matching_timeout"
    | "acceptance_timeout"
    | "no_eligible_candidate"
    | "reservation_conflicts_exhausted"
  >([
    "no_eligible_supply",
    "confirmation_window_expired",
    "driver_rejected_in_window",
    "manual_escalation",
    "operator_redispatch",
    "driver_rejected",
    "dispatch_timeout",
    "no_supply_available",
    "vehicle_became_unavailable",
    "customer_request",
    "system_redispatch",
    "matching_timeout",
    "acceptance_timeout",
    "no_eligible_candidate",
    "reservation_conflicts_exhausted",
  ]);

export type R14DispatchRecoveryReasonCode = Extract<
  RedispatchReasonCode,
  "no_supply_available" | "dispatch_timeout"
>;

export type R14DispatchExceptionHoldSummary = Readonly<{
  reasonCode: string | null;
  dispatchJobId: string | null;
  hasResolution: boolean;
  hasOverrideRequest: boolean;
}>;

export type R14ReleaseExceptionHoldCommand = Readonly<{
  orderId: string;
  resolution: "release_to_dispatch";
  reason: string;
  traceId: string;
}>;

export type R14ReleaseExceptionHoldReceipt = Readonly<{
  orderId: string;
  status: string;
  reservationHoldStatus?: string | null;
}>;

export type R14ReopenDispatchCommand = Readonly<{
  orderId: string;
  mode: "auto";
  idempotencyKey: string;
}>;

export type R14ReopenDispatchReceipt = Readonly<{
  dispatchJobId: string;
  status: string;
  orderId?: string;
}>;

export type R14DispatchJobState = Readonly<{
  orderStatus: string;
  jobStatus: string;
  orderId?: string;
  dispatchJobId?: string;
  jobOrderId?: string;
  lastDispatchFailureReason?: string | null;
  reservationHoldStatus?: string | null;
  exceptionHold?: R14DispatchExceptionHoldSummary | null;
  dispatchAttemptCount?: number;
  otherOpenJobIds?: readonly string[];
}>;

export type R14RedispatchCommand = Readonly<{
  orderId: string;
  previousDispatchJobId: string;
  reasonCode: R14DispatchRecoveryReasonCode;
  reasonNote: string;
  expectedAssignmentVersion: 0;
  idempotencyKey: string;
}>;

export type R14RedispatchReceipt = Readonly<{
  dispatchJobId: string;
  status: string;
  orderId?: string;
}>;

export type R14DispatchStateObservation = Readonly<{
  phase:
    | "stage-b-pre-renewal-initial"
    | "stage-b-post-renewal-before-rebind"
    | "stage-b-post-heartbeat-recheck"
    | "stage-b-post-reopen-readback"
    | "stage-b-post-redispatch-readback";
  orderId: string;
  dispatchJobId: string;
  code: string;
  action:
    | "observed"
    | "reused"
    | "release-and-dispatch-required"
    | "released-and-dispatched"
    | "redispatch-required"
    | "redispatched"
    | "rejected";
}>;

export type R14DispatchStateClassification =
  | Readonly<{ decision: "reuse" }>
  | Readonly<{
      decision: "release_and_dispatch";
      reasonCode: "no_eligible_supply";
    }>
  | Readonly<{
      decision: "redispatch";
      reasonCode: R14DispatchRecoveryReasonCode;
    }>
  | Readonly<{
      decision: "reject";
      stage:
        | "r14-stage-b:dispatch-state-scope-mismatch"
        | "r14-stage-b:dispatch-order-exception-hold"
        | "r14-stage-b:dispatch-state-conflict"
        | "r14-stage-b:dispatch-job-or-order-unknown-status"
        | "r14-stage-b:dispatch-job-or-order-terminal-before-assign";
    }>;

const REDISPATCH_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{3,255}$/;

export function resolveR14DispatchFailureReason(
  state: R14DispatchJobState,
): string | null {
  const isHold =
    state.orderStatus === "exception_hold" ||
    state.reservationHoldStatus === "exception_hold";
  if (
    isHold &&
    state.exceptionHold &&
    state.exceptionHold.reasonCode !== null &&
    state.exceptionHold.reasonCode !== undefined &&
    state.exceptionHold.reasonCode !== ""
  ) {
    return state.exceptionHold.reasonCode;
  }
  if (
    state.lastDispatchFailureReason !== null &&
    state.lastDispatchFailureReason !== undefined &&
    state.lastDispatchFailureReason !== ""
  ) {
    return state.lastDispatchFailureReason;
  }
  return null;
}

export function formatR14AllowlistedDispatchFailureReason(
  reason: unknown,
): string {
  if (reason === null || reason === undefined || reason === "") {
    return "NONE";
  }
  if (
    typeof reason === "string" &&
    R14_ALLOWLISTED_DISPATCH_FAILURE_REASONS.has(reason)
  ) {
    return reason;
  }
  return "UNALLOWLISTED";
}

export function formatR14AllowlistedDispatchStateCode(
  state: R14DispatchJobState,
): string {
  const safeOrder = R14_ALLOWLISTED_ORDER_STATUSES.has(state.orderStatus)
    ? state.orderStatus
    : "UNALLOWLISTED";
  const safeJob = R14_ALLOWLISTED_DISPATCH_JOB_STATUSES.has(state.jobStatus)
    ? state.jobStatus
    : "UNALLOWLISTED";
  const safeReason = formatR14AllowlistedDispatchFailureReason(
    resolveR14DispatchFailureReason(state),
  );
  const parts = [
    `order=${safeOrder}`,
    `job=${safeJob}`,
    `reason=${safeReason}`,
  ];
  if (state.reservationHoldStatus === "exception_hold") {
    parts.push("hold=exception_hold");
  }
  if (
    Array.isArray(state.otherOpenJobIds) &&
    state.otherOpenJobIds.length > 0
  ) {
    parts.push("conflict=other_open_job");
  }
  return parts.join("|");
}

export function classifyR14DispatchState(
  state: R14DispatchJobState,
  expected: Readonly<{ orderId: string; dispatchJobId: string }>,
): R14DispatchStateClassification {
  if (
    (state.orderId !== undefined && state.orderId !== expected.orderId) ||
    (state.dispatchJobId !== undefined &&
      state.dispatchJobId !== expected.dispatchJobId) ||
    (state.jobOrderId !== undefined && state.jobOrderId !== expected.orderId)
  ) {
    return {
      decision: "reject",
      stage: "r14-stage-b:dispatch-state-scope-mismatch",
    };
  }
  if (
    state.otherOpenJobIds !== undefined &&
    (!Array.isArray(state.otherOpenJobIds) || state.otherOpenJobIds.length > 0)
  ) {
    return {
      decision: "reject",
      stage: "r14-stage-b:dispatch-state-conflict",
    };
  }
  if (
    state.orderStatus === "exception_hold" ||
    state.reservationHoldStatus === "exception_hold"
  ) {
    const hold = state.exceptionHold;
    if (
      state.orderStatus === "exception_hold" &&
      state.reservationHoldStatus === "exception_hold" &&
      state.jobStatus === "failed" &&
      hold !== null &&
      hold !== undefined &&
      hold.reasonCode === "no_eligible_supply" &&
      hold.dispatchJobId === expected.dispatchJobId &&
      hold.hasResolution === false &&
      hold.hasOverrideRequest === false
    ) {
      return {
        decision: "release_and_dispatch",
        reasonCode: "no_eligible_supply",
      };
    }
    return {
      decision: "reject",
      stage: "r14-stage-b:dispatch-order-exception-hold",
    };
  }
  if (
    !R14_ALLOWLISTED_ORDER_STATUSES.has(state.orderStatus) ||
    !R14_ALLOWLISTED_DISPATCH_JOB_STATUSES.has(state.jobStatus)
  ) {
    return {
      decision: "reject",
      stage: "r14-stage-b:dispatch-job-or-order-unknown-status",
    };
  }
  if (
    REUSABLE_DISPATCH_JOB_STATUSES.has(state.jobStatus) &&
    REUSABLE_ORDER_STATUSES.has(state.orderStatus)
  ) {
    return { decision: "reuse" };
  }
  if (
    state.jobStatus === "no_supply" &&
    (state.orderStatus === "delayed_queue" || state.orderStatus === "no_supply")
  ) {
    return { decision: "redispatch", reasonCode: "no_supply_available" };
  }
  if (
    state.jobStatus === "timed_out" &&
    state.orderStatus === "dispatch_timeout"
  ) {
    return { decision: "redispatch", reasonCode: "dispatch_timeout" };
  }
  return {
    decision: "reject",
    stage: "r14-stage-b:dispatch-job-or-order-terminal-before-assign",
  };
}

export function assertR14StageAReadinessReady(
  driverReadiness: ObjectData,
  vehicleReadiness: ObjectData,
  expected: Readonly<{ driverId: string; vehicleId: string }>,
  options?: Readonly<{
    onReadinessObserved?: (observation: R14ReadinessObservation) => void;
  }>,
): void {
  options?.onReadinessObserved?.({
    phase: "stage-a",
    subjectType: "driver",
    subjectId: expected.driverId,
    code: formatR14AllowlistedReadinessCode(driverReadiness),
  });
  options?.onReadinessObserved?.({
    phase: "stage-a",
    subjectType: "vehicle",
    subjectId: expected.vehicleId,
    code: formatR14AllowlistedReadinessCode(vehicleReadiness),
  });
  const driverReasons = Array.isArray(driverReadiness.reasonCodes)
    ? driverReadiness.reasonCodes.map((r) => String(r))
    : ["invalid"];
  requireFact(
    driverReadiness.subjectId === expected.driverId &&
      driverReadiness.state === "ready" &&
      driverReasons.length === 0,
    "r14-stage-a:driver-readiness-not-ready",
  );
  const vehicleReasons = Array.isArray(vehicleReadiness.reasonCodes)
    ? vehicleReadiness.reasonCodes.map((r) => String(r))
    : ["invalid"];
  requireFact(
    vehicleReadiness.subjectId === expected.vehicleId &&
      vehicleReadiness.state === "ready" &&
      vehicleReasons.length === 0,
    "r14-stage-a:vehicle-readiness-not-ready",
  );
}

// The API's own rule for ACTIVE_RENEWAL_SUBMISSION_EXISTS.
const ACTIVE_RENEWAL_STATUSES = new Set([
  "draft",
  "submitted",
  "in_review",
  "needs_revision",
]);

/** This subject's renewals of one type, re-checked instead of trusting the query. */
async function readOwnRenewalSubmissions(
  ports: R14StageBPorts,
  submissionType: SupplyRenewalSubmissionType,
  subjectId: string,
): Promise<ObjectData[]> {
  const stage = `r14-stage-b:${submissionType}:existing-renewal-lookup-invalid`;
  requireFact(
    ports.readFleetRenewalSubmissions,
    `r14-stage-b:${submissionType}:existing-renewal-lookup-required`,
  );
  const rows = records(
    await ports.readFleetRenewalSubmissions(submissionType, subjectId),
    stage,
  ).map((row) => object(row.submission, stage));
  const [subjectKey, canonicalKey] =
    submissionType === "profile_correction"
      ? ["subjectDriverId", "canonicalDriverId"]
      : ["subjectVehicleId", "canonicalVehicleId"];
  for (const row of rows)
    requireFact(
      typeof row.submissionId === "string" &&
        SAFE_ID_RE.test(row.submissionId) &&
        row.fleetPartnerId === ports.expected.fleetPartnerId &&
        typeof row.submissionType === "string" &&
        typeof row.status === "string",
      stage,
    );
  return rows.filter(
    (row) =>
      row.submissionType === submissionType &&
      (row[subjectKey!] === subjectId || row[canonicalKey!] === subjectId),
  );
}

/**
 * Read-only look at a draft write whose answer was lost or refused. It never
 * resends, never resumes, and never infers ownership from actorId, revisionNo,
 * or creation audit alone: two runs using the same Fleet actor share those
 * values. Any single active draft observed without run-specific write proof is
 * reported strictly as unattributed so it is never resumed or cleaned up as ours.
 */
async function reconcileUnknownDraftWrite(
  ports: R14StageBPorts,
  submissionType: SupplyRenewalSubmissionType,
  subjectId: string,
): Promise<R14RenewalCustody> {
  try {
    const active = (
      await readOwnRenewalSubmissions(ports, submissionType, subjectId)
    ).filter((row) => ACTIVE_RENEWAL_STATUSES.has(String(row.status)));
    const submissionIds = active.map((row) => String(row.submissionId));
    if (active.length === 0)
      return {
        submissionType,
        code: "WRITE_UNKNOWN_NONE_VISIBLE",
        submissionIds,
      };
    if (active.length > 1)
      return {
        submissionType,
        code: "WRITE_UNKNOWN_MULTIPLE_ACTIVE",
        submissionIds,
      };
    return {
      submissionType,
      code: "WRITE_UNKNOWN_DRAFT_UNATTRIBUTED",
      submissionIds,
    };
  } catch {
    return {
      submissionType,
      code: "WRITE_UNKNOWN_LOOKUP_FAILED",
      submissionIds: [],
    };
  }
}

export async function runR14StageBRenewalLifecycle(
  ports: R14StageBPorts,
): Promise<R14StageBProjection> {
  const steps = ports.steps ?? new R14StageBSteps(() => undefined);
  const custody = new Map<SupplyRenewalSubmissionType, R14RenewalCustody>();
  try {
    const projection = await executeR14StageBRenewalLifecycle(
      ports,
      steps,
      custody,
    );
    steps.finish();
    return projection;
  } catch (error) {
    steps.stop(error, custody.values());
    throw error;
  }
}

async function executeR14StageBRenewalLifecycle(
  ports: R14StageBPorts,
  steps: R14StageBSteps,
  custody: Map<SupplyRenewalSubmissionType, R14RenewalCustody>,
): Promise<R14StageBProjection> {
  const { expected, target, fleetRole, adminRole } = ports;
  validateR14StageATarget(target, expected);
  requireFact(
    DATE_ONLY_RE.test(ports.renewedEffectiveFrom) &&
      DATE_ONLY_RE.test(ports.renewedEffectiveUntil) &&
      ports.renewedEffectiveFrom <= expected.currentUtcDate &&
      ports.renewedEffectiveUntil > expected.currentUtcDate,
    "r14-stage-b:renewed-effective-dates-invalid",
  );

  // 1. Verify Fleet and Platform Admin sessions and distinct actors.
  steps.enter("session-authority");
  verifyR14FleetSession(await ports.readFleetSession(), fleetRole);
  verifyR14AdminSession(
    await ports.readAdminBrowserSession(),
    adminRole,
    fleetRole.actorId,
  );

  // 2. Restore administrative work state without authenticating the expired Driver.
  steps.enter("driver-available");
  await ports.restoreDriverAvailable(target.driverId);

  // 3. Revalidate prior submissions, live renewal targets, Registry expiry, and Readiness holds.
  steps.enter("pre-renewal-readback");
  const [
    priorDriverSubDetail,
    priorVehicleSubDetail,
    renewalTargets,
    driverBefore,
    vehicleBefore,
    contractsBefore,
    policiesBefore,
    driverReadinessBefore,
    vehicleReadinessBefore,
  ] = await Promise.all([
    ports.readFleetSubmission(target.driverSubmissionId),
    ports.readFleetSubmission(target.vehicleSubmissionId),
    ports.readRenewalTargets(),
    ports.readRegistryDriver(target.driverId),
    ports.readRegistryVehicle(target.vehicleId),
    ports.readRegistryContracts(target.vehicleId),
    ports.readRegistryPolicies(target.vehicleId),
    ports.readDriverReadiness(target.driverId),
    ports.readVehicleReadiness(target.vehicleId),
  ]);

  const priorDriverSub = object(priorDriverSubDetail.submission);
  const priorVehicleSub = object(priorVehicleSubDetail.submission);
  requireFact(
    priorDriverSub.submissionId === target.driverSubmissionId &&
      priorDriverSub.fleetPartnerId === expected.fleetPartnerId &&
      priorDriverSub.status === "approved" &&
      priorDriverSub.canonicalDriverId === target.driverId &&
      priorVehicleSub.submissionId === target.vehicleSubmissionId &&
      priorVehicleSub.fleetPartnerId === expected.fleetPartnerId &&
      priorVehicleSub.status === "approved" &&
      priorVehicleSub.canonicalVehicleId === target.vehicleId &&
      priorVehicleSub.canonicalContractId === target.canonicalContractId &&
      priorVehicleSub.canonicalPolicyId === target.canonicalPolicyId,
    "r14-stage-b:prior-approved-submissions-mismatch",
  );

  requireFact(
    renewalTargets.fleetPartnerId === expected.fleetPartnerId,
    "r14-stage-b:renewal-targets-fleet-mismatch",
  );
  const targetDriverItem = records(renewalTargets.drivers).find(
    (d) => d.driverId === target.driverId,
  );
  const targetVehicleItem = records(renewalTargets.vehicles).find(
    (v) => v.vehicleId === target.vehicleId,
  );
  requireFact(
    targetDriverItem !== undefined &&
      targetDriverItem.fleetPartnerId === expected.fleetPartnerId &&
      targetDriverItem.ready === false &&
      targetVehicleItem !== undefined &&
      targetVehicleItem.fleetPartnerId === expected.fleetPartnerId &&
      targetVehicleItem.plateNo === target.plateNo &&
      targetVehicleItem.ready === false,
    "r14-stage-b:live-renewal-targets-missing-own-pair",
  );

  const driverBlockedBefore = Array.isArray(
    driverBefore.eligibilityBlockedReasons,
  )
    ? driverBefore.eligibilityBlockedReasons.map((r) => String(r))
    : [];
  requireFact(
    driverBefore.driverId === target.driverId &&
      driverBefore.workState === "available" &&
      driverBefore.lifecycleStatus === "active" &&
      driverBefore.licensesValid === false &&
      driverBefore.dispatchEligible === false &&
      driverBlockedBefore.length === 1 &&
      driverBlockedBefore[0] === "licenses_invalid",
    "r14-stage-b:driver-pre-renewal-registry-state-invalid",
  );

  const vehicleLifecycleBefore = object(vehicleBefore.supplyLifecycle);
  const vehicleDispatchBefore = object(vehicleLifecycleBefore.dispatch);
  const vehicleContractBefore = object(vehicleLifecycleBefore.contract);
  const vehicleInsuranceBefore = object(vehicleLifecycleBefore.insurance);
  const vehicleOffboardingBefore = object(vehicleLifecycleBefore.offboarding);
  const vehicleBlockedBefore = Array.isArray(
    vehicleDispatchBefore.blockedReasons,
  )
    ? vehicleDispatchBefore.blockedReasons.map((r) => String(r))
    : [];
  requireFact(
    vehicleBefore.vehicleId === target.vehicleId &&
      vehicleBefore.plateNo === target.plateNo &&
      vehicleBefore.exclusivityApproved === true &&
      vehicleBefore.insuranceStatus === "expired" &&
      vehicleContractBefore.lifecycleStatus === "expired" &&
      vehicleInsuranceBefore.lifecycleStatus === "expired" &&
      vehicleOffboardingBefore.status === "none" &&
      vehicleDispatchBefore.eligible === false &&
      vehicleBlockedBefore.includes("insurance_expired") &&
      vehicleBlockedBefore.includes("contract_expired") &&
      vehicleBlockedBefore.every((r) =>
        ALLOWED_EXPIRED_VEHICLE_REGISTRY_REASONS.has(r),
      ),
    "r14-stage-b:vehicle-pre-renewal-registry-state-invalid",
  );

  const priorContractBefore = contractsBefore.find(
    (c) => c.contractId === target.canonicalContractId,
  );
  const priorPolicyBefore = policiesBefore.find(
    (p) => p.policyId === target.canonicalPolicyId,
  );
  requireFact(
    priorContractBefore !== undefined &&
      priorContractBefore.vehicleId === target.vehicleId &&
      priorContractBefore.sourceSubmissionId === target.vehicleSubmissionId &&
      priorContractBefore.endAt === target.contractEndAt &&
      priorContractBefore.supersededByContractId == null &&
      priorPolicyBefore !== undefined &&
      priorPolicyBefore.vehicleId === target.vehicleId &&
      priorPolicyBefore.sourceSubmissionId === target.vehicleSubmissionId &&
      priorPolicyBefore.endAt === target.policyEndAt &&
      priorPolicyBefore.supersededByPolicyId == null,
    "r14-stage-b:prior-contract-or-policy-provenance-mismatch",
  );

  // Read CURRENT persisted affiliation rows through the same fleet-scoped
  // renewal-target API used by the UI. Creation audit is not row-existence
  // evidence. Fail closed on absent, revoked, ambiguous or unrelated history.
  const priorAffiliations = Array.isArray(targetVehicleItem.affiliations)
    ? records(targetVehicleItem.affiliations)
    : [];
  const priorAffiliation = priorAffiliations[0];
  const basisFacts = target.documents.filter(
    (d) => d.documentType === "fleet_participation_contract",
  );
  const basisFact = basisFacts[0];
  const basisDocuments = records(priorVehicleSubDetail.documents).filter(
    (d) =>
      d.documentType === "fleet_participation_contract" ||
      d.documentType === "vehicle_management_contract" ||
      d.documentType === "driver_management_contract",
  );
  const basisDocument = basisDocuments[0];
  const provenExpiredAffiliation = Boolean(
    priorAffiliations.length === 1 &&
    priorAffiliation &&
    typeof priorAffiliation.affiliationId === "string" &&
    SAFE_ID_RE.test(priorAffiliation.affiliationId) &&
    priorAffiliation.vehicleId === target.vehicleId &&
    priorAffiliation.fleetPartnerId === expected.fleetPartnerId &&
    priorAffiliation.sourceSubmissionId === target.vehicleSubmissionId &&
    priorAffiliation.status === "active" &&
    priorAffiliation.affiliationType === "contracted_under" &&
    basisFacts.length === 1 &&
    basisDocuments.length === 1 &&
    basisFact &&
    basisDocument &&
    basisDocument.documentId === basisFact.documentId &&
    basisDocument.documentType === "fleet_participation_contract" &&
    basisDocument.fleetPartnerId === expected.fleetPartnerId &&
    basisDocument.submissionId === target.vehicleSubmissionId &&
    basisDocument.reviewStatus === "approved" &&
    basisDocument.checksumSha256 === basisFact.sha256 &&
    basisDocument.fileSize === basisFact.bytes &&
    basisDocument.effectiveFrom === basisFact.effectiveFrom &&
    basisDocument.effectiveUntil === target.approvedUtcDate &&
    priorAffiliation.effectiveFrom ===
      `${basisFact.effectiveFrom}T00:00:00.000Z` &&
    priorAffiliation.effectiveUntil === target.contractEndAt &&
    String(priorAffiliation.effectiveFrom) <=
      target.approvals.vehicle.approvedAt &&
    target.contractEndAt < `${expected.currentUtcDate}T00:00:00.000Z` &&
    priorContractBefore?.partnerId === expected.fleetPartnerId &&
    priorContractBefore.partnerType === "fleet_partner" &&
    priorContractBefore.contractType === "fleet_participation_contract" &&
    priorContractBefore.startAt === priorAffiliation.effectiveFrom &&
    priorContractBefore.status === "active" &&
    priorContractBefore.lifecycleStatus === "expired",
  );
  requireFact(
    provenExpiredAffiliation && priorAffiliation && basisFact,
    "r14-stage-b:vehicle-affiliation-expiry-provenance-invalid",
  );

  ports.onReadinessObserved?.({
    phase: "stage-b-pre-renewal",
    subjectType: "driver",
    subjectId: target.driverId,
    code: formatR14AllowlistedReadinessCode(driverReadinessBefore),
  });
  ports.onReadinessObserved?.({
    phase: "stage-b-pre-renewal",
    subjectType: "vehicle",
    subjectId: target.vehicleId,
    code: formatR14AllowlistedReadinessCode(vehicleReadinessBefore),
  });
  const driverReadinessReasonsBefore = Array.isArray(
    driverReadinessBefore.reasonCodes,
  )
    ? driverReadinessBefore.reasonCodes.map((r) => String(r))
    : [];
  const vehicleReadinessReasonsBefore = Array.isArray(
    vehicleReadinessBefore.reasonCodes,
  )
    ? vehicleReadinessBefore.reasonCodes.map((r) => String(r))
    : [];
  requireFact(
    driverReadinessBefore.subjectId === target.driverId &&
      driverReadinessBefore.state === "not_ready" &&
      driverReadinessReasonsBefore.includes("DRIVER_LICENSE_EXPIRED") &&
      driverReadinessReasonsBefore.includes("DRIVER_REGISTRATION_EXPIRED") &&
      driverReadinessReasonsBefore.every((r) =>
        ALLOWED_EXPIRED_DRIVER_READINESS_REASONS.has(r),
      ),
    "r14-stage-b:driver-pre-renewal-readiness-reasons-invalid",
  );
  requireFact(
    vehicleReadinessBefore.subjectId === target.vehicleId &&
      vehicleReadinessBefore.state === "not_ready" &&
      vehicleReadinessReasonsBefore.includes("INSURANCE_EXPIRED") &&
      vehicleReadinessReasonsBefore.includes("CONTRACT_INACTIVE") &&
      vehicleReadinessReasonsBefore.every(
        (r) =>
          ALLOWED_EXPIRED_VEHICLE_READINESS_REASONS.has(r) ||
          (r === "VEHICLE_AFFILIATION_MISSING" && provenExpiredAffiliation),
      ),
    "r14-stage-b:vehicle-pre-renewal-readiness-reasons-invalid",
  );

  // 4. Negative dispatch control: expired pair must be absent from normal candidates.
  steps.enter("pre-renewal-candidates");
  const preCandidates = await ports.readPreRenewalCandidates();
  const expiredCandidateMatch = preCandidates.find(
    (c) => c.driverId === target.driverId || c.vehicleId === target.vehicleId,
  );
  requireFact(
    expiredCandidateMatch === undefined,
    "r14-stage-b:expired-pair-present-in-pre-renewal-candidates",
  );

  // Registration is expected to refuse this exact expired subject. A generic
  // 403 (or transport/runtime failure) cannot stand in for expiry evidence.
  steps.enter("expired-driver-refusal");
  const authRefusal = await ports.probeExpiredDriverAuth(target.driverId);
  const authError = object(object(authRefusal.data).error);
  const authDetails = object(authError.details);
  const authReasons = authDetails.eligibilityBlockedReasons;
  requireFact(
    authRefusal.status === 403 &&
      authRefusal.headers.get("x-drts-candidate-sha") === expected.runtimeSha &&
      authError.code === "DRIVER_CERT_INVALID" &&
      authDetails.driverId === target.driverId &&
      authDetails.lifecycleStatus === "active" &&
      Array.isArray(authReasons) &&
      authReasons.length === 1 &&
      authReasons[0] === "licenses_invalid",
    "r14-stage-b:expired-driver-auth-refusal-invalid",
  );

  const observeAndClassifyDispatchState = (
    phase: R14DispatchStateObservation["phase"],
    dispatchJobId: string,
    state: R14DispatchJobState,
    actionOverride?: R14DispatchStateObservation["action"],
  ) => {
    const code = formatR14AllowlistedDispatchStateCode(state);
    const classification = classifyR14DispatchState(state, {
      orderId: ports.orderId,
      dispatchJobId,
    });
    const action: R14DispatchStateObservation["action"] =
      actionOverride ??
      (classification.decision === "reuse"
        ? phase === "stage-b-pre-renewal-initial"
          ? "observed"
          : "reused"
        : classification.decision === "release_and_dispatch"
          ? phase === "stage-b-pre-renewal-initial"
            ? "observed"
            : "release-and-dispatch-required"
          : classification.decision === "redispatch"
            ? phase === "stage-b-pre-renewal-initial"
              ? "observed"
              : "redispatch-required"
            : "rejected");
    ports.onDispatchStateObserved?.({
      phase,
      orderId: ports.orderId,
      dispatchJobId,
      code,
      action,
    });
    return { code, classification };
  };

  // 4b. Optionally observe initial dispatch state before any renewal writes.
  if (ports.readInitialDispatchState) {
    steps.enter("initial-dispatch-state");
    const initialDispatchState = await ports.readInitialDispatchState(
      ports.orderId,
      ports.dispatchJobId,
    );
    const initialObserved = observeAndClassifyDispatchState(
      "stage-b-pre-renewal-initial",
      ports.dispatchJobId,
      initialDispatchState,
    );
    if (initialObserved.classification.decision === "reject") {
      throw new JourneyFailure(
        initialObserved.classification.stage,
        undefined,
        initialObserved.code,
      );
    }
  }

  // 5. Execute three distinct typed renewals via Fleet UI -> Platform Admin UI.
  const seenSubmissionIds = new Set<string>([
    target.driverSubmissionId,
    target.vehicleSubmissionId,
  ]);

  const executeSingleTypedRenewal = async (
    submissionType: SupplyRenewalSubmissionType,
    subjectId: string,
    requiredDocTypes: readonly SupplyDocumentType[],
  ): Promise<R14TypedRenewalSubmissionSummary> => {
    const scope = { submissionType };
    const retain = (
      code: R14RenewalCustodyCode,
      ...submissionIds: readonly string[]
    ) => custody.set(submissionType, { submissionType, code, submissionIds });

    steps.enter("renewal-form-ready", scope);
    await ports.openFleetRenewalNew(submissionType, subjectId, target.plateNo);

    // This lifecycle creates one renewal per type, so one that is already active
    // was not started here. Stop before the write and keep its ID.
    steps.enter("existing-draft-check", scope);
    const existing = await readOwnRenewalSubmissions(
      ports,
      submissionType,
      subjectId,
    );
    const active = existing.filter((row) =>
      ACTIVE_RENEWAL_STATUSES.has(String(row.status)),
    );
    if (active.length > 0)
      retain(
        "EXISTING_ACTIVE_RENEWAL",
        ...active.map((row) => String(row.submissionId)),
      );
    requireFact(
      active.length === 0,
      `r14-stage-b:${submissionType}:existing-active-renewal-unattributed`,
    );
    // An idempotent replay can answer with an older, already closed draft.
    for (const row of existing) seenSubmissionIds.add(String(row.submissionId));

    steps.enter("draft-create", scope);
    let createdReceipt: R14UiPostReceipt;
    try {
      createdReceipt = await ports.createFleetRenewalDraft(
        submissionType,
        subjectId,
      );
    } catch (error) {
      if (steps.hasFailed("draft-request", scope)) retain("DRAFT_NOT_SENT");
      else
        custody.set(
          submissionType,
          await reconcileUnknownDraftWrite(ports, submissionType, subjectId),
        );
      throw error;
    }
    const rawSub =
      createdReceipt.data.submission &&
      typeof createdReceipt.data.submission === "object"
        ? (createdReceipt.data.submission as Record<string, unknown>)
        : undefined;
    const maybeSubmissionId =
      typeof rawSub?.submissionId === "string" &&
      SAFE_ID_RE.test(rawSub.submissionId)
        ? rawSub.submissionId
        : undefined;
    if (createdReceipt.idempotentReplay === true) {
      retain(
        "REPLAYED_DRAFT_UNATTRIBUTED",
        ...(maybeSubmissionId ? [maybeSubmissionId] : []),
      );
      steps.note({
        status: createdReceipt.status,
        ...(maybeSubmissionId ? { submissionId: maybeSubmissionId } : {}),
      });
      throw new JourneyFailure(
        `r14-stage-b:${submissionType}:draft-create-idempotent-replay-unattributed`,
        createdReceipt.status,
      );
    }
    if (
      createdReceipt.idempotentReplay !== undefined &&
      createdReceipt.idempotentReplay !== false
    ) {
      retain(
        "ACKNOWLEDGED_UNVERIFIED",
        ...(maybeSubmissionId ? [maybeSubmissionId] : []),
      );
      throw new JourneyFailure(
        `r14-stage-b:${submissionType}:draft-create-replay-header-invalid`,
        createdReceipt.status,
      );
    }
    retain("ACKNOWLEDGED_UNVERIFIED");
    const createdSub = object(createdReceipt.data.submission);
    const submissionId = text(
      createdSub.submissionId,
      `r14-stage-b:${submissionType}:submissionId`,
    );
    retain("ACKNOWLEDGED_UNVERIFIED", submissionId);
    requireFact(
      SAFE_ID_RE.test(submissionId) &&
        !seenSubmissionIds.has(submissionId) &&
        createdSub.submissionType === submissionType &&
        createdSub.fleetPartnerId === expected.fleetPartnerId &&
        createdSub.status === "draft",
      `r14-stage-b:${submissionType}:draft-creation-invalid`,
    );
    if (submissionType === "profile_correction") {
      requireFact(
        createdSub.subjectDriverId === target.driverId &&
          createdSub.canonicalDriverId === target.driverId,
        "r14-stage-b:profile_correction:target-driver-mismatch",
      );
    } else {
      requireFact(
        createdSub.subjectVehicleId === target.vehicleId &&
          createdSub.canonicalVehicleId === target.vehicleId &&
          object(createdReceipt.data.vehicleDraft).plateNo === target.plateNo,
        `r14-stage-b:${submissionType}:target-vehicle-mismatch`,
      );
    }
    seenSubmissionIds.add(submissionId);
    retain("ACKNOWLEDGED_DRAFT", submissionId);
    steps.note({ status: createdReceipt.status, submissionId });

    let currentRevisionNo = integer(
      createdSub.revisionNo,
      `r14-stage-b:${submissionType}:initialRevisionNo`,
    );
    const uploadedDocs: R14StageADocumentFact[] = [];

    for (const documentType of requiredDocTypes) {
      steps.enter("document-upload", { submissionType, documentType });
      const confirmReceipt = await ports.uploadFleetRenewalDocument({
        submissionId,
        submissionType,
        documentType,
        expectedRevisionNo: currentRevisionNo,
        effectiveFrom: ports.renewedEffectiveFrom,
        effectiveUntil: ports.renewedEffectiveUntil,
      });
      requireFact(
        confirmReceipt.body.expectedRevisionNo === currentRevisionNo &&
          confirmReceipt.body.documentType === documentType &&
          confirmReceipt.body.effectiveFrom === ports.renewedEffectiveFrom &&
          confirmReceipt.body.effectiveUntil === ports.renewedEffectiveUntil,
        `r14-stage-b:${submissionType}:${documentType}:confirm-body-mismatch`,
      );
      const docRecord = confirmReceipt.data;
      const documentId = text(
        docRecord.documentId,
        `r14-stage-b:${submissionType}:${documentType}:documentId`,
      );
      const checksumSha256 = text(
        docRecord.checksumSha256,
        `r14-stage-b:${submissionType}:${documentType}:checksumSha256`,
      );
      const fileSize = integer(
        docRecord.fileSize,
        `r14-stage-b:${submissionType}:${documentType}:fileSize`,
      );
      requireFact(
        docRecord.submissionId === submissionId &&
          docRecord.documentType === documentType &&
          docRecord.effectiveFrom === ports.renewedEffectiveFrom &&
          docRecord.effectiveUntil === ports.renewedEffectiveUntil &&
          SHA64_RE.test(checksumSha256) &&
          fileSize > 0,
        `r14-stage-b:${submissionType}:${documentType}:confirm-receipt-invalid`,
      );

      steps.note({ status: confirmReceipt.status, submissionId, documentId });
      steps.enter("document-readback", { submissionType, documentType });
      const downloadProof = await ports.readbackFleetDocument(
        submissionId,
        documentId,
      );
      requireFact(
        downloadProof.scanState === "clean" &&
          downloadProof.sha256 === checksumSha256 &&
          downloadProof.readbackSha256 === checksumSha256 &&
          downloadProof.bytes === fileSize,
        `r14-stage-b:${submissionType}:${documentType}:readback-digest-mismatch`,
      );

      const afterUploadDetail = await ports.readFleetSubmission(submissionId);
      const afterUploadSub = object(afterUploadDetail.submission);
      const nextRevisionNo = integer(afterUploadSub.revisionNo);
      requireFact(
        afterUploadSub.submissionId === submissionId &&
          nextRevisionNo > currentRevisionNo &&
          records(afterUploadDetail.documents).some(
            (d) =>
              d.documentId === documentId &&
              d.documentType === documentType &&
              d.checksumSha256 === checksumSha256,
          ),
        `r14-stage-b:${submissionType}:${documentType}:detail-revision-readback-invalid`,
      );
      currentRevisionNo = nextRevisionNo;
      steps.note({ submissionId, documentId });

      uploadedDocs.push({
        documentId,
        submissionId,
        documentType,
        effectiveFrom: ports.renewedEffectiveFrom,
        effectiveUntil: ports.renewedEffectiveUntil,
        sha256: checksumSha256,
        readbackSha256: downloadProof.readbackSha256,
        scanState: "clean",
        bytes: fileSize,
        reviewStatus: "approved",
      });
    }

    steps.enter("submission-submit", scope);
    const submitReceipt = await ports.submitFleetRenewal(
      submissionId,
      currentRevisionNo,
    );
    requireFact(
      submitReceipt.body.expectedRevisionNo === currentRevisionNo,
      `r14-stage-b:${submissionType}:submit-expected-revision-mismatch`,
    );
    const submittedSub = object(submitReceipt.data.submission);
    const submittedRevisionNo = integer(submittedSub.revisionNo);
    requireFact(
      submittedSub.submissionId === submissionId &&
        submittedSub.status === "submitted" &&
        submittedSub.submittedBy === fleetRole.actorId &&
        submittedRevisionNo > currentRevisionNo,
      `r14-stage-b:${submissionType}:submit-receipt-invalid`,
    );

    retain("ACKNOWLEDGED_SUBMITTED", submissionId);
    steps.note({ status: submitReceipt.status, submissionId });

    steps.enter("review-page-ready", scope);
    await ports.openAdminSupplyReview(submissionId);
    steps.enter("review-start", scope);
    const startReceipt = await ports.startAdminSupplyReview(
      submissionId,
      submittedRevisionNo,
    );
    requireFact(
      startReceipt.body.expectedRevisionNo === submittedRevisionNo,
      `r14-stage-b:${submissionType}:start-review-expected-revision-mismatch`,
    );
    const inReviewSub = startReceipt.data.submission
      ? object(startReceipt.data.submission)
      : startReceipt.data;
    const inReviewRevisionNo = integer(inReviewSub.revisionNo);
    requireFact(
      inReviewSub.submissionId === submissionId &&
        inReviewSub.status === "in_review" &&
        inReviewSub.reviewStartedBy === adminRole.principalId &&
        inReviewRevisionNo > submittedRevisionNo,
      `r14-stage-b:${submissionType}:start-review-receipt-invalid`,
    );

    retain("ACKNOWLEDGED_IN_REVIEW", submissionId);
    steps.note({ status: startReceipt.status, submissionId });

    steps.enter("review-approve", scope);
    const approveReceipt = await ports.approveAdminSupplyReview(
      submissionId,
      inReviewRevisionNo,
    );
    requireFact(
      approveReceipt.body.expectedRevisionNo === inReviewRevisionNo,
      `r14-stage-b:${submissionType}:approve-expected-revision-mismatch`,
    );
    const approvedSub = approveReceipt.data.submission
      ? object(approveReceipt.data.submission)
      : approveReceipt.data;
    const finalRevisionNo = integer(approvedSub.revisionNo);
    requireFact(
      approvedSub.submissionId === submissionId &&
        approvedSub.status === "approved" &&
        approvedSub.submittedBy === fleetRole.actorId &&
        approvedSub.reviewedBy === adminRole.principalId &&
        approvedSub.reviewedBy !== approvedSub.submittedBy &&
        finalRevisionNo > inReviewRevisionNo,
      `r14-stage-b:${submissionType}:approve-receipt-invalid`,
    );

    retain("ACKNOWLEDGED_APPROVED", submissionId);
    steps.note({ status: approveReceipt.status, submissionId });

    steps.enter("approval-readback", scope);
    const [finalDetail, audits] = await Promise.all([
      ports.readFleetSubmission(submissionId),
      ports.readAudit(submissionId),
    ]);
    const finalSub = object(finalDetail.submission);
    const reviewEvents = records(finalDetail.reviewEvents);
    const finalDocs = records(finalDetail.documents);
    requireFact(
      finalSub.submissionId === submissionId &&
        finalSub.status === "approved" &&
        finalSub.submittedBy === fleetRole.actorId &&
        finalSub.reviewedBy === adminRole.principalId &&
        finalSub.revisionNo === finalRevisionNo &&
        reviewEvents.some(
          (e) => e.eventType === "submitted" && e.actorId === fleetRole.actorId,
        ) &&
        reviewEvents.some(
          (e) =>
            e.eventType === "review_started" &&
            e.actorId === adminRole.principalId,
        ) &&
        reviewEvents.some(
          (e) =>
            e.eventType === "approved" && e.actorId === adminRole.principalId,
        ) &&
        uploadedDocs.every((u) =>
          finalDocs.some(
            (d) =>
              d.documentId === u.documentId && d.reviewStatus === "approved",
          ),
        ) &&
        audits.some((a) => a.resourceId === submissionId),
      `r14-stage-b:${submissionType}:canonical-approval-readback-invalid`,
    );
    retain("APPROVED_VERIFIED", submissionId);
    steps.note({ submissionId });

    return {
      submissionType,
      submissionId,
      subjectId,
      submittedBy: fleetRole.actorId,
      reviewStartedBy: adminRole.principalId,
      reviewedBy: adminRole.principalId,
      approvedAt: text(finalSub.reviewedAt ?? finalSub.updatedAt),
      finalRevisionNo,
      createRequestId: createdReceipt.requestId,
      submitRequestId: submitReceipt.requestId,
      startReviewRequestId: startReceipt.requestId,
      approveRequestId: approveReceipt.requestId,
      documents: uploadedDocs,
    };
  };

  const profileCorrection = await executeSingleTypedRenewal(
    "profile_correction",
    target.driverId,
    R14_DRIVER_DOC_TYPES,
  );
  const contractUpdate = await executeSingleTypedRenewal(
    "contract_update",
    target.vehicleId,
    ["fleet_participation_contract", "vehicle_registration"],
  );
  const insuranceUpdate = await executeSingleTypedRenewal(
    "insurance_update",
    target.vehicleId,
    ["insurance_policy"],
  );

  // 6. Verify post-renewal canonical history, supersession, and cleared holds.
  steps.enter("post-renewal-readback");
  const [
    driverAfter,
    vehicleAfter,
    contractsAfter,
    policiesAfter,
    driverReadinessAfter,
    vehicleReadinessAfter,
    contractSubAfter,
    insuranceSubAfter,
    renewalTargetsAfter,
  ] = await Promise.all([
    ports.readRegistryDriver(target.driverId),
    ports.readRegistryVehicle(target.vehicleId),
    ports.readRegistryContracts(target.vehicleId),
    ports.readRegistryPolicies(target.vehicleId),
    ports.readDriverReadiness(target.driverId),
    ports.readVehicleReadiness(target.vehicleId),
    ports.readFleetSubmission(contractUpdate.submissionId),
    ports.readFleetSubmission(insuranceUpdate.submissionId),
    ports.readRenewalTargets(),
  ]);

  const renewedContractId = text(
    object(contractSubAfter.submission).canonicalContractId,
    "r14-stage-b:renewedContractId",
  );
  const renewedPolicyId = text(
    object(insuranceSubAfter.submission).canonicalPolicyId,
    "r14-stage-b:renewedPolicyId",
  );
  requireFact(
    renewedContractId !== target.canonicalContractId &&
      renewedPolicyId !== target.canonicalPolicyId,
    "r14-stage-b:renewed-contract-or-policy-id-not-rotated",
  );

  const expectedRenewedEndIso = `${ports.renewedEffectiveUntil}T23:59:59.000Z`;
  const vehicleTargetAfter = records(renewalTargetsAfter.vehicles).find(
    (v) =>
      v.vehicleId === target.vehicleId &&
      v.fleetPartnerId === expected.fleetPartnerId,
  );
  const affiliationsAfter = records(
    vehicleTargetAfter?.affiliations,
    "r14-stage-b:renewed-affiliation-provenance-invalid",
  );
  const renewedAffiliations = affiliationsAfter.filter(
    (a) => a.sourceSubmissionId === contractUpdate.submissionId,
  );
  const renewedAffiliation = renewedAffiliations[0];
  requireFact(
    renewalTargetsAfter.fleetPartnerId === expected.fleetPartnerId &&
      affiliationsAfter.filter(
        (a) =>
          a.affiliationId === priorAffiliation.affiliationId &&
          a.sourceSubmissionId === target.vehicleSubmissionId &&
          a.vehicleId === target.vehicleId &&
          a.fleetPartnerId === expected.fleetPartnerId &&
          a.affiliationType === priorAffiliation.affiliationType &&
          a.status === priorAffiliation.status &&
          a.effectiveFrom === priorAffiliation.effectiveFrom &&
          a.effectiveUntil === priorAffiliation.effectiveUntil,
      ).length === 1 &&
      renewedAffiliations.length === 1 &&
      renewedAffiliation &&
      typeof renewedAffiliation.affiliationId === "string" &&
      SAFE_ID_RE.test(renewedAffiliation.affiliationId) &&
      renewedAffiliation.affiliationId !== priorAffiliation.affiliationId &&
      renewedAffiliation.vehicleId === target.vehicleId &&
      renewedAffiliation.fleetPartnerId === expected.fleetPartnerId &&
      renewedAffiliation.status === "active" &&
      renewedAffiliation.affiliationType === "contracted_under" &&
      renewedAffiliation.effectiveFrom ===
        `${ports.renewedEffectiveFrom}T00:00:00.000Z` &&
      renewedAffiliation.effectiveUntil === expectedRenewedEndIso &&
      affiliationsAfter.filter(
        (a) =>
          a.status === "active" &&
          String(a.effectiveFrom) <=
            `${expected.currentUtcDate}T00:00:00.000Z` &&
          (a.effectiveUntil == null ||
            String(a.effectiveUntil) >=
              `${expected.currentUtcDate}T00:00:00.000Z`),
      ).length === 1,
    "r14-stage-b:renewed-affiliation-provenance-invalid",
  );
  const priorContractAfter = contractsAfter.find(
    (c) => c.contractId === target.canonicalContractId,
  );
  const newContractAfter = contractsAfter.find(
    (c) => c.contractId === renewedContractId,
  );
  requireFact(
    priorContractAfter !== undefined &&
      priorContractAfter.sourceSubmissionId === target.vehicleSubmissionId &&
      priorContractAfter.supersededByContractId === renewedContractId &&
      typeof priorContractAfter.supersededAt === "string" &&
      priorContractAfter.supersededAt.length > 0 &&
      newContractAfter !== undefined &&
      newContractAfter.vehicleId === target.vehicleId &&
      newContractAfter.sourceSubmissionId === contractUpdate.submissionId &&
      newContractAfter.status === "active" &&
      newContractAfter.lifecycleStatus === "active" &&
      newContractAfter.endAt === expectedRenewedEndIso &&
      newContractAfter.supersededByContractId == null,
    "r14-stage-b:contract-supersession-history-invalid",
  );

  const priorPolicyAfter = policiesAfter.find(
    (p) => p.policyId === target.canonicalPolicyId,
  );
  const newPolicyAfter = policiesAfter.find(
    (p) => p.policyId === renewedPolicyId,
  );
  requireFact(
    priorPolicyAfter !== undefined &&
      priorPolicyAfter.sourceSubmissionId === target.vehicleSubmissionId &&
      priorPolicyAfter.supersededByPolicyId === renewedPolicyId &&
      typeof priorPolicyAfter.supersededAt === "string" &&
      priorPolicyAfter.supersededAt.length > 0 &&
      newPolicyAfter !== undefined &&
      newPolicyAfter.vehicleId === target.vehicleId &&
      newPolicyAfter.sourceSubmissionId === insuranceUpdate.submissionId &&
      newPolicyAfter.status === "active" &&
      newPolicyAfter.lifecycleStatus === "active" &&
      newPolicyAfter.endAt === expectedRenewedEndIso &&
      newPolicyAfter.supersededByPolicyId == null,
    "r14-stage-b:policy-supersession-history-invalid",
  );

  const driverBlockedAfter = Array.isArray(
    driverAfter.eligibilityBlockedReasons,
  )
    ? driverAfter.eligibilityBlockedReasons
    : ["invalid"];
  requireFact(
    driverAfter.driverId === target.driverId &&
      driverAfter.workState === "available" &&
      driverAfter.lifecycleStatus === "active" &&
      driverAfter.licensesValid === true &&
      driverAfter.dispatchEligible === true &&
      driverAfter.professionalDriverLicenseExpiry ===
        ports.renewedEffectiveUntil &&
      driverAfter.taxiDriverRegistrationExpiry ===
        ports.renewedEffectiveUntil &&
      driverBlockedAfter.length === 0,
    "r14-stage-b:driver-post-renewal-registry-state-invalid",
  );

  const vehicleLifecycleAfter = object(vehicleAfter.supplyLifecycle);
  const vehicleDispatchAfter = object(vehicleLifecycleAfter.dispatch);
  const vehicleBlockedAfter = Array.isArray(vehicleDispatchAfter.blockedReasons)
    ? vehicleDispatchAfter.blockedReasons
    : ["invalid"];
  requireFact(
    vehicleAfter.vehicleId === target.vehicleId &&
      vehicleAfter.plateNo === target.plateNo &&
      vehicleAfter.dispatchableFlag === true &&
      vehicleAfter.exclusivityApproved === true &&
      vehicleAfter.insuranceStatus === "valid" &&
      object(vehicleLifecycleAfter.contract).lifecycleStatus === "active" &&
      object(vehicleLifecycleAfter.insurance).lifecycleStatus === "active" &&
      vehicleDispatchAfter.eligible === true &&
      vehicleBlockedAfter.length === 0,
    "r14-stage-b:vehicle-post-renewal-registry-state-invalid",
  );

  ports.onReadinessObserved?.({
    phase: "stage-b-post-renewal",
    subjectType: "driver",
    subjectId: target.driverId,
    code: formatR14AllowlistedReadinessCode(driverReadinessAfter),
  });
  ports.onReadinessObserved?.({
    phase: "stage-b-post-renewal",
    subjectType: "vehicle",
    subjectId: target.vehicleId,
    code: formatR14AllowlistedReadinessCode(vehicleReadinessAfter),
  });
  const driverReadinessReasonsAfter = Array.isArray(
    driverReadinessAfter.reasonCodes,
  )
    ? driverReadinessAfter.reasonCodes
    : ["invalid"];
  const vehicleReadinessReasonsAfter = Array.isArray(
    vehicleReadinessAfter.reasonCodes,
  )
    ? vehicleReadinessAfter.reasonCodes
    : ["invalid"];
  requireFact(
    driverReadinessAfter.subjectId === target.driverId &&
      driverReadinessAfter.state === "ready" &&
      driverReadinessReasonsAfter.length === 0 &&
      vehicleReadinessAfter.subjectId === target.vehicleId &&
      vehicleReadinessAfter.state === "ready" &&
      vehicleReadinessReasonsAfter.length === 0,
    "r14-stage-b:post-renewal-readiness-holds-remained",
  );

  // 7. Verify dispatch job state before rebinding Driver (fail closed on terminal/conflict/scope/unknown).
  steps.enter("dispatch-state-readback");
  const preRebindState = await ports.readDispatchJobState(
    ports.orderId,
    ports.dispatchJobId,
  );
  const preRebindObserved = observeAndClassifyDispatchState(
    "stage-b-post-renewal-before-rebind",
    ports.dispatchJobId,
    preRebindState,
  );
  if (preRebindObserved.classification.decision === "reject") {
    throw new JourneyFailure(
      preRebindObserved.classification.stage,
      undefined,
      preRebindObserved.code,
    );
  }

  // Restore Driver authority and location only after all canonical renewals
  // and readiness checks. Candidates and assignment need the fresh heartbeat.
  steps.enter("driver-session-restore");
  await ports.rebindDriverSession(target.driverId);
  steps.enter("driver-heartbeat");
  await ports.sendInitialDriverHeartbeat();

  // Re-read dispatch state after rebind + heartbeat; reuse valid jobs directly,
  // release + reopen a recoverable reservation no_eligible_supply hold, or
  // recover provably recoverable realtime no_supply/timed_out states via one
  // formal same-order redispatch.
  steps.enter("dispatch-state-recheck");
  const postHeartbeatState = await ports.readDispatchJobState(
    ports.orderId,
    ports.dispatchJobId,
  );
  const postHeartbeatObserved = observeAndClassifyDispatchState(
    "stage-b-post-heartbeat-recheck",
    ports.dispatchJobId,
    postHeartbeatState,
  );
  if (postHeartbeatObserved.classification.decision === "reject") {
    throw new JourneyFailure(
      postHeartbeatObserved.classification.stage,
      undefined,
      postHeartbeatObserved.code,
    );
  }

  let activeDispatchJobId = ports.dispatchJobId;
  let effectiveDispatchState = postHeartbeatState;
  let dispatchRecoveryAction:
    | "reused"
    | "exception_hold_released"
    | "redispatched" = "reused";
  let redispatchReasonCode: R14DispatchRecoveryReasonCode | null = null;
  const preRecoveryOrderStatus = postHeartbeatState.orderStatus;
  const preRecoveryJobStatus = postHeartbeatState.jobStatus;
  const preRecoveryFailureReason = formatR14AllowlistedDispatchFailureReason(
    resolveR14DispatchFailureReason(postHeartbeatState),
  );

  if (
    postHeartbeatObserved.classification.decision === "release_and_dispatch"
  ) {
    steps.enter("dispatch-hold-release");
    requireFact(
      ports.releaseOrderExceptionHold,
      "r14-stage-b:release-exception-hold-port-required",
    );
    const traceId =
      ports.exceptionHoldReleaseTraceId?.trim() ||
      `${ports.target.nonce}-r14-stage-b-release-hold`;
    requireFact(
      REDISPATCH_IDEMPOTENCY_KEY_RE.test(traceId),
      "r14-stage-b:release-exception-hold-trace-id-invalid",
    );
    const released = await ports.releaseOrderExceptionHold({
      orderId: ports.orderId,
      resolution: "release_to_dispatch",
      reason: "Own synthetic pair renewed; return the same order to dispatch",
      traceId,
    });
    const releasedObject = object(
      released,
      "r14-stage-b:exception-hold-release-invalid",
    );
    requireFact(
      releasedObject.orderId === ports.orderId &&
        releasedObject.status === "ready_for_dispatch" &&
        (releasedObject.reservationHoldStatus === undefined ||
          releasedObject.reservationHoldStatus !== "exception_hold"),
      "r14-stage-b:exception-hold-release-invalid",
    );

    steps.enter("dispatch-reopen");
    requireFact(
      ports.reopenOrderDispatch,
      "r14-stage-b:reopen-dispatch-port-required",
    );
    const reopenKey =
      ports.reopenDispatchIdempotencyKey?.trim() ||
      `${ports.target.nonce}-r14-stage-b-dispatch-after-renewal`;
    requireFact(
      REDISPATCH_IDEMPOTENCY_KEY_RE.test(reopenKey),
      "r14-stage-b:reopen-dispatch-idempotency-key-invalid",
    );
    const reopened = await ports.reopenOrderDispatch({
      orderId: ports.orderId,
      mode: "auto",
      idempotencyKey: reopenKey,
    });
    const reopenedObject = object(
      reopened,
      "r14-stage-b:reopen-dispatch-response-invalid",
    );
    const newDispatchJobId = text(
      reopenedObject.dispatchJobId,
      "r14-stage-b:reopen-dispatch-new-job-id-invalid",
    );
    requireFact(
      SAFE_ID_RE.test(newDispatchJobId) &&
        newDispatchJobId !== ports.dispatchJobId,
      "r14-stage-b:reopen-dispatch-new-job-id-invalid",
    );
    if (reopenedObject.orderId !== undefined) {
      requireFact(
        reopenedObject.orderId === ports.orderId,
        "r14-stage-b:reopen-dispatch-order-mismatch",
      );
    }
    requireFact(
      typeof reopenedObject.status === "string" &&
        R14_ALLOWLISTED_DISPATCH_JOB_STATUSES.has(reopenedObject.status),
      "r14-stage-b:reopen-dispatch-response-status-invalid",
    );

    steps.enter("dispatch-reopen-check");
    const afterReopenState = await ports.readDispatchJobState(
      ports.orderId,
      newDispatchJobId,
    );
    const afterReopenClass = classifyR14DispatchState(afterReopenState, {
      orderId: ports.orderId,
      dispatchJobId: newDispatchJobId,
    });
    const afterReopenObserved = observeAndClassifyDispatchState(
      "stage-b-post-reopen-readback",
      newDispatchJobId,
      afterReopenState,
      afterReopenClass.decision === "reuse"
        ? "released-and-dispatched"
        : "rejected",
    );
    if (afterReopenObserved.classification.decision !== "reuse") {
      throw new JourneyFailure(
        afterReopenObserved.classification.decision === "reject"
          ? afterReopenObserved.classification.stage
          : "r14-stage-b:reopened-dispatch-not-reusable",
        undefined,
        afterReopenObserved.code,
      );
    }
    activeDispatchJobId = newDispatchJobId;
    effectiveDispatchState = afterReopenState;
    dispatchRecoveryAction = "exception_hold_released";
    redispatchReasonCode = null;
  } else if (postHeartbeatObserved.classification.decision === "redispatch") {
    const recoveryReason = postHeartbeatObserved.classification.reasonCode;
    steps.enter("dispatch-redispatch");
    requireFact(ports.redispatchOrder, "r14-stage-b:redispatch-port-required");
    const idempotencyKey =
      ports.redispatchIdempotencyKey?.trim() ||
      `${ports.target.nonce}-r14-stage-b-redispatch`;
    requireFact(
      REDISPATCH_IDEMPOTENCY_KEY_RE.test(idempotencyKey),
      "r14-stage-b:redispatch-idempotency-key-invalid",
    );
    const redispatched = await ports.redispatchOrder({
      orderId: ports.orderId,
      previousDispatchJobId: ports.dispatchJobId,
      reasonCode: recoveryReason,
      reasonNote: `R14 Stage B post-renewal recovery (${recoveryReason})`,
      expectedAssignmentVersion: 0,
      idempotencyKey,
    });
    const redispatchedObject = object(
      redispatched,
      "r14-stage-b:redispatch-response-invalid",
    );
    const newDispatchJobId = text(
      redispatchedObject.dispatchJobId,
      "r14-stage-b:redispatch-new-job-id-invalid",
    );
    requireFact(
      SAFE_ID_RE.test(newDispatchJobId) &&
        newDispatchJobId !== ports.dispatchJobId,
      "r14-stage-b:redispatch-new-job-id-invalid",
    );
    if (redispatchedObject.orderId !== undefined) {
      requireFact(
        redispatchedObject.orderId === ports.orderId,
        "r14-stage-b:redispatch-order-mismatch",
      );
    }
    requireFact(
      typeof redispatchedObject.status === "string" &&
        R14_ALLOWLISTED_DISPATCH_JOB_STATUSES.has(redispatchedObject.status),
      "r14-stage-b:redispatch-response-status-invalid",
    );

    steps.enter("dispatch-redispatch-check");
    const afterRedispatchState = await ports.readDispatchJobState(
      ports.orderId,
      newDispatchJobId,
    );
    const afterRedispatchClass = classifyR14DispatchState(
      afterRedispatchState,
      { orderId: ports.orderId, dispatchJobId: newDispatchJobId },
    );
    const afterRedispatchObserved = observeAndClassifyDispatchState(
      "stage-b-post-redispatch-readback",
      newDispatchJobId,
      afterRedispatchState,
      afterRedispatchClass.decision === "reuse" ? "redispatched" : "rejected",
    );
    if (afterRedispatchObserved.classification.decision !== "reuse") {
      throw new JourneyFailure(
        afterRedispatchObserved.classification.decision === "reject"
          ? afterRedispatchObserved.classification.stage
          : "r14-stage-b:redispatched-job-not-reusable",
        undefined,
        afterRedispatchObserved.code,
      );
    }
    activeDispatchJobId = newDispatchJobId;
    effectiveDispatchState = afterRedispatchState;
    dispatchRecoveryAction = "redispatched";
    redispatchReasonCode = recoveryReason;
  }

  steps.enter("post-renewal-candidates");
  const postCandidates =
    await ports.readPostRenewalCandidates(activeDispatchJobId);
  const renewedOwnCandidate = postCandidates.find(
    (c) => c.driverId === target.driverId && c.vehicleId === target.vehicleId,
  );
  requireFact(
    renewedOwnCandidate !== undefined,
    "r14-stage-b:renewed-pair-missing-from-normal-candidates",
  );
  assertOwnPair(renewedOwnCandidate, {
    driverId: target.driverId,
    vehicleId: target.vehicleId,
  });

  const projection: R14StageBProjection = {
    schema: R14_STAGE_B_SCHEMA,
    stage: "stageB",
    repository: R14_REPOSITORY,
    definitionSha: expected.definitionSha,
    runtimeSha: expected.runtimeSha,
    evaluatedUtcDate: expected.currentUtcDate,
    sourceRunId: ports.officialArtifact.runId,
    sourceArtifactId: ports.officialArtifact.artifactId,
    sourceArchiveSha256: ports.officialArtifact.archiveSha256,
    sourceJourneyEvidenceSha256: ports.officialArtifact.journeyEvidenceSha256,
    fleetPartnerId: expected.fleetPartnerId,
    tenantId: expected.tenantId,
    driverId: target.driverId,
    vehicleId: target.vehicleId,
    plateNo: target.plateNo,
    priorDriverSubmissionId: target.driverSubmissionId,
    priorVehicleSubmissionId: target.vehicleSubmissionId,
    priorContractId: target.canonicalContractId,
    priorPolicyId: target.canonicalPolicyId,
    renewedContractId,
    renewedPolicyId,
    renewedEffectiveFrom: ports.renewedEffectiveFrom,
    renewedEffectiveUntil: ports.renewedEffectiveUntil,
    preRenewalSetup: {
      driverWorkState: "available",
      driverLicensesValid: false,
      driverDispatchEligible: false,
      driverBlockedReasons: driverBlockedBefore,
      driverReadinessReasons: driverReadinessReasonsBefore,
      vehicleDispatchEligible: false,
      vehicleInsuranceStatus: "expired",
      vehicleContractStatus: "expired",
      vehicleBlockedReasons: vehicleBlockedBefore,
      vehicleReadinessReasons: vehicleReadinessReasonsBefore,
      expiredAffiliationId: String(priorAffiliation.affiliationId),
      affiliationSourceSubmissionId: target.vehicleSubmissionId,
      affiliationBasisDocumentId: basisFact.documentId,
      absentFromNormalDispatchCandidates: true,
      driverAuthRefusal: "DRIVER_CERT_INVALID",
      dispatchJobId: ports.dispatchJobId,
      orderId: ports.orderId,
    },
    renewals: {
      profileCorrection,
      contractUpdate,
      insuranceUpdate,
    },
    postRenewalVerification: {
      sameCanonicalDriverId: true,
      sameCanonicalVehicleId: true,
      priorContractSupersededBy: renewedContractId,
      priorPolicySupersededBy: renewedPolicyId,
      driverReadinessState: "ready",
      vehicleReadinessState: "ready",
      driverDispatchEligible: true,
      vehicleDispatchEligible: true,
      activeDispatchJobId,
      dispatchRecoveryAction,
      orderStatusBeforeAssign: effectiveDispatchState.orderStatus,
      dispatchJobStatusBeforeAssign: effectiveDispatchState.jobStatus,
      preRecoveryOrderStatus,
      preRecoveryJobStatus,
      preRecoveryFailureReason,
      redispatchReasonCode,
      presentInNormalDispatchCandidates: true,
      driverSessionRestored: true,
      initialHeartbeatAccepted: true,
      renewedAffiliationId: String(renewedAffiliation.affiliationId),
    },
  };
  assertNoSecretMaterial(projection, "r14-stage-b");
  return projection;
}
