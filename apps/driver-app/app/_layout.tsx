import { useEffect, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import { Tabs, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ThemeProvider } from "@react-navigation/native";
import "react-native-reanimated";

import {
  initializeDriverLocationHeartbeat,
  syncDriverLocationHeartbeat,
} from "@/lib/driver-location-heartbeat";
import { syncDriverIdentityBootstrap } from "@/lib/driver-identity-bootstrap";
import { startDriverPushBootstrap } from "@/lib/driver-push-bootstrap";
import {
  startDriverPushForeground,
  type DriverPushNotice,
} from "@/lib/driver-push-foreground";
import { startDriverPushOpen } from "@/lib/driver-push-open";
import { evaluateTrackingRecovery } from "@/lib/driver-tracking-recovery";
import {
  allowUnprovisionedDriverRoute,
  resetDriverAppToOnboarding,
} from "@/lib/driver-identity-routing";
import * as driverApiClient from "@/lib/api-client";
import {
  formatDriverError,
  getDriverClient,
  getDriverIdentityIssue,
  initializeDriverIdentity,
  isDriverIdentityProvisioned,
} from "@/lib/api-client";

import { driverNavigationTheme, driverTheme } from "@/lib/theme";
import {
  DriverLocaleProvider,
  useDriverLocale,
  useDriverStringResources,
} from "@/lib/driver-locale-context";
import { driverMessage } from "@/lib/locale-presentation";
import { DriverBottomTabBar } from "@/components/driver-bottom-tab-bar";
import { DriverPushForegroundNotice } from "@/components/driver-push-foreground-notice";

const DRIVER_SESSION_REVALIDATE_INTERVAL_MS = 10 * 60 * 1000;

export const DRIVER_BOOTSTRAP_RETRY_DELAYS_MS = [
  2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 30_000,
] as const;

type DriverBootstrapTrigger = "startup" | "foreground" | "periodic";

function readDriverSessionEpoch(): number | null {
  try {
    return typeof driverApiClient.getDriverSessionEpoch === "function"
      ? driverApiClient.getDriverSessionEpoch()
      : null;
  } catch {
    return null;
  }
}

function readCurrentDriverId(): string | null {
  try {
    if (!isDriverIdentityProvisioned()) {
      return null;
    }
    return typeof driverApiClient.getDriverId === "function"
      ? driverApiClient.getDriverId()
      : null;
  } catch {
    return null;
  }
}

function subscribeOptionalDriverSessionEpoch(listener: () => void): () => void {
  try {
    return typeof driverApiClient.subscribeDriverSessionEpoch === "function"
      ? driverApiClient.subscribeDriverSessionEpoch(listener)
      : () => {};
  } catch {
    return () => {};
  }
}

function registerOptionalProtectedCacheClearHandler(
  handler: () => void,
): () => void {
  try {
    return typeof driverApiClient.registerProtectedCacheClearHandler ===
      "function"
      ? driverApiClient.registerProtectedCacheClearHandler(handler)
      : () => {};
  } catch {
    return () => {};
  }
}

export const unstable_settings = {
  initialRouteName: "onboarding",
};

function DriverHeartbeatBootstrap({ children }: { children: ReactNode }) {
  const router = useRouter();
  const segments = useSegments();
  const segmentsRef = useRef<string[]>(segments);
  const [pushNotice, setPushNotice] = useState<DriverPushNotice | null>(null);

  useEffect(() => {
    segmentsRef.current = [...segments];
  }, [segments]);

  useEffect(() => {
    initializeDriverLocationHeartbeat();

    let cancelled = false;
    let inFlightSync = false;
    let pendingFollowUp: {
      trigger: DriverBootstrapTrigger;
      resetRetryBudget: boolean;
      sessionEpoch: number | null;
      driverId: string | null;
    } | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimerMeta: {
      sessionEpoch: number | null;
      driverId: string | null;
    } | null = null;
    let currentRunMeta: {
      sessionEpoch: number | null;
      driverId: string | null;
    } | null = null;
    let retryAttempt = 0;
    let identityGeneration = 0;
    let hydratingInitialIdentity = false;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      retryTimerMeta = null;
    };

    const matchesSession = (
      meta: { sessionEpoch: number | null; driverId: string | null } | null,
      expectedEpoch: number | null,
      expectedDriverId: string | null,
    ) =>
      meta !== null &&
      meta.sessionEpoch === expectedEpoch &&
      meta.driverId === expectedDriverId;

    const invalidateSessionWork = () => {
      identityGeneration += 1;
      clearRetryTimer();
      retryAttempt = 0;
      pendingFollowUp = null;
    };

    const driverPush = startDriverPushBootstrap({
      onReportError: (event) => {
        console.warn(event.message, event.statusCode ?? "");
      },
    });
    const driverPushOpen = startDriverPushOpen({
      enabled: driverPush.available,
      navigate: (href) => router.push(href),
    });
    const driverPushForeground = startDriverPushForeground({
      enabled: driverPush.available,
      open: driverPushOpen.open,
      onNoticeChange: setPushNotice,
    });

    const unregisterCacheClear = registerOptionalProtectedCacheClearHandler(
      () => {
        if (!isDriverIdentityProvisioned()) {
          invalidateSessionWork();
          return;
        }
        const currentEpoch = readDriverSessionEpoch();
        const currentDriverId = readCurrentDriverId();
        if (
          retryTimer !== null &&
          !matchesSession(retryTimerMeta, currentEpoch, currentDriverId)
        ) {
          clearRetryTimer();
          retryAttempt = 0;
        }
        if (
          pendingFollowUp &&
          !matchesSession(pendingFollowUp, currentEpoch, currentDriverId)
        ) {
          pendingFollowUp = null;
        }
        if (
          inFlightSync &&
          !matchesSession(currentRunMeta, currentEpoch, currentDriverId)
        ) {
          identityGeneration += 1;
        }
      },
    );
    const unsubscribeSessionEpoch = subscribeOptionalDriverSessionEpoch(() => {
      if (!hydratingInitialIdentity) {
        invalidateSessionWork();
        if (!cancelled && isDriverIdentityProvisioned()) {
          requestSync("startup");
        }
      }
    });

    const scheduleRetry = (
      trigger: DriverBootstrapTrigger,
      expectedGeneration: number,
      expectedSessionEpoch: number | null,
      expectedDriverId: string | null,
    ) => {
      clearRetryTimer();
      if (
        cancelled ||
        !isDriverIdentityProvisioned() ||
        retryAttempt >= DRIVER_BOOTSTRAP_RETRY_DELAYS_MS.length
      ) {
        return;
      }
      const delayMs = DRIVER_BOOTSTRAP_RETRY_DELAYS_MS[retryAttempt]!;
      retryAttempt += 1;
      retryTimerMeta = {
        sessionEpoch: expectedSessionEpoch,
        driverId: expectedDriverId,
      };
      retryTimer = setTimeout(() => {
        retryTimer = null;
        retryTimerMeta = null;
        if (
          cancelled ||
          inFlightSync ||
          !isDriverIdentityProvisioned() ||
          identityGeneration !== expectedGeneration ||
          (expectedSessionEpoch !== null &&
            readDriverSessionEpoch() !== expectedSessionEpoch) ||
          (expectedDriverId !== null &&
            readCurrentDriverId() !== expectedDriverId)
        ) {
          return;
        }
        requestSync(trigger, { isRetry: true });
      }, delayMs);
    };

    const runSync = async (trigger: DriverBootstrapTrigger) => {
      if (cancelled) {
        return;
      }
      inFlightSync = true;
      const wasProvisionedBeforeInit = isDriverIdentityProvisioned();
      let runHydrated = wasProvisionedBeforeInit;
      let runGeneration = identityGeneration;
      let runSessionEpoch = wasProvisionedBeforeInit
        ? readDriverSessionEpoch()
        : null;
      let runDriverId = wasProvisionedBeforeInit ? readCurrentDriverId() : null;
      currentRunMeta = wasProvisionedBeforeInit
        ? { sessionEpoch: runSessionEpoch, driverId: runDriverId }
        : null;

      if (!wasProvisionedBeforeInit) {
        hydratingInitialIdentity = true;
      }

      const isIdentitySwitched = () =>
        runHydrated &&
        (identityGeneration !== runGeneration ||
          (runSessionEpoch !== null &&
            readDriverSessionEpoch() !== runSessionEpoch) ||
          (runDriverId !== null && readCurrentDriverId() !== runDriverId));

      try {
        const outcome = await syncDriverIdentityBootstrap({
          trigger,
          requestPermissions: false,
          allowUnprovisionedRoute: () =>
            allowUnprovisionedDriverRoute(segmentsRef.current),
          cancelled: () =>
            cancelled || (isIdentitySwitched() && isDriverIdentityProvisioned()),
          getDriverIdentityIssue,
          initializeDriverIdentity: async () => {
            try {
              await initializeDriverIdentity();
            } finally {
              if (!wasProvisionedBeforeInit) {
                hydratingInitialIdentity = false;
                runHydrated = true;
                runGeneration = identityGeneration;
                runSessionEpoch = isDriverIdentityProvisioned()
                  ? readDriverSessionEpoch()
                  : null;
                runDriverId = isDriverIdentityProvisioned()
                  ? readCurrentDriverId()
                  : null;
                currentRunMeta = isDriverIdentityProvisioned()
                  ? { sessionEpoch: runSessionEpoch, driverId: runDriverId }
                  : null;
              }
            }
          },
          isDriverIdentityProvisioned,
          listDriverTasks: () => getDriverClient().listDriverTasks(),
          listDriverShifts: () => getDriverClient().listShifts(),
          onWarning: (error) => {
            console.warn(
              "Driver heartbeat bootstrap sync failed",
              formatDriverError(error, driverMessage("m1408")),
            );
          },
          resetDriverAppToOnboarding,
          router,
          syncDriverLocationHeartbeat,
          evaluateTrackingRecovery,
        });
        const staleAfterRun = cancelled || isIdentitySwitched();
        if (!staleAfterRun) {
          void driverPush.syncSession();
          driverPushOpen.identitySynced();
          if (
            outcome === "retry" &&
            isDriverIdentityProvisioned() &&
            !pendingFollowUp
          ) {
            scheduleRetry(
              trigger,
              runGeneration,
              runSessionEpoch,
              runDriverId,
            );
          } else if (outcome !== "retry" || !isDriverIdentityProvisioned()) {
            clearRetryTimer();
            retryAttempt = 0;
          }
        }
      } finally {
        hydratingInitialIdentity = false;
        inFlightSync = false;
        currentRunMeta = null;
        if (!cancelled && pendingFollowUp) {
          const next = pendingFollowUp;
          pendingFollowUp = null;
          if (next.resetRetryBudget) {
            retryAttempt = 0;
          }
          void runSync(next.trigger);
        }
      }
    };

    const requestSync = (
      trigger: DriverBootstrapTrigger,
      options?: { isRetry?: boolean },
    ) => {
      if (cancelled) {
        return;
      }
      if (!options?.isRetry) {
        clearRetryTimer();
        if (inFlightSync) {
          pendingFollowUp = {
            trigger,
            resetRetryBudget: true,
            sessionEpoch: readDriverSessionEpoch(),
            driverId: readCurrentDriverId(),
          };
          return;
        }
        retryAttempt = 0;
      } else if (inFlightSync) {
        return;
      }
      void runSync(trigger);
    };

    requestSync("startup");

    const subscription = AppState.addEventListener("change", (nextAppState) => {
      if (nextAppState === "active") {
        requestSync("foreground");
      }
    });
    const refreshInterval = setInterval(() => {
      requestSync("periodic");
    }, DRIVER_SESSION_REVALIDATE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearRetryTimer();
      pendingFollowUp = null;
      subscription.remove();
      clearInterval(refreshInterval);
      unregisterCacheClear();
      unsubscribeSessionEpoch();
      driverPush.dispose();
      driverPushOpen.dispose();
      driverPushForeground.dispose();
    };
  }, [router]);

  return (
    <DriverPushForegroundNotice notice={pushNotice}>
      {children}
    </DriverPushForegroundNotice>
  );
}

function RootTabsNavigator() {
  useDriverLocale();
  const { driverRouteTitles } = useDriverStringResources();

  return (
    <Tabs
      tabBar={(props) =>
        props.state.routes[props.state.index]?.name ===
        "driver-activate" ? null : (
          <DriverBottomTabBar {...props} />
        )
      }
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: driverTheme.colors.bgRaised,
          borderTopColor: driverTheme.colors.border,
        },
        tabBarActiveTintColor: driverTheme.colors.primary,
        tabBarInactiveTintColor: driverTheme.colors.textMuted,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: driverMessage("m0105"),
        }}
      />
      <Tabs.Screen
        name="jobs"
        options={{
          title: driverMessage("m0546"),
        }}
      />
      <Tabs.Screen
        name="trip"
        options={{
          title: driverMessage("m0680"),
        }}
      />
      <Tabs.Screen
        name="platform-presence"
        options={{
          title: driverMessage("m0304"),
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: driverMessage("m1219"),
        }}
      />
      <Tabs.Screen
        name="onboarding"
        options={{
          title: driverRouteTitles.onboarding,
          href: null,
        }}
      />
      <Tabs.Screen name="driver-activate" options={{ href: null }} />
      <Tabs.Screen
        name="earnings"
        options={{
          title: driverRouteTitles.earnings,
          href: null,
        }}
      />
      <Tabs.Screen
        name="shift"
        options={{
          title: driverRouteTitles.shift,
          href: null,
        }}
      />
      <Tabs.Screen
        name="academy"
        options={{
          title: driverRouteTitles.academy,
          href: null,
        }}
      />
      <Tabs.Screen
        name="sos"
        options={{
          title: driverRouteTitles.sos,
          href: null,
        }}
      />
    </Tabs>
  );
}

export default function RootLayout() {
  return (
    <DriverLocaleProvider>
      <ThemeProvider value={driverNavigationTheme}>
        <DriverHeartbeatBootstrap>
          <StatusBar style={driverTheme.mode === "dark" ? "light" : "dark"} />
          <RootTabsNavigator />
        </DriverHeartbeatBootstrap>
      </ThemeProvider>
    </DriverLocaleProvider>
  );
}
