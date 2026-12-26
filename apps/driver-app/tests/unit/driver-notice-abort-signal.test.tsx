import { getEventListeners } from "node:events";
import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "@drts/api-client";

vi.hoisted(() => {
  (globalThis as any).__DEV__ = true;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

const state = vi.hoisted(() => ({
  client: null as ApiClient | null,
  clearHandlers: new Set<() => void>(),
  push: vi.fn(),
}));

vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("expo-router", () => ({
  Redirect: (props: { href: string }) => React.createElement("Redirect", props),
  useFocusEffect: (callback: () => void) =>
    React.useEffect(callback, [callback]),
  useRouter: () => ({ push: state.push, replace: vi.fn() }),
}));

vi.mock("@/components/canvas-primitives", () => {
  const comp =
    (name: string) =>
    (props: { children?: React.ReactNode } & Record<string, unknown>) =>
      React.createElement(name, props, props.children);
  return {
    Banner: (props: Record<string, React.ReactNode>) =>
      React.createElement(
        "Banner",
        null,
        props.title,
        " ",
        props.body,
        props.actions,
      ),
    Btn: comp("Btn"),
    Card: comp("Card"),
    KPI: (props: Record<string, React.ReactNode>) =>
      React.createElement(
        "KPI",
        null,
        props.label,
        " ",
        props.value,
        " ",
        props.sub,
      ),
    PageHeader: (props: Record<string, React.ReactNode>) =>
      React.createElement(
        "PageHeader",
        null,
        props.title,
        props.subtitle,
        props.actions,
      ),
    Pill: comp("Pill"),
    Shell: comp("Shell"),
    driverCanvasTheme: new Proxy({}, { get: () => "#000" }),
  };
});

vi.mock("@/lib/api-client", () => ({
  getDriverClient: () => {
    if (!state.client) {
      throw new Error("Driver test ApiClient not initialized");
    }
    return state.client;
  },
  getDriverId: () => "drv-test-001",
  initializeDriverIdentity: vi.fn(async () => {}),
  isDriverIdentityProvisioned: () => true,
  hasUndeliveredSosOfSignedInDriver: vi.fn(async () => false),
  registerProtectedCacheClearHandler: (fn: () => void) => {
    state.clearHandlers.add(fn);
    return () => state.clearHandlers.delete(fn);
  },
  formatDriverError: (error: unknown, fallback: string) =>
    error instanceof Error && !error.message.startsWith("API error ")
      ? error.message
      : fallback,
}));

import WorkspaceIndex from "../../app/index";
import { PlatformNoticeBanner } from "../../components/platform-notice-banner";

const BASE_URL = "https://api.example.test";
const PROOF_GRANT = {
  proofId: "proof-unit",
  readbackUrl:
    "/api/reimbursements/proof-downloads/remittance-proof/proof-unit?sig=unit-signature&sig_v=1",
  issuedAt: "2026-01-01T00:00:00Z",
  expiresAt: "2026-01-01T00:15:00Z",
};

const originalAbortSignalAny = Object.getOwnPropertyDescriptor(
  AbortSignal,
  "any",
);

function removeAbortSignalAny() {
  Reflect.deleteProperty(AbortSignal, "any");
  expect("any" in AbortSignal).toBe(false);
}

function restoreAbortSignalAny() {
  if (originalAbortSignalAny) {
    Object.defineProperty(AbortSignal, "any", originalAbortSignalAny);
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let renderer: any = null;

function collectText(node: any): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  return collectText(node.children ?? []);
}

function screenText() {
  return collectText(renderer!.toJSON());
}

function pressableAround(pattern: RegExp) {
  const label = renderer!.root
    .findAllByType("Text" as never)
    .find((node: any) => pattern.test(collectText(node.props.children)));
  let current = label?.parent ?? null;
  while (current && current.type !== "Pressable") {
    current = current.parent;
  }
  return current;
}

function buttons(label: string) {
  return renderer!.root
    .findAllByType("Btn" as never)
    .filter((node: any) => node.props.children === label);
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 30; i += 1) {
      await Promise.resolve();
    }
  });
}

async function mount(element: React.ReactElement) {
  await act(async () => {
    renderer = create(element);
  });
  await flush();
}

beforeEach(() => {
  state.client = new ApiClient({ baseUrl: BASE_URL });
  state.push.mockReset();
  state.clearHandlers.clear();
});

afterEach(async () => {
  if (renderer) {
    await act(async () => {
      renderer.unmount();
    });
    renderer = null;
  }
  state.clearHandlers.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreAbortSignalAny();
  if (originalAbortSignalAny) {
    expect(Object.getOwnPropertyDescriptor(AbortSignal, "any")).toEqual(
      originalAbortSignalAny,
    );
  }
});

describe("ApiClient and driver notices without AbortSignal.any", () => {
  it("runs fetchEnvelope and downloadRemittanceProof with an external signal when AbortSignal.any is missing", async () => {
    removeAbortSignalAny();
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/api/driver/platform-notices")) {
        return jsonResponse([{ noticeId: "notice-1" }]);
      }
      if (url.includes("/api/reimbursements/proof-downloads/")) {
        return new Response("%PDF proof unit bytes", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new ApiClient({ baseUrl: BASE_URL });
    const external = new AbortController();

    const notices = await client.getList<{ noticeId: string }>(
      "/api/driver/platform-notices",
      { signal: external.signal },
    );
    expect(notices).toEqual([{ noticeId: "notice-1" }]);

    const blob = await client.downloadRemittanceProof(PROOF_GRANT, {
      signal: external.signal,
    });
    expect(await blob.text()).toBe("%PDF proof unit bytes");
    expect(blob.type).toBe("application/pdf");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("renders PlatformNoticeBanner and marks a notice as read when AbortSignal.any is missing", async () => {
    removeAbortSignalAny();
    let markedReadAt: string | null = null;
    const calls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);

      if (method === "GET" && url.pathname === "/api/driver/platform-notices") {
        return jsonResponse([
          {
            noticeId: "notice-1",
            title: "道路封閉",
            body: "市府路今晚封閉",
            severity: "info",
            outcome: {
              outcomeId: "outcome-1",
              notificationId: "notif-1",
              readAt: markedReadAt,
            },
          },
        ]);
      }

      if (
        method === "POST" &&
        url.pathname === "/api/driver/platform-notices/notice-1/read"
      ) {
        markedReadAt = "2026-12-25T16:50:00Z";
        return jsonResponse({
          outcomeId: "outcome-1",
          notificationId: "notif-1",
          readAt: markedReadAt,
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await mount(React.createElement(PlatformNoticeBanner));

    const noticeFetchCalls = calls.filter(
      (entry) => entry === "GET /api/driver/platform-notices",
    ).length;
    expect({
      noticeFetchCalls,
      hasNoticeTitle: screenText().includes("道路封閉"),
    }).toEqual({
      noticeFetchCalls: 1,
      hasNoticeTitle: true,
    });
    expect(screenText()).toContain("市府路今晚封閉");

    const markReadButton = pressableAround(/^標示已讀$/);
    expect(markReadButton).toBeTruthy();
    await act(async () => {
      markReadButton!.props.onPress();
    });
    await flush();

    expect(calls).toContain("POST /api/driver/platform-notices/notice-1/read");
    expect(screenText()).toContain("已讀");
    expect(screenText()).not.toContain("無法標示已讀");
  });

  it("marks a notification as read on WorkspaceIndex when AbortSignal.any is missing", async () => {
    removeAbortSignalAny();
    let markedReadAt: string | null = null;
    let markReadCalls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      markReadCalls.push(`${method} ${url.pathname}`);

      if (method === "GET" && url.pathname === "/api/driver/task-views") {
        return jsonResponse({ items: [] });
      }
      if (method === "GET" && url.pathname === "/api/platform-presence") {
        return jsonResponse({
          driverId: "drv-test-001",
          presences: [],
          adapterStatuses: [],
        });
      }
      if (
        method === "GET" &&
        url.pathname === "/api/admin/flags/driver-app.shift/enabled"
      ) {
        return jsonResponse({ key: "driver-app.shift", enabled: false });
      }
      if (
        method === "GET" &&
        url.pathname === "/api/driver/platform-notices/notifications"
      ) {
        return jsonResponse([
          {
            notificationId: "notif-1",
            channel: "ops_notice",
            title: "系統維護公告",
            message: "今晚 23:00 至 23:30 暫停服務",
            createdAt: "2026-12-25T16:00:00Z",
            readAt: markedReadAt,
          },
        ]);
      }
      if (method === "GET" && url.pathname === "/api/driver/platform-notices") {
        return jsonResponse([
          {
            noticeId: "notice-1",
            title: "系統維護公告",
            body: "今晚 23:00 至 23:30 暫停服務",
            severity: "info",
            outcome: {
              outcomeId: "outcome-1",
              notificationId: "notif-1",
              readAt: markedReadAt,
            },
          },
        ]);
      }
      if (
        method === "POST" &&
        url.pathname === "/api/driver/platform-notices/notice-1/read"
      ) {
        markedReadAt = "2026-12-25T16:50:00Z";
        return jsonResponse({
          outcomeId: "outcome-1",
          notificationId: "notif-1",
          state: "read",
          readAt: markedReadAt,
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await mount(React.createElement(WorkspaceIndex));

    const inboxToggle = pressableAround(/則待讀通知/);
    expect(inboxToggle).toBeTruthy();
    await act(async () => {
      inboxToggle!.props.onPress();
    });
    await flush();

    markReadCalls = [];
    const markReadButtons = buttons("已讀");
    expect(markReadButtons).toHaveLength(1);
    await act(async () => {
      markReadButtons[0].props.onPress();
    });
    await flush();

    const noticeFetchCalls = markReadCalls.filter(
      (entry) => entry === "GET /api/driver/platform-notices",
    ).length;
    expect({
      noticeFetchCalls,
      hasReadError: screenText().includes("無法標示已讀，請稍後再試。"),
      hasClearedInbox: screenText().includes("通知已清空"),
    }).toEqual({
      noticeFetchCalls: 1,
      hasReadError: false,
      hasClearedInbox: true,
    });
    expect(markReadCalls).toContain(
      "POST /api/driver/platform-notices/notice-1/read",
    );
    expect(markReadCalls).toContain(
      "GET /api/driver/platform-notices/notifications",
    );
  });
});

describe("external AbortSignal forwarding phases and reason propagation", () => {
  const cases = [
    {
      name: "fetchEnvelope",
      invoke: (client: ApiClient, signal: AbortSignal) =>
        client.getList("/api/driver/platform-notices", { signal }),
    },
    {
      name: "downloadRemittanceProof",
      invoke: (client: ApiClient, signal: AbortSignal) =>
        client.downloadRemittanceProof(PROOF_GRANT, { signal }),
    },
  ];

  it.each(cases)(
    "$name forwards a pre-aborted external signal and its reason before sending",
    async ({ invoke }) => {
      removeAbortSignalAny();
      const external = new AbortController();
      const reason = new Error("caller pre-aborted");
      external.abort(reason);

      let receivedSignal: AbortSignal | null | undefined;
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        receivedSignal = init?.signal;
        if (receivedSignal?.aborted) {
          throw receivedSignal.reason;
        }
        return jsonResponse([]);
      });
      const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

      await expect(invoke(client, external.signal)).rejects.toBe(reason);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(receivedSignal).toBeTruthy();
      expect(receivedSignal).not.toBe(external.signal);
      expect(receivedSignal?.aborted).toBe(true);
      expect(receivedSignal?.reason).toBe(reason);
    },
  );

  it.each(cases)(
    "$name aborts cleanly when a pre-aborted signal has no reason property (abort-controller@3.0.0 shape)",
    async ({ invoke }) => {
      removeAbortSignalAny();
      const legacySignal = {
        aborted: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as AbortSignal;

      let receivedSignal: AbortSignal | null | undefined;
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        receivedSignal = init?.signal;
        if (receivedSignal?.aborted) {
          throw receivedSignal.reason;
        }
        return jsonResponse([]);
      });
      const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

      await expect(invoke(client, legacySignal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(receivedSignal?.aborted).toBe(true);
      expect(legacySignal.addEventListener).not.toHaveBeenCalled();
    },
  );

  it.each(cases)(
    "$name aborts with external reason while waiting for response headers",
    async ({ invoke }) => {
      removeAbortSignalAny();
      const external = new AbortController();
      const reason = new Error("caller aborted mid-flight");

      let receivedSignal: AbortSignal | null | undefined;
      let notifyFetchStarted: (() => void) | null = null;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyFetchStarted = resolve;
      });

      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        receivedSignal = init?.signal;
        notifyFetchStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason),
            { once: true },
          );
        });
      });
      const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

      const requestPromise = invoke(client, external.signal);
      await Promise.race([fetchStarted, requestPromise]);
      expect(receivedSignal).toBeTruthy();
      expect(receivedSignal?.aborted).toBe(false);

      external.abort(reason);
      await expect(requestPromise).rejects.toBe(reason);
      expect(receivedSignal?.aborted).toBe(true);
      expect(receivedSignal?.reason).toBe(reason);
    },
  );

  it("fetchEnvelope aborts with external reason while reading response json body", async () => {
    removeAbortSignalAny();
    const external = new AbortController();
    const reason = new Error("caller aborted during json body read");

    let receivedSignal: AbortSignal | null | undefined;
    let markBodyStarted: (() => void) | null = null;
    const bodyStarted = new Promise<void>((resolve) => {
      markBodyStarted = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      receivedSignal = init?.signal;
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise<unknown>((_resolve, reject) => {
            markBodyStarted?.();
            receivedSignal?.addEventListener(
              "abort",
              () => reject(receivedSignal?.reason),
              { once: true },
            );
          }),
      } as unknown as Response;
    });
    const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

    const requestPromise = client.getList("/api/driver/platform-notices", {
      signal: external.signal,
    });
    await Promise.race([bodyStarted, requestPromise]);
    expect(receivedSignal?.aborted).toBe(false);

    external.abort(reason);
    await expect(requestPromise).rejects.toBe(reason);
    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toBe(reason);
  });

  it("downloadRemittanceProof aborts with external reason while reading response blob body", async () => {
    removeAbortSignalAny();
    const external = new AbortController();
    const reason = new Error("caller aborted during blob body read");

    let receivedSignal: AbortSignal | null | undefined;
    let markBodyStarted: (() => void) | null = null;
    const bodyStarted = new Promise<void>((resolve) => {
      markBodyStarted = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      receivedSignal = init?.signal;
      return {
        ok: true,
        status: 200,
        blob: () =>
          new Promise<Blob>((_resolve, reject) => {
            markBodyStarted?.();
            receivedSignal?.addEventListener(
              "abort",
              () => reject(receivedSignal?.reason),
              { once: true },
            );
          }),
      } as unknown as Response;
    });
    const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

    const requestPromise = client.downloadRemittanceProof(PROOF_GRANT, {
      signal: external.signal,
    });
    await Promise.race([bodyStarted, requestPromise]);
    expect(receivedSignal?.aborted).toBe(false);

    external.abort(reason);
    await expect(requestPromise).rejects.toBe(reason);
    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toBe(reason);
  });
});

describe("timeout behavior and external listener cleanup", () => {
  it("preserves the default 30000ms timeout and aborts when only the internal timeout fires", async () => {
    expect(new ApiClient({ baseUrl: BASE_URL }).timeout).toBe(30000);

    vi.useFakeTimers();
    const cases = [
      {
        name: "fetchEnvelope",
        invoke: (client: ApiClient, signal: AbortSignal) =>
          client.getList("/api/driver/platform-notices", { signal }),
      },
      {
        name: "downloadRemittanceProof",
        invoke: (client: ApiClient, signal: AbortSignal) =>
          client.downloadRemittanceProof(PROOF_GRANT, { signal }),
      },
    ];

    for (const testCase of cases) {
      const external = new AbortController();
      let receivedSignal: AbortSignal | null | undefined;
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        receivedSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => reject(receivedSignal?.reason),
            { once: true },
          );
        });
      });
      const client = new ApiClient({
        baseUrl: BASE_URL,
        timeout: 1234,
        fetch: fetchMock,
      });

      const requestPromise = testCase.invoke(client, external.signal);
      await vi.advanceTimersByTimeAsync(1233);
      expect(receivedSignal?.aborted).toBe(false);

      const expectation = expect(requestPromise).rejects.toMatchObject({
        name: "AbortError",
      });
      await vi.advanceTimersByTimeAsync(1);
      await expectation;
      expect(receivedSignal?.aborted).toBe(true);
      expect(external.signal.aborted).toBe(false);
      expect(getEventListeners(external.signal, "abort")).toHaveLength(0);
    }
  });

  it("removes external abort listeners after success, failure, and repeated reuse without accumulating", async () => {
    removeAbortSignalAny();
    const external = new AbortController();
    const addSpy = vi.spyOn(external.signal, "addEventListener");
    const removeSpy = vi.spyOn(external.signal, "removeEventListener");

    let step = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      step += 1;
      switch (step) {
        case 1:
          return jsonResponse([{ noticeId: "n-1" }]);
        case 2:
          return new Response(
            JSON.stringify({
              error: {
                code: "INTERNAL",
                message: "boom",
                retryable: false,
                traceId: "t-1",
              },
            }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        case 3:
          throw new TypeError("network down");
        case 4:
          return new Response("%PDF bytes", {
            status: 200,
            headers: { "Content-Type": "application/pdf" },
          });
        case 5:
          return new Response(
            JSON.stringify({
              error: {
                code: "REMITTANCE_PROOF_GRANT_INVALID",
                message: "expired",
                retryable: false,
                traceId: "t-2",
              },
            }),
            { status: 410, headers: { "Content-Type": "application/json" } },
          );
        default:
          return jsonResponse([]);
      }
    });
    const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

    await expect(
      client.getList("/api/driver/platform-notices", {
        signal: external.signal,
      }),
    ).resolves.toEqual([{ noticeId: "n-1" }]);
    expect(getEventListeners(external.signal, "abort")).toHaveLength(0);

    await expect(
      client.getList("/api/driver/platform-notices", {
        signal: external.signal,
      }),
    ).rejects.toMatchObject({ statusCode: 500, code: "INTERNAL" });
    expect(getEventListeners(external.signal, "abort")).toHaveLength(0);

    await expect(
      client.getList("/api/driver/platform-notices", {
        signal: external.signal,
      }),
    ).rejects.toThrow("network down");
    expect(getEventListeners(external.signal, "abort")).toHaveLength(0);

    const blob = await client.downloadRemittanceProof(PROOF_GRANT, {
      signal: external.signal,
    });
    expect(blob.type).toBe("application/pdf");
    expect(getEventListeners(external.signal, "abort")).toHaveLength(0);

    await expect(
      client.downloadRemittanceProof(PROOF_GRANT, {
        signal: external.signal,
      }),
    ).rejects.toMatchObject({
      statusCode: 410,
      code: "REMITTANCE_PROOF_GRANT_INVALID",
    });
    expect(getEventListeners(external.signal, "abort")).toHaveLength(0);

    for (let i = 0; i < 5; i += 1) {
      await client.getList("/api/driver/platform-notices", {
        signal: external.signal,
      });
      expect(getEventListeners(external.signal, "abort")).toHaveLength(0);
    }

    expect(addSpy.mock.calls.length).toBe(10);
    expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);
  });

  it("removes external abort listeners after mid-flight abort on both fetchEnvelope and downloadRemittanceProof", async () => {
    removeAbortSignalAny();
    const cases = [
      (client: ApiClient, signal: AbortSignal) =>
        client.getList("/api/driver/platform-notices", { signal }),
      (client: ApiClient, signal: AbortSignal) =>
        client.downloadRemittanceProof(PROOF_GRANT, { signal }),
    ];

    for (const invoke of cases) {
      const abortedExternal = new AbortController();
      const addSpy = vi.spyOn(abortedExternal.signal, "addEventListener");
      const removeSpy = vi.spyOn(abortedExternal.signal, "removeEventListener");

      let notifyStarted: (() => void) | null = null;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        notifyStarted?.();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      });
      const client = new ApiClient({ baseUrl: BASE_URL, fetch: fetchMock });

      const requestPromise = invoke(client, abortedExternal.signal);
      await Promise.race([started, requestPromise]);
      const reason = new Error("abort cleanup check");
      abortedExternal.abort(reason);
      await expect(requestPromise).rejects.toBe(reason);

      const registeredListener = addSpy.mock.calls[0]?.[1];
      expect(registeredListener).toBeTruthy();
      expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener);
      expect(getEventListeners(abortedExternal.signal, "abort")).toHaveLength(
        0,
      );
    }
  });
});
