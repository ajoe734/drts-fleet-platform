import {
  CanvasBanner,
  CanvasCard,
  CanvasDL,
  CanvasPageHeader,
  CanvasPill,
  type CanvasPillTone,
} from "@drts/ui-web";
import { buildFleetTheme } from "@/lib/fleet-portal-theme";
import { loadReferralEntryConfig } from "@/lib/channel-portal-data.server";
import { DataSourceNotice } from "@/lib/fleet-portal-ui";
import { getServerLocale } from "@/lib/server-locale";
import { t } from "@/lib/translations";

export const dynamic = "force-dynamic";

function statusTone(status: string): CanvasPillTone {
  if (status === "active") {
    return "success";
  }
  if (status === "revoked") {
    return "danger";
  }
  return "neutral";
}

function buildEntryUrl(
  entryHost: string | null,
  entryPath: string | null,
): string | null {
  if (entryHost) {
    return `https://${entryHost}${entryPath ?? ""}`;
  }
  return entryPath ?? null;
}

export default async function ChannelEntryPreviewPage() {
  const locale = await getServerLocale();
  const theme = buildFleetTheme();
  const { entry, source, error } = await loadReferralEntryConfig();

  return (
    <>
      <CanvasPageHeader
        theme={theme}
        title={t("referral.entryPreview.title", locale)}
        subtitle={t("referral.entryPreview.subtitle", locale)}
      />
      <div
        style={{
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
        <DataSourceNotice
          theme={theme}
          source={source}
          body={
            error
              ? t("referral.error.entryPreviewBody", locale)
              : t("data.fixtureNotice", locale)
          }
        />
        {!entry ? (
          <CanvasCard theme={theme}>
            <CanvasBanner
              theme={theme}
              tone="danger"
              icon="warn"
              title={t("referral.error.entryPreviewTitle", locale)}
              body={
                error ?? t("referral.entryPreview.notFound", locale)
              }
            />
          </CanvasCard>
        ) : (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(0, 1.5fr) minmax(320px, 1fr)",
              gap: 16,
              alignItems: "start",
            }}
          >
            <CanvasCard theme={theme} title={entry.displayName}>
              <CanvasDL
                theme={theme}
                cols={2}
                items={[
                  {
                    k: t("referral.entryPreview.slug", locale),
                    v: entry.entrySlug,
                    mono: true,
                  },
                  {
                    k: t("table.status", locale),
                    v: (
                      <CanvasPill theme={theme} tone={statusTone(entry.status)} dot>
                        {t(
                          `referral.entryPreview.status.${entry.status}`,
                          locale,
                        )}
                      </CanvasPill>
                    ),
                  },
                  {
                    k: t("referral.entryPreview.partnerCode", locale),
                    v: entry.partnerCode,
                    mono: true,
                  },
                  {
                    k: t("referral.entryPreview.partnerType", locale),
                    v: entry.partnerType,
                    mono: true,
                  },
                  {
                    k: t("referral.entryPreview.programId", locale),
                    v: entry.programCode ?? entry.programId,
                    mono: true,
                  },
                  {
                    k: t("referral.entryPreview.tenantId", locale),
                    v: entry.tenantId,
                    mono: true,
                  },
                  {
                    k: t("referral.entryPreview.entryUrl", locale),
                    v: buildEntryUrl(entry.entryHost, entry.entryPath) ?? "—",
                    mono: true,
                  },
                  {
                    k: t("referral.entryPreview.dispatchSubtype", locale),
                    v: t(
                      `referral.entryPreview.dispatchSubtype.${entry.businessDispatchSubtype}`,
                      locale,
                    ),
                  },
                ]}
              />
            </CanvasCard>
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <CanvasCard
                theme={theme}
                title={t("referral.entryPreview.authMode", locale)}
              >
                <CanvasDL
                  theme={theme}
                  cols={1}
                  items={[
                    {
                      k: t("referral.entryPreview.authMode", locale),
                      v: t(
                        `referral.entryPreview.authMode.${entry.authMode}`,
                        locale,
                      ),
                    },
                    {
                      k: t("referral.entryPreview.eligibilityMode", locale),
                      v: t(
                        `referral.entryPreview.eligibilityMode.${entry.eligibilityMode}`,
                        locale,
                      ),
                    },
                  ]}
                />
              </CanvasCard>
              <CanvasCard
                theme={theme}
                title={t("referral.entryPreview.createdAt", locale)}
              >
                <CanvasDL
                  theme={theme}
                  cols={1}
                  items={[
                    {
                      k: t("referral.entryPreview.createdAt", locale),
                      v: entry.createdAt.slice(0, 10),
                      mono: true,
                    },
                    {
                      k: t("referral.entryPreview.updatedAt", locale),
                      v: entry.updatedAt.slice(0, 10),
                      mono: true,
                    },
                  ]}
                />
              </CanvasCard>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
