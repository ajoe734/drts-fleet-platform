export const ENTERPRISE_DISPATCH_TENANT_API_GAP_MAP = {
  booking: {
    status: "wired",
    routes: [
      "POST /api/tenant/bookings",
      "GET /api/tenant/bookings/:bookingId",
    ],
    clientMethods: ["createTenantBooking", "getTenantBooking"],
    adapter: "adaptBookingFixtureToCreateCommand",
    note: "Enterprise Dispatch booking intake already maps cleanly to the tenant booking authority.",
  },
  gate: {
    status: "derived",
    routes: ["GET /api/tenant/bookings/:bookingId"],
    clientMethods: ["getTenantBooking"],
    adapter: "summarizeBookingGates",
    note: "No dedicated /api/tenant/* gate endpoint is present; dispatch gate state is derived from booking.complianceGates.",
  },
  embed: {
    status: "gated",
    routes: [
      "GET /api/auth/session",
      "GET /api/tenant/dashboard",
      "GET /api/tenant/bookings",
      "GET /api/tenant/passengers",
      "GET /api/tenant/addresses",
      "GET /api/tenant/cost-centers",
      "GET /api/tenant/cost-centers/:code/quota",
      "POST /api/tenant/bookings/fare-preview",
      "POST /api/tenant/quotas/preview",
      "POST /api/tenant/approval-rules/evaluate",
      "POST /api/tenant/bookings",
      "GET /api/tenant/bookings/:bookingId",
    ],
    clientMethods: [
      "getDashboardSummary",
      "queryBookings",
      "getBookingDirectory",
      "getBookingPolicyPreview",
      "createBooking",
      "getBooking",
    ],
    adapter: "getEmbedAccess",
    note: "S2 uses tenant bookings. Launch remains closed until the enterprise App authority verifies the host, tenant OIDC session, subject, expiry and consent. CrossAppResourceLink remains deep-link-only.",
  },
} as const;

export type EnterpriseDispatchTenantApiGapMap =
  typeof ENTERPRISE_DISPATCH_TENANT_API_GAP_MAP;
