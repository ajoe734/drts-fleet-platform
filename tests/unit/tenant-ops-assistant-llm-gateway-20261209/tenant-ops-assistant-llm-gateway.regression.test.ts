import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { LlmGatewayService } from "../../../apps/api/src/common/llm-gateway";
import { AssistantGuardrailService } from "../../../apps/api/src/modules/assistant/assistant.guardrail.service";
import { AssistantLlmGatewayService } from "../../../apps/api/src/modules/assistant/assistant-llm-gateway.service";
import { AssistantService } from "../../../apps/api/src/modules/assistant/assistant.service";
import type { AssistantStreamEnvelope } from "../../../apps/api/src/modules/assistant/assistant.types";
import { AssistantReadToolRegistry } from "../../../apps/api/src/modules/assistant/tools/assistant-read-tool.registry";

function createIdentity(
  overrides: Partial<BootstrapRequestIdentity> = {},
): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "tenant_admin",
    actorId: "tenant-admin-001",
    realm: "tenant",
    tenantId: "tenant-a",
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    roleFamilies: ["tenant"],
    roles: ["tenant_admin"],
    scopes: ["assistant:write", "dispatch:read", "owned:read", "tenant:read"],
    requestId: "req-regression-001",
    ...overrides,
  };
}

function createOpenAiJsonResponse(content: string) {
  return new Response(
    JSON.stringify({
      model: "gpt-4.1-mini",
      choices: [
        {
          message: {
            content,
          },
        },
      ],
      usage: {
        prompt_tokens: 40,
        completion_tokens: 20,
        total_tokens: 60,
      },
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
      },
    },
  );
}

function createRealReadToolRegistry() {
  const orders = [
    {
      orderId: "order-tenant-a-001",
      orderNo: "ORD-A-001",
      tenantId: "tenant-a",
      partnerId: null,
      partnerProgramId: null,
      partnerEntrySlug: null,
      status: "ready_for_dispatch",
      passenger: {
        passengerId: "pax-a-1",
        name: "王小美",
        phone: "0911222333",
      },
      notes: "Regular corporate pickup",
    },
    {
      orderId: "order-tenant-b-999",
      orderNo: "ORD-B-999",
      tenantId: "tenant-b",
      partnerId: null,
      partnerProgramId: null,
      partnerEntrySlug: null,
      status: "ready_for_dispatch",
      passenger: {
        passengerId: "pax-b-1",
        name: "陳大明",
        phone: "0988777666",
      },
      notes: "Other tenant secret order",
    },
  ];
  const dispatchJobs = [
    {
      dispatchJobId: "job-tenant-a-001",
      orderId: "order-tenant-a-001",
      status: "pending",
    },
    {
      dispatchJobId: "job-tenant-b-999",
      orderId: "order-tenant-b-999",
      status: "pending",
    },
  ];

  const ownedMobilityService = {
    listOrders: () => orders,
    listDispatchJobs: () => dispatchJobs,
    getOrder: (orderId: string) => {
      const order = orders.find((candidate) => candidate.orderId === orderId);
      if (!order) {
        throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.", {
          orderId,
        });
      }
      return order;
    },
  };
  const complaintService = {
    getComplaintCase: () => {
      throw new ApiRequestError(
        404,
        "COMPLAINT_CASE_NOT_FOUND",
        "Complaint case not found.",
      );
    },
    getComplaintTimeline: () => [],
    getComplaintExportView: () => ({}),
  };

  return new AssistantReadToolRegistry(
    ownedMobilityService as never,
    complaintService as never,
  );
}

describe("TENANT-OPS-ASSISTANT-REAL-LLM-GATEWAY-20261209 regression (base origin/dev 4f2bae1be87d5a7aac64e8a7a7e8983dfe5b22a5)", () => {
  it("fails closed with 503 ASSISTANT_LLM_UNAVAILABLE when LLM gateway is unconfigured or mock instead of emitting fixed template replies", async () => {
    const registry = createRealReadToolRegistry();
    const executeSpy = vi.spyOn(registry, "execute");
    const guardrail = new AssistantGuardrailService();
    const unconfiguredGateway = new LlmGatewayService({ env: {} });
    const assistantGateway = new AssistantLlmGatewayService(
      registry,
      unconfiguredGateway as never,
      guardrail as never,
    );
    const service = new AssistantService(guardrail, assistantGateway, registry);
    const identity = createIdentity();
    const { conversation } = service.createConversation(
      { title: "Disabled assistant check" },
      identity,
    );

    const emitted: AssistantStreamEnvelope[] = [];
    await expect(
      service.streamConversationMessage(
        conversation.conversationId,
        { content: "dispatch status please" },
        identity,
        {
          emit(event) {
            emitted.push(event);
          },
        },
      ),
    ).rejects.toMatchObject({
      code: "ASSISTANT_LLM_UNAVAILABLE",
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
    expect(
      service.getConversationMessages(conversation.conversationId, identity),
    ).toHaveLength(0);
  });

  it("routes replies and model-driven tool calls through common/llm-gateway instead of keyword matching", async () => {
    const registry = createRealReadToolRegistry();
    const guardrail = new AssistantGuardrailService();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        createOpenAiJsonResponse(
          JSON.stringify({
            type: "tool_call",
            toolName: "list_dispatch_jobs",
            arguments: {},
          }),
        ),
      )
      .mockResolvedValueOnce(
        createOpenAiJsonResponse(
          JSON.stringify({
            type: "final",
            reply:
              "You currently have 1 pending job (job-tenant-a-001) for order-tenant-a-001.",
            actionIntents: [
              {
                intent: "open_dispatch_console",
                label: "Open dispatch console",
                confidence: 0.91,
              },
            ],
          }),
        ),
      );
    const llmGateway = new LlmGatewayService({
      env: {
        NODE_ENV: "production",
        PLATFORM_ADMIN_ASSISTANT_ENABLED: "true",
        LLM_GATEWAY_PROVIDER: "openai",
        LLM_GATEWAY_API_KEY: "sk-test-key",
        LLM_GATEWAY_CHAT_MODEL: "gpt-4.1-mini",
      },
      fetchImpl: fetchMock as never,
    });
    const assistantGateway = new AssistantLlmGatewayService(
      registry,
      llmGateway as never,
      guardrail as never,
    );
    const service = new AssistantService(guardrail, assistantGateway, registry);
    const identity = createIdentity();
    const { conversation } = service.createConversation(
      { title: "Real gateway conversation" },
      identity,
    );

    const emitted: AssistantStreamEnvelope[] = [];
    // Intentionally omits old hardcoded keywords ("dispatch", "派遣", "booking", "order-", "CMP-")
    await service.streamConversationMessage(
      conversation.conversationId,
      { content: "Summarize active vehicle assignments for our shift" },
      identity,
      {
        emit(event) {
          emitted.push(event);
        },
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.openai.com/v1/chat/completions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer sk-test-key",
        }),
      }),
    );

    expect(emitted.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "tool_call",
        "tool_result",
        "action_intent",
        "token",
        "final",
      ]),
    );
    const toolResult = emitted.find((event) => event.type === "tool_result");
    expect(
      (toolResult?.data as { result: Array<{ dispatchJobId: string }> }).result,
    ).toEqual([
      {
        dispatchJobId: "job-tenant-a-001",
        orderId: "order-tenant-a-001",
        status: "pending",
      },
    ]);
    const finalEvent = emitted.find((event) => event.type === "final");
    expect((finalEvent?.data as { content: string }).content).toBe(
      "You currently have 1 pending job (job-tenant-a-001) for order-tenant-a-001.",
    );
  });

  it("preserves caller identity scope checks when the model requests a cross-tenant read tool", async () => {
    const registry = createRealReadToolRegistry();
    const guardrail = new AssistantGuardrailService();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      createOpenAiJsonResponse(
        JSON.stringify({
          type: "tool_call",
          toolName: "get_order",
          arguments: { orderId: "order-tenant-b-999" },
        }),
      ),
    );
    const llmGateway = new LlmGatewayService({
      env: {
        NODE_ENV: "production",
        PLATFORM_ADMIN_ASSISTANT_ENABLED: "true",
        LLM_GATEWAY_PROVIDER: "openai",
        LLM_GATEWAY_API_KEY: "sk-test-key",
        LLM_GATEWAY_CHAT_MODEL: "gpt-4.1-mini",
      },
      fetchImpl: fetchMock as never,
    });
    const assistantGateway = new AssistantLlmGatewayService(
      registry,
      llmGateway as never,
      guardrail as never,
    );
    const service = new AssistantService(guardrail, assistantGateway, registry);
    const identity = createIdentity({ tenantId: "tenant-a" });
    const { conversation } = service.createConversation(
      { title: "Cross-tenant scope check" },
      identity,
    );

    const emitted: AssistantStreamEnvelope[] = [];
    await expect(
      service.streamConversationMessage(
        conversation.conversationId,
        { content: "Look up order-tenant-b-999" },
        identity,
        {
          emit(event) {
            emitted.push(event);
          },
        },
      ),
    ).rejects.toMatchObject({
      code: "ORDER_NOT_FOUND",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(0);
  });
});
