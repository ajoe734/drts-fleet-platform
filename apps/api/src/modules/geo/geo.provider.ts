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

/** Retain one instance for the trusted phone-call lifetime, including retries.
 * This is an in-process budget; the caller owns reconnect/worker affinity.
 */
export class GeoCallScope {
  private destinationRequests = 0;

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

export function reserveGoogleDestinationRequests(
  requested: number,
  callLimit: number,
): number {
  const scope = geoCallScope.getStore();
  return scope
    ? scope.reserveGoogleDestinations(requested, callLimit)
    : Math.min(requested, 1);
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
