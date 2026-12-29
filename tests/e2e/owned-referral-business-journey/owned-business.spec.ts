import {
  PASSENGER_FEE_DISCLOSURE_VERSION,
  PASSENGER_FEE_CONTENT_HASH,
} from "@drts/contracts";
import {
  test,
  expect,
  type BrowserContext,
  type APIRequestContext,
  type Request as PlaywrightRequest,
  type Response as PlaywrightResponse,
  type Route,
  type Page,
} from "@playwright/test";
import { randomUUID } from "node:crypto";
import { displayOrderNo } from "../../../apps/referral-embed-web/lib/order-display";
import { parsePdf } from "../../unit/billing-pdf-chinese-printable-content-20261016/pdf-parser";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  assertSafeOperationalDriverContactFixture,
  getOperationalDocumentFixture,
  prepareOperationalFleetSession,
  operationalRequestHeaders,
  uploadOperationalDocument,
  type PreparedOperationalFleetSession,
} from "../operational-document-upload";
import {
  Evidence,
  NativeTransport,
  JourneyFailure,
  requireFact,
  validateActualReceiptPdfBytes,
  consumeNativeReceiptPdfDownload,
  captureOriginalUiCancellation,
  originalCancellationResponseFacts,
  originalCancellationTerminalFacts,
  waitForOriginalCancellationTerminalUI,
  object,
  text,
  integer,
  records,
  mask,
  hash,
  origin,
  assertBusinessOrderProduct,
  assertOwnPair,
  assertTask,
  assertRatingReplay,
  assertCompletedFare,
  simulationCompletion,
  assertNoForeignActive,
  terminalizeOwnOrder,
  BookingWriteJournal,
  observeOriginalBookingAck,
  settleRoutedOriginalBookingAck,
  originalBookingRouteFailure,
  type BookingAckResponse,
  clickAndSettleOriginalBookingAck,
  OriginalBookingOperation,
  closeOriginalBookingOperation,
  settleOriginalBookingOperation,
  NATIVE_REQUEST_TIMEOUT_MS,
  persistPrivateJson,
  readOwnedReferralCookies,
  adoptReferralSession,
  type ObjectData,
  type Role,
  type CallOptions,
  type CallResult,
  type OriginalCancellationBrowserFacts,
  futureTaipeiReservationIntents,
  verifyOwnedReservationCancellation,
  runOwnedRedispatchToSecond,
} from "./protocol";
import {
  cancellationResults,
  runFourStageOwnedCancellations,
} from "./four-stage-cancellations";
import {
  runDisplayObservations,
  type DisplayObservations,
} from "./display-observations";
import {
  ownedSupplementalArtifactPaths,
  resolveActiveTripScreenOrder,
  runOwnedDailyReportDownloads,
  type DailyReportDownloadsEvidence,
  resolveExpectedCancelledDailyDispatchRecord,
  resolveExpectedDailyDispatchRecord,
  toTaipeiServiceDate,
} from "./daily-report-downloads";
import {
  LOW_RATING_MATRIX_SCOPE,
  lowRatingResults,
  runLowRatingMatrix,
} from "./low-rating-matrix";
import {
  RETAINED_REFERRAL_ORDER,
  recoverRetainedReferralOrder,
} from "./retained-order-recovery";

import {
  parseOriginalUnknownBookingJournal,
  recoverOriginalUnknownBookingAck,
} from "./original-journal-recovery";
import { R08ExistingFull } from "./r08-callcenter";
import {
  captureUiPost,
  installVerifiedRoleRoute,
  readBrowserRoleSession,
  runR04CurrentMonthGovernance,
  type UiPostIntent,
} from "./r04-current-month-governance";
import { runR09OwnComplaintLifecycle } from "./r09-own-complaint-lifecycle";
import {
  runR10OperationsDownloads,
  type R10OperationsDownloadsEvidence,
} from "./r10-operations-downloads";
import {
  RunFinalizer,
  cancellationCleanupNeeded,
  cancellationCleanupPhase,
  completeOwnCancellationCleanup,
  finalizeAfterRunner,
  handoffOwnCancellations,
  type FinalizationResult,
  type FinalizationSummary,
  type StepRunner,
} from "./run-finalization";
import {
  EXACT_SEVEN_RECOVERY_FACTS,
  EXACT_SEVEN_REVOKE_ROUTE,
  EXACT_SEVEN_SOURCE_FACTS,
  cleanExactSevenSupply,
  createExactSevenRecoveryState,
  exactSevenFacts,
  exactSevenOrdersAllTerminal,
  exactSevenSupplyGate,
  parseExactSevenAckManifest,
  precheckExactSevenOrders,
  qualifyExactSevenSecondSupply,
  selectsExactSevenProfile,
  terminalizeExactSevenOrder,
  verifyExactSevenFinalActive,
  type ExactSevenPorts,
} from "./exact-run-recovery";
import type { SupplyDocumentType } from "@drts/contracts";
import {
  R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES,
  R14_PRIOR_TARGET_MANIFEST_PATH,
  R14_SCANNER_COLD_START_BUDGET_MS,
  assertR14DriverFleetAffiliationUniqueActive,
  assertR14StageAReadinessReady,
  buildR14StageAProjection,
  captureR14UiPost,
  clickUploadUntilScannerReady,
  installR14FleetPageRoute,
  observeR14DocumentUpload,
  parseR14PriorTargetManifest,
  runR14StageBRenewalLifecycle,
  R14StageBSteps,
  type R14DispatchStateObservation,
  type R14ExpectedContext,
  type R14PriorTargetManifest,
  type R14ReadinessObservation,
  type R14StageAApprovalFact,
  type R14StageADocumentFact,
  type R14StageAProjection,
  type R14StageAVehicleApprovalFact,
  type R14StageBProjection,
} from "./r14-approved-renewal";

const RECOVERY_ONLY = process.env.OWNED_REFERRAL_RECOVERY_ONLY === "true";
const ENTRY = "yuhe-residence";
const SUBJECT = "referral-demo-yuhe-residence";
const FLEET = "fleet-demo-001";
const TENANT = "10000000-0000-0000-0000-000000000201";
const DIRECTORY = ".artifacts/owned-referral-business-journey";
const supplementalArtifacts = ownedSupplementalArtifactPaths(DIRECTORY);
type SupplementalBookingName =
  keyof typeof supplementalArtifacts.bookingJournals;
const PHOTO =
  "apps/driver-app/android/app/src/main/res/drawable-mdpi/splashscreen_logo.png";
const env = (key: string) => text(process.env[key], `configuration:${key}`);
const now = () => new Date().toISOString();
const todayUtc = () => new Date().toISOString().slice(0, 10);
const future = () =>
  new Date(Date.now() + 366 * 86_400_000).toISOString().slice(0, 10);
const start = () =>
  new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

function closedPdfFailureFacts(error: unknown) {
  let nativeFailureClass = "UNKNOWN";
  let nativeCauseCode = "UNKNOWN";
  try {
    const name = (error as { name?: unknown } | null)?.name;
    if (
      typeof name === "string" &&
      [
        "Error",
        "ReferenceError",
        "TypeError",
        "RangeError",
        "SyntaxError",
        "TimeoutError",
        "AbortError",
      ].includes(name)
    )
      nativeFailureClass = name;
  } catch {
    // Accessor failures remain unknown; no message or stack is inspected.
  }
  try {
    const codes = [
      (error as { code?: unknown } | null)?.code,
      (error as { cause?: { code?: unknown } } | null)?.cause?.code,
    ];
    for (const code of codes) {
      if (
        typeof code === "string" &&
        [
          "ENOENT",
          "EACCES",
          "ECONNRESET",
          "ECONNREFUSED",
          "ETIMEDOUT",
          "ENOTFOUND",
          "EAI_AGAIN",
          "ERR_MODULE_NOT_FOUND",
          "MODULE_NOT_FOUND",
          "ERR_REQUIRE_ASYNC_MODULE",
          "ERR_REQUIRE_ESM",
          "ERR_UNKNOWN_FILE_EXTENSION",
          "ERR_INVALID_ARG_TYPE",
          "ERR_INVALID_ARG_VALUE",
          "ERR_OUT_OF_RANGE",
          "UND_ERR_CONNECT_TIMEOUT",
          "UND_ERR_HEADERS_TIMEOUT",
          "UND_ERR_BODY_TIMEOUT",
          "UND_ERR_SOCKET",
        ].includes(code)
      ) {
        nativeCauseCode = code;
        break;
      }
    }
  } catch {
    // Never serialize an unknown code or a nested cause.
  }
  return { nativeFailureClass, nativeCauseCode };
}

async function cookieHeader(
  context: BrowserContext,
  target: string,
): Promise<string> {
  return (await context.cookies(target))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

type BoundReferralSessionIdentity = Readonly<{
  sessionId: string;
  principalId: string;
  actorId: string;
  actorType: "referral_passenger";
  realm: "partner";
  tenantId: string | null;
  partnerId: string | null;
  expiresAt: string;
}>;

async function revokeOwnReferralSession(ports: {
  bound: BoundReferralSessionIdentity | undefined;
  sessionId: string;
  adminSessionId: string | undefined;
  csrfToken: string;
  txCall: (
    role: Role,
    path: string,
    options?: CallOptions,
  ) => Promise<CallResult>;
  evidence: Evidence;
  now?: () => number;
}): Promise<"self-revoked" | "expired-identity-revoked"> {
  requireFact(
    ports.bound !== undefined && ports.bound.sessionId === ports.sessionId,
    "own-referral-session-bound-identity-required",
  );
  const bound = ports.bound!;
  const selfRevoke = await ports.txCall(
    "referralApi",
    "/api/auth/sessions/revoke",
    {
      method: "POST",
      body: { sessionId: ports.sessionId },
      expected: [200, 201, 401],
    },
  );
  if (selfRevoke.status === 200 || selfRevoke.status === 201) {
    const receipt = object(selfRevoke.data);
    requireFact(
      receipt.revoked === true &&
        receipt.sessionId === ports.sessionId &&
        receipt.status === "revoked",
      "own-referral-self-revoke-receipt-required",
    );
    const inactive = await ports.txCall("referralApi", "/api/auth/session", {
      expected: [200, 401],
    });
    requireFact(
      inactive.status === 401 || object(inactive.data).active === false,
      "own Referral session inactive after self-revocation",
    );
    return "self-revoked";
  }

  // Never treat 401 as cleanup success. Confirm exact bound identity and
  // server-side expiry through canonical identity inventory, then formally
  // revoke the session and verify the bearer token is inactive.
  const errObj =
    selfRevoke.data && typeof selfRevoke.data === "object"
      ? object(selfRevoke.data).error
      : null;
  const errCode =
    errObj && typeof errObj === "object" ? object(errObj).code : undefined;
  requireFact(
    errCode === "JWT_INVALID" || errCode === "SESSION_EXPIRED",
    "own-referral-401-requires-expired-jwt-code",
  );
  requireFact(
    Boolean(ports.adminSessionId),
    "own-referral-401-requires-active-admin-authority",
  );
  const inventory = await ports.txCall(
    "api",
    `/api/identity/sessions?principalId=${encodeURIComponent(bound.principalId)}&realm=partner&includeRevoked=true`,
    { expected: [200] },
  );
  const matches = records(inventory.data).filter(
    (item) => item.sessionId === ports.sessionId,
  );
  requireFact(
    matches.length === 1,
    "own-referral-session-inventory-exact-match-required",
  );
  const record = matches[0]!;
  requireFact(
    record.sessionId === bound.sessionId &&
      record.principalId === bound.principalId &&
      record.actorId === bound.actorId &&
      record.actorType === "referral_passenger" &&
      record.realm === "partner" &&
      (bound.tenantId === null || record.tenantId === bound.tenantId) &&
      (bound.partnerId === null || record.partnerId === bound.partnerId),
    "own-referral-session-inventory-identity-binding",
  );
  // GET /api/identity/sessions hydrates pg timestamptz columns as Date, which
  // SnakeCaseInterceptor.deepToSnakeCase serializes as {}. Confirm expiry
  // using the authoritative ISO expiresAt recorded from GET /api/auth/session
  // at bind time compared against the API Date header, while inventory still
  // verifies the unique row, exact identity binding, and active/expired status.
  const boundExpiresAtMs = Date.parse(
    text(bound.expiresAt, "own-referral-session-bound-expiry-required"),
  );
  requireFact(
    Number.isFinite(boundExpiresAtMs),
    "own-referral-session-valid-expiry-timestamp",
  );
  const serverDateHeader = inventory.headers.get("date");
  const serverDateMs = serverDateHeader ? Date.parse(serverDateHeader) : NaN;
  const authoritativeNowMs = Number.isFinite(serverDateMs)
    ? serverDateMs + 1_000
    : (ports.now ?? Date.now)();
  requireFact(
    record.status === "expired" ||
      (record.status === "active" && boundExpiresAtMs <= authoritativeNowMs),
    "own-referral-401-unconfirmed-not-expired",
  );
  const revokedRes = await ports.txCall(
    "api",
    `/api/identity/sessions/${encodeURIComponent(ports.sessionId)}/revoke`,
    {
      method: "POST",
      headers: { "x-csrf-token": ports.csrfToken },
      body: { reason: "owned_journey_referral_session_expired_cleanup" },
      expected: [200, 201],
    },
  );
  const revokedBody = object(revokedRes.data);
  const revokedSession = object(revokedBody.session);
  requireFact(
    revokedBody.revoked === true &&
      revokedBody.sessionId === ports.sessionId &&
      revokedSession.sessionId === bound.sessionId &&
      revokedSession.principalId === bound.principalId &&
      revokedSession.actorId === bound.actorId &&
      revokedSession.actorType === "referral_passenger" &&
      revokedSession.realm === "partner" &&
      (bound.tenantId === null || revokedSession.tenantId === bound.tenantId) &&
      (bound.partnerId === null ||
        revokedSession.partnerId === bound.partnerId) &&
      revokedSession.status === "revoked",
    "own-referral-expired-session-revocation-receipt",
  );
  const inactive = await ports.txCall("referralApi", "/api/auth/session", {
    expected: [200, 401],
  });
  requireFact(
    inactive.status === 401 || object(inactive.data).active === false,
    "own Referral session inactive after expired-session revocation",
  );
  ports.evidence.record({
    stage: "own-Referral-session-expiry-confirmed-and-revoked",
    result: "observed",
  });
  return "expired-identity-revoked";
}

function readCancellationWindowSnapshot(value: unknown): ObjectData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const snapshot = value as ObjectData;
  if (
    typeof snapshot.canCancel !== "boolean" ||
    typeof snapshot.asOf !== "string" ||
    !Number.isFinite(Date.parse(snapshot.asOf))
  )
    return null;
  if (
    snapshot.cancelableUntil !== null &&
    (typeof snapshot.cancelableUntil !== "string" ||
      !Number.isFinite(Date.parse(snapshot.cancelableUntil)))
  )
    return null;
  return snapshot;
}

const journeyName = RECOVERY_ONLY
  ? "recovery-only original retained Referral order; no full business journey completion claim"
  : "owned synthetic business ride uses the public Demo identity through completion, TXT and no-contact CRM";

// Set only while the single journey owns live state. The afterEach backstop
// finalizes when the runner timeout abandons the body before its finally ran.
let activeFinalizer: RunFinalizer | undefined;
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  const finalizer = activeFinalizer;
  activeFinalizer = undefined;
  await finalizeAfterRunner(finalizer, testInfo.status ?? "failed");
});

test(journeyName, async ({ browser, request }) => {
  requireFact(
    process.env.OWNED_REFERRAL_HOSTED_OPT_IN === "true" &&
      process.env.GITHUB_ACTIONS === "true",
    "hosted explicit opt-in required",
  );
  const definition = env("OWNED_TEST_CODE_SHA");
  requireFact(
    /^[a-f0-9]{40}$/.test(definition),
    "immutable test-code SHA required",
  );
  const runtime = env("EXPECTED_RUNTIME_SHA");
  // FULL 40689200536's seven acknowledged own orders: selected only by the
  // existing expected runtime under the recovery-only flag. The hosted loader's
  // verified manifest must match the compiled profile before any request.
  const exactSeven =
    RECOVERY_ONLY && selectsExactSevenProfile(runtime)
      ? parseExactSevenAckManifest(
          await readFile(`${DIRECTORY}/${EXACT_SEVEN_SOURCE_FACTS}`).catch(
            () => {
              throw new JourneyFailure("exact-seven:source-manifest-required");
            },
          ),
          runtime,
        )
      : undefined;
  const exactSevenState = exactSeven
    ? createExactSevenRecoveryState()
    : undefined;
  let exactSevenPorts: ExactSevenPorts | undefined;
  const origins = {
    api: origin(env("DRTS_OPERATIONAL_API_URL")),
    admin: origin(env("DRTS_OPERATIONAL_PLATFORM_ADMIN_URL")),
    ops: origin(env("OWNED_OPS_ORIGIN")),
    fleet: origin(env("DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL")),
    referral: origin(env("OWNED_REFERRAL_ORIGIN")),
  };
  const apiInvocation = env("OWNED_API_ID_TOKEN");
  const invocation = {
    api: apiInvocation,
    admin: env("DRTS_OPERATIONAL_PLATFORM_ADMIN_ID_TOKEN"),
    ops: env("OWNED_OPS_ID_TOKEN"),
    fleet: env("DRTS_DEV_FLEET_PARTNER_PORTAL_ID_TOKEN"),
  };
  Object.values(invocation).forEach(mask);
  const evidence = new Evidence();
  const uiMutationAttempts: Array<
    UiPostIntent & {
      action: string;
      role: "admin" | "ops" | "fleet";
      subjectId: string;
      custody: "durable-before-forward";
    }
  > = [];
  const nonce = `owned-referral-${process.env.GITHUB_RUN_ID}-${randomUUID()}`;
  const phone = `090000${String(process.env.GITHUB_RUN_ID).slice(-4).padStart(4, "0")}`;
  // Closures below are only invoked after registration before the main try.
  const finalizer = new RunFinalizer({
    definitionSha: definition,
    runtimeSha: runtime,
    nonce,
    checkpointFile: `${DIRECTORY}/cancellations/run-finalization-facts.json`,
    persist: persistPrivateJson,
    custody: () => ({
      r08: r08Run?.snapshot(),
      orders: [
        {
          slot: "main",
          orderId,
          journalState: bookingState.journal?.current?.state,
          bodySha256: bookingState.journal?.current?.bodySha256,
          journalFile: bookingState.journal?.current
            ? `${DIRECTORY}/booking-write-journal.json`
            : undefined,
          ownerTerminal: RECOVERY_ONLY
            ? recoveryResolved
            : completed || mainCleanupTerminal,
          ownerRecovery: bookingState.journal?.current?.recovery,
        },
        ...cancellations.map((stage) => ({
          slot: stage.stage,
          orderId: stage.orderId,
          journalState: stage.journalState,
          journalFile: stage.journalState
            ? `${DIRECTORY}/cancellations/${stage.stage}-booking-write-journal.json`
            : undefined,
          taskId: stage.taskId,
          assignmentId: stage.assignmentId,
          // Each recovery label is set only after the case's own readback.
          ownerTerminal: [
            "already-terminal",
            "normal-passenger-cancel",
            "normal-driver-completion",
          ].includes(String(stage.recovery)),
          ownerRecovery: stage.recovery,
        })),
        // The fixed seven are this recovery's own custody from the start; each is
        // terminal only after its own canonical readback.
        ...(exactSevenState?.orders ?? []).map((order) => ({
          slot: `exact-seven-${order.slot}`,
          orderId: order.orderId,
          journalState: "acknowledged" as const,
          bodySha256: order.bodySha256,
          // A final whole-set readback that saw it live again reopens it.
          ownerTerminal: order.terminalVerified && !order.finalLive,
          ownerRecovery: order.outcome,
        })),
        ...extraBookings.map((booking) => ({
          slot: booking.name,
          orderId: booking.orderId,
          journalState: booking.journal?.current?.state,
          bodySha256: booking.journal?.current?.bodySha256,
          journalFile: booking.journal?.current
            ? supplementalArtifacts.bookingJournals[booking.name]
            : undefined,
          ownerTerminal: booking.terminal === true,
          ownerRecovery: booking.journal?.current?.recovery,
        })),
      ],
      supply: [
        {
          actor: "first",
          driverId,
          vehicleId,
          deviceId,
          bindingId,
          invitationIssued: Boolean(invitation),
        },
        {
          actor: "second",
          driverId: extraSupply.driverId,
          vehicleId: extraSupply.vehicleId,
          deviceId: extraSupply.deviceId,
          bindingId: extraSupply.bindingId,
          invitationIssued: Boolean(extraSupply.invitation),
        },
        ...(exactSevenState?.supply ?? []).map((actor) => ({
          actor: `exact-seven-${actor.actor}`,
          driverId: actor.driverId,
          vehicleId: actor.vehicleId,
          deviceId: actor.deviceId,
          bindingId: actor.bindingId,
          invitationIssued: false,
        })),
      ],
      sessions: [
        { role: "admin", sessionId: adminSessionId },
        { role: "ops", sessionId: opsSessionId },
        { role: "referral", sessionId: referralSessionId },
      ],
    }),
    secrets: () => [
      ...Object.values(invocation),
      invitation,
      extraSupply.invitation,
    ],
    onCleaned: (stage) => evidence.record({ stage, result: "cleaned" }),
    onFailed: (stage, error) => {
      cleanupErrors.push(stage);
      evidence.failure(error);
    },
    stopInterruptedBody: async () => {
      await Promise.all([page.close(), r08Run?.stop()]);
    },
    plan: (cleanup) => finalizationPlan(cleanup),
    artifacts: [
      ...(RECOVERY_ONLY
        ? []
        : [
            {
              name: "supplemental-custody-persist",
              path: supplementalArtifacts.custody,
              build: supplementalCustody,
            },
          ]),
      {
        name: "journey-evidence-persist",
        path: `${DIRECTORY}/journey-evidence.json`,
        build: journeyEvidence,
      },
    ],
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  // Keep this page's request interception enabled for the whole journey.
  // Playwright 1.59 sends Fetch.disable as soon as a page's last route is
  // removed (a `times: 1` route expiring after its fulfill, or unroute). A
  // navigation the product starts in that instant can have Fetch.requestPaused
  // stored before the flag flips and Network.requestWillBeSent paired after
  // it: the Request is created without a route, nobody continues the paused
  // fetch, and the frame never commits. Hosted C1 hit this on 2026-11-16 and
  // 2026-11-17 (screen=cancelled navigation requested, never sent, never
  // failed). This never-requested pattern keeps one route registered, so later
  // route/unroute calls only swap matchers; unmatched requests are continued
  // inside the Playwright server without a client round trip.
  await page.route(
    `${origins.referral}/__drts-request-interception-keepalive__`,
    (route) => route.fallback(),
  );
  const tx = new NativeTransport(
    origins,
    runtime,
    invocation,
    finalizer.guardFetch(fetch),
    (url) =>
      operationalRequestHeaders("DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL", url),
  );
  let fleet: PreparedOperationalFleetSession | undefined;
  let adminSessionId: string | undefined;
  let opsSessionId: string | undefined;
  let driverId: string | undefined;
  let vehicleId: string | undefined;
  let deviceId: string | undefined;
  let bindingId: string | undefined;
  let invitation: string | undefined;
  let orderId: string | undefined;
  let passengerId: string | undefined;
  let referralSessionId: string | undefined;
  let referralSessionIdentity: BoundReferralSessionIdentity | undefined;
  let completed = false;
  let mainCleanupTerminal = false;
  let recoveryResolved = false;
  let displayObservations: DisplayObservations | undefined;
  let dailyReportDownloads: DailyReportDownloadsEvidence | undefined;
  let sixMonthOperationsDownloads: R10OperationsDownloadsEvidence | undefined;
  let retainedRecovery: Readonly<{
    originalRun: number;
    orderId: string;
    quoteId: string;
    bodySha256: string;
    entrySlug: string;
  }> = RETAINED_REFERRAL_ORDER;
  let recoveryResult:
    | Awaited<ReturnType<typeof recoverRetainedReferralOrder>>
    | undefined;
  const browserRatingState: {
    current:
      | {
          state: "ack_unknown" | "acknowledged";
          orderId: string;
          body: Readonly<ObjectData>;
          bodySha256: string;
          idempotencyKey: string;
          responseStatus?: number;
          caseNo?: string;
          submittedAt?: string;
          recovery: string;
        }
      | undefined;
  } = { current: undefined };
  let r08Run: R08ExistingFull | undefined;
  let r14Manifest: R14PriorTargetManifest | undefined;
  let r14ExpectedContext: R14ExpectedContext | undefined;
  let r14StageADraft: Omit<
    R14StageAProjection,
    "schema" | "stage" | "repository" | "cleanup"
  > | null = null;
  let r14StageB: R14StageBProjection | undefined;
  let opsControlRole: "opsApi" | "ops" = "opsApi";
  let mainError: unknown;
  let finalization: FinalizationResult | undefined;
  const bookingState: {
    journal: BookingWriteJournal | undefined;
    routeError: unknown;
    quote: ObjectData | undefined;
  } = { journal: undefined, routeError: undefined, quote: undefined };
  type ExtraSupply = {
    transport: NativeTransport;
    driverId?: string;
    vehicleId?: string;
    deviceId?: string;
    bindingId?: string;
    invitation?: string;
    plateNo?: string;
    driverSubmissionId?: string;
    vehicleSubmissionId?: string;
    canonicalContractId?: string;
    canonicalPolicyId?: string;
    approvedUtcDate?: string;
    exclusivityEffectiveEnd?: string;
    documents?: R14StageADocumentFact[];
    driverApproval?: R14StageAApprovalFact;
    vehicleApproval?: R14StageAVehicleApprovalFact;
  };
  const extraSupply: ExtraSupply = {
    transport: new NativeTransport(
      origins,
      runtime,
      invocation,
      finalizer.guardFetch(fetch),
    ),
  };
  const extraBookings: {
    name: SupplementalBookingName;
    journal?: BookingWriteJournal;
    quote?: ObjectData;
    orderId?: string;
    terminal?: boolean;
    actions: string[];
  }[] = [];
  const supplementalReports: DailyReportDownloadsEvidence[] = [];
  const cleanupErrors: string[] = [];
  const cancellations = cancellationResults();
  const lowRatings = lowRatingResults();
  // C1–C4 terminalize in the helper's own per-case `finally`; after a runner
  // abandon that cleanup runs only under the finalizer step lent to it.
  const cancellationHandoff = finalizer.handoff(
    cancellationCleanupPhase(cancellations),
  );

  const call = async (role: Role, path: string, options: CallOptions = {}) =>
    object((await tx.call(role, path, options)).data);
  const adminControl = (path: string, options: CallOptions = {}) =>
    call("api", `/api${path}`, options);
  const opsControl = (path: string, options: CallOptions = {}) =>
    call(
      opsControlRole,
      `${opsControlRole === "ops" ? "/control-plane-proxy" : "/api"}${path}`,
      options,
    );
  const referral = async (path: string, options: CallOptions = {}) =>
    tx.call("referral", path, {
      ...options,
      headers: {
        ...(options.headers ?? {}),
        Cookie: await cookieHeader(context, origins.referral),
      },
    });
  const cancelReferralOrder = async (ownOrderId: string, reason: string) =>
    object(
      (
        await referral(
          `/api/referral/cancel/${encodeURIComponent(ownOrderId)}`,
          {
            method: "POST",
            body: { orderId: ownOrderId, reason },
          },
        )
      ).data,
    );
  const getOrder = async () => {
    requireFact(
      orderId && passengerId,
      "own order ACK required before order access",
    );
    const order = await opsControl(`/orders/${encodeURIComponent(orderId)}`);
    requireFact(
      order.orderId === orderId &&
        order.partnerEntrySlug === ENTRY &&
        object(order.passenger).passengerId === passengerId,
      "own canonical order subject binding",
    );
    return order;
  };
  const bindReferralSession = async () => {
    const ownReferral = readOwnedReferralCookies(
      await context.cookies(origins.referral),
      ENTRY,
    );
    tx.setSession("referralApi", ownReferral.accessToken);
    referralSessionId = ownReferral.sessionId;
    const canonicalReferral = await call("referralApi", "/api/auth/session");
    const canonicalReferralIdentity = object(canonicalReferral.identity);
    const expiresAt = text(
      canonicalReferralIdentity.expiresAt,
      "canonical own Referral session expiresAt required",
    );
    requireFact(
      canonicalReferral.active === true &&
        canonicalReferralIdentity.realm === "partner" &&
        canonicalReferralIdentity.actorType === "referral_passenger" &&
        canonicalReferralIdentity.authMode === "jwt_bearer" &&
        canonicalReferralIdentity.actorId === ownReferral.passengerId &&
        canonicalReferralIdentity.principalId === ownReferral.passengerId &&
        canonicalReferralIdentity.partnerEntrySlug === ENTRY &&
        canonicalReferralIdentity.sessionId === ownReferral.sessionId &&
        Number.isFinite(Date.parse(expiresAt)),
      "canonical own Referral subject and session readback",
    );
    referralSessionIdentity = Object.freeze({
      sessionId: ownReferral.sessionId,
      principalId: ownReferral.passengerId,
      actorId: ownReferral.passengerId,
      actorType: "referral_passenger",
      realm: "partner",
      tenantId:
        typeof canonicalReferralIdentity.tenantId === "string"
          ? canonicalReferralIdentity.tenantId
          : null,
      partnerId:
        typeof canonicalReferralIdentity.partnerId === "string"
          ? canonicalReferralIdentity.partnerId
          : null,
      expiresAt,
    });
    passengerId = ownReferral.passengerId;
    return ownReferral.passengerId;
  };
  const stepUp = async (path: string, actionId: string) => {
    const proof = await call(
      "admin",
      "/control-plane-proxy/identity/step-up-proofs",
      {
        method: "POST",
        body: { method: "POST", path },
      },
    );
    const reference = text(proof.stepUpReference);
    mask(reference);
    requireFact(
      proof.required === true && proof.actionId === actionId,
      "exact same-session action proof",
    );
    return reference;
  };

  activeFinalizer = finalizer;
  try {
    // Verify served headers separately from the gcloud metadata revision fence.
    for (const [role, path] of [
      ["api", "/health"],
      ["admin", "/"],
      ["ops", "/dashboard"],
      ["referral", `/embed/${ENTRY}`],
    ] as const) {
      await tx.call(role, path, { raw: true, expected: [200] });
      evidence.record({ stage: `served-${role}-same-runtime`, status: 200 });
    }
    // A new canonical Admin session; neither an IAM token nor a signed proxy is
    // used as application authority. The exact issuance ACK is retained privately.
    const ack = await call("admin", "/control-plane-proxy/auth/token", {
      method: "POST",
      body: {},
    });
    const adminToken = text(ack.token);
    mask(adminToken);
    adminSessionId = text(ack.sessionId);
    mask(adminSessionId);
    const principalId = text(ack.principalId);
    tx.setSession("admin", adminToken);
    tx.setSession("api", adminToken);
    const verified = await call("api", "/api/auth/session");
    const identity = object(verified.identity);
    requireFact(
      verified.active === true &&
        identity.realm === "platform" &&
        identity.actorType === "platform_admin" &&
        identity.authMode === "jwt_bearer" &&
        identity.sessionId === adminSessionId &&
        identity.principalId === principalId &&
        typeof identity.membershipId === "string",
      "canonical Admin session readback",
    );
    evidence.record({
      stage: "canonical-platform-authority-verified",
      principalId,
      membershipId: text(identity.membershipId),
      realm: "platform",
      actorType: "platform_admin",
      result: "observed",
    });

    // With no supplied inner JWT, the existing Ops BFF issues its own signed
    // proxy proof. The API exchanges it only for an existing active canonical
    // Ops principal, membership and binding; no Admin authority is reused.
    const opsAck = await call("ops", "/control-plane-proxy/auth/token", {
      method: "POST",
      body: {},
    });
    const opsToken = text(opsAck.token);
    mask(opsToken);
    opsSessionId = text(opsAck.sessionId);
    mask(opsSessionId);
    tx.setSession("ops", opsToken);
    tx.setSession("opsApi", opsToken);
    await finalizer.checkpoint("own-admin-ops-sessions-issued");
    const opsPrincipalId = text(opsAck.principalId);
    requireFact(
      opsAck.realm === "ops" && opsAck.actorType === "ops_user",
      "normal Ops issuance ACK realm and actor",
    );
    const verifiedOps = await call("opsApi", "/api/auth/session");
    const opsIdentity = object(verifiedOps.identity);
    const opsMembershipId = text(opsIdentity.membershipId);
    const requiredOpsScopes = [
      "owned:read",
      "owned:write",
      "dispatch:read",
      "dispatch:write",
      "complaints:read",
    ];
    const opsScopes = opsIdentity.scopes;
    requireFact(
      verifiedOps.active === true &&
        opsIdentity.realm === "ops" &&
        opsIdentity.actorType === "ops_user" &&
        opsIdentity.authMode === "jwt_bearer" &&
        opsIdentity.sessionId === opsSessionId &&
        opsIdentity.principalId === opsPrincipalId &&
        opsIdentity.actorId === opsPrincipalId &&
        Array.isArray(opsScopes) &&
        requiredOpsScopes.every((scope) => opsScopes.includes(scope)),
      "canonical Ops session and existing business scopes readback",
    );
    // Probe the BFF with that same Ops JWT before any business command. A
    // denied read can select direct API transport with the same Ops session;
    // it cannot authorize an Admin fallback or replay an unknown mutation.
    try {
      const opsSession = await call("ops", "/control-plane-proxy/auth/session");
      const proxyIdentity = object(opsSession.identity);
      requireFact(
        opsSession.active === true &&
          proxyIdentity.sessionId === opsSessionId &&
          proxyIdentity.principalId === opsPrincipalId &&
          proxyIdentity.membershipId === opsMembershipId &&
          proxyIdentity.realm === "ops" &&
          proxyIdentity.actorType === "ops_user" &&
          proxyIdentity.authMode === "jwt_bearer",
        "Ops BFF preserves genuine canonical Ops session",
      );
      opsControlRole = "ops";
    } catch (error) {
      if (!(error instanceof JourneyFailure) || error.status !== 403)
        throw error;
      evidence.failure(error);
      opsControlRole = "opsApi";
      evidence.record({
        stage: "normal-direct-api-ops-transport-selected",
        result: "observed",
      });
    }
    evidence.record({
      stage: "canonical-ops-authority-verified",
      principalId: opsPrincipalId,
      membershipId: opsMembershipId,
      realm: "ops",
      actorType: "ops_user",
      result: "observed",
    });

    const entry = await call("publicApi", `/api/partner/entries/${ENTRY}`);
    const host = text(entry.entryHost);
    const handoff = await call(
      "publicApi",
      "/api/partner/ingress/referral-embed-handoff",
      {
        method: "POST",
        headers: { "x-drts-google-id-token": apiInvocation },
        body: { entrySlug: ENTRY, entryHost: host, partnerUserRef: SUBJECT },
      },
    );
    const artifact = text(handoff.artifact);
    mask(artifact);
    const exchange = await tx.call("referral", "/api/referral/session", {
      method: "POST",
      body: {
        action: "exchange",
        artifact,
        entrySlug: ENTRY,
        entryHost: host,
      },
      expected: [200],
    });
    await adoptReferralSession(context, exchange.headers, origins.referral);
    const publicSession = object(object(exchange.data).session);
    requireFact(
      publicSession.partnerEntrySlug === ENTRY,
      "Referral entry session binding",
    );
    if (RECOVERY_ONLY) {
      // Existing consent and the same canonical subject are required. Do not
      // visit BookScreen: its quote effects and all new supply/key/order work
      // belong exclusively to the normal full-journey branch below.
      requireFact(
        publicSession.identityActive === true,
        "recovery requires existing active Referral consent",
      );
      const boundPassengerId = await bindReferralSession();
      if (exactSevenState) {
        // Never the original unknown-ACK replay: these seven were all
        // acknowledged. Read the whole own set now; every write runs later as
        // one finalizer step per order.
        exactSevenPorts = {
          passengerId: boundPassengerId,
          readHistoryList: async () =>
            (await referral("/api/referral/history")).data,
          readHistory: async (id) =>
            (await referral(`/api/referral/history/${encodeURIComponent(id)}`))
              .data,
          readActive: async () => (await referral("/api/referral/active")).data,
          readOrder: (id) => opsControl(`/orders/${encodeURIComponent(id)}`),
          cancel: (id) =>
            cancelReferralOrder(
              id,
              "Own FULL 40689200536 acknowledged synthetic order normal recovery",
            ),
          resolveHold: (id, traceId) =>
            opsControl(
              `/orders/${encodeURIComponent(id)}/resolve-exception-hold`,
              {
                method: "POST",
                body: {
                  resolution: "cancel_order",
                  reason:
                    "Own FULL 40689200536 synthetic order genuine exception-hold recovery",
                  traceId,
                },
              },
            ),
          readDrivers: () => adminControl("/regulatory-registry/drivers"),
          readVehicles: () => adminControl("/regulatory-registry/vehicles"),
          setOffline: (id) =>
            adminControl(
              `/regulatory-registry/drivers/${encodeURIComponent(id)}/work-state`,
              { method: "POST", body: { workState: "offline" } },
            ),
          // The same canonical Admin token is the "admin" and "api" session;
          // the existing stepUp proof names the exact revoke route it sends.
          adminSessionId: text(adminSessionId),
          readAdminSession: () => call("api", "/api/auth/session"),
          stepUp,
          revokeBinding: (ownBindingId, ownDeviceId, stepUpReference) =>
            call("api", EXACT_SEVEN_REVOKE_ROUTE.path, {
              method: EXACT_SEVEN_REVOKE_ROUTE.method,
              body: { bindingId: ownBindingId, deviceId: ownDeviceId },
              headers: { "x-drts-step-up-reference": stepUpReference },
            }),
          fleetPartnerId: FLEET,
          readSupplySubmissions: () =>
            call(
              "admin",
              "/control-plane-proxy/admin/supply-review/submissions",
            ),
          readSupplySubmission: (id) =>
            call(
              "admin",
              `/control-plane-proxy/admin/supply-review/submissions/${encodeURIComponent(id)}`,
            ),
          persist: (facts) =>
            persistPrivateJson(
              `${DIRECTORY}/${EXACT_SEVEN_RECOVERY_FACTS}`,
              facts,
            ),
          now: () => Date.now(),
          evidence,
        };
        await finalizer.checkpoint("exact-seven-ACK-readonly-precheck");
        await precheckExactSevenOrders(exactSevenState, exactSevenPorts);
      } else {
        if (process.env.OWNED_REFERRAL_RECOVER_ORIGINAL_JOURNAL === "true") {
          const bytes = await readFile(
            `${DIRECTORY}/retained-original-journal.json`,
          );
          requireFact(
            bytes.length <= 16384,
            "bounded private original journal required",
          );
          const original = parseOriginalUnknownBookingJournal(
            JSON.parse(bytes.toString("utf8")),
            runtime,
          );
          retainedRecovery = await recoverOriginalUnknownBookingAck(
            original,
            async (command, key) =>
              (
                await referral("/api/referral/booking", {
                  method: "POST",
                  body: command,
                  headers: { "Idempotency-Key": key },
                })
              ).data,
          );
          await persistPrivateJson(`${DIRECTORY}/booking-write-journal.json`, {
            ...original.journal,
            state: "acknowledged",
            orderId: retainedRecovery.orderId,
          });
          evidence.record({
            stage: "original-journal-replay-ACK-recovered",
            orderId: retainedRecovery.orderId,
            quoteId: retainedRecovery.quoteId,
            sha256: retainedRecovery.bodySha256,
            result: "observed",
          });
        }
        recoveryResult = await recoverRetainedReferralOrder({
          retained: retainedRecovery,
          passengerId: boundPassengerId,
          readHistory: async () =>
            (
              await referral(
                `/api/referral/history/${encodeURIComponent(retainedRecovery.orderId)}`,
              )
            ).data,
          readActive: async () => (await referral("/api/referral/active")).data,
          readOwn: () =>
            opsControl(
              `/orders/${encodeURIComponent(retainedRecovery.orderId)}`,
            ),
          cancel: () =>
            cancelReferralOrder(
              retainedRecovery.orderId,
              "Own retained synthetic Referral order normal recovery",
            ),
          dispatch: () =>
            opsControl(
              `/orders/${encodeURIComponent(retainedRecovery.orderId)}/dispatch`,
              {
                method: "POST",
                body: { mode: "auto" },
                headers: {
                  "Idempotency-Key": `owned-referral-recovery:${retainedRecovery.originalRun}:${retainedRecovery.orderId}:dispatch`,
                },
              },
            ),
          resolve: () =>
            opsControl(
              `/orders/${encodeURIComponent(retainedRecovery.orderId)}/resolve-exception-hold`,
              {
                method: "POST",
                body: {
                  resolution: "cancel_order",
                  reason:
                    "Own retained synthetic Referral order genuine exception-hold recovery",
                  traceId: `owned-referral-recovery:${retainedRecovery.originalRun}:${retainedRecovery.orderId}:cancel`,
                },
              },
            ),
          claim: (id) => {
            requireFact(
              id === retainedRecovery.orderId,
              "exact retained recovery order only",
            );
            orderId = id;
          },
          evidence,
        });
        recoveryResolved = true;
        evidence.record({
          stage: "recovery-only-original-order-terminal-not-full-journey",
          orderId: recoveryResult.orderId,
          result: "observed",
        });
      }
    } else {
      if (publicSession.identityActive === true) {
        // Bind returning session immediately so a failure during page.goto
        // still revokes the issued Referral session during cleanup.
        await bindReferralSession();
      }
      await page.goto(
        `${origins.referral}/embed/${ENTRY}?state=handoff&screen=book&entryHost=${encodeURIComponent(host)}`,
      );
      if (publicSession.identityActive !== true) {
        await page
          .getByRole("button", { name: "同意並開始", exact: true })
          .click();
        evidence.record({
          stage: "actual-web-consent-submitted",
          result: "observed",
        });
      } else
        evidence.record({
          stage: "returning-existing-consent-not-first-consent",
          result: "observed",
        });
      await expect(page.locator('input[name="pickupAddress"]')).toBeVisible();
      if (publicSession.identityActive !== true) {
        await bindReferralSession();
      }
      const active = (await referral("/api/referral/active")).data;
      assertNoForeignActive(active);

      const png = await readFile(PHOTO);
      requireFact(
        png
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
          png.length < 1024 * 1024,
        "tracked PNG simulation bytes required",
      );
      evidence.record({
        stage: "synthetic-not-physical-trip-photo",
        sha256: hash(png),
        bytes: png.length,
        result: "observed",
      });

      fleet = await prepareOperationalFleetSession({
        fleetPartnerId: FLEET,
        tenantId: TENANT,
      });
      await tx.call("fleet", "/", {
        raw: true,
        expected: [200],
        purpose: "own-fleet-pre-supply-html-readiness",
      });
      evidence.record({
        stage: "normal-own-first-key-Fleet-session",
        result: "observed",
      });
      const bindDriverDeviceSession = async (
        supply: ExtraSupply,
        targetDriverId: string,
        inviteNonce: string,
      ) => {
        const invite = await call("api", "/api/auth/driver/device/invite", {
          method: "POST",
          body: { driverId: targetDriverId },
          headers: { "x-idempotency-key": `${inviteNonce}-invite` },
        });
        const issuedInvitation = (supply.invitation = text(
          invite.activationToken,
        ));
        mask(issuedInvitation);
        const boundDeviceId = (supply.deviceId = `${inviteNonce}-device`);
        const driver = await call(
          "publicApi",
          "/api/auth/driver/device/register",
          {
            method: "POST",
            body: {
              activationToken: issuedInvitation,
              deviceId: boundDeviceId,
              deviceLabel: "明示合成示範裝置",
            },
          },
        );
        const driverToken = text(driver.accessToken);
        mask(driverToken);
        mask(text(driver.refreshToken));
        requireFact(
          driver.driverId === targetDriverId &&
            driver.deviceId === boundDeviceId,
          "actual bound Driver registration",
        );
        supply.bindingId = text(driver.bindingId);
        supply.transport.setSession("driver", driverToken);
        const driverSession = object(
          (await supply.transport.call("driver", "/api/auth/session")).data,
        );
        requireFact(
          driverSession.active === true &&
            object(driverSession.identity).realm === "driver" &&
            object(driverSession.identity).actorId === targetDriverId,
          "actual Driver session identity",
        );
      };
      const provisionSupply = async (
        supply: ExtraSupply,
        nonce: string,
        contact: { email: string; mobile: string },
        effectiveUntilDate: string = future(),
      ) => {
        const effectiveFromDate = start();
        const uploadedDocuments: R14StageADocumentFact[] = [];
        const driverBody = {
          name: `合成測試司機 ${nonce.slice(-12)}`,
          mobile: contact.mobile,
          email: contact.email,
          professionalDriverLicenseNo: `SIM-DL-${nonce}`,
          professionalDriverLicenseExpiry: effectiveUntilDate,
          taxiDriverRegistrationNo: `SIM-REG-${nonce}`,
          taxiDriverRegistrationArea: "TPE",
          taxiDriverRegistrationExpiry: effectiveUntilDate,
          supportedServiceProductCodes: ["enterprise_dispatch"],
          preferredVehicleSubmissionId: null,
        };
        // First approval can enqueue both SMS and email for this draft.
        assertSafeOperationalDriverContactFixture(
          driverBody,
          "owned FULL driver",
        );
        const driverDraft = await call(
          "fleet",
          "/control-plane-proxy/fleet-partner/supply-submissions/drivers",
          { method: "POST", body: driverBody },
        );
        const driverSubmissionId = text(
          object(driverDraft.submission).submissionId,
        );
        supply.driverSubmissionId = driverSubmissionId;
        const approve = async (
          submissionId: string,
          types: readonly SupplyDocumentType[],
        ) => {
          const path = `/control-plane-proxy/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}`;
          for (const documentType of types) {
            const detail = await call("fleet", path);
            const submission = object(detail.submission);
            requireFact(
              submission.submissionId === submissionId &&
                submission.fleetPartnerId === FLEET,
              "exact own submission binding",
            );
            const revision = integer(submission.revisionNo);
            const proof = await uploadOperationalDocument(
              request as APIRequestContext,
              origins.fleet,
              `${path}/documents/upload-url`,
              {
                expectedRevisionNo: revision,
                documentType,
                ...(supply === firstSupply
                  ? {
                      originalFileName: `r14-demo-firstSupply-${documentType}.pdf`,
                    }
                  : {}),
              },
              `${path}/documents/confirm`,
              {
                expectedRevisionNo: revision,
                documentType,
                effectiveFrom: effectiveFromDate,
                effectiveUntil: effectiveUntilDate,
              },
              operationalRequestHeaders(
                "DRTS_DEV_FLEET_PARTNER_PORTAL_BASE_URL",
                `${origins.fleet}${path}`,
              ),
            );
            requireFact(
              proof.putScanState === "clean" &&
                proof.readbackSha256 === proof.sha256,
              "actual document clean byte-equal receipt",
            );
            const documentId = text(
              proof.documentId,
              "actual confirmed document ID required",
            );
            uploadedDocuments.push({
              documentId,
              submissionId,
              documentType,
              effectiveFrom: effectiveFromDate,
              effectiveUntil: effectiveUntilDate,
              sha256: proof.sha256,
              readbackSha256: proof.readbackSha256,
              scanState: "clean",
              bytes: proof.fileSize,
              reviewStatus: "approved",
            });
            evidence.record({
              stage: "synthetic-document-upload-confirm-download",
              submissionId,
              documentId,
              objectKey: proof.objectKey,
              sha256: proof.sha256,
              bytes: proof.fileSize,
            });
          }
          let detail = await call("fleet", path);
          await call("fleet", `${path}/submit`, {
            method: "POST",
            body: {
              expectedRevisionNo: integer(object(detail.submission).revisionNo),
            },
          });
          for (const action of ["start", "approve"]) {
            detail = await call("fleet", path);
            await call(
              "admin",
              `/control-plane-proxy/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/${action}`,
              {
                method: "POST",
                body: {
                  expectedRevisionNo: integer(
                    object(detail.submission).revisionNo,
                  ),
                  reasonCode: "synthetic_dev_demo",
                  comment: "明示合成開發示範；非正式證照或真實營運資格聲明。",
                },
              },
            );
          }
          const result = object((await call("fleet", path)).submission);
          requireFact(
            result.status === "approved" && result.fleetPartnerId === FLEET,
            "normal same-Fleet review approval",
          );
          evidence.record({
            stage: "own-submission-approved-retained",
            submissionId,
            result: "retained",
          });
          return result;
        };
        const approvedDriver = await approve(driverSubmissionId, [
          "professional_driver_license",
          "taxi_driver_registration",
        ]);
        supply.driverId = text(approvedDriver.canonicalDriverId);
        const driverId = supply.driverId;
        supply.driverApproval = {
          submissionId: driverSubmissionId,
          status: "approved",
          submittedBy: text(approvedDriver.submittedBy),
          reviewedBy: text(approvedDriver.reviewedBy),
          approvedAt: text(
            approvedDriver.reviewedAt ?? approvedDriver.updatedAt,
          ),
          revisionNo: integer(approvedDriver.revisionNo),
        };
        const driverAffiliations = await adminControl(
          `/admin/fleet-partners/${encodeURIComponent(FLEET)}/drivers`,
        );
        assertR14DriverFleetAffiliationUniqueActive(driverAffiliations, {
          driverId,
          fleetPartnerId: FLEET,
          asOf: now(),
        });
        const ownPlateNo =
          (supply.plateNo = `SIM-${randomUUID().slice(0, 8).toUpperCase()}`);
        const vehicleDraft = await call(
          "fleet",
          "/control-plane-proxy/fleet-partner/supply-submissions/vehicles",
          {
            method: "POST",
            body: {
              plateNo: ownPlateNo,
              licenseType: "business_vehicle",
              brand: "合成示範",
              model: "非正式測試車",
              modelYear: new Date().getUTCFullYear(),
              seatCount: 5,
              luggageCapacity: 4,
              businessArea: "TPE",
              supportedServiceProductCodes: ["enterprise_dispatch"],
              airportTransferEligible: false,
              fixedFareAllowed: false,
              currentDriverSubmissionId: driverSubmissionId,
              doorCount: 4,
              color: "白色",
            },
          },
        );
        const vehicleSubmissionId = text(
          object(vehicleDraft.submission).submissionId,
        );
        supply.vehicleSubmissionId = vehicleSubmissionId;
        const approvedVehicle = await approve(vehicleSubmissionId, [
          "vehicle_registration",
          "insurance_policy",
          "fleet_participation_contract",
        ]);
        supply.vehicleId = text(approvedVehicle.canonicalVehicleId);
        const vehicleId = supply.vehicleId;
        supply.canonicalContractId = text(approvedVehicle.canonicalContractId);
        supply.canonicalPolicyId = text(approvedVehicle.canonicalPolicyId);
        supply.approvedUtcDate = effectiveUntilDate;
        supply.documents = uploadedDocuments;
        supply.vehicleApproval = {
          submissionId: vehicleSubmissionId,
          status: "approved",
          submittedBy: text(approvedVehicle.submittedBy),
          reviewedBy: text(approvedVehicle.reviewedBy),
          approvedAt: text(
            approvedVehicle.reviewedAt ?? approvedVehicle.updatedAt,
          ),
          revisionNo: integer(approvedVehicle.revisionNo),
          sourceContractSubmissionId: vehicleSubmissionId,
          sourcePolicySubmissionId: vehicleSubmissionId,
        };
        const exclusivityEffectiveEnd = `${future()}T23:59:59.000Z`;
        supply.exclusivityEffectiveEnd = exclusivityEffectiveEnd;
        const exclusion = `/regulatory-registry/exclusivities/${encodeURIComponent(vehicleId)}`;
        await adminControl(`${exclusion}/submit-review`, {
          method: "POST",
          body: {
            exclusiveProviderName: "合成開發示範車隊（非正式營運聲明）",
            effectiveStart: `${effectiveFromDate}T00:00:00.000Z`,
            effectiveEnd: exclusivityEffectiveEnd,
          },
        });
        const proof = await stepUp(
          `/api${exclusion}/approve`,
          "platform:regulatory-exclusivities:approve",
        );
        await adminControl(`${exclusion}/approve`, {
          method: "POST",
          body: {},
          headers: { "x-drts-step-up-reference": proof },
        });
        await adminControl(
          `/regulatory-registry/drivers/${encodeURIComponent(driverId)}/work-state`,
          { method: "POST", body: { workState: "available" } },
        );
        evidence.record({
          stage: "own-supply-exclusivity-approved",
          driverId,
          vehicleId,
          result: "retained",
        });

        await bindDriverDeviceSession(supply, driverId, nonce);
      };
      const firstSupply: ExtraSupply = { transport: tx };
      const runExistingR14 = async (
        phase: "provision" | "dispatch",
        dispatchContext?: {
          orderId: string;
          dispatchJobId: string;
          initialJobStatus: string;
          preCandidates: ObjectData[];
        },
      ): Promise<{ dispatchJobId: string; candidates: ObjectData[] }> => {
        const recordR14Readiness = (observation: R14ReadinessObservation) =>
          evidence.record({
            stage: `r14-${observation.phase}-${observation.subjectType}-readiness`,
            ...(observation.subjectType === "driver"
              ? { driverId: observation.subjectId }
              : { vehicleId: observation.subjectId }),
            code: observation.code,
            result: "observed",
          });
        const recordR14DispatchState = (
          observation: R14DispatchStateObservation,
        ) =>
          evidence.record({
            stage: `r14-${observation.phase}-dispatch-state`,
            orderId: observation.orderId,
            code: observation.code,
            result: observation.action === "rejected" ? "failed" : "observed",
          });
        if (phase === "provision") {
          const currentUtcDate = todayUtc();
          const expected: R14ExpectedContext = {
            definitionSha: definition,
            runtimeSha: runtime,
            currentUtcDate,
            entrySlug: ENTRY,
            subject: SUBJECT,
            fleetPartnerId: FLEET,
            tenantId: TENANT,
          };
          r14ExpectedContext = expected;
          const manifestPath =
            process.env.OWNED_R14_PRIOR_TARGET_MANIFEST ??
            R14_PRIOR_TARGET_MANIFEST_PATH;
          r14Manifest = parseR14PriorTargetManifest(
            await readFile(manifestPath, "utf8").catch(() => {
              throw new JourneyFailure("r14-prior-target-manifest-required");
            }),
            expected,
          );
          if (r14Manifest.decision === "stageA") {
            await provisionSupply(
              firstSupply,
              nonce,
              { email: "owned-first@reserved.invalid", mobile: "0900000091" },
              currentUtcDate,
            );
            requireFact(
              todayUtc() === currentUtcDate,
              "r14-stage-a:utc-day-changed-before-approval",
            );
            const [
              contracts,
              policies,
              driverReadinessStageA,
              vehicleReadinessStageA,
            ] = await Promise.all([
              adminControl("/regulatory-registry/contracts"),
              adminControl("/regulatory-registry/policies"),
              call(
                "fleet",
                `/control-plane-proxy/fleet-partner/readiness/drivers/${encodeURIComponent(text(firstSupply.driverId))}`,
              ),
              call(
                "fleet",
                `/control-plane-proxy/fleet-partner/readiness/vehicles/${encodeURIComponent(text(firstSupply.vehicleId))}`,
              ),
            ]);
            assertR14StageAReadinessReady(
              driverReadinessStageA,
              vehicleReadinessStageA,
              {
                driverId: text(firstSupply.driverId),
                vehicleId: text(firstSupply.vehicleId),
              },
              { onReadinessObserved: recordR14Readiness },
            );
            const ownContract = records(contracts.items).find(
              (c) => c.contractId === firstSupply.canonicalContractId,
            );
            const ownPolicy = records(policies.items).find(
              (p) => p.policyId === firstSupply.canonicalPolicyId,
            );
            const expectedEndIso = `${currentUtcDate}T23:59:59.000Z`;
            requireFact(
              ownContract?.vehicleId === firstSupply.vehicleId &&
                ownContract?.sourceSubmissionId ===
                  firstSupply.vehicleSubmissionId &&
                ownContract?.endAt === expectedEndIso &&
                ownPolicy?.vehicleId === firstSupply.vehicleId &&
                ownPolicy?.sourceSubmissionId ===
                  firstSupply.vehicleSubmissionId &&
                ownPolicy?.endAt === expectedEndIso,
              "r14-stage-a:canonical-contract-policy-today-endAt-required",
            );
            const draftStageA = {
              definitionSha: definition,
              runtimeSha: runtime,
              entrySlug: ENTRY,
              subject: SUBJECT,
              fleetPartnerId: FLEET,
              tenantId: TENANT,
              nonce,
              approvedUtcDate: currentUtcDate,
              driverId: text(firstSupply.driverId),
              vehicleId: text(firstSupply.vehicleId),
              plateNo: text(firstSupply.plateNo),
              driverSubmissionId: text(firstSupply.driverSubmissionId),
              vehicleSubmissionId: text(firstSupply.vehicleSubmissionId),
              canonicalContractId: text(firstSupply.canonicalContractId),
              canonicalPolicyId: text(firstSupply.canonicalPolicyId),
              contractEndAt: expectedEndIso,
              policyEndAt: expectedEndIso,
              professionalDriverLicenseExpiry: currentUtcDate,
              taxiDriverRegistrationExpiry: currentUtcDate,
              exclusivityEffectiveEnd: text(
                firstSupply.exclusivityEffectiveEnd,
              ),
              documents: firstSupply.documents ?? [],
              approvals: {
                driver: firstSupply.driverApproval!,
                vehicle: firstSupply.vehicleApproval!,
              },
            };
            buildR14StageAProjection(
              {
                ...draftStageA,
                cleanup: {
                  driverWorkStateOffline: true,
                  driverBindingRevoked: true,
                  fleetSessionCleaned: true,
                  mainOrderCompleted: true,
                  secondSupplyProvisioned: true,
                  cleanupErrors: [],
                },
              },
              expected,
            );
            r14StageADraft = draftStageA;
            evidence.record({
              stage: "r14-stage-a-today-expiry-supply-approved",
              driverId: draftStageA.driverId,
              vehicleId: draftStageA.vehicleId,
              submissionId: draftStageA.vehicleSubmissionId,
              result: "retained",
            });
            return { dispatchJobId: "", candidates: [] };
          }
          const target = r14Manifest.target;
          firstSupply.driverId = target.driverId;
          firstSupply.vehicleId = target.vehicleId;
          firstSupply.plateNo = target.plateNo;
          firstSupply.driverSubmissionId = target.driverSubmissionId;
          firstSupply.vehicleSubmissionId = target.vehicleSubmissionId;
          firstSupply.canonicalContractId = target.canonicalContractId;
          firstSupply.canonicalPolicyId = target.canonicalPolicyId;
          await finalizer.checkpoint("r14-stage-b-retained-target-setup");
          await adminControl(
            `/regulatory-registry/drivers/${encodeURIComponent(target.driverId)}/work-state`,
            { method: "POST", body: { workState: "available" } },
          );
          evidence.record({
            stage: "r14-stage-b-retained-target-available-setup",
            driverId: target.driverId,
            vehicleId: target.vehicleId,
            result: "observed",
          });
          return { dispatchJobId: "", candidates: [] };
        }

        requireFact(
          r14Manifest && r14ExpectedContext && dispatchContext,
          "r14-dispatch-context-required",
        );
        if (r14Manifest.decision === "stageA") {
          return {
            dispatchJobId: dispatchContext.dispatchJobId,
            candidates: dispatchContext.preCandidates,
          };
        }

        await finalizer.checkpoint("r14-stage-b-expiry-denial-and-ui-renewal");
        const fleetActorId = text(
          fleet?.metadata.actorId,
          "r14-stage-b:fleetActorId",
        );
        const adminScopes = Array.isArray(identity.scopes)
          ? identity.scopes.map((s) => String(s))
          : [];
        const custodyBeforeForward =
          (role: "admin" | "fleet", action: string, subjectId: string) =>
          async (intent: UiPostIntent, forward: () => Promise<void>) =>
            finalizer.guardOperation(async (assertOpen) => {
              uiMutationAttempts.push({
                ...intent,
                role,
                action,
                subjectId,
                custody: "durable-before-forward",
              });
              await finalizer.checkpointOwned(`ui-post:${role}:${action}`);
              assertOpen();
              await forward();
            });

        // Recorded as they happen: a failed run keeps `r14StageB` empty but its
        // evidence still names the last verified step and any retained draft.
        const r14Steps = new R14StageBSteps((event) => evidence.record(event));

        const readDispatchJobState = async (
          targetOrderId: string,
          targetJobId: string,
        ) => {
          const currentOrder = await getOrder();
          requireFact(
            currentOrder.orderId === targetOrderId,
            "r14-stage-b:dispatch-state-scope-mismatch",
          );
          const jobs = records(
            (
              await opsControl(
                `/dispatch/tasks?orderId=${encodeURIComponent(targetOrderId)}`,
              )
            ).items,
          );
          requireFact(
            jobs.every((j) => j.orderId === targetOrderId),
            "r14-stage-b:dispatch-state-scope-mismatch",
          );
          const job = jobs.find((j) => j.dispatchJobId === targetJobId);
          requireFact(
            job && job.orderId === targetOrderId,
            "r14-stage-b:dispatch-job-missing-or-scope-mismatch",
          );
          const otherOpenJobIds = jobs
            .filter(
              (j) =>
                j.dispatchJobId !== targetJobId &&
                R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES.has(String(j.status)),
            )
            .map((j) => text(j.dispatchJobId));
          const rawExceptionHold =
            currentOrder.exceptionHold &&
            typeof currentOrder.exceptionHold === "object" &&
            !Array.isArray(currentOrder.exceptionHold)
              ? object(currentOrder.exceptionHold)
              : null;
          const exceptionHold = rawExceptionHold
            ? {
                reasonCode:
                  rawExceptionHold.reasonCode === null ||
                  rawExceptionHold.reasonCode === undefined
                    ? null
                    : String(rawExceptionHold.reasonCode),
                dispatchJobId:
                  rawExceptionHold.dispatchJobId === null ||
                  rawExceptionHold.dispatchJobId === undefined
                    ? null
                    : String(rawExceptionHold.dispatchJobId),
                hasResolution:
                  rawExceptionHold.resolution !== null &&
                  rawExceptionHold.resolution !== undefined,
                hasOverrideRequest:
                  rawExceptionHold.overrideRequest !== null &&
                  rawExceptionHold.overrideRequest !== undefined,
              }
            : null;
          return {
            orderId: text(currentOrder.orderId),
            dispatchJobId: text(job.dispatchJobId),
            jobOrderId: text(job.orderId),
            orderStatus: text(currentOrder.status),
            jobStatus: text(job.status),
            lastDispatchFailureReason:
              currentOrder.lastDispatchFailureReason === null ||
              currentOrder.lastDispatchFailureReason === undefined
                ? null
                : String(currentOrder.lastDispatchFailureReason),
            reservationHoldStatus:
              currentOrder.reservationHoldStatus === null ||
              currentOrder.reservationHoldStatus === undefined
                ? null
                : String(currentOrder.reservationHoldStatus),
            exceptionHold,
            ...(typeof currentOrder.dispatchAttemptCount === "number"
              ? { dispatchAttemptCount: currentOrder.dispatchAttemptCount }
              : {}),
            otherOpenJobIds,
          };
        };

        const fleetPage = await context.newPage();
        const adminPage = await context.newPage();
        let postRenewalCandidates: ObjectData[] = [];
        try {
          await installR14FleetPageRoute(fleetPage, origins.fleet, tx);
          await installVerifiedRoleRoute(adminPage, origins.admin, "admin", tx);
          const renewedFrom = start();
          const renewedUntil = future();
          r14StageB = await runR14StageBRenewalLifecycle({
            expected: r14ExpectedContext,
            officialArtifact: r14Manifest.officialArtifact,
            target: r14Manifest.target,
            fleetRole: {
              fleetPartnerId: FLEET,
              tenantId: TENANT,
              actorId: fleetActorId,
            },
            adminRole: {
              principalId,
              membershipId: text(identity.membershipId),
              sessionId: text(adminSessionId),
              scopes: adminScopes,
            },
            renewedEffectiveFrom: renewedFrom,
            renewedEffectiveUntil: renewedUntil,
            orderId: dispatchContext.orderId,
            dispatchJobId: dispatchContext.dispatchJobId,
            readFleetSession: () =>
              call("fleet", "/control-plane-proxy/auth/session"),
            readAdminBrowserSession: async () => {
              const nav = await adminPage.goto(
                `${origins.admin}/supply-review`,
                {
                  timeout: 15_000,
                },
              );
              requireFact(
                nav?.status() === 200 &&
                  nav.headers()["x-drts-candidate-sha"] === runtime,
                "R14 actual Admin supply-review page runtime",
              );
              return readBrowserRoleSession(adminPage, runtime);
            },
            restoreDriverAvailable: async (targetDriverId) => {
              await adminControl(
                `/regulatory-registry/drivers/${encodeURIComponent(targetDriverId)}/work-state`,
                { method: "POST", body: { workState: "available" } },
              );
            },
            probeExpiredDriverAuth: async (targetDriverId) => {
              try {
                const invite = await call(
                  "api",
                  "/api/auth/driver/device/invite",
                  {
                    method: "POST",
                    body: { driverId: targetDriverId },
                    headers: {
                      "x-idempotency-key": `${nonce}-r14-expiry-invite`,
                    },
                  },
                );
                firstSupply.invitation = text(invite.activationToken);
                mask(firstSupply.invitation);
                try {
                  return await tx.call(
                    "publicApi",
                    "/api/auth/driver/device/register",
                    {
                      method: "POST",
                      expected: [403],
                      body: {
                        activationToken: firstSupply.invitation,
                        deviceId: `${nonce}-r14-expiry-probe-device`,
                        deviceLabel: "明示合成示範到期拒絕驗證",
                      },
                    },
                  );
                } finally {
                  await call("api", "/api/auth/driver/device/invite/revoke", {
                    method: "POST",
                    body: { activationToken: firstSupply.invitation },
                  });
                  delete firstSupply.invitation;
                }
              } finally {
                invitation = firstSupply.invitation;
              }
            },
            rebindDriverSession: async (targetDriverId) => {
              try {
                await bindDriverDeviceSession(
                  firstSupply,
                  targetDriverId,
                  `${nonce}-r14-stage-b`,
                );
              } finally {
                deviceId = firstSupply.deviceId;
                bindingId = firstSupply.bindingId;
                invitation = firstSupply.invitation;
              }
            },
            sendInitialDriverHeartbeat: () => heartbeat(null, "available", 1),
            readRegistryDriver: async (targetDriverId) => {
              const item = records(
                (await adminControl("/regulatory-registry/drivers")).items,
              ).find((d) => d.driverId === targetDriverId);
              requireFact(item, "R14 canonical Registry driver required");
              return item;
            },
            readRegistryVehicle: async (targetVehicleId) => {
              const item = records(
                (await adminControl("/regulatory-registry/vehicles")).items,
              ).find((v) => v.vehicleId === targetVehicleId);
              requireFact(item, "R14 canonical Registry vehicle required");
              return item;
            },
            readRegistryContracts: async (targetVehicleId) =>
              records(
                (await adminControl("/regulatory-registry/contracts")).items,
              ).filter((c) => c.vehicleId === targetVehicleId),
            readRegistryPolicies: async (targetVehicleId) =>
              records(
                (await adminControl("/regulatory-registry/policies")).items,
              ).filter((p) => p.vehicleId === targetVehicleId),
            readRenewalTargets: () =>
              call(
                "fleet",
                "/control-plane-proxy/fleet-partner/supply-renewals/targets",
              ),
            readDriverReadiness: (targetDriverId) =>
              call(
                "fleet",
                `/control-plane-proxy/fleet-partner/readiness/drivers/${encodeURIComponent(targetDriverId)}`,
              ),
            readVehicleReadiness: (targetVehicleId) =>
              call(
                "fleet",
                `/control-plane-proxy/fleet-partner/readiness/vehicles/${encodeURIComponent(targetVehicleId)}`,
              ),
            readFleetSubmission: (submissionId) =>
              call(
                "fleet",
                `/control-plane-proxy/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}`,
              ),
            readFleetRenewalSubmissions: async (submissionType, subjectId) => {
              const query = new URLSearchParams({
                submissionType,
                [submissionType === "profile_correction"
                  ? "subjectDriverId"
                  : "subjectVehicleId"]: subjectId,
              });
              return (
                await call(
                  "fleet",
                  `/control-plane-proxy/fleet-partner/supply-submissions?${query}`,
                )
              ).items;
            },
            readPreRenewalCandidates: async () => dispatchContext.preCandidates,
            openFleetRenewalNew: async (
              submissionType,
              subjectId,
              targetPlateNo,
            ) => {
              const params =
                submissionType === "profile_correction"
                  ? new URLSearchParams({
                      submissionType,
                      driverId: subjectId,
                    })
                  : new URLSearchParams({
                      submissionType,
                      vehicleId: subjectId,
                      plateNo: targetPlateNo,
                    });
              const scope = { submissionType };
              await r14Steps.run(
                "renewal-page-navigation",
                scope,
                async (note) => {
                  const nav = await fleetPage.goto(
                    `${origins.fleet}/supply/renewals/new?${params}`,
                    { timeout: 15_000 },
                  );
                  if (nav) note({ status: nav.status() });
                  requireFact(
                    nav?.status() === 200 &&
                      nav.headers()["x-drts-candidate-sha"] === runtime,
                    "R14 actual Fleet renewal new page runtime",
                  );
                },
              );
              await r14Steps.run("renewal-form-input", scope, async () => {
                await expect(
                  fleetPage.getByText(
                    /Showing fallback renewal targets|目前顯示 fallback 續期標的資料/,
                  ),
                ).toHaveCount(0);
                await fleetPage
                  .locator("#form-new-renewal-submissionType")
                  .selectOption(submissionType);
                if (submissionType === "profile_correction") {
                  await fleetPage
                    .locator("#form-new-renewal-subjectDriverId")
                    .selectOption(subjectId);
                  await fleetPage
                    .locator("#form-new-renewal-driver-licenseExpiry")
                    .fill(renewedUntil);
                  await fleetPage
                    .locator("#form-new-renewal-driver-registrationExpiry")
                    .fill(renewedUntil);
                } else {
                  await fleetPage
                    .locator("#form-new-renewal-subjectVehicleId")
                    .selectOption(subjectId);
                  await expect(
                    fleetPage.locator("#form-new-renewal-vehicle-plateNo"),
                  ).toHaveValue(targetPlateNo);
                }
              });
            },
            createFleetRenewalDraft: (submissionType, subjectId) =>
              captureR14UiPost(
                fleetPage,
                origins.fleet,
                "/fleet-partner/supply-submissions/renewals",
                runtime,
                () =>
                  fleetPage
                    .getByRole("button", { name: /^(建立草稿|Create draft)$/ })
                    .click(),
                custodyBeforeForward(
                  "fleet",
                  `renewal.create.${submissionType}`,
                  subjectId,
                ),
                {
                  steps: r14Steps,
                  scope: { submissionType },
                  request: "draft-request",
                  response: "draft-response",
                },
              ),
            uploadFleetRenewalDocument: async (spec) => {
              const scope = {
                submissionType: spec.submissionType,
                documentType: spec.documentType,
              };
              const detailUrl = `${origins.fleet}/supply/submissions/${encodeURIComponent(spec.submissionId)}`;
              await r14Steps.run("detail-navigation", scope, async (note) => {
                if (fleetPage.url().startsWith(detailUrl)) return;
                const nav = await fleetPage.goto(detailUrl, {
                  timeout: 15_000,
                });
                if (nav) note({ status: nav.status() });
                requireFact(
                  nav?.status() === 200 &&
                    nav.headers()["x-drts-candidate-sha"] === runtime,
                  "R14 actual Fleet submission detail page runtime",
                );
              });
              await r14Steps.run("detail-form-ready", scope, async () => {
                await expect(
                  fleetPage.getByText(
                    /Showing fallback submission detail|目前顯示 fallback submission detail/,
                  ),
                ).toHaveCount(0);
                await fleetPage
                  .locator("#upload-doc-type")
                  .selectOption(spec.documentType);
              });
              await r14Steps.run("file-date-input", scope, async () => {
                const fixture = getOperationalDocumentFixture(
                  "application/pdf",
                  `r14-demo-${spec.submissionType}-${spec.documentType}.pdf`,
                );
                await fleetPage.locator("#upload-file").setInputFiles({
                  name: fixture.originalFileName,
                  mimeType: fixture.contentType,
                  buffer: fixture.bytes,
                });
                await fleetPage
                  .locator("#upload-effective-from")
                  .fill(spec.effectiveFrom);
                await fleetPage
                  .locator("#upload-effective-until")
                  .fill(spec.effectiveUntil);
              });
              const stopObserving = observeR14DocumentUpload(
                fleetPage,
                origins.fleet,
                spec.submissionId,
                r14Steps,
                scope,
              );
              try {
                return await captureR14UiPost(
                  fleetPage,
                  origins.fleet,
                  `/fleet-partner/supply-submissions/${encodeURIComponent(spec.submissionId)}/documents/confirm`,
                  runtime,
                  () =>
                    clickUploadUntilScannerReady(
                      fleetPage,
                      origins.fleet,
                      spec.submissionId,
                      () =>
                        fleetPage
                          .getByRole("button", {
                            name: /^(建立 upload intent 並確認|Create upload intent and confirm)$/,
                          })
                          .click(),
                    ),
                  custodyBeforeForward(
                    "fleet",
                    `renewal.upload.${spec.documentType}`,
                    spec.submissionId,
                  ),
                  {
                    steps: r14Steps,
                    scope,
                    request: "document-confirm-request",
                    response: "document-confirm-response",
                  },
                  R14_SCANNER_COLD_START_BUDGET_MS + 15_000,
                );
              } finally {
                stopObserving();
              }
            },
            readbackFleetDocument: async (submissionId, documentId) => {
              const downloaded = await tx.call(
                "fleet",
                `/control-plane-proxy/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}/documents/${encodeURIComponent(documentId)}/download`,
                { raw: true, expected: [200] },
              );
              const digest = hash(downloaded.bytes);
              return {
                sha256: digest,
                readbackSha256: digest,
                bytes: downloaded.bytes.length,
                scanState: "clean",
              };
            },
            submitFleetRenewal: (submissionId) =>
              captureR14UiPost(
                fleetPage,
                origins.fleet,
                `/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}/submit`,
                runtime,
                () =>
                  fleetPage
                    .locator('[data-drt-operation="fleet-submit"]')
                    .click(),
                custodyBeforeForward("fleet", "renewal.submit", submissionId),
                {
                  steps: r14Steps,
                  scope: r14Steps.scope,
                  request: "submit-request",
                  response: "submit-response",
                },
              ),
            openAdminSupplyReview: async (submissionId) => {
              const nav = await adminPage.goto(
                `${origins.admin}/supply-review/${encodeURIComponent(submissionId)}`,
                { timeout: 15_000 },
              );
              requireFact(
                nav?.status() === 200 &&
                  nav.headers()["x-drts-candidate-sha"] === runtime,
                "R14 actual Admin supply-review detail page runtime",
              );
              await expect(
                adminPage.locator('[data-screen-id="PSR-DETAIL-01"]'),
              ).toBeVisible();
            },
            startAdminSupplyReview: (submissionId) =>
              captureR14UiPost(
                adminPage,
                origins.admin,
                `/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/start`,
                runtime,
                () =>
                  adminPage
                    .locator('[data-drt-operation="admin-start-review"]')
                    .click(),
                custodyBeforeForward(
                  "admin",
                  "renewal.review.start",
                  submissionId,
                ),
                {
                  steps: r14Steps,
                  scope: r14Steps.scope,
                  request: "review-start-request",
                  response: "review-start-response",
                },
              ),
            approveAdminSupplyReview: async (submissionId) => {
              await adminPage
                .locator('[data-drt-operation="admin-approve"]')
                .click();
              return captureR14UiPost(
                adminPage,
                origins.admin,
                `/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/approve`,
                runtime,
                () =>
                  adminPage
                    .getByRole("button", {
                      name: /^(確認核可|Confirm approval)$/,
                    })
                    .click(),
                custodyBeforeForward(
                  "admin",
                  "renewal.review.approve",
                  submissionId,
                ),
                {
                  steps: r14Steps,
                  scope: r14Steps.scope,
                  request: "review-approve-request",
                  response: "review-approve-response",
                },
              );
            },
            readAudit: async (submissionId) =>
              records(
                (await call("admin", "/control-plane-proxy/audit?auditId="))
                  .items,
              ).filter((a) => a.resourceId === submissionId),
            readInitialDispatchState: readDispatchJobState,
            readDispatchJobState,
            releaseOrderExceptionHold: async (command) => {
              requireFact(
                command.orderId === dispatchContext.orderId,
                "r14-stage-b:release-exception-hold-order-mismatch",
              );
              const released = await opsControl(
                `/orders/${encodeURIComponent(command.orderId)}/resolve-exception-hold`,
                {
                  method: "POST",
                  body: {
                    resolution: command.resolution,
                    reason: command.reason,
                    traceId: command.traceId,
                  },
                },
              );
              return {
                orderId: text(released.orderId),
                status: text(released.status),
                reservationHoldStatus:
                  released.reservationHoldStatus === null ||
                  released.reservationHoldStatus === undefined
                    ? null
                    : String(released.reservationHoldStatus),
              };
            },
            reopenOrderDispatch: async (command) => {
              requireFact(
                command.orderId === dispatchContext.orderId,
                "r14-stage-b:reopen-dispatch-order-mismatch",
              );
              const reopened = await opsControl(
                `/orders/${encodeURIComponent(command.orderId)}/dispatch`,
                {
                  method: "POST",
                  body: { mode: command.mode },
                  headers: { "Idempotency-Key": command.idempotencyKey },
                },
              );
              return {
                dispatchJobId: text(reopened.dispatchJobId),
                status: text(reopened.status),
                ...(typeof reopened.orderId === "string"
                  ? { orderId: reopened.orderId }
                  : {}),
              };
            },
            redispatchOrder: async (command) => {
              requireFact(
                command.orderId === dispatchContext.orderId,
                "r14-stage-b:redispatch-order-mismatch",
              );
              const result = await opsControl(
                `/orders/${encodeURIComponent(command.orderId)}/redispatch`,
                {
                  method: "POST",
                  body: {
                    reasonCode: command.reasonCode,
                    reasonNote: command.reasonNote,
                    expectedAssignmentVersion:
                      command.expectedAssignmentVersion,
                    idempotencyKey: command.idempotencyKey,
                  },
                  headers: { "Idempotency-Key": command.idempotencyKey },
                },
              );
              return {
                dispatchJobId: text(result.dispatchJobId),
                status: text(result.status),
                ...(typeof result.orderId === "string"
                  ? { orderId: result.orderId }
                  : {}),
              };
            },
            readPostRenewalCandidates: async (activeDispatchJobId) => {
              postRenewalCandidates = records(
                (
                  await opsControl(
                    `/dispatch/tasks/${encodeURIComponent(activeDispatchJobId)}/candidates?includeIneligible=true`,
                  )
                ).items,
              );
              return postRenewalCandidates;
            },
            onReadinessObserved: recordR14Readiness,
            onDispatchStateObserved: recordR14DispatchState,
            exceptionHoldReleaseTraceId: `${nonce}-r14-stage-b-release-hold`,
            reopenDispatchIdempotencyKey: `${nonce}-r14-stage-b-dispatch-after-renewal`,
            redispatchIdempotencyKey: `${nonce}-r14-stage-b-redispatch`,
            steps: r14Steps,
          });
          evidence.record({
            stage: "r14-stage-b-expiry-denial-and-renewal-dispatch-restored",
            orderId: dispatchContext.orderId,
            driverId: r14StageB.driverId,
            vehicleId: r14StageB.vehicleId,
            submissionId: r14StageB.renewals.insuranceUpdate.submissionId,
            code: r14StageB.postRenewalVerification.dispatchRecoveryAction,
            result: "observed",
          });
          return {
            dispatchJobId:
              r14StageB.postRenewalVerification.activeDispatchJobId,
            candidates: postRenewalCandidates,
          };
        } finally {
          await Promise.all([fleetPage.close(), adminPage.close()]);
        }
      };
      await finalizer.checkpoint("first-supply-provisioning");
      try {
        await runExistingR14("provision");
      } finally {
        driverId = firstSupply.driverId;
        vehicleId = firstSupply.vehicleId;
        deviceId = firstSupply.deviceId;
        bindingId = firstSupply.bindingId;
        invitation = firstSupply.invitation;
      }
      requireFact(driverId && vehicleId, "first approved own supply required");
      const ownPlateNo = text(firstSupply.plateNo);

      const currentFees = object((await referral("/api/referral/fees")).data);
      requireFact(
        currentFees.disclosureVersion === PASSENGER_FEE_DISCLOSURE_VERSION &&
          currentFees.contentHash === PASSENGER_FEE_CONTENT_HASH,
        "runtime exact fee copy version",
      );
      if (!currentFees.acknowledgedAt) {
        const response = page.waitForResponse(
          (item) =>
            item.url() === origins.referral + "/api/referral/fees" &&
            item.request().method() === "POST",
        );
        await page.locator('[data-drt-operation="referral-fee-agree"]').click();
        requireFact(
          (await response).ok(),
          "actual browser first fee acknowledgement",
        );
      }
      const feesReadback = object((await referral("/api/referral/fees")).data);
      requireFact(
        feesReadback.disclosureVersion === currentFees.disclosureVersion &&
          feesReadback.contentHash === currentFees.contentHash &&
          typeof feesReadback.acknowledgedAt === "string" &&
          Number.isFinite(Date.parse(feesReadback.acknowledgedAt)),
        "canonical first fee acknowledgement readback",
      );
      evidence.record({
        stage: currentFees.acknowledgedAt
          ? "canonical-existing-fee-acknowledgement-readback"
          : "browser-first-fee-acknowledgement",
        result: "observed",
      });

      const pickupAddress = "新北市板橋區縣民大道二段7號";
      const dropoffAddress = "臺北市信義區市府路1號";
      const passengerName = `合成測試 ${nonce.slice(-10)}`;
      await page.locator('input[name="scheduledAt"]').fill("");
      await page.locator('input[name="passengerName"]').fill(passengerName);
      await page.locator('input[name="passengerPhone"]').fill(phone);
      // The existing form defaults to these addresses. Make a real edit before
      // waiting, so this waits for this intent's quote rather than an old response.
      await page.locator('input[name="pickupAddress"]').fill("");
      await page.getByRole("radio", { name: "標準車", exact: true }).check();
      const currentQuoteRequests = new Set<PlaywrightRequest>();
      const observedQuoteTasks: Promise<ObjectData>[] = [];
      const quotesById = new Map<string, ObjectData>();
      const matchesQuoteIntent = (request: PlaywrightRequest) => {
        if (
          request.url() !== `${origins.referral}/api/referral/quote` ||
          request.method() !== "POST"
        )
          return false;
        const body = object(request.postDataJSON());
        return (
          body.entrySlug === ENTRY &&
          body.pickupAddress === pickupAddress &&
          body.dropoffAddress === dropoffAddress &&
          body.vehicleType === "standard" &&
          !body.scheduledAt
        );
      };
      page.on("request", (request) => {
        if (matchesQuoteIntent(request)) currentQuoteRequests.add(request);
      });
      const readCurrentQuote = async (response: PlaywrightResponse) => {
        requireFact(
          response.status() === 200 &&
            response.headers()["x-drts-candidate-sha"] === runtime,
          "real Geo tariff quote response",
        );
        const proposal = object(object(await response.json()).data);
        const requested = object(response.request().postDataJSON());
        requireFact(
          proposal.pickupAddress === pickupAddress &&
            proposal.dropoffAddress === dropoffAddress &&
            proposal.vehicleType === requested.vehicleType &&
            proposal.timingMode === "immediate" &&
            proposal.requestedScheduledAt === null &&
            proposal.fixedPrice === false &&
            proposal.isGuaranteed === false &&
            proposal.quotedFareSource === "platform_pricing_rule",
          "current nonfixed Geo intent quote",
        );
        quotesById.set(text(proposal.quoteId), proposal);
        return proposal;
      };
      page.on("response", (response) => {
        if (!currentQuoteRequests.has(response.request())) return;
        const task = readCurrentQuote(response);
        observedQuoteTasks.push(task);
        void task.catch(() => undefined); // Rejected observations are awaited below.
      });
      const quoteResponse = page.waitForResponse((response) =>
        currentQuoteRequests.has(response.request()),
      );
      await page.locator('input[name="pickupAddress"]').fill(pickupAddress);
      await page.locator('input[name="dropoffAddress"]').fill(dropoffAddress);
      const response = await quoteResponse;
      const quote = await readCurrentQuote(response);
      text(quote.quoteId);
      const pickup = object(quote.pickup);
      evidence.record({
        stage: "actual-nonguaranteed-estimate-not-payment",
        quoteId: text(quote.quoteId),
        estimatedMinMinor: integer(quote.estimatedMinMinor),
        estimatedMaxMinor: integer(quote.estimatedMaxMinor),
      });
      requireFact(
        typeof pickup.lat === "number" && typeof pickup.lng === "number",
        "actual Geo quote coordinates",
      );
      const heartbeat = async (
        taskId: string | null,
        workState: string,
        sequenceNo: number,
      ) => {
        const result = await call(
          "driver",
          "/api/driver/location-heartbeats/batch",
          {
            method: "POST",
            body: {
              items: [
                {
                  eventId: randomUUID(),
                  deviceId,
                  driverId,
                  vehicleId,
                  taskId,
                  sequenceNo,
                  recordedAt: now(),
                  lat: pickup.lat,
                  lng: pickup.lng,
                  accuracyM: 5,
                  workState,
                  appState: "foreground",
                  transportMode: "foreground",
                  networkType: "wifi",
                },
              ],
            },
          },
        );
        const item = object(records(result.items)[0]);
        requireFact(
          item.accepted === true && item.currentLocationUpdated === true,
          "normal simulation GPS observation accepted",
        );
      };
      if (r14Manifest?.decision !== "stageB")
        await heartbeat(null, "available", 1);
      let resolveOriginalResponse!: (response: BookingAckResponse) => void;
      let rejectOriginalResponse!: (error: unknown) => void;
      const originalResponse = new Promise<BookingAckResponse>(
        (resolve, reject) => {
          resolveOriginalResponse = resolve;
          rejectOriginalResponse = reject;
        },
      );
      let routeStarted = false;
      // The main booking's one budget is the existing native request deadline.
      const mainBooking = new OriginalBookingOperation("main-original-booking");
      let finishOriginalRoute!: () => void;
      const originalRouteFinished = new Promise<void>((resolve) => {
        finishOriginalRoute = resolve;
      });
      // Retain the original native response wait's deadline/error semantics;
      // its browser body is never read after the real UI navigates.
      const browserResponseDeadline = page
        .waitForResponse(
          (response) =>
            response.url() === `${origins.referral}/api/referral/booking` &&
            response.request().method() === "POST",
        )
        .then(() => originalResponse);
      const bookingAck = observeOriginalBookingAck(
        Promise.race([originalResponse, browserResponseDeadline]),
        () => ({
          url: `${origins.referral}/api/referral/booking`,
          runtimeSha: runtime,
          journal: bookingState.journal,
          quote: bookingState.quote,
        }),
        (id) => {
          orderId = id;
        },
        evidence,
      );
      // Attach before clicking, including if the original fetch itself fails.
      void bookingAck.catch(() => undefined);
      await page.route(
        `${origins.referral}/api/referral/booking`,
        async (route) => {
          if (route.request().method() !== "POST") {
            await route.continue();
            return;
          }
          if (!mainBooking.open) {
            // A closed operation never sends and never mutates its owner state.
            await route.abort("blockedbyclient").catch(() => undefined);
            return;
          }
          routeStarted = true;
          try {
            const rawBody = text(
              route.request().postData(),
              "actual UI booking body required",
            );
            const actualCommand = object(JSON.parse(rawBody));
            // The UI may consume a later legitimate proposal for the same intent.
            // Select by its actual frozen command, never by response arrival order.
            await Promise.all([...observedQuoteTasks]);
            if (!mainBooking.open) {
              // Closed while draining quotes: no send and no owner state.
              await route.abort("blockedbyclient").catch(() => undefined);
              return;
            }
            const selected = quotesById.get(text(actualCommand.quoteId));
            requireFact(
              selected,
              "UI must consume an observed current Geo proposal",
            );
            requireFact(
              !bookingState.journal,
              "one frozen UI booking command only",
            );
            bookingState.quote = selected;
            const journal = new BookingWriteJournal(
              {
                definitionSha: definition,
                runtimeSha: runtime,
                nonce,
                entrySlug: ENTRY,
                partnerUserRef: SUBJECT,
                quoteId: text(selected.quoteId),
                feeDisclosureVersion: text(selected.feeDisclosureVersion),
                pickupAddress,
                dropoffAddress,
                passengerName,
                passengerPhone: phone,
                vehicleType:
                  selected.vehicleType === null
                    ? null
                    : text(selected.vehicleType),
              },
              (snapshot) =>
                persistPrivateJson(
                  `${DIRECTORY}/booking-write-journal.json`,
                  snapshot,
                ),
            );
            bookingState.journal = journal;
            await journal.beforeSend(
              rawBody,
              text(
                route.request().headers()["idempotency-key"],
                "actual UI booking key header required",
              ),
              async () => {
                // Recheck after the journal's durable persist await as well.
                const original = await mainBooking.send(() =>
                  route.fetch({
                    maxRedirects: 0,
                    maxRetries: 0,
                  }),
                );
                try {
                  await settleRoutedOriginalBookingAck(
                    original,
                    route.request(),
                    (response) => {
                      resolveOriginalResponse(response);
                      return bookingAck;
                    },
                    (bytes) =>
                      route.fulfill({ response: original, body: bytes }),
                  );
                } finally {
                  await original.dispose();
                }
              },
            );
          } catch (error) {
            const failure = originalBookingRouteFailure(error);
            if (mainBooking.open) bookingState.routeError = failure;
            rejectOriginalResponse(failure);
            evidence.record({
              stage: bookingState.journal?.current
                ? "booking:send-ACK-unknown"
                : "booking:command-or-journal-rejected-before-send",
              result: "failed",
            });
            await route.abort("blockedbyclient").catch(() => undefined);
          } finally {
            finishOriginalRoute();
          }
        },
      );
      let mainBookingSucceeded = false;
      try {
        const feeCheckbox = page.getByRole("checkbox", {
          name: "我已確認費用與優惠說明",
          exact: true,
        });
        await expect(feeCheckbox).not.toBeChecked();
        await expect(
          page.locator('[data-drt-operation="referral-create"]'),
        ).toBeDisabled();
        await feeCheckbox.check();
        await expect(feeCheckbox).toBeChecked();
        await finalizer.checkpoint("main-original-booking");
        mainBooking.arm(NATIVE_REQUEST_TIMEOUT_MS);
        await settleOriginalBookingOperation(
          () => page.locator('[data-drt-operation="referral-create"]').click(),
          bookingAck,
          mainBooking.signal,
          () => (routeStarted ? originalRouteFinished : undefined),
        );
        mainBookingSucceeded = true;
      } finally {
        // Close on every exit. A failed operation keeps its closed guard until
        // the page closes, so a late first POST is aborted, never sent.
        await closeOriginalBookingOperation(
          mainBooking,
          mainBookingSucceeded,
          () => page.unroute(`${origins.referral}/api/referral/booking`),
        );
      }
      if (bookingState.routeError) throw bookingState.routeError;
      requireFact(
        orderId && bookingState.quote,
        "frozen same-order booking ACK required before progression",
      );
      evidence.record({
        stage: "UI-consumed-Geo-proposal",
        orderId,
        quoteId: text(bookingState.quote.quoteId),
        estimatedMinMinor: integer(bookingState.quote.estimatedMinMinor),
        estimatedMaxMinor: integer(bookingState.quote.estimatedMaxMinor),
      });
      evidence.record({
        stage: "owned-public-Demo-order-created",
        orderId,
        driverId,
        vehicleId,
      });
      const order = await getOrder();
      assertBusinessOrderProduct(order, text(bookingState.quote.quoteId));
      const dispatched = await opsControl(
        `/orders/${encodeURIComponent(orderId)}/dispatch`,
        {
          method: "POST",
          body: { mode: "auto" },
          headers: { "Idempotency-Key": `${nonce}-dispatch` },
        },
      );
      const initialDispatchJobId = text(dispatched.dispatchJobId);
      const candidates = await opsControl(
        `/dispatch/tasks/${encodeURIComponent(initialDispatchJobId)}/candidates?includeIneligible=true`,
      );
      const effectiveDispatch = await runExistingR14("dispatch", {
        orderId,
        dispatchJobId: initialDispatchJobId,
        initialJobStatus: text(dispatched.status ?? "reserved"),
        preCandidates: records(candidates.items),
      });
      const dispatchJobId = text(
        effectiveDispatch.dispatchJobId,
        "effective dispatch job required",
      );
      const effectiveCandidates = effectiveDispatch.candidates;
      const own = effectiveCandidates.find(
        (candidate) =>
          candidate.driverId === driverId && candidate.vehicleId === vehicleId,
      );
      requireFact(
        own,
        "approved durable own pair missing from normal candidates",
      );
      assertOwnPair(own, { driverId, vehicleId });
      await opsControl("/dispatch/assign", {
        method: "POST",
        body: { dispatchJobId, driverId, vehicleId },
        headers: { "Idempotency-Key": `${nonce}-assign` },
      });
      const taskList = await call("driver", "/api/driver/tasks");
      const tasks = records(taskList.items).filter(
        (item) => item.orderId === orderId,
      );
      requireFact(tasks.length === 1, "exactly one own Driver task");
      const soleTask = tasks[0];
      requireFact(soleTask, "own Driver task record required");
      const taskId = text(soleTask.taskId);
      const assignmentId = text(soleTask.assignmentId);
      const ownTask = { orderId, driverId, vehicleId, taskId };
      const assertCurrentTask = async () => {
        const task = await call(
          "driver",
          `/api/driver/tasks/${encodeURIComponent(taskId)}`,
        );
        assertTask(task, ownTask);
        requireFact(
          task.assignmentId === assignmentId &&
            task.dispatchJobId === dispatchJobId,
          "stable own dispatch assignment",
        );
        return task;
      };
      await assertCurrentTask();
      for (const [action, timeKey, state] of [
        ["accept", "acceptedAt", "assigned"],
        ["depart", "departedAt", "enroute"],
        ["arrived_pickup", "arrivedAt", "arrived"],
        ["start", "startedAt", "on_trip"],
      ] as const) {
        const body = {
          [timeKey]: now(),
          ...(action === "depart" ? { currentLocation: pickup } : {}),
        };
        await call(
          "driver",
          `/api/driver/tasks/${encodeURIComponent(taskId)}/${action}`,
          { method: "POST", body },
        );
        await assertCurrentTask();
        await heartbeat(
          taskId,
          state,
          ["accept", "depart", "arrived_pickup", "start"].indexOf(action) + 2,
        );
        evidence.record({
          stage: `bound-driver-${action}`,
          orderId,
          taskId,
          driverId,
          vehicleId,
        });
      }
      const completion = simulationCompletion(
        await getOrder(),
        `data:image/png;base64,${png.toString("base64")}`,
      );
      await call(
        "driver",
        `/api/driver/tasks/${encodeURIComponent(taskId)}/complete`,
        { method: "POST", body: completion },
      );
      const completedTask = await assertCurrentTask();
      requireFact(
        completedTask.status === "completed" &&
          (await getOrder()).status === "completed",
        "canonical same-order completed readback",
      );
      completed = true;
      await finalizer.checkpoint("main-order-completed");
      const completedOrderId = text(orderId);
      const history = object(
        (await referral(`/api/referral/history/${encodeURIComponent(orderId)}`))
          .data,
      );
      requireFact(
        history.orderId === orderId &&
          history.status === "completed" &&
          typeof history.completedAt === "string",
        "same-subject Referral completed history",
      );
      const receipt = object(
        (await referral(`/api/referral/receipt/${encodeURIComponent(orderId)}`))
          .data,
      );
      requireFact(
        receipt.orderId === orderId && receipt.status === "completed",
        "same-order Referral receipt",
      );
      const download = await referral(
        `/api/referral/receipt/${encodeURIComponent(orderId)}/download`,
        { raw: true, expected: [200] },
      );
      const txt = Buffer.from(download.bytes).toString("utf8");
      requireFact(
        download.headers.get("content-type")?.startsWith("text/plain") &&
          txt.includes(orderId) &&
          txt.includes("非正式稅務憑證"),
        "actual nonformal TXT bytes",
      );
      assertCompletedFare(completion, completedTask, history, receipt, txt);
      evidence.record({
        stage: "api-same-order-nonformal-TXT",
        orderId,
        bytes: download.bytes.length,
        sha256: hash(download.bytes),
      });

      const completedUrl = `${origins.referral}/embed/${ENTRY}?state=handoff&screen=completed&entryHost=${encodeURIComponent(host)}&orderId=${encodeURIComponent(completedOrderId)}`;
      const ratingUrl = `${origins.referral}/api/referral/rating/${encodeURIComponent(completedOrderId)}`;
      const isOwnRatingPost = (request: PlaywrightRequest) =>
        request.url() === ratingUrl && request.method() === "POST";
      const browserRatingRequests: PlaywrightRequest[] = [];
      page.on("request", (request) => {
        if (isOwnRatingPost(request)) browserRatingRequests.push(request);
      });
      const assertCompletedBrowserUrl = (value: URL) =>
        value.origin === origins.referral &&
        value.pathname === `/embed/${ENTRY}` &&
        value.searchParams.get("screen") === "completed" &&
        value.searchParams.get("orderId") === completedOrderId;
      // OutcomeScreen renders its selected score through the five star colors;
      // the buttons have stable accessible names, but no invented aria-pressed.
      const assertBrowserTwoStarSelection = async () => {
        const stars = page.getByRole("button", { name: /^評分 [1-5] 星$/ });
        await expect(stars).toHaveCount(5);
        const colors = await stars.evaluateAll((buttons) =>
          buttons.map((button) => window.getComputedStyle(button).color),
        );
        const [one, two, three, four, five] = colors;
        requireFact(
          one &&
            two &&
            three &&
            four &&
            five &&
            one === two &&
            two !== three &&
            three === four &&
            four === five,
          "browser shows exactly the original two selected stars",
        );
        return colors;
      };
      await page.goto(completedUrl);
      await expect(page).toHaveURL(assertCompletedBrowserUrl);
      await expect(page.getByText("行程已完成", { exact: true })).toBeVisible();
      const submitRating = page.getByRole("button", {
        name: "送出評分",
        exact: true,
      });
      await expect(submitRating).toBeDisabled();
      await expect(
        page.getByRole("switch", { name: "需要客服聯絡", exact: true }),
      ).toHaveCount(0);
      await page
        .getByRole("button", { name: "評分 2 星", exact: true })
        .click();
      const contactSwitch = page.getByRole("switch", {
        name: "需要客服聯絡",
        exact: true,
      });
      await expect(contactSwitch).toBeChecked();
      await expect(submitRating).toBeEnabled();
      const originalTwoStarColors = await assertBrowserTwoStarSelection();
      await expect(
        browserRatingRequests,
        "selecting stars must not submit a rating",
      ).toHaveLength(0);
      evidence.record({
        stage: "browser-two-star-selection-without-submission",
        orderId: completedOrderId,
        result: "observed",
      });
      await contactSwitch.click();
      await expect(contactSwitch).not.toBeChecked();
      await expect(
        browserRatingRequests,
        "contact switch must not submit a rating",
      ).toHaveLength(0);
      evidence.record({
        stage: "browser-contact-default-on-then-explicit-off",
        orderId: completedOrderId,
        result: "observed",
      });

      // Capture only the real UI's four business fields, before awaiting its ACK.
      // A missing response retains this command/key; no replacement is created.
      const capturedRatingRequest = page
        .waitForRequest(isOwnRatingPost)
        .then((request) => {
          const rawBody = text(
            request.postData(),
            "actual browser rating body required",
          );
          const body = Object.freeze(object(request.postDataJSON()));
          requireFact(
            Object.keys(body).sort().join(",") ===
              "contactRequested,idempotencyKey,orderId,score" &&
              body.orderId === completedOrderId &&
              body.score === 2 &&
              body.contactRequested === false,
            "actual UI same-order score2 contactfalse command",
          );
          const key = text(
            body.idempotencyKey,
            "original browser rating key required",
          );
          requireFact(
            JSON.stringify(body) === rawBody,
            "exact browser rating JSON retained for API replay",
          );
          browserRatingState.current = {
            state: "ack_unknown",
            orderId: completedOrderId,
            body,
            bodySha256: hash(Buffer.from(rawBody, "utf8")),
            idempotencyKey: key,
            recovery:
              "Preserve this original UI body/key. Read the same order and replay only this command after normal same-subject authentication; do not create another rating key or order.",
          };
          return { request, body };
        });
      const ratingResponsePromise = page.waitForResponse((response) =>
        isOwnRatingPost(response.request()),
      );
      // These still reject when awaited; avoid an unhandled rejection if the
      // click itself fails and the normal finally closes the browser context.
      void capturedRatingRequest.catch(() => undefined);
      void ratingResponsePromise.catch(() => undefined);
      await submitRating.click();
      const capturedRating = await capturedRatingRequest;
      const ratingBody = capturedRating.body;
      const ratingResponse = await ratingResponsePromise;
      requireFact(
        browserRatingState.current,
        "captured browser rating command required",
      );
      browserRatingState.current = {
        ...browserRatingState.current,
        responseStatus: ratingResponse.status(),
      };
      requireFact(
        browserRatingRequests.length === 1 &&
          browserRatingRequests[0] === capturedRating.request &&
          ratingResponse.request() === capturedRating.request,
        "one explicit browser rating POST and its original response",
      );
      if (!ratingResponse.ok())
        throw new JourneyFailure(
          "browser-rating:request",
          ratingResponse.status(),
        );
      requireFact(
        ratingResponse.headers()["x-drts-candidate-sha"] === runtime,
        "browser rating runtime SHA",
      );
      const ratingPayload = object(await ratingResponse.json());
      requireFact(
        ratingPayload.ok === true,
        "browser rating successful envelope",
      );
      const first = object(ratingPayload.data);
      requireFact(first.score === 2, "browser rating original score ACK");
      assertRatingReplay(first, first, completedOrderId);
      const caseNo = text(first.complaintCaseNo);
      browserRatingState.current = {
        ...browserRatingState.current,
        submittedAt: text(first.submittedAt),
      };
      browserRatingState.current = {
        ...browserRatingState.current,
        state: "acknowledged",
        caseNo,
      };
      await expect(
        page.getByRole("button", { name: "評分已送出", exact: true }),
      ).toBeDisabled();
      const firstCaseStatus = page
        .getByRole("status")
        .filter({ hasText: caseNo });
      await expect(firstCaseStatus).toContainText("不需客服聯絡，僅供內部檢視");
      evidence.record({
        stage: "browser-two-contactfalse-rating-acknowledged",
        orderId: completedOrderId,
        caseNo,
        status: ratingResponse.status(),
        sha256: browserRatingState.current.bodySha256,
        result: "observed",
      });

      // The following original API checks replay the captured browser body/key.
      // No comment/tags or new rating command are manufactured for the fixture.
      const replay = object(
        (
          await referral(
            `/api/referral/rating/${encodeURIComponent(orderId)}`,
            {
              method: "POST",
              body: ratingBody,
            },
          )
        ).data,
      );
      assertRatingReplay(first, replay, orderId);
      const changed = await referral(
        `/api/referral/rating/${encodeURIComponent(orderId)}`,
        { method: "POST", body: { ...ratingBody, score: 1 }, expected: [409] },
      );
      requireFact(changed.status === 409, "changed rating conflict409");
      const after = object(
        (
          await referral(
            `/api/referral/rating/${encodeURIComponent(orderId)}`,
            {
              method: "POST",
              body: ratingBody,
            },
          )
        ).data,
      );
      assertRatingReplay(first, after, orderId);
      const persistedHistory = object(
        (await referral(`/api/referral/history/${encodeURIComponent(orderId)}`))
          .data,
      );
      assertRatingReplay(
        first,
        {
          ...object(persistedHistory.rating),
          orderId: persistedHistory.orderId,
        },
        orderId,
      );
      requireFact(
        object(persistedHistory.rating).score === 2,
        "canonical history retains original browser score2",
      );
      const complaint = await opsControl(
        `/complaints/${encodeURIComponent(caseNo)}`,
      );
      requireFact(
        complaint.caseNo === caseNo && complaint.relatedOrderId === orderId,
        "canonical CRM same-order case",
      );
      requireFact(
        typeof complaint.description === "string" &&
          complaint.description.includes("同意客服聯繫：否"),
        "canonical CRM retains contactfalse",
      );
      const timeline = await opsControl(
        `/complaints/${encodeURIComponent(caseNo)}/timeline`,
      );
      requireFact(
        records(timeline.items).some(
          (item) =>
            item.caseNo === caseNo &&
            item.action === "case_created" &&
            typeof item.note === "string" &&
            item.note.includes("同意客服聯繫：否"),
        ),
        "canonical CRM creation timeline",
      );
      evidence.record({
        stage: "api-low-two-contactfalse-same-case-replay-and-conflict409",
        orderId,
        caseNo,
        result: "retained",
      });

      // Re-enter through the actual history card, not an API read standing in
      // for UI navigation. TripsScreen links show the shortened displayOrderNo,
      // not the raw canonical order number (see TripsScreen in passenger-embed.tsx).
      // A native Playwright assertion/timeout anywhere in this window is not a
      // JourneyFailure, so each named step records the fixed safe phase reached
      // before it, plus its closed class/code (same allowlisted facts as
      // closedPdfFailureFacts below), instead of losing this window to one bare
      // generic placeholder that cannot tell goto/count/href/click/assert apart.
      type HistoryRestorePhase =
        | "browser-history-restore-goto"
        | "browser-history-restore-card-count"
        | "browser-history-restore-href"
        | "browser-history-restore-click"
        | "browser-history-restore-assert";
      const historyPhase = async <T>(
        stage: HistoryRestorePhase,
        action: () => Promise<T>,
      ): Promise<T> => {
        evidence.record({
          stage,
          orderId: completedOrderId,
          caseNo,
          result: "observed",
        });
        try {
          return await action();
        } catch (error) {
          evidence.record({
            stage,
            orderId: completedOrderId,
            caseNo,
            ...closedPdfFailureFacts(error),
            result: "failed",
          });
          throw error;
        }
      };
      await historyPhase("browser-history-restore-goto", async () => {
        await page.goto(
          `${origins.referral}/embed/${ENTRY}?state=handoff&screen=trips&entryHost=${encodeURIComponent(host)}`,
        );
        await expect(page.getByText("我的行程", { exact: true })).toBeVisible();
      });
      const ownHistoryCard = await historyPhase(
        "browser-history-restore-card-count",
        async () => {
          const card = page.getByRole("link").filter({
            hasText: displayOrderNo(
              text(history.orderNo, "canonical history order number required"),
            ),
          });
          await expect(card).toHaveCount(1);
          return card;
        },
      );
      await historyPhase("browser-history-restore-href", async () => {
        const historyHref = new URL(
          text(await ownHistoryCard.getAttribute("href")),
          origins.referral,
        );
        requireFact(
          assertCompletedBrowserUrl(historyHref),
          "history card retains exact completed orderId",
        );
      });
      await historyPhase("browser-history-restore-click", async () => {
        await ownHistoryCard.click();
        await expect(page).toHaveURL(assertCompletedBrowserUrl);
      });
      await historyPhase("browser-history-restore-assert", async () => {
        await expect(
          page.getByText("行程已完成", { exact: true }),
        ).toBeVisible();
        for (const n of [1, 2, 3, 4, 5])
          await expect(
            page.getByRole("button", { name: `評分 ${n} 星`, exact: true }),
          ).toBeDisabled();
        const restoredTwoStarColors = await assertBrowserTwoStarSelection();
        requireFact(
          restoredTwoStarColors.every(
            (color, index) => color === originalTwoStarColors[index],
          ),
          "history restores the original selected-two browser color distribution",
        );
        const restoredContact = page.getByRole("switch", {
          name: "需要客服聯絡",
          exact: true,
        });
        await expect(restoredContact).not.toBeChecked();
        await expect(restoredContact).toBeDisabled();
        await expect(
          page.getByRole("button", { name: "評分已送出", exact: true }),
        ).toBeDisabled();
        await expect(
          page.getByRole("status").filter({ hasText: caseNo }),
        ).toContainText("不需客服聯絡，僅供內部檢視");
        requireFact(
          browserRatingRequests.length === 1,
          "history return must not resubmit rating",
        );
      });
      evidence.record({
        stage: "browser-history-card-restores-locked-two-contactfalse-case",
        orderId: completedOrderId,
        caseNo,
        result: "observed",
      });

      const receiptLink = page.getByRole("link", {
        name: "查看收據",
        exact: true,
      });
      const receiptHref = new URL(
        text(await receiptLink.getAttribute("href")),
        origins.referral,
      );
      requireFact(
        receiptHref.origin === origins.referral &&
          receiptHref.pathname === `/embed/${ENTRY}` &&
          receiptHref.searchParams.get("screen") === "receipt" &&
          receiptHref.searchParams.get("orderId") === completedOrderId,
        "browser receipt link retains original completed order",
      );
      await receiptLink.click();
      await expect(page).toHaveURL((url) => url.href === receiptHref.href);
      // The receipt header shows the original order's short order number; the
      // full number is on the receipt download and PDF.
      await expect(
        page.getByText(`訂單 ${displayOrderNo(text(receipt.orderNo))}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page.getByText(
          "本頁為乘車紀錄，非正式稅務憑證；付款及結算狀態以實際通知為準。",
          { exact: true },
        ),
      ).toBeVisible();
      const assertReceiptRow = async (label: string, value: string) => {
        // Actual DetailRow is one div containing label/value sibling spans.
        const spans = page
          .getByText(label, { exact: true })
          .locator("..")
          .locator(":scope > span");
        await expect(spans).toHaveCount(2);
        await expect(spans.nth(1)).toHaveText(value);
      };
      const fareRows: ReadonlyArray<readonly [string, number]> = [
        ["起步價", completion.actualFareBreakdown.startMinor],
        ["里程", completion.actualFareBreakdown.distanceMinor],
        ["時間", completion.actualFareBreakdown.delayMinor],
        ["夜間費", completion.actualFareBreakdown.nightMinor],
        ["合計", completion.fare.amountMinor],
      ];
      for (const [label, amountMinor] of fareRows)
        await assertReceiptRow(label, `NT$ ${amountMinor / 100}`);
      await assertReceiptRow("客服", "02-2944-0985");
      await assertReceiptRow("主管機關", "1999");
      await expect(
        page.getByText("付款及結算狀態未提供 · 經", { exact: false }),
      ).toBeVisible();
      evidence.record({
        stage: "browser-receipt-actualfare-nonformal-paymentunknown",
        orderId: completedOrderId,
        result: "observed",
      });
      const downloadLink = page.getByRole("link", {
        name: "下載收據",
        exact: true,
      });
      const downloadHref = new URL(
        text(await downloadLink.getAttribute("href")),
        origins.referral,
      );
      requireFact(
        downloadHref.origin === origins.referral &&
          downloadHref.pathname ===
            `/api/referral/receipt/${encodeURIComponent(completedOrderId)}/download`,
        "browser download link has exact same-order receipt endpoint",
      );
      const browserDownloadPromise = page.waitForEvent("download");
      void browserDownloadPromise.catch(() => undefined);
      await downloadLink.click();
      const browserDownload = await browserDownloadPromise;
      requireFact(
        browserDownload.url() === downloadHref.href &&
          browserDownload.suggestedFilename() ===
            `receipt-${completedOrderId}.txt` &&
          (await browserDownload.failure()) === null,
        "actual browser same-order TXT download",
      );
      const browserDownloadPath = text(
        await browserDownload.path(),
        "browser download file required",
      );
      const browserBytes = await readFile(browserDownloadPath);
      const browserTxt = browserBytes.toString("utf8");
      requireFact(
        browserTxt.includes(completedOrderId) &&
          browserTxt.includes("非正式稅務憑證"),
        "browser TXT same-order nonformal bytes",
      );
      assertCompletedFare(
        completion,
        completedTask,
        history,
        receipt,
        browserTxt,
      );
      await mkdir(DIRECTORY, { recursive: true });
      await writeFile(`${DIRECTORY}/own-receipt.txt`, browserBytes, {
        mode: 0o600,
      });
      evidence.record({
        stage: "browser-same-order-nonformal-TXT",
        orderId: completedOrderId,
        bytes: browserBytes.length,
        sha256: hash(browserBytes),
        result: "observed",
      });

      type PdfPhase =
        | "browser-pdf-consumer"
        | "browser-pdf-region"
        | "browser-pdf-response-fetch"
        | "browser-pdf-response-body"
        | "browser-pdf-content-parse"
        | "browser-pdf-download-action"
        | "browser-pdf-download-event"
        | "browser-pdf-download-file"
        | "browser-pdf-prepare-action"
        | "browser-pdf-share-capability"
        | "browser-pdf-share-action";
      const pdfPhase = async <T>(stage: PdfPhase, action: () => Promise<T>) => {
        evidence.record({
          stage,
          orderId: completedOrderId,
          result: "observed",
        });
        try {
          return await action();
        } catch (error) {
          evidence.record({
            stage,
            orderId: completedOrderId,
            ...closedPdfFailureFacts(error),
            result: "failed",
          });
          throw error;
        }
      };
      await pdfPhase("browser-pdf-consumer", async () => {
        const pdfRegion = page.getByRole("region", {
          name: "PDF乘車明細與分享",
          exact: true,
        });
        await pdfPhase("browser-pdf-region", () =>
          expect(pdfRegion).toBeVisible(),
        );
        const pdfUrl = `${origins.referral}/api/referral/receipt/${encodeURIComponent(completedOrderId)}/pdf`;
        const pdfFilename = `receipt-${completedOrderId}.pdf`;
        const expectedPdfText = [
          "乘車明細（非正式稅務憑證）",
          `行程 ID：${completedOrderId}`,
          `訂單編號：${text(receipt.orderNo)}`,
          pickupAddress,
          dropoffAddress,
          `實際車資合計：${text(receipt.formattedTotal)}`,
          `起步價：NT$ ${completion.actualFareBreakdown.startMinor / 100}`,
          `里程費：NT$ ${completion.actualFareBreakdown.distanceMinor / 100}`,
          `時間費：NT$ ${completion.actualFareBreakdown.delayMinor / 100}`,
          `夜間費：NT$ ${completion.actualFareBreakdown.nightMinor / 100}`,
          "付款及結算狀態未提供",
          "02-2944-0985",
          "1999",
        ];
        const validatePdfBytes = (bytes: Buffer) =>
          validateActualReceiptPdfBytes(bytes, expectedPdfText, (actual) =>
            pdfPhase("browser-pdf-content-parse", () => parsePdf(actual)),
          );
        const observePreparedPdfAction = async (
          action: () => Promise<void>,
        ) => {
          let resolveResponse!: (bytes: Buffer) => void;
          let rejectResponse!: (error: unknown) => void;
          const responseObserved = new Promise<Buffer>((resolve, reject) => {
            resolveResponse = resolve;
            rejectResponse = reject;
          });
          void responseObserved.catch(() => undefined);
          const observe = async (route: Route) => {
            try {
              // Fetch this browser request once and release the original server
              // bytes unchanged. Attachment downloads do not reliably expose a
              // readable Playwright Response after the browser consumes them.
              const response = await pdfPhase(
                "browser-pdf-response-fetch",
                () => route.fetch({ maxRedirects: 0 }),
              );
              const bytes = await pdfPhase("browser-pdf-response-body", () =>
                response.body(),
              );
              const headers = response.headers();
              await route.fulfill({ response, body: bytes });
              requireFact(
                route.request().method() === "GET" &&
                  route.request().url() === pdfUrl &&
                  response.url() === pdfUrl &&
                  response.status() === 200 &&
                  headers["x-drts-candidate-sha"] === runtime,
                "browser same-order PDF response and runtime",
              );
              requireFact(
                headers["content-type"]?.split(";")[0]?.trim() ===
                  "application/pdf" &&
                  headers["content-disposition"] ===
                    `attachment; filename="${pdfFilename}"` &&
                  /(?:^|,)\s*no-store\s*(?:,|$)/i.test(
                    headers["cache-control"] ?? "",
                  ) &&
                  bytes.length > 0,
                "actual nonformal PDF headers and bytes",
              );
              const declaredLength = headers["content-length"];
              if (declaredLength !== undefined)
                requireFact(
                  /^[0-9]+$/.test(declaredLength) &&
                    Number(declaredLength) === bytes.length,
                  "actual PDF declared byte length",
                );
              await validatePdfBytes(bytes);
              resolveResponse(bytes);
            } catch (error) {
              rejectResponse(error);
              await route.abort("failed").catch(() => undefined);
            }
          };
          await page.route(pdfUrl, observe, { times: 1 });
          let responseDeadline: ReturnType<typeof setTimeout> | undefined;
          try {
            await action();
            // Match the hosted action timeout; a successful click without its GET
            // must reach owned cleanup instead of waiting for the whole journey.
            responseDeadline = setTimeout(
              () =>
                rejectResponse(
                  new JourneyFailure("browser-pdf-response-timeout"),
                ),
              15_000,
            );
            return await responseObserved;
          } finally {
            clearTimeout(responseDeadline);
            await page.unroute(pdfUrl, observe);
          }
        };
        const pdfLink = pdfRegion.getByRole("link", {
          name: "下載 PDF 明細",
          exact: true,
        });
        requireFact(
          new URL(text(await pdfLink.getAttribute("href")), origins.referral)
            .href === pdfUrl &&
            (await pdfLink.getAttribute("download")) === pdfFilename,
          "mounted PDF link retains the exact completed order",
        );
        const pdfDownloadBytes = await consumeNativeReceiptPdfDownload(
          {
            waitForDownload: () =>
              pdfPhase("browser-pdf-download-event", () =>
                page.waitForEvent("download", { timeout: 15_000 }),
              ),
            click: () =>
              pdfPhase("browser-pdf-download-action", () =>
                pdfLink.click({ timeout: 15_000 }),
              ),
            readFile: (path) =>
              pdfPhase("browser-pdf-download-file", () => readFile(path)),
          },
          { url: pdfUrl, filename: pdfFilename },
          validatePdfBytes,
        );
        evidence.record({
          stage: "browser-same-order-nonformal-PDF-download",
          orderId: completedOrderId,
          bytes: pdfDownloadBytes.length,
          sha256: hash(pdfDownloadBytes),
          result: "observed",
        });

        const preparedResponse = await pdfPhase(
          "browser-pdf-prepare-action",
          () =>
            observePreparedPdfAction(() =>
              pdfRegion
                .getByRole("button", { name: "準備分享 PDF", exact: true })
                .click(),
            ),
        );
        // Capability uses the actual prepared response bytes and browser APIs,
        // without replacing navigator.share/canShare or creating a fake success.
        const canSharePdf = await pdfPhase("browser-pdf-share-capability", () =>
          page.evaluate(
            ({ bytes, filename }) => {
              const file = new File([Uint8Array.from(bytes)], filename, {
                type: "application/pdf",
              });
              return (
                typeof navigator.share === "function" &&
                typeof navigator.canShare === "function" &&
                navigator.canShare({ files: [file] })
              );
            },
            { bytes: Array.from(preparedResponse), filename: pdfFilename },
          ),
        );
        const pdfStatus = pdfRegion.getByRole("status");
        if (canSharePdf) {
          await expect(pdfStatus).toHaveText("PDF 已準備完成，請按分享。");
          await pdfPhase("browser-pdf-share-action", () =>
            pdfRegion
              .getByRole("button", { name: "分享 PDF 明細", exact: true })
              .click(),
          );
          await expect(pdfStatus).toHaveText(
            /^(已完成分享操作。|已取消分享，可重新準備。|尚未完成分享，請重試或下載 PDF。)$/,
          );
          const status = await pdfStatus.textContent();
          evidence.record({
            stage:
              status === "已完成分享操作。"
                ? "browser-pdf-native-share-resolved"
                : status === "已取消分享，可重新準備。"
                  ? "browser-pdf-native-share-cancelled"
                  : "browser-pdf-native-share-refused",
            orderId: completedOrderId,
            result: "observed",
          });
        } else {
          await expect(pdfStatus).toHaveText(
            "此瀏覽器不支援檔案分享；您可以下載 PDF 後再分享。",
          );
          await expect(pdfLink).toBeVisible();
          await expect(
            pdfRegion.getByRole("button", {
              name: "分享 PDF 明細",
              exact: true,
            }),
          ).toHaveCount(0);
          evidence.record({
            stage: "browser-pdf-native-share-unsupported",
            orderId: completedOrderId,
            result: "observed",
          });
        }
        evidence.record({
          stage: "browser-same-order-nonformal-PDF-prepared-response",
          orderId: completedOrderId,
          bytes: preparedResponse.length,
          sha256: hash(preparedResponse),
          result: "observed",
        });
        evidence.record({
          stage: "physical-OS-PDF-delivery-unverified",
          orderId: completedOrderId,
          result: "unexecuted",
        });
      });
      // Preserve the minimum main journey above, then observe four independent
      // owned orders. Immediate quote timing still creates reservation semantics.
      let cancellationSequence = 5; // Same real bound device, after main heartbeat 5.
      await finalizer.checkpoint("four-stage-cancellations");
      const runCancellations = handoffOwnCancellations(
        cancellationHandoff,
        runFourStageOwnedCancellations,
      );
      await runCancellations(
        {
          definitionSha: definition,
          runtimeSha: runtime,
          directory: DIRECTORY,
          nonce,
          entrySlug: ENTRY,
          partnerUserRef: SUBJECT,
          passengerId: text(
            passengerId,
            "canonical completed main passenger required",
          ),
          completedMainOrderId: orderId,
          driverId,
          vehicleId,
          pickupAddress,
          dropoffAddress,
          pickup,
          passengerName,
          passengerPhone: phone,
          photoDataUrl: `data:image/png;base64,${png.toString("base64")}`,
          evidence,
          referral,
          opsControl,
          adminControl,
          driver: (path, options) => call("driver", path, options),
          heartbeat: (id, state) =>
            heartbeat(id, state, ++cancellationSequence),
          cancelFromActualUI: async (id, expectedRefusal, checkpoint) => {
            const tripURL = page.url();
            // Observe the actual cancellation-window UI. A disabled button is
            // not an attempted UI cancellation; API refusal keeps separate provenance.
            const button = page.locator(
              '[data-drt-operation="referral-cancel"]',
            );
            const active = object(
              (await referral("/api/referral/active")).data,
            );
            const resolvedTrip = resolveActiveTripScreenOrder(
              active,
              id,
              page.url(),
              "current UI cancellation",
            );
            await expect(
              page
                .getByText(resolvedTrip.displayOrderNo, { exact: false })
                .first(),
            ).toBeVisible();
            const current = resolvedTrip.trip;
            const window = readCancellationWindowSnapshot(
              current.cancellationWindow,
            );
            if (window?.canCancel === false) {
              requireFact(
                expectedRefusal,
                "fresh created-window cancellation unexpectedly closed",
              );
              await expect(button).toBeDisabled();
              // The real UI correctly prevents this action. Observe its actual
              // disabled state, then verify refusal through the same normal
              // passenger BFF/identity. This is NOT a successful/attempted UI cancel.
              const command = {
                idempotencyKey: `${nonce}-cancel-policy-probe-${id}`,
              };
              const probe = await referral(
                `/api/referral/cancel/${encodeURIComponent(id)}`,
                {
                  method: "POST",
                  body: command,
                  expected: [200, 409],
                },
              );
              await expect(button).toBeDisabled();
              requireFact(
                new URL(page.url()).searchParams.get("orderId") === id &&
                  new URL(page.url()).searchParams.get("screen") === "trip",
                "closed UI stays on the selected trip during normal API policy probe",
              );
              return {
                ...probe,
                command,
                requestSource: "passenger-api-policy-probe" as const,
                uiDisabled: true,
              };
            }
            const cancelPhase = async <T>(
              stage:
                | "browser-cancel-consumer"
                | "browser-cancel-response-capture"
                | "browser-cancel-route-fetch"
                | "browser-cancel-response-release"
                | "browser-cancel-action"
                | "browser-cancel-terminal-ui",
              action: () => Promise<T>,
            ) => {
              evidence.record({ stage, orderId: id, result: "observed" });
              try {
                return await action();
              } catch (error) {
                evidence.record({
                  stage,
                  orderId: id,
                  ...closedPdfFailureFacts(error),
                  result: "failed",
                });
                throw error;
              }
            };
            return cancelPhase("browser-cancel-consumer", async () => {
              // Unknown legacy metadata keeps the original enabled UI action.
              await expect(button).toBeEnabled();
              const cancelUrl = `${origins.referral}/api/referral/cancel/${encodeURIComponent(id)}`;
              type Captured = Awaited<
                ReturnType<typeof captureOriginalUiCancellation>
              >;
              let resolveResponse!: (value: Captured) => void;
              let rejectResponse!: (error: unknown) => void;
              const waiting = new Promise<Captured>((resolve, reject) => {
                resolveResponse = resolve;
                rejectResponse = reject;
              });
              void waiting.catch(() => undefined);
              const observe = async (route: Route) => {
                try {
                  const captured = await cancelPhase(
                    "browser-cancel-response-capture",
                    () =>
                      captureOriginalUiCancellation(
                        {
                          request: () => route.request(),
                          fetch: (options) =>
                            cancelPhase("browser-cancel-route-fetch", () =>
                              route.fetch(options),
                            ),
                          fulfill: (options) =>
                            cancelPhase("browser-cancel-response-release", () =>
                              route.fulfill(options),
                            ),
                        },
                        { url: cancelUrl, orderId: id, runtime },
                      ),
                  );
                  resolveResponse(captured);
                } catch (error) {
                  rejectResponse(error);
                  await route.abort("failed").catch(() => undefined);
                }
              };
              // Hosted C1 (2026-11-16) got a 200 ACK, never requested
              // screen=cancelled, then hung ~18 min in an un-timed read. Keep
              // bounded browser facts (codes, enums, counts, booleans only; no
              // URL, header value, console or DOM text) and bound every
              // diagnostic read so the original failure surfaces in time.
              const settle = <T, F>(
                work: Promise<T>,
                ms: number,
                fallback: F,
              ): Promise<T | F> => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                return Promise.race<T | F>([
                  work.catch(() => fallback),
                  new Promise<F>((resolve) => {
                    timer = setTimeout(() => resolve(fallback), ms);
                  }),
                ]).finally(() => clearTimeout(timer));
              };
              const screenOf = (value: string) => {
                try {
                  const url = new URL(value);
                  if (url.origin !== origins.referral) return "FOREIGN";
                  const screen = url.searchParams.get("screen");
                  return screen === "trip" ||
                    screen === "cancelled" ||
                    screen === "trips"
                    ? screen
                    : "OTHER";
                } catch {
                  return "OTHER";
                }
              };
              const netErrorOf = (value: string | undefined) =>
                value && /^net::ERR_[A-Z_]{1,60}$/.test(value)
                  ? value
                  : value
                    ? "OTHER"
                    : "UNKNOWN";
              const isMainNavigation = (request: PlaywrightRequest) => {
                try {
                  return (
                    request.isNavigationRequest() &&
                    request.frame().parentFrame() === null
                  );
                } catch {
                  return false;
                }
              };
              const browser: OriginalCancellationBrowserFacts = {
                cancelResponse: null,
                cancelRequestFailure: null,
                navigations: [],
                committedScreens: [],
                consoleErrors: 0,
                pageErrors: 0,
                dom: [],
              };
              const onBrowserResponse = (response: PlaywrightResponse) => {
                if (response.url() !== cancelUrl) return;
                const headers = response.headers();
                const encoding = headers["content-encoding"];
                const length = Number(headers["content-length"]);
                browser.cancelResponse = {
                  status: response.status(),
                  contentEncoding: !encoding
                    ? "none"
                    : ["gzip", "br", "deflate", "zstd", "identity"].includes(
                          encoding,
                        )
                      ? encoding
                      : "OTHER",
                  contentLength: Number.isSafeInteger(length) ? length : null,
                };
              };
              const onBrowserRequest = (request: PlaywrightRequest) => {
                if (
                  isMainNavigation(request) &&
                  browser.navigations.length < 10
                )
                  browser.navigations.push({
                    screen: screenOf(request.url()),
                    failure: null,
                  });
              };
              const onBrowserRequestFailed = (request: PlaywrightRequest) => {
                const failure = netErrorOf(request.failure()?.errorText);
                if (request.url() === cancelUrl)
                  browser.cancelRequestFailure = failure;
                else if (
                  isMainNavigation(request) &&
                  browser.navigations.length < 10
                )
                  browser.navigations.push({
                    screen: screenOf(request.url()),
                    failure,
                  });
              };
              const onBrowserFrame = (frame: {
                url(): string;
                parentFrame(): unknown;
              }) => {
                if (
                  frame.parentFrame() === null &&
                  browser.committedScreens.length < 10
                )
                  browser.committedScreens.push(screenOf(frame.url()));
              };
              const onBrowserConsole = (message: { type(): string }) => {
                if (message.type() === "error") browser.consoleErrors += 1;
              };
              const onBrowserPageError = () => {
                browser.pageErrors += 1;
              };
              const browserDom = async (
                phase: OriginalCancellationBrowserFacts["dom"][number]["phase"],
              ) => {
                const dom = await settle(
                  page.evaluate(() => {
                    const body = document.body?.innerText ?? "";
                    const action = document.querySelector(
                      '[data-drt-operation="referral-cancel"]',
                    );
                    const label = action?.textContent ?? "";
                    return {
                      readyState: [
                        "loading",
                        "interactive",
                        "complete",
                      ].includes(document.readyState)
                        ? document.readyState
                        : "OTHER",
                      endedView: body.includes("行程已結束或更新"),
                      cancelledView: body.includes("行程已取消"),
                      cancelButton: !action
                        ? ("absent" as const)
                        : label.includes("取消中")
                          ? ("pending" as const)
                          : label.includes("取消行程")
                            ? ("action" as const)
                            : ("OTHER" as const),
                      cancelButtonDisabled:
                        action instanceof HTMLButtonElement
                          ? action.disabled
                          : null,
                      cancelFailedBanner: body.includes("取消行程失敗"),
                    };
                  }),
                  5_000,
                  null,
                );
                if (dom && browser.dom.length < 10)
                  browser.dom.push({ phase, ...dom });
              };
              page.on("response", onBrowserResponse);
              page.on("request", onBrowserRequest);
              page.on("requestfailed", onBrowserRequestFailed);
              page.on("framenavigated", onBrowserFrame);
              page.on("console", onBrowserConsole);
              page.on("pageerror", onBrowserPageError);
              await page.route(cancelUrl, observe, { times: 1 });
              const deadline = setTimeout(
                () =>
                  rejectResponse(
                    new JourneyFailure("browser-cancel-response-timeout"),
                  ),
                15_000,
              );
              try {
                await cancelPhase("browser-cancel-action", () =>
                  button.click({ timeout: 15_000 }),
                );
                const captured = await waiting;
                const { payload } = captured;
                const responseFacts = originalCancellationResponseFacts(
                  captured,
                  {
                    orderId: id,
                    runtime,
                  },
                );
                await checkpoint({ response: responseFacts });
                const cancelledHeading = page
                  .getByText("行程已取消", { exact: true })
                  .first();
                // OutcomeScreen has no order-number label. Its server page
                // selects the exact history order from orderId (or errors), so
                // bind the real outcome DOM/route to that same URL and readback.
                const ownRoute = page
                  .getByText(
                    `${text(current.pickupAddress)} → ${text(current.dropoffAddress)}`,
                    { exact: true },
                  )
                  .first();
                const terminalCheckpoint = async (
                  phase: "before-wait" | "url-ready" | "rendered" | "failed",
                ) => {
                  // isVisible() has no timeout of its own; bound each read.
                  const dom = {
                    cancelledVisible: await settle(
                      cancelledHeading.isVisible(),
                      5_000,
                      null,
                    ),
                    ownRouteVisible: await settle(
                      ownRoute.isVisible(),
                      5_000,
                      null,
                    ),
                  };
                  if (phase === "before-wait" || phase === "failed")
                    await browserDom(phase);
                  await checkpoint({
                    response: responseFacts,
                    terminal: originalCancellationTerminalFacts(
                      page.url(),
                      { tripURL, orderId: id },
                      dom,
                      phase,
                    ),
                    browser: JSON.parse(
                      JSON.stringify(browser),
                    ) as OriginalCancellationBrowserFacts,
                  });
                };
                await cancelPhase("browser-cancel-terminal-ui", async () => {
                  if (captured.status === 200) {
                    await terminalCheckpoint("before-wait");
                    try {
                      await waitForOriginalCancellationTerminalUI(
                        page,
                        id,
                        async () => {
                          await terminalCheckpoint("url-ready");
                          await expect(cancelledHeading).toBeVisible();
                          await expect(ownRoute).toBeVisible();
                        },
                      );
                      await terminalCheckpoint("rendered");
                    } catch (error) {
                      // Diagnostic reads cannot replace the original failure.
                      await terminalCheckpoint("failed").catch(() => undefined);
                      throw error;
                    }
                  } else {
                    const afterDenial = object(
                      (await referral("/api/referral/active")).data,
                    );
                    const deniedTrip = object(afterDenial.trip);
                    requireFact(
                      deniedTrip.orderId === id,
                      "UI denial retains exact active order",
                    );
                    const deniedWindow = readCancellationWindowSnapshot(
                      deniedTrip.cancellationWindow,
                    );
                    const hasWindowUI =
                      (await page
                        .locator(
                          '[data-drt-operation="referral-cancellation-window"]',
                        )
                        .count()) === 1;
                    const rejectedByPolicy =
                      payload.error &&
                      object(payload.error).code === "ORDER_NOT_CANCELABLE";
                    // The window-aware UI closes this same snapshot after its real 409,
                    // including an originally unknown/rolling snapshot. Legacy UI keeps
                    // its original error Banner and enabled retry behavior.
                    if (
                      (hasWindowUI && rejectedByPolicy) ||
                      deniedWindow?.canCancel === false
                    )
                      await expect(button).toBeDisabled();
                    else await expect(button).toBeEnabled();
                    await expect(
                      page.getByText(text(object(payload.error).message), {
                        exact: true,
                      }),
                    ).toBeVisible();
                    requireFact(
                      new URL(page.url()).searchParams.get("orderId") === id &&
                        new URL(page.url()).searchParams.get("screen") ===
                          "trip",
                      "denial retains selected trip URL",
                    );
                  }
                });
                return {
                  status: captured.status,
                  data: captured.data,
                  headers: captured.headers,
                  bytes: captured.bytes,
                  command: captured.command,
                  requestSource: "actual-ui" as const,
                  uiDisabled:
                    captured.status === 200 ? false : await button.isDisabled(),
                };
              } finally {
                clearTimeout(deadline);
                page.off("response", onBrowserResponse);
                page.off("request", onBrowserRequest);
                page.off("requestfailed", onBrowserRequestFailed);
                page.off("framenavigated", onBrowserFrame);
                page.off("console", onBrowserConsole);
                page.off("pageerror", onBrowserPageError);
                // unroute() can wait on an in-flight handler; never let cleanup
                // hold the journey past its own failure.
                const unrouted = await settle(
                  page.unroute(cancelUrl, observe).then(() => true),
                  10_000,
                  false,
                );
                if (!unrouted)
                  evidence.record({
                    stage: "browser-cancel-unroute-timeout",
                    orderId: id,
                    result: "failed",
                  });
              }
            });
          },
          capture: async (name, id, screen) => {
            // Keep the denied page intact: navigating would clear its real error Banner.
            if (!name.endsWith("-denied"))
              await page.goto(
                `${origins.referral}/embed/${ENTRY}?state=handoff&screen=${screen}&orderId=${encodeURIComponent(id)}`,
              );
            if (screen === "trip") {
              const active = object(
                (await referral("/api/referral/active")).data,
              );
              const resolvedTrip = resolveActiveTripScreenOrder(
                active,
                id,
                page.url(),
                "capture active trip",
              );
              await expect(
                page
                  .getByText(resolvedTrip.displayOrderNo, { exact: false })
                  .first(),
              ).toBeVisible();
              const current = resolvedTrip.trip;
              const window = readCancellationWindowSnapshot(
                current.cancellationWindow,
              );
              const button = page.locator(
                '[data-drt-operation="referral-cancel"]',
              );
              const hasWindowUI =
                (await page
                  .locator(
                    '[data-drt-operation="referral-cancellation-window"]',
                  )
                  .count()) === 1;
              if (
                window?.canCancel === false ||
                (name.endsWith("-denied") && hasWindowUI)
              )
                await expect(button).toBeDisabled();
              else await expect(button).toBeEnabled();
            } else {
              await expect(
                page
                  .getByText(
                    screen === "cancelled" ? "行程已取消" : "行程已完成",
                    { exact: false },
                  )
                  .first(),
              ).toBeVisible();
            }
            requireFact(
              new URL(page.url()).searchParams.get("orderId") === id,
              "actual selected-order screenshot binding",
            );
            await mkdir(`${DIRECTORY}/cancellations`, { recursive: true });
            const file = `${DIRECTORY}/cancellations/${name}.png`;
            const bytes = await page.screenshot({ path: file, fullPage: true });
            return { file, bytes: bytes.length, sha256: hash(bytes) };
          },
        },
        cancellations,
      );
      // BUREAU-EXISTING-LOW-RATING-FOUR-CONTACT-COMBINATIONS-COVERAGE-20261028:
      // main keeps its original 2/false browserRatingWrite; the other three <=2
      // combinations use the same-run C2/C3/C4 orders after their normal Driver
      // completion. Same real OutcomeScreen controls, one original POST each.
      const lowRatingPrefix = `${origins.referral}/api/referral/rating/`;
      const lowRatingPosts = new Map<string, number>();
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().startsWith(lowRatingPrefix)
        ) {
          const id = decodeURIComponent(
            request.url().slice(lowRatingPrefix.length),
          );
          lowRatingPosts.set(id, (lowRatingPosts.get(id) ?? 0) + 1);
        }
      });
      let lowRatingOrderId = "";
      const lowRatingPostCount = () =>
        lowRatingPosts.get(lowRatingOrderId) ?? 0;
      const lowRatingSubmit = () =>
        page.getByRole("button", {
          name: /^(送出評分|重送原評分|評分已送出|送出中…)$/,
        });
      const lowRatingContact = () =>
        page.getByRole("switch", { name: "需要客服聯絡", exact: true });
      // OutcomeScreen colors the selected prefix of its five star buttons.
      const readSelectedStars = async () => {
        const stars = page.getByRole("button", { name: /^評分 [1-5] 星$/ });
        await expect(stars).toHaveCount(5);
        const colors = await stars.evaluateAll((buttons) =>
          buttons.map((button) => window.getComputedStyle(button).color),
        );
        const boundary = colors.findIndex((color) => color !== colors[0]);
        const selected = boundary === -1 ? colors.length : boundary;
        return colors
          .slice(selected)
          .every((color) => color === colors[selected])
          ? selected
          : -1;
      };
      await finalizer.checkpoint("low-rating-matrix");
      await runLowRatingMatrix(
        {
          definitionSha: definition,
          runtimeSha: runtime,
          directory: DIRECTORY,
          mainOrderId: completedOrderId,
          mainRating: browserRatingState.current,
          cancellations,
          evidence,
          referral,
          opsControl,
          browser: {
            open: async (id) => {
              lowRatingOrderId = id;
              await page.goto(
                `${origins.referral}/embed/${ENTRY}?state=handoff&screen=completed&entryHost=${encodeURIComponent(host)}&orderId=${encodeURIComponent(id)}`,
              );
              await expect(page).toHaveURL(
                (value) =>
                  value.origin === origins.referral &&
                  value.searchParams.get("screen") === "completed" &&
                  value.searchParams.get("orderId") === id,
              );
              await expect(
                page.getByText("行程已完成", { exact: true }),
              ).toBeVisible();
              const submit = lowRatingSubmit();
              await expect(submit).toHaveCount(1);
              return {
                submitLabel: ((await submit.textContent()) ?? "").trim(),
                submitDisabled: await submit.isDisabled(),
                contactSwitchCount: await lowRatingContact().count(),
                ratingPostCount: lowRatingPostCount(),
              };
            },
            selectScore: async (score) => {
              await page
                .getByRole("button", { name: `評分 ${score} 星`, exact: true })
                .click();
              await expect(lowRatingContact()).toHaveCount(1);
              await expect(lowRatingSubmit()).toBeEnabled();
              return {
                selectedStars: await readSelectedStars(),
                contactChecked: await lowRatingContact().isChecked(),
                submitEnabled: await lowRatingSubmit().isEnabled(),
                ratingPostCount: lowRatingPostCount(),
              };
            },
            toggleContact: async () => {
              const contact = lowRatingContact();
              const before = await contact.isChecked();
              await contact.click();
              if (before) await expect(contact).not.toBeChecked();
              else await expect(contact).toBeChecked();
              return {
                contactChecked: await contact.isChecked(),
                ratingPostCount: lowRatingPostCount(),
              };
            },
            submit: async (id, beforeForward) => {
              const url = `${lowRatingPrefix}${encodeURIComponent(id)}`;
              type Captured = {
                status: number;
                runtimeSha: string | undefined;
                bytes: Uint8Array;
              };
              let resolveResponse!: (value: Captured) => void;
              let rejectResponse!: (error: unknown) => void;
              const waiting = new Promise<Captured>((resolve, reject) => {
                resolveResponse = resolve;
                rejectResponse = reject;
              });
              void waiting.catch(() => undefined);
              // Journal the original UI body/key before it is forwarded; a
              // journal failure aborts it. No retry or replacement command.
              const observe = async (route: Route) => {
                try {
                  const request = route.request();
                  requireFact(
                    request.method() === "POST" && request.url() === url,
                    "low-rating exact original browser POST",
                  );
                  await beforeForward(
                    text(request.postData(), "actual browser rating body"),
                  );
                  const response = await route.fetch({
                    maxRedirects: 0,
                    maxRetries: 0,
                    timeout: 15000,
                  });
                  const bytes = await response.body();
                  requireFact(
                    bytes.length <= 1024 * 1024,
                    "bounded low-rating response",
                  );
                  const captured = {
                    status: response.status(),
                    runtimeSha: response.headers()["x-drts-candidate-sha"],
                    bytes: new Uint8Array(bytes),
                  };
                  await route.fulfill({ response, body: bytes });
                  resolveResponse(captured);
                } catch (error) {
                  rejectResponse(error);
                  await route.abort("failed").catch(() => undefined);
                }
              };
              await page.route(url, observe, { times: 1 });
              const deadline = setTimeout(
                () =>
                  rejectResponse(
                    new JourneyFailure("low-rating-response-timeout"),
                  ),
                15_000,
              );
              try {
                await lowRatingSubmit().click({ timeout: 15_000 });
                const captured = await waiting;
                return { ...captured, ratingPostCount: lowRatingPostCount() };
              } finally {
                clearTimeout(deadline);
                await page.unroute(url, observe);
              }
            },
            readLocked: async (id, caseNo) => {
              requireFact(
                id === lowRatingOrderId,
                "low-rating same open order",
              );
              const submit = page.getByRole("button", {
                name: "評分已送出",
                exact: true,
              });
              await expect(submit).toBeDisabled();
              const status = page
                .getByRole("status")
                .filter({ hasText: caseNo });
              await expect(status).toHaveCount(1);
              const contact = lowRatingContact();
              await expect(contact).toHaveCount(1);
              return {
                submitLabel: ((await submit.textContent()) ?? "").trim(),
                submitDisabled: await submit.isDisabled(),
                selectedStars: await readSelectedStars(),
                contactChecked: await contact.isChecked(),
                contactDisabled: await contact.isDisabled(),
                statusText: (await status.textContent()) ?? "",
                ratingPostCount: lowRatingPostCount(),
              };
            },
          },
        },
        lowRatings,
      );
      // Supplemental observations on the same completed order/session; see
      // REFERRAL-DEMO-HOSTED-DISPLAY-OBSERVATIONS-20261023. No extra booking.
      const unassignedCancellation = cancellations.find(
        (stage) => stage.stage === "unassigned",
      );
      displayObservations = await runDisplayObservations({
        page,
        referral,
        evidence,
        referralOrigin: origins.referral,
        entrySlug: ENTRY,
        entryHost: host,
        completedOrderId,
        unassignedCancelledOrderId: unassignedCancellation?.orderId,
        nonce,
        directory: DIRECTORY,
        definitionSha: definition,
        runtimeSha: runtime,
      });
      const completedOrderForReport = await getOrder();
      const controlledOrderIds = [
        completedOrderId,
        ...cancellations
          .map((stage) => stage.orderId)
          .filter(
            (candidate): candidate is string =>
              typeof candidate === "string" && candidate.trim().length > 0,
          ),
      ];
      // TEN03–06 extend this same managed FULL caller. The original main order,
      // journal and all C1–C4 observations above retain their own custody.
      const reportCase = async (
        name: keyof typeof supplementalArtifacts.reportDirectories,
        source: ObjectData,
        expected: NonNullable<
          Parameters<
            typeof runOwnedDailyReportDownloads
          >[0]["supplementalExpected"]
        >,
        task = completedTask,
      ) => {
        const report = await runOwnedDailyReportDownloads({
          context,
          page,
          opsOrigin: origins.ops,
          opsHeaders: (url) => tx.headers("ops", url),
          readCanonicalOrders: () => opsControl("/orders"),
          order: source,
          completedTask: task,
          supplementalExpected: expected,
          entrySlug: ENTRY,
          controlledOrderIds,
          driverId: text(driverId),
          vehicleId: text(vehicleId),
          plateNo: ownPlateNo,
          pickupAddress,
          dropoffAddress,
          directory: supplementalArtifacts.reportDirectories[name],
          definitionSha: definition,
          runtimeSha: runtime,
          recoveryOnly: RECOVERY_ONLY,
          evidence,
        });
        supplementalReports.push(report);
      };
      const getExtraOrder = async (id: string) => {
        const source = await opsControl(`/orders/${encodeURIComponent(id)}`);
        requireFact(
          source.orderId === id &&
            source.partnerEntrySlug === ENTRY &&
            object(source.passenger).passengerId === passengerId,
          "supplemental canonical same-subject ownership",
        );
        return source;
      };
      // Keep one exact booking route registered after the main booking's
      // normal cleanup. The newest supplemental handler receives its own POST;
      // after that handler is removed, a late POST is still blocked.
      const stableSupplementalBookingGuard = (() => {
        let ready: ReturnType<typeof page.route> | undefined;
        return (url: string) => {
          ready ??= page.route(url, async (route) => {
            if (route.request().method() !== "POST") {
              await route.continue();
              return;
            }
            await route.abort("blockedbyclient").catch(() => undefined);
          });
          return ready;
        };
      })();
      const bookExtraFromUI = async (
        name: SupplementalBookingName,
        intendedInput?: string,
      ) => {
        const state: (typeof extraBookings)[number] = { name, actions: [] };
        extraBookings.push(state); // Custody exists even when response/storage fails.
        assertNoForeignActive((await referral("/api/referral/active")).data);
        const scheduled = intendedInput
          ? new Date(intendedInput).toISOString()
          : undefined;
        const proposals = new Map<string, ObjectData>();
        const quoteTasks: Promise<void>[] = [];
        const observeQuote = (response: PlaywrightResponse) => {
          if (
            response.url() !== `${origins.referral}/api/referral/quote` ||
            response.request().method() !== "POST"
          )
            return;
          const requested = object(response.request().postDataJSON());
          if (
            requested.entrySlug !== ENTRY ||
            requested.pickupAddress !== pickupAddress ||
            requested.dropoffAddress !== dropoffAddress ||
            requested.vehicleType !== "standard" ||
            requested.scheduledAt !== scheduled
          )
            return;
          const pending = (async () => {
            requireFact(
              response.status() === 200 &&
                response.headers()["x-drts-candidate-sha"] === runtime,
              "supplemental actual UI quote runtime",
            );
            const proposal = object(object(await response.json()).data);
            requireFact(
              proposal.requestedScheduledAt === (scheduled ?? null) &&
                proposal.timingMode ===
                  (scheduled ? "scheduled" : "immediate") &&
                proposal.pickupAddress === pickupAddress &&
                proposal.dropoffAddress === dropoffAddress &&
                proposal.fixedPrice === false &&
                proposal.isGuaranteed === false &&
                proposal.feeDisclosureVersion ===
                  feesReadback.disclosureVersion &&
                proposal.feeContentHash === feesReadback.contentHash,
              "supplemental actual UI quote intent",
            );
            proposals.set(text(proposal.quoteId), proposal);
          })();
          quoteTasks.push(pending);
          void pending.catch(() => undefined);
        };
        page.on("response", observeQuote);
        let finish!: () => void, fail!: (e: unknown) => void;
        const settled = new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        });
        void settled.catch(() => undefined);
        // The same 25s operation budget also ends a never-settling UI click
        // and the route/quote drains below.
        const operation = new OriginalBookingOperation(
          "supplemental-original-booking",
        );
        const url = `${origins.referral}/api/referral/booking`;
        const handle = async (route: Route) => {
          if (!operation.open) {
            // A closed operation never sends and never mutates its owner state.
            await route.abort().catch(() => undefined);
            return;
          }
          try {
            requireFact(
              route.request().method() === "POST" &&
                route.request().url() === url,
              "supplemental original UI POST route binding",
            );
            requireFact(
              !state.journal,
              "one supplemental original UI booking only",
            );
            const raw = text(route.request().postData());
            const command = object(JSON.parse(raw));
            await Promise.all([...quoteTasks]);
            if (!operation.open) {
              // Closed while draining quotes: no send, owner state or write.
              await route.abort().catch(() => undefined);
              return;
            }
            const quote = proposals.get(text(command.quoteId));
            requireFact(
              quote,
              "supplemental UI consumes actual observed quote",
            );
            state.quote = quote;
            state.journal = new BookingWriteJournal(
              {
                definitionSha: definition,
                runtimeSha: runtime,
                nonce: `${nonce}-${name}`,
                entrySlug: ENTRY,
                partnerUserRef: SUBJECT,
                quoteId: text(quote.quoteId),
                feeDisclosureVersion: text(quote.feeDisclosureVersion),
                ...(scheduled === undefined
                  ? {}
                  : { expectedScheduledAt: scheduled }),
                pickupAddress,
                dropoffAddress,
                passengerName,
                passengerPhone: phone,
                vehicleType: "standard",
              },
              (snapshot) =>
                persistPrivateJson(
                  supplementalArtifacts.bookingJournals[name],
                  snapshot,
                ),
            );
            await persistPrivateJson(
              `${DIRECTORY}/TEN03-06/${name}/quote.json`,
              {
                definitionSha: definition,
                runtimeSha: runtime,
                intendedInput: intendedInput ?? null,
                quote,
              },
            );
            // An abandoned caller never receives a late first POST.
            requireFact(
              operation.open,
              "supplemental original booking within its operation budget",
            );
            await state.journal.beforeSend(
              raw,
              text(route.request().headers()["idempotency-key"]),
              async () => {
                // Recheck after the journal's durable persist await as well.
                const original = await operation.send(() => {
                  state.actions.push("booking");
                  return route.fetch({
                    maxRedirects: 0,
                    maxRetries: 0,
                    timeout: 15000,
                  });
                });
                try {
                  await settleRoutedOriginalBookingAck(
                    original,
                    route.request(),
                    (response) =>
                      observeOriginalBookingAck(
                        Promise.resolve(response),
                        () => ({
                          url,
                          runtimeSha: runtime,
                          journal: state.journal,
                          quote: state.quote,
                        }),
                        (id) => {
                          state.orderId = id;
                        },
                        evidence,
                      ),
                    (bytes) =>
                      route.fulfill({ response: original, body: bytes }),
                    operation.mark,
                  );
                } finally {
                  await original.dispose();
                  operation.mark("dispose-completed");
                }
              },
            );
            operation.mark("handler-finished");
            finish();
          } catch (error) {
            operation.mark("handler-failed");
            fail(originalBookingRouteFailure(error));
            await route.abort().catch(() => undefined);
          }
        };
        let succeeded = false;
        try {
          await page.goto(
            `${origins.referral}/embed/${ENTRY}?state=handoff&screen=book`,
          );
          await page.locator('input[name="passengerName"]').fill(passengerName);
          await page.locator('input[name="passengerPhone"]').fill(phone);
          await page
            .getByRole("radio", { name: "標準車", exact: true })
            .check();
          await page
            .locator('input[name="scheduledAt"]')
            .fill(intendedInput ?? "現在出發");
          await page.locator('input[name="pickupAddress"]').fill(pickupAddress);
          await page
            .locator('input[name="dropoffAddress"]')
            .fill(dropoffAddress);
          const agree = page.getByRole("checkbox", {
            name: "我已確認費用與優惠說明",
            exact: true,
          });
          await expect(agree).not.toBeChecked();
          await agree.check();
          const create = page.locator('[data-drt-operation="referral-create"]');
          await expect(create).toBeEnabled();
          await finalizer.checkpoint(`supplemental-${name}-original-booking`);
          await stableSupplementalBookingGuard(url);
          await page.route(url, handle);
          operation.arm(25_000, fail);
          await clickAndSettleOriginalBookingAck(
            () => create.click(),
            settled,
            operation.signal,
            operation.mark,
          );
          requireFact(
            state.orderId && state.journal && state.quote,
            "supplemental original booking ACK custody",
          );
          requireFact(
            state.orderId !== completedOrderId &&
              extraBookings.filter((b) => b.orderId === state.orderId)
                .length === 1,
            "supplemental independent exact order ID set",
          );
          controlledOrderIds.push(state.orderId);
          succeeded = true;
          return state as typeof state & {
            orderId: string;
            journal: BookingWriteJournal;
            quote: ObjectData;
          };
        } finally {
          page.off("response", observeQuote);
          // A failure (including setup before the 25s arm) closes at once and
          // keeps its closed guard until the page closes; success unroutes.
          let returned = false;
          try {
            await closeOriginalBookingOperation(
              operation,
              succeeded,
              async () => {
                await page.unroute(url, handle);
                operation.mark("unroute-completed");
                await Promise.all(quoteTasks);
                operation.mark("quote-drain-completed");
              },
            );
            returned = succeeded;
          } finally {
            // Diagnostics only, after close froze the trace: the stages still
            // outstanding at the 25s deadline (or at close). Never replaces
            // the original failure or a successful return.
            if (!returned) {
              try {
                for (const event of operation.phaseEvents())
                  evidence.record(event);
              } catch {
                // An evidence refusal never masks the operation outcome.
              }
            }
          }
        }
      };
      // Original C1 is the legal real null-final-driver/no-arrival source. Read
      // its original private journal; neither a one-driver list nor memory trace
      // is authority for durable global absence.
      requireFact(
        unassignedCancellation?.orderId &&
          unassignedCancellation.result === "observed" &&
          !unassignedCancellation.taskId &&
          !unassignedCancellation.assignmentId &&
          !unassignedCancellation.dispatchJobId,
        "original same-run C1 unassigned cancellation required",
      );
      const c1 = await getExtraOrder(unassignedCancellation.orderId);
      const c1Journal = JSON.parse(
        await readFile(
          `${DIRECTORY}/cancellations/unassigned-booking-write-journal.json`,
          "utf8",
        ),
      );
      await persistPrivateJson(
        `${DIRECTORY}/TEN03-06/C1-no-dispatch-source.json`,
        {
          definitionSha: definition,
          runtimeSha: runtime,
          orderId: c1.orderId,
          originalCaseFactsFile: unassignedCancellation.factsFile,
          originalBookingBodySha256: c1Journal.bodySha256,
          observedSameRunActions: ["booking", "cancel"],
          provenance:
            "original runFourStageOwnedCancellations unassigned branch; no dispatch action in this caller",
          canonical: {
            status: c1.status,
            cancelledAt: c1.cancelledAt,
            reservationWindowStart: c1.reservationWindowStart,
          },
          absenceQualification:
            "bounded caller sequence plus canonical/report facts; global task/trace absence pending complete authorized source",
        },
      );
      await reportCase(
        "C1-cancelled-null",
        c1,
        resolveExpectedCancelledDailyDispatchRecord(c1, c1Journal, {
          entrySlug: ENTRY,
          pickupAddress,
          dropoffAddress,
        }),
      );

      // Read actual approved/available owned supply separately from quotes.
      await adminControl(
        `/regulatory-registry/drivers/${encodeURIComponent(driverId)}/work-state`,
        {
          method: "POST",
          body: { workState: "available" },
        },
      );
      await heartbeat(null, "available", ++cancellationSequence);
      const actualOwnDriver = records(
        (await adminControl("/regulatory-registry/drivers")).items,
      ).find((d) => d.driverId === driverId);
      const actualOwnVehicle = records(
        (await adminControl("/regulatory-registry/vehicles")).items,
      ).find((v) => v.vehicleId === vehicleId);
      requireFact(
        actualOwnDriver?.workState === "available" &&
          actualOwnVehicle?.plateNo === ownPlateNo,
        "scheduled separate approved own available registry supply readback",
      );
      for (const [
        index,
        intendedInput,
      ] of futureTaipeiReservationIntents().entries()) {
        const name = (["reservation-1", "reservation-2"] as const)[index];
        requireFact(name, "bounded two reservation cases");
        const booking = await bookExtraFromUI(name, intendedInput);
        const after = await verifyOwnedReservationCancellation({
          intendedInput,
          journal: booking.journal,
          quote: booking.quote,
          orderId: booking.orderId,
          readOrder: () => getExtraOrder(booking.orderId),
          readWindow: async () => {
            const active = object(
              (await referral("/api/referral/active")).data,
            );
            const trip = object(active.trip);
            requireFact(
              trip.orderId === booking.orderId,
              "scheduled current own trip window",
            );
            return object(trip.cancellationWindow);
          },
          cancel: async () => {
            const url = `${origins.referral}/api/referral/cancel/${encodeURIComponent(booking.orderId)}`;
            let resolve!: (v: ObjectData) => void,
              reject!: (e: unknown) => void;
            const ack = new Promise<ObjectData>((yes, no) => {
              resolve = yes;
              reject = no;
            });
            void ack.catch(() => undefined);
            // The same 20s operation budget also ends a never-settling UI click.
            const expired = new AbortController();
            const timer = setTimeout(() => {
              const timeout = new JourneyFailure(
                "scheduled-original-cancel-timeout",
              );
              reject(timeout);
              expired.abort(timeout);
            }, 20_000);
            const handle = async (route: Route) => {
              try {
                booking.actions.push("cancel");
                const result = await captureOriginalUiCancellation(route, {
                  url,
                  orderId: booking.orderId,
                  runtime,
                });
                requireFact(
                  result.status === 200,
                  "scheduled original UI cancellation success",
                );
                resolve(object(result.data));
              } catch (error) {
                reject(error);
                await route.abort().catch(() => undefined);
              }
            };
            try {
              await page.goto(
                `${origins.referral}/embed/${ENTRY}?state=handoff&screen=trip&orderId=${encodeURIComponent(booking.orderId)}`,
              );
              await page.route(url, handle);
              return await clickAndSettleOriginalBookingAck(
                () =>
                  page
                    .locator('[data-drt-operation="referral-cancel"]')
                    .click(),
                ack,
                expired.signal,
              );
            } finally {
              clearTimeout(timer);
              await page.unroute(url, handle);
            }
          },
          persist: (facts) =>
            persistPrivateJson(
              `${DIRECTORY}/TEN03-06/${name}/cancellation.json`,
              facts,
            ),
        });
        booking.terminal = true;
        requireFact(
          toTaipeiServiceDate(text(after.reservationWindowStart)) ===
            intendedInput.slice(0, 10),
          "true Taipei scheduled report service day",
        );
        await reportCase(
          name,
          after,
          resolveExpectedCancelledDailyDispatchRecord(
            after,
            booking.journal.current!,
            { entrySlug: ENTRY, pickupAddress, dropoffAddress },
          ),
        );
      }
      const firstReservation = extraBookings.find(
        (b) => b.name === "reservation-1",
      );
      requireFact(
        firstReservation?.orderId && firstReservation.journal?.current,
        "first reservation original custody retained",
      );
      const firstReservationAfterBoth = await getExtraOrder(
        firstReservation.orderId,
      );
      await reportCase(
        "reservation-1-after-both",
        firstReservationAfterBoth,
        resolveExpectedCancelledDailyDispatchRecord(
          firstReservationAfterBoth,
          firstReservation.journal.current,
          { entrySlug: ENTRY, pickupAddress, dropoffAddress },
        ),
      );
      // Provision SECOND real supply through the original upload/review flow.
      await finalizer.checkpoint("second-supply-provisioning");
      await provisionSupply(extraSupply, `${nonce}-second`, {
        email: "owned-second@reserved.invalid",
        mobile: "0900000092",
      });
      const second = {
        driverId: text(extraSupply.driverId),
        vehicleId: text(extraSupply.vehicleId),
      };
      const driver2 = async (path: string, options: CallOptions = {}) =>
        object(
          (await extraSupply.transport.call("driver", path, options)).data,
        );
      let secondSequence = 0;
      const heartbeatSecond = async (
        taskId: string | null,
        workState: string,
      ) => {
        const accepted = await driver2(
          "/api/driver/location-heartbeats/batch",
          {
            method: "POST",
            body: {
              items: [
                {
                  eventId: randomUUID(),
                  deviceId: extraSupply.deviceId,
                  ...second,
                  taskId,
                  sequenceNo: ++secondSequence,
                  recordedAt: now(),
                  lat: pickup.lat,
                  lng: pickup.lng,
                  accuracyM: 5,
                  workState,
                  appState: "foreground",
                  transportMode: "foreground",
                  networkType: "wifi",
                },
              ],
            },
          },
        );
        const item = object(records(accepted.items)[0]);
        requireFact(
          item.accepted === true && item.currentLocationUpdated === true,
          "second own actor bound heartbeat accepted",
        );
      };
      await heartbeatSecond(null, "available");
      await heartbeat(null, "available", ++cancellationSequence);
      const redispatchBooking = await bookExtraFromUI("redispatched");
      await finalizer.checkpoint("redispatch-to-second");
      const redispatchResult = await runOwnedRedispatchToSecond({
        orderId: redispatchBooking.orderId,
        nonce: `${nonce}-redispatched`,
        first: { driverId, vehicleId },
        second,
        ops: async (path, options) => {
          if (options?.method === "POST") {
            redispatchBooking.actions.push(path);
            await persistPrivateJson(
              `${DIRECTORY}/TEN03-06/redispatched/actions.json`,
              {
                orderId: redispatchBooking.orderId,
                actions: redispatchBooking.actions,
                nextOriginalCommand: {
                  path,
                  body: options.body,
                  idempotencyKey: options.headers?.["Idempotency-Key"],
                },
              },
            );
          }
          return opsControl(path, options);
        },
        firstDriver: (path, options) => call("driver", path, options),
        secondDriver: driver2,
        persist: (facts) =>
          persistPrivateJson(
            `${DIRECTORY}/TEN03-06/redispatched/assignment-trace.json`,
            facts,
          ),
        completeSecond: async (task) => {
          const id = text(task.taskId);
          for (const [action, key, state] of [
            ["accept", "acceptedAt", "assigned"],
            ["depart", "departedAt", "enroute"],
            ["arrived_pickup", "arrivedAt", "arrived"],
            ["start", "startedAt", "on_trip"],
          ] as const) {
            await driver2(
              `/api/driver/tasks/${encodeURIComponent(id)}/${action}`,
              {
                method: "POST",
                body: {
                  [key]: now(),
                  ...(action === "depart" ? { currentLocation: pickup } : {}),
                },
              },
            );
            const current = await driver2(
              `/api/driver/tasks/${encodeURIComponent(id)}`,
            );
            requireFact(
              current.orderId === redispatchBooking.orderId &&
                current.driverId === second.driverId &&
                current.assignmentId === task.assignmentId,
              "second progression same owned task assignment",
            );
            await heartbeatSecond(id, state);
          }
          await driver2(
            `/api/driver/tasks/${encodeURIComponent(id)}/complete`,
            {
              method: "POST",
              body: simulationCompletion(
                await getExtraOrder(redispatchBooking.orderId),
                `data:image/png;base64,${png.toString("base64")}`,
              ),
            },
          );
          const completed = await driver2(
            `/api/driver/tasks/${encodeURIComponent(id)}`,
          );
          redispatchBooking.terminal = completed.status === "completed";
          return completed;
        },
      });
      const finalRedispatched = await getExtraOrder(redispatchBooking.orderId);
      const expectedRedispatched = resolveExpectedDailyDispatchRecord(
        finalRedispatched,
        redispatchResult.completedTask,
        {
          entrySlug: ENTRY,
          ...second,
          plateNo: text(extraSupply.plateNo),
          pickupAddress,
          dropoffAddress,
        },
      );
      await reportCase(
        "redispatched",
        finalRedispatched,
        {
          ...expectedRedispatched,
          caseKind: "redispatched",
          redispatchCount: 1,
          cancellationReason: null,
        },
        redispatchResult.completedTask,
      );
      // Existing normal FULL only: the four low-score and three selected
      // manual category cases already have durable own ACKs. These pages use
      // the original Admin/Ops JWTs and this run's BrowserContext.
      const runExistingR04R09 = async () => {
        requireFact(
          opsControlRole === "ops" &&
            browserRatingState.current?.state === "acknowledged" &&
            displayObservations?.manualComplaint.result === "observed" &&
            lowRatings.every(
              (rating) =>
                rating.result === "observed" &&
                rating.state === "acknowledged" &&
                !!rating.caseNo &&
                !!rating.orderId,
            ),
          "R04/R09 original normal own cases and real Ops BFF required",
        );
        const mainRating = browserRatingState.current;
        const manualCases = displayObservations.manualComplaint.categories;
        requireFact(
          manualCases.length === 3 &&
            manualCases.every(
              (item) =>
                item.result === "observed" &&
                item.orderId === completedOrderId &&
                !!item.caseNo,
            ),
          "R09 exact original manual service/fare/lost_item ACKs",
        );
        const ownCases = [
          ...lowRatings.map((rating) => ({
            caseNo: text(rating.caseNo),
            orderId: text(rating.orderId),
            source: "lowRatingAuto" as const,
          })),
          ...manualCases.map((item) => ({
            caseNo: item.caseNo,
            orderId: item.orderId,
            source: "manual" as const,
            category: (
              {
                service: "driver_service",
                fare: "fare_dispute",
                lost_item: "lost_and_found",
              } as const
            )[item.category],
          })),
        ];
        const adminRole = {
          realm: "platform" as const,
          actorType: "platform_admin" as const,
          principalId,
          membershipId: text(identity.membershipId),
          sessionId: text(adminSessionId),
          scopes: Array.isArray(identity.scopes)
            ? (identity.scopes as string[])
            : [],
        };
        const opsRole = {
          realm: "ops" as const,
          actorType: "ops_user" as const,
          principalId: opsPrincipalId,
          membershipId: opsMembershipId,
          sessionId: text(opsSessionId),
          scopes: Array.isArray(opsScopes) ? (opsScopes as string[]) : [],
        };
        requireFact(
          identity.actorId === principalId &&
            adminRole.scopes.includes("reports:read") &&
            adminRole.scopes.includes("reports:write") &&
            adminRole.scopes.includes("audit:read") &&
            opsRole.scopes.includes("complaints:read") &&
            opsRole.scopes.includes("complaints:write") &&
            opsRole.scopes.includes("reports:read") &&
            opsRole.scopes.includes("audit:read"),
          "R04/R09 actual canonical Admin/Ops write and report scopes",
        );
        const readAdmin = (path: string) =>
          call("admin", `/control-plane-proxy${path}`);
        const readOps = (path: string) =>
          call("ops", `/control-plane-proxy${path}`);
        const auditItems = async (
          reader: (path: string) => Promise<ObjectData>,
          auditId: string,
        ) =>
          records(
            (await reader(`/audit?auditId=${encodeURIComponent(auditId)}`))
              .items,
          );
        const custodyBeforeForward =
          (role: "admin" | "ops", action: string, subjectId: string) =>
          async (intent: UiPostIntent, forward: () => Promise<void>) => {
            requireFact(
              intent.url.startsWith(origins[role] + "/control-plane-proxy/") &&
                intent.method === "POST" &&
                !!intent.requestId &&
                /^[a-f0-9]{64}$/.test(intent.bodySha256),
              "R04/R09 exact original same-realm POST intent before forwarding",
            );
            await finalizer.guardOperation(async (assertOpen) => {
              assertOpen();
              uiMutationAttempts.push({
                ...intent,
                action,
                role,
                subjectId,
                custody: "durable-before-forward",
              });
              // Reuse the existing journey evidence artifact and atomic writer.
              // A failed durable write aborts this exact route before its JWT
              // handler can forward the POST.
              await persistPrivateJson(
                `${DIRECTORY}/journey-evidence.json`,
                journeyEvidence({ status: "running", wholeRunPassed: false }),
              );
              assertOpen();
              await forward();
            });
          };
        const openPage = async (
          role: "admin" | "ops",
          url: string,
        ): Promise<Page> => {
          const ownPage = await context.newPage();
          try {
            const ownOrigin = role === "admin" ? origins.admin : origins.ops;
            await installVerifiedRoleRoute(ownPage, ownOrigin, role, tx);
            const navigation = await ownPage.goto(url, { timeout: 15_000 });
            requireFact(
              navigation?.status() === 200 &&
                navigation.headers()["x-drts-candidate-sha"] === runtime,
              "R04/R09 original page served runtime",
            );
            return ownPage;
          } catch (error) {
            await ownPage.close();
            throw error;
          }
        };
        const adminPage = await openPage(
          "admin",
          `${origins.admin}/p5-ratings/referral-monthly`,
        );
        try {
          await finalizer.checkpoint("r04-existing-current-month-governance");
          const adminSession = () => readBrowserRoleSession(adminPage, runtime);
          const governanceQuery = (month: string, ownDriver: string) =>
            new URLSearchParams({ periodMonth: month, driverId: ownDriver });
          const coachingRow = () =>
            adminPage
              .getByRole("table", {
                name: /coaching and termination handling records|司機月評分輔導與終止處理紀錄/,
              })
              .getByRole("row")
              .filter({ hasText: text(driverId) })
              .filter({ hasText: /Monthly average below|月平均低於/ });
          const governance = await runR04CurrentMonthGovernance({
            runtimeSha: runtime,
            role: adminRole,
            orderId: completedOrderId,
            driverId: text(driverId),
            caseNo: text(mainRating.caseNo),
            submittedAt: text(mainRating.submittedAt),
            score: 2,
            browserSession: adminSession,
            readReport: async (month, ownDriver) =>
              (await readAdmin(
                `/reports/referral-monthly-ratings?${governanceQuery(month, ownDriver)}`,
              )) as unknown as Awaited<
                ReturnType<
                  Parameters<
                    typeof runR04CurrentMonthGovernance
                  >[0]["readReport"]
                >
              >,
            readGovernance: async (month, ownDriver) =>
              (await readAdmin(
                `/reports/referral-monthly-ratings/governance?${governanceQuery(month, ownDriver)}`,
              )) as unknown as Awaited<
                ReturnType<
                  Parameters<
                    typeof runR04CurrentMonthGovernance
                  >[0]["readGovernance"]
                >
              >,
            readAudit: (auditId) => auditItems(readAdmin, auditId),
            open: async (month, ownDriver) => {
              await adminPage.getByLabel(/^(Month|月份)$/).fill(month);
              await adminPage
                .getByLabel(/^(Driver ID|駕駛 ID)$/)
                .fill(ownDriver);
              await adminPage
                .getByRole("button", {
                  name: /Search \/ refresh|查詢／重新整理/,
                })
                .click();
              await expect(
                adminPage.getByRole("region", {
                  name: /Monthly rating results|月評價結果/,
                }),
              ).toBeVisible();
              await expect(
                adminPage
                  .getByRole("row")
                  .filter({ hasText: completedOrderId }),
              ).toHaveCount(1);
            },
            evaluate: async () => {
              const receipt = await captureUiPost(
                adminPage,
                origins.admin,
                "/reports/referral-monthly-ratings/governance/evaluate",
                runtime,
                () =>
                  adminPage
                    .getByRole("button", {
                      name: /Evaluate \/ load|評估／載入/,
                    })
                    .click(),
                custodyBeforeForward(
                  "admin",
                  "referral-monthly-rating-governance.evaluate",
                  text(driverId),
                ),
              );
              await expect(coachingRow()).toHaveCount(1);
              return receipt;
            },
            dismiss: async (_recordId, reason) => {
              const row = coachingRow();
              await expect(row).toHaveCount(1);
              await row
                .getByRole("combobox", { name: /Handling outcome|處置結果/ })
                .selectOption("dismissed");
              await row
                .getByRole("textbox", { name: /Handling reason|處置原因/ })
                .fill(reason);
              return captureUiPost(
                adminPage,
                origins.admin,
                "/reports/referral-monthly-ratings/governance/outcomes",
                runtime,
                () =>
                  row
                    .getByRole("button", { name: /Save handling|儲存處置/ })
                    .click(),
                custodyBeforeForward(
                  "admin",
                  "referral-monthly-rating-governance.dismissed",
                  _recordId,
                ),
              );
            },
          });
          evidence.record({
            stage: "r04-own-current-month-ui-governance",
            // Evidence events are allowlisted; month, record and audit IDs
            // are not event fields (hosted run 44263223526 failed on them).
            orderId: governance.orderId,
            driverId: governance.driverId,
            result: "observed",
          });
        } finally {
          await adminPage.close();
        }
        const opsPage = await openPage(
          "ops",
          `${origins.ops}/complaints?caseNo=${encodeURIComponent(manualCases.find((item) => item.category === "service")!.caseNo)}`,
        );
        try {
          await finalizer.checkpoint("r09-existing-own-complaint-lifecycle");
          const reportMetrics = async (dimension: {
            businessArea: string;
            serviceProductCode: string;
          }) => {
            const subtitle = `${dimension.businessArea} · ${dimension.serviceProductCode}`;
            const card = opsPage
              .getByText(subtitle, { exact: true })
              .locator("xpath=ancestor::section[1]");
            await expect(card).toHaveCount(1);
            const metrics = card
              .getByText(
                /^(Monthly complaint statistics \(Bureau R09, Asia\/Taipei months\)|客訴每月統計（交通局 R09，Asia\/Taipei 月份）)$/,
              )
              .locator("..");
            await expect(metrics).toHaveCount(1);
            return metrics;
          };
          const assertOwnDrill = async (
            metrics: ReturnType<typeof opsPage.locator>,
            caseNo: string,
          ) => {
            const detail = metrics
              .getByText(/^(Drill-down:|明細：)/)
              .locator("xpath=ancestor::div[2]");
            await expect(detail).toHaveCount(1);
            await expect(
              detail.getByRole("list").getByText(caseNo, { exact: true }),
            ).toBeVisible();
            await detail
              .getByRole("button", { name: /^(Close|關閉)$/ })
              .click();
          };
          const lifecycle = await runR09OwnComplaintLifecycle({
            runtimeSha: runtime,
            role: opsRole,
            completedOrderId,
            cases: ownCases,
            browserSession: () => readBrowserRoleSession(opsPage, runtime),
            readCase: async (caseNo) =>
              (await readOps(
                `/complaints/${encodeURIComponent(caseNo)}`,
              )) as unknown as Awaited<
                ReturnType<
                  Parameters<typeof runR09OwnComplaintLifecycle>[0]["readCase"]
                >
              >,
            readOrder: (ownOrderId) =>
              readOps(`/orders/${encodeURIComponent(ownOrderId)}`),
            readTimeline: async (caseNo) =>
              records(
                (
                  await readOps(
                    `/complaints/${encodeURIComponent(caseNo)}/timeline`,
                  )
                ).items,
              ) as unknown as Awaited<
                ReturnType<
                  Parameters<
                    typeof runR09OwnComplaintLifecycle
                  >[0]["readTimeline"]
                >
              >,
            readAudit: (auditId) => auditItems(readOps, auditId),
            openCase: async (caseNo) => {
              requireFact(
                new URL(opsPage.url()).searchParams.get("caseNo") === caseNo,
                "R09 original Ops page exact own case selector",
              );
              await expect(
                opsPage.getByTestId("complaint-list-actions"),
              ).toBeVisible();
              await expect(
                opsPage.getByText(caseNo, { exact: true }).last(),
              ).toBeVisible();
            },
            action: async (action, caseNo, fields) => {
              const labels = {
                assign: /Assign \/ reassign|指派 \/ 重新指派/,
                notes: /Add note|新增備註/,
                resolve: /Resolve|結案處理/,
                close: /^Close$|關閉案件/,
              };
              await opsPage
                .getByTestId("complaint-list-actions")
                .getByRole("button", { name: labels[action] })
                .click();
              if (action === "assign") {
                await opsPage
                  .getByLabel(/Assignee ID|負責人 ID/)
                  .fill(text(fields.assigneeId));
                await opsPage
                  .getByLabel(/Assignment note|指派備註/)
                  .fill(text(fields.note));
              } else if (action === "notes") {
                await opsPage
                  .getByLabel(/Investigation note|調查備註/)
                  .fill(text(fields.note));
              } else {
                await opsPage
                  .getByLabel(/Resolution code|處理代碼/)
                  .selectOption(text(fields.resolutionCode));
                await opsPage
                  .getByLabel(/Closing note|結案備註/)
                  .fill(text(fields.closingNote));
              }
              const receipt = await captureUiPost(
                opsPage,
                origins.ops,
                `/complaints/${encodeURIComponent(caseNo)}/${action}`,
                runtime,
                () =>
                  opsPage
                    .getByRole("button", { name: /^(Confirm|確認)$/ })
                    .last()
                    .click(),
                custodyBeforeForward("ops", `complaint.${action}`, caseNo),
              );
              await expect(
                opsPage.getByTestId("complaint-action-audit-link"),
              ).toBeVisible();
              return receipt;
            },
            openReport: async (from, to) => {
              // Step markers (safe stage names only) show where a hosted run
              // stops; 2026-11-18 run 44270674003 stopped here with no
              // preview request ever reaching the Ops BFF.
              const step = (name: string) =>
                evidence.record({
                  stage: `r09-open-report:${name}`,
                  result: "observed",
                });
              const navigation = await opsPage.goto(`${origins.ops}/reports`, {
                timeout: 15_000,
              });
              step("page-loaded");
              requireFact(
                navigation?.status() === 200 &&
                  navigation.headers()["x-drts-candidate-sha"] === runtime,
                "R09 actual reports page runtime",
              );
              // /reports opens on the report-jobs tab; the six-month filters
              // live only in the operational tab (OperationalReportsPanel).
              // Hosted run 44420773723 timed out selecting the report type
              // without this click, as the daily-report consumer already does.
              await opsPage
                .getByRole("button", { name: /^(營運報表|Operational)$/ })
                .click();
              step("operational-tab");
              await opsPage
                .getByText(/^(Report type|報表類型)$/)
                .locator("..")
                .locator("select")
                .selectOption("six_month_operations_summary");
              step("type-selected");
              await opsPage
                .getByText(/^(Period from|期間起)$/)
                .locator("..")
                .locator('input[type="month"]')
                .fill(from);
              step("from-filled");
              await opsPage
                .getByText(/^(Period to|期間迄)$/)
                .locator("..")
                .locator('input[type="month"]')
                .fill(to);
              step("to-filled");
              const previewUrl = `${origins.ops}/control-plane-proxy/reports/operations-summary/preview`;
              const responsePromise = opsPage.waitForResponse(
                (response) =>
                  response.url().startsWith(previewUrl) &&
                  response.request().method() === "GET",
                { timeout: 15_000 },
              );
              await opsPage
                .getByRole("button", { name: /Load preview|載入預覽/ })
                .click();
              step("load-clicked");
              const response = await responsePromise;
              step("preview-response");
              requireFact(
                response.status() === 200 &&
                  response.headers()["x-drts-candidate-sha"] === runtime,
                "R09 original Ops UI preview runtime",
              );
              await expect(
                opsPage
                  .getByText(/Monthly complaint statistics|客訴每月統計/)
                  .first(),
              ).toBeVisible();
            },
            preview: async (from, to) =>
              records(
                (
                  await readOps(
                    `/reports/operations-summary/preview?${new URLSearchParams({ from, to })}`,
                  )
                ).items,
              ) as unknown as Awaited<
                ReturnType<
                  Parameters<typeof runR09OwnComplaintLifecycle>[0]["preview"]
                >
              >,
            inspectDrilldown: async (caseNo, month, source, dimension) => {
              const metrics = await reportMetrics(dimension);
              const row = metrics
                .getByRole("table")
                .first()
                .getByRole("row")
                .filter({ hasText: month });
              await expect(row).toHaveCount(1);
              await row
                .getByRole("button")
                .nth(source === "lowRatingAuto" ? 0 : 3)
                .click();
              await assertOwnDrill(metrics, caseNo);
            },
            inspectClosure: async (caseNo, month, dimension) => {
              const metrics = await reportMetrics(dimension);
              const monthly = metrics.getByRole("table").first();
              const monthRow = monthly
                .getByRole("row")
                .filter({ hasText: month });
              await expect(monthRow).toHaveCount(1);
              await monthRow.getByRole("button").nth(4).click();
              await assertOwnDrill(metrics, caseNo);
              const categoryTable = metrics.getByRole("table").nth(1);
              const categoryRow = categoryTable
                .getByRole("row")
                .filter({ hasText: month })
                .filter({ hasText: /Driver Service|司機服務/ });
              await expect(categoryRow).toHaveCount(1);
              await categoryRow.getByRole("button").nth(1).click();
              await assertOwnDrill(metrics, caseNo);
            },
          });
          evidence.record({
            stage: "r09-own-seven-case-ui-lifecycle-monthly-statistics",
            // Allowlisted event fields only; the lifecycle detail stays in RAM.
            caseNo: lifecycle.serviceCaseNo,
            result: "observed",
          });
          if (typeof runR10OperationsDownloads === "function") {
            await finalizer.checkpoint(
              "r10-existing-six-month-operations-downloads",
            );
            sixMonthOperationsDownloads = await runR10OperationsDownloads({
              context,
              page: opsPage,
              opsOrigin: origins.ops,
              opsHeaders: (url) => tx.headers("ops", url),
              role: opsRole,
              order: completedOrderForReport,
              entrySlug: ENTRY,
              cases: ownCases,
              serviceCaseNo: lifecycle.serviceCaseNo,
              closureMonth: lifecycle.closureMonth,
              r09From: lifecycle.from,
              r09To: lifecycle.to,
              readCase: async (caseNo) =>
                (await readOps(
                  `/complaints/${encodeURIComponent(caseNo)}`,
                )) as unknown as Awaited<
                  ReturnType<
                    Parameters<typeof runR10OperationsDownloads>[0]["readCase"]
                  >
                >,
              readOrder: (ownOrderId) =>
                readOps(`/orders/${encodeURIComponent(ownOrderId)}`),
              readTimeline: async (caseNo) =>
                records(
                  (
                    await readOps(
                      `/complaints/${encodeURIComponent(caseNo)}/timeline`,
                    )
                  ).items,
                ) as unknown as Awaited<
                  ReturnType<
                    Parameters<
                      typeof runR10OperationsDownloads
                    >[0]["readTimeline"]
                  >
                >,
              definitionSha: definition,
              runtimeSha: runtime,
              recoveryOnly: RECOVERY_ONLY,
              evidence,
            });
            evidence.record({
              stage: "r10-six-month-operations-ui-exports-verified",
              orderId: completedOrderId,
              caseNo: lifecycle.serviceCaseNo,
              result: "observed",
            });
          }
        } finally {
          await opsPage.close();
        }
      };
      await runExistingR04R09();
      // Restore the original completed positive filter/page/readback last.
      await finalizer.checkpoint("final-daily-report-readback");
      dailyReportDownloads = await runOwnedDailyReportDownloads({
        context,
        page,
        opsOrigin: origins.ops,
        opsHeaders: (url) => tx.headers("ops", url),
        readCanonicalOrders: () => opsControl("/orders"),
        order: completedOrderForReport,
        completedTask,
        entrySlug: ENTRY,
        fleetSupplyTenantId: TENANT,
        controlledOrderIds,
        driverId,
        vehicleId,
        plateNo: ownPlateNo,
        pickupAddress,
        dropoffAddress,
        directory: DIRECTORY,
        definitionSha: definition,
        runtimeSha: runtime,
        recoveryOnly: RECOVERY_ONLY,
        evidence,
      });
      // Original FULL only, AFTER all cancellation/low-rating/R12 consumers.
      // Failure retains those actual observations and fails the whole run.
      await finalizer.checkpoint("r08-existing-main-order-callcenter");
      r08Run = new R08ExistingFull({
        context,
        tx,
        finalizer,
        origin: origins.ops,
        runtimeSha: runtime,
        controlRole: opsControlRole,
        orderId: completedOrderId,
        phone,
        nonce,
        canonical: async () => {
          const source = await getOrder();
          const driver = records(
            (await adminControl("/regulatory-registry/drivers")).items,
          ).find((item) => item.driverId === driverId);
          const vehicle = records(
            (await adminControl("/regulatory-registry/vehicles")).items,
          ).find((item) => item.vehicleId === vehicleId);
          requireFact(
            driver && vehicle,
            "r08-original-qualified-supply-readback-required",
          );
          // Keep all completed-order custody, including recording/case effects;
          // only the nonbusiness read timestamp is excluded.
          const { updatedAt: _updatedAt, ...order } = source;
          void _updatedAt;
          const lifecycle = object(vehicle.supplyLifecycle);
          const dispatch = object(lifecycle.dispatch);
          return {
            order: {
              ...order,
              orderId: text(source.orderId),
              status: text(source.status),
            },
            supply: {
              driverId: text(driver.driverId),
              vehicleId: text(vehicle.vehicleId),
              known:
                driver.licensesValid === true &&
                driver.lifecycleStatus === "active" &&
                driver.dispatchEligible === true &&
                vehicle.dispatchableFlag === true &&
                vehicle.exclusivityApproved === true &&
                vehicle.insuranceStatus === "valid" &&
                dispatch.eligible === true,
              driver: {
                workState: driver.workState,
                licensesValid: driver.licensesValid,
                lifecycleStatus: driver.lifecycleStatus,
                dispatchEligible: driver.dispatchEligible,
                eligibilityBlockedReasons: driver.eligibilityBlockedReasons,
                deviceBindings: driver.deviceBindings,
              },
              vehicle: {
                plateNo: vehicle.plateNo,
                dispatchableFlag: vehicle.dispatchableFlag,
                exclusivityApproved: vehicle.exclusivityApproved,
                insuranceStatus: vehicle.insuranceStatus,
                dispatchEligible: dispatch.eligible,
                blockedReasons: dispatch.blockedReasons,
                contractStatus: object(lifecycle.contract).lifecycleStatus,
                offboardingStatus: object(lifecycle.offboarding).status,
              },
            },
          };
        },
      });
      await r08Run.run();
      evidence.record({
        stage: "r08-actual-ui-original-request-replay-readback",
        orderId: completedOrderId,
        result: "observed",
      });
    }
  } catch (error) {
    mainError = bookingState.routeError ?? error;
    evidence.failure(mainError);
    // Name the native class (closed labels only) of an unexpected failure.
    if (!(mainError instanceof JourneyFailure))
      evidence.record({
        stage: "unexpected-consumer-failure-class",
        ...closedPdfFailureFacts(mainError),
        result: "failed",
      });
  } finally {
    finalization = await finalizer.run(mainError ? "failed" : "completed");
  }
  if (mainError)
    throw mainError instanceof JourneyFailure
      ? mainError
      : new JourneyFailure("consumer-check-failed-see-allowlisted-evidence");
  requireFact(
    cleanupErrors.length === 0,
    "normal owned cleanup has unresolved failures",
  );
  requireFact(
    finalization?.artifacts.every((artifact) => artifact.outcome === "written"),
    "final evidence and custody persisted",
  );
  requireFact(
    finalization?.wholeRunPassed,
    "authoritative whole-run finalization passed",
  );

  // The original finally cleanup with the same order and ownership guards; it
  // now runs inside the finalizer budget with per-step durable outcomes. The
  // TEN03-06 custody and journey evidence are written afterwards as final
  // artifacts, so an exhausted budget can never drop them.
  async function finalizationPlan(cleanup: StepRunner) {
    if (RECOVERY_ONLY && orderId && !recoveryResolved) {
      cleanupErrors.push("recovery-only-original-order-not-terminal");
      evidence.record({
        stage: "recovery-only-original-order-not-terminal",
        orderId,
        result: "retained",
      });
    }
    if (exactSevenState) await exactSevenPlan(cleanup, exactSevenState);
    // Same order/supply guards need the original qualified state. R08 normal
    // callback/case/call terminal readbacks precede any supply/session revoke.
    if (r08Run)
      await cleanup("own-R08-callcenter-normal-terminalization", () =>
        r08Run!.cleanup(),
      );
    // Original C1–C4 per-case terminalization, before any supply offline or
    // binding/session revoke it depends on.
    if (cancellationCleanupNeeded(cancellationHandoff, cancellations))
      await cleanup("own-cancellation-cases-normal-terminalization", () =>
        completeOwnCancellationCleanup(cancellationHandoff, cancellations),
      );
    if (browserRatingState.current?.state === "ack_unknown") {
      cleanupErrors.push(
        "browser-rating-ACK-unknown-original-command-retained",
      );
      evidence.record({
        stage: "browser-rating-ACK-unknown-original-command-retained",
        orderId: browserRatingState.current.orderId,
        sha256: browserRatingState.current.bodySha256,
        result: "retained",
      });
    }
    for (const lowRating of lowRatings) {
      if (lowRating.slot === "main" || lowRating.state !== "ack_unknown")
        continue;
      cleanupErrors.push(
        `low-rating-${lowRating.slot}-ACK-unknown-original-command-retained`,
      );
      evidence.record({
        stage: `low-rating-${lowRating.slot}-ACK-unknown-original-command-retained`,
        ...(lowRating.orderId ? { orderId: lowRating.orderId } : {}),
        ...(lowRating.bodySha256 ? { sha256: lowRating.bodySha256 } : {}),
        result: "retained",
      });
    }
    if (bookingState.journal?.current?.state === "ack_unknown") {
      cleanupErrors.push("booking-ACK-unknown-possible-write");
      evidence.record({
        stage: "booking-ACK-unknown-possible-write",
        sha256: bookingState.journal.current.bodySha256,
        result: "retained",
      });
    }
    // No broad DB/GCS cleanup. Never cancel a pre-existing fixed-subject order.
    if (!RECOVERY_ONLY && orderId && !completed)
      await cleanup("own-order-normal-terminalization", async () => {
        await terminalizeOwnOrder(orderId!, getOrder, async (action) => {
          if (action === "resolve-exception-hold")
            return opsControl(
              `/orders/${encodeURIComponent(orderId!)}/resolve-exception-hold`,
              {
                method: "POST",
                body: {
                  resolution: "cancel_order",
                  reason:
                    "Own synthetic consumer failed; normal exception cleanup",
                  traceId: `${nonce}-cleanup`,
                },
              },
            );
          return cancelReferralOrder(
            orderId!,
            "Own synthetic consumer cleanup",
          );
        });
        mainCleanupTerminal = true;
      });
    if (!RECOVERY_ONLY) {
      for (const booking of extraBookings) {
        // Resolve known owned orders only through the ordinary passenger cancel
        // policy. Closed windows or a lost ACK stay retained; never complete a
        // future reservation early or issue a replacement booking.
        if (booking.orderId && !booking.terminal) {
          const ownId = booking.orderId;
          await cleanup(
            `supplemental-${booking.name}-normal-terminalization`,
            async () => {
              const read = async () => {
                const source = await opsControl(
                  `/orders/${encodeURIComponent(ownId)}`,
                );
                requireFact(
                  source.orderId === ownId &&
                    source.partnerEntrySlug === ENTRY &&
                    object(source.passenger).passengerId === passengerId,
                  "supplemental cleanup exact owned subject",
                );
                return source;
              };
              await terminalizeOwnOrder(ownId, read, async (action) => {
                if (action === "resolve-exception-hold")
                  return opsControl(
                    `/orders/${encodeURIComponent(ownId)}/resolve-exception-hold`,
                    {
                      method: "POST",
                      body: {
                        resolution: "cancel_order",
                        reason: "Own supplemental synthetic cleanup",
                        traceId: `${nonce}-${booking.name}-cleanup`,
                      },
                    },
                  );
                return cancelReferralOrder(
                  ownId,
                  "Own supplemental synthetic normal cleanup",
                );
              });
              booking.terminal = true;
            },
          );
        }
        if (
          booking.journal?.current?.state === "ack_unknown" ||
          (booking.orderId && !booking.terminal)
        ) {
          cleanupErrors.push(
            `supplemental-${booking.name}-retained-unresolved`,
          );
          evidence.record({
            stage: `supplemental-${booking.name}-retained-unresolved`,
            result: "retained",
          });
        }
      }
      if (extraSupply.driverId)
        await cleanup("second-own-driver-offline", () =>
          adminControl(
            `/regulatory-registry/drivers/${encodeURIComponent(text(extraSupply.driverId))}/work-state`,
            { method: "POST", body: { workState: "offline" } },
          ),
        );
      if (extraSupply.bindingId && extraSupply.deviceId)
        await cleanup("second-own-binding-revoked-by-second-driver", () =>
          extraSupply.transport.call(
            "driver",
            "/api/auth/driver/device/revoke",
            {
              method: "POST",
              body: {
                bindingId: extraSupply.bindingId,
                deviceId: extraSupply.deviceId,
              },
            },
          ),
        );
      else if (extraSupply.invitation)
        await cleanup("second-unused-invitation-revoked", () =>
          call("api", "/api/auth/driver/device/invite/revoke", {
            method: "POST",
            body: { activationToken: extraSupply.invitation },
            headers: { "x-idempotency-key": `${nonce}-second-invite-revoke` },
          }),
        );
    }
    const ownDriverForCleanup = driverId;
    if (ownDriverForCleanup)
      await cleanup("own-synthetic-driver-offline", () =>
        adminControl(
          `/regulatory-registry/drivers/${encodeURIComponent(ownDriverForCleanup)}/work-state`,
          { method: "POST", body: { workState: "offline" } },
        ),
      );
    if (bindingId && deviceId)
      await cleanup("own-Driver-binding-revoked", () =>
        call("driver", "/api/auth/driver/device/revoke", {
          method: "POST",
          body: { bindingId, deviceId },
        }),
      );
    else if (invitation)
      await cleanup("own-unused-invitation-revoked", () =>
        call("api", "/api/auth/driver/device/invite/revoke", {
          method: "POST",
          body: { activationToken: invitation },
          headers: { "x-idempotency-key": `${nonce}-invite-revoke` },
        }),
      );
    if (fleet)
      await cleanup("own-Fleet-session-key-entry-cleanup", fleet.cleanup);
    const ownReferralSessionForCleanup = referralSessionId;
    if (ownReferralSessionForCleanup)
      await cleanup("own-Referral-session-self-revoked", async () => {
        await revokeOwnReferralSession({
          bound: referralSessionIdentity,
          sessionId: ownReferralSessionForCleanup,
          adminSessionId,
          csrfToken: nonce,
          txCall: (role, path, options) => tx.call(role, path, options),
          evidence,
        });
      });
    const ownOpsSessionForCleanup = opsSessionId;
    if (ownOpsSessionForCleanup)
      await cleanup("own-Ops-session-self-revoked", async () => {
        const opsRevoked = await call("opsApi", "/api/auth/sessions/revoke", {
          method: "POST",
          body: { sessionId: ownOpsSessionForCleanup },
        });
        requireFact(
          opsRevoked.revoked === true &&
            opsRevoked.sessionId === ownOpsSessionForCleanup &&
            opsRevoked.status === "revoked",
          "own-ops-self-revoke-receipt-required",
        );
        const inactive = await tx.call("opsApi", "/api/auth/session", {
          expected: [200, 401],
        });
        requireFact(
          inactive.status === 401 || object(inactive.data).active === false,
          "own Ops session inactive after self-revocation",
        );
      });
    if (adminSessionId)
      await cleanup("own-Admin-session-revoked", () =>
        call("api", "/api/auth/sessions/revoke", {
          method: "POST",
          body: { sessionId: adminSessionId },
        }),
      );
    await cleanup("browser-context-closed", () => context.close());
  }

  // FULL 40689200536 recovery: each own write is one finalizer step (budget,
  // at most once, outcome recorded); a failed step never blocks a later one.
  // Supply is touched only after all seven own orders read back terminal.
  async function exactSevenPlan(
    cleanup: StepRunner,
    state: NonNullable<typeof exactSevenState>,
  ) {
    const ports = exactSevenPorts;
    const persistFacts = () =>
      cleanup("exact-seven-recovery-facts-persist", () =>
        persistPrivateJson(
          `${DIRECTORY}/${EXACT_SEVEN_RECOVERY_FACTS}`,
          exactSevenFacts(state),
        ),
      );
    if (state.phase !== "prechecked" || !ports) {
      cleanupErrors.push("exact-seven-precheck-not-completed-no-writes");
      evidence.record({
        stage: "exact-seven-precheck-not-completed-no-writes",
        result: "retained",
      });
      await persistFacts();
      return;
    }
    for (const order of state.orders)
      if (order.decision === "cancel" || order.decision === "resolve-hold")
        await cleanup(`exact-seven-${order.slot}-normal-terminalization`, () =>
          terminalizeExactSevenOrder(state, order.slot, ports),
        );
    await cleanup("exact-seven-final-own-set-readback", () =>
      verifyExactSevenFinalActive(state, ports),
    );
    for (const order of state.orders)
      if (!order.terminalVerified) {
        cleanupErrors.push(`exact-seven-${order.slot}-${order.outcome}`);
        evidence.record({
          stage: `exact-seven-${order.slot}-${order.outcome}`,
          orderId: order.orderId,
          result: "retained",
        });
      }
    if (!exactSevenOrdersAllTerminal(state)) {
      for (const actor of state.supply)
        actor.qualification = "blocked-orders-unresolved";
      cleanupErrors.push("exact-seven-supply-retained-orders-unresolved");
      await persistFacts();
      return;
    }
    // The step runner absorbs a failed final readback; only its own durable
    // success opens supply. Later session/artifact cleanup still runs.
    if (!exactSevenSupplyGate(state)) {
      for (const actor of state.supply)
        actor.qualification = "blocked-final-readback-unqualified";
      cleanupErrors.push(
        `exact-seven-supply-retained-final-readback-${state.finalReadback}`,
      );
      evidence.record({
        stage: `exact-seven-supply-retained-final-readback-${state.finalReadback}`,
        result: "retained",
      });
      await persistFacts();
      return;
    }
    await cleanup("exact-seven-first-own-driver-offline", () =>
      cleanExactSevenSupply(state, "first", "offline", ports),
    );
    await cleanup("exact-seven-first-own-binding-revoked", () =>
      cleanExactSevenSupply(state, "first", "revoke", ports),
    );
    let second = false;
    await cleanup("exact-seven-second-supply-qualification", async () => {
      second = await qualifyExactSevenSecondSupply(state, ports);
    });
    if (second) {
      await cleanup("exact-seven-second-own-driver-offline", () =>
        cleanExactSevenSupply(state, "second", "offline", ports),
      );
      await cleanup("exact-seven-second-own-binding-revoked", () =>
        cleanExactSevenSupply(state, "second", "revoke", ports),
      );
    } else {
      const qualification = state.supply.find(
        (actor) => actor.actor === "second",
      )?.qualification;
      cleanupErrors.push(`exact-seven-second-supply-${qualification}`);
      evidence.record({
        stage: `exact-seven-second-supply-${qualification}`,
        result: "retained",
      });
      await persistFacts();
    }
  }

  function supplementalCustody(summary: FinalizationSummary) {
    return {
      definitionSha: definition,
      runtimeSha: runtime,
      bookings: extraBookings.map((b) => ({
        name: b.name,
        journalFile: b.journal?.current
          ? supplementalArtifacts.bookingJournals[b.name]
          : null,
        orderId: b.orderId,
        terminal: b.terminal ?? false,
        journalState: b.journal?.current?.state,
        bodySha256: b.journal?.current?.bodySha256,
        actions: b.actions,
        recovery: b.journal?.current?.recovery,
      })),
      exactOwnedOrderIds: extraBookings.map((b) => b.orderId).filter(Boolean),
      secondSupply: {
        driverId: extraSupply.driverId,
        vehicleId: extraSupply.vehicleId,
        deviceId: extraSupply.deviceId,
        bindingId: extraSupply.bindingId,
        plateNo: extraSupply.plateNo,
        driverSubmissionId: extraSupply.driverSubmissionId,
        vehicleSubmissionId: extraSupply.vehicleSubmissionId,
        retainedApprovedSupplyAndDocuments: Boolean(
          extraSupply.driverId || extraSupply.vehicleId,
        ),
      },
      reports: supplementalReports,
      sourceAuthority: {
        canonicalReads:
          "normal same-runtime GET /orders/:id and report repository path when enabled",
        pgEnabledDeploymentProof:
          "pending external same-release operator evidence",
        dispatchTrace: "instance-local-memory; not durable global proof",
        noAssignment:
          "own journaled no-dispatch sequence and report null facts only; global absence pending complete authority",
      },
      finalization: summary,
    };
  }

  function journeyEvidence(
    summary: FinalizationSummary | { status: "running"; wholeRunPassed: false },
  ) {
    return {
      definitionSha: definition,
      runtimeSha: runtime,
      nonce,
      entrySlug: ENTRY,
      subject: SUBJECT,
      mode: RECOVERY_ONLY ? "recovery-only" : "full-journey",
      recovery: exactSevenState
        ? exactSevenFacts(exactSevenState)
        : RECOVERY_ONLY
          ? {
              originalRun: retainedRecovery.originalRun,
              orderId: retainedRecovery.orderId,
              quoteId: retainedRecovery.quoteId,
              bodySha256: retainedRecovery.bodySha256,
              claimedOrderId: orderId ?? null,
              resolved: recoveryResolved,
              terminalStatus: recoveryResult?.status ?? null,
            }
          : null,
      // Whole-run truth; the main order's own completion stays a separate fact.
      completed: !RECOVERY_ONLY && summary.wholeRunPassed,
      mainOrderCompleted: RECOVERY_ONLY ? false : completed,
      cleanupErrors,
      bookingWrite: bookingState.journal?.current
        ? {
            state: bookingState.journal.current.state,
            bodySha256: bookingState.journal.current.bodySha256,
            journal: "booking-write-journal.json",
            recovery: bookingState.journal.current.recovery,
          }
        : null,
      browserRatingWrite: browserRatingState.current ?? null,
      uiMutationAttempts,
      r08: r08Run?.snapshot() ?? null,
      r14StageA:
        !RECOVERY_ONLY &&
        r14Manifest?.decision === "stageA" &&
        r14StageADraft &&
        r14ExpectedContext &&
        summary.wholeRunPassed &&
        "steps" in summary
          ? (() => {
              const stepCleaned = (stageName: string) =>
                summary.steps.some(
                  (step) =>
                    step.stage === stageName && step.outcome === "cleaned",
                );
              const driverWorkStateOffline = stepCleaned(
                "own-synthetic-driver-offline",
              );
              const driverBindingRevoked = stepCleaned(
                "own-Driver-binding-revoked",
              );
              const fleetSessionCleaned = stepCleaned(
                "own-Fleet-session-key-entry-cleanup",
              );
              const referralSessionCleaned = stepCleaned(
                "own-Referral-session-self-revoked",
              );
              const opsSessionCleaned = stepCleaned(
                "own-Ops-session-self-revoked",
              );
              const adminSessionCleaned = stepCleaned(
                "own-Admin-session-revoked",
              );
              const browserContextClosed = stepCleaned(
                "browser-context-closed",
              );
              const allStepsCleaned =
                summary.steps.length > 0 &&
                summary.steps.every((step) => step.outcome === "cleaned");
              const secondSupplyProvisioned = Boolean(
                extraSupply.driverId && extraSupply.vehicleId,
              );
              if (
                !allStepsCleaned ||
                !driverWorkStateOffline ||
                !driverBindingRevoked ||
                !fleetSessionCleaned ||
                !referralSessionCleaned ||
                !opsSessionCleaned ||
                !adminSessionCleaned ||
                !browserContextClosed ||
                !completed ||
                !secondSupplyProvisioned ||
                cleanupErrors.length > 0
              ) {
                return null;
              }
              return buildR14StageAProjection(
                {
                  ...r14StageADraft,
                  cleanup: {
                    driverWorkStateOffline,
                    driverBindingRevoked,
                    fleetSessionCleaned,
                    mainOrderCompleted: completed,
                    secondSupplyProvisioned,
                    cleanupErrors: [],
                  },
                },
                r14ExpectedContext,
              );
            })()
          : null,
      r14StageB: !RECOVERY_ONLY ? (r14StageB ?? null) : null,
      lowRatingMatrix: RECOVERY_ONLY
        ? null
        : { scope: LOW_RATING_MATRIX_SCOPE, cases: lowRatings },
      events: evidence.events,
      simulation: RECOVERY_ONLY
        ? "Recovery of the exact pre-existing synthetic Referral order only; no new supply/documents/quote/booking, Driver progression, trip completion, rating/CRM or receipt/TXT execution."
        : "Synthetic dev driver/vehicle/documents/GPS/project PNG and Driver-declared fare; no physical ride, legal approval, PSP debit, E04 or formal PDF claim.",
      declaredActualFare:
        !RECOVERY_ONLY && completed
          ? {
              currency: "TWD",
              amountMinor: 12000,
              source: "synthetic_driver_report",
              notEstimateOrPayment: true,
            }
          : null,
      retained: exactSevenState
        ? "Only this recovery's own new Admin/Ops/Referral sessions are revoked. The fixed seven FULL 40689200536 orders are terminalized only by normal own actions after canonical readback; the qualified original supply is offlined/binding-revoked only after all seven read back terminal. Unqualified second supply, documents, older sessions and the fixed Demo identity remain; no full-journey claim."
        : RECOVERY_ONLY
          ? "Only this run's own new Admin/Referral sessions are revoked. Original approved supply/documents and fixed Demo identity remain; unresolved own order is preserved, never broad-cleaned. No H3 or full-journey claim."
          : "Approved own supply/documents, completed order/CRM and fixed Demo identity remain. No inherited H3 cleanup claim.",
      cancellations: RECOVERY_ONLY
        ? [
            "unassigned",
            "assigned-not-arrived",
            "arrived-not-started",
            "on-trip",
          ].map((stage) => ({
            stage,
            result: "unexecuted",
            reason: RECOVERY_ONLY
              ? "Retained-order cleanup only; no staged passenger-cancellation scenario PASS."
              : "Minimum same-order completion scenario; no cancellation pass borrowed.",
          }))
        : cancellations,
      displayObservations: displayObservations ?? null,
      dailyReportDownloads: dailyReportDownloads ?? null,
      sixMonthOperationsDownloads: sixMonthOperationsDownloads ?? null,
      ...(!RECOVERY_ONLY
        ? {
            supplementalDailyReportCustody: {
              file: "TEN03-06-custody.json",
              reportsObserved: supplementalReports.length,
              runtimeAcceptance:
                "pending same-release PG-enabled durable-source/deployment proof and operator cleanup verification",
            },
          }
        : {}),
      finalization: summary,
    };
  }
});
