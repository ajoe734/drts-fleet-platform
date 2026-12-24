import {
  TENANT_FORGOT_PASSWORD_PATH,
  TENANT_INVITE_PATH,
  TENANT_LOGIN_PATH,
  TENANT_RESET_PASSWORD_PATH,
} from "@/lib/auth/constants";

export const TENANT_PUBLIC_ENTRY_PAGE_PATHS = [
  TENANT_LOGIN_PATH,
  TENANT_INVITE_PATH,
  TENANT_FORGOT_PASSWORD_PATH,
  TENANT_RESET_PASSWORD_PATH,
] as const;

/**
 * Standalone public account-entry pages render without the signed-in
 * TenantShell chrome, sidebar navigation, or API health controls.
 *
 * Matches an exact entry path or nested subpath (`<path>/...`), never a
 * sibling prefix such as `/login-history` or `/reset-password-x`.
 */
export function isTenantPublicEntryPath(
  pathname: string | null | undefined,
): boolean {
  if (!pathname) {
    return false;
  }
  return TENANT_PUBLIC_ENTRY_PAGE_PATHS.some(
    (entryPath) =>
      pathname === entryPath || pathname.startsWith(`${entryPath}/`),
  );
}
