import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import * as Linking from "expo-linking";
import { AppState } from "react-native";
import { uuid } from "expo-modules-core";
import type { NativePassengerRuntimeOptions } from "../native-passenger-runtime";
import type {
  NativePassengerSessionStore,
  NativePassengerReceiptFilePort,
  NativePassengerStreamRequest,
  NativePassengerBinaryRequest,
  NativePassengerAppStatePort,
} from "@drts/passenger-client";
import type { PassengerOAuthBrowserPort } from "../../components/auth/passenger-login-screen";
import type { NativePaymentBrowserAvailability } from "../../components/payment/native-payment-methods-screen";

type RawRequest = Pick<
  XMLHttpRequest,
  | "readyState"
  | "status"
  | "responseText"
  | "response"
  | "responseType"
  | "onreadystatechange"
  | "onprogress"
  | "onload"
  | "onerror"
  | "onabort"
  | "open"
  | "setRequestHeader"
  | "getResponseHeader"
  | "send"
  | "abort"
>;
export interface NativePassengerExpoModules {
  secureStore: Pick<
    typeof SecureStore,
    "getItemAsync" | "setItemAsync" | "deleteItemAsync"
  >;
  browser: Pick<typeof WebBrowser, "openAuthSessionAsync">;
  linking: Pick<typeof Linking, "openURL" | "getLinkingURL">;
  appState: Pick<typeof AppState, "currentState" | "addEventListener">;
  uuid: Pick<typeof uuid, "v4">;
  fetch: typeof globalThis.fetch;
  createRequest(): RawRequest;
}

/** Exact installed SecureStore15 async API; one awaited key stores the pair together. */
export function createNativePassengerSecureStore(
  store: NativePassengerExpoModules["secureStore"],
  key = "drts.passenger.session.v1",
): NativePassengerSessionStore {
  return {
    async read() {
      const value = await store.getItemAsync(key);
      if (value === null) return null;
      try {
        const data: unknown = JSON.parse(value);
        if (!data || typeof data !== "object") return null;
        const pair = data as { accessToken?: unknown; refreshToken?: unknown };
        return typeof pair.accessToken === "string" &&
          pair.accessToken.length > 0 &&
          typeof pair.refreshToken === "string" &&
          pair.refreshToken.length > 0
          ? { accessToken: pair.accessToken, refreshToken: pair.refreshToken }
          : null;
      } catch {
        return null;
      }
    },
    async write(pair) {
      await store.setItemAsync(
        key,
        JSON.stringify({
          accessToken: pair.accessToken,
          refreshToken: pair.refreshToken,
        }),
      );
    },
    async clear() {
      await store.deleteItemAsync(key);
    },
  };
}

/** API owns PKCE/state/transaction; native browser only returns its callback URL. */
export function createNativePassengerOAuthBrowser(
  browser: NativePassengerExpoModules["browser"],
): PassengerOAuthBrowserPort {
  return {
    async openAuthSession(authUrl, redirectUri) {
      const result = await browser.openAuthSessionAsync(authUrl, redirectUri);
      if (result.type === "success")
        return { type: "success", url: result.url };
      if (result.type === "cancel" || result.type === "dismiss")
        return { type: result.type };
      throw new Error("oauth_browser_result_unconfirmed");
    },
  };
}

export const NATIVE_PASSENGER_PAYMENT_RETURN_URI =
  "drtspassenger://payment-methods/return";

export function isNativePassengerPaymentReturnUri(
  url: string | null | undefined,
): boolean {
  return (
    typeof url === "string" &&
    url.split(/[?#]/, 1)[0] === NATIVE_PASSENGER_PAYMENT_RETURN_URI
  );
}

/** Tells a new payment return link from one the App has already used. */
export interface NativePassengerPaymentReturns {
  /** True once for each return; it only says where to go, never the result. */
  take(): Promise<boolean>;
  /** Call before opening a 3DS page: the next return is a new one. */
  expectNext(): Promise<void>;
}

/**
 * Reads the last link the App received. `getInitialURL` misses a link that
 * Android hands to an App whose process it had ended: React Native drops links
 * that arrive before it is ready, and still reports how the App first opened.
 *
 * Android also hands the App its old link again when the passenger opens it from
 * the recent apps, and nothing in the link tells the two apart. So a used link is
 * remembered, and counts again only after the App has opened another 3DS page.
 */
export function createNativePassengerPaymentReturns(
  linking: Pick<NativePassengerExpoModules["linking"], "getLinkingURL">,
  store: NativePassengerExpoModules["secureStore"],
  key = "drts.passenger.payment.return.v1",
): NativePassengerPaymentReturns {
  return {
    async take() {
      let url: string | null;
      try {
        url = linking.getLinkingURL();
      } catch {
        return false;
      }
      if (!isNativePassengerPaymentReturnUri(url)) return false;
      const used = JSON.stringify({ kind: "payment_return_used", url });
      if ((await store.getItemAsync(key).catch(() => null)) === used)
        return false;
      await store.setItemAsync(key, used).catch(() => {});
      return true;
    },
    async expectNext() {
      await store.deleteItemAsync(key).catch(() => {});
    },
  };
}

/** One-shot route intent for an App that a payment return link has opened. */
export function createNativePassengerInitialRouteIntent(
  returns: NativePassengerPaymentReturns,
): () => Promise<"payment" | null> {
  let consumed = false;
  return async () => {
    if (consumed) return null;
    consumed = true;
    return (await returns.take()) ? "payment" : null;
  };
}

export interface NativePassengerPendingPaymentBind {
  passengerId: string;
  beforeIds: string[];
  expectedId?: string;
  manualConfirmOnly?: boolean;
}

export interface NativePassengerPendingPaymentBindStore {
  read(): Promise<NativePassengerPendingPaymentBind | null>;
  write(record: NativePassengerPendingPaymentBind): Promise<void>;
  clear(): Promise<void>;
  invalidate?(): Promise<void>;
  revokeAutoConfirm?(): Promise<void>;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sameStringArray(value: unknown, expected: string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    value.every((item, index) => item === expected[index])
  );
}

/** Minimal owner-scoped pending-bind store; never stores card data, credentials, or URLs. */
export function createNativePassengerPendingPaymentBindStore(
  store: NativePassengerExpoModules["secureStore"],
  key = "drts.passenger.payment.pending.v1",
): NativePassengerPendingPaymentBindStore {
  const autoConfirmKey = `${key}.auto`;
  return {
    async read() {
      const value = await store.getItemAsync(key);
      if (value === null) return null;
      try {
        const data: unknown = JSON.parse(value);
        if (!data || typeof data !== "object" || Array.isArray(data))
          return null;
        const record = data as {
          kind?: unknown;
          passengerId?: unknown;
          beforeIds?: unknown;
          expectedId?: unknown;
          manualConfirmOnly?: unknown;
        };
        if (
          record.kind !== "payment_bind_pending" ||
          !nonEmptyString(record.passengerId) ||
          !Array.isArray(record.beforeIds) ||
          !record.beforeIds.every((id) => nonEmptyString(id))
        )
          return null;
        if (
          record.expectedId !== undefined &&
          !nonEmptyString(record.expectedId)
        )
          return null;
        if (
          record.manualConfirmOnly !== undefined &&
          typeof record.manualConfirmOnly !== "boolean"
        )
          return null;
        const parsed: NativePassengerPendingPaymentBind = {
          passengerId: record.passengerId,
          beforeIds: [...record.beforeIds],
          ...(record.expectedId !== undefined
            ? { expectedId: record.expectedId }
            : {}),
          ...(record.manualConfirmOnly === true &&
          record.expectedId === undefined
            ? { manualConfirmOnly: true }
            : {}),
        };
        if (
          parsed.expectedId !== undefined ||
          parsed.manualConfirmOnly === true
        ) {
          return parsed;
        }
        try {
          const markerRaw = await store.getItemAsync(autoConfirmKey);
          if (markerRaw !== null) {
            const marker: unknown = JSON.parse(markerRaw);
            if (
              marker &&
              typeof marker === "object" &&
              !Array.isArray(marker)
            ) {
              const autoRecord = marker as {
                kind?: unknown;
                passengerId?: unknown;
                beforeIds?: unknown;
              };
              if (
                autoRecord.kind === "payment_bind_auto_confirm" &&
                autoRecord.passengerId === parsed.passengerId &&
                sameStringArray(autoRecord.beforeIds, parsed.beforeIds)
              ) {
                return parsed;
              }
            }
          }
        } catch {
          // Fail closed to manualConfirmOnly if the auto-confirm marker cannot be verified.
        }
        return {
          ...parsed,
          manualConfirmOnly: true,
        };
      } catch {
        return null;
      }
    },
    async write(record) {
      if (!nonEmptyString(record.passengerId))
        throw new Error("invalid_pending_payment_bind_owner");
      const beforeIds = record.beforeIds.filter((id) => nonEmptyString(id));
      const expectedId = nonEmptyString(record.expectedId)
        ? record.expectedId
        : undefined;
      const manualConfirmOnly =
        expectedId === undefined && record.manualConfirmOnly === true;
      const payload = {
        kind: "payment_bind_pending" as const,
        passengerId: record.passengerId,
        beforeIds,
        ...(expectedId !== undefined
          ? { expectedId }
          : manualConfirmOnly
            ? { manualConfirmOnly: true }
            : {}),
      };
      if (expectedId === undefined && !manualConfirmOnly) {
        await store.setItemAsync(
          autoConfirmKey,
          JSON.stringify({
            kind: "payment_bind_auto_confirm",
            passengerId: record.passengerId,
            beforeIds,
          }),
        );
        try {
          await store.setItemAsync(key, JSON.stringify(payload));
        } catch (error) {
          await store.deleteItemAsync(autoConfirmKey).catch(() => {});
          throw error;
        }
        return;
      }
      await store.setItemAsync(key, JSON.stringify(payload));
      await store.deleteItemAsync(autoConfirmKey).catch(() => {});
    },
    async clear() {
      await store.deleteItemAsync(key);
      await store.deleteItemAsync(autoConfirmKey).catch(() => {});
    },
    async invalidate() {
      await store.setItemAsync(
        key,
        JSON.stringify({ kind: "payment_bind_cleared" }),
      );
      await store.deleteItemAsync(autoConfirmKey).catch(() => {});
    },
    async revokeAutoConfirm() {
      await store.deleteItemAsync(autoConfirmKey);
    },
  };
}

/** Native browser return is only a prompt for the SDK's server readback. */
export function createNativePassengerPaymentBrowser(
  browser: NativePassengerExpoModules["browser"],
  returns?: NativePassengerPaymentReturns,
): NativePaymentBrowserAvailability {
  return {
    status: "ready",
    kind: "hosted",
    port: {
      async openAction(url) {
        await returns?.expectNext();
        const result = await browser
          .openAuthSessionAsync(url, NATIVE_PASSENGER_PAYMENT_RETURN_URI)
          // This App is still running, so it keeps no link for a later start.
          .finally(() => returns?.take());
        if (result.type === "success") {
          if (
            typeof result.url === "string" &&
            !isNativePassengerPaymentReturnUri(result.url)
          )
            throw new Error("payment_browser_result_unconfirmed");
          return { type: "returned" };
        }
        if (result.type === "cancel" || result.type === "dismiss")
          return { type: "cancelled" };
        throw new Error("payment_browser_result_unconfirmed");
      },
    },
  };
}

export function createNativePassengerExpoAppState(
  appState: NativePassengerExpoModules["appState"],
): NativePassengerAppStatePort {
  return {
    currentState: () => appState.currentState ?? "unknown",
    subscribe(listener) {
      const subscription = appState.addEventListener("change", listener);
      return () => subscription.remove();
    },
  };
}

/** Callback bridges preserve RN's event signatures and detach actual native handlers. */
export function createNativePassengerStreamRequest(
  raw: RawRequest,
): NativePassengerStreamRequest {
  const listeners: Record<
    "onreadystatechange" | "onprogress" | "onload" | "onerror" | "onabort",
    (() => void) | null
  > = {
    onreadystatechange: null,
    onprogress: null,
    onload: null,
    onerror: null,
    onabort: null,
  };
  const request = {
    get readyState() {
      return raw.readyState;
    },
    get status() {
      return raw.status;
    },
    get responseText() {
      return raw.responseText;
    },
    open(method: string, url: string, async: boolean) {
      raw.open(method, url, async);
    },
    setRequestHeader(name: string, value: string) {
      raw.setRequestHeader(name, value);
    },
    getResponseHeader(name: string) {
      return raw.getResponseHeader(name);
    },
    send() {
      raw.send();
    },
    abort() {
      raw.abort();
    },
  };
  for (const name of Object.keys(listeners) as Array<keyof typeof listeners>) {
    Object.defineProperty(request, name, {
      enumerable: true,
      get: () => listeners[name],
      set: (listener: (() => void) | null) => {
        listeners[name] = listener;
        raw[name] = listener ? () => listener() : null;
      },
    });
  }
  return request as NativePassengerStreamRequest;
}
export function createNativePassengerBinaryRequest(
  raw: RawRequest,
): NativePassengerBinaryRequest {
  const stream = createNativePassengerStreamRequest(raw);
  return {
    get status() {
      return raw.status;
    },
    get response() {
      return raw.response;
    },
    get responseType() {
      return raw.responseType;
    },
    set responseType(value: string) {
      raw.responseType = value as XMLHttpRequestResponseType;
    },
    get onload() {
      return stream.onload;
    },
    set onload(value) {
      stream.onload = value;
    },
    get onerror() {
      return stream.onerror;
    },
    set onerror(value) {
      stream.onerror = value;
    },
    get onabort() {
      return stream.onabort;
    },
    set onabort(value) {
      stream.onabort = value;
    },
    open: (method, url, async) => stream.open(method, url, async),
    setRequestHeader: (name, value) => stream.setRequestHeader(name, value),
    getResponseHeader: (name) => stream.getResponseHeader(name),
    send: () => stream.send(),
    abort: () => stream.abort(),
  };
}

export interface NativePassengerExpoFileSystem {
  Paths: { readonly cache: { readonly uri: string } };
  File: new (...uris: string[]) => {
    readonly uri: string;
    create(options?: {
      overwrite?: boolean;
      intermediates?: boolean;
    }): void | Promise<void>;
    write(bytes: Uint8Array): void | Promise<void>;
    delete(): void | Promise<void>;
  };
}
export type NativePassengerReceiptFiles =
  | { status: "unavailable"; reason: string }
  | { status: "ready"; port: NativePassengerReceiptFilePort };
/** FileSystem19 File.write accepts actual Uint8Array; opener is explicitly external. */
export function createNativePassengerExpoReceiptFiles(options: {
  fileSystem?: NativePassengerExpoFileSystem;
  openSavedFile?: (uri: string, contentType: string) => Promise<void>;
  newFileId(): string;
}): NativePassengerReceiptFiles {
  if (!options.fileSystem || !options.openSavedFile)
    return {
      status: "unavailable",
      reason: "receipt_file_opening_unavailable",
    };
  const files = options.fileSystem,
    open = options.openSavedFile;
  return {
    status: "ready",
    port: {
      async write(input) {
        const file = new files.File(
          files.Paths.cache.uri,
          `${options.newFileId()}-${input.fileName}`,
        );
        await file.create({ overwrite: true, intermediates: true });
        await file.write(input.bytes);
        return file.uri;
      },
      async remove(uri) {
        await new files.File(uri).delete();
      },
      async open(uri, contentType) {
        await open(uri, contentType);
      },
    },
  };
}

export type NativePassengerPlatformPorts = Omit<
  NativePassengerRuntimeOptions,
  "baseUrl" | "mode" | "callbackUri"
> & {
  receiptFiles: NativePassengerReceiptFiles;
  shareWeb: {
    status: "ready" | "unavailable";
    message?: string;
    openSharedRide(
      token: string,
      kind?: "ride" | "receipt",
    ): Promise<{ status: "opened" | "skipped"; message?: string }>;
  };
};
/** Defaults use installed Expo/RN modules; tests inject only the platform boundary. */
export function createNativePassengerPlatformPorts(input: {
  baseUrl: string;
  callbackUri: string;
  modules?: NativePassengerExpoModules;
  sessionKey?: string;
  pendingPaymentBindKey?: string;
  shareWebOrigin?: string;
  fileSystem?: NativePassengerExpoFileSystem;
  openSavedFile?: (uri: string, contentType: string) => Promise<void>;
  notifications?: NativePassengerRuntimeOptions["notifications"];
}): NativePassengerPlatformPorts {
  const modules = input.modules ?? {
    secureStore: SecureStore,
    browser: WebBrowser,
    linking: Linking,
    appState: AppState,
    uuid,
    fetch: globalThis.fetch,
    createRequest: () => new XMLHttpRequest(),
  };
  const newRequestId = () => modules.uuid.v4();
  const receiptFiles = createNativePassengerExpoReceiptFiles({
    newFileId: newRequestId,
    ...(input.fileSystem ? { fileSystem: input.fileSystem } : {}),
    ...(input.openSavedFile ? { openSavedFile: input.openSavedFile } : {}),
  });
  const returns = createNativePassengerPaymentReturns(
    modules.linking,
    modules.secureStore,
  );
  const sessionStore = createNativePassengerSecureStore(
    modules.secureStore,
    input.sessionKey,
  );
  const shareOrigin = input.shareWebOrigin?.replace(/\/+$/, "");
  const skipped = "分享網址尚未設定，已略過開啟步驟。";
  return {
    fetchFn: (url, options) => modules.fetch(url, options),
    store: {
      ...sessionStore,
      // Without a session the App opens sign-in and asks for no route, so the
      // link ends here instead of waiting for the passenger to sign in.
      async read() {
        const pair = await sessionStore.read();
        if (!pair) await returns.take();
        return pair;
      },
      async clear() {
        await sessionStore.clear();
        await returns.take();
      },
    },
    browser: {
      status: "ready",
      port: createNativePassengerOAuthBrowser(modules.browser),
    },
    newRequestId,
    now: Date.now,
    events: {
      createRequest: () =>
        createNativePassengerStreamRequest(modules.createRequest()),
      appState: createNativePassengerExpoAppState(modules.appState),
    },
    ...(receiptFiles.status === "ready"
      ? {
          receipts: {
            createRequest: () =>
              createNativePassengerBinaryRequest(modules.createRequest()),
            files: receiptFiles.port,
          },
        }
      : {}),
    receiptFiles,
    telephone: {
      async open(uri) {
        await modules.linking.openURL(uri);
      },
    },
    shareWeb: {
      status: shareOrigin ? "ready" : "unavailable",
      ...(!shareOrigin ? { message: skipped } : {}),
      async openSharedRide(token, kind = "ride") {
        if (!shareOrigin) return { status: "skipped", message: skipped };
        await modules.linking.openURL(
          `${shareOrigin}/r/${encodeURIComponent(token)}${kind === "receipt" ? "/receipt" : ""}`,
        );
        return { status: "opened" };
      },
    },
    paymentFields: { status: "unavailable" },
    paymentBrowser: createNativePassengerPaymentBrowser(
      modules.browser,
      returns,
    ),
    consumeInitialRouteIntent: createNativePassengerInitialRouteIntent(returns),
    pendingPaymentBindStore: createNativePassengerPendingPaymentBindStore(
      modules.secureStore,
      input.pendingPaymentBindKey,
    ),
    bookingMap: { status: "unavailable" },
    notifications: input.notifications ?? { status: "disabled" },
  };
}
