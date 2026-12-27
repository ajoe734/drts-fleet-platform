// Return targets are identifiers, never caller-provided URLs. Match the same
// order UUID shape as PassengerBookingService.assertRideOwner.
const RIDE_TARGET =
  /^(ride|receipt):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export type AuthReturnTarget =
  | "account"
  | "rides"
  | `ride:${string}`
  | `receipt:${string}`;
export const DEFAULT_AUTH_RETURN_PATH = "/";
export const AUTH_RETURN_PARAM = "returnTo";
const AUTH_RETURN_STORAGE_KEY = "pax.auth.return_to";

type SearchParamReader = {
  get(name: string): string | null;
};

export function parseAuthReturnTarget(
  value: string | null | undefined,
): AuthReturnTarget | null {
  if (value === "account" || value === "rides") return value;
  if (typeof value === "string" && RIDE_TARGET.test(value)) {
    return value as AuthReturnTarget;
  }
  return null;
}

export function resolveAuthReturnPath(
  target: string | null | undefined,
): string {
  const parsed = parseAuthReturnTarget(target);
  if (!parsed) return DEFAULT_AUTH_RETURN_PATH;
  if (parsed === "account" || parsed === "rides") return `/${parsed}`;
  const [kind, id] = parsed.split(":");
  return `/rides/${id}${kind === "receipt" ? "/receipt" : ""}`;
}

export function loginPath(target?: AuthReturnTarget): string {
  const parsed = parseAuthReturnTarget(target);
  return parsed
    ? `/login?${AUTH_RETURN_PARAM}=${encodeURIComponent(parsed)}`
    : "/login";
}

export function readAuthReturnTarget(
  search: SearchParamReader | null | undefined,
): AuthReturnTarget | null {
  return parseAuthReturnTarget(search?.get(AUTH_RETURN_PARAM));
}

export function saveAuthReturnTarget(target: AuthReturnTarget | null): void {
  try {
    const parsed = parseAuthReturnTarget(target);
    if (parsed) {
      sessionStorage.setItem(AUTH_RETURN_STORAGE_KEY, parsed);
    } else {
      sessionStorage.removeItem(AUTH_RETURN_STORAGE_KEY);
    }
  } catch {
    /* Return path falls back to home if storage is unavailable. */
  }
}

export function clearAuthReturnTarget(): void {
  try {
    sessionStorage.removeItem(AUTH_RETURN_STORAGE_KEY);
  } catch {
    /* Ignore storage access errors; default return path remains home. */
  }
}

function takeStoredAuthReturnTarget(): AuthReturnTarget | null {
  try {
    const raw = sessionStorage.getItem(AUTH_RETURN_STORAGE_KEY);
    sessionStorage.removeItem(AUTH_RETURN_STORAGE_KEY);
    return parseAuthReturnTarget(raw);
  } catch {
    return null;
  }
}

/**
 * Shared post-login destination resolver for login and OAuth callback pages.
 * Always clears any stored OAuth return target once consumed.
 * When `search` is passed (including `null`), resolution is strictly bound to
 * the current query so stale storage never leaks into an ordinary login.
 */
export function consumeAuthReturnPath(
  search?: SearchParamReader | null,
): string {
  const stored = takeStoredAuthReturnTarget();
  if (search !== undefined) {
    return resolveAuthReturnPath(readAuthReturnTarget(search));
  }
  return resolveAuthReturnPath(stored);
}
