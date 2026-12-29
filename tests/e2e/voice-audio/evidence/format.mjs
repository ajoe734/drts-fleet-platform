import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { scanTextForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

export const VERSION = 2;
export const LIVE = "D2_sip_audio_live_provider";
export const DETERMINISTIC = "media_only_deterministic";
// Only the content-addressed store may read this old v2 pair. Neither
// string is a current class, pass label or profile.
export const archivedMedia = Object.freeze({
  evidenceClass: "D2_sip_audio_deterministic_provider",
  evidenceLabel: "D2_deterministic_media_only",
});
export const STATUSES = Object.freeze(["pass", "fail", "blocked", "not_run"]);
export const STAGES = Object.freeze([
  "SIP_SIGNALING",
  "RTP_INGRESS",
  "PBX_MEDIA",
  "WORKER_SESSION",
  "PROVIDER_AUDIO",
  "DIALOGUE_SEMANTICS",
  "TOOL_SELECTION",
  "TOOL_EXECUTION",
  "AUTHORIZATION",
  "CONFIRMATION",
  "TRANSACTION_RECEIPT",
  "DISPATCH",
  "GEO_RESOLUTION",
  "HANDOFF",
  "OUTPUT_AUDIO",
  "COST_BUDGET",
  "DATA_PRIVACY",
]);

export class EvidenceError extends Error {
  constructor(path, code) {
    super(`${path}: ${code}`);
    this.name = "EvidenceError";
    this.path = path;
    this.code = code;
  }
}

// Diagnostics contain schema paths and fixed reason codes only.
export function check(condition, path, code) {
  if (!condition) throw new EvidenceError(path, code);
}

function plainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

export function shape(required, optional = {}) {
  return (value, path) => {
    check(plainObject(value), path, "expected_object");
    for (const key of Object.keys(value)) {
      check(
        Object.hasOwn(required, key) || Object.hasOwn(optional, key),
        path,
        "unknown_field",
      );
    }
    for (const [key, validator] of Object.entries(required)) {
      validator(
        Object.hasOwn(value, key) ? value[key] : undefined,
        `${path}.${key}`,
      );
    }
    for (const [key, validator] of Object.entries(optional)) {
      if (Object.hasOwn(value, key)) validator(value[key], `${path}.${key}`);
    }
  };
}

export function list(item, min = 0, max = 1024) {
  return (value, path) => {
    check(
      Array.isArray(value) && value.length >= min && value.length <= max,
      path,
      "invalid_list_size",
    );
    for (let index = 0; index < value.length; index += 1) {
      item(value[index], `${path}[${index}]`);
    }
  };
}

export const oneOf =
  (...allowed) =>
  (value, path) =>
    check(allowed.includes(value), path, "unexpected_value");
export const integer =
  (min = 0, max = Number.MAX_SAFE_INTEGER) =>
  (value, path) =>
    check(
      Number.isSafeInteger(value) &&
        !Object.is(value, -0) &&
        value >= min &&
        value <= max,
      path,
      "invalid_integer",
    );
export const nat = integer();
export const positive = integer(1);
export const bool = oneOf(true, false);
const pattern = (regex) => (value, path) =>
  check(typeof value === "string" && regex.test(value), path, "invalid_format");
export const hash = pattern(/^[a-f0-9]{64}$/u);
export const commitSha = pattern(/^[a-f0-9]{40}$/u);
const imageDigest = pattern(/^sha256:[a-f0-9]{64}$/u);
const slugPattern = pattern(/^[A-Za-z][A-Za-z0-9._-]{0,79}$/u);
export function slug(value, path) {
  slugPattern(value, path);
  check(scanTextForDeniedPatterns(value).ok, path, "privacy_pattern");
}
const semverish = pattern(/^[0-9][A-Za-z0-9._-]{0,79}$/u);
function version(value, path) {
  semverish(value, path);
  check(scanTextForDeniedPatterns(value).ok, path, "privacy_pattern");
}
export function timestamp(value, path) {
  pattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u)(value, path);
  const time = new Date(value);
  check(
    Number.isFinite(time.valueOf()) && time.toISOString() === value,
    path,
    "invalid_timestamp",
  );
}

const artifact = shape(
  { sha256: hash },
  {
    uri: pattern(/^voice-evidence:\/\/controlled\/sha256\/[a-f0-9]{64}$/u),
  },
);
export function controlledArtifact(value, path) {
  artifact(value, path);
  check(
    value.uri === `voice-evidence://controlled/sha256/${value.sha256}`,
    path,
    "invalid_controlled_reference",
  );
}
export function artifactRef(sha256) {
  hash(sha256, "sha256");
  return { sha256, uri: `voice-evidence://controlled/sha256/${sha256}` };
}

const fixtureBytes = readFileSync(
  new URL(
    "../../../fixtures/voice-customer-service/cases-86.json",
    import.meta.url,
  ),
);
export const fixtureSha256 = digestBytes(fixtureBytes);
const cases = JSON.parse(fixtureBytes).cases;
const fixtures = new Map(cases.map((item) => [item.case_id, item]));
const tools = new Set([
  ...cases.flatMap((item) => item.reproducible_inputs.expected_tools),
  // Keep cases-86.json frozen (its fixtureSha256 is pinned by report tests);
  // mirror the post-freeze VOICE_AGENT_TOOL_NAMES addition (`contact_driver`).
  "contact_driver",
]);
export const fixtureFor = (caseId) => fixtures.get(caseId);
export const caseId = (value, path) =>
  check(fixtures.has(value), path, "unknown_case");
export const toolName = (value, path) =>
  check(tools.has(value), path, "unknown_tool");

export function digestBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function manifestBytes(manifest) {
  function encode(value) {
    if (Array.isArray(value)) return `[${value.map(encode).join(",")}]`;
    if (plainObject(value)) {
      const members = Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${encode(value[key])}`);
      return `{${members.join(",")}}`;
    }
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "string" ||
      (Number.isSafeInteger(value) && !Object.is(value, -0))
    ) {
      return JSON.stringify(value);
    }
    throw new EvidenceError("manifest", "expected_json_value");
  }
  return Buffer.from(`${encode(manifest)}\n`, "utf8");
}

export const manifestSha256 = (manifest) =>
  digestBytes(manifestBytes(manifest));

const currentClass = oneOf(LIVE, DETERMINISTIC);
const storedScopeShape = shape(
  {
    candidateSha: commitSha,
    candidateIdHash: hash,
    apiImageDigest: imageDigest,
    workerImageDigest: imageDigest,
    pbxPackageDigest: imageDigest,
    pbxModuleManifest: controlledArtifact,
    schemaVersion: version,
    migrationSha256: hash,
    fixtureSha256: oneOf(fixtureSha256),
    dataSha256: hash,
    configSha256: hash,
    corpusSha256: hash,
    promptSha256: hash,
    toolSchemaSha256: hash,
    environment: oneOf("isolated_hosted"),
    runNamespaceHash: hash,
    evidenceClass: oneOf(LIVE, DETERMINISTIC, archivedMedia.evidenceClass),
    provider: oneOf("openai_realtime", "gemini_live", "deterministic"),
    model: slug,
    region: slug,
    protocol: slug,
    profile(value, path) {
      slug(value, path);
      check(
        value !== archivedMedia.evidenceClass &&
          value !== archivedMedia.evidenceLabel,
        path,
        "evidence_profile_mismatch",
      );
    },
    audioProfile: shape({
      codec: oneOf("PCMU"),
      sampleRateHz: oneOf(8000),
      channels: oneOf(1),
      packetizationMs: oneOf(20),
    }),
    costCeilingUsdMicros: nat,
  },
  {
    cloudRunRevision: slug,
    executionAuthorization: controlledArtifact,
    budgetReservation: controlledArtifact,
    pricingSha256: hash,
  },
);

export function scopeShape(scope, path) {
  storedScopeShape(scope, path);
  currentClass(scope.evidenceClass, `${path}.evidenceClass`);
}

// Preflight examines proposed scopes before deciding whether to run. A run
// manifest must already bind provider, class and the reserved hosted profile.
// Other profile identifiers stay bound verbatim by the controller's scope pin.
function runScope(scope, path) {
  storedScopeShape(scope, path);
  const { evidenceClass, provider, profile } = scope;
  const live = evidenceClass === LIVE;
  check(
    live === (provider !== "deterministic"),
    `${path}.provider`,
    "evidence_class_mismatch",
  );
  if (
    [LIVE, DETERMINISTIC, "D1_contract_unit", "D1_real_db"].includes(profile)
  ) {
    check(
      live === (profile === LIVE),
      `${path}.profile`,
      "evidence_profile_mismatch",
    );
  }
}

const outcome = oneOf("succeeded", "denied", "failed", "committed", "replayed");
const plannedTool = shape(
  { name: toolName, outcome },
  { delivery: oneOf("fenced_on_hangup") },
);
export const planShape = shape({
  version: oneOf(VERSION),
  cases: list(
    shape({
      caseId,
      audioSource: oneOf("synthetic_tts", "human_consented"),
      tools: list(plannedTool),
      geo: bool,
      dispatch: oneOf("none", "job", "offer", "assignment"),
      handoff: oneOf("none", "wait", "connected", "cancelled"),
      minIndependentRaters: integer(0, 8),
    }),
    1,
    fixtures.size,
  ),
});

const track = shape({
  channelIdHash: hash,
  source: oneOf("ua_to_pbx_rtp", "pbx_to_ua_rtp"),
  wav: controlledArtifact,
  durationMs: positive,
  silencePpm: integer(0, 1_000_000),
  clippedSamples: nat,
  packets: positive,
  payloadBytes: positive,
  payloadType: oneOf(0),
  ssrcHash: hash,
  firstSequence: integer(0, 65_535),
  lastSequence: integer(0, 65_535),
  firstTimestamp: integer(0, 4_294_967_295),
  lastTimestamp: integer(0, 4_294_967_295),
  lostPackets: nat,
  jitterUs: nat,
  trace: controlledArtifact,
});
const tool = shape(
  {
    name: toolName,
    origin: oneOf("provider_wire"),
    providerSessionIdHash: hash,
    toolCallIdHash: hash,
    workerSessionIdHash: hash,
    requestIdHash: hash,
    source: oneOf("formal_api"),
    status: integer(100, 599),
    startedMs: nat,
    completedMs: nat,
    outcome,
    authorization: oneOf("allowed", "denied"),
    trace: controlledArtifact,
  },
  {
    apiOutcome: oneOf(
      "ok",
      "needs_input",
      "needs_identity",
      "needs_confirmation",
      "pending",
      "rejected",
      "unavailable",
    ),
    preparedProposal: shape({
      proposalIdHash: hash,
      operationIdHash: hash,
      effect: oneOf("create_booking"),
      timingMode: oneOf("on_demand", "scheduled"),
    }),
    presentedProposal: shape({
      proposalIdHash: hash,
      proposalVersion: positive,
      playbackIdHash: hash,
    }),
    confirmationDecision: oneOf("confirm", "reject", "correct", "unclear"),
    operationIdHash: hash,
    fencedOutput: shape({ atMs: nat, trace: controlledArtifact }),
  },
);
const confirmation = shape(
  {
    requestIdHash: hash,
    workerSessionIdHash: hash,
    callerChannelIdHash: hash,
    mediaTraceSha256: hash,
    playbackTraceSha256: hash,
    proposalIdHash: hash,
    proposalVersion: positive,
    operationIdHash: hash,
    playbackIdHash: hash,
    playbackGeneration: positive,
    playbackSequence: positive,
    playbackStartedMs: nat,
    playbackEndedMs: positive,
    playbackCompletion: oneOf("caller_leg_audible"),
    expiresMs: positive,
    utteranceIdHash: hash,
    utterancePlaybackIdHash: hash,
    utterancePlaybackGeneration: positive,
    utterancePlaybackSequence: positive,
    utteranceStartedMs: positive,
    utteranceEndedMs: positive,
    utterancePcmSha256: hash,
    source: oneOf("caller_leg_inbound_rtp"),
    echoAssessment: oneOf("checked_non_echo"),
    decision: oneOf("confirm"),
    decidedMs: positive,
    trace: controlledArtifact,
  },
  { utteranceEvidence: controlledArtifact },
);
const receipt = shape(
  {
    operationIdHash: hash,
    originatingRequestIdHash: hash,
    requestIdHashes: list(hash, 1),
    receiptIdHash: hash,
    entityIdHash: hash,
    entityKind: oneOf("task", "action", "order", "case", "handoff"),
    entityVersion: positive,
    idempotencyKeyHash: hash,
    durableCommitCount: oneOf(1),
    committedMs: nat,
    readback: controlledArtifact,
  },
  {
    proposalIdHash: hash,
    proposalVersion: positive,
    orderTimingMode: oneOf("on_demand", "scheduled"),
  },
);

const providerEvent = shape(
  {
    sessionIdHash: hash,
    kind: oneOf(
      "session_created",
      "input_delivered",
      "input_committed",
      "response_started",
      "audio_delta",
      "response_completed",
      "tool_call",
      "tool_output",
      "disconnected",
      "session_closed",
    ),
    atMs: nat,
  },
  {
    toolCallIdHash: hash,
    toolName,
    responseIdHash: hash,
    inputDeliveryIdHash: hash,
    inputDeliveryEvidence: controlledArtifact,
    callerInput: shape({
      firstCapturedMs: nat,
      captureEndedMs: positive,
      workerIngressStartedMs: nat,
      pcmSha256: hash,
    }),
  },
);

export function providerInputDeliveryProjection(
  { media, provider, worker },
  event,
) {
  const { firstCapturedMs, captureEndedMs, workerIngressStartedMs, pcmSha256 } =
    event.callerInput;
  return {
    callIdHash: media.callIdHash,
    workerSessionIdHash: worker.sessionIdHash,
    callerTraceSha256: media.caller.trace.sha256,
    providerTimelineSha256: provider.timeline.sha256,
    sessionIdHash: event.sessionIdHash,
    inputDeliveryIdHash: event.inputDeliveryIdHash,
    deliveredMs: event.atMs,
    firstCapturedMs,
    captureEndedMs,
    workerIngressStartedMs,
    pcmSha256,
  };
}

export const observedShape = shape(
  {},
  {
    sip: shape({
      callIdHash: hash,
      source: oneOf("sip_ua"),
      inviteMs: nat,
      answeredMs: nat,
      answerStatus: integer(200, 299),
      endedMs: positive,
      hangupCause: integer(0, 127),
      trace: controlledArtifact,
    }),
    ari: shape({
      callIdHash: hash,
      channelIdHash: hash,
      bridgeIdHash: hash,
      externalMediaIdHash: hash,
      source: oneOf("asterisk_ari"),
      channelStartedMs: nat,
      bridgeJoinedMs: nat,
      externalMediaStartedMs: nat,
      channelEndedMs: positive,
      timeline: controlledArtifact,
    }),
    media: shape(
      {
        callIdHash: hash,
        inputs: list(
          shape(
            {
              source: oneOf("synthetic_tts", "human_consented"),
              wav: controlledArtifact,
              transcoded: controlledArtifact,
              provenance: controlledArtifact,
              encoding: oneOf("PCMU_8000_MONO_20MS"),
              transcodeProfileSha256: hash,
            },
            { consent: controlledArtifact },
          ),
          1,
        ),
        caller: track,
        assistant: track,
        firstAssistantAudioMs: positive,
        turnLatenciesMs: list(nat, 1),
      },
      {
        bargeInCutoffMs: nat,
        callerCaptureStartedMs: nat,
        assistantCaptureStartedMs: nat,
        confirmationReadbacks: list(
          shape({
            presentRequestIdHash: hash,
            playbackIdHash: hash,
            playbackGeneration: positive,
            playbackSequence: positive,
            firstCapturedMs: nat,
            captureEndedMs: positive,
            pcmSha256: hash,
            trace: controlledArtifact,
          }),
        ),
        assistantOutput: shape({
          providerSessionIdHash: hash,
          responseIdHash: hash,
          firstCapturedMs: positive,
          captureEndedMs: positive,
          pcmSha256: hash,
          echoAssessment: oneOf("checked_non_echo"),
          trace: controlledArtifact,
        }),
      },
    ),
    worker: shape({
      callIdHash: hash,
      channelIdHash: hash,
      bridgeIdHash: hash,
      sessionIdHash: hash,
      source: oneOf("worker_main"),
      readyMs: nat,
      trace: controlledArtifact,
    }),
    provider: shape({
      workerSessionIdHash: hash,
      mode: oneOf("native_live", "deterministic_media"),
      provider: oneOf("openai_realtime", "gemini_live", "deterministic"),
      model: slug,
      region: slug,
      protocol: slug,
      fallback: oneOf(false),
      events: list(providerEvent, 1, 4096),
      timeline: controlledArtifact,
    }),
    tools: list(tool),
    confirmations: list(confirmation),
    db: shape({
      namespaceHash: hash,
      workerSessionIdHash: hash,
      source: oneOf("formal_postgres_postgis"),
      migrationSha256: hash,
      receipts: list(receipt),
      unexpectedWrites: nat,
      readback: controlledArtifact,
    }),
    dispatch: list(
      shape(
        {
          operationIdHash: hash,
          receiptIdHash: hash,
          orderIdHash: hash,
          jobIdHash: hash,
          source: oneOf("formal_dispatch"),
          readback: controlledArtifact,
        },
        {
          outboxWorkIdHash: hash,
          driverTaskIdHash: hash,
          offerIdHash: hash,
          assignmentIdHash: hash,
        },
      ),
      1,
    ),
    geo: shape({
      source: oneOf("live_geo_sandbox"),
      workerSessionIdHash: hash,
      trace: controlledArtifact,
    }),
    handoff: shape(
      {
        callIdHash: hash,
        workerSessionIdHash: hash,
        queueIdHash: hash,
        attemptIdHash: hash,
        state: oneOf("wait", "connected", "cancelled"),
        trace: controlledArtifact,
        readback: controlledArtifact,
      },
      {
        connection: shape({
          endpoint: oneOf("agent_simulator", "consented_agent"),
          agentChannelIdHash: hash,
          relayChannelIdHash: hash,
          callerBridgeIdHash: hash,
          bridgeIdHash: hash,
          leaseIdHash: hash,
          ownerIdHash: hash,
          mediaAck: controlledArtifact,
          answeredMs: nat,
          mediaAcknowledgedMs: positive,
          callerToAgentPackets: positive,
          agentToCallerPackets: positive,
        }),
      },
    ),
    privacy: shape(
      {
        piiRedacted: oneOf(true),
        recording: oneOf("off", "synthetic_only", "consented"),
        retentionPolicy: controlledArtifact,
        trace: controlledArtifact,
      },
      { consent: controlledArtifact },
    ),
    cleanup: shape({
      openChannels: nat,
      openBridges: nat,
      openExternalMedia: nat,
      openProviderSessions: nat,
      orphanedFixtures: nat,
      orphanedOffers: nat,
      orphanedRecordings: nat,
      trace: controlledArtifact,
    }),
    usage: shape({
      providerSessions: nat,
      inputAudioMs: nat,
      outputAudioMs: nat,
      inputTokens: nat,
      outputTokens: nat,
      billedUsdMicros: nat,
      trace: controlledArtifact,
    }),
  },
);

const stage = oneOf(...STAGES);
const checkpoint = shape({
  stage,
  atMs: nat,
  result: oneOf("pass", "fail"),
  trace: controlledArtifact,
});
const storedCaseShape = shape(
  {
    version: oneOf(VERSION),
    scopeSha256: hash,
    runIdHash: hash,
    caseId,
    status: oneOf(...STATUSES),
  },
  {
    evidenceLabel: oneOf(LIVE, DETERMINISTIC, archivedMedia.evidenceLabel),
    execution: shape({
      startedAt: timestamp,
      endedAt: timestamp,
      collectorIdHash: hash,
      hostedExecution: controlledArtifact,
      correlation: shape(
        { attemptIdHash: hash },
        { callIdHash: hash, channelIdHash: hash, workerSessionIdHash: hash },
      ),
      observed: observedShape,
      checkpoints: list(checkpoint, 1),
    }),
    assertions: list(
      shape({
        key: slug,
        result: oneOf("pass", "fail"),
        trace: controlledArtifact,
      }),
    ),
    semanticReviews: list(
      shape({
        raterIdHash: hash,
        method: oneOf("independent_human"),
        verdict: oneOf("pass", "fail"),
        assistantWavSha256: hash,
        assessment: controlledArtifact,
      }),
      1,
      8,
    ),
    failure: shape({
      firstFailedStage: stage,
      lastSuccessfulStage: (value, path) => {
        if (value !== null) stage(value, path);
      },
      trace: controlledArtifact,
    }),
    blocker: shape({
      stage,
      reason: oneOf(
        "missing_authorization",
        "missing_runner",
        "missing_capability",
        "missing_input",
        "missing_evidence",
        "budget_unverified",
        "budget_exhausted",
      ),
      unblockEvidence: controlledArtifact,
    }),
  },
);

const runCase = shape(
  {
    caseId,
    caseSha256: hash,
  },
  {
    review: shape({
      reviewerIdHash: hash,
      reviewedCaseSha256: hash,
      candidateSha: commitSha,
      verdict: oneOf("approved", "rejected"),
      receipt: controlledArtifact,
    }),
  },
);
const storedRunShape = shape({
  version: oneOf(VERSION),
  runIdHash: hash,
  scope: runScope,
  planSha256: hash,
  cases: list(runCase, 1, fixtures.size),
});

export function caseShape(record, path) {
  storedCaseShape(record, path);
  if (Object.hasOwn(record, "evidenceLabel"))
    currentClass(record.evidenceLabel, `${path}.evidenceLabel`);
}

export function runShape(run, path) {
  storedRunShape(run, path);
  currentClass(run.scope.evidenceClass, `${path}.scope.evidenceClass`);
}

// Only the decoder sees the wider v2 shapes. Verify the original bytes before
// accepting a historical spelling, without normalizing any hashed field.
const storedShapes = {
  runs: storedRunShape,
  cases: storedCaseShape,
  plans: planShape,
};
export function decodeManifest(kind, sha256, bytes) {
  check(Object.hasOwn(storedShapes, kind), "manifest", "unexpected_value");
  check(
    Buffer.isBuffer(bytes) && digestBytes(bytes) === sha256,
    kind,
    "manifest_file_digest_mismatch",
  );
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    check(false, kind, "invalid_manifest_json");
  }
  storedShapes[kind](value, kind);
  // This rejects duplicate keys, unsafe numbers, and same-value alternate encodings.
  check(bytes.equals(manifestBytes(value)), kind, "noncanonical_manifest_file");
  return value;
}
