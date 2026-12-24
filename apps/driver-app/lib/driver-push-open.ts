import { DRIVER_OPS_INSTRUCTION_KINDS } from "@drts/contracts";

import {
  getDriverSessionEpoch,
  isDriverIdentityHydrated,
  isDriverIdentityProvisioned,
  subscribeDriverSessionEpoch,
} from "@/lib/api-client";

export type DriverPushOpenHref =
  | "/"
  | "/jobs"
  | "/platform-presence"
  | "/sos"
  | { pathname: "/trip"; params: { taskId: string } };

export interface DriverPushOpen {
  /** Call after each identity sync; a tap opens nothing before the first one. */
  identitySynced(): void;
  /** Opens a screen for a push that arrived in `session`, with a tap's rules. */
  open(href: DriverPushOpenHref, session: DriverPushSession): void;
  dispose(): void;
}

type OpenedMessage = { messageId?: string; data?: unknown };

/** A session epoch, `null` for nobody, `undefined` before the stored sign-in is read. */
export type DriverPushSession = number | null | undefined;

/** The API sends all of these with every driver push. */
const REQUIRED_FIELDS = [
  "event_id",
  "resource_type",
  "resource_id",
  "instruction_id",
  "event",
  "kind",
  "severity",
  "effective_at",
  "expires_at",
];
const OPTIONAL_FIELDS = ["platform_code", "task_id", "order_id"];

const PUSHED_INSTRUCTION_KINDS = new Set<unknown>(
  DRIVER_OPS_INSTRUCTION_KINDS.filter(
    (kind) => kind !== "none" && kind !== "sync_failed",
  ),
);

/** The trip screen puts the task id into request paths. */
const TASK_ID_PATTERN = /^[^\s/\\?#%]+$/;

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** The screen for a push payload, or `null` when the payload is not usable. */
export function resolveDriverPushOpenHref(
  data: unknown,
): DriverPushOpenHref | null {
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const fields = data as Record<string, unknown>;
  if (
    !REQUIRED_FIELDS.every((name) => isText(fields[name])) ||
    !OPTIONAL_FIELDS.every(
      (name) => fields[name] === undefined || isText(fields[name]),
    )
  ) {
    return null;
  }
  const { event, kind, task_id: taskId } = fields;
  if (taskId !== undefined && !TASK_ID_PATTERN.test(String(taskId))) {
    return null;
  }

  if (kind === "task_offered") {
    return event === "driver.task.offered.v1" && taskId ? "/jobs" : null;
  }
  if (kind === "sos_acknowledged") {
    return event === "driver.sos.acknowledged.v1" ? "/sos" : null;
  }
  if (
    !PUSHED_INSTRUCTION_KINDS.has(kind) ||
    event !== `driver.ops_instruction.${String(kind)}.v1`
  ) {
    return null;
  }
  if (taskId) {
    return { pathname: "/trip", params: { taskId: String(taskId) } };
  }
  return fields.platform_code ? "/platform-presence" : "/";
}

/** Follows who is signed in, so that a push is only used in its own session. */
export function followDriverPushSession(onChange?: () => void) {
  const signedInEpoch = () =>
    isDriverIdentityProvisioned() ? getDriverSessionEpoch() : null;
  let current: DriverPushSession =
    signedInEpoch() ?? (isDriverIdentityHydrated() ? null : undefined);
  let launch = current;
  const stop = subscribeDriverSessionEpoch(() => {
    current = signedInEpoch();
    if (launch === undefined) {
      launch = current;
    }
    onChange?.();
  });

  return {
    current: () => current,
    /** The session the app started with. */
    launch: () => launch,
    /** Whether the driver a push arrived for is still signed in. */
    isCurrent(arrivedIn: DriverPushSession) {
      const session = arrivedIn === undefined ? launch : arrivedIn;
      return typeof session === "number" && session === current;
    },
    stop,
  };
}

/**
 * Notifications already handled. Outlives the app root because Android keeps
 * the last tap and returns it again after it recreates the activity.
 */
const handledNotifications = new Set<string>();

/**
 * Opens the matching screen when the signed-in driver taps a push. A tap only
 * navigates, and only for the session that was signed in when it happened.
 */
export function startDriverPushOpen(options: {
  enabled: boolean;
  navigate: (href: DriverPushOpenHref) => void;
}): DriverPushOpen {
  if (!options.enabled) {
    return { identitySynced: () => {}, open: () => {}, dispose: () => {} };
  }

  let disposed = false;
  let identityConfirmed = false;
  let waitingTap: {
    href: DriverPushOpenHref;
    session: DriverPushSession;
  } | null = null;
  let removeTapListener: (() => void) | undefined;
  const session = followDriverPushSession();

  const openWaitingTap = () => {
    if (!identityConfirmed || !waitingTap) {
      return;
    }
    const tap = waitingTap;
    waitingTap = null;
    if (!session.isCurrent(tap.session)) {
      return;
    }
    try {
      options.navigate(tap.href);
    } catch {
      // The driver stays on the current screen.
    }
  };

  const open = (href: DriverPushOpenHref, arrivedIn: DriverPushSession) => {
    waitingTap = { href, session: arrivedIn };
    openWaitingTap();
  };

  const receiveTap = (
    message: OpenedMessage | null,
    tapSession: DriverPushSession,
  ) => {
    const href = message ? resolveDriverPushOpenHref(message.data) : null;
    if (disposed || !message || !href) {
      return;
    }
    const id =
      message.messageId ?? (message.data as { event_id: string }).event_id;
    if (handledNotifications.has(id)) {
      return;
    }
    handledNotifications.add(id);
    open(href, tapSession);
  };

  const listen = async () => {
    const sdk = await import("@react-native-firebase/messaging");
    if (disposed) {
      return;
    }
    const messaging = sdk.getMessaging();
    removeTapListener = sdk.onNotificationOpenedApp(messaging, (message) =>
      receiveTap(message, session.current()),
    );
    // This tap started the app, however late native reports it.
    receiveTap(await sdk.getInitialNotification(messaging), session.launch());
  };
  void listen().catch(() => {
    // Push is optional: the app works without opening taps.
  });

  return {
    identitySynced() {
      identityConfirmed = true;
      openWaitingTap();
    },
    open,
    dispose() {
      disposed = true;
      waitingTap = null;
      session.stop();
      removeTapListener?.();
    },
  };
}
