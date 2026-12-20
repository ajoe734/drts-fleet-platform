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
  /** Keyed by subscription ticket, not the listener function, so a stale unsubscribe
   * from a prior subscription can never remove a newer one that reuses the same callback. */
  const tokenListeners = new Map<number, (token: string) => void>();
  let nextSubscriptionId = 0;
  let contextPromise: Promise<FirebaseContext> | undefined;
  let removeNativeListener: (() => void) | undefined;
  /** Identifies the current native listener installation; bumped on every teardown so a
   * refresh callback from a torn-down (or superseded) installation can recognize it is stale. */
  let activeListenerToken = 0;
  /** Bumped by unregister() so async work started before logout can detect it is stale and stop. */
  let generation = 0;
  /** Only an explicit "denied" result gates a refresh; unknown/granted never blocks one. A known
   * denial survives unregister() so a resubscription cannot deliver on OS permission it never
   * re-checked; only a fresh getStatus()/requestPermission() result can clear it. */
  let authorized: boolean | undefined;
  /** Monotonic start-order ticket for every permission read/request, independent of generation.
   * recordAuthorization() only accepts the highest ticket seen so far, so a check that started
   * earlier but resolves later can never overwrite a newer-started check's result, including two
   * overlapping checks within the same generation (no intervening unregister()). Every public
   * entry point grabs its ticket synchronously at invocation, before any await, so ticket order
   * always matches true call order even when one call's own result takes longer to resolve. */
  let authSequence = 0;
  let lastAppliedAuthSeq = 0;
  /** Bumped by unregister() and by the final unsubscribe (subscriber count reaching zero),
   * independent of `generation`. A permission read/request that started before this boundary can
   * never write `authorized` after it, even if its ticket is numerically newer than whatever this
   * boundary's own subsequent check applies, because it no longer speaks for the current session. */
  let subscriptionEpoch = 0;
  /** Generation whose register()/refresh most recently actually delivered a token, so a
   * deferred pre-unregister cleanup can tell whether its own token is still the live one before
   * deleting it off a native instance a newer generation has since taken over. */
  let tokenEstablishedGeneration: number | undefined;
  /** The highest generation that has *started* a getToken() fetch (register() or refresh),
   * recorded synchronously before the fetch call itself, not only once it resolves. A deferred
   * cleanup from an older generation must treat this the same as an already-established token:
   * otherwise it can race a still-in-flight fetch and delete the token out from under it before
   * tokenEstablishedGeneration ever gets written. */
  let latestTokenFetchGeneration: number | undefined;

  function markTokenFetchActivity(gen: number): void {
    latestTokenFetchGeneration =
      latestTokenFetchGeneration === undefined
        ? gen
        : Math.max(latestTokenFetchGeneration, gen);
  }

  /** The in-flight deleteToken() promises from not-yet-finished unregister() cleanups, on this
   * shared native instance. A getToken() call waits for *all* of them, not just the most recently
   * started one, so a fast-finishing later cleanup can never make an earlier, still-pending
   * cleanup's delete invisible to a subsequent token fetch. */
  const pendingDeletes = new Set<Promise<void>>();

  async function awaitPendingDelete(): Promise<void> {
    while (pendingDeletes.size > 0) {
      await Promise.all(pendingDeletes);
    }
  }

  /** A plain function call (not an inline comparison) so TypeScript's control-flow narrowing
   * cannot treat an earlier `authorized === false` check in the same function body as having
   * ruled out `false` for good; `authorized` can still flip during the awaits in between via
   * recordAuthorization(), so every call site here must re-read it independently. */
  function isDenied(): boolean {
    return authorized === false;
  }

  /** Generation covers logout; subscriptionEpoch also covers a final unsubscribe with no
   * logout. register() must recheck both at every await boundary, not generation alone, so a
   * last subscriber's offA() can stop it just as reliably as a full unregister() would. */
  function isStaleSubscription(
    startedGeneration: number,
    startedEpoch: number,
  ): boolean {
    return startedGeneration !== generation || startedEpoch !== subscriptionEpoch;
  }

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

  function teardownNativeListener() {
    removeNativeListener?.();
    removeNativeListener = undefined;
    activeListenerToken += 1;
  }

  function ensureNativeListener(
    { sdk, messaging }: FirebaseContext,
    expectedGeneration: number,
  ) {
    if (expectedGeneration !== generation) return;
    if (removeNativeListener || tokenListeners.size === 0) return;
    const listenerToken = ++activeListenerToken;
    removeNativeListener = sdk.onTokenRefresh(messaging, () => {
      if (listenerToken !== activeListenerToken) return;
      if (expectedGeneration !== generation || authorized === false) return;
      /** Fix the recipient set when the refresh starts; only still-subscribed members of
       * that original set receive the eventual token, so a subscriber that joins mid-flight
       * is not treated as having been part of this particular refresh. */
      const recipients = new Set(tokenListeners.keys());
      void awaitPendingDelete()
        .then(() => {
          if (listenerToken !== activeListenerToken) return undefined;
          if (expectedGeneration !== generation || authorized === false) {
            return undefined;
          }
          markTokenFetchActivity(expectedGeneration);
          return sdk.getToken(messaging);
        })
        .then((token) => {
          if (token === undefined) return;
          if (listenerToken !== activeListenerToken) return;
          if (expectedGeneration !== generation || authorized === false) return;
          tokenEstablishedGeneration = expectedGeneration;
          for (const [id, listener] of tokenListeners) {
            if (recipients.has(id)) listener(token);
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

  /** Discards a read/request whose ticket is no longer the latest, or that started before a
   * subscription-boundary (unregister()/final-unsubscribe) has since passed, instead of writing
   * its result over a result a later-started call already recorded. Returns whether this call's
   * result actually won, so register() can tell its own permission read was superseded even
   * though it still reports its own raw status back to its caller. */
  function recordAuthorization(
    status: DriverPushPermissionStatus,
    seq: number,
    startedEpoch: number,
  ): boolean {
    if (startedEpoch !== subscriptionEpoch) return false;
    if (seq <= lastAppliedAuthSeq) return false;
    lastAppliedAuthSeq = seq;
    if (status === "granted") authorized = true;
    else if (status === "denied") authorized = false;
    return true;
  }

  async function getStatus(): Promise<DriverPushPermissionStatus> {
    const seq = ++authSequence;
    const startedEpoch = subscriptionEpoch;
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
    recordAuthorization(status, seq, startedEpoch);
    return status;
  }

  /** `seq`/`startedEpoch` are grabbed by the caller (register()) at its own public entry point,
   * synchronously before any await, so this call's ticket reflects true invocation order even
   * though requestPermission() itself is only reached after register()'s own context() await. */
  async function requestPermission(
    seq: number,
    startedEpoch: number,
  ): Promise<{
    status: DriverPushPermissionStatus;
    applied: boolean;
  }> {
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
    /** A request (unlike a read-only getStatus() check) that comes back anything other than
     * granted — including iOS's NOT_DETERMINED — must lock out refresh delivery; the OS will
     * not prompt again on its own, so leaving `authorized` untouched would let a later
     * onTokenRefresh still hand out a token even though register() reports permission_denied. */
    const applied = recordAuthorization(
      status === "granted" ? "granted" : "denied",
      seq,
      startedEpoch,
    );
    return { status, applied };
  }

  return {
    status: "ready",
    permission: { getStatus },
    async register() {
      const startedGeneration = generation;
      const authSeq = ++authSequence;
      const startedEpoch = subscriptionEpoch;
      let native: FirebaseContext;
      try {
        native = await context();
      } catch {
        return { status: "registration_failed" };
      }
      if (isStaleSubscription(startedGeneration, startedEpoch)) {
        return { status: "registration_failed" };
      }
      const { sdk, messaging } = native;
      try {
        const permission = await requestPermission(authSeq, startedEpoch);
        if (
          isStaleSubscription(startedGeneration, startedEpoch) ||
          !permission.applied
        ) {
          return { status: "registration_failed" };
        }
        if (permission.status !== "granted") {
          return { status: "permission_denied" };
        }
        if (
          platform === "ios" &&
          !sdk.isDeviceRegisteredForRemoteMessages(messaging)
        ) {
          await sdk.registerDeviceForRemoteMessages(messaging);
          if (isStaleSubscription(startedGeneration, startedEpoch) || isDenied()) {
            return { status: "registration_failed" };
          }
        }
        /** Re-checked unconditionally right before the fetch, not only after the iOS device-
         * registration branch above, so a platform/path that skips that branch (Android, or iOS
         * already registered) still catches an authorization flip that happened while this
         * call's permission check was itself still resolving. */
        if (isStaleSubscription(startedGeneration, startedEpoch) || isDenied()) {
          return { status: "registration_failed" };
        }
        await awaitPendingDelete();
        if (isStaleSubscription(startedGeneration, startedEpoch) || isDenied()) {
          return { status: "registration_failed" };
        }
        markTokenFetchActivity(startedGeneration);
        const token = await sdk.getToken(messaging);
        if (isStaleSubscription(startedGeneration, startedEpoch) || isDenied()) {
          return { status: "registration_failed" };
        }
        tokenEstablishedGeneration = startedGeneration;
        ensureNativeListener(native, startedGeneration);
        return { status: "registered", token };
      } catch {
        return { status: "registration_failed" };
      }
    },
    async unregister() {
      const outgoingGeneration = generation;
      generation += 1;
      subscriptionEpoch += 1;
      teardownNativeListener();
      tokenListeners.clear();
      const pending = contextPromise;
      if (!pending) return;
      contextPromise = undefined;
      try {
        const { sdk, messaging } = await pending;
        /** A newer generation may have already established its own live token on this
         * same shared native instance by the time this deferred cleanup runs; deleting now
         * would destroy that newer registration instead of this (never-delivered) one. Only a
         * strictly newer established generation is protected: a stale older value left over
         * from a generation that already cleaned up itself must not block this cleanup too. */
        if (
          (tokenEstablishedGeneration !== undefined &&
            tokenEstablishedGeneration > outgoingGeneration) ||
          (latestTokenFetchGeneration !== undefined &&
            latestTokenFetchGeneration > outgoingGeneration)
        ) {
          return;
        }
        const deleting = sdk.deleteToken(messaging);
        const marker = deleting.then(
          () => undefined,
          () => undefined,
        );
        pendingDeletes.add(marker);
        try {
          await deleting;
        } finally {
          pendingDeletes.delete(marker);
        }
      } catch {
        /* Best-effort cleanup; a later register() call re-establishes a fresh token. */
      }
    },
    onTokenChanged(listener) {
      const id = ++nextSubscriptionId;
      tokenListeners.set(id, listener);
      const startedGeneration = generation;
      void context()
        .then((native) => ensureNativeListener(native, startedGeneration))
        .catch(() => {
          /* register() surfaces the same load failure on its own next call. */
        });
      return () => {
        if (!tokenListeners.delete(id)) return;
        if (tokenListeners.size === 0) {
          teardownNativeListener();
          /** The final unsubscribe is a session boundary too, even without a full unregister():
           * any permission read/request still in flight from before it must not be allowed to
           * write `authorized` for whoever (re)subscribes next. */
          subscriptionEpoch += 1;
        }
      };
    },
  };
}
