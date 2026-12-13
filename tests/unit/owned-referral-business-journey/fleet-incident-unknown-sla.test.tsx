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
import { buildMockRecorderFixture } from "../../../packages/shared-test-fixtures/src";
import * as canvas from "../../../packages/ui-web/src/index";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ComplaintController } from "../../../apps/api/src/modules/complaint/complaint.controller";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";
import { DriverSosRepository } from "../../../apps/api/src/modules/driver-sos/driver-sos.repository";
import { DriverSosService } from "../../../apps/api/src/modules/driver-sos/driver-sos.service";
import { FleetPartnerCaseService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner-case.service";
import { IncidentRepository } from "../../../apps/api/src/modules/incident/incident.repository";
import { IncidentService } from "../../../apps/api/src/modules/incident/incident.service";
import { RocOperationsController } from "../../../apps/api/src/modules/roc-operations/roc-operations.controller";
import { RocOperationsService } from "../../../apps/api/src/modules/roc-operations/roc-operations.service";
import { SafetyOperatorService } from "../../../apps/api/src/modules/safety-operator/safety-operator.service";
import { VehicleEvidenceService } from "../../../apps/api/src/modules/vehicle-evidence/vehicle-evidence.service";
import { fleetStorageFixture } from "../helpers/fleet-document-fixture";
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
  caseReader?: FleetPartnerCaseService,
) {
  const flow = persisted ?? (await actualOriginalFlow());
  const fleet =
    caseReader ?? (persisted ? flow.makeReplica().fleet : flow.fleet);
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

function captureCaseExports() {
  const createObjectURL = vi.fn<(blob: Blob) => string>(
    () => "blob:fleet-case",
  );
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  return async (label: string) => {
    createObjectURL.mockClear();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: label }));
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
    return JSON.parse(content);
  };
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

  it.each([
    ["default SOS description", undefined],
    [
      "manual description resembling a default",
      "Driver SOS SOS-20261029000000-ABC123 submitted from the driver app.",
    ],
  ])(
    "switches locale for %s and exports the original case",
    async (_label, description) => {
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
      const originalDescription =
        description ??
        `Driver SOS ${event.eventNo} submitted from the driver app.`;
      expect(caseId).not.toBe(flow.created.incidentId);
      const h = await actualUi(flow, caseId);
      const timeline = await h.fleet.getCaseTimeline(
        "unit-original-fleet-C067",
        caseId,
      );
      const detail = await h.fleet.getCaseDetail(
        "unit-original-fleet-C067",
        caseId,
      );
      expect(detail.caseDetail).toMatchObject({ desc: originalDescription });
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

      const download = captureCaseExports();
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
        const subtitle =
          locale === "en"
            ? `Safety · ${originalDescription}`
            : `安全 · ${description ?? `司機已透過司機 App 送出 SOS ${event.eventNo}。`}`;
        expect(screen.getByText(subtitle)).toBeTruthy();
        const row = within(
          screen.getByText(title, { exact: true }).closest("li")!,
        );
        expect(row.getByText(body, { exact: true })).toBeTruthy();

        expect(await download(exportLabel)).toEqual({
          exportedAt: expect.any(String),
          caseDetail: expect.objectContaining({
            id: caseId,
            desc: originalDescription,
          }),
          timeline,
          attachments: [],
        });
        cleanup();
      }
    },
  );

  it("preserves both a ROC alert summary and identical operator input across locales and JSON exports", async () => {
    const flow = await actualOriginalFlow({ durable: true });
    const database = flow.db.database() as NonNullable<
      ConstructorParameters<typeof IncidentRepository>[0]
    >;
    const audit = new AuditNotificationService();
    const incidents = new IncidentService(
      audit,
      new IncidentRepository(database),
    );
    await incidents.onModuleInit();
    const safety = new SafetyOperatorService(audit);
    const evidence = new VehicleEvidenceService();
    const orderId = "unit-original-order-C067";
    const fleetPartnerId = "unit-original-fleet-C067";
    const recorder = buildMockRecorderFixture({
      recorderId: "rec-roc-fleet",
      vehicleId: "veh-roc-fleet",
    });
    evidence.registerRecorder(recorder);
    evidence.updateRecorderHealth(recorder.recorderId, {
      overall: "unhealthy",
      clockDriftMs: 20000,
      uploadQueueState: "error",
      uploadPendingCount: 2,
      storageState: "error",
    });
    vi.spyOn(safety, "listAssignments").mockReturnValue([
      {
        assignmentId: "assignment-roc-fleet",
        safetyOperatorId: "safety-roc-fleet",
        vehicleId: recorder.vehicleId,
        orderId,
        status: "assigned",
        assignedAt: "2026-10-29T00:00:00.000Z",
        releasedAt: null,
        sandboxProgramId: "sandbox-roc-fleet",
      },
    ]);
    const identity: BootstrapRequestIdentity = {
      authMode: "bootstrap_headers",
      realm: "ops",
      actorType: "ops_user",
      actorId: "roc-manager",
      tenantId: null,
      roleFamilies: ["ops"],
      roles: ["roc_operator", "ops_manager", "safety_officer"],
      scopes: ["dispatch:read", "dispatch:write", "incident:write"],
      requestId: null,
    };
    const defaultRoc = new RocOperationsService(safety, incidents, evidence);
    // A second instance has its own linked-alert state for the explicit input.
    const manualRoc = new RocOperationsService(safety, incidents, evidence);
    const alert = defaultRoc
      .listAlerts(identity)
      .find((entry) => entry.vehicleId === recorder.vehicleId);
    if (!alert) throw new Error("Expected a recorder alert from ROC");
    expect(alert.orderId).toBe(orderId);
    expect(alert.summary).toMatch(/\S/);

    const download = captureCaseExports();
    const caseIds = new Set<string>();
    for (const [roc, command] of [
      [defaultRoc, { reason: "Recorder unavailable" }],
      [
        manualRoc,
        { reason: "Recorder unavailable", description: alert.summary },
      ],
    ] as const) {
      const receipt = await new RocOperationsController(roc).openIncident(
        alert.alertId,
        command,
        undefined,
        identity,
      );
      expect(receipt.data.status).toBe("completed");
      const caseId = roc
        .listAlerts(identity)
        .find((entry) => entry.alertId === alert.alertId)?.linkedIncidentId;
      if (!caseId) throw new Error("Expected ROC to link the committed case");
      expect(caseId).not.toBe(flow.created.incidentId);
      caseIds.add(caseId);

      const h = await actualUi(flow, caseId);
      const { caseDetail, attachments } = await h.fleet.getCaseDetail(
        fleetPartnerId,
        caseId,
      );
      const timeline = await h.fleet.getCaseTimeline(fleetPartnerId, caseId);
      expect(caseDetail).toMatchObject({
        id: caseId,
        desc: alert.summary,
        relatedOrder: orderId,
      });
      expect(timeline).toEqual([
        expect.objectContaining({
          t: "incident_created",
          actor: identity.actorId,
          body: `Incident reported by ${identity.actorId}.`,
        }),
      ]);

      for (const [locale, category, timelineTitle, exportLabel] of [
        ["en", "Operational", "Incident created", "Export case (JSON)"],
        ["zh", "營運", "事故已建立", "匯出案件（JSON）"],
      ] as const) {
        h.setLocale(locale);
        const page = await h.page({ params: Promise.resolve({ caseId }) });
        await act(async () => {
          h.wrap(page);
        });
        expect(screen.getByText(`${category} · ${alert.summary}`)).toBeTruthy();
        expect(screen.getByText(timelineTitle)).toBeTruthy();
        expect(await download(exportLabel)).toEqual({
          exportedAt: expect.any(String),
          caseDetail,
          timeline,
          attachments,
        });
        cleanup();
      }
    }
    expect(caseIds.size).toBe(2);
  });

  it("switches locale for a persisted dispatch handoff with or without operator notes", async () => {
    const flow = await actualOriginalFlow({ durable: true });
    const database = flow.db.database() as NonNullable<
      ConstructorParameters<typeof IncidentRepository>[0]
    >;
    const audit = flow.auditIO as unknown as ConstructorParameters<
      typeof IncidentService
    >[0];
    const incidents = new IncidentService(
      audit,
      new IncidentRepository(database),
    );
    await incidents.onModuleInit();
    const orderId = "unit-original-order-C067";
    const exceptionReasonCode = "vehicle_unavailable";
    const operatorNote = `Van unavailable (wheel repair): use the next vehicle on order ${orderId}: confirm.`;
    const command = {
      orderId,
      exceptionReasonCode,
      severity: "medium" as const,
      reportedBy: "ops-dispatch",
    };
    const annotated = incidents.createFromDispatchException({
      ...command,
      exceptionNote: operatorNote,
    });
    const unannotated = incidents.createFromDispatchException(command);
    const manual = await incidents.createIncidentForCommit({
      title: "Manual incident",
      description: annotated.description,
      category: "operational",
      severity: "medium",
      reportedBy: command.reportedBy,
      relatedOrderId: orderId,
    });

    for (const [incident, displayZh] of [
      [
        annotated,
        `訂單 ${orderId} 的派遣異常（${exceptionReasonCode}）：${operatorNote}`,
      ],
      [
        unannotated,
        `已將訂單 ${orderId} 的派遣異常（${exceptionReasonCode}）升級為事故。`,
      ],
      [manual, manual.description],
    ] as const) {
      const caseId = incident.incidentId;
      const h = await actualUi(flow, caseId);
      const detail = await vi.waitFor(() =>
        h.fleet.getCaseDetail("unit-original-fleet-C067", caseId),
      );
      expect(detail.caseDetail).toMatchObject({ desc: incident.description });

      for (const [locale, subtitle] of [
        ["en", `Operational · ${incident.description}`],
        ["zh", `營運 · ${displayZh}`],
      ] as const) {
        h.setLocale(locale);
        const page = await h.page({ params: Promise.resolve({ caseId }) });
        await act(async () => {
          h.wrap(page);
        });
        expect.soft(screen.queryByText(subtitle)).toBeTruthy();
        cleanup();
      }
    }
  });

  it.each(["available", "unavailable"] as const)(
    "switches locale for complaint-linked incidents with the presentation source %s",
    async (source) => {
      const flow = await actualOriginalFlow();
      const audit = new AuditNotificationService();
      const complaints = new ComplaintService(audit);
      const incidents = new IncidentService(audit);
      const controller = new ComplaintController(
        complaints,
        incidents,
        {} as never,
      );
      const orderId = "unit-original-order-C067";
      const reason = "Driver dispute (stage 2): review the callback.";
      const openComplaint = () =>
        complaints.createComplaintCase({
          caseSource: "ops",
          relatedOrderId: orderId,
          category: "safety_concern",
          severity: "normal",
          description: "Passenger requested a safety review.",
        });
      const original = openComplaint();
      const {
        data: { incident: escalated },
      } = await controller.escalateToIncident(original.caseNo, {
        title: "Escalated safety issue",
        severity: "medium",
        reason,
      });
      const other = openComplaint();
      const manual = await incidents.createIncidentForCommit({
        title: "Manual safety issue",
        description: `Escalated from complaint ${other.caseNo}: ${reason}`,
        category: "safety",
        severity: "medium",
        reportedBy: "ops-dispatch",
        relatedOrderId: orderId,
      });
      await controller.linkIncident(other.caseNo, {
        incidentId: manual.incidentId,
      });

      const reader = new FleetPartnerCaseService(
        complaints,
        flow.attributionIO as unknown as ConstructorParameters<
          typeof FleetPartnerCaseService
        >[1],
        audit,
        fleetStorageFixture().storage,
        undefined,
        incidents,
      );
      const fleetId = "unit-original-fleet-C067";
      const lookup = vi.spyOn(complaints, "getComplaintTimelineForOps");
      if (source === "unavailable") {
        lookup.mockRejectedValue(
          new ApiRequestError(
            503,
            "IDEMPOTENCY_IN_PROGRESS",
            "Complaint commit needs canonical confirmation before readback.",
          ),
        );
        await expect(
          reader.getCaseTimeline("another-fleet", escalated.incidentId),
        ).rejects.toMatchObject({ code: "CASE_NOT_FLEET_SCOPED" });
        const incidentReadError = new Error("Incident timeline read failed");
        vi.spyOn(incidents, "getTimelineForReadback").mockImplementationOnce(
          () => {
            throw incidentReadError;
          },
        );
        await expect(
          reader.getCaseTimeline(fleetId, escalated.incidentId),
        ).rejects.toBe(incidentReadError);
        expect(lookup).not.toHaveBeenCalled();
      }

      const download = captureCaseExports();
      for (const [incident, complaintCaseNo] of [
        [escalated, original.caseNo],
        [manual, other.caseNo],
      ] as const) {
        const caseId = incident.incidentId;
        const { caseDetail, attachments } = await reader.getCaseDetail(
          fleetId,
          caseId,
        );
        expect(caseDetail).toMatchObject({
          id: caseId,
          desc: incident.description,
        });
        const timeline = await reader.getCaseTimeline(fleetId, caseId);
        const incidentEntries = await incidents.getTimelineForReadback(caseId);
        expect(timeline).toEqual(
          incidentEntries.map((entry) =>
            expect.objectContaining({
              entryId: entry.entryId,
              caseId,
              at: entry.createdAt,
              t: entry.action,
              actor: entry.actor,
              body: entry.note,
            }),
          ),
        );
        const hasEscalationEvidence =
          source === "available" && incident === escalated;
        expect(
          timeline.find((entry) => entry.t === "incident_created")
            ?.presentation,
        ).toEqual(
          hasEscalationEvidence
            ? { kind: "complaint_escalation", caseNo: complaintCaseNo, reason }
            : undefined,
        );
        expect(lookup).toHaveBeenCalledWith(complaintCaseNo);

        const rawTimeline = timeline.map((entry) => {
          const raw = { ...entry };
          delete raw.presentation;
          return raw;
        });
        const displayZh = hasEscalationEvidence
          ? `由申訴案件 ${complaintCaseNo} 升級：${reason}`
          : incident.description;
        const h = await actualUi(flow, caseId, reader);
        for (const [locale, subtitle, title, exportLabel] of [
          [
            "en",
            `Safety · ${incident.description}`,
            "Incident created",
            "Export case (JSON)",
          ],
          ["zh", `安全 · ${displayZh}`, "事故已建立", "匯出案件（JSON）"],
        ] as const) {
          h.setLocale(locale);
          const page = await h.page({ params: Promise.resolve({ caseId }) });
          await act(async () => {
            h.wrap(page);
          });
          expect(screen.getByText(subtitle)).toBeTruthy();
          expect(screen.getByText(title)).toBeTruthy();
          expect(await download(exportLabel)).toEqual({
            exportedAt: expect.any(String),
            caseDetail,
            timeline: rawTimeline,
            attachments,
          });
          cleanup();
        }
      }
    },
  );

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
