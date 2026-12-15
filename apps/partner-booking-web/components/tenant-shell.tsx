import type { ReactNode } from "react";
import type { PartnerRouteProvenance } from "@/lib/api-client";
import { getPartnerChromeVars, type PartnerBrand } from "@/lib/brand";
import { t, type Locale } from "@/lib/translations";
import {
  LocalizedText,
  PartnerShellControls,
} from "@/components/shell/partner-shell-controls";

type TenantShellProps = {
  brand: Pick<PartnerBrand, "theme" | "surface">;
  details: { displayName: string; supportPhone: string | null } | null;
  children: ReactNode;
  locale?: Locale;
  provenance?: PartnerRouteProvenance;
};

export function TenantShell({
  brand,
  details,
  children,
  locale = "zh",
  provenance,
}: TenantShellProps) {
  return (
    <div
      className="min-h-dvh bg-[color:var(--pbk-bg)] text-[color:var(--pbk-fg)]"
      style={getPartnerChromeVars(brand)}
      data-partner-entry-source={provenance?.source ?? "unknown"}
      data-partner-entry-request-id={provenance?.requestId ?? undefined}
      data-partner-entry-timestamp={provenance?.timestamp ?? undefined}
      data-partner-entry-updated-at={provenance?.entryUpdatedAt ?? undefined}
      data-partner-entry-audit-source={provenance?.auditSource ?? undefined}
      data-partner-entry-audit-request-id={
        provenance?.auditRequestId ?? undefined
      }
      data-partner-entry-fallback-code={provenance?.fallbackCode ?? undefined}
      data-partner-entry-fallback-status={
        provenance?.fallbackStatus === null ||
        provenance?.fallbackStatus === undefined
          ? undefined
          : String(provenance.fallbackStatus)
      }
    >
      <div className="mx-auto box-border flex min-h-dvh max-w-3xl flex-col gap-8 px-6 py-12">
        <header
          className="flex flex-col gap-2 rounded-xl border px-5 py-4"
          style={{
            background: brand.surface.bg,
            borderColor: brand.surface.border,
            color: brand.surface.fg,
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs font-semibold uppercase tracking-[0.2em]">
              <LocalizedText
                labelKey="shell.brand"
                fallback="Partner Booking"
              />
            </span>
            <PartnerShellControls />
          </div>
          {details && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="break-words text-lg">
                {details.displayName}
              </strong>
              {details.supportPhone && (
                <span className="text-sm">
                  {t("shell.hotline", undefined, locale)}{" "}
                  <span className="font-mono">{details.supportPhone}</span>
                </span>
              )}
            </div>
          )}
        </header>

        <main className="rounded-xl border border-[color:var(--pbk-panel-border)] bg-[color:var(--pbk-panel)] p-6 shadow-sm">
          {children}
        </main>
      </div>
    </div>
  );
}
