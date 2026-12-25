import type { ApiClientConfig } from "@drts/api-client";

/**
 * Web version: ApiClient keeps using the browser's fetch and its own timeout.
 * Phones load driver-fetch.native.ts.
 */
export const driverClientOptions: Pick<ApiClientConfig, "fetch" | "timeout"> =
  {};

export function abortOverdueDriverRequests(): void {}
