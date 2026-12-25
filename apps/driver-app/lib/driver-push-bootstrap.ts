import { Platform } from "react-native";

import {
  getDriverAppConfig,
  getDriverClient,
  getDriverDeviceId,
  getDriverId,
  getDriverSessionEpoch,
  getProvisionedSession,
  isDriverIdentityProvisioned,
  subscribeDriverSessionEpoch,
} from "@/lib/api-client";
import {
  createDriverPushRegistration,
  createDriverPushSessionCoordinator,
  type DriverPushSessionBinding,
  type DriverPushSessionErrorEvent,
} from "@/lib/driver-push";

const PUSH_DEVICES_PATH = "/api/driver/profile/push-devices";

export interface DriverPushBootstrap {
  /** False when this build cannot use push; Firebase must then stay unloaded. */
  available: boolean;
  /** Binds push to whoever is signed in now. Never rejects. */
  syncSession(): Promise<void>;
  dispose(): void;
}

type DriverNativeNotifications = {
  iosConfigured?: boolean;
  androidConfigured?: boolean;
};

function resolvePushApp() {
  const config = getDriverAppConfig();
  const platform = Platform.OS;
  const native = config?.extra?.driverNativeNotifications as
    | DriverNativeNotifications
    | undefined;
  return {
    platform,
    nativeConfigured:
      (platform === "ios"
        ? native?.iosConfigured
        : native?.androidConfigured) === true,
    appId:
      platform === "ios"
        ? config?.ios?.bundleIdentifier
        : config?.android?.package,
    appVersion: config?.version,
  };
}

function readSessionBinding(
  app: ReturnType<typeof resolvePushApp>,
): DriverPushSessionBinding | null {
  if (!isDriverIdentityProvisioned()) {
    return null;
  }
  const driverId = getDriverId();
  const sessionEpoch = getDriverSessionEpoch();

  const assertSameSession = () => {
    if (
      !isDriverIdentityProvisioned() ||
      getDriverSessionEpoch() !== sessionEpoch ||
      getDriverId() !== driverId
    ) {
      throw new Error("Driver session changed before push token report.");
    }
  };

  return {
    driverId,
    sessionEpoch,
    async reportToken({ token }) {
      assertSameSession();
      const session = getProvisionedSession();
      const command = {
        platform: app.platform,
        provider: "fcm_v1",
        token,
        appId: app.appId,
        appVersion: app.appVersion,
        deviceId: session?.deviceId ?? (await getDriverDeviceId()),
        ...(session ? { bindingId: session.bindingId } : {}),
      };
      await getDriverClient().post(PUSH_DEVICES_PATH, {
        // Read on every attempt: the client's retry after a 401 uses whichever
        // session is current by then, which must not carry this one's token.
        get body() {
          assertSameSession();
          return command;
        },
      });
    },
  };
}

/**
 * Connects push registration to the signed-in driver for the app root. Push is
 * optional: any failure here leaves sign-in and location heartbeat untouched.
 */
export function startDriverPushBootstrap(options: {
  onReportError?: (event: DriverPushSessionErrorEvent) => void;
}): DriverPushBootstrap {
  try {
    const app = resolvePushApp();
    const registration = createDriverPushRegistration(app);
    const coordinator = createDriverPushSessionCoordinator({
      registration,
      ...(options.onReportError ? { onError: options.onReportError } : {}),
    });
    let identityReady = false;

    const syncSession = async () => {
      identityReady = true;
      try {
        await coordinator.syncSession(readSessionBinding(app));
      } catch {
        // The next foreground or timed sync tries again.
      }
    };
    const unsubscribe = subscribeDriverSessionEpoch(() => {
      // Until the app root's first identity sync there is no session to replace.
      if (identityReady) {
        void syncSession();
      }
    });

    return {
      available: registration.status === "ready",
      syncSession,
      dispose() {
        unsubscribe();
        void coordinator.dispose();
      },
    };
  } catch {
    return {
      available: false,
      syncSession: async () => {},
      dispose: () => {},
    };
  }
}
