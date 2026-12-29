import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import {
  estimateOpenAiTranscriptionReservationUsd,
  isNonFatalOpenAiCancelRaceObservation,
  isSupportedOpenAiTranscriptionModel,
  OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE,
} from "./pricing-and-budget.mjs";
import { hashOpaqueValue, scanTextForLeaks } from "./privacy-sanitizer.mjs";

const BUILD_PROVENANCE_FILENAME = ".voice-compare-build-provenance.json";
const TRACKED_DIST_MODULES = [
  "server.js",
  "providers/native-voice/hosted-native-websocket.js",
  "providers/native-voice/openai-realtime-duplex-session.js",
  "dialogue/dialogue-provider-composition.js",
];

function computeDistIdentityFromDisk(workerDist) {
  const files = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (
        ent.isFile() &&
        ent.name.endsWith(".js") &&
        ent.name !== BUILD_PROVENANCE_FILENAME
      ) {
        files.push(full);
      }
    }
  };
  walk(workerDist);
  files.sort((a, b) =>
    relative(workerDist, a)
      .replaceAll("\\", "/")
      .localeCompare(relative(workerDist, b).replaceAll("\\", "/")),
  );
  const hash = createHash("sha256");
  const moduleDigests = {};
  for (const full of files) {
    const rel = relative(workerDist, full).replaceAll("\\", "/");
    const buf = readFileSync(full);
    hash.update(rel);
    hash.update("\0");
    hash.update(buf);
    hash.update("\0");
    if (TRACKED_DIST_MODULES.includes(rel)) {
      moduleDigests[rel] = createHash("sha256").update(buf).digest("hex");
    }
  }
  const entryPath = join(workerDist, "server.js");
  const entrySha256 = existsSync(entryPath)
    ? createHash("sha256").update(readFileSync(entryPath)).digest("hex")
    : null;
  let provenance = null;
  const provPath = join(workerDist, BUILD_PROVENANCE_FILENAME);
  if (existsSync(provPath)) {
    try {
      provenance = JSON.parse(readFileSync(provPath, "utf8"));
    } catch {
      provenance = null;
    }
  }
  return {
    dist_sha256: hash.digest("hex"),
    entry_sha256: entrySha256,
    module_digests: moduleDigests,
    provenance_candidate_sha: provenance?.candidate_sha ?? null,
    provenance_sources_sha256: provenance?.sources_sha256 ?? null,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SAFE_ERROR_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,96}$/;

function sanitizeErrorIdentifier(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_ERROR_IDENTIFIER_RE.test(trimmed)) return null;
  if (!scanTextForLeaks(trimmed).ok) return null;
  return trimmed;
}

/**
 * Checks whether a URL strictly targets the local loopback interface.
 * Used to fail closed on any non-loopback endpoint during offline fake-provider
 * testing.
 */
export function isLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "http:") {
      return false;
    }
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

function sanitizeModalityDetails(details) {
  if (!Array.isArray(details)) return undefined;
  return details.filter(isPlainObject).map((entry) => ({
    modality: typeof entry.modality === "string" ? entry.modality : "UNKNOWN",
    tokenCount: entry.tokenCount,
  }));
}

/**
 * Extracts ONLY sanitized numeric token/duration usage, missing-usage markers,
 * response/transcription lifecycle markers, or error codes from an OpenAI
 * Realtime server frame. Never forwards message text, audio, or transcripts.
 */
function sanitizeOpenAiUsageObject(usage, { allowDuration = false } = {}) {
  if (!isPlainObject(usage)) return null;
  if (allowDuration && usage.type === "duration") {
    return {
      type: "duration",
      seconds: usage.seconds,
    };
  }
  return {
    ...(typeof usage.type === "string" ? { type: usage.type } : {}),
    total_tokens: usage.total_tokens,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    ...(isPlainObject(usage.input_token_details)
      ? {
          input_token_details: {
            cached_tokens: usage.input_token_details.cached_tokens,
            text_tokens: usage.input_token_details.text_tokens,
            audio_tokens: usage.input_token_details.audio_tokens,
            ...(isPlainObject(usage.input_token_details.cached_tokens_details)
              ? {
                  cached_tokens_details: {
                    text_tokens:
                      usage.input_token_details.cached_tokens_details
                        .text_tokens,
                    audio_tokens:
                      usage.input_token_details.cached_tokens_details
                        .audio_tokens,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(isPlainObject(usage.output_token_details)
      ? {
          output_token_details: {
            text_tokens: usage.output_token_details.text_tokens,
            audio_tokens: usage.output_token_details.audio_tokens,
          },
        }
      : {}),
  };
}

function extractSessionTranscriptionModel(session) {
  if (!isPlainObject(session)) return { present: false, model: null };
  const gaInput = session.audio?.input;
  if (isPlainObject(gaInput) && "transcription" in gaInput) {
    if (gaInput.transcription === null) {
      return { present: true, model: null, cleared: true };
    }
    if (isPlainObject(gaInput.transcription)) {
      const m =
        typeof gaInput.transcription.model === "string"
          ? gaInput.transcription.model.trim()
          : "";
      return { present: true, model: m || null, cleared: false };
    }
  }
  if ("input_audio_transcription" in session) {
    if (session.input_audio_transcription === null) {
      return { present: true, model: null, cleared: true };
    }
    if (isPlainObject(session.input_audio_transcription)) {
      const m =
        typeof session.input_audio_transcription.model === "string"
          ? session.input_audio_transcription.model.trim()
          : "";
      return { present: true, model: m || null, cleared: false };
    }
  }
  return { present: false, model: null };
}

export function extractOpenAiUsageObservation(
  frame,
  { transcriptionModel = null, trackCommitted = false } = {},
) {
  if (!isPlainObject(frame)) return null;
  if (frame.type === "input_audio_buffer.committed") {
    if (!trackCommitted && !transcriptionModel) return null;
    const itemId =
      typeof frame.item_id === "string" && frame.item_id.length > 0
        ? frame.item_id
        : null;
    return {
      kind: "provider_transcription_start",
      provider: "openai_realtime",
      item_id_sha256: itemId ? hashOpaqueValue(itemId) : null,
      transcription_model: transcriptionModel,
    };
  }
  if (frame.type === "conversation.item.input_audio_transcription.completed") {
    // NEVER read, copy, or forward frame.transcript!
    const itemId =
      typeof frame.item_id === "string" && frame.item_id.length > 0
        ? frame.item_id
        : null;
    const itemIdSha = itemId ? hashOpaqueValue(itemId) : null;
    const contentIndex = Number.isSafeInteger(frame.content_index)
      ? frame.content_index
      : 0;
    const transcriptionId = itemIdSha ? `${itemIdSha}:${contentIndex}` : null;
    const effectiveModel =
      typeof frame.model === "string" && frame.model.trim()
        ? frame.model.trim()
        : transcriptionModel;
    if (!isPlainObject(frame.usage)) {
      return {
        kind: "provider_transcription_usage_missing",
        provider: "openai_realtime",
        item_id_sha256: itemIdSha,
        content_index: contentIndex,
        transcription_id: transcriptionId,
        transcription_model: effectiveModel,
      };
    }
    const sanitizedUsage = sanitizeOpenAiUsageObject(frame.usage, {
      allowDuration: true,
    });
    return {
      kind: "provider_transcription_usage",
      provider: "openai_realtime",
      item_id_sha256: itemIdSha,
      content_index: contentIndex,
      transcription_id: transcriptionId,
      transcription_model: effectiveModel,
      usage: sanitizedUsage,
    };
  }
  if (frame.type === "conversation.item.input_audio_transcription.failed") {
    const itemId =
      typeof frame.item_id === "string" && frame.item_id.length > 0
        ? frame.item_id
        : null;
    const itemIdSha = itemId ? hashOpaqueValue(itemId) : null;
    const contentIndex = Number.isSafeInteger(frame.content_index)
      ? frame.content_index
      : 0;
    const errObj = isPlainObject(frame.error) ? frame.error : null;
    return {
      kind: "provider_transcription_failed",
      provider: "openai_realtime",
      item_id_sha256: itemIdSha,
      content_index: contentIndex,
      transcription_model: transcriptionModel,
      error_code:
        errObj && typeof errObj.code === "string"
          ? sanitizeErrorIdentifier(errObj.code)
          : null,
      error_type:
        errObj && typeof errObj.type === "string"
          ? sanitizeErrorIdentifier(errObj.type)
          : null,
    };
  }
  if (frame.type === "response.created" && isPlainObject(frame.response)) {
    const responseId =
      typeof frame.response.id === "string" && frame.response.id.length > 0
        ? frame.response.id
        : null;
    return {
      kind: "provider_response_start",
      provider: "openai_realtime",
      response_id_sha256: responseId ? hashOpaqueValue(responseId) : null,
    };
  }
  if (
    (frame.type === "response.output_audio.delta" ||
      frame.type === "response.output_text.delta") &&
    typeof frame.response_id === "string" &&
    frame.response_id.length > 0
  ) {
    return {
      kind: "provider_response_start",
      provider: "openai_realtime",
      response_id_sha256: hashOpaqueValue(frame.response_id),
      from_delta: true,
    };
  }
  if (frame.type === "response.done") {
    const responseObj = isPlainObject(frame.response) ? frame.response : null;
    const responseId =
      responseObj &&
      typeof responseObj.id === "string" &&
      responseObj.id.length > 0
        ? responseObj.id
        : null;
    const responseStatus =
      responseObj && typeof responseObj.status === "string"
        ? sanitizeErrorIdentifier(responseObj.status)
        : null;
    const statusDetails =
      responseObj && isPlainObject(responseObj.status_details)
        ? responseObj.status_details
        : null;
    const statusDetailsType =
      statusDetails && typeof statusDetails.type === "string"
        ? sanitizeErrorIdentifier(statusDetails.type)
        : null;
    const statusError =
      statusDetails && isPlainObject(statusDetails.error)
        ? statusDetails.error
        : null;
    const errorCode = statusError
      ? sanitizeErrorIdentifier(statusError.code)
      : null;
    const errorType = statusError
      ? sanitizeErrorIdentifier(statusError.type)
      : null;
    const responseFailed =
      responseStatus === "failed" ||
      statusDetailsType === "failed" ||
      statusError !== null;
    const failureFields = responseFailed
      ? {
          response_failed: true,
          error_code: errorCode,
          error_type: errorType,
        }
      : {};
    if (!responseObj || !isPlainObject(responseObj.usage)) {
      return {
        kind: "provider_usage_missing",
        provider: "openai_realtime",
        response_id_sha256: responseId ? hashOpaqueValue(responseId) : null,
        response_status: responseStatus,
        ...failureFields,
      };
    }
    const sanitizedUsage = sanitizeOpenAiUsageObject(responseObj.usage);
    return {
      kind: "provider_usage",
      provider: "openai_realtime",
      response_id_sha256: responseId ? hashOpaqueValue(responseId) : null,
      ...(responseStatus ? { response_status: responseStatus } : {}),
      ...failureFields,
      usage: sanitizedUsage,
    };
  }
  if (frame.type === "error" && isPlainObject(frame.error)) {
    const errorCode =
      typeof frame.error.code === "string"
        ? sanitizeErrorIdentifier(frame.error.code)
        : null;
    const errorType =
      typeof frame.error.type === "string"
        ? sanitizeErrorIdentifier(frame.error.type)
        : null;
    const hasAttachedUsage =
      frame.usage !== undefined ||
      frame.error.usage !== undefined ||
      (isPlainObject(frame.response) && frame.response.usage !== undefined);
    const hasFailureState =
      frame.response_failed === true ||
      frame.status === "failed" ||
      frame.response_status === "failed" ||
      frame.error.status === "failed" ||
      (isPlainObject(frame.response) &&
        (frame.response.status === "failed" ||
          (isPlainObject(frame.response.status_details) &&
            (frame.response.status_details.type === "failed" ||
              isPlainObject(frame.response.status_details.error)))));
    const isNonFatalCancelRace =
      frame.error.code === OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE &&
      errorCode === OPENAI_NONFATAL_CANCEL_RACE_ERROR_CODE &&
      !hasAttachedUsage &&
      !hasFailureState;
    return {
      kind: "provider_error",
      provider: "openai_realtime",
      error_source: "top_level_error",
      error_code: errorCode,
      error_type: errorType,
      ...(isNonFatalCancelRace ? { nonfatal_cancel_race: true } : {}),
      ...(hasAttachedUsage ? { has_attached_usage: true } : {}),
      ...(hasFailureState ? { has_failure_state: true } : {}),
    };
  }
  return null;
}

/**
 * Extracts ONLY sanitized numeric token usage from a Gemini Live server frame.
 * Preserves BOTH `responseTokenCount` (Live API) and `candidatesTokenCount`
 * (Vertex/generateContent), plus `thoughtsTokenCount` and
 * `toolUsePromptTokenCount`. Never forwards text, audio, or transcripts.
 */
export function extractGeminiUsageObservation(frame) {
  if (!isPlainObject(frame) || !isPlainObject(frame.usageMetadata)) {
    return null;
  }
  const usage = frame.usageMetadata;
  const promptTokensDetails = sanitizeModalityDetails(
    usage.promptTokensDetails,
  );
  const responseTokensDetails = sanitizeModalityDetails(
    usage.responseTokensDetails,
  );
  const candidatesTokensDetails = sanitizeModalityDetails(
    usage.candidatesTokensDetails,
  );
  const toolUsePromptTokensDetails = sanitizeModalityDetails(
    usage.toolUsePromptTokensDetails,
  );
  const sanitizedUsage = {
    totalTokenCount: usage.totalTokenCount,
    promptTokenCount: usage.promptTokenCount,
    ...(usage.responseTokenCount !== undefined
      ? { responseTokenCount: usage.responseTokenCount }
      : {}),
    ...(usage.candidatesTokenCount !== undefined
      ? { candidatesTokenCount: usage.candidatesTokenCount }
      : {}),
    ...(usage.thoughtsTokenCount !== undefined
      ? { thoughtsTokenCount: usage.thoughtsTokenCount }
      : {}),
    ...(usage.toolUsePromptTokenCount !== undefined
      ? { toolUsePromptTokenCount: usage.toolUsePromptTokenCount }
      : {}),
    ...(usage.cachedContentTokenCount !== undefined
      ? { cachedContentTokenCount: usage.cachedContentTokenCount }
      : {}),
    ...(promptTokensDetails ? { promptTokensDetails } : {}),
    ...(responseTokensDetails ? { responseTokensDetails } : {}),
    ...(candidatesTokensDetails ? { candidatesTokensDetails } : {}),
    ...(toolUsePromptTokensDetails ? { toolUsePromptTokensDetails } : {}),
  };
  return {
    kind: "provider_usage",
    provider: "gemini_live",
    usage: sanitizedUsage,
  };
}

/**
 * Extracts all sanitized observations from a single Gemini Live frame,
 * including `provider_turn_activity`, `provider_usage`, and
 * `provider_turn_complete` so turns producing output without usage metadata
 * are caught deterministically (and charged strictly once).
 */
export function extractGeminiFrameObservations(frame) {
  if (!isPlainObject(frame)) return [];
  const observations = [];
  if (isPlainObject(frame.error)) {
    observations.push({
      kind: "provider_error",
      provider: "gemini_live",
      error_code:
        typeof frame.error.code === "string"
          ? frame.error.code
          : typeof frame.error.status === "string"
            ? frame.error.status
            : typeof frame.error.code === "number"
              ? String(frame.error.code)
              : null,
      error_type:
        typeof frame.error.type === "string" ? frame.error.type : null,
    });
  }
  const hasModelTurnActivity =
    (isPlainObject(frame.serverContent) &&
      (isPlainObject(frame.serverContent.modelTurn) ||
        frame.serverContent.generationComplete === true)) ||
    isPlainObject(frame.toolCall);
  if (hasModelTurnActivity) {
    observations.push({
      kind: "provider_turn_activity",
      provider: "gemini_live",
    });
  }
  const usageObs = extractGeminiUsageObservation(frame);
  if (usageObs) observations.push(usageObs);
  if (
    isPlainObject(frame.serverContent) &&
    frame.serverContent.turnComplete === true
  ) {
    observations.push({
      kind: "provider_turn_complete",
      provider: "gemini_live",
      has_usage: Boolean(usageObs),
    });
  }
  return observations;
}

function collectTextCharStats(value) {
  if (typeof value === "string") {
    let ascii = 0;
    let nonAscii = 0;
    for (let i = 0; i < value.length; i += 1) {
      if (value.charCodeAt(i) <= 0x7f) ascii += 1;
      else nonAscii += 1;
    }
    return { ascii, nonAscii };
  }
  if (Array.isArray(value)) {
    let ascii = 0;
    let nonAscii = 0;
    for (const item of value) {
      const s = collectTextCharStats(item);
      ascii += s.ascii;
      nonAscii += s.nonAscii;
    }
    return { ascii, nonAscii };
  }
  if (isPlainObject(value)) {
    let ascii = 0;
    let nonAscii = 0;
    for (const [k, v] of Object.entries(value)) {
      if (k === "data" || k === "audio" || k === "inlineData") continue;
      const s = collectTextCharStats(v);
      ascii += s.ascii;
      nonAscii += s.nonAscii;
    }
    return { ascii, nonAscii };
  }
  return { ascii: 0, nonAscii: 0 };
}

/**
 * Conservative upper-bound token estimator for outgoing text frames.
 * Counts ASCII chars at ceil(ascii/3) tokens and non-ASCII (e.g. CJK) chars
 * at 2 tokens/char so large Chinese prompts or tool results cannot bypass a
 * character-length check.
 */
export function estimateConservativeTextTokens(value) {
  const { ascii, nonAscii } = collectTextCharStats(value);
  return Math.ceil(ascii / 3) + nonAscii * 2;
}

export function createSessionTokenLimitState() {
  return {
    openaiInstructionsTokens: 0,
    openaiToolsTokens: 0,
    openaiItemTokensById: new Map(),
    openaiAnonItemTokens: 0,
    geminiSystemTokens: 0,
  };
}

function totalOpenAiCumulativeTokens(state) {
  let itemSum = 0;
  for (const t of state.openaiItemTokensById.values()) {
    itemSum += t;
  }
  return (
    state.openaiInstructionsTokens +
    state.openaiToolsTokens +
    state.openaiAnonItemTokens +
    itemSum
  );
}

/**
 * Wire-enforces outgoing output token ceilings, Gemini context window
 * compression, and conservative CUMULATIVE input token limits on BOTH OpenAI
 * Realtime and Gemini Live frames. Returns `{ frame, modified, exceeded }`.
 */
export function enforceOutgoingFrameTokenLimits(
  provider,
  frame,
  {
    openaiMaxOutputTokens = 1_024,
    openaiMaxInputTokens = 11_000,
    geminiMaxOutputTokens = 1_024,
    geminiMaxContextTokens = 12_000,
    geminiMaxInputTokens = 12_000,
  } = {},
  sessionState = null,
) {
  if (!isPlainObject(frame)) {
    return { frame, modified: false, exceeded: null };
  }
  const state = sessionState ?? createSessionTokenLimitState();
  let modified = false;

  if (provider === "openai_realtime") {
    if (frame.type === "session.update" && isPlainObject(frame.session)) {
      const limit = openaiMaxOutputTokens;
      if (
        Number.isSafeInteger(limit) &&
        limit > 0 &&
        (frame.session.max_output_tokens === undefined ||
          frame.session.max_output_tokens === "inf" ||
          (typeof frame.session.max_output_tokens === "number" &&
            frame.session.max_output_tokens > limit))
      ) {
        frame.session.max_output_tokens = limit;
        modified = true;
      }
      const nextInstrTokens =
        frame.session.instructions !== undefined
          ? estimateConservativeTextTokens(frame.session.instructions)
          : state.openaiInstructionsTokens;
      const nextToolsTokens =
        frame.session.tools !== undefined
          ? estimateConservativeTextTokens(frame.session.tools)
          : state.openaiToolsTokens;
      const projected =
        totalOpenAiCumulativeTokens(state) -
        state.openaiInstructionsTokens -
        state.openaiToolsTokens +
        nextInstrTokens +
        nextToolsTokens;
      if (projected > openaiMaxInputTokens) {
        return {
          frame,
          modified,
          exceeded: {
            reason: "openai_input_text_ceiling_exceeded",
            actualTokens: projected,
            limitTokens: openaiMaxInputTokens,
          },
        };
      }
      state.openaiInstructionsTokens = nextInstrTokens;
      state.openaiToolsTokens = nextToolsTokens;
    } else if (
      frame.type === "response.create" &&
      isPlainObject(frame.response)
    ) {
      const limit = openaiMaxOutputTokens;
      if (
        Number.isSafeInteger(limit) &&
        limit > 0 &&
        (frame.response.max_output_tokens === undefined ||
          frame.response.max_output_tokens === "inf" ||
          (typeof frame.response.max_output_tokens === "number" &&
            frame.response.max_output_tokens > limit))
      ) {
        frame.response.max_output_tokens = limit;
        modified = true;
      }
      // Per OpenAI Realtime API, response.create.instructions and
      // response.create.tools override session-level values for this single
      // response rather than stacking on top of session.update values.
      // Do NOT mutate state.openaiInstructionsTokens / state.openaiToolsTokens
      // because the override applies only to this response.
      const hasOverrideInstructions =
        frame.response.instructions !== undefined &&
        frame.response.instructions !== null;
      const hasOverrideTools =
        frame.response.tools !== undefined && frame.response.tools !== null;
      const responseInstrTokens = hasOverrideInstructions
        ? estimateConservativeTextTokens(frame.response.instructions)
        : state.openaiInstructionsTokens;
      const responseToolsTokens = hasOverrideTools
        ? estimateConservativeTextTokens(frame.response.tools)
        : state.openaiToolsTokens;
      const inlineInputTokens = estimateConservativeTextTokens(
        frame.response.input,
      );
      const projected =
        totalOpenAiCumulativeTokens(state) -
        state.openaiInstructionsTokens -
        state.openaiToolsTokens +
        responseInstrTokens +
        responseToolsTokens +
        inlineInputTokens;
      if (projected > openaiMaxInputTokens) {
        return {
          frame,
          modified,
          exceeded: {
            reason: "openai_input_text_ceiling_exceeded",
            actualTokens: projected,
            inlineTokens:
              (hasOverrideInstructions ? responseInstrTokens : 0) +
              (hasOverrideTools ? responseToolsTokens : 0) +
              inlineInputTokens,
            limitTokens: openaiMaxInputTokens,
          },
        };
      }
    } else if (
      frame.type === "conversation.item.create" &&
      isPlainObject(frame.item)
    ) {
      const itemTokens = estimateConservativeTextTokens(frame.item);
      const itemId =
        typeof frame.item.id === "string" && frame.item.id.length > 0
          ? frame.item.id
          : null;
      const prevTokens =
        itemId && state.openaiItemTokensById.has(itemId)
          ? state.openaiItemTokensById.get(itemId)
          : 0;
      const projected =
        totalOpenAiCumulativeTokens(state) - prevTokens + itemTokens;
      if (projected > openaiMaxInputTokens) {
        return {
          frame,
          modified,
          exceeded: {
            reason: "openai_input_text_ceiling_exceeded",
            actualTokens: projected,
            itemTokens,
            limitTokens: openaiMaxInputTokens,
          },
        };
      }
      if (itemId) {
        state.openaiItemTokensById.set(itemId, itemTokens);
      } else {
        state.openaiAnonItemTokens += itemTokens;
      }
    } else if (
      frame.type === "conversation.item.delete" &&
      typeof frame.item_id === "string"
    ) {
      state.openaiItemTokensById.delete(frame.item_id);
    }
    return { frame, modified, exceeded: null };
  }

  if (provider === "gemini_live") {
    if (isPlainObject(frame.setup)) {
      if (!isPlainObject(frame.setup.generationConfig)) {
        frame.setup.generationConfig = {};
      }
      if (
        Number.isSafeInteger(geminiMaxOutputTokens) &&
        geminiMaxOutputTokens > 0 &&
        (frame.setup.generationConfig.maxOutputTokens === undefined ||
          (typeof frame.setup.generationConfig.maxOutputTokens === "number" &&
            frame.setup.generationConfig.maxOutputTokens >
              geminiMaxOutputTokens))
      ) {
        frame.setup.generationConfig.maxOutputTokens = geminiMaxOutputTokens;
        modified = true;
      }
      if (
        Number.isSafeInteger(geminiMaxContextTokens) &&
        geminiMaxContextTokens > 0
      ) {
        const existingTrigger = Number(
          frame.setup.contextWindowCompression?.triggerTokens,
        );
        if (
          !isPlainObject(frame.setup.contextWindowCompression) ||
          !Number.isFinite(existingTrigger) ||
          existingTrigger > geminiMaxContextTokens
        ) {
          frame.setup.contextWindowCompression = {
            triggerTokens: String(geminiMaxContextTokens),
            slidingWindow: {
              targetTokens: String(geminiMaxContextTokens),
            },
          };
          modified = true;
        }
      }
      const sysTokens =
        estimateConservativeTextTokens(frame.setup.systemInstruction) +
        estimateConservativeTextTokens(frame.setup.tools);
      if (sysTokens > geminiMaxInputTokens) {
        return {
          frame,
          modified,
          exceeded: {
            reason: "gemini_input_text_ceiling_exceeded",
            actualTokens: sysTokens,
            limitTokens: geminiMaxInputTokens,
          },
        };
      }
      state.geminiSystemTokens = sysTokens;
    } else if (
      isPlainObject(frame.clientContent) ||
      isPlainObject(frame.toolResponse)
    ) {
      const frameTokens = estimateConservativeTextTokens(
        frame.clientContent ?? frame.toolResponse,
      );
      const projected = state.geminiSystemTokens + frameTokens;
      if (projected > geminiMaxInputTokens) {
        return {
          frame,
          modified,
          exceeded: {
            reason: "gemini_input_text_ceiling_exceeded",
            actualTokens: projected,
            frameTokens,
            limitTokens: geminiMaxInputTokens,
          },
        };
      }
    }
    return { frame, modified, exceeded: null };
  }

  return { frame, modified, exceeded: null };
}

const DEFAULT_TRANSCRIPTION_RESERVE_TIMEOUT_MS = (() => {
  const raw = Number(
    process.env.VOICE_COMPARE_TRANSCRIPTION_RESERVE_TIMEOUT_MS,
  );
  if (Number.isSafeInteger(raw) && raw >= 50 && raw <= 30_000) {
    return raw;
  }
  return 3_000;
})();

/**
 * Wraps `createHostedNativeVoiceTransportFactory` so every created transport
 * emits sanitized usage/lifecycle observations (including per-connection IDs and
 * missing-usage markers), enforces output/context token ceilings on BOTH
 * OpenAI and Gemini, gates OpenAI transcription commits behind an explicit
 * reservation approval (fail-closed on denial, timeout, or IPC disconnect),
 * blocks outbound connections before socket creation when `isEgressBlocked()`
 * is active (e.g. S7 kill-switch check), and supports deterministic forced
 * close on timeout.
 */
export function installUsageObserverOnTransportFactory({
  hostedWebsocketModule,
  report,
  isEgressBlocked = () => null,
  getProviderBudgetState = () => null,
  requestTranscriptionReservation = null,
  transcriptionReserveTimeoutMs = DEFAULT_TRANSCRIPTION_RESERVE_TIMEOUT_MS,
  onProviderFailure = null,
}) {
  const original =
    hostedWebsocketModule.createHostedNativeVoiceTransportFactory;
  if (typeof original !== "function") {
    throw new Error("missing_createHostedNativeVoiceTransportFactory");
  }
  let connSeq = 0;
  const activeTransports = new Set();

  function forceCloseAll(reason = "forced_close") {
    let closedCount = 0;
    for (const entry of [...activeTransports]) {
      activeTransports.delete(entry);
      try {
        entry.cancelPendingReserve?.(reason);
      } catch {
        // Best-effort cancellation of pending reservations.
      }
      try {
        entry.transport.close(1000, reason);
        closedCount += 1;
      } catch {
        // Best-effort close for stuck sockets.
      }
    }
    return closedCount;
  }

  hostedWebsocketModule.createHostedNativeVoiceTransportFactory = function (
    target,
    ...rest
  ) {
    const provider =
      target?.provider === "openai" ? "openai_realtime" : "gemini_live";
    const factory = original.call(this, target, ...rest);
    return (url, headers) => {
      const blockedReason = isEgressBlocked?.();
      if (blockedReason) {
        try {
          report({
            kind: "provider_egress_blocked_attempt",
            provider,
            reason: blockedReason,
          });
        } catch {
          // ignore observer error
        }
        throw new Error(`provider_egress_blocked:${blockedReason}`);
      }
      const transport = factory(url, headers);
      connSeq += 1;
      const connectionId = `conn-${connSeq}`;
      const entry = {
        transport,
        connectionId,
        provider,
        cancelPendingReserve: null,
      };
      let turnReceivedUsage = false;
      let turnHasActivity = false;
      const seenOpenAiResponseIds = new Set();
      const seenOpenAiDoneResponseIds = new Set();
      const seenOpenAiTranscriptionIds = new Set();
      let configuredTranscriptionModel = null;
      let configuredTranscriptionActive = false;
      let configuredInputAudioFormat = "audio/pcmu";
      let bufferedAudioBytes = 0;
      let connectionClosed = false;
      let connectionBlocked = false;
      let connectionBlockedReason = null;
      let reserveInFlight = false;
      let activeReserveCancel = null;
      let authorizedCallId = null;
      const pendingSendQueue = [];
      const sessionTokenState = createSessionTokenLimitState();
      const cancelConnectionReservation = (reason = "connection_closed") => {
        connectionClosed = true;
        pendingSendQueue.length = 0;
        const cancel = activeReserveCancel;
        activeReserveCancel = null;
        reserveInFlight = false;
        if (typeof cancel === "function") {
          try {
            cancel(reason);
          } catch {
            // ignore cancellation errors
          }
        }
      };
      entry.cancelPendingReserve = cancelConnectionReservation;
      activeTransports.add(entry);

      const safeReport = (obs) => {
        try {
          return report({ ...obs, connection_id: connectionId });
        } catch {
          // Never interrupt the call on observer errors.
          return undefined;
        }
      };

      // Wire-enforce output token, context compression, and input text limits
      // on BOTH OpenAI Realtime and Gemini Live outgoing frames.
      const configuredOpenAiMaxOut = Number(
        process.env.VOICE_COMPARE_OPENAI_MAX_OUTPUT_TOKENS,
      );
      const configuredOpenAiMaxIn = Number(
        process.env.VOICE_COMPARE_OPENAI_MAX_INPUT_TOKENS,
      );
      const configuredGeminiMaxOut = Number(
        process.env.VOICE_COMPARE_GEMINI_MAX_OUTPUT_TOKENS,
      );
      const configuredGeminiMaxCtx = Number(
        process.env.VOICE_COMPARE_GEMINI_MAX_CONTEXT_TOKENS,
      );
      if (typeof transport.send === "function") {
        const origSend = transport.send.bind(transport);
        const failAndCloseConnection = (reason) => {
          connectionBlocked = true;
          pendingSendQueue.length = 0;
          if (!connectionClosed) {
            try {
              transport.close(1000, reason);
            } catch {
              // Best-effort close on blocked or failed connection.
            }
          }
        };
        const processSend = (payload, { fromQueue = false } = {}) => {
          if (connectionClosed || connectionBlocked) {
            if (fromQueue) return undefined;
            throw new Error(
              connectionBlockedReason ||
                "transcription_connection_blocked_or_closed",
            );
          }
          if (!fromQueue && (reserveInFlight || pendingSendQueue.length > 0)) {
            pendingSendQueue.push(payload);
            return undefined;
          }
          if (typeof payload === "string") {
            let guardError = null;
            try {
              const parsed = JSON.parse(payload);
              const enforced = enforceOutgoingFrameTokenLimits(
                provider,
                parsed,
                {
                  openaiMaxOutputTokens:
                    Number.isSafeInteger(configuredOpenAiMaxOut) &&
                    configuredOpenAiMaxOut > 0
                      ? configuredOpenAiMaxOut
                      : 1_024,
                  openaiMaxInputTokens:
                    Number.isSafeInteger(configuredOpenAiMaxIn) &&
                    configuredOpenAiMaxIn > 0
                      ? configuredOpenAiMaxIn
                      : 11_000,
                  geminiMaxOutputTokens:
                    Number.isSafeInteger(configuredGeminiMaxOut) &&
                    configuredGeminiMaxOut > 0
                      ? configuredGeminiMaxOut
                      : 1_024,
                  geminiMaxContextTokens:
                    Number.isSafeInteger(configuredGeminiMaxCtx) &&
                    configuredGeminiMaxCtx > 0
                      ? configuredGeminiMaxCtx
                      : 12_000,
                  geminiMaxInputTokens:
                    Number.isSafeInteger(configuredGeminiMaxCtx) &&
                    configuredGeminiMaxCtx > 0
                      ? configuredGeminiMaxCtx
                      : 12_000,
                },
                sessionTokenState,
              );
              if (enforced.exceeded) {
                safeReport({
                  kind: "provider_error",
                  provider,
                  error_code: enforced.exceeded.reason,
                  error_type: "input_ceiling_exceeded",
                });
                guardError = new Error(enforced.exceeded.reason);
                throw guardError;
              }
              if (provider === "openai_realtime") {
                if (
                  parsed.type === "session.update" &&
                  isPlainObject(parsed.session)
                ) {
                  const fmtType = parsed.session.audio?.input?.format?.type;
                  if (typeof fmtType === "string" && fmtType) {
                    configuredInputAudioFormat = fmtType;
                  }
                  const txInfo = extractSessionTranscriptionModel(
                    parsed.session,
                  );
                  if (txInfo.present) {
                    if (txInfo.cleared) {
                      configuredTranscriptionActive = false;
                      configuredTranscriptionModel = null;
                    } else {
                      configuredTranscriptionActive = true;
                      configuredTranscriptionModel = txInfo.model;
                      if (
                        !isSupportedOpenAiTranscriptionModel(
                          configuredTranscriptionModel,
                        )
                      ) {
                        connectionBlocked = true;
                        const reason = `pricing_unavailable_for_transcription_model:${configuredTranscriptionModel || "missing"}`;
                        safeReport({
                          kind: "provider_transcription_blocked",
                          provider,
                          transcription_model: configuredTranscriptionModel,
                          reason,
                        });
                        guardError = new Error(reason);
                        throw guardError;
                      }
                    }
                  }
                } else if (
                  parsed.type === "input_audio_buffer.append" &&
                  typeof parsed.audio === "string"
                ) {
                  bufferedAudioBytes += Buffer.from(
                    parsed.audio,
                    "base64",
                  ).byteLength;
                } else if (parsed.type === "input_audio_buffer.clear") {
                  bufferedAudioBytes = 0;
                } else if (parsed.type === "input_audio_buffer.commit") {
                  if (configuredTranscriptionActive) {
                    const modelForCommit = configuredTranscriptionModel;
                    const audioBytesForCommit = bufferedAudioBytes;
                    if (!isSupportedOpenAiTranscriptionModel(modelForCommit)) {
                      connectionBlocked = true;
                      const reason = `pricing_unavailable_for_transcription_model:${modelForCommit || "missing"}`;
                      safeReport({
                        kind: "provider_transcription_blocked",
                        provider,
                        transcription_model: modelForCommit,
                        reason,
                      });
                      guardError = new Error(reason);
                      throw guardError;
                    }
                    const estimatedCostUsd =
                      estimateOpenAiTranscriptionReservationUsd({
                        modelId: modelForCommit,
                        audioBytes: audioBytesForCommit,
                        audioFormat: configuredInputAudioFormat,
                      });
                    const blockedBefore = isEgressBlocked?.();
                    if (blockedBefore) {
                      connectionBlocked = true;
                      const reason = `provider_egress_blocked:${blockedBefore}`;
                      safeReport({
                        kind: "provider_transcription_blocked",
                        provider,
                        transcription_model: modelForCommit,
                        reason,
                      });
                      guardError = new Error(reason);
                      throw guardError;
                    }
                    const budgetState = getProviderBudgetState?.();
                    if (
                      budgetState?.stopped ||
                      (typeof budgetState?.remaining_usd === "number" &&
                        estimatedCostUsd > budgetState.remaining_usd)
                    ) {
                      connectionBlocked = true;
                      const reason =
                        budgetState?.stop_reason ||
                        "budget_exhausted_before_transcription";
                      safeReport({
                        kind: "provider_transcription_blocked",
                        provider,
                        transcription_model: modelForCommit,
                        reason,
                      });
                      guardError = new Error(reason);
                      throw guardError;
                    }
                    const wirePayload = enforced.modified
                      ? JSON.stringify(enforced.frame)
                      : payload;
                    if (typeof requestTranscriptionReservation === "function") {
                      reserveInFlight = true;
                      let reqHandle = null;
                      try {
                        reqHandle = requestTranscriptionReservation(
                          {
                            kind: "provider_transcription_reserve",
                            provider,
                            connection_id: connectionId,
                            transcription_model: modelForCommit,
                            estimated_audio_bytes: audioBytesForCommit,
                            audio_format: configuredInputAudioFormat,
                            estimated_cost_usd: estimatedCostUsd,
                          },
                          { timeoutMs: transcriptionReserveTimeoutMs },
                        );
                      } catch {
                        reserveInFlight = false;
                        connectionBlocked = true;
                        const reason =
                          "transcription_reservation_request_failed";
                        safeReport({
                          kind: "provider_transcription_blocked",
                          provider,
                          transcription_model: modelForCommit,
                          reason,
                        });
                        guardError = new Error(reason);
                        throw guardError;
                      }
                      activeReserveCancel =
                        typeof reqHandle?.cancel === "function"
                          ? reqHandle.cancel
                          : null;
                      Promise.resolve(reqHandle?.promise).then(
                        (decision) => {
                          reserveInFlight = false;
                          activeReserveCancel = null;
                          const egressNow = isEgressBlocked?.();
                          const approved =
                            !connectionClosed &&
                            !connectionBlocked &&
                            !egressNow &&
                            Boolean(decision && decision.ok === true) &&
                            decision.connection_id === connectionId &&
                            typeof decision.call_id === "string" &&
                            decision.call_id.length > 0 &&
                            (authorizedCallId === null ||
                              authorizedCallId === decision.call_id);
                          if (!approved) {
                            const reason = egressNow
                              ? `provider_egress_blocked:${egressNow}`
                              : (decision &&
                                  typeof decision.reason === "string" &&
                                  decision.reason) ||
                                "budget_exhausted_before_transcription";
                            if (
                              decision?.notifyParentBlocked === true ||
                              (decision?.ok === true && Boolean(egressNow))
                            ) {
                              safeReport({
                                kind: "provider_transcription_blocked",
                                provider,
                                transcription_model: modelForCommit,
                                reason,
                              });
                            }
                            failAndCloseConnection(reason);
                            return;
                          }
                          authorizedCallId = decision.call_id;
                          bufferedAudioBytes = Math.max(
                            0,
                            bufferedAudioBytes - audioBytesForCommit,
                          );
                          try {
                            origSend(wirePayload);
                          } catch {
                            failAndCloseConnection(
                              "transcription_commit_send_failed",
                            );
                            return;
                          }
                          while (
                            !reserveInFlight &&
                            !connectionClosed &&
                            !connectionBlocked &&
                            pendingSendQueue.length > 0
                          ) {
                            const nextPayload = pendingSendQueue.shift();
                            try {
                              processSend(nextPayload, { fromQueue: true });
                            } catch {
                              failAndCloseConnection(
                                "queued_frame_send_failed",
                              );
                              return;
                            }
                          }
                        },
                        () => {
                          reserveInFlight = false;
                          activeReserveCancel = null;
                          failAndCloseConnection(
                            "transcription_reservation_failed",
                          );
                        },
                      );
                      return undefined;
                    }
                    const decision = safeReport({
                      kind: "provider_transcription_reserve",
                      provider,
                      transcription_model: modelForCommit,
                      estimated_audio_bytes: audioBytesForCommit,
                      audio_format: configuredInputAudioFormat,
                      estimated_cost_usd: estimatedCostUsd,
                    });
                    if (
                      !decision ||
                      decision.ok !== true ||
                      (decision.connection_id !== undefined &&
                        decision.connection_id !== connectionId)
                    ) {
                      connectionBlocked = true;
                      const reason =
                        (decision &&
                          typeof decision.reason === "string" &&
                          decision.reason) ||
                        "transcription_reservation_not_approved";
                      guardError = new Error(reason);
                      throw guardError;
                    }
                    const blockedNow = isEgressBlocked?.();
                    if (blockedNow) {
                      connectionBlocked = true;
                      safeReport({
                        kind: "provider_transcription_blocked",
                        provider,
                        transcription_model: modelForCommit,
                        reason: `provider_egress_blocked:${blockedNow}`,
                      });
                      guardError = new Error(
                        `provider_egress_blocked:${blockedNow}`,
                      );
                      throw guardError;
                    }
                    bufferedAudioBytes = 0;
                    return origSend(wirePayload);
                  }
                }
              }
              if (enforced.modified) {
                return origSend(JSON.stringify(enforced.frame));
              }
            } catch {
              if (guardError) {
                throw guardError;
              }
              // Forward unmodified if not JSON.
            }
          }
          return origSend(payload);
        };
        transport.send = (payload) => processSend(payload);
      }

      transport.addEventListener("open", () => {
        safeReport({ kind: "provider_connection_open", provider });
      });
      transport.addEventListener("error", () => {
        activeTransports.delete(entry);
        cancelConnectionReservation("connection_error");
        safeReport({
          kind: "provider_connection_error",
          provider,
          error: true,
        });
      });
      transport.addEventListener("close", () => {
        activeTransports.delete(entry);
        cancelConnectionReservation("connection_close");
        safeReport({ kind: "provider_connection_close", provider });
      });
      transport.addEventListener("message", (event) => {
        if (typeof event?.data !== "string") return;
        try {
          const frame = JSON.parse(event.data);
          if (provider === "openai_realtime") {
            if (
              (frame.type === "session.created" ||
                frame.type === "session.updated") &&
              isPlainObject(frame.session)
            ) {
              const txInfo = extractSessionTranscriptionModel(frame.session);
              if (txInfo.present && !txInfo.cleared && txInfo.model) {
                configuredTranscriptionActive = true;
                configuredTranscriptionModel = txInfo.model;
              }
              return;
            }
            const obs = extractOpenAiUsageObservation(frame, {
              transcriptionModel: configuredTranscriptionModel,
              trackCommitted: configuredTranscriptionActive,
            });
            if (!obs) return;
            if (obs.kind === "provider_response_start") {
              const rid = obs.response_id_sha256;
              if (rid && seenOpenAiResponseIds.has(rid)) return;
              if (rid) seenOpenAiResponseIds.add(rid);
              const cleanObs = { ...obs };
              delete cleanObs.from_delta;
              safeReport(cleanObs);
              return;
            }
            if (
              obs.kind === "provider_usage" ||
              obs.kind === "provider_usage_missing"
            ) {
              const rid = obs.response_id_sha256;
              if (rid) {
                if (
                  obs.kind === "provider_usage" &&
                  seenOpenAiDoneResponseIds.has(rid)
                ) {
                  if (!obs.response_failed) return;
                }
                seenOpenAiResponseIds.delete(rid);
                if (obs.kind === "provider_usage") {
                  seenOpenAiDoneResponseIds.add(rid);
                }
              }
            }
            if (obs.kind === "provider_transcription_usage") {
              const tid = obs.transcription_id ?? obs.item_id_sha256;
              if (tid) {
                if (seenOpenAiTranscriptionIds.has(tid)) return;
                seenOpenAiTranscriptionIds.add(tid);
              }
            }
            safeReport(obs);
            const isNonFatalCancelRace =
              isNonFatalOpenAiCancelRaceObservation(obs);
            if (
              (obs.kind === "provider_error" && !isNonFatalCancelRace) ||
              obs.response_failed === true
            ) {
              const failCode =
                obs.error_code ??
                obs.error_type ??
                (obs.kind === "provider_error" ? "unknown" : "response_failed");
              const failReason = `provider_error:${failCode}`;
              connectionBlocked = true;
              connectionBlockedReason = failReason;
              pendingSendQueue.length = 0;
              onProviderFailure?.(failReason);
            }
          } else {
            const observations = extractGeminiFrameObservations(frame);
            for (const obs of observations) {
              if (obs.kind === "provider_turn_activity") {
                if (!turnHasActivity) {
                  turnHasActivity = true;
                  safeReport(obs);
                }
              } else if (obs.kind === "provider_usage") {
                turnReceivedUsage = true;
                turnHasActivity = false;
                safeReport(obs);
              } else if (obs.kind === "provider_error") {
                safeReport(obs);
              } else if (obs.kind === "provider_turn_complete") {
                safeReport({
                  ...obs,
                  has_usage: turnReceivedUsage || obs.has_usage,
                });
                turnReceivedUsage = false;
                turnHasActivity = false;
              }
            }
          }
        } catch {
          // Malformed frames are handled by the adapter itself.
        }
      });
      return transport;
    };
  };

  const restore = () => {
    hostedWebsocketModule.createHostedNativeVoiceTransportFactory = original;
  };
  restore.forceCloseAll = forceCloseAll;
  return restore;
}

let providerEgressBlockedReason =
  process.env.VOICE_COMPARE_BLOCK_PROVIDER_EGRESS === "1"
    ? "s7_kill_switch_zero_egress"
    : null;
let providerBudgetState = null;

function installWebSocketEgressGuard({ report }) {
  const OriginalWebSocket = globalThis.WebSocket;
  if (typeof OriginalWebSocket !== "function") return;
  globalThis.WebSocket = class EgressGuardedWebSocket extends (
    OriginalWebSocket
  ) {
    constructor(requestedUrl, options) {
      const requestedStr = String(requestedUrl);
      let parsedRequested;
      try {
        parsedRequested = new URL(requestedStr);
      } catch {
        throw new Error("provider_egress_guard_invalid_websocket_url");
      }
      const isProviderHost =
        parsedRequested.hostname === "api.openai.com" ||
        parsedRequested.hostname === "aiplatform.googleapis.com" ||
        parsedRequested.hostname.endsWith("-aiplatform.googleapis.com");
      if (isProviderHost && providerEgressBlockedReason) {
        const provider =
          parsedRequested.hostname === "api.openai.com"
            ? "openai_realtime"
            : "gemini_live";
        report?.({
          kind: "provider_egress_blocked_attempt",
          provider,
          reason: providerEgressBlockedReason,
        });
        throw new Error(
          `provider_egress_blocked:${providerEgressBlockedReason}`,
        );
      }
      super(requestedStr, options);
    }
  };
}

/**
 * Installs loopback-only WebSocket and fetch redirection for offline tests
 * running the REAL compiled worker against local fake servers. Fails closed
 * if any connection attempts to reach an external network host or if provider
 * egress is blocked (e.g. during S7 kill-switch checks).
 */
function installLocalFakeNetworkRedirect({ report } = {}) {
  const wsTarget = process.env.VOICE_COMPARE_LOCAL_PROVIDER_WS_URL;
  if (!isLoopbackUrl(wsTarget) || !wsTarget.startsWith("ws://")) {
    throw new Error("invalid_local_fake_provider_ws_url");
  }
  const OriginalWebSocket = globalThis.WebSocket;
  if (typeof OriginalWebSocket === "function") {
    globalThis.WebSocket = class LocalLoopbackWebSocket extends (
      OriginalWebSocket
    ) {
      constructor(requestedUrl, options) {
        const requestedStr = String(requestedUrl);
        let parsedRequested;
        try {
          parsedRequested = new URL(requestedStr);
        } catch {
          throw new Error("local_fake_mode_invalid_websocket_url");
        }
        // Allow local loopback telephony sockets (ARI Events WS, ExternalMedia WS)
        // straight through to their real loopback target.
        if (
          parsedRequested.hostname === "127.0.0.1" ||
          parsedRequested.hostname === "localhost"
        ) {
          super(requestedStr, options);
          this._comparisonRequestedUrl = requestedStr;
          return;
        }
        // Redirect ONLY known voice provider endpoints to the local fake WS server.
        const isProviderHost =
          parsedRequested.hostname === "api.openai.com" ||
          parsedRequested.hostname === "aiplatform.googleapis.com" ||
          parsedRequested.hostname.endsWith("-aiplatform.googleapis.com");
        if (!isProviderHost) {
          throw new Error(
            `local_fake_mode_blocks_external_websocket:${parsedRequested.hostname}`,
          );
        }
        if (providerEgressBlockedReason) {
          const provider =
            parsedRequested.hostname === "api.openai.com"
              ? "openai_realtime"
              : "gemini_live";
          report?.({
            kind: "provider_egress_blocked_attempt",
            provider,
            reason: providerEgressBlockedReason,
          });
          throw new Error(
            `provider_egress_blocked:${providerEgressBlockedReason}`,
          );
        }
        const redirectUrl = new URL(wsTarget);
        redirectUrl.searchParams.set("requested_endpoint", requestedStr);
        if (!isLoopbackUrl(redirectUrl.href)) {
          throw new Error("local_fake_mode_blocks_external_websocket");
        }
        super(redirectUrl.href, options);
        this._comparisonRequestedUrl = requestedStr;
      }
      get requestedEndpoint() {
        return this._comparisonRequestedUrl;
      }
    };
  }

  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === "function") {
    globalThis.fetch = async function localFakeFetch(input, init) {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : String(input?.url ?? "");
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new Error("local_fake_mode_invalid_fetch_url");
      }
      if (parsed.hostname === "metadata.google.internal") {
        if (parsed.pathname.includes("/instance/region")) {
          return new Response("projects/0/regions/us-central1", {
            status: 200,
            headers: { "Metadata-Flavor": "Google" },
          });
        }
        if (parsed.pathname.includes("/identity")) {
          const fakeHeader = Buffer.from(
            JSON.stringify({ alg: "none", typ: "JWT" }),
          ).toString("base64url");
          const fakePayload = Buffer.from(
            JSON.stringify({
              sub: "local-fake-worker",
              aud: parsed.searchParams.get("audience") || "http://127.0.0.1",
              exp: Math.floor(Date.now() / 1000) + 3600,
            }),
          ).toString("base64url");
          return new Response(`${fakeHeader}.${fakePayload}.local`, {
            status: 200,
            headers: { "Metadata-Flavor": "Google" },
          });
        }
        if (parsed.pathname.includes("/token")) {
          return new Response(
            JSON.stringify({
              access_token: "local-fake-metadata-access-token",
              expires_in: 3600,
              token_type: "Bearer",
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Metadata-Flavor": "Google",
              },
            },
          );
        }
        return new Response("not found", { status: 404 });
      }
      if (!isLoopbackUrl(parsed.href)) {
        throw new Error(
          `local_fake_mode_blocks_external_network:${parsed.hostname}`,
        );
      }
      return originalFetch(input, init);
    };
  }
}

if (
  typeof process.send === "function" &&
  process.env.VOICE_COMPARE_USAGE_OBSERVE === "1"
) {
  const sendIpc = (row) => {
    if (process.connected) process.send(row, () => {});
  };
  const pendingTranscriptionReservations = new Map();
  let transcriptionReserveSeq = 0;
  const rejectAllPendingTranscriptionReservations = (reason) => {
    for (const [reqId, pending] of [...pendingTranscriptionReservations]) {
      pendingTranscriptionReservations.delete(reqId);
      pending.settle({
        ok: false,
        connection_id: pending.connectionId,
        call_id: null,
        reason,
        notifyParentBlocked: false,
      });
    }
  };
  process.on("disconnect", () => {
    rejectAllPendingTranscriptionReservations(
      "transcription_reservation_ipc_disconnected",
    );
  });
  const requestTranscriptionReservation = (
    reservePayload,
    { timeoutMs = DEFAULT_TRANSCRIPTION_RESERVE_TIMEOUT_MS } = {},
  ) => {
    const connectionId = reservePayload?.connection_id ?? null;
    if (!process.connected || typeof process.send !== "function") {
      return {
        promise: Promise.resolve({
          ok: false,
          connection_id: connectionId,
          call_id: null,
          reason: "transcription_reservation_ipc_disconnected",
          notifyParentBlocked: false,
        }),
        cancel: () => {},
      };
    }
    const safeTimeoutMs =
      Number.isSafeInteger(timeoutMs) && timeoutMs >= 50
        ? timeoutMs
        : DEFAULT_TRANSCRIPTION_RESERVE_TIMEOUT_MS;
    const requestId = `tx-res-${process.pid}-${++transcriptionReserveSeq}`;
    let settled = false;
    let timer = null;
    let resolvePromise;
    const settle = (decision) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingTranscriptionReservations.delete(requestId);
      resolvePromise(decision);
    };
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    pendingTranscriptionReservations.set(requestId, {
      connectionId,
      settle,
    });
    // Intentionally ref'd (do NOT .unref()) while awaiting parent reservation
    // decision so process.channel.unref() cannot let the child exit early.
    timer = setTimeout(() => {
      settle({
        ok: false,
        connection_id: connectionId,
        call_id: null,
        reason: "transcription_reservation_timeout",
        notifyParentBlocked: true,
      });
    }, safeTimeoutMs);
    try {
      process.send({ ...reservePayload, request_id: requestId }, (err) => {
        if (err) {
          settle({
            ok: false,
            connection_id: connectionId,
            call_id: null,
            reason: "transcription_reservation_ipc_send_failed",
            notifyParentBlocked: false,
          });
        }
      });
    } catch {
      settle({
        ok: false,
        connection_id: connectionId,
        call_id: null,
        reason: "transcription_reservation_ipc_disconnected",
        notifyParentBlocked: false,
      });
    }
    return {
      promise,
      cancel: (reason = "transcription_reservation_cancelled") => {
        settle({
          ok: false,
          connection_id: connectionId,
          call_id: null,
          reason,
          notifyParentBlocked: false,
        });
      },
    };
  };
  if (process.env.VOICE_COMPARE_LOCAL_FAKE_MODE === "1") {
    installLocalFakeNetworkRedirect({ report: sendIpc });
  } else {
    installWebSocketEgressGuard({ report: sendIpc });
  }
  try {
    const workerEntry = resolve(process.argv[1]);
    const workerDist = dirname(workerEntry);
    const hostedWebsocketPath = join(
      workerDist,
      "providers/native-voice/hosted-native-websocket.js",
    );
    const loadWorkerModule = createRequire(hostedWebsocketPath);
    const hostedWebsocketModule = loadWorkerModule(hostedWebsocketPath);
    const restore = installUsageObserverOnTransportFactory({
      hostedWebsocketModule,
      report: sendIpc,
      isEgressBlocked: () => providerEgressBlockedReason,
      getProviderBudgetState: () => providerBudgetState,
      requestTranscriptionReservation,
      onProviderFailure: (reason) => {
        if (!providerEgressBlockedReason) {
          providerEgressBlockedReason = reason;
        }
      },
    });
    if (process.connected) {
      const identity = computeDistIdentityFromDisk(workerDist);
      process.send(
        {
          kind: "worker_runtime_identity",
          worker_entry: workerEntry,
          ...identity,
          pid: process.pid,
        },
        () => {},
      );
    }
    process.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.kind === "provider_transcription_reserve_decision") {
        const reqId =
          typeof msg.request_id === "string" ? msg.request_id : null;
        if (!reqId) return;
        const pending = pendingTranscriptionReservations.get(reqId);
        if (!pending) return;
        if (msg.connection_id !== pending.connectionId) return;
        const approved =
          msg.ok === true &&
          typeof msg.call_id === "string" &&
          msg.call_id.length > 0;
        pending.settle({
          ok: approved,
          connection_id: msg.connection_id,
          call_id:
            typeof msg.call_id === "string" && msg.call_id.length > 0
              ? msg.call_id
              : null,
          reason: approved
            ? null
            : typeof msg.reason === "string" && msg.reason
              ? msg.reason
              : "budget_exhausted_before_transcription",
          notifyParentBlocked: false,
        });
        return;
      }
      if (msg.kind === "update_provider_budget_state") {
        providerBudgetState = {
          remaining_usd:
            typeof msg.remaining_usd === "number" &&
            Number.isFinite(msg.remaining_usd)
              ? msg.remaining_usd
              : null,
          stopped: Boolean(msg.stopped),
          stop_reason:
            typeof msg.stop_reason === "string" ? msg.stop_reason : null,
        };
        return;
      }
      if (msg.kind === "set_provider_egress_blocked") {
        if (msg.blocked) {
          providerEgressBlockedReason =
            typeof msg.reason === "string" && msg.reason.trim()
              ? msg.reason.trim()
              : "s7_kill_switch_zero_egress";
          restore.forceCloseAll(providerEgressBlockedReason);
        } else {
          providerEgressBlockedReason = null;
        }
        sendIpc({
          kind: "provider_egress_block_ack",
          blocked: Boolean(providerEgressBlockedReason),
          reason: providerEgressBlockedReason,
        });
        return;
      }
      if (msg.kind === "force_close_provider_connections") {
        const closedCount = restore.forceCloseAll(
          typeof msg.reason === "string" ? msg.reason : "forced_close",
        );
        if (process.connected) {
          process.send(
            {
              kind: "provider_connections_force_closed",
              closed_count: closedCount,
            },
            () => {},
          );
        }
      }
    });
    process.channel.unref();
    process.once("exit", restore);
  } catch {
    // Incompatible worker dist leaves usage events missing, triggering fail-closed stop.
  }
}
