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
import { afterEach, describe, expect, it, vi } from "vitest";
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

async function mount(options: MountOptions = {}) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const initialSessions = options.sessions ?? [];
  const sessions: ExtendedCallSessionRecord[] = initialSessions.map((item) =>
    structuredClone(item),
  );
  const opened: Record<string, unknown>[] = [];
  const mutations: MutationRecord[] = [];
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
      return Response.json(
        { error: { code: "SIM_UNAVAILABLE", message: "not simulated" } },
        { status: 503 },
      );
    }),
  );
  (window as RuntimeWindow).__DRTS_RUNTIME_CONFIG__ = {
    apiBaseUrl: "http://unit.invalid",
  };
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/contracts": contracts,
    "@drts/ui-web": canvas,
    "@drts/ui-web/client": canvasClient,
    "@drts/ui-tokens": tokens,
    "next/navigation": {
      useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
    },
  };
  const load = createUiModuleLoader(resolve("apps/ops-console-web"), modules);
  modules["@drts/api-client"] = load(
    resolve("packages/api-client/src/index.ts"),
  );
  const { default: Page } = load<{ default: React.ComponentType }>(
    resolve("apps/ops-console-web/app/callcenter/page.tsx"),
  );
  render(<Page />);
  if (
    options.waitForInitialLoad !== false &&
    initialSessions.length > 0 &&
    !options.sessionsResponse
  ) {
    // Wait until the existing call is visible so "not blocked" is meaningful.
    await screen.findAllByText(initialSessions[0]!.callId, { exact: false });
  }
  return { opened, mutations, sessions };
}

const openButtons = () =>
  screen.getAllByRole("button", {
    name: copy("callcenter.action.openCallSession"),
  });

const openButton = () => openButtons()[0]!;

async function openIntakeFrom(button: HTMLElement) {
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
  it.each([
    ["header entry", 0],
    ["empty-state entry", 1],
  ])(
    "allows opening a session with no existing calls via %s",
    async (_label, entryIndex) => {
      const { opened, mutations } = await mount({ sessions: [] });
      await screen.findByText(copy("callcenter.emptyState.noData.title"));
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
    await screen.findAllByText(copy("callcenter.emptyState.noData.title"));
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
      await screen.findAllByText(copy("callcenter.emptyState.noData.title"));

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
    await screen.findAllByText(copy("callcenter.emptyState.noData.title"));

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
});
