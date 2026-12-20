import { cookies } from "next/headers";
import { createEnterpriseDispatchSessionClient } from "@/lib/api-client";
import type { EnterpriseBookingPreviewRequest } from "@/lib/enterprise-booking-draft";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  verifyEnterpriseTenantSession,
} from "@/lib/enterprise-session.server";

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return new Response(null, { status: 415, headers });
  }

  const cookieStore = await cookies();
  const { session, status } = await verifyEnterpriseTenantSession(
    cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
  );
  if (!session) return new Response(null, { status, headers });

  const body = (await request
    .json()
    .catch(() => null)) as EnterpriseBookingPreviewRequest | null;
  if (
    !body ||
    (body.costCenterCode !== null && typeof body.costCenterCode !== "string") ||
    (body.command !== null &&
      body.command?.businessDispatchSubtype !== "enterprise_dispatch")
  ) {
    return new Response(null, { status: 400, headers });
  }
  const preview = await createEnterpriseDispatchSessionClient(
    session,
  ).getBookingPolicyPreview(body, { signal: request.signal });
  return Response.json(preview, { headers });
}
