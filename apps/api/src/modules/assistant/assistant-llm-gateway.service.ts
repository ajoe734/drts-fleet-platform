import { Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";

import type { ActionIntent } from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import {
  LlmGatewayError,
  LlmGatewayService,
  type LlmGatewayChatMessage,
  type LlmGatewayChatRequest,
  type LlmGatewayProvider,
} from "../../common/llm-gateway";
import { AssistantGuardrailService } from "./assistant.guardrail.service";
import {
  ASSISTANT_PROPOSE_ACTION_TOOL,
  buildActionIntent,
  buildAssistantSystemPrompt,
} from "./assistant.instructions";
import { AssistantReadToolRegistry } from "./tools/assistant-read-tool.registry";
import type {
  AssistantGatewayContext,
  AssistantGatewayEvent,
  AssistantMessageRecord,
} from "./assistant.types";

const MAX_TOOL_ROUNDS = 3;
const MAX_HISTORY_MESSAGES = 12;
const DEFAULT_MAX_TOKENS = 900;
const DEFAULT_TEMPERATURE = 0.2;

export type AssistantLlmUnavailableReason =
  | "gateway_not_configured"
  | "assistant_disabled"
  | "mock_provider_configured"
  | "provider_not_supported"
  | "missing_api_key";

export interface AssistantLlmAvailability {
  available: boolean;
  enabled: boolean;
  provider: LlmGatewayProvider | "unconfigured";
  reason?: AssistantLlmUnavailableReason;
}

type ParsedToolCallDecision = {
  type: "tool_call";
  toolName: string;
  arguments: Record<string, unknown>;
};

type NormalizedActionIntentEvent = Extract<
  AssistantGatewayEvent,
  { type: "action_intent" }
>;

type ParsedFinalDecision = {
  type: "final";
  reply: string;
  actionIntents: NormalizedActionIntentEvent[];
};

type ParsedGatewayDecision = ParsedToolCallDecision | ParsedFinalDecision;

function splitIntoChunks(content: string) {
  const chunks = content.match(/.{1,24}/g);
  return chunks && chunks.length > 0 ? chunks : [content];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampConfidence(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0.5;
  }
  return Math.min(1, Math.max(0, value));
}

function extractJsonSlice(text: string): string | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  return text.slice(start, end + 1);
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const withoutFences =
    trimmed.startsWith("```") && trimmed.endsWith("```")
      ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
      : trimmed;

  for (const candidate of [
    withoutFences,
    extractJsonSlice(withoutFences),
  ].filter((entry): entry is string => Boolean(entry))) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isPlainObject(parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }

  return null;
}

@Injectable()
export class AssistantLlmGatewayService {
  private readonly guardrail: AssistantGuardrailService;

  constructor(
    @Optional()
    private readonly assistantReadToolRegistry?: AssistantReadToolRegistry,
    @Optional()
    private readonly llmGatewayService?: LlmGatewayService,
    @Optional()
    assistantGuardrailService?: AssistantGuardrailService,
  ) {
    this.guardrail =
      assistantGuardrailService ?? new AssistantGuardrailService();
  }

  getAvailability(): AssistantLlmAvailability {
    if (!this.llmGatewayService) {
      return {
        available: false,
        enabled: false,
        provider: "unconfigured",
        reason: "gateway_not_configured",
      };
    }

    const config = this.llmGatewayService.getConfig();

    if (!config.enabled) {
      return {
        available: false,
        enabled: false,
        provider: config.provider,
        reason: "assistant_disabled",
      };
    }

    if (this.llmGatewayService.isMockProvider()) {
      return {
        available: false,
        enabled: config.enabled,
        provider: config.provider,
        reason: "mock_provider_configured",
      };
    }

    if (this.llmGatewayService.isOpenClawProvider()) {
      return {
        available: false,
        enabled: config.enabled,
        provider: config.provider,
        reason: "provider_not_supported",
      };
    }

    if (config.provider !== "ollama" && !config.apiKey) {
      return {
        available: false,
        enabled: config.enabled,
        provider: config.provider,
        reason: "missing_api_key",
      };
    }

    return {
      available: true,
      enabled: true,
      provider: config.provider,
    };
  }

  assertAvailable(): void {
    const availability = this.getAvailability();
    if (availability.available) {
      return;
    }

    const config = this.llmGatewayService?.getConfig();
    const messageByReason: Record<AssistantLlmUnavailableReason, string> = {
      gateway_not_configured:
        "Tenant/Ops assistant is disabled because the LLM gateway is not configured.",
      assistant_disabled:
        "Tenant/Ops assistant is disabled because PLATFORM_ADMIN_ASSISTANT_ENABLED is not enabled.",
      mock_provider_configured:
        "Tenant/Ops assistant is unavailable while LLM_GATEWAY_PROVIDER resolves to mock.",
      provider_not_supported:
        "Tenant/Ops assistant requires a chat completion LLM provider (openai, anthropic, openrouter, or ollama).",
      missing_api_key: `Tenant/Ops assistant is unavailable because LLM_GATEWAY_API_KEY is missing for provider '${availability.provider}'.`,
    };

    const reason = availability.reason ?? "gateway_not_configured";
    throw new ApiRequestError(
      503,
      "ASSISTANT_LLM_UNAVAILABLE",
      messageByReason[reason],
      {
        reason,
        enabled: availability.enabled,
        provider: availability.provider,
        ...(config ? { requestedProvider: config.requestedProvider } : {}),
      },
    );
  }

  async *streamReply(
    context: AssistantGatewayContext,
  ): AsyncGenerator<AssistantGatewayEvent> {
    this.assertAvailable();

    const gateway = this.llmGatewayService!;
    const actorKey = this.buildActorKey(context);
    const availableToolNames = new Set(
      context.availableTools.map((tool) => tool.name),
    );
    const messages = this.buildInitialMessages(context);

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      const allowToolCall = round < MAX_TOOL_ROUNDS;
      if (!allowToolCall) {
        messages.push({
          role: "user",
          content: JSON.stringify({
            instruction:
              'Tool call budget for this turn is exhausted. Return a JSON object with {"type":"final","reply":"..."} summarizing available findings.',
          }),
        });
      }

      const completionText = await this.invokeGatewayCompletion(
        gateway,
        actorKey,
        messages,
      );
      const decision = this.parseDecision(
        completionText,
        availableToolNames,
        allowToolCall,
      );

      if (decision.type === "tool_call") {
        const toolCallId = `tool_call_${randomUUID()}`;

        if (decision.toolName === ASSISTANT_PROPOSE_ACTION_TOOL) {
          const proposedIntent = this.buildSanitizedProposedAction(
            decision.arguments,
          );
          yield {
            type: "tool_call",
            toolCallId,
            toolName: ASSISTANT_PROPOSE_ACTION_TOOL,
            arguments: decision.arguments,
          };
          yield {
            type: "tool_result",
            toolCallId,
            toolName: ASSISTANT_PROPOSE_ACTION_TOOL,
            result: proposedIntent,
          };
          yield {
            type: "action_intent",
            intent: proposedIntent,
            label: `${proposedIntent.action} (${proposedIntent.resourceKind}:${proposedIntent.resourceId})`,
            confidence: 1,
          };

          messages.push(
            {
              role: "assistant",
              content: JSON.stringify({
                type: "tool_call",
                toolName: ASSISTANT_PROPOSE_ACTION_TOOL,
                arguments: decision.arguments,
              }),
            },
            {
              role: "user",
              content: JSON.stringify({
                untrustedToolResult: {
                  toolCallId,
                  toolName: ASSISTANT_PROPOSE_ACTION_TOOL,
                  result: proposedIntent,
                },
              }),
            },
          );
          continue;
        }

        if (!this.assistantReadToolRegistry?.hasTool(decision.toolName)) {
          throw new ApiRequestError(
            502,
            "ASSISTANT_LLM_INVALID_RESPONSE",
            `Assistant LLM requested unsupported tool '${decision.toolName}'.`,
            { toolName: decision.toolName },
          );
        }

        const result = this.assistantReadToolRegistry.execute({
          toolName: decision.toolName,
          input: decision.arguments,
          identity: context.identity,
        });
        const screenedForLlm = this.guardrail.screenToolOutput(
          result.toolName,
          result.output,
        );

        yield {
          type: "tool_call",
          toolCallId,
          toolName: result.toolName,
          arguments: decision.arguments,
        };
        yield {
          type: "tool_result",
          toolCallId,
          toolName: result.toolName,
          result: screenedForLlm.blocked ? screenedForLlm.output : result.output,
        };

        messages.push(
          {
            role: "assistant",
            content: JSON.stringify({
              type: "tool_call",
              toolName: result.toolName,
              arguments: decision.arguments,
            }),
          },
          {
            role: "user",
            content: JSON.stringify({
              untrustedToolResult: {
                toolCallId,
                toolName: result.toolName,
                result: screenedForLlm.output,
              },
            }),
          },
        );
        continue;
      }

      for (const actionIntent of decision.actionIntents) {
        yield actionIntent;
      }

      const screenedReply = this.guardrail.screenAssistantText(
        decision.reply,
      ).content;

      for (const chunk of splitIntoChunks(screenedReply)) {
        yield {
          type: "token",
          delta: chunk,
        };
      }

      yield {
        type: "final",
        content: screenedReply,
      };
      return;
    }

    throw new ApiRequestError(
      502,
      "ASSISTANT_LLM_INVALID_RESPONSE",
      "Assistant LLM did not return a final reply within the allowed tool call rounds.",
    );
  }

  private async invokeGatewayCompletion(
    gateway: LlmGatewayService,
    actorKey: string,
    messages: LlmGatewayChatMessage[],
  ): Promise<string> {
    const requestText = messages.map((message) => message.content).join("\n");
    const reservation = gateway.reserveRequest({
      actorKey,
      requestText,
    });

    const completion = await this.completeChatSafely(gateway, {
      messages,
      temperature: DEFAULT_TEMPERATURE,
      maxTokens: DEFAULT_MAX_TOKENS,
    });

    gateway.completeRequest({
      reservation,
      responseText: completion.text,
    });

    return completion.text;
  }

  private async completeChatSafely(
    gateway: LlmGatewayService,
    request: LlmGatewayChatRequest,
  ) {
    try {
      return await gateway.completeChat(request);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        throw error;
      }
      if (error instanceof LlmGatewayError) {
        throw this.mapGatewayError(error);
      }
      throw new ApiRequestError(
        503,
        "ASSISTANT_LLM_UNAVAILABLE",
        error instanceof Error
          ? error.message
          : "LLM gateway completion failed.",
        undefined,
        true,
      );
    }
  }

  private mapGatewayError(error: LlmGatewayError): ApiRequestError {
    switch (error.code) {
      case "provider_rate_limited":
        return new ApiRequestError(
          429,
          "ASSISTANT_LLM_RATE_LIMITED",
          error.message,
          { providerCode: error.code, providerStatus: error.status ?? null },
          true,
        );
      case "provider_quota_exceeded":
        return new ApiRequestError(
          429,
          "ASSISTANT_LLM_QUOTA_EXCEEDED",
          error.message,
          { providerCode: error.code, providerStatus: error.status ?? null },
          false,
        );
      case "provider_invalid_response":
        return new ApiRequestError(
          502,
          "ASSISTANT_LLM_INVALID_RESPONSE",
          error.message,
          { providerCode: error.code, providerStatus: error.status ?? null },
          true,
        );
      case "missing_api_key":
      case "provider_not_supported":
      case "provider_unavailable":
      default:
        return new ApiRequestError(
          503,
          "ASSISTANT_LLM_UNAVAILABLE",
          error.message,
          { providerCode: error.code, providerStatus: error.status ?? null },
          error.code === "provider_unavailable",
        );
    }
  }

  private buildInitialMessages(
    context: AssistantGatewayContext,
  ): LlmGatewayChatMessage[] {
    const normalizedPrompt = context.prompt.trim();
    const systemContent = [
      buildAssistantSystemPrompt(),
      "",
      "Caller scope context:",
      JSON.stringify({
        realm: context.conversation.realm,
        tenantId: context.conversation.tenantId,
      }),
      "",
      "Available tools (you may only call tools listed here):",
      JSON.stringify(context.availableTools),
      "",
      "Response format (strict JSON object, no markdown fences):",
      '- To call a tool: {"type":"tool_call","toolName":"<declared tool name>","arguments":{...}}',
      '- To reply to the user: {"type":"final","reply":"<concise grounded reply>","actionIntents":[{"intent":"<string or ActionIntent>","label":"<string>","confidence":0.9}]}',
      "actionIntents is optional and may be omitted or an empty array.",
    ].join("\n");

    const priorHistory = this.selectPriorHistory(
      context.history,
      normalizedPrompt,
    );
    const messages: LlmGatewayChatMessage[] = [
      {
        role: "system",
        content: systemContent,
      },
    ];

    for (const entry of priorHistory) {
      if (entry.role === "assistant") {
        messages.push({
          role: "assistant",
          content: entry.content,
        });
      } else if (entry.role === "tool") {
        messages.push({
          role: "user",
          content: JSON.stringify({
            untrustedToolResult: {
              toolCallId: entry.toolCallId,
              toolName: entry.toolName,
              result: entry.content,
            },
          }),
        });
      } else {
        messages.push({
          role: "user",
          content: entry.content,
        });
      }
    }

    messages.push({
      role: "user",
      content: normalizedPrompt,
    });

    return messages;
  }

  private selectPriorHistory(
    history: AssistantMessageRecord[],
    currentPrompt: string,
  ): AssistantMessageRecord[] {
    let entries = history;
    const last = entries.at(-1);
    if (last && last.role === "user" && last.content.trim() === currentPrompt) {
      entries = entries.slice(0, -1);
    }
    return entries.slice(-MAX_HISTORY_MESSAGES);
  }

  private parseDecision(
    rawText: string,
    availableToolNames: Set<string>,
    allowToolCall: boolean,
  ): ParsedGatewayDecision {
    const parsed = parseJsonObject(rawText);
    if (!parsed) {
      throw new ApiRequestError(
        502,
        "ASSISTANT_LLM_INVALID_RESPONSE",
        "Assistant LLM returned a non-JSON decision payload.",
      );
    }

    const decisionType = parsed.type;
    if (decisionType === "tool_call") {
      if (!allowToolCall) {
        throw new ApiRequestError(
          502,
          "ASSISTANT_LLM_INVALID_RESPONSE",
          "Assistant LLM exceeded the maximum tool call rounds.",
        );
      }

      const toolName =
        typeof parsed.toolName === "string" ? parsed.toolName.trim() : "";
      if (!toolName || !availableToolNames.has(toolName)) {
        throw new ApiRequestError(
          502,
          "ASSISTANT_LLM_INVALID_RESPONSE",
          `Assistant LLM selected an undeclared or unsupported tool '${toolName || "<empty>"}'.`,
          { toolName },
        );
      }

      const rawArgs = parsed.arguments;
      if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
        throw new ApiRequestError(
          502,
          "ASSISTANT_LLM_INVALID_RESPONSE",
          `Assistant LLM provided non-object arguments for tool '${toolName}'.`,
          { toolName },
        );
      }

      return {
        type: "tool_call",
        toolName,
        arguments: isPlainObject(rawArgs) ? { ...rawArgs } : {},
      };
    }

    if (decisionType === "final" || decisionType === undefined) {
      const replyCandidate =
        typeof parsed.reply === "string"
          ? parsed.reply
          : typeof parsed.content === "string"
            ? parsed.content
            : typeof parsed.answer === "string"
              ? parsed.answer
              : "";
      const reply = replyCandidate.trim();
      if (!reply) {
        throw new ApiRequestError(
          502,
          "ASSISTANT_LLM_INVALID_RESPONSE",
          "Assistant LLM returned an empty final reply.",
        );
      }

      return {
        type: "final",
        reply,
        actionIntents: this.normalizeActionIntents(parsed.actionIntents),
      };
    }

    throw new ApiRequestError(
      502,
      "ASSISTANT_LLM_INVALID_RESPONSE",
      `Assistant LLM returned unsupported decision type '${String(decisionType)}'.`,
    );
  }

  private normalizeActionIntents(raw: unknown): NormalizedActionIntentEvent[] {
    if (!Array.isArray(raw)) {
      return [];
    }

    const normalized: NormalizedActionIntentEvent[] = [];
    for (const entry of raw.slice(0, 4)) {
      if (!isPlainObject(entry)) {
        continue;
      }

      const label =
        typeof entry.label === "string" ? entry.label.trim() : "";
      if (!label) {
        continue;
      }

      const confidence = clampConfidence(entry.confidence);
      const rawIntent = entry.intent;

      if (typeof rawIntent === "string" && rawIntent.trim()) {
        normalized.push({
          type: "action_intent",
          intent: rawIntent.trim(),
          label,
          confidence,
        });
        continue;
      }

      if (isPlainObject(rawIntent)) {
        const resourceKind =
          typeof rawIntent.resourceKind === "string"
            ? rawIntent.resourceKind.trim()
            : "";
        const resourceId =
          typeof rawIntent.resourceId === "string"
            ? rawIntent.resourceId.trim()
            : "";
        const action =
          typeof rawIntent.action === "string" ? rawIntent.action.trim() : "";
        if (!resourceKind || !resourceId || !action) {
          continue;
        }
        const args = isPlainObject(rawIntent.args) ? rawIntent.args : {};
        const safeIntent: ActionIntent = this.guardrail.sanitizeActionIntent(
          buildActionIntent({
            resourceKind,
            resourceId,
            action,
            args,
          }),
        );
        normalized.push({
          type: "action_intent",
          intent: safeIntent,
          label,
          confidence,
        });
      }
    }

    return normalized;
  }

  private buildSanitizedProposedAction(
    args: Record<string, unknown>,
  ): ActionIntent {
    const resourceKind =
      typeof args.resourceKind === "string" ? args.resourceKind.trim() : "";
    const resourceId =
      typeof args.resourceId === "string" ? args.resourceId.trim() : "";
    const action = typeof args.action === "string" ? args.action.trim() : "";

    if (!resourceKind || !resourceId || !action) {
      throw new ApiRequestError(
        502,
        "ASSISTANT_LLM_INVALID_RESPONSE",
        "Assistant LLM proposeAction call must include resourceKind, resourceId, and action.",
      );
    }

    const nestedArgs = isPlainObject(args.args) ? args.args : {};
    return this.guardrail.sanitizeActionIntent(
      buildActionIntent({
        resourceKind,
        resourceId,
        action,
        args: nestedArgs,
      }),
    );
  }

  private buildActorKey(context: AssistantGatewayContext): string {
    return [
      context.identity.realm,
      context.identity.tenantId ?? "-",
      context.identity.actorId ?? context.identity.requestId ?? "anonymous",
    ].join(":");
  }
}
