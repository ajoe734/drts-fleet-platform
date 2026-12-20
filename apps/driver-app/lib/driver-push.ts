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
  /** Monotonic start-order ticket for every getToken() fetch (register() and onTokenRefresh),
   * independent of generation. Only a fetch whose ticket is strictly newer than the last
   * delivered fetch may deliver its token, so an earlier-started read that resolves late can
   * never overwrite a newer-started fetch (including same-generation out-of-order refreshes
   * or a slow retry register() racing a listener refresh). Failed fetches never advance
   * lastDeliveredTokenFetchSeq so earlier/later valid reads remain deliverable. */
  let tokenFetchSequence = 0;
  let lastDeliveredTokenFetchSeq = 0;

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
      const fetchSeq = ++tokenFetchSequence;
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
          if (fetchSeq <= lastDeliveredTokenFetchSeq) return undefined;
          markTokenFetchActivity(expectedGeneration);
          return sdk.getToken(messaging);
        })
        .then((token) => {
          if (token === undefined) return;
          if (listenerToken !== activeListenerToken) return;
          if (expectedGeneration !== generation || authorized === false) return;
          if (fetchSeq <= lastDeliveredTokenFetchSeq) return;
          lastDeliveredTokenFetchSeq = fetchSeq;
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
      const fetchSeq = ++tokenFetchSequence;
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
        if (
          isStaleSubscription(startedGeneration, startedEpoch) ||
          isDenied() ||
          fetchSeq <= lastDeliveredTokenFetchSeq
        ) {
          return { status: "registration_failed" };
        }
        markTokenFetchActivity(startedGeneration);
        const token = await sdk.getToken(messaging);
        if (
          isStaleSubscription(startedGeneration, startedEpoch) ||
          isDenied() ||
          fetchSeq <= lastDeliveredTokenFetchSeq
        ) {
          return { status: "registration_failed" };
        }
        lastDeliveredTokenFetchSeq = fetchSeq;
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

const SECRET_FIELD_NAME_PATTERN =
  "(?:(?:access|refresh|id|auth|device|push|fcm|apns|registration|activation|session|bearer)_?)?token|registration_?code|registration_?contact|client_?secret|api_?key|secret|password|authorization";
const QUOTED_SECRET_JSON_RE = new RegExp(
  `((?:\\\\?["'])?\\b(?:${SECRET_FIELD_NAME_PATTERN})\\b(?:\\\\?["'])?\\s*[:=]\\s*\\\\?["'])([^"'\\\\]+)(\\\\?["'])`,
  "gi",
);
const UNQUOTED_SECRET_COLON_RE = new RegExp(
  `(["']?\\b(?:${SECRET_FIELD_NAME_PATTERN})\\b["']?\\s*:\\s*)([^\\s,{}'"&;]+)`,
  "gi",
);
const QUERY_SECRET_RE = new RegExp(
  `(\\b(?:${SECRET_FIELD_NAME_PATTERN})\\b(?:=|%3D))([^&\\s"'#;,{}]+)`,
  "gi",
);
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function redactDriverPushSecrets(
  raw: string,
  knownTokens: readonly string[],
): string {
  let redacted = raw;
  const uniqueTokens = Array.from(
    new Set(knownTokens.filter((candidate) => candidate.length > 0)),
  ).sort((a, b) => b.length - a.length);
  for (const candidate of uniqueTokens) {
    redacted = redacted.split(candidate).join("[REDACTED_TOKEN]");
    const encoded = encodeURIComponent(candidate);
    if (encoded && encoded !== candidate) {
      redacted = redacted.split(encoded).join("[REDACTED_TOKEN]");
    }
  }
  return redacted
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .replace(
      /eyJ[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.?[A-Za-z0-9\-_=]*/g,
      "[REDACTED_JWT]",
    )
    .replace(QUOTED_SECRET_JSON_RE, "$1[REDACTED]$3")
    .replace(UNQUOTED_SECRET_COLON_RE, "$1[REDACTED]")
    .replace(QUERY_SECRET_RE, "$1[REDACTED]");
}

function extractRawErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return DEFAULT_PUSH_REPORT_ERROR_MESSAGE;
}

function sanitizeDriverPushErrorMessage(
  error: unknown,
  knownTokens: readonly string[],
): string {
  const raw = extractRawErrorMessage(error);
  if (!raw.trim()) return DEFAULT_PUSH_REPORT_ERROR_MESSAGE;
  const sanitized = redactDriverPushSecrets(raw, knownTokens).trim();
  return sanitized || DEFAULT_PUSH_REPORT_ERROR_MESSAGE;
}

function sanitizeErrorCode(
  rawCode: string,
  knownTokens: readonly string[],
): string | undefined {
  const trimmed = rawCode.trim();
  if (!trimmed || !SAFE_ERROR_CODE_RE.test(trimmed)) return undefined;
  for (const candidate of knownTokens) {
    if (!candidate) continue;
    if (trimmed.includes(candidate)) return undefined;
    const encoded = encodeURIComponent(candidate);
    if (encoded && trimmed.includes(encoded)) return undefined;
  }
  const redacted = redactDriverPushSecrets(trimmed, knownTokens).trim();
  return redacted === trimmed ? trimmed : undefined;
}

function buildSanitizedErrorEvent(
  driverId: string,
  source: DriverPushTokenSource,
  error: unknown,
  knownTokens: readonly string[],
): DriverPushSessionErrorEvent {
  const event: DriverPushSessionErrorEvent = {
    driverId,
    source,
    message: sanitizeDriverPushErrorMessage(error, knownTokens),
  };
  if (error && typeof error === "object") {
    if (
      "code" in error &&
      typeof (error as { code: unknown }).code === "string"
    ) {
      const safeCode = sanitizeErrorCode(
        (error as { code: string }).code,
        knownTokens,
      );
      if (safeCode !== undefined) {
        event.code = safeCode;
      }
    }
    if (
      "statusCode" in error &&
      typeof (error as { statusCode: unknown }).statusCode === "number" &&
      Number.isFinite((error as { statusCode: number }).statusCode)
    ) {
      event.statusCode = (error as { statusCode: number }).statusCode;
    } else if (
      "status" in error &&
      typeof (error as { status: unknown }).status === "number" &&
      Number.isFinite((error as { status: number }).status)
    ) {
      event.statusCode = (error as { status: number }).status;
    }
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
  resolveList: Array<(outcome: ReportOutcome) => void>;
  promise: Promise<ReportOutcome>;
};

type SessionState = {
  id: number;
  driverId: string;
  sessionEpoch: number | string | undefined;
  reportToken: DriverPushSessionBinding["reportToken"];
  closed: boolean;
  permissionBlocked: boolean;
  refreshRevision: number;
  unsubscribe: (() => void) | null;
  lastKnownToken: string | null;
  lastReportedToken: string | null;
  inFlightSync: Promise<DriverPushSessionSyncResult> | null;
  inFlightReport: { token: string; promise: Promise<ReportOutcome> } | null;
  pendingReport: PendingReport | null;
};

/** Coordinates a single DriverPushRegistration with the active login session so initial
 * registration and subsequent refreshes report strictly to that session's callback. */
export function createDriverPushSessionCoordinator(
  input: DriverPushSessionCoordinatorInput,
): DriverPushSessionCoordinator {
  const { registration, onError } = input;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let sessionSequence = 0;
  let activeSession: SessionState | null = null;
  const seenTokens = new Set<string>();

  function rememberToken(token: string): void {
    if (token) seenTokens.add(token);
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
    const off = state.unsubscribe;
    state.unsubscribe = null;
    off?.();
    resolvePendingAsSuperseded(state);
  }

  function collectKnownTokens(state: SessionState, token: string): string[] {
    const tokens: string[] = Array.from(seenTokens);
    tokens.push(token);
    if (state.lastReportedToken) tokens.push(state.lastReportedToken);
    if (state.lastKnownToken) tokens.push(state.lastKnownToken);
    if (state.inFlightReport) tokens.push(state.inFlightReport.token);
    if (state.pendingReport) tokens.push(state.pendingReport.token);
    return tokens;
  }

  function runReport(
    state: SessionState,
    token: string,
    source: DriverPushTokenSource,
  ): Promise<ReportOutcome> {
    rememberToken(token);
    const promise: Promise<ReportOutcome> = (async () => {
      let permStatus: DriverPushPermissionStatus;
      try {
        permStatus = await registration.permission.getStatus();
      } catch {
        if (!isCurrentSession(state)) {
          return { status: "superseded" } as const;
        }
        return {
          status: "report_failed",
          message: DEFAULT_PUSH_REPORT_ERROR_MESSAGE,
        } as const;
      }
      if (!isCurrentSession(state)) {
        return { status: "superseded" } as const;
      }
      if (permStatus !== "granted") {
        state.permissionBlocked = true;
        resolvePendingWithOutcome(state, { status: "permission_denied" });
        return { status: "permission_denied" } as const;
      }
      state.permissionBlocked = false;
      try {
        await state.reportToken({
          driverId: state.driverId,
          token,
          source,
        });
        if (!isCurrentSession(state)) {
          return { status: "superseded" } as const;
        }
        state.lastReportedToken = token;
        return { status: "reported" } as const;
      } catch (error) {
        if (!isCurrentSession(state)) {
          return { status: "superseded" } as const;
        }
        const errorEvent = buildSanitizedErrorEvent(
          state.driverId,
          source,
          error,
          collectKnownTokens(state, token),
        );
        try {
          onError?.(errorEvent);
        } catch {
          /* Observer failures must not alter reporting state or reject callers. */
        }
        return {
          status: "report_failed",
          message: errorEvent.message,
        } as const;
      }
    })().finally(() => {
      if (state.inFlightReport?.promise === promise) {
        state.inFlightReport = null;
      }
      if (!isCurrentSession(state)) {
        resolvePendingAsSuperseded(state);
      } else if (state.permissionBlocked) {
        resolvePendingWithOutcome(state, { status: "permission_denied" });
      } else if (state.pendingReport !== null) {
        const next = state.pendingReport;
        state.pendingReport = null;
        if (state.lastReportedToken === next.token) {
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
    rememberToken(token);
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

  function ensureSessionListener(state: SessionState): void {
    if (state.unsubscribe !== null || !isCurrentSession(state)) return;
    state.unsubscribe = registration.onTokenChanged((refreshedToken) => {
      if (!isCurrentSession(state)) return;
      const normalized = refreshedToken.trim();
      if (!normalized) return;
      rememberToken(normalized);
      state.refreshRevision += 1;
      void enqueueReport(state, normalized, "refresh");
    });
  }

  async function runSessionSyncBody(
    state: SessionState,
    unregisterPrevious: boolean,
  ): Promise<DriverPushSessionSyncResult> {
    if (unregisterPrevious) {
      await registration.unregister();
      if (!isCurrentSession(state)) {
        return { status: "superseded" };
      }
    }
    const syncStartRefreshRev = state.refreshRevision;
    const regResult = await registration.register();
    if (!isCurrentSession(state)) {
      return { status: "superseded" };
    }
    if (
      state.refreshRevision !== syncStartRefreshRev &&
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
        resolvePendingWithOutcome(state, { status: "permission_denied" });
        return { status: "permission_denied" };
      case "registration_failed":
        return { status: "registration_failed" };
      case "registered": {
        const token = regResult.token.trim();
        if (!token) {
          return { status: "registration_failed" };
        }
        state.permissionBlocked = false;
        rememberToken(token);
        ensureSessionListener(state);
        return await enqueueReport(state, token, "register");
      }
    }
  }

  function trackInFlightSync(
    state: SessionState,
    task: () => Promise<DriverPushSessionSyncResult>,
  ): Promise<DriverPushSessionSyncResult> {
    const promise = task().finally(() => {
      if (state.inFlightSync === promise) {
        state.inFlightSync = null;
      }
    });
    state.inFlightSync = promise;
    return promise;
  }

  function runSessionSync(
    state: SessionState,
    unregisterPrevious: boolean,
  ): Promise<DriverPushSessionSyncResult> {
    return trackInFlightSync(state, () =>
      runSessionSyncBody(state, unregisterPrevious),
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
          return { status: "signed_out" };
        }
        const outgoing = activeSession;
        activeSession = null;
        closeSession(outgoing);
        await registration.unregister();
        return { status: "signed_out" };
      }

      if (
        activeSession !== null &&
        activeSession.driverId === driverId &&
        activeSession.sessionEpoch === session.sessionEpoch
      ) {
        const current = activeSession;
        current.reportToken = session.reportToken;
        if (registration.status === "unavailable") {
          return { status: "unavailable" };
        }
        if (current.inFlightSync !== null) {
          return current.inFlightSync;
        }
        if (current.inFlightReport !== null) {
          const pending = current.pendingReport;
          const outcome = await (pending?.promise ??
            current.inFlightReport.promise);
          return isCurrentSession(current) ? outcome : { status: "superseded" };
        }
        return trackInFlightSync(current, async () => {
          let permStatus: DriverPushPermissionStatus;
          try {
            permStatus = await registration.permission.getStatus();
          } catch {
            return isCurrentSession(current)
              ? { status: "registration_failed" }
              : { status: "superseded" };
          }
          if (!isCurrentSession(current)) {
            return { status: "superseded" };
          }
          if (permStatus === "denied") {
            current.permissionBlocked = true;
            resolvePendingWithOutcome(current, { status: "permission_denied" });
            return { status: "permission_denied" };
          }
          if (permStatus === "granted") {
            const wasBlocked = current.permissionBlocked;
            current.permissionBlocked = false;
            if (
              !wasBlocked &&
              current.unsubscribe !== null &&
              current.lastReportedToken !== null &&
              current.lastKnownToken === current.lastReportedToken &&
              current.inFlightReport === null &&
              current.pendingReport === null
            ) {
              return { status: "already_reported" };
            }
            if (current.inFlightReport !== null) {
              const pending = current.pendingReport;
              const outcome = await (pending?.promise ??
                current.inFlightReport.promise);
              return isCurrentSession(current)
                ? outcome
                : { status: "superseded" };
            }
          }
          return runSessionSyncBody(current, false);
        });
      }

      if (registration.status === "unavailable") {
        if (activeSession !== null) {
          const outgoing = activeSession;
          activeSession = null;
          closeSession(outgoing);
        }
        return { status: "unavailable" };
      }

      const hadActiveSession = activeSession !== null;
      if (activeSession !== null) {
        closeSession(activeSession);
      }
      const nextState: SessionState = {
        id: ++sessionSequence,
        driverId,
        sessionEpoch: session.sessionEpoch,
        reportToken: session.reportToken,
        closed: false,
        permissionBlocked: false,
        refreshRevision: 0,
        unsubscribe: null,
        lastKnownToken: null,
        lastReportedToken: null,
        inFlightSync: null,
        inFlightReport: null,
        pendingReport: null,
      };
      activeSession = nextState;
      return runSessionSync(nextState, hadActiveSession);
    },
    async dispose(options) {
      if (disposed) {
        if (disposePromise !== null) {
          await disposePromise;
        }
        return;
      }
      disposed = true;
      const hadActiveSession = activeSession !== null;
      if (activeSession !== null) {
        const outgoing = activeSession;
        activeSession = null;
        closeSession(outgoing);
      }
      if (options?.unregister === true && hadActiveSession) {
        disposePromise = registration.unregister();
        await disposePromise;
      }
    },
  };
}
