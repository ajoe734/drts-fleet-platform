import { NextRequest, NextResponse } from "next/server";
import { BANK_DEMO_TENANTS, resolveBankDemoTenant } from "@/lib/demo-tenants";
import {
  BANK_CONSOLE_ROLE_COOKIE,
  BANK_CONSOLE_SESSION_COOKIE,
  resolveServerSessionRole,
} from "@/lib/session";
import { BankApiHttpError, bankApiPost } from "@/lib/server-bank-api";

type DisputeRequestPayload = {
  tripId?: unknown;
  reason?: unknown;
  detail?: unknown;
  bank?: unknown;
  role?: unknown;
};

type ApiDisputeReceipt = {
  issue_id?: unknown;
  issueId?: unknown;
  statement_id?: unknown;
  statementId?: unknown;
  tenant_id?: unknown;
  tenantId?: unknown;
  period?: unknown;
  trip_id?: unknown;
  tripId?: unknown;
  issue_type?: unknown;
  issueType?: unknown;
  channel_key?: unknown;
  channelKey?: unknown;
  status?: unknown;
  summary?: unknown;
  benefit_reference?: unknown;
  benefitReference?: unknown;
  benefit_reference_masked?: unknown;
  benefitReferenceMasked?: unknown;
  issuer_authorization_ref?: unknown;
  issuerAuthorizationRef?: unknown;
  issuer_authorization_ref_masked?: unknown;
  issuerAuthorizationRefMasked?: unknown;
  opened_by?: unknown;
  openedBy?: unknown;
  created_at?: unknown;
  createdAt?: unknown;
};

const PERIOD_PATTERN = /^\d{4}-\d{2}$/;
const ACTIVE_DISPUTE_STATUSES = new Set(["open", "assigned", "reopened"]);

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function maskDisputeReference(value: unknown): string {
  const text = readNonEmptyString(value);
  if (!text) {
    return "••••";
  }
  if (text.includes("...") || text.includes("••") || text.includes("***")) {
    return text;
  }
  const parts = text.split("-");
  if (parts.length >= 3) {
    return `${parts[0]}-••••-${parts.at(-1)}`;
  }
  const compact = text.replace(/\s+/g, "");
  if (compact.length <= 4) {
    return "••••";
  }
  return `${compact.slice(0, 2)}••••${compact.slice(-2)}`;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ period: string }> },
) {
  try {
    const { period } = await params;
    const normalizedPeriod = decodeURIComponent(period ?? "").trim();
    if (!PERIOD_PATTERN.test(normalizedPeriod)) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "period must be in YYYY-MM format.",
          },
        },
        { status: 400 },
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "BAD_REQUEST",
            message: "Request body must be valid JSON.",
          },
        },
        { status: 400 },
      );
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "BAD_REQUEST",
            message: "Request body must be a JSON object.",
          },
        },
        { status: 400 },
      );
    }
    const body = rawBody as DisputeRequestPayload;

    const searchParams = request.nextUrl.searchParams;
    const bankCode =
      searchParams.get("bank") ||
      (typeof body.bank === "string" ? body.bank : null);
    const roleParam =
      searchParams.get("role") ||
      (typeof body.role === "string" ? body.role : null);
    const cookieRoleParam =
      request.cookies.get(BANK_CONSOLE_SESSION_COOKIE)?.value ||
      request.cookies.get(BANK_CONSOLE_ROLE_COOKIE)?.value;

    const session = resolveServerSessionRole(cookieRoleParam, roleParam);

    if (session.bankCode && bankCode && session.bankCode !== bankCode) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message:
              "Tenant scope mismatch: authenticated session does not match requested bank tenant.",
          },
        },
        { status: 403 },
      );
    }

    const targetBankCode = session.bankCode || bankCode;
    if (!targetBankCode || !(targetBankCode in BANK_DEMO_TENANTS)) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "BAD_REQUEST",
            message: "Missing or invalid bank tenant parameter.",
          },
        },
        { status: 400 },
      );
    }

    if (!session.isAuthorizedForExport) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: session.isForged
              ? "Invalid or forged session signature: server session cookie signature verification failed."
              : session.isTampered
                ? "Role parameter tampering detected: client role parameter does not match authenticated server session identity."
                : `Role ${session.role} is not authorized to report settlement statement disputes.`,
          },
        },
        { status: 403 },
      );
    }

    const tripId = typeof body.tripId === "string" ? body.tripId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (
      body.detail !== undefined &&
      body.detail !== null &&
      typeof body.detail !== "string"
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "detail must be a string when provided.",
          },
        },
        { status: 400 },
      );
    }
    const detail =
      typeof body.detail === "string" && body.detail.trim()
        ? body.detail.trim()
        : undefined;

    if (!tripId) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "tripId is required.",
          },
        },
        { status: 400 },
      );
    }
    if (!reason) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "reason is required.",
          },
        },
        { status: 400 },
      );
    }
    if (reason.length > 500) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "reason must not exceed 500 characters.",
          },
        },
        { status: 400 },
      );
    }
    if (detail && detail.length > 2000) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "detail must not exceed 2000 characters.",
          },
        },
        { status: 400 },
      );
    }

    const tenant = resolveBankDemoTenant(targetBankCode);
    const actorId = `bank-console:${tenant.tenantId}:${session.role}`;
    const idempotencyKey = request.headers.get("idempotency-key");

    const rawReceipt = await bankApiPost<ApiDisputeReceipt>(
      `api/tenant/settlement-statements/${encodeURIComponent(normalizedPeriod)}/disputes`,
      tenant.tenantId,
      actorId,
      session.role,
      {
        tripId,
        reason,
        ...(detail ? { detail } : {}),
      },
      { idempotencyKey },
    );

    if (
      !rawReceipt ||
      typeof rawReceipt !== "object" ||
      Array.isArray(rawReceipt)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "INVALID_UPSTREAM_RESPONSE",
            message:
              "Upstream dispute API returned an empty or malformed receipt.",
          },
        },
        { status: 502 },
      );
    }

    const issueId = readNonEmptyString(
      rawReceipt.issueId ?? rawReceipt.issue_id,
    );
    const statementId = readNonEmptyString(
      rawReceipt.statementId ?? rawReceipt.statement_id,
    );
    const receiptTenantId = readNonEmptyString(
      rawReceipt.tenantId ?? rawReceipt.tenant_id,
    );
    const receiptPeriod = readNonEmptyString(rawReceipt.period);
    const receiptTripId = readNonEmptyString(
      rawReceipt.tripId ?? rawReceipt.trip_id,
    );
    const receiptStatus = readNonEmptyString(rawReceipt.status);
    const receiptSummary = readNonEmptyString(rawReceipt.summary);
    const receiptIssueType = readNonEmptyString(
      rawReceipt.issueType ?? rawReceipt.issue_type,
    );
    const receiptChannelKey = readNonEmptyString(
      rawReceipt.channelKey ?? rawReceipt.channel_key,
    );
    const createdAt = readNonEmptyString(
      rawReceipt.createdAt ?? rawReceipt.created_at,
    );
    const expectedStatementId = `settlement-statement-${tenant.tenantId}-${normalizedPeriod}`;

    if (
      !issueId ||
      !statementId ||
      statementId !== expectedStatementId ||
      !receiptTenantId ||
      receiptTenantId !== tenant.tenantId ||
      !receiptPeriod ||
      receiptPeriod !== normalizedPeriod ||
      !receiptTripId ||
      receiptTripId !== tripId ||
      !receiptStatus ||
      !ACTIVE_DISPUTE_STATUSES.has(receiptStatus) ||
      (receiptIssueType !== null &&
        receiptIssueType !== "partner_sponsor_mismatch") ||
      (receiptChannelKey !== null && receiptChannelKey !== "partner_airport") ||
      !receiptSummary ||
      !createdAt
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "INVALID_UPSTREAM_RESPONSE",
            message:
              "Upstream dispute API returned an incomplete or inconsistent dispute receipt.",
          },
        },
        { status: 502 },
      );
    }

    const receipt = {
      issueId,
      statementId,
      tenantId: receiptTenantId,
      period: receiptPeriod,
      tripId: receiptTripId,
      issueType: receiptIssueType ?? "partner_sponsor_mismatch",
      channelKey: receiptChannelKey ?? "partner_airport",
      status: receiptStatus,
      summary: receiptSummary,
      benefitReferenceMasked: maskDisputeReference(
        rawReceipt.benefitReferenceMasked ??
          rawReceipt.benefit_reference_masked ??
          rawReceipt.benefitReference ??
          rawReceipt.benefit_reference,
      ),
      issuerAuthorizationRefMasked: maskDisputeReference(
        rawReceipt.issuerAuthorizationRefMasked ??
          rawReceipt.issuer_authorization_ref_masked ??
          rawReceipt.issuerAuthorizationRef ??
          rawReceipt.issuer_authorization_ref,
      ),
      openedBy:
        readNonEmptyString(rawReceipt.openedBy ?? rawReceipt.opened_by) ??
        actorId,
      createdAt,
    };

    return NextResponse.json(
      { ok: true, data: receipt },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof BankApiHttpError) {
      const status =
        error.status === 400 ||
        error.status === 403 ||
        error.status === 404 ||
        error.status === 409
          ? error.status
          : 503;
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: error.code,
            message: error.apiMessage,
          },
        },
        { status },
      );
    }

    const message =
      error instanceof Error ? error.message : "Dispute submission failed";
    return NextResponse.json(
      { ok: false, error: { code: "INTERNAL_ERROR", message } },
      { status: 500 },
    );
  }
}
