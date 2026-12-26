import { spawn } from "node:child_process";
import http from "node:http";
import { Readable, pipeline } from "node:stream";

const DEFAULT_API_BASE_URL = "http://localhost:3001";
const METADATA_IDENTITY_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const RUN_APP_HOST_SUFFIX = ".a.run.app";
const NEXT_CHILD_BOOT_RETRY_ATTEMPTS = 10;
const NEXT_CHILD_BOOT_RETRY_DELAY_MS = 500;
// Private provenance for the loopback-only Next child. Never accept a caller's
// version of this header, including requests without a browser Origin.
const RUNTIME_ORIGIN_HEADER = "x-drts-runtime-origin";
const REQUEST_HEADER_BLOCKLIST = new Set([
  "connection",
  "content-length",
  "host",
  "transfer-encoding",
  "forwarded",
  RUNTIME_ORIGIN_HEADER,
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
]);

const [, , childEntry, internalPortArg] = process.argv;
// Only these consumers understand the private provenance and keep it from
// their API relays. Other control-plane applications must not receive an
// unknown header to relay. The loopback child's request.url is 127.0.0.1, so
// these portals build Google OIDC callbacks and same-origin checks from it.
const ORIGIN_CONSUMER_ENTRIES = new Set([
  "apps/fleet-partner-portal-web/server.js",
  "apps/tenant-console-web/server.js",
]);
const originConsumer = ORIGIN_CONSUMER_ENTRIES.has(childEntry);

if (!childEntry || !internalPortArg) {
  console.error(
    "usage: node runtime/web/control-plane-web-proxy.mjs <next-entry> <internal-port>",
  );
  process.exit(1);
}

const publicPort = Number(process.env.PORT || 3000);
const internalPort = Number(internalPortArg);

function ingressOrigin(req) {
  const authority = req.headers.host;
  if (
    typeof authority !== "string" ||
    (req.rawHeaders &&
      req.rawHeaders.filter(
        (_, index) =>
          index % 2 === 0 && req.rawHeaders[index].toLowerCase() === "host",
      ).length !== 1)
  ) {
    throw new Error("Invalid request authority.");
  }
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(
    authority,
  );
  if (!match) throw new Error("Invalid request authority.");
  const [, hostname, port] = match;
  if (
    (port && (Number(port) < 1 || Number(port) > 65535)) ||
    (!hostname.startsWith("[") &&
      (hostname.length > 253 ||
        hostname
          .split(".")
          .some(
            (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
          )))
  ) {
    throw new Error("Invalid request authority.");
  }
  // Cloud Run terminates HTTPS before this HTTP listener. K_SERVICE is its
  // existing deployment identity; arbitrary forwarded headers are not proof.
  const protocol =
    process.env.K_SERVICE?.trim() || req.socket.encrypted ? "https:" : "http:";
  const parsed = new URL(`${protocol}//${authority}`);
  if (parsed.hostname !== hostname.toLowerCase())
    throw new Error("Invalid request authority.");
  return parsed.origin;
}

function resolveTargetOrigin() {
  return process.env.DRTS_API_URL || DEFAULT_API_BASE_URL;
}

function resolveTargetAudience(targetUrl) {
  return process.env.DRTS_API_AUTH_AUDIENCE || targetUrl.origin;
}

function isRunAppTarget(targetUrl) {
  return targetUrl.hostname.endsWith(RUN_APP_HOST_SUFFIX);
}

function buildTargetUrl(requestUrl) {
  const proxyPath = requestUrl.pathname.replace(/^\/control-plane-proxy\//, "");
  const targetPath =
    proxyPath === "health" ? "health" : ["api", proxyPath].join("/");
  const targetUrl = new URL(targetPath, `${resolveTargetOrigin()}/`);
  targetUrl.search = requestUrl.search;
  return targetUrl;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function copyRequestHeaders(req, targetUrl, { forwardAuthorization }) {
  const headers = new Headers();

  for (const [key, rawValue] of Object.entries(req.headers)) {
    if (rawValue == null) {
      continue;
    }

    const normalizedKey = key.toLowerCase();
    if (REQUEST_HEADER_BLOCKLIST.has(normalizedKey)) {
      continue;
    }

    if (normalizedKey === "authorization" && !forwardAuthorization) {
      continue;
    }

    const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
    headers.set(key, value);
  }

  if (!forwardAuthorization) {
    headers.delete("authorization");
  }

  return headers;
}

async function mintMetadataIdentityToken(audience) {
  const metadataUrl = new URL(METADATA_IDENTITY_TOKEN_URL);
  metadataUrl.searchParams.set("audience", audience);
  metadataUrl.searchParams.set("format", "full");

  try {
    const response = await fetch(metadataUrl, {
      cache: "no-store",
      headers: {
        "Metadata-Flavor": "Google",
      },
    });

    if (!response.ok) {
      console.error("[control-plane-proxy] metadata token request failed", {
        audience,
        status: response.status,
      });
      return null;
    }

    return response.text();
  } catch (error) {
    console.error("[control-plane-proxy] metadata token request errored", {
      audience,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function applyUpstreamAuth(headers, req, targetUrl) {
  const targetAudience = resolveTargetAudience(targetUrl);
  if (!process.env.DRTS_API_AUTH_AUDIENCE && !isRunAppTarget(targetUrl)) {
    const authorization = req.headers.authorization;
    if (authorization) {
      headers.set("authorization", authorization);
    }
    return;
  }

  const metadataToken = await mintMetadataIdentityToken(targetAudience);
  if (metadataToken) {
    if (process.env.DRTS_API_AUTH_AUDIENCE) {
      headers.set("authorization", `Bearer ${metadataToken}`);
    } else {
      headers.set("x-serverless-authorization", `Bearer ${metadataToken}`);
    }
    return;
  }

  if (req.headers.authorization) {
    if (process.env.DRTS_API_AUTH_AUDIENCE) {
      headers.set("authorization", req.headers.authorization);
    } else {
      headers.set("x-serverless-authorization", req.headers.authorization);
    }
  }
}

function writeResponse(res, upstream) {
  for (const [key, value] of upstream.headers.entries()) {
    const name = key.toLowerCase();
    if (REQUEST_HEADER_BLOCKLIST.has(name) || name === "set-cookie") {
      continue;
    }
    res.setHeader(key, value);
  }
  // Headers iteration yields every Set-Cookie as its own entry, and setHeader
  // replaces, so copying them one by one kept only the last cookie. The OIDC
  // callbacks set the session and CSRF cookies and then clear the state
  // cookie, so the browser only ever received the clear and the login was
  // lost. Forward all of them as one multi-value header.
  const setCookies = upstream.headers.getSetCookie();
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }

  res.statusCode = upstream.status;

  if (!upstream.body) {
    res.end();
    return;
  }

  // A bare .pipe() leaves the body stream without an error listener. When the
  // Next child (or the API behind it) dropped the connection mid-response,
  // undici raised "TypeError: terminated" on that stream, nothing handled it,
  // and the whole wrapper exited — Cloud Run then answered 503 until a new
  // instance started. pipeline() handles the error and tears both ends down,
  // so only the one response is lost.
  pipeline(Readable.fromWeb(upstream.body), res, (error) => {
    if (!error) return;
    console.error("[control-plane-proxy] response stream ended early", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

async function forwardNextRequest(req, res, requestUrl) {
  const method = (req.method || "GET").toUpperCase();
  const targetUrl = new URL(
    `${requestUrl.pathname}${requestUrl.search}`,
    `http://127.0.0.1:${internalPort}`,
  );
  const headers = copyRequestHeaders(req, targetUrl, {
    forwardAuthorization: true,
  });
  if (originConsumer) headers.set(RUNTIME_ORIGIN_HEADER, requestUrl.origin);
  // fetch gives the child its loopback Host, and Next runs a Server Action only
  // when the browser's Origin equals the forwarded host. Without this, every
  // such form ended in "Invalid Server Actions request" (500). The value is the
  // authority checked in ingressOrigin; a caller's own copy is dropped above.
  headers.set("x-forwarded-host", requestUrl.host);
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : await readRequestBody(req);

  let lastError = null;
  for (
    let attempt = 1;
    attempt <= NEXT_CHILD_BOOT_RETRY_ATTEMPTS;
    attempt += 1
  ) {
    try {
      const upstream = await fetch(targetUrl, {
        method,
        headers,
        body,
        cache: "no-store",
        redirect: "manual",
        duplex: body ? "half" : undefined,
      });

      writeResponse(res, upstream);
      return;
    } catch (error) {
      lastError = error;
      if (attempt === NEXT_CHILD_BOOT_RETRY_ATTEMPTS) {
        break;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, NEXT_CHILD_BOOT_RETRY_DELAY_MS),
      );
    }
  }

  throw lastError;
}

const child = spawn(process.execPath, [childEntry], {
  env: {
    ...process.env,
    HOSTNAME: "127.0.0.1",
    PORT: String(internalPort),
    // Tells shared auth code (@drts/tenant-auth, also run without this
    // wrapper) that RUNTIME_ORIGIN_HEADER comes from here, never a caller.
    DRTS_RUNTIME_ORIGIN_HEADER: originConsumer ? "1" : "0",
  },
  stdio: "inherit",
});

function shutdown(signal) {
  child.kill(signal);
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

const server = http.createServer(async (req, res) => {
  let requestUrl;
  try {
    const origin = ingressOrigin(req);
    requestUrl = new URL(req.url || "/", origin);
    if (requestUrl.origin !== origin)
      throw new Error("Invalid request authority.");
  } catch {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(
      JSON.stringify({ error: { code: "CONTROL_PLANE_ORIGIN_INVALID" } }),
    );
    return;
  }
  console.info("[control-plane-proxy] inbound request", {
    host: req.headers.host || "localhost",
    path: requestUrl.pathname,
  });

  try {
    await forwardNextRequest(req, res, requestUrl);
  } catch (error) {
    console.error("[control-plane-proxy] request failed", {
      path: requestUrl.pathname,
      error: error instanceof Error ? error.message : String(error),
    });

    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json; charset=utf-8");
    }

    res.end(
      JSON.stringify({
        error: {
          code: "CONTROL_PLANE_PROXY_ERROR",
          message: "Control-plane proxy request failed.",
        },
      }),
    );
  }
});

server.listen(publicPort, "0.0.0.0", () => {
  console.info("[control-plane-proxy] proxy server ready", {
    childEntry,
    internalPort,
    publicPort,
  });
});
