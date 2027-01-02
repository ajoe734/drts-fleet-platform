import { createHash } from "node:crypto";

/**
 * The API accepts each refresh credential once and revokes the whole session
 * when a spent one comes back. A page whose access token expires sends several
 * requests with the same cookies, so they must share one refresh. The result is
 * kept briefly for requests that left the browser before the new cookies
 * arrived. Later reuse still reaches the API and revokes the session.
 *
 * Credentials stay in this process's memory: never log them or put them in a
 * response body. Several instances would each refresh on their own.
 */
export interface RefreshedSession {
  accessToken: string;
  refreshToken: string;
  /** The API's answer without credentials. */
  redacted: unknown;
}

interface SessionFamily {
  /** Latest refresh, so a late request never returns to a spent credential. */
  latest?: Promise<RefreshedSession>;
  ended: boolean;
}

interface Rotation {
  family: SessionFamily;
  /** Digest of the credential the API issued; unset while refreshing. */
  issued?: string;
  expiresAt: number;
}

const RETENTION_MS = 30_000;
const MAX_ROTATIONS = 1_000;

/** Keyed by the digest of the spent credential, oldest first. */
const rotations = new Map<string, Rotation>();

function digest(refreshToken: string) {
  return createHash("sha256").update(refreshToken).digest("hex");
}

function removeExpired() {
  const now = Date.now();
  for (const [key, rotation] of rotations)
    if (rotation.expiresAt <= now) rotations.delete(key);
}

function removeOldestOverLimit() {
  for (const [key, rotation] of rotations) {
    if (rotations.size <= MAX_ROTATIONS) return;
    // Dropping a running refresh would let a second one spend the credential.
    if (rotation.issued) rotations.delete(key);
  }
}

/** Finds the session by a spent credential or by the one that replaced it. */
function findFamily(key: string) {
  const spent = rotations.get(key);
  if (spent) return spent.family;
  for (const rotation of rotations.values())
    if (rotation.issued === key) return rotation.family;
  return undefined;
}

function endFamily(family: SessionFamily) {
  family.ended = true;
  for (const [key, rotation] of rotations)
    if (rotation.family === family) rotations.delete(key);
}

async function rotate(
  key: string,
  family: SessionFamily,
  callApi: () => Promise<RefreshedSession>,
) {
  const rotation: Rotation = { family, expiresAt: Infinity };
  rotations.set(key, rotation);
  try {
    const session = await callApi();
    if (family.ended) throw new Error("Session ended during refresh");
    rotation.issued = digest(session.refreshToken);
    rotation.expiresAt = Date.now() + RETENTION_MS;
    removeOldestOverLimit();
    // Expiry is checked on every use; this only empties an idle process.
    setTimeout(removeExpired, RETENTION_MS).unref();
    return session;
  } catch (error) {
    endFamily(family);
    throw error;
  }
}

export function refreshSessionOnce(
  refreshToken: string,
  callApi: () => Promise<RefreshedSession>,
): Promise<RefreshedSession> {
  removeExpired();
  const key = digest(refreshToken);
  const shared = rotations.get(key)?.family.latest;
  if (shared) return shared;
  const family = findFamily(key) ?? { ended: false };
  return (family.latest = rotate(key, family, callApi));
}

/** Call when the session is over or its new credentials were refused. */
export function forgetRefreshedSession(refreshToken: string | undefined) {
  if (!refreshToken) return;
  const family = findFamily(digest(refreshToken));
  if (family) endFamily(family);
}
