"use client";

import { CanvasBanner, CanvasBtn, buildCanvasTheme } from "@drts/ui-web";
import { useTranslation } from "../../lib/i18n";

const theme = buildCanvasTheme({
  surface: "ops",
  dark: true,
  density: "compact",
});

export function SosLoadError({
  messageKey,
  retrying,
  onRetry,
}: {
  messageKey:
    | "sos.board.loadError"
    | "sos.records.loadError"
    | "sos.trips.loadError";
  retrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div role="alert">
      <CanvasBanner
        theme={theme}
        tone="danger"
        icon="warn"
        title={t("sos.queue.systemErrorTitle")}
        body={t(messageKey)}
        actions={
          <CanvasBtn theme={theme} disabled={retrying} onClick={onRetry}>
            {t("sos.common.retry")}
          </CanvasBtn>
        }
      />
    </div>
  );
}
