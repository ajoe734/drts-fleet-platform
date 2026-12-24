import { OWNED_ORDER_STATUSES, type OwnedOrderStatus } from "@drts/contracts";
import type {
  LayerBDeliveryRecord,
  LayerCAuthorization,
  LayerCClickHandoffRecord,
  LayerCDedupeVerificationRecord,
  LayerCDeviceDeliveryRecord,
  LayerCEvidence,
  LayerCNegativeSecurityEvidence,
} from "./evidence";
import {
  LAYER_B_READBACK_QUERIES,
  LAYER_B_READBACK_TRANSACTION_SQL,
  normalizeTimestamptzToUtcIso,
  type LayerBFieldSourceEntry,
  type LayerBReadbackIssue,
  type LayerBReadbackMissingItem,
  type LayerBReadbackQueryClient,
  type OrderPartnerNotificationRouteRow,
} from "./layer-b-readback";

/**
 * Read-only Layer C click-handoff readback and pure assembler for
 * SR-LIVE-PUSH-001-DEV-6 (handback target: SR-LIVE-PUSH-001).
 *
 * Design guarantees:
 * - Part A (`readLayerCHandoffRows`) reuses Layer B's read-only transaction
 *   statements and its `orderPartnerNotificationRoutes` query (imported, not
 *   copied). It never selects `artifact_hash`, `drts_passenger_id`, `entry_host`
 *   or the raw `record` JSON; only the de-identified columns listed below.
 * - Part B (`assembleLayerCEvidence`) is pure: no I/O, no wall clock, no
 *   defaults. Anything the database does not store (device receipt, click and
 *   open times, resolve HTTP status, session issuance, replay statuses, partner
 *   resend records, negative security cases) must come from a capture record;
 *   when it is absent it is listed in `missing[]`, never inferred.
 * - A click is matched to a handoff row by order + entry + partnerUserRef +
 *   `issued_at` inside `[clickedAtUtc, openedAtUtc]`. Zero or multiple matches
 *   are reported as `handoff_not_uniquely_matched`; the latest row is never
 *   picked. Device/DB clocks are never corrected: out-of-order timestamps are
 *   reported.
 * - `consumed_at` only proves the handoff was consumed. Session issuance comes
 *   from a capture (`freshHttpOnlySessionIssued`) only.
 * - Does NOT alter `evidence.ts` verdicts and does NOT satisfy any live
 *   acceptance gate (real endpoint, device delivery, click evidence) by itself.
 */

export const LAYER_C_READBACK_QUERIES = Object.freeze({
  referralEmbedHandoffs: [
    "SELECT entry_slug, partner_user_ref, tenant_id, partner_id,",
    "issued_at, expires_at, consumed_at,",
    "record->'navigationContext'->>'orderId' AS navigation_order_id,",
    "record->'navigationContext'->>'screen' AS navigation_screen",
    "FROM admin.phase1_referral_embed_handoffs",
    "WHERE entry_slug = $1",
    "AND record->'navigationContext'->>'orderId' = ANY($2::varchar[])",
    "ORDER BY issued_at ASC, handoff_id ASC",
  ].join(" "),
  orderPartnerNotificationRoutes:
    LAYER_B_READBACK_QUERIES.orderPartnerNotificationRoutes,
});

export interface ReferralEmbedHandoffRow {
  entry_slug: string;
  partner_user_ref: string;
  tenant_id: string | null;
  partner_id: string | null;
  issued_at: string | Date;
  expires_at: string | Date;
  consumed_at: string | Date | null;
  navigation_order_id: string | null;
  navigation_screen: string | null;
}

export interface LayerCPersistentRows {
  handoffRows: readonly ReferralEmbedHandoffRow[];
  routeRows: readonly OrderPartnerNotificationRouteRow[];
}

export interface ReadLayerCPersistentRowsInput {
  entrySlug: string;
  orderIds: readonly string[];
}

export async function readLayerCPersistentRows(
  client: LayerBReadbackQueryClient,
  input: ReadLayerCPersistentRowsInput,
): Promise<LayerCPersistentRows> {
  if (!isNonEmptyString(input.entrySlug)) {
    throw new Error("entrySlug must be a non-empty string");
  }
  if (
    !Array.isArray(input.orderIds) ||
    input.orderIds.length === 0 ||
    input.orderIds.some((id) => !isNonEmptyString(id))
  ) {
    throw new Error("orderIds must be a non-empty list of non-empty strings");
  }
  const orderIds = Array.from(new Set(input.orderIds));
  try {
    await client.query(LAYER_B_READBACK_TRANSACTION_SQL.begin);
    const handoffRes = await client.query<ReferralEmbedHandoffRow>(
      LAYER_C_READBACK_QUERIES.referralEmbedHandoffs,
      [input.entrySlug, orderIds],
    );
    const routeRes = await client.query<OrderPartnerNotificationRouteRow>(
      LAYER_C_READBACK_QUERIES.orderPartnerNotificationRoutes,
      [orderIds],
    );
    await client.query(LAYER_B_READBACK_TRANSACTION_SQL.commit);
    return { handoffRows: handoffRes.rows, routeRows: routeRes.rows };
  } catch {
    try {
      await client.query(LAYER_B_READBACK_TRANSACTION_SQL.rollback);
    } catch {
      // The original failure is what matters.
    }
    // Fixed message: never echo driver text, parameters or row values.
    throw new Error("Layer C persistent readback failed and was rolled back");
  }
}

export type LayerCFieldSourceKind = LayerBFieldSourceEntry["sourceKind"];

/** Field-to-source map for `layerC.clickHandoffs[]` (and pass-through blocks). */
export const LAYER_C_FIELD_SOURCE_TABLE: readonly LayerBFieldSourceEntry[] =
  Object.freeze([
    entry(
      "candidateSha",
      "caller_provenance",
      "caller_input",
      "candidateSha",
      "SR-LIVE-PUSH-001",
      "Full SHA supplied by caller; evaluator checks it against Layer B.",
    ),
    entry(
      "deployedSha",
      "caller_provenance",
      "caller_input",
      "deployedSha",
      "SR-LIVE-PUSH-001",
      "Full SHA supplied by caller.",
    ),
    entry(
      "notificationId",
      "capture_required",
      "click capture",
      "notificationId",
      "V0099/V0105",
      "Handoff rows carry no notification id; correlated through Layer B delivery.",
    ),
    entry(
      "receiptId",
      "capture_required",
      "click capture",
      "receiptId",
      "V0105",
      "Must equal Layer B deliveryContext.receiptId for the same notificationId.",
    ),
    entry(
      "orderId",
      "database",
      "admin.phase1_referral_embed_handoffs",
      "record.navigationContext.orderId",
      "V0067",
      "Must equal Layer B delivery orderId and V0104 route order_id.",
    ),
    entry(
      "rideRef",
      "database",
      "mobility.phase1_order_partner_notification_routes",
      "ride_ref",
      "V0104",
      "Route row; must equal Layer B delivery rideRef.",
    ),
    entry(
      "entrySlug",
      "database",
      "admin.phase1_referral_embed_handoffs",
      "entry_slug",
      "V0067",
      "Must equal Layer B delivery and route entry_slug.",
    ),
    entry(
      "deviceCode",
      "capture_required",
      "click capture",
      "deviceCode",
      "SR-LIVE-PUSH-001 §3 C",
      "Device is not stored in the database.",
    ),
    entry(
      "partnerUserRef",
      "database",
      "admin.phase1_referral_embed_handoffs",
      "partner_user_ref",
      "V0067",
      "De-identified reference; must equal route partner_user_ref and Layer B delivery.",
    ),
    entry(
      "authenticatedPartnerUserRef",
      "capture_required",
      "click capture",
      "authenticatedPartnerUserRef",
      "evidence.ts LayerCClickHandoffRecord",
      "Optional observed authenticated resident ref; when present must equal Layer B partnerUserRef.",
    ),
    entry(
      "resolvedPartnerUserRef",
      "capture_required",
      "click capture",
      "resolvedPartnerUserRef",
      "evidence.ts LayerCClickHandoffRecord",
      "Optional observed resolved resident ref; when present must equal Layer B partnerUserRef.",
    ),
    entry(
      "appState",
      "capture_required",
      "click capture",
      "appState",
      "SR-LIVE-PUSH-001 §3 C",
      "background or cold_start, must equal device delivery appState.",
    ),
    entry(
      "clickedAtUtc",
      "capture_required",
      "click capture",
      "clickedAtUtc",
      "SR-LIVE-PUSH-001 §3 C",
      "Device clock; never corrected.",
    ),
    entry(
      "openedAtUtc",
      "capture_required",
      "click capture",
      "openedAtUtc",
      "SR-LIVE-PUSH-001 §3 C",
      "Device clock; never corrected.",
    ),
    entry(
      "resolveEndpoint",
      "capture_required",
      "click capture",
      "resolveEndpoint",
      "tenant-partner.controller.ts",
      "HTTP request path is not persisted.",
    ),
    entry(
      "resolveHttpStatus",
      "capture_required",
      "click capture",
      "resolveHttpStatus",
      "tenant-partner.controller.ts",
      "HTTP status is not persisted.",
    ),
    entry(
      "handoffTtlSeconds",
      "database_derived",
      "admin.phase1_referral_embed_handoffs",
      "(expires_at - issued_at) in seconds",
      "V0067",
      "Computed from the row, never from a caller-supplied value.",
    ),
    entry(
      "singleUse",
      "database_derived",
      "admin.phase1_referral_embed_handoffs",
      "consumed_at IS NOT NULL",
      "referral-embed-handoff.repository.ts consume()",
      "consume() only updates rows with consumed_at IS NULL; consumed_at proves consumption, not session issuance.",
    ),
    entry(
      "freshHttpOnlySessionIssued",
      "capture_required",
      "click capture",
      "freshHttpOnlySessionIssued",
      "tenant-partner.service.ts",
      "Consumption can still be refused afterwards (entry disabled, ownership changed, identity link revoked), so consumed_at never implies issuance.",
    ),
    entry(
      "stalePayloadIgnored",
      "capture_required",
      "click capture",
      "stalePayloadIgnored",
      "SR-LIVE-PUSH-001 §3 C",
      "Observed on the device/BFF.",
    ),
    entry(
      "handoffArtifactRedacted",
      "capture_required",
      "click capture",
      "handoffArtifactRedacted",
      "SR-LIVE-PUSH-001 §2",
      "Observed in logs and captures; artifact value never enters evidence.",
    ),
    entry(
      "latestOrderStatus",
      "capture_required",
      "click capture",
      "orderStatusAtClick",
      "SR-LIVE-PUSH-001 §3 C",
      "Order status at click time; current DB status may differ.",
    ),
    entry(
      "landedView",
      "database",
      "admin.phase1_referral_embed_handoffs",
      "record.navigationContext.screen",
      "V0067",
      "Cross-checked against orderStatusAtClick.",
    ),
    entry(
      "replayRejected.getNavigationStatus",
      "capture_required",
      "click capture",
      "replayRejected.getNavigationStatus",
      "SR-LIVE-PUSH-001 §3 C",
      "Replay HTTP status is not persisted.",
    ),
    entry(
      "replayRejected.postSessionExchangeStatus",
      "capture_required",
      "click capture",
      "replayRejected.postSessionExchangeStatus",
      "SR-LIVE-PUSH-001 §3 C",
      "Replay HTTP status is not persisted.",
    ),
    entry(
      "authorization",
      "capture_required",
      "capture",
      "authorization",
      "SR-LIVE-PUSH-001 §3 C",
      "Approval, devices and platforms; pass-through.",
    ),
    entry(
      "deviceDeliveries[]",
      "capture_required",
      "capture",
      "deviceDeliveries",
      "SR-LIVE-PUSH-001 §3 C",
      "Device receipt is not persisted; pass-through.",
    ),
    entry(
      "dedupeVerifications[]",
      "capture_required",
      "capture",
      "dedupeVerifications",
      "SR-LIVE-PUSH-001 §3 C",
      "Partner resend records; pass-through.",
    ),
    entry(
      "negativeSecurity",
      "capture_required",
      "capture",
      "negativeSecurity",
      "SR-LIVE-PUSH-001 §3 C-4",
      "Seven negative cases; pass-through.",
    ),
  ]);

function entry(
  evidencePath: string,
  sourceKind: LayerCFieldSourceKind,
  tableOrSource: string,
  columnOrKey: string,
  migrationOrContractRef: string,
  notes: string,
): LayerBFieldSourceEntry {
  return {
    evidencePath,
    sourceKind,
    tableOrSource,
    columnOrKey,
    migrationOrContractRef,
    notes,
  };
}

export interface LayerCClickCapture {
  notificationId?: string;
  receiptId?: string;
  deviceCode?: string;
  appState?: "background" | "cold_start";
  clickedAtUtc?: string;
  openedAtUtc?: string;
  resolveEndpoint?: string;
  resolveHttpStatus?: number;
  freshHttpOnlySessionIssued?: boolean;
  stalePayloadIgnored?: boolean;
  handoffArtifactRedacted?: boolean;
  orderStatusAtClick?: OwnedOrderStatus;
  /** Optional observed view; when present it must equal the stored screen. */
  landedView?: "trip" | "cancelled" | "receipt";
  /** Optional observed identities; when present they must equal Layer B. */
  authenticatedPartnerUserRef?: string;
  resolvedPartnerUserRef?: string;
  replayRejected?: {
    getNavigationStatus?: number;
    postSessionExchangeStatus?: number;
  };
}

export interface LayerCReadbackCaptures {
  authorization?: LayerCAuthorization;
  deviceDeliveries?: readonly LayerCDeviceDeliveryRecord[];
  dedupeVerifications?: readonly LayerCDedupeVerificationRecord[];
  clickHandoffs?: readonly LayerCClickCapture[];
  negativeSecurity?: LayerCNegativeSecurityEvidence;
}

export type LayerCEvidenceSource = "live_authorized" | "synthetic_offline";

export interface AssembleLayerCEvidenceInput {
  evidenceSource: LayerCEvidenceSource;
  isSynthetic: boolean;
  candidateSha: string;
  deployedSha: string;
  rows: LayerCPersistentRows;
  /** Layer B deliveries (e.g. `assembleLayerBEvidence(...).layerB.deliveries`). */
  layerBDeliveries: readonly LayerBDeliveryRecord[];
  captures: LayerCReadbackCaptures;
}

export type AssembleLayerCEvidenceResult =
  | {
      ok: true;
      layerC: LayerCEvidence;
      missing: [];
      issues: [];
    }
  | {
      ok: false;
      layerC: null;
      missing: LayerBReadbackMissingItem[];
      issues: LayerBReadbackIssue[];
    };

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const CANCELLED_STATUSES = new Set<string>([
  "cancelled",
  "dispatch_failed",
  "dispatch_timeout",
  "no_supply",
]);
const OWNED_STATUS_SET = new Set<string>(OWNED_ORDER_STATUSES);
const NEGATIVE_CASES = [
  "logoutRevoked",
  "accountSwitch",
  "wrongEntrySlug",
  "replayConsumedArtifact",
  "expiredArtifact",
  "expiredWebViewSessionWithAuthenticatedPartner",
  "unauthenticatedPartner",
] as const;
// Key names / value shapes that must never travel through Layer C evidence.
const FORBIDDEN_KEY_RE =
  /artifact|cookie|token|passengerid|passenger_id|passengersubject|passenger_subject|destinationurl|loginurl|sessionid|session_id|authorization_header/i;
const FORBIDDEN_VALUE_RE =
  /artifact["'\\]*\s*(=|:|%3a|%3d)|notification-navigation(\?|%3f)|set-cookie|\bcookie["'\\]*\s*[:=]|drts_[a-z_]*(session|bearer)|(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|passenger_[0-9a-f]{8}|https?(:|%3a)(\/|%2f){2}/i;

const ALLOWED_ARTIFACT_NAMED_KEYS = new Set([
  "handoffArtifactRedacted",
  "replayConsumedArtifact",
  "expiredArtifact",
]);

const CLICK_CAPTURE_KEYS = new Set([
  "notificationId",
  "receiptId",
  "deviceCode",
  "appState",
  "clickedAtUtc",
  "openedAtUtc",
  "resolveEndpoint",
  "resolveHttpStatus",
  "freshHttpOnlySessionIssued",
  "stalePayloadIgnored",
  "handoffArtifactRedacted",
  "orderStatusAtClick",
  "landedView",
  "replayRejected",
  "authenticatedPartnerUserRef",
  "resolvedPartnerUserRef",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrictBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function expectedScreen(status: string): "trip" | "cancelled" | "receipt" {
  if (status === "completed") return "receipt";
  if (CANCELLED_STATUSES.has(status)) return "cancelled";
  return "trip";
}

function utcMs(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const iso =
    value instanceof Date
      ? Number.isNaN(value.getTime())
        ? null
        : value.toISOString()
      : normalizeTimestamptzToUtcIso(value);
  return iso === null ? null : Date.parse(iso);
}

function strictUtcMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  return utcMs(value);
}

function safeKey(key: string): string {
  return KNOWN_PATH_KEYS.has(key) ? key : "<key>";
}

type FieldKind =
  | "string"
  | "boolean"
  | "int"
  | readonly string[]
  | { arrayOf: FieldKind }
  | { object: FieldSpec };
type FieldSpec = Record<string, { kind: FieldKind; optional?: boolean }>;
const req = (kind: FieldKind) => ({ kind });
const opt = (kind: FieldKind) => ({ kind, optional: true });
const PLATFORMS = ["ios", "android"] as const;
const APP_STATES = ["background", "cold_start"] as const;

const DEVICE_SPEC: FieldSpec = {
  deviceCode: req("string"),
  platform: req(PLATFORMS),
  osVersion: req("string"),
  notificationPermission: req(["granted", "denied"]),
  testResidentAccountCode: req("string"),
  partnerUserRef: req("string"),
};
const AUTHORIZATION_SPEC: FieldSpec = {
  authorized: req("boolean"),
  approvalRef: req("string"),
  partnerCode: req("string"),
  endpointCode: req("string"),
  nativeAppVersion: req("string"),
  supportedPlatforms: req({ arrayOf: PLATFORMS }),
  verifiedPlatforms: req({ arrayOf: PLATFORMS }),
  singlePlatformLimitationNote: opt("string"),
  devices: req({ arrayOf: { object: DEVICE_SPEC } }),
};
const DEVICE_DELIVERY_SPEC: FieldSpec = {
  candidateSha: req("string"),
  deployedSha: req("string"),
  notificationId: req("string"),
  deliveryId: req("string"),
  receiptId: req("string"),
  orderId: req("string"),
  rideRef: req("string"),
  entrySlug: req("string"),
  deviceCode: req("string"),
  platform: req(PLATFORMS),
  appState: req(APP_STATES),
  deliveryStage: req("string"),
  deviceObservationRef: req("string"),
  partnerAcceptedAtUtc: req("string"),
  deviceReceivedAtUtc: req("string"),
};
const DEDUPE_SPEC: FieldSpec = {
  notificationId: req("string"),
  deviceCode: req("string"),
  resendAttemptCount: req("int"),
  renderedCountOnDevice: req("int"),
  observedAtUtc: opt("string"),
  resendSource: opt(["layer_b_retry", "partner_resend"]),
  partnerResendDispatches: opt({
    arrayOf: {
      object: {
        resendIndex: req("int"),
        dispatchedAtUtc: req("string"),
        providerDispatchRef: req("string"),
      },
    },
  }),
};
const NEGATIVE_SPECS: Record<(typeof NEGATIVE_CASES)[number], FieldSpec> = {
  logoutRevoked: {
    httpStatus: req("int"),
    sessionCleared: req("boolean"),
    autoCreatedOrder: req("boolean"),
    orderEnumerated: req("boolean"),
  },
  accountSwitch: {
    httpStatus: req("int"),
    existingSessionUnchanged: req("boolean"),
    autoCreatedOrder: req("boolean"),
    orderEnumerated: req("boolean"),
  },
  wrongEntrySlug: {
    httpStatus: req("int"),
    existingSessionUnchanged: req("boolean"),
    autoCreatedOrder: req("boolean"),
    orderEnumerated: req("boolean"),
  },
  replayConsumedArtifact: {
    getNavigationStatus: req("int"),
    postSessionExchangeStatus: req("int"),
    autoCreatedOrder: req("boolean"),
  },
  expiredArtifact: {
    getNavigationStatus: req("int"),
    postSessionExchangeStatus: req("int"),
    autoCreatedOrder: req("boolean"),
  },
  expiredWebViewSessionWithAuthenticatedPartner: {
    resolveHttpStatus: req("int"),
    freshHttpOnlySessionIssued: req("boolean"),
  },
  unauthenticatedPartner: {
    httpStatus: req("int"),
    freshHttpOnlySessionIssued: req("boolean"),
    autoCreatedOrder: req("boolean"),
    orderEnumerated: req("boolean"),
  },
};

function specKeys(spec: FieldSpec): string[] {
  return Object.entries(spec).flatMap(([name, { kind }]) => {
    const inner =
      typeof kind === "object" && "arrayOf" in kind ? kind.arrayOf : kind;
    return typeof inner === "object" && "object" in inner
      ? [name, ...specKeys(inner.object)]
      : [name];
  });
}

/** Only contract field names may appear in an issue path. */
const KNOWN_PATH_KEYS = new Set<string>([
  "authorization",
  "deviceDeliveries",
  "dedupeVerifications",
  "clickHandoffs",
  "negativeSecurity",
  ...NEGATIVE_CASES,
  ...CLICK_CAPTURE_KEYS,
  "entry_slug",
  "partner_user_ref",
  "tenant_id",
  "partner_id",
  "issued_at",
  "expires_at",
  "consumed_at",
  "navigation_order_id",
  "navigation_screen",
  "order_id",
  "ride_ref",
  "notification_policy_version",
  "created_at",
  ...specKeys(AUTHORIZATION_SPEC),
  ...specKeys(DEVICE_DELIVERY_SPEC),
  ...specKeys(DEDUPE_SPEC),
  ...Object.values(NEGATIVE_SPECS).flatMap(specKeys),
]);

interface PickContext {
  missing: LayerBReadbackMissingItem[];
  issues: LayerBReadbackIssue[];
}

/**
 * Copies only the known, typed fields of a pass-through capture block.
 * Unknown fields are reported without echoing their names or values; absent
 * or null required fields are listed in `missing[]` per field.
 */
function pickKnown(
  value: unknown,
  spec: FieldSpec,
  path: string,
  ctx: PickContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(value)) return out;
  if (Object.keys(value).some((k) => !Object.hasOwn(spec, k))) {
    ctx.issues.push({
      code: "unknown_capture_field",
      path,
      message:
        "Capture block has fields that are not part of the evidence contract",
    });
  }
  for (const [name, { kind, optional }] of Object.entries(spec)) {
    const raw = value[name];
    const p = `${path}.${name}`;
    if (raw === undefined || raw === null) {
      if (!optional) {
        ctx.missing.push({
          path: p,
          source: "capture",
          reason: "Required capture field is absent or null",
        });
      }
      continue;
    }
    const picked = pickKind(raw, kind, p, ctx);
    if (picked !== undefined) out[name] = picked;
  }
  return out;
}

function pickKind(
  raw: unknown,
  kind: FieldKind,
  p: string,
  ctx: PickContext,
): unknown {
  const invalid = () => {
    ctx.issues.push({
      code: "click_capture_invalid",
      path: p,
      message: "Capture field has an invalid type or value",
    });
    return undefined;
  };
  if (kind === "string") return isNonEmptyString(raw) ? raw : invalid();
  if (kind === "boolean") return isStrictBoolean(raw) ? raw : invalid();
  if (kind === "int") return isInt(raw) ? raw : invalid();
  if (Array.isArray(kind)) {
    return typeof raw === "string" && (kind as readonly string[]).includes(raw)
      ? raw
      : invalid();
  }
  if ("arrayOf" in kind) {
    if (!Array.isArray(raw)) return invalid();
    const items: unknown[] = [];
    raw.forEach((item, i) => {
      const picked = pickKind(item, kind.arrayOf, `${p}[${i}]`, ctx);
      if (picked !== undefined) items.push(picked);
    });
    return items;
  }
  if (!isPlainObject(raw)) return invalid();
  return pickKnown(raw, (kind as { object: FieldSpec }).object, p, ctx);
}

function scanForbidden(
  value: unknown,
  path: string,
  issues: LayerBReadbackIssue[],
  depth = 0,
): void {
  if (depth > 12) return;
  if (typeof value === "string") {
    if (FORBIDDEN_VALUE_RE.test(value)) {
      issues.push({
        code: "forbidden_secret_material",
        path,
        message:
          "Value looks like a handoff artifact, cookie or login URL and was rejected",
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) =>
      scanForbidden(item, `${path}[${i}]`, issues, depth + 1),
    );
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (!ALLOWED_ARTIFACT_NAMED_KEYS.has(key) && FORBIDDEN_KEY_RE.test(key)) {
        issues.push({
          code: "forbidden_secret_material",
          // Never echo the field name: it may itself carry a token.
          path,
          message:
            "A field name is reserved for handoff tokens, hashes, passenger ids or cookies and is not accepted",
        });
        continue;
      }
      scanForbidden(child, `${path}.${safeKey(key)}`, issues, depth + 1);
    }
  }
}

/**
 * Part B: pure assembly. Returns a complete `LayerCEvidence` (no
 * `authorization` invention: the caller's capture is passed through) or
 * itemized `missing` / `issues`. Messages never contain input values.
 */
export function assembleLayerCEvidence(
  input: AssembleLayerCEvidenceInput,
): AssembleLayerCEvidenceResult {
  const missing: LayerBReadbackMissingItem[] = [];
  const issues: LayerBReadbackIssue[] = [];
  const raw = input as unknown as Record<string, unknown>;

  if (raw.evidenceSource === undefined || raw.evidenceSource === null) {
    missing.push({
      path: "evidenceSource",
      source: "caller",
      reason: "Caller must explicitly specify evidenceSource",
    });
  } else if (
    raw.evidenceSource !== "live_authorized" &&
    raw.evidenceSource !== "synthetic_offline"
  ) {
    issues.push({
      code: "invalid_provenance_combination",
      path: "evidenceSource",
      message:
        'evidenceSource must be "live_authorized" or "synthetic_offline"',
    });
  }
  if (raw.isSynthetic === undefined || raw.isSynthetic === null) {
    missing.push({
      path: "isSynthetic",
      source: "caller",
      reason: "Caller must explicitly specify isSynthetic",
    });
  } else if (!isStrictBoolean(raw.isSynthetic)) {
    issues.push({
      code: "invalid_provenance_combination",
      path: "isSynthetic",
      message: "isSynthetic must be a boolean",
    });
  } else if (
    (raw.evidenceSource === "synthetic_offline" ||
      raw.evidenceSource === "live_authorized") &&
    raw.isSynthetic !== (raw.evidenceSource === "synthetic_offline")
  ) {
    issues.push({
      code: "invalid_provenance_combination",
      path: "isSynthetic",
      message: "evidenceSource and isSynthetic disagree",
    });
  }
  for (const key of ["candidateSha", "deployedSha"] as const) {
    if (raw[key] === undefined || raw[key] === null) {
      missing.push({
        path: key,
        source: "caller",
        reason: `Caller must supply ${key}`,
      });
    } else if (
      typeof raw[key] !== "string" ||
      !FULL_SHA_RE.test(raw[key] as string)
    ) {
      issues.push({
        code: "invalid_sha",
        path: key,
        message: `${key} must be a full 40-char lowercase SHA`,
      });
    }
  }

  const captures = isPlainObject(raw.captures)
    ? (raw.captures as LayerCReadbackCaptures)
    : ({} as LayerCReadbackCaptures);
  const rows = isPlainObject(raw.rows)
    ? (raw.rows as unknown as LayerCPersistentRows)
    : ({ handoffRows: [], routeRows: [] } as LayerCPersistentRows);
  const handoffRows = Array.isArray(rows.handoffRows) ? rows.handoffRows : [];
  const routeRows = Array.isArray(rows.routeRows) ? rows.routeRows : [];
  const layerBDeliveries = Array.isArray(raw.layerBDeliveries)
    ? (raw.layerBDeliveries as readonly LayerBDeliveryRecord[])
    : [];

  scanForbidden(captures, "captures", issues);
  handoffRows.forEach((r, i) =>
    scanForbidden(r, `rows.handoffRows[${i}]`, issues),
  );
  routeRows.forEach((r, i) => scanForbidden(r, `rows.routeRows[${i}]`, issues));

  // ---- pass-through captures (known fields only) -------------------------
  const ctx: PickContext = { missing, issues };
  let authorization: LayerCAuthorization | undefined;
  if (captures.authorization === undefined || captures.authorization === null) {
    missing.push({
      path: "layerC.authorization",
      source: "capture",
      reason:
        "Layer C authorization (approval, devices, platforms) is not persisted and was not captured",
    });
  } else if (!isPlainObject(captures.authorization)) {
    issues.push({
      code: "click_capture_invalid",
      path: "layerC.authorization",
      message: "authorization must be an object",
    });
  } else {
    authorization = pickKnown(
      captures.authorization,
      AUTHORIZATION_SPEC,
      "layerC.authorization",
      ctx,
    ) as unknown as LayerCAuthorization;
  }
  const deviceDeliveries: LayerCDeviceDeliveryRecord[] = [];
  const rawDeliveries = Array.isArray(captures.deviceDeliveries)
    ? captures.deviceDeliveries
    : [];
  if (rawDeliveries.length === 0) {
    missing.push({
      path: "layerC.deviceDeliveries",
      source: "capture",
      reason: "Device receipt records are not persisted and were not captured",
    });
  }
  rawDeliveries.forEach((d, i) => {
    if (!isPlainObject(d)) {
      issues.push({
        code: "click_capture_invalid",
        path: `layerC.deviceDeliveries[${i}]`,
        message: "Device delivery must be an object",
      });
      return;
    }
    deviceDeliveries.push(
      pickKnown(
        d,
        DEVICE_DELIVERY_SPEC,
        `layerC.deviceDeliveries[${i}]`,
        ctx,
      ) as unknown as LayerCDeviceDeliveryRecord,
    );
  });
  const dedupe: LayerCDedupeVerificationRecord[] = [];
  const rawDedupe = Array.isArray(captures.dedupeVerifications)
    ? captures.dedupeVerifications
    : [];
  if (rawDedupe.length === 0) {
    missing.push({
      path: "layerC.dedupeVerifications",
      source: "capture",
      reason: "Partner resend / device dedupe records were not captured",
    });
  }
  rawDedupe.forEach((d, i) => {
    const dp = `layerC.dedupeVerifications[${i}]`;
    if (!isPlainObject(d)) {
      issues.push({
        code: "click_capture_invalid",
        path: dp,
        message: "Dedupe verification must be an object",
      });
      return;
    }
    const picked = pickKnown(
      d,
      DEDUPE_SPEC,
      dp,
      ctx,
    ) as unknown as LayerCDedupeVerificationRecord;
    dedupe.push(picked);
    if (
      picked.resendSource === "partner_resend" &&
      (!Array.isArray(picked.partnerResendDispatches) ||
        picked.partnerResendDispatches.length === 0)
    ) {
      missing.push({
        path: `${dp}.partnerResendDispatches`,
        source: "capture",
        reason: "partner_resend requires partner resend dispatch records",
      });
    }
  });
  const negativeSecurity: Record<string, unknown> = {};
  const rawNegative = isPlainObject(captures.negativeSecurity)
    ? (captures.negativeSecurity as Record<string, unknown>)
    : {};
  if (
    Object.keys(rawNegative).some(
      (k) => !(NEGATIVE_CASES as readonly string[]).includes(k),
    )
  ) {
    issues.push({
      code: "unknown_capture_field",
      path: "layerC.negativeSecurity",
      message:
        "Capture block has fields that are not part of the evidence contract",
    });
  }
  for (const name of NEGATIVE_CASES) {
    const np = `layerC.negativeSecurity.${name}`;
    const c = rawNegative[name];
    if (c === undefined || c === null) {
      missing.push({
        path: np,
        source: "capture",
        reason: "Negative security case was not captured",
      });
    } else if (!isPlainObject(c)) {
      issues.push({
        code: "click_capture_invalid",
        path: np,
        message: "Negative security case must be an object",
      });
    } else {
      negativeSecurity[name] = pickKnown(c, NEGATIVE_SPECS[name], np, ctx);
    }
  }

  // ---- click handoffs ---------------------------------------------------
  const clicks = Array.isArray(captures.clickHandoffs)
    ? captures.clickHandoffs
    : [];
  if (clicks.length === 0) {
    missing.push({
      path: "layerC.clickHandoffs",
      source: "capture",
      reason: "No click captures were supplied",
    });
  }
  const assembled: LayerCClickHandoffRecord[] = [];
  const rowUse = new Map<ReferralEmbedHandoffRow, string[]>();

  clicks.forEach((click, index) => {
    const p = `layerC.clickHandoffs[${index}]`;
    if (!isPlainObject(click)) {
      issues.push({
        code: "click_capture_invalid",
        path: p,
        message: "Click capture must be an object",
      });
      return;
    }
    if (Object.keys(click).some((k) => !CLICK_CAPTURE_KEYS.has(k))) {
      issues.push({
        code: "unknown_capture_field",
        path: p,
        message:
          "Capture block has fields that are not part of the evidence contract",
      });
    }
    const need = (field: string, ok: boolean, reason: string) => {
      const present = click[field as keyof LayerCClickCapture];
      if (present === undefined || present === null) {
        missing.push({ path: `${p}.${field}`, source: "capture", reason });
        return false;
      }
      if (!ok) {
        issues.push({
          code: "click_capture_invalid",
          path: `${p}.${field}`,
          message: `${field} has an invalid type or value`,
        });
        return false;
      }
      return true;
    };
    const okNotif = need(
      "notificationId",
      isNonEmptyString(click.notificationId),
      "Notification id comes from the capture",
    );
    const okReceipt = need(
      "receiptId",
      isNonEmptyString(click.receiptId),
      "Receipt id comes from the capture",
    );
    const okDevice = need(
      "deviceCode",
      isNonEmptyString(click.deviceCode),
      "Device is not persisted",
    );
    const okState = need(
      "appState",
      click.appState === "background" || click.appState === "cold_start",
      "App state is not persisted",
    );
    const clickMs = strictUtcMs(click.clickedAtUtc);
    const openMs = strictUtcMs(click.openedAtUtc);
    const okClick = need(
      "clickedAtUtc",
      clickMs !== null,
      "Click time is not persisted",
    );
    const okOpen = need(
      "openedAtUtc",
      openMs !== null,
      "Open time is not persisted",
    );
    const okEndpoint = need(
      "resolveEndpoint",
      isNonEmptyString(click.resolveEndpoint),
      "Resolve request path is not persisted",
    );
    const okStatus = need(
      "resolveHttpStatus",
      isInt(click.resolveHttpStatus),
      "Resolve HTTP status is not persisted",
    );
    const okSession = need(
      "freshHttpOnlySessionIssued",
      isStrictBoolean(click.freshHttpOnlySessionIssued),
      "Session issuance is not persisted; consumed_at does not prove it",
    );
    const okStale = need(
      "stalePayloadIgnored",
      isStrictBoolean(click.stalePayloadIgnored),
      "Stale payload handling is not persisted",
    );
    const okRedact = need(
      "handoffArtifactRedacted",
      isStrictBoolean(click.handoffArtifactRedacted),
      "Redaction is observed, not persisted",
    );
    const okStatusAtClick = need(
      "orderStatusAtClick",
      typeof click.orderStatusAtClick === "string" &&
        OWNED_STATUS_SET.has(click.orderStatusAtClick),
      "Order status at click time is not persisted",
    );
    const replay = isPlainObject(click.replayRejected)
      ? click.replayRejected
      : undefined;
    if (
      click.replayRejected !== undefined &&
      click.replayRejected !== null &&
      !replay
    ) {
      issues.push({
        code: "click_capture_invalid",
        path: `${p}.replayRejected`,
        message: "Replay statuses must be an object",
      });
    } else if (!replay) {
      missing.push({
        path: `${p}.replayRejected`,
        source: "capture",
        reason: "Replay GET/POST statuses were not captured",
      });
    }
    const okGet = replay
      ? replay.getNavigationStatus == null
        ? (missing.push({
            path: `${p}.replayRejected.getNavigationStatus`,
            source: "capture",
            reason: "Replay GET status was not captured",
          }),
          false)
        : isInt(replay.getNavigationStatus)
      : false;
    const okPost = replay
      ? replay.postSessionExchangeStatus == null
        ? (missing.push({
            path: `${p}.replayRejected.postSessionExchangeStatus`,
            source: "capture",
            reason: "Replay POST status was not captured",
          }),
          false)
        : isInt(replay.postSessionExchangeStatus)
      : false;
    if (
      replay &&
      ((replay.getNavigationStatus != null && !okGet) ||
        (replay.postSessionExchangeStatus != null && !okPost))
    ) {
      issues.push({
        code: "click_capture_invalid",
        path: `${p}.replayRejected`,
        message: "Replay statuses must be integers",
      });
    }
    if (click.freshHttpOnlySessionIssued === false) {
      issues.push({
        code: "session_not_issued",
        path: `${p}.freshHttpOnlySessionIssued`,
        message:
          "Capture shows no fresh session was issued; evidence is not assembled as an issued session",
      });
    }
    if (
      click.stalePayloadIgnored === false ||
      click.handoffArtifactRedacted === false
    ) {
      issues.push({
        code: "security_invariant_capture_false",
        path: p,
        message:
          "Capture reports stale payload or artifact redaction invariant failed",
      });
    }

    if (!(okNotif && okReceipt && okDevice && okState && okClick && okOpen))
      return;
    const notificationId = click.notificationId as string;
    const receiptId = click.receiptId as string;
    const deviceCode = click.deviceCode as string;
    const appState = click.appState as "background" | "cold_start";
    const clickedMs = clickMs as number;
    const openedMs = openMs as number;
    if (clickedMs > openedMs) {
      issues.push({
        code: "timestamp_order_invalid",
        path: p,
        message:
          "clickedAtUtc is later than openedAtUtc; times are not corrected",
      });
      return;
    }

    // Layer B delivery correlation.
    const bMatches = layerBDeliveries.filter(
      (d) =>
        d.notificationId === notificationId &&
        d.deliveryContext?.receiptId === receiptId,
    );
    if (bMatches.length !== 1) {
      issues.push({
        code: "layer_b_delivery_not_unique",
        path: p,
        message: `Click must map to exactly one Layer B delivery, found ${bMatches.length}`,
      });
      return;
    }
    const b = bMatches[0]!;

    // Device receipt capture.
    const dev = deviceDeliveries.find(
      (d) =>
        d.notificationId === notificationId &&
        d.receiptId === receiptId &&
        d.deviceCode === deviceCode,
    );
    if (!dev) {
      missing.push({
        path: `${p}.deviceDelivery`,
        source: "capture",
        reason:
          "No device receipt capture for this notification, receipt and device",
      });
    } else {
      if (dev.appState !== appState) {
        issues.push({
          code: "device_app_state_mismatch",
          path: p,
          message: "Click appState differs from the device delivery appState",
        });
      }
      for (const f of ["orderId", "rideRef", "entrySlug"] as const) {
        if (dev[f] !== b[f]) {
          issues.push({
            code: "device_delivery_mismatch",
            path: `${p}.${f}`,
            message: `Device delivery ${f} differs from Layer B delivery`,
          });
        }
      }
      const recMs = strictUtcMs(dev.deviceReceivedAtUtc);
      if (recMs === null || recMs > clickedMs) {
        issues.push({
          code: "timestamp_order_invalid",
          path: p,
          message:
            "deviceReceivedAtUtc must not be later than clickedAtUtc; times are not corrected",
        });
      }
    }

    // Route row (V0104) vs Layer B delivery.
    const routes = routeRows.filter((r) => r.order_id === b.orderId);
    if (routes.length !== 1) {
      issues.push({
        code: "route_not_unique",
        path: p,
        message: `Expected exactly one V0104 route row for the order, found ${routes.length}`,
      });
    } else {
      const r = routes[0]!;
      const checks: Array<[string, boolean]> = [
        ["entry_slug_mismatch", r.entry_slug === b.entrySlug],
        ["partner_user_ref_mismatch", r.partner_user_ref === b.partnerUserRef],
        ["ride_ref_mismatch", r.ride_ref === b.rideRef],
        ["tenant_mismatch", r.tenant_id === b.tenantId],
        ["partner_mismatch", r.partner_id === b.partnerId],
      ];
      for (const [code, ok] of checks) {
        if (!ok) {
          issues.push({
            code: `route_${code}`,
            path: p,
            message: "Route row differs from the Layer B delivery",
          });
        }
      }
    }

    // Handoff row correlation: order + entry + partnerUserRef + issued_at window.
    const inWindowForOrder = handoffRows.filter((h) => {
      const issued = utcMs(h.issued_at);
      return (
        h.navigation_order_id === b.orderId &&
        issued !== null &&
        issued >= clickedMs &&
        issued <= openedMs
      );
    });
    const matches = inWindowForOrder.filter(
      (h) =>
        h.entry_slug === b.entrySlug && h.partner_user_ref === b.partnerUserRef,
    );
    if (matches.length === 0 && inWindowForOrder.length > 0) {
      if (inWindowForOrder.some((h) => h.entry_slug !== b.entrySlug)) {
        issues.push({
          code: "handoff_entry_slug_mismatch",
          path: p,
          message: "Handoff row entry differs from the Layer B delivery",
        });
      }
      if (
        inWindowForOrder.some((h) => h.partner_user_ref !== b.partnerUserRef)
      ) {
        issues.push({
          code: "handoff_partner_user_ref_mismatch",
          path: p,
          message:
            "Handoff row partner user ref differs from the Layer B delivery",
        });
      }
    }
    if (matches.length !== 1) {
      const sameOrderOutside =
        handoffRows.filter((h) => h.navigation_order_id === b.orderId).length -
        inWindowForOrder.length;
      issues.push({
        code: "handoff_not_uniquely_matched",
        path: p,
        message: `Click maps to ${matches.length} handoff rows (same-order rows outside click..open window: ${sameOrderOutside}); no row was selected`,
      });
      return;
    }
    const h = matches[0]!;
    const users = rowUse.get(h) ?? [];
    users.push(p);
    rowUse.set(h, users);
    const issuedMs = utcMs(h.issued_at);
    const expiresMs = utcMs(h.expires_at);
    const consumedMs = utcMs(h.consumed_at);
    if (issuedMs === null || expiresMs === null) {
      issues.push({
        code: "handoff_timestamp_invalid",
        path: p,
        message: "issued_at or expires_at could not be normalized",
      });
      return;
    }
    if (h.consumed_at === null || h.consumed_at === undefined) {
      issues.push({
        code: "handoff_not_consumed",
        path: p,
        message: "Handoff row has no consumed_at",
      });
      return;
    }
    if (consumedMs === null) {
      issues.push({
        code: "handoff_timestamp_invalid",
        path: p,
        message: "consumed_at could not be normalized",
      });
      return;
    }
    if (
      !(
        issuedMs <= consumedMs &&
        consumedMs <= expiresMs &&
        consumedMs >= clickedMs &&
        consumedMs <= openedMs
      )
    ) {
      issues.push({
        code: "timestamp_order_invalid",
        path: p,
        message:
          "Expected clicked <= issued <= consumed <= opened and consumed <= expires; times are not corrected",
      });
      return;
    }
    const ttlMs = expiresMs - issuedMs;
    if (ttlMs <= 0 || ttlMs % 1000 !== 0) {
      issues.push({
        code: "handoff_ttl_invalid",
        path: p,
        message:
          "expires_at - issued_at is not a positive whole number of seconds",
      });
      return;
    }
    if (h.tenant_id !== b.tenantId) {
      issues.push({
        code: "handoff_tenant_mismatch",
        path: p,
        message: "Handoff tenant differs from the Layer B delivery",
      });
    }
    if (h.partner_id !== b.partnerId) {
      issues.push({
        code: "handoff_partner_mismatch",
        path: p,
        message: "Handoff partner differs from the Layer B delivery",
      });
    }

    // Screen vs order status at click.
    const screen = h.navigation_screen;
    if (screen !== "trip" && screen !== "cancelled" && screen !== "receipt") {
      issues.push({
        code: "handoff_screen_invalid",
        path: p,
        message:
          "Stored navigation screen is missing or not trip/cancelled/receipt",
      });
      return;
    }
    if (
      okStatusAtClick &&
      expectedScreen(click.orderStatusAtClick as string) !== screen
    ) {
      issues.push({
        code: "screen_status_mismatch",
        path: p,
        message:
          "Stored screen does not match the order status captured at click time",
      });
    }
    const observedRefs: Partial<
      Record<"authenticatedPartnerUserRef" | "resolvedPartnerUserRef", string>
    > = {};
    for (const f of [
      "authenticatedPartnerUserRef",
      "resolvedPartnerUserRef",
    ] as const) {
      const v = click[f];
      if (v === undefined || v === null) continue;
      if (typeof v !== "string" || v !== b.partnerUserRef) {
        issues.push({
          code: "observed_partner_user_ref_mismatch",
          path: `${p}.${f}`,
          message: "Observed resident differs from the Layer B delivery",
        });
      } else {
        observedRefs[f] = v;
      }
    }
    if (click.landedView != null && click.landedView !== screen) {
      issues.push({
        code: "landed_view_mismatch",
        path: `${p}.landedView`,
        message: "Observed landed view differs from the stored screen",
      });
    }

    if (
      !(
        okEndpoint &&
        okStatus &&
        okSession &&
        okStale &&
        okRedact &&
        okStatusAtClick &&
        okGet &&
        okPost
      )
    )
      return;
    assembled.push({
      candidateSha: input.candidateSha,
      deployedSha: input.deployedSha,
      notificationId,
      receiptId,
      orderId: b.orderId,
      rideRef: routes.length === 1 ? routes[0]!.ride_ref : b.rideRef,
      entrySlug: h.entry_slug,
      deviceCode,
      partnerUserRef: h.partner_user_ref,
      ...observedRefs,
      appState,
      clickedAtUtc: new Date(clickedMs).toISOString(),
      openedAtUtc: new Date(openedMs).toISOString(),
      resolveEndpoint: click.resolveEndpoint as string,
      resolveHttpStatus: click.resolveHttpStatus as number,
      handoffTtlSeconds: ttlMs / 1000,
      singleUse: true,
      freshHttpOnlySessionIssued: click.freshHttpOnlySessionIssued as boolean,
      stalePayloadIgnored: click.stalePayloadIgnored as boolean,
      handoffArtifactRedacted: click.handoffArtifactRedacted as boolean,
      latestOrderStatus: click.orderStatusAtClick as OwnedOrderStatus,
      landedView: screen,
      replayRejected: {
        getNavigationStatus: replay!.getNavigationStatus as number,
        postSessionExchangeStatus: replay!.postSessionExchangeStatus as number,
      },
    });
  });

  // A single-use handoff cannot belong to more than one click.
  for (const paths of rowUse.values()) {
    if (paths.length > 1) {
      for (const clickPath of paths) {
        issues.push({
          code: "handoff_not_uniquely_matched",
          path: clickPath,
          message: `Handoff row is matched by ${paths.length} clicks; a single-use handoff cannot belong to more than one click`,
        });
      }
    }
  }

  if (
    missing.length > 0 ||
    issues.length > 0 ||
    assembled.length !== clicks.length
  ) {
    return { ok: false, layerC: null, missing, issues };
  }
  return {
    ok: true,
    layerC: {
      authorization: authorization as LayerCAuthorization,
      deviceDeliveries,
      dedupeVerifications: dedupe,
      clickHandoffs: assembled,
      negativeSecurity: negativeSecurity as LayerCNegativeSecurityEvidence,
    },
    missing: [],
    issues: [],
  };
}
