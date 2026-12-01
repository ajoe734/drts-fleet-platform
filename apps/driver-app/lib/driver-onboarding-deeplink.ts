export interface DeepLinkRegistrationParams {
  code: string;
  contact?: string;
}

/**
 * Extracts 6-digit onboarding parameters from `drts-driver://onboarding?code=...`.
 */
export function extractDeepLinkRegistrationParams(
  rawUrl: string,
): DeepLinkRegistrationParams | null {
  if (!rawUrl || typeof rawUrl !== "string") {
    return null;
  }

  try {
    const parsed = new URL(rawUrl.trim());
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    const isOnboardingDeepLink =
      protocol === "drts-driver:" &&
      (host === "onboarding" ||
        path === "/onboarding" ||
        path === "onboarding");
    if (!isOnboardingDeepLink) {
      return null;
    }

    const rawCode =
      parsed.searchParams.get("code") ??
      parsed.searchParams.get("registrationCode") ??
      "";
    const normalizedCode = rawCode.replace(/[^0-9]/g, "");
    if (!/^[0-9]{6}$/.test(normalizedCode)) {
      return null;
    }

    const rawContact =
      parsed.searchParams.get("contact") ??
      parsed.searchParams.get("phone") ??
      "";
    const normalizedContact = rawContact.replace(/[\s()-]/g, "");
    return {
      code: normalizedCode,
      ...(normalizedContact ? { contact: normalizedContact } : {}),
    };
  } catch {
    return null;
  }
}
