"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createBrowserApiClient } from "../lib/browser-api-client";
import { useTranslation } from "../lib/i18n";

type Notice = {
  noticeId: string;
  title: string;
  body: string;
  severity: "info" | "warning" | "critical" | "maintenance";
  outcome: {
    outcomeId: string;
    notificationId: string | null;
    state: string;
    readAt: string | null;
  };
};
function isUnauthenticated(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === 401
  );
}

export function PlatformNoticeBanner() {
  const { t } = useTranslation();
  const client = useMemo(() => createBrowserApiClient(), []);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const alive = useRef(false);
  const readRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let generation = 0;
    let active: AbortController | null = null;
    async function refresh() {
      active?.abort();
      const request = new AbortController();
      active = request;
      const current = ++generation;
      try {
        const items = await client.getList<Notice>(
          "/api/tenant/notifications/platform-notices",
          { signal: request.signal },
        );
        if (!disposed && current === generation && !request.signal.aborted) {
          setNotices(items);
          setError(null);
        }
      } catch (e) {
        if (!disposed && current === generation && !request.signal.aborted) {
          setNotices([]);
          // The root layout mounts this banner only for a verified session,
          // but the session can expire while the page stays open and the proxy
          // then answers 401. There are no notices to show, and the raw API
          // error must not be put on the page.
          setError(
            isUnauthenticated(e)
              ? null
              : e instanceof Error
                ? e.message
                : String(e),
          );
        }
      } finally {
        if (current === generation) active = null;
      }
    }
    refreshRef.current = refresh;
    void refresh();
    const timer = setInterval(() => {
      if (!active) void refresh();
    }, 30_000);
    return () => {
      disposed = true;
      alive.current = false;
      generation++;
      active?.abort();
      readRequest.current?.abort();
      readRequest.current = null;
      clearInterval(timer);
      refreshRef.current = null;
    };
  }, [client]);
  const read = useCallback(
    async (notice: Notice) => {
      if (!alive.current || readRequest.current) return;
      const request = new AbortController();
      readRequest.current = request;
      setPending(notice.noticeId);
      setError(null);
      try {
        const ack = await client.post<Notice["outcome"]>(
          `/api/tenant/notifications/platform-notices/${encodeURIComponent(notice.noticeId)}/read`,
          {
            body: { outcomeId: notice.outcome.outcomeId },
            signal: request.signal,
          },
        );
        if (!ack?.readAt || ack.outcomeId !== notice.outcome.outcomeId)
          throw new Error(t("platformNotice.readNotAcknowledged"));
        if (alive.current && !request.signal.aborted)
          await refreshRef.current?.();
      } catch (e) {
        if (alive.current && !request.signal.aborted)
          setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (readRequest.current === request) {
          readRequest.current = null;
          if (alive.current && !request.signal.aborted) setPending(null);
        }
      }
    },
    [client, t],
  );
  return (
    <section aria-label={t("platformNotice.section")} aria-live="polite">
      {error && <p role="alert">{error}</p>}
      {notices.map((n) => (
        <article
          key={n.noticeId}
          role={
            n.severity === "critical" || n.severity === "maintenance"
              ? "alert"
              : "status"
          }
          style={{
            padding: 12,
            border: `1px solid ${n.severity === "critical" ? "#dc2626" : "#94a3b8"}`,
            marginBottom: 8,
          }}
        >
          <strong>{n.title}</strong>
          <p>{n.body}</p>
          <button
            type="button"
            disabled={Boolean(pending) || Boolean(n.outcome.readAt)}
            onClick={() => void read(n)}
          >
            {t(
              n.outcome.readAt
                ? "platformNotice.read"
                : "platformNotice.markRead",
            )}
          </button>
        </article>
      ))}
    </section>
  );
}
