// De-identified observer of the createScenarioCall / triggerApi boundary.
// Fails closed before observation on unverifiable or contradictory `sessions`
// POST/GET, top-level `capabilities` POST, and
// `recording-confirmation-evidence/query` POST requests (requiring positive
// admitted `carrier_leg_id` evidence on the current call; brand alone is
// insufficient while `carrier_leg_id` remains optional for admissions and
// session-routed calls), missing session segment, before carrier StasisStart,
// pending or ambiguous binding, or another session/leg via
// line.diagnostics().foreign.voiceApi without altering valid same-session
// forwarding, timing, or admission logic.
// Each library carries at most the preceding call's unambiguously bound
// session, optional carrier_leg_id, and optional brand_id tokens, so no raw
// identifier is retained across calls or emitted.
// Before forwarding or tool observation, requests also verify
// contract-defined same-call body identity (`trustedContext.voiceSessionId`
// and optional `trustedContext.confirmationUtterance.callerLegId` as
// voiceSessionId for `tool-executions`, optional `events.legId` rejecting legs
// known to belong to the prior call or another admitted channel without
// assuming a single leg role, optional `payload.callerLegId` as admitted
// `carrier_leg_id` for `pbx-recording-events`, optional admitted
// `carrier_leg_id`/`brand_id` contradictions on recording and PBX routes
// including legs bound to another admitted channel even when the current call
// omitted `carrier_leg_id`, without comparing SIP Call-ID to recording
// `scope.callId`, and `carrierChannelId` contradictions on PBX routes),
// normalize trailing empty route segments to stay aligned with
// `call-source.mjs`, canonicalize UUID-shaped `carrier_leg_id` values strictly
// per PostgreSQL `uuid` input syntax (case-insensitive, optional matching
// `{...}` braces, optional single hyphens only at 4-hex-digit boundaries, and
// no leading/trailing whitespace) before hashing so non-UUID opaque leg IDs,
// whitespace-padded strings, and malformed hyphens remain exact and never act
// as positive same-call or prior-session evidence, and reject cross-call reuse
// of the preceding call's bound session or carrier leg.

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
  "recording_confirmation_query",
  "confirmation_readback",
  "handoff",
  "dialogue_snapshot",
  "booking_control",
  "recovery",
  "input_resolutions",
  "capability_issue",
  "session_read",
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
const TOP_LEVEL_CARRIER_CHANNEL_ROUTES = new Set([
  "pbx-handoff-reservation",
  "pbx-handoff-recovery",
  "pbx-carrier-recovery",
  "pbx-recorded-disclosure",
  "pbx-booking-readback-evidence",
  "pbx-handoff-carrier-close",
]);
const CARRIER_LEG_TOP_LEVEL_ROUTES = new Set([
  "pbx-carrier-recovery",
  "pbx-recorded-disclosure",
  "pbx-booking-readback-evidence",
  "pbx-handoff-carrier-close",
]);
const HANDOFF_PROOF_ONLY_ACTIONS = new Set([
  "pbx-dial-origin",
  "pbx-completion-prepare",
  "pbx-completion",
  "pbx-drop",
  "pbx-drop-receipt",
]);
const HANDOFF_CALLBACK_ACTIONS = new Set([
  "pbx-callback-offer",
  "pbx-callback-consent",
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

const PG_UUID = /^(\{)?([0-9a-fA-F]{4}(?:-?[0-9a-fA-F]{4}){7})(\})?$/u;

function canonicalizeCarrierLegId(value) {
  if (!nonEmptyString(value)) return value;
  const match = PG_UUID.exec(value);
  if (!match) return value;
  const [, openBrace, body, closeBrace] = match;
  if (Boolean(openBrace) !== Boolean(closeBrace)) return value;
  const hex = body.replace(/-/gu, "").toLowerCase();
  return (
    hex.slice(0, 8) +
    "-" +
    hex.slice(8, 12) +
    "-" +
    hex.slice(12, 16) +
    "-" +
    hex.slice(16, 20) +
    "-" +
    hex.slice(20)
  );
}

function hashCarrierLeg(hashId, value) {
  return diagnostic(() =>
    hashId("carrier_leg", canonicalizeCarrierLegId(value)),
  );
}

function isObjectLike(value) {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonBody(request) {
  if (request?.body === undefined || request?.body === null) {
    return { ok: false, value: undefined };
  }
  try {
    return { ok: true, value: JSON.parse(bodyText(request.body)) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function trimTrailingEmpty(segments) {
  let end = segments.length;
  while (end > 0 && segments[end - 1] === "") end -= 1;
  return segments.slice(0, end);
}

function isPbxIdentityRoute(rest) {
  if (TOP_LEVEL_CARRIER_CHANNEL_ROUTES.has(rest[0])) {
    return true;
  }
  if (rest[0] !== "handoffs") return false;
  if (rest[2] === "pbx-owner" && rest[3] === "verify") {
    return true;
  }
  return (
    HANDOFF_PROOF_ONLY_ACTIONS.has(rest[2]) ||
    rest[2] === "pbx-dial-failure" ||
    HANDOFF_CALLBACK_ACTIONS.has(rest[2])
  );
}

function hasExactPbxIdentityLength(rest) {
  if (TOP_LEVEL_CARRIER_CHANNEL_ROUTES.has(rest[0])) {
    return rest.length === 1;
  }
  if (rest[0] !== "handoffs") return false;
  if (rest[2] === "pbx-owner" && rest[3] === "verify") {
    return rest.length === 4;
  }
  return rest.length === 3;
}

function collectPbxIdentityContainers(rest, body) {
  const containers = [];
  const first = rest[0];
  if (TOP_LEVEL_CARRIER_CHANNEL_ROUTES.has(first)) {
    containers.push({
      container: body,
      checkChannel: true,
      checkCarrierLeg: CARRIER_LEG_TOP_LEVEL_ROUTES.has(first),
      checkSessionId: false,
    });
    if (first === "pbx-handoff-carrier-close" && isPlainObject(body.recovery)) {
      containers.push({
        container: body.recovery,
        checkChannel: true,
        checkCarrierLeg: true,
        checkSessionId: false,
      });
    }
    return containers;
  }
  if (first !== "handoffs") return containers;
  if (rest[2] === "pbx-owner" && rest[3] === "verify") {
    containers.push({
      container: body,
      checkChannel: true,
      checkCarrierLeg: false,
      checkSessionId: false,
    });
    if (isPlainObject(body.proof)) {
      containers.push({
        container: body.proof,
        checkChannel: true,
        checkCarrierLeg: false,
        checkSessionId: false,
      });
    }
    return containers;
  }
  const action = rest[2];
  if (HANDOFF_PROOF_ONLY_ACTIONS.has(action)) {
    if (isPlainObject(body.proof)) {
      containers.push({
        container: body.proof,
        checkChannel: true,
        checkCarrierLeg: false,
        checkSessionId: false,
      });
    }
    return containers;
  }
  if (action === "pbx-dial-failure") {
    containers.push({
      container: body,
      checkChannel: true,
      checkCarrierLeg: false,
      checkSessionId: false,
    });
    for (const key of ["prepared", "originated", "planned"]) {
      if (isPlainObject(body[key]) && isPlainObject(body[key].proof)) {
        containers.push({
          container: body[key].proof,
          checkChannel: true,
          checkCarrierLeg: false,
          checkSessionId: false,
        });
      }
    }
    return containers;
  }
  if (HANDOFF_CALLBACK_ACTIONS.has(action)) {
    containers.push({
      container: body,
      checkChannel: true,
      checkCarrierLeg: false,
      checkSessionId: false,
    });
    if (action === "pbx-callback-consent" && isPlainObject(body.evidence)) {
      for (const key of ["playback", "input"]) {
        if (isPlainObject(body.evidence[key])) {
          containers.push({
            container: body.evidence[key],
            checkChannel: true,
            checkCarrierLeg: true,
            checkSessionId: true,
          });
        }
      }
    }
  }
  return containers;
}

function inspectSessionBody(
  rest,
  id,
  token,
  bound,
  boundCarrierLeg,
  boundBrand,
  carrier,
  carrierObserved,
  request,
  hashId,
  matchesPriorCarrierLeg,
  matchesOtherChannelCarrierLeg,
) {
  if (rest[0] === "events") {
    const parsed = parseJsonBody(request);
    if (
      request?.body !== undefined &&
      (!parsed.ok || !isPlainObject(parsed.value))
    ) {
      return { bodyOk: false, bodyContradictsRoute: false };
    }
    let bodyOk = rest.length === 1;
    let bodyContradictsRoute = false;
    if (
      parsed.ok &&
      isPlainObject(parsed.value) &&
      Object.hasOwn(parsed.value, "legId") &&
      parsed.value.legId !== undefined &&
      parsed.value.legId !== null
    ) {
      if (!nonEmptyString(parsed.value.legId)) {
        bodyOk = false;
      } else {
        const legKey = hashCarrierLeg(hashId, parsed.value.legId);
        if (
          !legKey ||
          matchesPriorCarrierLeg(parsed.value.legId) ||
          matchesOtherChannelCarrierLeg(legKey)
        ) {
          bodyOk = false;
        }
        if (
          bound &&
          bound !== token &&
          boundCarrierLeg &&
          legKey === boundCarrierLeg
        ) {
          bodyContradictsRoute = true;
        }
      }
    }
    return { bodyOk, bodyContradictsRoute };
  }
  if (rest[0] === "tool-executions") {
    const parsed = parseJsonBody(request);
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      return { bodyOk: false, bodyContradictsRoute: false };
    }
    const tc = parsed.value.trustedContext;
    if (!isPlainObject(tc)) {
      return { bodyOk: false, bodyContradictsRoute: false };
    }
    let bodyOk = rest.length === 1;
    let bodyContradictsRoute = false;
    const bodySessionId = tc.voiceSessionId;
    if (!nonEmptyString(bodySessionId)) {
      bodyOk = false;
    } else {
      const bodySessionToken = diagnostic(() =>
        hashId("session", bodySessionId),
      );
      if (
        !bodySessionToken ||
        !token ||
        bodySessionId !== id ||
        bodySessionToken !== token
      ) {
        bodyOk = false;
        if (
          bound &&
          bound !== token &&
          bodySessionToken &&
          bodySessionToken === bound
        ) {
          bodyContradictsRoute = true;
        }
      }
    }
    if (
      Object.hasOwn(tc, "confirmationUtterance") &&
      tc.confirmationUtterance !== undefined
    ) {
      const cu = tc.confirmationUtterance;
      if (!isPlainObject(cu) || !nonEmptyString(cu.callerLegId)) {
        bodyOk = false;
      } else {
        const cuSessionToken = diagnostic(() =>
          hashId("session", cu.callerLegId),
        );
        if (
          !cuSessionToken ||
          !token ||
          cu.callerLegId !== id ||
          cuSessionToken !== token
        ) {
          bodyOk = false;
          if (
            bound &&
            bound !== token &&
            cuSessionToken &&
            cuSessionToken === bound
          ) {
            bodyContradictsRoute = true;
          }
        }
      }
    }
    return { bodyOk, bodyContradictsRoute };
  }
  if (rest[0] === "pbx-recording-events") {
    const parsed = parseJsonBody(request);
    if (
      request?.body !== undefined &&
      (!parsed.ok || !isPlainObject(parsed.value))
    ) {
      return { bodyOk: false, bodyContradictsRoute: false };
    }
    let bodyOk = rest.length === 1;
    let bodyContradictsRoute = false;
    if (
      parsed.ok &&
      isPlainObject(parsed.value) &&
      isPlainObject(parsed.value.payload)
    ) {
      const payload = parsed.value.payload;
      if (
        Object.hasOwn(payload, "callerLegId") &&
        payload.callerLegId !== undefined
      ) {
        if (!nonEmptyString(payload.callerLegId)) {
          bodyOk = false;
        } else {
          const legKey = hashCarrierLeg(hashId, payload.callerLegId);
          if (
            !legKey ||
            (boundCarrierLeg && legKey !== boundCarrierLeg) ||
            matchesPriorCarrierLeg(payload.callerLegId) ||
            matchesOtherChannelCarrierLeg(legKey)
          ) {
            bodyOk = false;
          }
          if (
            bound &&
            bound !== token &&
            boundCarrierLeg &&
            legKey === boundCarrierLeg
          ) {
            bodyContradictsRoute = true;
          }
        }
      }
    }
    return { bodyOk, bodyContradictsRoute };
  }
  if (rest[0] === "recording-events") {
    const parsed = parseJsonBody(request);
    if (
      request?.body !== undefined &&
      (!parsed.ok || !isPlainObject(parsed.value))
    ) {
      return { bodyOk: false, bodyContradictsRoute: false };
    }
    let bodyOk = rest.length === 1;
    let bodyContradictsRoute = false;
    if (parsed.ok && isPlainObject(parsed.value)) {
      const scopeContainers = [];
      if (
        Object.hasOwn(parsed.value, "scope") &&
        parsed.value.scope !== undefined
      ) {
        if (!isPlainObject(parsed.value.scope)) {
          bodyOk = false;
        } else {
          scopeContainers.push(parsed.value.scope);
        }
      }
      if (isPlainObject(parsed.value.payload)) {
        if (
          Object.hasOwn(parsed.value.payload, "scope") &&
          parsed.value.payload.scope !== undefined
        ) {
          if (!isPlainObject(parsed.value.payload.scope)) {
            bodyOk = false;
          } else {
            scopeContainers.push(parsed.value.payload.scope);
          }
        }
        if (
          (Object.hasOwn(parsed.value.payload, "legId") &&
            parsed.value.payload.legId !== undefined) ||
          (Object.hasOwn(parsed.value.payload, "brandId") &&
            parsed.value.payload.brandId !== undefined)
        ) {
          scopeContainers.push(parsed.value.payload);
        }
      }
      for (const container of scopeContainers) {
        if (
          Object.hasOwn(container, "legId") &&
          container.legId !== undefined
        ) {
          if (!nonEmptyString(container.legId)) {
            bodyOk = false;
          } else {
            const legKey = hashCarrierLeg(hashId, container.legId);
            if (
              !legKey ||
              (boundCarrierLeg && legKey !== boundCarrierLeg) ||
              matchesPriorCarrierLeg(container.legId) ||
              matchesOtherChannelCarrierLeg(legKey)
            ) {
              bodyOk = false;
            }
            if (
              bound &&
              bound !== token &&
              boundCarrierLeg &&
              legKey === boundCarrierLeg
            ) {
              bodyContradictsRoute = true;
            }
          }
        }
        if (
          Object.hasOwn(container, "brandId") &&
          container.brandId !== undefined
        ) {
          if (!nonEmptyString(container.brandId)) {
            bodyOk = false;
          } else {
            const brandKey = diagnostic(() =>
              hashId("brand", container.brandId),
            );
            if (!brandKey || (boundBrand && brandKey !== boundBrand)) {
              bodyOk = false;
            }
          }
        }
      }
    }
    return { bodyOk, bodyContradictsRoute };
  }
  if (isPbxIdentityRoute(rest)) {
    const parsed = parseJsonBody(request);
    if (
      request?.body !== undefined &&
      (!parsed.ok || !isPlainObject(parsed.value))
    ) {
      return { bodyOk: false, bodyContradictsRoute: false };
    }
    let bodyOk = hasExactPbxIdentityLength(rest);
    let bodyContradictsRoute = false;
    if (parsed.ok && isPlainObject(parsed.value)) {
      for (const {
        container,
        checkChannel,
        checkCarrierLeg,
        checkSessionId,
      } of collectPbxIdentityContainers(rest, parsed.value)) {
        if (
          checkChannel &&
          Object.hasOwn(container, "carrierChannelId") &&
          container.carrierChannelId !== undefined
        ) {
          if (!nonEmptyString(container.carrierChannelId)) {
            bodyOk = false;
          } else {
            const chKey = diagnostic(() =>
              hashId("channel", container.carrierChannelId),
            );
            if (!chKey || (carrierObserved && chKey !== carrier)) {
              bodyOk = false;
            }
            if (
              bound &&
              bound !== token &&
              carrierObserved &&
              chKey === carrier
            ) {
              bodyContradictsRoute = true;
            }
          }
        }
        if (
          checkCarrierLeg &&
          Object.hasOwn(container, "carrierLegId") &&
          container.carrierLegId !== undefined
        ) {
          if (!nonEmptyString(container.carrierLegId)) {
            bodyOk = false;
          } else {
            const legKey = hashCarrierLeg(hashId, container.carrierLegId);
            if (
              !legKey ||
              (boundCarrierLeg && legKey !== boundCarrierLeg) ||
              matchesPriorCarrierLeg(container.carrierLegId) ||
              matchesOtherChannelCarrierLeg(legKey)
            ) {
              bodyOk = false;
            }
            if (
              bound &&
              bound !== token &&
              boundCarrierLeg &&
              legKey === boundCarrierLeg
            ) {
              bodyContradictsRoute = true;
            }
          }
        }
        if (
          checkSessionId &&
          Object.hasOwn(container, "sessionId") &&
          container.sessionId !== undefined
        ) {
          if (!nonEmptyString(container.sessionId)) {
            bodyOk = false;
          } else {
            const sKey = diagnostic(() =>
              hashId("session", container.sessionId),
            );
            if (
              !sKey ||
              !token ||
              container.sessionId !== id ||
              sKey !== token
            ) {
              bodyOk = false;
            }
            if (bound && bound !== token && sKey && sKey === bound) {
              bodyContradictsRoute = true;
            }
          }
        }
      }
    }
    return { bodyOk, bodyContradictsRoute };
  }
  if (
    (rest[0] === "confirmations" &&
      rest[2] === "readback-completed" &&
      rest.length !== 3) ||
    (rest[0] === "handoffs" &&
      (rest[2] === "pbx-takeover" || rest[2] === "pbx-media-ack") &&
      rest.length !== 3)
  ) {
    return { bodyOk: false, bodyContradictsRoute: false };
  }
  return { bodyOk: true, bodyContradictsRoute: false };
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
  if (first === "tool-executions") return "tool_executions";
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

function inspectSessionGetRoute(rest) {
  if (rest.length === 0) return true;
  if (
    rest[0] === "recording-events" ||
    rest[0] === "dialogue-snapshot" ||
    rest[0] === "pbx-booking-receipt" ||
    rest[0] === "contacts"
  ) {
    return rest.length === 1;
  }
  if (rest[0] === "pbx-booking-receipts") {
    return rest.length === 2;
  }
  return true;
}

function classifyRequest(method, scope, rest) {
  if (scope === "capabilities") return "capability_issue";
  if (scope === "recording-confirmation-evidence")
    return "recording_confirmation_query";
  if (method === "GET") {
    if (rest.length === 0) return "session_read";
    if (rest[0] === "recording-events" && rest.length === 1)
      return "recording_events";
    if (rest[0] === "dialogue-snapshot" && rest.length === 1)
      return "dialogue_snapshot";
    if (
      (rest[0] === "pbx-booking-receipt" && rest.length === 1) ||
      (rest[0] === "pbx-booking-receipts" && rest.length === 2)
    )
      return "booking_control";
    return "session_read";
  }
  return classifySessionRequest(rest);
}

function parseVoiceApiRoute(url, request) {
  const method =
    typeof request?.method === "string"
      ? request.method.toUpperCase()
      : undefined;
  if (method !== "POST" && method !== "GET") return undefined;
  return diagnostic(() => {
    const match = VOICE_API_ROUTE.exec(new URL(String(url)).pathname);
    if (!match) return undefined;
    const parts = match[1].split("/").map(decodeURIComponent);
    return {
      method,
      scope: parts[0],
      id: parts[1],
      rest: trimTrailingEmpty(parts.slice(2)),
      tail: trimTrailingEmpty(parts.slice(1)),
    };
  });
}

export function isToolExecutionRoute(url, request) {
  const parsed = parseVoiceApiRoute(url, request);
  return Boolean(
    parsed &&
      parsed.method === "POST" &&
      parsed.scope === "sessions" &&
      parsed.rest[0] === "tool-executions",
  );
}

export function trackTriggerSource(
  line,
  { hashId, library, callId, clock, trace },
  { frames = [] } = {},
) {
  const hasLibrary = isObjectLike(library);
  const priorEntry = hasLibrary ? previousByLibrary.get(library) : undefined;
  const current = { known: undefined };
  if (hasLibrary) previousByLibrary.set(library, current);

  const admitted = new Map();
  const pending = new Map();
  const reusedPriorChannels = new Set();
  let carrier,
    carrierStasisAtMs = null,
    ambiguous = false,
    triggerApiObserved = false,
    order = 0;

  function matchesPriorSession(rawSessionId) {
    const prev = priorEntry?.known;
    if (!prev || !nonEmptyString(rawSessionId)) return false;
    return (
      diagnostic(() => prev.hashId("session", rawSessionId) === prev.token) ===
      true
    );
  }

  function matchesPriorCarrierLeg(rawCarrierLegId) {
    const prev = priorEntry?.known;
    if (!prev?.carrierLeg || !nonEmptyString(rawCarrierLegId)) return false;
    const legKey = hashCarrierLeg(prev.hashId, rawCarrierLegId);
    return legKey !== undefined && legKey === prev.carrierLeg;
  }

  function matchesOtherChannelCarrierLeg(legKey) {
    if (!carrier || !legKey) return false;
    return [...admitted].some(
      ([k, b]) => k !== carrier && b.carrierLeg === legKey,
    );
  }

  function uncertainBinding() {
    ambiguous = true;
    current.known = undefined;
  }

  function updateKnown() {
    if (
      ambiguous ||
      !carrier ||
      pending.get(carrier) ||
      !admitted.has(carrier)
    ) {
      current.known = undefined;
      return;
    }
    if (reusedPriorChannels.has(carrier)) {
      uncertainBinding();
      return;
    }
    const binding = admitted.get(carrier);
    const token = binding.session;
    const sharedWithOtherLeg = [...admitted].some(
      ([k, b]) =>
        k !== carrier &&
        (b.session === token ||
          (binding.carrierLeg && b.carrierLeg === binding.carrierLeg)),
    );
    if (sharedWithOtherLeg) {
      uncertainBinding();
      return;
    }
    current.known = triggerApiObserved
      ? {
          hashId,
          token,
          carrierLeg: binding.carrierLeg,
          brand: binding.brand,
        }
      : undefined;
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
          const admissionData =
            reply?.statusCode >= 200 && reply.statusCode < 300
              ? diagnostic(() => {
                  const data = JSON.parse(bodyText(reply.body))?.data;
                  return isPlainObject(data) ? data : undefined;
                })
              : undefined;
          const sessionId =
            admissionData && nonEmptyString(admissionData.session_id)
              ? admissionData.session_id
              : undefined;
          const session = sessionId
            ? diagnostic(() => hashId("session", sessionId))
            : undefined;
          let carrierLeg;
          if (
            admissionData &&
            Object.hasOwn(admissionData, "carrier_leg_id") &&
            admissionData.carrier_leg_id !== undefined
          ) {
            carrierLeg = nonEmptyString(admissionData.carrier_leg_id)
              ? (hashCarrierLeg(hashId, admissionData.carrier_leg_id) ?? null)
              : null;
          }
          let brand;
          if (
            admissionData &&
            Object.hasOwn(admissionData, "brand_id") &&
            admissionData.brand_id !== undefined
          ) {
            brand = nonEmptyString(admissionData.brand_id)
              ? (diagnostic(() => hashId("brand", admissionData.brand_id)) ??
                null)
              : null;
          }
          const prevBinding = admitted.get(key);
          const conflictingReadmit = Boolean(
            prevBinding &&
              (prevBinding.session !== session ||
                (prevBinding.carrierLeg &&
                  carrierLeg &&
                  prevBinding.carrierLeg !== carrierLeg) ||
                (prevBinding.brand && brand && prevBinding.brand !== brand)),
          );
          if (
            !session ||
            carrierLeg === null ||
            brand === null ||
            conflictingReadmit
          ) {
            uncertainBinding();
          } else {
            admitted.set(key, {
              session,
              carrierLeg: carrierLeg ?? prevBinding?.carrierLeg,
              brand: brand ?? prevBinding?.brand,
            });
            if (
              matchesPriorSession(sessionId) ||
              matchesPriorCarrierLeg(admissionData?.carrier_leg_id)
            ) {
              reusedPriorChannels.add(key);
            }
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
      if (
        parsed?.method !== "POST" ||
        parsed.scope !== "pbx" ||
        parsed.tail.length !== 1 ||
        parsed.tail[0] !== "admissions"
      ) {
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
    const { method, scope, id, rest, tail } = parsed;
    const ordinal = ++order;

    if (
      method === "POST" &&
      scope === "pbx" &&
      tail.length === 1 &&
      tail[0] === "admissions"
    ) {
      triggerApiObserved = true;
      updateKnown();
      return undefined;
    }

    const isSessionRoute = scope === "sessions";
    const isCapabilityRoute = method === "POST" && scope === "capabilities";
    const isRecordingQueryRoute =
      method === "POST" &&
      scope === "recording-confirmation-evidence" &&
      tail[0] === "query";

    if (!isSessionRoute && !isCapabilityRoute && !isRecordingQueryRoute) {
      return undefined;
    }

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
      const requestKind = classifyRequest(method, scope, rest);
      const carrierObserved = Boolean(carrier);
      const boundBinding = carrierObserved ? admitted.get(carrier) : undefined;
      const bound = boundBinding?.session;
      const boundCarrierLeg = boundBinding?.carrierLeg;
      const boundBrand = boundBinding?.brand;
      const carrierPending = carrierObserved
        ? Boolean(pending.get(carrier))
        : false;
      const anyPending = [...pending.values()].some((n) => n > 0);
      const prior = priorEntry?.known;

      let verifiedSameSession = false;
      let reusedPriorSession = false;
      let token;
      let elsewhere = false;
      let category = "unknown";
      let admissionState = "unknown";
      let sameSessionVerifiable = false;
      let sameSession = null;
      let previousSessionMatch = null;

      if (isRecordingQueryRoute) {
        const parsedBody = parseJsonBody(request);
        const scopeObj =
          tail.length === 1 &&
          parsedBody.ok &&
          isPlainObject(parsedBody.value) &&
          isPlainObject(parsedBody.value.scope)
            ? parsedBody.value.scope
            : undefined;
        const queryLegId = scopeObj?.legId;
        const queryBrandId = scopeObj?.brandId;
        const hasValidScope =
          nonEmptyString(queryLegId) && nonEmptyString(queryBrandId);
        const legKey = hasValidScope
          ? hashCarrierLeg(hashId, queryLegId)
          : undefined;
        const brandKey = hasValidScope
          ? diagnostic(() => hashId("brand", queryBrandId))
          : undefined;
        const reusedPriorCurrent = Boolean(
          carrierObserved && bound && reusedPriorChannels.has(carrier),
        );
        const elsewhereByLeg = matchesOtherChannelCarrierLeg(legKey);
        const sharedBoundSession =
          carrierObserved && bound
            ? [...admitted].some(([k, b]) => k !== carrier && b.session === bound)
            : false;
        const priorLegKey =
          prior?.carrierLeg && hasValidScope
            ? hashCarrierLeg(prior.hashId, queryLegId)
            : undefined;
        const matchedPriorLeg =
          priorLegKey !== undefined
            ? priorLegKey === prior.carrierLeg
            : undefined;
        const priorBrandConflict =
          matchedPriorLeg === true &&
          prior?.brand &&
          hasValidScope &&
          diagnostic(() => prior.hashId("brand", queryBrandId) !== prior.brand) ===
            true;
        const legMatches =
          Boolean(boundCarrierLeg) && legKey === boundCarrierLeg;
        const brandMatches = boundBrand ? brandKey === boundBrand : true;

        reusedPriorSession = reusedPriorCurrent;
        elsewhere = elsewhereByLeg;
        verifiedSameSession =
          !ambiguous &&
          !reusedPriorCurrent &&
          carrierObserved &&
          !carrierPending &&
          Boolean(bound) &&
          !sharedBoundSession &&
          !elsewhereByLeg &&
          hasValidScope &&
          Boolean(legKey) &&
          Boolean(brandKey) &&
          legMatches &&
          brandMatches;

        if (
          !ambiguous &&
          !reusedPriorCurrent &&
          hasValidScope &&
          legKey &&
          brandKey
        ) {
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
            sharedBoundSession ||
            (carrierPending && elsewhereByLeg)
          ) {
            category = "unknown";
            admissionState = "unknown";
          } else if (bound && boundCarrierLeg && legKey !== boundCarrierLeg) {
            category = "bound_other_session";
            admissionState = "bound";
          } else if (bound) {
            category = "unknown";
            admissionState = "unknown";
          } else if (!bound && carrierPending) {
            category = "admission_pending";
            admissionState = "pending";
          } else if (!bound && elsewhereByLeg) {
            category = "bound_other_leg";
            admissionState = "other_leg_only";
          } else if (!bound && !elsewhereByLeg) {
            category = "admission_not_observed";
            admissionState = "not_observed";
          }
        }

        sameSessionVerifiable = category === "bound_other_session";
        sameSession = sameSessionVerifiable ? false : null;
        if (
          prior?.carrierLeg &&
          !ambiguous &&
          !reusedPriorCurrent &&
          hasValidScope &&
          legKey &&
          brandKey &&
          category !== "unknown" &&
          typeof matchedPriorLeg === "boolean" &&
          !priorBrandConflict &&
          !elsewhereByLeg
        ) {
          previousSessionMatch = matchedPriorLeg;
        }
      } else {
        let routeSessionId = id;
        let bodyOk = true;
        let bodyContradictsRoute = false;
        if (isCapabilityRoute) {
          const parsedBody = parseJsonBody(request);
          routeSessionId =
            tail.length === 0 && parsedBody.ok && isPlainObject(parsedBody.value)
              ? parsedBody.value.voiceSessionId
              : undefined;
          bodyOk = tail.length === 0 && nonEmptyString(routeSessionId);
        }
        const hasSessionId = nonEmptyString(routeSessionId);
        token = hasSessionId
          ? diagnostic(() => hashId("session", routeSessionId))
          : undefined;
        elsewhere =
          carrierObserved && token
            ? [...admitted].some(
                ([k, b]) => k !== carrier && b.session === token,
              )
            : false;
        const matchedPrior =
          prior && hasSessionId
            ? diagnostic(
                () => prior.hashId("session", routeSessionId) === prior.token,
              )
            : undefined;
        reusedPriorSession = Boolean(
          carrierObserved &&
            bound &&
            token &&
            bound === token &&
            matchedPrior === true,
        );
        if (isSessionRoute) {
          if (method === "GET") {
            bodyOk = inspectSessionGetRoute(rest);
          } else {
            ({ bodyOk, bodyContradictsRoute } = inspectSessionBody(
              rest,
              routeSessionId,
              token,
              bound,
              boundCarrierLeg,
              boundBrand,
              carrier,
              carrierObserved,
              request,
              hashId,
              matchesPriorCarrierLeg,
              matchesOtherChannelCarrierLeg,
            ));
          }
        }
        verifiedSameSession =
          !ambiguous &&
          !reusedPriorSession &&
          Boolean(token) &&
          carrierObserved &&
          !carrierPending &&
          bound === token &&
          !elsewhere &&
          bodyOk;

        if (!ambiguous && !reusedPriorSession && token) {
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
            (carrierPending && elsewhere) ||
            bodyContradictsRoute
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

        sameSessionVerifiable = category === "bound_other_session";
        sameSession = sameSessionVerifiable ? false : null;
        if (
          prior &&
          !ambiguous &&
          !reusedPriorSession &&
          token &&
          category !== "unknown" &&
          typeof matchedPrior === "boolean" &&
          !(matchedPrior && elsewhere)
        ) {
          previousSessionMatch = matchedPrior;
        }
      }

      return {
        at,
        rawBeforeForeign,
        beforeForeign,
        verifiedSameSession,
        reusedPriorSession,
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
          if (snapshot.reusedPriorSession) uncertainBinding();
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
      completed() {
        diagnostic(() => {
          if (!ambiguous && snapshot.verifiedSameSession) {
            triggerApiObserved = true;
            updateKnown();
          }
        });
      },
    };
  });
}

export function observeTriggerIngress(line, url, request) {
  return diagnostic(() => startByLine.get(line)?.(url, request));
}
