import { AsyncLocalStorage } from "node:async_hooks";

import type {
  ComputeGeoRouteCommand,
  GeoResolveResponse,
  GeoRouteResponse,
  GeoReverseResponse,
  GeoSearchResponse,
  ResolveAddressCommand,
  ReverseGeocodeCommand,
  SearchGeoQuery,
} from "@drts/contracts";

export const GEO_PROVIDER = Symbol("GEO_PROVIDER");

/** Bound by the caller to a verified phone call. Atomically charge up to
 * requested attempts against the cumulative call limit and return the count
 * granted (zero when exhausted). Failed HTTP attempts are never refunded.
 */
export interface GoogleDestinationsBudget {
  reserveGoogleDestinations(
    requested: number,
    callLimit: number,
  ): Promise<number>;
}

/** Reuse across retries. Without an injected budget the limit is local to
 * this instance. The caller owns cross-worker accounting and cleanup.
 */
export class GeoCallScope {
  private destinationRequests = 0;

  constructor(readonly budget?: GoogleDestinationsBudget) {}

  reserveGoogleDestinations(requested: number, limit: number): number {
    const reserved = Math.max(
      0,
      Math.min(requested, limit - this.destinationRequests),
    );
    // Reserve synchronously, before any HTTP await, including failed attempts.
    this.destinationRequests += reserved;
    return reserved;
  }
}

const geoCallScope = new AsyncLocalStorage<GeoCallScope>();

/** Wrap the formal caller, reusing its scope across tool calls. Nested scopes
 * cannot replace an active budget. No scope/PII is retained in a global map.
 */
export function withGeoCallScope<T>(scope: GeoCallScope, action: () => T): T {
  return geoCallScope.run(geoCallScope.getStore() ?? scope, action);
}

export async function reserveGoogleDestinationRequests(
  requested: number,
  callLimit: number,
): Promise<number> {
  const maximum = Math.min(requested, callLimit);
  if (!Number.isSafeInteger(maximum) || maximum <= 0) return 0;
  const scope = geoCallScope.getStore();
  if (!scope) return 1;

  let granted = maximum;
  if (scope.budget !== undefined) {
    try {
      granted = await scope.budget.reserveGoogleDestinations(
        maximum,
        callLimit,
      );
    } catch {
      return 0;
    }
    if (!Number.isSafeInteger(granted) || granted <= 0 || granted > maximum) {
      return 0;
    }
  }
  // Recheck the local cap synchronously even when concurrent grants overlap.
  return scope.reserveGoogleDestinations(granted, callLimit);
}

export interface GeoProvider {
  readonly providerId: string;
  search(command: SearchGeoQuery): Promise<GeoSearchResponse>;
  resolve(command: ResolveAddressCommand): Promise<GeoResolveResponse>;
  reverse(command: ReverseGeocodeCommand): Promise<GeoReverseResponse>;
  route(command: ComputeGeoRouteCommand): Promise<GeoRouteResponse>;
}

export class GeoProviderError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "GeoProviderError";
  }
}
