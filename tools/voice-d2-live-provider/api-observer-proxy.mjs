import { projectPreparedOperation } from "./prepared-case-caller.mjs";
import { createServer } from "node:http";
import { hashOpaqueId } from "./budget-and-privacy.mjs";

const ALLOWED_TOOL_NAMES = new Set([
  "resolve_location",
  "search_service_knowledge",
  "begin_identity_verification",
  "complete_identity_verification",
  "list_bookings",
  "get_booking",
  "prepare_booking",
  "prepare_booking_change",
  "prepare_booking_cancellation",
  "present_confirmation",
  "respond_to_confirmation",
  "get_operation_status",
  "prepare_customer_case",
  "get_customer_case",
  "prepare_refund",
  "request_handoff",
  "get_handoff_status",
  "cancel_handoff",
  "prepare_callback",
  "contact_driver",
]);

// Keep session actions separate from actions that require a handoff ID.
const SESSION_HANDOFF_ACTIONS = new Set([
  "pbx-handoff-recovery",
  "pbx-handoff-reservation",
  "pbx-handoff-carrier-close",
]);
const HANDOFF_ACTIONS = new Set([
  "pbx-owner/verify",
  "pbx-dial-origin",
  "pbx-completion-prepare",
  "pbx-completion",
  "pbx-dial-failure",
  "pbx-drop",
  "pbx-drop-receipt",
  "pbx-callback-offer",
  "pbx-callback-consent",
  "pbx-takeover",
  "pbx-media-ack",
  "return-to-ai",
]);

const ALLOWED_OUTCOMES = new Set([
  "ok",
  "accepted",
  "pending",
  "needs_input",
  "rejected",
  "unavailable",
  "failed",
  "completed",
  "succeeded",
  "error",
  "unknown",
]);
// Starts with a letter, so a bare number (a phone, a PIN) is never a code.
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** The only form in which an API error code may reach an observation. */
export function isSafeErrorCode(value) {
  return typeof value === "string" && SAFE_ERROR_CODE_RE.test(value);
}

const ALLOWED_CONFIRMATION_DECISIONS = new Set([
  "confirm",
  "reject",
  "correct",
  "unclear",
]);
const ALLOWED_DECISION_STATUSES = new Set([
  "accepted",
  "rejected",
  "corrected",
  "unclear",
]);

// voiceOperationReceiptViewSchema.state (packages/contracts).
const ALLOWED_OPERATION_STATUSES = new Set([
  "accepted",
  "pending",
  "succeeded",
  "rejected",
  "failed",
  "unknown",
]);
// Where a tool's answer says which state the operation it names is in. A tool
// that is not listed has no such field, whatever its answer contains.
// present_confirmation has one only when it refuses: a rebooking proposal that
// expired or was declined is closed with a "rejected" receipt, and the answer
// says so (apps/api voice-rebook-confirmation.ts, unsubmittedReplacement).
const OPERATION_STATUS_FIELDS = new Map([
  ["get_operation_status", "status"],
  ["respond_to_confirmation", "receipt_status"],
  ["present_confirmation", "receipt_status"],
]);
// A rebooking is two operations, and those tools' answers also state the
// one they are not about: the replacement with its receipt's state, and the
// original booking as cancelled only once the cancellation has succeeded
// (apps/api voice-rebook-followup.ts).
const RELATED_OPERATION_STATUS = new Map([
  ["replacement_operation_ref", (data) => data.replacement_status],
  [
    "cancellation_operation_ref",
    (data) => (data.original_status === "cancelled" ? "succeeded" : undefined),
  ],
]);

/**
 * State of the operation a tool answer names; undefined unless the tool has a
 * known field for it, the value is a listed state, and the answer names the
 * operation that was asked about. The observation keeps the asked-for
 * reference, so another operation's state must not travel under it.
 */
function readOperationStatus(reqMeta, data, answeredOperationHash) {
  const field = OPERATION_STATUS_FIELDS.get(reqMeta.tool_name);
  if (field === undefined || answeredOperationHash === undefined) {
    return undefined;
  }
  const askedOperationHash = reqMeta.operation_ref_sha256;
  if (
    askedOperationHash !== undefined &&
    askedOperationHash !== answeredOperationHash
  ) {
    return undefined;
  }
  const status = data[field];
  return ALLOWED_OPERATION_STATUSES.has(status) ? status : undefined;
}

/** The states an answer gives of the operations it names by their own field. */
function readRelatedOperations(reqMeta, data) {
  if (!OPERATION_STATUS_FIELDS.has(reqMeta.tool_name)) return [];
  return [...RELATED_OPERATION_STATUS].flatMap(([refField, readStatus]) => {
    const operationHash = hashIfNonEmpty(data[refField]);
    const status = readStatus(data);
    return operationHash && ALLOWED_OPERATION_STATUSES.has(status)
      ? [{ operation_ref_sha256: operationHash, operation_status: status }]
      : [];
  });
}

function hashIfNonEmpty(value) {
  return typeof value === "string" && value.length > 0
    ? hashOpaqueId(value)
    : undefined;
}

/** Hash of one id inside a JSON body; undefined when it is absent. */
function hashIdFromBody(bodyText, readId) {
  try {
    return hashOpaqueId(readId(JSON.parse(bodyText)));
  } catch {
    return undefined;
  }
}

/** `error.code` of apps/api's error envelope; undefined unless it is safe. */
function errorCodeFromBody(bodyText) {
  try {
    const code = JSON.parse(bodyText).error.code;
    return isSafeErrorCode(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Classifies a first-party Voice API path into a fixed allowlisted category.
 * IDs are for internal correlation and must be hashed before observation.
 */
export function classifyVoiceApiEndpoint(method, requestPathname) {
  const normalizedMethod = String(method || "GET").toUpperCase();
  // apps/api serves these routes under its global `api` prefix. A worker may
  // send it or leave it to the proxy; both are classified alike.
  const pathname = String(requestPathname).replace(/^\/api(?=\/)/, "");
  if (
    normalizedMethod === "POST" &&
    pathname === "/callcenter/voice/pbx/admissions"
  ) {
    return { kind: "pbx_admission", session_id: null };
  }
  const toolMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/tool-executions$/.exec(pathname);
  if (normalizedMethod === "POST" && toolMatch) {
    return {
      kind: "tool_execution",
      session_id: decodeURIComponent(toolMatch[1]),
    };
  }
  const capMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/capabilities$/.exec(pathname);
  if (normalizedMethod === "POST" && capMatch) {
    return {
      kind: "capability_issue",
      session_id: decodeURIComponent(capMatch[1]),
    };
  }
  const sessionReadMatch = /^\/callcenter\/voice\/sessions\/([^/]+)$/.exec(
    pathname,
  );
  if (normalizedMethod === "GET" && sessionReadMatch) {
    return {
      kind: "session_read",
      session_id: decodeURIComponent(sessionReadMatch[1]),
    };
  }
  const readbackMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/confirmations\/([^/]+)\/readback-completed$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && readbackMatch) {
    return {
      kind: "confirmation_readback",
      session_id: decodeURIComponent(readbackMatch[1]),
      confirmation_id: decodeURIComponent(readbackMatch[2]),
    };
  }
  const snapMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/dialogue-snapshot(?:\/resolve)?$/.exec(
      pathname,
    );
  if (snapMatch) {
    // VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](c):
    // voice-api-client.ts's persistDialogueSnapshot is always POST (the
    // pre-disconnect SAVE); getDialogueSnapshotRestoration is always GET
    // (the post-disconnect/attach RESTORE read). Both hit the same path --
    // only the method distinguishes a save from a restore.
    return {
      kind: "dialogue_snapshot",
      session_id: decodeURIComponent(snapMatch[1]),
      http_method: normalizedMethod === "GET" ? "GET" : "POST",
    };
  }
  const handoffMatch = /^\/callcenter\/voice\/sessions\/([^/]+)\/(.+)$/.exec(
    pathname,
  );
  if (normalizedMethod === "POST" && handoffMatch) {
    const [, sessionId, action] = handoffMatch;
    const child = /^handoffs\/[^/]+\/(.+)$/.exec(action);
    if (
      SESSION_HANDOFF_ACTIONS.has(action) ||
      (child && HANDOFF_ACTIONS.has(child[1]))
    ) {
      return {
        kind: "handoff",
        session_id: decodeURIComponent(sessionId),
      };
    }
  }
  if (pathname === "/health" || pathname === "/healthz") {
    return { kind: "health", session_id: null };
  }
  return { kind: "other", session_id: null };
}

/**
 * Extracts ONLY allowlisted non-PII metadata from a VoiceApiClient
 * `POST /callcenter/voice/sessions/:sessionId/tool-executions` request body.
 * Recognizes the real `VoiceToolExecutionRequest` wire shape
 * (`toolCall.name`, `trustedContext.providerCallId`,
 * `trustedContext.providerResponseId`, `trustedContext.providerConnectionGeneration`).
 * Never forges `provider_turn_sha256` from the per-call default `resp_${callId}`.
 */
export function projectToolExecutionRequest({
  requestBodyText,
  sessionId,
  caseId,
}) {
  let toolName = "unknown";
  let callIdHash;
  let providerTurnHash;
  let generation;
  let proposalRefHash;
  let taskRefHash;
  let operationRefHash;
  let confirmationDecision;
  try {
    const reqJson = JSON.parse(requestBodyText);
    const candidateName = reqJson?.toolCall?.name ?? reqJson?.name;
    if (
      typeof candidateName === "string" &&
      ALLOWED_TOOL_NAMES.has(candidateName)
    ) {
      toolName = candidateName;
    }
    // Keep proposal_ref, task_ref, and operation_ref hashed in SEPARATE
    // fields so VA-R06 can correlate a re-prepared proposal (new proposal_ref,
    // same task_ref/operation_ref) to the expired proposal of the same job
    // without ever conflating distinct identifiers.
    const toolArgs = reqJson?.toolCall?.args;
    if (toolArgs && typeof toolArgs === "object") {
      proposalRefHash = hashIfNonEmpty(toolArgs.proposal_ref);
      taskRefHash = hashIfNonEmpty(toolArgs.task_ref);
      operationRefHash = hashIfNonEmpty(toolArgs.operation_ref);
      if (
        toolName === "respond_to_confirmation" &&
        typeof toolArgs.decision === "string" &&
        ALLOWED_CONFIRMATION_DECISIONS.has(toolArgs.decision)
      ) {
        confirmationDecision = toolArgs.decision;
      }
    }
    const trusted = reqJson?.trustedContext;
    const rawCallId =
      trusted?.providerCallId ??
      reqJson?.callId ??
      reqJson?.toolCallId ??
      reqJson?.requestId;
    if (typeof rawCallId === "string" && rawCallId.length > 0) {
      callIdHash = hashOpaqueId(rawCallId);
    }
    const rawGen = trusted?.providerConnectionGeneration;
    if (
      typeof rawGen === "number" &&
      Number.isSafeInteger(rawGen) &&
      rawGen > 0
    ) {
      generation = rawGen;
    }
    const explicitTurnId = reqJson?.providerTurnId ?? reqJson?.provider_turn_id;
    const trustedRespId = trusted?.providerResponseId;
    // voice-api-client.ts defaults providerResponseId to `resp_${providerCallId}`
    // which is unique per call, NOT a shared provider turn ID. Only hash a
    // genuine turn identifier that is distinct from that per-call fallback.
    const rawTurnId =
      typeof explicitTurnId === "string" && explicitTurnId.length > 0
        ? explicitTurnId
        : typeof trustedRespId === "string" &&
            trustedRespId.length > 0 &&
            (typeof rawCallId !== "string" ||
              trustedRespId !== `resp_${rawCallId}`)
          ? trustedRespId
          : null;
    if (rawTurnId) {
      providerTurnHash = hashOpaqueId(rawTurnId);
    }
  } catch {
    // Keep sanitized fallback without exposing request text.
  }

  return {
    kind: "tool_execution",
    tool_name: toolName,
    ...(typeof caseId === "string" && caseId.length > 0
      ? { case_id: caseId }
      : {}),
    ...(sessionId ? { session_sha256: hashOpaqueId(sessionId) } : {}),
    ...(callIdHash ? { call_id_sha256: callIdHash } : {}),
    ...(providerTurnHash ? { provider_turn_sha256: providerTurnHash } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(proposalRefHash ? { proposal_ref_sha256: proposalRefHash } : {}),
    ...(taskRefHash ? { task_ref_sha256: taskRefHash } : {}),
    ...(operationRefHash ? { operation_ref_sha256: operationRefHash } : {}),
    ...(confirmationDecision
      ? { confirmation_decision: confirmationDecision }
      : {}),
  };
}

/**
 * Extracts ONLY allowlisted non-PII tool execution metadata from a request/
 * response pair. Unwraps apps/api's standard `{ data: ... }` envelope and
 * never logs arguments, transcripts, phone numbers, or tokens.
 */
export function projectToolExecutionObservation({
  requestBodyText,
  responseBodyText,
  statusCode,
  elapsedMs,
  sessionId,
  caseId,
  g11Descriptions,
}) {
  const reqMeta = projectToolExecutionRequest({
    requestBodyText,
    sessionId,
    caseId,
  });

  let outcome = "unknown";
  let errorCode;
  let operation;
  let hasReceipt = false;
  let receiptHash;
  let responseProposalRefHash;
  let responseTaskRefHash;
  let responseOperationRefHash;
  let decisionStatus;
  let operationStatus;
  let relatedOperations = [];
  try {
    const resJson = JSON.parse(responseBodyText);
    const payload =
      resJson?.data &&
      typeof resJson.data === "object" &&
      !Array.isArray(resJson.data) &&
      ("outcome" in resJson.data ||
        "status" in resJson.data ||
        "error_code" in resJson.data ||
        "errorCode" in resJson.data)
        ? resJson.data
        : resJson;

    operation = projectPreparedOperation(
      caseId,
      JSON.parse(requestBodyText),
      payload,
      sessionId,
      g11Descriptions,
    );
    const rawOutcome =
      typeof payload?.outcome === "string"
        ? payload.outcome.trim().toLowerCase()
        : typeof payload?.status === "string"
          ? payload.status.trim().toLowerCase()
          : "";
    if (ALLOWED_OUTCOMES.has(rawOutcome)) {
      outcome = rawOutcome;
    }

    const rawErrorCode =
      payload?.error_code ?? payload?.errorCode ?? resJson?.error?.code ?? null;
    if (isSafeErrorCode(rawErrorCode)) {
      errorCode = rawErrorCode;
    }

    const nestedData =
      payload?.data && typeof payload.data === "object" ? payload.data : null;
    if (nestedData) {
      responseProposalRefHash = hashIfNonEmpty(nestedData.proposal_ref);
      responseTaskRefHash = hashIfNonEmpty(nestedData.task_ref);
      responseOperationRefHash = hashIfNonEmpty(
        nestedData.operation_ref ?? nestedData.operation_id,
      );
      if (
        typeof nestedData.decision_status === "string" &&
        ALLOWED_DECISION_STATUSES.has(nestedData.decision_status)
      ) {
        decisionStatus = nestedData.decision_status;
      }
      operationStatus = readOperationStatus(
        reqMeta,
        nestedData,
        responseOperationRefHash,
      );
      relatedOperations = readRelatedOperations(reqMeta, nestedData);
    }
    const receiptId =
      payload?.receipt?.receiptId ??
      payload?.receipt?.receipt_id ??
      payload?.receipt?.operationId ??
      payload?.receipt?.operation_id ??
      nestedData?.receipt_id ??
      nestedData?.receiptId ??
      nestedData?.operation_id ??
      nestedData?.operationId ??
      nestedData?.operation_ref ??
      nestedData?.booking_id ??
      nestedData?.bookingId ??
      nestedData?.order_id ??
      nestedData?.orderId ??
      nestedData?.case_id ??
      nestedData?.caseId ??
      nestedData?.confirmation_id ??
      nestedData?.confirmationId ??
      nestedData?.handoff_id ??
      nestedData?.handoffId ??
      nestedData?.callback_id ??
      nestedData?.callbackId ??
      payload?.operationId ??
      payload?.operation_id ??
      payload?.bookingId ??
      payload?.booking_id ??
      payload?.caseId ??
      payload?.case_id;
    if (typeof receiptId === "string" && receiptId.length > 0) {
      hasReceipt = true;
      receiptHash = hashOpaqueId(receiptId);
    }
  } catch {
    // Keep sanitized fallback without exposing response text.
  }

  const mergedProposalRefHash =
    reqMeta.proposal_ref_sha256 ?? responseProposalRefHash;
  const mergedTaskRefHash = reqMeta.task_ref_sha256 ?? responseTaskRefHash;
  const mergedOperationRefHash =
    reqMeta.operation_ref_sha256 ?? responseOperationRefHash;

  return {
    ...reqMeta,
    ...(mergedProposalRefHash
      ? { proposal_ref_sha256: mergedProposalRefHash }
      : {}),
    ...(mergedTaskRefHash ? { task_ref_sha256: mergedTaskRefHash } : {}),
    ...(mergedOperationRefHash
      ? { operation_ref_sha256: mergedOperationRefHash }
      : {}),
    ...(decisionStatus ? { decision_status: decisionStatus } : {}),
    ...(operationStatus ? { operation_status: operationStatus } : {}),
    ...(relatedOperations.length > 0
      ? { related_operations: relatedOperations }
      : {}),
    ...(operation ? { operation } : {}),
    status_code: statusCode,
    elapsed_ms: Math.max(0, Math.round(elapsedMs)),
    outcome,
    ...(errorCode ? { error_code: errorCode } : {}),
    has_receipt: hasReceipt,
    ...(receiptHash ? { receipt_sha256: receiptHash } : {}),
  };
}

/**
 * Pure fault-delay policy for boundary-only scenario testing.
 * Delays ONLY existing upstream responses without altering any response bytes.
 */
export function computeBoundaryDelayMs(faultProfile, observation) {
  if (!faultProfile || !observation) return 0;
  if (faultProfile.mode === "va_r03_reverse_order") {
    if (observation.tool_name === "get_booking") {
      return Math.max(400, faultProfile.slowToolDelayMs ?? 450);
    }
    if (observation.tool_name === "search_service_knowledge") {
      return Math.max(50, faultProfile.fastToolDelayMs ?? 60);
    }
  }
  if (faultProfile.mode === "va_r05_late_terminal") {
    if (
      observation.tool_name === "get_operation_status" &&
      observation.outcome !== "accepted" &&
      observation.outcome !== "pending"
    ) {
      return Math.max(250, faultProfile.lateTerminalDelayMs ?? 1200);
    }
  }
  return 0;
}

/**
 * Verifies upstream API x-drts-candidate-sha matches the requested candidate_sha
 * when strict candidate matching is required (non-dry-run live runs).
 */
export function evaluateUpstreamShaMatch({
  expectedCandidateSha,
  observedHeaderSha,
  requireExactMatch = true,
}) {
  const normalizedObserved =
    typeof observedHeaderSha === "string"
      ? observedHeaderSha.trim().toLowerCase()
      : "";
  const validHex = /^[a-f0-9]{40}$/.test(normalizedObserved);
  const matches = validHex && normalizedObserved === expectedCandidateSha;
  return {
    ok: requireExactMatch ? matches : true,
    exact_match: matches,
    observed_sha: validHex ? normalizedObserved : "absent_or_invalid",
    reason: matches
      ? null
      : requireExactMatch
        ? "schema_mismatch"
        : "api_candidate_sha_differs_dry_run_observed",
  };
}

/**
 * Pure, socket-free core for the transparent Voice API observer proxy.
 * Supports per-case tagging (`setActiveCase`), request-start observation
 * (`onRequest`), response observation (`onObservation`), boundary-only response
 * delays (`faultProfile`), and idle draining (`waitForIdle`).
 */
export function createApiObserverCore({
  upstreamBaseUrl,
  expectedCandidateSha,
  requireExactShaMatch = true,
  faultProfile = null,
  onRequest = () => {},
  onObservation = () => {},
  onUpstreamFailure = () => {},
  onBeforeDelayedResponse = null,
  fetchImpl = fetch,
}) {
  const upstreamBase = new URL(upstreamBaseUrl);
  const upstreamBasePath = upstreamBase.pathname.replace(/\/+$/, "");
  const observations = [];
  let shaMismatchDetected = false;
  let lastObservedApiSha = "absent_or_invalid";
  let activeCaseId = null;
  let activeFaultProfile = faultProfile;
  let activeOnBeforeDelayed = onBeforeDelayedResponse;
  let activeG08Fixture = null;
  let activeC07Fixture = null;
  let activeR06Fixture = null;
  let activeG11Descriptions = null;
  let inFlightCount = 0;
  const idleWaiters = new Set();

  function notifyIfIdle() {
    if (inFlightCount > 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  async function handleRequest(
    { method, url, headers = {}, body = Buffer.alloc(0) },
    { deferObservation = false } = {},
  ) {
    inFlightCount += 1;
    let deferredFlush = false;
    const pendingObservations = [];
    const pendingFailures = [];
    const emitObservation = (obs) => {
      if (deferObservation) {
        pendingObservations.push(obs);
      } else {
        onObservation(obs);
      }
    };
    const emitUpstreamFailure = (failureObs) => {
      if (deferObservation) {
        pendingFailures.push(failureObs);
      } else {
        onUpstreamFailure(failureObs);
      }
    };
    let flushed = false;
    const flushObservations = () => {
      if (flushed) return;
      flushed = true;
      try {
        for (const obs of pendingObservations) {
          onObservation(obs);
        }
        for (const failureObs of pendingFailures) {
          onUpstreamFailure(failureObs);
        }
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
        notifyIfIdle();
      }
    };
    const buildResponse = (response) => {
      if (!deferObservation) return response;
      deferredFlush = true;
      return { ...response, flushObservations };
    };
    const requestCaseId = activeCaseId;
    const requestFaultProfile = activeFaultProfile;
    const requestOnBeforeDelayed = activeOnBeforeDelayed;
    const requestG08Fixture = activeG08Fixture;
    const requestC07Fixture = activeC07Fixture;
    const requestR06Fixture = activeR06Fixture;
    const requestG11Descriptions = activeG11Descriptions;
    const startedAt = Date.now();

    try {
      const urlObj = new URL(url ?? "/", "http://127.0.0.1");
      // Keep the upstream's own path (apps/api's `/api`). A worker whose base
      // URL already names it sends it itself, so it is never added twice.
      const targetPath = urlObj.pathname.startsWith(`${upstreamBasePath}/`)
        ? urlObj.pathname
        : `${upstreamBasePath}${urlObj.pathname}`;
      const targetUrl = new URL(`${targetPath}${urlObj.search}`, upstreamBase);
      const classification = classifyVoiceApiEndpoint(method, urlObj.pathname);
      const reqBody = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
      const reqBodyText = reqBody.toString("utf8");

      // Ties an admission to the call it is for, whichever case is active when
      // it arrives.
      const providerCallHash =
        classification.kind === "pbx_admission"
          ? hashIdFromBody(reqBodyText, (body) => body.providerCallId)
          : undefined;

      const reqMeta =
        classification.kind === "tool_execution"
          ? projectToolExecutionRequest({
              requestBodyText: reqBodyText,
              sessionId: classification.session_id,
              caseId: requestCaseId,
            })
          : {
              kind: classification.kind,
              ...(typeof requestCaseId === "string" && requestCaseId.length > 0
                ? { case_id: requestCaseId }
                : {}),
              ...(classification.session_id
                ? { session_sha256: hashOpaqueId(classification.session_id) }
                : {}),
              ...(providerCallHash
                ? { provider_call_sha256: providerCallHash }
                : {}),
            };
      onRequest(reqMeta);

      // An admission that never got a usable upstream answer. Other endpoints
      // stay out of `observations` (tool rows feed the duplicate-dispatch
      // verdicts), while still notifying listeners via `upstream_failure` so
      // reactive routers release their in-flight / readback guards.
      const reportAdmissionFailure = (failure, upstreamStatusCode) => {
        if (classification.kind !== "pbx_admission") return;
        const obs = {
          ...reqMeta,
          admission_failure: failure,
          ...(upstreamStatusCode === undefined
            ? {}
            : { upstream_status_code: upstreamStatusCode }),
          elapsed_ms: Date.now() - startedAt,
        };
        observations.push(obs);
        emitObservation(obs);
      };
      const reportUpstreamFailure = (failure, statusCode) => {
        if (classification.kind === "pbx_admission") return;
        emitUpstreamFailure({
          kind: "upstream_failure",
          failed_kind: reqMeta.kind,
          ...(reqMeta.tool_name ? { tool_name: reqMeta.tool_name } : {}),
          ...(reqMeta.case_id ? { case_id: reqMeta.case_id } : {}),
          status_code: statusCode,
          failure,
          elapsed_ms: Date.now() - startedAt,
        });
      };

      // Forward headers untouched (including real OIDC Authorization), dropping hop-by-hop headers.
      const forwardHeaders = {};
      for (const [key, val] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (
          lower === "host" ||
          lower === "connection" ||
          lower === "content-length"
        ) {
          continue;
        }
        if (val !== undefined) forwardHeaders[key] = val;
      }

      let upstreamRes;
      let resBytes;
      try {
        upstreamRes = await fetchImpl(targetUrl, {
          method,
          headers: forwardHeaders,
          body: method === "GET" || method === "HEAD" ? undefined : reqBody,
          redirect: "manual",
        });
        // A connection lost mid-body is as unusable as one never made.
        resBytes = Buffer.from(await upstreamRes.arrayBuffer());
      } catch {
        reportAdmissionFailure("upstream_unreachable");
        reportUpstreamFailure("upstream_unreachable", 502);
        return buildResponse({
          statusCode: 502,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({ error: "upstream_api_unreachable" }),
          ),
        });
      }

      const elapsedMs = Date.now() - startedAt;

      const headerSha = upstreamRes.headers.get("x-drts-candidate-sha");
      const shaCheck = evaluateUpstreamShaMatch({
        expectedCandidateSha,
        observedHeaderSha: headerSha,
        requireExactMatch: requireExactShaMatch,
      });
      if (shaCheck.observed_sha !== "absent_or_invalid") {
        lastObservedApiSha = shaCheck.observed_sha;
      }
      if (!shaCheck.ok) {
        shaMismatchDetected = true;
        const mismatchReason =
          shaCheck.observed_sha === "absent_or_invalid"
            ? "candidate_version_absent"
            : "candidate_version_mismatch";
        reportAdmissionFailure(mismatchReason, upstreamRes.status);
        reportUpstreamFailure(mismatchReason, 503);
        return buildResponse({
          statusCode: 503,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({ error: "api_candidate_sha_mismatch" }),
          ),
        });
      }

      let admittedSessionHash;
      let admissionErrorCode;
      let readbackConfirmationHash;
      let readbackArmed;
      if (classification.kind === "pbx_admission") {
        const resBodyText = resBytes.toString("utf8");
        if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
          admittedSessionHash = hashIdFromBody(
            resBodyText,
            (body) => body.data.sessionId ?? body.data.session_id,
          );
        } else {
          admissionErrorCode = errorCodeFromBody(resBodyText);
        }
      } else if (classification.kind === "confirmation_readback") {
        readbackConfirmationHash = hashIfNonEmpty(
          classification.confirmation_id,
        );
        if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
          try {
            const parsed = JSON.parse(resBytes.toString("utf8"));
            readbackArmed = parsed?.data?.armed === true;
          } catch {
            readbackArmed = false;
          }
        }
      }

      const obs =
        classification.kind === "tool_execution"
          ? projectToolExecutionObservation({
              requestBodyText: reqBodyText,
              responseBodyText: resBytes.toString("utf8"),
              statusCode: upstreamRes.status,
              elapsedMs,
              sessionId: classification.session_id,
              caseId: requestCaseId,
              g11Descriptions: requestG11Descriptions,
            })
          : {
              kind: classification.kind,
              ...(typeof requestCaseId === "string" && requestCaseId.length > 0
                ? { case_id: requestCaseId }
                : {}),
              status_code: upstreamRes.status,
              elapsed_ms: elapsedMs,
              ...(classification.session_id
                ? { session_sha256: hashOpaqueId(classification.session_id) }
                : {}),
              ...(classification.http_method
                ? { http_method: classification.http_method }
                : {}),
              ...(providerCallHash
                ? { provider_call_sha256: providerCallHash }
                : {}),
              ...(admittedSessionHash
                ? { admitted_session_sha256: admittedSessionHash }
                : {}),
              ...(admissionErrorCode ? { error_code: admissionErrorCode } : {}),
              ...(readbackConfirmationHash
                ? { confirmation_id_sha256: readbackConfirmationHash }
                : {}),
              ...(readbackArmed !== undefined
                ? { readback_armed: readbackArmed }
                : {}),
            };

      const fixture =
        requestCaseId === "VA-C07"
          ? requestC07Fixture
          : requestCaseId === "VA-G08"
            ? requestG08Fixture
            : null;
      if (fixture && (obs.kind === "pbx_admission" || obs.operation)) {
        try {
          const evidence = await fixture.observe({
            observation: obs,
            requestBodyText: reqBodyText,
            responseBodyText: resBytes.toString("utf8"),
            startedAt,
          });
          if (evidence)
            obs[requestCaseId === "VA-C07" ? "c07_readback" : "g08_readback"] =
              evidence;
        } catch {
          // Keep the upstream response intact and the fixture unverified.
        }
      }
      if (
        requestCaseId === "VA-R06" &&
        requestR06Fixture &&
        (obs.kind === "pbx_admission" ||
          obs.kind === "tool_execution" ||
          obs.kind === "confirmation_readback")
      ) {
        try {
          const evidence = await requestR06Fixture.observe({
            observation: obs,
            requestBodyText: reqBodyText,
            responseBodyText: resBytes.toString("utf8"),
            startedAt,
          });
          if (evidence) obs.r06_fixture = evidence;
        } catch {
          // Keep the upstream response intact and the fixture unverified.
        }
      }

      const delayMs = computeBoundaryDelayMs(requestFaultProfile, obs);
      if (delayMs > 0) {
        obs.boundary_delay_ms = delayMs;
        if (typeof requestOnBeforeDelayed === "function") {
          await requestOnBeforeDelayed(obs);
        }
        await new Promise((r) => setTimeout(r, delayMs));
      }

      observations.push(obs);
      emitObservation(obs);

      const responseHeaders = {};
      upstreamRes.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        // fetch() already decoded resBytes; a caller told otherwise would try
        // to decode them again.
        if (
          lower === "transfer-encoding" ||
          lower === "content-encoding" ||
          lower === "content-length"
        ) {
          return;
        }
        responseHeaders[key] = value;
      });
      responseHeaders["content-length"] = String(resBytes.byteLength);

      return buildResponse({
        statusCode: upstreamRes.status,
        headers: responseHeaders,
        body: resBytes,
      });
    } finally {
      if (!deferredFlush) {
        inFlightCount = Math.max(0, inFlightCount - 1);
        notifyIfIdle();
      }
    }
  }

  return {
    handleRequest,
    setActiveCase(
      caseId,
      {
        faultProfile: nextFaultProfile = null,
        onBeforeDelayedResponse: nextHook = null,
        g08Fixture = null,
        c07Fixture = null,
        r06Fixture = null,
        g11Descriptions = null,
      } = {},
    ) {
      activeCaseId =
        typeof caseId === "string" && caseId.length > 0 ? caseId : null;
      activeFaultProfile = nextFaultProfile;
      activeOnBeforeDelayed = nextHook;
      activeG08Fixture = g08Fixture;
      activeC07Fixture = c07Fixture;
      activeR06Fixture = r06Fixture;
      activeG11Descriptions = g11Descriptions;
    },
    getActiveCase: () => activeCaseId,
    async waitForIdle(timeoutMs = 5_000) {
      if (inFlightCount === 0) return;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          idleWaiters.delete(done);
          resolve();
        }, timeoutMs);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        idleWaiters.add(done);
      });
    },
    getObservations: () => [...observations],
    getShaStatus: () => ({
      sha_mismatch_detected: shaMismatchDetected,
      last_observed_api_sha: lastObservedApiSha,
    }),
  };
}

/**
 * Starts a transparent loopback-only HTTP proxy in front of the real dev API
 * inside the Cloud Run Job. Forwards Authorization headers untouched without
 * ever logging or storing them, preserves exact upstream response bytes, and
 * emits only allowlisted observations.
 */
export async function startApiObserverProxy(options) {
  const core = createApiObserverCore(options);

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reqBody = Buffer.concat(chunks);

    const result = await core.handleRequest(
      {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: reqBody,
      },
      { deferObservation: true },
    );

    try {
      res.statusCode = result.statusCode;
      for (const [key, value] of Object.entries(result.headers)) {
        res.setHeader(key, value);
      }
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          res.off("close", finish);
          res.off("error", finish);
          resolve();
        };
        res.once("close", finish);
        res.once("error", finish);
        res.end(result.body, finish);
      });
    } finally {
      // Flush observations strictly AFTER the HTTP response has been handed to
      // the socket so reactive callers never race ahead of the worker's ACK.
      result.flushObservations?.();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    setActiveCase: core.setActiveCase,
    getActiveCase: core.getActiveCase,
    waitForIdle: core.waitForIdle,
    getObservations: core.getObservations,
    getShaStatus: core.getShaStatus,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
