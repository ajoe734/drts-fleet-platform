import Link from "next/link";
import { notFound } from "next/navigation";
import {
  CanvasBanner,
  CanvasCard,
  CanvasDL,
  CanvasPageHeader,
  CanvasPill,
  CanvasIcon,
  CanvasEmptyState,
  CanvasBtn,
} from "@drts/ui-web";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import {
  loadCaseDetail,
  type FleetCaseTimelineEvent,
  type FleetCaseTimelineAttachment,
} from "@/lib/fleet-portal-data.server";
import { DataSourceNotice, formatFleetCodeLabel } from "@/lib/fleet-portal-ui";
import { CaseReplyComposer } from "./case-reply-composer";
import {
  formatIncidentDescription,
  formatIncidentTimelineBody,
} from "./incident-timeline-body";
import { CaseResponseAction } from "../case-response-action";
import { CaseExportAction } from "../case-export-action";
import { getServerLocale } from "@/lib/server-locale";
import { t, type Locale } from "@/lib/translations";

export const dynamic = "force-dynamic";

interface CaseDetailPageProps {
  params: Promise<{ caseId: string }>;
}

// The Fleet timeline API sends these system titles alongside incident action codes.
const fleetTimelineTitleCodes = new Map([
  ["車行回覆", "fleet_reply"],
  ["評論", "comment"],
  ["對帳爭議已建立", "settlement_dispute_created"],
]);

function TimelineList({
  events,
  caseType,
  theme,
  locale,
}: {
  events: FleetCaseTimelineEvent[];
  caseType: "complaint" | "incident";
  theme: ReturnType<typeof buildFleetTheme>;
  locale: Locale;
}) {
  if (!events || events.length === 0) {
    return (
      <div style={{ padding: 16 }}>
        <CanvasEmptyState
          theme={theme}
          tone="neutral"
          title={t("cases.accessStates.timelineEmptyCard", locale)}
          body={t("cases.accessStates.timelineEmptyBody", locale)}
        />
      </div>
    );
  }

  return (
    <ol
      style={{
        listStyle: "none",
        margin: 0,
        padding: 0,
        display: "flex",
        flexDirection: "column",
        gap: 0,
      }}
    >
      {events.map((e, i) => {
        const presentation = e.presentation;
        const isComplaintNote = presentation?.kind === "complaint_note";
        const reply =
          presentation?.kind === "fleet_reply" ? presentation : null;
        const dispute =
          presentation?.kind === "settlement_dispute_created"
            ? presentation
            : null;
        const title = formatFleetCodeLabel(
          locale,
          "case.timeline.event",
          isComplaintNote
            ? "comment"
            : reply
              ? "fleet_reply"
              : (fleetTimelineTitleCodes.get(e.t) ?? e.t),
          e.t,
        );
        const actor =
          isComplaintNote || dispute
            ? null
            : reply?.actorLabel === "fleet_manager"
              ? t("case.timeline.actor.fleetManager", locale)
              : e.actor;
        const actorRealm = isComplaintNote
          ? "unknown"
          : reply
            ? "tenant"
            : e.actorRealm;
        const body =
          reply?.body ??
          (dispute
            ? t(
                "case.timeline.body.settlement_dispute_created",
                locale,
                dispute,
              )
            : caseType === "incident"
              ? formatIncidentTimelineBody(e.t, e.body, locale)
              : e.body);
        const tone = isComplaintNote ? "warn" : reply ? "accent" : e.tone;
        const toneColor =
          tone === "success"
            ? theme.success
            : tone === "danger"
              ? theme.danger
              : tone === "warn"
                ? theme.warn
                : theme.accent;
        const toneBg =
          tone === "success"
            ? theme.successBg
            : tone === "danger"
              ? theme.dangerBg
              : tone === "warn"
                ? theme.warnBg
                : theme.accentBg;

        return (
          <li
            key={i}
            style={{ display: "flex", gap: 12, position: "relative" }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                width: 14,
              }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  marginTop: 6,
                  flexShrink: 0,
                  background: toneColor,
                  boxShadow: `0 0 0 3px ${toneBg}`,
                }}
              />
              {i < events.length - 1 && (
                <span
                  style={{
                    flex: 1,
                    width: 1,
                    background: theme.border,
                    margin: "4px 0",
                  }}
                />
              )}
            </div>
            <div style={{ flex: 1, minWidth: 0, paddingBottom: 16 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  gap: 8,
                  justifyContent: "space-between",
                }}
              >
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: theme.text,
                  }}
                >
                  {title}
                </span>
                <span
                  style={{
                    fontSize: 10.5,
                    color: theme.textDim,
                    fontFamily: theme.monoFamily,
                    whiteSpace: "nowrap",
                  }}
                >
                  {e.at}
                </span>
              </div>
              {(actor || isComplaintNote) && (
                <div
                  style={{
                    fontSize: 11,
                    color: theme.textMuted,
                    marginTop: 2,
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  {actorRealm && (
                    <CanvasPill
                      theme={theme}
                      tone={
                        actorRealm === "tenant"
                          ? "accent"
                          : actorRealm === "ops"
                            ? "info"
                            : "neutral"
                      }
                    >
                      {isComplaintNote
                        ? t("case.timeline.source.unknown", locale)
                        : formatFleetCodeLabel(
                            locale,
                            "case.timeline.actorRealm",
                            actorRealm,
                            actorRealm,
                          )}
                    </CanvasPill>
                  )}
                  {actor && <span>{actor}</span>}
                </div>
              )}
              {body && (
                <div
                  style={{
                    fontSize: 12,
                    color: theme.text,
                    marginTop: 4,
                    lineHeight: 1.45,
                  }}
                >
                  {body}
                </div>
              )}
              {e.attachments && e.attachments.length > 0 && (
                <div
                  role="group"
                  aria-label={t("cases.reply.attachmentsHeading", locale)}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 6,
                    marginTop: 6,
                  }}
                >
                  {e.attachments.map(
                    (f: FleetCaseTimelineAttachment, fi: number) => (
                      <span
                        key={fi}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          padding: "3px 8px",
                          borderRadius: 6,
                          border: `1px solid ${theme.border}`,
                          background: theme.surfaceLo,
                          fontSize: 10.5,
                          color: theme.textMuted,
                        }}
                      >
                        <CanvasIcon
                          name="audit"
                          size={11}
                          style={{ flexShrink: 0 }}
                        />
                        {f.name}{" "}
                        <span
                          style={{
                            fontFamily: theme.monoFamily,
                            color: theme.textDim,
                          }}
                        >
                          · {f.size}
                        </span>
                      </span>
                    ),
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export default async function FleetCaseDetailPage({
  params,
}: CaseDetailPageProps) {
  const { caseId } = await params;
  const locale = await getServerLocale();
  const theme = buildFleetTheme();

  let detailResult;
  try {
    detailResult = await loadCaseDetail(caseId);
  } catch (err: any) {
    if (err?.message?.includes("CASE_NOT_FLEET_SCOPED")) {
      return (
        <div style={{ padding: 24 }}>
          <CanvasEmptyState
            theme={theme}
            tone="danger"
            title={t("case.detail.notFleetScopedTitle", locale)}
            body={t("case.detail.notFleetScopedBody", locale)}
            action={
              <Link
                href="/cases"
                style={{
                  color: theme.accent,
                  fontSize: 13,
                  textDecoration: "underline",
                }}
              >
                {t("cases.backToIncidentsList", locale)}
              </Link>
            }
          />
        </div>
      );
    }
    notFound();
  }

  const { caseDetail: c, timeline, attachments, source, error } = detailResult;

  if (!c) {
    // An explicit read failure must show an honest error, never fall
    // through to another case's fixture; a genuinely missing case (live API,
    // no error) is a real 404.
    if (error) {
      return (
        <div style={{ padding: 24 }}>
          <CanvasEmptyState
            theme={theme}
            tone="warn"
            title={t("cases.detailUnavailable", locale)}
            body={t("cases.detailUnavailableBody", locale)}
            action={<Link href="/cases">{t("cases.backToList", locale)}</Link>}
          />
        </div>
      );
    }
    notFound();
  }
  if (source !== "live" || c.id !== caseId) {
    // Defensive: a live response must always match the requested caseId.
    return (
      <div style={{ padding: 24 }}>
        <CanvasEmptyState
          theme={theme}
          tone="warn"
          title={t("cases.detailUnavailable", locale)}
          body={t("cases.detailUnavailableBody", locale)}
          action={<Link href="/cases">{t("cases.backToList", locale)}</Link>}
        />
      </div>
    );
  }

  const isClosed = c.status === "closed";
  const isPlatform = c.responsibility === "platform";
  const isUnattributed = c.responsibility === "unattributed";
  const categoryLabel = formatFleetCodeLabel(locale, "case.category", c.cat);
  const severityLabel = formatFleetCodeLabel(locale, "case.severity", c.severity);
  const statusLabel = formatFleetCodeLabel(locale, "case.status", c.status);
  const responsibilityLabel = formatFleetCodeLabel(
    locale,
    "case.responsibility",
    c.responsibility,
  );
  const slaLabel = t(
    c.slaBreach === null
      ? "case.sla.unknown"
      : c.slaBreach
        ? "case.sla.breached"
        : "case.sla.on_track",
    locale,
  );

  return (
    <>
      <div
        style={{
          padding: "16px 24px 0",
          fontSize: 12,
          color: theme.textMuted,
          display: "flex",
          gap: 6,
          alignItems: "center",
        }}
      >
        <Link
          href="/cases"
          style={{ color: theme.accent, textDecoration: "none" }}
        >
          {t("cases.title", locale)}
        </Link>
        <span style={{ color: theme.textDim }}>/</span>
        <span style={{ color: theme.text }}>{c.id}</span>
      </div>

      <CanvasPageHeader
        theme={theme}
        title={
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <span>{c.id}</span>
            <CanvasPill
              theme={theme}
              tone={c.type === "incident" ? "danger" : "warn"}
            >
              {formatFleetCodeLabel(locale, "case.type", c.type)}
            </CanvasPill>
            <CanvasPill
              theme={theme}
              tone={isClosed ? "neutral" : (c.slaTone as any)}
              dot
            >
              {isClosed ? statusLabel : slaLabel}
            </CanvasPill>
            <CanvasPill theme={theme} tone="danger">
              {severityLabel}
            </CanvasPill>
            <CanvasPill
              theme={theme}
              tone={isPlatform || isUnattributed ? "neutral" : "danger"}
            >
              {t("case.responsibility.pillPrefix", locale)} {responsibilityLabel}
            </CanvasPill>
          </span>
        }
        subtitle={`${categoryLabel} · ${c.type === "incident" ? formatIncidentDescription(c, timeline, locale) : c.desc}`}
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <CaseExportAction
              caseDetail={c}
              timeline={timeline}
              attachments={attachments}
            />
            <CaseResponseAction
              caseId={c.id}
              responsibility={c.responsibility}
              status={c.status}
              availability={c.actionDescriptor}
              currentPage
            />
          </div>
        }
      />

      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Link
            href="/cases"
            style={{
              color: theme.accent,
              fontSize: 13,
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              textDecoration: "none",
            }}
          >
            {t("cases.backToIncidentsList", locale)}
          </Link>
          <span style={{ color: theme.textDim }}>|</span>
          <Link
            href="/cases/errors"
            style={{
              color: theme.textMuted,
              fontSize: 12,
              textDecoration: "none",
            }}
          >
            {t("cases.errorGuide", locale)}
          </Link>
          <span style={{ color: theme.textDim }}>|</span>
          <Link
            href="/cases/access-states"
            style={{
              color: theme.textMuted,
              fontSize: 12,
              textDecoration: "none",
            }}
          >
            {t("cases.accessStates", locale)}
          </Link>
        </div>

        <DataSourceNotice
          theme={theme}
          source={source}
          body={t("data.fixtureNotice", locale)}
        />

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1.4fr 1fr",
            gap: 16,
          }}
        >
          {/* Left Column: Summary & Timeline */}
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <CanvasBanner
              theme={theme}
              tone="info"
              icon="lock"
              title={t("case.detail.scopeBannerTitle", locale)}
              body={t("case.detail.scopeBannerBody", locale)}
            />

            <CanvasCard
              theme={theme}
              title={t("case.detail.summaryCardTitle", locale)}
            >
              <CanvasDL
                theme={theme}
                cols={3}
                items={[
                  { k: t("case.detail.field.caseId", locale), v: c.id, mono: true },
                  {
                    k: t("case.detail.field.type", locale),
                    v: (
                      <CanvasPill
                        theme={theme}
                        tone={c.type === "incident" ? "danger" : "warn"}
                      >
                        {formatFleetCodeLabel(locale, "case.type", c.type)}
                      </CanvasPill>
                    ),
                  },
                  {
                    k: t("case.detail.field.openedAt", locale),
                    v: c.openedAt,
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.category", locale),
                    v: categoryLabel,
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.severity", locale),
                    v: severityLabel,
                    mono: true,
                  },
                  {
                    k: t("case.detail.attributionLabel", locale),
                    v: (
                      <CanvasPill
                        theme={theme}
                        tone={
                          isPlatform || isUnattributed ? "neutral" : "danger"
                        }
                        dot
                      >
                        {responsibilityLabel}
                      </CanvasPill>
                    ),
                  },
                  {
                    k: t("case.detail.field.status", locale),
                    v: (
                      <CanvasPill
                        theme={theme}
                        tone={isClosed ? "neutral" : "info"}
                        dot
                      >
                        {statusLabel}
                      </CanvasPill>
                    ),
                  },
                  {
                    k: t("case.detail.field.slaStatus", locale),
                    v: slaLabel,
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.slaDueAt", locale),
                    v: c.slaDueAt ?? "—",
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.slaBreachedAt", locale),
                    v: c.slaBreachedAt || "—",
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.reopens", locale),
                    v:
                      c.reopenCount === null
                        ? "—"
                        : t("case.detail.reopensCount", locale, {
                            count: c.reopenCount,
                          }),
                  },
                  {
                    k: t("case.detail.driverLabel", locale),
                    v: `${c.driver} (${c.driverId})`,
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.assignee", locale),
                    v: c.assignee,
                  },
                  {
                    k: t("case.detail.field.relatedOrder", locale),
                    v: (
                      <span style={{ color: theme.accent }}>
                        {c.relatedOrder} →
                      </span>
                    ),
                  },
                  {
                    k: t("case.detail.field.relatedCall", locale),
                    v: c.relatedCall ? (
                      <span style={{ color: theme.accent }}>
                        {c.relatedCall} →
                      </span>
                    ) : (
                      "—"
                    ),
                  },
                ]}
              />
            </CanvasCard>

            <CanvasCard
              theme={theme}
              title={t("case.detail.timelineCardTitle", locale)}
              subtitle={t("case.detail.timelineCardSubtitle", locale)}
            >
              {error ? (
                <CanvasEmptyState
                  theme={theme}
                  tone="warn"
                  title={t("cases.accessStates.timelineReadFailedCard", locale)}
                  body={t("cases.accessStates.timelineReadFailedBody", locale)}
                  action={
                    <CanvasBtn theme={theme} size="xs" icon="refresh">
                      {t("cases.accessStates.refresh", locale)}
                    </CanvasBtn>
                  }
                />
              ) : (
                <TimelineList
                  events={timeline}
                  caseType={c.type}
                  theme={theme}
                  locale={locale}
                />
              )}
            </CanvasCard>
          </div>

          {/* Right Column: Reply Composer & Linked Entities */}
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <CaseReplyComposer
              caseDetail={c}
              initialAttachments={attachments}
            />

            <CanvasCard
              theme={theme}
              title={t("case.detail.linkedEntitiesTitle", locale)}
            >
              <CanvasDL
                theme={theme}
                cols={1}
                items={[
                  {
                    k: t("case.detail.field.relatedOrder", locale),
                    v: c.relatedOrder,
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.relatedCallSession", locale),
                    v: c.relatedCall || "—",
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.relatedIncident", locale),
                    v:
                      c.type === "incident"
                        ? c.id
                        : t("case.detail.notEscalated", locale),
                  },
                  {
                    k: t("case.detail.driverLabel", locale),
                    v: `${c.driverId} ${c.driver}`,
                    mono: true,
                  },
                  {
                    k: t("case.detail.field.fleetPartner", locale),
                    v: c.fleetPartnerId || "METRO_FLEET",
                    mono: true,
                  },
                ]}
              />
            </CanvasCard>
          </div>
        </div>
      </div>
    </>
  );
}
