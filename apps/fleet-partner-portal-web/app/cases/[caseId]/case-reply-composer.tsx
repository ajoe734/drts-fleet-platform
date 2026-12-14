"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslation } from "../../../lib/i18n";
import {
  CanvasBanner,
  CanvasCard,
  CanvasField,
  CanvasBtn,
  CanvasIcon,
} from "@drts/ui-web";
import {
  executeStagedFleetUpload,
  fleetDocumentRequest,
  fleetMutationHeaders,
  fleetDocumentProxyPath,
  putFleetDocument,
  createFleetDocumentError,
  type FleetDocumentUploadIntent,
  type FleetStagedUploadSession,
  type FleetDocumentRequestError,
} from "../../../lib/fleet-document-upload";
import { FleetActionButton } from "../../../components/fleet-action-button";
import { buildFleetTheme } from "../../../lib/fleet-portal-theme";
import type {
  FleetCaseItem,
  FleetCaseAttachmentRecord,
} from "@/lib/fleet-portal-data.server";

// The API's error.message is written in a single language and is never
// localized, so only its stable error.code (not the message text) may be
// shown to the user; unknown/missing codes fall back to a generic
// current-locale message instead of leaking the raw API text.
const REPLY_ERROR_CODE_KEYS: Record<string, string> = {
  CASE_CLOSED_NO_REPLY: "cases.reply.error.caseClosedNoReply",
  CASE_PLATFORM_OWNED: "cases.reply.error.casePlatformOwned",
  CASE_NOT_FLEET_SCOPED: "cases.reply.error.caseNotFleetScoped",
  CASE_NOT_FOUND: "cases.reply.error.caseNotFound",
  VALIDATION_ERROR: "cases.reply.error.validationError",
};

// Attachment failures are tracked separately from the reply-submit banner so
// an upload error (e.g. selecting an oversized file) never overwrites or is
// overwritten by an unrelated reply submit failure message.
// CASE_ATTACHMENT_TOO_LARGE is handled separately below (not via this map)
// since its message needs the API's error.details.maxSize.
const ATTACHMENT_ERROR_CODE_KEYS: Record<string, string> = {
  CASE_CLOSED_NO_REPLY: "cases.reply.attachmentError.caseClosedNoReply",
};

/** Bytes-to-human-readable, matching the API's "N MiB" phrasing (fleet-cases-screen-contract.md). */
function formatByteSizeLimit(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  const rounded = Math.round(mib * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} MiB`;
}

// The API serializes every response with snake_case keys (SnakeCaseInterceptor),
// so a response body read off the wire must be camelized before use, same as
// the shared fleetDocumentRequest helper does.
function camelizeWireValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeWireValue);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        camelizeWireValue(item),
      ]),
    );
  return value;
}

// The upload-url intent request uses a bespoke fetch (instead of the shared
// fleetDocumentRequest helper) solely because fleetDocumentRequest discards
// error.details, and CASE_ATTACHMENT_TOO_LARGE's details.maxSize is the only
// authoritative source for the size limit shown to the user (the API's
// contract-defined limit, not a value baked into this UI).
async function createCaseAttachmentUploadIntent(
  caseId: string,
  metadata: { fileName: string; fileSize: number; contentType: string },
): Promise<
  FleetDocumentUploadIntent & { attachmentId: string; objectKey: string }
> {
  const headers = fleetMutationHeaders({ method: "POST" });
  if (!headers.has("content-type"))
    headers.set("content-type", "application/json");
  const response = await fetch(
    fleetDocumentProxyPath(
      `/api/fleet-partner/cases/${caseId}/attachments/upload-url`,
    ),
    { method: "POST", headers, body: JSON.stringify(metadata) },
  );
  const payload = camelizeWireValue(
    await response.json().catch(() => null),
  ) as {
    data?: FleetDocumentUploadIntent & {
      attachmentId: string;
      objectKey: string;
    };
    error?:
      | string
      | {
          code?: string;
          message?: string;
          details?: Record<string, unknown>;
        };
  } | null;
  if (!response.ok || !payload || payload.data === undefined) {
    const errorObj =
      payload?.error && typeof payload.error === "object"
        ? payload.error
        : undefined;
    const errorMsg =
      typeof payload?.error === "string" ? payload.error : errorObj?.message;
    const error = createFleetDocumentError(
      errorMsg || `Upload intent request failed (${response.status})`,
      response.status,
      errorObj?.code,
    ) as FleetDocumentRequestError & {
      details?: { maxSize?: number; fileSize?: number };
    };
    const rawDetails = errorObj?.details;
    if (rawDetails && typeof rawDetails === "object") {
      const rawMaxSize =
        (rawDetails as Record<string, unknown>).maxSize ??
        (rawDetails as Record<string, unknown>).max_size;
      if (typeof rawMaxSize === "number") {
        error.details = { maxSize: rawMaxSize };
      }
    }
    throw error;
  }
  return payload.data;
}

interface CaseReplyComposerProps {
  caseDetail: FleetCaseItem;
  initialAttachments: FleetCaseAttachmentRecord[];
}

export function CaseReplyComposer({
  caseDetail,
  initialAttachments,
}: CaseReplyComposerProps) {
  const theme = buildFleetTheme();
  const router = useRouter();
  const { t } = useTranslation();
  const [content, setContent] = useState("");
  const [replyState, setReplyState] = useState<
    "idle" | "submitting" | "sent" | "failed"
  >("idle");
  const [attachments, setAttachments] =
    useState<FleetCaseAttachmentRecord[]>(initialAttachments);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [attachmentErrorMessage, setAttachmentErrorMessage] = useState<
    string | null
  >(null);
  const [sentContent, setSentContent] = useState<string | null>(null);
  const pendingReply = useRef<{
    caseId: string;
    body: {
      content: string;
      idempotencyKey: string;
      attachmentIds: string[];
    };
  } | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const fileInput = useRef<HTMLInputElement>(null);
  const uploadFiles = useRef(new Map<string, File>());
  const uploadSessions = useRef(
    new Map<
      string,
      FleetStagedUploadSession<
        FleetDocumentUploadIntent & { attachmentId: string; objectKey: string }
      >
    >(),
  );
  const inFlightUploads = useRef(new Set<string>());
  const operationEpochs = useRef(new Map<string, number>());
  const composerEpoch = useRef(0);
  const mountedRef = useRef(true);
  const prevCaseDetailRef = useRef(caseDetail);
  const activeCaseIdRef = useRef(caseDetail.id);
  const retryTarget = useRef<string | null>(null);

  const isClosed = caseDetail.status === "closed";
  const responseUnavailable = caseDetail.actionDescriptor?.enabled === false;
  const isPlatform = caseDetail.responsibility === "platform";
  // No fleet has been attributed: read-only like platform/closed, but for
  // its own honest reason rather than as a platform-owned case.
  const isUnattributed = caseDetail.responsibility === "unattributed";
  const isReadOnlyOwnership = isPlatform || isUnattributed;
  const isEditable = !isClosed && !isReadOnlyOwnership && !responseUnavailable;
  const editableRef = useRef(isEditable);
  if (prevCaseDetailRef.current !== caseDetail) {
    prevCaseDetailRef.current = caseDetail;
    editableRef.current = isEditable;
  } else if (!isEditable) {
    editableRef.current = false;
  }

  if (activeCaseIdRef.current !== caseDetail.id) {
    activeCaseIdRef.current = caseDetail.id;
    editableRef.current = isEditable;
    composerEpoch.current += 1;
    uploadSessions.current.clear();
    uploadFiles.current.clear();
    inFlightUploads.current.clear();
    operationEpochs.current.clear();
    retryTarget.current = null;
    setAttachments(initialAttachments);
    setContent("");
    setReplyState("idle");
    pendingReply.current = null;
    setSentContent(null);
    setErrorMessage(null);
    setAttachmentErrorMessage(null);
    setDownloadNotice(null);
  }
  if (
    !isEditable &&
    (inFlightUploads.current.size > 0 || uploadSessions.current.size > 0)
  ) {
    composerEpoch.current += 1;
    uploadSessions.current.clear();
    inFlightUploads.current.clear();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      composerEpoch.current += 1;
      uploadSessions.current.clear();
      inFlightUploads.current.clear();
    };
  }, []);

  const handleDownload = async (attachment: FleetCaseAttachmentRecord) => {
    try {
      setDownloadNotice(
        t("cases.reply.downloadFetching", { name: attachment.name }),
      );
      const data = await fleetDocumentRequest<{
        downloadUrl: string;
        expiresAt: string;
      }>(
        `/api/fleet-partner/cases/${caseDetail.id}/attachments/${attachment.attachmentId}/read-url`,
      );
      setDownloadNotice(
        t("cases.reply.downloadReady", {
          time: new Date(data.expiresAt).toLocaleTimeString(),
        }),
      );
      window.location.assign(fleetDocumentProxyPath(data.downloadUrl));
    } catch {
      setDownloadNotice(t("cases.reply.downloadFailed"));
    }
  };

  const uploadAttachment = async (
    file: File,
    temporaryId = `upload-${crypto.randomUUID()}`,
  ) => {
    if (!editableRef.current) return;
    const previousFile = uploadFiles.current.get(temporaryId);
    if (previousFile === file && inFlightUploads.current.has(temporaryId)) {
      return;
    }
    if (previousFile && previousFile !== file) {
      uploadSessions.current.delete(temporaryId);
    }

    const targetCaseId = caseDetail.id;
    const startComposerEpoch = composerEpoch.current;
    const opEpoch = (operationEpochs.current.get(temporaryId) ?? 0) + 1;
    operationEpochs.current.set(temporaryId, opEpoch);
    inFlightUploads.current.add(temporaryId);
    uploadFiles.current.set(temporaryId, file);

    const isOperationActive = () =>
      mountedRef.current &&
      editableRef.current &&
      activeCaseIdRef.current === targetCaseId &&
      composerEpoch.current === startComposerEpoch &&
      operationEpochs.current.get(temporaryId) === opEpoch &&
      uploadFiles.current.get(temporaryId) === file;

    const contentType = file.type || "application/octet-stream";
    const pending: FleetCaseAttachmentRecord = {
      attachmentId: temporaryId,
      caseId: caseDetail.id,
      fleetPartnerId: caseDetail.fleetPartnerId,
      name: file.name,
      size: `${file.size} B`,
      fileSize: file.size,
      contentType,
      state: "uploading",
      pct: 0,
      uploadedAt: new Date().toISOString(),
      uploadedBy: "",
      objectKey: "",
    };
    setAttachments((previous) => [
      ...previous.filter((item) => item.attachmentId !== temporaryId),
      pending,
    ]);
    setAttachmentErrorMessage(null);
    const metadata = {
      fileName: file.name,
      fileSize: file.size,
      contentType: pending.contentType,
    };
    const scopeKey = `${targetCaseId}:${temporaryId}:${file.name}:${file.size}:${pending.contentType}`;

    try {
      await executeStagedFleetUpload({
        file,
        scopeKey,
        getSession: () => uploadSessions.current.get(temporaryId),
        setSession: (nextSession) => {
          if (!isOperationActive()) return;
          if (nextSession) uploadSessions.current.set(temporaryId, nextSession);
          else uploadSessions.current.delete(temporaryId);
        },
        isActive: isOperationActive,
        createIntent: () =>
          createCaseAttachmentUploadIntent(targetCaseId, metadata),
        putContent: (intent, targetFile) =>
          putFleetDocument(intent, targetFile),
        readCanonical: async (intent) => {
          const detail = await fleetDocumentRequest<{
            caseDetail?: FleetCaseItem;
            attachments?: FleetCaseAttachmentRecord[];
          }>(`/api/fleet-partner/cases/${targetCaseId}`);
          if (!isOperationActive()) {
            return null;
          }
          const matched = (detail.attachments ?? []).find(
            (item) =>
              (item.attachmentId === intent.attachmentId ||
                (Boolean(intent.objectKey) &&
                  item.objectKey === intent.objectKey)) &&
              item.state === "done",
          );
          if (matched) return matched;
          if (
            detail.caseDetail &&
            (detail.caseDetail.status === "closed" ||
              detail.caseDetail.responsibility === "platform" ||
              detail.caseDetail.responsibility === "unattributed" ||
              detail.caseDetail.actionDescriptor?.enabled === false)
          ) {
            editableRef.current = false;
            composerEpoch.current += 1;
            uploadSessions.current.clear();
            inFlightUploads.current.clear();
          }
          return null;
        },
        confirmUpload: (intent) =>
          fleetDocumentRequest<FleetCaseAttachmentRecord>(
            `/api/fleet-partner/cases/${targetCaseId}/attachments/confirm`,
            {
              method: "POST",
              body: JSON.stringify({
                ...metadata,
                attachmentId: intent.attachmentId,
                objectKey: intent.objectKey,
              }),
            },
          ),
        finalizeResult: async (confirmed) => {
          if (
            !confirmed ||
            confirmed.state !== "done" ||
            !confirmed.attachmentId
          ) {
            throw new Error(t("cases.reply.attachmentConfirmInvalid"));
          }
          await Promise.resolve(router.refresh());
          if (!isOperationActive()) return;
          setAttachments((previous) => {
            const updated: FleetCaseAttachmentRecord[] = [];
            let replaced = false;
            for (const item of previous) {
              if (item.attachmentId === temporaryId) {
                updated.push(confirmed);
                replaced = true;
              } else if (item.attachmentId !== confirmed.attachmentId) {
                updated.push(item);
              }
            }
            return replaced ? updated : [...updated, confirmed];
          });
          uploadFiles.current.delete(temporaryId);
        },
      });
    } catch (error) {
      if (!isOperationActive()) return;
      setAttachments((previous) =>
        previous.map((item) =>
          item.attachmentId === temporaryId ? { ...item, state: "fail" } : item,
        ),
      );
      const errorCode =
        error && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      const errorKey =
        typeof errorCode === "string"
          ? ATTACHMENT_ERROR_CODE_KEYS[errorCode]
          : undefined;
      if (errorCode === "CASE_ATTACHMENT_TOO_LARGE") {
        const maxSize =
          error && typeof error === "object" && "details" in error
            ? (error as { details?: { maxSize?: unknown } }).details?.maxSize
            : undefined;
        setAttachmentErrorMessage(
          typeof maxSize === "number" && maxSize > 0
            ? t("cases.reply.attachmentError.tooLarge", {
                maxSize: formatByteSizeLimit(maxSize),
              })
            : t("cases.reply.attachmentError.tooLargeUnknownLimit"),
        );
      } else {
        setAttachmentErrorMessage(
          t(errorKey ?? "cases.reply.attachmentError.unknown"),
        );
      }
    } finally {
      if (operationEpochs.current.get(temporaryId) === opEpoch) {
        inFlightUploads.current.delete(temporaryId);
      }
    }
  };

  const handleRetryUpload = (attachmentId: string) => {
    if (!editableRef.current || inFlightUploads.current.has(attachmentId)) {
      return;
    }
    const file = uploadFiles.current.get(attachmentId);
    if (file) void uploadAttachment(file, attachmentId);
    else {
      retryTarget.current = attachmentId;
      fileInput.current?.click();
    }
  };

  const handleAddAttachment = () => {
    retryTarget.current = null;
    fileInput.current?.click();
  };

  const handleSubmit = async () => {
    if (!editableRef.current || (!pendingReply.current && !content.trim()))
      return;
    const targetCaseId = caseDetail.id;
    const startComposerEpoch = composerEpoch.current;
    // A failed response may follow a committed reply. Keep that operation's
    // exact payload until its retry receives an acknowledgement.
    const intent = pendingReply.current ?? {
      caseId: targetCaseId,
      body: {
        content: content.trim(),
        idempotencyKey: `idem-${targetCaseId}-${crypto.randomUUID()}`,
        attachmentIds: attachments
          .filter((attachment) => attachment.state === "done")
          .map((attachment) => attachment.attachmentId),
      },
    };
    pendingReply.current = intent;
    setReplyState("submitting");
    setErrorMessage(null);

    startTransition(async () => {
      try {
        const res = await fetch(
          `/control-plane-proxy/fleet-partner/cases/${targetCaseId}/reply`,
          {
            method: "POST",
            headers: fleetMutationHeaders({
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-fleet-partner-id": caseDetail.fleetPartnerId,
                "idempotency-key": intent.body.idempotencyKey,
              },
            }),
            body: JSON.stringify(intent.body),
          },
        );
        if (
          !mountedRef.current ||
          activeCaseIdRef.current !== targetCaseId ||
          composerEpoch.current !== startComposerEpoch
        ) {
          return;
        }

        if (!res.ok) {
          const errData = await res.json().catch(() => null);
          const errorCode = errData?.error?.code;
          const errorKey =
            typeof errorCode === "string"
              ? REPLY_ERROR_CODE_KEYS[errorCode]
              : undefined;
          setErrorMessage(
            t(errorKey ?? "cases.reply.submitFailedFallback"),
          );
          setReplyState("failed");
          return;
        }

        pendingReply.current = null;
        setSentContent(intent.body.content);
        setReplyState("sent");
        router.refresh();
      } catch {
        if (
          pendingReply.current !== intent ||
          !mountedRef.current ||
          activeCaseIdRef.current !== targetCaseId ||
          composerEpoch.current !== startComposerEpoch
        ) {
          return;
        }
        // Everything reaching this catch is a transport-layer rejection from
        // the fetch() call itself (e.g. TypeError: Failed to fetch) -- the
        // API never throws into here, it always resolves a Response -- so
        // err.message is unlocalized browser/runtime text, not a message
        // meant for display.
        setErrorMessage(t("cases.reply.networkError"));
        setReplyState("failed");
      }
    });
  };

  return (
    <CanvasCard
      theme={theme}
      title={t("cases.reply.cardTitle")}
      subtitle={t("cases.reply.cardSubtitle")}
    >
      {isPlatform ? (
        <div style={{ marginBottom: 12 }}>
          <CanvasBanner
            theme={theme}
            tone="info"
            icon="lock"
            title={t("cases.reply.platformOwnedTitle")}
            body={t("cases.reply.platformOwnedBody")}
          />
        </div>
      ) : isClosed ? (
        <div style={{ marginBottom: 12 }}>
          <CanvasBanner
            theme={theme}
            tone="info"
            icon="lock"
            title={t("cases.reply.closedTitle")}
            body={t("cases.reply.closedBody")}
          />
        </div>
      ) : isUnattributed ? (
        <CanvasBanner
          theme={theme}
          tone="info"
          icon="lock"
          body={t("actions.reason.caseUnattributed")}
        />
      ) : responseUnavailable ? (
        <CanvasBanner
          theme={theme}
          tone="info"
          icon="lock"
          body={t("actions.reason.caseUnavailable")}
        />
      ) : replyState === "sent" ? (
        <div style={{ marginBottom: 12 }}>
          <CanvasBanner
            theme={theme}
            tone="success"
            icon="check"
            title={t("cases.reply.sentTitle")}
            body={t("cases.reply.sentBody")}
          />
          <div
            style={{
              marginTop: 12,
              fontSize: 11.5,
              fontWeight: 600,
              color: theme.textMuted,
              marginBottom: 6,
            }}
          >
            {t("cases.reply.sentReadOnlyLabel")}
          </div>
          <div
            style={{
              fontSize: 12.5,
              color: theme.text,
              padding: "8px 10px",
              background: theme.surfaceLo,
              borderRadius: 7,
              marginBottom: 10,
            }}
          >
            {sentContent}
          </div>
          <CanvasBtn
            theme={theme}
            size="xs"
            onClick={() => {
              setContent("");
              setSentContent(null);
              setReplyState("idle");
            }}
          >
            {t("cases.action.respond")}
          </CanvasBtn>
        </div>
      ) : (
        <div style={{ marginBottom: 12 }}>
          {replyState === "submitting" && (
            <div style={{ marginBottom: 10 }}>
              <CanvasBanner
                theme={theme}
                tone="info"
                icon="clock"
                title={t("cases.reply.submittingTitle")}
                body={t("cases.reply.submittingBody")}
              />
            </div>
          )}
          {replyState === "failed" && (
            <div style={{ marginBottom: 10 }}>
              <CanvasBanner
                theme={theme}
                tone="danger"
                icon="warn"
                title={t("cases.reply.failedTitle")}
                body={errorMessage || t("cases.reply.failedBodyFallback")}
                actions={
                  <CanvasBtn
                    theme={theme}
                    size="xs"
                    icon="arrow"
                    onClick={handleSubmit}
                  >
                    {t("cases.reply.retrySubmit")}
                  </CanvasBtn>
                }
              />
            </div>
          )}
          <CanvasField
            theme={theme}
            label={t("cases.replyContent")}
            required
            hint={t("cases.reply.fieldHint")}
          >
            <textarea
              id="case-reply-content"
              aria-label={t("cases.replyContent")}
              disabled={replyState === "submitting" || isPending}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              style={{
                width: "100%",
                minHeight: 90,
                padding: 10,
                borderRadius: 7,
                border: "1px solid " + theme.border,
                background: theme.bgRaised,
                color: theme.text,
                fontFamily: "inherit",
                fontSize: 13,
                resize: "vertical",
                boxSizing: "border-box",
                opacity: replyState === "submitting" ? 0.6 : 1,
              }}
              placeholder={t("cases.reply.placeholder")}
            />
          </CanvasField>
          <div
            style={{
              marginTop: 8,
              display: "flex",
              justifyContent: "flex-end",
            }}
          >
            <FleetActionButton
              descriptor={{
                action: "respond",
                enabled:
                  content.trim().length > 0 &&
                  replyState !== "submitting" &&
                  !isPending,
                ...(content.trim().length === 0
                  ? { disabledReasonCode: "content_required" }
                  : {}),
                riskLevel: "medium",
              }}
              label={
                replyState === "submitting"
                  ? t("cases.reply.submittingLabel")
                  : t("cases.reply.submitLabel")
              }
              icon={replyState === "submitting" ? "clock" : "check"}
              onClick={handleSubmit}
            />
          </div>
        </div>
      )}

      {/* Attachments Section */}
      <div
        style={{
          fontSize: 11.5,
          fontWeight: 600,
          color: theme.textMuted,
          margin: "12px 0 8px",
        }}
      >
        {isReadOnlyOwnership
          ? t("cases.reply.attachmentsHeadingReadOnly")
          : t("cases.reply.attachmentsHeading")}
      </div>

      {attachmentErrorMessage && (
        <div style={{ marginBottom: 8 }}>
          <CanvasBanner
            theme={theme}
            tone="danger"
            icon="warn"
            title={t("cases.reply.attachmentUploadFailed")}
            body={attachmentErrorMessage}
          />
        </div>
      )}

      {downloadNotice && (
        <div
          style={{
            fontSize: 11,
            color: theme.accent,
            marginBottom: 8,
            padding: "4px 8px",
            borderRadius: 4,
            background: theme.surfaceLo,
          }}
        >
          {downloadNotice}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {attachments.map((file, i) => {
          const tone =
            file.state === "done"
              ? "success"
              : file.state === "uploading"
                ? "info"
                : "danger";
          const icon =
            file.state === "done"
              ? "check"
              : file.state === "uploading"
                ? "clock"
                : "warn";
          const label =
            file.state === "done"
              ? t("cases.reply.attachmentStateDone")
              : file.state === "uploading"
                ? t("cases.reply.attachmentStateUploading")
                : t("cases.reply.attachmentStateFailed");

          return (
            <div
              key={i}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "8px 10px",
                borderRadius: 7,
                border:
                  "1px solid " +
                  (file.state === "fail" ? theme.dangerBorder : theme.border),
                background:
                  file.state === "fail" ? theme.dangerBg : theme.surfaceLo,
              }}
            >
              <CanvasIcon
                name={icon}
                size={14}
                style={{ color: (theme as any)[tone], flexShrink: 0 }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 12.5,
                    color: theme.text,
                    fontWeight: 500,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {file.name}
                </div>
                <div
                  style={{
                    fontSize: 10.5,
                    color: theme.textDim,
                    fontFamily: theme.monoFamily,
                    marginTop: 1,
                  }}
                >
                  {file.size}
                </div>
                {file.state === "uploading" && (
                  <div
                    style={{
                      height: 4,
                      borderRadius: 2,
                      background: theme.border,
                      marginTop: 5,
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        width: (file.pct ?? 50) + "%",
                        height: "100%",
                        background: theme.info,
                      }}
                    />
                  </div>
                )}
              </div>
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: (theme as any)[tone],
                  flexShrink: 0,
                }}
              >
                {label}
              </span>
              {file.state === "done" && (
                <span title={t("cases.reply.downloadTooltip")}>
                  <CanvasBtn
                    theme={theme}
                    size="xs"
                    variant="ghost"
                    icon="download"
                    onClick={() => handleDownload(file)}
                  >
                    {t("cases.reply.downloadLabel")}
                  </CanvasBtn>
                </span>
              )}
              {file.state === "fail" && (
                <FleetActionButton
                  size="xs"
                  icon="arrow"
                  label={t("cases.reply.retryLabel")}
                  descriptor={
                    isClosed
                      ? {
                          action: "retry_attachment_upload",
                          enabled: false,
                          disabledReasonCode: "case_closed",
                          riskLevel: "low",
                        }
                      : {
                          action: "retry_attachment_upload",
                          enabled: true,
                          riskLevel: "low",
                        }
                  }
                  onClick={() =>
                    !isClosed && handleRetryUpload(file.attachmentId)
                  }
                />
              )}
            </div>
          );
        })}
      </div>

      {!isClosed && !isReadOnlyOwnership && replyState !== "submitting" && (
        <div style={{ marginTop: 10 }}>
          <input
            ref={fileInput}
            type="file"
            aria-label={t("supply.table.fileName")}
            style={{ display: "none" }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              const targetId = retryTarget.current;
              retryTarget.current = null;
              if (file) {
                void uploadAttachment(file, targetId ?? undefined);
              } else {
                composerEpoch.current += 1;
                uploadSessions.current.clear();
                inFlightUploads.current.clear();
                if (targetId) {
                  uploadFiles.current.delete(targetId);
                }
              }
              event.target.value = "";
            }}
          />
          <FleetActionButton
            size="xs"
            descriptor={{
              action: "upload_attachment",
              enabled: true,
              riskLevel: "low",
            }}
            icon="audit"
            label={t("cases.reply.addAttachment")}
            onClick={handleAddAttachment}
          />
        </div>
      )}

      <div
        style={{
          marginTop: 12,
          fontSize: 10.5,
          color: theme.textDim,
          lineHeight: 1.5,
        }}
      >
        {isClosed
          ? t("cases.reply.closedAttachmentsNotice")
          : t("cases.reply.attachmentsFooterNotice")}
      </div>
    </CanvasCard>
  );
}
