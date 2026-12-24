"use client";

import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type CSSProperties,
  type FormEvent,
} from "react";
import { formatDateTime, usePlatformAdminClient } from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
import { useBreakGlass } from "@/components/break-glass-context";
import { ApiClientError } from "@drts/api-client";
import { createPlatformAdminIamClient } from "@/lib/platform-admin-iam-client";
import { formatPlatformCodeLabel } from "@/lib/localized-labels";
import type { Locale } from "@/lib/translations";
import {
  getSessionGovernanceCopy,
  getBreakGlassCopy,
  getStepUpCopy,
} from "./translations";
import type {
  AccessReviewCampaignRecord,
  AccessReviewEvidenceRecord,
  AccessReviewItemRecord,
  AccessReviewRemediationBlockReason,
  BreakGlassGrantRecord,
  MaskedSessionSummary,
  PlatformAdminUserRecord,
  PlatformAdminUserRole,
  PrivilegedRoleApprovalRequestRecord,
} from "@drts/contracts";
import {
  CanvasBanner,
  CanvasBtn,
  CanvasCard,
  CanvasField,
  CanvasPill,
  CanvasTable,
  buildCanvasTheme,
  type CanvasTableColumn,
  type CanvasTone,
} from "@drts/ui-web";

const theme = buildCanvasTheme({ surface: "platform", density: "compact" });

const controlStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  borderRadius: 7,
  border: `1px solid ${theme.border}`,
  background: theme.bgRaised,
  color: theme.text,
  fontFamily: theme.fontFamily,
  fontSize: 12.5,
  padding: "8px 10px",
  outline: "none",
};

const overlayStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(2, 6, 23, 0.62)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 24,
  zIndex: 70,
};

const drawerStyle: CSSProperties = {
  position: "fixed",
  top: 0,
  right: 0,
  bottom: 0,
  width: "min(640px, 90vw)",
  background: theme.bg,
  borderLeft: `1px solid ${theme.border}`,
  boxShadow: "-12px 0 32px rgba(2, 6, 23, 0.35)",
  display: "flex",
  flexDirection: "column",
  zIndex: 80,
  overflowY: "auto",
};

const modalStyle: CSSProperties = {
  width: "min(560px, 100%)",
  maxHeight: "calc(100vh - 48px)",
  overflowY: "auto",
  background: theme.bg,
  border: `1px solid ${theme.border}`,
  borderRadius: 12,
  boxShadow: "0 24px 64px rgba(2, 6, 23, 0.45)",
};

const headerStyle: CSSProperties = {
  padding: "16px 20px",
  borderBottom: `1px solid ${theme.border}`,
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: 14.5,
  fontWeight: 700,
  color: theme.text,
};

const bodyStyle: CSSProperties = {
  padding: 20,
  display: "flex",
  flexDirection: "column",
  gap: 16,
};

const footerStyle: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: 8,
  padding: "14px 20px",
  borderTop: `1px solid ${theme.border}`,
};

function statusTone(status: string): CanvasTone {
  if (status === "active" || status === "certified" || status === "approved")
    return "success";
  if (status === "invited" || status === "pending" || status === "requested")
    return "warn";
  if (
    status === "suspended" ||
    status === "revoked" ||
    status === "removed" ||
    status === "overdue"
  )
    return "danger";
  return "neutral";
}

// ── 1. User Detail & Session Inventory Drawer ─────────────────────────────────

function isSessionAccessDenied(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("statusCode" in error && typeof error.statusCode === "number") {
      return error.statusCode === 403;
    }
    if ("code" in error && typeof error.code === "string") {
      return (
        error.code === "AUTH_SCOPE_DENIED" || error.code === "AUTH_REALM_DENIED"
      );
    }
  }
  // Older callers can expose only a message. Match an explicit status/code
  // prefix; UUIDs and other response-body text are not authorization evidence.
  return (
    error instanceof Error &&
    /^(?:API error 403(?=:|$)|(?:HTTP )?403(?: Forbidden)?(?=[:\s]|$)|AUTH_(?:SCOPE|REALM)_DENIED(?=[:\s]|$))/.test(
      error.message,
    )
  );
}

export function UserDetailDrawer({
  user,
  onClose,
}: {
  user: PlatformAdminUserRecord;
  onClose: () => void;
}) {
  const rawClient = usePlatformAdminClient();
  const iamClient = useMemo(
    () => createPlatformAdminIamClient(rawClient),
    [rawClient],
  );
  const { t, locale } = useTranslation();
  const copy = useMemo(() => getSessionGovernanceCopy(locale), [locale]);

  const [sessions, setSessions] = useState<MaskedSessionSummary[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [revokingSid, setRevokingSid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    setError(null);
    try {
      const result = await iamClient.listSessions({
        actorId: user.userId,
        includeRevoked: true,
      });
      setSessions(result ?? []);
    } catch (e: unknown) {
      const is403 = isSessionAccessDenied(e);
      const message = is403
        ? copy.sessionsReadDenied
        : e instanceof Error
          ? e.message
          : copy.loadFailed;
      setError(message);
    } finally {
      setLoadingSessions(false);
    }
  }, [iamClient, user.userId, copy]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  const handleRevoke = async (sid: string) => {
    setRevokingSid(sid);
    setError(null);
    try {
      await iamClient.revokeSession(sid, {
        reason: "admin_manual_revoke",
        isCompromised: true,
      });
      await loadSessions();
    } catch (e: unknown) {
      const is403 = isSessionAccessDenied(e);
      const message = is403
        ? copy.sessionsWriteDenied
        : e instanceof Error
          ? e.message
          : copy.revokeFailed;
      setError(message);
    } finally {
      setRevokingSid(null);
    }
  };

  const sessionCols: CanvasTableColumn<
    MaskedSessionSummary & Record<string, unknown>
  >[] = [
    { h: "SESSION ID", k: "sessionId", w: 140, mono: true },
    {
      h: "STATUS",
      w: 100,
      r: (r) => (
        <CanvasPill theme={theme} tone={statusTone(r.status)} dot>
          {r.status}
        </CanvasPill>
      ),
    },
    {
      h: "AUTH TIME",
      w: 150,
      mono: true,
      r: (r) => formatDateTime(r.authTime),
    },
    {
      h: "EXPIRES AT",
      w: 150,
      mono: true,
      r: (r) => formatDateTime(r.absoluteExpiresAt),
    },
    {
      h: "ACTIONS",
      w: 120,
      r: (r) =>
        r.status === "active" ? (
          <CanvasBtn
            theme={theme}
            size="xs"
            variant="secondary"
            danger
            disabled={revokingSid === r.sessionId}
            onClick={() => void handleRevoke(r.sessionId)}
          >
            {revokingSid === r.sessionId ? "Revoking…" : "Revoke"}
          </CanvasBtn>
        ) : (
          <span style={{ fontSize: 11, color: theme.textDim }}>Revoked</span>
        ),
    },
  ];

  return (
    <div style={drawerStyle} role="dialog" aria-modal="true">
      <div style={headerStyle}>
        <div>
          <h2 style={titleStyle}>{user.displayName}</h2>
          <div
            style={{
              fontSize: 11.5,
              color: theme.textMuted,
              fontFamily: theme.monoFamily,
              marginTop: 2,
            }}
          >
            {user.email} · {user.userId}
          </div>
        </div>
        <CanvasBtn theme={theme} variant="ghost" onClick={onClose}>
          ✕
        </CanvasBtn>
      </div>

      <div style={bodyStyle}>
        {error ? (
          <CanvasBanner theme={theme} tone="danger" icon="warn" title={error} />
        ) : null}

        <CanvasCard
          theme={theme}
          title={t("users.governance.detail.accountTitle")}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 12,
              fontSize: 12.5,
            }}
          >
            <div>
              <span style={{ color: theme.textMuted }}>
                {t("users.governance.detail.roleBindingLabel")}
              </span>{" "}
              <CanvasPill theme={theme} tone="info">
                {user.roleCode}
              </CanvasPill>
            </div>
            <div>
              <span style={{ color: theme.textMuted }}>Status:</span>{" "}
              <CanvasPill theme={theme} tone={statusTone(user.status)} dot>
                {user.status}
              </CanvasPill>
            </div>
            <div>
              <span style={{ color: theme.textMuted }}>Updated:</span>{" "}
              <span style={{ fontFamily: theme.monoFamily }}>
                {formatDateTime(user.updatedAt)}
              </span>
            </div>
            <div>
              <span style={{ color: theme.textMuted }}>
                {t("users.governance.detail.mfaStatusLabel")}
              </span>{" "}
              <CanvasPill theme={theme} tone="success" dot>
                AAL2 Enforced
              </CanvasPill>
            </div>
          </div>
        </CanvasCard>

        <CanvasCard
          theme={theme}
          title={t("users.governance.detail.sessionsTitle")}
          subtitle="Durable server-authoritative session inventory"
          actions={
            <CanvasBtn
              theme={theme}
              size="xs"
              variant="secondary"
              onClick={() => void loadSessions()}
            >
              Refresh
            </CanvasBtn>
          }
        >
          {loadingSessions ? (
            <div
              style={{
                padding: 16,
                textAlign: "center",
                color: theme.textMuted,
              }}
            >
              {t("users.governance.detail.sessionsLoading")}
            </div>
          ) : error ? (
            <div style={{ padding: 16 }}>
              <CanvasBanner
                theme={theme}
                tone="danger"
                icon="warn"
                title={error}
              />
            </div>
          ) : sessions.length === 0 ? (
            <div
              style={{
                padding: 16,
                textAlign: "center",
                color: theme.textMuted,
              }}
            >
              {t("users.governance.detail.sessionsEmpty")}
            </div>
          ) : (
            <CanvasTable
              theme={theme}
              columns={sessionCols}
              rows={sessions.map((s) => ({ ...s }))}
            />
          )}
        </CanvasCard>
      </div>
    </div>
  );
}

// ── 2. Privileged Role Request & Approval Panel ───────────────────────────────

export function RoleApprovalPanel() {
  const rawClient = usePlatformAdminClient();
  const iamClient = useMemo(
    () => createPlatformAdminIamClient(rawClient),
    [rawClient],
  );
  const { t, locale } = useTranslation();
  const stepUpCopy = useMemo(() => getStepUpCopy(locale), [locale]);

  const [requests, setRequests] = useState<
    PrivilegedRoleApprovalRequestRecord[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);

  // Create form state
  const [targetUserId, setTargetUserId] = useState("");
  const [requestedRoleCode, setRequestedRoleCode] =
    useState<PlatformAdminUserRole>("superadmin");
  const [justification, setJustification] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Approval modal state
  const [selectedReq, setSelectedReq] =
    useState<PrivilegedRoleApprovalRequestRecord | null>(null);
  const [actionReason, setActionReason] = useState("");
  const [acting, setActing] = useState(false);

  // Added SoD state
  const [sodError, setSodError] = useState<string | null>(null);

  const loadRequests = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await iamClient.listPrivilegedRoleRequests();
      setRequests(items ?? []);
    } catch (e: unknown) {
      setError(
        e instanceof Error
          ? e.message
          : "Failed to load privileged role requests",
      );
    } finally {
      setLoading(false);
    }
  }, [iamClient]);

  useEffect(() => {
    void loadRequests();
  }, [loadRequests]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await iamClient.createPrivilegedRoleRequest({
        targetUserId: targetUserId.trim(),
        roleCode: requestedRoleCode,
        reason: justification.trim(),
        mutation: {
          reasonCode: "PRIVILEGED_ROLE_REQUEST",
          expectedVersion: 1,
        },
      });
      setShowCreateModal(false);
      setTargetUserId("");
      setJustification("");
      await loadRequests();
    } catch (err: unknown) {
      if (err instanceof ApiClientError && err.code === "IAM_SOD_VIOLATION") {
        setError(
          "職責分離衝突 · 核准已被系統阻擋: " +
            (err.apiMessage || "無例外理由放行。需先卸除不相容角色。"),
        );
      } else {
        setError(
          err instanceof Error ? err.message : "Failed to create role request",
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async () => {
    if (!selectedReq) return;
    setActing(true);
    setError(null);
    setSodError(null);
    try {
      await iamClient.approvePrivilegedRoleRequest(selectedReq.requestId, {
        approvalRequestId: selectedReq.requestId,
        mutation: {
          reasonCode: actionReason.trim() || "PRIVILEGED_ROLE_APPROVED",
          expectedVersion: selectedReq.version ?? 1,
        },
      });
      setSelectedReq(null);
      setActionReason("");
      await loadRequests();
    } catch (err: unknown) {
      if (err instanceof ApiClientError) {
        if (
          err.code === "IAM_STEP_UP_REQUIRED" ||
          err.code === "MFA_REQUIRED"
        ) {
          setError(
            "登入逾時 (IAM_STEP_UP_REQUIRED)，請重新登入 (Fresh MFA) 後再試。",
          );
        } else if (
          err.statusCode === 409 ||
          err.code === "IAM_CONCURRENCY_CONFLICT"
        ) {
          await loadRequests();
          setSelectedReq(null);
          setError("資料版本衝突，已自動重載。請重新選擇該申請。");
        } else if (err.code === "IAM_SOD_VIOLATION") {
          setSodError(
            err.apiMessage || "SoD Violation: Incompatible role pairs.",
          );
        } else {
          setError(err.message);
        }
      } else {
        setError(err instanceof Error ? err.message : "Role approval failed");
      }
    } finally {
      setActing(false);
    }
  };

  const handleReject = async () => {
    if (!selectedReq) return;
    setActing(true);
    setError(null);
    try {
      await iamClient.rejectPrivilegedRoleRequest(selectedReq.requestId, {
        approvalRequestId: selectedReq.requestId,
        reason: actionReason.trim() || "PRIVILEGED_ROLE_REJECTED",
        mutation: {
          reasonCode: "PRIVILEGED_ROLE_REJECTED",
          expectedVersion: selectedReq.version ?? 1,
        },
      });
      setSelectedReq(null);
      setActionReason("");
      await loadRequests();
    } catch (err: unknown) {
      if (err instanceof ApiClientError) {
        if (
          err.code === "IAM_STEP_UP_REQUIRED" ||
          err.code === "MFA_REQUIRED"
        ) {
          setError(
            "登入逾時 (IAM_STEP_UP_REQUIRED)，請重新登入 (Fresh MFA) 後再試。",
          );
        } else if (
          err.statusCode === 409 ||
          err.code === "IAM_CONCURRENCY_CONFLICT"
        ) {
          await loadRequests();
          setSelectedReq(null);
          setError("資料版本衝突，已自動重載。請重新選擇該申請。");
        } else {
          setError(err.message);
        }
      } else {
        setError(err instanceof Error ? err.message : "Role rejection failed");
      }
    } finally {
      setActing(false);
    }
  };

  const reqCols: CanvasTableColumn<
    PrivilegedRoleApprovalRequestRecord & Record<string, unknown>
  >[] = [
    { h: "REQUEST ID", k: "requestId", w: 140, mono: true },
    { h: "TARGET USER", k: "targetUserId", w: 180, mono: true },
    {
      h: "ROLE DIFF (BEFORE ➔ AFTER)",
      w: 220,
      r: (r) => (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
          }}
        >
          <CanvasPill theme={theme} tone="neutral">
            {r.previousRoleCode || "none"}
          </CanvasPill>
          <span style={{ color: theme.accent }}>➔</span>
          <CanvasPill theme={theme} tone="info">
            {r.requestedRoleCode}
          </CanvasPill>
        </div>
      ),
    },
    {
      h: "STATUS",
      w: 110,
      r: (r) => (
        <CanvasPill theme={theme} tone={statusTone(r.status)} dot>
          {r.status}
        </CanvasPill>
      ),
    },
    {
      h: "ACTIONS",
      w: 160,
      r: (r) => (
        <div style={{ display: "flex", gap: 4 }}>
          {r.status === "pending" ? (
            <CanvasBtn
              theme={theme}
              size="xs"
              variant="primary"
              onClick={() => {
                setSelectedReq(r);
                setSodError(null);
                setError(null);
                setActionReason("");
              }}
            >
              {t("users.governance.roleApproval.reviewStepUp")}
            </CanvasBtn>
          ) : (
            <CanvasBtn
              theme={theme}
              size="xs"
              variant="secondary"
              onClick={() => {
                setSelectedReq(r);
                setSodError(null);
                setError(null);
                setActionReason("");
              }}
            >
              {t("users.governance.roleApproval.viewDetail")}
            </CanvasBtn>
          )}
        </div>
      ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {error ? (
        <CanvasBanner theme={theme} tone="danger" icon="warn" title={error} />
      ) : null}

      <CanvasCard
        theme={theme}
        title={t("users.governance.roleApproval.title")}
        subtitle="Two-person approval and Separation of Duties enforcement for elevated workforce roles"
        actions={
          <>
            <CanvasBtn
              theme={theme}
              icon="arrow"
              variant="secondary"
              onClick={() => void loadRequests()}
            >
              Refresh
            </CanvasBtn>
            <CanvasBtn
              theme={theme}
              icon="plus"
              variant="primary"
              onClick={() => setShowCreateModal(true)}
            >
              {t("users.governance.roleApproval.requestButton")}
            </CanvasBtn>
          </>
        }
      >
        {loading ? (
          <div
            style={{ padding: 24, textAlign: "center", color: theme.textMuted }}
          >
            {t("users.governance.roleApproval.loading")}
          </div>
        ) : requests.length === 0 ? (
          <div
            style={{ padding: 24, textAlign: "center", color: theme.textMuted }}
          >
            {t("users.governance.roleApproval.empty")}
          </div>
        ) : (
          <CanvasTable
            theme={theme}
            columns={reqCols}
            rows={requests.map((r) => ({ ...r }))}
          />
        )}
      </CanvasCard>

      {/* Create Request Modal */}
      {showCreateModal ? (
        <div style={overlayStyle} role="dialog" aria-modal="true">
          <div style={modalStyle}>
            <div style={headerStyle}>
              <h2 style={titleStyle}>
                {t("users.governance.roleApproval.modalTitle")}
              </h2>
              <CanvasBtn
                theme={theme}
                variant="ghost"
                onClick={() => setShowCreateModal(false)}
              >
                ✕
              </CanvasBtn>
            </div>
            <form onSubmit={handleCreate}>
              <div style={bodyStyle}>
                <CanvasField theme={theme} label="Target User ID" required>
                  <input
                    type="text"
                    required
                    value={targetUserId}
                    onChange={(e) => setTargetUserId(e.target.value)}
                    placeholder="e.g. user_pa_super_01"
                    style={controlStyle}
                  />
                </CanvasField>

                <CanvasField theme={theme} label="Requested Role" required>
                  <select
                    value={requestedRoleCode}
                    onChange={(e) =>
                      setRequestedRoleCode(
                        e.target.value as PlatformAdminUserRole,
                      )
                    }
                    style={controlStyle}
                  >
                    <option value="superadmin">
                      {t("users.governance.roleApproval.roleSuperadmin")}
                    </option>
                    <option value="admin">
                      {t("users.governance.roleApproval.roleAdmin")}
                    </option>
                    <option value="operator">
                      {t("users.governance.roleApproval.roleOperator")}
                    </option>
                  </select>
                </CanvasField>

                <CanvasField
                  theme={theme}
                  label="Justification & Business Reason"
                  required
                >
                  <textarea
                    required
                    rows={3}
                    value={justification}
                    onChange={(e) => setJustification(e.target.value)}
                    placeholder={t(
                      "users.governance.roleApproval.justificationPlaceholder",
                    )}
                    style={{ ...controlStyle, resize: "vertical" }}
                  />
                </CanvasField>
              </div>

              <div style={footerStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="secondary"
                  onClick={() => setShowCreateModal(false)}
                >
                  Cancel
                </CanvasBtn>
                <button
                  type="submit"
                  disabled={submitting}
                  style={{
                    background: theme.accent,
                    color: "#fff",
                    border: `1px solid ${theme.accent}`,
                    borderRadius: 7,
                    padding: "8px 14px",
                    fontWeight: 600,
                    cursor: submitting ? "not-allowed" : "pointer",
                  }}
                >
                  {submitting ? "Submitting…" : "Submit Request"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Review Modal */}
      {selectedReq ? (
        <div style={overlayStyle} role="dialog" aria-modal="true">
          <div style={modalStyle}>
            <div style={headerStyle}>
              <h2 style={titleStyle}>
                {t("users.governance.roleApproval.reviewModalTitle")}{" "}
                {selectedReq.requestId}
              </h2>
              <CanvasBtn
                theme={theme}
                variant="ghost"
                onClick={() => setSelectedReq(null)}
              >
                ✕
              </CanvasBtn>
            </div>
            <div style={bodyStyle}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 12,
                  fontSize: 12.5,
                }}
              >
                <div>
                  <span style={{ color: theme.textMuted }}>Target:</span>{" "}
                  {selectedReq.targetUserId}
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>Requester:</span>{" "}
                  {selectedReq.requesterPrincipalId}
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>Elevation:</span>{" "}
                  {selectedReq.previousRoleCode || "none"} ➔{" "}
                  {selectedReq.requestedRoleCode}
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>Status:</span>{" "}
                  <CanvasPill
                    theme={theme}
                    tone={statusTone(selectedReq.status)}
                    dot
                  >
                    {selectedReq.status}
                  </CanvasPill>
                </div>
              </div>

              {sodError ? (
                <CanvasBanner
                  theme={theme}
                  tone="danger"
                  icon="lock"
                  title={stepUpCopy.sodViolationTitle}
                  body={
                    sodError +
                    " 後端 checkSodPolicy 回 403 IAM_SOD_VIOLATION；無例外理由放行。需先卸除衝突角色或改申請其他角色。"
                  }
                />
              ) : null}

              <CanvasField
                theme={theme}
                label="Approval / Rejection Reason"
                required
              >
                <textarea
                  rows={3}
                  value={actionReason}
                  onChange={(e) => setActionReason(e.target.value)}
                  placeholder={t(
                    "users.governance.roleApproval.reasonPlaceholder",
                  )}
                  style={{ ...controlStyle, resize: "vertical" }}
                />
              </CanvasField>
            </div>

            <div style={footerStyle}>
              <CanvasBtn
                theme={theme}
                variant="secondary"
                onClick={() => setSelectedReq(null)}
              >
                Close
              </CanvasBtn>
              {selectedReq.status === "pending" ? (
                <>
                  <CanvasBtn
                    theme={theme}
                    variant="secondary"
                    danger
                    disabled={acting}
                    onClick={() => void handleReject()}
                  >
                    {acting ? "Rejecting…" : "Reject Request"}
                  </CanvasBtn>
                  <CanvasBtn
                    theme={theme}
                    variant="primary"
                    disabled={acting || !!sodError}
                    onClick={() => void handleApprove()}
                  >
                    {acting ? "Approving…" : "Approve & Grant Role"}
                  </CanvasBtn>
                </>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ── 3. Access Reviews Surface Panel ───────────────────────────────────────────

type ReviewDecision = "certify" | "reduce" | "remove";

const accessReviewCopy = {
  en: {
    panel: {
      campaignsSubtitle:
        "Certify, reduce, or remove privileged role bindings before overdue policy auto-revokes access",
      campaignId: "CAMPAIGN ID",
      title: "TITLE",
      realm: "REALM",
      realms: {
        platform: "platform",
        tenant: "tenant",
        partner: "partner",
        operations: "operations",
      },
      reviewer: "REVIEWER",
      deadline: "DEADLINE",
      campaignStatuses: {
        draft: "Draft",
        active: "Active",
        completed: "Completed",
        overdue: "Overdue",
        cancelled: "Cancelled",
      } as Record<string, string>,
      evidenceSubtitle:
        "Audit trail for certified, reduced, or remediated access decisions",
      evidenceId: "EVIDENCE ID",
      actor: "ACTOR",
      target: "TARGET",
      reasonCode: "REASON CODE",
      loggedAt: "LOGGED AT",
      decisions: {
        certify: "Keep",
        reduce: "Reduce",
        remove: "Remove",
        revoke: "Remove",
        defer: "Defer",
        auto_revoke_overdue: "Removed automatically (overdue)",
      } as Record<string, string>,
      titleField: "Campaign Title",
      realmField: "Realm",
      reviewerField: "Reviewer Principal ID",
      reviewerExample: "e.g. user_pa_compliance_lead",
      deadlineField: "Deadline Date",
      create: "Create Campaign",
      creating: "Creating…",
      loadFailed: "Failed to load access reviews",
      createFailed: "Failed to create access review campaign",
      sweepFailed: "Overdue sweep failed",
    },
    actionsHeader: "ACTIONS",
    openItems: "Review accounts",
    drawerTitle: "Accounts under review",
    loading: "Loading accounts…",
    empty: "This campaign lists no accounts.",
    loadFailed: "The accounts could not be loaded. Try again.",
    close: "Close",
    account: "ACCOUNT",
    role: "ROLE",
    status: "STATUS",
    decision: "DECISION",
    becomes: "now",
    decide: { certify: "Keep", reduce: "Reduce", remove: "Remove" },
    confirmTitle: {
      certify: "Keep this role",
      reduce: "Reduce this role",
      remove: "Remove this role",
    },
    effect: {
      certify: "The role stays as it is. The person stays signed in.",
      reduce:
        "The current role ends now and the new role takes its place. The person is signed out and has the new role at the next sign-in.",
      remove:
        "Only this role ends now; other roles of the account stay. The person is signed out.",
      removeMember:
        "This account has no role. Its membership is disabled and the person is signed out.",
    },
    newRole: "New role",
    chooseRole: "Choose the new role",
    newRoleHint:
      "Only roles of the same realm with fewer permissions are listed.",
    note: "Reason (kept in the audit evidence)",
    confirm: "Confirm",
    saving: "Saving…",
    cancel: "Cancel",
    done: {
      certify: "Role kept.",
      reduce: "Role reduced. The person has been signed out.",
      remove: "Role removed. The person has been signed out.",
    },
    reduceBlocked: "Cannot reduce:",
    removeBlocked: "Cannot remove:",
    changeBlocked: "Cannot change:",
    blocked: {
      already_remediated: "this item has already been removed or reduced.",
      environment_managed:
        "this service account's role is set in the environment configuration. Change it there.",
      role_changed:
        "the account's role changed after this review was created. Start a new review.",
      role_ended: "the role has already ended.",
      no_role_binding: "the account has no role to reduce.",
      no_lower_role: "there is no role with fewer permissions in this realm.",
    },
    statuses: {
      pending: "Pending",
      certified: "Kept",
      reduced: "Reduced",
      removed: "Removed",
      overdue: "Overdue",
    },
    errors: {
      stepUp: "Sign in again, then repeat the decision.",
      lastAdmin:
        "This is the last administrator. Give somebody else the administrator role first.",
      environmentManaged:
        "This service account's role is set in the environment configuration. Change it there.",
      roleChanged:
        "The account's role changed after this review was created. Start a new review for its current role.",
      alreadyRemediated: "This item has already been removed or reduced.",
      roleNotAllowed:
        "The new role must belong to the same realm and have fewer permissions than the current one.",
      tenantUnavailable:
        "The tenant's user records cannot be changed right now. The role was left as it is.",
      outdated:
        "Somebody else updated this item. The list has been reloaded; check it and decide again.",
      notReviewer: "Only the campaign's assigned reviewer can decide.",
      unconfirmed:
        "The decision could not be confirmed. The list has been reloaded; check the status before you try again.",
    },
    roles: {
      member: "Member without a role",
      security_admin: "Security Admin",
      tenant_ops_admin: "Tenant Operations Admin",
      tenant_finance_admin: "Tenant Finance Admin",
      tenant_viewer: "Tenant Viewer",
      fleet_partner_admin: "Fleet admin",
      fleet_partner_ops: "Fleet operations",
      fleet_partner_finance: "Fleet finance",
    } as Record<string, string>,
  },
  zh: {
    panel: {
      campaignsSubtitle:
        "請在期限前決定保留、降級或移除，以免逾期後依設定自動撤銷。",
      campaignId: "活動編號",
      title: "名稱",
      realm: "範圍",
      realms: {
        platform: "平台",
        tenant: "租戶",
        partner: "合作夥伴",
        operations: "營運",
      },
      reviewer: "審查人",
      deadline: "期限",
      campaignStatuses: {
        draft: "草稿",
        active: "進行中",
        completed: "已完成",
        overdue: "已逾期",
        cancelled: "已取消",
      } as Record<string, string>,
      evidenceSubtitle: "每一次保留、降級與移除的稽核紀錄",
      evidenceId: "證據編號",
      actor: "決定者",
      target: "對象",
      reasonCode: "理由代碼",
      loggedAt: "記錄時間",
      decisions: {
        certify: "保留",
        reduce: "降級",
        remove: "移除",
        revoke: "移除",
        defer: "暫緩",
        auto_revoke_overdue: "逾期自動移除",
      } as Record<string, string>,
      titleField: "活動名稱",
      realmField: "範圍",
      reviewerField: "審查人帳號編號",
      reviewerExample: "例如 user_pa_compliance_lead",
      deadlineField: "期限",
      create: "建立審查活動",
      creating: "建立中…",
      loadFailed: "無法載入審查活動",
      createFailed: "無法建立審查活動",
      sweepFailed: "逾期掃描失敗",
    },
    actionsHeader: "操作",
    openItems: "審查帳號",
    drawerTitle: "審查中的帳號",
    loading: "載入帳號中…",
    empty: "這個審查活動沒有列出任何帳號。",
    loadFailed: "無法載入帳號，請再試一次。",
    close: "關閉",
    account: "帳號",
    role: "角色",
    status: "狀態",
    decision: "決定",
    becomes: "改為",
    decide: { certify: "保留", reduce: "降級", remove: "移除" },
    confirmTitle: {
      certify: "保留這個角色",
      reduce: "降級這個角色",
      remove: "移除這個角色",
    },
    effect: {
      certify: "角色維持不變，對方不會被登出。",
      reduce:
        "目前的角色立即結束，改為新角色。對方會被登出，下次登入時套用新角色。",
      remove: "只結束這個角色，同帳號的其他角色保留。對方會被登出。",
      removeMember: "這個帳號沒有角色，將停用其成員資格並登出。",
    },
    newRole: "新角色",
    chooseRole: "請選擇新角色",
    newRoleHint: "只列出同一範圍內、權限較少的角色。",
    note: "理由（會留在稽核證據中）",
    confirm: "確認",
    saving: "儲存中…",
    cancel: "取消",
    done: {
      certify: "已保留角色。",
      reduce: "已降級，對方已被登出。",
      remove: "已移除角色，對方已被登出。",
    },
    reduceBlocked: "無法降級：",
    removeBlocked: "無法移除：",
    changeBlocked: "無法變更：",
    blocked: {
      already_remediated: "這筆已經移除或降級。",
      environment_managed: "這個服務帳號的角色由環境設定管理，請修改環境設定。",
      role_changed: "建立審查後，這個帳號的角色已經變更，請重新建立審查。",
      role_ended: "這個角色已經結束。",
      no_role_binding: "這個帳號沒有可降級的角色。",
      no_lower_role: "這個範圍內沒有權限更少的角色。",
    },
    statuses: {
      pending: "待決定",
      certified: "已保留",
      reduced: "已降級",
      removed: "已移除",
      overdue: "已逾期",
    },
    errors: {
      stepUp: "請重新登入，再做一次決定。",
      lastAdmin: "這是最後一位管理員。請先將管理員角色交給其他人。",
      environmentManaged: "這個服務帳號的角色由環境設定管理，請修改環境設定。",
      roleChanged:
        "建立審查後，這個帳號的角色已經變更。請針對目前的角色重新建立審查。",
      alreadyRemediated: "這筆已經移除或降級。",
      roleNotAllowed: "新角色必須屬於同一範圍，而且權限少於目前的角色。",
      tenantUnavailable: "目前無法更改租戶的使用者資料，角色維持不變。",
      outdated: "其他人已更新這筆資料。清單已重新載入，請確認後再決定。",
      notReviewer: "只有這個審查活動指定的審查人可以決定。",
      unconfirmed:
        "無法確認這項決定是否完成。清單已重新載入，請先查看狀態再決定是否重試。",
    },
    roles: {
      member: "沒有角色的成員",
      security_admin: "資安管理員",
      tenant_ops_admin: "租戶營運管理員",
      tenant_finance_admin: "租戶財務管理員",
      tenant_viewer: "租戶檢視者",
      fleet_partner_admin: "車隊管理員",
      fleet_partner_ops: "車隊營運人員",
      fleet_partner_finance: "車隊財務人員",
    } as Record<string, string>,
  },
} as const;

type AccessReviewCopy = (typeof accessReviewCopy)[Locale];

/** What went wrong, and whether the listed accounts are out of date. */
function describeDecisionError(
  error: unknown,
  copy: AccessReviewCopy,
): { message: string; reload: boolean } {
  const code = error instanceof ApiClientError ? error.code : "";
  switch (code) {
    case "STEP_UP_REQUIRED":
    case "MFA_REQUIRED":
      return { message: copy.errors.stepUp, reload: false };
    case "IAM_LAST_ADMIN_PROTECTION":
      return { message: copy.errors.lastAdmin, reload: false };
    case "ACCESS_REVIEW_ENVIRONMENT_MANAGED":
      return { message: copy.errors.environmentManaged, reload: true };
    case "ACCESS_REVIEW_ROLE_CHANGED":
      return { message: copy.errors.roleChanged, reload: true };
    case "ACCESS_REVIEW_ALREADY_REMEDIATED":
      return { message: copy.errors.alreadyRemediated, reload: true };
    case "ACCESS_REVIEW_REDUCED_ROLE_REQUIRED":
    case "ACCESS_REVIEW_REDUCED_ROLE_NOT_ALLOWED":
      return { message: copy.errors.roleNotAllowed, reload: false };
    case "ACCESS_REVIEW_TENANT_AUTHORITY_UNAVAILABLE":
      return { message: copy.errors.tenantUnavailable, reload: false };
    // Raised by the API without a code of their own.
    case "HTTP_409":
      return { message: copy.errors.outdated, reload: true };
    case "HTTP_403":
      return { message: copy.errors.notReviewer, reload: false };
    // Including a timeout, after which the change may well have been made.
    default:
      return { message: copy.errors.unconfirmed, reload: true };
  }
}

function AccessReviewItemsDrawer({
  campaign,
  onClose,
  onDecided,
}: {
  campaign: AccessReviewCampaignRecord;
  onClose: () => void;
  onDecided: () => void;
}) {
  const rawClient = usePlatformAdminClient();
  const iamClient = useMemo(
    () => createPlatformAdminIamClient(rawClient),
    [rawClient],
  );
  const { locale } = useTranslation();
  const copy = accessReviewCopy[locale];
  const roleName = (roleCode: string) =>
    copy.roles[roleCode] ?? formatPlatformCodeLabel(locale, roleCode);

  const [items, setItems] = useState<AccessReviewItemRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const [choice, setChoice] = useState<{
    item: AccessReviewItemRecord;
    decision: ReviewDecision;
  } | null>(null);
  const [newRole, setNewRole] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [choiceError, setChoiceError] = useState<string | null>(null);

  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      const detail = await iamClient.getAccessReviewCampaignDetail(
        campaign.campaignId,
      );
      setItems(detail.items);
    } catch {
      setError(copy.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [iamClient, campaign.campaignId, copy]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const open = (item: AccessReviewItemRecord, decision: ReviewDecision) => {
    setChoice({ item, decision });
    setNewRole("");
    setNote("");
    setChoiceError(null);
    setError(null);
    setDone(null);
  };

  const handleConfirm = async (event: FormEvent) => {
    event.preventDefault();
    if (!choice || saving) return;
    const { item, decision } = choice;
    setSaving(true);
    setChoiceError(null);
    try {
      await iamClient.decideAccessReview(item.reviewId, {
        reviewId: item.reviewId,
        decision,
        ...(decision === "reduce" ? { reducedRoleCode: newRole } : {}),
        mutation: {
          reasonCode: `ACCESS_REVIEW_${decision.toUpperCase()}`,
          expectedVersion: item.version,
          note: note.trim() || null,
        },
      });
      setChoice(null);
      setDone(copy.done[decision]);
      await loadItems();
      onDecided();
    } catch (err: unknown) {
      const failure = describeDecisionError(err, copy);
      if (failure.reload) {
        setChoice(null);
        setError(failure.message);
        await loadItems();
      } else {
        setChoiceError(failure.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const itemCols: CanvasTableColumn<
    AccessReviewItemRecord & Record<string, unknown>
  >[] = [
    { h: copy.account, k: "targetPrincipalId", w: 200, mono: true },
    {
      h: copy.role,
      w: 160,
      r: (item) => (
        <>
          {roleName(item.roleCode)}
          {item.status === "reduced" && item.reducedRoleCode ? (
            <div style={{ fontSize: 11.5, color: theme.textMuted }}>
              {copy.becomes} {roleName(item.reducedRoleCode)}
            </div>
          ) : null}
        </>
      ),
    },
    {
      h: copy.status,
      w: 100,
      r: (item) => (
        <CanvasPill theme={theme} tone={statusTone(item.status)} dot>
          {copy.statuses[item.status]}
        </CanvasPill>
      ),
    },
    {
      h: copy.decision,
      w: 280,
      r: (item) => {
        const { remediation } = item;
        if (remediation?.removeBlockedReason === "already_remediated")
          return null;
        const removeBlocked = remediation?.removeBlockedReason ?? null;
        const reduceBlocked = remediation
          ? remediation.reduceBlockedReason
          : "no_lower_role";
        const explain = (
          label: string,
          reason: AccessReviewRemediationBlockReason,
        ) => `${label}${locale === "en" ? " " : ""}${copy.blocked[reason]}`;
        const reasons =
          removeBlocked && removeBlocked === reduceBlocked
            ? [explain(copy.changeBlocked, removeBlocked)]
            : [
                ...(removeBlocked
                  ? [explain(copy.removeBlocked, removeBlocked)]
                  : []),
                ...(reduceBlocked
                  ? [explain(copy.reduceBlocked, reduceBlocked)]
                  : []),
              ];
        return (
          <div>
            <div style={{ display: "flex", gap: 6 }}>
              <CanvasBtn
                theme={theme}
                size="xs"
                onClick={() => open(item, "certify")}
              >
                {copy.decide.certify}
              </CanvasBtn>
              <CanvasBtn
                theme={theme}
                size="xs"
                disabled={reduceBlocked !== null}
                onClick={() => open(item, "reduce")}
              >
                {copy.decide.reduce}
              </CanvasBtn>
              <CanvasBtn
                theme={theme}
                size="xs"
                danger
                disabled={removeBlocked !== null}
                onClick={() => open(item, "remove")}
              >
                {copy.decide.remove}
              </CanvasBtn>
            </div>
            {reasons.map((reason) => (
              <div
                key={reason}
                style={{
                  marginTop: 4,
                  maxWidth: 280,
                  whiteSpace: "normal",
                  fontSize: 11.5,
                  color: theme.textMuted,
                }}
              >
                {reason}
              </div>
            ))}
          </div>
        );
      },
    },
  ];

  return (
    <div
      style={{ ...drawerStyle, width: "min(860px, 94vw)" }}
      role="dialog"
      aria-modal="true"
      aria-label={copy.drawerTitle}
    >
      <div style={headerStyle}>
        <div>
          <h2 style={titleStyle}>{copy.drawerTitle}</h2>
          <div style={{ fontSize: 11.5, color: theme.textMuted, marginTop: 2 }}>
            {campaign.title} · {copy.panel.realms[campaign.realm]}
          </div>
        </div>
        <CanvasBtn theme={theme} variant="ghost" onClick={onClose}>
          {copy.close}
        </CanvasBtn>
      </div>

      <div style={bodyStyle}>
        <div>
          <div role="status">
            {done ? (
              <CanvasBanner
                theme={theme}
                tone="success"
                icon="check"
                title={done}
              />
            ) : null}
          </div>
          <div role="alert">
            {error ? (
              <CanvasBanner
                theme={theme}
                tone="danger"
                icon="warn"
                title={error}
              />
            ) : null}
          </div>
        </div>
        {loading && items.length === 0 ? (
          <div style={{ padding: 24, color: theme.textMuted }}>
            {copy.loading}
          </div>
        ) : items.length === 0 ? (
          error ? null : (
            <div style={{ padding: 24, color: theme.textMuted }}>
              {copy.empty}
            </div>
          )
        ) : (
          <CanvasTable
            theme={theme}
            columns={itemCols}
            rows={items.map((item) => ({ ...item }))}
          />
        )}
      </div>

      {choice ? (
        <div style={{ ...overlayStyle, zIndex: 90 }}>
          <div
            style={modalStyle}
            role="dialog"
            aria-modal="true"
            aria-label={copy.confirmTitle[choice.decision]}
          >
            <div style={headerStyle}>
              <h2 style={titleStyle}>{copy.confirmTitle[choice.decision]}</h2>
            </div>
            <form onSubmit={(event) => void handleConfirm(event)}>
              <div style={bodyStyle}>
                <div style={{ fontSize: 12.5, color: theme.text }}>
                  <span style={{ fontFamily: theme.monoFamily }}>
                    {choice.item.targetPrincipalId}
                  </span>{" "}
                  · {roleName(choice.item.roleCode)}
                </div>
                <div style={{ fontSize: 12.5, color: theme.textMuted }}>
                  {choice.decision === "remove" && !choice.item.roleBindingId
                    ? copy.effect.removeMember
                    : copy.effect[choice.decision]}
                </div>
                {choice.decision === "reduce" ? (
                  <CanvasField
                    theme={theme}
                    label={copy.newRole}
                    hint={copy.newRoleHint}
                    required
                  >
                    <select
                      required
                      aria-label={copy.newRole}
                      value={newRole}
                      onChange={(event) => setNewRole(event.target.value)}
                      style={controlStyle}
                    >
                      <option value="">{copy.chooseRole}</option>
                      {(choice.item.remediation?.reducibleRoleCodes ?? []).map(
                        (roleCode) => (
                          <option key={roleCode} value={roleCode}>
                            {roleName(roleCode)}
                          </option>
                        ),
                      )}
                    </select>
                  </CanvasField>
                ) : null}
                <CanvasField theme={theme} label={copy.note}>
                  <textarea
                    aria-label={copy.note}
                    rows={2}
                    maxLength={1000}
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    style={controlStyle}
                  />
                </CanvasField>
                <div role="alert">
                  {choiceError ? (
                    <CanvasBanner
                      theme={theme}
                      tone="danger"
                      icon="warn"
                      title={choiceError}
                    />
                  ) : null}
                </div>
              </div>
              <div style={footerStyle}>
                <CanvasBtn
                  theme={theme}
                  disabled={saving}
                  onClick={() => setChoice(null)}
                >
                  {copy.cancel}
                </CanvasBtn>
                <CanvasBtn
                  theme={theme}
                  type="submit"
                  variant="primary"
                  danger={choice.decision === "remove"}
                  disabled={
                    saving || (choice.decision === "reduce" && !newRole)
                  }
                >
                  {saving ? copy.saving : copy.confirm}
                </CanvasBtn>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function AccessReviewPanel() {
  const rawClient = usePlatformAdminClient();
  const iamClient = useMemo(
    () => createPlatformAdminIamClient(rawClient),
    [rawClient],
  );
  const { t, locale } = useTranslation();
  const copy = accessReviewCopy[locale];

  const [campaigns, setCampaigns] = useState<AccessReviewCampaignRecord[]>([]);
  const [evidence, setEvidence] = useState<AccessReviewEvidenceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [openCampaign, setOpenCampaign] =
    useState<AccessReviewCampaignRecord | null>(null);

  // Campaign create form
  const [title, setTitle] = useState("");
  const [realm, setRealm] = useState<
    "platform" | "tenant" | "partner" | "operations"
  >("platform");
  const [reviewerPrincipalId, setReviewerPrincipalId] = useState("");
  const [deadlineAt, setDeadlineAt] = useState("");
  const [creating, setCreating] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cList, eList] = await Promise.all([
        // Every realm: campaigns for the others are created here as well, and
        // their undecided accounts lose the role once the deadline passes.
        iamClient.listAccessReviews(),
        iamClient.queryAccessReviewEvidence({ limit: 20 }),
      ]);
      setCampaigns(cList ?? []);
      setEvidence(eList ?? []);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : copy.panel.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [iamClient, copy]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreateCampaign = async (e: FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      await iamClient.createAccessReviewCampaign({
        title: title.trim(),
        realm,
        reviewerPrincipalId: reviewerPrincipalId.trim(),
        deadlineAt: deadlineAt
          ? new Date(deadlineAt).toISOString()
          : new Date(Date.now() + 86400000 * 7).toISOString(),
        overduePolicy: "auto_revoke",
      });
      setShowCreateModal(false);
      setTitle("");
      setReviewerPrincipalId("");
      await loadData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : copy.panel.createFailed);
    } finally {
      setCreating(false);
    }
  };

  const handleSweep = async () => {
    setLoading(true);
    try {
      await iamClient.triggerOverdueSweep();
      await loadData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : copy.panel.sweepFailed);
    } finally {
      setLoading(false);
    }
  };

  const campaignCols: CanvasTableColumn<
    AccessReviewCampaignRecord & Record<string, unknown>
  >[] = [
    { h: copy.panel.campaignId, k: "campaignId", w: 140, mono: true },
    { h: copy.panel.title, k: "title", w: 200 },
    { h: copy.panel.realm, w: 100, r: (r) => copy.panel.realms[r.realm] },
    { h: copy.panel.reviewer, k: "reviewerPrincipalId", w: 160, mono: true },
    {
      h: copy.status,
      w: 100,
      r: (r) => (
        <CanvasPill theme={theme} tone={statusTone(r.status)} dot>
          {copy.panel.campaignStatuses[r.status] ?? r.status}
        </CanvasPill>
      ),
    },
    {
      h: copy.panel.deadline,
      w: 150,
      mono: true,
      r: (r) => formatDateTime(r.deadlineAt),
    },
    {
      h: copy.actionsHeader,
      w: 130,
      r: (r) => (
        <CanvasBtn theme={theme} size="xs" onClick={() => setOpenCampaign(r)}>
          {copy.openItems}
        </CanvasBtn>
      ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {error ? (
        <CanvasBanner theme={theme} tone="danger" icon="warn" title={error} />
      ) : null}

      <CanvasCard
        theme={theme}
        title={t("users.governance.accessReview.campaignsTitle")}
        subtitle={copy.panel.campaignsSubtitle}
        actions={
          <>
            <CanvasBtn
              theme={theme}
              variant="secondary"
              icon="arrow"
              onClick={() => void handleSweep()}
            >
              {t("users.governance.accessReview.sweepOverdue")}
            </CanvasBtn>
            <CanvasBtn
              theme={theme}
              variant="primary"
              icon="plus"
              onClick={() => setShowCreateModal(true)}
            >
              {t("users.governance.accessReview.newCampaign")}
            </CanvasBtn>
          </>
        }
      >
        {loading ? (
          <div
            style={{ padding: 24, textAlign: "center", color: theme.textMuted }}
          >
            {t("users.governance.accessReview.loadingCampaigns")}
          </div>
        ) : campaigns.length === 0 ? (
          <div
            style={{ padding: 24, textAlign: "center", color: theme.textMuted }}
          >
            {t("users.governance.accessReview.campaignsEmpty")}
          </div>
        ) : (
          <CanvasTable
            theme={theme}
            columns={campaignCols}
            rows={campaigns.map((c) => ({ ...c }))}
          />
        )}
      </CanvasCard>

      <CanvasCard
        theme={theme}
        title={t("users.governance.accessReview.evidenceTitle")}
        subtitle={copy.panel.evidenceSubtitle}
      >
        {evidence.length === 0 ? (
          <div
            style={{ padding: 16, textAlign: "center", color: theme.textMuted }}
          >
            {t("users.governance.accessReview.evidenceEmpty")}
          </div>
        ) : (
          <CanvasTable
            theme={theme}
            columns={[
              { h: copy.panel.evidenceId, k: "evidenceId", w: 140, mono: true },
              {
                h: copy.panel.actor,
                k: "actorPrincipalId",
                w: 150,
                mono: true,
              },
              {
                h: copy.panel.target,
                k: "targetPrincipalId",
                w: 150,
                mono: true,
              },
              {
                h: copy.decision,
                w: 110,
                r: (r) => (
                  <CanvasPill theme={theme} tone={statusTone(r.decision)}>
                    {copy.panel.decisions[r.decision] ?? r.decision}
                  </CanvasPill>
                ),
              },
              { h: copy.panel.reasonCode, k: "reasonCode", w: 140, mono: true },
              {
                h: copy.panel.loggedAt,
                w: 150,
                mono: true,
                r: (r) => formatDateTime(r.createdAt),
              },
            ]}
            rows={evidence.map((e) => ({ ...e }))}
          />
        )}
      </CanvasCard>

      {openCampaign ? (
        <AccessReviewItemsDrawer
          campaign={openCampaign}
          onClose={() => setOpenCampaign(null)}
          onDecided={() => void loadData()}
        />
      ) : null}

      {/* Create Modal */}
      {showCreateModal ? (
        <div style={overlayStyle} role="dialog" aria-modal="true">
          <div style={modalStyle}>
            <div style={headerStyle}>
              <h2 style={titleStyle}>
                {t("users.governance.accessReview.createCampaignModalTitle")}
              </h2>
              <CanvasBtn
                theme={theme}
                variant="ghost"
                onClick={() => setShowCreateModal(false)}
              >
                ✕
              </CanvasBtn>
            </div>
            <form onSubmit={handleCreateCampaign}>
              <div style={bodyStyle}>
                <CanvasField
                  theme={theme}
                  label={copy.panel.titleField}
                  required
                >
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={t(
                      "users.governance.accessReview.titlePlaceholder",
                    )}
                    style={controlStyle}
                  />
                </CanvasField>

                <CanvasField theme={theme} label={copy.panel.realmField}>
                  <select
                    value={realm}
                    onChange={(e) => setRealm(e.target.value as any)}
                    style={controlStyle}
                  >
                    <option value="platform">
                      {copy.panel.realms.platform}
                    </option>
                    <option value="tenant">{copy.panel.realms.tenant}</option>
                    <option value="partner">{copy.panel.realms.partner}</option>
                    <option value="operations">
                      {copy.panel.realms.operations}
                    </option>
                  </select>
                </CanvasField>

                <CanvasField
                  theme={theme}
                  label={copy.panel.reviewerField}
                  required
                >
                  <input
                    type="text"
                    required
                    value={reviewerPrincipalId}
                    onChange={(e) => setReviewerPrincipalId(e.target.value)}
                    placeholder={copy.panel.reviewerExample}
                    style={controlStyle}
                  />
                </CanvasField>

                <CanvasField theme={theme} label={copy.panel.deadlineField}>
                  <input
                    type="datetime-local"
                    value={deadlineAt}
                    onChange={(e) => setDeadlineAt(e.target.value)}
                    style={controlStyle}
                  />
                </CanvasField>
              </div>

              <div style={footerStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="secondary"
                  onClick={() => setShowCreateModal(false)}
                >
                  {copy.cancel}
                </CanvasBtn>
                <button
                  type="submit"
                  disabled={creating}
                  style={{
                    background: theme.accent,
                    color: "#fff",
                    border: `1px solid ${theme.accent}`,
                    borderRadius: 7,
                    padding: "8px 14px",
                    fontWeight: 600,
                    cursor: creating ? "not-allowed" : "pointer",
                  }}
                >
                  {creating ? copy.panel.creating : copy.panel.create}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ── 4. Break-Glass Emergency Access Panel ─────────────────────────────────────

export function BreakGlassPanel() {
  const rawClient = usePlatformAdminClient();
  const iamClient = useMemo(
    () => createPlatformAdminIamClient(rawClient),
    [rawClient],
  );
  const { t: originalT, locale } = useTranslation();
  const bgCopy = useMemo(() => getBreakGlassCopy(locale), [locale]);
  const stepUpCopy = useMemo(() => getStepUpCopy(locale), [locale]);
  const t = useCallback(
    (key: string) => {
      if (key.startsWith("users.governance.breakGlass.")) {
        const k = key.replace("users.governance.breakGlass.", "");
        return bgCopy[k as keyof typeof bgCopy] || originalT(key);
      }
      return originalT(key);
    },
    [originalT, bgCopy],
  );

  const {
    activateSession,
    isBreakGlassActive,
    grant: activeGrant,
  } = useBreakGlass();

  const [grants, setGrants] = useState<BreakGlassGrantRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showRequestModal, setShowRequestModal] = useState(false);

  // Form state
  const [requestedScopes, setRequestedScopes] = useState(
    "identity:read, security:audit:read",
  );
  const [reasonCode, setReasonCode] = useState("INCIDENT_BREAK_GLASS");
  const [reasonText, setReasonText] = useState("");
  const [proofReference, setProofReference] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Added Step-up state
  const [stepUpState, setStepUpState] = useState<
    "NONE" | "VERIFYING" | "VALID" | "EXPIRED"
  >("NONE");
  const [stepUpRef, setStepUpRef] = useState<string | null>(null);
  const [stepUpAction, setStepUpAction] = useState<string | null>(null);

  const stepUpTimerRef = useRef<NodeJS.Timeout | null>(null);
  const stepUpNonceRef = useRef<number>(0);

  const clearStepUp = useCallback(() => {
    if (stepUpTimerRef.current) {
      clearTimeout(stepUpTimerRef.current);
      stepUpTimerRef.current = null;
    }
    stepUpNonceRef.current += 1;
    setStepUpRef(null);
    setStepUpAction(null);
    setStepUpState("NONE");
  }, []);

  useEffect(() => {
    return () => clearStepUp();
  }, [clearStepUp]);

  const fetchGrants = useCallback(async () => {
    try {
      const res = await iamClient.listBreakGlassRequests();
      setGrants(res.items || []);
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError("Failed to fetch requests: " + err.message);
      }
    }
  }, [iamClient]);

  useEffect(() => {
    void fetchGrants();
  }, [fetchGrants]);

  const handleGetStepUpProof = async (actionId: string) => {
    clearStepUp();
    const nonce = stepUpNonceRef.current;
    setStepUpState("VERIFYING");
    try {
      const proof = await iamClient.createStepUpProof({
        actionId: actionId as any,
      });
      if (stepUpNonceRef.current !== nonce) return;
      if (proof.required === false || !proof.stepUpReference) {
        setStepUpRef(null);
        setStepUpAction(actionId);
        setStepUpState("VALID");
      } else if (proof.stepUpReference) {
        setStepUpRef(proof.stepUpReference);
        setStepUpAction(actionId);
        setStepUpState("VALID");
        if (proof.expiresAt) {
          const ttl = new Date(proof.expiresAt).getTime() - Date.now();
          if (ttl > 0) {
            stepUpTimerRef.current = setTimeout(() => {
              if (stepUpNonceRef.current !== nonce) return;
              setStepUpState((prev) => (prev === "VALID" ? "EXPIRED" : prev));
              setStepUpRef((prev) =>
                prev === proof.stepUpReference ? null : prev,
              );
            }, ttl);
          } else {
            setStepUpState("EXPIRED");
            setStepUpRef(null);
          }
        }
      }
    } catch (e: unknown) {
      if (stepUpNonceRef.current !== nonce) return;
      setStepUpState("NONE");
      setError(e instanceof Error ? e.message : "Failed to get step-up proof");
    }
  };

  // Selected grant modal for approve/activate
  const [selectedGrant, setSelectedGrant] =
    useState<BreakGlassGrantRecord | null>(null);
  const [acting, setActing] = useState(false);

  const handleRequest = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const created = await iamClient.requestBreakGlass({
        requestedScopes: requestedScopes
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        reasonCode: reasonCode.trim(),
        reasonText: reasonText.trim(),
        proofReference: proofReference.trim(),
        mutation: {
          reasonCode: "BREAK_GLASS_REQUEST",
          expectedVersion: 1,
          stepUpReference: stepUpRef,
        },
      });
      setGrants((prev) => [created, ...prev]);
      setShowRequestModal(false);
      setReasonText("");
      clearStepUp();
    } catch (err: unknown) {
      if (
        err instanceof ApiClientError &&
        (err.code === "IAM_STEP_UP_REQUIRED" ||
          err.code === "MFA_REQUIRED" ||
          err.code === "STEP_UP_REQUIRED")
      ) {
        setStepUpState("EXPIRED");
        setStepUpRef(null);
        setError(
          "憑證已過期或被拒絕 (IAM_STEP_UP_REQUIRED)，請重新取得或重新登入 (Fresh MFA)。",
        );
      } else {
        setError(
          err instanceof Error ? err.message : "Break-glass request failed",
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleReloadGrant = useCallback(
    async (grantId: string) => {
      try {
        const currentGrant = await iamClient.getBreakGlassRequest(grantId);
        setGrants((prev) =>
          prev.map((item) => (item.grantId === grantId ? currentGrant : item)),
        );
        setSelectedGrant((prev) =>
          prev?.grantId === grantId ? currentGrant : prev,
        );
      } catch {
        setGrants((prev) =>
          prev.map((item) =>
            item.grantId === grantId
              ? ({ ...item, _syncError: true } as any)
              : item,
          ),
        );
        setSelectedGrant((prev) => (prev?.grantId === grantId ? null : prev));
      }
    },
    [iamClient],
  );

  const handleApproveGrant = async (g: BreakGlassGrantRecord) => {
    setActing(true);
    setError(null);
    try {
      const approved = await iamClient.approveBreakGlass(g.grantId, {
        mutation: {
          reasonCode: "BREAK_GLASS_APPROVED",
          expectedVersion: g.version ?? 1,
          stepUpReference: stepUpRef,
        },
      });
      setGrants((prev) =>
        prev.map((item) =>
          item.grantId === approved.grantId ? approved : item,
        ),
      );
      setSelectedGrant(approved);
      clearStepUp();
    } catch (err: unknown) {
      if (
        err instanceof ApiClientError &&
        err.code === "IAM_CONCURRENCY_CONFLICT"
      ) {
        clearStepUp();
        setError("狀態已變更，請重新整理 (IAM_CONCURRENCY_CONFLICT)。");
        await handleReloadGrant(g.grantId);
      } else if (
        err instanceof ApiClientError &&
        (err.code === "IAM_STEP_UP_REQUIRED" ||
          err.code === "MFA_REQUIRED" ||
          err.code === "STEP_UP_REQUIRED")
      ) {
        setStepUpState("EXPIRED");
        setStepUpRef(null);
        setError(
          "憑證已過期或被拒絕 (IAM_STEP_UP_REQUIRED)，請重新取得或重新登入 (Fresh MFA)。",
        );
      } else {
        setError(
          err instanceof Error ? err.message : "Break-glass approval failed",
        );
      }
    } finally {
      setActing(false);
    }
  };

  const handleActivateGrant = async (g: BreakGlassGrantRecord) => {
    setActing(true);
    setError(null);
    try {
      const result = await iamClient.activateBreakGlass(g.grantId, {
        requestId: g.grantId,
        requestedScope: g.requestedScopes,
        requestedDurationMinutes: 30,
        mutation: {
          reasonCode: "BREAK_GLASS_ACTIVATED",
          expectedVersion: g.version ?? 1,
          stepUpReference: stepUpRef,
        },
      });
      activateSession(result.grant, result.accessToken, result.expiresAt);
      setSelectedGrant(null);
      clearStepUp();
    } catch (err: unknown) {
      if (
        err instanceof ApiClientError &&
        err.code === "IAM_CONCURRENCY_CONFLICT"
      ) {
        clearStepUp();
        setError("狀態已變更，請重新整理 (IAM_CONCURRENCY_CONFLICT)。");
        await handleReloadGrant(g.grantId);
      } else if (
        err instanceof ApiClientError &&
        (err.code === "IAM_STEP_UP_REQUIRED" ||
          err.code === "MFA_REQUIRED" ||
          err.code === "STEP_UP_REQUIRED")
      ) {
        setStepUpState("EXPIRED");
        setStepUpRef(null);
        setError(
          "憑證已過期或被拒絕 (IAM_STEP_UP_REQUIRED)，請重新取得或重新登入 (Fresh MFA)。",
        );
      } else {
        setError(
          err instanceof Error ? err.message : "Break-glass activation failed",
        );
      }
    } finally {
      setActing(false);
    }
  };

  const grantCols: CanvasTableColumn<
    BreakGlassGrantRecord & Record<string, unknown>
  >[] = [
    { h: "GRANT ID", k: "grantId", w: 140, mono: true },
    { h: "REQUESTER", k: "requesterId", w: 150, mono: true },
    { h: "REASON CODE", k: "reasonCode", w: 160, mono: true },
    {
      h: "STATUS",
      w: 110,
      r: (r) => (
        <CanvasPill theme={theme} tone={statusTone(r.status)} dot>
          {r.status}
        </CanvasPill>
      ),
    },
    {
      h: "REQUESTED AT",
      w: 150,
      mono: true,
      r: (r) => formatDateTime(r.requestedAt),
    },
    {
      h: "EXPIRES AT",
      w: 160,
      mono: true,
      r: (r) => {
        if (r.status === "approved" && !r.activatedAt) {
          return (
            <span style={{ color: theme.textMuted }}>{bgCopy.nonExpiring}</span>
          );
        }
        if (r.status === "active" && r.expiresAt) {
          return formatDateTime(r.expiresAt);
        }
        return <span style={{ color: theme.textMuted }}>—</span>;
      },
    },
    {
      h: "ACTIONS",
      w: 160,
      r: (r) => (
        <CanvasBtn
          theme={theme}
          size="xs"
          variant={r._syncError ? "ghost" : "primary"}
          onClick={() => {
            if (r._syncError) {
              void handleReloadGrant(r.grantId);
              return;
            }
            clearStepUp();
            setSelectedGrant(r);
          }}
        >
          {r._syncError
            ? "Retry Sync"
            : t("users.governance.breakGlass.manageGrant")}
        </CanvasBtn>
      ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {error ? (
        <CanvasBanner theme={theme} tone="danger" icon="warn" title={error} />
      ) : null}

      {isBreakGlassActive && activeGrant ? (
        <CanvasBanner
          theme={theme}
          tone="danger"
          icon="warn"
          title={t("users.governance.breakGlass.activeSessionTitle")}
          body={`Grant ID ${activeGrant.grantId} is currently active. The persistent top banner displays countdown TTL and exit controls.`}
        />
      ) : null}

      <CanvasCard
        theme={theme}
        title={t("users.governance.breakGlass.surfaceTitle")}
        subtitle="Two-person approval emergency privilege elevation with mandatory countdown and persistent banner"
        actions={
          <CanvasBtn
            theme={theme}
            icon="plus"
            variant="primary"
            danger
            onClick={() => setShowRequestModal(true)}
          >
            {t("users.governance.breakGlass.requestButton")}
          </CanvasBtn>
        }
      >
        {grants.length === 0 ? (
          <div
            style={{ padding: 24, textAlign: "center", color: theme.textMuted }}
          >
            {t("users.governance.breakGlass.empty")}
          </div>
        ) : (
          <CanvasTable
            theme={theme}
            columns={grantCols}
            rows={grants.map((g) => ({ ...g }))}
          />
        )}
      </CanvasCard>

      {/* Request Modal */}
      {showRequestModal ? (
        <div style={overlayStyle} role="dialog" aria-modal="true">
          <div style={modalStyle}>
            <div style={headerStyle}>
              <h2 style={titleStyle}>
                {t("users.governance.breakGlass.requestModalTitle")}
              </h2>
              <CanvasBtn
                theme={theme}
                variant="ghost"
                onClick={() => {
                  clearStepUp();
                  setShowRequestModal(false);
                }}
              >
                ✕
              </CanvasBtn>
            </div>
            <form onSubmit={handleRequest}>
              <div style={bodyStyle}>
                <CanvasBanner
                  theme={theme}
                  tone="warn"
                  icon="warn"
                  title={t(
                    "users.governance.breakGlass.escalationWarningTitle",
                  )}
                  body="Break-glass grants immediate superadmin privileges for emergency recovery. Two-person approval and mandatory post-incident audit apply."
                />

                <CanvasField theme={theme} label="Requested Scopes" required>
                  <input
                    type="text"
                    required
                    value={requestedScopes}
                    onChange={(e) => setRequestedScopes(e.target.value)}
                    style={controlStyle}
                  />
                </CanvasField>

                <CanvasField theme={theme} label="Reason Code" required>
                  <input
                    type="text"
                    required
                    value={reasonCode}
                    onChange={(e) => setReasonCode(e.target.value)}
                    style={controlStyle}
                  />
                </CanvasField>

                <CanvasField
                  theme={theme}
                  label="Incident / Outage Justification"
                  required
                >
                  <textarea
                    required
                    rows={3}
                    value={reasonText}
                    onChange={(e) => setReasonText(e.target.value)}
                    placeholder={t(
                      "users.governance.breakGlass.justificationPlaceholder",
                    )}
                    style={{ ...controlStyle, resize: "vertical" }}
                  />
                </CanvasField>

                <CanvasField
                  theme={theme}
                  label={t("users.governance.breakGlass.proofReferenceLabel")}
                >
                  <input
                    type="text"
                    value={proofReference}
                    onChange={(e) => setProofReference(e.target.value)}
                    placeholder={t(
                      "users.governance.breakGlass.proofReferencePlaceholder",
                    )}
                    style={controlStyle}
                  />
                </CanvasField>

                {stepUpState === "NONE" ? (
                  <CanvasBanner
                    theme={theme}
                    tone="warn"
                    icon="lock"
                    title={stepUpCopy.stepUpRequiredTitle}
                    body="申請前請先取得 step-up 憑證或重新登入 (Fresh MFA)。"
                    actions={
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="primary"
                        icon="lock"
                        onClick={() => {
                          handleGetStepUpProof("platform:break-glass:request");
                        }}
                      >
                        {stepUpCopy.getStepUpProof}
                      </CanvasBtn>
                    }
                  />
                ) : stepUpState === "VERIFYING" ? (
                  <CanvasBanner
                    theme={theme}
                    tone="info"
                    icon="clock"
                    title={stepUpCopy.verifyingTitle}
                    body="正在向伺服器請求身分驗證憑證..."
                  />
                ) : stepUpState === "EXPIRED" ? (
                  <CanvasBanner
                    theme={theme}
                    tone="danger"
                    icon="warn"
                    title={stepUpCopy.expiredTitle}
                    body="憑證已過期或已被使用，請重新取得。"
                    actions={
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="primary"
                        icon="refresh"
                        onClick={() => {
                          handleGetStepUpProof("platform:break-glass:request");
                        }}
                      >
                        {stepUpCopy.retry}
                      </CanvasBtn>
                    }
                  />
                ) : null}

                {stepUpState === "VALID" ||
                stepUpState === "VERIFYING" ||
                stepUpState === "EXPIRED" ? (
                  <CanvasField
                    theme={theme}
                    label="stepUpReference"
                    required
                    hint={
                      stepUpState === "VERIFYING"
                        ? "驗證中..."
                        : stepUpState === "EXPIRED"
                          ? "已失效"
                          : "有效"
                    }
                  >
                    <input
                      type="text"
                      value={stepUpRef || "—"}
                      readOnly
                      disabled
                      style={controlStyle}
                    />
                  </CanvasField>
                ) : null}
              </div>

              <div style={footerStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="secondary"
                  onClick={() => {
                    clearStepUp();
                    setShowRequestModal(false);
                  }}
                >
                  Cancel
                </CanvasBtn>
                <button
                  type="submit"
                  disabled={
                    submitting ||
                    stepUpState !== "VALID" ||
                    stepUpAction !== "platform:break-glass:request"
                  }
                  style={{
                    background: theme.danger,
                    color: "#fff",
                    border: `1px solid ${theme.danger}`,
                    borderRadius: 7,
                    padding: "8px 14px",
                    fontWeight: 600,
                    cursor: submitting ? "not-allowed" : "pointer",
                  }}
                >
                  {submitting ? "Submitting…" : "Request Emergency Access"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Grant Detail / Action Modal */}
      {selectedGrant ? (
        <div style={overlayStyle} role="dialog" aria-modal="true">
          <div style={modalStyle}>
            <div style={headerStyle}>
              <h2 style={titleStyle}>
                {t("users.governance.breakGlass.grantModalTitle")}{" "}
                {selectedGrant.grantId}
              </h2>
              <CanvasBtn
                theme={theme}
                variant="ghost"
                onClick={() => {
                  clearStepUp();
                  setSelectedGrant(null);
                }}
              >
                ✕
              </CanvasBtn>
            </div>

            <div style={bodyStyle}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 12,
                  fontSize: 12.5,
                }}
              >
                <div>
                  <span style={{ color: theme.textMuted }}>Requester:</span>{" "}
                  {selectedGrant.requesterId}
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>
                    {t("users.governance.breakGlass.reasonCodeLabel")}
                  </span>{" "}
                  {selectedGrant.reasonCode}
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>Status:</span>{" "}
                  <CanvasPill
                    theme={theme}
                    tone={statusTone(selectedGrant.status)}
                    dot
                  >
                    {selectedGrant.status}
                  </CanvasPill>
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>
                    {t("users.governance.breakGlass.postUseAuditLabel")}
                  </span>{" "}
                  Required
                </div>
                <div>
                  <span style={{ color: theme.textMuted }}>
                    {bgCopy.expiresAt}:
                  </span>{" "}
                  {selectedGrant.status === "approved" &&
                  !selectedGrant.activatedAt
                    ? bgCopy.nonExpiring
                    : selectedGrant.status === "active" &&
                        selectedGrant.expiresAt
                      ? formatDateTime(selectedGrant.expiresAt)
                      : "—"}
                </div>
              </div>

              <div
                style={{
                  background: theme.surfaceLo,
                  padding: 12,
                  borderRadius: 8,
                  fontSize: 12,
                }}
              >
                <strong>Justification:</strong> {selectedGrant.reasonText}
              </div>
            </div>

            <div style={{ padding: "0 24px" }}>
              {stepUpState === "NONE" ? (
                <CanvasBanner
                  theme={theme}
                  tone="warn"
                  icon="lock"
                  title={stepUpCopy.stepUpRequiredTitle}
                  body="操作前請先取得 step-up 憑證或重新登入 (Fresh MFA)。"
                  actions={
                    selectedGrant?.status === "requested" ? (
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="primary"
                        icon="lock"
                        disabled={acting}
                        onClick={() => {
                          handleGetStepUpProof("platform:break-glass:approve");
                        }}
                      >
                        {stepUpCopy.getStepUpProof}
                      </CanvasBtn>
                    ) : selectedGrant?.status === "approved" ? (
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="primary"
                        icon="lock"
                        disabled={acting}
                        onClick={() => {
                          handleGetStepUpProof("platform:break-glass:activate");
                        }}
                      >
                        {stepUpCopy.getStepUpProof}
                      </CanvasBtn>
                    ) : null
                  }
                />
              ) : stepUpState === "VERIFYING" ? (
                <CanvasBanner
                  theme={theme}
                  tone="info"
                  icon="clock"
                  title={stepUpCopy.verifyingTitle}
                  body="正在向伺服器請求身分驗證憑證..."
                />
              ) : stepUpState === "EXPIRED" ? (
                <CanvasBanner
                  theme={theme}
                  tone="danger"
                  icon="warn"
                  title={stepUpCopy.expiredTitle}
                  body="憑證已過期或已被使用，請重新取得。"
                  actions={
                    selectedGrant?.status === "requested" ? (
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="primary"
                        icon="refresh"
                        disabled={acting}
                        onClick={() => {
                          handleGetStepUpProof("platform:break-glass:approve");
                        }}
                      >
                        {stepUpCopy.retry}
                      </CanvasBtn>
                    ) : selectedGrant?.status === "approved" ? (
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="primary"
                        icon="refresh"
                        disabled={acting}
                        onClick={() => {
                          handleGetStepUpProof("platform:break-glass:activate");
                        }}
                      >
                        {stepUpCopy.retry}
                      </CanvasBtn>
                    ) : null
                  }
                />
              ) : null}

              {stepUpState === "VALID" ||
              stepUpState === "VERIFYING" ||
              stepUpState === "EXPIRED" ? (
                <CanvasField
                  theme={theme}
                  label="stepUpReference"
                  required
                  hint={
                    stepUpState === "VERIFYING"
                      ? "驗證中..."
                      : stepUpState === "EXPIRED"
                        ? "已失效"
                        : "有效"
                  }
                >
                  <input
                    type="text"
                    value={stepUpRef || "—"}
                    readOnly
                    disabled
                    style={controlStyle}
                  />
                </CanvasField>
              ) : null}
            </div>

            <div style={footerStyle}>
              <CanvasBtn
                theme={theme}
                variant="secondary"
                onClick={() => {
                  clearStepUp();
                  setSelectedGrant(null);
                }}
              >
                Close
              </CanvasBtn>
              {selectedGrant.status === "requested" ? (
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={
                    acting ||
                    stepUpState !== "VALID" ||
                    stepUpAction !== "platform:break-glass:approve"
                  }
                  onClick={() => void handleApproveGrant(selectedGrant)}
                >
                  {acting ? "Approving…" : "Approve (2nd Person Sign-Off)"}
                </CanvasBtn>
              ) : selectedGrant.status === "approved" ? (
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  danger
                  disabled={
                    acting ||
                    stepUpState !== "VALID" ||
                    stepUpAction !== "platform:break-glass:activate"
                  }
                  onClick={() => void handleActivateGrant(selectedGrant)}
                >
                  {acting ? "Activating…" : "Activate Emergency Session"}
                </CanvasBtn>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
