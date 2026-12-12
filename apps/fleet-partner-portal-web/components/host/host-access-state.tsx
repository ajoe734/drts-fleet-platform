// Shared read/access-state rendering for the Host restricted surface.
// Mirrors docs/05-ui/drts-design-canvas/fleet-host.jsx's
// FLP_HostAccessStates §7 error-code coverage, rendered contextually inline
// (not as a separate static gallery route) wherever a real loader in
// app/host/lib/host-data.server.ts classifies a failure.
//
// Family 3 error codes (SYSTEM_REMEDIATION_ERROR_CODES):
// HOST_UNAUTHORIZED (401), HOST_FORBIDDEN (403), HOST_VEHICLE_NOT_FOUND (404,
// anti-enumeration — never HOST_FORBIDDEN for another owner's vehicle id).
// HOST_MUTATION_NOT_SUPPORTED (405) is not reachable here: this UI has no
// mutation affordance anywhere, so it can never trigger a POST/PUT/DELETE.

import { CanvasCard, CanvasEmptyState, type CanvasTheme } from "@drts/ui-web";
import type { HostAccessState } from "@/app/host/lib/host-format";
import { getServerLocale } from "@/lib/server-locale";
import { t, type Locale } from "@/lib/translations";

function buildCopy(
  locale: Locale,
): Record<HostAccessState, { cardTitle: string; title: string; body: string }> {
  return {
    unauthorized: {
      cardTitle: t("host.access.unauthorizedCard", locale),
      title: t("host.access.unauthorizedTitle", locale),
      body: t("host.access.unauthorizedBody", locale),
    },
    forbidden: {
      cardTitle: t("host.access.forbiddenCard", locale),
      title: t("host.access.forbiddenTitle", locale),
      body: t("host.access.forbiddenBody", locale),
    },
    vehicle_not_found: {
      cardTitle: t("host.access.vehicleNotFoundCard", locale),
      title: t("host.access.vehicleNotFoundTitle", locale),
      body: t("host.access.vehicleNotFoundBody", locale),
    },
    fetch_failed: {
      cardTitle: t("host.access.fetchFailedCard", locale),
      title: t("host.access.fetchFailedTitle", locale),
      body: t("host.access.fetchFailedBody", locale),
    },
  };
}

export async function HostAccessStateCard({
  theme,
  state,
  detail,
}: {
  theme: CanvasTheme;
  state: HostAccessState;
  detail?: string;
}) {
  const locale = await getServerLocale();
  const copy = buildCopy(locale)[state];
  // Access states already display their contract codes in the card title.
  // Keep a coded read failure recognizable while using localized guidance.
  const errorCode =
    state === "fetch_failed"
      ? detail?.match(/^([A-Z][A-Z0-9_]+)(?=: |$)/)?.[1]
      : undefined;
  return (
    <CanvasCard theme={theme} title={copy.cardTitle}>
      <CanvasEmptyState
        theme={theme}
        tone={state === "fetch_failed" ? "warn" : "neutral"}
        title={copy.title}
        body={
          errorCode ? (
            <>
              {copy.body}
              <div
                style={{ marginTop: 6, color: theme.textDim, fontSize: 11 }}
              >
                {errorCode}
              </div>
            </>
          ) : (
            copy.body
          )
        }
      />
    </CanvasCard>
  );
}
