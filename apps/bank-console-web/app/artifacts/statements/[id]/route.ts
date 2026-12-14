import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { BANK_DEMO_TENANTS, resolveBankDemoTenant } from "@/lib/demo-tenants";
import {
  BANK_CONSOLE_ROLE_COOKIE,
  BANK_CONSOLE_SESSION_COOKIE,
  resolveServerSessionRole,
} from "@/lib/session";
import { loadBankStatementsData } from "@/lib/bank-dev-read-models";
import { bankApiFetchRaw } from "@/lib/server-bank-api";
import { createPdfSignatureHeaders } from "../../artifact-crypto";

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

const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const SIGNATURE_VERSION_PATTERN = /^[1-9]\d*$/;

function extractExpectedArtifactId(statement: {
  statementNo: string;
  signedArtifactHref: string;
}): string {
  const match = /\/artifacts\/statements\/([^/?#]+?)(?:\.pdf)?$/i.exec(
    statement.signedArtifactHref,
  );
  return match?.[1] ? decodeURIComponent(match[1]) : statement.statementNo;
}

function validateSignedArtifactHeaders(
  headers: Headers,
  bytes: Uint8Array,
  statement: {
    statementNo: string;
    signedArtifactHref: string;
    artifactManifestHash: string | null;
  },
): { ok: true } | { ok: false; status: 410 | 502; code: string; message: string } {
  const missingHeaders = FORWARDED_SIGNATURE_HEADERS.filter(
    (name) => !headers.get(name)?.trim(),
  );
  if (missingHeaders.length > 0) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message: `Upstream settlement statement artifact is missing required signature headers: ${missingHeaders.join(", ")}.`,
    };
  }

  const reportedArtifactId = headers.get("x-drts-artifact-id")!.trim();
  const expectedArtifactId = extractExpectedArtifactId(statement);
  if (reportedArtifactId !== expectedArtifactId) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message:
        "Upstream settlement statement artifact ID does not match the requested statement.",
    };
  }

  const reportedSha256 = headers.get("x-drts-artifact-sha256")!.trim();
  if (!HEX_SHA256_PATTERN.test(reportedSha256)) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message:
        "Upstream settlement statement artifact SHA-256 header is malformed.",
    };
  }
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== reportedSha256.toLowerCase()) {
    return {
      ok: false,
      status: 502,
      code: "ARTIFACT_DIGEST_MISMATCH",
      message:
        "Upstream settlement statement PDF digest does not match signed X-DRTS-Artifact-Sha256 metadata.",
    };
  }

  const reportedManifestHash = headers
    .get("x-drts-statement-manifest-hash")!
    .trim();
  if (!HEX_SHA256_PATTERN.test(reportedManifestHash)) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message:
        "Upstream settlement statement manifest hash header is malformed.",
    };
  }
  if (
    statement.artifactManifestHash &&
    HEX_SHA256_PATTERN.test(statement.artifactManifestHash) &&
    reportedManifestHash.toLowerCase() !==
      statement.artifactManifestHash.toLowerCase()
  ) {
    return {
      ok: false,
      status: 502,
      code: "ARTIFACT_MANIFEST_MISMATCH",
      message:
        "Upstream settlement statement manifest hash does not match the statement metadata.",
    };
  }

  const signatureVersion = headers.get("x-drts-signature-version")!.trim();
  if (!SIGNATURE_VERSION_PATTERN.test(signatureVersion)) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message:
        "Upstream settlement statement signature version header is invalid.",
    };
  }

  const signatureHex = headers.get("x-drts-signature")!.trim();
  if (!HEX_SHA256_PATTERN.test(signatureHex)) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message: "Upstream settlement statement HMAC signature header is invalid.",
    };
  }

  const signedAtMs = Date.parse(headers.get("x-drts-signed-at")!.trim());
  const expiresAtMs = Date.parse(headers.get("x-drts-expires-at")!.trim());
  if (
    Number.isNaN(signedAtMs) ||
    Number.isNaN(expiresAtMs) ||
    expiresAtMs <= signedAtMs
  ) {
    return {
      ok: false,
      status: 502,
      code: "INVALID_ARTIFACT_SIGNATURE",
      message:
        "Upstream settlement statement signature timestamp headers are invalid.",
    };
  }
  if (expiresAtMs <= Date.now()) {
    return {
      ok: false,
      status: 410,
      code: "ARTIFACT_EXPIRED",
      message:
        "Settlement statement artifact signature has expired and must be re-issued.",
    };
  }

  return { ok: true };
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
    let decodedId: string;
    try {
      decodedId = decodeURIComponent(id);
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: { code: "NOT_FOUND", message: "Statement not found." },
        },
        { status: 404 },
      );
    }
    const cleanId = decodedId
      .replace(/\.pdf$/i, "")
      .replace(/\.txt$/i, "")
      .trim();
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

    // Match statement strictly by exact statementNo, period, or artifactId
    const statement = cleanId
      ? statements.find(
          (s) =>
            s.statementNo === cleanId ||
            s.period === cleanId ||
            extractExpectedArtifactId(s) === cleanId,
        )
      : undefined;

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

    if (statement.artifactExpired) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "ARTIFACT_EXPIRED",
            message:
              "Settlement statement artifact has expired and must be re-issued.",
          },
        },
        { status: 410 },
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
    const bytes = Buffer.from(await upstream.arrayBuffer());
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

    const signatureCheck = validateSignedArtifactHeaders(
      upstream.headers,
      bytes,
      statement,
    );
    if (!signatureCheck.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: signatureCheck.code,
            message: signatureCheck.message,
          },
        },
        { status: signatureCheck.status },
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
      // The validated X-DRTS-Artifact-Sha256 covers these same bytes. The
      // download HMAC and statement data hash keep their own headers below.
      ...createPdfSignatureHeaders(bytes),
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
