"use client";

import type { ActionIntent, UiHealthEnvelope } from "@drts/contracts";
import { resolveRuntimeHealth, type RuntimeHealthStatus } from "@drts/ui-web";
import { DEFAULT_OPS_ACTOR_ID, getOpsClient } from "../../lib/api-client";
import { getRuntimeApiBaseUrl } from "../../lib/runtime-config";

export const UNVERIFIED_HEALTH_IMPACT = "health_not_yet_checked";

export type AssistantAvailabilityResult =
  | {
      available: true;
      toolNames: string[];
    }
  | {
      available: false;
      reason: string;
    };

export type AssistantHealthProbeResult = {
  runtimeStatus: RuntimeHealthStatus;
  envelope: UiHealthEnvelope;
};

export type AssistantSseEventType =
  | "token"
  | "tool_call"
  | "tool_result"
  | "action_intent"
  | "final"
  | "error";

export type AssistantSseEnvelope<T = Record<string, unknown>> = {
  eventId: string;
  conversationId: string;
  messageId: string | null;
  type: AssistantSseEventType;
  createdAt: string;
  data: T;
};

type AssistantRuntimeDefinitionResponse = {
  enabled?: boolean;
  systemPrompt?: string;
  tools?: Array<{ name?: string }>;
};

type HealthBody = {
  service?: unknown;
  status?: unknown;
  mode?: unknown;
  execution_mode?: unknown;
  timestamp?: unknown;
  lastCheckedAt?: unknown;
};

function normalizeTimestamp(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return "";
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? value : "";
}

export function isUnverifiedHealthEnvelope(
  health: UiHealthEnvelope | null | undefined,
): boolean {
  if (!health) {
    return true;
  }
  return (
    health.lastCheckedAt === "" &&
    health.degradedServices.some(
      (entry) => entry.impact === UNVERIFIED_HEALTH_IMPACT,
    )
  );
}

export function mapApiHealthToEnvelope(
  body: HealthBody | null,
  responseOk: boolean,
): AssistantHealthProbeResult {
  const runtimeStatus = resolveRuntimeHealth({
    status: body?.status,
    responseOk,
  });
  const service =
    typeof body?.service === "string" && body.service.trim().length > 0
      ? body.service.trim()
      : "api";
  const lastCheckedAt = normalizeTimestamp(
    body?.timestamp ?? body?.lastCheckedAt,
  );
  const modeDetail =
    typeof body?.mode === "string" && body.mode.trim().length > 0
      ? body.mode.trim()
      : typeof body?.execution_mode === "string" &&
          body.execution_mode.trim().length > 0
        ? body.execution_mode.trim()
        : undefined;

  if (runtimeStatus === "healthy") {
    return {
      runtimeStatus,
      envelope: {
        status: "healthy",
        degradedServices: [],
        lastCheckedAt,
      },
    };
  }

  if (runtimeStatus === "down") {
    return {
      runtimeStatus,
      envelope: {
        status: "down",
        degradedServices: [
          {
            service,
            impact: modeDetail ?? "api_health_down",
            severity: "critical",
          },
        ],
        lastCheckedAt,
      },
    };
  }

  return {
    runtimeStatus,
    envelope: {
      status: "degraded",
      degradedServices: [
        {
          service,
          impact: modeDetail ?? `api_health_${runtimeStatus}`,
          severity: "warning",
        },
      ],
      lastCheckedAt,
    },
  };
}

export async function probeOpsAssistantHealth(
  apiBaseUrl: string = getRuntimeApiBaseUrl(),
  signal?: AbortSignal,
): Promise<AssistantHealthProbeResult> {
  const normalizedBase = apiBaseUrl.replace(/\/$/, "");
  try {
    const response = await fetch(`${normalizedBase}/health`, {
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    const body = (await response.json().catch(() => null)) as HealthBody | null;
    return mapApiHealthToEnvelope(body, response.ok);
  } catch {
    return mapApiHealthToEnvelope(null, false);
  }
}

export async function probeOpsAssistantAvailability(
  signal?: AbortSignal,
): Promise<AssistantAvailabilityResult> {
  try {
    const definition = await getOpsClient().get<AssistantRuntimeDefinitionResponse>(
      "/api/assistant/tools/runtime-definition",
      signal ? { signal } : undefined,
    );
    if (
      !definition ||
      typeof definition !== "object" ||
      definition.enabled === false ||
      !Array.isArray(definition.tools)
    ) {
      return {
        available: false,
        reason: "assistant_runtime_disabled",
      };
    }

    const toolNames = definition.tools
      .map((tool) => (typeof tool?.name === "string" ? tool.name.trim() : ""))
      .filter((name) => name.length > 0);

    return {
      available: true,
      toolNames,
    };
  } catch (error) {
    return {
      available: false,
      reason:
        error instanceof Error && error.message
          ? error.message
          : "assistant_runtime_unavailable",
    };
  }
}

export function resolveAssistantEndpointUrl(
  path: string,
  apiBaseUrl: string = getRuntimeApiBaseUrl(),
): string {
  const base = apiBaseUrl.replace(/\/$/, "");
  if (base.startsWith("/control-plane-proxy")) {
    const rewritten = path.replace(/^\/api(?=\/|$)/, "") || "/";
    return `${base}${rewritten}`;
  }
  return `${base}${path}`;
}

export function buildAssistantStreamHeaders(
  apiBaseUrl: string = getRuntimeApiBaseUrl(),
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (!apiBaseUrl.startsWith("/control-plane-proxy")) {
    headers["x-actor-type"] = "ops_user";
    headers["x-actor-id"] = DEFAULT_OPS_ACTOR_ID;
    headers["x-realm"] = "ops";
  }
  return headers;
}

export function parseSseBuffer(buffer: string): {
  events: AssistantSseEnvelope[];
  remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const events: AssistantSseEnvelope[] = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) {
      continue;
    }
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    const rawData = dataLines.join("\n");
    try {
      const parsed = JSON.parse(rawData) as Partial<AssistantSseEnvelope>;
      const type = (parsed.type ?? eventName) as AssistantSseEventType;
      if (!type) {
        continue;
      }
      events.push({
        eventId: typeof parsed.eventId === "string" ? parsed.eventId : "",
        conversationId:
          typeof parsed.conversationId === "string"
            ? parsed.conversationId
            : "",
        messageId:
          typeof parsed.messageId === "string" ? parsed.messageId : null,
        type,
        createdAt:
          typeof parsed.createdAt === "string" ? parsed.createdAt : "",
        data:
          parsed.data && typeof parsed.data === "object"
            ? (parsed.data as Record<string, unknown>)
            : {},
      });
    } catch {
      // Ignore malformed frames without crashing the stream reader.
    }
  }

  return { events, remainder };
}

export function isStructuredActionIntent(value: unknown): value is ActionIntent {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.resourceKind === "string" &&
    candidate.resourceKind.length > 0 &&
    typeof candidate.resourceId === "string" &&
    candidate.resourceId.length > 0 &&
    typeof candidate.action === "string" &&
    candidate.action.length > 0
  );
}

export async function ensureAssistantConversation(
  existingConversationId: string | null,
  title: string,
  signal?: AbortSignal,
): Promise<string> {
  if (existingConversationId) {
    return existingConversationId;
  }
  const response = await getOpsClient().post<{
    conversation?: { conversationId?: string };
  }>("/api/assistant/conversations", {
    body: { title },
    ...(signal ? { signal } : {}),
  });
  const conversationId = response?.conversation?.conversationId?.trim();
  if (!conversationId) {
    throw new Error("Assistant API did not return a conversationId.");
  }
  return conversationId;
}

export type StreamAssistantTurnResult = {
  content: string;
  toolNames: string[];
  structuredActionIntent: ActionIntent | null;
  errorMessage: string | null;
};

export async function streamAssistantConversationTurn(options: {
  conversationId: string;
  content: string;
  signal?: AbortSignal;
  onToken?: (accumulatedText: string, delta: string) => void;
  onToolCall?: (toolName: string) => void;
  onActionIntent?: (intent: ActionIntent) => void;
}): Promise<StreamAssistantTurnResult> {
  const apiBaseUrl = getRuntimeApiBaseUrl();
  const url = resolveAssistantEndpointUrl(
    `/api/assistant/conversations/${encodeURIComponent(options.conversationId)}/messages`,
    apiBaseUrl,
  );
  const response = await fetch(url, {
    method: "POST",
    headers: buildAssistantStreamHeaders(apiBaseUrl),
    body: JSON.stringify({ content: options.content }),
    cache: "no-store",
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!response.ok) {
    let errorDetail = `HTTP ${response.status}`;
    try {
      const payload = (await response.json()) as {
        error?: { message?: string };
        message?: string;
      };
      const message = payload?.error?.message ?? payload?.message;
      if (typeof message === "string" && message.trim().length > 0) {
        errorDetail = message.trim();
      }
    } catch {
      // Keep HTTP status fallback.
    }
    throw new Error(errorDetail);
  }

  let accumulated = "";
  let finalContent: string | null = null;
  let errorMessage: string | null = null;
  const toolNames: string[] = [];
  let structuredActionIntent: ActionIntent | null = null;

  const handleEvents = (events: AssistantSseEnvelope[]) => {
    for (const event of events) {
      if (event.type === "token") {
        const delta =
          typeof event.data.delta === "string" ? event.data.delta : "";
        if (delta) {
          accumulated += delta;
          options.onToken?.(accumulated, delta);
        }
      } else if (event.type === "tool_call") {
        const toolName =
          typeof event.data.toolName === "string" ? event.data.toolName : "";
        if (toolName) {
          if (!toolNames.includes(toolName)) {
            toolNames.push(toolName);
          }
          options.onToolCall?.(toolName);
        }
      } else if (event.type === "action_intent") {
        if (isStructuredActionIntent(event.data.intent)) {
          structuredActionIntent = event.data.intent;
          options.onActionIntent?.(event.data.intent);
        }
      } else if (event.type === "final") {
        if (typeof event.data.content === "string") {
          finalContent = event.data.content;
        }
      } else if (event.type === "error") {
        const msg =
          typeof event.data.message === "string" && event.data.message.trim()
            ? event.data.message.trim()
            : "Unknown assistant stream error";
        errorMessage = msg;
      }
    }
  };

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseBuffer(buffer);
      buffer = parsed.remainder;
      handleEvents(parsed.events);
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const parsed = parseSseBuffer(`${buffer}\n\n`);
      handleEvents(parsed.events);
    }
  } else {
    const payload = await response.text();
    const parsed = parseSseBuffer(`${payload}\n\n`);
    handleEvents(parsed.events);
  }

  return {
    content: finalContent ?? accumulated,
    toolNames,
    structuredActionIntent,
    errorMessage,
  };
}
