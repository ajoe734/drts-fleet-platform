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
  /** Bumped by unregister() so async work started before logout can detect it is stale and stop. */
  let generation = 0;
  /** Only an explicit "denied" result gates a refresh; unknown/granted never blocks one. */
  let authorized: boolean | undefined;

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

  function ensureNativeListener(
    { sdk, messaging }: FirebaseContext,
    expectedGeneration: number,
  ) {
    if (expectedGeneration !== generation) return;
    if (removeNativeListener || tokenListeners.size === 0) return;
    removeNativeListener = sdk.onTokenRefresh(messaging, () => {
      if (expectedGeneration !== generation || authorized === false) return;
      void sdk
        .getToken(messaging)
        .then((token) => {
          if (expectedGeneration !== generation) return;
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

  function recordAuthorization(status: DriverPushPermissionStatus) {
    if (status === "granted") authorized = true;
    else if (status === "denied") authorized = false;
  }

  async function getStatus(): Promise<DriverPushPermissionStatus> {
    const { sdk, messaging } = await context();
    let status: DriverPushPermissionStatus;
    if (platform === "android" && Number(Platform.Version) >= 33) {
      const granted = await PermissionsAndroid.check(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      status = granted ? "granted" : "denied";
    } else {
      status = permissionStatus(await sdk.hasPermission(messaging), sdk);
    }
    recordAuthorization(status);
    return status;
  }

  async function requestPermission(): Promise<DriverPushPermissionStatus> {
    const { sdk, messaging } = await context();
    let status: DriverPushPermissionStatus;
    if (platform === "android" && Number(Platform.Version) >= 33) {
      const result = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      status = result === PermissionsAndroid.RESULTS.GRANTED
        ? "granted"
        : "denied";
    } else {
      status = permissionStatus(await sdk.requestPermission(messaging), sdk);
    }
    recordAuthorization(status);
    return status;
  }

  return {
    status: "ready",
    permission: { getStatus },
    async register() {
      const startedGeneration = generation;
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
        ensureNativeListener(native, startedGeneration);
        return { status: "registered", token };
      } catch {
        return { status: "registration_failed" };
      }
    },
    async unregister() {
      generation += 1;
      authorized = undefined;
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
      const startedGeneration = generation;
      void context()
        .then((native) => ensureNativeListener(native, startedGeneration))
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
