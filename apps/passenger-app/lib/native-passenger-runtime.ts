import type React from "react";
import {
  NativePassengerSession,
  NativePassengerSessionChangedError,
  NativePassengerRideStream,
  NativePassengerReceiptDownloads,
  PassengerNativeAuthClient,
  PassengerClient,
  PassengerBookingClient,
  PassengerPaymentClient,
  PassengerApiError,
  NativePassengerPushLifecycle,
  NativePassengerPushClient,
  createNativePassengerFetch,
  createNativePassengerBinaryTransport,
  mapNativePassengerRidePresentation,
  type FetchFn,
  type FetchOptions,
  type NativePassengerSessionStore,
  type NativePassengerAppStatePort,
  type NativePassengerStreamRequest,
  type NativePassengerBinaryRequest,
  type NativePassengerReceiptFilePort,
  type NativePassengerStreamState,
  type NativePassengerRidePresentation,
  type PassengerPaymentFieldsAvailability,
  type NativePassengerFcmPort,
  type NativePassengerNotificationPermissionPort,
  type NativePassengerNotificationClickPort,
  type NativePassengerPushRegistrationStore,
  type NativePassengerPushResult,
} from "@drts/passenger-client";
import type {
  PassengerAccount,
  PassengerRideAuthorityView,
  PassengerReceiptResponse,
  PassengerRideContactOption,
  RatePassengerRideCommand,
} from "@drts/contracts";
import type { PassengerOAuthBrowserPort } from "../components/auth/passenger-login-screen";
import type {
  NativePaymentBrowserAvailability,
  NativePaymentPendingBindPort,
} from "../components/payment/native-payment-methods-screen";
import type { NativeBookingMapAvailability } from "../components/booking/native-booking-screen";
import type {
  NativePassengerPendingPaymentBind,
  NativePassengerPendingPaymentBindStore,
} from "./platform/native-passenger-platform-ports";
import type {
  NativeP5ScreenActions,
  NativeP5ScreenProps,
} from "../components/ride/native-p5-screen";
import type { PassengerAccountScreenProps } from "../components/account/passenger-account-screen";
import { readWithTimeout } from "./native/read-with-timeout";

export type NativePassengerRoute =
  | { kind: "login" | "home" | "history" | "payment" | "account" }
  | { kind: "ride"; orderId: string }
  | { kind: "support"; orderId: string; category: "service" | "lost_item" };
export interface NativePassengerApplicationState {
  phase: "restoring" | "signed_out" | "active" | "unavailable";
  route: NativePassengerRoute;
  account: PassengerAccount | null;
  identityVersion: number;
  ride: PassengerRideAuthorityView | null;
  presentation: NativePassengerRidePresentation | null;
  connection: NativePassengerStreamState;
  message: string;
  receiptMessage: string;
  cancelConfirmation: boolean;
  pushMessage: string;
  pushRideNotice: string;
  localCleanupPending: boolean;
  localCleanupBusy: boolean;
}
export type NativePassengerNotifications =
  | { status: "disabled" | "unavailable" }
  | {
      status: "ready";
      enabled: boolean;
      platform: "ios" | "android";
      appId: string;
      appVersion: string;
      notificationConsentVersion: string;
      fcm: NativePassengerFcmPort;
      permission: NativePassengerNotificationPermissionPort;
      clicks: NativePassengerNotificationClickPort;
      store: NativePassengerPushRegistrationStore;
      resolveRideRef?(reference: string): Promise<string | null>;
    };
export interface NativePassengerRuntimeOptions {
  baseUrl: string;
  mode: "configured" | "demo";
  callbackUri: string;
  fetchFn: FetchFn;
  store: NativePassengerSessionStore;
  browser:
    | { status: "ready"; port: PassengerOAuthBrowserPort }
    | { status: "unavailable" };
  paymentFields: PassengerPaymentFieldsAvailability;
  paymentFieldsView?: React.ReactNode;
  renderPaymentFields?(props: {
    client: PassengerPaymentClient;
    onReady(fields: PassengerPaymentFieldsAvailability): void;
  }): React.ReactNode;
  paymentBrowser: NativePaymentBrowserAvailability;
  consumeInitialRouteIntent?(): Promise<"payment" | null>;
  pendingPaymentBindStore?: NativePassengerPendingPaymentBindStore;
  bookingMap: NativeBookingMapAvailability;
  newRequestId(): string;
  now?: () => number;
  demoOtpHint?: string;
  policy?: PassengerAccountScreenProps["policy"];
  renderRideMap?: NativeP5ScreenProps["renderMap"];
  events?: {
    createRequest(): NativePassengerStreamRequest;
    appState: NativePassengerAppStatePort;
  };
  receipts?: {
    createRequest(): NativePassengerBinaryRequest;
    files: NativePassengerReceiptFilePort;
  };
  telephone?: { open(uri: string): void | Promise<void> };
  notifications?: NativePassengerNotifications;
}
type SignedOut = Parameters<PassengerAccountScreenProps["onSignedOut"]>[0];

async function retryStorageOp<T>(
  operation: () => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 < maxAttempts) await Promise.resolve();
    }
  }
  throw lastError;
}

/** App composition only. Business authority, token protocol and transport remain in shared SDK. */
export class NativePassengerRuntime {
  readonly auth: PassengerNativeAuthClient;
  readonly session: NativePassengerSession;
  passenger!: PassengerClient;
  booking!: PassengerBookingClient;
  payment!: PassengerPaymentClient;
  readonly now: () => number;
  private epoch = 0;
  private disposed = false;
  private startFlight: Promise<void> | undefined;
  private listeners = new Set<() => void>();
  private fetch!: FetchFn;
  private stream: NativePassengerRideStream | null = null;
  private push: NativePassengerPushLifecycle | null = null;
  private downloads: NativePassengerReceiptDownloads | null = null;
  private receiptMetadata: PassengerReceiptResponse | null = null;
  private driverContact: {
    orderId: string;
    assignmentId: string | null;
    assignmentVersion: number | null;
    option: PassengerRideContactOption;
  } | null = null;
  private rideRevision = 0;
  private manualRideRequestGeneration = 0;
  private navigationEpoch = 0;
  private initialRouteIntentConsumed = false;
  private pendingBindQueue: Promise<void> = Promise.resolve();
  private pendingBindAttemptSeq = 0;
  private pendingLocalCleanup: {
    reason: "deleted" | "session_unavailable";
    expectedGeneration: number;
    accountId: string | null;
    pushMessage: string;
  } | null = null;
  private accountDeletionFlight:
    | {
        identityVersion: number;
        epoch: number;
        accountId: string | null;
        promise: Promise<void>;
      }
    | undefined;
  private sessionEndingEpoch: number | undefined;
  private verifiedPendingBind: {
    passengerId: string;
    identityVersion: number;
    bindId: string | null;
    record: {
      beforeIds: string[];
      expectedId?: string;
      manualConfirmOnly?: boolean;
    } | null;
    pendingWriteFailed?: boolean;
  } | null = null;
  private state: NativePassengerApplicationState = {
    phase: "restoring",
    route: { kind: "login" },
    account: null,
    identityVersion: 0,
    ride: null,
    presentation: null,
    connection: "disconnected",
    message: "",
    receiptMessage: "",
    cancelConfirmation: false,
    pushMessage: "",
    pushRideNotice: "",
    localCleanupPending: false,
    localCleanupBusy: false,
  };
  constructor(readonly options: NativePassengerRuntimeOptions) {
    this.now = options.now ?? Date.now;
    this.auth = new PassengerNativeAuthClient({
      baseUrl: options.baseUrl,
      fetchFn: options.fetchFn,
    });
    this.session = new NativePassengerSession(this.auth, options.store);
    this.replaceClients();
  }
  readonly getSnapshot = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(next: Partial<NativePassengerApplicationState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }
  private replaceClients() {
    const epoch = this.epoch;
    const authorized = createNativePassengerFetch({
      baseUrl: this.options.baseUrl,
      fetchFn: this.options.fetchFn,
      session: this.session,
    });
    this.fetch = async (url, options) => {
      if (this.disposed || epoch !== this.epoch)
        throw new NativePassengerSessionChangedError();
      try {
        const response = await authorized(url, options);
        if (response.status === 401 && epoch === this.epoch)
          await this.sessionUnavailable(epoch);
        return response;
      } catch (error) {
        if (
          epoch === this.epoch &&
          error instanceof PassengerApiError &&
          (error.status === 401 || error.code === "invalid_grant")
        )
          await this.sessionUnavailable(epoch);
        throw error;
      }
    };
    const options = { baseUrl: this.options.baseUrl, fetchFn: this.fetch };
    this.passenger = new PassengerClient(options);
    this.booking = new PassengerBookingClient(options);
    this.payment = new PassengerPaymentClient(options);
  }
  private discardInitialRouteIntent() {
    this.initialRouteIntentConsumed = true;
  }
  private async consumeInitialRouteIntent(): Promise<"payment" | null> {
    if (this.initialRouteIntentConsumed) return null;
    this.initialRouteIntentConsumed = true;
    if (!this.options.consumeInitialRouteIntent) return null;
    try {
      return (await this.options.consumeInitialRouteIntent()) === "payment"
        ? "payment"
        : null;
    } catch {
      return null;
    }
  }
  private enqueuePendingBind<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.pendingBindQueue.then(operation, operation);
    this.pendingBindQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  private async reconcilePendingPaymentBindOwner(
    passengerId: string,
    expectedEpoch: number,
  ): Promise<
    | {
        status: "same";
        record: {
          beforeIds: string[];
          expectedId?: string;
          manualConfirmOnly?: boolean;
        };
      }
    | { status: "none" | "foreign_cleared" | "error" }
  > {
    const store = this.options.pendingPaymentBindStore;
    if (!store) return { status: "none" };
    return this.enqueuePendingBind(async () => {
      if (this.disposed || expectedEpoch !== this.epoch)
        return { status: "none" };
      try {
        const existing = await retryStorageOp(() => store.read(), 3);
        if (this.disposed || expectedEpoch !== this.epoch)
          return { status: "none" };
        if (!existing) return { status: "none" };
        if (existing.passengerId === passengerId) {
          return {
            status: "same",
            record: {
              beforeIds: [...existing.beforeIds],
              ...(existing.expectedId
                ? { expectedId: existing.expectedId }
                : {}),
              ...(existing.manualConfirmOnly && !existing.expectedId
                ? { manualConfirmOnly: true }
                : {}),
            },
          };
        }
        try {
          await retryStorageOp(() => store.clear(), 3);
        } catch {
          if (store.invalidate) {
            await retryStorageOp(() => store.invalidate!(), 2).catch(() => {});
          }
        }
        return { status: "foreign_cleared" };
      } catch {
        return { status: "error" };
      }
    });
  }
  private async clearPendingPaymentBind(
    expectedOwnerId: string | null,
    expectedEpoch?: number,
  ): Promise<void> {
    const store = this.options.pendingPaymentBindStore;
    if (!store) return;
    if (expectedEpoch === undefined && !expectedOwnerId) return;
    await this.enqueuePendingBind(async () => {
      if (
        this.disposed ||
        (expectedEpoch !== undefined && expectedEpoch !== this.epoch)
      )
        return;
      try {
        const existing = await retryStorageOp(() => store.read(), 2);
        if (
          this.disposed ||
          (expectedEpoch !== undefined && expectedEpoch !== this.epoch) ||
          !existing
        )
          return;
        if (expectedOwnerId && existing.passengerId !== expectedOwnerId) return;
        try {
          await retryStorageOp(() => store.clear(), 3);
        } catch {
          if (store.invalidate) {
            await retryStorageOp(() => store.invalidate!(), 2).catch(() => {});
          }
        }
      } catch {
        // Best-effort cleanup must not block logout or session invalidation.
      }
    });
  }
  pendingPaymentBindPort(
    passengerId: string,
    expectedVersion: number,
  ): NativePaymentPendingBindPort | undefined {
    const store = this.options.pendingPaymentBindStore;
    if (!store) return undefined;
    const expectedEpoch = this.epoch;
    const isOwner = () =>
      !this.disposed &&
      this.epoch === expectedEpoch &&
      this.state.phase === "active" &&
      this.state.identityVersion === expectedVersion &&
      this.state.account?.drtsPassengerId === passengerId;
    const currentVerified = () =>
      this.verifiedPendingBind &&
      this.verifiedPendingBind.passengerId === passengerId &&
      this.verifiedPendingBind.identityVersion === expectedVersion
        ? this.verifiedPendingBind
        : null;
    const formatIntent = (
      record: {
        beforeIds: string[];
        expectedId?: string;
        manualConfirmOnly?: boolean;
      },
      bindId: string | null,
    ) => ({
      beforeIds: [...record.beforeIds],
      ...(record.expectedId ? { expectedId: record.expectedId } : {}),
      ...(record.manualConfirmOnly && !record.expectedId
        ? { manualConfirmOnly: true }
        : {}),
      ...(bindId !== null ? { bindId } : {}),
    });
    return {
      isActive: isOwner,
      peek: () => {
        if (!isOwner()) return undefined;
        const verified = currentVerified();
        if (!verified) return undefined;
        if (!verified.record) return null;
        return formatIntent(verified.record, verified.bindId);
      },
      read: () =>
        this.enqueuePendingBind(async () => {
          if (!isOwner()) return null;
          try {
            const stored = await store.read();
            if (!isOwner()) return null;
            const prev = currentVerified();
            if (!stored) {
              if (prev && prev.record !== null && prev.pendingWriteFailed) {
                let healed = false;
                try {
                  await store.write({
                    passengerId,
                    ...prev.record,
                  });
                  healed = true;
                } catch {
                  healed = false;
                }
                if (!isOwner()) return null;
                const latest = currentVerified();
                if (
                  latest &&
                  latest.record !== null &&
                  latest.bindId === prev.bindId
                ) {
                  this.verifiedPendingBind = {
                    passengerId: latest.passengerId,
                    identityVersion: latest.identityVersion,
                    bindId: latest.bindId,
                    record: latest.record,
                    ...(healed ? {} : { pendingWriteFailed: true }),
                  };
                  return formatIntent(latest.record, latest.bindId);
                }
                if (latest && latest.record !== null) {
                  return formatIntent(latest.record, latest.bindId);
                }
                return null;
              }
              this.verifiedPendingBind = {
                passengerId,
                identityVersion: expectedVersion,
                bindId: null,
                record: null,
              };
              return null;
            }
            if (stored.passengerId !== passengerId) {
              try {
                await retryStorageOp(() => store.clear(), 3);
              } catch {
                if (store.invalidate) {
                  await retryStorageOp(() => store.invalidate!(), 2).catch(
                    () => {},
                  );
                }
              }
              if (isOwner()) {
                this.verifiedPendingBind = {
                  passengerId,
                  identityVersion: expectedVersion,
                  bindId: null,
                  record: null,
                };
              }
              return null;
            }
            const bindId =
              prev && prev.record !== null && prev.bindId !== null
                ? prev.bindId
                : `bind-${++this.pendingBindAttemptSeq}`;
            const expectedId = stored.expectedId ?? prev?.record?.expectedId;
            const manualConfirmOnly = expectedId
              ? undefined
              : stored.manualConfirmOnly || prev?.record?.manualConfirmOnly
                ? true
                : undefined;
            const record = {
              beforeIds: [...stored.beforeIds],
              ...(expectedId ? { expectedId } : {}),
              ...(manualConfirmOnly ? { manualConfirmOnly: true } : {}),
            };
            let pendingWriteFailed = Boolean(
              prev?.pendingWriteFailed && !stored.expectedId,
            );
            if (pendingWriteFailed && expectedId) {
              try {
                await store.write({
                  passengerId,
                  ...record,
                });
                pendingWriteFailed = false;
              } catch {
                // Keep pendingWriteFailed until expectedId is durably persisted.
              }
              if (!isOwner()) return null;
              const latest = currentVerified();
              if (latest && latest.bindId !== bindId) {
                return latest.record !== null
                  ? formatIntent(latest.record, latest.bindId)
                  : null;
              }
            }
            this.verifiedPendingBind = {
              passengerId,
              identityVersion: expectedVersion,
              bindId,
              record,
              ...(pendingWriteFailed ? { pendingWriteFailed: true } : {}),
            };
            return formatIntent(record, bindId);
          } catch (error) {
            if (!isOwner()) return null;
            const verified = currentVerified();
            if (verified && verified.record !== null) {
              return formatIntent(verified.record, verified.bindId);
            }
            throw error;
          }
        }),
      write: (intent) =>
        this.enqueuePendingBind(async () => {
          if (!isOwner()) throw new NativePassengerSessionChangedError();
          const bindId = `bind-${++this.pendingBindAttemptSeq}`;
          const nextRecord: {
            beforeIds: string[];
            expectedId?: string;
            manualConfirmOnly?: boolean;
          } = {
            beforeIds: [...intent.beforeIds],
            ...(intent.expectedId
              ? { expectedId: intent.expectedId }
              : intent.manualConfirmOnly
                ? { manualConfirmOnly: true }
                : {}),
          };
          await store.write({
            passengerId,
            ...nextRecord,
          });
          if (isOwner()) {
            this.verifiedPendingBind = {
              passengerId,
              identityVersion: expectedVersion,
              bindId,
              record: nextRecord,
            };
          }
          return bindId;
        }),
      update: (bindId, intent) =>
        this.enqueuePendingBind(async () => {
          if (!isOwner()) return;
          const verified = currentVerified();
          if (
            !verified ||
            verified.record === null ||
            verified.bindId !== bindId
          ) {
            return;
          }
          const nextRecord: {
            beforeIds: string[];
            expectedId?: string;
            manualConfirmOnly?: boolean;
          } = {
            beforeIds: [...intent.beforeIds],
            ...(intent.expectedId
              ? { expectedId: intent.expectedId }
              : intent.manualConfirmOnly
                ? { manualConfirmOnly: true }
                : {}),
          };
          let lastError: unknown;
          let wrote = false;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (!isOwner() || currentVerified()?.bindId !== bindId) return;
            try {
              await store.write({
                passengerId,
                ...nextRecord,
              });
              wrote = true;
              break;
            } catch (error) {
              lastError = error;
              if (attempt < 2) await Promise.resolve();
            }
          }
          if (!wrote && nextRecord.expectedId) {
            // Disarm any stale pre-send beforeIds-only auto-confirm capability on disk
            // without deleting the pending record, so a crash/restart retains
            // duplicate-bind protection while refusing to confirm unrelated cards.
            let disarmed = false;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              if (!isOwner() || currentVerified()?.bindId !== bindId) return;
              try {
                await store.write({
                  passengerId,
                  beforeIds: nextRecord.beforeIds,
                  manualConfirmOnly: true,
                });
                disarmed = true;
                break;
              } catch {
                if (attempt < 1) await Promise.resolve();
              }
            }
            if (!disarmed && store.revokeAutoConfirm) {
              for (let attempt = 0; attempt < 3; attempt += 1) {
                if (!isOwner() || currentVerified()?.bindId !== bindId) return;
                try {
                  await store.revokeAutoConfirm();
                  break;
                } catch {
                  if (attempt < 2) await Promise.resolve();
                }
              }
            }
          }
          if (isOwner() && currentVerified()?.bindId === bindId) {
            this.verifiedPendingBind = {
              passengerId,
              identityVersion: expectedVersion,
              bindId,
              record: nextRecord,
              ...(!wrote ? { pendingWriteFailed: true } : {}),
            };
          }
          if (!wrote) throw lastError;
        }),
      clear: (options) =>
        this.enqueuePendingBind(async () => {
          if (!isOwner()) return;
          const expectedBindId = options?.bindId;
          const matchesBind = () => {
            if (expectedBindId === undefined) return true;
            const current = currentVerified();
            return current !== null && current.bindId === expectedBindId;
          };
          if (!matchesBind()) return;
          let stored: NativePassengerPendingPaymentBind | null | undefined;
          try {
            stored = await retryStorageOp(() => store.read(), 2);
          } catch {
            stored = undefined;
          }
          if (!isOwner() || !matchesBind()) return;
          if (stored === null) {
            this.verifiedPendingBind = {
              passengerId,
              identityVersion: expectedVersion,
              bindId: null,
              record: null,
            };
            return;
          }
          if (stored !== undefined && stored.passengerId !== passengerId) {
            return;
          }
          if (stored === undefined && currentVerified()?.record == null) {
            throw new Error("pending_bind_owner_unverified");
          }
          let lastError: unknown;
          let cleared = false;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (!isOwner() || !matchesBind()) return;
            try {
              await store.clear();
              cleared = true;
              break;
            } catch (error) {
              lastError = error;
              if (attempt < 2) await Promise.resolve();
            }
          }
          if (!cleared && options?.allowInvalidate && store.invalidate) {
            if (!isOwner() || !matchesBind()) return;
            try {
              await retryStorageOp(() => store.invalidate!(), 2);
              cleared = true;
            } catch (error) {
              lastError = error;
            }
          }
          if (!cleared) throw lastError;
          if (isOwner() && matchesBind()) {
            this.verifiedPendingBind = {
              passengerId,
              identityVersion: expectedVersion,
              bindId: null,
              record: null,
            };
          }
        }),
    };
  }
  start(): Promise<void> {
    this.startFlight ??= this.restore();
    return this.startFlight;
  }
  private async restore() {
    const epoch = this.epoch;
    try {
      if (!(await this.session.snapshot())) {
        this.discardInitialRouteIntent();
        this.publish({ phase: "signed_out" });
        return;
      }
      const account = await readWithTimeout(this.passenger.getAccount());
      if (epoch !== this.epoch || this.disposed) return;
      if (account.status !== "active") {
        await this.sessionUnavailable(epoch);
        return;
      }
      const initialRoute: "home" | "payment" =
        (await this.consumeInitialRouteIntent()) ?? "home";
      if (epoch === this.epoch && !this.disposed)
        await this.activateSession(
          account,
          this.state.identityVersion,
          initialRoute,
        );
    } catch {
      if (epoch === this.epoch && !this.disposed)
        this.publish({
          phase: "unavailable",
          message: "暫時無法讀取帳號，請重試。",
        });
    }
  }
  async retryRestore() {
    this.publish({ phase: "restoring", message: "" });
    await this.restore();
  }
  async authenticate(
    account: PassengerAccount,
    expectedVersion = this.state.identityVersion,
  ) {
    this.discardInitialRouteIntent();
    await this.activateSession(account, expectedVersion, "home");
  }
  private async activateSession(
    account: PassengerAccount,
    expectedVersion: number,
    initialRoute: "home" | "payment",
  ) {
    if (this.disposed || expectedVersion !== this.state.identityVersion) return;
    if (!(await this.session.snapshot()))
      throw new PassengerApiError(401, "unauthorized", "登入狀態尚未保存。");
    if (this.disposed || expectedVersion !== this.state.identityVersion) return;
    const pushMessage = await this.beforeSessionEnd();
    if (this.disposed || expectedVersion !== this.state.identityVersion) return;
    const reconciled = await this.reconcilePendingPaymentBindOwner(
      account.drtsPassengerId,
      this.epoch,
    );
    if (this.disposed || expectedVersion !== this.state.identityVersion) return;
    const resolvedRoute: "home" | "payment" =
      initialRoute === "payment" && reconciled.status === "foreign_cleared"
        ? "home"
        : initialRoute;
    this.push = null;
    this.closeRide();
    ++this.epoch;
    this.sessionEndingEpoch = undefined;
    const nextVersion = this.state.identityVersion + 1;
    this.verifiedPendingBind =
      reconciled.status === "same"
        ? {
            passengerId: account.drtsPassengerId,
            identityVersion: nextVersion,
            bindId: `bind-${++this.pendingBindAttemptSeq}`,
            record: reconciled.record,
          }
        : reconciled.status === "none" ||
            reconciled.status === "foreign_cleared"
          ? {
              passengerId: account.drtsPassengerId,
              identityVersion: nextVersion,
              bindId: null,
              record: null,
            }
          : null;
    this.pendingLocalCleanup = null;
    this.replaceClients();
    this.publish({
      phase: "active",
      account,
      identityVersion: nextVersion,
      route: { kind: resolvedRoute },
      message: "",
      pushMessage,
      pushRideNotice: "",
      localCleanupPending: false,
      localCleanupBusy: false,
    });
    await this.startPush();
  }
  private async startPush() {
    const ports = this.options.notifications;
    if (
      !ports ||
      ports.status !== "ready" ||
      this.disposed ||
      this.state.phase !== "active"
    )
      return;
    if (!this.push) {
      const epoch = this.epoch;
      this.push = new NativePassengerPushLifecycle({
        ...ports,
        session: this.session,
        accountClient: new PassengerClient({
          baseUrl: this.options.baseUrl,
          fetchFn: createNativePassengerFetch({
            baseUrl: this.options.baseUrl,
            fetchFn: this.options.fetchFn,
            session: this.session,
          }),
        }),
        client: new NativePassengerPushClient({
          baseUrl: this.options.baseUrl,
          fetchFn: this.options.fetchFn,
        }),
        onOwnedRide: (ride) => {
          if (epoch !== this.epoch) return;
          const opening = this.openRide(ride);
          const navigation = this.navigationEpoch;
          void opening.catch(() => {
            if (epoch === this.epoch && navigation === this.navigationEpoch)
              this.publish({
                pushRideNotice: "通知行程尚未讀取，請至乘車紀錄重試。",
              });
          });
        },
        onResult: (result) => {
          if (epoch !== this.epoch) return;
          if (result.status === "click_unresolved") {
            this.publish({
              pushRideNotice: "通知行程尚未確認，請至乘車紀錄查看。",
            });
            return;
          }
          this.publish({ pushMessage: this.pushResultMessage(result.status) });
        },
        onNotificationError: () => {
          if (epoch === this.epoch)
            this.publish({
              pushRideNotice: "通知行程尚未確認，請至乘車紀錄查看。",
            });
        },
        onError: () => {
          if (epoch === this.epoch)
            this.publish({ pushMessage: "推播裝置設定尚未完成，請重試。" });
        },
      });
    }
    try {
      await this.push.start();
    } catch {
      this.publish({ pushMessage: "推播裝置設定尚未完成，請重試。" });
    }
  }
  private pushResultMessage(
    status: Exclude<NativePassengerPushResult["status"], "click_unresolved">,
  ): string {
    return {
      disabled: "推播尚未啟用，已略過此步驟。",
      provider_unavailable: "原生 FCM 服務尚未設定，已略過此外部步驟。",
      permission_required: "可選擇開啟行程通知。",
      session_required: "請登入後再設定通知。",
      stopped: "推播連線已停止。",
      registered: "推播裝置已登錄；實際送達仍依服務設定。",
      unregistered: "推播裝置已註銷。",
      unregister_unconfirmed: "推播裝置註銷尚未確認。",
      opened: "已讀取通知所屬行程。",
    }[status];
  }
  async requestNotifications() {
    try {
      await this.push?.requestNotifications();
    } catch {
      this.publish({ pushMessage: "推播裝置設定尚未完成，請重試。" });
    }
  }
  private async teardownPushBeforeSessionEnd(): Promise<string> {
    try {
      const result = await this.push?.beforeLogout();
      return result?.status === "unregister_unconfirmed"
        ? "推播裝置註銷尚未確認。"
        : "";
    } catch {
      return "推播裝置註銷尚未確認。";
    }
  }
  async beforeSessionEnd(): Promise<string> {
    this.sessionEndingEpoch = this.epoch;
    return this.teardownPushBeforeSessionEnd();
  }
  async sessionEndFailed() {
    if (this.sessionEndingEpoch === this.epoch) {
      this.sessionEndingEpoch = undefined;
    }
    await this.startPush();
  }
  updateAccount(account: PassengerAccount, expectedVersion: number) {
    if (
      expectedVersion === this.state.identityVersion &&
      this.state.phase === "active" &&
      account.drtsPassengerId === this.state.account?.drtsPassengerId
    )
      this.publish({ account });
  }
  async sessionUnavailable(expectedEpoch = this.epoch) {
    if (
      this.disposed ||
      expectedEpoch !== this.epoch ||
      this.state.phase === "signed_out"
    )
      return;
    this.sessionEndingEpoch = expectedEpoch;
    this.discardInitialRouteIntent();
    const previousPassengerId = this.state.account?.drtsPassengerId ?? null;
    const initialSnapshot = await this.session.snapshot();
    if (this.disposed || expectedEpoch !== this.epoch) return;
    const pushMessage = await this.beforeSessionEnd();
    if (this.disposed || expectedEpoch !== this.epoch) return;
    this.push = null;
    this.closeRide();
    this.verifiedPendingBind = null;
    const cleanupEpoch = ++this.epoch;
    let message = `登入已失效，請重新登入。${pushMessage}`;
    let pendingCleanup: NativePassengerRuntime["pendingLocalCleanup"] = null;
    try {
      const currentSnapshot = await this.session.snapshot();
      if (
        currentSnapshot &&
        (!initialSnapshot ||
          currentSnapshot.generation === initialSnapshot.generation)
      ) {
        try {
          await this.session.clear(currentSnapshot.generation);
        } catch (error) {
          if (!(error instanceof NativePassengerSessionChangedError)) {
            message = `登入已失效；本機登入資料尚未清除，請重新登入或重試清除。${pushMessage}`;
            pendingCleanup = {
              reason: "session_unavailable",
              expectedGeneration: currentSnapshot.generation,
              accountId: previousPassengerId,
              pushMessage,
            };
          }
        }
      }
    } catch {
      if (initialSnapshot) {
        message = `登入已失效；本機登入資料尚未清除，請重新登入或重試清除。${pushMessage}`;
        pendingCleanup = {
          reason: "session_unavailable",
          expectedGeneration: initialSnapshot.generation,
          accountId: previousPassengerId,
          pushMessage,
        };
      } else {
        message = `登入已失效；本機登入資料尚未清除，請重新登入或重試清除。${pushMessage}`;
      }
    }
    await this.clearPendingPaymentBind(previousPassengerId, cleanupEpoch);
    if (this.disposed || cleanupEpoch !== this.epoch) return;
    this.pendingLocalCleanup = pendingCleanup;
    this.replaceClients();
    this.publish({
      phase: "signed_out",
      route: { kind: "login" },
      account: null,
      identityVersion: this.state.identityVersion + 1,
      message,
      localCleanupPending: pendingCleanup !== null,
      localCleanupBusy: false,
    });
  }
  private async clearDeletedAccountPushRegistration(
    push: NativePassengerPushLifecycle | null,
    expectedOwnerId: string | null,
  ): Promise<boolean> {
    if (this.disposed || !expectedOwnerId) return false;
    try {
      const ports = this.options.notifications;
      if (push) {
        let preRead:
          | Awaited<ReturnType<NativePassengerPushRegistrationStore["read"]>>
          | undefined;
        if (ports && ports.status === "ready") {
          try {
            preRead = await ports.store.read();
          } catch {
            preRead = undefined;
          }
        }
        await retryStorageOp(
          () => push.clearAfterAccountDeleted(expectedOwnerId),
          3,
        );
        if (preRead !== undefined) {
          return preRead?.accountId === expectedOwnerId;
        }
        if (ports && ports.status === "ready") {
          try {
            return (await ports.store.read()) === null;
          } catch {
            return false;
          }
        }
        return false;
      }
      if (!ports || ports.status !== "ready") return false;
      const existing = await retryStorageOp(() => ports.store.read(), 3);
      if (this.disposed || existing?.accountId !== expectedOwnerId)
        return false;
      await retryStorageOp(() => ports.store.clear(), 3);
      return true;
    } catch {
      // Best-effort cleanup must not block post-deletion sign-out transition.
      return false;
    }
  }
  async deleteAccount(
    expectedVersion = this.state.identityVersion,
  ): Promise<void> {
    if (
      this.disposed ||
      this.state.phase !== "active" ||
      expectedVersion !== this.state.identityVersion
    )
      return;
    const epoch = this.epoch;
    const accountId = this.state.account?.drtsPassengerId ?? null;
    if (
      this.accountDeletionFlight &&
      this.accountDeletionFlight.identityVersion === expectedVersion &&
      this.accountDeletionFlight.epoch === epoch &&
      this.accountDeletionFlight.accountId === accountId
    ) {
      return this.accountDeletionFlight.promise;
    }
    const entry = {
      identityVersion: expectedVersion,
      epoch,
      accountId,
      promise: Promise.resolve(),
    };
    entry.promise = this.performAccountDeletion(expectedVersion).finally(() => {
      if (this.accountDeletionFlight === entry) {
        this.accountDeletionFlight = undefined;
      }
    });
    this.accountDeletionFlight = entry;
    return entry.promise;
  }
  private async performAccountDeletion(expectedVersion: number): Promise<void> {
    const expectedEpoch = this.epoch;
    const expectedAccountId = this.state.account?.drtsPassengerId ?? null;
    const capturedPush = this.push;
    const initialSnapshot = await this.session.snapshot();
    if (!initialSnapshot) {
      await this.sessionUnavailable(expectedEpoch);
      throw new PassengerApiError(
        401,
        "unauthorized",
        "登入已失效，請重新登入。",
      );
    }
    const expectedGeneration = initialSnapshot.generation;
    const pushMessage = await this.teardownPushBeforeSessionEnd();
    const beforeDelete = await this.session.snapshot();
    if (
      this.disposed ||
      expectedEpoch !== this.epoch ||
      !beforeDelete ||
      beforeDelete.generation !== expectedGeneration
    )
      return;

    const withBearer = (
      requestOptions: FetchOptions | undefined,
      accessToken: string,
    ): FetchOptions => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(
        requestOptions?.headers ?? {},
      )) {
        if (name.toLowerCase() !== "authorization") headers[name] = value;
      }
      return {
        ...requestOptions,
        headers: { ...headers, Authorization: `Bearer ${accessToken}` },
      };
    };

    const deletionFetch: FetchFn = async (url, requestOptions) => {
      const current = await this.session.snapshot();
      if (!current || current.generation !== expectedGeneration) {
        throw new NativePassengerSessionChangedError();
      }
      const response = await this.options.fetchFn(
        url,
        withBearer(requestOptions, current.tokens.accessToken),
      );
      if (response.status !== 401) {
        return response;
      }
      try {
        const refreshed = await this.session.refresh(current);
        const retryResponse = await this.options.fetchFn(
          url,
          withBearer(requestOptions, refreshed.accessToken),
        );
        if (retryResponse.status === 401 && expectedEpoch === this.epoch) {
          await this.sessionUnavailable(expectedEpoch);
        }
        return retryResponse;
      } catch (error) {
        if (
          expectedEpoch === this.epoch &&
          error instanceof PassengerApiError &&
          (error.status === 401 || error.code === "invalid_grant")
        ) {
          await this.sessionUnavailable(expectedEpoch);
        }
        throw error;
      }
    };

    const deletionClient = new PassengerClient({
      baseUrl: this.options.baseUrl,
      fetchFn: deletionFetch,
    });

    let deleteError: unknown;
    let confirmed = false;
    try {
      const result = await deletionClient.deleteAccount();
      if (!result.success) {
        deleteError = new Error("服務尚未確認帳號刪除，請重試。");
      } else {
        confirmed = true;
      }
    } catch (error) {
      deleteError = error;
    }

    if (!confirmed) {
      if (
        !this.disposed &&
        expectedEpoch === this.epoch &&
        this.state.phase === "active" &&
        this.sessionEndingEpoch !== expectedEpoch
      ) {
        await this.sessionEndFailed();
      }
      throw deleteError;
    }

    // Server confirmed deletion of expectedAccountId: clean up that account's
    // local push registration and pending bind regardless of epoch changes.
    const clearedPush = await this.clearDeletedAccountPushRegistration(
      capturedPush,
      expectedAccountId,
    );
    await this.clearPendingPaymentBind(expectedAccountId);

    let localCleared = false;
    let sessionChanged = false;
    try {
      await this.session.clear(expectedGeneration);
      localCleared = true;
    } catch (error) {
      if (error instanceof NativePassengerSessionChangedError) {
        sessionChanged = true;
      }
    }

    if (this.disposed) return;

    if (
      clearedPush &&
      expectedEpoch !== this.epoch &&
      this.state.phase === "active" &&
      this.push &&
      this.push !== capturedPush &&
      this.sessionEndingEpoch !== this.epoch &&
      this.accountDeletionFlight?.epoch !== this.epoch
    ) {
      await this.startPush();
    }

    const clearedMessage = `帳號已刪除，本機登入資料已清除。${pushMessage}`;
    const pendingMessage = `帳號已刪除；本機登入資料尚未清除，請重試清除。${pushMessage}`;

    if (
      expectedVersion !== this.state.identityVersion ||
      expectedEpoch !== this.epoch
    ) {
      if (
        this.state.phase === "signed_out" &&
        this.pendingLocalCleanup?.expectedGeneration === expectedGeneration
      ) {
        if (localCleared) {
          this.pendingLocalCleanup = null;
          this.publish({
            localCleanupPending: false,
            localCleanupBusy: false,
            message: clearedMessage,
          });
        } else if (!sessionChanged) {
          this.pendingLocalCleanup = {
            reason: "deleted",
            expectedGeneration,
            accountId: expectedAccountId,
            pushMessage,
          };
          this.publish({
            localCleanupPending: true,
            localCleanupBusy: false,
            message: pendingMessage,
          });
        }
      }
      return;
    }

    if (sessionChanged) return;

    if (localCleared) {
      await this.signedOut(
        { reason: "deleted", message: clearedMessage },
        expectedVersion,
      );
      return;
    }

    this.discardInitialRouteIntent();
    capturedPush?.stop();
    if (this.push === capturedPush) this.push = null;
    this.closeRide();
    this.verifiedPendingBind = null;
    ++this.epoch;
    this.replaceClients();
    this.pendingLocalCleanup = {
      reason: "deleted",
      expectedGeneration,
      accountId: expectedAccountId,
      pushMessage,
    };
    this.publish({
      phase: "signed_out",
      account: null,
      route: { kind: "login" },
      identityVersion: this.state.identityVersion + 1,
      message: pendingMessage,
      localCleanupPending: true,
      localCleanupBusy: false,
    });
  }
  async retryLocalCleanup(): Promise<void> {
    const pending = this.pendingLocalCleanup;
    if (this.disposed || !pending || this.state.localCleanupBusy) return;
    this.publish({ localCleanupBusy: true });
    if (pending.reason === "deleted" && pending.accountId) {
      await this.clearDeletedAccountPushRegistration(null, pending.accountId);
    }
    try {
      await this.session.clear(pending.expectedGeneration);
      if (this.disposed || this.pendingLocalCleanup !== pending) return;
      this.pendingLocalCleanup = null;
      const message =
        pending.reason === "deleted"
          ? `帳號已刪除，本機登入資料已清除。${pending.pushMessage}`
          : `登入已失效，請重新登入。${pending.pushMessage}`;
      this.publish({
        localCleanupPending: false,
        localCleanupBusy: false,
        message,
      });
    } catch (error) {
      if (this.disposed || this.pendingLocalCleanup !== pending) return;
      if (error instanceof NativePassengerSessionChangedError) {
        const current = await this.session.snapshot().catch(() => undefined);
        if (this.disposed || this.pendingLocalCleanup !== pending) return;
        this.pendingLocalCleanup = null;
        const message =
          current === null
            ? pending.reason === "deleted"
              ? `帳號已刪除，本機登入資料已清除。${pending.pushMessage}`
              : `登入已失效，請重新登入。${pending.pushMessage}`
            : pending.reason === "deleted"
              ? `帳號已刪除；本機登入資料已變更，未清除目前登入資料。${pending.pushMessage}`
              : `登入已失效；本機登入資料已變更，未清除目前登入資料。${pending.pushMessage}`;
        this.publish({
          localCleanupPending: false,
          localCleanupBusy: false,
          message,
        });
        return;
      }
      const message =
        pending.reason === "deleted"
          ? `帳號已刪除；本機登入資料尚未清除，請重試清除。${pending.pushMessage}`
          : `登入已失效；本機登入資料尚未清除，請重新登入或重試清除。${pending.pushMessage}`;
      this.publish({
        localCleanupPending: true,
        localCleanupBusy: false,
        message,
      });
    }
  }
  async signedOut(result: SignedOut, expectedVersion: number): Promise<void> {
    if (expectedVersion !== this.state.identityVersion || this.disposed) return;
    this.discardInitialRouteIntent();
    const push = this.push;
    push?.stop();
    this.push = null;
    this.closeRide();
    const previousPassengerId = this.state.account?.drtsPassengerId ?? null;
    this.verifiedPendingBind = null;
    this.pendingLocalCleanup = null;
    const cleanupEpoch = ++this.epoch;
    this.replaceClients();
    if (result.reason !== "deleted") {
      await this.clearPendingPaymentBind(previousPassengerId, cleanupEpoch);
    }
    if (this.disposed || cleanupEpoch !== this.epoch) return;
    this.publish({
      phase: "signed_out",
      account: null,
      route: { kind: "login" },
      identityVersion: this.state.identityVersion + 1,
      message: result.message,
      localCleanupPending: false,
      localCleanupBusy: false,
    });
  }
  navigate(kind: "home" | "history" | "payment" | "account") {
    if (this.state.phase !== "active") return;
    this.closeRide();
    this.publish({ route: { kind }, message: "", pushRideNotice: "" });
  }
  private closeRide() {
    ++this.manualRideRequestGeneration;
    ++this.navigationEpoch;
    ++this.rideRevision;
    this.stream?.stop();
    this.stream = null;
    this.downloads?.dispose();
    this.downloads = null;
    this.receiptMetadata = null;
    this.driverContact = null;
    this.publish({
      ride: null,
      presentation: null,
      connection: "disconnected",
      receiptMessage: "",
      cancelConfirmation: false,
    });
  }
  private presentation(ride: PassengerRideAuthorityView) {
    const presentation = mapNativePassengerRidePresentation(
      ride,
      ride.order.orderId,
      {
        nowMs: this.now(),
        connectionState: this.state.connection,
        receiptDownloads: this.receiptMetadata,
      },
    );
    // Capability is known only from the existing authorized downloads response.
    return {
      ...presentation,
      receiptFormats: presentation.receiptFormats.filter((format) =>
        format === "pdf"
          ? !!this.receiptMetadata?.pdfUrl
          : !!(
              this.receiptMetadata?.htmlUrl || this.receiptMetadata?.receiptUrl
            ),
      ),
    };
  }
  updateClock() {
    if (this.state.ride)
      this.publish({ presentation: this.presentation(this.state.ride) });
  }
  private async acceptRide(
    ride: PassengerRideAuthorityView,
    epoch: number,
    navigationEpoch: number,
  ) {
    if (
      epoch !== this.epoch ||
      navigationEpoch !== this.navigationEpoch ||
      this.state.route.kind !== "ride" ||
      this.state.route.orderId !== ride.order.orderId
    )
      return;
    const revision = ++this.rideRevision;
    this.receiptMetadata = null;
    this.publish({
      ride,
      presentation: this.presentation(ride),
      receiptMessage: "",
    });
    if (
      !ride.receipt ||
      !ride.actions.canReadReceipt ||
      ride.order.status === "cancelled"
    )
      return;
    try {
      const response = await this.fetch(
        `${this.options.baseUrl.replace(/\/+$/, "")}/api/passenger-app/rides/${encodeURIComponent(ride.order.orderId)}/receipt/downloads`,
        { method: "GET" },
      );
      const raw = await response.json();
      if (!response.ok)
        throw new PassengerApiError(
          response.status,
          "receipt_metadata_unavailable",
          "乘車證明下載資訊尚未確認。",
        );
      const data = raw?.data;
      const receiptUrl = data?.receipt_url ?? data?.receiptUrl;
      if (typeof receiptUrl !== "string")
        throw new Error("invalid_receipt_metadata");
      const htmlUrl = data.html_url ?? data.htmlUrl;
      const pdfUrl = data.pdf_url ?? data.pdfUrl;
      if (epoch !== this.epoch || revision !== this.rideRevision) return;
      this.receiptMetadata = {
        receiptUrl,
        ...(typeof htmlUrl === "string" ? { htmlUrl } : {}),
        ...(typeof pdfUrl === "string" ? { pdfUrl } : {}),
      };
      this.publish({ presentation: this.presentation(ride) });
    } catch {
      if (epoch === this.epoch && revision === this.rideRevision)
        this.publish({ receiptMessage: "乘車證明下載資訊尚未確認，請重試。" });
    }
  }
  async openRide(
    ride: PassengerRideAuthorityView,
    expectedVersion = this.state.identityVersion,
  ) {
    if (
      this.state.phase !== "active" ||
      expectedVersion !== this.state.identityVersion
    )
      return;
    this.closeRide();
    const epoch = this.epoch;
    const navigationEpoch = this.navigationEpoch;
    const live = () =>
      !this.disposed &&
      epoch === this.epoch &&
      navigationEpoch === this.navigationEpoch &&
      this.state.route.kind === "ride" &&
      this.state.route.orderId === ride.order.orderId;
    this.publish({
      route: { kind: "ride", orderId: ride.order.orderId },
      message: "",
      pushRideNotice: "",
    });
    if (this.options.receipts)
      this.downloads = new NativePassengerReceiptDownloads({
        baseUrl: this.options.baseUrl,
        client: this.passenger,
        fetchFn: this.fetch,
        session: this.session,
        binary: createNativePassengerBinaryTransport(() =>
          this.options.receipts!.createRequest(),
        ),
        files: this.options.receipts.files,
      });
    await this.acceptRide(ride, epoch, navigationEpoch);
    if (!live() || !this.options.events) return;
    this.stream = new NativePassengerRideStream({
      baseUrl: this.options.baseUrl,
      orderId: ride.order.orderId,
      session: this.session,
      client: this.passenger,
      createRequest: () => this.options.events!.createRequest(),
      appState: this.options.events.appState,
      onRide: (next) => {
        if (live()) void this.acceptRide(next, epoch, navigationEpoch);
      },
      onEvent: (event) => {
        if (live()) void this.acceptRide(event.data, epoch, navigationEpoch);
      },
      onConnection: (connection) => {
        if (live()) {
          this.publish({ connection });
          this.updateClock();
        }
      },
      onError: (error) => {
        if (!live()) return;
        if (error instanceof PassengerApiError && error.status === 401) {
          void this.sessionUnavailable(epoch);
          return;
        }
        this.publish({ message: "行程即時更新中斷，請重新讀取行程。" });
      },
    });
    await this.stream.start();
  }
  async openRideId(orderId: string) {
    const version = this.state.identityVersion;
    const navigationEpoch = this.navigationEpoch;
    const result = await this.passenger.getRide(orderId);
    if (navigationEpoch === this.navigationEpoch)
      await this.openRide(result.ride, version);
  }
  async retryRide() {
    if (this.state.route.kind !== "ride") return;
    if (this.stream) {
      await this.stream.reconnect();
      return;
    }
    const epoch = this.epoch;
    const navigationEpoch = this.navigationEpoch;
    const requestGeneration = ++this.manualRideRequestGeneration;
    const result = await this.passenger.getRide(this.state.route.orderId);
    if (requestGeneration !== this.manualRideRequestGeneration || this.stream)
      return;
    await this.acceptRide(result.ride, epoch, navigationEpoch);
  }
  requestCancel() {
    if (this.state.route.kind === "ride")
      this.publish({ cancelConfirmation: true });
  }
  dismissCancel() {
    this.publish({ cancelConfirmation: false });
  }
  async confirmCancel() {
    if (this.state.route.kind !== "ride") return;
    const id = this.state.route.orderId;
    const epoch = this.epoch;
    const result = await this.passenger.cancelRide(id, { rideId: id });
    if (!result.success) throw new Error("尚未確認取消結果，請重新讀取行程。");
    if (epoch === this.epoch) {
      this.publish({ cancelConfirmation: false });
      await this.retryRide();
    }
  }
  async submitRating(command: RatePassengerRideCommand) {
    if (this.state.route.kind !== "ride") return;
    const result = await this.passenger.rateRide(
      this.state.route.orderId,
      command,
    );
    if (!result.success) throw new Error("尚未確認評價結果，請重試。");
    try {
      await this.retryRide();
    } catch {
      this.publish({ message: "評價已送出；畫面尚未更新，請重新讀取行程。" });
    }
  }
  async downloadReceipt(format: "html" | "pdf") {
    if (this.state.route.kind !== "ride") return;
    if (!this.downloads) throw new Error("下載功能尚未提供，已略過此步驟。");
    const epoch = this.epoch;
    try {
      await this.downloads.download(this.state.route.orderId, format);
    } catch (error) {
      if (
        epoch === this.epoch &&
        error instanceof PassengerApiError &&
        error.status === 401
      )
        await this.sessionUnavailable(epoch);
      throw error;
    }
  }
  async contactDriver(): Promise<PassengerRideContactOption> {
    if (
      this.state.route.kind !== "ride" ||
      !this.state.ride?.actions.canContact
    )
      throw new Error("目前無法聯絡這筆行程的司機，請重新讀取行程。");
    const orderId = this.state.route.orderId;
    const epoch = this.epoch;
    const navigationEpoch = this.navigationEpoch;
    this.driverContact = null;
    const assignmentId = this.state.ride.assignment?.assignmentId ?? null;
    const assignmentVersion =
      this.state.ride.assignment?.assignmentVersion ?? null;
    const option = await this.passenger.contactRide(orderId);
    if (
      this.disposed ||
      epoch !== this.epoch ||
      navigationEpoch !== this.navigationEpoch ||
      this.state.route.kind !== "ride" ||
      this.state.route.orderId !== orderId ||
      (this.state.ride?.assignment?.assignmentId ?? null) !== assignmentId ||
      (this.state.ride?.assignment?.assignmentVersion ?? null) !==
        assignmentVersion
    )
      throw new Error("行程已變更，請重新確認聯絡資料。");
    this.driverContact = { orderId, assignmentId, assignmentVersion, option };
    return option;
  }
  async openDriverContact() {
    const contact = this.driverContact;
    if (
      !contact ||
      this.state.route.kind !== "ride" ||
      this.state.route.orderId !== contact.orderId ||
      !this.state.ride?.actions.canContact ||
      (this.state.ride.assignment?.assignmentId ?? null) !==
        contact.assignmentId ||
      (this.state.ride.assignment?.assignmentVersion ?? null) !==
        contact.assignmentVersion
    )
      throw new Error("請重新取得這筆行程的聯絡資料。");
    if (contact.option.mode === "unavailable" || !contact.option.contactUri)
      throw new Error("目前無法直接聯絡司機，請改聯絡客服協助。");
    if (!this.options.telephone)
      throw new Error("電話功能尚未提供，請改聯絡客服協助。");
    await this.options.telephone.open(contact.option.contactUri);
  }
  async contactSupport() {
    if (!this.options.telephone)
      throw new Error("電話功能尚未提供，請撥客服 02-2944-0985。");
    await this.options.telephone.open("tel:02-2944-0985");
  }
  openSupport(category: "service" | "lost_item") {
    if (this.state.route.kind !== "ride") return;
    const orderId = this.state.route.orderId;
    this.closeRide();
    this.publish({ route: { kind: "support", orderId, category } });
  }
  p5Actions(): NativeP5ScreenActions {
    return {
      retryAuthority: () => this.retryRide(),
      retryReceipt: () => this.retryRide(),
      requestCancel: async () => this.requestCancel(),
      submitRating: (command) => this.submitRating(command),
      downloadReceipt: ({ format }) => this.downloadReceipt(format),
      contactSupport: () => this.contactSupport(),
      contactDriver: () => this.contactDriver(),
      openDriverContact: () => this.openDriverContact(),
      openSupport: (category) => this.openSupport(category),
      openHistory: () => this.navigate("history"),
    };
  }
  dispose() {
    this.push?.stop();
    this.closeRide();
    this.verifiedPendingBind = null;
    this.pendingLocalCleanup = null;
    this.accountDeletionFlight = undefined;
    this.sessionEndingEpoch = undefined;
    this.disposed = true;
    ++this.epoch;
    this.listeners.clear();
  }
}
