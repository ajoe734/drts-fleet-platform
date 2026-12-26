// @vitest-environment jsdom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../lib/i18n";
import {
  RuntimeConfigScript,
  isRuntimeOpsAssistantEnabled,
} from "../../lib/runtime-config";
import {
  resolveOpsAssistantHealth,
  resolveOpsAssistantIdentity,
  seedOpsAssistantHealth,
} from "../../lib/ops-assistant-context.server";
import {
  FORCE_DEGRADED_KEY,
  FORCE_DISABLED_KEY,
  OpsAssistantContextProvider,
  OpsAssistantWidget,
  isAssistantEnabled,
  useOpsAssistantContext,
} from "../../components/ops-assistant";

const mockPush = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => "/dispatch",
  useRouter: () => ({
    push: mockPush,
    refresh: vi.fn(),
  }),
}));

function buildJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildSseResponse(
  events: Array<{ event: string; data: unknown }>,
): Response {
  const payload = events
    .map(
      ({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    )
    .join("");
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const midpoint = Math.max(1, Math.floor(payload.length / 2));
      controller.enqueue(encoder.encode(payload.slice(0, midpoint)));
      controller.enqueue(encoder.encode(payload.slice(midpoint)));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function ContextHealthProbe() {
  const ctx = useOpsAssistantContext();
  return (
    <div
      data-testid="ctx-health-probe"
      data-status={ctx?.health.status ?? "missing"}
      data-checked-at={ctx?.health.lastCheckedAt ?? ""}
    />
  );
}

function mountWidget(locale: "en" | "zh" = "en") {
  const initialHealth = seedOpsAssistantHealth();
  return render(
    <LanguageProvider defaultLocale={locale}>
      <OpsAssistantContextProvider
        identity={{
          actorType: "ops_user",
          realm: "ops",
          env: "development",
        }}
        initialHealth={initialHealth}
      >
        <ContextHealthProbe />
        <OpsAssistantWidget />
      </OpsAssistantContextProvider>
    </LanguageProvider>,
  );
}

describe("OPS-ASSISTANT-WIDGET-HONEST-STATE-20261209", () => {
  const originalEnvEnabled = process.env.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED;
  const originalApiUrl = process.env.DRTS_API_URL;

  beforeEach(() => {
    window.localStorage.clear();
    delete window.__DRTS_RUNTIME_CONFIG__;
    delete process.env.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED;
    delete process.env.DRTS_API_URL;
    mockPush.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalEnvEnabled === undefined) {
      delete process.env.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED;
    } else {
      process.env.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED = originalEnvEnabled;
    }
    if (originalApiUrl === undefined) {
      delete process.env.DRTS_API_URL;
    } else {
      process.env.DRTS_API_URL = originalApiUrl;
    }
    delete window.__DRTS_RUNTIME_CONFIG__;
  });

  it("maps a pre-fetched identity into the assistant slice synchronously without fetching", () => {
    const fetchMock = vi.fn(() => {
      throw new Error("resolveOpsAssistantIdentity must not fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(
      resolveOpsAssistantIdentity({
        actorType: "ops_user",
        realm: "ops",
        tenantId: "tenant-ops-001",
      }),
    ).toEqual({
      actorType: "ops_user",
      realm: "ops",
      tenant: "tenant-ops-001",
      env:
        process.env.DRTS_ENV ||
        process.env.NEXT_PUBLIC_DRTS_ENV ||
        process.env.NODE_ENV ||
        "development",
    });

    expect(resolveOpsAssistantIdentity(null)).toEqual({
      actorType: "ops_user",
      realm: "ops",
      env:
        process.env.DRTS_ENV ||
        process.env.NEXT_PUBLIC_DRTS_ENV ||
        process.env.NODE_ENV ||
        "development",
    });
    expect(resolveOpsAssistantIdentity(undefined)).toEqual({
      actorType: "ops_user",
      realm: "ops",
      env:
        process.env.DRTS_ENV ||
        process.env.NEXT_PUBLIC_DRTS_ENV ||
        process.env.NODE_ENV ||
        "development",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not hardcode healthy or fabricate a check timestamp in seedOpsAssistantHealth()", () => {
    const seeded = seedOpsAssistantHealth();
    expect(seeded.status).not.toBe("healthy");
    expect(seeded.lastCheckedAt).toBe("");
    expect(seeded.degradedServices.length).toBeGreaterThan(0);

    const healthy = seedOpsAssistantHealth(
      {
        service: "api",
        status: "ok",
        timestamp: "2026-12-09T12:00:00.000Z",
      },
      { responseOk: true },
    );
    expect(healthy.status).toBe("healthy");
    expect(healthy.degradedServices).toEqual([]);
    expect(healthy.lastCheckedAt).toBe("2026-12-09T12:00:00.000Z");

    const down = seedOpsAssistantHealth(null, { responseOk: false });
    expect(down.status).toBe("down");
    expect(down.lastCheckedAt).toBe("");
  });

  it("resolves live server health from /health and reports down when API is unreachable", async () => {
    process.env.DRTS_API_URL = "http://api.internal.test";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        buildJsonResponse({
          service: "api",
          status: "ok",
          timestamp: "2026-12-09T12:15:00.000Z",
        }),
      )
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchMock);

    const healthy = await resolveOpsAssistantHealth();
    expect(healthy.status).toBe("healthy");
    expect(healthy.lastCheckedAt).toBe("2026-12-09T12:15:00.000Z");

    const down = await resolveOpsAssistantHealth();
    expect(down.status).toBe("down");
    expect(down.lastCheckedAt).toBe("");
    expect(down.degradedServices[0]?.severity).toBe("critical");
  });

  it("defaults isAssistantEnabled() and RuntimeConfigScript opsAssistantEnabled to false when unset", () => {
    expect(isRuntimeOpsAssistantEnabled()).toBe(false);
    expect(isAssistantEnabled()).toBe(false);

    const defaultScript = RuntimeConfigScript();
    expect(defaultScript.props.dangerouslySetInnerHTML.__html).toContain(
      '"opsAssistantEnabled":false',
    );

    process.env.NEXT_PUBLIC_OPS_ASSISTANT_ENABLED = "true";
    const enabledScript = RuntimeConfigScript();
    expect(enabledScript.props.dangerouslySetInnerHTML.__html).toContain(
      '"opsAssistantEnabled":true',
    );
    expect(isAssistantEnabled()).toBe(true);

    window.localStorage.setItem(FORCE_DISABLED_KEY, "true");
    expect(isAssistantEnabled()).toBe(false);
  });

  it("does not render the widget or mock stream when assistant is not enabled", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return buildJsonResponse({
          service: "api",
          status: "ok",
          timestamp: "2026-12-09T12:00:00.000Z",
        });
      }
      throw new Error(`Unexpected fetch when disabled: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: false,
    };

    mountWidget("en");
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByTestId("ops-assistant-panel")).toBeNull();
    expect(screen.queryByTestId("ops-assistant-launcher")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(
      /Mock stream|模擬串流/i,
    );
  });

  it("does not render the widget when API reports assistant runtime unavailable (403/503)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return buildJsonResponse({
          service: "api",
          status: "ok",
          timestamp: "2026-12-09T12:00:00.000Z",
        });
      }
      if (url.endsWith("/assistant/tools/runtime-definition")) {
        return buildJsonResponse(
          { error: { code: "FORBIDDEN", message: "Assistant disabled" } },
          403,
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: true,
    };

    mountWidget("en");

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/control-plane-proxy/assistant/tools/runtime-definition",
        expect.anything(),
      );
    });

    expect(screen.queryByTestId("ops-assistant-panel")).toBeNull();
    expect(screen.queryByTestId("ops-assistant-launcher")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(
      /Mock stream|模擬串流/i,
    );
  });

  it("reflects actual API health (degraded and down) and never renders mock stream text when enabled", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return buildJsonResponse({
          service: "api",
          status: "degraded",
          timestamp: "2026-12-09T12:05:00.000Z",
        });
      }
      if (url.endsWith("/assistant/tools/runtime-definition")) {
        return buildJsonResponse({
          data: {
            systemPrompt: "ops prompt",
            tools: [
              {
                name: "list_dispatch_jobs",
                description: "List dispatch jobs",
                inputSchema: {
                  type: "object",
                  properties: {},
                  additionalProperties: false,
                },
              },
            ],
          },
          meta: { requestId: "req-1", timestamp: "2026-12-09T12:05:00.000Z" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: true,
    };

    mountWidget("en");

    await waitFor(() => {
      expect(screen.getByTestId("ops-assistant-panel")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("ops-assistant-restore"));

    await waitFor(() => {
      const probe = screen.getByTestId("ctx-health-probe");
      expect(probe.getAttribute("data-status")).toBe("degraded");
      expect(probe.getAttribute("data-checked-at")).toBe(
        "2026-12-09T12:05:00.000Z",
      );
    });

    const badge = screen.getByTestId("ops-assistant-health-badge");
    expect(badge.getAttribute("data-health-status")).toBe("degraded");
    expect(badge.textContent?.toLowerCase()).toContain("degraded");
    expect(document.body.textContent ?? "").not.toMatch(
      /Mock stream|模擬串流|Queue scan complete/i,
    );
  });

  it("reports API down honestly when /health fails", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return buildJsonResponse({ status: "unhealthy" }, 503);
      }
      if (url.endsWith("/assistant/tools/runtime-definition")) {
        return buildJsonResponse({
          data: {
            systemPrompt: "ops prompt",
            tools: [],
          },
          meta: {
            requestId: "req-down",
            timestamp: "2026-12-09T12:06:00.000Z",
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: true,
    };

    mountWidget("zh");

    await waitFor(() => {
      expect(screen.getByTestId("ops-assistant-panel")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("ops-assistant-restore"));

    await waitFor(() => {
      expect(
        screen
          .getByTestId("ops-assistant-health-badge")
          .getAttribute("data-health-status"),
      ).toBe("down");
    });

    expect(screen.getByTestId("ops-assistant-health-badge").textContent).toBe(
      "API 失聯",
    );
    expect(document.body.textContent ?? "").not.toMatch(
      /Mock stream|模擬串流/i,
    );
  });

  it("streams replies from the existing assistant conversation SSE API when enabled", async () => {
    const recordedCalls: Array<{ url: string; method: string; body?: string }> =
      [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : undefined;
        recordedCalls.push({ url, method, ...(body ? { body } : {}) });

        if (url.endsWith("/health")) {
          return buildJsonResponse({
            service: "api",
            status: "ok",
            timestamp: "2026-12-09T12:10:00.000Z",
          });
        }
        if (url.endsWith("/assistant/tools/runtime-definition")) {
          return buildJsonResponse({
            data: {
              systemPrompt: "ops prompt",
              tools: [
                {
                  name: "list_dispatch_jobs",
                  description: "List dispatch jobs",
                  inputSchema: {
                    type: "object",
                    properties: {},
                    additionalProperties: false,
                  },
                },
              ],
            },
            meta: { requestId: "req-2", timestamp: "2026-12-09T12:10:00.000Z" },
          });
        }
        if (url.endsWith("/assistant/conversations") && method === "POST") {
          return buildJsonResponse({
            data: {
              conversation: {
                conversationId: "conv_real_001",
                realm: "ops",
                tenantId: null,
                createdBy: "demo-ops-user",
                title: "Ops Assistant (/dispatch)",
                status: "active",
                messageCount: 0,
                createdAt: "2026-12-09T12:10:01.000Z",
                updatedAt: "2026-12-09T12:10:01.000Z",
                lastMessageAt: null,
              },
            },
            meta: { requestId: "req-3", timestamp: "2026-12-09T12:10:01.000Z" },
          });
        }
        if (
          url.endsWith("/assistant/conversations/conv_real_001/messages") &&
          method === "POST"
        ) {
          return buildSseResponse([
            {
              event: "tool_call",
              data: {
                eventId: "evt_1",
                conversationId: "conv_real_001",
                messageId: null,
                type: "tool_call",
                createdAt: "2026-12-09T12:10:02.000Z",
                data: {
                  toolCallId: "tc_1",
                  toolName: "list_dispatch_jobs",
                  arguments: {},
                },
              },
            },
            {
              event: "token",
              data: {
                eventId: "evt_2",
                conversationId: "conv_real_001",
                messageId: null,
                type: "token",
                createdAt: "2026-12-09T12:10:02.000Z",
                data: { delta: "Live dispatch queue has " },
              },
            },
            {
              event: "token",
              data: {
                eventId: "evt_3",
                conversationId: "conv_real_001",
                messageId: null,
                type: "token",
                createdAt: "2026-12-09T12:10:02.000Z",
                data: { delta: "2 pending jobs." },
              },
            },
            {
              event: "final",
              data: {
                eventId: "evt_4",
                conversationId: "conv_real_001",
                messageId: "msg_real_001",
                type: "final",
                createdAt: "2026-12-09T12:10:03.000Z",
                data: { content: "Live dispatch queue has 2 pending jobs." },
              },
            },
          ]);
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: true,
    };

    mountWidget("zh");

    await waitFor(() => {
      expect(screen.getByTestId("ops-assistant-panel")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("ops-assistant-restore"));

    await waitFor(() => {
      expect(
        screen
          .getByTestId("ops-assistant-health-badge")
          .getAttribute("data-health-status"),
      ).toBe("healthy");
    });

    const composer = screen.getByTestId("ops-assistant-composer");
    fireEvent.change(composer, {
      target: { value: "檢查目前派遣佇列狀態" },
    });
    fireEvent.click(screen.getByTestId("ops-assistant-send"));

    await waitFor(() => {
      expect(
        screen.getByText("Live dispatch queue has 2 pending jobs."),
      ).toBeTruthy();
    });

    expect(
      recordedCalls.some(
        (call) =>
          call.method === "POST" &&
          call.url.endsWith("/assistant/conversations"),
      ),
    ).toBe(true);
    expect(
      recordedCalls.some(
        (call) =>
          call.method === "POST" &&
          call.url.endsWith(
            "/assistant/conversations/conv_real_001/messages",
          ) &&
          call.body === JSON.stringify({ content: "檢查目前派遣佇列狀態" }),
      ),
    ).toBe(true);
    expect(document.body.textContent ?? "").not.toMatch(
      /Mock stream|模擬串流/i,
    );
  });

  it("surfaces SSE stream errors honestly without falling back to fake mock text", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/health")) {
          return buildJsonResponse({
            service: "api",
            status: "ok",
            timestamp: "2026-12-09T12:20:00.000Z",
          });
        }
        if (url.endsWith("/assistant/tools/runtime-definition")) {
          return buildJsonResponse({
            data: { systemPrompt: "ops prompt", tools: [] },
            meta: {
              requestId: "req-e1",
              timestamp: "2026-12-09T12:20:00.000Z",
            },
          });
        }
        if (url.endsWith("/assistant/conversations") && method === "POST") {
          return buildJsonResponse({
            data: { conversation: { conversationId: "conv_err_001" } },
            meta: {
              requestId: "req-e2",
              timestamp: "2026-12-09T12:20:00.000Z",
            },
          });
        }
        if (
          url.endsWith("/assistant/conversations/conv_err_001/messages") &&
          method === "POST"
        ) {
          return buildSseResponse([
            {
              event: "error",
              data: {
                eventId: "evt_err",
                conversationId: "conv_err_001",
                messageId: null,
                type: "error",
                createdAt: "2026-12-09T12:20:01.000Z",
                data: { message: "Upstream LLM gateway unavailable" },
              },
            },
          ]);
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: true,
    };

    mountWidget("en");

    await waitFor(() => {
      expect(screen.getByTestId("ops-assistant-panel")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("ops-assistant-restore"));

    fireEvent.change(screen.getByTestId("ops-assistant-composer"), {
      target: { value: "Check dispatch" },
    });
    fireEvent.click(screen.getByTestId("ops-assistant-send"));

    await waitFor(() => {
      expect(
        screen.getByText(
          "Assistant stream unavailable: Upstream LLM gateway unavailable",
        ),
      ).toBeTruthy();
    });
    expect(document.body.textContent ?? "").not.toMatch(
      /Mock stream|模擬串流/i,
    );
  });

  it("preserves G12 curated help-search fallback when force-degraded is set", async () => {
    window.localStorage.setItem(FORCE_DEGRADED_KEY, "true");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return buildJsonResponse({
          service: "api",
          status: "ok",
          timestamp: "2026-12-09T12:25:00.000Z",
        });
      }
      if (url.endsWith("/assistant/tools/runtime-definition")) {
        return buildJsonResponse({
          data: { systemPrompt: "ops prompt", tools: [] },
          meta: { requestId: "req-d1", timestamp: "2026-12-09T12:25:00.000Z" },
        });
      }
      throw new Error(`Unexpected fetch in forced-degraded mode: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    window.__DRTS_RUNTIME_CONFIG__ = {
      apiBaseUrl: "/control-plane-proxy",
      opsAssistantEnabled: true,
    };

    mountWidget("en");

    await waitFor(() => {
      expect(screen.getByTestId("ops-assistant-panel")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("ops-assistant-restore"));

    fireEvent.change(screen.getByTestId("ops-assistant-composer"), {
      target: { value: "How does incident confirmation work?" },
    });
    fireEvent.click(screen.getByTestId("ops-assistant-send"));

    await waitFor(() => {
      expect(
        screen.getByText(
          /LLM degraded\. Showing curated help-search fallback\./,
        ),
      ).toBeTruthy();
    });
  });
});
