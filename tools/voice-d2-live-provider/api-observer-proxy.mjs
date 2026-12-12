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
]);

/**
 * Classifies a first-party Voice API path into a fixed allowlisted category.
 * Never returns raw session/handoff/confirmation IDs in plain text.
 */
export function classifyVoiceApiEndpoint(method, pathname) {
  const normalizedMethod = String(method || "GET").toUpperCase();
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
  const readbackMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/confirmations\/[^/]+\/readback-completed$/.exec(
      pathname,
    );
  if (normalizedMethod === "POST" && readbackMatch) {
    return {
      kind: "confirmation_readback",
      session_id: decodeURIComponent(readbackMatch[1]),
    };
  }
  const snapMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/dialogue-snapshot(?:\/resolve)?$/.exec(
      pathname,
    );
  if (snapMatch) {
    return {
      kind: "dialogue_snapshot",
      session_id: decodeURIComponent(snapMatch[1]),
    };
  }
  const handoffMatch =
    /^\/callcenter\/voice\/sessions\/([^/]+)\/(?:handoffs|pbx-handoff)/.exec(
      pathname,
    );
  if (handoffMatch) {
    return {
      kind: "handoff",
      session_id: decodeURIComponent(handoffMatch[1]),
    };
  }
  if (pathname === "/health" || pathname === "/healthz") {
    return { kind: "health", session_id: null };
  }
  return { kind: "other", session_id: null };
}

/**
 * Extracts ONLY allowlisted non-PII tool execution metadata from a request/
 * response pair. Never logs arguments, transcripts, phone numbers, or tokens.
 */
export function projectToolExecutionObservation({
  requestBodyText,
  responseBodyText,
  statusCode,
  elapsedMs,
  sessionId,
}) {
  let toolName = "unknown";
  let callIdHash;
  try {
    const reqJson = JSON.parse(requestBodyText);
    const candidateName = reqJson?.toolCall?.name ?? reqJson?.name;
    if (
      typeof candidateName === "string" &&
      ALLOWED_TOOL_NAMES.has(candidateName)
    ) {
      toolName = candidateName;
    }
    const rawCallId =
      reqJson?.callId ?? reqJson?.toolCallId ?? reqJson?.requestId;
    if (typeof rawCallId === "string" && rawCallId.length > 0) {
      callIdHash = hashOpaqueId(rawCallId);
    }
  } catch {
    // Keep sanitized fallback without exposing request text.
  }

  let outcome = "unknown";
  let hasReceipt = false;
  let receiptHash;
  try {
    const resJson = JSON.parse(responseBodyText);
    if (typeof resJson?.outcome === "string") {
      outcome = resJson.outcome;
    } else if (typeof resJson?.status === "string") {
      outcome = resJson.status;
    }
    const receiptId =
      resJson?.receipt?.receiptId ??
      resJson?.receipt?.operationId ??
      resJson?.operationId ??
      resJson?.bookingId ??
      resJson?.caseId;
    if (typeof receiptId === "string" && receiptId.length > 0) {
      hasReceipt = true;
      receiptHash = hashOpaqueId(receiptId);
    }
  } catch {
    // Keep sanitized fallback without exposing response text.
  }

  return {
    kind: "tool_execution",
    tool_name: toolName,
    status_code: statusCode,
    elapsed_ms: Math.max(0, Math.round(elapsedMs)),
    outcome,
    has_receipt: hasReceipt,
    ...(sessionId ? { session_sha256: hashOpaqueId(sessionId) } : {}),
    ...(callIdHash ? { call_id_sha256: callIdHash } : {}),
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
      observation.outcome !== "accepted"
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
 * Starts a transparent loopback-only HTTP proxy in front of the real dev API
 * inside the Cloud Run Job. Forwards Authorization headers untouched without
 * ever logging or storing them, preserves exact upstream response bytes, and
 * emits only allowlisted observations.
 */
export async function startApiObserverProxy({
  upstreamBaseUrl,
  expectedCandidateSha,
  requireExactShaMatch = true,
  faultProfile = null,
  onObservation = () => {},
  onBeforeDelayedResponse = null,
}) {
  const upstreamOrigin = new URL(upstreamBaseUrl);
  const observations = [];
  let shaMismatchDetected = false;
  let lastObservedApiSha = "absent_or_invalid";

  const server = createServer(async (req, res) => {
    const startedAt = Date.now();
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    const targetUrl = new URL(
      `${urlObj.pathname}${urlObj.search}`,
      upstreamOrigin,
    );
    const classification = classifyVoiceApiEndpoint(
      req.method,
      urlObj.pathname,
    );

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reqBody = Buffer.concat(chunks);

    // Forward headers untouched (including real OIDC Authorization), dropping hop-by-hop headers.
    const forwardHeaders = {};
    for (const [key, val] of Object.entries(req.headers)) {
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
    try {
      upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: forwardHeaders,
        body:
          req.method === "GET" || req.method === "HEAD" ? undefined : reqBody,
        redirect: "manual",
      });
    } catch {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "upstream_api_unreachable" }));
      return;
    }

    const resBytes = Buffer.from(await upstreamRes.arrayBuffer());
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
      res.statusCode = 503;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "api_candidate_sha_mismatch" }));
      return;
    }

    const obs =
      classification.kind === "tool_execution"
        ? projectToolExecutionObservation({
            requestBodyText: reqBody.toString("utf8"),
            responseBodyText: resBytes.toString("utf8"),
            statusCode: upstreamRes.status,
            elapsedMs,
            sessionId: classification.session_id,
          })
        : {
            kind: classification.kind,
            status_code: upstreamRes.status,
            elapsed_ms: elapsedMs,
            ...(classification.session_id
              ? { session_sha256: hashOpaqueId(classification.session_id) }
              : {}),
          };

    const delayMs = computeBoundaryDelayMs(faultProfile, obs);
    if (delayMs > 0) {
      obs.boundary_delay_ms = delayMs;
      if (typeof onBeforeDelayedResponse === "function") {
        await onBeforeDelayedResponse(obs);
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }

    observations.push(obs);
    onObservation(obs);

    res.statusCode = upstreamRes.status;
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === "transfer-encoding" || lower === "content-length") return;
      res.setHeader(key, value);
    });
    res.setHeader("content-length", String(resBytes.byteLength));
    res.end(resBytes);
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
    getObservations: () => [...observations],
    getShaStatus: () => ({
      sha_mismatch_detected: shaMismatchDetected,
      last_observed_api_sha: lastObservedApiSha,
    }),
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
