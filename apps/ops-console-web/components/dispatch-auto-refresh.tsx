"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useTransition,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";

type RefreshControl = {
  refresh: (periodic?: boolean) => void;
  beginMutation: () => () => void;
};
const RefreshContext = createContext<RefreshControl | null>(null);

/** One owner for every RSC refresh on this order, including command readback.
 * A periodic refresh must never supersede the payload acknowledging a command. */
export function DispatchRefreshProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const busy = useRef(false);
  const mutations = useRef(0);
  const queued = useRef(false);
  const refresh = useCallback(
    (periodic = false) => {
      if (busy.current || mutations.current > 0) {
        if (!periodic) queued.current = true;
        return;
      }
      busy.current = true;
      queued.current = false;
      startTransition(() => {
        router.refresh();
      });
    },
    [router],
  );
  const beginMutation = useCallback(() => {
    mutations.current += 1;
    return () => {
      mutations.current -= 1;
      if (queued.current && mutations.current === 0) refresh();
    };
  }, [refresh]);
  useEffect(() => {
    if (!refreshing) {
      busy.current = false;
      if (queued.current && mutations.current === 0) refresh();
    }
  }, [refreshing, refresh]);
  return (
    <RefreshContext.Provider value={{ refresh, beginMutation }}>
      {children}
    </RefreshContext.Provider>
  );
}

export function useDispatchRefresh(): RefreshControl {
  const control = useContext(RefreshContext);
  const router = useRouter();
  return (
    control ?? {
      refresh: () => router.refresh(),
      beginMutation: () => () => {},
    }
  );
}

type DispatchAutoRefreshProps = {
  intervalMs: number;
  enabled?: boolean;
};

export function DispatchAutoRefresh({
  intervalMs,
  enabled = true,
}: DispatchAutoRefreshProps) {
  const control = useContext(RefreshContext);
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const handleRefresh = useEffectEvent(() => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    )
      return;
    if (control) {
      control.refresh(true);
      return;
    }
    if (refreshing) return;
    startTransition(() => {
      router.refresh();
    });
  });
  useEffect(() => {
    if (!enabled || intervalMs <= 0) return;
    const timer = window.setInterval(() => {
      handleRefresh();
    }, intervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, handleRefresh, intervalMs]);
  return null;
}
