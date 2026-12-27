// @vitest-environment jsdom
import { resolve } from "node:path";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as contracts from "@drts/contracts";
import * as canvas from "../../../packages/ui-web/src/index";
import * as canvasClient from "../../../packages/ui-web/src/client";
import * as tokens from "@drts/ui-tokens";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

const now = "2026-12-20T08:00:00.000Z";
const later = "2026-12-20T08:10:00Z";
const same = "2026-12-20T16:10:00+08:00";

// Use the Ops app aliases, real SDK and real tables. Only navigation and
// transport are replaced. Unrelated map and metrics reads stay offline.
function loadPage(page: string) {
  const root = resolve("apps/ops-console-web");
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/ui-web": canvas,
    "@drts/ui-web/client": canvasClient,
    "@drts/ui-tokens": tokens,
    "next/navigation": { useRouter: () => ({}) },
  };
  const load = createUiModuleLoader(root, modules);
  modules["@drts/api-client"] = load(
    resolve("packages/api-client/src/index.ts"),
  );
  const { default: Page } = load<{ default: React.ComponentType }>(
    resolve(root, page),
  );
  return Page;
}

// Each page keeps its own SDK and module cache. Rendering, mocked time and
// transport remain per test. Only TypeScript compilation happens up front.
let Callcenter: React.ComponentType;
let VoiceCallbacks: React.ComponentType;
beforeAll(() => {
  Callcenter = loadPage("app/callcenter/page.tsx");
});
beforeAll(() => {
  VoiceCallbacks = loadPage("app/callcenter/voice-callbacks/page.tsx");
});

async function mount(
  Page: React.ComponentType,
  responses: Record<string, unknown>,
) {
  vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
  window.__DRTS_RUNTIME_CONFIG__ = { apiBaseUrl: "https://unit.invalid" };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (!(path in responses)) return new Response(null, { status: 503 });
    return Response.json({ data: responses[path] });
  });
  await React.act(async () => {
    render(<Page />);
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.__DRTS_RUNTIME_CONFIG__;
});

it("keeps equal instants stable and defensively renders an undated callcenter row last without a breach", async () => {
  // This endpoint requires dueAt. Exercise a missing value on the wire
  // without widening the callcenter create or session contracts.
  const item = (callbackTaskId: string, dueAt: string | null) => ({
    callbackTaskId,
    dueAt,
    callId: "call",
    status: "pending",
  });
  await mount(Callcenter, {
    "/api/callcenter/sessions": { items: [] },
    "/api/callcenter/callbacks": {
      items: [
        item("unset", null),
        item("offset", same),
        item("utc", later),
        item("boundary", now),
      ],
    },
  });
  const table = (await screen.findByText("unset")).closest("table")!;
  const rows = Array.from(table.querySelectorAll("tbody tr"));
  expect(
    rows.map((row) => row.querySelector("button > div")?.textContent),
  ).toEqual(["boundary", "offset", "utc", "unset"]);
  expect(rows.map((row) => row.lastElementChild?.textContent)).toEqual([
    "Due in 0 min",
    "Due in 10 min",
    "Due in 10 min",
    "—",
  ]);
  expect(screen.getByText("SLA 100.0%")).toBeTruthy();
});

it("orders voice rows by priority, deadline, creation and id, distinguishing null from the epoch in queue and detail", async () => {
  const item = (
    taskId: string,
    dueAt: string | null,
    priority = "normal",
    createdAt = now,
  ) => ({
    taskId,
    dueAt,
    priority,
    createdAt,
    reason: taskId,
    status: "pending",
    resourceScopeId: "scope",
    voiceSessionId: "session",
    scheduledAt: null,
    attemptCount: 0,
    maxAttempts: 3,
  });
  const unset = item("unset", null);
  const epoch = item("epoch", new Date(0).toISOString());
  await mount(VoiceCallbacks, {
    "/api/voice/callback-scopes": {
      items: [{ resourceScopeId: "scope", brandId: "brand" }],
    },
    "/api/voice/callbacks": {
      items: [
        unset,
        item("zulu", later),
        item("urgent", null, "urgent"),
        item("older", same, "normal", "2026-12-20T07:59:00Z"),
        item("alpha", same),
        epoch,
        item("emergency", null, "emergency"),
      ],
    },
    "/api/voice/callbacks/unset": { task: unset, attempts: [], commands: [] },
    "/api/voice/callbacks/epoch": { task: epoch, attempts: [], commands: [] },
  });
  const button = await screen.findByRole("button", { name: /^unset/ });
  const rows = screen.getAllByRole("listitem");
  expect(rows.map((row) => row.querySelector("small")?.textContent)).toEqual([
    "emergency",
    "urgent",
    "epoch",
    "older",
    "alpha",
    "zulu",
    "unset",
  ]);
  const realEpoch = new Date(0).toLocaleString("en");
  expect(button.closest("li")?.textContent).toContain("Normal · —");
  expect(rows[2]?.textContent).toContain(realEpoch);
  await React.act(async () => {
    fireEvent.click(button);
  });
  const deadline = (await screen.findByText("Due")).nextElementSibling;
  expect(deadline?.textContent).toBe("—");
  await React.act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^epoch/ }));
  });
  await screen.findByText(realEpoch);
  expect(deadline?.textContent).toBe(realEpoch);
});
