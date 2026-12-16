"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SubsidyDraft, SubsidyRuleRecord } from "@drts/contracts";
import {
  CanvasBanner,
  CanvasBtn,
  CanvasCard,
  CanvasField,
  CanvasPill,
  CanvasTable,
  buildCanvasTheme,
} from "@drts/ui-web";
import { usePlatformAdminClient } from "@/lib/admin-client";
import { useTranslation } from "@/lib/i18n";
import { usePlatformAdminAuthority } from "@/lib/platform-admin-authority";

const theme = buildCanvasTheme({ surface: "platform", density: "compact" });
const actions = { display: "flex", gap: 8, flexWrap: "wrap" } as const;
const input = {
  padding: 8,
  borderRadius: 6,
  border: `1px solid ${theme.border}`,
  color: theme.text,
  background: theme.bgRaised,
  width: "100%",
  boxSizing: "border-box",
} as const;
const taipei = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function subsidyTime(iso: string) {
  const instant = new Date(iso);
  return (
    taipei.format(instant) +
    (instant.getUTCMilliseconds() ? instant.toISOString().slice(19, 23) : "")
  );
}

function localInput(iso: string) {
  return subsidyTime(iso).replace(" ", "T").replace(/:00$/, "");
}

function utc(local: string) {
  const date = new Date(local + "+08:00");
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

type Action =
  | { mode: "create" }
  | { mode: "edit" | "delete" | "publish"; draft: SubsidyDraft };

export function SubsidyPanel() {
  const { t } = useTranslation();
  const client = usePlatformAdminClient();
  const writable =
    usePlatformAdminAuthority().scopes.includes("foundation:write");
  const [rules, setRules] = useState<SubsidyRuleRecord[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const attempt = useRef<{ payload: string; key: string } | null>(null);

  useEffect(() => {
    let current = true;
    setRules(null);
    setFailed(false);
    client
      .listSubsidyRules()
      .then((items) => {
        if (current) setRules(items);
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [client, reload]);

  function open(next: Action) {
    attempt.current = null;
    const draft = next.mode === "create" ? null : next.draft;
    setFrom(draft ? localInput(draft.effectiveFrom) : "");
    setTo(draft?.effectiveTo ? localInput(draft.effectiveTo) : "");
    setReason("");
    setError(null);
    setAction(next);
  }

  // Reuse the key if the response was lost and this form is submitted again.
  function keyFor(command: object) {
    const payload = JSON.stringify(command);
    if (attempt.current?.payload !== payload) {
      attempt.current = { payload, key: crypto.randomUUID() };
    }
    return attempt.current.key;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || busy || !writable || !rules) return;
    setError(null);
    setBusy(true);
    try {
      let result: SubsidyRuleRecord;
      if (action.mode === "delete") {
        result = await client.deleteSubsidyDraft(
          action.draft.version,
          action.draft.revision,
        );
      } else if (action.mode === "publish") {
        if (!reason.trim()) return;
        const command = {
          revision: action.draft.revision,
          reason: reason.trim(),
        };
        result = await client.publishSubsidyRule(
          action.draft.version,
          command,
          keyFor(command),
        );
      } else {
        const effectiveFrom = utc(from);
        const effectiveTo = to ? utc(to) : null;
        if (
          !effectiveFrom ||
          (to && (!effectiveTo || effectiveTo <= effectiveFrom))
        ) {
          setError(t("pricing.subsidy.invalidPeriod"));
          return;
        }
        const period = { effectiveFrom, effectiveTo };
        if (action.mode === "create") {
          result = await client.createSubsidyDraft(period, keyFor(period));
        } else {
          const command = { ...period, revision: action.draft.revision };
          result = await client.updateSubsidyDraft(
            action.draft.version,
            command,
            keyFor(command),
          );
        }
      }
      const others = rules.filter((row) => row.version !== result.version);
      setRules(action.mode === "delete" ? others : [result, ...others]);
      setAction(null);
    } catch (failure) {
      const code =
        failure instanceof Error && "code" in failure ? failure.code : null;
      setError(
        code === "SUBSIDY_PERIOD_OVERLAP"
          ? t("pricing.subsidy.overlap")
          : code === "SUBSIDY_DRAFT_CHANGED"
            ? t("pricing.subsidy.changed")
            : t("pricing.subsidy.failed"),
      );
    } finally {
      setBusy(false);
    }
  }

  const publish = t("pricing.action.publishSubsidyRule");
  const disabled = !rules || !writable || !!action;
  const editing = action?.mode === "edit" || action?.mode === "create";
  return (
    <CanvasCard
      theme={theme}
      title={t("pricing.subsidy.name")}
      subtitle={t("pricing.subsidy.scope")}
      actions={
        <div style={actions}>
          <CanvasBtn
            theme={theme}
            disabled={!!action}
            onClick={() => setReload((value) => value + 1)}
          >
            {t("common.refresh")}
          </CanvasBtn>
          <CanvasBtn
            theme={theme}
            variant="primary"
            disabled={disabled}
            onClick={() => open({ mode: "create" })}
          >
            {t("pricing.action.createSubsidyDraft")}
          </CanvasBtn>
          {!rules?.some((rule) => rule.status === "draft") || !writable ? (
            <CanvasBtn theme={theme} disabled>
              {publish}
            </CanvasBtn>
          ) : null}
        </div>
      }
    >
      <div style={{ display: "grid", gap: 14 }}>
        <p style={{ margin: 0, color: theme.textMuted, fontSize: 13 }}>
          {t("pricing.subsidy.window")}
        </p>
        {failed ? (
          <CanvasBanner
            theme={theme}
            tone="warn"
            icon="warn"
            title={t("pricing.banner.publishUnsupported.title", {
              action: publish,
            })}
            body={t("pricing.banner.publishUnsupported.body")}
          />
        ) : !rules ? (
          <span role="status">{t("pricing.loadingWorkspace")}</span>
        ) : null}
        {action && writable ? (
          <form
            onSubmit={submit}
            style={{
              display: "grid",
              gap: 12,
              background: theme.surfaceLo,
              padding: 16,
              borderRadius: 8,
            }}
          >
            {action.mode !== "create" ? (
              <strong>
                {t("pricing.col.version")} {action.draft.version} ·{" "}
                {subsidyTime(action.draft.effectiveFrom)} →{" "}
                {action.draft.effectiveTo
                  ? subsidyTime(action.draft.effectiveTo)
                  : t("pricing.subsidy.open")}
              </strong>
            ) : null}
            {editing ? (
              <div style={actions}>
                <CanvasField
                  theme={theme}
                  label={t("pricing.form.effectiveFrom")}
                  required
                >
                  <input
                    type="datetime-local"
                    aria-label={t("pricing.form.effectiveFrom")}
                    step="0.001"
                    style={input}
                    required
                    disabled={busy}
                    value={from}
                    onChange={(e) => setFrom(e.target.value)}
                  />
                </CanvasField>
                <CanvasField
                  theme={theme}
                  label={t("pricing.form.effectiveTo")}
                >
                  <input
                    type="datetime-local"
                    aria-label={t("pricing.form.effectiveTo")}
                    step="0.001"
                    style={input}
                    disabled={busy}
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                  />
                </CanvasField>
              </div>
            ) : action.mode === "publish" ? (
              <>
                <div>{t("pricing.subsidy.immutable")}</div>
                <CanvasField
                  theme={theme}
                  label={t("pricing.subsidy.reason")}
                  required
                >
                  <textarea
                    style={input}
                    aria-label={t("pricing.subsidy.reason")}
                    required
                    disabled={busy}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </CanvasField>
              </>
            ) : (
              <div>{t("pricing.subsidy.confirmDelete")}</div>
            )}
            {error ? (
              <span role="alert" style={{ color: theme.danger }}>
                {error}
              </span>
            ) : null}
            <div style={actions}>
              <CanvasBtn
                theme={theme}
                disabled={busy}
                onClick={() => setAction(null)}
              >
                {t("common.cancel")}
              </CanvasBtn>
              <CanvasBtn
                theme={theme}
                type="submit"
                variant="primary"
                danger={action.mode === "delete"}
                disabled={busy || (action.mode === "publish" && !reason.trim())}
              >
                {editing
                  ? t("common.save")
                  : action.mode === "publish"
                    ? t("pricing.confirmPublish")
                    : t("common.delete")}
              </CanvasBtn>
            </div>
          </form>
        ) : null}
        {rules?.length === 0
          ? t("pricing.subsidy.empty")
          : rules && (
              <CanvasTable<SubsidyRuleRecord>
                theme={theme}
                rows={rules}
                columns={[
                  { h: t("pricing.col.version"), k: "version", mono: true },
                  {
                    h: t("pricing.col.status"),
                    r: (row) => (
                      <CanvasPill
                        theme={theme}
                        tone={row.status === "draft" ? "warn" : "success"}
                      >
                        {t(`pricing.status.${row.status}`)}
                      </CanvasPill>
                    ),
                  },
                  {
                    h: t("pricing.form.effectiveFrom"),
                    r: (row) => subsidyTime(row.effectiveFrom),
                  },
                  {
                    h: t("pricing.form.effectiveTo"),
                    r: (row) =>
                      row.effectiveTo
                        ? subsidyTime(row.effectiveTo)
                        : t("pricing.subsidy.open"),
                  },
                  {
                    h: t("pricing.col.publishedByUpper"),
                    r: (row) =>
                      row.status === "published" ? row.publishedBy : "—",
                  },
                  {
                    h: t("pricing.subsidy.reason"),
                    r: (row) =>
                      row.status === "published" ? row.publishReason : "—",
                  },
                  {
                    h: t("pricing.col.actions"),
                    r: (row) =>
                      row.status === "draft" && writable ? (
                        <div style={actions}>
                          <CanvasBtn
                            theme={theme}
                            disabled={disabled}
                            onClick={() => open({ mode: "edit", draft: row })}
                          >
                            {t("common.edit")}
                          </CanvasBtn>
                          <CanvasBtn
                            theme={theme}
                            disabled={disabled}
                            onClick={() => open({ mode: "delete", draft: row })}
                          >
                            {t("pricing.deleteDraft")}
                          </CanvasBtn>
                          <CanvasBtn
                            theme={theme}
                            variant="primary"
                            disabled={disabled}
                            onClick={() =>
                              open({ mode: "publish", draft: row })
                            }
                          >
                            {publish}
                          </CanvasBtn>
                        </div>
                      ) : (
                        "—"
                      ),
                  },
                ]}
              />
            )}
      </div>
    </CanvasCard>
  );
}
