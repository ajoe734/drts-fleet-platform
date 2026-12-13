import Link from "next/link";
import {
  CanvasCard,
  CanvasPageHeader,
  CanvasEmptyState,
  CanvasBtn,
} from "@drts/ui-web";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";

export const dynamic = "force-dynamic";

export default async function FleetCaseAccessStatesPage() {
  const locale = await getServerLocale();
  const theme = buildFleetTheme();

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
        <span style={{ color: theme.text }}>
          {t("cases.accessStates.breadcrumb", locale)}
        </span>
      </div>

      <CanvasPageHeader
        theme={theme}
        title={t("cases.accessStates.title", locale)}
        subtitle={t("cases.accessStates.subtitle", locale)}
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
            {t("cases.viewErrorGuide", locale)}
          </Link>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 16,
          }}
        >
          <CanvasCard
            theme={theme}
            title={t("cases.accessStates.attachmentNoPermissionCard", locale)}
          >
            <CanvasEmptyState
              theme={theme}
              tone="danger"
              title={t(
                "cases.accessStates.attachmentNoPermissionTitle",
                locale,
              )}
              body={t(
                "cases.accessStates.attachmentNoPermissionBody",
                locale,
              )}
            />
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("cases.accessStates.attachmentNotFoundCard", locale)}
          >
            <CanvasEmptyState
              theme={theme}
              tone="neutral"
              title={t("cases.accessStates.attachmentNotFoundTitle", locale)}
              body={t("cases.accessStates.attachmentNotFoundBody", locale)}
            />
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("cases.accessStates.attachmentReadFailedCard", locale)}
          >
            <CanvasEmptyState
              theme={theme}
              tone="warn"
              title={t(
                "cases.accessStates.attachmentReadFailedTitle",
                locale,
              )}
              body={t("cases.accessStates.attachmentReadFailedBody", locale)}
              action={
                <CanvasBtn theme={theme} size="xs" icon="arrow">
                  {t("cases.accessStates.retry", locale)}
                </CanvasBtn>
              }
            />
          </CanvasCard>

          <CanvasCard
            theme={theme}
            title={t("cases.accessStates.timelineEmptyCard", locale)}
          >
            <CanvasEmptyState
              theme={theme}
              tone="neutral"
              title={t("cases.accessStates.timelineEmptyTitle", locale)}
              body={t("cases.accessStates.timelineEmptyBody", locale)}
            />
          </CanvasCard>

          <div style={{ gridColumn: "1 / -1" }}>
            <CanvasCard
              theme={theme}
              title={t("cases.accessStates.timelineReadFailedCard", locale)}
            >
              <CanvasEmptyState
                theme={theme}
                tone="warn"
                title={t(
                  "cases.accessStates.timelineReadFailedTitle",
                  locale,
                )}
                body={t(
                  "cases.accessStates.timelineReadFailedBody",
                  locale,
                )}
                action={
                  <CanvasBtn theme={theme} size="xs" icon="arrow">
                    {t("cases.accessStates.refresh", locale)}
                  </CanvasBtn>
                }
              />
            </CanvasCard>
          </div>
        </div>
      </div>
    </>
  );
}
