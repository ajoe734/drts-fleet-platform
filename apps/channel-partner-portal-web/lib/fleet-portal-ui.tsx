import type { CanvasTheme } from "@drts/ui-web";
import { CanvasBanner } from "@drts/ui-web";
import { t, type Locale } from "./translations";

// Shows the caller's status message when authoritative channel data is unavailable.
export function DataSourceNotice({
  theme,
  source,
  body,
  evidenceMarker,
}: {
  theme: CanvasTheme;
  source: "live" | "fallback";
  body: string;
  evidenceMarker?: string;
}) {
  return (
    <>
      <span hidden data-testid="drts-runtime-evidence">
        {evidenceMarker ?? `drts-data-source:${source}`}
      </span>
      {source === "live" ? null : (
        <CanvasBanner theme={theme} tone="info" icon="warn" body={body} />
      )}
    </>
  );
}

function humanizeCode(value: string) {
  return value.replace(/_/g, " ");
}

export function formatFleetCodeLabel(
  locale: Locale,
  prefix: string,
  code: string,
  fallback?: string,
) {
  const key = `${prefix}.${code}`;
  const translated = t(key, locale);
  if (translated !== key) {
    return translated;
  }
  return fallback ?? humanizeCode(code);
}
