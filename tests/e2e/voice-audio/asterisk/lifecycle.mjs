// UA-agnostic offline lifecycle coordinator and cross-artifact evidence
// correlation verifier for VOICE-E2E-ASTERISK-001-DEV-3 and
// VOICE-E2E-ASTERISK-001-DEV-4 (bidirectional distinct SSRC and fixed PCMU
// 160 bytes/packet RTP correlation).
//
// Reuses runtime.mjs (startRuntime/cancelRuntime/stopRuntime/inspectRuntime)
// and readiness.mjs (checkPreStart/checkInCall/checkPostHangup/judgeReadiness)
// directly without duplicating pin tables, process ownership rules, or
// evidence/format.mjs shapes. Never spawns real Asterisk/PJSIP/ARI/SIP UA
// processes or containers; all runtime & UA interactions go through caller-
// injected adapters.

import {
  check,
  commitSha,
  controlledArtifact,
  EvidenceError,
  hash,
  integer,
  nat,
  observedShape,
  oneOf,
  shape,
} from "../evidence/format.mjs";
import {
  checkInCall,
  checkPostHangup,
  checkPreStart,
  judgeReadiness,
} from "./readiness.mjs";
import {
  cancelRuntime,
  inspectRuntime,
  startRuntime,
  stopRuntime,
} from "./runtime.mjs";

export const LIFECYCLE_STATUSES = Object.freeze([
  "pass",
  "fail",
  "blocked",
  "cancelled",
]);

// ITU-T Q.850 Normal Call Clearing.
export const NORMAL_CLEARING_CAUSE = 16;

// Fixed G.711 PCMU (8000 Hz, mono, 20 ms) payload size per received RTP packet,
// matching tests/e2e/voice-audio/evidence/validate.mjs.
export const PCMU_PAYLOAD_BYTES_PER_PACKET = 160;

const ISOLATED_HOSTED = "isolated_hosted";

const ORPHAN_COUNTER_KEYS = Object.freeze([
  ["openChannels", "open_channels_remaining"],
  ["openBridges", "open_bridges_remaining"],
  ["openExternalMedia", "open_external_media_remaining"],
  ["openProviderSessions", "open_provider_sessions_remaining"],
  ["orphanedFixtures", "orphaned_fixtures_remaining"],
  ["orphanedOffers", "orphaned_offers_remaining"],
  ["orphanedRecordings", "orphaned_recordings_remaining"],
]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function fn(value, path) {
  check(typeof value === "function", path, "expected_function");
}

function nonEmptyString(value, path) {
  check(
    typeof value === "string" && value.length > 0 && value.length <= 256,
    path,
    "invalid_string",
  );
}

function describeError(error) {
  try {
    if (error instanceof Error) return error.message;
    return String(error);
  } catch {
    return "non_stringifiable_error";
  }
}

function phaseError(error) {
  if (error instanceof EvidenceError) {
    return { status: "fail", reasons: [`${error.path}: ${error.code}`] };
  }
  throw error;
}

const rtpDirectionShape = shape({
  packets: nat,
  payloadBytes: nat,
  lostPackets: nat,
  jitterUs: nat,
  ssrcHash: hash,
});

const rtpCountersShape = shape({
  runNamespaceHash: hash,
  callIdHash: hash,
  channelIdHash: hash,
  externalMediaIdHash: hash,
  uaToPbx: rtpDirectionShape,
  pbxToUa: rtpDirectionShape,
  trace: controlledArtifact,
});

const hangupShape = shape({
  runNamespaceHash: hash,
  callIdHash: hash,
  channelIdHash: hash,
  cause: integer(0, 127),
  causeText: nonEmptyString,
  initiatedBy: oneOf("ua", "pbx", "abort"),
  endedMs: integer(1),
});

const uaShape = shape({
  startCall: fn,
  hangupCall: fn,
  abortCall: fn,
});

const probesShape = shape(
  {
    probeInCall: fn,
    probeRtpCounters: fn,
    probeHangup: fn,
    probePostHangup: fn,
  },
  {
    teardownCall: fn,
    probePostCancel: fn,
  },
);

function validateSignal(signal, path) {
  check(
    signal !== null &&
      typeof signal === "object" &&
      typeof signal.aborted === "boolean" &&
      typeof signal.addEventListener === "function" &&
      typeof signal.removeEventListener === "function",
    path,
    "invalid_abort_signal",
  );
}

function checkSipCorrelation(sip, inCallCheck, inCall) {
  if (sip === undefined) {
    return {
      status: "missing_evidence",
      reasons: ["missing_sip_evidence"],
      sipValid: false,
    };
  }
  try {
    observedShape({ sip }, "lifecycle");
  } catch (error) {
    return { ...phaseError(error), sipValid: false };
  }
  const reasons = [];
  if (!(sip.inviteMs <= sip.answeredMs && sip.answeredMs <= sip.endedMs)) {
    reasons.push("sip_timeline_non_monotonic");
  }
  if (sip.hangupCause <= 0) {
    reasons.push("sip_hangup_cause_undefined");
  }
  if (inCallCheck.status === "pass") {
    const { ari } = inCall;
    if (sip.callIdHash !== ari.callIdHash) {
      reasons.push("sip_ari_call_id_mismatch");
    }
    if (
      sip.inviteMs > ari.channelEndedMs ||
      ari.channelStartedMs > sip.endedMs
    ) {
      reasons.push("sip_ari_timeline_disjoint");
    }
  }
  return {
    status: reasons.length ? "fail" : "pass",
    reasons,
    sipValid: true,
  };
}

function checkRtpDirection(direction, label, reasons) {
  if (direction.packets === 0 || direction.payloadBytes === 0) {
    reasons.push(`rtp_${label}_empty`);
  }
  if (
    BigInt(direction.payloadBytes) !==
    BigInt(direction.packets) * BigInt(PCMU_PAYLOAD_BYTES_PER_PACKET)
  ) {
    reasons.push(`rtp_${label}_pcmu_payload_mismatch`);
  }
}

function checkRtpCorrelation(
  rtp,
  runNamespaceHash,
  inCallCheck,
  inCall,
  sipValid,
  sip,
) {
  if (rtp === undefined) {
    return { status: "missing_evidence", reasons: ["missing_rtp_counters"] };
  }
  try {
    rtpCountersShape(rtp, "lifecycle.rtp");
  } catch (error) {
    return phaseError(error);
  }
  const reasons = [];
  if (rtp.runNamespaceHash !== runNamespaceHash) {
    reasons.push("rtp_run_namespace_mismatch");
  }
  checkRtpDirection(rtp.uaToPbx, "ua_to_pbx", reasons);
  checkRtpDirection(rtp.pbxToUa, "pbx_to_ua", reasons);
  if (rtp.uaToPbx.ssrcHash === rtp.pbxToUa.ssrcHash) {
    reasons.push("rtp_ssrc_not_distinct");
  }
  if (inCallCheck.status === "pass") {
    const { ari } = inCall;
    if (rtp.callIdHash !== ari.callIdHash) {
      reasons.push("rtp_call_id_mismatch");
    }
    if (rtp.channelIdHash !== ari.channelIdHash) {
      reasons.push("rtp_channel_id_mismatch");
    }
    if (rtp.externalMediaIdHash !== ari.externalMediaIdHash) {
      reasons.push("rtp_external_media_id_mismatch");
    }
  }
  if (sipValid && rtp.callIdHash !== sip.callIdHash) {
    reasons.push("rtp_sip_call_id_mismatch");
  }
  return {
    status: reasons.length ? "fail" : "pass",
    reasons,
  };
}

function checkHangupCorrelation(
  hangup,
  runNamespaceHash,
  callOutcome,
  inCallCheck,
  inCall,
  sipValid,
  sip,
) {
  if (hangup === undefined) {
    return {
      status: "missing_evidence",
      reasons: ["missing_hangup_evidence"],
    };
  }
  try {
    hangupShape(hangup, "lifecycle.hangup");
  } catch (error) {
    return phaseError(error);
  }
  const reasons = [];
  if (hangup.runNamespaceHash !== runNamespaceHash) {
    reasons.push("hangup_run_namespace_mismatch");
  }
  if (hangup.cause <= 0) {
    reasons.push("hangup_cause_undefined");
  }
  if (callOutcome === "completed") {
    if (hangup.cause !== NORMAL_CLEARING_CAUSE) {
      reasons.push("abnormal_hangup_cause_for_completed_call");
    }
    if (hangup.initiatedBy === "abort") {
      reasons.push("unexpected_abort_for_completed_call");
    }
  }
  if (sipValid) {
    if (hangup.callIdHash !== sip.callIdHash) {
      reasons.push("hangup_sip_call_id_mismatch");
    }
    if (hangup.cause !== sip.hangupCause) {
      reasons.push("hangup_cause_mismatch");
    }
    if (hangup.endedMs < sip.answeredMs) {
      reasons.push("hangup_before_sip_answer");
    }
  }
  if (inCallCheck.status === "pass") {
    const { ari } = inCall;
    if (hangup.callIdHash !== ari.callIdHash) {
      reasons.push("hangup_ari_call_id_mismatch");
    }
    if (hangup.channelIdHash !== ari.channelIdHash) {
      reasons.push("hangup_channel_id_mismatch");
    }
    if (hangup.endedMs < ari.externalMediaStartedMs) {
      reasons.push("hangup_before_external_media_start");
    }
  }
  return {
    status: reasons.length ? "fail" : "pass",
    reasons,
  };
}

function extractCleanupCounts(cleanup) {
  if (!isPlainObject(cleanup)) return null;
  const counts = {};
  for (const [key] of ORPHAN_COUNTER_KEYS) {
    if (!Number.isSafeInteger(cleanup[key]) || cleanup[key] < 0) return null;
    counts[key] = cleanup[key];
  }
  return counts;
}

function checkZeroOrphans(postHangup, postHangupCheck) {
  if (postHangupCheck.status === "missing_evidence") {
    return {
      status: "missing_evidence",
      zeroOrphans: false,
      reasons: [...postHangupCheck.reasons],
      counts: null,
    };
  }
  const counts = extractCleanupCounts(postHangup?.cleanup);
  const extraReasons = [];
  if (counts) {
    // openChannels/openBridges/openExternalMedia are already checked by
    // readiness.mjs's checkPostHangup; layer the remaining 4 orphan counters
    // from evidence/format.mjs here without duplicating readiness.mjs.
    for (const [key, code] of ORPHAN_COUNTER_KEYS.slice(3)) {
      if (counts[key] > 0) extraReasons.push(code);
    }
  }
  const reasons = [...postHangupCheck.reasons, ...extraReasons];
  const zeroOrphans =
    postHangupCheck.status === "pass" &&
    counts !== null &&
    extraReasons.length === 0;
  return {
    status: zeroOrphans ? "pass" : "fail",
    zeroOrphans,
    reasons,
    counts,
  };
}

function aggregateStatuses(statuses) {
  if (statuses.includes("fail")) return "fail";
  if (
    statuses.some(
      (s) => s === "missing_evidence" || s === "blocked" || s === "not_run",
    )
  ) {
    return "blocked";
  }
  return "pass";
}

/**
 * Pure cross-artifact evidence verification for one bound Asterisk execution.
 * Reuses readiness.mjs (checkPreStart, checkInCall, checkPostHangup,
 * judgeReadiness) and evidence/format.mjs (observedShape) and adds SIP/ARI/
 * ExternalMedia/RTP/hangup-cause correlation plus extended zero-orphan checks.
 */
export function verifyLifecycleEvidence(record) {
  const path = "lifecycle";
  check(isPlainObject(record), path, "expected_object");
  commitSha(record.candidateSha, `${path}.candidateSha`);
  hash(record.runNamespaceHash, `${path}.runNamespaceHash`);
  oneOf("completed", "interrupted")(record.callOutcome, `${path}.callOutcome`);

  const { candidateSha, runNamespaceHash, callOutcome } = record;
  const preStartCheck = checkPreStart(
    record.preStart,
    `${path}.preStart`,
    runNamespaceHash,
  );
  const inCallCheck = checkInCall(
    record.inCall,
    `${path}.inCall`,
    runNamespaceHash,
  );
  const postHangupCheck = checkPostHangup(
    record.postHangup,
    `${path}.postHangup`,
    runNamespaceHash,
    inCallCheck.resourceIds,
  );
  const readiness = judgeReadiness({
    candidateSha,
    runNamespaceHash,
    callOutcome,
    build: record.build,
    preStart: record.preStart,
    inCall: record.inCall,
    postHangup: record.postHangup,
  });

  const sipRaw = checkSipCorrelation(record.sip, inCallCheck, record.inCall);
  const sipCheck = { status: sipRaw.status, reasons: sipRaw.reasons };
  const rtpCheck = checkRtpCorrelation(
    record.rtp,
    runNamespaceHash,
    inCallCheck,
    record.inCall,
    sipRaw.sipValid,
    record.sip,
  );
  const hangupCheck = checkHangupCorrelation(
    record.hangup,
    runNamespaceHash,
    callOutcome,
    inCallCheck,
    record.inCall,
    sipRaw.sipValid,
    record.sip,
  );
  const orphanCheck = checkZeroOrphans(record.postHangup, postHangupCheck);

  const correlationStatus = aggregateStatuses([
    sipCheck.status,
    rtpCheck.status,
    hangupCheck.status,
  ]);
  const status = aggregateStatuses([
    readiness.status,
    preStartCheck.status,
    inCallCheck.status,
    postHangupCheck.status,
    sipCheck.status,
    rtpCheck.status,
    hangupCheck.status,
    orphanCheck.status,
  ]);

  return {
    ok: status === "pass",
    status,
    candidateSha,
    runNamespaceHash,
    callOutcome,
    readiness,
    phases: {
      preStart: preStartCheck,
      inCall: { status: inCallCheck.status, reasons: inCallCheck.reasons },
      postHangup: postHangupCheck,
    },
    correlation: {
      status: correlationStatus,
      sip: sipCheck,
      rtp: rtpCheck,
      hangup: hangupCheck,
      resourceIds: inCallCheck.resourceIds ?? null,
    },
    orphanCheck,
  };
}

function wrapDriverWithPreStartCapture(driver, onObserved) {
  if (!isPlainObject(driver)) return driver;
  const originalDesc = Object.getOwnPropertyDescriptor(driver, "probePreStart");
  if (!originalDesc || typeof originalDesc.value !== "function") {
    return driver;
  }
  const originalProbe = originalDesc.value;
  const wrapped = Object.defineProperties(
    {},
    Object.getOwnPropertyDescriptors(driver),
  );
  Object.defineProperty(wrapped, "probePreStart", {
    enumerable: true,
    configurable: true,
    writable: true,
    value(child) {
      const result = originalProbe.call(driver, child);
      if (
        result !== null &&
        typeof result === "object" &&
        typeof result.then === "function"
      ) {
        return result.then((resolved) => {
          if (resolved !== undefined) onObserved(resolved);
          return resolved;
        });
      }
      if (result !== undefined) onObserved(result);
      return result;
    },
  });
  return wrapped;
}

function deriveEvidenceFailureReason(evidence) {
  const { phases } = evidence.readiness;
  if (phases.build.status === "fail") return "build_rejected";
  if (phases.preStart.status === "fail") return "pre_start_rejected";
  if (phases.inCall.status === "fail") return "in_call_rejected";
  if (evidence.orphanCheck.status === "fail")
    return "orphan_resources_remaining";
  if (evidence.correlation.sip.status === "fail")
    return "sip_correlation_failed";
  if (evidence.correlation.rtp.status === "fail")
    return "rtp_correlation_failed";
  if (evidence.correlation.hangup.status === "fail")
    return "hangup_correlation_failed";
  return "missing_evidence";
}

async function runPostCancelCheck(probePostCancel, ctx) {
  if (!probePostCancel) {
    return { ok: true, zeroOrphans: true, reasons: [], counts: null };
  }
  let cleanup;
  try {
    cleanup = await probePostCancel(ctx);
  } catch (error) {
    return {
      ok: false,
      zeroOrphans: false,
      reason: "post_cancel_probe_error",
      reasons: [`post_cancel_probe_error: ${describeError(error)}`],
      counts: null,
    };
  }
  try {
    observedShape({ cleanup }, "lifecycle.postCancel");
  } catch (error) {
    if (error instanceof EvidenceError) {
      return {
        ok: false,
        zeroOrphans: false,
        reason: "post_cancel_probe_invalid",
        reasons: [`${error.path}: ${error.code}`],
        counts: null,
      };
    }
    throw error;
  }
  const counts = extractCleanupCounts(cleanup);
  const reasons = [];
  for (const [key, code] of ORPHAN_COUNTER_KEYS) {
    if (counts[key] > 0) reasons.push(code);
  }
  if (reasons.length > 0) {
    return {
      ok: false,
      zeroOrphans: false,
      reason: "post_cancel_orphans_detected",
      reasons,
      counts,
    };
  }
  return { ok: true, zeroOrphans: true, reasons: [], counts };
}

/**
 * Coordinates one isolated Asterisk call lifecycle via runtime.mjs and
 * readiness.mjs with caller-injected UA and probe adapters. Zero module-level
 * mutable state: concurrent invocations with distinct runNamespaceHash values
 * remain completely isolated.
 */
export async function runAsteriskLifecycle(request) {
  check(isPlainObject(request), "request", "expected_object");
  uaShape(request.ua, "request.ua");
  probesShape(request.probes, "request.probes");
  if (request.onCallActive !== undefined) {
    fn(request.onCallActive, "request.onCallActive");
  }
  if (request.signal !== undefined) {
    validateSignal(request.signal, "request.signal");
  }
  check(
    isPlainObject(request.isolation),
    "request.isolation",
    "expected_object",
  );
  oneOf(ISOLATED_HOSTED)(
    request.isolation.environment,
    "request.isolation.environment",
  );
  hash(
    request.isolation.runNamespaceHash,
    "request.isolation.runNamespaceHash",
  );
  commitSha(request.isolation.candidateSha, "request.isolation.candidateSha");

  const { isolation, build, readyTimeoutMs, ua, probes, signal, onCallActive } =
    request;
  const { runNamespaceHash, candidateSha } = isolation;

  if (signal?.aborted) {
    const postCancel = await runPostCancelCheck(probes.probePostCancel, {
      runNamespaceHash,
      candidateSha,
      phase: "before_start",
    });
    if (!postCancel.ok) {
      return {
        ok: false,
        status: "fail",
        reason: postCancel.reason,
        errors: [
          { code: postCancel.reason, detail: postCancel.reasons.join("; ") },
        ],
        candidateSha,
        runNamespaceHash,
        callOutcome: "cancelled_before_call",
        uaCalled: false,
        zeroOrphans: false,
        runtime: { start: null, cancel: null, stop: null, finalStatus: null },
        readiness: null,
        phases: null,
        correlation: null,
        orphanCheck: {
          status: "fail",
          zeroOrphans: false,
          reasons: postCancel.reasons,
          counts: postCancel.counts,
        },
      };
    }
    return {
      ok: false,
      status: "cancelled",
      reason: "aborted_before_start",
      errors: [],
      candidateSha,
      runNamespaceHash,
      callOutcome: "cancelled_before_call",
      uaCalled: false,
      zeroOrphans: true,
      runtime: { start: null, cancel: null, stop: null, finalStatus: null },
      readiness: null,
      phases: null,
      correlation: null,
      orphanCheck: {
        status: "pass",
        zeroOrphans: true,
        reasons: [],
        counts: postCancel.counts,
      },
    };
  }

  let capturedPreStart;
  const wrappedDriver = wrapDriverWithPreStartCapture(
    request.driver,
    (observed) => {
      capturedPreStart = observed;
    },
  );
  const runtimeRequest = {
    isolation,
    build,
    driver: wrappedDriver,
    readyTimeoutMs,
    ...(request.stopTimeoutMs !== undefined
      ? { stopTimeoutMs: request.stopTimeoutMs }
      : {}),
  };

  let cancelPromise = null;
  let cancelResult = null;
  const onAbortDuringStart = () => {
    cancelPromise = cancelRuntime(runNamespaceHash);
  };
  if (signal) {
    signal.addEventListener("abort", onAbortDuringStart, { once: true });
  }

  let startResult;
  try {
    startResult = await startRuntime(runtimeRequest);
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbortDuringStart);
    }
    if (cancelPromise) {
      cancelResult = await cancelPromise;
    }
  }

  const afterStartSnapshot = inspectRuntime(runNamespaceHash);

  if (startResult.status === "cancelled") {
    const postCancel = await runPostCancelCheck(probes.probePostCancel, {
      runNamespaceHash,
      candidateSha,
      phase: "before_ready",
    });
    const finalStatus = afterStartSnapshot?.status ?? null;
    const cancelConfirmed =
      finalStatus === "cancelled" &&
      (cancelResult === null || cancelResult.status === "cancelled");
    if (!cancelConfirmed || !postCancel.ok) {
      const reason = !postCancel.ok
        ? postCancel.reason
        : "cancel_state_unconfirmed";
      return {
        ok: false,
        status: "fail",
        reason,
        errors: [
          {
            code: reason,
            detail: postCancel.reasons.join("; ") || "cancel state unconfirmed",
          },
        ],
        candidateSha,
        runNamespaceHash,
        callOutcome: "cancelled_before_call",
        uaCalled: false,
        zeroOrphans: postCancel.zeroOrphans,
        runtime: {
          start: startResult,
          cancel: cancelResult,
          stop: null,
          finalStatus,
        },
        readiness: null,
        phases: null,
        correlation: null,
        orphanCheck: {
          status: postCancel.ok ? "pass" : "fail",
          zeroOrphans: postCancel.zeroOrphans,
          reasons: postCancel.reasons,
          counts: postCancel.counts,
        },
      };
    }
    return {
      ok: false,
      status: "cancelled",
      reason: "cancelled_before_ready",
      errors: [],
      candidateSha,
      runNamespaceHash,
      callOutcome: "cancelled_before_call",
      uaCalled: false,
      zeroOrphans: true,
      runtime: {
        start: startResult,
        cancel: cancelResult,
        stop: null,
        finalStatus,
      },
      readiness: null,
      phases: null,
      correlation: null,
      orphanCheck: {
        status: "pass",
        zeroOrphans: true,
        reasons: [],
        counts: postCancel.counts,
      },
    };
  }

  if (!startResult.ok || startResult.status !== "ready") {
    return {
      ok: false,
      status: "fail",
      reason: startResult.reason ?? "runtime_start_failed",
      errors: [
        {
          code: startResult.reason ?? "runtime_start_failed",
          detail: startResult.detail ?? startResult.reason ?? "start failed",
        },
      ],
      candidateSha,
      runNamespaceHash,
      callOutcome: "not_started",
      uaCalled: false,
      zeroOrphans: false,
      runtime: {
        start: startResult,
        cancel: cancelResult,
        stop: null,
        finalStatus: afterStartSnapshot?.status ?? null,
      },
      readiness: null,
      phases: null,
      correlation: null,
      orphanCheck: null,
    };
  }

  let stopResult = null;
  let finalStatus = null;
  let abortedAfterReady = false;
  let uaCalled = false;
  let callSession = null;
  let callOutcome = "completed";
  const errors = [];
  let inCall;
  let sip;
  let rtp;
  let hangup;
  let postHangup;

  try {
    if (signal?.aborted) {
      abortedAfterReady = true;
    } else {
      const preStartVerify = checkPreStart(
        capturedPreStart,
        "lifecycle.preStart",
        runNamespaceHash,
      );
      if (
        afterStartSnapshot?.status !== "ready" ||
        preStartVerify.status !== "pass"
      ) {
        errors.push({
          code: "pre_start_state_inconsistent",
          detail:
            preStartVerify.reasons.join("; ") ||
            `inspectRuntime status was ${afterStartSnapshot?.status}`,
        });
      } else {
        try {
          uaCalled = true;
          callSession = await ua.startCall({
            runNamespaceHash,
            candidateSha,
            preStart: capturedPreStart,
            signal,
          });
        } catch (error) {
          errors.push({
            code: "ua_start_failed",
            detail: describeError(error),
          });
        }

        const baseCtx = {
          runNamespaceHash,
          candidateSha,
          callIdHash: callSession?.callIdHash,
          handle: callSession?.handle,
        };

        if (errors.length === 0) {
          try {
            inCall = await probes.probeInCall(baseCtx);
          } catch (error) {
            errors.push({
              code: "probe_in_call_failed",
              detail: describeError(error),
            });
          }

          if (onCallActive && errors.length === 0) {
            try {
              await onCallActive({
                ...baseCtx,
                inCall,
                inspectRuntime: () => inspectRuntime(runNamespaceHash),
              });
            } catch (error) {
              errors.push({
                code: "on_call_active_failed",
                detail: describeError(error),
              });
            }
          }

          const shouldAbort = Boolean(signal?.aborted) || errors.length > 0;
          callOutcome = shouldAbort ? "interrupted" : "completed";
          try {
            const uaResult = shouldAbort
              ? await ua.abortCall({
                  ...baseCtx,
                  reason: signal?.reason ?? errors[0]?.code ?? "aborted",
                })
              : await ua.hangupCall(baseCtx);
            sip = uaResult?.sip;
          } catch (error) {
            errors.push({
              code: shouldAbort ? "ua_abort_failed" : "ua_hangup_failed",
              detail: describeError(error),
            });
          }
        } else {
          callOutcome = "interrupted";
        }

        const postCtx = { ...baseCtx, callOutcome };
        if (probes.teardownCall) {
          try {
            await probes.teardownCall(postCtx);
          } catch (error) {
            errors.push({
              code: "teardown_call_failed",
              detail: describeError(error),
            });
          }
        }
        try {
          rtp = await probes.probeRtpCounters(postCtx);
        } catch (error) {
          errors.push({
            code: "probe_rtp_failed",
            detail: describeError(error),
          });
        }
        try {
          hangup = await probes.probeHangup(postCtx);
        } catch (error) {
          errors.push({
            code: "probe_hangup_failed",
            detail: describeError(error),
          });
        }
        try {
          postHangup = await probes.probePostHangup(postCtx);
        } catch (error) {
          errors.push({
            code: "probe_post_hangup_failed",
            detail: describeError(error),
          });
        }
      }
    }
  } finally {
    stopResult = await stopRuntime(runNamespaceHash);
    finalStatus = inspectRuntime(runNamespaceHash)?.status ?? null;
  }

  const stopOk = Boolean(
    stopResult?.ok &&
    stopResult.status === "stopped" &&
    finalStatus === "stopped",
  );

  if (abortedAfterReady) {
    const postCancelAfterReady = await runPostCancelCheck(
      probes.probePostCancel,
      {
        runNamespaceHash,
        candidateSha,
        phase: "after_ready",
      },
    );
    if (!stopOk) {
      return {
        ok: false,
        status: "fail",
        reason: "runtime_stop_failed",
        errors: [
          {
            code: "runtime_stop_failed",
            detail: stopResult?.reason ?? "stopRuntime did not confirm stopped",
          },
        ],
        candidateSha,
        runNamespaceHash,
        callOutcome: "cancelled_before_call",
        uaCalled: false,
        zeroOrphans: postCancelAfterReady.zeroOrphans,
        runtime: {
          start: startResult,
          cancel: cancelResult,
          stop: stopResult,
          finalStatus,
        },
        readiness: null,
        phases: null,
        correlation: null,
        orphanCheck: {
          status: postCancelAfterReady.ok ? "pass" : "fail",
          zeroOrphans: postCancelAfterReady.zeroOrphans,
          reasons: postCancelAfterReady.reasons,
          counts: postCancelAfterReady.counts,
        },
      };
    }
    if (!postCancelAfterReady.ok) {
      return {
        ok: false,
        status: "fail",
        reason: postCancelAfterReady.reason,
        errors: [
          {
            code: postCancelAfterReady.reason,
            detail: postCancelAfterReady.reasons.join("; "),
          },
        ],
        candidateSha,
        runNamespaceHash,
        callOutcome: "cancelled_before_call",
        uaCalled: false,
        zeroOrphans: false,
        runtime: {
          start: startResult,
          cancel: cancelResult,
          stop: stopResult,
          finalStatus,
        },
        readiness: null,
        phases: null,
        correlation: null,
        orphanCheck: {
          status: "fail",
          zeroOrphans: false,
          reasons: postCancelAfterReady.reasons,
          counts: postCancelAfterReady.counts,
        },
      };
    }
    return {
      ok: false,
      status: "cancelled",
      reason: "cancelled_after_ready",
      errors: [],
      candidateSha,
      runNamespaceHash,
      callOutcome: "cancelled_before_call",
      uaCalled: false,
      zeroOrphans: true,
      runtime: {
        start: startResult,
        cancel: cancelResult,
        stop: stopResult,
        finalStatus,
      },
      readiness: null,
      phases: null,
      correlation: null,
      orphanCheck: {
        status: "pass",
        zeroOrphans: true,
        reasons: [],
        counts: postCancelAfterReady.counts,
      },
    };
  }

  const evidence = verifyLifecycleEvidence({
    candidateSha,
    runNamespaceHash,
    callOutcome,
    build,
    preStart: capturedPreStart,
    inCall,
    postHangup,
    sip,
    rtp,
    hangup,
  });

  if (!stopOk) {
    errors.unshift({
      code: "runtime_stop_failed",
      detail: stopResult?.reason ?? "stopRuntime did not confirm stopped",
    });
  }

  let status;
  let reason = null;
  if (!stopOk) {
    status = "fail";
    reason = "runtime_stop_failed";
  } else if (errors.length > 0) {
    status = "fail";
    reason = errors[0].code;
  } else if (evidence.status !== "pass") {
    status = "fail";
    reason = deriveEvidenceFailureReason(evidence);
  } else {
    status = "pass";
  }

  return {
    ok: status === "pass",
    status,
    reason,
    errors,
    candidateSha,
    runNamespaceHash,
    callOutcome,
    uaCalled,
    zeroOrphans: evidence.orphanCheck.zeroOrphans,
    runtime: {
      start: startResult,
      cancel: cancelResult,
      stop: stopResult,
      finalStatus,
    },
    readiness: evidence.readiness,
    phases: evidence.phases,
    correlation: evidence.correlation,
    orphanCheck: evidence.orphanCheck,
  };
}
