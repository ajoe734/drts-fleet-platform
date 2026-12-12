import { ApiClientError } from "@drts/api-client";
import { cookies } from "next/headers";
import { createEnterpriseDispatchSessionClient } from "@/lib/api-client";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  verifyEnterpriseTenantSession,
} from "@/lib/enterprise-session.server";

const privateHeaders = { "Cache-Control": "private, no-store" };

function receiptErrorResponse(error: unknown) {
  const status =
    error instanceof ApiClientError &&
    [401, 403, 404, 409].includes(error.statusCode)
      ? error.statusCode
      : 503;
  return new Response(null, { status, headers: privateHeaders });
}

export async function HEAD(
  _request: Request,
  { params }: { params: Promise<{ bookingId: string }> },
) {
  const { bookingId } = await params;
  const cookieStore = await cookies();
  const { session, status } = await verifyEnterpriseTenantSession(
    cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
  );
  if (!session) return new Response(null, { status, headers: privateHeaders });

  try {
    const receipt =
      await createEnterpriseDispatchSessionClient(session).getBookingReceipt(
        bookingId,
      );
    const available =
      receipt?.bookingId === bookingId && receipt.tenantId === session.tenantId;
    return new Response(null, {
      status: available ? 204 : 404,
      headers: privateHeaders,
    });
  } catch (error) {
    return receiptErrorResponse(error);
  }
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ bookingId: string }> },
) {
  const { bookingId } = await params;
  const cookieStore = await cookies();
  const { session, status } = await verifyEnterpriseTenantSession(
    cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
  );
  if (!session) {
    return new Response(null, { status, headers: privateHeaders });
  }

  try {
    const download =
      await createEnterpriseDispatchSessionClient(session).getBookingReceiptPdf(
        bookingId,
      );
    const bytes = Buffer.from(download.contentBase64, "base64");
    if (
      download.mimeType !== "application/pdf" ||
      bytes.length !== download.bytes ||
      bytes.subarray(0, 5).toString("ascii") !== "%PDF-"
    ) {
      return new Response(null, { status: 502, headers: privateHeaders });
    }
    return new Response(Uint8Array.from(bytes), {
      headers: {
        ...privateHeaders,
        "Content-Type": "application/pdf",
        "Content-Disposition": 'attachment; filename="trip-receipt.pdf"',
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return receiptErrorResponse(error);
  }
}
