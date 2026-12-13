import { createHash, randomUUID } from "node:crypto";

import { SUPERVISOR_EXECUTION_MODES } from "@drts/contracts";
import type {
  ComputeGeoRouteCommand,
  GeoProviderHealthResponse,
  GeoSearchResponse,
  GeoResolveResponse,
  GeoReverseResponse,
  GeoRouteResponse,
  SearchGeoQuery,
  ResolveAddressCommand,
  ReverseGeocodeCommand,
  ApiSuccessEnvelope,
  BookingRecord,
  CancelOwnedOrderCommand,
  TenantBookingListQuery,
  TenantBookingsPageRecord,
  CreatePartnerIngressHandoffCommand,
  CreatePartnerBootstrapSessionCommand,
  CreateTenantBookingCommand,
  IdentityContext,
  OwnedOrderRecord,
  PartnerOrderReceiptRecord,
  PartnerOrderReadRecord,
  PartnerEntryBrandingMetadata,
  PartnerRecordAuditMetadata,
  PartnerBootstrapSession,
  PartnerChannelEntryRecord,
  PartnerEligibilityVerificationRecord,
  PartnerIngressHandoffSession,
  VerifyPartnerEligibilityCommand,
} from "@drts/contracts";
import {
  BRAND_TEMPLATES,
  type PartnerBrandTemplate,
  PARTNER_DEFAULT_THEME,
} from "@drts/ui-tokens";
import { getServerApiBaseUrl } from "./runtime-config";

export const API_URL = getServerApiBaseUrl();

type ApiErrorEnvelope = {
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
    retryable?: boolean;
  };
};

type ApiSuccessMetaWire = ApiSuccessEnvelope<unknown>["meta"] & {
  request_id?: string | null;
};

function snakeToCamelKey(key: string) {
  return key.replace(/_([a-z0-9])/g, (_match, character: string) =>
    character.toUpperCase(),
  );
}

function deepCamelize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(deepCamelize);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([key, nestedValue]) => [
          snakeToCamelKey(key),
          deepCamelize(nestedValue),
        ],
      ),
    );
  }
  return value;
}

function normalizeEnvelopeRequestId(meta: ApiSuccessMetaWire | undefined) {
  return meta?.requestId ?? meta?.request_id ?? null;
}

const METADATA_IDENTITY_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const RUN_APP_HOST_SUFFIX = ".a.run.app";

async function mintMetadataIdentityToken(
  audience: string,
): Promise<string | null> {
  const metadataUrl = new URL(METADATA_IDENTITY_TOKEN_URL);
  metadataUrl.searchParams.set("audience", audience);
  metadataUrl.searchParams.set("format", "full");
  try {
    const response = await fetch(metadataUrl, {
      cache: "no-store",
      headers: { "Metadata-Flavor": "Google" },
    });
    return response.ok ? response.text() : null;
  } catch {
    return null;
  }
}

async function getServerAuthorityHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};

  const configuredAudience = process.env.DRTS_API_AUTH_AUDIENCE?.trim();
  const targetUrl = new URL(API_URL);
  const audience =
    configuredAudience ||
    (targetUrl.hostname.endsWith(RUN_APP_HOST_SUFFIX)
      ? targetUrl.origin
      : null);
  if (audience) {
    const identityToken = await mintMetadataIdentityToken(audience);
    if (identityToken) {
      // Match the existing proxy transport while retaining the product bearer.
      headers["x-serverless-authorization"] = `Bearer ${identityToken}`;
      headers["x-drts-google-id-token"] = identityToken;
    }
  }

  return headers;
}

export class PartnerAuthorityError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  readonly retryable: boolean;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    retryable = false,
  ) {
    super(message);
    this.name = "PartnerAuthorityError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

export type PartnerSessionRecord = {
  accessToken: string;
  expiresIn: string;
  expiresAt?: string;
  partnerEntry: PartnerChannelEntryRecord;
  identity: IdentityContext;
};

function normalizePartnerIngressIdentity(
  identity: PartnerIngressHandoffSession["identity"],
): IdentityContext {
  return {
    ...identity,
    supportedExecutionModes: [...SUPERVISOR_EXECUTION_MODES],
  };
}

export function createPartnerSessionFromIngressHandoff(
  handoff: PartnerIngressHandoffSession,
  partnerEntry: PartnerChannelEntryRecord,
): PartnerSessionRecord {
  return {
    accessToken: handoff.accessToken,
    expiresIn: handoff.expiresIn,
    partnerEntry,
    identity: normalizePartnerIngressIdentity(handoff.identity),
  };
}

/**
 * PARTNER-BOOKING-CANCEL-20261209 (R1): rebuilds a session around an
 * already-issued handoff accessToken instead of minting a new one. The
 * accessToken is a server-signed Bearer JWT the API re-verifies on every
 * call; nothing here is trusted locally. The identity fields below are not
 * read back from the token -- callers never send anything but
 * `Authorization` and `x-tenant-id` (a resource selector, not proof of
 * identity -- the API's own auth extractor documents this) built from
 * this object, and `tenantId` must match `partnerEntry.tenantId` for this to
 * route correctly, so no decoding is needed. This lets read, the cancel
 * action, and a reload/retry of the same page reuse one real session
 * instead of each re-presenting the bank's single-use `issuerSession` and
 * racing its replay guard.
 */
export function createPartnerSessionFromAccessToken(
  accessToken: string,
  partnerEntry: PartnerChannelEntryRecord,
): PartnerSessionRecord {
  return {
    accessToken,
    expiresIn: "15m",
    partnerEntry,
    identity: {
      actorType: "referral_passenger",
      actorId: null,
      realm: "partner",
      authMode: "jwt_bearer",
      roleFamilies: ["partner"],
      roles: ["referral_passenger"],
      scopes: [
        "partner:handoff",
        "partner:eligibility:read",
        "partner:eligibility:write",
        "partner:book",
      ],
      tenantId: partnerEntry.tenantId,
      partnerId: partnerEntry.partnerId || null,
      partnerProgramId: partnerEntry.programId || null,
      partnerEntrySlug: partnerEntry.entrySlug,
      supportedExecutionModes: [...SUPERVISOR_EXECUTION_MODES],
    },
  };
}

export type PartnerRouteProvenance = {
  source: "authority" | "authority_cache" | "local_fallback";
  requestId: string | null;
  timestamp: string | null;
  entryUpdatedAt: string | null;
  auditSource: string | null;
  auditRequestId: string | null;
  fallbackCode: string | null;
  fallbackStatus: number | null;
};

export type PartnerRouteContext = {
  brand: PartnerBrandTemplate;
  entry: PartnerChannelEntryRecord | null;
  inactive: boolean;
  provenance: PartnerRouteProvenance;
};

type PartnerEntryWireRecord = Partial<PartnerChannelEntryRecord> & {
  [key: string]: unknown;
  active_flag?: boolean;
  audit_metadata?: PartnerAuditMetadataWireRecord | null;
  auth_mode?: PartnerChannelEntryRecord["authMode"];
  bank_code?: string | null;
  branding_metadata?: PartnerBrandingMetadataWireRecord | null;
  business_dispatch_subtype?: PartnerChannelEntryRecord["businessDispatchSubtype"];
  created_at?: string;
  eligibility_contract?: PartnerChannelEntryRecord["eligibilityContract"];
  eligibility_mode?: PartnerChannelEntryRecord["eligibilityMode"];
  entry_host?: string | null;
  entry_path?: string | null;
  entry_slug?: string;
  partner_code?: string;
  partner_id?: string;
  partner_type?: string;
  program_code?: string | null;
  program_id?: string;
  revoked_at?: string | null;
  revoked_by?: string | null;
  revoke_reason?: string | null;
  tenant_id?: string;
  theme_accent?: string | null;
  updated_at?: string;
};

type PartnerBrandingMetadataWireRecord =
  Partial<PartnerEntryBrandingMetadata> & {
    display_name?: string;
    support_email?: string | null;
    support_phone?: string | null;
    theme_accent?: string | null;
  };

type PartnerAuditMetadataWireRecord = Partial<PartnerRecordAuditMetadata> & {
  created_by?: string | null;
  request_id?: string | null;
  updated_by?: string | null;
};

type PartnerEntryAuthorityEnvelope = ApiSuccessEnvelope<
  PartnerChannelEntryRecord | PartnerEntryWireRecord
>;

const PARTNER_ENTRY_AUTHORITY_CACHE_TTL_MS = 60_000;
const partnerEntryAuthorityCache = new Map<
  string,
  {
    envelope: PartnerEntryAuthorityEnvelope;
    expiresAt: number;
  }
>();

function getPartnerEntryAuthorityCacheKey(entrySlug: string) {
  const internalKey = process.env.DRTS_INTERNAL_KEY?.trim();
  const internalKeyHash = internalKey
    ? createHash("sha256").update(internalKey).digest("hex").slice(0, 16)
    : "no-internal-key";

  return [API_URL, internalKeyHash, entrySlug.trim().toLowerCase()].join("|");
}

export function clearPartnerEntryAuthorityCacheForTests() {
  partnerEntryAuthorityCache.clear();
}

async function requestPartnerEntryAuthorityEnvelope(
  entrySlug: string,
): Promise<{
  cacheHit: boolean;
  envelope: PartnerEntryAuthorityEnvelope;
}> {
  const cacheKey = getPartnerEntryAuthorityCacheKey(entrySlug);
  const now = Date.now();
  const cached = partnerEntryAuthorityCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { cacheHit: true, envelope: cached.envelope };
  }

  const envelope = await requestAuthorityEnvelope<
    PartnerChannelEntryRecord | PartnerEntryWireRecord
  >("/api/partner/entries/" + encodeURIComponent(entrySlug));

  partnerEntryAuthorityCache.set(cacheKey, {
    envelope,
    expiresAt: now + PARTNER_ENTRY_AUTHORITY_CACHE_TTL_MS,
  });

  return { cacheHit: false, envelope };
}

function normalizeBrandingMetadata(
  metadata: PartnerBrandingMetadataWireRecord | null | undefined,
): PartnerEntryBrandingMetadata | null {
  if (!metadata) {
    return null;
  }

  return {
    displayName: metadata.displayName ?? metadata.display_name ?? "",
    themeAccent: metadata.themeAccent ?? metadata.theme_accent ?? null,
    supportEmail: metadata.supportEmail ?? metadata.support_email ?? null,
    supportPhone: metadata.supportPhone ?? metadata.support_phone ?? null,
  };
}

function normalizeAuditMetadata(
  metadata: PartnerAuditMetadataWireRecord | null | undefined,
): PartnerRecordAuditMetadata {
  return {
    source: metadata?.source ?? null,
    requestId: metadata?.requestId ?? metadata?.request_id ?? null,
    createdBy: metadata?.createdBy ?? metadata?.created_by ?? null,
    updatedBy: metadata?.updatedBy ?? metadata?.updated_by ?? null,
  };
}

function normalizePartnerEntry(
  entry: PartnerChannelEntryRecord | PartnerEntryWireRecord,
): PartnerChannelEntryRecord {
  const wire = entry as PartnerEntryWireRecord;
  return {
    partnerId: wire.partnerId ?? wire.partner_id ?? "",
    partnerCode: wire.partnerCode ?? wire.partner_code ?? "",
    partnerType: wire.partnerType ?? wire.partner_type ?? "",
    programId: wire.programId ?? wire.program_id ?? "",
    programCode: wire.programCode ?? wire.program_code ?? null,
    tenantId: wire.tenantId ?? wire.tenant_id ?? "",
    bankCode: wire.bankCode ?? wire.bank_code ?? null,
    entrySlug: wire.entrySlug ?? wire.entry_slug ?? "",
    displayName: wire.displayName ?? wire.display_name ?? "",
    businessDispatchSubtype:
      wire.businessDispatchSubtype ?? wire.business_dispatch_subtype,
    authMode: wire.authMode ?? wire.auth_mode,
    eligibilityMode: wire.eligibilityMode ?? wire.eligibility_mode,
    entryHost: wire.entryHost ?? wire.entry_host ?? null,
    entryPath: wire.entryPath ?? wire.entry_path ?? null,
    themeAccent: wire.themeAccent ?? wire.theme_accent ?? null,
    brandingMetadata: normalizeBrandingMetadata(
      wire.brandingMetadata ?? wire.branding_metadata,
    ),
    eligibilityContract:
      wire.eligibilityContract ?? wire.eligibility_contract ?? null,
    status: wire.status ?? "inactive",
    activeFlag: wire.activeFlag ?? wire.active_flag ?? false,
    revokedAt: wire.revokedAt ?? wire.revoked_at ?? null,
    revokedBy: wire.revokedBy ?? wire.revoked_by ?? null,
    revokeReason: wire.revokeReason ?? wire.revoke_reason ?? null,
    createdAt: wire.createdAt ?? wire.created_at ?? "",
    updatedAt: wire.updatedAt ?? wire.updated_at ?? "",
    auditMetadata: normalizeAuditMetadata(
      wire.auditMetadata ?? wire.audit_metadata,
    ),
  } as PartnerChannelEntryRecord;
}

function canUseLocalPartnerShellFallback(
  error: PartnerAuthorityError,
  options?: {
    allowInactive?: boolean;
    allowMissing?: boolean;
    allowAuthorityOutage?: boolean;
  },
) {
  const publicShellFallbackAllowed =
    options?.allowInactive || options?.allowMissing;
  const authorityOutageFallbackAllowed =
    options?.allowAuthorityOutage || publicShellFallbackAllowed;

  if (error.code === "PARTNER_ENTRY_INACTIVE") {
    return options?.allowInactive;
  }

  if (error.code === "PARTNER_ENTRY_NOT_FOUND") {
    return publicShellFallbackAllowed;
  }

  if (
    authorityOutageFallbackAllowed &&
    (error.retryable ||
      error.status >= 500 ||
      error.code === "PARTNER_AUTHORITY_REQUEST_FAILED")
  ) {
    return true;
  }

  return (
    (error.code === "INTERNAL_KEY_REQUIRED" ||
      error.code === "INTERNAL_KEY_INVALID" ||
      error.code === "PARTNER_AUTHORITY_UNAVAILABLE") &&
    authorityOutageFallbackAllowed
  );
}

function buildPartnerHeaders(
  session: PartnerSessionRecord,
): Record<string, string> {
  return {
    Authorization: `Bearer ${session.accessToken}`,
    "x-realm": "partner",
    ...(session.identity.tenantId
      ? { "x-tenant-id": session.identity.tenantId }
      : {}),
  };
}

async function requestAuthorityEnvelope<T>(
  path: string,
  init?: RequestInit,
): Promise<ApiSuccessEnvelope<T>> {
  let response: Response;
  const requestId = randomUUID();
  try {
    response = await fetch(`${API_URL}${path}`, {
      cache: "no-store",
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(await getServerAuthorityHeaders()),
        ...(init?.headers ?? {}),
        "x-request-id": requestId,
      },
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "partner_authority_request_failed",
        path,
        method: init?.method ?? "GET",
        status: 0,
        code: "PARTNER_AUTHORITY_UNAVAILABLE",
        retryable: true,
        requestId,
      }),
    );
    throw new PartnerAuthorityError(
      503,
      "PARTNER_AUTHORITY_UNAVAILABLE",
      error instanceof Error
        ? error.message
        : "Partner authority is unavailable.",
      undefined,
      true,
    );
  }

  if (!response.ok) {
    let envelope: ApiErrorEnvelope | null = null;
    try {
      envelope = deepCamelize(await response.json()) as ApiErrorEnvelope;
    } catch {
      envelope = null;
    }

    const code = envelope?.error?.code ?? "PARTNER_AUTHORITY_REQUEST_FAILED";
    const message =
      envelope?.error?.message ??
      `Authority request failed with HTTP ${response.status}.`;
    console.error(
      JSON.stringify({
        event: "partner_authority_request_failed",
        path,
        method: init?.method ?? "GET",
        status: response.status,
        code,
        retryable: envelope?.error?.retryable ?? false,
        requestId,
      }),
    );
    throw new PartnerAuthorityError(
      response.status,
      code,
      message,
      envelope?.error?.details,
      envelope?.error?.retryable ?? false,
    );
  }

  const envelope = (await response.json()) as ApiSuccessEnvelope<T>;
  return deepCamelize(envelope) as ApiSuccessEnvelope<T>;
}

async function requestAuthority<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const envelope = await requestAuthorityEnvelope<T>(path, init);
  return envelope.data;
}

function fallbackBrandTemplate(slug: string): PartnerBrandTemplate {
  const normalizedSlug = slug.toLowerCase();
  const base =
    Object.values(BRAND_TEMPLATES).find((brand) => {
      return (
        brand.slug.toLowerCase() === normalizedSlug ||
        brand.code.toLowerCase() === normalizedSlug
      );
    }) ?? BRAND_TEMPLATES.ACME;
  const isKnownBrand =
    base.slug.toLowerCase() === normalizedSlug ||
    base.code.toLowerCase() === normalizedSlug;
  return {
    ...base,
    slug,
    displayName: base.displayName,
    host: `${slug}.partner.invalid`,
    tagline: `${base.tagline} · 等待後端合作入口啟用`,
    theme: isKnownBrand ? base.theme : PARTNER_DEFAULT_THEME,
  };
}

function matchBrandTemplate(
  entry: Pick<
    PartnerChannelEntryRecord,
    | "entrySlug"
    | "displayName"
    | "programCode"
    | "bankCode"
    | "entryHost"
    | "businessDispatchSubtype"
  >,
): PartnerBrandTemplate | undefined {
  const candidates = [
    entry.entrySlug,
    entry.entryHost,
    entry.programCode,
    entry.bankCode,
    entry.displayName,
    entry.businessDispatchSubtype,
  ]
    .filter((candidate): candidate is string => Boolean(candidate?.trim()))
    .map((candidate) => candidate.toLowerCase());

  return Object.values(BRAND_TEMPLATES).find((brand) =>
    candidates.some((candidate) => {
      return (
        candidate === brand.slug.toLowerCase() ||
        candidate === brand.code.toLowerCase() ||
        candidate === brand.host.toLowerCase() ||
        candidate.includes(brand.slug.toLowerCase()) ||
        candidate.includes(brand.code.toLowerCase()) ||
        candidate.includes(brand.bankName.toLowerCase()) ||
        candidate.includes(brand.programName.toLowerCase())
      );
    }),
  );
}

export function resolvePartnerBrand(
  entry: Pick<
    PartnerChannelEntryRecord,
    | "entrySlug"
    | "displayName"
    | "programCode"
    | "bankCode"
    | "themeAccent"
    | "entryHost"
    | "businessDispatchSubtype"
    | "brandingMetadata"
  >,
): PartnerBrandTemplate {
  const base =
    matchBrandTemplate(entry) ?? fallbackBrandTemplate(entry.entrySlug);
  const displayName =
    entry.brandingMetadata?.displayName?.trim() || entry.displayName;
  const accent = entry.themeAccent?.trim() || base.primary;
  const hotlinePhone =
    entry.brandingMetadata?.supportPhone?.trim() || base.hotline.phone;
  const supportEmail = entry.brandingMetadata?.supportEmail?.trim();

  return {
    ...base,
    slug: entry.entrySlug,
    displayName,
    host: entry.entryHost?.trim() || base.host,
    bankName: entry.bankCode?.trim() || base.bankName,
    programName: entry.programCode?.trim() || base.programName,
    tagline: supportEmail ? `${base.tagline} · ${supportEmail}` : base.tagline,
    primary: accent,
    accent,
    theme: {
      ...base.theme,
      accentText: accent,
      accentSoft: `${accent}1A`,
    },
    hotline: {
      ...base.hotline,
      phone: hotlinePhone,
      note: supportEmail
        ? `${base.hotline.note} · ${supportEmail}`
        : base.hotline.note,
    },
  };
}

export async function getPublicPartnerEntry(
  entrySlug: string,
): Promise<PartnerChannelEntryRecord> {
  const entry = await requestAuthority<PartnerChannelEntryRecord>(
    `/api/partner/entries/${encodeURIComponent(entrySlug)}`,
  );
  return normalizePartnerEntry(entry);
}

export async function getPartnerRouteContext(
  tenantSlug: string,
  options?: {
    allowInactive?: boolean;
    allowMissing?: boolean;
    allowAuthorityOutage?: boolean;
  },
): Promise<PartnerRouteContext> {
  try {
    const { cacheHit, envelope } =
      await requestPartnerEntryAuthorityEnvelope(tenantSlug);
    const entry = normalizePartnerEntry(envelope.data);
    return {
      brand: resolvePartnerBrand(entry),
      entry,
      inactive: false,
      provenance: {
        source: cacheHit ? "authority_cache" : "authority",
        requestId: normalizeEnvelopeRequestId(envelope.meta),
        timestamp: envelope.meta.timestamp,
        entryUpdatedAt: entry.updatedAt || null,
        auditSource: entry.auditMetadata.source,
        auditRequestId: entry.auditMetadata.requestId,
        fallbackCode: null,
        fallbackStatus: null,
      },
    };
  } catch (error) {
    if (
      error instanceof PartnerAuthorityError &&
      canUseLocalPartnerShellFallback(error, options)
    ) {
      return {
        brand: fallbackBrandTemplate(tenantSlug),
        entry: null,
        inactive: true,
        provenance: {
          source: "local_fallback",
          requestId: null,
          timestamp: null,
          entryUpdatedAt: null,
          auditSource: null,
          auditRequestId: null,
          fallbackCode: error.code,
          fallbackStatus: error.status,
        },
      };
    }
    throw error;
  }
}

export async function createPartnerBootstrapSession(
  command: CreatePartnerBootstrapSessionCommand,
): Promise<PartnerBootstrapSession> {
  return requestAuthority<PartnerBootstrapSession>(
    "/api/auth/partner/bootstrap-session",
    {
      method: "POST",
      body: JSON.stringify(command),
    },
  );
}

export async function createPartnerIngressHandoff(
  command: CreatePartnerIngressHandoffCommand,
): Promise<PartnerIngressHandoffSession> {
  return requestAuthority<PartnerIngressHandoffSession>(
    "/api/partner/ingress/handoff",
    {
      method: "POST",
      body: JSON.stringify(command),
    },
  );
}

export async function verifyPartnerEligibility(
  session: PartnerSessionRecord,
  command: Omit<VerifyPartnerEligibilityCommand, "entrySlug">,
): Promise<PartnerEligibilityVerificationRecord> {
  return requestAuthority<PartnerEligibilityVerificationRecord>(
    "/api/partner/eligibility/verify",
    {
      method: "POST",
      headers: buildPartnerHeaders(session),
      body: JSON.stringify({
        ...command,
        entrySlug: session.partnerEntry.entrySlug,
      } satisfies VerifyPartnerEligibilityCommand),
    },
  );
}

export async function getPartnerEligibility(
  session: PartnerSessionRecord,
  verificationId: string,
): Promise<PartnerEligibilityVerificationRecord> {
  return requestAuthority<PartnerEligibilityVerificationRecord>(
    "/api/partner/eligibility/" + encodeURIComponent(verificationId),
    { method: "GET", headers: buildPartnerHeaders(session) },
  );
}

export async function createPartnerBooking(
  session: PartnerSessionRecord,
  command: CreateTenantBookingCommand,
): Promise<{ booking: BookingRecord; order: OwnedOrderRecord }> {
  return requestAuthority<{ booking: BookingRecord; order: OwnedOrderRecord }>(
    "/api/partner/bookings",
    {
      method: "POST",
      headers: buildPartnerHeaders(session),
      body: JSON.stringify(command),
    },
  );
}

export async function listPartnerBookings(
  session: PartnerSessionRecord,
  query: Pick<TenantBookingListQuery, "page" | "pageSize" | "status"> = {},
): Promise<TenantBookingsPageRecord> {
  const params = new URLSearchParams();
  if (query.page !== undefined) params.set("page", String(query.page));
  if (query.pageSize !== undefined)
    params.set("pageSize", String(query.pageSize));
  if (query.status !== undefined) params.set("status", String(query.status));
  return requestAuthority<TenantBookingsPageRecord>(
    "/api/partner/bookings?" + params.toString(),
    { method: "GET", headers: buildPartnerHeaders(session) },
  );
}

export type PartnerBookingCollection = {
  items: BookingRecord[];
  totalItems: number;
  pagesRead: number;
  complete: boolean;
  issues: Array<
    "pagination_changed" | "duplicate_booking" | "item_count_mismatch"
  >;
};

/** Read every original scoped page; pagination drift keeps the summary partial. */
export async function listAllPartnerBookings(
  session: PartnerSessionRecord,
  currentPage?: TenantBookingsPageRecord,
): Promise<PartnerBookingCollection> {
  const pageSize = 20;
  const first =
    currentPage?.pagination.page === 1 &&
    currentPage.pagination.pageSize === pageSize
      ? currentPage
      : await listPartnerBookings(session, { page: 1, pageSize });
  const { totalItems, totalPages } = first.pagination;
  const items = new Map<string, BookingRecord>();
  const orderBookings = new Map<string, string>();
  const issues = new Set<PartnerBookingCollection["issues"][number]>();
  let pagesRead = 0;
  const append = (result: TenantBookingsPageRecord, page: number) => {
    pagesRead += 1;
    const info = result.pagination;
    if (
      info.page !== page ||
      info.pageSize !== pageSize ||
      info.totalItems !== totalItems ||
      info.totalPages !== totalPages ||
      !Number.isSafeInteger(totalItems) ||
      totalItems < 0 ||
      totalPages !== Math.ceil(totalItems / pageSize)
    ) {
      issues.add("pagination_changed");
    }
    for (const booking of result.items) {
      if (items.has(booking.bookingId)) issues.add("duplicate_booking");
      else items.set(booking.bookingId, booking);
      const previousBooking = orderBookings.get(booking.orderId);
      if (previousBooking && previousBooking !== booking.bookingId)
        issues.add("duplicate_booking");
      orderBookings.set(booking.orderId, booking.bookingId);
    }
    const expectedItems = Math.min(
      pageSize,
      Math.max(0, totalItems - (page - 1) * pageSize),
    );
    if (result.items.length !== expectedItems)
      issues.add("item_count_mismatch");
  };
  append(first, 1);
  // Freeze the initial page range rather than following an ever-growing list.
  for (let page = 2; page <= totalPages && issues.size === 0; page += 1) {
    append(await listPartnerBookings(session, { page, pageSize }), page);
  }
  if (items.size !== totalItems) issues.add("item_count_mismatch");
  return {
    items: [...items.values()],
    totalItems,
    pagesRead,
    complete: issues.size === 0,
    issues: [...issues],
  };
}

export async function getPartnerConfirmation(
  session: PartnerSessionRecord,
  bookingId: string,
): Promise<BookingRecord> {
  return requestAuthority<BookingRecord>(
    `/api/partner/bookings/${encodeURIComponent(bookingId)}`,
    {
      method: "GET",
      headers: buildPartnerHeaders(session),
    },
  );
}

export async function cancelPartnerBooking(
  session: PartnerSessionRecord,
  bookingId: string,
  command: CancelOwnedOrderCommand = {},
  idempotencyKey?: string,
): Promise<BookingRecord> {
  return requestAuthority<BookingRecord>(
    `/api/partner/bookings/${encodeURIComponent(bookingId)}/cancel`,
    {
      method: "POST",
      headers: {
        ...buildPartnerHeaders(session),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      body: JSON.stringify(command),
    },
  );
}

export async function getPartnerTrip(
  session: PartnerSessionRecord,
  orderId: string,
): Promise<PartnerOrderReadRecord> {
  return requestAuthority<PartnerOrderReadRecord>(
    `/api/partner/orders/${encodeURIComponent(orderId)}`,
    {
      method: "GET",
      headers: buildPartnerHeaders(session),
    },
  );
}

/** Passenger electronic-payment records do not represent partner settlement. */
export async function getPartnerReceipt(
  session: PartnerSessionRecord,
  orderId: string,
): Promise<PartnerOrderReceiptRecord> {
  return requestAuthority<PartnerOrderReceiptRecord>(
    "/api/partner/orders/" + encodeURIComponent(orderId) + "/receipt",
    {
      method: "GET",
      headers: buildPartnerHeaders(session),
    },
  );
}

/** Normal Partner utility reads use the same server-only bearer and Cloud Run transport. */
export async function getPartnerGeoHealth(session: PartnerSessionRecord) {
  return requestAuthority<GeoProviderHealthResponse>("/api/geo/health", {
    method: "GET",
    headers: buildPartnerHeaders(session),
  });
}
export async function searchPartnerGeo(
  session: PartnerSessionRecord,
  query: SearchGeoQuery,
) {
  const params = new URLSearchParams({
    q: query.q,
    surface: "partner_booking",
  });
  if (query.locale) params.set("locale", query.locale);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.near) {
    params.set("nearLat", String(query.near.lat));
    params.set("nearLng", String(query.near.lng));
  }
  if (session.identity.actorId !== null)
    params.set("requestedByActorId", session.identity.actorId);
  return requestAuthority<GeoSearchResponse>("/api/geo/search?" + params, {
    method: "GET",
    headers: buildPartnerHeaders(session),
  });
}
export async function resolvePartnerGeo(
  session: PartnerSessionRecord,
  command: ResolveAddressCommand,
) {
  return requestAuthority<GeoResolveResponse>("/api/geo/resolve", {
    method: "POST",
    headers: buildPartnerHeaders(session),
    body: JSON.stringify(command),
  });
}
export async function reversePartnerGeo(
  session: PartnerSessionRecord,
  command: ReverseGeocodeCommand,
) {
  return requestAuthority<GeoReverseResponse>("/api/geo/reverse", {
    method: "POST",
    headers: buildPartnerHeaders(session),
    body: JSON.stringify(command),
  });
}
export async function routePartnerGeo(
  session: PartnerSessionRecord,
  command: ComputeGeoRouteCommand,
) {
  return requestAuthority<GeoRouteResponse>("/api/geo/route", {
    method: "POST",
    headers: buildPartnerHeaders(session),
    body: JSON.stringify(command),
  });
}

/** Read the principal of this exact BFF bearer; this does not create a session. */
export type PartnerPrincipalReadback =
  | {
      availability: "available";
      source: "api_auth_session";
      actorId: string;
      actorType: "referral_passenger";
      realm: "partner";
      roles: string[];
      tenantId: string | null;
      partnerId: string | null;
      partnerProgramId: string | null;
      partnerEntrySlug: string;
      requestId: string | null;
    }
  | {
      availability: "unavailable";
      source: "api_auth_session";
      reason: string;
    };

export function getPartnerPrincipalReadback(session: PartnerSessionRecord) {
  return readPartnerPrincipal(session, session.identity.actorId);
}

// A cookie holds only the opaque bearer. Resolve its actor from the API before
// using it for booking or map requests, preserving the entry scope checks.
export async function resolvePartnerSiteSession(
  accessToken: string,
  entry: PartnerChannelEntryRecord,
): Promise<PartnerSessionRecord | null> {
  const session = createPartnerSessionFromAccessToken(accessToken, entry);
  const principal = await readPartnerPrincipal(session, undefined);
  if (principal.availability !== "available") return null;
  session.identity.actorId = principal.actorId;
  return session;
}

async function readPartnerPrincipal(
  session: PartnerSessionRecord,
  expectedActorId: string | null | undefined,
): Promise<PartnerPrincipalReadback> {
  const unavailable = (reason: string): PartnerPrincipalReadback => ({
    availability: "unavailable",
    source: "api_auth_session",
    reason,
  });
  try {
    const envelope = await requestAuthorityEnvelope<{
      active: boolean;
      identity: IdentityContext;
    }>("/api/auth/session", {
      method: "GET",
      headers: buildPartnerHeaders(session),
    });
    const identity = envelope.data?.identity;
    if (envelope.data?.active !== true || !identity)
      return unavailable("PARTNER_PRINCIPAL_INACTIVE");
    // Read consistency, not a new authorization policy: the original order
    // reads remain authoritative and remain readable if this observation fails.
    if (
      identity.actorType !== "referral_passenger" ||
      identity.realm !== "partner" ||
      typeof identity.actorId !== "string" ||
      identity.actorId.length === 0 ||
      (expectedActorId !== undefined && identity.actorId !== expectedActorId) ||
      identity.tenantId !== session.identity.tenantId ||
      (identity.partnerId ?? null) !== (session.identity.partnerId ?? null) ||
      (identity.partnerProgramId ?? null) !==
        (session.identity.partnerProgramId ?? null) ||
      !identity.partnerEntrySlug ||
      identity.partnerEntrySlug !== session.partnerEntry.entrySlug ||
      !Array.isArray(identity.roles) ||
      !identity.roles.includes("referral_passenger")
    )
      return unavailable("PARTNER_PRINCIPAL_READBACK_MISMATCH");
    return {
      availability: "available",
      source: "api_auth_session",
      actorId: identity.actorId,
      actorType: identity.actorType,
      realm: identity.realm,
      roles: [...identity.roles],
      tenantId: identity.tenantId ?? null,
      partnerId: identity.partnerId ?? null,
      partnerProgramId: identity.partnerProgramId ?? null,
      partnerEntrySlug: identity.partnerEntrySlug,
      requestId: normalizeEnvelopeRequestId(envelope.meta),
    };
  } catch (error) {
    return unavailable(
      error instanceof PartnerAuthorityError
        ? error.code
        : "PARTNER_PRINCIPAL_UNAVAILABLE",
    );
  }
}
