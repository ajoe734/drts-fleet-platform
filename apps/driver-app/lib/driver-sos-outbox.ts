import * as SecureStore from "expo-secure-store";
import type { ImagePickerAsset } from "expo-image-picker";
import type {
  DriverSosEventRecord,
  DriverSosEventType,
  DriverSosAttachmentScanStatus,
  DriverSosLocationSnapshot,
  DriverSosSeverity,
  DriverSosStatus,
  DriverSosSubmissionReceipt,
  PendingSosOutboxItem,
  SubmitDriverSosEventCommand,
  SubmitDriverSosEventResult,
} from "@drts/contracts";

import { driverIncidentSituations } from "./strings";

const DRIVER_SOS_ACTIVE_CASE_KEY = "drts.driver.sos.activeCase";
// An undelivered SOS is an emergency: retry quickly and never back off past a
// minute (15 s, 30 s, then every 60 s). 重新送出 always sends at once.
const DRIVER_SOS_RETRY_BASE_MS = 15_000;
const DRIVER_SOS_RETRY_MAX_MS = 60_000;

function isWebStorage(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

/**
 * Where an unsent SOS is kept, in driver words: on the phone in the app, in
 * this browser tab on the web build (sessionStorage, lost when it closes).
 */
export function sosSavedHereLabel(): string {
  return isWebStorage() ? "已暫存在這個瀏覽器分頁" : "已存在手機";
}

// Session and storage coordination shared across lib/api-client, app/sos, and
// driver-sos-outbox so a delayed SecureStore write from an old login/driver can
// never overwrite a logout delete or a subsequent driver's SOS case.
let explicitLogoutGeneration = 0;
let undeliveredSosKeptThroughSignOut = false;
let sessionAuthorityActive = false;
let activeSosOwnerDriverId: string | null = null;
let activeSosSessionEpoch = 0;
let sosStorageEpoch = 0;
let sosWriteSequence = 0;

type AuthoritativeSosStorageState =
  | {
      kind: "case";
      serialized: string;
      seq: number;
      storageEpoch: number;
      clientEventId: string;
      ownerDriverId: string | null;
      sessionEpoch: number;
      caseSnapshot: DriverSosActiveCase;
    }
  | { kind: "deleted"; seq: number; storageEpoch: number };

let latestAuthoritativeStorageState: AuthoritativeSosStorageState | null = null;

export interface DriverSosWriteScope {
  ownerDriverId?: string | null;
  sessionEpoch?: number;
  logoutGeneration?: number;
  allowSessionEndedKeep?: boolean;
}

function normalizeOwnerDriverId(
  ownerDriverId?: string | null,
): string | null {
  const trimmed = ownerDriverId?.trim();
  return trimmed ? trimmed : null;
}

/** Called by lib/api-client whenever the active driver session or epoch changes. */
export function setDriverSosOutboxSession(
  ownerDriverId: string | null,
  options?: { sessionEpoch?: number; resetEpoch?: boolean },
): void {
  sessionAuthorityActive = true;
  const normalized = normalizeOwnerDriverId(ownerDriverId);
  const changedOwner = normalized !== activeSosOwnerDriverId;
  activeSosOwnerDriverId = normalized;
  if (options?.sessionEpoch !== undefined) {
    activeSosSessionEpoch = options.sessionEpoch;
  } else if (changedOwner || normalized === null || options?.resetEpoch) {
    activeSosSessionEpoch += 1;
  }
}

export function getDriverSosOutboxScope(): {
  ownerDriverId: string | null;
  sessionEpoch: number;
  logoutGeneration: number;
  storageEpoch: number;
} {
  return {
    ownerDriverId: activeSosOwnerDriverId,
    sessionEpoch: activeSosSessionEpoch,
    logoutGeneration: explicitLogoutGeneration,
    storageEpoch: sosStorageEpoch,
  };
}

/** Called by lib/api-client whenever the stored session is cleared. */
export function noteDriverSosSessionCleared(event: {
  explicitLogout: boolean;
  keptUndeliveredSos: boolean;
}): void {
  if (event.explicitLogout) {
    explicitLogoutGeneration += 1;
    sosStorageEpoch += 1;
    const seq = ++sosWriteSequence;
    latestAuthoritativeStorageState = {
      kind: "deleted",
      seq,
      storageEpoch: sosStorageEpoch,
    };
    undeliveredSosKeptThroughSignOut = false;
    return;
  }
  undeliveredSosKeptThroughSignOut =
    undeliveredSosKeptThroughSignOut || event.keptUndeliveredSos;
}

/** Called by lib/api-client after a driver signs in. */
export function noteDriverSosSignedIn(): void {
  undeliveredSosKeptThroughSignOut = false;
}

/** Called by the SOS screen when the kept SOS reaches the server after all. */
export function noteDriverSosDelivered(): void {
  undeliveredSosKeptThroughSignOut = false;
}

/** Increases on every explicit logout; a send started before must not save. */
export function getDriverSosLogoutGeneration(): number {
  return explicitLogoutGeneration;
}

/** True while signed out after an automatic sign-out kept an unsent SOS. */
export function hasUndeliveredSosKeptThroughSignOut(): boolean {
  return undeliveredSosKeptThroughSignOut;
}

// Expo SecureStore has no web implementation (its web module is empty, so
// every call rejects). Match lib/api-client's driverStorage: this browser
// tab's sessionStorage on web, SecureStore in the phone app. api-client clears
// and inspects the SOS case through driverStorage, so both must agree.
const sosStorage = {
  async getItemAsync(key: string): Promise<string | null> {
    return isWebStorage()
      ? window.sessionStorage.getItem(key)
      : SecureStore.getItemAsync(key);
  },
  async setItemAsync(key: string, value: string): Promise<void> {
    if (isWebStorage()) {
      window.sessionStorage.setItem(key, value);
      return;
    }
    await SecureStore.setItemAsync(key, value);
  },
  async deleteItemAsync(key: string): Promise<void> {
    if (isWebStorage()) {
      window.sessionStorage.removeItem(key);
      return;
    }
    await SecureStore.deleteItemAsync(key);
  },
};

export type SosSituationId = (typeof driverIncidentSituations)[number]["id"];

export type DriverSosCaseState = PendingSosOutboxItem["state"];
export type DriverSosTimelineTone =
  | "danger"
  | "warn"
  | "info"
  | "success"
  | "neutral";

export interface DriverSosAttachmentDraft {
  id: string;
  uri: string;
  fileName: string;
  mimeType: string | null;
  fileSize: number | null;
  addedAt: string;
  uploadState:
    | "local"
    | "uploading"
    | "confirmed"
    | "unavailable"
    | "failed_retryable";
  serverAttachmentId: string | null;
  scanStatus: DriverSosAttachmentScanStatus | null;
  lastError: string | null;
}

export interface DriverSosSupplementDraft {
  id: string;
  note: string;
  attachments: DriverSosAttachmentDraft[];
  createdAt: string;
  state: "attachment_pending" | "complete" | "failed_retryable";
  lastError: string | null;
}

export interface DriverSosTimelineRecord {
  id: string;
  kind: string;
  title: string;
  detail: string;
  occurredAt: string;
  tone: DriverSosTimelineTone;
}

export interface DriverSosActiveCase {
  clientEventId: string;
  incidentId: string | null;
  eventNo: string | null;
  eventType: DriverSosEventType | null;
  situation?: SosSituationId | null;
  severity?: DriverSosSeverity | null;
  description: string;
  driverId?: string | null;
  /**
   * Local only, never sent: the signed-in driver who raised this SOS. An
   * undelivered case survives an automatic sign-out so it can be resent; it
   * is discarded only if a different driver signs in on this device.
   */
  ownerDriverId?: string | null;
  /**
   * Local only: when the session ended (expired or revoked) while this SOS
   * was undelivered. The SOS screen keeps warning the driver until it lands.
   */
  sessionLostAt?: string | null;
  /**
   * Local only: the server refused this SOS in a way a retry cannot fix
   * (a 4xx other than 401/408/409/429). No automatic resend; 重新送出 still
   * works.
   */
  autoResendBlocked?: boolean;
  /** Local only: dismissed with 不用了 (not 誤觸) from the 30-minute prompt. */
  cancelledByDriver?: boolean;
  vehicleId?: string | null;
  plateNo?: string | null;
  attachments: DriverSosAttachmentDraft[];
  originalTriggeredAt: string;
  offlineAtTrigger: boolean;
  location: DriverSosLocationSnapshot | null;
  orderId: string | null;
  taskId: string | null;
  syncState: DriverSosCaseState;
  attemptCount: number;
  nextAttemptAt: string;
  lastError: string | null;
  receipt: DriverSosSubmissionReceipt | null;
  supplements: DriverSosSupplementDraft[];
  dialRecords?: Array<{
    id: string;
    target: string;
    phoneNumber: string;
    occurredAt: string;
  }>;
  falseAlarm: {
    dismissed: boolean;
    dismissedAt: string | null;
    note: string | null;
  };
  /**
   * Honest canonical duty-ack state from the server. Must stay null until a
   * server readback actually reports an acknowledging actor — submission
   * alone never implies a duty person has been assigned.
   */
  dutyAcknowledgement: {
    acknowledgedAt: string | null;
    acknowledgedByActorId: string | null;
  };
  /**
   * Last authoritative S-3 status observed from the server (submitted,
   * duty_alerted, acknowledged, investigating, resolved, closed, ...). Null
   * until the first submit response or readback arrives.
   */
  status: DriverSosStatus | null;
  timeline: DriverSosTimelineRecord[];
}

export function mapSituationToDriverSosEventType(
  situationId: SosSituationId | null | undefined,
): DriverSosEventType | null {
  switch (situationId) {
    case "traffic_collision":
      return "traffic_accident";
    case "medical_emergency":
      return "passenger_medical";
    case "passenger_conflict":
    case "route_threat":
      return "security_incident";
    case "vehicle_breakdown":
    case "other":
      return "other";
    default:
      return null;
  }
}

export function getSituationLabel(
  situationId: SosSituationId | null | undefined,
): string | null {
  if (!situationId) {
    return null;
  }

  return (
    driverIncidentSituations.find((situation) => situation.id === situationId)
      ?.label ?? null
  );
}

export function formatSosDescription(params: {
  situationLabel?: string | null;
  details?: string | null;
  platformContext?: {
    platformLabel?: string | null;
    platformCode?: string | null;
    mirrorOrderId?: string | null;
    externalOrderId?: string | null;
    nativeStatusLabel?: string | null;
  } | null;
}): string {
  const lines: string[] = [];
  if (params.situationLabel) {
    lines.push(`事件情況：${params.situationLabel}`);
  }

  const detail = params.details?.trim();
  if (detail) {
    lines.push(detail);
  }

  if (params.platformContext && params.platformContext.platformCode) {
    lines.push(
      "",
      "[SOS 平台任務上下文]",
      `來源平台：${params.platformContext.platformLabel || params.platformContext.platformCode}（${params.platformContext.platformCode}）`,
    );
    if (params.platformContext.mirrorOrderId) {
      lines.push(`本地鏡像訂單：${params.platformContext.mirrorOrderId}`);
    }
    if (params.platformContext.externalOrderId) {
      lines.push(`外部訂單：${params.platformContext.externalOrderId}`);
    }
    if (params.platformContext.nativeStatusLabel) {
      lines.push(`目前平台狀態：${params.platformContext.nativeStatusLabel}`);
    }
  }

  return lines.join("\n").trim();
}

function createLocalId(prefix: string): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }

  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function createClientEventId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }

  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(
    /[xy]/g,
    (character) => {
      const random = Math.floor(Math.random() * 16);
      const value = character === "x" ? random : (random & 0x3) | 0x8;
      return value.toString(16);
    },
  );
}

function clampRetryDelayMs(attemptCount: number) {
  const rawDelay =
    DRIVER_SOS_RETRY_BASE_MS * 2 ** Math.max(0, Math.min(attemptCount - 1, 5));
  return Math.min(rawDelay, DRIVER_SOS_RETRY_MAX_MS);
}

function addMs(isoTimestamp: string, durationMs: number) {
  const parsed = Date.parse(isoTimestamp);
  const baseMs = Number.isNaN(parsed) ? Date.now() : parsed;
  return new Date(baseMs + durationMs).toISOString();
}

function cloneTimelineEntry(
  entry: DriverSosTimelineRecord,
): DriverSosTimelineRecord {
  return { ...entry };
}

function normalizeAttachmentDraft(
  attachment: DriverSosAttachmentDraft,
): DriverSosAttachmentDraft {
  return {
    ...attachment,
    fileSize: attachment.fileSize ?? null,
    uploadState: attachment.uploadState ?? "local",
    serverAttachmentId: attachment.serverAttachmentId ?? null,
    scanStatus: attachment.scanStatus ?? null,
    lastError: attachment.lastError ?? null,
  };
}

function appendTimelineEntry(
  activeCase: DriverSosActiveCase,
  entry: Omit<DriverSosTimelineRecord, "id">,
): DriverSosActiveCase {
  return {
    ...activeCase,
    timeline: [
      {
        id: createLocalId("sos-timeline"),
        ...entry,
      },
      ...activeCase.timeline,
    ],
  };
}

export function createDriverSosAttachmentDraft(
  asset: Pick<ImagePickerAsset, "uri" | "mimeType" | "fileName" | "fileSize">,
): DriverSosAttachmentDraft {
  const now = new Date().toISOString();
  return {
    id: createLocalId("sos-attachment"),
    uri: asset.uri,
    fileName:
      asset.fileName?.trim() ||
      asset.uri.split("/").pop()?.trim() ||
      `sos-${now}.jpg`,
    mimeType: asset.mimeType?.trim() || null,
    fileSize:
      typeof asset.fileSize === "number" && asset.fileSize > 0
        ? asset.fileSize
        : null,
    addedAt: now,
    uploadState: "local",
    serverAttachmentId: null,
    scanStatus: null,
    lastError: null,
  };
}

export function createDriverSosActiveCase(params: {
  eventType?: DriverSosEventType | null;
  situation?: SosSituationId | null;
  severity?: DriverSosSeverity | null;
  description: string;
  driverId?: string | null;
  ownerDriverId?: string | null;
  vehicleId?: string | null;
  plateNo?: string | null;
  attachments?: DriverSosAttachmentDraft[];
  originalTriggeredAt?: string;
  offlineAtTrigger: boolean;
  location: DriverSosLocationSnapshot | null;
  orderId: string | null;
  taskId: string | null;
}): DriverSosActiveCase {
  const now = new Date().toISOString();
  const originalTriggeredAt = params.originalTriggeredAt || now;
  const eventType =
    params.eventType !== undefined
      ? params.eventType
      : mapSituationToDriverSosEventType(params.situation);
  const attachments = params.attachments ? [...params.attachments] : [];

  const baseCase: DriverSosActiveCase = {
    clientEventId: createClientEventId(),
    incidentId: null,
    eventNo: null,
    eventType,
    situation: params.situation ?? null,
    severity: params.severity ?? (eventType ? "major" : "normal"),
    description: params.description.trim(),
    driverId: params.driverId ?? null,
    ownerDriverId: params.ownerDriverId ?? null,
    vehicleId: params.vehicleId ?? null,
    plateNo: params.plateNo ?? null,
    attachments,
    originalTriggeredAt,
    offlineAtTrigger: params.offlineAtTrigger,
    location: params.location,
    orderId: params.orderId,
    taskId: params.taskId,
    syncState: "pending",
    attemptCount: 0,
    nextAttemptAt: now,
    lastError: null,
    receipt: null,
    supplements: [],
    dialRecords: [],
    falseAlarm: {
      dismissed: false,
      dismissedAt: null,
      note: null,
    },
    dutyAcknowledgement: {
      acknowledgedAt: null,
      acknowledgedByActorId: null,
    },
    status: null,
    timeline: [],
  };

  let nextCase = appendTimelineEntry(baseCase, {
    kind: "sos_local_triggered",
    title: "已觸發 SOS",
    detail: params.offlineAtTrigger
      ? "裝置目前離線，事件已保存於本機，連線後自動補送。"
      : "事件已保存於本機，準備送往車隊安全值班。",
    occurredAt: originalTriggeredAt,
    tone: "danger",
  });

  if (attachments.length > 0) {
    nextCase = appendTimelineEntry(nextCase, {
      kind: "attachment_added",
      title: "已附上現場附件",
      detail: `${attachments.length} 件附件已綁定到 SOS 事件。`,
      occurredAt: now,
      tone: "info",
    });
  }

  return nextCase;
}

export function buildDriverSosSubmitCommand(
  activeCase: DriverSosActiveCase,
): SubmitDriverSosEventCommand {
  const command: SubmitDriverSosEventCommand = {
    clientEventId: activeCase.clientEventId,
    orderId: activeCase.orderId,
    taskId: activeCase.taskId,
    eventType: activeCase.eventType,
    severity:
      activeCase.severity ?? (activeCase.eventType ? "major" : "normal"),
    description: activeCase.description || null,
    location: activeCase.location,
    originalTriggeredAt: activeCase.originalTriggeredAt,
    offlineAtTrigger: activeCase.offlineAtTrigger,
  };

  if (activeCase.driverId !== undefined && activeCase.driverId !== null) {
    command.driverId = activeCase.driverId;
  }
  if (activeCase.vehicleId !== undefined && activeCase.vehicleId !== null) {
    command.vehicleId = activeCase.vehicleId;
  }
  if (activeCase.plateNo !== undefined && activeCase.plateNo !== null) {
    command.plateNo = activeCase.plateNo;
  }

  return command;
}

export function markDriverSosCaseSending(
  activeCase: DriverSosActiveCase,
): DriverSosActiveCase {
  return appendTimelineEntry(
    {
      ...activeCase,
      syncState: "sending",
      lastError: null,
    },
    {
      kind: "server_received",
      title: "正在送出",
      detail: "正在將 SOS 通報送往車隊安全值班。",
      occurredAt: new Date().toISOString(),
      tone: "info",
    },
  );
}

export function markDriverSosCaseSubmitted(
  activeCase: DriverSosActiveCase,
  result: SubmitDriverSosEventResult,
): DriverSosActiveCase {
  const receivedAt = result.receipt.fleetReportConfirmedAt;
  const hasPendingAttachments =
    !activeCase.falseAlarm.dismissed &&
    !isDriverSosStatusTerminal(result.event.status) &&
    hasPendingSosAttachments(activeCase);
  let nextCase: DriverSosActiveCase = {
    ...activeCase,
    incidentId: result.receipt.incidentId,
    eventNo: result.receipt.eventNo,
    syncState: hasPendingAttachments ? "attachment_pending" : "submitted",
    lastError: null,
    receipt: result.receipt,
    dutyAcknowledgement: { ...activeCase.dutyAcknowledgement },
    status: activeCase.status ?? "submitted",
  };

  nextCase = appendTimelineEntry(nextCase, {
    kind: "fleet_report_confirmed",
    title: result.receipt.duplicate ? "伺服器已確認既有 SOS" : "已送達安全值班",
    detail: result.receipt.duplicate
      ? `伺服器已確認既有通報，事件編號 ${result.receipt.eventNo}。`
      : `事件編號 ${result.receipt.eventNo} 已送達車隊安全值班，等待值班人員回應。`,
    occurredAt: receivedAt,
    tone: "success",
  });

  nextCase = appendTimelineEntry(nextCase, {
    kind: "incident_created",
    title: "已建立安全事件",
    detail: "系統已建立安全事件。",
    occurredAt: receivedAt,
    tone: "success",
  });

  if (activeCase.offlineAtTrigger) {
    nextCase = appendTimelineEntry(nextCase, {
      kind: "offline_replayed",
      title: "離線補送完成",
      detail: "離線期間建立的 SOS 已於重新連線後成功送達。",
      occurredAt: receivedAt,
      tone: "success",
    });
  }

  nextCase = applyDriverSosDutyReadback(nextCase, {
    status: result.event.status,
    dutyAcknowledgement: result.event.dutyAcknowledgement,
  });

  return nextCase;
}

const DRIVER_SOS_TERMINAL_STATUSES: ReadonlySet<DriverSosStatus> = new Set([
  "closed",
  "false_alarm_dismissed",
]);

/** Whether the server has reported a final S-3 state: no further readback
 * polling can observe any later transition past this point. */
export function isDriverSosStatusTerminal(
  status: DriverSosStatus | null,
): boolean {
  return status !== null && DRIVER_SOS_TERMINAL_STATUSES.has(status);
}

/** Ranks of the forward (non-false-alarm) S-3 progression reachable through
 * server readback, mirrored from the API's own
 * `DriverSosService.SOS_PROGRESS_RANK` so this client-side apply can refuse
 * an out-of-order result the same way the server already refuses an
 * out-of-order write. */
const DRIVER_SOS_READBACK_RANK: Partial<Record<DriverSosStatus, number>> = {
  submitted: 0,
  duty_alerted: 1,
  acknowledged: 2,
  investigating: 3,
  resolved: 4,
  closed: 5,
};

/**
 * Applies an authoritative server readback of the own SOS event. This is
 * the only path that is allowed to report duty acknowledgment or any later
 * investigating/resolved/closed progression: it only reflects what the
 * server's canonical status/dutyAcknowledgement actually says, never a
 * locally-inferred guess.
 */
export function applyDriverSosDutyReadback(
  activeCase: DriverSosActiveCase,
  readback: Pick<DriverSosEventRecord, "status" | "dutyAcknowledgement">,
): DriverSosActiveCase {
  const currentRank =
    activeCase.status === null
      ? undefined
      : DRIVER_SOS_READBACK_RANK[activeCase.status];
  const nextRank = DRIVER_SOS_READBACK_RANK[readback.status];
  if (
    currentRank !== undefined &&
    nextRank !== undefined &&
    nextRank < currentRank
  ) {
    // Two overlapping readback polls (e.g. the 20s interval firing again
    // before a slow in-flight request resolves) can settle out of order:
    // an older response reporting an earlier status/no owner must never
    // regress an already-applied later status or erase an already-known
    // duty acknowledgment once a newer response already advanced past it
    // (N1 native out-of-order polls).
    return activeCase;
  }

  const previouslyAcknowledged = Boolean(
    activeCase.dutyAcknowledgement.acknowledgedByActorId,
  );
  const nowAcknowledged = Boolean(
    readback.dutyAcknowledgement.acknowledgedByActorId,
  );
  const ackChanged =
    activeCase.dutyAcknowledgement.acknowledgedByActorId !==
      readback.dutyAcknowledgement.acknowledgedByActorId ||
    activeCase.dutyAcknowledgement.acknowledgedAt !==
      readback.dutyAcknowledgement.acknowledgedAt;
  const statusChanged = activeCase.status !== readback.status;

  if (!ackChanged && !statusChanged) {
    return activeCase;
  }

  let nextCase: DriverSosActiveCase = {
    ...activeCase,
    dutyAcknowledgement: { ...readback.dutyAcknowledgement },
    status: readback.status,
  };

  if (ackChanged && !previouslyAcknowledged && nowAcknowledged) {
    nextCase = appendTimelineEntry(nextCase, {
      kind: "duty_acknowledged",
      title: "值班人員已認領",
      detail: `值班人員已認領本次 SOS 通報，目前由 ${readback.dutyAcknowledgement.acknowledgedByActorId} 處理中。`,
      occurredAt:
        readback.dutyAcknowledgement.acknowledgedAt ?? new Date().toISOString(),
      tone: "success",
    });
  }

  if (statusChanged) {
    const now = new Date().toISOString();
    if (readback.status === "duty_alerted") {
      nextCase = appendTimelineEntry(nextCase, {
        kind: "duty_alert_dispatched",
        title: "已通知值班人員",
        detail: "安全值班主控台已顯示本次 SOS 警示。",
        occurredAt: now,
        tone: "info",
      });
    } else if (readback.status === "investigating") {
      nextCase = appendTimelineEntry(nextCase, {
        kind: "investigation_started",
        title: "事件調查中",
        detail: "值班人員正在調查本次安全事件。",
        occurredAt: now,
        tone: "info",
      });
    } else if (readback.status === "resolved") {
      nextCase = appendTimelineEntry(nextCase, {
        kind: "resolved",
        title: "事件已處理完成",
        detail: "安全事件已由值班人員標記為已解決。",
        occurredAt: now,
        tone: "success",
      });
    } else if (readback.status === "closed") {
      nextCase = appendTimelineEntry(nextCase, {
        kind: "closed",
        title: "事件已結案",
        detail: "安全事件已結案歸檔。",
        occurredAt: now,
        tone: "neutral",
      });
    }
  }

  return nextCase;
}

export function applyDriverSosAttachmentSyncResult(
  activeCase: DriverSosActiveCase,
  attachments: DriverSosAttachmentDraft[],
): DriverSosActiveCase {
  if (attachments.length === 0) {
    return activeCase;
  }

  const confirmedCount = attachments.filter(
    (attachment) => attachment.uploadState === "confirmed",
  ).length;
  const unavailableCount = attachments.filter(
    (attachment) => attachment.uploadState === "unavailable",
  ).length;
  const failedCount = attachments.filter(
    (attachment) => attachment.uploadState === "failed_retryable",
  ).length;
  const scanPendingCount = attachments.filter(
    (attachment) =>
      attachment.scanStatus === "unavailable" ||
      attachment.scanStatus === "error" ||
      attachment.scanStatus === "pending",
  ).length;
  const pending = unavailableCount + failedCount + scanPendingCount > 0;
  const now = new Date().toISOString();
  const attachmentById = new Map(
    attachments.map((attachment) => [attachment.id, attachment]),
  );
  const supplements = activeCase.supplements.map((supplement) => {
    const syncedAttachments = supplement.attachments.map(
      (attachment) => attachmentById.get(attachment.id) ?? attachment,
    );
    const supplementPending = syncedAttachments.some(
      (attachment) =>
        attachment.uploadState !== "confirmed" ||
        attachment.scanStatus === "pending" ||
        attachment.scanStatus === "unavailable" ||
        attachment.scanStatus === "error",
    );
    return {
      ...supplement,
      attachments: syncedAttachments,
      state: supplementPending
        ? ("attachment_pending" as const)
        : ("complete" as const),
      lastError:
        syncedAttachments.find((attachment) => attachment.lastError)
          ?.lastError ?? null,
    };
  });

  return appendTimelineEntry(
    {
      ...activeCase,
      attachments: activeCase.attachments.map(
        (attachment) => attachmentById.get(attachment.id) ?? attachment,
      ),
      supplements,
      syncState: pending ? "attachment_pending" : "complete",
      lastError: pending ? "SOS 已送達；部分附件仍等待儲存或掃描服務。" : null,
    },
    {
      kind: pending ? "attachment_sync_pending" : "attachment_sync_complete",
      title: pending ? "附件等待補送" : "附件處理完成",
      detail: pending
        ? `${confirmedCount} 件已確認，${unavailableCount} 件服務未就緒，${failedCount} 件可重試。SOS 主事件不受影響。`
        : `${confirmedCount} 件附件已由伺服器確認。`,
      occurredAt: now,
      tone: pending ? "warn" : "success",
    },
  );
}

export function markDriverSosCaseFailed(
  activeCase: DriverSosActiveCase,
  errorMessage: string,
): DriverSosActiveCase {
  const now = new Date().toISOString();
  const nextAttemptCount = activeCase.attemptCount + 1;
  return appendTimelineEntry(
    {
      ...activeCase,
      syncState: "failed_retryable",
      attemptCount: nextAttemptCount,
      nextAttemptAt: addMs(now, clampRetryDelayMs(nextAttemptCount)),
      lastError: errorMessage,
    },
    {
      kind: "sync_failed",
      title: "送出失敗",
      detail: `${errorMessage} ${sosSavedHereLabel()}，稍後會自動再送。`,
      occurredAt: now,
      tone: "warn",
    },
  );
}

export function queueDriverSosSupplement(
  activeCase: DriverSosActiveCase,
  params: {
    note: string;
    attachments: DriverSosAttachmentDraft[];
  },
): DriverSosActiveCase {
  const createdAt = new Date().toISOString();
  const supplement: DriverSosSupplementDraft = {
    id: createLocalId("sos-supplement"),
    note: params.note.trim(),
    attachments: [...params.attachments],
    createdAt,
    state: "attachment_pending",
    lastError: null,
  };
  // Only photos are uploaded (there is no API for supplement notes), so the
  // progress entry never suggests ops will read a note.
  const itemCount = supplement.attachments.length;

  return appendTimelineEntry(
    {
      ...activeCase,
      supplements: [supplement, ...activeCase.supplements],
    },
    {
      kind: "supplement_added",
      title: "已加入補充資料",
      detail: itemCount > 0 ? `${itemCount} 件附件待補送` : "已存在手機。",
      occurredAt: createdAt,
      tone: "info",
    },
  );
}

export function markDriverSosFalseAlarm(
  activeCase: DriverSosActiveCase,
  note: string,
): DriverSosActiveCase {
  const dismissedAt = new Date().toISOString();
  return appendTimelineEntry(
    {
      ...activeCase,
      falseAlarm: {
        dismissed: true,
        dismissedAt,
        note: note.trim() || null,
      },
    },
    {
      kind: "false_alarm_dismissed",
      title: "已標記誤觸",
      detail: note.trim() || "司機已以二次確認方式標記本次 SOS 為誤觸。",
      occurredAt: dismissedAt,
      tone: "warn",
    },
  );
}

export async function loadDriverSosActiveCase(): Promise<DriverSosActiveCase | null> {
  const raw = await sosStorage.getItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as DriverSosActiveCase;
    if (!parsed.clientEventId?.trim() || !parsed.originalTriggeredAt?.trim()) {
      throw new Error("Driver SOS local case payload is incomplete.");
    }

    return {
      ...parsed,
      attachments: Array.isArray(parsed.attachments)
        ? parsed.attachments.map(normalizeAttachmentDraft)
        : [],
      supplements: Array.isArray(parsed.supplements)
        ? parsed.supplements.map((supplement) => ({
            ...supplement,
            attachments: Array.isArray(supplement.attachments)
              ? supplement.attachments.map(normalizeAttachmentDraft)
              : [],
          }))
        : [],
      dialRecords: Array.isArray(parsed.dialRecords) ? parsed.dialRecords : [],
      timeline: Array.isArray(parsed.timeline)
        ? parsed.timeline.map(cloneTimelineEntry)
        : [],
      dutyAcknowledgement: parsed.dutyAcknowledgement ?? {
        acknowledgedAt: null,
        acknowledgedByActorId: null,
      },
    };
  } catch {
    await sosStorage.deleteItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
    return null;
  }
}

/**
 * True when writing `next` would make the stored copy of the same SOS look
 * undelivered again: the stored copy has a server receipt and `next` does
 * not (for example a stale screen finishing a failed send late).
 */
export function wouldRegressDeliveredSos(
  stored: Pick<DriverSosActiveCase, "clientEventId" | "receipt"> | null,
  next: Pick<DriverSosActiveCase, "clientEventId" | "receipt">,
): boolean {
  return Boolean(
    stored &&
    stored.clientEventId === next.clientEventId &&
    stored.receipt &&
    !next.receipt,
  );
}

const SOS_ATTACHMENT_UPLOAD_RANK: Record<
  DriverSosAttachmentDraft["uploadState"],
  number
> = {
  local: 0,
  failed_retryable: 1,
  unavailable: 1,
  uploading: 2,
  confirmed: 3,
};

const SOS_SUPPLEMENT_STATE_RANK: Record<
  DriverSosSupplementDraft["state"],
  number
> = {
  attachment_pending: 0,
  failed_retryable: 1,
  complete: 2,
};

function getSosScanStatusRank(
  status: DriverSosAttachmentScanStatus | null,
): number {
  if (!status) return 0;
  if (status === "pending") return 1;
  if (status === "unavailable" || status === "error") return 2;
  return 3;
}

export function isSosAttachmentPending(
  attachment: DriverSosAttachmentDraft,
): boolean {
  return (
    attachment.uploadState !== "confirmed" ||
    attachment.scanStatus === "pending" ||
    attachment.scanStatus === "unavailable" ||
    attachment.scanStatus === "error"
  );
}

export function hasPendingSosAttachments(
  activeCase: DriverSosActiveCase,
): boolean {
  if (activeCase.attachments.some(isSosAttachmentPending)) {
    return true;
  }
  return (activeCase.supplements ?? []).some(
    (supplement) =>
      supplement.attachments.length > 0 &&
      (supplement.state !== "complete" ||
        supplement.attachments.some(isSosAttachmentPending)),
  );
}

function reconcileMergedCaseSyncState(
  base: DriverSosActiveCase,
  incoming: DriverSosActiveCase,
  merged: DriverSosActiveCase,
): DriverSosActiveCase {
  if (
    !merged.receipt ||
    merged.syncState === "sending" ||
    merged.falseAlarm.dismissed ||
    isDriverSosStatusTerminal(merged.status)
  ) {
    return merged;
  }
  if (hasPendingSosAttachments(merged)) {
    if (
      base.syncState === "attachment_pending" ||
      incoming.syncState === "attachment_pending" ||
      merged.syncState === "submitted" ||
      merged.syncState === "complete"
    ) {
      return {
        ...merged,
        syncState: "attachment_pending",
        lastError: merged.lastError ?? base.lastError ?? incoming.lastError,
      };
    }
    return merged;
  }
  const hasAnyAttachment =
    merged.attachments.length > 0 ||
    (merged.supplements ?? []).some((s) => s.attachments.length > 0);
  if (
    hasAnyAttachment &&
    (base.syncState === "complete" || incoming.syncState === "complete")
  ) {
    return {
      ...merged,
      syncState: "complete",
      lastError: null,
    };
  }
  return merged;
}

function mergeSosAttachmentDraft(
  base: DriverSosAttachmentDraft,
  incoming: DriverSosAttachmentDraft,
): DriverSosAttachmentDraft {
  const baseConfirmed = base.uploadState === "confirmed";
  const incomingConfirmed = incoming.uploadState === "confirmed";
  const baseHasServerId = Boolean(base.serverAttachmentId);
  const incomingHasServerId = Boolean(incoming.serverAttachmentId);
  const baseRank = SOS_ATTACHMENT_UPLOAD_RANK[base.uploadState] ?? 0;
  const incomingRank = SOS_ATTACHMENT_UPLOAD_RANK[incoming.uploadState] ?? 0;

  let primary: DriverSosAttachmentDraft;
  let secondary: DriverSosAttachmentDraft;
  if (baseConfirmed !== incomingConfirmed) {
    primary = baseConfirmed ? base : incoming;
    secondary = baseConfirmed ? incoming : base;
  } else if (baseHasServerId !== incomingHasServerId) {
    primary = baseHasServerId ? base : incoming;
    secondary = baseHasServerId ? incoming : base;
  } else if (baseRank !== incomingRank) {
    primary = baseRank > incomingRank ? base : incoming;
    secondary = baseRank > incomingRank ? incoming : base;
  } else {
    primary = incoming;
    secondary = base;
  }

  const scanStatus =
    getSosScanStatusRank(base.scanStatus) >
    getSosScanStatusRank(incoming.scanStatus)
      ? base.scanStatus
      : incoming.scanStatus;

  return {
    ...primary,
    serverAttachmentId:
      primary.serverAttachmentId ?? secondary.serverAttachmentId,
    scanStatus,
    lastError:
      primary.uploadState === "confirmed" &&
      (!scanStatus ||
        scanStatus === "pending" ||
        scanStatus === "clean" ||
        scanStatus === "infected")
        ? null
        : (primary.lastError ?? secondary.lastError),
  };
}

function mergeSosAttachmentList(
  baseList: readonly DriverSosAttachmentDraft[] | undefined,
  incomingList: readonly DriverSosAttachmentDraft[] | undefined,
): DriverSosAttachmentDraft[] {
  const baseItems = baseList ?? [];
  const incomingItems = incomingList ?? [];
  const baseById = new Map(baseItems.map((item) => [item.id, item]));
  const seenIds = new Set<string>();
  const merged = incomingItems.map((item) => {
    seenIds.add(item.id);
    const existing = baseById.get(item.id);
    return existing ? mergeSosAttachmentDraft(existing, item) : item;
  });
  for (const item of baseItems) {
    if (!seenIds.has(item.id)) {
      merged.push(item);
    }
  }
  return merged;
}

function mergeSosSupplementDraft(
  base: DriverSosSupplementDraft,
  incoming: DriverSosSupplementDraft,
): DriverSosSupplementDraft {
  const baseRank = SOS_SUPPLEMENT_STATE_RANK[base.state] ?? 0;
  const incomingRank = SOS_SUPPLEMENT_STATE_RANK[incoming.state] ?? 0;
  const primary = baseRank > incomingRank ? base : incoming;
  const mergedAttachments = mergeSosAttachmentList(
    base.attachments,
    incoming.attachments,
  );
  let state = primary.state;
  let lastError = primary.lastError;
  if (mergedAttachments.length > 0) {
    if (mergedAttachments.some(isSosAttachmentPending)) {
      if (state === "complete") {
        state = "attachment_pending";
      }
      lastError = lastError ?? base.lastError ?? incoming.lastError;
    } else if (base.state === "complete" || incoming.state === "complete") {
      state = "complete";
      lastError = null;
    }
  }
  return {
    ...primary,
    state,
    attachments: mergedAttachments,
    lastError: state === "complete" ? null : lastError,
  };
}

/**
 * Photos are never removed from an SOS once queued, so a write of the same
 * SOS keeps any attachment or supplement the stored copy has and `next` lacks,
 * and monotonically merges matching attachment/supplement IDs so a stale write
 * never regresses a confirmed serverAttachmentId or scanStatus back to local/null.
 */
export function mergeStoredSosAttachments(
  stored: DriverSosActiveCase | null,
  next: DriverSosActiveCase,
): DriverSosActiveCase {
  if (!stored || stored.clientEventId !== next.clientEventId) {
    return next;
  }
  const mergedAttachments = mergeSosAttachmentList(
    stored.attachments,
    next.attachments,
  );
  const storedSupplements = stored.supplements ?? [];
  const nextSupplements = next.supplements ?? [];
  const storedSupById = new Map(storedSupplements.map((s) => [s.id, s]));
  const nextSupIds = new Set(nextSupplements.map((s) => s.id));
  const missingSupplements = storedSupplements.filter(
    (s) => !nextSupIds.has(s.id),
  );
  const updatedNextSupplements = nextSupplements.map((s) => {
    const existing = storedSupById.get(s.id);
    return existing ? mergeSosSupplementDraft(existing, s) : s;
  });
  return reconcileMergedCaseSyncState(stored, next, {
    ...next,
    attachments: mergedAttachments,
    supplements: [...missingSupplements, ...updatedNextSupplements],
  });
}

export function mergeSameDriverSosCases(
  base: DriverSosActiveCase | null,
  incoming: DriverSosActiveCase,
): DriverSosActiveCase {
  if (!base || base.clientEventId !== incoming.clientEventId) {
    return incoming;
  }
  let merged = mergeStoredSosAttachments(base, incoming);
  if (!merged.receipt && base.receipt) {
    merged = {
      ...merged,
      receipt: base.receipt,
      incidentId: merged.incidentId ?? base.incidentId,
      eventNo: merged.eventNo ?? base.eventNo,
      syncState: "submitted",
      lastError: null,
    };
  }
  const mergedDutyAcknowledgement = {
    acknowledgedAt:
      merged.dutyAcknowledgement.acknowledgedAt ??
      base.dutyAcknowledgement.acknowledgedAt ??
      null,
    acknowledgedByActorId:
      merged.dutyAcknowledgement.acknowledgedByActorId ??
      base.dutyAcknowledgement.acknowledgedByActorId ??
      null,
  };
  if (
    merged.dutyAcknowledgement.acknowledgedAt !==
      mergedDutyAcknowledgement.acknowledgedAt ||
    merged.dutyAcknowledgement.acknowledgedByActorId !==
      mergedDutyAcknowledgement.acknowledgedByActorId
  ) {
    merged = {
      ...merged,
      dutyAcknowledgement: mergedDutyAcknowledgement,
    };
  }
  if (
    base.status === "false_alarm_dismissed" ||
    base.falseAlarm?.dismissed
  ) {
    merged = {
      ...merged,
      status: "false_alarm_dismissed",
      falseAlarm: base.falseAlarm,
    };
  } else if (
    merged.status !== "false_alarm_dismissed" &&
    !merged.falseAlarm?.dismissed &&
    base.status !== null
  ) {
    merged = applyDriverSosDutyReadback(merged, {
      status: base.status,
      dutyAcknowledgement: mergedDutyAcknowledgement,
    });
  }
  const seenTimelineIds = new Set(merged.timeline.map((item) => item.id));
  const extraTimeline = (base.timeline ?? []).filter(
    (item) => !seenTimelineIds.has(item.id),
  );
  if (extraTimeline.length > 0) {
    merged = {
      ...merged,
      timeline: [...extraTimeline, ...merged.timeline],
    };
  }
  return reconcileMergedCaseSyncState(base, incoming, merged);
}

async function readStoredCase(): Promise<DriverSosActiveCase | null> {
  try {
    const raw = await sosStorage.getItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
    return raw ? (JSON.parse(raw) as DriverSosActiveCase) : null;
  } catch {
    return null;
  }
}

async function reconcileStoredSosCase(): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const target = latestAuthoritativeStorageState;
    if (!target) {
      return;
    }
    if (target.kind === "deleted") {
      await sosStorage.deleteItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
    } else {
      await sosStorage.setItemAsync(
        DRIVER_SOS_ACTIVE_CASE_KEY,
        target.serialized,
      );
    }
    if (latestAuthoritativeStorageState?.seq === target.seq) {
      return;
    }
  }
}

function isSosWriteScopeValid(
  activeCase: DriverSosActiveCase | null,
  scope?: DriverSosWriteScope,
): boolean {
  if (
    scope?.logoutGeneration !== undefined &&
    scope.logoutGeneration !== explicitLogoutGeneration
  ) {
    return false;
  }
  if (!sessionAuthorityActive) {
    return true;
  }
  const expectedOwner = normalizeOwnerDriverId(
    scope && "ownerDriverId" in scope
      ? scope.ownerDriverId
      : (activeCase?.ownerDriverId ?? activeCase?.driverId),
  );
  if (!scope?.allowSessionEndedKeep) {
    if (
      scope?.sessionEpoch !== undefined &&
      scope.sessionEpoch !== activeSosSessionEpoch
    ) {
      return false;
    }
    if (activeSosOwnerDriverId === null) {
      return false;
    }
    if (expectedOwner !== null && expectedOwner !== activeSosOwnerDriverId) {
      return false;
    }
    return true;
  }
  if (
    activeSosOwnerDriverId !== null &&
    expectedOwner !== null &&
    activeSosOwnerDriverId !== expectedOwner
  ) {
    return false;
  }
  return true;
}

export async function clearStoredDriverSosActiveCase(): Promise<void> {
  sosStorageEpoch += 1;
  const mySeq = ++sosWriteSequence;
  latestAuthoritativeStorageState = {
    kind: "deleted",
    seq: mySeq,
    storageEpoch: sosStorageEpoch,
  };
  await sosStorage.deleteItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
  if (mySeq !== sosWriteSequence) {
    await reconcileStoredSosCase();
  }
}

export async function clearStoredDriverSosActiveCaseOfOtherDriver(
  driverId: string,
): Promise<void> {
  const normalizedDriverId = normalizeOwnerDriverId(driverId);
  if (!normalizedDriverId) {
    return;
  }
  try {
    const startStorageEpoch = sosStorageEpoch;
    const startLogoutGen = explicitLogoutGeneration;
    const stored = await readStoredCase();
    if (
      sosStorageEpoch !== startStorageEpoch ||
      explicitLogoutGeneration !== startLogoutGen
    ) {
      return;
    }
    if (
      sessionAuthorityActive &&
      activeSosOwnerDriverId !== null &&
      activeSosOwnerDriverId !== normalizedDriverId
    ) {
      return;
    }
    const storedOwner = normalizeOwnerDriverId(stored?.ownerDriverId);
    if (stored && storedOwner !== normalizedDriverId) {
      await clearStoredDriverSosActiveCase();
    }
  } catch {
    // Best effort; the SOS screen only resends a case it can load.
  }
}

/**
 * Called by lib/api-client when an automatic sign-out keeps an unsent SOS
 * while the SOS screen is not open to flag it itself: sets `sessionLostAt` on
 * the stored case, so the sign-in screen still warns after the app restarts.
 * Best effort and never throws. Leaves a delivered, dismissed or already
 * flagged case alone, and skips the write if the case changed meanwhile (a
 * send that just landed wins).
 */
export async function markStoredDriverSosSessionLost(
  lostAt: string = new Date().toISOString(),
): Promise<void> {
  try {
    const startStorageEpoch = sosStorageEpoch;
    const startLogoutGen = explicitLogoutGeneration;
    const raw = await sosStorage.getItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
    if (
      !raw ||
      sosStorageEpoch !== startStorageEpoch ||
      explicitLogoutGeneration !== startLogoutGen
    ) {
      return;
    }
    const stored = JSON.parse(raw) as Partial<DriverSosActiveCase> | null;
    if (
      !stored ||
      typeof stored !== "object" ||
      stored.receipt ||
      stored.falseAlarm?.dismissed === true ||
      stored.sessionLostAt
    ) {
      return;
    }
    const storedOwner = normalizeOwnerDriverId(stored.ownerDriverId);
    if (
      sessionAuthorityActive &&
      activeSosOwnerDriverId !== null &&
      storedOwner !== null &&
      storedOwner !== activeSosOwnerDriverId
    ) {
      return;
    }
    const latest = await sosStorage.getItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
    if (
      latest !== raw ||
      sosStorageEpoch !== startStorageEpoch ||
      explicitLogoutGeneration !== startLogoutGen
    ) {
      return;
    }
    const updatedCase: DriverSosActiveCase = {
      ...(stored as DriverSosActiveCase),
      sessionLostAt: lostAt,
    };
    const serialized = JSON.stringify(updatedCase);
    const mySeq = ++sosWriteSequence;
    latestAuthoritativeStorageState = {
      kind: "case",
      serialized,
      seq: mySeq,
      storageEpoch: sosStorageEpoch,
      clientEventId: updatedCase.clientEventId,
      ownerDriverId: normalizeOwnerDriverId(
        updatedCase.ownerDriverId ?? updatedCase.driverId,
      ),
      sessionEpoch: activeSosSessionEpoch,
      caseSnapshot: updatedCase,
    };
    await sosStorage.setItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY, serialized);
    if (
      mySeq !== sosWriteSequence ||
      sosStorageEpoch !== startStorageEpoch ||
      explicitLogoutGeneration !== startLogoutGen
    ) {
      await reconcileStoredSosCase();
    }
  } catch {
    // Best effort: the in-memory note still warns until the app restarts.
  }
}

export async function saveDriverSosActiveCase(
  activeCase: DriverSosActiveCase | null,
  scope?: DriverSosWriteScope,
): Promise<boolean> {
  if (!isSosWriteScopeValid(activeCase, scope)) {
    return false;
  }

  const startStorageEpoch = sosStorageEpoch;
  const startLogoutGen = explicitLogoutGeneration;
  const startSessionEpoch = activeSosSessionEpoch;

  if (!activeCase) {
    sosStorageEpoch += 1;
    const mySeq = ++sosWriteSequence;
    latestAuthoritativeStorageState = {
      kind: "deleted",
      seq: mySeq,
      storageEpoch: sosStorageEpoch,
    };
    await sosStorage.deleteItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY);
    if (mySeq !== sosWriteSequence) {
      await reconcileStoredSosCase();
    }
    return true;
  }

  const stored = await readStoredCase();
  if (
    !isSosWriteScopeValid(activeCase, scope) ||
    sosStorageEpoch !== startStorageEpoch ||
    explicitLogoutGeneration !== startLogoutGen ||
    (!scope?.allowSessionEndedKeep &&
      activeSosSessionEpoch !== startSessionEpoch)
  ) {
    return false;
  }

  const nextOwner = normalizeOwnerDriverId(
    activeCase.ownerDriverId ?? activeCase.driverId,
  );
  const storedOwner = normalizeOwnerDriverId(stored?.ownerDriverId);
  const compatibleStored =
    stored &&
    (storedOwner === null || nextOwner === null || storedOwner === nextOwner)
      ? stored
      : null;

  if (
    !activeCase.receipt &&
    wouldRegressDeliveredSos(compatibleStored, activeCase)
  ) {
    return false;
  }

  let mergedCase = mergeSameDriverSosCases(compatibleStored, activeCase);
  if (
    latestAuthoritativeStorageState?.kind === "case" &&
    latestAuthoritativeStorageState.storageEpoch === startStorageEpoch &&
    latestAuthoritativeStorageState.clientEventId === activeCase.clientEventId &&
    (latestAuthoritativeStorageState.ownerDriverId === null ||
      nextOwner === null ||
      latestAuthoritativeStorageState.ownerDriverId === nextOwner)
  ) {
    mergedCase = mergeSameDriverSosCases(
      latestAuthoritativeStorageState.caseSnapshot,
      mergedCase,
    );
  }

  const serialized = JSON.stringify(mergedCase);
  const mySeq = ++sosWriteSequence;
  const resolvedOwner = normalizeOwnerDriverId(
    mergedCase.ownerDriverId ?? mergedCase.driverId,
  );
  latestAuthoritativeStorageState = {
    kind: "case",
    serialized,
    seq: mySeq,
    storageEpoch: sosStorageEpoch,
    clientEventId: mergedCase.clientEventId,
    ownerDriverId: resolvedOwner,
    sessionEpoch: activeSosSessionEpoch,
    caseSnapshot: mergedCase,
  };
  await sosStorage.setItemAsync(DRIVER_SOS_ACTIVE_CASE_KEY, serialized);
  const authorityChanged =
    sosStorageEpoch !== startStorageEpoch ||
    explicitLogoutGeneration !== startLogoutGen ||
    (!scope?.allowSessionEndedKeep &&
      activeSosSessionEpoch !== startSessionEpoch);
  if (authorityChanged) {
    await reconcileStoredSosCase();
    return false;
  }
  if (mySeq !== sosWriteSequence) {
    const authoritative = latestAuthoritativeStorageState;
    if (
      authoritative?.kind === "case" &&
      authoritative.clientEventId === activeCase.clientEventId &&
      (!sessionAuthorityActive ||
        activeSosOwnerDriverId === null ||
        resolvedOwner === null ||
        activeSosOwnerDriverId === resolvedOwner) &&
      (authoritative.ownerDriverId === null ||
        resolvedOwner === null ||
        authoritative.ownerDriverId === resolvedOwner)
    ) {
      const reconciledCase = mergeSameDriverSosCases(
        authoritative.caseSnapshot,
        mergedCase,
      );
      const reconciledSerialized = JSON.stringify(reconciledCase);
      const reconciledSeq = ++sosWriteSequence;
      latestAuthoritativeStorageState = {
        kind: "case",
        serialized: reconciledSerialized,
        seq: reconciledSeq,
        storageEpoch: sosStorageEpoch,
        clientEventId: reconciledCase.clientEventId,
        ownerDriverId: resolvedOwner,
        sessionEpoch: activeSosSessionEpoch,
        caseSnapshot: reconciledCase,
      };
      await reconcileStoredSosCase();
      return true;
    }
    await reconcileStoredSosCase();
    return false;
  }
  return true;
}

export function __resetDriverSosOutboxForTests(): void {
  explicitLogoutGeneration = 0;
  undeliveredSosKeptThroughSignOut = false;
  sessionAuthorityActive = false;
  activeSosOwnerDriverId = null;
  activeSosSessionEpoch = 0;
  sosStorageEpoch = 0;
  sosWriteSequence = 0;
  latestAuthoritativeStorageState = null;
}
