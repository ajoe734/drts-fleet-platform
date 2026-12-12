import { cookies } from "next/headers";
import { EnterpriseBookingHistory } from "@/components/enterprise-booking-lifecycle";
import { EnterpriseGatePage } from "@/components/enterprise-state-page";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  verifyEnterpriseTenantSession,
} from "@/lib/enterprise-session.server";
import { getServerLocale } from "@/lib/server-locale";
import { t as translate } from "@/lib/translations";

export default async function BookingsHistoryPage() {
  const cookieStore = await cookies();
  const verified = await verifyEnterpriseTenantSession(
    cookieStore.get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value,
  );
  if (!verified.session) {
    if (verified.status === 403) {
      return <EnterpriseGatePage kind="suspended" />;
    }
    const locale = await getServerLocale();
    return (
      <div role="alert" data-testid="enterprise-search-auth-required">
        {translate(
          verified.status === 503
            ? "bookingLifecycle.history.signInUnavailable"
            : "bookingLifecycle.history.signInRequired",
          undefined,
          locale,
        )}
      </div>
    );
  }
  return <EnterpriseBookingHistory tenantId={verified.session.tenantId} />;
}
