// De-identified observer of the createScenarioCall / triggerApi boundary.
// Fails closed before observation on unverifiable or contradictory `sessions`
// POSTs (missing session segment, before carrier StasisStart, pending or
// ambiguous binding, or another session/leg) via
// line.diagnostics().foreign.voiceApi without altering valid same-session
// forwarding, timing, or admission logic.
// Each library carries at most the preceding call's unambiguously bound
// session token, so no raw identifier is retained across calls or emitted.

export const VOICE_API_SOURCE_CATEGORIES = Object.freeze([
  "bound_other_session",
  "bound_other_leg",
  "admission_pending",
  "admission_not_observed",
  "awaiting_stasis",
  "unknown",
]);

export const VOICE_API_ADMISSION_STATES = Object.freeze([
  "bound",
  "pending",
  "not_observed",
  "other_leg_only",
  "unverified_channel",
  "unknown",
]);

export const VOICE_API_CALL_STAGES = Object.freeze([
  "sip_invite",
  "sip_answer",
  "bridge_join",
  "rtp_first_frame",
  "session_ready",
  "ready",
  "unknown",
]);

export const VOICE_API_REQUEST_KINDS = Object.freeze([
  "events",
  "tool_executions",
  "recorded_disclosure",
  "recording_events",
  "confirmation_readback",
  "handoff",
  "dialogue_snapshot",
  "booking_control",
  "recovery",
  "input_resolutions",
  "capability_issue",
  "other_session_post",
]);

const VOICE_API_ROUTE = /^(?:\/api)?\/callcenter\/voice\/(.+)$/u;
const RECORDING_ROUTES = new Set([
  "recording-events",
  "pbx-recording-events",
  "recording-checkpoints",
]);
const SESSION_HANDOFF_ROUTES = new Set([
  "pbx-handoff-reservation",
  "pbx-handoff-carrier-close",
  "pbx-handoff-recovery",
]);
const BOOKING_CONTROL_ROUTES = new Set([
  "pbx-booking-confirmations",
  "pbx-booking-commands",
  "pbx-booking-readback-evidence",
]);

const previousByLibrary = new WeakMap();
const startByLine = new WeakMap();

function diagnostic(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function safeNonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function relativeMs(nowMs, earlierMs) {
  return nowMs !== null && earlierMs !== null && nowMs >= earlierMs
    ? nowMs - earlierMs
    : null;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isObjectLike(value) {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

function bodyText(body) {
  if (typeof body === "string") return body;
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(
      body.buffer,
      body.byteOffset,
      body.byteLength,
    ).toString("utf8");
  }
  return String(body);
}

async function readResponseText(response) {
  try {
    return await response.clone().text();
  } catch {
    return undefined;
  }
}

function classifySessionRequest(rest) {
  const [first, , third] = rest;
  if (first === "events" && rest.length === 1) return "events";
  if (first === "tool-executions" && rest.length === 1)
    return "tool_executions";
  if (first === "pbx-recorded-disclosure" && rest.length === 1)
    return "recorded_disclosure";
  if (RECORDING_ROUTES.has(first) && rest.length === 1)
    return "recording_events";
  if (
    first === "confirmations" &&
    rest.length === 3 &&
    third === "readback-completed"
  )
    return "confirmation_readback";
  if (
    (SESSION_HANDOFF_ROUTES.has(first) && rest.length === 1) ||
    (first === "handoffs" && rest.length >= 3)
  )
    return "handoff";
  if (
    first === "dialogue-snapshot" &&
    (rest.length === 1 || (rest.length === 2 && rest[1] === "resolve"))
  )
    return "dialogue_snapshot";
  if (BOOKING_CONTROL_ROUTES.has(first) && rest.length === 1)
    return "booking_control";
  if (first === "pbx-carrier-recovery" && rest.length === 1) return "recovery";
  if (first === "input-resolutions" && rest.length === 1)
    return "input_resolutions";
  if (first === "capabilities" && rest.length === 1) return "capability_issue";
  return "other_session_post";
}

function parseVoiceApiRoute(url, request) {
  if (request?.method !== "POST") return undefined;
  return diagnostic(() => {
    const match = VOICE_API_ROUTE.exec(new URL(String(url)).pathname);
    if (!match) return undefined;
    const parts = match[1].split("/").map(decodeURIComponent);
    return { scope: parts[0], id: parts[1], rest: parts.slice(2) };
  });
}

export function trackTriggerSource(
  line,
  { hashId, library, callId, clock, trace },
  { frames = [] } = {},
) {
  const hasLibrary = isObjectLike(library);
  const prior = hasLibrary ? previousByLibrary.get(library)?.known : undefined;
  const current = { known: undefined };
  if (hasLibrary) previousByLibrary.set(library, current);

  const admitted = new Map();
  const pending = new Map();
  let carrier,
    carrierStasisAtMs = null,
    ambiguous = false,
    order = 0;

  function uncertainBinding() {
    ambiguous = true;
    current.known = undefined;
  }

  function updateKnown() {
    if (ambiguous || !carrier || pending.get(carrier) || !admitted.has(carrier))
      {
      current.known = undefined;
      return;
    }
    const token = admitted.get(carrier);
    const sharedWithOtherLeg = [...admitted].some(
      ([k, s]) => k !== carrier && s === token,
    );
    if (sharedWithOtherLeg) {
      uncertainBinding();
      return;
    }
    current.known = { hashId, token };
  }

  const rawDiagnostics = line.diagnostics;
  let extraForeignVoiceApi = 0;
  line.diagnostics = () => {
    const d = rawDiagnostics();
    if (extraForeignVoiceApi > 0) {
      d.foreign = {
        ...d.foreign,
        voiceApi: d.foreign.voiceApi + extraForeignVoiceApi,
      };
    }
    return d;
  };

  const ari = line.observeAri;
  line.observeAri = (text) => {
    const result = ari(text);
    diagnostic(() => {
      const event = JSON.parse(text);
      if (event?.type !== "StasisStart" || event.channel?.protocol_id !== callId)
        return;
      if (!nonEmptyString(event.channel?.id)) {
        uncertainBinding();
        return;
      }
      const key = hashId("channel", event.channel.id);
      if (carrier && carrier !== key) uncertainBinding();
      else if (!carrier) {
        carrier = key;
        carrierStasisAtMs = safeNonNegInt(clock?.now?.());
        updateKnown();
      }
    });
    return result;
  };

  function startAdmission(request) {
    const key = diagnostic(() => {
      const providerCallId = JSON.parse(bodyText(request?.body))
        ?.providerCallId;
      return nonEmptyString(providerCallId)
        ? hashId("channel", providerCallId)
        : undefined;
    });
    if (!key || pending.get(key)) {
      uncertainBinding();
      return undefined;
    }
    pending.set(key, (pending.get(key) ?? 0) + 1);
    let completed = false;
    return {
      done(reply) {
        diagnostic(() => {
          if (completed) return;
          completed = true;
          const remaining = (pending.get(key) ?? 1) - 1;
          if (remaining > 0) pending.set(key, remaining);
          else pending.delete(key);
          const session =
            reply?.statusCode >= 200 && reply.statusCode < 300
              ? diagnostic(() => {
                  const sessionId = JSON.parse(bodyText(reply.body))?.data
                    ?.session_id;
                  return nonEmptyString(sessionId)
                    ? hashId("session", sessionId)
                    : undefined;
                })
              : undefined;
          if (
            !session ||
            (admitted.has(key) && admitted.get(key) !== session)
          ) {
            uncertainBinding();
          } else {
            admitted.set(key, session);
            updateKnown();
          }
        });
      },
    };
  }

  function recordVoiceApiSource(snapshot, ordinal) {
    trace.voiceApiSource = {
      category: snapshot.category,
      requestKind: snapshot.requestKind,
      stage: snapshot.stage,
      carrierObserved: snapshot.carrierObserved,
      admissionState: snapshot.admissionState,
      sameSessionVerifiable: snapshot.sameSessionVerifiable,
      sameSession: snapshot.sameSession,
      previousSessionMatch: snapshot.previousSessionMatch,
      ordinal,
      atMs: snapshot.at,
      sinceLastEventMs: relativeMs(snapshot.at, snapshot.lastEventAtMs),
      sinceLastFrameMs: relativeMs(snapshot.at, snapshot.lastFrameAtMs),
      sinceCarrierStasisMs: snapshot.carrierObserved
        ? relativeMs(snapshot.at, carrierStasisAtMs)
        : null,
    };
  }

  const rawObserveFetch = line.observeFetch;
  line.observeFetch = (fetchImpl) => {
    const wrapped = rawObserveFetch(fetchImpl);
    return async (url, init = {}) => {
      const parsed = parseVoiceApiRoute(url, init);
      if (parsed?.scope !== "pbx" || parsed.id !== "admissions") {
        return wrapped(url, init);
      }
      const admission = startAdmission(init);
      let response;
      try {
        response = await wrapped(url, init);
        return response;
      } finally {
        if (admission) {
          const body = response ? await readResponseText(response) : undefined;
          admission.done(
            response ? { statusCode: response.status, body } : undefined,
          );
        }
      }
    };
  };

  startByLine.set(line, (url, request) => {
    const parsed = parseVoiceApiRoute(url, request);
    if (!parsed) return undefined;
    const { scope, id, rest } = parsed;
    const ordinal = ++order;

    if (scope === "pbx" && id === "admissions") {
      return undefined;
    }

    if (scope !== "sessions") return undefined;

    const snapshot = diagnostic(() => {
      const at = safeNonNegInt(diagnostic(() => clock?.now?.()));
      const diagBefore = rawDiagnostics();
      const rawBeforeForeign = diagBefore.foreign.voiceApi;
      const beforeForeign = rawBeforeForeign + extraForeignVoiceApi;
      const rawStage =
        diagBefore.waitingFor === null ? "ready" : diagBefore.waitingFor;
      const stage = VOICE_API_CALL_STAGES.includes(rawStage)
        ? rawStage
        : "unknown";
      const lastEventAtMs = safeNonNegInt(
        diagnostic(() => line.recording().at(-1)?.atMs),
      );
      const lastFrameAtMs = safeNonNegInt(
        diagnostic(() => frames.at(-1)?.atMs),
      );
      const requestKind = classifySessionRequest(rest);
      const hasSessionId = nonEmptyString(id);
      const token = hasSessionId
        ? diagnostic(() => hashId("session", id))
        : undefined;
      const carrierObserved = Boolean(carrier);
      const bound = carrierObserved ? admitted.get(carrier) : undefined;
      const carrierPending = carrierObserved
        ? Boolean(pending.get(carrier))
        : false;
      const anyPending = [...pending.values()].some((n) => n > 0);
      const elsewhere =
        carrierObserved && token
          ? [...admitted].some(([k, s]) => k !== carrier && s === token)
          : false;
      const verifiedSameSession =
        !ambiguous &&
        Boolean(token) &&
        carrierObserved &&
        !carrierPending &&
        bound === token &&
        !elsewhere;

      let category = "unknown";
      let admissionState = "unknown";
      if (!ambiguous && token) {
        if (!carrierObserved) {
          category = "awaiting_stasis";
          admissionState =
            admitted.size > 0
              ? "unverified_channel"
              : anyPending
                ? "pending"
                : "not_observed";
        } else if (
          (carrierPending && bound) ||
          (bound === token && elsewhere) ||
          (carrierPending && elsewhere)
        ) {
          category = "unknown";
          admissionState = "unknown";
        } else if (bound && bound !== token) {
          category = "bound_other_session";
          admissionState = "bound";
        } else if (!bound && carrierPending) {
          category = "admission_pending";
          admissionState = "pending";
        } else if (!bound && elsewhere) {
          category = "bound_other_leg";
          admissionState = "other_leg_only";
        } else if (!bound && !elsewhere) {
          category = "admission_not_observed";
          admissionState = "not_observed";
        }
      }

      const sameSessionVerifiable = category === "bound_other_session";
      const sameSession = sameSessionVerifiable ? false : null;
      let previousSessionMatch = null;
      if (prior && !ambiguous && token && category !== "unknown") {
        const matchedPrior = diagnostic(
          () => prior.hashId("session", id) === prior.token,
        );
        if (typeof matchedPrior === "boolean" && !(matchedPrior && elsewhere)) {
          previousSessionMatch = matchedPrior;
        }
      }

      return {
        at,
        rawBeforeForeign,
        beforeForeign,
        verifiedSameSession,
        stage,
        lastEventAtMs,
        lastFrameAtMs,
        requestKind,
        token,
        carrierObserved,
        bound,
        carrierPending,
        elsewhere,
        category,
        admissionState,
        sameSessionVerifiable,
        sameSession,
        previousSessionMatch,
      };
    });
    if (!snapshot) return undefined;

    let settled = false;
    return {
      rejectBeforeObserve() {
        if (snapshot.verifiedSameSession) return false;
        diagnostic(() => {
          if (settled) return;
          settled = true;
          extraForeignVoiceApi += 1;
          const afterForeign =
            rawDiagnostics().foreign.voiceApi + extraForeignVoiceApi;
          if (
            snapshot.beforeForeign === 0 &&
            afterForeign === 1 &&
            !trace.voiceApiSource
          ) {
            recordVoiceApiSource(snapshot, ordinal);
          }
        });
        return true;
      },
      entered() {
        diagnostic(() => {
          if (settled) return;
          settled = true;
          const rawAfterForeign = rawDiagnostics().foreign.voiceApi;
          if (
            !snapshot.verifiedSameSession &&
            rawAfterForeign === snapshot.rawBeforeForeign
          ) {
            extraForeignVoiceApi += 1;
          }
          const afterForeign = rawAfterForeign + extraForeignVoiceApi;
          if (
            snapshot.beforeForeign === 0 &&
            afterForeign === 0 &&
            !ambiguous &&
            snapshot.verifiedSameSession
          ) {
            current.known = { hashId, token: snapshot.token };
            return;
          }
          if (
            snapshot.beforeForeign === 0 &&
            afterForeign === 1 &&
            !trace.voiceApiSource
          ) {
            recordVoiceApiSource(snapshot, ordinal);
          }
        });
      },
    };
  });
}

export function observeTriggerIngress(line, url, request) {
  return diagnostic(() => startByLine.get(line)?.(url, request));
}
