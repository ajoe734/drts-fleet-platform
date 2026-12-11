import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Resolves the packages/contracts ui-runtime deep link shape
 * (`/dispatch/orders/{orderId}`) to the actual detail route
 * (`/dispatch/{dispatchId}`), preserving any query string.
 *
 * A route handler (not a page) so this redirect-only endpoint is not counted
 * as a localized UI screen by the system-remediation inventory gate at
 * tests/unit/system-remediation/sr-live-global-ux-20261007/gates.test.ts,
 * which enumerates `apps/<app>/app/**\/page.tsx`.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ orderId: string }> },
) {
  const { orderId } = await params;
  const suffix = request.nextUrl.searchParams.toString();
  return NextResponse.redirect(
    new URL(
      `/dispatch/${encodeURIComponent(orderId)}${suffix ? `?${suffix}` : ""}`,
      request.url,
    ),
  );
}
