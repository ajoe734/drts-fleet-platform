import {
  followDriverPushSession,
  isText,
  resolveDriverPushOpenHref,
  type DriverPushOpenHref,
  type DriverPushSession,
} from "@/lib/driver-push-open";

/** Lowest to highest. */
const SEVERITIES = ["info", "warning", "critical"] as const;

export interface DriverPushNotice {
  title: string;
  body: string;
  severity: (typeof SEVERITIES)[number];
  /** Closes the notice and opens the screen a tap on the push would open. */
  view(): void;
  close(): void;
}

type ReceivedPush = {
  title: string;
  body: string;
  rank: number;
  expiresAtMs: number;
  href: DriverPushOpenHref;
  session: DriverPushSession;
};

type ForegroundMessage = {
  notification?: { title?: unknown; body?: unknown };
  data?: unknown;
};

/**
 * Both outlive the app root, which Android can recreate while the app runs: an
 * open notice comes back and a closed one stays closed. An event stays known
 * after a sign-out too, so its redelivery never reaches the next driver.
 */
const receivedEvents = new Set<string>();
/** Highest severity first, then newest first. The first one is on screen. */
let openPushes: ReceivedPush[] = [];

function readPush(
  message: ForegroundMessage | null | undefined,
  session: DriverPushSession,
): (ReceivedPush & { eventId: string }) | null {
  const href = resolveDriverPushOpenHref(message?.data);
  const { title, body } = message?.notification ?? {};
  if (!href || !isText(title) || !isText(body)) {
    return null;
  }
  const data = message?.data as {
    event_id: string;
    severity: string;
    expires_at: string;
  };
  const rank = SEVERITIES.findIndex((severity) => severity === data.severity);
  if (rank < 0) {
    return null;
  }
  return {
    eventId: data.event_id,
    title,
    body,
    rank,
    expiresAtMs: Date.parse(data.expires_at),
    href,
    session,
  };
}

/**
 * Reports the push to show while the driver is using the app, where the phone
 * shows no notification itself. A push changes nothing else: screens keep
 * reading tasks and instructions from the API.
 */
export function startDriverPushForeground(options: {
  enabled: boolean;
  open: (href: DriverPushOpenHref, session: DriverPushSession) => void;
  onNoticeChange: (notice: DriverPushNotice | null) => void;
}): { dispose(): void } {
  if (!options.enabled) {
    return { dispose: () => {} };
  }

  let disposed = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let removeListener: (() => void) | undefined;

  const update = () => {
    clearTimeout(expiryTimer);
    const now = Date.now();
    // A push can arrive before the stored sign-in is read. It waits for that.
    const signInKnown = session.current() !== undefined;
    openPushes = openPushes.filter(
      (push) =>
        push.expiresAtMs > now &&
        (!signInKnown || session.isCurrent(push.session)),
    );
    const push = signInKnown ? openPushes[0] : undefined;
    if (!push) {
      options.onNoticeChange(null);
      return;
    }
    expiryTimer = setTimeout(update, push.expiresAtMs - now);
    options.onNoticeChange({
      title: push.title,
      body: push.body,
      severity: SEVERITIES[push.rank]!,
      view: () => {
        if (remove(push)) {
          options.open(push.href, push.session);
        }
      },
      close: () => void remove(push),
    });
  };

  const remove = (push: ReceivedPush) => {
    if (disposed || !openPushes.includes(push)) {
      return false;
    }
    openPushes = openPushes.filter((other) => other !== push);
    update();
    return true;
  };

  const session = followDriverPushSession(update);
  update();

  const listen = async () => {
    const sdk = await import("@react-native-firebase/messaging");
    if (disposed) {
      return;
    }
    removeListener = sdk.onMessage(sdk.getMessaging(), (message) => {
      const push = readPush(message, session.current());
      if (!push || receivedEvents.has(push.eventId)) {
        return;
      }
      receivedEvents.add(push.eventId);
      openPushes = [push, ...openPushes].sort((a, b) => b.rank - a.rank);
      update();
    });
  };
  void listen().catch(() => {
    // Push is optional: the app works without foreground notices.
  });

  return {
    dispose() {
      disposed = true;
      clearTimeout(expiryTimer);
      session.stop();
      removeListener?.();
    },
  };
}
