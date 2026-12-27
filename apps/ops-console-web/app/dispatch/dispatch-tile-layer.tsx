"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  CanvasBtn as Btn,
  buildCanvasTheme,
  type CanvasTheme,
} from "@drts/ui-web";
import { GoogleMapBaseLayer } from "@/components/google-map-base-layer";
import type { Locale } from "@/lib/translations";
import { t } from "@/lib/translations";
import {
  resolveOpsMapBasemapStatus,
  type OpsMapBasemapStatus,
  type OpsMapExternalLayerStatus,
  type OpsMapProviderStatus,
  type OpsMapTile,
  type OpsMapTileViewport,
} from "./ops-map-board";

/** Failed tiles are requested again on this interval, or from the button. */
export const TILE_RETRY_INTERVAL_MS = 30_000;
/** A base layer that never settles is treated as unavailable after this. */
export const EXTERNAL_LAYER_TIMEOUT_MS = 10_000;

const theme: CanvasTheme = buildCanvasTheme({
  surface: "ops",
  dark: true,
  density: "compact",
});

type TileOutcome = { result: "loaded" | "failed"; attempt: number };

type BasemapContextValue = {
  status: OpsMapBasemapStatus;
  tiles: OpsMapTile[];
  failedTileCount: number;
  outcomes: Record<string, TileOutcome>;
  attempts: Record<string, number>;
  externalLayerAttempt: number;
  canRetry: boolean;
  retrying: boolean;
  retry: () => void;
  reportTile: (id: string, outcome: TileOutcome | null) => void;
  reportExternalLayer: (status: OpsMapExternalLayerStatus) => void;
};

const BasemapContext = createContext<BasemapContextValue | null>(null);

function useBasemap() {
  const value = useContext(BasemapContext);
  if (!value) {
    throw new Error("Dispatch map parts need DispatchBasemapProvider.");
  }
  return value;
}

function tileId(tile: OpsMapTile) {
  return `${tile.key}|${tile.src}`;
}

/**
 * Holds what the browser really loaded, for the status pill, the notice and the
 * tiles. The page refreshes itself every few seconds with new tile objects, so
 * nothing here may depend on the identity of `tiles`.
 */
export function DispatchBasemapProvider({
  tiles,
  children,
}: {
  tiles: OpsMapTile[];
  children: ReactNode;
}) {
  const [outcomes, setOutcomes] = useState<Record<string, TileOutcome>>({});
  const [attempts, setAttempts] = useState<Record<string, number>>({});
  const [externalLayer, setExternalLayer] =
    useState<OpsMapExternalLayerStatus>("loading");
  const [externalLayerAttempt, setExternalLayerAttempt] = useState(0);
  const [externalLayerTimedOut, setExternalLayerTimedOut] = useState(false);
  const [retryRound, setRetryRound] = useState(0);

  const reportTile = useCallback((id: string, outcome: TileOutcome | null) => {
    setOutcomes((current) => {
      const next = { ...current };
      if (outcome) {
        next[id] = outcome;
      } else {
        delete next[id];
      }
      return next;
    });
  }, []);

  const failedIds = tiles
    .map(tileId)
    .filter((id) => outcomes[id]?.result === "failed");
  const failedTileCount = failedIds.length;
  const status = resolveOpsMapBasemapStatus({
    externalLayer:
      externalLayer === "loading" && externalLayerTimedOut
        ? "error"
        : externalLayer,
    tileCount: tiles.length,
    loadedTileCount: tiles.filter(
      (tile) => outcomes[tileId(tile)]?.result === "loaded",
    ).length,
    failedTileCount,
  });
  // A base layer that timed out is still waiting for its first answer. Mounting
  // it again would share that pending request, so there is nothing to retry.
  const canRetry = failedTileCount > 0 || externalLayer === "error";
  const retrying = failedIds.some(
    (id) => (attempts[id] ?? 0) > (outcomes[id]?.attempt ?? 0),
  );

  function retryTiles() {
    setAttempts((current) => {
      const next = { ...current };
      for (const id of failedIds) {
        next[id] = (outcomes[id]?.attempt ?? 0) + 1;
      }
      return next;
    });
  }

  function retry() {
    retryTiles();
    if (externalLayer === "error") {
      setExternalLayerAttempt((current) => current + 1);
    }
  }

  useEffect(() => {
    if (externalLayer !== "loading") {
      return;
    }
    const timer = window.setTimeout(
      () => setExternalLayerTimedOut(true),
      EXTERNAL_LAYER_TIMEOUT_MS,
    );
    return () => {
      window.clearTimeout(timer);
      setExternalLayerTimedOut(false);
    };
  }, [externalLayer]);

  const handleRetryTimer = useEffectEvent(() => {
    if (document.visibilityState !== "hidden") {
      retryTiles();
    }
    setRetryRound((current) => current + 1);
  });
  const waitingForTiles = failedTileCount > 0 && status !== "ready";
  useEffect(() => {
    if (!waitingForTiles) {
      return;
    }
    const timer = window.setTimeout(
      () => handleRetryTimer(),
      TILE_RETRY_INTERVAL_MS,
    );
    return () => window.clearTimeout(timer);
  }, [retryRound, waitingForTiles]);

  return (
    <BasemapContext.Provider
      value={{
        status,
        tiles,
        failedTileCount,
        outcomes,
        attempts,
        externalLayerAttempt,
        canRetry,
        retrying,
        retry,
        reportTile,
        reportExternalLayer: setExternalLayer,
      }}
    >
      {children}
    </BasemapContext.Provider>
  );
}

function DispatchTile({
  tile,
  attempt,
  style,
}: {
  tile: OpsMapTile;
  attempt: number;
  style: CSSProperties;
}) {
  const { reportTile } = useBasemap();
  const imageRef = useRef<HTMLImageElement>(null);
  const id = tileId(tile);

  // The server-rendered image can settle before React attaches its handlers.
  useEffect(() => {
    const image = imageRef.current;
    if (image?.complete) {
      reportTile(id, {
        result: image.naturalWidth > 0 ? "loaded" : "failed",
        attempt,
      });
    }
  }, [attempt, id, reportTile]);
  useEffect(() => () => reportTile(id, null), [id, reportTile]);

  return (
    <img
      // A new element is needed for the browser to request the same URL again.
      key={attempt}
      ref={imageRef}
      alt=""
      aria-hidden="true"
      src={tile.src}
      style={style}
      onLoad={() => reportTile(id, { result: "loaded", attempt })}
      onError={() => reportTile(id, { result: "failed", attempt })}
    />
  );
}

/** Basemap tiles and the existing Google layer, inside the map frame. */
export function DispatchTileLayer({
  viewport,
  locale,
  ariaLabel,
}: {
  viewport: OpsMapTileViewport;
  locale: Locale;
  ariaLabel: string;
}) {
  const {
    attempts,
    externalLayerAttempt,
    failedTileCount,
    outcomes,
    reportExternalLayer,
    status,
    tiles,
  } = useBasemap();
  const hostRef = useRef<HTMLDivElement>(null);
  const center = useMemo(
    () => ({ lat: viewport.centerLat, lng: viewport.centerLng }),
    [viewport.centerLat, viewport.centerLng],
  );

  // The shared Google layer publishes its state as a data attribute, which is
  // also what the hosted map checks read.
  useEffect(() => {
    const layer = hostRef.current?.querySelector("[data-google-map-status]");
    if (!layer) {
      reportExternalLayer("fallback");
      return;
    }
    const read = () =>
      reportExternalLayer(
        layer.getAttribute(
          "data-google-map-status",
        ) as OpsMapExternalLayerStatus,
      );
    read();
    const observer = new MutationObserver(read);
    observer.observe(layer, { attributeFilter: ["data-google-map-status"] });
    return () => {
      observer.disconnect();
      reportExternalLayer("loading");
    };
  }, [externalLayerAttempt, reportExternalLayer]);

  return (
    <div
      ref={hostRef}
      data-ops-map-basemap-status={status}
      data-ops-map-failed-tiles={failedTileCount}
      style={{ display: "contents" }}
    >
      {tiles.map((tile) => {
        const id = tileId(tile);
        return (
          <DispatchTile
            key={id}
            tile={tile}
            attempt={attempts[id] ?? 0}
            style={{
              position: "absolute",
              width: `${(viewport.tileSize / viewport.width) * 100}%`,
              height: `${(viewport.tileSize / viewport.height) * 100}%`,
              objectFit: "cover",
              left: `${(tile.leftPx / viewport.width) * 100}%`,
              top: `${(tile.topPx / viewport.height) * 100}%`,
              // Hides the browser's broken-image box behind the pins.
              visibility:
                outcomes[id]?.result === "failed" ? "hidden" : "visible",
            }}
          />
        );
      })}
      {tiles.length === 0 && status !== "ready" ? (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            color: theme.textMuted,
            fontSize: 12,
            padding: 18,
            textAlign: "center",
            background: `linear-gradient(135deg, ${theme.surfaceHi}, ${theme.infoBg})`,
          }}
        >
          {status === "unconfigured"
            ? t("dispatch.workflow.map.tileFallback", locale)
            : t(`dispatch.workflow.map.basemap.${status}`, locale)}
        </div>
      ) : null}
      <GoogleMapBaseLayer
        key={externalLayerAttempt}
        ariaLabel={ariaLabel}
        center={center}
        zoom={viewport.zoom}
      />
    </div>
  );
}

function statusTone(
  coordinateStatus: OpsMapProviderStatus,
  basemapStatus: OpsMapBasemapStatus,
): CSSProperties {
  if (coordinateStatus === "no_spatial_data") {
    return { color: theme.neutral, background: theme.neutralBg };
  }
  if (coordinateStatus === "ready" && basemapStatus === "ready") {
    return { color: theme.success, background: theme.successBg };
  }
  if (coordinateStatus === "ready" && basemapStatus === "loading") {
    return { color: theme.info, background: theme.infoBg };
  }
  return { color: theme.warn, background: theme.warnBg };
}

/**
 * "Map ready" needs governed coordinates and a basemap that really loaded. The
 * basemap texts describe the background only: they are also shown while orders
 * or supply have no coordinates.
 */
export function DispatchMapStatus({
  coordinateStatus,
  locale,
}: {
  coordinateStatus: OpsMapProviderStatus;
  locale: Locale;
}) {
  const { status } = useBasemap();

  return (
    <span
      className={`spatial-map-status spatial-map-status-${coordinateStatus}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        borderRadius: 999,
        padding: "5px 10px",
        border: "1px solid currentColor",
        fontSize: 11,
        fontWeight: 700,
        ...statusTone(coordinateStatus, status),
      }}
    >
      {coordinateStatus === "ready" && status !== "ready"
        ? t(`dispatch.workflow.map.basemap.${status}`, locale)
        : t(`dispatch.workflow.map.status.${coordinateStatus}`, locale)}
    </span>
  );
}

/** Visible warning while basemap images are missing; clears once they load. */
export function DispatchBasemapNotice({ locale }: { locale: Locale }) {
  const { canRetry, failedTileCount, retry, retrying, status, tiles } =
    useBasemap();
  if (status !== "partial" && status !== "failed") {
    return null;
  }

  return (
    <div
      data-ops-map-basemap-notice={status}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        padding: "10px 12px",
        borderRadius: 12,
        fontSize: 12,
        color: theme.warn,
        background: theme.warnBg,
        border: `1px solid ${theme.warnBorder}`,
      }}
    >
      {/* The button label changes on every retry, so it stays outside. */}
      <div role="alert" style={{ display: "grid", gap: 2 }}>
        <strong>
          {t(`dispatch.workflow.map.basemapNotice.${status}`, locale)}
        </strong>
        <span>
          {tiles.length > 0
            ? t("dispatch.workflow.map.basemapNotice.tiles", locale, {
                failed: failedTileCount,
                total: tiles.length,
              })
            : t(
                canRetry
                  ? "dispatch.workflow.map.basemapNotice.provider"
                  : "dispatch.workflow.map.basemapNotice.providerWaiting",
                locale,
              )}{" "}
          {t("dispatch.workflow.map.basemapNotice.stillUsable", locale)}
        </span>
      </div>
      {canRetry ? (
        <Btn
          theme={theme}
          size="sm"
          variant="secondary"
          disabled={retrying}
          onClick={retry}
        >
          {retrying
            ? t("dispatch.workflow.map.basemapNotice.retrying", locale)
            : t("dispatch.workflow.map.basemapNotice.retry", locale)}
        </Btn>
      ) : null}
    </div>
  );
}
