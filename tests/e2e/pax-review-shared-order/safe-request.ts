import type { APIRequestContext, APIResponse, Page } from "@playwright/test";

import { maskSetCookies } from "./passenger-cookie-mask";

const guarded = new WeakSet<APIRequestContext>();

function reason(error: unknown) {
  const title = error instanceof Error ? error.message.split("\n", 1)[0] : "";
  if (title?.includes("Request context disposed"))
    return "Request context disposed";
  if (title?.includes("Target page, context or browser has been closed"))
    return "Context closed";
  if (
    (error instanceof Error && error.name === "TimeoutError") ||
    /timed out|timeout/i.test(title ?? "")
  )
    return "Request timed out";
  return "Request failed";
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
        throw new Error(`${method.toUpperCase()}: ${reason(error)}`);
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
