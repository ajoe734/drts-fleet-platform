import { createHash } from "node:crypto";

import { type ExecutionContext, Injectable, Logger } from "@nestjs/common";
import {
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerRequest,
} from "@nestjs/throttler";

// Kept local instead of importing from ../auth/auth.constants so standalone
// single-file compilation in unit tests keeps only node:* and @nestjs/* deps.
const AUTH_VOICE_CAPABILITY_ROUTE_KEY = "drts:auth:voice-capability";
const VOICE_CONTROLLER_NAMES = new Set([
  "VoiceBookingController",
  "VoiceCallbackController",
  "VoiceGovernanceController",
]);
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function firstHeaderValue(header: unknown): string | null {
  if (typeof header === "string") {
    const value = header.trim();
    return value.length > 0 ? value : null;
  }

  if (Array.isArray(header)) {
    for (const item of header) {
      if (typeof item !== "string") {
        continue;
      }

      const value = item.trim();
      if (value.length > 0) {
        return value;
      }
    }
  }

  return null;
}

function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function hasBearerHeader(headers: Record<string, unknown> | undefined): boolean {
  if (!headers) {
    return false;
  }
  for (const name of ["authorization", "Authorization", "x-drts-authorization"]) {
    const value = firstHeaderValue(headers[name]);
    if (value && /^Bearer\s+\S+/i.test(value)) {
      return true;
    }
  }
  return false;
}

function hasAuthenticatedVoiceSignal(req: Record<string, any> | undefined): boolean {
  if (!req) {
    return false;
  }
  const identity = req.identity as
    | { actorId?: unknown; principalId?: unknown }
    | undefined;
  if (
    (typeof identity?.actorId === "string" && identity.actorId.trim().length > 0) ||
    (typeof identity?.principalId === "string" &&
      identity.principalId.trim().length > 0)
  ) {
    return true;
  }
  const headers = req.headers as Record<string, unknown> | undefined;
  if (firstHeaderValue(headers?.["x-drts-internal-key"])) {
    return true;
  }
  return hasBearerHeader(headers);
}

function sanitizeRoutePath(req: Record<string, any> | undefined): string {
  const routePath =
    typeof req?.route?.path === "string" && req.route.path.trim().length > 0
      ? req.route.path
      : typeof req?.originalUrl === "string" && req.originalUrl.trim().length > 0
        ? req.originalUrl
        : typeof req?.url === "string" && req.url.trim().length > 0
          ? req.url
          : "";
  const withoutQuery = routePath.split("?", 1)[0]?.trim() ?? "";
  if (!withoutQuery) {
    return "unknown";
  }
  return withoutQuery
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      ":id",
    )
    .replace(/(?<=\/)\d+(?=\/|$)/g, ":id")
    .replace(
      /(?<=\/(?:sessions|handoffs|callbacks|work-items|confirmations|lines|legal-holds|orders|drivers|tenants|bookings)\/)[^/]+/gi,
      ":id",
    );
}

function sanitizeRequestId(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  return SAFE_REQUEST_ID_PATTERN.test(raw) ? raw : null;
}

function extractTrackerKind(tracker: string): string {
  if (tracker.startsWith("unauth:ip:")) {
    return "unauth_ip";
  }
  if (tracker.startsWith("actor:")) {
    return "actor";
  }
  if (tracker.startsWith("internal:")) {
    return "internal";
  }
  if (tracker.startsWith("ip:")) {
    return "ip";
  }
  return "unknown";
}

function isVoiceControllerOrPath(
  controllerName: string,
  sanitizedPath: string,
  isVoiceCapabilityRoute: boolean,
): boolean {
  if (isVoiceCapabilityRoute || VOICE_CONTROLLER_NAMES.has(controllerName)) {
    return true;
  }
  const normalized = sanitizedPath.replace(/^\/+/, "").replace(/^api\/+/, "");
  return /^(?:callcenter\/voice(?:\/|$)|voice(?:\/|$)|admin\/voice\/governance(?:\/|$))/.test(
    normalized,
  );
}

async function resolveNumberOption(
  context: ExecutionContext,
  value: number | ((ctx: ExecutionContext) => number | Promise<number>),
): Promise<number> {
  return typeof value === "function" ? value(context) : value;
}

@Injectable()
export class BootstrapThrottlerGuard extends ThrottlerGuard {
  private readonly logger = new Logger(BootstrapThrottlerGuard.name);

  protected async getTracker(req: Record<string, any>): Promise<string> {
    const identity = req.identity as
      | {
          realm?: string;
          actorType?: string;
          actorId?: string;
          principalId?: string;
          tenantId?: string | null;
        }
      | undefined;

    const actorId =
      typeof identity?.actorId === "string" && identity.actorId.trim().length > 0
        ? identity.actorId.trim()
        : typeof identity?.principalId === "string" &&
            identity.principalId.trim().length > 0
          ? identity.principalId.trim()
          : null;

    if (actorId) {
      return [
        "actor",
        identity?.realm ?? "unknown",
        identity?.actorType ?? "unknown",
        actorId,
      ].join(":");
    }

    const tenantId = firstHeaderValue(req.headers?.["x-tenant-id"]);
    const internalKey = firstHeaderValue(req.headers?.["x-drts-internal-key"]);
    if (internalKey) {
      return `internal:${tenantId ?? "global"}:${hashValue(internalKey)}`;
    }

    const forwardedFor = firstHeaderValue(req.headers?.["x-forwarded-for"]);
    if (forwardedFor) {
      const clientIp = forwardedFor.split(",")[0]?.trim();
      if (clientIp) {
        return `ip:${clientIp}`;
      }
    }

    if (typeof req.ip === "string" && req.ip.trim().length > 0) {
      return `ip:${req.ip.trim()}`;
    }

    return "ip:unknown";
  }

  protected override async handleRequest(
    requestProps: ThrottlerRequest,
  ): Promise<boolean> {
    const handler = requestProps.context.getHandler();
    const isVoiceCapabilityRoute =
      this.reflector?.getAllAndOverride<boolean>(
        AUTH_VOICE_CAPABILITY_ROUTE_KEY,
        [handler],
      ) === true;

    if (isVoiceCapabilityRoute) {
      const { req } = this.getRequestResponse(requestProps.context);
      if (!hasAuthenticatedVoiceSignal(req)) {
        const baseLimit = await resolveNumberOption(
          requestProps.context,
          requestProps.throttler.limit,
        );
        const baseTtl = await resolveNumberOption(
          requestProps.context,
          requestProps.throttler.ttl,
        );
        const baseBlockDuration =
          requestProps.throttler.blockDuration !== undefined
            ? await resolveNumberOption(
                requestProps.context,
                requestProps.throttler.blockDuration,
              )
            : baseTtl;
        const baseGetTracker = requestProps.getTracker;
        return super.handleRequest({
          ...requestProps,
          limit: baseLimit,
          ttl: baseTtl,
          blockDuration: baseBlockDuration,
          getTracker: async (r, ctx) => `unauth:${await baseGetTracker(r, ctx)}`,
        });
      }
    }

    return super.handleRequest(requestProps);
  }

  protected override async throwThrottlingException(
    context: ExecutionContext,
    throttlerLimitDetail: ThrottlerLimitDetail,
  ): Promise<void> {
    try {
      const { req } = this.getRequestResponse(context);
      const controllerName = context.getClass()?.name ?? "unknown";
      const handlerName = context.getHandler()?.name ?? "unknown";
      const isVoiceCapabilityRoute =
        this.reflector?.getAllAndOverride<boolean>(
          AUTH_VOICE_CAPABILITY_ROUTE_KEY,
          [context.getHandler()],
        ) === true;
      const route = sanitizeRoutePath(req);
      const headers = req?.headers as Record<string, unknown> | undefined;
      const method =
        typeof req?.method === "string" && req.method.trim().length > 0
          ? req.method.trim().toUpperCase()
          : "UNKNOWN";
      const tracker =
        typeof throttlerLimitDetail.tracker === "string"
          ? throttlerLimitDetail.tracker
          : "unknown";
      const realm =
        typeof req?.identity?.realm === "string" &&
        req.identity.realm.trim().length > 0
          ? req.identity.realm.trim()
          : isVoiceCapabilityRoute && hasBearerHeader(headers)
            ? "voice_capability"
            : "anonymous";
      const actorType =
        typeof req?.identity?.actorType === "string" &&
        req.identity.actorType.trim().length > 0
          ? req.identity.actorType.trim()
          : null;

      this.logger.warn(
        JSON.stringify({
          event: "api_rate_limit_exceeded",
          voiceRoute: isVoiceControllerOrPath(
            controllerName,
            route,
            isVoiceCapabilityRoute,
          ),
          controller: controllerName,
          handler: handlerName,
          method,
          route,
          requestId: sanitizeRequestId(
            firstHeaderValue(headers?.["x-request-id"]),
          ),
          realm,
          actorType,
          trackerKind: extractTrackerKind(tracker),
          trackerHash: hashValue(tracker),
          keyHash:
            typeof throttlerLimitDetail.key === "string"
              ? throttlerLimitDetail.key.slice(0, 16)
              : null,
          limit: throttlerLimitDetail.limit,
          ttlMs: throttlerLimitDetail.ttl,
          totalHits: throttlerLimitDetail.totalHits,
          retryAfterSeconds: throttlerLimitDetail.timeToBlockExpire,
          timeToExpireSeconds: throttlerLimitDetail.timeToExpire,
        }),
      );
    } catch {
      // Never mask the 429 ThrottlerException if diagnostic logging fails.
    }

    return super.throwThrottlingException(context, throttlerLimitDetail);
  }
}
