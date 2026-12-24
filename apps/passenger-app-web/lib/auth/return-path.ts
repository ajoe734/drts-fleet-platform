const AUTH_RETURN_PATHS = {
  account: "/account",
} as const;

export type AuthReturnTarget = keyof typeof AUTH_RETURN_PATHS;
export const DEFAULT_AUTH_RETURN_PATH = "/";
export const AUTH_RETURN_PARAM = "returnTo";
const AUTH_RETURN_STORAGE_KEY = "pax.auth.return_to";

type SearchParamReader = {
  get(name: string): string | null;
};

export function parseAuthReturnTarget(
  value: string | null | undefined,
): AuthReturnTarget | null {
  if (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(AUTH_RETURN_PATHS, value)
  ) {
    return value as AuthReturnTarget;
  }
  return null;
}

export function resolveAuthReturnPath(
  target: string | null | undefined,
): string {
  const parsed = parseAuthReturnTarget(target);
  return parsed ? AUTH_RETURN_PATHS[parsed] : DEFAULT_AUTH_RETURN_PATH;
}

export function loginPath(target?: AuthReturnTarget): string {
  const parsed = parseAuthReturnTarget(target);
  return parsed ? `/login?${AUTH_RETURN_PARAM}=${parsed}` : "/login";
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
