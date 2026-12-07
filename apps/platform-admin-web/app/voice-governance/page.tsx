"use client";

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { formatDateTime, usePlatformAdminClient } from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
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
  background: th.bgRaised,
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
  background: th.bgRaised,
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

export default function VoiceGovernancePage() {
  const client = usePlatformAdminClient();
  const { t } = useTranslation();

  const [tab, setTab] = useState<GovernanceTab>("kill-switches");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [killSwitches, setKillSwitches] = useState<DurableKillSwitchItem[]>([]);
  const [ksScope, setKsScope] = useState<
    "global" | "brand" | "line" | "language"
  >("global");
  const [ksScopeId, setKsScopeId] = useState("");
  const [ksActive, setKsActive] = useState<"true" | "false">("true");
  const [ksReason, setKsReason] = useState("");

  const [docs, setDocs] = useState<KnowledgeDocSummary[]>([]);
  const [docStatusFilter, setDocStatusFilter] = useState("");
  const [docTenantId, setDocTenantId] = useState("tenant-alpha");
  const [docLanguage, setDocLanguage] = useState("zh-TW");
  const [docTitle, setDocTitle] = useState("");
  const [docHeading, setDocHeading] = useState("");
  const [docBody, setDocBody] = useState("");
  const [docAliases, setDocAliases] = useState("");
  const [docActionReason, setDocActionReason] = useState("");

  const [lines, setLines] = useState<VoiceLineBindingItem[]>([]);
  const [scopeCount, setScopeCount] = useState(0);
  const [profileCount, setProfileCount] = useState(0);
  const [lineProviderId, setLineProviderId] = useState("");
  const [lineDnis, setLineDnis] = useState("");
  const [lineBrandId, setLineBrandId] = useState("");
  const [lineProfileId, setLineProfileId] = useState("");
  const [lineQueueId, setLineQueueId] = useState("");

  const [holds, setHolds] = useState<LegalHoldItem[]>([]);
  const [executions, setExecutions] = useState<RetentionSweepItem[]>([]);
  const [holdCaseNumber, setHoldCaseNumber] = useState("");
  const [holdFamily, setHoldFamily] = useState("voice_transcript");
  const [holdSubjectRef, setHoldSubjectRef] = useState("");
  const [holdReasonCode, setHoldReasonCode] = useState("complaint_escalation");
  const [holdNotes, setHoldNotes] = useState("");
  const [sweepFamily, setSweepFamily] = useState("voice_transcript");
  const [sweepMode, setSweepMode] = useState<"dry-run" | "apply">("dry-run");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const statusQuery = docStatusFilter
        ? `?approvalStatus=${encodeURIComponent(docStatusFilter)}`
        : "";
      const [
        ksRes,
        docsRes,
        linesRes,
        scopesRes,
        profilesRes,
        holdsRes,
        execRes,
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
        client.get<{ items: unknown[] }>(
          "/api/admin/voice/governance/resource-scopes",
        ),
        client.get<{ items: unknown[] }>(
          "/api/admin/voice/governance/route-profiles",
        ),
        client.get<{ items: LegalHoldItem[] }>(
          "/api/admin/voice/governance/legal-holds",
        ),
        client.get<{ items: RetentionSweepItem[] }>(
          "/api/admin/voice/governance/retention/executions",
        ),
      ]);

      setKillSwitches(ksRes.items ?? []);
      setDocs(docsRes.items ?? []);
      setLines(linesRes.items ?? []);
      setScopeCount((scopesRes.items ?? []).length);
      setProfileCount((profilesRes.items ?? []).length);
      setHolds(holdsRes.items ?? []);
      setExecutions(execRes.items ?? []);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client, docStatusFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function runAction(work: () => Promise<void>) {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await work();
      setNotice(t("voiceGovernance.actionSuccess"));
      await loadAll();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("voiceGovernance.pageTitle")}
        subtitle={t("voiceGovernance.pageSubtitle")}
        actions={
          <CanvasBtn
            theme={theme}
            variant="secondary"
            icon="arrow"
            onClick={() => void loadAll()}
            disabled={loading}
          >
            {t("voiceGovernance.refresh")}
          </CanvasBtn>
        }
      />

      <div style={bodyStyle}>
        <div style={tabRowStyle}>
          <CanvasBtn
            theme={theme}
            variant={tab === "kill-switches" ? "primary" : "secondary"}
            onClick={() => setTab("kill-switches")}
          >
            {t("voiceGovernance.tab.killSwitches")}
          </CanvasBtn>
          <CanvasBtn
            theme={theme}
            variant={tab === "knowledge" ? "primary" : "secondary"}
            onClick={() => setTab("knowledge")}
          >
            {t("voiceGovernance.tab.knowledge")}
          </CanvasBtn>
          <CanvasBtn
            theme={theme}
            variant={tab === "lines" ? "primary" : "secondary"}
            onClick={() => setTab("lines")}
          >
            {t("voiceGovernance.tab.lines")}
          </CanvasBtn>
          <CanvasBtn
            theme={theme}
            variant={tab === "retention" ? "primary" : "secondary"}
            onClick={() => setTab("retention")}
          >
            {t("voiceGovernance.tab.retention")}
          </CanvasBtn>
        </div>

        {error ? (
          <CanvasBanner theme={theme} tone="danger" title={error} />
        ) : null}

        {notice ? (
          <CanvasBanner theme={theme} tone="success" title={notice} />
        ) : null}

        {loading &&
        killSwitches.length === 0 &&
        docs.length === 0 &&
        lines.length === 0 &&
        holds.length === 0 ? (
          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.pageTitle")}
            subtitle={t("voiceGovernance.loading")}
          >
            <div style={mutedTextStyle(theme)}>
              {t("voiceGovernance.loading")}
            </div>
          </CanvasCard>
        ) : null}

        {tab === "kill-switches" ? (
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
                    value={ksScope}
                    onChange={(e) =>
                      setKsScope(
                        e.target.value as
                          | "global"
                          | "brand"
                          | "line"
                          | "language",
                      )
                    }
                    style={inputStyle(theme)}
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
                    <option value="language">
                      {t("voiceGovernance.killSwitch.scopeLanguage")}
                    </option>
                  </select>
                </CanvasField>

                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.killSwitch.scopeId")}
                >
                  <input
                    aria-label={t("voiceGovernance.killSwitch.scopeId")}
                    placeholder={t(
                      "voiceGovernance.killSwitch.scopeIdPlaceholder",
                    )}
                    value={ksScopeId}
                    disabled={ksScope === "global"}
                    onChange={(e) => setKsScopeId(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>

                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.killSwitch.action")}
                >
                  <select
                    aria-label={t("voiceGovernance.killSwitch.action")}
                    value={ksActive}
                    onChange={(e) =>
                      setKsActive(e.target.value as "true" | "false")
                    }
                    style={inputStyle(theme)}
                  >
                    <option value="true">
                      {t("voiceGovernance.killSwitch.stop")}
                    </option>
                    <option value="false">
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
                    placeholder={t(
                      "voiceGovernance.killSwitch.reasonPlaceholder",
                    )}
                    value={ksReason}
                    onChange={(e) => setKsReason(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={saving || !ksReason.trim()}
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
                            active: ksActive === "true",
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
                    <CanvasPill
                      theme={theme}
                      tone={item.active ? "danger" : "success"}
                      dot
                    >
                      {item.active
                        ? t("voiceGovernance.killSwitch.active")
                        : t("voiceGovernance.killSwitch.inactive")}
                    </CanvasPill>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>
        ) : null}

        {tab === "knowledge" ? (
          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.knowledge.title")}
            subtitle={t("voiceGovernance.knowledge.subtitle")}
          >
            <div style={listStackStyle}>
              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.knowledge.tenantId")}
                >
                  <input
                    aria-label={t("voiceGovernance.knowledge.tenantId")}
                    value={docTenantId}
                    onChange={(e) => setDocTenantId(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.knowledge.language")}
                >
                  <select
                    aria-label={t("voiceGovernance.knowledge.language")}
                    value={docLanguage}
                    onChange={(e) => setDocLanguage(e.target.value)}
                    style={inputStyle(theme)}
                  >
                    <option value="zh-TW">zh-TW</option>
                    <option value="nan-TW">nan-TW</option>
                    <option value="hak-TW">hak-TW</option>
                    <option value="en-US">en-US</option>
                  </select>
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.knowledge.docTitle")}
                >
                  <input
                    aria-label={t("voiceGovernance.knowledge.docTitle")}
                    value={docTitle}
                    onChange={(e) => setDocTitle(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.knowledge.heading")}
                >
                  <input
                    aria-label={t("voiceGovernance.knowledge.heading")}
                    value={docHeading}
                    onChange={(e) => setDocHeading(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
              </div>

              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.body")}
              >
                <textarea
                  aria-label={t("voiceGovernance.knowledge.body")}
                  value={docBody}
                  onChange={(e) => setDocBody(e.target.value)}
                  style={textareaStyle(theme)}
                />
              </CanvasField>

              <CanvasField
                theme={theme}
                label={t("voiceGovernance.knowledge.aliases")}
              >
                <input
                  aria-label={t("voiceGovernance.knowledge.aliases")}
                  value={docAliases}
                  onChange={(e) => setDocAliases(e.target.value)}
                  style={inputStyle(theme)}
                />
              </CanvasField>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="secondary"
                  disabled={saving || !docBody.trim()}
                  onClick={() =>
                    void (async () => {
                      setError(null);
                      const existing = docAliases
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean);
                      const res = await client.post<{ suggestions: string[] }>(
                        "/api/admin/voice/knowledge/aliases/suggest",
                        {
                          body: {
                            heading: docHeading.trim() || null,
                            body: docBody.trim(),
                            existingAliases: existing,
                          },
                        },
                      );
                      const merged = Array.from(
                        new Set([...existing, ...(res.suggestions ?? [])]),
                      );
                      setDocAliases(merged.join(", "));
                    })()
                  }
                >
                  {t("voiceGovernance.knowledge.suggestAliases")}
                </CanvasBtn>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={saving || !docTitle.trim() || !docBody.trim()}
                  onClick={() =>
                    void runAction(async () => {
                      const aliases = docAliases
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean);
                      await client.post(
                        "/api/admin/voice/knowledge/documents",
                        {
                          body: {
                            tenantId: docTenantId.trim(),
                            language: docLanguage,
                            title: docTitle.trim(),
                            effectiveFrom: new Date().toISOString(),
                            chunks: [
                              {
                                ordinal: 1,
                                heading: docHeading.trim() || null,
                                body: docBody.trim(),
                                aliases,
                              },
                            ],
                          },
                        },
                      );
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
                    value={docStatusFilter}
                    onChange={(e) => setDocStatusFilter(e.target.value)}
                    style={inputStyle(theme)}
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
                    value={docActionReason}
                    onChange={(e) => setDocActionReason(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
              </div>

              {docs.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.knowledge.empty")}
                </div>
              ) : (
                docs.map((item) => (
                  <div
                    key={`${item.document.documentId}:${item.document.version}`}
                    style={rowCardStyle(theme)}
                  >
                    <div>
                      <div>
                        <strong>{item.document.title}</strong> · v
                        {item.document.version}
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {item.document.tenantId} · {item.document.language} ·{" "}
                        {item.document.createdBy} · {item.chunkCount}
                      </div>
                    </div>
                    <div style={actionRowStyle}>
                      <CanvasPill
                        theme={theme}
                        tone={
                          item.document.approvalStatus === "approved"
                            ? "success"
                            : item.document.approvalStatus === "retired"
                              ? "danger"
                              : "warn"
                        }
                        dot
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
                            size="xs"
                            variant="primary"
                            disabled={saving}
                            onClick={() =>
                              void runAction(async () => {
                                await client.post(
                                  `/api/admin/voice/knowledge/documents/${item.document.documentId}/versions/${item.document.version}/approve`,
                                  {
                                    body: {
                                      reason:
                                        docActionReason.trim() || undefined,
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
                            size="xs"
                            variant="secondary"
                            disabled={saving || !docActionReason.trim()}
                            onClick={() =>
                              void runAction(async () => {
                                await client.post(
                                  `/api/admin/voice/knowledge/documents/${item.document.documentId}/versions/${item.document.version}/reject`,
                                  {
                                    body: {
                                      reason: docActionReason.trim(),
                                    },
                                  },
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
                          size="xs"
                          variant="primary"
                          disabled={saving || !docActionReason.trim()}
                          onClick={() =>
                            void runAction(async () => {
                              await client.post(
                                `/api/admin/voice/knowledge/documents/${item.document.documentId}/versions/${item.document.version}/retire`,
                                {
                                  body: {
                                    reason: docActionReason.trim(),
                                  },
                                },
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

        {tab === "lines" ? (
          <CanvasCard
            theme={theme}
            title={t("voiceGovernance.lines.title")}
            subtitle={t("voiceGovernance.lines.subtitle")}
          >
            <div style={listStackStyle}>
              <div style={actionRowStyle}>
                <CanvasPill theme={theme} tone="accent">
                  {t("voiceGovernance.lines.scopesCount", {
                    count: scopeCount,
                  })}
                </CanvasPill>
                <CanvasPill theme={theme} tone="neutral">
                  {t("voiceGovernance.lines.profilesCount", {
                    count: profileCount,
                  })}
                </CanvasPill>
              </div>

              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.providerAccountId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.providerAccountId")}
                    value={lineProviderId}
                    onChange={(e) => setLineProviderId(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.dnis")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.dnis")}
                    value={lineDnis}
                    onChange={(e) => setLineDnis(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.brandId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.brandId")}
                    value={lineBrandId}
                    onChange={(e) => setLineBrandId(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.operatingProfileId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.operatingProfileId")}
                    value={lineProfileId}
                    onChange={(e) => setLineProfileId(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.lines.queueId")}
                >
                  <input
                    aria-label={t("voiceGovernance.lines.queueId")}
                    value={lineQueueId}
                    onChange={(e) => setLineQueueId(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={
                    saving ||
                    !lineProviderId.trim() ||
                    !lineDnis.trim() ||
                    !lineBrandId.trim() ||
                    !lineProfileId.trim()
                  }
                  onClick={() =>
                    void runAction(async () => {
                      await client.post("/api/admin/voice/governance/lines", {
                        body: {
                          providerAccountId: lineProviderId.trim(),
                          dnis: lineDnis.trim(),
                          brandId: lineBrandId.trim(),
                          operatingProfileId: lineProfileId.trim(),
                          queueId: lineQueueId.trim() || null,
                          enabled: true,
                        },
                      });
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
                        {line.dnis} · {line.brandId}
                      </div>
                      <div style={mutedTextStyle(theme)}>
                        {line.providerAccountId} · {line.operatingProfileId} · v
                        {line.version}
                      </div>
                    </div>
                    <div style={actionRowStyle}>
                      <CanvasPill
                        theme={theme}
                        tone={line.enabled ? "success" : "neutral"}
                        dot
                      >
                        {line.enabled
                          ? t("voiceGovernance.lines.enabled")
                          : t("voiceGovernance.lines.disabled")}
                      </CanvasPill>
                      <CanvasBtn
                        theme={theme}
                        size="xs"
                        variant="secondary"
                        disabled={saving}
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
        ) : null}

        {tab === "retention" ? (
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
                    value={holdCaseNumber}
                    onChange={(e) => setHoldCaseNumber(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.family")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.family")}
                    value={holdFamily}
                    onChange={(e) => setHoldFamily(e.target.value)}
                    style={inputStyle(theme)}
                  >
                    <option value="voice_transcript">voice_transcript</option>
                    <option value="voice_booking_evidence">
                      voice_booking_evidence
                    </option>
                    <option value="call_recording">call_recording</option>
                    <option value="voice_recording_audio">
                      voice_recording_audio
                    </option>
                  </select>
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.subjectRef")}
                >
                  <input
                    aria-label={t("voiceGovernance.retention.subjectRef")}
                    value={holdSubjectRef}
                    onChange={(e) => setHoldSubjectRef(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.reasonCode")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.reasonCode")}
                    value={holdReasonCode}
                    onChange={(e) => setHoldReasonCode(e.target.value)}
                    style={inputStyle(theme)}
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
                    value={holdNotes}
                    onChange={(e) => setHoldNotes(e.target.value)}
                    style={inputStyle(theme)}
                  />
                </CanvasField>
              </div>

              <div style={actionRowStyle}>
                <CanvasBtn
                  theme={theme}
                  variant="primary"
                  disabled={
                    saving || !holdCaseNumber.trim() || !holdSubjectRef.trim()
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

              <div style={gridFormStyle}>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.family")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.family")}
                    value={sweepFamily}
                    onChange={(e) => setSweepFamily(e.target.value)}
                    style={inputStyle(theme)}
                  >
                    <option value="voice_transcript">voice_transcript</option>
                    <option value="voice_booking_evidence">
                      voice_booking_evidence
                    </option>
                    <option value="call_recording">call_recording</option>
                  </select>
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("voiceGovernance.retention.sweepMode")}
                >
                  <select
                    aria-label={t("voiceGovernance.retention.sweepMode")}
                    value={sweepMode}
                    onChange={(e) =>
                      setSweepMode(e.target.value as "dry-run" | "apply")
                    }
                    style={inputStyle(theme)}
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
                  variant={sweepMode === "apply" ? "primary" : "secondary"}
                  disabled={saving}
                  onClick={() =>
                    void runAction(async () => {
                      await client.post(
                        "/api/admin/voice/governance/retention/sweep",
                        {
                          body: {
                            family: sweepFamily,
                            mode: sweepMode,
                          },
                        },
                      );
                    })
                  }
                >
                  {t("voiceGovernance.retention.runSweep")}
                </CanvasBtn>
              </div>

              {holds.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.retention.holdsEmpty")}
                </div>
              ) : (
                holds.map((hold) => (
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
                        dot
                      >
                        {hold.status}
                      </CanvasPill>
                      {hold.status === "active" ? (
                        <CanvasBtn
                          theme={theme}
                          size="xs"
                          variant="secondary"
                          disabled={saving}
                          onClick={() =>
                            void runAction(async () => {
                              await client.post(
                                `/api/admin/voice/governance/legal-holds/${hold.holdId}/release`,
                                { body: {} },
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

              <div>
                <strong>
                  {t("voiceGovernance.retention.executionsTitle")}
                </strong>
              </div>
              {executions.length === 0 ? (
                <div style={mutedTextStyle(theme)}>
                  {t("voiceGovernance.retention.executionsEmpty")}
                </div>
              ) : (
                executions.map((exec) => (
                  <div key={exec.executionId} style={rowCardStyle(theme)}>
                    <div style={monoCodeStyle(theme)}>
                      {exec.family} · {exec.mode} · {exec.purgedCount}/
                      {exec.totalExamined} ({exec.skippedHeldCount})
                    </div>
                    <div style={mutedTextStyle(theme)}>
                      {exec.operatorId} · {formatDateTime(exec.executedAt)}
                    </div>
                  </div>
                ))
              )}
            </div>
          </CanvasCard>
        ) : null}
      </div>
    </>
  );
}
