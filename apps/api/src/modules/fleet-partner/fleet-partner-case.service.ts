import {
  randomUUID,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { HttpStatus, Injectable, Optional } from "@nestjs/common";
import type {
  ComplaintCaseRecord,
  ComplaintCaseStatus,
  IncidentRecord,
  IncidentStatus,
  ResourceActionDescriptor,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { CallcenterService } from "../callcenter/callcenter.service";
import { ComplaintService } from "../complaint/complaint.service";
import { IncidentService } from "../incident/incident.service";
import { isFleetIncidentReplyEntry } from "../incident/incident.repository";
import {
  FleetDocumentStorageService,
  MAX_FLEET_DOCUMENT_BYTES,
} from "./fleet-document-storage.service";
import {
  type FleetAttributionBatch,
  FleetPartnerService,
} from "./fleet-partner.service";

export interface FleetCaseItem {
  id: string;
  caseNo: string;
  type: "complaint" | "incident";
  cat: string;
  desc: string;
  driver: string;
  driverId: string;
  severity: "high" | "normal" | "medium" | "low" | "critical";
  // "unattributed" is the honest value for an ordinary complaint whose
  // real source order/driver/vehicle fleet attribution is missing or
  // ambiguous: no fleet and no platform responsibility has been
  // determined. Like "platform" and closed cases it is read-only (no fleet
  // reply), but it is never presented as platform-owned.
  responsibility: "fleet" | "shared" | "platform" | "unattributed";
  fleetPartnerId: string;
  status: ComplaintCaseStatus | IncidentStatus;
  slaDueAt: string | null;
  slaBreachedAt: string | null;
  slaBreach: boolean | null;
  slaTone: "danger" | "success" | "neutral";
  slaLabel: string;
  reopenCount: number | null;
  relatedOrder: string | null;
  relatedCall: string | null;
  assignee: string;
  openedAt: string;
  updatedAt: string;
  closedAt?: string | null;
  actionDescriptor: ResourceActionDescriptor;
}

export interface FleetCaseTimelineAttachment {
  attachmentId?: string;
  name: string;
  size: string;
  fileSize?: number;
  downloadUrl?: string;
}

export interface FleetCaseTimelineEvent {
  entryId: string;
  caseId: string;
  at: string;
  tone: "accent" | "warn" | "danger" | "success";
  t: string;
  actor: string;
  actorRealm: "ops" | "tenant" | "system" | "unknown";
  body: string;
  attachments?: FleetCaseTimelineAttachment[] | undefined;
  // The display projection keeps the original timeline fields available to exports.
  presentation?:
    | { kind: "fleet_reply"; body: string; actorLabel?: "fleet_manager" }
    | { kind: "complaint_note" }
    | { kind: "complaint_escalation"; caseNo: string; reason: string }
    | {
        kind: "settlement_dispute_created";
        fleetId: string;
        statementId: string;
        actorId: string;
        reason: string;
      };
}

type ResolvedFleetCase = {
  item: FleetCaseItem;
  complaint?: ComplaintCaseRecord;
  incident?: IncidentRecord;
};

function settlementDisputePresentation(
  complaint: ComplaintCaseRecord | undefined,
  note: string,
): FleetCaseTimelineEvent["presentation"] {
  const fleetId = complaint?.fleetPartnerId;
  const statementId = complaint?.relatedStatementId;
  if (!complaint || !fleetId || !statementId) return undefined;

  // The canonical creation event embeds the submitter between known fields.
  // Use the stored reason as a whole, including any punctuation it contains.
  const reason = complaint.description;
  const prefix = `Fleet ${fleetId} disputed statement ${statementId} (`;
  const suffix = `): ${reason}`;
  if (!note.startsWith(prefix) || !note.endsWith(suffix)) return undefined;
  const actorId = note.slice(prefix.length, -suffix.length);
  return actorId
    ? {
        kind: "settlement_dispute_created",
        fleetId,
        statementId,
        actorId,
        reason,
      }
    : undefined;
}

export interface FleetCaseAttachmentRecord {
  attachmentId: string;
  caseId: string;
  fleetPartnerId: string;
  name: string;
  size: string;
  fileSize: number;
  contentType: string;
  state: "done" | "uploading" | "fail";
  pct?: number;
  uploadedAt: string;
  uploadedBy: string;
  objectKey: string;
}

export interface FleetCaseReplyRecord {
  replyId: string;
  caseId: string;
  fleetPartnerId: string;
  idempotencyKey: string;
  content: string;
  actorId: string;
  repliedAt: string;
  attachments: FleetCaseTimelineAttachment[];
  deduplicated?: boolean;
}

export interface SubmitFleetCaseReplyCommand {
  content: string;
  idempotencyKey?: string;
  attachmentIds?: string[];
}

export interface CreateCaseAttachmentUploadUrlCommand {
  fileName: string;
  fileSize: number;
  contentType: string;
}

export interface ConfirmCaseAttachmentUploadCommand {
  attachmentId: string;
  objectKey: string;
  fileName: string;
  fileSize: number;
  contentType: string;
  checksumSha256?: string;
}

const READBACK_SECRET =
  process.env.DRTS_READBACK_SECRET || "drts-fleet-case-attachment-secret-2026";
const MAX_ATTACHMENT_SIZE = MAX_FLEET_DOCUMENT_BYTES;

// Replies written before the structured ComplaintTimelineEntry
// fleetReplyAttachments relation existed embedded their attachment manifest
// in the note text behind this marker. Current replies never write it; it is
// only read back as a narrowly-checked legacy fallback (see
// splitLegacyAttachmentManifest).
const FLEET_REPLY_ATTACHMENT_MANIFEST_MARKER = "\n<<fleet-reply-attachments>>";

function fleetReplyNotePrefix(fleetPartnerId: string): string {
  return `[車行回覆 · ${fleetPartnerId}] `;
}

function formatAttachmentNamesSuffix(
  attachments: readonly { name: string }[],
): string {
  return attachments.length
    ? ` (附件: ${attachments.map((a) => a.name).join(", ")})`
    : "";
}

function readComplaintReplyBody(
  note: string,
  fleetPartnerId: string,
  attachments: readonly { name: string }[],
): string {
  const prefix = fleetReplyNotePrefix(fleetPartnerId);
  const suffix = formatAttachmentNamesSuffix(attachments);
  const end = note.length - suffix.length;
  if (
    !note.startsWith(prefix) ||
    !note.endsWith(suffix) ||
    end <= prefix.length
  )
    return note;
  return note.slice(prefix.length, end);
}

/**
 * Legacy-only reader for an entry that carries no structured
 * fleetReplyAttachments relation. Text shape alone can never establish a
 * relation, so the suffix is trusted only when the whole note is exactly
 * what the old server-side reply writer produced for this case's own fleet
 * (`[車行回覆 · <fleet>] <content> (附件: <names>)` + marker + manifest, with
 * the names matching the manifest) and every attachmentId is verified
 * against this same case's confirmed stored attachments. Anything else is
 * literal human text and is returned untouched.
 */
function splitLegacyAttachmentManifest(
  note: string,
  fleetPartnerId: string,
  verifyAttachment: (attachmentId: string) => boolean,
): {
  body: string;
  attachments: FleetCaseTimelineAttachment[];
} {
  const literal = { body: note, attachments: [] };
  if (!fleetPartnerId || !note.startsWith(fleetReplyNotePrefix(fleetPartnerId)))
    return literal;
  const markerIndex = note.lastIndexOf(FLEET_REPLY_ATTACHMENT_MANIFEST_MARKER);
  if (markerIndex === -1) return literal;
  const body = note.slice(0, markerIndex);
  const raw = note.slice(
    markerIndex + FLEET_REPLY_ATTACHMENT_MANIFEST_MARKER.length,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return literal;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return literal;
  const attachments: FleetCaseTimelineAttachment[] = [];
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as Record<string, unknown>).attachmentId !== "string" ||
      typeof (item as Record<string, unknown>).name !== "string" ||
      !verifyAttachment(
        (item as Record<string, unknown>).attachmentId as string,
      )
    ) {
      return literal;
    }
    const record = item as Record<string, unknown>;
    attachments.push({
      attachmentId: record.attachmentId as string,
      name: record.name as string,
      size: typeof record.size === "string" ? record.size : "",
      ...(typeof record.fileSize === "number"
        ? { fileSize: record.fileSize }
        : {}),
    });
  }
  if (!body.endsWith(formatAttachmentNamesSuffix(attachments))) return literal;
  return { body, attachments };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function signAttachmentToken(
  fleetPartnerId: string,
  caseId: string,
  attachmentId: string,
  expiresAt: number,
): string {
  const payload = `${fleetPartnerId}:${caseId}:${attachmentId}:${expiresAt}`;
  return createHmac("sha256", READBACK_SECRET).update(payload).digest("hex");
}

function verifyAttachmentToken(
  fleetPartnerId: string,
  caseId: string,
  attachmentId: string,
  expiresAt: number,
  signature: string,
): boolean {
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
    return false;
  }
  const expected = signAttachmentToken(
    fleetPartnerId,
    caseId,
    attachmentId,
    expiresAt,
  );
  try {
    return timingSafeEqual(
      Buffer.from(signature, "hex"),
      Buffer.from(expected, "hex"),
    );
  } catch {
    return false;
  }
}

@Injectable()
export class FleetPartnerCaseService {
  // In-memory canonical case registry
  private cases = new Map<string, FleetCaseItem>();
  private timelines = new Map<string, FleetCaseTimelineEvent[]>();
  private attachments = new Map<string, FleetCaseAttachmentRecord>();
  private repliesByIdempotencyKey = new Map<string, FleetCaseReplyRecord>();
  private pendingComplaintReplies = new Map<
    string,
    Promise<FleetCaseReplyRecord>
  >();

  constructor(
    @Optional() private readonly complaintService?: ComplaintService,
    @Optional() private readonly fleetPartnerService?: FleetPartnerService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    private readonly storage: FleetDocumentStorageService = new FleetDocumentStorageService(),
    @Optional() private readonly callcenterService?: CallcenterService,
    @Optional() private readonly incidentService?: IncidentService,
  ) {
    this.seedCases();
  }

  private seedCases() {
    // cmp_0908: open, fleet responsibility, reopened, SLA breached
    const cmp0908: FleetCaseItem = {
      id: "cmp_0908",
      caseNo: "C-20260520-000001",
      type: "complaint",
      cat: "driver_conduct",
      desc: "乘客反映司機言語不當，已上傳影片證據。",
      driver: "黃文豪",
      driverId: "d_8851",
      severity: "high",
      responsibility: "fleet",
      fleetPartnerId: "METRO_FLEET",
      status: "reopened",
      slaDueAt: "2026-05-22 14:30",
      slaBreachedAt: "2026-05-22 14:31",
      slaBreach: true,
      slaTone: "danger",
      slaLabel: "SLA breached",
      reopenCount: 1,
      relatedOrder: "ord_8175",
      relatedCall: "call_2014",
      assignee: "陳維 (ops_compliance)",
      openedAt: "2026-05-20 14:30",
      updatedAt: "2026-05-22 15:00",
      actionDescriptor: {
        action: "respond",
        enabled: true,
        riskLevel: "medium",
      },
    };

    // cmp_0912: platform responsibility, under_investigation, SLA on track
    const cmp0912: FleetCaseItem = {
      id: "cmp_0912",
      caseNo: "C-20260518-000001",
      type: "complaint",
      cat: "pricing_dispute",
      desc: "乘客反映車資與預估不符，屬平台計價規則爭議。",
      driver: "林志偉",
      driverId: "d_7702",
      severity: "normal",
      responsibility: "platform",
      fleetPartnerId: "METRO_FLEET",
      status: "under_investigation",
      slaDueAt: "2026-05-20 09:40",
      slaBreachedAt: null,
      slaBreach: false,
      slaTone: "success",
      slaLabel: "on track",
      reopenCount: 0,
      relatedOrder: "ord_7960",
      relatedCall: null,
      assignee: "王芳 (ops_billing)",
      openedAt: "2026-05-18 09:40",
      updatedAt: "2026-05-18 11:20",
      actionDescriptor: {
        action: "respond",
        enabled: false,
        disabledReasonCode: "platform_owned",
        riskLevel: "medium",
      },
    };

    // cmp_closed_001: closed case
    const cmpClosed: FleetCaseItem = {
      id: "cmp_closed_001",
      caseNo: "C-20260521-000002",
      type: "complaint",
      cat: "route_issue",
      desc: "行車路線爭議已調閱 GPS 記錄並結案。",
      driver: "黃文豪",
      driverId: "d_8851",
      severity: "normal",
      responsibility: "fleet",
      fleetPartnerId: "METRO_FLEET",
      status: "closed",
      slaDueAt: "2026-05-23 10:00",
      slaBreachedAt: null,
      slaBreach: false,
      slaTone: "neutral",
      slaLabel: "closed",
      reopenCount: 0,
      relatedOrder: "ord_8100",
      relatedCall: null,
      assignee: "陳維 (ops_compliance)",
      openedAt: "2026-05-21 10:00",
      updatedAt: "2026-05-24 10:05",
      closedAt: "2026-05-24 10:05",
      actionDescriptor: {
        action: "respond",
        enabled: false,
        disabledReasonCode: "case_closed",
        riskLevel: "medium",
      },
    };

    // cmp_other_fleet: other fleet case (for cross-fleet testing)
    const cmpOther: FleetCaseItem = {
      id: "cmp_9999",
      caseNo: "C-20260525-000099",
      type: "complaint",
      cat: "driver_service",
      desc: "其他車行司機服務態度申訴案件。",
      driver: "外行司機",
      driverId: "d_9999",
      severity: "high",
      responsibility: "fleet",
      fleetPartnerId: "other-fleet-partner-xyz",
      status: "under_investigation",
      slaDueAt: "2026-05-27 12:00",
      slaBreachedAt: null,
      slaBreach: false,
      slaTone: "success",
      slaLabel: "on track",
      reopenCount: 0,
      relatedOrder: "ord_9999",
      relatedCall: null,
      assignee: "王芳 (ops_billing)",
      openedAt: "2026-05-25 12:00",
      updatedAt: "2026-05-25 12:00",
      actionDescriptor: {
        action: "respond",
        enabled: true,
        riskLevel: "medium",
      },
    };

    this.cases.set(cmp0908.id, cmp0908);
    this.cases.set(cmp0908.caseNo, cmp0908);

    this.cases.set(cmp0912.id, cmp0912);
    this.cases.set(cmp0912.caseNo, cmp0912);

    this.cases.set(cmpClosed.id, cmpClosed);
    this.cases.set(cmpClosed.caseNo, cmpClosed);

    this.cases.set(cmpOther.id, cmpOther);
    this.cases.set(cmpOther.caseNo, cmpOther);

    // Initial timeline for cmp_0908
    const tl0908: FleetCaseTimelineEvent[] = [
      {
        entryId: "tl-0908-1",
        caseId: "cmp_0908",
        at: "2026-05-20 14:30",
        tone: "accent",
        t: "建立",
        actor: "eva.wang@yamato.tw",
        actorRealm: "tenant",
        body: "乘客反映司機言語不當，已上傳影片證據。",
      },
      {
        entryId: "tl-0908-2",
        caseId: "cmp_0908",
        at: "2026-05-20 14:42",
        tone: "accent",
        t: "指派",
        actor: "王芳 → 陳維",
        actorRealm: "ops",
        body: "由 ops_compliance 接手。",
      },
      {
        entryId: "tl-0908-3",
        caseId: "cmp_0908",
        at: "2026-05-20 16:00",
        tone: "warn",
        t: "評論",
        actor: "陳維",
        actorRealm: "ops",
        body: "已聯絡乘客，安排與司機對證。",
      },
      {
        entryId: "tl-0908-4",
        caseId: "cmp_0908",
        at: "2026-05-22 14:31",
        tone: "danger",
        t: "SLA breach",
        actor: "system.sla",
        actorRealm: "system",
        body: "超出 48h 處理時限。",
      },
      {
        entryId: "tl-0908-5",
        caseId: "cmp_0908",
        at: "2026-05-22 15:00",
        tone: "warn",
        t: "reopen",
        actor: "陳維",
        actorRealm: "ops",
        body: "乘客回報相同司機再次違規。",
      },
    ];
    this.timelines.set("cmp_0908", tl0908);
    this.timelines.set("C-20260520-000001", tl0908);

    // Initial timeline for cmp_0912
    const tl0912: FleetCaseTimelineEvent[] = [
      {
        entryId: "tl-0912-1",
        caseId: "cmp_0912",
        at: "2026-05-18 09:40",
        tone: "accent",
        t: "建立",
        actor: "lin.zhiwei@yamato.tw",
        actorRealm: "tenant",
        body: "乘客反映車資與預估不符。",
      },
      {
        entryId: "tl-0912-2",
        caseId: "cmp_0912",
        at: "2026-05-18 10:05",
        tone: "accent",
        t: "指派",
        actor: "系統 → 王芳",
        actorRealm: "ops",
        body: "依平台計價規則爭議路由至 ops_billing。",
      },
      {
        entryId: "tl-0912-3",
        caseId: "cmp_0912",
        at: "2026-05-18 11:20",
        tone: "accent",
        t: "責任判定",
        actor: "王芳",
        actorRealm: "ops",
        body: "計價規則由平台端設定，責任歸屬 platform；車行對此案唯讀。",
      },
    ];
    this.timelines.set("cmp_0912", tl0912);
    this.timelines.set("C-20260518-000001", tl0912);

    // Initial timeline for cmp_closed_001
    const tlClosed: FleetCaseTimelineEvent[] = [
      {
        entryId: "tl-closed-1",
        caseId: "cmp_closed_001",
        at: "2026-05-21 10:00",
        tone: "accent",
        t: "建立",
        actor: "system",
        actorRealm: "system",
        body: "系統建立行車路線爭議申訴。",
      },
      {
        entryId: "tl-closed-2",
        caseId: "cmp_closed_001",
        at: "2026-05-24 10:05",
        tone: "success",
        t: "結案",
        actor: "陳維",
        actorRealm: "ops",
        body: "已審閱車行回覆與附件，責任處置完成，案件結案。",
      },
    ];
    this.timelines.set("cmp_closed_001", tlClosed);
    this.timelines.set("C-20260521-000002", tlClosed);

    // Initial attachments
    const att1: FleetCaseAttachmentRecord = {
      attachmentId: "att-001",
      caseId: "cmp_0908",
      fleetPartnerId: "METRO_FLEET",
      name: "training_ack_20260523.pdf",
      size: "482 KB",
      fileSize: 493568,
      contentType: "application/pdf",
      state: "done",
      uploadedAt: "2026-05-23T09:10:00.000Z",
      uploadedBy: "陳家豪",
      objectKey: "fleet-cases/cmp_0908/training_ack_20260523.pdf",
    };
    const att2: FleetCaseAttachmentRecord = {
      attachmentId: "att-002",
      caseId: "cmp_0908",
      fleetPartnerId: "METRO_FLEET",
      name: "dashcam_clip_0908.mp4",
      size: "18.4 MB",
      fileSize: 19293798,
      contentType: "video/mp4",
      state: "uploading",
      pct: 62,
      uploadedAt: "2026-05-23T09:11:00.000Z",
      uploadedBy: "陳家豪",
      objectKey: "fleet-cases/cmp_0908/dashcam_clip_0908.mp4",
    };
    const att3: FleetCaseAttachmentRecord = {
      attachmentId: "att-003",
      caseId: "cmp_0908",
      fleetPartnerId: "METRO_FLEET",
      name: "driver_statement.jpg",
      size: "2.1 MB",
      fileSize: 2202009,
      contentType: "image/jpeg",
      state: "fail",
      uploadedAt: "2026-05-23T09:11:30.000Z",
      uploadedBy: "陳家豪",
      objectKey: "fleet-cases/cmp_0908/driver_statement.jpg",
    };

    const attClosed: FleetCaseAttachmentRecord = {
      attachmentId: "att-closed-1",
      caseId: "cmp_closed_001",
      fleetPartnerId: "METRO_FLEET",
      name: "training_ack_20260523.pdf",
      size: "482 KB",
      fileSize: 493568,
      contentType: "application/pdf",
      state: "done",
      uploadedAt: "2026-05-22T10:00:00.000Z",
      uploadedBy: "陳家豪",
      objectKey: "fleet-cases/cmp_closed_001/training_ack_20260523.pdf",
    };

    this.attachments.set(att1.attachmentId, att1);
    this.attachments.set(att2.attachmentId, att2);
    this.attachments.set(att3.attachmentId, att3);
    this.attachments.set(attClosed.attachmentId, attClosed);
  }

  private isFleetScopeMatch(
    caseFleetPartnerId: string,
    requestFleetPartnerId: string,
  ): boolean {
    // Partner identifiers are authoritative IDs, not demo aliases.
    return caseFleetPartnerId === requestFleetPartnerId;
  }

  private assertFleetScope(caseItem: FleetCaseItem, fleetPartnerId: string) {
    if (!this.isFleetScopeMatch(caseItem.fleetPartnerId, fleetPartnerId)) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "CASE_NOT_FLEET_SCOPED",
        "嘗試開啟非本車行案件：僅能存取本車行旗下司機 / 車輛案件；案件不在清單中。",
        {
          caseId: caseItem.id,
          requestedFleetPartnerId: fleetPartnerId,
        },
      );
    }
  }

  private async resolveCase(caseId: string): Promise<FleetCaseItem> {
    return (await this.resolveCaseSource(caseId)).item;
  }

  private async resolveCaseSource(caseId: string): Promise<ResolvedFleetCase> {
    const item = this.cases.get(caseId);
    if (item) {
      return { item };
    }

    // Check if complaintService has this case, preferring the canonical Ops
    // readback: it reconciles against the durable repository when the case
    // was created or updated on a different already-warm API instance and
    // is therefore absent from this instance's optimistic in-memory cache.
    if (this.complaintService) {
      let complaint: ComplaintCaseRecord | undefined;
      try {
        complaint =
          typeof this.complaintService.getComplaintCaseForOps === "function"
            ? await this.complaintService.getComplaintCaseForOps(caseId)
            : this.complaintService.getComplaintCase(caseId);
      } catch (error) {
        // A pending-commit/refresh failure is a real, distinct outcome from
        // "case not found" and must not be disguised as either a 404 or a
        // false success.
        if (
          error instanceof ApiRequestError &&
          error.code === "IDEMPOTENCY_IN_PROGRESS"
        ) {
          throw error;
        }
        if (!(error instanceof ApiRequestError && error.code === "NOT_FOUND")) {
          // A genuine lookup failure (e.g. the durable store errored) is
          // likewise distinct from "this case does not exist" and must
          // propagate as itself rather than becoming a false 404.
          throw error;
        }
        complaint = undefined;
      }
      if (complaint) {
        // Deliberately outside the try block above: a real attribution
        // refresh failure here must propagate as itself, not be disguised
        // as "case not found".
        return {
          item: await this.mapComplaintToFleetCase(complaint),
          complaint,
        };
      }
    }

    if (this.incidentService) {
      try {
        const incident =
          await this.incidentService.getIncidentForReadback(caseId);
        return { item: await this.mapIncidentToFleetCase(incident), incident };
      } catch (error) {
        if (!(error instanceof ApiRequestError && error.code === "NOT_FOUND"))
          throw error;
      }
    }

    throw new ApiRequestError(
      HttpStatus.NOT_FOUND,
      "CASE_NOT_FOUND",
      "案件不存在或已被移除。",
      { caseId },
    );
  }

  /**
   * Derives the actual driver/fleet attribution for an ordinary (non
   * settlement_dispute) complaint from its real source order, via the
   * injected FleetPartnerService (order -> driver -> driver-fleet
   * affiliation, refreshed from the canonical repository). Returns null
   * when the complaint has no related order, no resolvable driver, or no
   * single unambiguous current affiliation — callers must treat that as
   * unattributed rather than guessing a fleet. A genuine refresh failure
   * (not a mere absence) propagates instead, since it must not be
   * disguised as an unattributed case.
   */
  private async resolveComplaintFleetAttribution(
    complaint: ComplaintCaseRecord,
    batch?: FleetAttributionBatch,
  ): Promise<{
    driverId: string;
    driverName: string;
    fleetPartnerId: string;
  } | null> {
    if (!this.fleetPartnerService) {
      return null;
    }
    const orderId =
      complaint.relatedOrderId ||
      (await this.resolveOrderIdFromRelatedCall(complaint.relatedCallId));
    if (!orderId) {
      return null;
    }
    return batch
      ? this.fleetPartnerService.resolveOrderDriverFleetAttribution(
          orderId,
          batch,
        )
      : this.fleetPartnerService.resolveOrderDriverFleetAttribution(orderId);
  }

  /**
   * A legitimate case can carry only a `relatedCallId` (no direct
   * `relatedOrderId` of its own) while the persisted call it came from
   * already has a canonical `linkedOrderId` — e.g. when the complaint was
   * created through a path other than `transferCallToComplaint`'s own
   * `command.relatedOrderId ?? session.linkedOrderId` resolution. Fall back
   * to that call's canonical linkage rather than leaving it unattributed.
   * A missing call/order is honest non-attribution; any other read failure
   * propagates.
   */
  private async resolveOrderIdFromRelatedCall(
    relatedCallId: string | null | undefined,
  ): Promise<string | null> {
    if (!relatedCallId || !this.callcenterService) {
      return null;
    }
    try {
      const session =
        await this.callcenterService.getCallSessionForRead(relatedCallId);
      return session.linkedOrderId ?? null;
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        error.code === "CALL_SESSION_NOT_FOUND"
      ) {
        return null;
      }
      throw error;
    }
  }

  private async mapComplaintToFleetCase(
    complaint: ComplaintCaseRecord,
    batch?: FleetAttributionBatch,
  ): Promise<FleetCaseItem> {
    const isClosed = complaint.status === "closed";
    const isSettlement = complaint.category === "settlement_dispute";
    const attribution = isSettlement
      ? null
      : await this.resolveComplaintFleetAttribution(complaint, batch);
    const isUnattributed = !isSettlement && !attribution;
    return {
      id: complaint.caseNo,
      caseNo: complaint.caseNo,
      type: "complaint",
      cat: complaint.category,
      desc: complaint.description,
      driver: isSettlement ? "—" : (attribution?.driverName ?? "未歸屬"),
      driverId: isSettlement ? "" : (attribution?.driverId ?? ""),
      severity: complaint.severity,
      // Fleet responsibility can only be asserted when a real driver/fleet
      // attribution is resolved. An unresolved ordinary complaint is not a
      // determined platform responsibility either; it is reported as
      // honestly unattributed.
      responsibility: isSettlement
        ? "shared"
        : attribution
          ? "fleet"
          : "unattributed",
      fleetPartnerId: isSettlement
        ? (complaint.fleetPartnerId ?? "")
        : (attribution?.fleetPartnerId ?? ""),
      status: complaint.status,
      slaDueAt: complaint.slaDueAt,
      slaBreachedAt: complaint.slaBreach ? complaint.updatedAt : null,
      slaBreach: complaint.slaBreach,
      slaTone: isClosed
        ? "neutral"
        : complaint.slaBreach
          ? "danger"
          : "success",
      slaLabel: isClosed
        ? "closed"
        : complaint.slaBreach
          ? "SLA breached"
          : "on track",
      reopenCount: complaint.reopenCount ?? 0,
      relatedOrder: complaint.relatedOrderId,
      relatedCall: complaint.relatedCallId,
      // A resolved fleet attribution says nothing about who is actually
      // assigned to work the case; project the real assigneeId honestly
      // rather than inventing a named owner when none is assigned.
      assignee: complaint.assigneeId || "—",
      openedAt: complaint.createdAt,
      updatedAt: complaint.updatedAt,
      // An unattributed case has no fleet to reply on its behalf, so it is
      // read-only for that honest reason, alongside the existing closed rule.
      actionDescriptor: {
        action: "respond",
        enabled: !isClosed && !isUnattributed,
        ...(isClosed
          ? { disabledReasonCode: "case_closed" }
          : isUnattributed
            ? { disabledReasonCode: "case_unattributed" }
            : {}),
        riskLevel: "medium",
      },
    };
  }

  private async mapIncidentToFleetCase(
    incident: IncidentRecord,
    batch?: FleetAttributionBatch,
  ): Promise<FleetCaseItem> {
    const attribution = !this.fleetPartnerService
      ? null
      : incident.relatedOrderId
        ? batch
          ? await this.fleetPartnerService.resolveOrderDriverFleetAttribution(
              incident.relatedOrderId,
              batch,
            )
          : await this.fleetPartnerService.resolveOrderDriverFleetAttribution(
              incident.relatedOrderId,
            )
        : batch
          ? await this.fleetPartnerService.resolveIncidentDriverFleetAttribution(
              incident.relatedDriverId,
              incident.occurredAt ?? incident.createdAt,
              batch,
            )
          : await this.fleetPartnerService.resolveIncidentDriverFleetAttribution(
              incident.relatedDriverId,
              incident.occurredAt ?? incident.createdAt,
            );
    const isClosed = incident.status === "closed";
    return {
      id: incident.incidentId,
      caseNo: incident.incidentId,
      type: "incident",
      cat: incident.category,
      desc: incident.description,
      driver: attribution?.driverName ?? incident.relatedDriverId ?? "—",
      driverId: attribution?.driverId ?? incident.relatedDriverId ?? "",
      severity: incident.severity,
      responsibility: attribution ? "fleet" : "unattributed",
      fleetPartnerId: attribution?.fleetPartnerId ?? "",
      status: incident.status,
      slaDueAt: null,
      slaBreachedAt: null,
      slaBreach: null,
      slaTone: "neutral",
      slaLabel: "SLA unknown",
      reopenCount: null,
      relatedOrder: incident.relatedOrderId,
      relatedCall: null,
      assignee: incident.assignedTo ?? "—",
      openedAt: incident.createdAt,
      updatedAt: incident.updatedAt,
      actionDescriptor: {
        action: "respond",
        enabled: !isClosed && !!attribution,
        riskLevel: "medium",
        ...(isClosed
          ? { disabledReasonCode: "case_closed" }
          : !attribution
            ? { disabledReasonCode: "case_unattributed" }
            : {}),
      },
    };
  }

  async listCases(fleetPartnerId: string): Promise<FleetCaseItem[]> {
    await this.complaintService?.refreshSettlementCases?.();
    const result: FleetCaseItem[] = [];
    const seen = new Set<string>();
    // One batch per list: each service bucket's dispatch supply is prepared
    // once and driver affiliations are loaded once, instead of once per
    // complaint/incident.
    const batch =
      typeof this.fleetPartnerService?.createAttributionBatch === "function"
        ? this.fleetPartnerService.createAttributionBatch()
        : undefined;

    for (const item of this.cases.values()) {
      if (seen.has(item.id)) continue;
      if (this.isFleetScopeMatch(item.fleetPartnerId, fleetPartnerId)) {
        seen.add(item.id);
        result.push({ ...item });
      }
    }

    if (this.complaintService) {
      // Prefer the canonical ordinary-case refresh so a warm instance that
      // never itself created or updated a given complaint still lists it
      // (same guarantee refreshSettlementCases already gives settlement
      // cases above). A real refresh failure here must propagate, not be
      // disguised as "no ordinary complaints exist".
      const complaints =
        typeof this.complaintService.listComplaintCasesForFleetOps ===
        "function"
          ? await this.complaintService.listComplaintCasesForFleetOps()
          : typeof this.complaintService.listComplaintCases === "function"
            ? this.complaintService.listComplaintCases()
            : [];
      for (const c of complaints) {
        if (seen.has(c.caseNo)) continue;
        const mapped = await this.mapComplaintToFleetCase(c, batch);
        // Ordinary complaints must be isolated to their actually
        // attributed fleet, same as settlement_dispute cases above; an
        // unattributed or foreign-fleet complaint must not leak into
        // this list.
        if (!this.isFleetScopeMatch(mapped.fleetPartnerId, fleetPartnerId))
          continue;
        seen.add(c.caseNo);
        result.push(mapped);
      }
    }

    if (this.incidentService) {
      for (const incident of await this.incidentService.listIncidentsForReadback()) {
        if (seen.has(incident.incidentId)) continue;
        const mapped = await this.mapIncidentToFleetCase(incident, batch);
        if (!this.isFleetScopeMatch(mapped.fleetPartnerId, fleetPartnerId))
          continue;
        seen.add(incident.incidentId);
        result.push(mapped);
      }
    }
    return result;
  }

  async getCaseDetail(
    fleetPartnerId: string,
    caseId: string,
  ): Promise<{
    caseDetail: FleetCaseItem;
    attachments: FleetCaseAttachmentRecord[];
  }> {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    await this.loadStoredAttachments(caseItem.id);
    // Resolve attachments
    const caseAttachments: FleetCaseAttachmentRecord[] = [];
    for (const att of this.attachments.values()) {
      if (att.caseId === caseItem.id || att.caseId === caseItem.caseNo) {
        if (this.isFleetScopeMatch(att.fleetPartnerId, fleetPartnerId)) {
          caseAttachments.push({ ...att });
        }
      }
    }

    // Closed cases only expose done attachments
    const effectiveAttachments =
      caseItem.status === "closed"
        ? caseAttachments.filter((a) => a.state === "done")
        : caseAttachments;

    return {
      caseDetail: { ...caseItem },
      attachments: effectiveAttachments,
    };
  }

  async getCaseTimeline(
    fleetPartnerId: string,
    caseId: string,
  ): Promise<FleetCaseTimelineEvent[]> {
    await this.complaintService?.refreshSettlementCases?.();
    const {
      item: caseItem,
      complaint,
      incident,
    } = await this.resolveCaseSource(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    if (caseItem.type === "incident" && this.incidentService) {
      const entries = await this.incidentService.getTimelineForReadback(
        caseItem.id,
      );
      const escalation = incident
        ? await this.getComplaintEscalationPresentation(incident)
        : undefined;
      return entries.map<FleetCaseTimelineEvent>((entry) => {
        const reply = isFleetIncidentReplyEntry(entry)
          ? entry.fleetReply
          : null;
        const presentation: FleetCaseTimelineEvent["presentation"] = reply
          ? { kind: "fleet_reply", body: reply.content }
          : entry.action === "incident_created"
            ? escalation
            : undefined;
        return {
          entryId: entry.entryId,
          caseId: caseItem.id,
          at: entry.createdAt,
          tone: reply ? "accent" : "warn",
          t: reply ? "車行回覆" : entry.action,
          actor: entry.actor,
          actorRealm: reply ? "tenant" : "unknown",
          body: entry.note,
          ...(reply?.attachments.length
            ? { attachments: reply.attachments.map((item) => ({ ...item })) }
            : {}),
          ...(presentation ? { presentation } : {}),
        };
      });
    }

    const tl =
      this.timelines.get(caseItem.id) ||
      this.timelines.get(caseItem.caseNo) ||
      [];

    // A legacy text manifest is only ever trusted once it is tied to this
    // same case's real confirmed stored attachments (see
    // splitLegacyAttachmentManifest). Only load them when a legacy entry
    // actually contains the marker: current entries carry the structured
    // fleetReplyAttachments relation instead.
    let attachmentsLoaded = false;
    const verifyAttachment = (attachmentId: string): boolean => {
      const att = this.attachments.get(attachmentId);
      return (
        !!att &&
        att.state === "done" &&
        (att.caseId === caseItem.id || att.caseId === caseItem.caseNo) &&
        this.isFleetScopeMatch(att.fleetPartnerId, fleetPartnerId)
      );
    };

    // If complaint service has entries, synthesize any notes. Prefers the
    // canonical (repository-backed) Ops readback so a case created or
    // updated on a different warm instance still surfaces its real
    // timeline here.
    if (this.complaintService) {
      try {
        const compTl =
          typeof this.complaintService.getComplaintTimelineForOps === "function"
            ? await this.complaintService.getComplaintTimelineForOps(
                caseItem.caseNo,
                { includeAttachmentManifest: true },
              )
            : this.complaintService.getComplaintTimeline(caseItem.caseNo, {
                includeAttachmentManifest: true,
              });
        if (
          !attachmentsLoaded &&
          compTl.some(
            (entry) =>
              entry.fleetReplyAttachments === undefined &&
              entry.note.includes(FLEET_REPLY_ATTACHMENT_MANIFEST_MARKER),
          )
        ) {
          attachmentsLoaded = true;
          await this.loadStoredAttachments(caseItem.id);
        }
        for (const entry of compTl) {
          const exists = tl.some((t) => t.entryId === entry.entryId);
          if (
            !exists &&
            (entry.action === "case_note_added" ||
              (caseItem.cat === "settlement_dispute" &&
                entry.action === "case_created"))
          ) {
            // Keep the original fields for existing consumers. Only the
            // server-written relation identifies a current Fleet reply.
            const hasReplyLabel = entry.note.includes("[車行回覆");
            const replyAttachments = entry.fleetReplyAttachments;
            const { body, attachments } = replyAttachments
              ? {
                  body: entry.note,
                  attachments: replyAttachments.map((attachment) => ({
                    ...attachment,
                  })),
                }
              : splitLegacyAttachmentManifest(
                  entry.note,
                  caseItem.fleetPartnerId,
                  verifyAttachment,
                );
            const presentation: FleetCaseTimelineEvent["presentation"] =
              replyAttachments
                ? {
                    kind: "fleet_reply",
                    body: readComplaintReplyBody(
                      body,
                      fleetPartnerId,
                      attachments,
                    ),
                    actorLabel: "fleet_manager",
                  }
                : entry.action === "case_note_added"
                  ? { kind: "complaint_note" }
                  : settlementDisputePresentation(complaint, body);
            tl.push({
              entryId: entry.entryId,
              caseId: caseItem.id,
              at: entry.createdAt,
              tone: hasReplyLabel ? "accent" : "warn",
              t:
                entry.action === "case_created"
                  ? "對帳爭議已建立"
                  : hasReplyLabel
                    ? "車行回覆"
                    : "評論",
              // Retain the legacy projection for API and JSON consumers.
              // Canonical notes lack a per-note actor, including when
              // the legacy attachment manifest can be verified.
              actor: hasReplyLabel ? "車行負責人" : caseItem.assignee,
              actorRealm: hasReplyLabel ? "tenant" : "ops",
              body,
              ...(attachments.length ? { attachments } : {}),
              ...(presentation ? { presentation } : {}),
            });
          }
        }
      } catch (error) {
        if (!(error instanceof ApiRequestError && error.code === "NOT_FOUND")) {
          // This case has no corresponding ComplaintService record (e.g. a
          // fleet seed case) is the only expected absence here; anything
          // else is a genuine canonical-read failure and must not be
          // silently returned as a (possibly incomplete) success.
          throw error;
        }
      }
    }

    // Sort chronologically
    return [...tl].sort((a, b) => a.at.localeCompare(b.at));
  }

  private async getComplaintEscalationPresentation(
    incident: IncidentRecord,
  ): Promise<FleetCaseTimelineEvent["presentation"]> {
    const caseNo = incident.relatedComplaintCaseNo;
    if (!caseNo || !this.complaintService) return undefined;

    const prefix = `Escalated from complaint ${caseNo}: `;
    if (!incident.description.startsWith(prefix)) return undefined;
    const reason = incident.description.slice(prefix.length);
    // If the related complaint cannot be read, retain the Incident timeline
    // and let the portal display the original description.
    const events = await this.complaintService
      .getComplaintTimelineForOps(caseNo)
      .catch(() => undefined);
    // A later manual link can carry the same description. Only the
    // complaint writer's escalation event identifies the originating action.
    if (
      events?.some(
        (event) =>
          event.caseNo === caseNo &&
          event.action === "escalated_to_incident" &&
          event.note ===
            `Escalated to incident ${incident.incidentId}: ${reason}`,
      )
    ) {
      return { kind: "complaint_escalation", caseNo, reason };
    }
    return undefined;
  }

  async submitReply(
    fleetPartnerId: string,
    caseId: string,
    actorId: string,
    command: SubmitFleetCaseReplyCommand,
    requestId?: string,
  ): Promise<FleetCaseReplyRecord> {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    // Check responsibility: platform owned cannot be replied to by fleet
    if (caseItem.responsibility === "platform") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CASE_PLATFORM_OWNED",
        "案件責任歸屬 platform，唯讀檢視；回覆按鈕停用，車行無法處理。",
        { caseId, responsibility: caseItem.responsibility },
      );
    }

    // An unattributed case is not scoped to any fleet (no real
    // source-order/driver/vehicle fleet was resolved), so no fleet caller
    // may reply on its behalf -- even one whose own id is blank.
    if (caseItem.responsibility === "unattributed") {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "CASE_NOT_FLEET_SCOPED",
        "案件尚未歸屬任何車行：車行無法回覆此案件。",
        { caseId, responsibility: caseItem.responsibility },
      );
    }

    // Check closed status: closed cannot be replied to
    if (caseItem.status === "closed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CASE_CLOSED_NO_REPLY",
        "案件已 closed 仍嘗試回覆：需請 Ops 執行 reopen 才能再次回覆。",
        { caseId, status: caseItem.status },
      );
    }

    const content = command.content?.trim();
    if (!content) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "回覆內容不得為空。",
      );
    }

    const idempotencyKey = command.idempotencyKey?.trim() || "";
    const pendingKey =
      caseItem.type !== "incident" && idempotencyKey
        ? JSON.stringify([fleetPartnerId, caseItem.id, idempotencyKey])
        : null;
    if (pendingKey) {
      const existing =
        this.repliesByIdempotencyKey.get(pendingKey) ??
        this.pendingComplaintReplies.get(pendingKey);
      if (existing)
        return this.replayReply(await existing, content, command.attachmentIds);
    }
    const reply = this.createReply(
      fleetPartnerId,
      caseItem,
      actorId,
      command,
      content,
      idempotencyKey,
      requestId,
    );
    if (!pendingKey) return reply;
    this.pendingComplaintReplies.set(pendingKey, reply);
    try {
      const committed = await reply;
      this.repliesByIdempotencyKey.set(pendingKey, committed);
      return committed;
    } finally {
      if (this.pendingComplaintReplies.get(pendingKey) === reply) {
        this.pendingComplaintReplies.delete(pendingKey);
      }
    }
  }

  private replayReply(
    original: FleetCaseReplyRecord,
    content: string,
    attachmentIds: readonly string[] = [],
  ): FleetCaseReplyRecord {
    if (
      original.content !== content ||
      original.attachments.length !== attachmentIds.length ||
      original.attachments.some(
        (file, index) => file.attachmentId !== attachmentIds[index],
      )
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "IDEMPOTENCY_KEY_REUSED",
        "This Fleet reply key was already used for a different payload.",
      );
    }
    return { ...original, deduplicated: true };
  }

  private async createReply(
    fleetPartnerId: string,
    caseItem: FleetCaseItem,
    actorId: string,
    command: SubmitFleetCaseReplyCommand,
    content: string,
    idempotencyKey: string,
    requestId?: string,
  ): Promise<FleetCaseReplyRecord> {
    const now = new Date().toISOString();
    const replyId = `reply-${randomUUID()}`;

    // Resolve attachments for timeline
    const resolvedAttachments: FleetCaseTimelineAttachment[] = [];
    const fleetReplyAttachments: Array<
      Pick<
        FleetCaseAttachmentRecord,
        "attachmentId" | "name" | "size" | "fileSize"
      >
    > = [];
    if (command.attachmentIds?.length) {
      await this.loadStoredAttachments(caseItem.id);
      for (const attId of command.attachmentIds) {
        const att = this.attachments.get(attId);
        if (
          !att ||
          att.state !== "done" ||
          (att.caseId !== caseItem.id && att.caseId !== caseItem.caseNo) ||
          !this.isFleetScopeMatch(att.fleetPartnerId, fleetPartnerId)
        )
          throw new ApiRequestError(
            403,
            "FLEET_SCOPE_DENIED",
            "Reply attachment is outside this case scope.",
          );
        await this.storage.read(att.objectKey, att);
        {
          resolvedAttachments.push({
            attachmentId: att.attachmentId,
            name: att.name,
            size: att.size,
            fileSize: att.fileSize,
          });
          fleetReplyAttachments.push({
            attachmentId: att.attachmentId,
            name: att.name,
            size: att.size,
            fileSize: att.fileSize,
          });
        }
      }
    }

    const replyRecord: FleetCaseReplyRecord = {
      replyId,
      caseId: caseItem.id,
      fleetPartnerId,
      idempotencyKey: idempotencyKey || replyId,
      content,
      actorId,
      repliedAt: now,
      attachments: resolvedAttachments,
      deduplicated: false,
    };

    // The note keeps only the human-readable reply text and attachment
    // names. The relation itself travels as the structured, server-created
    // fleetReplyAttachments field on the same canonical timeline entry, so
    // another already-warm instance reads it back without parsing any text.
    // An empty array is still set: it records that this reply has no
    // attachments, so its text is never re-read as a legacy manifest.
    const notePayload = `${fleetReplyNotePrefix(fleetPartnerId)}${content}${formatAttachmentNamesSuffix(resolvedAttachments)}`;

    if (caseItem.type === "incident") {
      if (!this.incidentService)
        throw new ApiRequestError(
          HttpStatus.SERVICE_UNAVAILABLE,
          "INCIDENT_REPLY_UNAVAILABLE",
          "Incident reply persistence is unavailable.",
        );
      const receipt = await this.incidentService.addFleetReplyForCommit(
        caseItem.id,
        {
          fleetPartnerId,
          idempotencyKey: replyRecord.idempotencyKey,
          bodyHash: createHash("sha256")
            .update(
              JSON.stringify({
                content,
                attachmentIds: command.attachmentIds ?? [],
              }),
            )
            .digest("hex"),
          content,
          actorId,
          note: notePayload,
          attachments: fleetReplyAttachments,
        },
      );
      const entry = receipt.entry;
      if (!receipt.deduplicated && this.auditNotificationService)
        this.auditNotificationService.recordAuditLog({
          actorId,
          actorType: "partner_api_key",
          tenantId: null,
          moduleName: "fleet-partner",
          actionName: "submit_fleet_case_reply",
          resourceType: "fleet_case",
          resourceId: caseItem.id,
          newValuesSummary: {
            replyId: entry.entryId,
            content: entry.fleetReply.content,
            attachmentCount: entry.fleetReply.attachments.length,
          },
        });
      return {
        replyId: entry.entryId,
        caseId: entry.incidentId,
        fleetPartnerId: entry.fleetReply.fleetPartnerId,
        idempotencyKey: entry.fleetReply.idempotencyKey,
        content: entry.fleetReply.content,
        actorId: entry.actor,
        repliedAt: entry.createdAt,
        attachments: entry.fleetReply.attachments.map((item) => ({ ...item })),
        deduplicated: receipt.deduplicated,
      };
    }

    const settlement = caseItem.cat === "settlement_dispute";
    if (settlement && !this.complaintService) {
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "SETTLEMENT_REPLY_UNAVAILABLE",
        "Settlement case replies require complaint persistence.",
      );
    }

    // Fleet-only cases keep their local timeline ID. A committed CRM note
    // must use the same ID on both timelines so readback merges it once.
    let timelineEntryId = `tl-${replyId}`;
    if (this.complaintService) {
      const note = { note: notePayload };
      const commandIdentity = idempotencyKey
        ? {
            scope: `fleet:${fleetPartnerId}:complaint:${caseItem.caseNo}:reply`,
            key: idempotencyKey,
          }
        : undefined;
      const original = commandIdentity
        ? this.complaintService.getFleetReplyForCommand?.(
            caseItem.caseNo,
            note,
            commandIdentity,
          )
        : undefined;
      // CRM compares the original note. Compare attachment IDs too: two
      // different documents can have the same human-readable file name.
      const replay =
        original &&
        this.replayReply(
          {
            ...replyRecord,
            replyId: original.entryId,
            repliedAt: original.createdAt,
            actorId: original.actorId ?? actorId,
            attachments: original.attachments,
          },
          content,
          command.attachmentIds,
        );
      if (original?.confirmed && replay) return replay;
      const options = {
        captureAudit: true as const,
        fleetReply: { replyId, repliedAt: now, actorId },
        fleetReplyAttachments,
        ...(commandIdentity ? { commandIdentity } : {}),
      };
      try {
        const write = settlement
          ? this.complaintService.addFleetSettlementCaseNote(
              caseItem.caseNo,
              note,
              requestId,
              options,
            )
          : this.complaintService.addComplaintCaseNote(
              caseItem.caseNo,
              note,
              requestId,
              options,
            );
        // Capture this write's wait before another reply can replace it.
        await Promise.all([
          write,
          this.complaintService.awaitSettlementPersistence(caseItem.caseNo),
        ]);
        if (replay) return replay;
        timelineEntryId = replyId;
      } catch (error) {
        // Only Fleet seed cases can have no corresponding CRM record.
        if (
          settlement ||
          !this.cases.has(caseItem.id) ||
          !(error instanceof ApiRequestError && error.code === "NOT_FOUND")
        )
          throw error;
      }
    }

    const timelineEntry: FleetCaseTimelineEvent = {
      entryId: timelineEntryId,
      caseId: caseItem.id,
      at: now,
      tone: "accent",
      t: "車行回覆",
      actor: `${actorId} (${fleetPartnerId})`,
      actorRealm: "tenant",
      body: content,
      presentation: { kind: "fleet_reply", body: content },
      ...(resolvedAttachments.length > 0
        ? { attachments: resolvedAttachments }
        : {}),
    };

    const currentTl =
      this.timelines.get(caseItem.id) ||
      this.timelines.get(caseItem.caseNo) ||
      [];
    const updatedTl = [...currentTl, timelineEntry];
    this.timelines.set(caseItem.id, updatedTl);
    this.timelines.set(caseItem.caseNo, updatedTl);

    // Record audit
    if (this.auditNotificationService) {
      this.auditNotificationService.recordAuditLog({
        actorId,
        actorType: "partner_api_key",
        tenantId: null,
        moduleName: "fleet-partner",
        actionName: "submit_fleet_case_reply",
        resourceType: "fleet_case",
        resourceId: caseItem.id,
        newValuesSummary: {
          replyId,
          content,
          attachmentCount: resolvedAttachments.length,
        },
      });
    }

    return replyRecord;
  }

  private async loadStoredAttachments(caseId: string) {
    const records =
      await this.storage.getCaseRecords<FleetCaseAttachmentRecord>(caseId);
    for (const record of records)
      this.attachments.set(record.attachmentId, record);
  }

  async uploadAttachmentContent(
    fleetPartnerId: string,
    caseId: string,
    objectKey: string,
    stream: AsyncIterable<Uint8Array>,
    contentType: string,
  ) {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);
    if (caseItem.status === "closed")
      throw new ApiRequestError(
        409,
        "CASE_CLOSED_NO_REPLY",
        "Closed cases are read-only.",
      );
    const intent = await this.storage.intent(
      objectKey,
      "case",
      fleetPartnerId,
      caseItem.id,
    );
    return this.storage.upload(intent, stream, contentType);
  }

  async downloadAttachmentForReview(caseId: string, attachmentId: string) {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    await this.loadStoredAttachments(caseItem.id);
    const attachment = this.attachments.get(attachmentId);
    if (
      !attachment ||
      (attachment.caseId !== caseItem.id &&
        attachment.caseId !== caseItem.caseNo) ||
      !this.isFleetScopeMatch(
        attachment.fleetPartnerId,
        caseItem.fleetPartnerId,
      )
    )
      throw new ApiRequestError(
        404,
        "ATTACHMENT_NOT_FOUND",
        "Attachment not found.",
      );
    const { bytes: fileContent } = await this.storage.read(
      attachment.objectKey,
      attachment,
    );
    return { attachment, fileContent };
  }

  async createAttachmentUploadUrl(
    fleetPartnerId: string,
    caseId: string,
    actorId: string,
    command: CreateCaseAttachmentUploadUrlCommand,
  ): Promise<{
    attachmentId: string;
    objectKey: string;
    uploadUrl: string;
    expiresAt: string;
    method: string;
    headers: Record<string, string>;
  }> {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    // Closed cases cannot upload new attachments
    if (caseItem.status === "closed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CASE_CLOSED_NO_REPLY",
        "案件已 closed，附件唯讀，僅授權回讀，不可再上傳或重試。",
        { caseId },
      );
    }

    if (command.fileSize > MAX_ATTACHMENT_SIZE) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "CASE_ATTACHMENT_TOO_LARGE",
        "附件超過大小限制（上限 10 MiB），請壓縮或分件上傳。",
        { fileSize: command.fileSize, maxSize: MAX_ATTACHMENT_SIZE },
      );
    }

    const attachmentId = `att-${randomUUID()}`;
    const sanitizedName = command.fileName
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-");
    const objectKey = `fleet-partner/${fleetPartnerId}/cases/${caseItem.id}/${attachmentId}-${sanitizedName}`;
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    await this.storage.createIntent({
      family: "case",
      attachmentId,
      parentId: caseItem.id,
      fleetPartnerId,
      objectKey,
      fileName: command.fileName.trim(),
      fileSize: command.fileSize,
      contentType: command.contentType.trim(),
      expiresAt,
    });

    return {
      attachmentId,
      objectKey,
      uploadUrl: `/api/fleet-partner/cases/${encodeURIComponent(caseItem.id)}/attachments/content?objectKey=${encodeURIComponent(objectKey)}`,
      expiresAt,
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
    };
  }

  async confirmAttachmentUpload(
    fleetPartnerId: string,
    caseId: string,
    actorId: string,
    command: ConfirmCaseAttachmentUploadCommand,
  ): Promise<FleetCaseAttachmentRecord> {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    if (caseItem.status === "closed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "CASE_CLOSED_NO_REPLY",
        "案件已 closed，無法確認新附件。",
        { caseId },
      );
    }

    const uploadIntent = await this.storage.intent(
      command.objectKey,
      "case",
      fleetPartnerId,
      caseItem.id,
    );
    if (
      uploadIntent.attachmentId !== command.attachmentId ||
      uploadIntent.fileName !== command.fileName.trim() ||
      uploadIntent.fileSize !== command.fileSize ||
      uploadIntent.contentType !== command.contentType.trim()
    ) {
      throw new ApiRequestError(
        409,
        "UPLOAD_URL_INVALID",
        "Confirmation metadata does not match the upload intent.",
      );
    }
    await this.storage.read(command.objectKey, command);

    const record: FleetCaseAttachmentRecord = {
      attachmentId: command.attachmentId,
      caseId: caseItem.id,
      fleetPartnerId,
      name: command.fileName.trim(),
      size: formatFileSize(command.fileSize),
      fileSize: command.fileSize,
      contentType: command.contentType.trim(),
      state: "done",
      uploadedAt: new Date().toISOString(),
      uploadedBy: actorId,
      objectKey: command.objectKey,
    };

    const saved = await this.storage.saveCaseRecord(caseItem.id, record);
    this.attachments.set(saved.attachmentId, saved);
    return saved;
  }

  async getAttachmentReadUrl(
    fleetPartnerId: string,
    caseId: string,
    attachmentId: string,
  ): Promise<{
    attachmentId: string;
    name: string;
    downloadUrl: string;
    expiresAt: string;
    authorized: boolean;
  }> {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    await this.loadStoredAttachments(caseItem.id);
    const att = this.attachments.get(attachmentId);
    if (
      !att ||
      (att.caseId !== caseItem.id && att.caseId !== caseItem.caseNo)
    ) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "ATTACHMENT_NOT_FOUND",
        "附件不存在或已被移除。",
        { attachmentId },
      );
    }

    // Authorized readback: issue real cryptographic HMAC signature with 1-hour expiry
    const expiryTimestamp = Date.now() + 60 * 60 * 1000;
    const signature = signAttachmentToken(
      fleetPartnerId,
      caseItem.id,
      attachmentId,
      expiryTimestamp,
    );

    const downloadUrl = `/api/fleet-partner/cases/${caseItem.id}/attachments/${attachmentId}/download?expiresAt=${expiryTimestamp}&sig=${signature}`;

    return {
      attachmentId: att.attachmentId,
      name: att.name,
      downloadUrl,
      expiresAt: new Date(expiryTimestamp).toISOString(),
      authorized: true,
    };
  }

  async verifyAndGetAttachmentForDownload(
    fleetPartnerId: string,
    caseId: string,
    attachmentId: string,
    expiresAt: number,
    signature: string,
  ): Promise<{
    attachment: FleetCaseAttachmentRecord;
    fileContent: Buffer;
  }> {
    await this.complaintService?.refreshSettlementCases?.();
    const caseItem = await this.resolveCase(caseId);
    this.assertFleetScope(caseItem, fleetPartnerId);

    const valid = verifyAttachmentToken(
      fleetPartnerId,
      caseItem.id,
      attachmentId,
      expiresAt,
      signature,
    );

    if (!valid) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "INVALID_DOWNLOAD_SIGNATURE",
        "附件下載簽章無效或已過期，請重新取得授權下載連結。",
        { attachmentId, caseId },
      );
    }

    await this.loadStoredAttachments(caseItem.id);
    const att = this.attachments.get(attachmentId);
    if (
      !att ||
      (att.caseId !== caseItem.id && att.caseId !== caseItem.caseNo) ||
      !this.isFleetScopeMatch(att.fleetPartnerId, fleetPartnerId)
    ) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "ATTACHMENT_NOT_FOUND",
        "附件檔案不存在。",
        { attachmentId },
      );
    }

    const { bytes: fileContent } = await this.storage.read(att.objectKey, att);

    return {
      attachment: att,
      fileContent,
    };
  }
}
