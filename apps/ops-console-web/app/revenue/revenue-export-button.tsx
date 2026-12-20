"use client";

import { useState } from "react";
import { ApiClientError } from "@drts/api-client";
import type {
  OpsRevenueExportDescriptor,
  OpsRevenueExportQuery,
} from "@drts/contracts";
import { CanvasBtn, buildCanvasTheme } from "@drts/ui-web";
import { getOpsClient } from "../../lib/api-client";
import { t, type Locale } from "../../lib/translations";

const theme = buildCanvasTheme({
  surface: "ops",
  dark: true,
  density: "compact",
});

export function RevenueExportButton({
  descriptor,
  query,
  locale,
}: {
  descriptor: OpsRevenueExportDescriptor | null;
  query: OpsRevenueExportQuery | null;
  locale: Locale;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enabled =
    descriptor?.action === "export" &&
    descriptor.enabled === true &&
    query !== null;
  const unavailable = t("revenue.export.unavailable", locale);
  const denied = t("revenue.export.roleRequired", locale);
  const reason =
    descriptor?.enabled === false &&
    descriptor.disabledReasonCode === "ops_revenue_role_required"
      ? denied
      : unavailable;

  async function download() {
    if (!enabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      const file = await getOpsClient().downloadOpsRevenueExport(query);
      const url = URL.createObjectURL(file);
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = `ops-revenue-${query.period}.csv`;
        link.click();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (cause) {
      const status = cause instanceof ApiClientError ? cause.statusCode : null;
      setError(
        status === 403
          ? denied
          : status === 409
            ? t("revenue.export.changed", locale)
            : unavailable,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <span
      title={enabled ? undefined : reason}
      style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
    >
      <CanvasBtn
        theme={theme}
        icon="ext"
        disabled={!enabled || busy}
        onClick={() => void download()}
      >
        {t(
          busy ? "revenue.export.downloading" : "revenue.action.export",
          locale,
        )}
      </CanvasBtn>
      {error && (
        <span role="alert" style={{ color: theme.danger }}>
          {error}
        </span>
      )}
    </span>
  );
}
