/**
 * Audit & Evidence Governance
 *
 * Platform Admin canvas body parity (PA_Audit, Q-ADM16). Append-only audit log
 * with actor-type pills, inline HOLD / EXEMPT resource badges, filter pill row
 * with counts, retention policies, and legal hold / deletion exception summary
 * cards. Refresh tier is T6 manual, surfaced as an explicit refresh action.
 */

"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  parseAuditResourceContext,
  filterAuditRecordsByContext,
} from "@/lib/audit-resource-context";
import {
  formatDateTime,
  truncate,
  usePlatformAdminClient,
} from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
import { downloadAuditCsv } from "./download-audit-csv";
import {
  formatPlatformCodeLabel,
  getPlatformLabel,
} from "@/lib/localized-labels";
import type {
  AuditLogRecord,
  EvidenceDeletionExceptionRecord,
  EvidenceLegalHoldRecord,
  EvidenceRetentionPolicyRecord,
} from "@drts/contracts";
import {
  CanvasBanner,
  CanvasBtn,
  CanvasCard,
  CanvasDL,
  CanvasPageHeader,
  CanvasPill,
  CanvasTable,
  buildCanvasTheme,
  type CanvasTableColumn,
  type CanvasTone,
} from "@drts/ui-web";

type AuditTabId = "log" | "policy" | "hold" | "except";

type ResourceLoadState<T> =
  | { status: "loading"; data: null; error: null }
  | { status: "ready"; data: T; error: null }
  | { status: "error"; data: null; error: string };

const LOADING_RESOURCE: ResourceLoadState<never> = {
  status: "loading",
  data: null,
  error: null,
};

function formatResourceError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ANY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V1_TO_V5_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function sameAuditId(left: string, right: string): boolean {
  return (
    left === right ||
    (ANY_UUID_PATTERN.test(left) &&
      ANY_UUID_PATTERN.test(right) &&
      left.toLowerCase() === right.toLowerCase())
  );
}

function sameGovernanceTenant(
  protectionTenantId: string | null | undefined,
  record: AuditLogRecord,
): boolean {
  const protectionTenant = normalizeNonEmpty(protectionTenantId);
  const recordTenant =
    normalizeNonEmpty(record.tenantId) ??
    normalizeNonEmpty(record.newValuesSummary?.tenantId);
  if (!protectionTenant || !recordTenant) {
    return true;
  }
  if (protectionTenant === recordTenant) {
    return true;
  }
  return (
    UUID_V1_TO_V5_PATTERN.test(protectionTenant) &&
    UUID_V1_TO_V5_PATTERN.test(recordTenant) &&
    protectionTenant.toLowerCase() === recordTenant.toLowerCase()
  );
}

function matchesCommonGovernanceTarget(
  protection: {
    family: string;
    subjectId: string;
    tenantId?: string | null;
    manifestHash?: string | null;
  },
  record: AuditLogRecord,
): boolean {
  if (!sameGovernanceTenant(protection.tenantId, record)) {
    return false;
  }
  if (
    protection.family === "audit_log" &&
    record.auditId &&
    sameAuditId(protection.subjectId, record.auditId)
  ) {
    return true;
  }
  if (
    record.resourceId &&
    protection.family === record.resourceType &&
    protection.subjectId === record.resourceId
  ) {
    return true;
  }
  const summaryFamily = normalizeNonEmpty(record.newValuesSummary?.family);
  const summarySubjectId = normalizeNonEmpty(
    record.newValuesSummary?.subjectId,
  );
  if (
    summaryFamily &&
    summarySubjectId &&
    protection.family === summaryFamily &&
    (protection.family === "audit_log"
      ? sameAuditId(protection.subjectId, summarySubjectId)
      : protection.subjectId === summarySubjectId)
  ) {
    return true;
  }
  const protectionManifestHash = normalizeNonEmpty(protection.manifestHash);
  const recordManifestHash = normalizeNonEmpty(
    record.newValuesSummary?.manifestHash,
  );
  return Boolean(
    protectionManifestHash && protectionManifestHash === recordManifestHash,
  );
}

function matchesLegalHoldForAuditRecord(
  hold: EvidenceLegalHoldRecord,
  record: AuditLogRecord,
): boolean {
  return matchesCommonGovernanceTarget(hold, record);
}

function matchesDeletionExceptionForAuditRecord(
  exception: EvidenceDeletionExceptionRecord,
  record: AuditLogRecord,
): boolean {
  if (matchesCommonGovernanceTarget(exception, record)) {
    return true;
  }
  if (!sameGovernanceTenant(exception.tenantId, record)) {
    return false;
  }
  if (
    exception.sourceResourceType === "audit_log" &&
    record.auditId &&
    sameAuditId(exception.sourceResourceId, record.auditId)
  ) {
    return true;
  }
  return Boolean(
    record.resourceId &&
      exception.sourceResourceType === record.resourceType &&
      exception.sourceResourceId === record.resourceId,
  );
}

function normalizeAuditLogRecords(result: unknown): AuditLogRecord[] {
  return (
    (result as any[])?.map((r: any) => ({
      auditId: r.auditId || r.id || "",
      actorId: r.actorId || null,
      actorType: r.actorType || "system",
      tenantId: r.tenantId || null,
      moduleName: r.moduleName || r.module || "",
      actionName: r.actionName || r.action || "",
      resourceType: r.resourceType || "",
      resourceId: r.resourceId || null,
      oldValuesSummary: r.oldValuesSummary || undefined,
      newValuesSummary: r.newValuesSummary || undefined,
      requestId: r.requestId || "",
      createdAt: r.createdAt || "",
    })) || []
  );
}

type AuditTableRow = AuditLogRecord & {
  hold: EvidenceLegalHoldRecord | undefined;
  exempt: EvidenceDeletionExceptionRecord | undefined;
} & Record<string, unknown>;

const theme = buildCanvasTheme({
  surface: "platform",
  density: "compact",
});

const bodyStyle = {
  display: "grid",
  gap: 16,
  padding: 24,
} satisfies CSSProperties;

const pillRowStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  alignItems: "center",
} satisfies CSSProperties;

const summaryGridStyle = {
  display: "grid",
  gap: 16,
  gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
} satisfies CSSProperties;

const tabButtonStyle = {
  appearance: "none",
  background: "transparent",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "inherit",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
} satisfies CSSProperties;

const pillButtonStyle = {
  appearance: "none",
  background: "transparent",
  border: "none",
  padding: 0,
  margin: 0,
  cursor: "pointer",
  display: "inline-flex",
} satisfies CSSProperties;

const resourceCellStyle = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 6,
} satisfies CSSProperties;

const monoCellStyle = {
  fontFamily: theme.monoFamily,
  fontSize: 11.5,
  color: theme.text,
} satisfies CSSProperties;

const actionCellStyle = {
  fontFamily: theme.monoFamily,
  fontSize: 11,
  color: theme.accent,
} satisfies CSSProperties;

const stateStyle = {
  color: theme.textMuted,
  fontSize: 12.5,
  padding: "32px 16px",
  textAlign: "center",
} satisfies CSSProperties;

function actorTone(actorType: AuditLogRecord["actorType"]): CanvasTone {
  switch (actorType) {
    case "platform_admin":
      return "accent";
    case "tenant_admin":
      return "info";
    case "ops_user":
      return "success";
    case "partner_api_key":
      return "warn";
    default:
      return "neutral";
  }
}

const MSG_INVALID_CONTEXT_TITLE = "Invalid Query Context";
const MSG_INVALID_CONTEXT_BODY =
  "The specified URL query parameters for audit resource context are invalid or incomplete.";
const MSG_CLEAR_FILTER = "Clear Filter";
const MSG_ACTIVE_CONTEXT = "Active Context";
const MSG_NO_MATCH_TITLE = "No Matching Audit Records";
const MSG_NO_MATCH_PREFIX =
  "No authorized audit log records match the requested context";

function AuditPageContent() {
  const { locale, t } = useTranslation();
  const isZh = locale === "zh";
  const client = usePlatformAdminClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const linkedAuditId = searchParams.get("auditId")?.trim() ?? "";
  const [recordsState, setRecordsState] =
    useState<ResourceLoadState<AuditLogRecord[]>>(LOADING_RESOURCE);
  const [policiesState, setPoliciesState] =
    useState<ResourceLoadState<EvidenceRetentionPolicyRecord[]>>(
      LOADING_RESOURCE,
    );
  const [legalHoldsState, setLegalHoldsState] =
    useState<ResourceLoadState<EvidenceLegalHoldRecord[]>>(LOADING_RESOURCE);
  const [deletionExceptionsState, setDeletionExceptionsState] =
    useState<ResourceLoadState<EvidenceDeletionExceptionRecord[]>>(
      LOADING_RESOURCE,
    );
  const [loading, setLoading] = useState(true);
  const [auditRefreshing, setAuditRefreshing] = useState(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const loadSeqRef = useRef(0);
  const [activeTab, setActiveTab] = useState<AuditTabId>("log");
  const [filterModule, setFilterModule] = useState<string>("");
  const [exportNotice, setExportNotice] = useState<{
    tone: "success" | "danger";
    count?: number;
  } | null>(null);

  const unavailableShort = isZh ? "無法取得" : "Unavailable";
  const loadingShort = isZh ? "載入中…" : "Loading…";
  const unknownBadgeText = isZh ? "狀態未知" : "UNKNOWN";
  const checkingBadgeText = isZh ? "確認中" : "CHECKING";
  const labels = {
    auditUnavailableTitle: isZh
      ? "稽核紀錄暫時無法取得"
      : "Audit log temporarily unavailable",
    auditUnavailableBody: isZh
      ? "無法從權威來源讀取稽核紀錄；目前不顯示先前資料，也無法匯出 CSV。請稍後重新整理。"
      : "Unable to read audit records from the authoritative source. Stale records are cleared and CSV export is disabled. Please refresh to retry.",
    policiesUnavailableTitle: isZh
      ? "保留政策暫時無法取得"
      : "Retention policies temporarily unavailable",
    policiesUnavailableBody: isZh
      ? "無法讀取保留政策清單，未知狀態不得視為尚未設定保留政策。"
      : "Unable to read retention policies. Unknown status must not be treated as no retention policies configured.",
    policiesLoadingNotice: isZh
      ? "正在載入保留政策…"
      : "Loading retention policies…",
    governanceUnavailableBannerTitle: isZh
      ? "證據治理狀態不可用"
      : "Evidence governance status unavailable",
    holdLoadingNotice: isZh
      ? "正在載入有效法定保留… 狀態尚未確認，不可視為無有效法定保留。"
      : "Loading active legal holds… Status is unconfirmed and must not be treated as no active legal holds.",
    exceptLoadingNotice: isZh
      ? "正在載入刪除例外… 狀態尚未確認，不可視為無有效刪除例外。"
      : "Loading deletion exceptions… Status is unconfirmed and must not be treated as no active deletion exceptions.",
    holdUnknownNotice: isZh
      ? "目前無法讀取有效法定保留狀態，未知狀態不得視為無有效法定保留。"
      : "Unable to read active legal holds. Unknown status must not be treated as no active legal holds.",
    exceptUnknownNotice: isZh
      ? "目前無法讀取刪除例外狀態，未知狀態不得視為無有效刪除例外。"
      : "Unable to read deletion exceptions. Unknown status must not be treated as no active deletion exceptions.",
    holdLoadingBadgeTip: isZh
      ? "正在讀取法定保留狀態，尚未確認不可視為無保全。"
      : "Checking legal hold status; do not treat as no legal hold yet.",
    exceptLoadingBadgeTip: isZh
      ? "正在讀取刪除例外狀態，尚未確認不可視為無刪除例外。"
      : "Checking deletion exception status; do not treat as no deletion exception yet.",
    holdUnknownBadgeTip: isZh
      ? "法定保留狀態暫時無法確認，不可視為無保全。"
      : "Legal hold status unavailable; do not treat as no legal hold.",
    exceptUnknownBadgeTip: isZh
      ? "刪除例外狀態暫時無法確認，不可視為無刪除例外。"
      : "Deletion exception status unavailable; do not treat as no deletion exception.",
  };

  const records = useMemo(
    () => (recordsState.status === "ready" ? recordsState.data : []),
    [recordsState],
  );
  const policies = useMemo(
    () => (policiesState.status === "ready" ? policiesState.data : []),
    [policiesState],
  );
  const legalHolds = useMemo(
    () => (legalHoldsState.status === "ready" ? legalHoldsState.data : []),
    [legalHoldsState],
  );
  const deletionExceptions = useMemo(
    () =>
      deletionExceptionsState.status === "ready"
        ? deletionExceptionsState.data
        : [],
    [deletionExceptionsState],
  );

  const contextEvaluation = useMemo(
    () => parseAuditResourceContext(searchParams),
    [searchParams],
  );

  const contextCandidates = useMemo(() => {
    if (contextEvaluation.kind === "valid") {
      const { auditId, resourceType, resourceId } = contextEvaluation.filter;
      return records.filter((rec) => {
        if (auditId && !sameAuditId(rec.auditId, auditId)) return false;
        if (resourceType && rec.resourceType !== resourceType) return false;
        if (resourceId && rec.resourceId !== resourceId) return false;
        return true;
      });
    }
    return records;
  }, [records, contextEvaluation]);

  const contextResult = useMemo(() => {
    if (
      contextEvaluation.kind === "valid" &&
      contextEvaluation.filter.auditId &&
      ANY_UUID_PATTERN.test(contextEvaluation.filter.auditId)
    ) {
      if (contextCandidates.length === 0) {
        return {
          rows: [],
          isContextActive: true,
          isInvalid: false,
          isNoMatch: true,
          contextSummary: contextEvaluation.summary,
        };
      }
      const rows = filterModule
        ? contextCandidates.filter((rec) => rec.moduleName === filterModule)
        : contextCandidates;
      return {
        rows,
        isContextActive: true,
        isInvalid: false,
        isNoMatch: false,
        contextSummary: contextEvaluation.summary,
      };
    }
    return filterAuditRecordsByContext(
      records,
      contextEvaluation,
      filterModule,
    );
  }, [records, contextEvaluation, contextCandidates, filterModule]);

  const canExport =
    activeTab === "log" &&
    !auditRefreshing &&
    recordsState.status === "ready" &&
    !contextResult.isInvalid &&
    contextResult.rows.length > 0;
  const handleExport = () => {
    if (!canExport) return;
    try {
      downloadAuditCsv(contextResult.rows);
      setExportNotice({ tone: "success", count: contextResult.rows.length });
    } catch {
      setExportNotice({ tone: "danger" });
    }
  };

  const handleClearFilter = useCallback(() => {
    setFilterModule("");
    router.replace("/audit");
  }, [router]);

  const loadRecords = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setAuditRefreshing(true);
    setPoliciesState(LOADING_RESOURCE);
    setLegalHoldsState(LOADING_RESOURCE);
    setDeletionExceptionsState(LOADING_RESOURCE);
    let remaining = 4;
    const markOneSettled = () => {
      if (loadSeqRef.current !== seq) {
        return;
      }
      remaining -= 1;
      if (remaining === 0) {
        setHasLoadedOnce(true);
        setLoading(false);
      }
    };

    const auditPromise = client
      .listAuditLogs(linkedAuditId ? { auditId: linkedAuditId } : undefined)
      .then(
        (value) => {
          if (loadSeqRef.current !== seq) return;
          setRecordsState({
            status: "ready",
            data: normalizeAuditLogRecords(value),
            error: null,
          });
          setAuditRefreshing(false);
          setHasLoadedOnce(true);
        },
        (reason: unknown) => {
          if (loadSeqRef.current !== seq) return;
          setRecordsState({
            status: "error",
            data: null,
            error: formatResourceError(reason),
          });
          setAuditRefreshing(false);
          setHasLoadedOnce(true);
        },
      )
      .finally(markOneSettled);

    const policyPromise = client
      .listEvidencePolicies()
      .then(
        (value) => {
          if (loadSeqRef.current !== seq) return;
          setPoliciesState({
            status: "ready",
            data: value,
            error: null,
          });
        },
        (reason: unknown) => {
          if (loadSeqRef.current !== seq) return;
          setPoliciesState({
            status: "error",
            data: null,
            error: formatResourceError(reason),
          });
        },
      )
      .finally(markOneSettled);

    const legalHoldsPromise = client
      .listEvidenceLegalHolds()
      .then(
        (value) => {
          if (loadSeqRef.current !== seq) return;
          setLegalHoldsState({
            status: "ready",
            data: value,
            error: null,
          });
        },
        (reason: unknown) => {
          if (loadSeqRef.current !== seq) return;
          setLegalHoldsState({
            status: "error",
            data: null,
            error: formatResourceError(reason),
          });
        },
      )
      .finally(markOneSettled);

    const deletionExceptionsPromise = client
      .listEvidenceDeletionExceptions()
      .then(
        (value) => {
          if (loadSeqRef.current !== seq) return;
          setDeletionExceptionsState({
            status: "ready",
            data: value,
            error: null,
          });
        },
        (reason: unknown) => {
          if (loadSeqRef.current !== seq) return;
          setDeletionExceptionsState({
            status: "error",
            data: null,
            error: formatResourceError(reason),
          });
        },
      )
      .finally(markOneSettled);

    await Promise.all([
      auditPromise,
      policyPromise,
      legalHoldsPromise,
      deletionExceptionsPromise,
    ]);
  }, [client, linkedAuditId]);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const activeLegalHolds = useMemo(
    () => legalHolds.filter((hold) => hold.status === "active"),
    [legalHolds],
  );
  const activeDeletionExceptions = useMemo(
    () =>
      deletionExceptions.filter((exception) => exception.status === "active"),
    [deletionExceptions],
  );

  const moduleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of contextCandidates) {
      if (!record.moduleName) continue;
      counts.set(record.moduleName, (counts.get(record.moduleName) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [contextCandidates]);

  const rows = useMemo<AuditTableRow[]>(
    () =>
      contextResult.rows.map((record) => ({
        ...record,
        hold: activeLegalHolds.find((hold) =>
          matchesLegalHoldForAuditRecord(hold, record),
        ),
        exempt: activeDeletionExceptions.find((exception) =>
          matchesDeletionExceptionForAuditRecord(exception, record),
        ),
      })),
    [contextResult.rows, activeLegalHolds, activeDeletionExceptions],
  );

  const tabDefs: {
    id: AuditTabId;
    label: string;
    badge?: number;
    unavailable?: boolean;
    loading?: boolean;
  }[] = [
    {
      id: "log",
      label: t("audit.page.tabLog"),
      unavailable: recordsState.status === "error",
    },
    {
      id: "policy",
      label: t("audit.page.tabPolicy"),
      unavailable: policiesState.status === "error",
      loading: policiesState.status === "loading",
    },
    {
      id: "hold",
      label: t("audit.page.tabHold"),
      unavailable: legalHoldsState.status === "error",
      loading: legalHoldsState.status === "loading",
      ...(legalHoldsState.status === "ready"
        ? { badge: activeLegalHolds.length }
        : {}),
    },
    {
      id: "except",
      label: t("audit.page.tabExcept"),
      unavailable: deletionExceptionsState.status === "error",
      loading: deletionExceptionsState.status === "loading",
      ...(deletionExceptionsState.status === "ready"
        ? { badge: activeDeletionExceptions.length }
        : {}),
    },
  ];

  const tabNodes = tabDefs.map((def) => (
    <button
      key={def.id}
      type="button"
      onClick={() => setActiveTab(def.id)}
      style={tabButtonStyle}
    >
      <span>{def.label}</span>
      {def.unavailable ? (
        <CanvasPill theme={theme} tone="danger">
          {unavailableShort}
        </CanvasPill>
      ) : def.loading ? (
        <CanvasPill theme={theme} tone="neutral">
          {loadingShort}
        </CanvasPill>
      ) : def.badge ? (
        <CanvasPill theme={theme} tone="warn">
          {def.badge}
        </CanvasPill>
      ) : null}
    </button>
  ));
  const activeTabNode =
    tabNodes[tabDefs.findIndex((def) => def.id === activeTab)] ?? tabNodes[0];

  const auditColumns: CanvasTableColumn<AuditTableRow>[] = [
    {
      h: t("audit.page.colWhen"),
      w: 170,
      mono: true,
      r: (row) => formatDateTime(row.createdAt),
    },
    {
      h: t("audit.page.colActorType"),
      w: 140,
      r: (row) => (
        <CanvasPill theme={theme} tone={actorTone(row.actorType)} dot>
          {formatPlatformCodeLabel(locale, row.actorType)}
        </CanvasPill>
      ),
    },
    {
      h: t("audit.page.colActor"),
      w: 220,
      r: (row) =>
        truncate(row.actorId || formatPlatformCodeLabel(locale, "system"), 28),
    },
    {
      h: t("audit.page.colModule"),
      w: 140,
      r: (row) => (
        <span style={monoCellStyle}>
          {formatPlatformCodeLabel(locale, row.moduleName)}
        </span>
      ),
    },
    {
      h: t("audit.page.colAction"),
      w: 200,
      r: (row) => <span style={actionCellStyle}>{row.actionName}</span>,
    },
    {
      h: t("audit.page.colResource"),
      w: 240,
      r: (row) => (
        <div style={resourceCellStyle}>
          <span style={monoCellStyle}>
            {row.resourceType}
            {row.resourceId ? `:${truncate(row.resourceId, 10)}` : ""}
          </span>
          {legalHoldsState.status === "ready" && row.hold ? (
            <span
              title={`${t("audit.page.legalHoldTip")} · ${t("audit.page.case")} ${row.hold.caseNumber} · ${t("audit.page.owner")} ${row.hold.placedByActorId}`}
            >
              <CanvasPill theme={theme} tone="danger">
                {t("audit.page.holdBadge")}
              </CanvasPill>
            </span>
          ) : null}
          {legalHoldsState.status === "loading" &&
          (row.auditId || row.resourceId) ? (
            <span title={labels.holdLoadingBadgeTip}>
              <CanvasPill theme={theme} tone="neutral">
                {`${t("audit.page.holdBadge")}: ${checkingBadgeText}`}
              </CanvasPill>
            </span>
          ) : null}
          {legalHoldsState.status === "error" && (row.auditId || row.resourceId) ? (
            <span title={labels.holdUnknownBadgeTip}>
              <CanvasPill theme={theme} tone="warn">
                {`${t("audit.page.holdBadge")}: ${unknownBadgeText}`}
              </CanvasPill>
            </span>
          ) : null}
          {deletionExceptionsState.status === "ready" && row.exempt ? (
            <span
              title={`${t("audit.page.deletionExceptionTip")} · ${formatPlatformCodeLabel(
                locale,
                row.exempt.reasonCode,
              )} · ${t("audit.page.expires")} ${formatDateTime(row.exempt.expiresAt)}`}
            >
              <CanvasPill theme={theme} tone="warn">
                {t("audit.page.exemptBadge")}
              </CanvasPill>
            </span>
          ) : null}
          {deletionExceptionsState.status === "loading" &&
          (row.auditId || row.resourceId) ? (
            <span title={labels.exceptLoadingBadgeTip}>
              <CanvasPill theme={theme} tone="neutral">
                {`${t("audit.page.exemptBadge")}: ${checkingBadgeText}`}
              </CanvasPill>
            </span>
          ) : null}
          {deletionExceptionsState.status === "error" &&
          (row.auditId || row.resourceId) ? (
            <span title={labels.exceptUnknownBadgeTip}>
              <CanvasPill theme={theme} tone="warn">
                {`${t("audit.page.exemptBadge")}: ${unknownBadgeText}`}
              </CanvasPill>
            </span>
          ) : null}
        </div>
      ),
    },
    {
      h: t("audit.page.colRequest"),
      mono: true,
      r: (row) => row.requestId || "—",
    },
  ];

  const policyColumns: CanvasTableColumn<
    EvidenceRetentionPolicyRecord & Record<string, unknown>
  >[] = [
    {
      h: t("audit.page.polFamily"),
      w: 240,
      r: (policy) => (
        <div style={{ display: "grid", gap: 3 }}>
          <span style={{ fontWeight: 600, color: theme.text, fontSize: 12.5 }}>
            {formatPlatformCodeLabel(locale, policy.family)}
          </span>
          <span style={{ color: theme.textMuted, fontSize: 11.5 }}>
            {policy.description}
          </span>
        </div>
      ),
    },
    {
      h: t("audit.page.polAuthority"),
      w: 160,
      r: (policy) => formatPlatformCodeLabel(locale, policy.authorityModule),
    },
    {
      h: t("audit.page.polRetention"),
      w: 140,
      mono: true,
      r: (policy) =>
        `${policy.hotRetentionDays}d / ${
          policy.archiveRetentionDays ? `${policy.archiveRetentionDays}d` : "—"
        }`,
    },
    {
      h: t("audit.page.polDownload"),
      w: 170,
      r: (policy) =>
        policy.downloadControl?.mode === "signed_url"
          ? t("audit.page.signedTtl", {
              minutes: policy.downloadControl.ttlMinutes ?? 0,
            })
          : t("audit.page.noDownload"),
    },
    {
      h: t("audit.page.polHold"),
      r: (policy) => (
        <CanvasPill
          theme={theme}
          tone={policy.legalHold.supported ? "success" : "neutral"}
          dot
        >
          {policy.legalHold.supported
            ? t("audit.page.holdEnabled")
            : t("audit.page.holdDisabled")}
        </CanvasPill>
      ),
    },
  ];

  const governanceUnavailableParts: string[] = [];
  if (legalHoldsState.status === "error") {
    governanceUnavailableParts.push(
      `${t("audit.page.holdsTitle")}: ${legalHoldsState.error}`,
    );
  }
  if (deletionExceptionsState.status === "error") {
    governanceUnavailableParts.push(
      `${t("audit.page.exceptTitle")}: ${deletionExceptionsState.error}`,
    );
  }

  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("audit.page.title")}
        subtitle={t("audit.page.subtitle")}
        tabs={tabNodes}
        activeTab={activeTabNode}
        actions={
          <>
            <CanvasBtn
              theme={theme}
              variant="secondary"
              icon="filter"
              onClick={handleExport}
              disabled={!canExport}
            >
              {t("audit.page.exportCsv")}
            </CanvasBtn>
            <CanvasBtn
              theme={theme}
              variant="secondary"
              icon="arrow"
              onClick={() => void loadRecords()}
            >
              {loading && hasLoadedOnce
                ? t("audit.page.refreshing")
                : t("audit.page.refresh")}
            </CanvasBtn>
          </>
        }
      />

      <div style={bodyStyle}>
        {exportNotice ? (
          <div role={exportNotice.tone === "danger" ? "alert" : "status"}>
            <CanvasBanner
              theme={theme}
              tone={exportNotice.tone}
              title={
                exportNotice.tone === "danger"
                  ? t("audit.page.exportFailed")
                  : t("audit.page.exportStarted", {
                      count: exportNotice.count ?? 0,
                    })
              }
            />
          </div>
        ) : null}
        {recordsState.status === "error" ? (
          <div role="alert">
            <CanvasBanner
              theme={theme}
              tone="danger"
              title={`${getPlatformLabel(locale, "error")}: ${labels.auditUnavailableTitle}`}
              body={`${labels.auditUnavailableBody} (${recordsState.error})`}
            />
          </div>
        ) : null}
        {governanceUnavailableParts.length > 0 ? (
          <div role="alert">
            <CanvasBanner
              theme={theme}
              tone="warn"
              title={labels.governanceUnavailableBannerTitle}
              body={
                <div style={{ display: "grid", gap: 4 }}>
                  <span>
                    {isZh
                      ? "部分或全部證據治理狀態無法從權威來源取得。未知狀態不得視為無有效法定保留或無有效刪除例外。"
                      : "One or more evidence governance endpoints are unavailable. Unknown governance status must not be treated as zero or no legal hold / no deletion exception."}
                  </span>
                  <span style={{ fontFamily: theme.monoFamily, fontSize: 11.5 }}>
                    {governanceUnavailableParts.join(" · ")}
                  </span>
                </div>
              }
            />
          </div>
        ) : null}
        {policiesState.status === "error" ? (
          <div role="alert">
            <CanvasBanner
              theme={theme}
              tone="warn"
              title={labels.policiesUnavailableTitle}
              body={`${labels.policiesUnavailableBody} (${policiesState.error})`}
            />
          </div>
        ) : null}

        {activeTab === "log" ? (
          <>
            {recordsState.status === "loading" ? (
              <CanvasCard
                theme={theme}
                title={t("audit.page.title")}
                subtitle={t("audit.page.loading")}
              >
                <div style={stateStyle}>{t("audit.page.loading")}</div>
              </CanvasCard>
            ) : contextResult.isInvalid ? (
              <>
                <CanvasBanner
                  theme={theme}
                  tone="danger"
                  title={`Invalid Audit Context: ${contextResult.errorMessage}`}
                />
                <CanvasCard
                  theme={theme}
                  title={MSG_INVALID_CONTEXT_TITLE}
                  subtitle={contextResult.errorMessage}
                >
                  <div style={stateStyle}>{MSG_INVALID_CONTEXT_BODY}</div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      paddingBottom: 16,
                    }}
                  >
                    <CanvasBtn
                      theme={theme}
                      variant="secondary"
                      onClick={handleClearFilter}
                      data-testid="audit-clear-context-btn"
                    >
                      {MSG_CLEAR_FILTER}
                    </CanvasBtn>
                  </div>
                </CanvasCard>
              </>
            ) : recordsState.status === "error" ? (
              <CanvasCard
                theme={theme}
                title={`${t("audit.page.tabLog")} · ${unavailableShort}`}
                subtitle={recordsState.error}
              >
                <CanvasBanner
                  theme={theme}
                  tone="danger"
                  title={labels.auditUnavailableTitle}
                  body={labels.auditUnavailableBody}
                />
              </CanvasCard>
            ) : contextResult.isNoMatch ? (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "10px 14px",
                    background: theme.bgRaised,
                    borderRadius: 6,
                    border: `1px solid ${theme.border}`,
                  }}
                >
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 8 }}
                  >
                    <CanvasPill theme={theme} tone="accent">
                      {MSG_ACTIVE_CONTEXT}
                    </CanvasPill>
                    <span
                      style={{
                        fontFamily: theme.monoFamily,
                        fontSize: 12,
                        color: theme.text,
                      }}
                    >
                      {contextResult.contextSummary}
                    </span>
                  </div>
                  <CanvasBtn
                    theme={theme}
                    variant="secondary"
                    onClick={handleClearFilter}
                    data-testid="audit-clear-context-btn"
                  >
                    {MSG_CLEAR_FILTER}
                  </CanvasBtn>
                </div>
                <CanvasCard
                  theme={theme}
                  title={MSG_NO_MATCH_TITLE}
                  subtitle={contextResult.contextSummary}
                >
                  <div style={stateStyle}>
                    {`${MSG_NO_MATCH_PREFIX} (${contextResult.contextSummary}).`}
                  </div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      paddingBottom: 16,
                    }}
                  >
                    <CanvasBtn
                      theme={theme}
                      variant="secondary"
                      onClick={handleClearFilter}
                    >
                      {MSG_CLEAR_FILTER}
                    </CanvasBtn>
                  </div>
                </CanvasCard>
              </>
            ) : (
              <>
                {contextResult.isContextActive ? (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "10px 14px",
                      background: theme.bgRaised,
                      borderRadius: 6,
                      border: `1px solid ${theme.border}`,
                    }}
                  >
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 8 }}
                    >
                      <CanvasPill theme={theme} tone="accent">
                        {MSG_ACTIVE_CONTEXT}
                      </CanvasPill>
                      <span
                        style={{
                          fontFamily: theme.monoFamily,
                          fontSize: 12,
                          color: theme.text,
                        }}
                      >
                        {contextResult.contextSummary}
                      </span>
                    </div>
                    <CanvasBtn
                      theme={theme}
                      variant="secondary"
                      onClick={handleClearFilter}
                      data-testid="audit-clear-context-btn"
                    >
                      {MSG_CLEAR_FILTER}
                    </CanvasBtn>
                  </div>
                ) : null}

                <div style={pillRowStyle}>
                  <button
                    type="button"
                    style={pillButtonStyle}
                    onClick={() => setFilterModule("")}
                  >
                    <CanvasPill
                      theme={theme}
                      tone={filterModule ? "neutral" : "accent"}
                      dot
                    >
                      {t("audit.page.all")}{" "}
                      {contextCandidates.length.toLocaleString()}
                    </CanvasPill>
                  </button>
                  {moduleCounts.map(([moduleName, count]) => (
                    <button
                      key={moduleName}
                      type="button"
                      style={pillButtonStyle}
                      onClick={() =>
                        setFilterModule((current) =>
                          current === moduleName ? "" : moduleName,
                        )
                      }
                    >
                      <CanvasPill
                        theme={theme}
                        tone={
                          filterModule === moduleName ? "accent" : "neutral"
                        }
                        dot
                      >
                        {formatPlatformCodeLabel(locale, moduleName)} {count}
                      </CanvasPill>
                    </button>
                  ))}
                </div>

                <CanvasCard
                  theme={theme}
                  padding={0}
                  style={{ overflow: "hidden" }}
                >
                  {rows.length === 0 ? (
                    <div style={stateStyle}>{t("audit.page.emptyLog")}</div>
                  ) : (
                    <CanvasTable<AuditTableRow>
                      theme={theme}
                      columns={auditColumns}
                      rows={rows}
                    />
                  )}
                </CanvasCard>
              </>
            )}

            <div style={summaryGridStyle}>
              <CanvasCard
                theme={theme}
                title={
                  legalHoldsState.status === "ready"
                    ? `${t("audit.page.holdsTitle")} · ${activeLegalHolds.length}`
                    : legalHoldsState.status === "loading"
                      ? `${t("audit.page.holdsTitle")} · ${loadingShort}`
                      : `${t("audit.page.holdsTitle")} · ${unavailableShort}`
                }
              >
                {legalHoldsState.status === "error" ? (
                  <CanvasBanner
                    theme={theme}
                    tone="warn"
                    title={unavailableShort}
                    body={`${labels.holdUnknownNotice} (${legalHoldsState.error})`}
                  />
                ) : legalHoldsState.status === "loading" ? (
                  <div style={stateStyle}>{labels.holdLoadingNotice}</div>
                ) : activeLegalHolds.length === 0 ? (
                  <div style={stateStyle}>{t("audit.page.emptyHold")}</div>
                ) : (
                  <CanvasDL
                    theme={theme}
                    cols={1}
                    items={(() => {
                      const hold = activeLegalHolds[0]!;
                      return [
                        {
                          k: t("audit.page.holdResource"),
                          v: `${formatPlatformCodeLabel(locale, hold.family)} · ${hold.subjectId}`,
                          mono: true,
                        },
                        {
                          k: t("audit.page.holdCase"),
                          v: hold.caseNumber,
                          mono: true,
                        },
                        {
                          k: t("audit.page.holdPlacedBy"),
                          v: hold.placedByActorId,
                        },
                        {
                          k: t("audit.page.holdPlacedAt"),
                          v: formatDateTime(hold.placedAt),
                          mono: true,
                        },
                        {
                          k: t("audit.page.holdReason"),
                          v:
                            hold.reasonNote ||
                            formatPlatformCodeLabel(locale, hold.reasonCode),
                        },
                      ];
                    })()}
                  />
                )}
              </CanvasCard>

              <CanvasCard
                theme={theme}
                title={
                  deletionExceptionsState.status === "ready"
                    ? `${t("audit.page.exceptTitle")} · ${activeDeletionExceptions.length}`
                    : deletionExceptionsState.status === "loading"
                      ? `${t("audit.page.exceptTitle")} · ${loadingShort}`
                      : `${t("audit.page.exceptTitle")} · ${unavailableShort}`
                }
              >
                {deletionExceptionsState.status === "error" ? (
                  <CanvasBanner
                    theme={theme}
                    tone="warn"
                    title={unavailableShort}
                    body={`${labels.exceptUnknownNotice} (${deletionExceptionsState.error})`}
                  />
                ) : deletionExceptionsState.status === "loading" ? (
                  <div style={stateStyle}>{labels.exceptLoadingNotice}</div>
                ) : activeDeletionExceptions.length === 0 ? (
                  <div style={stateStyle}>{t("audit.page.emptyExcept")}</div>
                ) : (
                  <CanvasDL
                    theme={theme}
                    cols={1}
                    items={(() => {
                      const exception = activeDeletionExceptions[0]!;
                      return [
                        {
                          k: t("audit.page.holdResource"),
                          v: `${exception.sourceResourceType} · ${exception.sourceResourceId}`,
                          mono: true,
                        },
                        {
                          k: t("audit.page.exExpires"),
                          v: formatDateTime(exception.expiresAt),
                          mono: true,
                        },
                        {
                          k: t("audit.page.exReason"),
                          v:
                            exception.reasonNote ||
                            formatPlatformCodeLabel(
                              locale,
                              exception.reasonCode,
                            ),
                        },
                        {
                          k: t("audit.page.reasonCode"),
                          v: exception.reasonCode,
                          mono: true,
                        },
                      ];
                    })()}
                  />
                )}
              </CanvasCard>
            </div>
          </>
        ) : activeTab === "policy" ? (
          <CanvasCard theme={theme} padding={0} style={{ overflow: "hidden" }}>
            {policiesState.status === "loading" ? (
              <div style={stateStyle}>{labels.policiesLoadingNotice}</div>
            ) : policiesState.status === "error" ? (
              <div style={{ padding: 16 }}>
                <CanvasBanner
                  theme={theme}
                  tone="warn"
                  title={labels.policiesUnavailableTitle}
                  body={`${labels.policiesUnavailableBody} (${policiesState.error})`}
                />
              </div>
            ) : policies.length === 0 ? (
              <div style={stateStyle}>{t("audit.page.emptyPolicy")}</div>
            ) : (
              <CanvasTable
                theme={theme}
                columns={policyColumns}
                rows={
                  policies as (EvidenceRetentionPolicyRecord &
                    Record<string, unknown>)[]
                }
              />
            )}
          </CanvasCard>
        ) : activeTab === "hold" ? (
          <div style={summaryGridStyle}>
            {legalHoldsState.status === "loading" ? (
              <CanvasCard
                theme={theme}
                title={`${t("audit.page.holdsTitle")} · ${loadingShort}`}
              >
                <div style={stateStyle}>{labels.holdLoadingNotice}</div>
              </CanvasCard>
            ) : legalHoldsState.status === "error" ? (
              <CanvasCard
                theme={theme}
                title={`${t("audit.page.holdsTitle")} · ${unavailableShort}`}
              >
                <CanvasBanner
                  theme={theme}
                  tone="warn"
                  title={unavailableShort}
                  body={`${labels.holdUnknownNotice} (${legalHoldsState.error})`}
                />
              </CanvasCard>
            ) : activeLegalHolds.length === 0 ? (
              <CanvasCard theme={theme} title={t("audit.page.holdsTitle")}>
                <div style={stateStyle}>{t("audit.page.emptyHold")}</div>
              </CanvasCard>
            ) : (
              activeLegalHolds.map((hold) => (
                <CanvasCard
                  key={hold.holdId}
                  theme={theme}
                  title={hold.caseNumber}
                  subtitle={formatPlatformCodeLabel(locale, hold.family)}
                >
                  <CanvasDL
                    theme={theme}
                    cols={1}
                    items={[
                      {
                        k: t("audit.page.holdResource"),
                        v: hold.subjectId,
                        mono: true,
                      },
                      {
                        k: t("audit.page.holdPlacedBy"),
                        v: hold.placedByActorId,
                      },
                      {
                        k: t("audit.page.holdPlacedAt"),
                        v: formatDateTime(hold.placedAt),
                        mono: true,
                      },
                      {
                        k: t("audit.page.holdReason"),
                        v:
                          hold.reasonNote ||
                          formatPlatformCodeLabel(locale, hold.reasonCode),
                      },
                    ]}
                  />
                </CanvasCard>
              ))
            )}
          </div>
        ) : (
          <div style={summaryGridStyle}>
            {deletionExceptionsState.status === "loading" ? (
              <CanvasCard
                theme={theme}
                title={`${t("audit.page.exceptTitle")} · ${loadingShort}`}
              >
                <div style={stateStyle}>{labels.exceptLoadingNotice}</div>
              </CanvasCard>
            ) : deletionExceptionsState.status === "error" ? (
              <CanvasCard
                theme={theme}
                title={`${t("audit.page.exceptTitle")} · ${unavailableShort}`}
              >
                <CanvasBanner
                  theme={theme}
                  tone="warn"
                  title={unavailableShort}
                  body={`${labels.exceptUnknownNotice} (${deletionExceptionsState.error})`}
                />
              </CanvasCard>
            ) : activeDeletionExceptions.length === 0 ? (
              <CanvasCard theme={theme} title={t("audit.page.exceptTitle")}>
                <div style={stateStyle}>{t("audit.page.emptyExcept")}</div>
              </CanvasCard>
            ) : (
              activeDeletionExceptions.map((exception) => (
                <CanvasCard
                  key={exception.exceptionId}
                  theme={theme}
                  title={`${exception.sourceResourceType} · ${exception.sourceResourceId}`}
                  subtitle={formatPlatformCodeLabel(locale, exception.family)}
                >
                  <CanvasDL
                    theme={theme}
                    cols={1}
                    items={[
                      {
                        k: t("audit.page.exExpires"),
                        v: formatDateTime(exception.expiresAt),
                        mono: true,
                      },
                      {
                        k: t("audit.page.exReason"),
                        v:
                          exception.reasonNote ||
                          formatPlatformCodeLabel(locale, exception.reasonCode),
                      },
                      {
                        k: t("audit.page.reasonCode"),
                        v: exception.reasonCode,
                        mono: true,
                      },
                    ]}
                  />
                </CanvasCard>
              ))
            )}
          </div>
        )}
      </div>
    </>
  );
}

export default function AuditPage() {
  return (
    <Suspense fallback={null}>
      <AuditPageContent />
    </Suspense>
  );
}
