import type { APIRequestContext, APIResponse, Page } from "@playwright/test";
import { maskSetCookies } from "./passenger-cookie-mask";

const guarded = new WeakSet<APIRequestContext>();

// Preserve the existing Ops readback codes even when the same context
// was already protected during driver registration.
export function readErrorCode(error: unknown) {
  const native = error as NodeJS.ErrnoException | null;
  const code =
    native?.code ?? (native?.cause as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : "";
  const title = message
    .split("\n", 1)[0]
    ?.trim()
    .replace(/^apiRequestContext\.(?:get|post): /, "");
  for (const known of [
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EPIPE",
  ]) {
    if (
      code === known ||
      title === `read ${known}` ||
      title?.startsWith(`connect ${known} `)
    )
      return known;
  }
  if (
    code === "CONTEXT_CLOSED" ||
    title?.includes("Request context disposed") ||
    title?.includes("Target page, context or browser has been closed")
  )
    return "CONTEXT_CLOSED";
  if (native?.name === "TimeoutError" || /timed out|timeout/i.test(title ?? ""))
    return "ETIMEDOUT";
  return "TRANSPORT_ERROR";
}

// Page.request is the context's shared instance. Install once on this context
// only, so direct calls in the parent specs (including finally/cleanup) and
// helper calls get the same boundary. Preserve the original receiver, cookie
// jar, options, response and number of requests.
export function safeRequest(page: Page) {
  const request = page.request;
  if (guarded.has(request)) return request;
  for (const method of ["get", "post"] as const) {
    const send = request[method]?.bind(request);
    if (!send) continue;
    request[method] = async (url, options) => {
      let response: APIResponse;
      try {
        response = await send(url, options);
      } catch (error) {
        // Neither the original message/stack nor cause is safe: Playwright
        // appends a call log with cookies, URLs and authorization headers.
        const code = readErrorCode(error);
        const reason =
          code === "CONTEXT_CLOSED"
            ? "Request context disposed"
            : code === "ETIMEDOUT"
              ? "Request timed out"
              : "Request failed";
        throw Object.assign(new Error(`${method.toUpperCase()}: ${reason}`), {
          code,
        });
      }
      // APIRequestContext responses do not fire Page response events.
      if (response.headersArray)
        maskSetCookies(
          response
            .headersArray()
            .filter(({ name }) => name.toLowerCase() === "set-cookie")
            .map(({ value }) => value),
        );
      const json = response.json?.bind(response);
      if (json) {
        response.json = async () => {
          try {
            return await json();
          } catch {
            // JSON.parse can quote response bytes in its SyntaxError.
            throw new Error(
              `${method.toUpperCase()} HTTP ${response.status()}: invalid JSON`,
            );
          }
        };
      }
      return response;
    };
  }
  guarded.add(request);
  return request;
}
