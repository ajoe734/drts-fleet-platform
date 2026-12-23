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

const noop = (): void => {};

/** Attach a rejection handler synchronously when a void-typed callback returns a Promise/thenable,
 * preventing raw errors (which may embed tokens) from escaping to global unhandledRejection
 * without awaiting the callback or blocking sibling subscribers. */
function swallowAsyncRejection(result: unknown): void {
  if (
    result === null ||
    (typeof result !== "object" && typeof result !== "function")
  ) {
    return;
  }
  try {
    const then = (result as { then?: unknown }).then;
    if (typeof then === "function") {
      (
        then as (
          onFulfilled: () => void,
          onRejected: () => void,
        ) => unknown
      ).call(result, noop, noop);
    }
  } catch {
    /* Isolate hostile thenables; never leak raw errors or abort delivery. */
  }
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

type RegisterCallMeta = {
  fetchSeq: number;
  supersededByNewerFetch: boolean;
  cancelled: boolean;
  awaitingPermissionRequest: boolean;
};

type ReadCurrentTokenResult =
  | { status: "token"; token: string; fetchSeq: number }
  | { status: "permission_denied" }
  | { status: "superseded" }
  | { status: "aborted" }
  | { status: "failed" };

type DriverPushRegistrationInternals = {
  getAuthSequence(): number;
  getSubscriptionEpoch(): number;
  getGeneration(): number;
  getTokenFetchSequence(): number;
  getLastDeliveredTokenFetchSeq(): number;
  isPermissionDenied(): boolean;
  resolveEffectivePermissionStatus(
    raw: DriverPushPermissionStatus,
    callSeq: number,
    startedEpoch: number,
  ): DriverPushPermissionStatus;
  isFetchSuperseded(fetchSeq: number): boolean;
  hasUnrecoveredRefreshFailure(): boolean;
  subscribeWithPermissionCheck(listener: (token: string) => void): () => void;
  hasActiveNativeListener(): boolean;
  ensureNativeListener(): void;
  registerForCoordinator(options: {
    onBeforeTokenFetch?: () => void;
  }): Promise<DriverPushRegistrationResult>;
  readCurrentToken(
    permSeq: number,
    permEpoch: number,
    isAborted: () => boolean,
  ): Promise<ReadCurrentTokenResult>;
  hasInFlightRefresh(): boolean;
  subscribeRefreshWaiter(wake: () => void): () => void;
  subscribeUnregister(listener: (callerTag?: symbol) => void): () => void;
  claimCoordinator(coordinatorId: symbol): boolean;
  releaseCoordinator(coordinatorId: symbol): void;
  isActiveCoordinator(coordinatorId: symbol): boolean;
  subscribeCoordinatorTakeover(listener: (newOwner: symbol) => void): () => void;
  unregisterForCoordinator(options?: {
    expectedGeneration?: number | undefined;
    callerTag?: symbol | undefined;
    preserveCoordinatorId?: symbol | undefined;
  }): Promise<void>;
};

const registrationInternals = new WeakMap<
  DriverPushRegistration,
  DriverPushRegistrationInternals
>();
const registerCallMeta = new WeakMap<
  Promise<DriverPushRegistrationResult>,
  RegisterCallMeta
>();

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
  const tokenListeners = new Map<
    number,
    { listener: (token: string) => void; verifyPermissionBeforeFetch: boolean }
  >();
  const inFlightRefreshes = new Set<{
    generation: number;
    listenerToken: number;
    promise: Promise<void>;
  }>();
  const refreshWaiters = new Set<() => void>();
  const unregisterListeners = new Set<(callerTag?: symbol) => void>();
  const coordinatorTakeoverListeners = new Set<(newOwner: symbol) => void>();
  let activeCoordinatorId: symbol | null = null;
  let nextSubscriptionId = 0;
  let contextPromise: Promise<FirebaseContext> | undefined;
  let resolvedContext: FirebaseContext | undefined;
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
  let lastExplicitAuthSeq = 0;
  let lastAppliedPermissionStatus: DriverPushPermissionStatus | undefined;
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
  /** Monotonic start-order ticket for every getToken() fetch (register() and onTokenRefresh),
   * independent of generation. Only a fetch whose ticket is strictly newer than the last
   * delivered fetch may deliver its token, so an earlier-started read that resolves late can
   * never overwrite a newer-started fetch (including same-generation out-of-order refreshes
   * or a slow retry register() racing a listener refresh). Failed fetches never advance
   * lastDeliveredTokenFetchSeq so earlier/later valid reads remain deliverable. */
  let tokenFetchSequence = 0;
  let lastNativeFetchSeq = 0;
  let lastNativeFetchToken: string | undefined;
  let lastNativeFetchGeneration: number | undefined;
  let lastListenerDeliveredSeq = 0;
  let lastCoordinatorFetchSeq = 0;
  let latestFailedRefreshFetchSeq = 0;
  let latestFailedRefreshGeneration: number | undefined;
  const inFlightRegisters = new Set<{ generation: number }>();
  let cleanupNeeded = false;

  function markTokenFetchActivity(gen: number): void {
    cleanupNeeded = true;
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

  function notifyRefreshWaiters(): void {
    if (refreshWaiters.size === 0) return;
    const waiters = Array.from(refreshWaiters);
    refreshWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  function hasInFlightRefresh(): boolean {
    for (const entry of inFlightRefreshes) {
      if (
        entry.generation === generation &&
        entry.listenerToken === activeListenerToken
      ) {
        return true;
      }
    }
    return false;
  }

  function subscribeRefreshWaiter(wake: () => void): () => void {
    if (!hasInFlightRefresh()) {
      wake();
      return () => {};
    }
    refreshWaiters.add(wake);
    return () => {
      refreshWaiters.delete(wake);
    };
  }

  function markFailedRefresh(expectedGeneration: number, seq?: number): void {
    const failedSeq = seq !== undefined && seq > 0 ? seq : ++tokenFetchSequence;
    if (
      failedSeq > lastCoordinatorFetchSeq &&
      failedSeq > latestFailedRefreshFetchSeq
    ) {
      latestFailedRefreshFetchSeq = failedSeq;
      latestFailedRefreshGeneration = expectedGeneration;
    }
  }

  function resolveEffectivePermissionStatus(
    raw: DriverPushPermissionStatus,
    callSeq: number,
    startedEpoch: number,
  ): DriverPushPermissionStatus {
    if (authorized === false) return "denied";
    if (startedEpoch !== subscriptionEpoch || lastAppliedAuthSeq > callSeq) {
      return lastAppliedPermissionStatus ?? raw;
    }
    return raw;
  }

  function context(): Promise<FirebaseContext> {
    if (!contextPromise) {
      const pending = Promise.resolve()
        .then(loadSDK)
        .then((sdk) => {
          const ctx = { sdk, messaging: sdk.getMessaging() };
          if (contextPromise === pending) {
            resolvedContext = ctx;
          }
          return ctx;
        });
      contextPromise = pending;
      void pending.catch(() => {
        if (contextPromise === pending) {
          contextPromise = undefined;
          resolvedContext = undefined;
        }
      });
    }
    return contextPromise;
  }

  function teardownNativeListener() {
    const remove = removeNativeListener;
    removeNativeListener = undefined;
    activeListenerToken += 1;
    notifyRefreshWaiters();
    if (!remove) return;
    try {
      swallowAsyncRejection(remove());
    } catch {
      /* Best-effort native listener teardown; never leak raw errors or skip invalidation. */
    }
  }

  function ensureNativeListener(
    { sdk, messaging }: FirebaseContext,
    expectedGeneration: number,
  ) {
    if (expectedGeneration !== generation) return;
    if (removeNativeListener || tokenListeners.size === 0) return;
    const listenerToken = ++activeListenerToken;
    let remove: (() => void) | undefined;
    try {
      remove = sdk.onTokenRefresh(messaging, () => {
        if (listenerToken !== activeListenerToken) return;
        if (expectedGeneration !== generation) return;
        if (authorized === false) {
          markFailedRefresh(expectedGeneration);
          return;
        }
        let fetchSeq = 0;
        /** Fix the recipient set when the refresh starts; only still-subscribed members of
         * that original set receive the eventual token, so a subscriber that joins mid-flight
         * is not treated as having been part of this particular refresh. */
        const recipients = new Set(tokenListeners.keys());
        let shouldVerifyPermission = false;
        for (const entry of tokenListeners.values()) {
          if (entry.verifyPermissionBeforeFetch) {
            shouldVerifyPermission = true;
            break;
          }
        }
        const beginFetch = (): Promise<string | undefined> => {
          fetchSeq = ++tokenFetchSequence;
          markTokenFetchActivity(expectedGeneration);
          return sdk.getToken(messaging);
        };
        const refreshPromise = (async (): Promise<void> => {
          try {
            while (pendingDeletes.size > 0) {
              await Promise.all(pendingDeletes);
              if (listenerToken !== activeListenerToken) return;
              if (expectedGeneration !== generation) return;
              if (isDenied()) {
                markFailedRefresh(expectedGeneration);
                return;
              }
            }
            if (shouldVerifyPermission) {
              const permSeq = ++authSequence;
              const permEpoch = subscriptionEpoch;
              const rawPerm = await readPermissionWithMeta(permSeq, permEpoch);
              if (listenerToken !== activeListenerToken) return;
              if (expectedGeneration !== generation) return;
              if (
                resolveEffectivePermissionStatus(
                  rawPerm,
                  permSeq,
                  permEpoch,
                ) !== "granted"
              ) {
                markFailedRefresh(expectedGeneration);
                return;
              }
              while (pendingDeletes.size > 0) {
                await Promise.all(pendingDeletes);
                if (listenerToken !== activeListenerToken) return;
                if (expectedGeneration !== generation) return;
                if (
                  resolveEffectivePermissionStatus(
                    rawPerm,
                    permSeq,
                    permEpoch,
                  ) !== "granted"
                ) {
                  markFailedRefresh(expectedGeneration);
                  return;
                }
              }
            }
            const token = await beginFetch();
            if (token === undefined) return;
            if (listenerToken !== activeListenerToken) return;
            if (expectedGeneration !== generation) return;
            if (isDenied()) {
              if (fetchSeq > 0) {
                markFailedRefresh(expectedGeneration, fetchSeq);
              }
              return;
            }
            let deliveredToken = token;
            let deliveredSeq = fetchSeq;
            if (
              fetchSeq < lastNativeFetchSeq &&
              lastNativeFetchGeneration === expectedGeneration &&
              lastNativeFetchToken !== undefined
            ) {
              deliveredToken = lastNativeFetchToken;
              deliveredSeq = lastNativeFetchSeq;
            } else if (fetchSeq > lastNativeFetchSeq) {
              lastNativeFetchSeq = fetchSeq;
              lastNativeFetchToken = token;
              lastNativeFetchGeneration = expectedGeneration;
            }
            const canDeliverToStandalone = fetchSeq > lastListenerDeliveredSeq;
            const canDeliverToCoordinator = fetchSeq > lastCoordinatorFetchSeq;
            if (!canDeliverToStandalone && !canDeliverToCoordinator) return;
            let hasStandaloneTarget = false;
            let hasCoordinatorTarget = false;
            for (const [id, entry] of tokenListeners) {
              if (!recipients.has(id)) continue;
              if (entry.verifyPermissionBeforeFetch) {
                if (canDeliverToCoordinator) hasCoordinatorTarget = true;
              } else {
                if (canDeliverToStandalone) hasStandaloneTarget = true;
              }
            }
            if (!hasStandaloneTarget && !hasCoordinatorTarget) return;
            tokenEstablishedGeneration = expectedGeneration;
            let deliveredStandalone = false;
            let deliveredCoordinator = false;
            let coordinatorDeliveryFailed = false;
            for (const [id, entry] of Array.from(tokenListeners.entries())) {
              if (listenerToken !== activeListenerToken) break;
              if (expectedGeneration !== generation) break;
              if (!recipients.has(id)) continue;
              if (tokenListeners.get(id) !== entry) continue;
              if (entry.verifyPermissionBeforeFetch) {
                if (!canDeliverToCoordinator) continue;
                try {
                  const listenerResult: unknown = entry.listener(deliveredToken);
                  deliveredCoordinator = true;
                  swallowAsyncRejection(listenerResult);
                } catch {
                  coordinatorDeliveryFailed = true;
                  /* Isolate subscriber errors; never output raw errors. */
                }
              } else {
                if (!canDeliverToStandalone) continue;
                deliveredStandalone = true;
                try {
                  swallowAsyncRejection(entry.listener(deliveredToken));
                } catch {
                  /* Isolate subscriber errors; never output raw errors or abort other subscribers. */
                }
              }
            }
            if (
              deliveredStandalone &&
              listenerToken === activeListenerToken &&
              expectedGeneration === generation &&
              deliveredSeq > lastListenerDeliveredSeq
            ) {
              lastListenerDeliveredSeq = deliveredSeq;
            }
            if (
              deliveredCoordinator &&
              listenerToken === activeListenerToken &&
              expectedGeneration === generation &&
              deliveredSeq > lastCoordinatorFetchSeq
            ) {
              lastCoordinatorFetchSeq = deliveredSeq;
            } else if (
              hasCoordinatorTarget &&
              !deliveredCoordinator &&
              listenerToken === activeListenerToken &&
              expectedGeneration === generation
            ) {
              markFailedRefresh(
                expectedGeneration,
                coordinatorDeliveryFailed ? deliveredSeq : fetchSeq,
              );
            }
          } catch {
            if (
              listenerToken === activeListenerToken &&
              expectedGeneration === generation
            ) {
              markFailedRefresh(expectedGeneration, fetchSeq);
            }
            /* The existing lifecycle re-requests the token on its own next read. */
          }
        })();
        const tracked = {
          generation: expectedGeneration,
          listenerToken,
          promise: refreshPromise,
        };
        inFlightRefreshes.add(tracked);
        void refreshPromise.finally(() => {
          inFlightRefreshes.delete(tracked);
          notifyRefreshWaiters();
        });
      });
    } catch {
      activeListenerToken += 1;
      return;
    }
    if (typeof remove !== "function") {
      activeListenerToken += 1;
      return;
    }
    removeNativeListener = remove;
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
    if (seq <= lastAppliedAuthSeq) {
      if (
        status === "denied" &&
        lastAppliedPermissionStatus === "undetermined" &&
        seq > lastExplicitAuthSeq
      ) {
        lastExplicitAuthSeq = seq;
        lastAppliedPermissionStatus = "denied";
        authorized = false;
        return true;
      }
      return false;
    }
    lastAppliedAuthSeq = seq;
    lastAppliedPermissionStatus = status;
    if (status === "granted") {
      lastExplicitAuthSeq = seq;
      authorized = true;
    } else if (status === "denied") {
      lastExplicitAuthSeq = seq;
      authorized = false;
    }
    return true;
  }

  async function readPermissionWithMeta(
    seq: number,
    startedEpoch: number,
  ): Promise<DriverPushPermissionStatus> {
    const { sdk, messaging } = resolvedContext ?? (await context());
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

  function getStatus(): Promise<DriverPushPermissionStatus> {
    const seq = ++authSequence;
    const startedEpoch = subscriptionEpoch;
    return readPermissionWithMeta(seq, startedEpoch);
  }

  /** `seq`/`startedEpoch` are grabbed by the caller (register()) at its own public entry point,
   * synchronously before any await, so this call's ticket reflects true invocation order even
   * though requestPermission() itself is only reached after register()'s own context() await. */
  async function requestPermission(
    seq: number,
    startedEpoch: number,
    isAborted?: () => boolean,
    verifyAndroidPre33?: boolean,
    checkIosBeforeRequest?: boolean,
  ): Promise<{
    status: DriverPushPermissionStatus;
    applied: boolean;
  }> {
    const { sdk, messaging } = await context();
    if (isAborted?.()) {
      return { status: "denied", applied: false };
    }
    let status: DriverPushPermissionStatus;
    if (platform === "android" && Number(Platform.Version) >= 33) {
      const result = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
      status = result === PermissionsAndroid.RESULTS.GRANTED
        ? "granted"
        : "denied";
    } else {
      if (checkIosBeforeRequest && platform === "ios") {
        const preStatus = permissionStatus(
          await sdk.hasPermission(messaging),
          sdk,
        );
        if (isAborted?.()) {
          return { status: "denied", applied: false };
        }
        if (
          preStatus === "denied" ||
          (lastAppliedAuthSeq > seq && isDenied())
        ) {
          const applied = recordAuthorization("denied", seq, startedEpoch);
          return { status: "denied", applied };
        }
      }
      status = permissionStatus(await sdk.requestPermission(messaging), sdk);
      if (isAborted?.()) {
        return { status, applied: false };
      }
      if (verifyAndroidPre33 && platform === "android" && status === "granted") {
        status = permissionStatus(await sdk.hasPermission(messaging), sdk);
      }
    }
    if (isAborted?.()) {
      return { status, applied: false };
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

  function subscribeListener(
    listener: (token: string) => void,
    verifyPermissionBeforeFetch: boolean,
  ): () => void {
    const id = ++nextSubscriptionId;
    cleanupNeeded = true;
    tokenListeners.set(id, { listener, verifyPermissionBeforeFetch });
    const startedGeneration = generation;
    if (resolvedContext) {
      ensureNativeListener(resolvedContext, startedGeneration);
    } else {
      void context()
        .then((native) => ensureNativeListener(native, startedGeneration))
        .catch(() => {
          /* register() surfaces the same load failure on its own next call. */
        });
    }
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
  }

  function registerInternal(options?: {
    verifyAndroidPre33?: boolean;
    checkIosBeforeRequest?: boolean;
    confirmOutdatedGrant?: boolean;
    forCoordinator?: boolean;
    onBeforeTokenFetch?: () => void;
  }): Promise<DriverPushRegistrationResult> {
    const meta: RegisterCallMeta = {
      fetchSeq: 0,
      supersededByNewerFetch: false,
      cancelled: false,
      awaitingPermissionRequest: true,
    };
    const startedGeneration = generation;
    const inFlightEntry = { generation: startedGeneration };
    inFlightRegisters.add(inFlightEntry);
    const promise = (async (): Promise<DriverPushRegistrationResult> => {
      const authSeq = ++authSequence;
      const startedEpoch = subscriptionEpoch;
      const isAborted = () =>
        meta.cancelled || isStaleSubscription(startedGeneration, startedEpoch);
      try {
        let native: FirebaseContext;
        try {
          native = await context();
        } catch {
          meta.awaitingPermissionRequest = false;
          return { status: "registration_failed" };
        }
        if (isAborted()) {
          meta.awaitingPermissionRequest = false;
          return { status: "registration_failed" };
        }
        const { sdk, messaging } = native;
        try {
          let effectiveAuthSeq = authSeq;
          try {
            const permission = await requestPermission(
              authSeq,
              startedEpoch,
              isAborted,
              options?.verifyAndroidPre33,
              options?.checkIosBeforeRequest,
            );
            if (isAborted()) {
              return { status: "registration_failed" };
            }
            if (permission.status !== "granted") {
              if (permission.applied) {
                return { status: "permission_denied" };
              }
              if (options?.confirmOutdatedGrant && isDenied()) {
                return { status: "permission_denied" };
              }
              return { status: "registration_failed" };
            }
            const hasOverlappingPermissionRead =
              authSequence > authSeq && lastAppliedAuthSeq < authSequence;
            const effectiveAfterRequest = resolveEffectivePermissionStatus(
              permission.status,
              authSeq,
              startedEpoch,
            );
            if (
              !permission.applied ||
              effectiveAfterRequest !== "granted" ||
              (options?.confirmOutdatedGrant && hasOverlappingPermissionRead)
            ) {
              if (!options?.confirmOutdatedGrant) {
                return { status: "registration_failed" };
              }
              if (
                !hasOverlappingPermissionRead &&
                authorized === true &&
                effectiveAfterRequest === "granted"
              ) {
                effectiveAuthSeq = lastAppliedAuthSeq;
              } else {
                const confirmSeq = ++authSequence;
                const confirmEpoch = subscriptionEpoch;
                if (confirmEpoch !== startedEpoch) {
                  return { status: "registration_failed" };
                }
                const confirmedStatus = await readPermissionWithMeta(
                  confirmSeq,
                  confirmEpoch,
                );
                if (isAborted()) {
                  return { status: "registration_failed" };
                }
                const effectiveConfirmed = resolveEffectivePermissionStatus(
                  confirmedStatus,
                  confirmSeq,
                  confirmEpoch,
                );
                if (effectiveConfirmed !== "granted") {
                  return { status: "registration_failed" };
                }
                effectiveAuthSeq = confirmSeq;
              }
            }
          } finally {
            meta.awaitingPermissionRequest = false;
          }
          if (
            resolveEffectivePermissionStatus(
              "granted",
              effectiveAuthSeq,
              startedEpoch,
            ) !== "granted"
          ) {
            return { status: "registration_failed" };
          }
          cleanupNeeded = true;
          if (
            platform === "ios" &&
            !sdk.isDeviceRegisteredForRemoteMessages(messaging)
          ) {
            await sdk.registerDeviceForRemoteMessages(messaging);
            if (
              isAborted() ||
              resolveEffectivePermissionStatus(
                "granted",
                effectiveAuthSeq,
                startedEpoch,
              ) !== "granted"
            ) {
              return { status: "registration_failed" };
            }
          }
          /** Drain every pending deleteToken() with no await between observing an empty set and
           * marking fetch activity + starting getToken(), so an older deferred unregister() cannot
           * slip a new deleteToken() into the gap after the barrier check. */
          while (pendingDeletes.size > 0) {
            await Promise.all(pendingDeletes);
            if (
              isAborted() ||
              resolveEffectivePermissionStatus(
                "granted",
                effectiveAuthSeq,
                startedEpoch,
              ) !== "granted"
            ) {
              return { status: "registration_failed" };
            }
          }
          if (options?.onBeforeTokenFetch) {
            options.onBeforeTokenFetch();
            if (
              isAborted() ||
              resolveEffectivePermissionStatus(
                "granted",
                effectiveAuthSeq,
                startedEpoch,
              ) !== "granted"
            ) {
              return { status: "registration_failed" };
            }
          }
          meta.fetchSeq = ++tokenFetchSequence;
          markTokenFetchActivity(startedGeneration);
          const token = await sdk.getToken(messaging);
          if (isAborted() || isDenied()) {
            return { status: "registration_failed" };
          }
          if (options?.forCoordinator === true) {
            if (meta.fetchSeq <= lastCoordinatorFetchSeq) {
              meta.supersededByNewerFetch = true;
              return { status: "registration_failed" };
            }
            let deliveredToken = token;
            let deliveredSeq = meta.fetchSeq;
            if (
              meta.fetchSeq < lastNativeFetchSeq &&
              lastNativeFetchGeneration === startedGeneration &&
              lastNativeFetchToken !== undefined
            ) {
              deliveredToken = lastNativeFetchToken;
              deliveredSeq = lastNativeFetchSeq;
              meta.fetchSeq = deliveredSeq;
            } else if (meta.fetchSeq > lastNativeFetchSeq) {
              lastNativeFetchSeq = meta.fetchSeq;
              lastNativeFetchToken = token;
              lastNativeFetchGeneration = startedGeneration;
            }
            lastCoordinatorFetchSeq = deliveredSeq;
            tokenEstablishedGeneration = startedGeneration;
            if (!options.onBeforeTokenFetch) {
              ensureNativeListener(native, startedGeneration);
            }
            return { status: "registered", token: deliveredToken };
          }
          if (meta.fetchSeq <= lastNativeFetchSeq) {
            meta.supersededByNewerFetch = true;
            return { status: "registration_failed" };
          }
          lastNativeFetchSeq = meta.fetchSeq;
          lastNativeFetchToken = token;
          lastNativeFetchGeneration = startedGeneration;
          tokenEstablishedGeneration = startedGeneration;
          if (!options?.onBeforeTokenFetch) {
            ensureNativeListener(native, startedGeneration);
          }
          return { status: "registered", token };
        } catch {
          meta.awaitingPermissionRequest = false;
          return { status: "registration_failed" };
        }
      } finally {
        inFlightRegisters.delete(inFlightEntry);
      }
    })();
    registerCallMeta.set(promise, meta);
    return promise;
  }

  async function readCurrentToken(
    permSeq: number,
    permEpoch: number,
    isAborted: () => boolean,
  ): Promise<ReadCurrentTokenResult> {
    const startedGeneration = generation;
    const startedEpoch = subscriptionEpoch;
    const stale = () =>
      isAborted() || isStaleSubscription(startedGeneration, startedEpoch);
    if (stale() || permEpoch !== startedEpoch) {
      return { status: "aborted" };
    }
    if (
      isDenied() ||
      resolveEffectivePermissionStatus("granted", permSeq, permEpoch) !==
        "granted"
    ) {
      return { status: "permission_denied" };
    }
    try {
      const { sdk, messaging } = resolvedContext ?? (await context());
      if (stale()) {
        return { status: "aborted" };
      }
      if (
        isDenied() ||
        resolveEffectivePermissionStatus("granted", permSeq, permEpoch) !==
          "granted"
      ) {
        return { status: "permission_denied" };
      }
      while (pendingDeletes.size > 0) {
        await Promise.all(pendingDeletes);
        if (stale()) {
          return { status: "aborted" };
        }
        if (
          isDenied() ||
          resolveEffectivePermissionStatus("granted", permSeq, permEpoch) !==
            "granted"
        ) {
          return { status: "permission_denied" };
        }
      }
      const fetchSeq = ++tokenFetchSequence;
      markTokenFetchActivity(startedGeneration);
      const token = await sdk.getToken(messaging);
      if (stale()) {
        return { status: "aborted" };
      }
      if (
        isDenied() ||
        resolveEffectivePermissionStatus("granted", permSeq, permEpoch) !==
          "granted"
      ) {
        return { status: "permission_denied" };
      }
      if (fetchSeq <= lastCoordinatorFetchSeq) {
        return { status: "superseded" };
      }
      let deliveredToken = token;
      let deliveredSeq = fetchSeq;
      if (
        fetchSeq < lastNativeFetchSeq &&
        lastNativeFetchGeneration === startedGeneration &&
        lastNativeFetchToken !== undefined
      ) {
        deliveredToken = lastNativeFetchToken;
        deliveredSeq = lastNativeFetchSeq;
      } else if (fetchSeq > lastNativeFetchSeq) {
        lastNativeFetchSeq = fetchSeq;
        lastNativeFetchToken = token;
        lastNativeFetchGeneration = startedGeneration;
      }
      lastCoordinatorFetchSeq = deliveredSeq;
      tokenEstablishedGeneration = startedGeneration;
      return { status: "token", token: deliveredToken, fetchSeq: deliveredSeq };
    } catch {
      return stale() ? { status: "aborted" } : { status: "failed" };
    }
  }

  async function unregisterInternal(
    skipDeleteIfIdle: boolean,
    options?: {
      expectedGeneration?: number | undefined;
      callerTag?: symbol | undefined;
      preserveCoordinatorId?: symbol | undefined;
    },
  ): Promise<void> {
    if (
      options?.expectedGeneration !== undefined &&
      generation !== options.expectedGeneration
    ) {
      return;
    }
    const outgoingGeneration = generation;
    let hasInFlightRegisterInGeneration = false;
    for (const entry of inFlightRegisters) {
      if (entry.generation === outgoingGeneration) {
        hasInFlightRegisterInGeneration = true;
        break;
      }
    }
    const shouldDelete =
      !skipDeleteIfIdle || cleanupNeeded || hasInFlightRegisterInGeneration;
    generation += 1;
    subscriptionEpoch += 1;
    if (
      options?.preserveCoordinatorId === undefined ||
      activeCoordinatorId !== options.preserveCoordinatorId
    ) {
      activeCoordinatorId = null;
    }
    cleanupNeeded = false;
    lastNativeFetchToken = undefined;
    lastNativeFetchGeneration = undefined;
    teardownNativeListener();
    tokenListeners.clear();
    if (unregisterListeners.size > 0) {
      const callerTag = options?.callerTag;
      for (const listener of Array.from(unregisterListeners)) {
        try {
          listener(callerTag);
        } catch {
          /* Isolate observer errors so unregister cleanup always completes. */
        }
      }
    }
    const pending = contextPromise;
    if (!pending) return;
    contextPromise = undefined;
    resolvedContext = undefined;
    if (!shouldDelete) return;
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
  }

  const registration: DriverPushRegistration = {
    status: "ready",
    permission: { getStatus },
    register() {
      return registerInternal();
    },
    unregister() {
      return unregisterInternal(false);
    },
    onTokenChanged(listener) {
      return subscribeListener(listener, false);
    },
  };
  registrationInternals.set(registration, {
    getAuthSequence: () => authSequence,
    getSubscriptionEpoch: () => subscriptionEpoch,
    getGeneration: () => generation,
    getTokenFetchSequence: () => tokenFetchSequence,
    getLastDeliveredTokenFetchSeq: () => lastCoordinatorFetchSeq,
    isPermissionDenied: isDenied,
    resolveEffectivePermissionStatus,
    isFetchSuperseded: (fetchSeq) =>
      fetchSeq > 0 && lastCoordinatorFetchSeq > fetchSeq,
    hasUnrecoveredRefreshFailure: () =>
      latestFailedRefreshGeneration === generation &&
      latestFailedRefreshFetchSeq > lastCoordinatorFetchSeq,
    subscribeWithPermissionCheck: (listener) =>
      subscribeListener(listener, true),
    hasActiveNativeListener: () => removeNativeListener !== undefined,
    ensureNativeListener: () => {
      if (resolvedContext) {
        ensureNativeListener(resolvedContext, generation);
      }
    },
    registerForCoordinator: (options) =>
      registerInternal({
        verifyAndroidPre33: true,
        checkIosBeforeRequest: true,
        confirmOutdatedGrant: true,
        forCoordinator: true,
        ...(options.onBeforeTokenFetch
          ? { onBeforeTokenFetch: options.onBeforeTokenFetch }
          : {}),
      }),
    readCurrentToken,
    hasInFlightRefresh,
    subscribeRefreshWaiter,
    subscribeUnregister: (listener) => {
      unregisterListeners.add(listener);
      return () => {
        unregisterListeners.delete(listener);
      };
    },
    claimCoordinator: (coordinatorId) => {
      if (
        activeCoordinatorId !== null &&
        activeCoordinatorId !== coordinatorId
      ) {
        return false;
      }
      const changed = activeCoordinatorId !== coordinatorId;
      activeCoordinatorId = coordinatorId;
      if (changed && coordinatorTakeoverListeners.size > 0) {
        for (const listener of Array.from(coordinatorTakeoverListeners)) {
          try {
            listener(coordinatorId);
          } catch {
            /* Isolate takeover listener errors. */
          }
        }
      }
      return true;
    },
    releaseCoordinator: (coordinatorId) => {
      if (activeCoordinatorId === coordinatorId) {
        activeCoordinatorId = null;
      }
    },
    isActiveCoordinator: (coordinatorId) =>
      activeCoordinatorId === coordinatorId,
    subscribeCoordinatorTakeover: (listener) => {
      coordinatorTakeoverListeners.add(listener);
      return () => {
        coordinatorTakeoverListeners.delete(listener);
      };
    },
    unregisterForCoordinator: (options) => unregisterInternal(true, options),
  });
  return registration;
}

export type DriverPushTokenSource = "register" | "refresh";

export interface DriverPushTokenReportInput {
  driverId: string;
  token: string;
  source: DriverPushTokenSource;
}

export interface DriverPushSessionBinding {
  driverId: string;
  sessionEpoch?: number | string;
  reportToken(input: DriverPushTokenReportInput): Promise<void> | void;
}

export interface DriverPushSessionErrorEvent {
  driverId: string;
  source: DriverPushTokenSource;
  message: string;
  code?: string;
  statusCode?: number;
}

export type DriverPushSessionSyncResult =
  | { status: "signed_out" }
  | { status: "disposed" }
  | { status: "unavailable" }
  | { status: "permission_denied" }
  | { status: "registration_failed" }
  | { status: "reported" }
  | { status: "already_reported" }
  | { status: "report_failed"; message: string }
  | { status: "superseded" };

export interface DriverPushSessionCoordinatorInput {
  registration: DriverPushRegistration;
  onError?: (event: DriverPushSessionErrorEvent) => void;
}

export interface DriverPushSessionCoordinator {
  syncSession(
    session: DriverPushSessionBinding | null,
  ): Promise<DriverPushSessionSyncResult>;
  dispose(options?: { unregister?: boolean }): Promise<void>;
}

const DEFAULT_PUSH_REPORT_ERROR_MESSAGE = "Driver push token reporting failed";

function parseHttpStatusCode(value: unknown): number | undefined {
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return undefined;
}

function extractSafeStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  try {
    if ("statusCode" in error) {
      const statusCode = parseHttpStatusCode(
        (error as { statusCode: unknown }).statusCode,
      );
      if (statusCode !== undefined) return statusCode;
    }
  } catch {
    /* Ignore throwing getters or hostile Proxy traps. */
  }
  try {
    if ("status" in error) {
      return parseHttpStatusCode((error as { status: unknown }).status);
    }
  } catch {
    /* Ignore throwing getters or hostile Proxy traps. */
  }
  return undefined;
}

function buildSanitizedErrorEvent(
  driverId: string,
  source: DriverPushTokenSource,
  error: unknown,
): DriverPushSessionErrorEvent {
  const event: DriverPushSessionErrorEvent = {
    driverId,
    source,
    message: DEFAULT_PUSH_REPORT_ERROR_MESSAGE,
  };
  const statusCode = extractSafeStatusCode(error);
  if (statusCode !== undefined) {
    event.statusCode = statusCode;
  }
  return event;
}

type ReportOutcome =
  | { status: "reported" }
  | { status: "already_reported" }
  | { status: "permission_denied" }
  | { status: "report_failed"; message: string }
  | { status: "superseded" };

type PendingReport = {
  token: string;
  source: DriverPushTokenSource;
  generation: number;
  resolveList: Array<(outcome: ReportOutcome) => void>;
  promise: Promise<ReportOutcome>;
};

type SessionState = {
  id: number;
  driverId: string;
  sessionEpoch: number | string | undefined;
  reportToken: DriverPushSessionBinding["reportToken"];
  closed: boolean;
  ownedGeneration: number | null;
  ownUnregisterTag: symbol | null;
  permissionBlocked: boolean;
  needsTokenSync: boolean;
  unsubscribe: (() => void) | null;
  unsubscribeExternalUnregister: (() => void) | null;
  unsubscribeCoordinatorTakeover: (() => void) | null;
  lastKnownToken: string | null;
  lastReportedToken: string | null;
  reportSuccessSeq: number;
  lastFinishedReport: { token: string; outcome: ReportOutcome } | null;
  inFlightSync: Promise<DriverPushSessionSyncResult> | null;
  inFlightSyncId: number;
  inFlightReconcile: {
    startedAfterFetchSeq: number;
    promise: Promise<DriverPushSessionSyncResult>;
  } | null;
  inFlightReport: { token: string; promise: Promise<ReportOutcome> } | null;
  pendingReport: PendingReport | null;
  activeRegisterCalls: Set<Promise<DriverPushRegistrationResult>>;
  activeRegisterSync: {
    syncId: number;
    promise: Promise<DriverPushSessionSyncResult>;
  } | null;
  awaitingUnregisterBeforeRegister: boolean;
  closeWaiters: Set<() => void>;
};

/** Coordinates a single DriverPushRegistration with the active login session so initial
 * registration and subsequent refreshes report strictly to that session's callback. */
export function createDriverPushSessionCoordinator(
  input: DriverPushSessionCoordinatorInput,
): DriverPushSessionCoordinator {
  const { registration, onError } = input;
  const internals = registrationInternals.get(registration);
  const coordinatorId = Symbol("driver-push-coordinator");
  let disposed = false;
  let supersededByTakeover = false;
  let disposePromise: Promise<void> | null = null;
  let sessionSequence = 0;
  let syncRunSequence = 0;
  let activeSession: SessionState | null = null;

  function startPermissionRead() {
    const seqBefore = internals ? internals.getAuthSequence() : 0;
    const epochBefore = internals ? internals.getSubscriptionEpoch() : 0;
    const statusPromise = registration.permission.getStatus();
    const callSeq = internals ? internals.getAuthSequence() : 0;
    return { statusPromise, seqBefore, epochBefore, callSeq };
  }

  function resolveEffectiveStatus(
    read: ReturnType<typeof startPermissionRead>,
    raw: DriverPushPermissionStatus,
  ): DriverPushPermissionStatus {
    if (!internals || read.callSeq <= read.seqBefore) {
      return raw;
    }
    return internals.resolveEffectivePermissionStatus(
      raw,
      read.callSeq,
      read.epochBefore,
    );
  }

  function raceWithSessionClose<T>(
    state: SessionState,
    promise: Promise<T>,
    onClose: () => T,
  ): Promise<T> {
    if (!isCurrentSession(state)) {
      return Promise.resolve(onClose());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onSessionClose = () => {
        if (settled) return;
        settled = true;
        state.closeWaiters.delete(onSessionClose);
        resolve(onClose());
      };
      state.closeWaiters.add(onSessionClose);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          state.closeWaiters.delete(onSessionClose);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          state.closeWaiters.delete(onSessionClose);
          reject(error);
        },
      );
    });
  }

  function waitForRefreshesOrClose(state: SessionState): Promise<void> {
    if (!isCurrentSession(state) || !internals?.hasInFlightRefresh()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let unsubRefresh: () => void = () => {};
      const finish = () => {
        if (settled) return;
        settled = true;
        state.closeWaiters.delete(finish);
        unsubRefresh();
        resolve();
      };
      state.closeWaiters.add(finish);
      unsubRefresh = internals.subscribeRefreshWaiter(finish);
    });
  }

  function getActiveReportPromise(
    state: SessionState,
  ): Promise<ReportOutcome> | null {
    if (state.inFlightReport === null) return null;
    return state.pendingReport?.promise ?? state.inFlightReport.promise;
  }

  async function safeUnregister(options?: {
    expectedGeneration?: number | undefined;
    callerTag?: symbol | undefined;
    preserveCoordinatorId?: symbol | undefined;
  }): Promise<void> {
    try {
      if (internals) {
        await internals.unregisterForCoordinator(options);
      } else {
        await registration.unregister();
      }
    } catch {
      /* Best-effort cleanup; never leak raw errors or skip invalidation. */
    }
  }

  function isCurrentSession(state: SessionState): boolean {
    return !disposed && !state.closed && activeSession === state;
  }

  function resolvePendingWithOutcome(
    state: SessionState,
    outcome: ReportOutcome,
  ): void {
    const pending = state.pendingReport;
    if (!pending) return;
    state.pendingReport = null;
    for (const resolve of pending.resolveList) {
      resolve(outcome);
    }
  }

  function resolvePendingAsSuperseded(state: SessionState): void {
    resolvePendingWithOutcome(state, { status: "superseded" });
  }

  function closeSession(state: SessionState): void {
    state.closed = true;
    state.ownUnregisterTag = null;
    state.inFlightReconcile = null;
    state.activeRegisterSync = null;
    if (state.activeRegisterCalls.size > 0) {
      const activeCalls = Array.from(state.activeRegisterCalls);
      state.activeRegisterCalls.clear();
      for (const activeRegister of activeCalls) {
        const meta = registerCallMeta.get(activeRegister);
        if (meta) meta.cancelled = true;
      }
    }
    const offTakeover = state.unsubscribeCoordinatorTakeover;
    state.unsubscribeCoordinatorTakeover = null;
    if (offTakeover) {
      try {
        offTakeover();
      } catch {
        /* Best-effort teardown; isolate raw errors so cleanup continues. */
      }
    }
    const offUnregister = state.unsubscribeExternalUnregister;
    state.unsubscribeExternalUnregister = null;
    if (offUnregister) {
      try {
        offUnregister();
      } catch {
        /* Best-effort teardown; isolate raw errors so cleanup continues. */
      }
    }
    const off = state.unsubscribe;
    state.unsubscribe = null;
    if (off) {
      try {
        swallowAsyncRejection(off());
      } catch {
        /* Best-effort teardown; isolate raw errors so cleanup continues. */
      }
    }
    resolvePendingAsSuperseded(state);
    if (state.closeWaiters.size > 0) {
      const waiters = Array.from(state.closeWaiters);
      state.closeWaiters.clear();
      for (const wake of waiters) {
        wake();
      }
    }
  }

  function handleExternalUnregister(
    state: SessionState,
    callerTag?: symbol,
  ): void {
    if (activeSession !== state || disposed || state.closed) {
      return;
    }
    if (callerTag !== undefined && callerTag === state.ownUnregisterTag) {
      state.ownUnregisterTag = null;
      return;
    }
    state.ownedGeneration = null;
    state.awaitingUnregisterBeforeRegister = false;
    state.unsubscribe = null;
    state.lastKnownToken = null;
    state.lastReportedToken = null;
    state.lastFinishedReport = null;
    state.needsTokenSync = true;
    state.inFlightSync = null;
    state.inFlightSyncId = 0;
    state.inFlightReconcile = null;
    state.inFlightReport = null;
    state.activeRegisterSync = null;
    if (state.activeRegisterCalls.size > 0) {
      const activeCalls = Array.from(state.activeRegisterCalls);
      state.activeRegisterCalls.clear();
      for (const activeRegister of activeCalls) {
        const meta = registerCallMeta.get(activeRegister);
        if (meta) meta.cancelled = true;
      }
    }
    resolvePendingAsSuperseded(state);
    if (state.closeWaiters.size > 0) {
      const waiters = Array.from(state.closeWaiters);
      state.closeWaiters.clear();
      for (const wake of waiters) {
        wake();
      }
    }
  }

  function handleCoordinatorTakeover(
    state: SessionState,
    newOwner: symbol,
  ): void {
    if (newOwner === coordinatorId) return;
    supersededByTakeover = true;
    if (activeSession === state) {
      activeSession = null;
    }
    if (!state.closed) {
      state.ownedGeneration = null;
      closeSession(state);
    }
  }

  function runReport(
    state: SessionState,
    token: string,
    source: DriverPushTokenSource,
  ): Promise<ReportOutcome> {
    const startedGeneration = internals ? internals.getGeneration() : 0;
    const isStillValid = () =>
      isCurrentSession(state) &&
      (!internals ||
        (internals.getGeneration() === startedGeneration &&
          internals.isActiveCoordinator(coordinatorId)));
    const promise: Promise<ReportOutcome> = (async () => {
      const permRead = startPermissionRead();
      let rawPermStatus: DriverPushPermissionStatus;
      try {
        rawPermStatus = await permRead.statusPromise;
      } catch {
        if (!isStillValid()) {
          return { status: "superseded" } as const;
        }
        const outcome = {
          status: "report_failed",
          message: DEFAULT_PUSH_REPORT_ERROR_MESSAGE,
        } as const;
        state.lastFinishedReport = { token, outcome };
        return outcome;
      }
      if (!isStillValid()) {
        return { status: "superseded" } as const;
      }
      const permStatus = resolveEffectiveStatus(permRead, rawPermStatus);
      if (permStatus !== "granted") {
        state.permissionBlocked = true;
        state.needsTokenSync = true;
        const outcome = { status: "permission_denied" } as const;
        state.lastFinishedReport = { token, outcome };
        resolvePendingWithOutcome(state, outcome);
        return outcome;
      }
      state.permissionBlocked = false;
      try {
        await state.reportToken({
          driverId: state.driverId,
          token,
          source,
        });
        if (!isStillValid()) {
          return { status: "superseded" } as const;
        }
        state.lastReportedToken = token;
        state.reportSuccessSeq += 1;
        const outcome = { status: "reported" } as const;
        state.lastFinishedReport = { token, outcome };
        return outcome;
      } catch (error) {
        if (!isStillValid()) {
          return { status: "superseded" } as const;
        }
        const errorEvent = buildSanitizedErrorEvent(
          state.driverId,
          source,
          error,
        );
        try {
          if (onError) {
            swallowAsyncRejection(onError(errorEvent));
          }
        } catch {
          /* Observer failures must not alter reporting state or reject callers. */
        }
        const outcome = {
          status: "report_failed",
          message: errorEvent.message,
        } as const;
        state.lastFinishedReport = { token, outcome };
        return outcome;
      }
    })().finally(() => {
      if (state.inFlightReport?.promise === promise) {
        state.inFlightReport = null;
      }
      if (!isCurrentSession(state)) {
        resolvePendingAsSuperseded(state);
      } else if (internals && internals.getGeneration() !== startedGeneration) {
        if (
          state.pendingReport !== null &&
          state.pendingReport.generation <= startedGeneration
        ) {
          resolvePendingAsSuperseded(state);
        }
      } else if (state.pendingReport !== null) {
        const next = state.pendingReport;
        state.pendingReport = null;
        if (internals && next.generation !== internals.getGeneration()) {
          for (const resolve of next.resolveList) {
            resolve({ status: "superseded" });
          }
        } else if (state.lastReportedToken === next.token) {
          for (const resolve of next.resolveList) {
            resolve({ status: "already_reported" });
          }
        } else {
          const nextPromise = runReport(state, next.token, next.source);
          void nextPromise.then((outcome) => {
            for (const resolve of next.resolveList) {
              resolve(outcome);
            }
          });
        }
      }
    });

    state.inFlightReport = { token, promise };
    return promise;
  }

  function enqueueReport(
    state: SessionState,
    token: string,
    source: DriverPushTokenSource,
  ): Promise<ReportOutcome> {
    if (!isCurrentSession(state)) {
      return Promise.resolve({ status: "superseded" });
    }
    state.lastKnownToken = token;
    if (state.inFlightReport !== null) {
      if (
        state.inFlightReport.token === token &&
        state.pendingReport === null
      ) {
        return state.inFlightReport.promise;
      }
      resolvePendingAsSuperseded(state);
      let resolvePending!: (outcome: ReportOutcome) => void;
      const promise = new Promise<ReportOutcome>((resolve) => {
        resolvePending = resolve;
      });
      state.pendingReport = {
        token,
        source,
        generation: internals ? internals.getGeneration() : 0,
        resolveList: [resolvePending],
        promise,
      };
      return promise;
    }
    if (state.lastReportedToken === token) {
      return Promise.resolve({ status: "already_reported" });
    }
    return runReport(state, token, source);
  }

  function getAwaitingPermissionSync(
    state: SessionState,
    existingSync: Promise<DriverPushSessionSyncResult> | null,
  ): Promise<DriverPushSessionSyncResult> | null {
    if (
      existingSync !== null &&
      state.inFlightSync === existingSync &&
      state.inFlightReport === null &&
      state.awaitingUnregisterBeforeRegister
    ) {
      return existingSync;
    }
    if (state.activeRegisterSync !== null) {
      for (const activeRegister of state.activeRegisterCalls) {
        if (registerCallMeta.get(activeRegister)?.awaitingPermissionRequest) {
          return state.activeRegisterSync.promise;
        }
      }
    }
    return null;
  }

  function ensureSessionListener(state: SessionState): void {
    if (
      !isCurrentSession(state) ||
      (internals && !internals.isActiveCoordinator(coordinatorId))
    ) {
      return;
    }
    if (state.unsubscribe !== null) {
      if (internals && !internals.hasActiveNativeListener()) {
        internals.ensureNativeListener();
      }
      return;
    }
    const handler = (refreshedToken: string) => {
      if (!isCurrentSession(state)) return;
      const normalized = refreshedToken.trim();
      if (!normalized) {
        state.needsTokenSync = true;
        return;
      }
      state.needsTokenSync = false;
      void enqueueReport(state, normalized, "refresh");
    };
    state.unsubscribe = internals
      ? internals.subscribeWithPermissionCheck(handler)
      : registration.onTokenChanged(handler);
  }

  async function runSessionSyncBody(
    state: SessionState,
    unregisterTarget: { expectedGeneration?: number | undefined } | null,
    syncId: number,
  ): Promise<DriverPushSessionSyncResult> {
    if (unregisterTarget !== null) {
      const ownTag = Symbol("coordinator-switch-unregister");
      state.ownUnregisterTag = ownTag;
      state.awaitingUnregisterBeforeRegister = true;
      let unregisterPromise: Promise<void>;
      try {
        unregisterPromise = safeUnregister({
          expectedGeneration: unregisterTarget.expectedGeneration,
          callerTag: ownTag,
          preserveCoordinatorId: coordinatorId,
        });
      } finally {
        state.ownUnregisterTag = null;
      }
      const expectedGenAfterUnregister = internals
        ? internals.getGeneration()
        : 0;
      if (internals) {
        state.ownedGeneration = expectedGenAfterUnregister;
      }
      try {
        await unregisterPromise;
      } finally {
        state.awaitingUnregisterBeforeRegister = false;
      }
      if (
        !isCurrentSession(state) ||
        (internals &&
          (internals.getGeneration() !== expectedGenAfterUnregister ||
            !internals.isActiveCoordinator(coordinatorId)))
      ) {
        return { status: "superseded" };
      }
    }
    if (
      !isCurrentSession(state) ||
      (internals && !internals.isActiveCoordinator(coordinatorId))
    ) {
      return { status: "superseded" };
    }
    const startedGeneration = internals ? internals.getGeneration() : 0;
    if (internals) {
      state.ownedGeneration = startedGeneration;
    }
    const registerCall = internals
      ? internals.registerForCoordinator({
          onBeforeTokenFetch: () => {
            if (
              isCurrentSession(state) &&
              (!internals ||
                (internals.getGeneration() === startedGeneration &&
                  internals.isActiveCoordinator(coordinatorId)))
            ) {
              ensureSessionListener(state);
            }
          },
        })
      : registration.register();
    state.activeRegisterCalls.add(registerCall);
    let regResult: DriverPushRegistrationResult;
    try {
      regResult = await registerCall;
    } finally {
      state.activeRegisterCalls.delete(registerCall);
      if (state.activeRegisterSync?.syncId === syncId) {
        state.activeRegisterSync = null;
      }
    }
    if (
      !isCurrentSession(state) ||
      (internals &&
        (internals.getGeneration() !== startedGeneration ||
          !internals.isActiveCoordinator(coordinatorId)))
    ) {
      return { status: "superseded" };
    }
    const meta = registerCallMeta.get(registerCall);
    const supersededByNewerFetch =
      meta !== undefined &&
      (meta.supersededByNewerFetch ||
        (meta.fetchSeq > 0 &&
          (internals?.isFetchSuperseded(meta.fetchSeq) ?? false)));
    if (
      supersededByNewerFetch &&
      (regResult.status === "registration_failed" ||
        regResult.status === "registered")
    ) {
      return { status: "superseded" };
    }
    switch (regResult.status) {
      case "unavailable":
        return { status: "unavailable" };
      case "permission_denied":
        state.permissionBlocked = true;
        state.needsTokenSync = true;
        resolvePendingWithOutcome(state, { status: "permission_denied" });
        return { status: "permission_denied" };
      case "registration_failed":
        state.needsTokenSync = true;
        if (
          state.permissionBlocked &&
          (internals?.isPermissionDenied() ?? true)
        ) {
          resolvePendingWithOutcome(state, { status: "permission_denied" });
          return { status: "permission_denied" };
        }
        return { status: "registration_failed" };
      case "registered": {
        const token = regResult.token.trim();
        if (!token) {
          state.needsTokenSync = true;
          return { status: "registration_failed" };
        }
        state.permissionBlocked = false;
        state.needsTokenSync = false;
        if (!internals) {
          ensureSessionListener(state);
        }
        return await enqueueReport(state, token, "register");
      }
    }
  }

  function trackInFlightSync(
    state: SessionState,
    task: (syncId: number) => Promise<DriverPushSessionSyncResult>,
  ): Promise<DriverPushSessionSyncResult> {
    const syncId = ++syncRunSequence;
    state.inFlightSyncId = syncId;
    const promise = task(syncId).finally(() => {
      if (state.inFlightSync === promise) {
        state.inFlightSync = null;
        state.inFlightSyncId = 0;
      }
    });
    state.inFlightSync = promise;
    return promise;
  }

  function startSessionSyncBody(
    state: SessionState,
    unregisterTarget: { expectedGeneration?: number | undefined } | null,
    syncId: number,
  ): Promise<DriverPushSessionSyncResult> {
    const promise = runSessionSyncBody(state, unregisterTarget, syncId).finally(
      () => {
        if (state.activeRegisterSync?.promise === promise) {
          state.activeRegisterSync = null;
        }
      },
    );
    state.activeRegisterSync = { syncId, promise };
    return promise;
  }

  function runSessionSync(
    state: SessionState,
    unregisterTarget: { expectedGeneration?: number | undefined } | null,
  ): Promise<DriverPushSessionSyncResult> {
    return trackInFlightSync(state, (syncId) =>
      startSessionSyncBody(state, unregisterTarget, syncId),
    );
  }

  return {
    async syncSession(session) {
      if (disposed) {
        return { status: "disposed" };
      }
      const driverId = session ? session.driverId.trim() : "";
      if (!session || !driverId) {
        if (activeSession === null) {
          internals?.releaseCoordinator(coordinatorId);
          return { status: "signed_out" };
        }
        const outgoing = activeSession;
        const outgoingOwnedGen = outgoing.ownedGeneration;
        const canUnregister =
          !internals ||
          (outgoingOwnedGen !== null &&
            internals.isActiveCoordinator(coordinatorId));
        activeSession = null;
        closeSession(outgoing);
        internals?.releaseCoordinator(coordinatorId);
        if (canUnregister) {
          await safeUnregister(
            internals ? { expectedGeneration: outgoingOwnedGen! } : undefined,
          );
        }
        return { status: "signed_out" };
      }

      if (registration.status === "unavailable") {
        if (activeSession !== null) {
          const outgoing = activeSession;
          activeSession = null;
          closeSession(outgoing);
        }
        internals?.releaseCoordinator(coordinatorId);
        return { status: "unavailable" };
      }

      if (
        supersededByTakeover ||
        (internals && !internals.claimCoordinator(coordinatorId))
      ) {
        if (activeSession !== null) {
          const stale = activeSession;
          activeSession = null;
          closeSession(stale);
        }
        return { status: "superseded" };
      }

      if (
        activeSession !== null &&
        activeSession.driverId === driverId &&
        activeSession.sessionEpoch === session.sessionEpoch
      ) {
        const current = activeSession;
        current.reportToken = session.reportToken;
        const startedGeneration = internals ? internals.getGeneration() : 0;
        const isCurrentGeneration = () =>
          isCurrentSession(current) &&
          (!internals ||
            (internals.getGeneration() === startedGeneration &&
              internals.isActiveCoordinator(coordinatorId)));
        const fetchSeqAtStart = internals ? internals.getTokenFetchSequence() : 0;
        const reportSuccessSeqAtStart = current.reportSuccessSeq;
        const existingSync = current.inFlightSync;
        const startedTrackedSync =
          existingSync === null &&
          current.inFlightReport === null &&
          current.inFlightReconcile === null;
        const waitForReportOrClose = (
          reportPromise: Promise<ReportOutcome>,
        ): Promise<ReportOutcome> =>
          raceWithSessionClose(
            current,
            reportPromise,
            () => ({ status: "superseded" }) as const,
          );
        const runForegroundCheck = async (
          trackedSyncId: number,
        ): Promise<DriverPushSessionSyncResult> => {
          const permRead = startPermissionRead();
          let rawPermStatus: DriverPushPermissionStatus;
          try {
            rawPermStatus = await permRead.statusPromise;
          } catch {
            return isCurrentGeneration()
              ? { status: "registration_failed" }
              : { status: "superseded" };
          }
          if (!isCurrentGeneration()) {
            return { status: "superseded" };
          }
          const permStatus = resolveEffectiveStatus(permRead, rawPermStatus);
          if (permStatus === "denied") {
            const awaitingSync = getAwaitingPermissionSync(
              current,
              existingSync,
            );
            if (awaitingSync !== null) {
              current.permissionBlocked = true;
              return raceWithSessionClose(
                current,
                awaitingSync,
                () => ({ status: "superseded" }) as const,
              );
            }
            current.permissionBlocked = true;
            current.needsTokenSync = true;
            resolvePendingWithOutcome(current, {
              status: "permission_denied",
            });
            return { status: "permission_denied" };
          }
          if (permStatus === "granted") {
            current.permissionBlocked = false;
          }
          const hasActiveListener = () =>
            current.unsubscribe !== null &&
            (internals ? internals.hasActiveNativeListener() : true);
          const computeNeedsRefetch = () =>
            current.needsTokenSync ||
            !hasActiveListener() ||
            (internals?.hasUnrecoveredRefreshFailure() ?? false);
          const joinInFlightSync = async (
            targetSync: Promise<DriverPushSessionSyncResult>,
          ): Promise<DriverPushSessionSyncResult | null> => {
            if (permStatus !== "granted" || !internals) {
              return raceWithSessionClose(
                current,
                targetSync,
                () => ({ status: "superseded" }) as const,
              );
            }
            const syncOutcome = await raceWithSessionClose(
              current,
              targetSync,
              () => ({ status: "superseded" }) as const,
            );
            if (!isCurrentGeneration()) {
              return { status: "superseded" };
            }
            const postSyncPerm = resolveEffectiveStatus(
              permRead,
              rawPermStatus,
            );
            if (
              syncOutcome.status === "permission_denied" ||
              current.permissionBlocked ||
              postSyncPerm === "denied"
            ) {
              current.permissionBlocked = true;
              current.needsTokenSync = true;
              resolvePendingWithOutcome(current, {
                status: "permission_denied",
              });
              return { status: "permission_denied" };
            }
            if (
              syncOutcome.status !== "reported" &&
              syncOutcome.status !== "already_reported" &&
              syncOutcome.status !== "superseded"
            ) {
              return syncOutcome;
            }
            if (
              syncOutcome.status !== "superseded" &&
              internals.getLastDeliveredTokenFetchSeq() > fetchSeqAtStart &&
              !computeNeedsRefetch() &&
              !internals.hasInFlightRefresh() &&
              getActiveReportPromise(current) === null &&
              current.lastReportedToken !== null &&
              current.lastKnownToken === current.lastReportedToken
            ) {
              return current.reportSuccessSeq > reportSuccessSeqAtStart
                ? { status: "reported" }
                : { status: "already_reported" };
            }
            return null;
          };
          const liveSyncToJoin =
            current.activeRegisterSync !== null &&
            current.activeRegisterSync.syncId !== trackedSyncId
              ? current.activeRegisterSync.promise
              : existingSync !== null &&
                  current.inFlightSync === existingSync &&
                  current.inFlightReport === null
                ? existingSync
                : null;
          if (liveSyncToJoin !== null) {
            const joined = await joinInFlightSync(liveSyncToJoin);
            if (joined !== null) {
              return joined;
            }
          }
            if (permStatus === "granted") {
              const startReconcile =
                (): Promise<DriverPushSessionSyncResult> => {
                  const startedAfterFetchSeq =
                    internals!.getTokenFetchSequence();
                  const entry: NonNullable<SessionState["inFlightReconcile"]> =
                    {
                      startedAfterFetchSeq,
                      promise: Promise.resolve({ status: "superseded" }),
                    };
                  const reconcileTask =
                    async (): Promise<DriverPushSessionSyncResult> => {
                      const reportSuccessSeqBeforeRead =
                        current.reportSuccessSeq;
                      const readResult = await internals!.readCurrentToken(
                        permRead.callSeq,
                        permRead.epochBefore,
                        () => !isCurrentGeneration(),
                      );
                      if (
                        !isCurrentGeneration() ||
                        readResult.status === "aborted"
                      ) {
                        return { status: "superseded" };
                      }
                      if (readResult.status === "permission_denied") {
                        current.permissionBlocked = true;
                        current.needsTokenSync = true;
                        resolvePendingWithOutcome(current, {
                          status: "permission_denied",
                        });
                        return { status: "permission_denied" };
                      }
                      if (
                        readResult.status === "superseded" ||
                        (readResult.status === "token" &&
                          internals!.isFetchSuperseded(readResult.fetchSeq))
                      ) {
                        while (true) {
                          const activeReportPromise =
                            getActiveReportPromise(current);
                          if (activeReportPromise !== null) {
                            const outcome =
                              await waitForReportOrClose(activeReportPromise);
                            if (!isCurrentGeneration()) {
                              return { status: "superseded" };
                            }
                            if (
                              outcome.status === "permission_denied" ||
                              current.permissionBlocked ||
                              resolveEffectiveStatus(
                                permRead,
                                rawPermStatus,
                              ) === "denied"
                            ) {
                              current.permissionBlocked = true;
                              current.needsTokenSync = true;
                              resolvePendingWithOutcome(current, {
                                status: "permission_denied",
                              });
                              return { status: "permission_denied" };
                            }
                            if (outcome.status === "report_failed") {
                              return outcome;
                            }
                            continue;
                          }
                          if (internals!.hasInFlightRefresh()) {
                            await waitForRefreshesOrClose(current);
                            if (!isCurrentGeneration()) {
                              return { status: "superseded" };
                            }
                            if (
                              resolveEffectiveStatus(
                                permRead,
                                rawPermStatus,
                              ) === "denied"
                            ) {
                              current.permissionBlocked = true;
                              current.needsTokenSync = true;
                              resolvePendingWithOutcome(current, {
                                status: "permission_denied",
                              });
                              return { status: "permission_denied" };
                            }
                            continue;
                          }
                          break;
                        }
                        if (
                          current.permissionBlocked ||
                          resolveEffectiveStatus(permRead, rawPermStatus) ===
                            "denied"
                        ) {
                          current.permissionBlocked = true;
                          current.needsTokenSync = true;
                          resolvePendingWithOutcome(current, {
                            status: "permission_denied",
                          });
                          return { status: "permission_denied" };
                        }
                        if (
                          current.lastKnownToken !== null &&
                          current.lastKnownToken !== current.lastReportedToken
                        ) {
                          if (
                            current.lastFinishedReport !== null &&
                            current.lastFinishedReport.token ===
                              current.lastKnownToken
                          ) {
                            if (
                              current.lastFinishedReport.outcome.status ===
                              "report_failed"
                            ) {
                              return current.lastFinishedReport.outcome;
                            }
                            if (
                              current.lastFinishedReport.outcome.status ===
                              "permission_denied"
                            ) {
                              return { status: "permission_denied" };
                            }
                          }
                          return { status: "superseded" };
                        }
                        if (computeNeedsRefetch()) {
                          return { status: "superseded" };
                        }
                        return current.reportSuccessSeq >
                          reportSuccessSeqBeforeRead
                          ? { status: "reported" }
                          : { status: "superseded" };
                      }
                      if (readResult.status === "failed") {
                        current.needsTokenSync = true;
                        return { status: "registration_failed" };
                      }
                      const token = readResult.token.trim();
                      if (!token) {
                        current.needsTokenSync = true;
                        return { status: "registration_failed" };
                      }
                      if (
                        current.inFlightReport === null &&
                        current.pendingReport === null &&
                        current.lastReportedToken === token
                      ) {
                        current.lastKnownToken = token;
                        return { status: "already_reported" };
                      }
                      return await enqueueReport(current, token, "refresh");
                    };
                  entry.promise = reconcileTask().finally(() => {
                    if (current.inFlightReconcile === entry) {
                      current.inFlightReconcile = null;
                    }
                  });
                  current.inFlightReconcile = entry;
                  return entry.promise;
                };
              while (!computeNeedsRefetch()) {
                const activeReport = getActiveReportPromise(current);
                if (activeReport !== null) {
                  const outcome = await waitForReportOrClose(activeReport);
                  if (!isCurrentGeneration()) {
                    return { status: "superseded" };
                  }
                  if (
                    outcome.status === "permission_denied" ||
                    current.permissionBlocked ||
                    resolveEffectiveStatus(permRead, rawPermStatus) === "denied"
                  ) {
                    current.permissionBlocked = true;
                    current.needsTokenSync = true;
                    resolvePendingWithOutcome(current, {
                      status: "permission_denied",
                    });
                    return { status: "permission_denied" };
                  }
                  if (outcome.status === "report_failed") {
                    return outcome;
                  }
                  continue;
                }
                if (
                  current.lastReportedToken !== null &&
                  current.lastKnownToken === current.lastReportedToken
                ) {
                  if (internals?.hasInFlightRefresh()) {
                    await waitForRefreshesOrClose(current);
                    if (!isCurrentGeneration()) {
                      return { status: "superseded" };
                    }
                    if (
                      resolveEffectiveStatus(permRead, rawPermStatus) ===
                      "denied"
                    ) {
                      current.permissionBlocked = true;
                      current.needsTokenSync = true;
                      resolvePendingWithOutcome(current, {
                        status: "permission_denied",
                      });
                      return { status: "permission_denied" };
                    }
                    continue;
                  }
                  if (current.inFlightReconcile !== null) {
                    const existingReconcile = current.inFlightReconcile;
                    const reconcileOutcome = await raceWithSessionClose(
                      current,
                      existingReconcile.promise,
                      () => ({ status: "superseded" }) as const,
                    );
                    if (!isCurrentGeneration()) {
                      return { status: "superseded" };
                    }
                    if (
                      reconcileOutcome.status === "permission_denied" ||
                      current.permissionBlocked ||
                      resolveEffectiveStatus(permRead, rawPermStatus) ===
                        "denied"
                    ) {
                      current.permissionBlocked = true;
                      current.needsTokenSync = true;
                      resolvePendingWithOutcome(current, {
                        status: "permission_denied",
                      });
                      return { status: "permission_denied" };
                    }
                    if (
                      reconcileOutcome.status !== "reported" &&
                      reconcileOutcome.status !== "already_reported" &&
                      reconcileOutcome.status !== "superseded"
                    ) {
                      return reconcileOutcome;
                    }
                    if (
                      reconcileOutcome.status !== "superseded" &&
                      (existingReconcile.startedAfterFetchSeq >=
                        fetchSeqAtStart ||
                        !internals ||
                        internals.getLastDeliveredTokenFetchSeq() >
                          fetchSeqAtStart) &&
                      !computeNeedsRefetch() &&
                      !(internals?.hasInFlightRefresh() ?? false) &&
                      getActiveReportPromise(current) === null &&
                      current.lastReportedToken !== null &&
                      current.lastKnownToken === current.lastReportedToken
                    ) {
                      return current.reportSuccessSeq > reportSuccessSeqAtStart
                        ? { status: "reported" }
                        : { status: "already_reported" };
                    }
                    continue;
                  }
                  if (
                    !internals ||
                    internals.getLastDeliveredTokenFetchSeq() > fetchSeqAtStart
                  ) {
                    return current.reportSuccessSeq > reportSuccessSeqAtStart
                      ? { status: "reported" }
                      : { status: "already_reported" };
                  }
                  const reconcileOutcome = await startReconcile();
                  if (!isCurrentGeneration()) {
                    return { status: "superseded" };
                  }
                  return reconcileOutcome.status === "already_reported" &&
                    current.reportSuccessSeq > reportSuccessSeqAtStart
                    ? { status: "reported" }
                    : reconcileOutcome;
                }
                break;
              }
            }
            while (
              current.activeRegisterSync !== null &&
              current.activeRegisterSync.syncId !== trackedSyncId
            ) {
              const joined = await joinInFlightSync(
                current.activeRegisterSync.promise,
              );
              if (joined !== null) {
                return joined;
              }
              if (!isCurrentGeneration()) {
                return { status: "superseded" };
              }
              if (!computeNeedsRefetch()) {
                const activeReport = getActiveReportPromise(current);
                if (activeReport !== null) {
                  const outcome = await waitForReportOrClose(activeReport);
                  if (!isCurrentGeneration()) {
                    return { status: "superseded" };
                  }
                  if (
                    outcome.status === "permission_denied" ||
                    current.permissionBlocked ||
                    resolveEffectiveStatus(permRead, rawPermStatus) === "denied"
                  ) {
                    current.permissionBlocked = true;
                    current.needsTokenSync = true;
                    resolvePendingWithOutcome(current, {
                      status: "permission_denied",
                    });
                    return { status: "permission_denied" };
                  }
                  if (outcome.status === "report_failed") {
                    return outcome;
                  }
                  continue;
                }
                if (
                  current.lastReportedToken !== null &&
                  current.lastKnownToken === current.lastReportedToken &&
                  !(internals?.hasInFlightRefresh() ?? false)
                ) {
                  return current.reportSuccessSeq > reportSuccessSeqAtStart
                    ? { status: "reported" }
                    : { status: "already_reported" };
                }
              }
            }
            if (startedTrackedSync && current.inFlightSyncId === trackedSyncId) {
              return startSessionSyncBody(current, null, trackedSyncId);
            }
            if (
              current.inFlightSync !== null &&
              current.inFlightSync !== existingSync &&
              current.inFlightSyncId !== trackedSyncId
            ) {
              return raceWithSessionClose(
                current,
                current.inFlightSync,
                () => ({ status: "superseded" }) as const,
              );
            }
            return trackInFlightSync(current, (syncId) =>
              startSessionSyncBody(current, null, syncId),
            );
          };
        if (startedTrackedSync) {
          return trackInFlightSync(current, (syncId) =>
            runForegroundCheck(syncId),
          );
        }
        return runForegroundCheck(0);
      }

      const outgoing = activeSession;
      const outgoingOwnedGen = outgoing ? outgoing.ownedGeneration : null;
      const unregisterTarget: {
        expectedGeneration?: number | undefined;
      } | null =
        outgoing !== null && (!internals || outgoingOwnedGen !== null)
          ? internals
            ? { expectedGeneration: outgoingOwnedGen! }
            : {}
          : null;
      if (outgoing !== null) {
        closeSession(outgoing);
      }
      const nextState: SessionState = {
        id: ++sessionSequence,
        driverId,
        sessionEpoch: session.sessionEpoch,
        reportToken: session.reportToken,
        closed: false,
        ownedGeneration:
          internals && unregisterTarget === null
            ? internals.getGeneration()
            : null,
        ownUnregisterTag: null,
        permissionBlocked: false,
        needsTokenSync: false,
        unsubscribe: null,
        unsubscribeExternalUnregister: null,
        unsubscribeCoordinatorTakeover: null,
        lastKnownToken: null,
        lastReportedToken: null,
        reportSuccessSeq: 0,
        lastFinishedReport: null,
        inFlightSync: null,
        inFlightSyncId: 0,
        inFlightReconcile: null,
        inFlightReport: null,
        pendingReport: null,
        activeRegisterCalls: new Set(),
        activeRegisterSync: null,
        awaitingUnregisterBeforeRegister: false,
        closeWaiters: new Set(),
      };
      activeSession = nextState;
      if (internals) {
        nextState.unsubscribeExternalUnregister = internals.subscribeUnregister(
          (callerTag) => handleExternalUnregister(nextState, callerTag),
        );
        nextState.unsubscribeCoordinatorTakeover =
          internals.subscribeCoordinatorTakeover((newOwner) =>
            handleCoordinatorTakeover(nextState, newOwner),
          );
      }
      return runSessionSync(nextState, unregisterTarget);
    },
    async dispose(options) {
      if (disposed) {
        if (disposePromise !== null) {
          await disposePromise;
        }
        return;
      }
      disposed = true;
      const outgoing = activeSession;
      const outgoingOwnedGen = outgoing ? outgoing.ownedGeneration : null;
      const canUnregister =
        options?.unregister === true &&
        outgoing !== null &&
        (!internals ||
          (outgoingOwnedGen !== null &&
            internals.isActiveCoordinator(coordinatorId)));
      if (outgoing !== null) {
        activeSession = null;
        closeSession(outgoing);
      }
      internals?.releaseCoordinator(coordinatorId);
      if (canUnregister) {
        disposePromise = safeUnregister(
          internals ? { expectedGeneration: outgoingOwnedGen! } : undefined,
        );
        await disposePromise;
      }
    },
  };
}
