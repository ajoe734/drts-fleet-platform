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

    const syncWithActiveTrip = async (
      trigger: "startup" | "foreground" | "periodic",
    ) => {
      await syncDriverIdentityBootstrap({
        trigger,
        allowUnprovisionedRoute: () =>
          allowUnprovisionedDriverRoute(segmentsRef.current),
        cancelled: () => cancelled,
        getDriverIdentityIssue,
        initializeDriverIdentity,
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
      if (!cancelled) {
        void driverPush.syncSession();
        driverPushOpen.identitySynced();
      }
    };

    void syncWithActiveTrip("startup");

    const subscription = AppState.addEventListener("change", (nextAppState) => {
      if (nextAppState === "active") {
        void syncWithActiveTrip("foreground");
      }
    });
    const refreshInterval = setInterval(() => {
      void syncWithActiveTrip("periodic");
    }, DRIVER_SESSION_REVALIDATE_INTERVAL_MS);

    return () => {
      cancelled = true;
      subscription.remove();
      clearInterval(refreshInterval);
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
