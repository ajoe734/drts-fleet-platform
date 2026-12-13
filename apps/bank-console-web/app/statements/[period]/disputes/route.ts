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
  issue_id?: string;
  issueId?: string;
  statement_id?: string;
  statementId?: string;
  tenant_id?: string;
  tenantId?: string;
  period?: string;
  trip_id?: string;
  tripId?: string;
  issue_type?: string;
  issueType?: string;
  channel_key?: string;
  channelKey?: string;
  status?: string;
  summary?: string;
  benefit_reference?: string;
  benefitReference?: string;
  issuer_authorization_ref?: string;
  issuerAuthorizationRef?: string;
  opened_by?: string;
  openedBy?: string;
  created_at?: string;
  createdAt?: string;
};

const PERIOD_PATTERN = /^\d{4}-\d{2}$/;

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

    let body: DisputeRequestPayload;
    try {
      body = (await request.json()) as DisputeRequestPayload;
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

    const receipt = {
      issueId: rawReceipt?.issueId ?? rawReceipt?.issue_id ?? "",
      statementId: rawReceipt?.statementId ?? rawReceipt?.statement_id ?? "",
      tenantId: rawReceipt?.tenantId ?? rawReceipt?.tenant_id ?? tenant.tenantId,
      period: rawReceipt?.period ?? normalizedPeriod,
      tripId: rawReceipt?.tripId ?? rawReceipt?.trip_id ?? tripId,
      issueType:
        rawReceipt?.issueType ??
        rawReceipt?.issue_type ??
        "partner_sponsor_mismatch",
      channelKey:
        rawReceipt?.channelKey ?? rawReceipt?.channel_key ?? "partner_airport",
      status: rawReceipt?.status ?? "open",
      summary: rawReceipt?.summary ?? reason,
      benefitReference:
        rawReceipt?.benefitReference ?? rawReceipt?.benefit_reference ?? "",
      issuerAuthorizationRef:
        rawReceipt?.issuerAuthorizationRef ??
        rawReceipt?.issuer_authorization_ref ??
        "",
      openedBy: rawReceipt?.openedBy ?? rawReceipt?.opened_by ?? actorId,
      createdAt: rawReceipt?.createdAt ?? rawReceipt?.created_at ?? "",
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
