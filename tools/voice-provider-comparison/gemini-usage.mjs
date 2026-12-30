// Shared by the WebSocket observer and the meter. Only known fields cross IPC.
// See gemini-usage.md for the two documented totals and the admission rules.
const COUNTS = [
  "totalTokenCount",
  "promptTokenCount",
  "responseTokenCount",
  "candidatesTokenCount",
  "thoughtsTokenCount",
  "toolUsePromptTokenCount",
  "cachedContentTokenCount",
];
const DETAILS = [
  "promptTokensDetails",
  "responseTokensDetails",
  "candidatesTokensDetails",
  "cacheTokensDetails",
  "toolUsePromptTokensDetails",
];
const MODALITIES = new Set([
  "TEXT",
  "AUDIO",
  "VIDEO",
  "IMAGE",
  "DOCUMENT",
  "MODALITY_UNSPECIFIED",
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Preserve an invalid JSON value's type without passing any of its contents
// through IPC. Filtering malformed entries would change both validity and index.
function typePlaceholder(value) {
  if (typeof value === "number") return 0;
  if (typeof value === "string") return "";
  if (typeof value === "boolean") return false;
  if (Array.isArray(value)) return [];
  if (isObject(value)) return {};
  return null;
}

function projectCount(value) {
  return typeof value === "number" ? value : typePlaceholder(value);
}

function projectDetail(entry) {
  if (!isObject(entry)) return typePlaceholder(entry);
  const result = {};
  if (Object.hasOwn(entry, "tokenCount"))
    result.tokenCount = projectCount(entry.tokenCount);
  if (Object.hasOwn(entry, "modality")) {
    const modality =
      typeof entry.modality === "string" ? entry.modality.toUpperCase() : null;
    result.modality = MODALITIES.has(modality)
      ? modality
      : typePlaceholder(entry.modality);
  }
  return result;
}

export function projectGeminiUsage(raw) {
  if (!isObject(raw)) return typePlaceholder(raw);
  const result = {};
  for (const key of COUNTS) {
    if (Object.hasOwn(raw, key)) result[key] = projectCount(raw[key]);
  }
  for (const key of DETAILS) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    result[key] = Array.isArray(value)
      ? value.map(projectDetail)
      : typePlaceholder(value);
  }
  return result;
}

function describeValue(value) {
  const type =
    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return { present: true, type };
}

function describeField(object, key) {
  if (!Object.hasOwn(object, key)) return { present: false };
  const value = object[key];
  return {
    ...describeValue(value),
    ...((key === "tokenCount" || COUNTS.includes(key)) && Number.isFinite(value)
      ? { value }
      : {}),
  };
}

// Rebuild from fixed keys even for direct callers that bypass the preload.
function describeReceipt(raw) {
  const fields = { usageMetadata: describeValue(raw) };
  const data = isObject(raw) ? raw : {};
  for (const key of COUNTS) fields[key] = describeField(data, key);
  for (const key of DETAILS) {
    fields[key] = describeField(data, key);
    if (Array.isArray(data[key])) {
      fields[key].entries = data[key].map((entry) => ({
        ...describeValue(entry),
        ...(isObject(entry)
          ? {
              modality: describeField(entry, "modality"),
              tokenCount: describeField(entry, "tokenCount"),
            }
          : {}),
      }));
    }
  }
  return fields;
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function inspectGeminiUsage(raw) {
  function reject(check, field, index) {
    return {
      usage: null,
      rejection: {
        failed_check: check,
        field,
        ...(index !== undefined ? { index } : {}),
        provider_cause: "unknown",
        fields: describeReceipt(raw),
      },
    };
  }
  if (!isObject(raw)) return reject("expected_object", "usageMetadata");
  for (const key of COUNTS) {
    if (Object.hasOwn(raw, key) && !isCount(raw[key])) {
      return reject("expected_nonnegative_integer", key);
    }
  }
  const {
    promptTokenCount: prompt,
    responseTokenCount: response,
    candidatesTokenCount: candidates,
    totalTokenCount: total,
  } = raw;
  if (total === 0) return reject("expected_positive_total", "totalTokenCount");
  if (
    response !== undefined &&
    candidates !== undefined &&
    response !== candidates
  ) {
    return reject("conflicting_output_counts", "candidatesTokenCount");
  }
  const output = response ?? candidates;
  if (total === undefined && (prompt === undefined || output === undefined)) {
    return reject("insufficient_counts", "totalTokenCount");
  }

  const details = {};
  for (const key of DETAILS) {
    const counts = { sum: 0, text: 0, audio: 0 };
    details[key] = counts;
    if (!Object.hasOwn(raw, key)) continue;
    if (!Array.isArray(raw[key])) return reject("expected_array", key);
    for (const [index, entry] of raw[key].entries()) {
      if (!isObject(entry)) return reject("expected_detail_object", key, index);
      if (
        !Object.hasOwn(entry, "tokenCount") &&
        !Object.hasOwn(entry, "modality")
      ) {
        return reject("empty_detail", key, index);
      }
      const modality =
        typeof entry.modality === "string"
          ? entry.modality.toUpperCase()
          : null;
      if (Object.hasOwn(entry, "modality") && !MODALITIES.has(modality)) {
        return reject("invalid_modality", key, index);
      }
      // Optional detail counts cannot earn a text discount. The enclosing
      // aggregate still covers the entire amount, including any remainder.
      if (!Object.hasOwn(entry, "tokenCount")) continue;
      if (!isCount(entry.tokenCount))
        return reject("invalid_token_count", key, index);
      counts.sum += entry.tokenCount;
      if (modality === "TEXT") counts.text += entry.tokenCount;
      if (modality === "AUDIO") counts.audio += entry.tokenCount;
    }
  }

  const thoughts = raw.thoughtsTokenCount ?? 0;
  const tools = raw.toolUsePromptTokenCount ?? 0;
  const extras = thoughts + tools;
  const cached = raw.cachedContentTokenCount ?? 0;
  if (
    raw.toolUsePromptTokensDetails?.length &&
    raw.toolUsePromptTokenCount === undefined
  ) {
    return reject("missing_tool_count", "toolUsePromptTokenCount");
  }
  if (details.toolUsePromptTokensDetails.sum > tools) {
    return reject("details_exceed_count", "toolUsePromptTokensDetails");
  }
  if (
    raw.cachedContentTokenCount !== undefined &&
    details.cacheTokensDetails.sum > cached
  ) {
    return reject("details_exceed_count", "cacheTokensDetails");
  }
  const out = raw.responseTokensDetails
    ? details.responseTokensDetails
    : details.candidatesTokensDetails;
  if (
    raw.responseTokensDetails &&
    raw.candidatesTokensDetails &&
    (out.sum !== details.candidatesTokensDetails.sum ||
      out.text !== details.candidatesTokensDetails.text ||
      out.audio !== details.candidatesTokensDetails.audio)
  ) {
    return reject("conflicting_output_details", "candidatesTokensDetails");
  }

  // Live defines total as prompt + response. The SDK also documents a
  // total inclusive of thoughts and tools. Never accept a partial overlap.
  const input = prompt ?? 0;
  const base = input + (output ?? 0);
  let billedTotal = total ?? base + extras;
  if (base > billedTotal) {
    return reject("prompt_plus_response_exceeds_total", "totalTokenCount");
  }
  const partial = prompt === undefined || output === undefined;
  if (
    total !== undefined &&
    candidates === undefined &&
    (partial || total === base)
  ) {
    billedTotal += extras;
  }
  if (!isCount(billedTotal) || billedTotal === 0) {
    return reject("expected_positive_total", "totalTokenCount");
  }
  if (base + extras > billedTotal) {
    return reject("inconsistent_extra_counts", "totalTokenCount");
  }

  const available = billedTotal - extras;
  const reportedOutput = output ?? available - input;
  if (out.sum > reportedOutput) {
    return reject(
      "details_exceed_count",
      raw.responseTokensDetails
        ? "responseTokensDetails"
        : "candidatesTokensDetails",
    );
  }
  const inputLimit = prompt ?? available - (output ?? out.sum);
  if (cached > inputLimit)
    return reject("cache_exceeds_prompt", "cachedContentTokenCount");
  if (details.promptTokensDetails.sum > inputLimit)
    return reject("details_exceed_count", "promptTokensDetails");
  if (details.cacheTokensDetails.sum > inputLimit)
    return reject("details_exceed_count", "cacheTokensDetails");

  // With no prompt aggregate, charge the whole envelope at audio output
  // rates. Otherwise apply caching to text first (smallest possible saving).
  const textIn = prompt === undefined ? 0 : details.promptTokensDetails.text;
  const cachedText = Math.min(cached, textIn);
  const audioIn = raw.promptTokensDetails
    ? details.promptTokensDetails.audio
    : input;
  const cachedAudio =
    prompt === undefined ? 0 : Math.min(cached - cachedText, audioIn);
  const textOut = prompt === undefined ? 0 : out.text;
  return {
    usage: {
      total_tokens: billedTotal,
      input_tokens: input,
      output_tokens: billedTotal - input,
      reported_output_tokens: reportedOutput,
      thoughts_tokens: thoughts,
      tool_use_prompt_tokens: tools,
      unattributed_tokens: available - input - reportedOutput,
      uncached_audio_input_tokens: input - textIn - cachedAudio,
      cached_audio_input_tokens: cachedAudio,
      uncached_text_input_tokens: textIn - cachedText,
      cached_text_input_tokens: cachedText,
      audio_output_tokens: billedTotal - input - textOut,
      text_output_tokens: textOut,
      breakdown_available:
        prompt !== undefined && Array.isArray(raw.promptTokensDetails),
    },
  };
}
