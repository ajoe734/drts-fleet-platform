// @vitest-environment jsdom
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import * as canvas from "../../../packages/ui-web/src/index";
import { DriverSosRepository } from "../../../apps/api/src/modules/driver-sos/driver-sos.repository";
import { DriverSosService } from "../../../apps/api/src/modules/driver-sos/driver-sos.service";
import { IncidentRepository } from "../../../apps/api/src/modules/incident/incident.repository";
import { IncidentService } from "../../../apps/api/src/modules/incident/incident.service";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";
import { actualOriginalFlow } from "./fleet-incident-test-fixture";

vi.mock("typescript", async (importOriginal) => {
  const original = await importOriginal<{
    default: typeof import("typescript");
  }>();
  const compiler = original.default;
  return {
    ...original,
    default: {
      ...compiler,
      transpileModule: (
        source: string,
        options?: import("typescript").TranspileOptions,
      ) =>
        compiler.transpileModule(source, {
          ...options,
          fileName:
            process.env.C067_FROZEN_COMPILE_FILE === "backend"
              ? "frozen.ts"
              : "frozen.tsx",
          compilerOptions: {
            ...options?.compilerOptions,
            experimentalDecorators: true,
            emitDecoratorMetadata: false,
          },
        }),
    },
  };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function actualUi(
  persisted?: Awaited<ReturnType<typeof actualOriginalFlow>>,
  persistedCaseId?: string,
) {
  const flow = persisted ?? (await actualOriginalFlow());
  const fleet = persisted ? flow.makeReplica().fleet : flow.fleet;
  const caseId = persistedCaseId ?? flow.created.incidentId;
  const appRoot = resolve("apps/fleet-partner-portal-web");
  let locale: "en" | "zh" = "en";
  const setLocale = (nextLocale: "en" | "zh") => {
    locale = nextLocale;
  };
  const getList = vi.fn(async (path: string) =>
    path.endsWith("/timeline")
      ? fleet.getCaseTimeline("unit-original-fleet-C067", caseId)
      : fleet.listCases("unit-original-fleet-C067"),
  );
  const get = vi.fn(async () =>
    fleet.getCaseDetail("unit-original-fleet-C067", caseId),
  );
  const load = createUiModuleLoader(appRoot, {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "@drts/ui-web": canvas,
    "server-only": {},
    "@/app/statements/actions": { submitStatementDecision: vi.fn() },
    "./api-client.server": {
      getServerFleetPartnerClient: async () => ({
        client: { getList, get },
        fleetPartnerId: "unit-original-fleet-C067",
      }),
    },
    "@/lib/server-locale": { getServerLocale: async () => locale },
    "next/navigation": {
      useRouter: () => ({ refresh: vi.fn() }),
      notFound: () => {
        throw new Error("not_found");
      },
    },
  });
  const { LanguageProvider } = load<{
    LanguageProvider: React.ComponentType<{
      children: React.ReactNode;
      defaultLocale: "en" | "zh";
    }>;
  }>(resolve(appRoot, "lib/i18n.tsx"));
  const { CasesTable } = load<{
    CasesTable: React.ComponentType<{
      rows: Array<{ id: string; sla: string }>;
    }>;
  }>(resolve(appRoot, "components/portal-tables.tsx"));
  const data = load<{
    loadCases: () => Promise<{ rows: Array<{ id: string; sla: string }> }>;
  }>(resolve(appRoot, "lib/fleet-portal-data.server.ts"));
  const page = load<{
    default: (props: {
      params: Promise<{ caseId: string }>;
    }) => Promise<React.ReactElement>;
  }>(resolve(appRoot, "app/cases/[caseId]/page.tsx")).default;
  const wrap = (element: React.ReactElement) =>
    render(
      <LanguageProvider defaultLocale={locale}>{element}</LanguageProvider>,
    );
  return { flow, fleet, get, getList, CasesTable, data, page, wrap, setLocale };
}

describe("C067 original Incident actual Fleet UI readback", () => {
  it("switches locale for persisted Incident lifecycle notes using each event's status", async () => {
    const flow = await actualOriginalFlow({ durable: true });
    const caseId = flow.created.incidentId;
    const fleetId = "unit-original-fleet-C067";
    await flow.ops.updateIncident(caseId, {
      status: "investigating",
      assignedTo: "ops-lifecycle",
      severity: "high",
      escalationTarget: "safety_officer",
    });
    await flow.ops.updateIncident(caseId, { escalationTarget: null });
    await flow.ops.updateIncident(caseId, { status: "resolved" });
    await flow.ops.updateIncident(caseId, { status: "closed" });

    const h = await actualUi(flow);
    const timeline = await h.fleet.getCaseTimeline(fleetId, caseId);
    const notes = [
      [
        "incident_created",
        "Incident reported by unit-original-driver-C067.",
        "事故通報人：unit-original-driver-C067。",
      ],
      [
        "status_changed",
        "Status changed to investigating.",
        "狀態已更新為「調查中」。",
      ],
      [
        "incident_assigned",
        "Assigned to ops-lifecycle.",
        "已指派給 ops-lifecycle。",
      ],
      [
        "severity_escalated",
        "Severity changed from medium to high.",
        "嚴重程度已從「中」改為「高」。",
      ],
      [
        "escalation_target_set",
        "Escalation target set to safety_officer.",
        "已指定安全專員為升級處理對象。",
      ],
      [
        "escalation_target_set",
        "Escalation target cleared.",
        "已清除升級處理對象。",
      ],
      [
        "status_changed",
        "Status changed to resolved.",
        "狀態已更新為「已解決」。",
      ],
      ["incident_resolved", "Incident resolved.", "事故已解決。"],
      [
        "status_changed",
        "Status changed to closed.",
        "狀態已更新為「已結案」。",
      ],
      ["incident_closed", "Incident closed.", "事故已結案。"],
    ] as const;
    for (const [action, body] of notes) {
      expect(timeline).toContainEqual(
        expect.objectContaining({ t: action, body }),
      );
    }

    for (const locale of ["en", "zh"] as const) {
      h.setLocale(locale);
      h.wrap(await h.page({ params: Promise.resolve({ caseId }) }));
      const english: Record<string, string> = {
        "Status changed to investigating.":
          "Status changed to “Under investigation”.",
        "Status changed to resolved.": "Status changed to “Resolved”.",
        "Status changed to closed.": "Status changed to “Closed”.",
        "Severity changed from medium to high.":
          "Severity changed from Medium to High.",
        "Escalation target set to safety_officer.":
          "Escalation target set to Safety officer.",
      };
      for (const [, raw, zh] of notes) {
        const text = locale === "zh" ? zh : (english[raw] ?? raw);
        expect(
          screen.getByText(text, { exact: true }).closest("li"),
        ).toBeTruthy();
      }
      cleanup();
    }
  });

  it("switches locale for a persisted Driver SOS creation note and exports the original timeline", async () => {
    const flow = await actualOriginalFlow({ durable: true });
    const database = flow.db.database() as NonNullable<
      ConstructorParameters<typeof DriverSosRepository>[0]
    >;
    const audit = flow.auditIO as unknown as ConstructorParameters<
      typeof DriverSosService
    >[0];
    const incidents = new IncidentService(
      audit,
      new IncidentRepository(database),
    );
    await incidents.onModuleInit();
    const sos = new DriverSosService(
      audit,
      incidents,
      new DriverSosRepository(database),
    );
    const driverId = "unit-original-driver-C067";
    const description =
      "Correlated from driver SOS event SOS-20261029000000-ABC123.";
    const { event } = await sos.submitSosEvent(
      {
        clientEventId: "11111111-1111-4111-8111-111111111111",
        eventType: "security_incident",
        severity: "major",
        description,
        originalTriggeredAt: "2026-10-29T00:00:00.000Z",
        offlineAtTrigger: true,
      },
      {
        authMode: "bootstrap_headers",
        realm: "driver",
        actorType: "driver_user",
        actorId: driverId,
        tenantId: null,
        roleFamilies: ["driver"],
        roles: ["driver_user"],
        scopes: ["incident:write"],
        requestId: null,
      },
    );
    const caseId = event.incidentId;
    expect(caseId).not.toBe(flow.created.incidentId);
    const h = await actualUi(flow, caseId);
    const timeline = await h.fleet.getCaseTimeline(
      "unit-original-fleet-C067",
      caseId,
    );
    const raw = `Correlated from driver SOS event ${event.eventNo}.`;
    expect(timeline).toEqual([
      {
        entryId: expect.any(String),
        caseId,
        at: event.createdAt,
        tone: "warn",
        t: "incident_created",
        actor: driverId,
        actorRealm: "unknown",
        body: raw,
      },
    ]);

    const createObjectURL = vi.fn<(blob: Blob) => string>(
      () => "blob:sos-case",
    );
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = vi.fn();
      },
    );
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    for (const [locale, title, body, exportLabel] of [
      ["en", "Incident created", raw, "Export case (JSON)"],
      [
        "zh",
        "事故已建立",
        `此事故關聯至司機 SOS 事件 ${event.eventNo}。`,
        "匯出案件（JSON）",
      ],
    ] as const) {
      h.setLocale(locale);
      const page = await h.page({ params: Promise.resolve({ caseId }) });
      await act(async () => {
        h.wrap(page);
      });
      expect(screen.getByText(description, { exact: false })).toBeTruthy();
      const row = within(
        screen.getByText(title, { exact: true }).closest("li")!,
      );
      expect(row.getByText(body, { exact: true })).toBeTruthy();

      vi.useFakeTimers();
      fireEvent.click(screen.getByRole("button", { name: exportLabel }));
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
      const blob = createObjectURL.mock.lastCall?.[0];
      expect(blob).toBeInstanceOf(Blob);
      const content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsText(blob!);
      });
      expect(JSON.parse(content)).toEqual({
        exportedAt: expect.any(String),
        caseDetail: expect.objectContaining({ id: caseId, desc: description }),
        timeline,
        attachments: [],
      });
      createObjectURL.mockClear();
      cleanup();
    }
  });

  it("switches locale for a persisted Incident reply without changing its text, actor or attachment", async () => {
    const flow = await actualOriginalFlow({ durable: true, withStorage: true });
    const caseId = flow.created.incidentId;
    const fleetId = "unit-original-fleet-C067";
    const actor = "unit-fleet-actor";
    const bytes = Buffer.from("Incident test attachment");
    const metadata = {
      fileName: "evidence.txt",
      fileSize: bytes.length,
      contentType: "text/plain",
    };
    const upload = await flow.fleet.createAttachmentUploadUrl(
      fleetId,
      caseId,
      actor,
      metadata,
    );
    await flow.fleet.uploadAttachmentContent(
      fleetId,
      caseId,
      upload.objectKey,
      flow.byteStream(bytes),
      upload.headers["content-type"]!,
    );
    const confirmed = await flow.fleet.confirmAttachmentUpload(
      fleetId,
      caseId,
      actor,
      {
        ...metadata,
        attachmentId: upload.attachmentId,
        objectKey: upload.objectKey,
      },
    );
    const content = "[車行回覆 · quoted] Incident update (附件: evidence.txt)";
    const receipt = await flow.fleet.submitReply(fleetId, caseId, actor, {
      content,
      idempotencyKey: "persisted-incident-locale",
      attachmentIds: [confirmed.attachmentId],
    });
    const rawText = `[車行回覆 · ${fleetId}] ${content} (附件: evidence.txt)`;
    const h = await actualUi(flow);
    const timeline = await h.fleet.getCaseTimeline(fleetId, caseId);
    expect(timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entryId: receipt.replyId,
          body: rawText,
          actor,
          attachments: [
            expect.objectContaining({ attachmentId: confirmed.attachmentId }),
          ],
        }),
      ]),
    );

    for (const [locale, title, realm, attachmentsLabel] of [
      ["en", "Fleet reply", "Fleet partner", "Attachments"],
      ["zh", "車行回覆", "車行人員", "附件"],
    ] as const) {
      h.setLocale(locale);
      h.wrap(await h.page({ params: Promise.resolve({ caseId }) }));
      const row = within(
        screen.getByText(title, { exact: true }).closest("li")!,
      );
      expect(row.getByText(realm)).toBeTruthy();
      expect(row.getByText(actor)).toBeTruthy();
      expect(row.getByText(content, { exact: true })).toBeTruthy();
      expect(row.queryByText(rawText, { exact: true })).toBeNull();
      expect(
        within(row.getByRole("group", { name: attachmentsLabel })).getByText(
          "evidence.txt",
        ),
      ).toBeTruthy();
      cleanup();
    }
  });

  it("maps the real source's absent SLA to Unknown in the mounted list and links the exact original Incident", async () => {
    const h = await actualUi();
    const result = await h.data.loadCases();
    expect(result.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: h.flow.created.incidentId,
          sla: "unknown",
        }),
      ]),
    );
    h.wrap(<h.CasesTable rows={result.rows} />);
    const link = screen.getByRole("link", {
      name: h.flow.created.incidentId,
    });
    expect(link.getAttribute("href")).toBe(
      `/cases/${h.flow.created.incidentId}`,
    );
    const row = within(link.closest("tr")!);
    expect(row.getByText("Unknown", { exact: true })).toBeTruthy();
    expect(row.queryByText("On track", { exact: true })).toBeNull();
    expect(
      row.getByRole("link", { name: "Respond" }).getAttribute("href"),
    ).toBe(`/cases/${h.flow.created.incidentId}#case-reply-content`);
  });
  it("reloads the same original Incident detail with real timeline and unknown SLA, keeping the normal reply entry", async () => {
    const h = await actualUi();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (let reload = 0; reload < 2; reload++) {
      h.wrap(
        await h.page({
          params: Promise.resolve({ caseId: h.flow.created.incidentId }),
        }),
      );
      expect(
        screen.getAllByText("Unknown", { exact: true }).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByText("on_track", { exact: true })).toBeNull();
      expect(
        screen.getByText("Status · API-owned").nextElementSibling?.textContent,
      ).toContain("Open");
      expect(
        screen.getByText("SLA due at").nextElementSibling?.textContent,
      ).toBe("—");
      expect(
        screen.getByText("Related incident").nextElementSibling?.textContent,
      ).toBe(h.flow.created.incidentId);
      expect(
        screen.getByText("Incident created", { exact: true }),
      ).toBeTruthy();
      expect(
        screen.getByRole("textbox", { name: "Reply content" }),
      ).toBeTruthy();
      expect(fetch).not.toHaveBeenCalled();
      cleanup();
    }
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(
      h.getList.mock.calls.filter(([path]) => path.endsWith("/timeline")),
    ).toHaveLength(2);
    vi.unstubAllGlobals();
  });
  it.each([
    ["open", "Open"],
    ["investigating", "Under investigation"],
    ["resolved", "Resolved"],
    ["closed", "Closed"],
  ])(
    "keeps the canonical Incident %s status and its readable list/detail label",
    async (status, label) => {
      const h = await actualUi();
      await h.flow.ops.updateIncident(h.flow.created.incidentId, {
        status,
        assignedTo: "unit-existing-ops-owner",
      });
      const rows = await h.data.loadCases();
      h.wrap(<h.CasesTable rows={rows.rows} />);
      const row = within(
        screen
          .getByRole("link", { name: h.flow.created.incidentId })
          .closest("tr")!,
      );
      expect(row.getByText(label, { exact: true })).toBeTruthy();
      cleanup();
      h.wrap(
        await h.page({
          params: Promise.resolve({ caseId: h.flow.created.incidentId }),
        }),
      );
      expect(
        screen.getByText("Status · API-owned").nextElementSibling?.textContent,
      ).toContain(label);
      expect(
        (await h.flow.ops.getIncident(h.flow.created.incidentId)).data.item,
      ).toMatchObject({ status, assignedTo: "unit-existing-ops-owner" });
    },
  );
});
