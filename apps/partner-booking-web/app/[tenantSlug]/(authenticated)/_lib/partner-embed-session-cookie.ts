import { cookies } from "next/headers";

const EMBED_SESSION_COOKIE_PREFIX = "drts_partner_embed_session_";

function embedSessionCookieName(entrySlug: string): string {
  return EMBED_SESSION_COOKIE_PREFIX + entrySlug;
}

/**
 * PARTNER-BOOKING-CANCEL-20261209 (R1): the embed accessToken this app
 * reuses across read/action/reload for one partner entry's confirmed and
 * receipt pages, kept server-side only (HttpOnly) and scoped to that
 * entry's own path so it is never readable by page script and never sent
 * to another entry. React Server Components can read request cookies but
 * cannot set them (Next.js only allows mutation from a Server Action or
 * Route Handler); only writeEmbedSessionCookie, called from the cancel
 * "use server" action, ever sets this.
 */
export async function readEmbedSessionCookie(
  entrySlug: string,
): Promise<string | null> {
  try {
    const store = await cookies();
    return store.get(embedSessionCookieName(entrySlug))?.value?.trim() || null;
  } catch {
    // next/headers' cookies() throws when called with no request store to
    // attach to (e.g. a unit test that renders this page function directly
    // rather than through Next's own request-handling runtime). Reading
    // "no cookie" there is correct -- outside a real request there is no
    // cookie -- and this app falls back to minting a handoff from
    // issuerSession/partnerUserRef exactly as it did before this cookie was
    // introduced.
    return null;
  }
}

export async function writeEmbedSessionCookie(
  entrySlug: string,
  accessToken: string,
): Promise<void> {
  try {
    const store = await cookies();
    store.set(embedSessionCookieName(entrySlug), accessToken, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      // Mirrors the API's own PARTNER_INGRESS_HANDOFF_EXPIRES_IN; the API
      // re-verifies the token's own expiry on every call regardless.
      maxAge: 15 * 60,
      path: "/" + encodeURIComponent(entrySlug),
    });
  } catch {
    // See readEmbedSessionCookie: no request store to attach to. The
    // cancel this request is performing still completes; only the "skip
    // minting a new handoff on reload" optimization is unavailable.
  }
}
