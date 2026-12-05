const ACTIVATION_URL = "https://api.smarttransport.tw/driver-activate";
const ACTIVATION_ROUTE = "/driver-activate";

const ACTIVATION_FRAGMENT_PATTERN = /^#token=([A-Za-z0-9_-]{32,128})$/;

let pendingToken: string | null = null;
const listeners = new Set<() => void>();

export function routeDriverActivationLink(path: string): string {
  if (
    path !== ACTIVATION_URL &&
    !path.startsWith(ACTIVATION_URL + "#") &&
    !path.startsWith(ACTIVATION_URL + "?")
  ) {
    return path;
  }

  // Only the exact verified HTTPS URL can carry a proof. Keep it out of
  // router state and discard it from memory as soon as redemption starts.
  const fragment = path.slice(ACTIVATION_URL.length);
  pendingToken = ACTIVATION_FRAGMENT_PATTERN.exec(fragment)?.[1] ?? null;
  for (const listener of listeners) {
    listener();
  }

  return ACTIVATION_ROUTE;
}

export function takeDriverActivationToken(): string | null {
  const token = pendingToken;
  pendingToken = null;
  if (
    token ||
    process.env.EXPO_PUBLIC_REVIEW_DEMO !== "true" ||
    typeof window === "undefined" ||
    !window.location
  ) {
    return token;
  }

  // Expo's native-intent hook does not run in the browser.
  const { pathname, search, hash } = window.location;
  const reviewPath = process.env.EXPO_PUBLIC_REVIEW_BASE_PATH === "/review-driver"
    ? "/review-driver/driver-activate"
    : ACTIVATION_ROUTE;
  if (pathname !== reviewPath || !hash) return null;
  window.history.replaceState(window.history.state, "", pathname + search);
  return ACTIVATION_FRAGMENT_PATTERN.exec(hash)?.[1] ?? null;
}

export function subscribeToDriverActivation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
