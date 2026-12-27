import {
  GOOGLE_OIDC_ENDPOINTS,
  GOOGLE_OIDC_ISSUER,
  LINE_OIDC_ENDPOINTS,
  LINE_OIDC_ISSUER,
  type OidcVerifyOverrides,
} from "../../auth/oidc-id-token-verifier";
import type { OAuthProvider } from "./oauth-transaction.port";
import {
  FACEBOOK_AUTHORIZATION_ENDPOINT,
  FACEBOOK_GRAPH_ORIGIN,
} from "./facebook-oauth";

export interface OAuthProviderConfig {
  provider: OAuthProvider;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  verifyOverrides: OidcVerifyOverrides;
}

/** Every provider is all-or-nothing: a partially configured provider is
 * treated as absent rather than started with a missing secret. */
function configured(
  provider: OAuthProvider,
  clientId: string | undefined,
  clientSecret: string | undefined,
): OAuthProviderConfig | null {
  const id = clientId?.trim();
  const secret = clientSecret?.trim();
  if (!id || !secret) return null;
  if (provider === "google")
    return {
      provider,
      clientId: id,
      clientSecret: secret,
      authorizationEndpoint: GOOGLE_OIDC_ENDPOINTS.authorization,
      tokenEndpoint: GOOGLE_OIDC_ENDPOINTS.token,
      // Explicit jwksUri, not just issuer/audience: without it the verifier's
      // legacy OIDC_JWKS_URI fallback would outrank Google's own endpoint.
      verifyOverrides: {
        issuer: GOOGLE_OIDC_ISSUER,
        audience: id,
        jwksUri: GOOGLE_OIDC_ENDPOINTS.jwks,
      },
    };
  if (provider === "line")
    return {
      provider,
      clientId: id,
      clientSecret: secret,
      authorizationEndpoint: LINE_OIDC_ENDPOINTS.authorization,
      tokenEndpoint: LINE_OIDC_ENDPOINTS.token,
      verifyOverrides: {
        issuer: LINE_OIDC_ISSUER,
        audience: id,
        jwksUri: LINE_OIDC_ENDPOINTS.jwks,
        // LINE ID tokens are HS256-with-channel-secret for web login; native/
        // SDK/LIFF login signs with ES256 instead, verified via LINE's JWKS
        // (https://developers.line.biz/en/docs/line-login/verify-id-token/).
        hsSecret: secret,
      },
    };
  if (provider === "facebook")
    return {
      provider,
      clientId: id,
      clientSecret: secret,
      authorizationEndpoint: FACEBOOK_AUTHORIZATION_ENDPOINT,
      tokenEndpoint: `${FACEBOOK_GRAPH_ORIGIN}/oauth/access_token`,
      verifyOverrides: {}, // Facebook uses Graph verification, not an ID token.
    };
  return null;
}

export function resolveOAuthProviderConfig(
  provider: OAuthProvider,
): OAuthProviderConfig | null {
  if (provider === "facebook")
    return configured(
      provider,
      process.env.FACEBOOK_APP_ID,
      process.env.FACEBOOK_APP_SECRET,
    );
  if (provider === "google")
    return configured(
      provider,
      process.env.GOOGLE_OAUTH_CLIENT_ID,
      process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    );
  if (provider === "line")
    return configured(
      provider,
      process.env.LINE_CHANNEL_ID,
      process.env.LINE_CHANNEL_SECRET,
    );
  return null;
}

export function listConfiguredAuthProviders(): OAuthProvider[] {
  const providers: OAuthProvider[] = [];
  if (resolveOAuthProviderConfig("google")) providers.push("google");
  if (resolveOAuthProviderConfig("facebook")) providers.push("facebook");
  if (resolveOAuthProviderConfig("line")) providers.push("line");
  return providers;
}

export const NATIVE_PASSENGER_OAUTH_CALLBACK_URI =
  "drtspassenger://auth/callback";
export const NATIVE_PASSENGER_OAUTH_STATE_PREFIX = "drtspassenger.";
const SUPPORTED_NATIVE_PASSENGER_OAUTH_CALLBACK_PATTERN =
  /^drtspassenger:\/\/(?:auth|oauth)(?:\/callback)?$/;

export function isSupportedNativePassengerOAuthCallbackUri(
  redirectUri: string,
): boolean {
  return SUPPORTED_NATIVE_PASSENGER_OAUTH_CALLBACK_PATTERN.test(redirectUri);
}

export function encodeNativePassengerOAuthState(
  rawState: string,
  nativeCallbackUri: string,
): string {
  if (!isSupportedNativePassengerOAuthCallbackUri(nativeCallbackUri)) {
    throw new Error("Unsupported native passenger OAuth callback URI");
  }
  if (nativeCallbackUri === NATIVE_PASSENGER_OAUTH_CALLBACK_URI) {
    return `${NATIVE_PASSENGER_OAUTH_STATE_PREFIX}${rawState}`;
  }
  const encodedCallbackUri = Buffer.from(nativeCallbackUri, "utf8").toString(
    "base64url",
  );
  return `${NATIVE_PASSENGER_OAUTH_STATE_PREFIX}${encodedCallbackUri}.${rawState}`;
}

export interface ResolvedOAuthProviderRedirect {
  providerRedirectUri: string;
  nativeAppReturn: boolean;
  nativeCallbackUri: string | null;
}

function readOAuthRedirectAllowlist(): string[] {
  return (process.env.OAUTH_REDIRECT_ALLOWLIST ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Exact-match allowlist: the SD's open-redirect guard. Each entry is a full
 * callback URL (e.g. `https://ride.smarttransport.tw/auth/callback/google`),
 * not an origin, so one provider's entry can never authorize another's path. */
export function isAllowedOAuthRedirectUri(redirectUri: string): boolean {
  return readOAuthRedirectAllowlist().includes(redirectUri);
}

/** Google Web-server OAuth clients require a registered HTTPS redirect_uri at
 * both authorization and token exchange even when the caller is the native app
 * (`drtspassenger://auth/callback` or `drtspassenger://oauth/callback`). Other
 * providers and direct HTTP(S) Web callbacks retain their exact allowlisted
 * redirectUri unchanged. */
export function resolveOAuthProviderRedirectUri(
  provider: OAuthProvider,
  requestedRedirectUri: string,
): ResolvedOAuthProviderRedirect | null {
  const allowlist = readOAuthRedirectAllowlist();
  if (!allowlist.includes(requestedRedirectUri)) return null;
  if (
    provider !== "google" ||
    /^https?:\/\//i.test(requestedRedirectUri) ||
    requestedRedirectUri.startsWith("com.googleusercontent.apps.")
  ) {
    return {
      providerRedirectUri: requestedRedirectUri,
      nativeAppReturn: false,
      nativeCallbackUri: null,
    };
  }
  if (!isSupportedNativePassengerOAuthCallbackUri(requestedRedirectUri)) {
    return null;
  }
  const httpsEntries = allowlist.filter((entry) => {
    try {
      return new URL(entry).protocol === "https:";
    } catch {
      return false;
    }
  });
  const googleHttpsRedirect =
    httpsEntries.find((entry) =>
      new URL(entry).pathname
        .replace(/\/+$/, "")
        .endsWith("/auth/callback/google"),
    ) ??
    httpsEntries.find((entry) => {
      const pathname = new URL(entry).pathname.replace(/\/+$/, "");
      return !pathname.endsWith("/facebook") && !pathname.endsWith("/line");
    });
  if (!googleHttpsRedirect) return null;
  return {
    providerRedirectUri: googleHttpsRedirect,
    nativeAppReturn: true,
    nativeCallbackUri: requestedRedirectUri,
  };
}

/** The app is built with one callback for all its providers, so only callbacks
 * that every configured provider accepts are listed. The answer is public: no
 * other allowlist entry may appear in it. */
export function listAcceptedNativeCallbackUris(): string[] {
  const providers = listConfiguredAuthProviders();
  if (providers.length === 0) return [];
  return [...new Set(readOAuthRedirectAllowlist())].filter(
    (uri) =>
      isSupportedNativePassengerOAuthCallbackUri(uri) &&
      providers.every((provider) =>
        resolveOAuthProviderRedirectUri(provider, uri),
      ),
  );
}
