"use client";

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { formatDateTime, usePlatformAdminClient } from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
import { usePlatformAdminAssistantPage } from "@/components/assistant/route-context";
import {
  CanvasBanner,
  CanvasBtn,
  CanvasCard,
  CanvasField,
  CanvasPageHeader,
  CanvasPill,
  buildCanvasTheme,
  type CanvasTheme,
} from "@drts/ui-web";

type GovernanceTab = "kill-switches" | "knowledge" | "lines" | "retention";

interface DurableKillSwitchItem {
  flagKey: string;
  scope: "global" | "brand" | "line" | "language";
  scopeId: string;
  active: boolean;
  description: string;
  updatedAt: string;
  runtimeEnforced: boolean;
}

interface KnowledgeDocSummary {
  document: {
    documentId: string;
    version: number;
    tenantId: string;
    language: string;
    title: string;
    approvalStatus: "draft" | "approved" | "retired";
    createdBy: string;
    approvedBy: string | null;
    effectiveFrom: string;
    effectiveTo: string | null;
    createdAt: string;
  };
  lastAction: string;
  lastReason: string | null;
  chunkCount: number;
}

interface VoiceLineBindingItem {
  lineBindingId: string;
  providerAccountId: string;
  dnis: string;
  brandId: string;
  operatingProfileId: string;
  queueId: string | null;
  enabled: boolean;
  version: number;
}

interface VoiceResourceScopeItem {
  scopeId: string;
  brandId: string;
  operatingUnitId: string | null;
  grantedBy: string;
  status: string;
  version: number;
}

interface VoiceRouteProfileItem {
  profileId: string;
  version: number;
  languages: string[];
  createdAt?: string;
}

interface ActiveRouteProfileTarget {
  profileId: string;
  version: number;
  published: boolean;
  readOnlySelector: boolean;
}

interface LegalHoldItem {
  holdId: string;
  caseNumber: string;
  evidenceFamily: string;
  subjectRef: string;
  reasonCode: string;
  notes?: string;
  status: "active" | "released";
  placedBy: string;
  placedAt: string;
  releasedBy?: string;
  releasedAt?: string;
}

interface RetentionSweepItem {
  executionId: string;
  family: string;
  mode: "dry-run" | "apply";
  retentionDays: number;
  totalExamined: number;
  purgedCount: number;
  skippedHeldCount: number;
  operatorId: string;
  executedAt: string;
}

interface GovernanceAuditItem {
  auditId: string;
  actionName: string;
  resourceType: string;
  resourceId: string | null;
  actorId: string | null;
  createdAt: string;
}

const theme = buildCanvasTheme({
  surface: "platform",
  density: "compact",
});

const bodyStyle: CSSProperties = {
  padding: "20px 24px 36px",
  display: "grid",
  gap: 16,
};

const tabRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
};

const gridFormStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
  gap: 12,
};

const actionRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8,
  alignItems: "center",
};

const listStackStyle: CSSProperties = {
  display: "grid",
  gap: 10,
};

const rowCardStyle = (th: CanvasTheme): CSSProperties => ({
  border: `1px solid ${th.border}`,
  borderRadius: 10,
  padding: 12,
  background: th.surface,
  display: "flex",
  flexWrap: "wrap",
  justifyContent: "space-between",
  gap: 12,
  alignItems: "center",
});

const inputStyle = (th: CanvasTheme): CSSProperties => ({
  width: "100%",
  boxSizing: "border-box",
  borderRadius: 7,
  border: `1px solid ${th.border}`,
  background: th.surface,
  color: th.text,
  fontFamily: th.fontFamily,
  fontSize: 12.5,
  padding: "8px 10px",
  outline: "none",
});

const textareaStyle = (th: CanvasTheme): CSSProperties => ({
  ...inputStyle(th),
  minHeight: 88,
  resize: "vertical",
});

const mutedTextStyle = (th: CanvasTheme): CSSProperties => ({
  color: th.textMuted,
  fontSize: 12,
});

const monoCodeStyle = (th: CanvasTheme): CSSProperties => ({
  fontFamily: th.monoFamily,
  fontSize: 12,
  color: th.text,
});

function createIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function VoiceGovernancePage() {
  const client = usePlatformAdminClient();
  const { t } = useTranslation();

  const [activeTab, setActiveTab] = useState<GovernanceTab>("kill-switches");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [killSwitches, setKillSwitches] = useState<DurableKillSwitchItem[]>([]);
  const [documents, setDocuments] = useState<KnowledgeDocSummary[]>([]);
  const [lines, setLines] = useState<VoiceLineBindingItem[]>([]);
  const [resourceScopes, setResourceScopes] = useState<
    VoiceResourceScopeItem[]
  >([]);
  const [routeProfiles, setRouteProfiles] = useState<VoiceRouteProfileItem[]>(
    [],
  );
  const [activeRouteTarget, setActiveRouteTarget] =
    useState<ActiveRouteProfileTarget | null>(null);
  const [legalHolds, setLegalHolds] = useState<LegalHoldItem[]>([]);
  const [executions, setExecutions] = useState<RetentionSweepItem[]>([]);
  const [auditRecords, setAuditRecords] = useState<GovernanceAuditItem[]>([]);

  // Kill switch form state (only runtime-enforced scopes: global, brand, line)
  const [ksScope, setKsScope] = useState<"global" | "brand" | "line">("global");
  const [ksScopeId, setKsScopeId] = useState("");
  const [ksActive, setKsActive] = useState<"stop" | "resume">("stop");
  const [ksReason, setKsReason] = useState("");

  // Knowledge form state
  const [docFilterStatus, setDocFilterStatus] = useState<
    "" | "draft" | "approved" | "retired"
  >("");
  const [docTenantId, setDocTenantId] = useState("tenant-default");
  const [docLanguage, setDocLanguage] = useState("zh-TW");
  const [docTitle, setDocTitle] = useState("");
  const [docHeading, setDocHeading] = useState("");
  const [docBody, setDocBody] = useState("");
  const [docAliases, setDocAliases] = useState("");
  const [docActionReason, setDocActionReason] = useState("");

  // Line binding form state
  const [lineProvider, setLineProvider] = useState("twm-sip-prod");
  const [lineDnis, setLineDnis] = useState("");
  const [lineBrandId, setLineBrandId] = useState("");
  const [lineOperatingProfileId, setLineOperatingProfileId] =
    useState("default-voice-v1");
  const [lineQueueId, setLineQueueId] = useState("human-fallback-main");

  // Immutable route profile publish form state
  const [profileId, setProfileId] = useState(
    "00000000-0000-4000-8000-000000000001",
  );
  const [profileVersion, setProfileVersion] = useState("1");
  const [profileLanguages, setProfileLanguages] = useState("zh-TW,nan");

  // Retention / legal hold form state
  const [holdCaseNumber, setHoldCaseNumber] = useState("");
  const [holdFamily, setHoldFamily] = useState("voice_transcript");
  const [holdSubjectRef, setHoldSubjectRef] = useState("");
  const [holdReasonCode, setHoldReasonCode] = useState("complaint_escalation");
  const [holdNotes, setHoldNotes] = useState("");
  const [sweepFamily, setSweepFamily] = useState("voice_transcript");
  const [sweepMode, setSweepMode] = useState<"dry-run" | "apply">("dry-run");

  usePlatformAdminAssistantPage({
    pageId: "voice-governance",
    getContextSnapshot: () => ({
      activeTab,
      selection: [],
      filters: docFilterStatus ? { approvalStatus: docFilterStatus } : {},
    }),
  });

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const statusQuery = docFilterStatus
        ? `?approvalStatus=${encodeURIComponent(docFilterStatus)}`
        : "";
      const [
        ksRes,
        docRes,
        lineRes,
        scopeRes,
        profileRes,
        holdRes,
        execRes,
        auditRes,
      ] = await Promise.all([
        client.get<{ items: DurableKillSwitchItem[] }>(
          "/api/admin/voice/governance/kill-switches",
        ),
        client.get<{ items: KnowledgeDocSummary[] }>(
          `/api/admin/voice/knowledge/documents${statusQuery}`,
        ),
        client.get<{ items: VoiceLineBindingItem[] }>(
          "/api/admin/voice/governance/lines",
        ),
        client.get<{ items: VoiceResourceScopeItem[] }>(
          "/api/admin/voice/governance/resource-scopes",
        ),
        client.get<{
          items: VoiceRouteProfileItem[];
          activeRuntimeTarget?: ActiveRouteProfileTarget;
        }>("/api/admin/voice/governance/route-profiles"),
        client.get<{ items: LegalHoldItem[] }>(
          "/api/admin/voice/governance/legal-holds",
        ),
        client.get<{ items: RetentionSweepItem[] }>(
          "/api/admin/voice/governance/retention/executions",
        ),
        client.get<{ items: GovernanceAuditItem[] }>(
          "/api/admin/voice/governance/audit",
        ),
      ]);

      setKillSwitches(ksRes.items ?? []);
      setDocuments(docRes.items ?? []);
      setLines(lineRes.items ?? []);
      setResourceScopes(scopeRes.items ?? []);
      setRouteProfiles(profileRes.items ?? []);
      setActiveRouteTarget(profileRes.activeRuntimeTarget ?? null);
      setLegalHolds(holdRes.items ?? []);
      setExecutions(execRes.items ?? []);
      setAuditRecords(auditRes.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, docFilterStatus]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const runAction = useCallback(
    async (fn: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      setFeedback(null);
      try {
        await fn();
        setFeedback(t("voiceGovernance.actionSuccess"));
        await loadAll();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, t],
  );

  return (
    <div style={bodyStyle}>
      <CanvasPageHeader
        theme={theme}
        title={t("voiceGovernance.pageTitle")}
        subtitle={t("voiceGovernance.pageSubtitle")}
        actions={
          <CanvasBtn
            theme={theme}
            variant="secondary"
            disabled={loading || busy}
            onClick={() => void loadAll()}
          >
            {t("voiceGovernance.refresh")}
          </CanvasBtn>
        }
      />

      {error ? (
        <CanvasBanner theme={theme} tone="danger" title={error} body={error} />
      ) : null}
      {feedback ? (
        <CanvasBanner
          theme={theme}
          tone="success"
          title={feedback}
          body={feedback}
        />
      ) : null}

      <div style={tabRowStyle}>
        {(
          [
            ["kill-switches", "voiceGovernance.tab.killSwitches"],
            ["knowledge", "voiceGovernance.tab.knowledge"],
            ["lines", "voiceGovernance.tab.lines"],
            ["retention", "voiceGovernance.tab.retention"],
          ] as const
        ).map(([tabKey, labelKey]) => (
          <CanvasBtn
            key={tabKey}
            theme={theme}
            variant={activeTab === tabKey ? "primary" : "secondary"}
            onClick={() => setActiveTab(tabKey)}
          >
            {t(labelKey)}
          </CanvasBtn>
        ))}
      </div>

      {loading ? (
        <div style={mutedTextStyle(theme)}>{t("voiceGovernance.loading")}</div>
      ) : null}

      {activeTab === "kill-switches" ? (
        <CanvasCard
          theme={theme}
          title={t("voiceGovernance.killSwitch.title")}
          subtitle={t("voiceGovernance.killSwitch.subtitle")}
        >
          <div style={listStackStyle}>
            <div style={gridFormStyle}>
              <CanvasField
                theme={theme}
                label={t("voiceGovernance.killSwitch.scope")}
              >
                <select
                  aria-label={t("voiceGovernance.killSwitch.scope")}
                  style={inputStyle(theme)}
                  value={ksScope}
                  onChange={(e) =>
                    setKsScope(e.target.value as "global" | "brand" | "line")
                  }
                >
                  <option value="global">
                    {t("voiceGovernance.killSwitch.scopeGlobal")}
                  </option>
                  <option value="brand">
                    {t("voiceGovernance.killSwitch.scopeBrand")}
                  </option>
                  <option value="line">
                    {t("voiceGovernance.killSwitch.scopeLine")}
                  </option>
                </select>
              </CanvasField>

              {ksScope !== "global" ? (
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.killSwitch.scopeId")}
                >
                  <input
                    aria-label={t("voiceGovernance.killSwitch.scopeId")}
                    style={inputStyle(theme)}
                    value={ksScopeId}
                    placeholder={t(
                      "voiceGovernance.killSwitch.scopeIdPlaceholder",
                    )}
                    onChange={(e) => setKsScopeId(e.target.value)}
                  />
                </CanvasField>
              ) : null}

              <CanvasField
                theme={theme}
                label={t("voiceGovernance.killSwitch.action")}
              >
                <select
                  aria-label={t("voiceGovernance.killSwitch.action")}
                  style={inputStyle(theme)}
                  value={ksActive}
                  onChange={(e) =>
                    setKsActive(e.target.value as "stop" | "resume")
                  }
                >
                  <option value="stop">
                    {t("voiceGovernance.killSwitch.stop")}
                  </option>
                  <option value="resume">
                    {t("voiceGovernance.killSwitch.resume")}
                  </option>
                </select>
              </CanvasField>

              <CanvasField
                theme={theme}
                label={t("voiceGovernance.killSwitch.reason")}
              >
                <input
                  aria-label={t("voiceGovernance.killSwitch.reason")}
                  style={inputStyle(theme)}
                  value={ksReason}
                  placeholder={t(
                    "voiceGovernance.killSwitch.reasonPlaceholder",
                  )}
                  onChange={(e) => setKsReason(e.target.value)}
                />
              </CanvasField>
            </div>

            <div style={actionRowStyle}>
              <CanvasBtn
                theme={theme}
                variant="primary"
                disabled={busy || !ksReason.trim()}
                onClick={() =>
                  void runAction(async () => {
                    await client.post(
                      "/api/admin/voice/governance/kill-switches",
                      {
                        body: {
                          scope: ksScope,
                          ...(ksScope !== "global"
                            ? { scopeId: ksScopeId.trim() }
                            : {}),
                          active: ksActive === "stop",
                          reason: ksReason.trim(),
                        },
                      },
                    );
                    setKsReason("");
                  })
                }
              >
                {t("voiceGovernance.killSwitch.submit")}
              </CanvasBtn>
            </div>

            {killSwitches.length === 0 ? (
              <div style={mutedTextStyle(theme)}>
                {t("voiceGovernance.killSwitch.empty")}
              </div>
            ) : (
              killSwitches.map((item) => (
                <div key={item.flagKey} style={rowCardStyle(theme)}>
                  <div>
                    <div style={monoCodeStyle(theme)}>{item.flagKey}</div>
                    <div style={mutedTextStyle(theme)}>
                      {item.description} · {formatDateTime(item.updatedAt)}
                    </div>
                  </div>
                  <div style={actionRowStyle}>
                    <CanvasPill
                      theme={theme}
                      tone={item.runtimeEnforced ? "accent" : "neutral"}
                    >
                      {item.runtimeEnforced
                        ? t("voiceGovernance.runtimeEnforcedBadge")
                        : t("voiceGovernance.readOnlyBadge")}
                    </CanvasPill>
                    <CanvasPill
                      theme={theme}
                      tone={item.active ? "danger" : "success"}
                    >
                      {item.active
                        ? t("voiceGovernance.killSwitch.active")
                        : t("voiceGovernance.killSwitch.inactive")}
                    </CanvasPill>
                  </div>
                </div>
              ))
            )}
          </div>
        </CanvasCard>
      ) : null}

      {activeTab === "knowledge" ? (
        <CanvasCard
          theme={theme}
          title={t("voiceGovernance.knowledge.title")}
          subtitle={t("voiceGovernance.knowledge.subtitle")}
        >
          <div style={listStackStyle}>
            <div style={mutedTextStyle(theme)}>
              {t("voiceGovernance.knowledge.fourEyesNote")}
            </div>

            <div style={gridFormStyle}>
              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.tenantId")}
              >
                <input
                  aria-label={t("voiceGovernance.knowledge.tenantId")}
                  style={inputStyle(theme)}
                  value={docTenantId}
                  onChange={(e) => setDocTenantId(e.target.value)}
                />
              </CanvasField>
              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.language")}
              >
                <input
                  aria-label={t("voiceGovernance.knowledge.language")}
                  style={inputStyle(theme)}
                  value={docLanguage}
                  onChange={(e) => setDocLanguage(e.target.value)}
                />
              </CanvasField>
              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.docTitle")}
              >
                <input
                  aria-label={t("voiceGovernance.knowledge.docTitle")}
                  style={inputStyle(theme)}
                  value={docTitle}
                  onChange={(e) => setDocTitle(e.target.value)}
                />
              </CanvasField>
              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.heading")}
              >
                <input
                  aria-label={t("voiceGovernance.knowledge.heading")}
                  style={inputStyle(theme)}
                  value={docHeading}
                  onChange={(e) => setDocHeading(e.target.value)}
                />
              </CanvasField>
            </div>

            <CanvasField
              theme={theme}
              label={t("voiceGovernance.knowledge.body")}
            >
              <textarea
                aria-label={t("voiceGovernance.knowledge.body")}
                style={textareaStyle(theme)}
                value={docBody}
                onChange={(e) => setDocBody(e.target.value)}
              />
            </CanvasField>

            <CanvasField
              theme={theme}
              label={t("voiceGovernance.knowledge.aliases")}
            >
              <input
                aria-label={t("voiceGovernance.knowledge.aliases")}
                style={inputStyle(theme)}
                value={docAliases}
                onChange={(e) => setDocAliases(e.target.value)}
              />
            </CanvasField>

            <div style={actionRowStyle}>
              <CanvasBtn
                theme={theme}
                variant="secondary"
                disabled={busy || !docBody.trim()}
                onClick={() =>
                  void runAction(async () => {
                    const existingAliases = docAliases
                      .split(",")
                      .map((a) => a.trim())
                      .filter(Boolean);
                    const res = await client.post<{ suggestions: string[] }>(
                      "/api/admin/voice/knowledge/aliases/suggest",
                      {
                        body: {
                          heading: docHeading.trim() || null,
                          body: docBody.trim(),
                          existingAliases,
                        },
                      },
                    );
                    const merged = Array.from(
                      new Set([...existingAliases, ...(res.suggestions ?? [])]),
                    );
                    setDocAliases(merged.join(", "));
                  })
                }
              >
                {t("voiceGovernance.knowledge.suggestAliases")}
              </CanvasBtn>

              <CanvasBtn
                theme={theme}
                variant="primary"
                disabled={busy || !docTitle.trim() || !docBody.trim()}
                onClick={() =>
                  void runAction(async () => {
                    const aliases = docAliases
                      .split(",")
                      .map((a) => a.trim())
                      .filter(Boolean);
                    await client.post("/api/admin/voice/knowledge/documents", {
                      body: {
                        tenantId: docTenantId.trim(),
                        language: docLanguage.trim(),
                        visibility: "passenger",
                        title: docTitle.trim(),
                        chunks: [
                          {
                            ordinal: 1,
                            heading: docHeading.trim() || null,
                            body: docBody.trim(),
                            aliases,
                          },
                        ],
                      },
                      headers: {
                        "Idempotency-Key": createIdempotencyKey("rag-doc"),
                      },
                    });
                    setDocTitle("");
                    setDocHeading("");
                    setDocBody("");
                    setDocAliases("");
                  })
                }
              >
                {t("voiceGovernance.knowledge.submitDoc")}
              </CanvasBtn>
            </div>

            <div style={gridFormStyle}>
              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.filterStatus")}
              >
                <select
                  aria-label={t("voiceGovernance.knowledge.filterStatus")}
                  style={inputStyle(theme)}
                  value={docFilterStatus}
                  onChange={(e) =>
                    setDocFilterStatus(
                      e.target.value as "" | "draft" | "approved" | "retired",
                    )
                  }
                >
                  <option value="">
                    {t("voiceGovernance.knowledge.filterAll")}
                  </option>
                  <option value="draft">
                    {t("voiceGovernance.knowledge.statusDraft")}
                  </option>
                  <option value="approved">
                    {t("voiceGovernance.knowledge.statusApproved")}
                  </option>
                  <option value="retired">
                    {t("voiceGovernance.knowledge.statusRetired")}
                  </option>
                </select>
              </CanvasField>

              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.actionReason")}
              >
                <input
                  aria-label={t("voiceGovernance.knowledge.actionReason")}
                  style={inputStyle(theme)}
                  value={docActionReason}
                  onChange={(e) => setDocActionReason(e.target.value)}
                />
              </CanvasField>
            </div>

            {documents.length === 0 ? (
              <div style={mutedTextStyle(theme)}>
                {t("voiceGovernance.knowledge.empty")}
              </div>
            ) : (
              documents.map((item) => (
                <div
                  key={`${item.document.documentId}:${item.document.version}`}
                  style={rowCardStyle(theme)}
                >
                  <div>
                    <div style={monoCodeStyle(theme)}>
                      {item.document.title} (v{item.document.version})
                    </div>
                    <div style={mutedTextStyle(theme)}>
                      {item.document.tenantId} · {item.document.language} ·{" "}
                      {item.document.createdBy} ·{" "}
                      {formatDateTime(item.document.createdAt)}
                    </div>
                  </div>
                  <div style={actionRowStyle}>
                    <CanvasPill
                      theme={theme}
                      tone={
                        item.document.approvalStatus === "approved"
                          ? "success"
                          : item.document.approvalStatus === "retired"
                            ? "neutral"
                            : "warn"
                      }
                    >
                      {item.document.approvalStatus === "approved"
                        ? t("voiceGovernance.knowledge.statusApproved")
                        : item.document.approvalStatus === "retired"
                          ? t("voiceGovernance.knowledge.statusRetired")
                          : t("voiceGovernance.knowledge.statusDraft")}
                    </CanvasPill>
                    {item.document.approvalStatus === "draft" ? (
                      <>
                        <CanvasBtn
                          theme={theme}
                          variant="primary"
                          disabled={busy}
                          onClick={() =>
                            void runAction(async () => {
                              await client.post(
                                `/api/admin/voice/knowledge/documents/${item.document.documentId}/versions/${item.document.version}/approve`,
                                {
                                  body: {
                                    reason: docActionReason.trim() || undefined,
                                  },
                                },
                              );
                            })
                          }
                        >
                          {t("voiceGovernance.knowledge.approve")}
                        </CanvasBtn>
                        <CanvasBtn
                          theme={theme}
                          variant="secondary"
                          disabled={busy || !docActionReason.trim()}
                          onClick={() =>
                            void runAction(async () => {
                              await client.post(
                                `/api/admin/voice/knowledge/documents/${item.document.documentId}/versions/${item.document.version}/reject`,
                                { body: { reason: docActionReason.trim() } },
                              );
                            })
                          }
                        >
                          {t("voiceGovernance.knowledge.reject")}
                        </CanvasBtn>
                      </>
                    ) : null}
                    {item.document.approvalStatus === "approved" ? (
                      <CanvasBtn
                        theme={theme}
                        variant="secondary"
                        disabled={busy || !docActionReason.trim()}
                        onClick={() =>
                          void runAction(async () => {
                            await client.post(
                              `/api/admin/voice/knowledge/documents/${item.document.documentId}/versions/${item.document.version}/retire`,
                              { body: { reason: docActionReason.trim() } },
                            );
                          })
                        }
                      >
                        {t("voiceGovernance.knowledge.retire")}
                      </CanvasBtn>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </div>
        </CanvasCard>
      ) : null}

      {activeTab === "lines" ? (
        <div style={listStackStyle}>
          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.lines.title")}
            subtitle={t("voiceGovernance.lines.subtitle")}
          >
            <div style={listStackStyle}>
              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.providerAccountId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.providerAccountId")}
                    style={inputStyle(theme)}
                    value={lineProvider}
                    onChange={(e) => setLineProvider(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.dnis")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.dnis")}
                    style={inputStyle(theme)}
                    value={lineDnis}
                    onChange={(e) => setLineDnis(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.brandId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.brandId")}
                    style={inputStyle(theme)}
                    value={lineBrandId}
                    onChange={(e) => setLineBrandId(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.operatingProfileId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.operatingProfileId")}
                    style={inputStyle(theme)}
                    value={lineOperatingProfileId}
                    onChange={(e) => setLineOperatingProfileId(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.queueId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.queueId")}
                    style={inputStyle(theme)}
                    value={lineQueueId}
                    onChange={(e) => setLineQueueId(e.target.value)}
                  />
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={
                    busy ||
                    !lineProvider.trim() ||
                    !lineDnis.trim() ||
                    !lineBrandId.trim()
                  }
                  onClick={() =>
                    void runAction(async () => {
                      await client.post("/api/admin/voice/governance/lines", {
                        body: {
                          providerAccountId: lineProvider.trim(),
                          dnis: lineDnis.trim(),
                          brandId: lineBrandId.trim(),
                          operatingProfileId: lineOperatingProfileId.trim(),
                          queueId: lineQueueId.trim() || null,
                          enabled: true,
                        },
                      });
                      setLineDnis("");
                    })
                  }
                >
                  {t("voiceGovernance.lines.submit")}
                </CanvasBtn>
              </div>

              {lines.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.lines.empty")}
                </div>
              ) : (
                lines.map((line) => (
                  <div key={line.lineBindingId} style={rowCardStyle(theme)}>
                    <div>
                      <div style={monoCodeStyle(theme)}>
                        {line.providerAccountId} / {line.dnis}
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {line.brandId} · {line.operatingProfileId} · v
                        {line.version}
                      </div>
                    </div>
                    <div style={actionRowStyle}>
                      <CanvasPill
                        theme={theme}
                        tone={line.enabled ? "success" : "neutral"}
                      >
                        {line.enabled
                          ? t("voiceGovernance.lines.enabled")
                          : t("voiceGovernance.lines.disabled")}
                      </CanvasPill>
                      <CanvasBtn
                        theme={theme}
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            await client.patch(
                              `/api/admin/voice/governance/lines/${line.lineBindingId}`,
                              { body: { enabled: !line.enabled } },
                            );
                          })
                        }
                      >
                        {line.enabled
                          ? t("voiceGovernance.lines.disable")
                          : t("voiceGovernance.lines.enable")}
                      </CanvasBtn>
                    </div>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.lines.profilesTitle")}
            subtitle={t("voiceGovernance.lines.profilesSubtitle")}
          >
            <div style={listStackStyle}>
              {activeRouteTarget ? (
                <div style={rowCardStyle(theme)}>
                  <div>
                    <div style={mutedTextStyle(theme)}>
                      {t("voiceGovernance.lines.activeTarget")}
                    </div>
                    <div style={monoCodeStyle(theme)}>
                      {activeRouteTarget.profileId} (v
                      {activeRouteTarget.version})
                    </div>
                  </div>
                  <div style={actionRowStyle}>
                    <CanvasPill theme={theme} tone="neutral">
                      {t("voiceGovernance.readOnlyBadge")}
                    </CanvasPill>
                    <CanvasPill
                      theme={theme}
                      tone={activeRouteTarget.published ? "success" : "warn"}
                    >
                      {activeRouteTarget.published
                        ? t("voiceGovernance.lines.targetPublished")
                        : t("voiceGovernance.lines.targetMissing")}
                    </CanvasPill>
                  </div>
                </div>
              ) : null}

              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.profileId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.profileId")}
                    style={inputStyle(theme)}
                    value={profileId}
                    onChange={(e) => setProfileId(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.profileVersion")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.profileVersion")}
                    style={inputStyle(theme)}
                    type="number"
                    min={1}
                    value={profileVersion}
                    onChange={(e) => setProfileVersion(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.profileLanguages")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.profileLanguages")}
                    style={inputStyle(theme)}
                    value={profileLanguages}
                    onChange={(e) => setProfileLanguages(e.target.value)}
                  />
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={busy || !profileId.trim()}
                  onClick={() =>
                    void runAction(async () => {
                      const langs = profileLanguages
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean);
                      await client.post(
                        "/api/admin/voice/governance/route-profiles",
                        {
                          body: {
                            profileId: profileId.trim(),
                            version: Number(profileVersion),
                            languages: langs,
                            models: {},
                            retryPolicy: {},
                            capabilities: {},
                            recordingPolicy: {},
                            humanFallback: {},
                          },
                          headers: {
                            "Idempotency-Key":
                              createIdempotencyKey("route-profile"),
                          },
                        },
                      );
                    })
                  }
                >
                  {t("voiceGovernance.lines.publishProfile")}
                </CanvasBtn>
              </div>

              <div style={mutedTextStyle(theme)}>
                {t("voiceGovernance.lines.profilesCount", {
                  count: routeProfiles.length,
                })}
              </div>

              {routeProfiles.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.lines.profilesEmpty")}
                </div>
              ) : (
                routeProfiles.map((profile) => (
                  <div
                    key={`${profile.profileId}:${profile.version}`}
                    style={rowCardStyle(theme)}
                  >
                    <div>
                      <div style={monoCodeStyle(theme)}>
                        {profile.profileId} (v{profile.version})
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {profile.languages.join(", ")} ·{" "}
                        {formatDateTime(profile.createdAt ?? "")}
                      </div>
                    </div>
                    <CanvasPill theme={theme} tone="accent">
                      {t("voiceGovernance.runtimeEnforcedBadge")}
                    </CanvasPill>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.lines.scopesTitle")}
            subtitle={t("voiceGovernance.lines.scopesSubtitle")}
          >
            <div style={listStackStyle}>
              <div style={actionRowStyle}>
                <CanvasPill theme={theme} tone="neutral">
                  {t("voiceGovernance.readOnlyBadge")}
                </CanvasPill>
                <span style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.lines.scopesCount", {
                    count: resourceScopes.length,
                  })}
                </span>
              </div>
              {resourceScopes.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.lines.scopesEmpty")}
                </div>
              ) : (
                resourceScopes.map((scope) => (
                  <div key={scope.scopeId} style={rowCardStyle(theme)}>
                    <div>
                      <div style={monoCodeStyle(theme)}>
                        {scope.brandId} ({scope.scopeId})
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {scope.grantedBy} · v{scope.version}
                      </div>
                    </div>
                    <CanvasPill
                      theme={theme}
                      tone={scope.status === "active" ? "success" : "neutral"}
                    >
                      {scope.status}
                    </CanvasPill>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>
        </div>
      ) : null}

      {activeTab === "retention" ? (
        <div style={listStackStyle}>
          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.retention.title")}
            subtitle={t("voiceGovernance.retention.subtitle")}
          >
            <div style={listStackStyle}>
              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.caseNumber")}
                >
                  <input
                    aria-label={t("voiceGovernance.retention.caseNumber")}
                    style={inputStyle(theme)}
                    value={holdCaseNumber}
                    onChange={(e) => setHoldCaseNumber(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.family")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.family")}
                    style={inputStyle(theme)}
                    value={holdFamily}
                    onChange={(e) => setHoldFamily(e.target.value)}
                  >
                    <option value="voice_transcript">
                      {t("voiceGovernance.retention.familyTranscript")}
                    </option>
                    <option value="voice_booking_evidence">
                      {t("voiceGovernance.retention.familyBookingEvidence")}
                    </option>
                    <option value="call_recording">
                      {t("voiceGovernance.retention.familyCallRecording")}
                    </option>
                  </select>
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.subjectRef")}
                >
                  <input
                    aria-label={t("voiceGovernance.retention.subjectRef")}
                    style={inputStyle(theme)}
                    value={holdSubjectRef}
                    onChange={(e) => setHoldSubjectRef(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.reasonCode")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.reasonCode")}
                    style={inputStyle(theme)}
                    value={holdReasonCode}
                    onChange={(e) => setHoldReasonCode(e.target.value)}
                  >
                    <option value="complaint_escalation">
                      {t("voiceGovernance.retention.reasonComplaint")}
                    </option>
                    <option value="regulatory_inquiry">
                      {t("voiceGovernance.retention.reasonRegulatory")}
                    </option>
                    <option value="settlement_dispute">
                      {t("voiceGovernance.retention.reasonDispute")}
                    </option>
                    <option value="internal_investigation">
                      {t("voiceGovernance.retention.reasonInvestigation")}
                    </option>
                    <option value="other">
                      {t("voiceGovernance.retention.reasonOther")}
                    </option>
                  </select>
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.notes")}
                >
                  <input
                    aria-label={t("voiceGovernance.retention.notes")}
                    style={inputStyle(theme)}
                    value={holdNotes}
                    onChange={(e) => setHoldNotes(e.target.value)}
                  />
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={
                    busy || !holdCaseNumber.trim() || !holdSubjectRef.trim()
                  }
                  onClick={() =>
                    void runAction(async () => {
                      await client.post(
                        "/api/admin/voice/governance/legal-holds",
                        {
                          body: {
                            caseNumber: holdCaseNumber.trim(),
                            evidenceFamily: holdFamily,
                            subjectRef: holdSubjectRef.trim(),
                            reasonCode: holdReasonCode,
                            notes: holdNotes.trim() || undefined,
                          },
                        },
                      );
                      setHoldCaseNumber("");
                      setHoldSubjectRef("");
                      setHoldNotes("");
                    })
                  }
                >
                  {t("voiceGovernance.retention.placeHold")}
                </CanvasBtn>
              </div>

              {legalHolds.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.retention.holdsEmpty")}
                </div>
              ) : (
                legalHolds.map((hold) => (
                  <div key={hold.holdId} style={rowCardStyle(theme)}>
                    <div>
                      <div style={monoCodeStyle(theme)}>
                        {hold.caseNumber} · {hold.evidenceFamily} ·{" "}
                        {hold.subjectRef}
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {hold.placedBy} · {formatDateTime(hold.placedAt)}
                      </div>
                    </div>
                    <div style={actionRowStyle}>
                      <CanvasPill
                        theme={theme}
                        tone={hold.status === "active" ? "warn" : "neutral"}
                      >
                        {hold.status}
                      </CanvasPill>
                      {hold.status === "active" ? (
                        <CanvasBtn
                          theme={theme}
                          variant="secondary"
                          disabled={busy}
                          onClick={() =>
                            void runAction(async () => {
                              await client.post(
                                `/api/admin/voice/governance/legal-holds/${hold.holdId}/release`,
                                {
                                  body: {
                                    notes: holdNotes.trim() || undefined,
                                  },
                                },
                              );
                            })
                          }
                        >
                          {t("voiceGovernance.retention.releaseHold")}
                        </CanvasBtn>
                      ) : null}
                    </div>
                  </div>
                ))
              )}

              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.family")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.family")}
                    style={inputStyle(theme)}
                    value={sweepFamily}
                    onChange={(e) => setSweepFamily(e.target.value)}
                  >
                    <option value="voice_transcript">
                      {t("voiceGovernance.retention.familyTranscript")}
                    </option>
                    <option value="voice_booking_evidence">
                      {t("voiceGovernance.retention.familyBookingEvidence")}
                    </option>
                    <option value="call_recording">
                      {t("voiceGovernance.retention.familyCallRecording")}
                    </option>
                  </select>
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.sweepMode")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.sweepMode")}
                    style={inputStyle(theme)}
                    value={sweepMode}
                    onChange={(e) =>
                      setSweepMode(e.target.value as "dry-run" | "apply")
                    }
                  >
                    <option value="dry-run">
                      {t("voiceGovernance.retention.modeDryRun")}
                    </option>
                    <option value="apply">
                      {t("voiceGovernance.retention.modeApply")}
                    </option>
                  </select>
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      await client.post(
                        "/api/admin/voice/governance/retention/sweep",
                        {
                          body: { family: sweepFamily, mode: sweepMode },
                          headers: {
                            "Idempotency-Key":
                              createIdempotencyKey("ret-sweep"),
                          },
                        },
                      );
                    })
                  }
                >
                  {t("voiceGovernance.retention.runSweep")}
                </CanvasBtn>
              </div>
            </div>
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.retention.executionsTitle")}
          >
            <div style={listStackStyle}>
              {executions.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.retention.executionsEmpty")}
                </div>
              ) : (
                executions.map((exec) => (
                  <div key={exec.executionId} style={rowCardStyle(theme)}>
                    <div>
                      <div style={monoCodeStyle(theme)}>
                        {exec.family} ({exec.mode})
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {exec.operatorId} · {formatDateTime(exec.executedAt)} ·
                        examined={exec.totalExamined} purged={exec.purgedCount}{" "}
                        held={exec.skippedHeldCount}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.retention.auditTitle")}
          >
            <div style={listStackStyle}>
              {auditRecords.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.retention.auditEmpty")}
                </div>
              ) : (
                auditRecords.map((entry) => (
                  <div key={entry.auditId} style={rowCardStyle(theme)}>
                    <div>
                      <div style={monoCodeStyle(theme)}>
                        {entry.actionName} · {entry.resourceType}
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {entry.actorId ?? "system"} ·{" "}
                        {formatDateTime(entry.createdAt)}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>
        </div>
      ) : null}
    </div>
  );
}
