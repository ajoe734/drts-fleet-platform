import { PermissionsAndroid, Platform } from "react-native";

/** Only the actual RNFirebase23 modular boundary is replaceable by a native SDK test double. */
export type DriverPushRegistrationSDK = Pick<
  typeof import("@react-native-firebase/messaging"),
  | "AuthorizationStatus"
  | "getMessaging"
  | "getToken"
  | "deleteToken"
  | "onTokenRefresh"
  | "hasPermission"
  | "requestPermission"
  | "isDeviceRegisteredForRemoteMessages"
  | "registerDeviceForRemoteMessages"
>;

export interface DriverPushRegistrationInput {
  platform: string;
  nativeConfigured: boolean;
  loadSDK?: () => Promise<DriverPushRegistrationSDK>;
}

export type DriverPushPermissionStatus = "granted" | "denied" | "undetermined";

export type DriverPushRegistrationResult =
  | { status: "unavailable" }
  | { status: "permission_denied" }
  | { status: "registered"; token: string }
  | { status: "registration_failed" };

export interface DriverPushRegistration {
  status: "unavailable" | "ready";
  permission: {
    getStatus(): Promise<DriverPushPermissionStatus>;
  };
  register(): Promise<DriverPushRegistrationResult>;
  unregister(): Promise<void>;
  onTokenChanged(listener: (token: string) => void): () => void;
}

type FirebaseContext = {
  sdk: DriverPushRegistrationSDK;
  messaging: ReturnType<DriverPushRegistrationSDK["getMessaging"]>;
};

function isSupportedPlatform(
  platform: string,
): platform is "ios" | "android" {
  return platform === "ios" || platform === "android";
}

function disabledRegistration(): DriverPushRegistration {
  return {
    status: "unavailable",
    permission: { getStatus: async () => "undetermined" },
    register: async () => ({ status: "unavailable" }),
    unregister: async () => {},
    onTokenChanged: () => () => {},
  };
}

/** A configured native build loads the Firebase messaging SDK only when this does IO. */
export function createDriverPushRegistration(
  input: DriverPushRegistrationInput,
): DriverPushRegistration {
  if (input.nativeConfigured !== true || !isSupportedPlatform(input.platform))
    return disabledRegistration();

  const platform = input.platform;
  const loadSDK =
    input.loadSDK ?? (() => import("@react-native-firebase/messaging"));
  const tokenListeners = new Set<(token: string) => void>();
  let contextPromise: Promise<FirebaseContext> | undefined;
  let removeNativeListener: (() => void) | undefined;

  function context(): Promise<FirebaseContext> {
    if (!contextPromise) {
      const pending = Promise.resolve()
        .then(loadSDK)
        .then((sdk) => ({ sdk, messaging: sdk.getMessaging() }));
      contextPromise = pending;
      void pending.catch(() => {
        if (contextPromise === pending) contextPromise = undefined;
      });
    }
    return contextPromise;
  }

  function ensureNativeListener({ sdk, messaging }: FirebaseContext) {
    if (removeNativeListener || tokenListeners.size === 0) return;
    removeNativeListener = sdk.onTokenRefresh(messaging, () => {
      void sdk
        .getToken(messaging)
        .then((token) => {
          for (const listener of [...tokenListeners]) {
            if (tokenListeners.has(listener)) listener(token);
          }
        })
        .catch(() => {
          /* The existing lifecycle re-requests the token on its own next read. */
        });
    });
  }

  function permissionStatus(
    status: Awaited<
      ReturnType<DriverPushRegistrationSDK["hasPermission"]>
    >,
    sdk: DriverPushRegistrationSDK,
  ): DriverPushPermissionStatus {
    if (
      status === sdk.AuthorizationStatus.AUTHORIZED ||
      status === sdk.AuthorizationStatus.PROVISIONAL ||
      status === sdk.AuthorizationStatus.EPHEMERAL
    )
      return "granted";
    return status === sdk.AuthorizationStatus.NOT_DETERMINED
      ? "undetermined"
      : "denied";
  }

  async function getStatus(): Promise<DriverPushPermissionStatus> {
    const { sdk, messaging } = await context();
    if (platform === "android" && Number(Platform.Version) >= 33) {
      const granted = await PermissionsAndroid.check(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      return granted ? "granted" : "denied";
    }
    const status = await sdk.hasPermission(messaging);
    return permissionStatus(status, sdk);
  }

  async function requestPermission(): Promise<DriverPushPermissionStatus> {
    const { sdk, messaging } = await context();
    if (platform === "android" && Number(Platform.Version) >= 33) {
      const status = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      return status === PermissionsAndroid.RESULTS.GRANTED
        ? "granted"
        : "denied";
    }
    if (platform === "android") return getStatus();
    const status = await sdk.requestPermission(messaging);
    return permissionStatus(status, sdk);
  }

  return {
    status: "ready",
    permission: { getStatus },
    async register() {
      let native: FirebaseContext;
      try {
        native = await context();
      } catch {
        return { status: "registration_failed" };
      }
      const { sdk, messaging } = native;
      try {
        const permission = await requestPermission();
        if (permission !== "granted") return { status: "permission_denied" };
        if (
          platform === "ios" &&
          !sdk.isDeviceRegisteredForRemoteMessages(messaging)
        ) {
          await sdk.registerDeviceForRemoteMessages(messaging);
        }
        const token = await sdk.getToken(messaging);
        ensureNativeListener(native);
        return { status: "registered", token };
      } catch {
        return { status: "registration_failed" };
      }
    },
    async unregister() {
      removeNativeListener?.();
      removeNativeListener = undefined;
      tokenListeners.clear();
      const pending = contextPromise;
      if (!pending) return;
      contextPromise = undefined;
      try {
        const { sdk, messaging } = await pending;
        await sdk.deleteToken(messaging);
      } catch {
        /* Best-effort cleanup; a later register() call re-establishes a fresh token. */
      }
    },
    onTokenChanged(listener) {
      tokenListeners.add(listener);
      void context()
        .then((native) => ensureNativeListener(native))
        .catch(() => {
          /* register() surfaces the same load failure on its own next call. */
        });
      return () => {
        tokenListeners.delete(listener);
        if (tokenListeners.size === 0) {
          removeNativeListener?.();
          removeNativeListener = undefined;
        }
      };
    },
  };
}
