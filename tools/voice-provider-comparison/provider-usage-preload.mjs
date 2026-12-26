import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { hashOpaqueValue } from "./privacy-sanitizer.mjs";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts ONLY sanitized numeric token usage or error codes from an OpenAI
 * Realtime server frame. Never forwards message text, audio, or transcripts.
 */
export function extractOpenAiUsageObservation(frame) {
  if (!isPlainObject(frame)) return null;
  if (
    frame.type === "response.done" &&
    isPlainObject(frame.response) &&
    isPlainObject(frame.response.usage)
  ) {
    const responseId =
      typeof frame.response.id === "string" && frame.response.id.length > 0
        ? frame.response.id
        : null;
    const usage = frame.response.usage;
    const sanitizedUsage = {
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
    return {
      kind: "provider_usage",
      provider: "openai_realtime",
      response_id_sha256: responseId ? hashOpaqueValue(responseId) : null,
      usage: sanitizedUsage,
    };
  }
  if (frame.type === "error" && isPlainObject(frame.error)) {
    return {
      kind: "provider_error",
      provider: "openai_realtime",
      error_code:
        typeof frame.error.code === "string" ? frame.error.code : null,
      error_type:
        typeof frame.error.type === "string" ? frame.error.type : null,
    };
  }
  return null;
}

/**
 * Extracts ONLY sanitized numeric token usage from a Gemini Live server frame.
 * Never forwards text, audio, or transcripts.
 */
export function extractGeminiUsageObservation(frame) {
  if (!isPlainObject(frame) || !isPlainObject(frame.usageMetadata)) {
    return null;
  }
  const usage = frame.usageMetadata;
  const sanitizedUsage = {
    totalTokenCount: usage.totalTokenCount,
    promptTokenCount: usage.promptTokenCount,
    candidatesTokenCount: usage.candidatesTokenCount,
    ...(usage.cachedContentTokenCount !== undefined
      ? { cachedContentTokenCount: usage.cachedContentTokenCount }
      : {}),
    ...(Array.isArray(usage.promptTokensDetails)
      ? {
          promptTokensDetails: usage.promptTokensDetails
            .filter(isPlainObject)
            .map((entry) => ({
              modality:
                typeof entry.modality === "string" ? entry.modality : "UNKNOWN",
              tokenCount: entry.tokenCount,
            })),
        }
      : {}),
    ...(Array.isArray(usage.responseTokensDetails)
      ? {
          responseTokensDetails: usage.responseTokensDetails
            .filter(isPlainObject)
            .map((entry) => ({
              modality:
                typeof entry.modality === "string" ? entry.modality : "UNKNOWN",
              tokenCount: entry.tokenCount,
            })),
        }
      : {}),
  };
  return {
    kind: "provider_usage",
    provider: "gemini_live",
    usage: sanitizedUsage,
  };
}

/**
 * Wraps `createHostedNativeVoiceTransportFactory` so every created transport
 * emits sanitized usage/lifecycle observations without altering wire behavior.
 */
export function installUsageObserverOnTransportFactory({
  hostedWebsocketModule,
  report,
}) {
  const original =
    hostedWebsocketModule.createHostedNativeVoiceTransportFactory;
  if (typeof original !== "function") {
    throw new Error("missing_createHostedNativeVoiceTransportFactory");
  }
  hostedWebsocketModule.createHostedNativeVoiceTransportFactory = function (
    target,
    ...rest
  ) {
    const provider =
      target?.provider === "openai" ? "openai_realtime" : "gemini_live";
    const factory = original.call(this, target, ...rest);
    return (url, headers) => {
      const transport = factory(url, headers);
      transport.addEventListener("open", () => {
        try {
          report({ kind: "provider_connection_open", provider });
        } catch {
          // Never interrupt the call on observer errors.
        }
      });
      transport.addEventListener("close", () => {
        try {
          report({ kind: "provider_connection_close", provider });
        } catch {
          // Never interrupt the call on observer errors.
        }
      });
      transport.addEventListener("message", (event) => {
        if (typeof event?.data !== "string") return;
        try {
          const frame = JSON.parse(event.data);
          const obs =
            provider === "openai_realtime"
              ? extractOpenAiUsageObservation(frame)
              : extractGeminiUsageObservation(frame);
          if (obs) report(obs);
        } catch {
          // Malformed frames are handled by the adapter itself.
        }
      });
      return transport;
    };
  };
  return () => {
    hostedWebsocketModule.createHostedNativeVoiceTransportFactory = original;
  };
}

if (
  typeof process.send === "function" &&
  process.env.VOICE_COMPARE_USAGE_OBSERVE === "1"
) {
  try {
    const workerDist = dirname(resolve(process.argv[1]));
    const hostedWebsocketPath = join(
      workerDist,
      "providers/native-voice/hosted-native-websocket.js",
    );
    const loadWorkerModule = createRequire(hostedWebsocketPath);
    const hostedWebsocketModule = loadWorkerModule(hostedWebsocketPath);
    const restore = installUsageObserverOnTransportFactory({
      hostedWebsocketModule,
      report: (row) => {
        if (process.connected) process.send(row, () => {});
      },
    });
    process.channel.unref();
    process.once("exit", restore);
  } catch {
    // Incompatible worker dist leaves usage events missing, triggering fail-closed stop.
  }
}
