import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import * as SecureStore from "expo-secure-store";

import {
  __resetDriverSosOutboxForTests,
  buildDriverSosSubmitCommand,
  applyDriverSosAttachmentSyncResult,
  applyDriverSosDutyReadback,
  clearStoredDriverSosActiveCase,
  clearStoredDriverSosActiveCaseOfOtherDriver,
  createDriverSosActiveCase,
  formatSosDescription,
  getDriverSosLogoutGeneration,
  getSituationLabel,
  isDriverSosStatusTerminal,
  mapSituationToDriverSosEventType,
  markDriverSosCaseFailed,
  markDriverSosCaseSubmitted,
  markStoredDriverSosSessionLost,
  noteDriverSosSessionCleared,
  queueDriverSosSupplement,
  loadDriverSosActiveCase,
  mergeSameDriverSosCases,
  saveDriverSosActiveCase,
  setDriverSosOutboxSession,
  type DriverSosAttachmentDraft,
} from "@/lib/driver-sos-outbox";

describe("driver-sos-outbox", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T09:00:00.000Z"));
  });

  afterEach(() => {
    __resetDriverSosOutboxForTests();
    vi.useRealTimers();
  });

  function createAttachment(id: string): DriverSosAttachmentDraft {
    return {
      id,
      uri: `file:///tmp/${id}.jpg`,
      fileName: `${id}.jpg`,
      mimeType: "image/jpeg",
      fileSize: 1024,
      addedAt: "2026-07-20T09:00:00.000Z",
      uploadState: "local",
      serverAttachmentId: null,
      scanStatus: null,
      lastError: null,
    };
  }

  it("creates a pending SOS case and submit payload", () => {
    const activeCase = createDriverSosActiveCase({
      eventType: "security_incident",
      description: "乘客情緒激動，要求立即支援。",
      attachments: [createAttachment("att-1")],
      originalTriggeredAt: "2026-07-20T09:00:00.000Z",
      offlineAtTrigger: true,
      location: {
        lat: 25.0418,
        lng: 121.5652,
        accuracyM: 8,
        recordedAt: "2026-07-20T08:59:52.000Z",
        reverseGeocodedAddress: null,
        geocodeProvider: null,
      },
      orderId: "mirror-001",
      taskId: "task-001",
    });

    expect(activeCase.syncState).toBe("pending");
    expect(activeCase.clientEventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(activeCase.timeline[0]?.kind).toBe("attachment_added");
    expect(activeCase.timeline[1]?.kind).toBe("sos_local_triggered");

    expect(buildDriverSosSubmitCommand(activeCase)).toEqual({
      clientEventId: activeCase.clientEventId,
      orderId: "mirror-001",
      taskId: "task-001",
      eventType: "security_incident",
      severity: "major",
      description: "乘客情緒激動，要求立即支援。",
      location: {
        lat: 25.0418,
        lng: 121.5652,
        accuracyM: 8,
        recordedAt: "2026-07-20T08:59:52.000Z",
        reverseGeocodedAddress: null,
        geocodeProvider: null,
      },
      originalTriggeredAt: "2026-07-20T09:00:00.000Z",
      offlineAtTrigger: true,
    });
  });

  it("records a submitted receipt and incident correlation", () => {
    const activeCase = createDriverSosActiveCase({
      eventType: "traffic_accident",
      description: "",
      attachments: [],
      originalTriggeredAt: "2026-07-20T09:00:00.000Z",
      offlineAtTrigger: false,
      location: null,
      orderId: null,
      taskId: null,
    });

    const submitted = markDriverSosCaseSubmitted(activeCase, {
      event: {
        sosEventId: "sos-event-1",
        clientEventId: activeCase.clientEventId,
        eventNo: "SOS-20260720-001",
        incidentId: "inc_0214",
        driverId: "driver-1",
        vehicleId: null,
        plateNo: null,
        orderId: null,
        taskId: null,
        status: "submitted",
        eventType: "traffic_accident",
        severity: "major",
        description: null,
        location: null,
        originalTriggeredAt: "2026-07-20T09:00:00.000Z",
        serverReceivedAt: "2026-07-20T09:00:05.000Z",
        fleetReportConfirmedAt: "2026-07-20T09:00:05.000Z",
        offlineAtTrigger: false,
        falseAlarm: {
          dismissed: false,
          dismissedAt: null,
          dismissedByDriverId: null,
          note: null,
        },
        dutyAcknowledgement: {
          acknowledgedAt: null,
          acknowledgedByActorId: null,
        },
        createdAt: "2026-07-20T09:00:05.000Z",
        updatedAt: "2026-07-20T09:00:05.000Z",
      },
      receipt: {
        sosEventId: "sos-event-1",
        incidentId: "inc_0214",
        clientEventId: activeCase.clientEventId,
        eventNo: "SOS-20260720-001",
        duplicate: false,
        serverReceivedAt: "2026-07-20T09:00:05.000Z",
        fleetReportConfirmedAt: "2026-07-20T09:00:05.000Z",
      },
    });

    expect(submitted.syncState).toBe("submitted");
    expect(submitted.incidentId).toBe("inc_0214");
    expect(submitted.receipt?.eventNo).toBe("SOS-20260720-001");
    expect(submitted.timeline[0]?.kind).toBe("incident_created");
    expect(submitted.timeline[1]?.kind).toBe("fleet_report_confirmed");
  });

  it("keeps a submitted SOS while unavailable attachments remain retryable", () => {
    const activeCase = createDriverSosActiveCase({
      eventType: "other",
      description: "",
      attachments: [createAttachment("att-unavailable")],
      originalTriggeredAt: "2026-07-20T09:00:00.000Z",
      offlineAtTrigger: false,
      location: null,
      orderId: null,
      taskId: null,
    });

    const updated = applyDriverSosAttachmentSyncResult(activeCase, [
      {
        ...activeCase.attachments[0]!,
        uploadState: "unavailable",
        lastError: "No attachment storage provider is configured.",
      },
    ]);

    expect(updated.syncState).toBe("attachment_pending");
    expect(updated.timeline[0]?.kind).toBe("attachment_sync_pending");
    expect(updated.attachments[0]?.lastError).toContain("storage provider");
  });

  it("marks failures as retryable and preserves supplemental notes", () => {
    const activeCase = createDriverSosActiveCase({
      eventType: "other",
      description: "車輛故障",
      attachments: [],
      originalTriggeredAt: "2026-07-20T09:00:00.000Z",
      offlineAtTrigger: false,
      location: null,
      orderId: null,
      taskId: null,
    });

    const failed = markDriverSosCaseFailed(activeCase, "Network unavailable");
    expect(failed.syncState).toBe("failed_retryable");
    expect(failed.attemptCount).toBe(1);
    expect(failed.lastError).toContain("Network unavailable");
    expect(failed.timeline[0]?.kind).toBe("sync_failed");

    const supplemented = queueDriverSosSupplement(failed, {
      note: "已改聯絡現場，等待拖吊。",
      attachments: [createAttachment("att-2")],
    });

    expect(supplemented.supplements).toHaveLength(1);
    expect(supplemented.supplements[0]?.state).toBe("attachment_pending");
    expect(supplemented.timeline[0]?.kind).toBe("supplement_added");
  });

  it("maps all 6 canonical situations to typed event types and labels", () => {
    expect(mapSituationToDriverSosEventType("passenger_conflict")).toBe(
      "security_incident",
    );
    expect(getSituationLabel("passenger_conflict")).toBe("乘客衝突");

    expect(mapSituationToDriverSosEventType("traffic_collision")).toBe(
      "traffic_accident",
    );
    expect(getSituationLabel("traffic_collision")).toBe("交通事故");

    expect(mapSituationToDriverSosEventType("vehicle_breakdown")).toBe("other");
    expect(getSituationLabel("vehicle_breakdown")).toBe("車輛故障");

    expect(mapSituationToDriverSosEventType("medical_emergency")).toBe(
      "passenger_medical",
    );
    expect(getSituationLabel("medical_emergency")).toBe("醫療緊急");

    expect(mapSituationToDriverSosEventType("route_threat")).toBe(
      "security_incident",
    );
    expect(getSituationLabel("route_threat")).toBe("路線威脅");

    expect(mapSituationToDriverSosEventType("other")).toBe("other");
    expect(getSituationLabel("other")).toBe("其他");
  });

  it("formats SOS description with situation, details, and platform context", () => {
    const description = formatSosDescription({
      situationLabel: "乘客衝突",
      details: "乘客拒絕配合並有言語威脅",
      platformContext: {
        platformLabel: "Grab",
        platformCode: "grab",
        mirrorOrderId: "mirror-123",
        externalOrderId: "ext-456",
        nativeStatusLabel: "平台已確認",
      },
    });

    expect(description).toBe(
      "事件情況：乘客衝突\n乘客拒絕配合並有言語威脅\n\n[SOS 平台任務上下文]\n來源平台：Grab（grab）\n本地鏡像訂單：mirror-123\n外部訂單：ext-456\n目前平台狀態：平台已確認",
    );
  });

  it("ensures timeline entries contain clean Chinese strings with no raw identifiers", () => {
    const activeCase = createDriverSosActiveCase({
      situation: "passenger_conflict",
      description: "乘客衝突",
      attachments: [],
      offlineAtTrigger: false,
      location: null,
      orderId: null,
      taskId: null,
    });

    const submitted = markDriverSosCaseSubmitted(activeCase, {
      event: {
        status: "submitted",
        dutyAcknowledgement: {
          acknowledgedAt: null,
          acknowledgedByActorId: null,
        },
      } as any,
      receipt: {
        sosEventId: "sos-1",
        incidentId: "INC-999",
        clientEventId: activeCase.clientEventId,
        eventNo: "SOS-20260830-001",
        duplicate: false,
        serverReceivedAt: "2026-08-30T09:00:00Z",
        fleetReportConfirmedAt: "2026-08-30T09:00:00Z",
      },
    });

    const forbiddenPhrases = [
      // The internal incident id stays server-side; drivers see the event no.
      "inc-999",
      "driver-sos domain",
      "passenger_conflict",
      "incident_category",
      "press_and_hold_2s",
      "durable outbox",
      "evidence channel",
    ];

    for (const entry of submitted.timeline) {
      for (const phrase of forbiddenPhrases) {
        expect(entry.title.toLowerCase()).not.toContain(phrase);
        expect(entry.detail.toLowerCase()).not.toContain(phrase);
      }
    }
  });

  describe("SOS-DUTY-CANONICAL-ACK-AND-READBACK-20261015: honest duty-ack state", () => {
    function buildSubmittedCase() {
      const activeCase = createDriverSosActiveCase({
        eventType: "traffic_accident",
        description: "",
        attachments: [],
        originalTriggeredAt: "2026-07-20T09:00:00.000Z",
        offlineAtTrigger: false,
        location: null,
        orderId: null,
        taskId: null,
      });

      return markDriverSosCaseSubmitted(activeCase, {
        event: {
          sosEventId: "sos-event-duty-1",
          clientEventId: activeCase.clientEventId,
          eventNo: "SOS-20260720-001",
          incidentId: "inc_0214",
          driverId: "driver-1",
          vehicleId: null,
          plateNo: null,
          orderId: null,
          taskId: null,
          status: "submitted",
          eventType: "traffic_accident",
          severity: "major",
          description: null,
          location: null,
          originalTriggeredAt: "2026-07-20T09:00:00.000Z",
          serverReceivedAt: "2026-07-20T09:00:05.000Z",
          fleetReportConfirmedAt: "2026-07-20T09:00:05.000Z",
          offlineAtTrigger: false,
          falseAlarm: {
            dismissed: false,
            dismissedAt: null,
            dismissedByDriverId: null,
            note: null,
          },
          dutyAcknowledgement: {
            acknowledgedAt: null,
            acknowledgedByActorId: null,
          },
          createdAt: "2026-07-20T09:00:05.000Z",
          updatedAt: "2026-07-20T09:00:05.000Z",
        },
        receipt: {
          sosEventId: "sos-event-duty-1",
          incidentId: "inc_0214",
          clientEventId: activeCase.clientEventId,
          eventNo: "SOS-20260720-001",
          duplicate: false,
          serverReceivedAt: "2026-07-20T09:00:05.000Z",
          fleetReportConfirmedAt: "2026-07-20T09:00:05.000Z",
        },
      });
    }

    it("never claims a duty person has already been assigned at submission time", () => {
      const submitted = buildSubmittedCase();

      expect(submitted.dutyAcknowledgement.acknowledgedByActorId).toBeNull();
      for (const entry of submitted.timeline) {
        expect(entry.detail).not.toContain("指派");
        expect(entry.detail).not.toContain("已認領");
      }
    });

    it("applies an authoritative duty-ack readback exactly once, appending one timeline entry", () => {
      const submitted = buildSubmittedCase();

      const acknowledged = applyDriverSosDutyReadback(submitted, {
        status: "acknowledged",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:02:00.000Z",
          acknowledgedByActorId: "ops-duty-01",
        },
      });

      expect(acknowledged.dutyAcknowledgement.acknowledgedByActorId).toBe(
        "ops-duty-01",
      );
      expect(
        acknowledged.timeline.filter(
          (entry) => entry.kind === "duty_acknowledged",
        ),
      ).toHaveLength(1);

      // Re-applying the same readback must stay idempotent (no duplicate entry).
      const reapplied = applyDriverSosDutyReadback(acknowledged, {
        status: "acknowledged",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:02:00.000Z",
          acknowledgedByActorId: "ops-duty-01",
        },
      });

      expect(
        reapplied.timeline.filter(
          (entry) => entry.kind === "duty_acknowledged",
        ),
      ).toHaveLength(1);
    });

    it("leaves the active case untouched while the readback still reports pending duty", () => {
      const submitted = buildSubmittedCase();

      const stillPending = applyDriverSosDutyReadback(submitted, {
        status: "submitted",
        dutyAcknowledgement: {
          acknowledgedAt: null,
          acknowledgedByActorId: null,
        },
      });

      expect(stillPending.dutyAcknowledgement.acknowledgedByActorId).toBeNull();
      expect(
        stillPending.timeline.filter(
          (entry) => entry.kind === "duty_acknowledged",
        ),
      ).toHaveLength(0);
    });

    it("SOS-DUTY-CANONICAL-ACK-AND-READBACK-20261015 F3: does not treat resolved as terminal, so readback can still progress to closed", () => {
      // "resolved" is not the end of the S-3 progression -- the backend
      // explicitly supports resolved -> closed -- so native polling must not
      // stop here. Only closed/false_alarm_dismissed are genuine dead ends.
      expect(isDriverSosStatusTerminal("resolved")).toBe(false);
      expect(isDriverSosStatusTerminal("closed")).toBe(true);
      expect(isDriverSosStatusTerminal("false_alarm_dismissed")).toBe(true);
      expect(isDriverSosStatusTerminal("acknowledged")).toBe(false);

      const submitted = buildSubmittedCase();
      const resolved = applyDriverSosDutyReadback(submitted, {
        status: "resolved",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:02:00.000Z",
          acknowledgedByActorId: "ops-duty-01",
        },
      });
      expect(resolved.status).toBe("resolved");
      expect(isDriverSosStatusTerminal(resolved.status)).toBe(false);

      // A later authoritative readback -- including one for a case that was
      // restored from storage while already "resolved" -- must still be
      // able to observe the subsequent closed transition.
      const closed = applyDriverSosDutyReadback(resolved, {
        status: "closed",
        dutyAcknowledgement: resolved.dutyAcknowledgement,
      });
      expect(closed.status).toBe("closed");
      expect(
        closed.timeline.filter((entry) => entry.kind === "closed"),
      ).toHaveLength(1);
      expect(isDriverSosStatusTerminal(closed.status)).toBe(true);
    });

    it("SOS-DUTY-CANONICAL-ACK-AND-READBACK-20261015 N1: a delayed older readback resolving after a newer one does not regress status or erase a known duty owner", () => {
      const submitted = buildSubmittedCase();

      // Poll P2 (started later) resolves first: the server already shows
      // duty acknowledgment by ops-duty-01.
      const afterP2 = applyDriverSosDutyReadback(submitted, {
        status: "acknowledged",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:02:00.000Z",
          acknowledgedByActorId: "ops-duty-01",
        },
      });
      expect(afterP2.dutyAcknowledgement.acknowledgedByActorId).toBe(
        "ops-duty-01",
      );
      expect(
        afterP2.timeline.filter((entry) => entry.kind === "duty_acknowledged"),
      ).toHaveLength(1);

      // Poll P1 (started earlier) only now resolves -- its in-flight
      // response was delayed -- and still reports the pre-ACK snapshot it
      // actually read from the server before P2 landed: submitted, no
      // owner. Applying it naively would erase the just-applied ACK and
      // regress status back to "submitted".
      const afterP1 = applyDriverSosDutyReadback(afterP2, {
        status: "submitted",
        dutyAcknowledgement: {
          acknowledgedAt: null,
          acknowledgedByActorId: null,
        },
      });
      expect(afterP1.status).toBe("acknowledged");
      expect(afterP1.dutyAcknowledgement.acknowledgedByActorId).toBe(
        "ops-duty-01",
      );
      expect(
        afterP1.timeline.filter((entry) => entry.kind === "duty_acknowledged"),
      ).toHaveLength(1);

      // A later poll P3 re-observing the same ACK must stay idempotent --
      // not append a second duty_acknowledged entry just because the
      // delayed P1 response had (if unguarded) reset the locally-known
      // owner back to null in between.
      const afterP3 = applyDriverSosDutyReadback(afterP1, {
        status: "acknowledged",
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:02:00.000Z",
          acknowledgedByActorId: "ops-duty-01",
        },
      });
      expect(
        afterP3.timeline.filter((entry) => entry.kind === "duty_acknowledged"),
      ).toHaveLength(1);
    });
  });

  describe("DRIVER-SOS-CLEANUP-20261126: resend timing and stored state", () => {
    function newCase() {
      return createDriverSosActiveCase({
        situation: "passenger_conflict",
        description: "乘客衝突",
        offlineAtTrigger: false,
        location: null,
        orderId: null,
        taskId: null,
      });
    }

    function deliveredCopyOf(activeCase: ReturnType<typeof newCase>) {
      return markDriverSosCaseSubmitted(activeCase, {
        event: {
          status: "submitted",
          dutyAcknowledgement: {
            acknowledgedAt: null,
            acknowledgedByActorId: null,
          },
        } as any,
        receipt: {
          sosEventId: "sos-1",
          incidentId: "INC-1",
          clientEventId: activeCase.clientEventId,
          eventNo: "SOS-20261126-001",
          duplicate: false,
          serverReceivedAt: "2026-07-20T09:00:00.000Z",
          fleetReportConfirmedAt: "2026-07-20T09:00:00.000Z",
        },
      });
    }

    it("retries an undelivered SOS after 15 s, 30 s, then at most every 60 s", () => {
      let activeCase = newCase();
      const delaysMs: number[] = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        activeCase = markDriverSosCaseFailed(activeCase, "網路連線中斷");
        // Measured from the failure's own timestamp, not the test's clock.
        const failedAt = Date.parse(activeCase.timeline[0]!.occurredAt);
        delaysMs.push(Date.parse(activeCase.nextAttemptAt) - failedAt);
      }

      expect(delaysMs).toEqual([15_000, 30_000, 60_000, 60_000, 60_000]);
    });

    it("never stores an undelivered copy over a delivered copy of the same SOS", async () => {
      const pending = newCase();
      const delivered = deliveredCopyOf(pending);
      vi.mocked(SecureStore.getItemAsync).mockResolvedValue(
        JSON.stringify(delivered),
      );
      vi.mocked(SecureStore.setItemAsync).mockClear();

      // A stale screen finishing a failed send late.
      await saveDriverSosActiveCase(
        markDriverSosCaseFailed(pending, "網路連線中斷"),
      );
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();

      // Newer delivered state and a different SOS are still written.
      await saveDriverSosActiveCase(delivered);
      await saveDriverSosActiveCase(markDriverSosCaseFailed(newCase(), "x"));
      expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(2);
    });

    it("keeps photos added on a reopened screen when an older screen saves late", async () => {
      const opened = newCase();
      // The reopened screen added a supplement photo and saved it.
      const withPhoto = queueDriverSosSupplement(opened, {
        note: "",
        attachments: [createAttachment("att-reopened")],
      });
      vi.mocked(SecureStore.getItemAsync).mockResolvedValue(
        JSON.stringify(withPhoto),
      );
      vi.mocked(SecureStore.setItemAsync).mockClear();

      // The older screen finishes its send and saves its own copy.
      await saveDriverSosActiveCase(deliveredCopyOf(opened));

      const written = JSON.parse(
        vi.mocked(SecureStore.setItemAsync).mock.calls[0]![1] as string,
      );
      expect(written.receipt).not.toBeNull();
      expect(
        written.supplements.flatMap((supplement: any) =>
          supplement.attachments.map((attachment: any) => attachment.id),
        ),
      ).toEqual(["att-reopened"]);
    });

    it("keeps the SOS in this browser tab's sessionStorage on the web build", async () => {
      const tabStorage = new Map<string, string>();
      vi.stubGlobal("document", {});
      vi.stubGlobal("window", {
        sessionStorage: {
          getItem: (key: string) => tabStorage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            tabStorage.set(key, value);
          },
          removeItem: (key: string) => {
            tabStorage.delete(key);
          },
        },
      });
      vi.mocked(SecureStore.getItemAsync).mockClear();
      vi.mocked(SecureStore.setItemAsync).mockClear();
      try {
        const pending = newCase();
        await saveDriverSosActiveCase(pending);
        const loaded = await loadDriverSosActiveCase();

        expect(loaded?.clientEventId).toBe(pending.clientEventId);
        expect(tabStorage.has("drts.driver.sos.activeCase")).toBe(true);
        expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
        expect(SecureStore.getItemAsync).not.toHaveBeenCalled();

        await saveDriverSosActiveCase(null);
        expect(tabStorage.has("drts.driver.sos.activeCase")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("R4-B2 outbox write/clear session coordination", () => {
    function newCase() {
      return createDriverSosActiveCase({
        situation: "passenger_conflict",
        description: "乘客衝突",
        offlineAtTrigger: false,
        location: null,
        orderId: null,
        taskId: null,
      });
    }

    function deliveredCopyOf(activeCase: ReturnType<typeof newCase>) {
      return markDriverSosCaseSubmitted(activeCase, {
        event: {
          status: "submitted",
          dutyAcknowledgement: {
            acknowledgedAt: null,
            acknowledgedByActorId: null,
          },
        } as any,
        receipt: {
          sosEventId: "sos-1",
          incidentId: "INC-1",
          clientEventId: activeCase.clientEventId,
          eventNo: "SOS-20261126-001",
          duplicate: false,
          serverReceivedAt: "2026-07-20T09:00:00.000Z",
          fleetReportConfirmedAt: "2026-07-20T09:00:00.000Z",
        },
      });
    }

    function deferredPromise<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    it("prevents delayed saveDriverSosActiveCase from overwriting next driver's case or resurrecting cleared storage after logout", async () => {
      const store = new Map<string, string>();
      const delayedWrite = deferredPromise<void>();
      let pauseFirstReceipt = true;

      vi.mocked(SecureStore.getItemAsync).mockImplementation(
        async (key) => store.get(key) ?? null,
      );
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
        store.delete(key);
      });
      vi.mocked(SecureStore.setItemAsync).mockImplementation(
        async (key, value) => {
          if (pauseFirstReceipt && value.includes("SOS-A")) {
            pauseFirstReceipt = false;
            await delayedWrite.promise;
          }
          store.set(key, value);
        },
      );

      setDriverSosOutboxSession("drv-a", { sessionEpoch: 1, resetEpoch: true });
      const caseA = deliveredCopyOf({
        ...newCase(),
        ownerDriverId: "drv-a",
        eventNo: "SOS-A",
      });
      caseA.receipt = {
        ...caseA.receipt!,
        eventNo: "SOS-A",
      };

      const writeAPromise = saveDriverSosActiveCase(caseA, {
        ownerDriverId: "drv-a",
        sessionEpoch: 1,
        logoutGeneration: 0,
      });
      // Let readStoredCase finish so writeAPromise is paused inside setItemAsync
      await Promise.resolve();
      await Promise.resolve();

      // Explicit logout + driver B sign-in + driver B save
      setDriverSosOutboxSession(null, { sessionEpoch: 2, resetEpoch: true });
      noteDriverSosSessionCleared({
        explicitLogout: true,
        keptUndeliveredSos: false,
      });
      await clearStoredDriverSosActiveCase();
      setDriverSosOutboxSession("drv-b", { sessionEpoch: 3, resetEpoch: true });
      const caseB = {
        ...newCase(),
        ownerDriverId: "drv-b",
        eventNo: "SOS-B",
      };
      await expect(
        saveDriverSosActiveCase(caseB, {
          ownerDriverId: "drv-b",
          sessionEpoch: 3,
          logoutGeneration: 1,
        }),
      ).resolves.toBe(true);
      expect(store.get("drts.driver.sos.activeCase")).toContain("SOS-B");

      // Release suspended A write -> must reconcile back to B and return false
      delayedWrite.resolve();
      await expect(writeAPromise).resolves.toBe(false);
      expect(store.get("drts.driver.sos.activeCase")).toContain("SOS-B");
      expect(store.get("drts.driver.sos.activeCase")).not.toContain("SOS-A");

      // Also test logout without subsequent driver B: storage stays deleted
      const delayedWrite2 = deferredPromise<void>();
      vi.mocked(SecureStore.setItemAsync).mockImplementation(
        async (key, value) => {
          if (value.includes("SOS-B2")) {
            await delayedWrite2.promise;
          }
          store.set(key, value);
        },
      );
      const caseB2 = {
        ...newCase(),
        ownerDriverId: "drv-b",
        eventNo: "SOS-B2",
      };
      const writeB2Promise = saveDriverSosActiveCase(caseB2, {
        ownerDriverId: "drv-b",
        sessionEpoch: 3,
        logoutGeneration: 1,
      });
      await Promise.resolve();
      await Promise.resolve();
      setDriverSosOutboxSession(null, { sessionEpoch: 4, resetEpoch: true });
      noteDriverSosSessionCleared({
        explicitLogout: true,
        keptUndeliveredSos: false,
      });
      await clearStoredDriverSosActiveCase();
      delayedWrite2.resolve();
      await expect(writeB2Promise).resolves.toBe(false);
      expect(store.get("drts.driver.sos.activeCase")).toBeUndefined();
    });

    it("prevents delayed markStoredDriverSosSessionLost and getItemAsync from overwriting after logout/switch", async () => {
      const store = new Map<string, string>();
      const delayedMark = deferredPromise<void>();
      const delayedRead = deferredPromise<string | null>();

      setDriverSosOutboxSession("drv-a", { sessionEpoch: 1, resetEpoch: true });
      const pendingA = { ...newCase(), ownerDriverId: "drv-a" };
      store.set("drts.driver.sos.activeCase", JSON.stringify(pendingA));

      vi.mocked(SecureStore.getItemAsync).mockImplementation(
        async (key) => store.get(key) ?? null,
      );
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
        store.delete(key);
      });
      vi.mocked(SecureStore.setItemAsync).mockImplementation(
        async (key, value) => {
          if (value.includes("sessionLostAt")) {
            await delayedMark.promise;
          }
          store.set(key, value);
        },
      );

      const markPromise = markStoredDriverSosSessionLost(
        "2026-12-14T05:00:00.000Z",
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      noteDriverSosSessionCleared({
        explicitLogout: true,
        keptUndeliveredSos: false,
      });
      await clearStoredDriverSosActiveCase();

      delayedMark.resolve();
      await markPromise;
      expect(store.get("drts.driver.sos.activeCase")).toBeUndefined();

      // Delayed getItemAsync during saveDriverSosActiveCase across switch never calls setItemAsync
      vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(
        () => delayedRead.promise,
      );
      vi.mocked(SecureStore.setItemAsync).mockClear();
      setDriverSosOutboxSession("drv-a", { sessionEpoch: 5, resetEpoch: true });
      const pendingSave = saveDriverSosActiveCase(
        { ...newCase(), ownerDriverId: "drv-a" },
        {
          ownerDriverId: "drv-a",
          sessionEpoch: 5,
          logoutGeneration: getDriverSosLogoutGeneration(),
        },
      );
      await Promise.resolve();
      setDriverSosOutboxSession("drv-b", { sessionEpoch: 6, resetEpoch: true });
      await clearStoredDriverSosActiveCaseOfOtherDriver("drv-b");
      delayedRead.resolve(null);
      await expect(pendingSave).resolves.toBe(false);
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    });

    it("merges same-case concurrent receipt and duty-readback writes without dropping receipt or duty progress (R5-C)", async () => {
      const store = new Map<string, string>();
      const delayedReceiptWrite = deferredPromise<void>();
      let pauseFirstReceipt = true;

      vi.mocked(SecureStore.getItemAsync).mockImplementation(
        async (key) => store.get(key) ?? null,
      );
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
        store.delete(key);
      });
      vi.mocked(SecureStore.setItemAsync).mockImplementation(
        async (key, value) => {
          if (pauseFirstReceipt && value.includes("SOS-SAME-1")) {
            pauseFirstReceipt = false;
            await delayedReceiptWrite.promise;
          }
          store.set(key, value);
        },
      );

      setDriverSosOutboxSession("drv-same", {
        sessionEpoch: 1,
        resetEpoch: true,
      });
      const baseCase = {
        ...newCase(),
        ownerDriverId: "drv-same",
        attachments: [
          {
            id: "att-1",
            uri: "file:///tmp/photo.jpg",
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            fileSize: 123,
            addedAt: "2026-07-20T09:00:00.000Z",
            uploadState: "local" as const,
            serverAttachmentId: null,
            scanStatus: null,
            lastError: null,
          },
        ],
      };
      const receiptCase = deliveredCopyOf(baseCase);
      receiptCase.receipt = {
        ...receiptCase.receipt!,
        eventNo: "SOS-SAME-1",
      };
      receiptCase.eventNo = "SOS-SAME-1";

      // Start receipt save (pauses on SecureStore.setItemAsync)
      const receiptSavePromise = saveDriverSosActiveCase(receiptCase, {
        ownerDriverId: "drv-same",
        sessionEpoch: 1,
        logoutGeneration: 0,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // Concurrent same-case duty readback write finishes first
      const dutyAckCase = {
        ...receiptCase,
        status: "acknowledged" as const,
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:05:00.000Z",
          acknowledgedByActorId: "ops-duty-1",
        },
      };
      const dutySaveOk = await saveDriverSosActiveCase(dutyAckCase, {
        ownerDriverId: "drv-same",
        sessionEpoch: 1,
        logoutGeneration: 0,
      });
      expect(dutySaveOk).toBe(true);

      // Now release the delayed initial receipt write -> must return true and preserve BOTH receipt & duty acknowledgement & attachment
      delayedReceiptWrite.resolve();
      await expect(receiptSavePromise).resolves.toBe(true);

      const finalStored = JSON.parse(
        store.get("drts.driver.sos.activeCase")!,
      ) as ReturnType<typeof deliveredCopyOf>;
      expect(finalStored.clientEventId).toBe(baseCase.clientEventId);
      expect(finalStored.receipt?.eventNo).toBe("SOS-SAME-1");
      expect(finalStored.status).toBe("acknowledged");
      expect(finalStored.dutyAcknowledgement.acknowledgedByActorId).toBe(
        "ops-duty-1",
      );
      expect(finalStored.attachments).toHaveLength(1);
    });

    it("monotonically preserves confirmed attachment serverAttachmentId/scanStatus and duty ack in reverse write order (R6-D)", async () => {
      const createDeferred = <T,>() => {
        let resolve!: (value: T | PromiseLike<T>) => void;
        const promise = new Promise<T>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };
      const store = new Map<string, string>();
      const delayedDutyWrite = createDeferred<void>();
      const dutyWriteReached = createDeferred<void>();
      let pauseFirstDuty = true;

      vi.mocked(SecureStore.getItemAsync).mockImplementation(
        async (key) => store.get(key) ?? null,
      );
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
        store.delete(key);
      });
      vi.mocked(SecureStore.setItemAsync).mockImplementation(
        async (key, value) => {
          if (pauseFirstDuty && value.includes("ops-duty-r6d")) {
            pauseFirstDuty = false;
            dutyWriteReached.resolve();
            await delayedDutyWrite.promise;
          }
          store.set(key, value);
        },
      );

      setDriverSosOutboxSession("drv-same", {
        sessionEpoch: 1,
        resetEpoch: true,
      });

      const baseCase = {
        ...deliveredCopyOf(newCase()),
        ownerDriverId: "drv-same",
        attachments: [
          {
            id: "att-1",
            uri: "file:///tmp/photo.jpg",
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            fileSize: 123,
            addedAt: "2026-07-20T09:00:00.000Z",
            uploadState: "local" as const,
            serverAttachmentId: null,
            scanStatus: null,
            lastError: null,
          },
        ],
      };

      // Stale duty write starts first while attachment is still "local" and pauses at SecureStore.setItemAsync
      const staleDutyCase = {
        ...baseCase,
        status: "acknowledged" as const,
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:05:00.000Z",
          acknowledgedByActorId: "ops-duty-r6d",
        },
      };
      const dutySavePromise = saveDriverSosActiveCase(staleDutyCase, {
        ownerDriverId: "drv-same",
        sessionEpoch: 1,
        logoutGeneration: 0,
      });
      await dutyWriteReached.promise;

      // Attachment confirm finishes while duty write is paused
      const confirmedCase = {
        ...baseCase,
        attachments: [
          {
            ...baseCase.attachments[0]!,
            uploadState: "confirmed" as const,
            serverAttachmentId: "att-r6d-1",
            scanStatus: "pending" as const,
            lastError: null,
          },
        ],
      };
      await expect(
        saveDriverSosActiveCase(confirmedCase, {
          ownerDriverId: "drv-same",
          sessionEpoch: 1,
          logoutGeneration: 0,
        }),
      ).resolves.toBe(true);

      // Release delayed stale duty write -> must NOT regress attachments[0] back to local/null
      delayedDutyWrite.resolve();
      await expect(dutySavePromise).resolves.toBe(true);

      const finalStored = JSON.parse(
        store.get("drts.driver.sos.activeCase")!,
      ) as ReturnType<typeof deliveredCopyOf>;
      expect(finalStored.status).toBe("acknowledged");
      expect(finalStored.dutyAcknowledgement.acknowledgedByActorId).toBe(
        "ops-duty-r6d",
      );
      expect(finalStored.attachments[0]).toMatchObject({
        id: "att-1",
        uploadState: "confirmed",
        serverAttachmentId: "att-r6d-1",
        scanStatus: "pending",
        lastError: null,
      });
    });

    it("preserves attachment_pending syncState across both write orders for unavailable/pending/error attachments and terminal scanStatus monotonicity (R7-D)", async () => {
      const store = new Map<string, string>();
      vi.mocked(SecureStore.getItemAsync).mockImplementation(
        async (key) => store.get(key) ?? null,
      );
      vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
        store.delete(key);
      });
      vi.mocked(SecureStore.setItemAsync).mockImplementation(
        async (key, value) => {
          store.set(key, value);
        },
      );
      setDriverSosOutboxSession("drv-r7d", { sessionEpoch: 1, resetEpoch: true });

      const base = {
        ...deliveredCopyOf(newCase()),
        ownerDriverId: "drv-r7d",
        attachments: [
          {
            id: "att-r7d",
            uri: "file:///tmp/photo.jpg",
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            fileSize: 123,
            addedAt: "2026-07-20T09:00:00.000Z",
            uploadState: "local" as const,
            serverAttachmentId: null,
            scanStatus: null,
            lastError: null,
          },
        ],
      };

      const dutySubmitted = {
        ...base,
        syncState: "submitted" as const,
        status: "acknowledged" as const,
        dutyAcknowledgement: {
          acknowledgedAt: "2026-07-20T09:05:00.000Z",
          acknowledgedByActorId: "ops-duty-r7d",
        },
      };

      for (const scanStatus of ["unavailable", "pending", "error"] as const) {
        const attachmentPending = {
          ...base,
          syncState: "attachment_pending" as const,
          lastError: "SOS 已送達；部分附件仍等待儲存或掃描服務。",
          attachments: [
            {
              ...base.attachments[0]!,
              uploadState: "confirmed" as const,
              serverAttachmentId: `att-${scanStatus}`,
              scanStatus,
              lastError: `scan_${scanStatus}`,
            },
          ],
        };

        // Order 1: attachment_pending (base) merged with delayed duty submitted (incoming)
        const mergedReverse = mergeSameDriverSosCases(
          attachmentPending,
          dutySubmitted,
        );
        expect(mergedReverse.syncState).toBe("attachment_pending");
        expect(mergedReverse.attachments[0]).toMatchObject({
          uploadState: "confirmed",
          serverAttachmentId: `att-${scanStatus}`,
          scanStatus,
        });
        expect(mergedReverse.dutyAcknowledgement.acknowledgedByActorId).toBe(
          "ops-duty-r7d",
        );

        // Order 2: duty submitted (base) merged with attachment_pending (incoming)
        const mergedForward = mergeSameDriverSosCases(
          dutySubmitted,
          attachmentPending,
        );
        expect(mergedForward.syncState).toBe("attachment_pending");
        expect(mergedForward.attachments[0]).toMatchObject({
          uploadState: "confirmed",
          serverAttachmentId: `att-${scanStatus}`,
          scanStatus,
        });
      }

      // Terminal scanStatus "clean" / "infected" outranks "unavailable" / "error" / "pending"
      const cleanCase = {
        ...base,
        syncState: "complete" as const,
        attachments: [
          {
            ...base.attachments[0]!,
            uploadState: "confirmed" as const,
            serverAttachmentId: "att-clean",
            scanStatus: "clean" as const,
            lastError: null,
          },
        ],
      };
      const staleUnavailableCase = {
        ...base,
        syncState: "attachment_pending" as const,
        attachments: [
          {
            ...base.attachments[0]!,
            uploadState: "confirmed" as const,
            serverAttachmentId: "att-clean",
            scanStatus: "unavailable" as const,
            lastError: "scan_unavailable",
          },
        ],
      };
      const mergedTerminal = mergeSameDriverSosCases(
        cleanCase,
        staleUnavailableCase,
      );
      expect(mergedTerminal.syncState).toBe("complete");
      expect(mergedTerminal.attachments[0]?.scanStatus).toBe("clean");

      // Supplement pending preservation across stale complete/submitted merge
      const withPendingSupplement = {
        ...base,
        syncState: "attachment_pending" as const,
        attachments: [],
        supplements: [
          {
            id: "sup-1",
            note: "",
            createdAt: "2026-07-20T09:02:00.000Z",
            state: "attachment_pending" as const,
            lastError: "scan_unavailable",
            attachments: [
              {
                ...base.attachments[0]!,
                id: "sup-att-1",
                uploadState: "confirmed" as const,
                serverAttachmentId: "srv-sup-1",
                scanStatus: "unavailable" as const,
                lastError: "scan_unavailable",
              },
            ],
          },
        ],
      };
      const mergedSup = mergeSameDriverSosCases(
        withPendingSupplement,
        { ...dutySubmitted, attachments: [] },
      );
      expect(mergedSup.syncState).toBe("attachment_pending");
      expect(mergedSup.supplements[0]?.state).toBe("attachment_pending");
    });

    it("marks submitted cases with unuploaded primary attachments as attachment_pending and preserves terminal cases (R8-D)", () => {
      const caseWithLocal = createDriverSosActiveCase({
        situation: "passenger_conflict",
        description: "乘客衝突",
        attachments: [createAttachment("att-r8d-local")],
        offlineAtTrigger: false,
        location: null,
        orderId: null,
        taskId: null,
      });

      const submittedPending = markDriverSosCaseSubmitted(caseWithLocal, {
        event: {
          status: "submitted",
          dutyAcknowledgement: {
            acknowledgedAt: null,
            acknowledgedByActorId: null,
          },
        } as any,
        receipt: {
          sosEventId: "sos-r8d-1",
          incidentId: "INC-R8D-1",
          clientEventId: caseWithLocal.clientEventId,
          eventNo: "SOS-R8D-1",
          duplicate: false,
          serverReceivedAt: "2026-12-14T08:40:00.000Z",
          fleetReportConfirmedAt: "2026-12-14T08:40:00.000Z",
        },
      });
      expect(submittedPending.syncState).toBe("attachment_pending");

      const submittedClosed = markDriverSosCaseSubmitted(caseWithLocal, {
        event: {
          status: "closed",
          dutyAcknowledgement: {
            acknowledgedAt: null,
            acknowledgedByActorId: null,
          },
        } as any,
        receipt: {
          sosEventId: "sos-r8d-closed",
          incidentId: "INC-R8D-2",
          clientEventId: caseWithLocal.clientEventId,
          eventNo: "SOS-R8D-2",
          duplicate: false,
          serverReceivedAt: "2026-12-14T08:40:00.000Z",
          fleetReportConfirmedAt: "2026-12-14T08:40:00.000Z",
        },
      });
      expect(submittedClosed.syncState).toBe("submitted");

      const legacySubmittedLocal = {
        ...submittedPending,
        syncState: "submitted" as const,
      };
      const mergedLegacy = mergeSameDriverSosCases(
        legacySubmittedLocal,
        legacySubmittedLocal,
      );
      expect(mergedLegacy.syncState).toBe("attachment_pending");

      const mergedClosed = mergeSameDriverSosCases(
        submittedClosed,
        submittedClosed,
      );
      expect(mergedClosed.syncState).toBe("submitted");
    });
  });
});
