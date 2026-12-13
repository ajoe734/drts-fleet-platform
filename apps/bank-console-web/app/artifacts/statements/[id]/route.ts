import { NextRequest, NextResponse } from "next/server";
import { BANK_DEMO_TENANTS, resolveBankDemoTenant } from "@/lib/demo-tenants";
import {
  BANK_CONSOLE_ROLE_COOKIE,
  BANK_CONSOLE_SESSION_COOKIE,
  resolveServerSessionRole,
} from "@/lib/session";
import { loadBankStatementsData } from "@/lib/bank-dev-read-models";
import { bankApiFetchRaw } from "@/lib/server-bank-api";

const FORWARDED_SIGNATURE_HEADERS = [
  "x-drts-artifact-id",
  "x-drts-artifact-sha256",
  "x-drts-statement-manifest-hash",
  "x-drts-signature-key-id",
  "x-drts-signature-version",
  "x-drts-signature",
  "x-drts-signed-at",
  "x-drts-expires-at",
] as const;

function sanitizePdfFilename(raw: string): string {
  const stem = raw
    .replace(/\.pdf$/i, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${stem || "settlement-statement"}.pdf`;
}

function extractFilenameFromDisposition(
  headerValue: string | null,
): string | null {
  if (!headerValue) {
    return null;
  }
  const match = /filename="?([^";]+)"?/i.exec(headerValue);
  const candidate = match?.[1]?.trim();
  if (!candidate || !candidate.toLowerCase().endsWith(".pdf")) {
    return null;
  }
  return sanitizePdfFilename(candidate);
}

function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

async function readUpstreamErrorMessage(
  response: Response,
  fallback: string,
): Promise<{ code?: string; message: string }> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown };
    };
    return {
      ...(typeof parsed?.error?.code === "string"
        ? { code: parsed.error.code }
        : {}),
      message:
        typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : fallback,
    };
  } catch {
    return { message: text.trim().slice(0, 240) || fallback };
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const cleanId = decodeURIComponent(id)
      .replace(/\.pdf$/i, "")
      .replace(/\.txt$/i, "");
    const searchParams = request.nextUrl.searchParams;
    const bankCode = searchParams.get("bank");
    const roleParam = searchParams.get("role");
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

    const tenant = resolveBankDemoTenant(targetBankCode);

    // Unauthorised roles, signature forgery, and tampering check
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
                : `Role ${session.role} is not authorized to export statements or download settlement artifacts.`,
          },
        },
        { status: 403 },
      );
    }

    const statementData = await loadBankStatementsData(
      tenant.tenantId,
      session.role,
    );

    // An upstream denial/outage must be reported explicitly, never
    // conflated with a genuine 404 ("no such statement exists").
    if (statementData.degradedMessage) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "UPSTREAM_UNAVAILABLE",
            message: statementData.degradedMessage,
          },
        },
        { status: 503 },
      );
    }

    const statements = statementData.data.statements;

    // Match statement strictly by statementNo, period, or artifact href
    const statement = statements.find(
      (s) =>
        s.statementNo === cleanId ||
        s.period === cleanId ||
        s.signedArtifactHref.includes(cleanId),
    );

    if (!statement) {
      return NextResponse.json(
        {
          ok: false,
          error: { code: "NOT_FOUND", message: "Statement not found." },
        },
        { status: 404 },
      );
    }

    if (!statement.artifactAvailable) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "ARTIFACT_UNAVAILABLE",
            message:
              "No signed settlement statement PDF artifact is available from the API for this period.",
          },
        },
        { status: 404 },
      );
    }

    const actorId = `bank-console:${tenant.tenantId}:${session.role}`;
    const upstream = await bankApiFetchRaw(
      `api/tenant/settlement-statements/${encodeURIComponent(statement.period)}/artifact`,
      tenant.tenantId,
      actorId,
      session.role,
      { accept: "application/pdf" },
    );

    if (upstream.status === 404) {
      const err = await readUpstreamErrorMessage(
        upstream,
        "No signed settlement statement PDF artifact is available from the API for this period.",
      );
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "ARTIFACT_UNAVAILABLE",
            message: err.message,
          },
        },
        { status: 404 },
      );
    }

    if (upstream.status === 403) {
      const err = await readUpstreamErrorMessage(
        upstream,
        "Upstream API denied access to this settlement statement artifact.",
      );
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: err.message,
          },
        },
        { status: 403 },
      );
    }

    if (upstream.status === 410) {
      const err = await readUpstreamErrorMessage(
        upstream,
        "Settlement statement artifact has expired and must be re-issued.",
      );
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "ARTIFACT_EXPIRED",
            message: err.message,
          },
        },
        { status: 410 },
      );
    }

    if (!upstream.ok) {
      const err = await readUpstreamErrorMessage(
        upstream,
        `Upstream artifact API failed with HTTP ${upstream.status}.`,
      );
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "UPSTREAM_UNAVAILABLE",
            message: err.message,
          },
        },
        { status: 503 },
      );
    }

    const upstreamContentType = upstream.headers.get("content-type") ?? "";
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (
      !upstreamContentType.toLowerCase().includes("application/pdf") ||
      !isPdfBytes(bytes)
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "INVALID_ARTIFACT",
            message:
              "Upstream settlement statement artifact did not return a valid PDF document.",
          },
        },
        { status: 502 },
      );
    }

    const filename =
      extractFilenameFromDisposition(
        upstream.headers.get("content-disposition"),
      ) ??
      sanitizePdfFilename(statement.artifactFilename ?? statement.statementNo);

    const responseHeaders = new Headers({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });

    for (const headerName of FORWARDED_SIGNATURE_HEADERS) {
      const value = upstream.headers.get(headerName);
      if (value) {
        responseHeaders.set(headerName, value);
      }
    }

    return new NextResponse(bytes, {
      status: 200,
      headers: responseHeaders,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Statement download failed";
    return NextResponse.json(
      { ok: false, error: { code: "INTERNAL_ERROR", message } },
      { status: 500 },
    );
  }
}
