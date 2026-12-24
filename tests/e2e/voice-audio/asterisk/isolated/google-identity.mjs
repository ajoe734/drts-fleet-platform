// A workload identity for a host without Google. The runner signs tokens with a
// key made for one run and serves both the metadata endpoint and the key set on
// loopback. Preloaded into the Worker and the API (`--import`), this file only
// redirects those two fixed Google URLs. Signature, issuer, audience, principal
// and route checks stay the API's own.

import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const IDENTITY =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const KEYS = "https://www.googleapis.com/oauth2/v3/certs";

export async function startIdentityServer({ port, email }) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const kid = randomUUID();
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid,
    alg: "RS256",
    use: "sig",
  };
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = (audience) => {
    const iat = Math.floor(Date.now() / 1000);
    const body = `${encode({ alg: "RS256", kid, typ: "JWT" })}.${encode({
      iss: "https://accounts.google.com",
      aud: audience,
      sub: "isolated-voice-media-worker",
      email,
      email_verified: true,
      iat,
      exp: iat + 3600,
    })}`;
    return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const audience = url.searchParams.get("audience");
    if (url.pathname === "/keys") {
      response.setHeader("content-type", "application/json");
      return response.end(JSON.stringify({ keys: [jwk] }));
    }
    if (
      url.pathname === "/identity" &&
      audience &&
      request.headers["metadata-flavor"] === "Google"
    ) {
      return response.end(token(audience));
    }
    response.statusCode = 404;
    return response.end();
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** Returns a fetch that sends only the two Google URLs to `origin`. */
export function redirectGoogleIdentity(fetchImpl, origin) {
  return (input, init) => {
    const url = String(input?.url ?? input);
    if (url === KEYS) return fetchImpl(`${origin}/keys`, init);
    if (url.startsWith(`${IDENTITY}?`)) {
      return fetchImpl(`${origin}/identity${url.slice(IDENTITY.length)}`, init);
    }
    return fetchImpl(input, init);
  };
}

if (process.env.VOICE_ISOLATED_IDENTITY_ORIGIN) {
  globalThis.fetch = redirectGoogleIdentity(
    globalThis.fetch,
    process.env.VOICE_ISOLATED_IDENTITY_ORIGIN,
  );
}
