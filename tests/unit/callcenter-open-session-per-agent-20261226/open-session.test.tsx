// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CallSessionRecord } from "@drts/contracts";
import * as contracts from "../../../packages/contracts/src/index";
import * as canvas from "../../../packages/ui-web/src/index";
import * as canvasClient from "../../../packages/ui-web/src/client";
import * as tokens from "../../../packages/ui-tokens/src/index";
import { t as translate } from "../../../apps/ops-console-web/lib/translations";
import type { ExtendedCallSessionRecord } from "../../../apps/ops-console-web/app/callcenter/callcenter-ai-exceptions";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

type RuntimeWindow = Window & {
  __DRTS_RUNTIME_CONFIG__?: { apiBaseUrl?: string };
};

const ME = "agent-me";
const DEFAULT_AGENT_ID = "AGENT-OPS-001";
const copy = (key: string) => translate(key, "en");

type MutationRecord = {
  method: string;
  path: string;
  body: unknown;
};

type MountOptions = {
  sessions?: ExtendedCallSessionRecord[];
  sessionsResponse?: (
    sessions: ExtendedCallSessionRecord[],
  ) => Response | Promise<Response>;
  callbacksResponse?: () => Response | Promise<Response>;
  authSessionResponse?: () => Response | Promise<Response>;
  openSessionResponse?: (
    command: Record<string, unknown>,
    sessions: ExtendedCallSessionRecord[],
    attempt: number,
  ) => Response | Promise<Response>;
  waitForInitialLoad?: boolean;
};

const makeSession = (
  overrides: Partial<ExtendedCallSessionRecord> = {},
): ExtendedCallSessionRecord => ({
  callId: "existing-active-call",
  callType: "booking",
  callerPhone: "0900000777",
  agentId: "agent-colleague",
  agentIdentityAnnounced: false,
  agentIdentityAnnouncedAt: null,
  status: "active",
  startedAt: new Date().toISOString(),
  endedAt: null,
  recordingId: null,
  providerRecordingRef: null,
  recordingUrl: null,
  linkedOrderId: null,
  linkedCaseNo: null,
  lastEtaQuotedMinutes: null,
  lastEtaQuotedAt: null,
  callbackTask: null,
  recordingState: "pending",
  flags: ["recording_pending"],
  ...overrides,
});

let cachedCallcenterPage: React.ComponentType | null = null;

function loadCallcenterPage(): React.ComponentType {
  if (cachedCallcenterPage) {
    return cachedCallcenterPage;
  }
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/ui-web": canvas,
    "@drts/ui-web/client": canvasClient,
    "@drts/ui-tokens": tokens,
    "next/navigation": {
      useRouter: () => ({ push: () => {}, refresh: () => {} }),
    },
  };
  const load = createUiModuleLoader(resolve("apps/ops-console-web"), modules);
  modules["@drts/api-client"] = load(
    resolve("packages/api-client/src/index.ts"),
  );
  const { default: Page } = load<{ default: React.ComponentType }>(
    resolve("apps/ops-console-web/app/callcenter/page.tsx"),
  );
  cachedCallcenterPage = Page;
  return Page;
}

async function mount(options: MountOptions = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const initialSessions = options.sessions ?? [];
  const sessions: ExtendedCallSessionRecord[] = initialSessions.map((item) =>
    structuredClone(item),
  );
  const opened: Record<string, unknown>[] = [];
  const mutations: MutationRecord[] = [];
  let sessionReads = 0;
  let authSessionReads = 0;
  let openAttempts = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://unit.invalid").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        mutations.push({ method, path, body });
      }
      if (method === "POST" && path === "/api/callcenter/sessions") {
        const command = JSON.parse(String(init?.body)) as Record<
          string,
          string
        >;
        openAttempts += 1;
        if (options.openSessionResponse) {
          return await options.openSessionResponse(
            command,
            sessions,
            openAttempts,
          );
        }
        opened.push(command);
        const created = makeSession({
          callId: `new-call-${opened.length}`,
          agentId: command.agentId ?? null,
          callerPhone: command.callerPhone ?? "0900001783",
          callType:
            (command.callType as CallSessionRecord["callType"]) ?? "booking",
          agentIdentityAnnounced: Boolean(command.agentIdentityAnnounced),
        });
        sessions.push(created);
        return Response.json({ data: created });
      }
      if (path === "/api/callcenter/sessions") {
        sessionReads += 1;
        if (options.sessionsResponse) {
          return await options.sessionsResponse(sessions);
        }
        return Response.json({ data: { items: sessions } });
      }
      if (path === "/api/callcenter/callbacks") {
        if (options.callbacksResponse) {
          return await options.callbacksResponse();
        }
        return Response.json({ data: { items: [] } });
      }
      if (path === "/api/auth/session") {
        authSessionReads += 1;
        if (options.authSessionResponse) {
          return await options.authSessionResponse();
        }
      }
      return Response.json(
        { error: { code: "SIM_UNAVAILABLE", message: "not simulated" } },
        { status: 503 },
      );
    }),
  );
  (window as RuntimeWindow).__DRTS_RUNTIME_CONFIG__ = {
    apiBaseUrl: "http://unit.invalid",
  };
  const Page = loadCallcenterPage();
  render(<Page />);
  if (
    options.waitForInitialLoad !== false &&
    initialSessions.length > 0 &&
    !options.sessionsResponse
  ) {
    // Wait until the existing call is visible so "not blocked" is meaningful.
    await screen.findAllByText(initialSessions[0]!.callId, { exact: false });
  }
  return {
    opened,
    mutations,
    sessions,
    getSessionReads: () => sessionReads,
    getAuthSessionReads: () => authSessionReads,
  };
}

const openButtons = () =>
  screen.getAllByRole("button", {
    name: copy("callcenter.action.openCallSession"),
  });

const openButton = () => openButtons()[0]!;

// The status card can show the empty title while the initial read is pending.
// Only call this for an expected successful empty list. Pending and denied
// states still assert both the disabled controls and the rejected mutation.
async function waitForAvailableEmptyEntries() {
  await waitFor(() => {
    const buttons = openButtons();
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toHaveProperty("disabled", false);
    }
    expect(
      screen.getAllByText(copy("callcenter.emptyState.noData.title")).length,
    ).toBeGreaterThan(0);
  });
}

async function openIntakeFrom(button: HTMLElement) {
  expect(button).toBeTruthy();
  expect(button).toHaveProperty("disabled", false);
  fireEvent.click(button);
  const submit = await screen.findByRole("button", {
    name: new RegExp(copy("callcenter.form.openSession")),
  });
  const form = submit.closest("form")!;
  const [phone, agent] =
    form.querySelectorAll<HTMLInputElement>('input[type="text"]');
  return { submit, form, phone: phone!, agent: agent! };
}

async function fillAgent(agentId: string, entryButton = openButton()) {
  const controls = await openIntakeFrom(entryButton);
  fireEvent.change(controls.phone, { target: { value: "0900001783" } });
  fireEvent.change(controls.agent, { target: { value: agentId } });
  return controls;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as RuntimeWindow).__DRTS_RUNTIME_CONFIG__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("one active call work session per agent", () => {
  beforeAll(() => {
    loadCallcenterPage();
  }, 60000);

  it.each([
    ["header entry", 0],
    ["empty-state entry", 1],
  ])(
    "allows opening a session with no existing calls via %s",
    async (_label, entryIndex) => {
      const { opened, mutations } = await mount({ sessions: [] });
      await waitForAvailableEmptyEntries();
      const buttons = openButtons();
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toHaveProperty("disabled", false);
      expect(buttons[1]).toHaveProperty("disabled", false);

      const { submit, form } = await fillAgent(ME, buttons[entryIndex]!);
      expect(submit).toHaveProperty("disabled", false);
      fireEvent.submit(form);

      await waitFor(() => expect(opened).toHaveLength(1));
      expect(mutations).toHaveLength(1);
      expect(opened[0]).toMatchObject({
        agentId: ME,
        callerPhone: "0900001783",
      });
    },
    15000,
  );

  it.each([
    ["a colleague's call", makeSession({ agentId: "agent-colleague" })],
    [
      "a colleague's call matching default form agentId",
      makeSession({ agentId: DEFAULT_AGENT_ID }),
    ],
    ["an unassigned call", makeSession({ agentId: null })],
    [
      "an active AI call",
      makeSession({
        callId: "existing-ai-call",
        callType: "ai_booking" as CallSessionRecord["callType"],
        agentId: null,
        flags: ["ai_session", "ai_session_autonomous"],
        aiMetadata: {
          voiceSessionId: "vs-ai-1",
          controlOwner: "ai",
          step: "collecting_slots",
          language: "zh-TW",
          hasException: false,
          requiresApprovalGate: false,
        },
      }),
    ],
  ])(
    "does not block this agent because of %s and leaves it unchanged",
    async (_label, existing) => {
      const snapshot = structuredClone(existing);
      const { opened, mutations, sessions } = await mount({
        sessions: [existing],
      });
      expect(openButton()).toHaveProperty("disabled", false);
      const { submit, form } = await fillAgent(ME);
      expect(submit).toHaveProperty("disabled", false);
      fireEvent.submit(form);

      await waitFor(() => expect(opened).toHaveLength(1));
      expect(mutations).toHaveLength(1);
      expect(mutations[0]).toMatchObject({
        method: "POST",
        path: "/api/callcenter/sessions",
      });
      expect(opened[0]).toMatchObject({
        agentId: ME,
        callerPhone: "0900001783",
      });
      expect(sessions[0]).toMatchObject({
        callId: snapshot.callId,
        agentId: snapshot.agentId,
        callerPhone: snapshot.callerPhone,
        status: "active",
      });
    },
    15000,
  );

  it.each([
    ["exact agentId", ME, ME],
    ["padded existing agentId", `  ${ME}  `, `  ${ME}  `],
  ])(
    "blocks duplicate active session (%s), handles empty/whitespace, and unblocks on agentId change",
    async (_label, existingAgentId, inputAgentId) => {
      const existing = makeSession({ agentId: existingAgentId });
      const { opened, mutations, sessions } = await mount({
        sessions: [existing],
      });
      expect(openButton()).toHaveProperty("disabled", false);

      const { submit, form, agent } = await fillAgent(inputAgentId);
      expect(submit).toHaveProperty("disabled", true);
      expect(
        screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
      ).toBeTruthy();
      fireEvent.submit(form);
      await Promise.resolve();
      expect(opened).toHaveLength(0);
      expect(mutations).toHaveLength(0);

      for (const blank of ["", "   "]) {
        fireEvent.change(agent, { target: { value: blank } });
        expect(
          screen.queryByText(copy("callcenter.intake.blockedByActiveSession")),
        ).toBeNull();
        expect(submit).toHaveProperty("disabled", true);
        fireEvent.submit(form);
        await Promise.resolve();
        expect(opened).toHaveLength(0);
        expect(mutations).toHaveLength(0);
      }

      fireEvent.change(agent, { target: { value: "  agent-other  " } });
      expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
      expect(submit).toHaveProperty("disabled", false);
      fireEvent.submit(form);

      await waitFor(() => expect(opened).toHaveLength(1));
      expect(mutations).toHaveLength(1);
      expect(opened[0]).toMatchObject({
        agentId: "agent-other",
        callerPhone: "0900001783",
      });
      expect(sessions[0]).toMatchObject({
        callId: existing.callId,
        agentId: existingAgentId,
        callerPhone: existing.callerPhone,
        status: "active",
      });
    },
    15000,
  );

  it("allows opening a new session when the same agent only has a closed call", async () => {
    const closedCall = makeSession({
      callId: "my-closed-call",
      agentId: ME,
      status: "closed",
      endedAt: new Date().toISOString(),
    });
    const { opened, mutations } = await mount({ sessions: [closedCall] });
    expect(openButton()).toHaveProperty("disabled", false);
    const { submit, form } = await fillAgent(ME);
    expect(submit).toHaveProperty("disabled", false);
    fireEvent.submit(form);

    await waitFor(() => expect(opened).toHaveLength(1));
    expect(mutations).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      agentId: ME,
      callerPhone: "0900001783",
    });
  }, 15000);

  it.each([
    [
      "403 forbidden response",
      () =>
        Response.json(
          { error: { code: "FORBIDDEN", message: "Permission denied" } },
          { status: 403 },
        ),
    ],
    [
      "permission_denied emptyState with disabled nextAction",
      () =>
        Response.json({
          data: {
            items: [],
            emptyState: {
              reason: "permission_denied",
              messageCode: "callcenter.permission_denied",
              nextAction: {
                action: "open_call_session",
                enabled: false,
                riskLevel: "low",
                disabledReasonCode: "compliance_scope_required",
              },
            },
          },
        }),
    ],
  ])(
    "keeps both open-session entry points disabled on %s",
    async (_label, sessionsResponse) => {
      const { opened, mutations } = await mount({ sessionsResponse });
      await screen.findAllByText(
        copy("callcenter.emptyState.permissionDenied.title"),
      );
      const buttons = openButtons();
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toHaveProperty("disabled", true);
      expect(buttons[1]).toHaveProperty("disabled", true);

      fireEvent.click(buttons[0]!);
      fireEvent.click(buttons[1]!);
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull();
      expect(opened).toHaveLength(0);
      expect(mutations).toHaveLength(0);
    },
    15000,
  );

  it("retains a confirmed created session across readback 503, allows another agent, and unblocks after closed readback recovery", async () => {
    let failSessionsRead = false;
    const { opened, mutations, sessions } = await mount({
      sessions: [
        makeSession({
          callId: "CALL-20260410-000001",
          agentId: "agent-colleague",
        }),
      ],
      sessionsResponse: (currentSessions) => {
        if (failSessionsRead) {
          return Response.json(
            {
              error: {
                code: "SIM_SESSIONS_UNAVAILABLE",
                message: "Sessions readback unavailable",
              },
            },
            { status: 503 },
          );
        }
        return Response.json({ data: { items: currentSessions } });
      },
    });
    await screen.findAllByText("CALL-20260410-000001", { exact: false });

    const first = await fillAgent(`  ${ME}  `, openButton());
    expect(first.submit).toHaveProperty("disabled", false);
    failSessionsRead = true;
    fireEvent.submit(first.form);

    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({
      agentId: ME,
      callerPhone: "0900001783",
    });
    await screen.findByText("Sessions readback unavailable", { exact: false });

    const retry = await openIntakeFrom(openButton());
    fireEvent.change(retry.phone, { target: { value: "0900009999" } });
    fireEvent.change(retry.agent, { target: { value: `  ${ME}  ` } });
    expect(retry.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();
    fireEvent.submit(retry.form);
    await Promise.resolve();
    expect(opened).toHaveLength(1);
    expect(mutations).toHaveLength(1);

    fireEvent.change(retry.agent, { target: { value: "agent-other" } });
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
    expect(retry.submit).toHaveProperty("disabled", false);
    fireEvent.submit(retry.form);

    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]).toMatchObject({
      agentId: "agent-other",
      callerPhone: "0900009999",
    });

    const createdForMe = sessions.find((session) => session.agentId === ME);
    expect(createdForMe).toBeTruthy();
    createdForMe!.status = "closed";
    createdForMe!.endedAt = new Date().toISOString();
    failSessionsRead = false;

    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Sessions readback unavailable", { exact: false }),
      ).toBeNull(),
    );

    const recovered = await fillAgent(ME, openButton());
    expect(recovered.submit).toHaveProperty("disabled", false);
    fireEvent.submit(recovered.form);

    await waitFor(() => expect(opened).toHaveLength(3));
    expect(opened[2]).toMatchObject({
      agentId: ME,
      callerPhone: "0900001783",
    });
  }, 15000);

  it("keeps duplicate protection when GET callbacks fails with 503 after GET sessions succeeds", async () => {
    let failCallbacks = true;
    const existing = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
    });
    const { opened, mutations, sessions } = await mount({
      sessions: [existing],
      callbacksResponse: () => {
        if (failCallbacks) {
          return Response.json(
            {
              error: {
                code: "CALLBACKS_UNAVAILABLE",
                message: "Callbacks temporarily unavailable",
              },
            },
            { status: 503 },
          );
        }
        return Response.json({ data: { items: [] } });
      },
    });
    await screen.findAllByText("CALL-20260410-000001", { exact: false });
    await screen.findByText("Callbacks temporarily unavailable", {
      exact: false,
    });

    const duplicate = await fillAgent(ME, openButton());
    expect(duplicate.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();
    fireEvent.submit(duplicate.form);
    await Promise.resolve();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    fireEvent.change(duplicate.agent, { target: { value: "agent-other" } });
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
    expect(duplicate.submit).toHaveProperty("disabled", false);
    fireEvent.submit(duplicate.form);

    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({
      agentId: "agent-other",
      callerPhone: "0900001783",
    });
    expect(sessions[0]).toMatchObject({
      callId: "CALL-20260410-000001",
      agentId: ME,
      status: "active",
    });

    failCallbacks = false;
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Callbacks temporarily unavailable", {
          exact: false,
        }),
      ).toBeNull(),
    );

    const recheck = await fillAgent(ME, openButton());
    expect(recheck.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();
  }, 15000);

  it("disables open-session entry while initial GET sessions is pending and enforces duplicate check after resolve", async () => {
    let resolveInitialSessions!: (response: Response) => void;
    let firstSessionsRequest = true;
    const existing = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
    });
    const { opened, mutations, sessions } = await mount({
      sessions: [existing],
      waitForInitialLoad: false,
      sessionsResponse: (currentSessions) => {
        if (firstSessionsRequest) {
          firstSessionsRequest = false;
          return new Promise<Response>((resolveResponse) => {
            resolveInitialSessions = resolveResponse;
          });
        }
        return Response.json({ data: { items: currentSessions } });
      },
    });

    await screen.findByText(copy("callcenter.loadingWorkspace.title"));
    expect(openButton()).toHaveProperty("disabled", true);
    fireEvent.click(openButton());
    expect(
      screen.queryByRole("button", {
        name: new RegExp(copy("callcenter.form.openSession")),
      }),
    ).toBeNull();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    resolveInitialSessions(Response.json({ data: { items: sessions } }));
    await screen.findAllByText("CALL-20260410-000001", { exact: false });
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));

    const duplicate = await fillAgent(ME, openButton());
    expect(duplicate.submit).toHaveProperty("disabled", true);
    fireEvent.submit(duplicate.form);
    await Promise.resolve();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    fireEvent.change(duplicate.agent, { target: { value: "agent-other" } });
    expect(duplicate.submit).toHaveProperty("disabled", false);
    fireEvent.submit(duplicate.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({
      agentId: "agent-other",
      callerPhone: "0900001783",
    });
  }, 15000);

  it("keeps both open-session entry points disabled when initial GET sessions fails with 503 and re-enables after recovery", async () => {
    let failSessions = true;
    const { opened, mutations } = await mount({
      sessionsResponse: () => {
        if (failSessions) {
          return Response.json(
            {
              error: {
                code: "INITIAL_SESSIONS_503",
                message: "Initial sessions unavailable",
              },
            },
            { status: 503 },
          );
        }
        return Response.json({ data: { items: [] } });
      },
    });

    await screen.findAllByText(copy("callcenter.emptyState.fetchFailed.title"));
    const blockedButtons = openButtons();
    expect(blockedButtons).toHaveLength(2);
    expect(blockedButtons[0]).toHaveProperty("disabled", true);
    expect(blockedButtons[1]).toHaveProperty("disabled", true);
    fireEvent.click(blockedButtons[0]!);
    fireEvent.click(blockedButtons[1]!);
    expect(
      screen.queryByRole("button", {
        name: new RegExp(copy("callcenter.form.openSession")),
      }),
    ).toBeNull();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    failSessions = false;
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitForAvailableEmptyEntries();
    const enabledButtons = openButtons();
    expect(enabledButtons).toHaveLength(2);
    expect(enabledButtons[0]).toHaveProperty("disabled", false);
    expect(enabledButtons[1]).toHaveProperty("disabled", false);

    const { submit, form } = await fillAgent(ME, enabledButtons[0]!);
    expect(submit).toHaveProperty("disabled", false);
    fireEvent.submit(form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({
      agentId: ME,
      callerPhone: "0900001783",
    });
  }, 15000);

  it.each([
    [
      "403 AUTH_SCOPE_DENIED",
      "AUTH_SCOPE_DENIED",
      "Bootstrap identity is missing one or more required scopes.",
    ],
    [
      "403 AUTH_REALM_DENIED",
      "AUTH_REALM_DENIED",
      "Bootstrap identity realm is not allowed for this route.",
    ],
  ])(
    "protects both entries across %s and search input, then recovers when access returns",
    async (_label, code, message) => {
      let denied = true;
      const { opened, mutations } = await mount({
        sessionsResponse: () => {
          if (denied) {
            return Response.json({ error: { code, message } }, { status: 403 });
          }
          return Response.json({ data: { items: [] } });
        },
      });

      await screen.findAllByText(
        copy("callcenter.emptyState.permissionDenied.title"),
      );
      const deniedButtons = openButtons();
      expect(deniedButtons).toHaveLength(2);
      expect(deniedButtons[0]).toHaveProperty("disabled", true);
      expect(deniedButtons[1]).toHaveProperty("disabled", true);
      fireEvent.click(deniedButtons[0]!);
      fireEvent.click(deniedButtons[1]!);
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull();
      expect(opened).toHaveLength(0);
      expect(mutations).toHaveLength(0);

      const search = screen.getByPlaceholderText(copy("callcenter.search"));
      fireEvent.change(search, { target: { value: "unmatched-search-term" } });
      const buttonsDuringSearch = openButtons();
      expect(buttonsDuringSearch).toHaveLength(2);
      expect(buttonsDuringSearch[0]).toHaveProperty("disabled", true);
      expect(buttonsDuringSearch[1]).toHaveProperty("disabled", true);
      fireEvent.click(buttonsDuringSearch[0]!);
      fireEvent.click(buttonsDuringSearch[1]!);
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull();
      expect(opened).toHaveLength(0);
      expect(mutations).toHaveLength(0);

      denied = false;
      fireEvent.click(
        screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
      );
      fireEvent.change(search, { target: { value: "" } });
      await waitForAvailableEmptyEntries();

      const recoveredButtons = openButtons();
      expect(recoveredButtons).toHaveLength(2);
      expect(recoveredButtons[0]).toHaveProperty("disabled", false);
      expect(recoveredButtons[1]).toHaveProperty("disabled", false);

      const { submit, form } = await fillAgent(ME, recoveredButtons[0]!);
      expect(submit).toHaveProperty("disabled", false);
      fireEvent.submit(form);
      await waitFor(() => expect(opened).toHaveLength(1));
      expect(opened[0]).toMatchObject({
        agentId: ME,
        callerPhone: "0900001783",
      });
    },
    15000,
  );

  it("keeps both entries disabled on permission_denied emptyState without nextAction even with unmatched search, then recovers", async () => {
    let denied = true;
    const { opened, mutations } = await mount({
      sessionsResponse: () => {
        if (denied) {
          return Response.json({
            data: {
              items: [],
              emptyState: {
                reason: "permission_denied",
                messageCode: "callcenter.permission_denied",
              },
            },
          });
        }
        return Response.json({ data: { items: [] } });
      },
    });

    await screen.findAllByText(
      copy("callcenter.emptyState.permissionDenied.title"),
    );
    const deniedButtons = openButtons();
    expect(deniedButtons).toHaveLength(2);
    expect(deniedButtons[0]).toHaveProperty("disabled", true);
    expect(deniedButtons[1]).toHaveProperty("disabled", true);
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    const search = screen.getByPlaceholderText(copy("callcenter.search"));
    fireEvent.change(search, { target: { value: "no-matching-session" } });
    const buttonsDuringSearch = openButtons();
    expect(buttonsDuringSearch).toHaveLength(2);
    expect(buttonsDuringSearch[0]).toHaveProperty("disabled", true);
    expect(buttonsDuringSearch[1]).toHaveProperty("disabled", true);
    fireEvent.click(buttonsDuringSearch[0]!);
    fireEvent.click(buttonsDuringSearch[1]!);
    expect(
      screen.queryByRole("button", {
        name: new RegExp(copy("callcenter.form.openSession")),
      }),
    ).toBeNull();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    denied = false;
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    fireEvent.change(search, { target: { value: "" } });
    await waitForAvailableEmptyEntries();

    const recoveredButtons = openButtons();
    expect(recoveredButtons).toHaveLength(2);
    expect(recoveredButtons[0]).toHaveProperty("disabled", false);
    expect(recoveredButtons[1]).toHaveProperty("disabled", false);

    const { submit, form } = await fillAgent(ME, recoveredButtons[0]!);
    expect(submit).toHaveProperty("disabled", false);
    fireEvent.submit(form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({
      agentId: ME,
      callerPhone: "0900001783",
    });
  }, 15000);

  it("applies refreshed GET sessions active same-agent block immediately while GET callbacks is deferred", async () => {
    let deferCallbacks = false;
    const deferredResolvers: Array<(response: Response) => void> = [];
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      callbacksResponse: () => {
        if (!deferCallbacks) {
          return Response.json({ data: { items: [] } });
        }
        return new Promise<Response>((resolveResponse) => {
          deferredResolvers.push(resolveResponse);
        });
      },
    });
    await waitForAvailableEmptyEntries();

    const emptyEntry = openButtons()[1]!;
    const controls = await fillAgent(`  ${ME}  `, emptyEntry);
    expect(controls.submit).toHaveProperty("disabled", false);

    const existing = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
      callerPhone: "0900000777",
    });
    sessions.push(existing);
    deferCallbacks = true;
    const readsBefore = getSessionReads();

    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() => expect(getSessionReads()).toBeGreaterThan(readsBefore));
    await waitFor(() =>
      expect(controls.submit).toHaveProperty("disabled", true),
    );

    expect(
      screen.queryByText(copy("callcenter.loadingWorkspace.title")),
    ).toBeNull();
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    fireEvent.submit(controls.form);
    await Promise.resolve();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    fireEvent.change(controls.agent, { target: { value: "agent-other" } });
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
    expect(controls.submit).toHaveProperty("disabled", false);
    fireEvent.submit(controls.form);

    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({
      agentId: "agent-other",
      callerPhone: "0900001783",
    });
    expect(sessions[0]).toMatchObject({
      callId: "CALL-20260410-000001",
      agentId: ME,
      callerPhone: "0900000777",
      status: "active",
    });

    for (const resolveDeferred of deferredResolvers) {
      resolveDeferred(Response.json({ data: { items: [] } }));
    }
    await waitFor(() =>
      expect(
        screen.queryByText(copy("callcenter.loadingWorkspace.title")),
      ).toBeNull(),
    );
  }, 15000);

  it("applies refreshed GET sessions 403 AUTH_SCOPE_DENIED immediately while GET callbacks is deferred, then recovers", async () => {
    let deferCallbacks = false;
    let denySessions = false;
    const deferredResolvers: Array<(response: Response) => void> = [];
    const { opened, mutations, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: (currentSessions) => {
        if (denySessions) {
          return Response.json(
            {
              error: {
                code: "AUTH_SCOPE_DENIED",
                message:
                  "Bootstrap identity is missing one or more required scopes.",
              },
            },
            { status: 403 },
          );
        }
        return Response.json({ data: { items: currentSessions } });
      },
      callbacksResponse: () => {
        if (!deferCallbacks) {
          return Response.json({ data: { items: [] } });
        }
        return new Promise<Response>((resolveResponse) => {
          deferredResolvers.push(resolveResponse);
        });
      },
    });
    await waitForAvailableEmptyEntries();

    const emptyEntry = openButtons()[1]!;
    await fillAgent(`  ${ME}  `, emptyEntry);

    deferCallbacks = true;
    denySessions = true;
    const readsBeforeDeny = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeDeny),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull(),
    );

    const deniedButtons = openButtons();
    expect(deniedButtons).toHaveLength(2);
    expect(deniedButtons[0]).toHaveProperty("disabled", true);
    expect(deniedButtons[1]).toHaveProperty("disabled", true);
    expect(
      screen.queryByText(copy("callcenter.loadingWorkspace.title")),
    ).toBeNull();
    fireEvent.click(deniedButtons[0]!);
    fireEvent.click(deniedButtons[1]!);
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    denySessions = false;
    const readsBeforeRecover = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));
    expect(
      screen.queryByText(copy("callcenter.loadingWorkspace.title")),
    ).toBeNull();

    const recovered = await fillAgent(ME, openButton());
    expect(recovered.submit).toHaveProperty("disabled", false);
    fireEvent.submit(recovered.form);
    await waitFor(() => expect(opened).toHaveLength(1));

    for (const resolveDeferred of deferredResolvers) {
      resolveDeferred(Response.json({ data: { items: [] } }));
    }
  }, 15000);

  it("keeps entry enabled and clears loading across 5s polling when GET callbacks stays deferred, and drops stale out-of-order sessions", async () => {
    const colleague = makeSession({
      callId: "CALL-COLLEAGUE-01",
      agentId: "agent-colleague",
      callerPhone: "0900000888",
    });
    const deferredCallbacks: Array<(response: Response) => void> = [];
    let nextSessionsOverride: (() => Promise<Response> | Response) | null =
      null;
    const { opened, sessions, getSessionReads } = await mount({
      sessions: [colleague],
      waitForInitialLoad: false,
      sessionsResponse: async (currentSessions) => {
        if (nextSessionsOverride) {
          const fn = nextSessionsOverride;
          nextSessionsOverride = null;
          return await fn();
        }
        return Response.json({ data: { items: currentSessions } });
      },
      callbacksResponse: () =>
        new Promise<Response>((resolveResponse) => {
          deferredCallbacks.push(resolveResponse);
        }),
    });

    await screen.findAllByText("CALL-COLLEAGUE-01", { exact: false });
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));
    expect(
      screen.queryByText(copy("callcenter.loadingWorkspace.title")),
    ).toBeNull();

    const readsAfterInitial = getSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsAfterInitial),
    );
    const readsAfterPoll1 = getSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsAfterPoll1),
    );
    expect(openButton()).toHaveProperty("disabled", false);
    expect(
      screen.queryByText(copy("callcenter.loadingWorkspace.title")),
    ).toBeNull();

    // Start slow stale sessions request A (returns empty list), then request B
    // (returns active ME) which resolves FIRST, then resolve stale A AFTER B.
    let resolveStaleA!: (response: Response) => void;
    nextSessionsOverride = () =>
      new Promise<Response>((resolveResponse) => {
        resolveStaleA = resolveResponse;
      });
    const readsBeforeStaleA = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeStaleA),
    );

    const meActive = makeSession({
      callId: "CALL-ME-NEWER",
      agentId: ME,
      callerPhone: "0900000777",
    });
    nextSessionsOverride = () =>
      Response.json({ data: { items: [colleague, meActive] } });
    const readsBeforeNewerB = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeNewerB),
    );
    await screen.findAllByText("CALL-ME-NEWER", { exact: false });
    expect(
      screen.queryByText(copy("callcenter.loadingWorkspace.title")),
    ).toBeNull();

    const controls = await fillAgent(ME, openButton());
    expect(controls.submit).toHaveProperty("disabled", true);

    // Resolve stale A with empty list — must NOT overturn newer ME active block.
    resolveStaleA(Response.json({ data: { items: [] } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(controls.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    // Also verify stale empty response cannot overturn newer 403 permission denial.
    let resolveStaleC!: (response: Response) => void;
    nextSessionsOverride = () =>
      new Promise<Response>((resolveResponse) => {
        resolveStaleC = resolveResponse;
      });
    const readsBeforeStaleC = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeStaleC),
    );

    nextSessionsOverride = () =>
      Response.json(
        {
          error: {
            code: "AUTH_SCOPE_DENIED",
            message:
              "Bootstrap identity is missing one or more required scopes.",
          },
        },
        { status: 403 },
      );
    const readsBeforeDenyD = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeDenyD),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", true));

    resolveStaleC(Response.json({ data: { items: [colleague] } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(openButton()).toHaveProperty("disabled", true);
    expect(opened).toHaveLength(0);
    expect(sessions[0]).toMatchObject({
      callId: "CALL-COLLEAGUE-01",
      agentId: "agent-colleague",
      status: "active",
    });

    for (const resolveDeferred of deferredCallbacks) {
      resolveDeferred(Response.json({ data: { items: [] } }));
    }
  }, 15000);

  it("verifies server state after lost POST response when session was created and blocks same-agent retry", async () => {
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      openSessionResponse: async (command, currentSessions, attempt) => {
        if (attempt === 1) {
          currentSessions.push(
            makeSession({
              callId: "CALL-20260410-000001",
              callType:
                (command.callType as CallSessionRecord["callType"]) ??
                "complaint",
              agentId: String(command.agentId),
              callerPhone: String(command.callerPhone),
              status: "active",
            }),
          );
          throw new TypeError("Failed to fetch");
        }
        opened.push(command);
        const created = makeSession({
          callId: `CALL-20260410-00000${currentSessions.length + 1}`,
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          callType:
            (command.callType as CallSessionRecord["callType"]) ?? "complaint",
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent(ME, openButton());
    fireEvent.change(controls.form.querySelector("select")!, {
      target: { value: "complaint" },
    });
    const readsBefore = getSessionReads();
    fireEvent.submit(controls.form);

    await waitFor(() => expect(getSessionReads()).toBeGreaterThan(readsBefore));
    await screen.findByText("Failed to fetch", { exact: false });
    await screen.findAllByText("CALL-20260410-000001", { exact: false });
    expect(mutations).toHaveLength(1);
    expect(controls.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    fireEvent.submit(controls.form);
    await Promise.resolve();
    expect(mutations).toHaveLength(1);
    expect(
      sessions.filter(
        (item) => item.agentId === ME && item.status === "active",
      ),
    ).toHaveLength(1);

    fireEvent.change(controls.agent, { target: { value: "agent-other" } });
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
    expect(controls.submit).toHaveProperty("disabled", false);
    fireEvent.submit(controls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(mutations).toHaveLength(2);
    expect(opened[0]).toMatchObject({
      agentId: "agent-other",
      callerPhone: "0900001783",
    });
    expect(sessions[0]).toMatchObject({
      callId: "CALL-20260410-000001",
      agentId: ME,
      status: "active",
    });
  }, 15000);

  it("allows manual retry without auto-retry after lost POST response when server confirms no session was created", async () => {
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      openSessionResponse: async (command, currentSessions, attempt) => {
        if (attempt === 1) {
          throw new TypeError("Failed to fetch");
        }
        opened.push(command);
        const created = makeSession({
          callId: "CALL-20260410-000001",
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent(ME, openButton());
    const readsBefore = getSessionReads();
    fireEvent.submit(controls.form);

    await waitFor(() => expect(getSessionReads()).toBeGreaterThan(readsBefore));
    await screen.findByText("Failed to fetch", { exact: false });
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(0);
    await waitFor(() =>
      expect(controls.submit).toHaveProperty("disabled", false),
    );
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();

    fireEvent.submit(controls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(mutations).toHaveLength(2);
    expect(sessions).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      agentId: ME,
      callerPhone: "0900001783",
    });
  }, 15000);

  it.each([
    ["session was created on server", true],
    ["session was not created on server", false],
  ])(
    "blocks same-agent retry when lost POST verification readback fails with 503 (%s) until refresh recovers",
    async (_label, createdOnServer) => {
      let failSessionsRead = false;
      const { opened, mutations, sessions, getSessionReads } = await mount({
        sessions: [],
        sessionsResponse: (currentSessions) => {
          if (failSessionsRead) {
            return Response.json(
              {
                error: {
                  code: "VERIFY_503",
                  message: "Verification readback unavailable",
                },
              },
              { status: 503 },
            );
          }
          return Response.json({ data: { items: currentSessions } });
        },
        openSessionResponse: async (command, currentSessions, attempt) => {
          if (attempt === 1) {
            failSessionsRead = true;
            if (createdOnServer) {
              currentSessions.push(
                makeSession({
                  callId: "CALL-20260410-000001",
                  agentId: String(command.agentId),
                  callerPhone: String(command.callerPhone),
                  status: "active",
                }),
              );
            }
            throw new TypeError("Failed to fetch");
          }
          opened.push(command);
          const created = makeSession({
            callId: "CALL-20260410-000002",
            agentId: String(command.agentId),
            callerPhone: String(command.callerPhone),
            status: "active",
          });
          currentSessions.push(created);
          return Response.json({ data: created });
        },
      });
      await waitForAvailableEmptyEntries();

      const controls = await fillAgent(ME, openButton());
      const readsBefore = getSessionReads();
      fireEvent.submit(controls.form);

      await waitFor(() =>
        expect(getSessionReads()).toBeGreaterThan(readsBefore),
      );
      await waitFor(() =>
        expect(controls.submit).toHaveProperty("disabled", true),
      );
      expect(mutations).toHaveLength(1);

      fireEvent.submit(controls.form);
      await Promise.resolve();
      expect(mutations).toHaveLength(1);

      // Padded same agent remains blocked; another agent is allowed.
      fireEvent.change(controls.agent, { target: { value: `  ${ME}  ` } });
      expect(controls.submit).toHaveProperty("disabled", true);
      fireEvent.change(controls.agent, { target: { value: "agent-other" } });
      expect(controls.submit).toHaveProperty("disabled", false);
      fireEvent.change(controls.agent, { target: { value: ME } });
      expect(controls.submit).toHaveProperty("disabled", true);

      // Recover verification readback.
      failSessionsRead = false;
      const readsBeforeRecover = getSessionReads();
      fireEvent.click(
        screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
      );
      await waitFor(() =>
        expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
      );

      if (createdOnServer) {
        await screen.findAllByText("CALL-20260410-000001", { exact: false });
        expect(controls.submit).toHaveProperty("disabled", true);
        expect(
          screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
        ).toBeTruthy();
        fireEvent.submit(controls.form);
        await Promise.resolve();
        expect(mutations).toHaveLength(1);
        expect(sessions).toHaveLength(1);
      } else {
        await waitFor(() =>
          expect(controls.submit).toHaveProperty("disabled", false),
        );
        expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
        fireEvent.submit(controls.form);
        await waitFor(() => expect(opened).toHaveLength(1));
        expect(mutations).toHaveLength(2);
        expect(sessions).toHaveLength(1);
      }
    },
    15000,
  );

  it("keeps a held GET sessions 200 active same-agent block when a newer GET sessions 503 resolves first", async () => {
    let nextOverride: (() => Response | Promise<Response>) | null = null;
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        if (nextOverride) {
          const fn = nextOverride;
          nextOverride = null;
          return await fn();
        }
        return Response.json({ data: { items: currentSessions } });
      },
    });
    await waitForAvailableEmptyEntries();

    const emptyEntry = openButtons()[1]!;
    const controls = await fillAgent(`  ${ME}  `, emptyEntry);
    fireEvent.change(controls.form.querySelector("select")!, {
      target: { value: "complaint" },
    });
    expect(controls.submit).toHaveProperty("disabled", false);

    // Server creates an active session for ME before #2 is issued.
    const existing = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
      callerPhone: "0900000777",
      status: "active",
    });
    sessions.push(existing);

    // Hold GET #2 (200 containing active ME session).
    let resolveGet2!: (response: Response) => void;
    nextOverride = () =>
      new Promise<Response>((resolveResponse) => {
        resolveGet2 = resolveResponse;
      });
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Trigger 5s polling GET #3 which resolves FIRST with 503.
    nextOverride = () =>
      Response.json(
        {
          error: {
            code: "POLL_503",
            message: "Transient sessions 503",
          },
        },
        { status: 503 },
      );
    const readsBeforeGet3 = getSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet3),
    );
    await screen.findByText("Transient sessions 503", { exact: false });

    // Now release held GET #2 (200 with active ME session).
    resolveGet2(Response.json({ data: { items: [existing] } }));
    await screen.findAllByText("CALL-20260410-000001", { exact: false });
    await waitFor(() =>
      expect(controls.submit).toHaveProperty("disabled", true),
    );
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    fireEvent.submit(controls.form);
    await Promise.resolve();
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    // Switching to another agent still works.
    fireEvent.change(controls.agent, { target: { value: "agent-other" } });
    expect(controls.submit).toHaveProperty("disabled", false);
    fireEvent.submit(controls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({ agentId: "agent-other" });
    expect(sessions[0]).toMatchObject({
      callId: "CALL-20260410-000001",
      agentId: ME,
      status: "active",
    });

    // Close ME's call and recover with GET #4 200 -> 503 error clears and ME can open again.
    existing.status = "closed";
    existing.endedAt = new Date().toISOString();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Transient sessions 503", { exact: false }),
      ).toBeNull(),
    );
    const recovered = await fillAgent(ME, openButton());
    expect(recovered.submit).toHaveProperty("disabled", false);
    fireEvent.submit(recovered.form);
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]).toMatchObject({ agentId: ME });
  }, 15000);

  it("keeps a held GET sessions 403 AUTH_SCOPE_DENIED when a newer GET sessions 503 resolves first, then recovers", async () => {
    let nextOverride: (() => Response | Promise<Response>) | null = null;
    const { opened, mutations, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        if (nextOverride) {
          const fn = nextOverride;
          nextOverride = null;
          return await fn();
        }
        return Response.json({ data: { items: currentSessions } });
      },
    });
    await waitForAvailableEmptyEntries();

    await fillAgent(`  ${ME}  `, openButtons()[1]!);

    // Hold GET #2 (403 AUTH_SCOPE_DENIED).
    let resolveGet2!: (response: Response) => void;
    nextOverride = () =>
      new Promise<Response>((resolveResponse) => {
        resolveGet2 = resolveResponse;
      });
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Trigger GET #3 (503) which resolves FIRST.
    nextOverride = () =>
      Response.json(
        {
          error: {
            code: "POLL_503",
            message: "Temporary read failure",
          },
        },
        { status: 503 },
      );
    const readsBeforeGet3 = getSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet3),
    );
    await screen.findByText("Temporary read failure", { exact: false });

    // Release held GET #2 (403 AUTH_SCOPE_DENIED).
    resolveGet2(
      Response.json(
        {
          error: {
            code: "AUTH_SCOPE_DENIED",
            message:
              "Bootstrap identity is missing one or more required scopes.",
          },
        },
        { status: 403 },
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull(),
    );
    const deniedButtons = openButtons();
    expect(deniedButtons).toHaveLength(2);
    expect(deniedButtons[0]).toHaveProperty("disabled", true);
    expect(deniedButtons[1]).toHaveProperty("disabled", true);
    fireEvent.click(deniedButtons[0]!);
    fireEvent.click(deniedButtons[1]!);
    expect(opened).toHaveLength(0);
    expect(mutations).toHaveLength(0);

    // Recovery GET #4 (200 []) re-enables both entries.
    const readsBeforeRecover = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));
    const recovered = await fillAgent(ME, openButton());
    expect(recovered.submit).toHaveProperty("disabled", false);
    fireEvent.submit(recovered.form);
    await waitFor(() => expect(opened).toHaveLength(1));
  }, 15000);

  it("prevents double-submit while POST is in flight, then unblocks another agent even when post-POST GET #2 stays delayed", async () => {
    let resolvePost1!: (response: Response) => void;
    let holdNextGet = false;
    let resolveGet2!: (response: Response) => void;
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: (currentSessions) => {
        if (holdNextGet) {
          holdNextGet = false;
          const snapshot = currentSessions.map((item) => structuredClone(item));
          return new Promise<Response>((resolveResponse) => {
            resolveGet2 = () =>
              resolveResponse(Response.json({ data: { items: snapshot } }));
          });
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions, attempt) => {
        if (attempt === 1) {
          return new Promise<Response>((resolveResponse) => {
            resolvePost1 = (response) => resolveResponse(response);
          });
        }
        opened.push(command);
        const created = makeSession({
          callId: "CALL-20260410-000002",
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const first = await fillAgent(ME, openButtons()[1]!);
    fireEvent.submit(first.form);

    // While POST #1 is in flight, double submit must be blocked and button shows "Opening...".
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: new RegExp(copy("callcenter.form.opening")),
        }),
      ).toHaveProperty("disabled", true),
    );
    fireEvent.submit(first.form);
    await Promise.resolve();
    expect(mutations).toHaveLength(1);

    // Complete POST #1 (201), while holding its immediate follow-up GET #2.
    holdNextGet = true;
    const created1 = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
      callerPhone: "0900001783",
      status: "active",
    });
    sessions.push(created1);
    opened.push({ agentId: ME, callerPhone: "0900001783" });
    resolvePost1(Response.json({ data: created1 }, { status: 201 }));

    await screen.findAllByText("CALL-20260410-000001", { exact: false });
    const reopened = await openIntakeFrom(openButton());
    fireEvent.change(reopened.phone, { target: { value: "0900002222" } });
    fireEvent.change(reopened.agent, { target: { value: ME } });
    expect(reopened.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    fireEvent.change(reopened.agent, { target: { value: "agent-other" } });

    // Newer manual refresh #3 and 5s poll #4 both return 200 [000001].
    const readsBeforeGet3 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet3),
    );
    const readsBeforeGet4 = getSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet4),
    );

    // agent-other must NOT be stuck in "Opening..." while delayed GET #2 is still held.
    expect(reopened.submit.textContent).not.toContain(
      copy("callcenter.form.opening"),
    );
    expect(reopened.submit).toHaveProperty("disabled", false);
    fireEvent.submit(reopened.form);
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]).toMatchObject({
      agentId: "agent-other",
      callerPhone: "0900002222",
    });

    // Releasing stale delayed GET #2 (containing only 000001) must NOT wipe 000002.
    resolveGet2(Response.json({ data: { items: [created1] } }));
    await Promise.resolve();
    await Promise.resolve();
    await screen.findAllByText("CALL-20260410-000002", { exact: false });
    const checkOther = await fillAgent("agent-other", openButton());
    expect(checkOther.submit).toHaveProperty("disabled", true);
  }, 15000);

  it("unblocks another agent after lost POST response when verification GET #2 stays delayed and refresh #3/#4 succeed", async () => {
    let holdNextGet = false;
    let resolveGet2!: () => void;
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: (currentSessions) => {
        if (holdNextGet) {
          holdNextGet = false;
          const snapshot = currentSessions.map((item) => structuredClone(item));
          return new Promise<Response>((resolveResponse) => {
            resolveGet2 = () =>
              resolveResponse(Response.json({ data: { items: snapshot } }));
          });
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions, attempt) => {
        if (attempt === 1) {
          holdNextGet = true;
          currentSessions.push(
            makeSession({
              callId: "CALL-20260410-000001",
              agentId: String(command.agentId),
              callerPhone: String(command.callerPhone),
              status: "active",
            }),
          );
          throw new TypeError("Failed to fetch");
        }
        opened.push(command);
        const created = makeSession({
          callId: "CALL-20260410-000002",
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent(ME, openButtons()[1]!);
    fireEvent.submit(controls.form);

    // Wait for abort error; verification GET #2 is still held.
    await screen.findByText("Failed to fetch", { exact: false });
    expect(mutations).toHaveLength(1);
    expect(controls.submit).toHaveProperty("disabled", true);
    expect(controls.submit.textContent).not.toContain(
      copy("callcenter.form.opening"),
    );

    // Switch to agent-other immediately -> ready, not stuck in "Opening...".
    fireEvent.change(controls.agent, { target: { value: "agent-other" } });
    expect(controls.submit).toHaveProperty("disabled", false);
    expect(controls.submit.textContent).not.toContain(
      copy("callcenter.form.opening"),
    );

    // Refresh #3 and poll #4 return 200 [000001]; ME is now verified active.
    const readsBeforeGet3 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet3),
    );
    const readsBeforeGet4 = getSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet4),
    );
    await screen.findAllByText("CALL-20260410-000001", { exact: false });

    // Confirm ME is blocked as active while agent-other submits immediately.
    fireEvent.change(controls.agent, { target: { value: ME } });
    expect(controls.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    fireEvent.change(controls.agent, { target: { value: "agent-other" } });
    expect(controls.submit).toHaveProperty("disabled", false);
    fireEvent.submit(controls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({ agentId: "agent-other" });
    expect(sessions).toHaveLength(2);

    // Releasing delayed GET #2 must not wipe 000002.
    resolveGet2();
    await Promise.resolve();
    await Promise.resolve();
    await screen.findAllByText("CALL-20260410-000002", { exact: false });
  }, 15000);

  it("handles Object.prototype property names like constructor and toString as valid agentIds", async () => {
    let failSessionsRead = false;
    const { opened, mutations } = await mount({
      sessions: [],
      sessionsResponse: (currentSessions) => {
        if (failSessionsRead) {
          return Response.json(
            { error: { code: "VERIFY_503", message: "Verify unavailable" } },
            { status: 503 },
          );
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions) => {
        if (command.agentId === "toString") {
          failSessionsRead = true;
          throw new TypeError("Failed to fetch");
        }
        opened.push(command);
        const created = makeSession({
          callId: "CALL-PROTO-001",
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent("constructor", openButton());
    expect(controls.submit).toHaveProperty("disabled", false);
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();

    fireEvent.change(controls.agent, { target: { value: "toString" } });
    expect(controls.submit).toHaveProperty("disabled", false);
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();

    // Submit "constructor" -> succeeds and then blocks "constructor" while keeping "toString" ready.
    fireEvent.change(controls.agent, { target: { value: "constructor" } });
    fireEvent.submit(controls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({ agentId: "constructor" });

    const nextControls = await fillAgent("constructor", openButton());
    expect(nextControls.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();

    // Uncertain POST failure for "toString" blocks "toString" without blocking "valueOf".
    fireEvent.change(nextControls.agent, { target: { value: "toString" } });
    expect(nextControls.submit).toHaveProperty("disabled", false);
    fireEvent.submit(nextControls.form);
    await waitFor(() => expect(mutations).toHaveLength(2));
    await waitFor(() =>
      expect(nextControls.submit).toHaveProperty("disabled", true),
    );

    fireEvent.change(nextControls.agent, { target: { value: "valueOf" } });
    expect(nextControls.submit).toHaveProperty("disabled", false);
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
  }, 15000);

  it("separates read vs write permission denial across late GET 200, polling, disallowed realm, 503, stale auth response, and recovery", async () => {
    let authStatus = 200;
    let authRealm = "ops";
    let authScopes: string[] = ["callcenter:read"];
    let allowWrite = false;
    let nextSessionsOverride: (() => Response | Promise<Response>) | null =
      null;
    let nextAuthOverride: (() => Response | Promise<Response>) | null = null;

    const { opened, mutations, getSessionReads, getAuthSessionReads } =
      await mount({
        sessions: [],
        sessionsResponse: async (currentSessions) => {
          if (nextSessionsOverride) {
            const fn = nextSessionsOverride;
            nextSessionsOverride = null;
            return await fn();
          }
          return Response.json({ data: { items: currentSessions } });
        },
        authSessionResponse: async () => {
          if (nextAuthOverride) {
            const fn = nextAuthOverride;
            nextAuthOverride = null;
            return await fn();
          }
          if (authStatus !== 200) {
            return Response.json(
              { error: { code: "AUTH_CHECK_FAILED", message: "unavailable" } },
              { status: authStatus },
            );
          }
          return Response.json({
            data: {
              active: true,
              identity: {
                realm: authRealm,
                scopes: authScopes,
              },
            },
          });
        },
        openSessionResponse: async (command, currentSessions) => {
          if (!allowWrite) {
            return Response.json(
              {
                error: {
                  code: "AUTH_SCOPE_DENIED",
                  message:
                    "Bootstrap identity is missing one or more required scopes.",
                },
              },
              { status: 403 },
            );
          }
          opened.push(command);
          const created = makeSession({
            callId: "CALL-WRITE-RECOVERED",
            agentId: String(command.agentId),
            callerPhone: String(command.callerPhone),
            status: "active",
          });
          currentSessions.push(created);
          return Response.json({ data: created }, { status: 201 });
        },
      });

    await waitForAvailableEmptyEntries();

    // Start a held manual GET /api/callcenter/sessions 200 BEFORE the POST 403.
    let resolveLateGet!: (response: Response) => void;
    nextSessionsOverride = () =>
      new Promise<Response>((resolveResponse) => {
        resolveLateGet = resolveResponse;
      });
    const readsBeforeLate = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeLate),
    );

    // Open intake and submit POST -> 403 AUTH_SCOPE_DENIED.
    const controls = await fillAgent(ME, openButton());
    fireEvent.submit(controls.form);
    await waitFor(() => expect(mutations).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: new RegExp(
            `${copy("callcenter.form.openSession")}|${copy("callcenter.form.opening")}`,
          ),
        }),
      ).toBeNull(),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", true));

    // Releasing the late GET sessions 200 clears loading but must NOT re-enable the open buttons.
    resolveLateGet(Response.json({ data: { items: [] } }));
    await waitFor(() =>
      expect(
        screen.queryByText(copy("callcenter.loadingWorkspace.title")),
      ).toBeNull(),
    );
    await Promise.resolve();
    expect(openButtons()).toHaveLength(2);
    expect(openButtons()[0]).toHaveProperty("disabled", true);
    expect(openButtons()[1]).toHaveProperty("disabled", true);

    // Normal 5s poll with GET sessions 200 and read-only /api/auth/session must NOT re-enable.
    const authReadsBeforePoll = getAuthSessionReads();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBeforePoll),
    );
    expect(openButtons()[0]).toHaveProperty("disabled", true);
    expect(openButtons()[1]).toHaveProperty("disabled", true);

    // Disallowed realm with write scope must keep buttons disabled.
    authRealm = "platform";
    authScopes = ["callcenter:read", "callcenter:write"];
    const authReadsBeforeRealm = getAuthSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBeforeRealm),
    );
    expect(openButtons()[0]).toHaveProperty("disabled", true);
    expect(openButtons()[1]).toHaveProperty("disabled", true);

    // Auth session 503 must keep buttons disabled.
    authRealm = "ops";
    authStatus = 503;
    const authReadsBefore503 = getAuthSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBefore503),
    );
    expect(openButtons()[0]).toHaveProperty("disabled", true);
    expect(openButtons()[1]).toHaveProperty("disabled", true);

    // Restore valid write permission on server and refresh -> buttons re-enable.
    authStatus = 200;
    authRealm = "ops";
    authScopes = ["callcenter:read", "callcenter:write"];
    const authReadsBeforeRestore = getAuthSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBeforeRestore),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));
    expect(openButtons()[1]).toHaveProperty("disabled", false);

    // Also verify a stale held /api/auth/session (with write scope) started BEFORE
    // a new POST 403 cannot overturn the newer POST 403.
    const denyAgain = await fillAgent(ME, openButton());
    fireEvent.submit(denyAgain.form);
    await waitFor(() => expect(mutations).toHaveLength(2));
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", true));

    // Hold an auth check that will claim write access, then trigger another refresh+POST cycle.
    let resolveStaleAuth!: (response: Response) => void;
    nextAuthOverride = () =>
      new Promise<Response>((resolveResponse) => {
        resolveStaleAuth = resolveResponse;
      });
    const authReadsBeforeStale = getAuthSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBeforeStale),
    );

    // Newer auth check succeeds -> re-enable, then POST returns 403 again.
    const authReadsBeforeNewer = getAuthSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBeforeNewer),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));

    const thirdAttempt = await fillAgent(ME, openButton());
    fireEvent.submit(thirdAttempt.form);
    await waitFor(() => expect(mutations).toHaveLength(3));
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", true));

    // Release stale auth response claiming write access -> MUST NOT overturn the newer POST 403.
    resolveStaleAuth(
      Response.json({
        data: {
          active: true,
          identity: {
            realm: "ops",
            scopes: ["callcenter:read", "callcenter:write"],
          },
        },
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await waitFor(() =>
      expect(
        screen.queryByText(copy("callcenter.loadingWorkspace.title")),
      ).toBeNull(),
    );
    expect(openButtons()).toHaveLength(2);
    expect(openButtons()[0]).toHaveProperty("disabled", true);
    expect(openButtons()[1]).toHaveProperty("disabled", true);

    // Finally allow real write + refresh -> 1 session created.
    allowWrite = true;
    const authReadsBeforeFinal = getAuthSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getAuthSessionReads()).toBeGreaterThan(authReadsBeforeFinal),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));
    const finalControls = await fillAgent(ME, openButton());
    fireEvent.submit(finalControls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({ agentId: ME });
  }, 15000);

  it("keeps held GET sessions 200 active agent-me block across intervening agent-other POST 201 and GET 503, preserves agent-other, and allows third agent", async () => {
    const queue: Array<() => Response | Promise<Response>> = [];
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        const next = queue.shift();
        if (next) {
          return await next();
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions) => {
        opened.push(command);
        const callSeq = currentSessions.length + 1;
        const created = makeSession({
          callId: `CALL-20260410-00000${callSeq}`,
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          callType:
            (command.callType as CallSessionRecord["callType"]) ?? "booking",
          agentIdentityAnnounced: Boolean(command.agentIdentityAnnounced),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent("agent-other", openButtons()[1]!);
    fireEvent.change(controls.form.querySelector("select")!, {
      target: { value: "complaint" },
    });
    const checkbox = controls.form.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    fireEvent.click(checkbox);
    expect(controls.submit).toHaveProperty("disabled", false);

    // Server creates an active session for ME before GET #2 is issued.
    const existingMe = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
      callerPhone: "0900000777",
      status: "active",
    });
    sessions.push(existingMe);

    // Hold GET #2 (200 containing active ME session).
    let resolveGet2!: (response: Response) => void;
    queue.push(
      () =>
        new Promise<Response>((resolveResponse) => {
          resolveGet2 = resolveResponse;
        }),
    );
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Post-POST GET #3 will fail with 503.
    queue.push(() =>
      Response.json(
        {
          error: {
            code: "POST_REFRESH_503",
            message: "Post-open sessions 503",
          },
        },
        { status: 503 },
      ),
    );

    // Submit agent-other -> POST 201 CALL-20260410-000002, then GET #3 fails 503.
    fireEvent.submit(controls.form);
    await screen.findAllByText("CALL-20260410-000002", { exact: false });
    await screen.findByText("Post-open sessions 503", { exact: false });
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(1);

    // Release held GET #2 (200 [000001]).
    resolveGet2(Response.json({ data: { items: [existingMe] } }));
    await screen.findAllByText("CALL-20260410-000001", { exact: false });
    // Stale GET #2 must NOT wipe locally confirmed CALL-20260410-000002.
    expect(
      screen.getAllByText("CALL-20260410-000002", { exact: false }).length,
    ).toBeGreaterThan(0);

    // Reopen intake from header and enter padded agent-me -> must be blocked.
    const reopened = await fillAgent(`  ${ME}  `, openButton());
    expect(reopened.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();
    fireEvent.submit(reopened.form);
    await Promise.resolve();
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(1);

    // agent-other must remain blocked as active.
    fireEvent.change(reopened.agent, { target: { value: "agent-other" } });
    expect(reopened.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();
    fireEvent.submit(reopened.form);
    await Promise.resolve();
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(1);

    // Third agent can still open.
    fireEvent.change(reopened.agent, { target: { value: "agent-third" } });
    expect(reopened.submit).toHaveProperty("disabled", false);
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
    fireEvent.submit(reopened.form);
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]).toMatchObject({ agentId: "agent-third" });
    await screen.findAllByText("CALL-20260410-000003", { exact: false });

    // Recovery GET clears 503 error and all 3 active sessions remain intact.
    const readsBeforeRecover = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Post-open sessions 503", { exact: false }),
      ).toBeNull(),
    );
    expect(sessions).toHaveLength(3);
    expect(
      sessions.map((item) => [item.callId, item.agentId, item.status]),
    ).toEqual([
      ["CALL-20260410-000001", ME, "active"],
      ["CALL-20260410-000002", "agent-other", "active"],
      ["CALL-20260410-000003", "agent-third", "active"],
    ]);
  }, 15000);

  it("keeps held GET sessions 200 active agent-me block across intervening agent-other uncertain 503 POST and verification GET 503, keeps agent-other unverified, and allows third agent", async () => {
    const queue: Array<() => Response | Promise<Response>> = [];
    const { opened, mutations, sessions, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        const next = queue.shift();
        if (next) {
          return await next();
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions, attempt) => {
        if (attempt === 1) {
          return Response.json(
            {
              error: {
                code: "OPEN_503",
                message: "Open session outcome uncertain",
              },
            },
            { status: 503 },
          );
        }
        opened.push(command);
        const created = makeSession({
          callId: "CALL-20260410-000002",
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent("agent-other", openButtons()[1]!);

    // Server creates an active session for ME before GET #2 is issued.
    const existingMe = makeSession({
      callId: "CALL-20260410-000001",
      agentId: ME,
      callerPhone: "0900000777",
      status: "active",
    });
    sessions.push(existingMe);

    // Hold GET #2 (200 [000001]).
    let resolveGet2!: (response: Response) => void;
    queue.push(
      () =>
        new Promise<Response>((resolveResponse) => {
          resolveGet2 = resolveResponse;
        }),
    );
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Verification GET #3 fails with 503.
    queue.push(() =>
      Response.json(
        {
          error: {
            code: "VERIFY_503",
            message: "Verification sessions 503",
          },
        },
        { status: 503 },
      ),
    );

    // Submit agent-other -> POST 503 (uncertain), then verification GET #3 fails 503.
    fireEvent.submit(controls.form);
    await waitFor(() => expect(mutations).toHaveLength(1));
    await screen.findByText("Verification sessions 503", { exact: false });
    expect(controls.submit).toHaveProperty("disabled", true);

    // Release held GET #2 (200 [000001]).
    resolveGet2(Response.json({ data: { items: [existingMe] } }));
    await screen.findAllByText("CALL-20260410-000001", { exact: false });

    // agent-other must remain unverified-disabled (stale GET #2 must NOT clear it).
    expect(controls.submit).toHaveProperty("disabled", true);
    expect(screen.queryByText(copy("callcenter.intake.ready"))).toBeNull();
    fireEvent.submit(controls.form);
    await Promise.resolve();
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(0);

    // Switching to padded agent-me must be blocked by active session.
    fireEvent.change(controls.agent, { target: { value: `  ${ME}  ` } });
    expect(controls.submit).toHaveProperty("disabled", true);
    expect(
      screen.getByText(copy("callcenter.intake.blockedByActiveSession")),
    ).toBeTruthy();
    fireEvent.submit(controls.form);
    await Promise.resolve();
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(0);

    // Third agent can still open immediately.
    fireEvent.change(controls.agent, { target: { value: "agent-third" } });
    expect(controls.submit).toHaveProperty("disabled", false);
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
    fireEvent.submit(controls.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({ agentId: "agent-third" });

    // Recovery GET confirms agent-other was not created and clears unverified lock.
    const readsBeforeRecover = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
    );
    await waitFor(() =>
      expect(
        screen.queryByText("Verification sessions 503", { exact: false }),
      ).toBeNull(),
    );
    const recoveredOther = await fillAgent("agent-other", openButton());
    expect(recoveredOther.submit).toHaveProperty("disabled", false);
    expect(screen.getByText(copy("callcenter.intake.ready"))).toBeTruthy();
  }, 15000);

  it("applies held GET sessions 403 AUTH_SCOPE_DENIED across intervening agent-other POST 201 and GET 503, then recovers", async () => {
    const queue: Array<() => Response | Promise<Response>> = [];
    const { opened, mutations, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        const next = queue.shift();
        if (next) {
          return await next();
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions) => {
        opened.push(command);
        const created = makeSession({
          callId: `CALL-20260410-00000${currentSessions.length + 2}`,
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent("agent-other", openButtons()[1]!);

    // Hold GET #2 (403 AUTH_SCOPE_DENIED).
    let resolveGet2!: (response: Response) => void;
    queue.push(
      () =>
        new Promise<Response>((resolveResponse) => {
          resolveGet2 = resolveResponse;
        }),
    );
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Post-POST GET #3 returns 503.
    queue.push(() =>
      Response.json(
        {
          error: {
            code: "POST_REFRESH_503",
            message: "Post-open sessions 503",
          },
        },
        { status: 503 },
      ),
    );

    // Submit agent-other -> POST 201, then GET #3 503.
    fireEvent.submit(controls.form);
    await screen.findAllByText("CALL-20260410-000002", { exact: false });
    await screen.findByText("Post-open sessions 503", { exact: false });
    expect(mutations).toHaveLength(1);

    // Reopen intake from header and fill ME before releasing held GET #2 403.
    const reopened = await fillAgent(ME, openButton());
    expect(reopened.submit).toHaveProperty("disabled", false);

    resolveGet2(
      Response.json(
        {
          error: {
            code: "AUTH_SCOPE_DENIED",
            message:
              "Bootstrap identity is missing one or more required scopes.",
          },
        },
        { status: 403 },
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull(),
    );
    expect(openButton()).toHaveProperty("disabled", true);
    fireEvent.click(openButton());
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(1);

    // Recovery GET #4 (200 [000002]) re-enables entry, keeps agent-other blocked, allows ME.
    const readsBeforeRecover = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));

    const checkOther = await fillAgent("agent-other", openButton());
    expect(checkOther.submit).toHaveProperty("disabled", true);
    fireEvent.change(checkOther.agent, { target: { value: ME } });
    expect(checkOther.submit).toHaveProperty("disabled", false);
    fireEvent.submit(checkOther.form);
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]).toMatchObject({ agentId: ME });
  }, 15000);

  it("applies held GET sessions 403 AUTH_SCOPE_DENIED across intervening agent-other uncertain 503 POST and verification GET 503, then recovers", async () => {
    const queue: Array<() => Response | Promise<Response>> = [];
    const { opened, mutations, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        const next = queue.shift();
        if (next) {
          return await next();
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions, attempt) => {
        if (attempt === 1) {
          return Response.json(
            {
              error: {
                code: "OPEN_503",
                message: "Open session outcome uncertain",
              },
            },
            { status: 503 },
          );
        }
        opened.push(command);
        const created = makeSession({
          callId: "CALL-20260410-000002",
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent("agent-other", openButtons()[1]!);

    // Hold GET #2 (403 AUTH_SCOPE_DENIED).
    let resolveGet2!: (response: Response) => void;
    queue.push(
      () =>
        new Promise<Response>((resolveResponse) => {
          resolveGet2 = resolveResponse;
        }),
    );
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Verification GET #3 fails with 503.
    queue.push(() =>
      Response.json(
        {
          error: {
            code: "VERIFY_503",
            message: "Verification sessions 503",
          },
        },
        { status: 503 },
      ),
    );

    // Submit agent-other -> POST 503 (uncertain), then GET #3 503.
    fireEvent.submit(controls.form);
    await waitFor(() => expect(mutations).toHaveLength(1));
    await screen.findByText("Verification sessions 503", { exact: false });

    // Release held GET #2 (403 AUTH_SCOPE_DENIED).
    resolveGet2(
      Response.json(
        {
          error: {
            code: "AUTH_SCOPE_DENIED",
            message:
              "Bootstrap identity is missing one or more required scopes.",
          },
        },
        { status: 403 },
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: new RegExp(copy("callcenter.form.openSession")),
        }),
      ).toBeNull(),
    );
    const deniedButtons = openButtons();
    expect(deniedButtons).toHaveLength(2);
    expect(deniedButtons[0]).toHaveProperty("disabled", true);
    expect(deniedButtons[1]).toHaveProperty("disabled", true);
    fireEvent.click(deniedButtons[0]!);
    fireEvent.click(deniedButtons[1]!);
    expect(mutations).toHaveLength(1);
    expect(opened).toHaveLength(0);

    // Recovery GET #4 (200 []) re-enables both entries and clears agent-other unverified lock.
    const readsBeforeRecover = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeRecover),
    );
    await waitFor(() => expect(openButton()).toHaveProperty("disabled", false));
    const recovered = await fillAgent("agent-other", openButton());
    expect(recovered.submit).toHaveProperty("disabled", false);
    fireEvent.submit(recovered.form);
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatchObject({ agentId: "agent-other" });
  }, 15000);

  it("keeps newer valid GET 200 ahead of an older held GET 403 across an intervening POST 201", async () => {
    const queue: Array<() => Response | Promise<Response>> = [];
    const { opened, mutations, getSessionReads } = await mount({
      sessions: [],
      sessionsResponse: async (currentSessions) => {
        const next = queue.shift();
        if (next) {
          return await next();
        }
        return Response.json({ data: { items: currentSessions } });
      },
      openSessionResponse: async (command, currentSessions) => {
        opened.push(command);
        const created = makeSession({
          callId: `CALL-20260410-00000${currentSessions.length + 2}`,
          agentId: String(command.agentId),
          callerPhone: String(command.callerPhone),
          status: "active",
        });
        currentSessions.push(created);
        return Response.json({ data: created }, { status: 201 });
      },
    });
    await waitForAvailableEmptyEntries();

    const controls = await fillAgent("agent-other", openButtons()[1]!);

    // Hold GET #2 (will return 403 AUTH_SCOPE_DENIED).
    let resolveGet2!: (response: Response) => void;
    queue.push(
      () =>
        new Promise<Response>((resolveResponse) => {
          resolveGet2 = resolveResponse;
        }),
    );
    const readsBeforeGet2 = getSessionReads();
    fireEvent.click(
      screen.getByRole("button", { name: copy("callcenter.refreshNow") }),
    );
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforeGet2),
    );

    // Submit agent-other -> POST 201 CALL-20260410-000002; post-POST GET #3 succeeds with 200 [000002].
    const readsBeforePost = getSessionReads();
    fireEvent.submit(controls.form);
    await screen.findAllByText("CALL-20260410-000002", { exact: false });
    await waitFor(() =>
      expect(getSessionReads()).toBeGreaterThan(readsBeforePost),
    );
    expect(mutations).toHaveLength(1);

    // Release older held GET #2 (403) -> must NOT overturn newer valid GET #3 200.
    resolveGet2(
      Response.json(
        {
          error: {
            code: "AUTH_SCOPE_DENIED",
            message:
              "Bootstrap identity is missing one or more required scopes.",
          },
        },
        { status: 403 },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(openButton()).toHaveProperty("disabled", false);

    // agent-other remains blocked as active; ME can still open.
    const nextControls = await fillAgent("agent-other", openButton());
    expect(nextControls.submit).toHaveProperty("disabled", true);
    fireEvent.change(nextControls.agent, { target: { value: ME } });
    expect(nextControls.submit).toHaveProperty("disabled", false);
    fireEvent.submit(nextControls.form);
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]).toMatchObject({ agentId: ME });
  }, 15000);
});
