import type { ApiClientConfig } from "@drts/api-client";
import { fetch as expoFetch, type FetchRequestInit } from "expo/fetch";

// React Native stops JavaScript timers while the App is in the background. Its
// own fetch hands over every answer through setTimeout, so no request ever
// finishes there. expo/fetch needs no timer.

const REQUEST_TIMEOUT_MS = 30_000;

const openRequests = new Set<{ startedAt: number; abort: () => void }>();

/**
 * Ends every request that has run longer than the timeout. ApiClient's own
 * timeout is a timer, so in the background this must be called from something
 * that still happens there, such as a new position.
 */
export function abortOverdueDriverRequests(): void {
  const now = Date.now();
  for (const request of Array.from(openRequests)) {
    if (now - request.startedAt >= REQUEST_TIMEOUT_MS) {
      request.abort();
    }
  }
}

// Same errors as React Native's fetch: screens tell a lost connection
// (TypeError) and a timeout (AbortError) from an answer of the server.
function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function connectionError(): TypeError {
  return new TypeError("Network request failed");
}

/** Reads the whole answer, as text: the API answers this App in JSON. */
async function exchange(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  // Without a body expo/fetch on Android posts one zero byte, which the API
  // refuses as invalid JSON.
  const emptyBody = ["POST", "PUT", "PATCH"].includes(init.method ?? "GET")
    ? ""
    : undefined;
  let response: Awaited<ReturnType<typeof expoFetch>>;
  let body: string;
  try {
    response = await expoFetch(url, {
      ...init,
      body: init.body ?? emptyBody,
      signal,
    } as FetchRequestInit);
    body = await response.text();
  } catch {
    throw connectionError();
  }

  // On Android expo/fetch reports a connection lost halfway as a complete, but
  // shorter answer. On iOS it reports nothing, and the timeout ends the request.
  if (response.headers.get("content-type")?.includes("application/json")) {
    try {
      JSON.parse(body);
    } catch {
      throw connectionError();
    }
  }

  return new Response(body || null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function driverFetch(url: string, init: RequestInit): Promise<Response> {
  if (init.signal?.aborted) {
    throw abortError();
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  // Does not rely on the native side to report the end of an aborted request.
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(abortError()));
  });
  const request = { startedAt: Date.now(), abort };
  openRequests.add(request);
  init.signal?.addEventListener("abort", abort);
  try {
    return await Promise.race([
      aborted,
      exchange(url, init, controller.signal),
    ]);
  } finally {
    openRequests.delete(request);
    init.signal?.removeEventListener("abort", abort);
  }
}

export const driverClientOptions: Pick<ApiClientConfig, "fetch" | "timeout"> = {
  fetch: driverFetch,
  timeout: REQUEST_TIMEOUT_MS,
};
