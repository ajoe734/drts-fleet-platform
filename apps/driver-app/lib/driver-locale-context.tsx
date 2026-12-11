import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import {
  commitDriverLocaleRecord,
  getDefaultDriverLocaleSnapshot,
  getDriverLocaleSnapshot,
  setDriverLocaleOwner,
  subscribeDriverLocale,
} from "./driver-locale";
import { getDriverStringResources } from "./strings";

/** Every subscribed screen re-renders without changing its identity or effects. */
export function useDriverLocale() {
  try {
    return useSyncExternalStore(
      subscribeDriverLocale,
      getDriverLocaleSnapshot,
      getDefaultDriverLocaleSnapshot,
    ).locale;
  } catch {
    // Allow direct non-React component invocation harnesses (e.g. nav-wiring.test.ts)
    // that mock only useState/useEffect without mounting a React dispatcher.
    return getDriverLocaleSnapshot().locale;
  }
}
export function useDriverStringResources() {
  return getDriverStringResources(useDriverLocale());
}
/** A single preference read per current owner. Locale changes never restart this read. */
export function DriverLocaleProvider({ children }: { children: ReactNode }) {
  const owner = useSyncExternalStore(
    subscribeDriverLocale,
    getDriverLocaleSnapshot,
    getDefaultDriverLocaleSnapshot,
  ).driverId;
  useEffect(() => {
    let active = true;
    void import("./api-client")
      .then(async (api) => {
        await api.initializeDriverIdentity();
        if (!active) return;
        setDriverLocaleOwner(
          api.isDriverIdentityProvisioned() ? api.getDriverId() : null,
        );
      })
      .catch(() => {
        /* The existing identity UI owns initialization errors. */
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!owner) return;
    let active = true;
    const started = getDriverLocaleSnapshot();
    void import("./api-client")
      .then(async (api) => {
        const settings = await api.getDriverClient().getDriverSettings(owner);
        const current = getDriverLocaleSnapshot();
        if (
          active &&
          current.driverId === owner &&
          current.revision === started.revision &&
          api.isDriverIdentityProvisioned() &&
          api.getDriverId() === owner
        ) {
          commitDriverLocaleRecord(settings, owner);
        }
      })
      .catch(() => {
        /* Keep default/current display; settings keeps its normal retry UI. */
      });
    return () => {
      active = false;
    };
  }, [owner]);
  return children;
}
