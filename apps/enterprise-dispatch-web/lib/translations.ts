export type Locale = "en" | "zh";

/**
 * Compatibility label for callers without the server-provided environment.
 * Translation catalogs never read deployment/build variables. The server
 * layout supplies normalized DRTS_ENV to the shell for its explicit label.
 */
export function resolveAuthoritativeEnterpriseShellEnv(
  locale: Locale = "zh",
): string {
  return locale === "zh" ? "未知環境" : "unknown";
}

type Params = Record<string, string | number>;

const en = {
  "app.title": "Enterprise Dispatch",
  "app.description": "Enterprise employee self-service dispatch shell.",
  "common.self": "Self",
  "common.bookedByDelegate": "{name} booked on behalf",
  "common.etaEstimate": "{minutes} min · estimated",
  "common.etaArrival": "min · estimated arrival",
  "common.support24h": "{phone} · 24h",
  "common.notReady": "Pending settlement",
  "common.generalDispatch": "Standard enterprise dispatch",
  "common.steps.next": "Next steps",
  "card.sub.enterprisePolicy": "Enterprise policy",
  "card.sub.passenger": "Passenger",
  "card.sub.pickupDropoff": "Pickup · dropoff",
  "card.sub.pickupDropoffWindow": "Pickup · dropoff · window",
  "card.sub.costCenter": "Cost center",
  "card.sub.costVehicleNotes": "Cost center · vehicle · notes",
  "card.sub.helperReads": "Helper reads",
  "card.sub.costApproval": "Cost · approval",
  "card.sub.costOwnershipApproval": "Cost ownership · approval",
  "card.sub.passengerVsBookedBy": "Passenger vs booked by",
  "card.sub.trip": "Trip",
  "card.sub.timelineCrossActor": "Timeline · cross-actor",
  "card.sub.assigned": "Assigned",
  "card.sub.availableActions": "Available actions",
  "card.sub.handoffToken": "Signed hand-off token",
  "shell.tenantSubtitle": "Enterprise Dispatch",
  "shell.operator": "Smart Mobility Technology DRTS",
  "shell.nav.home": "Home",
  "shell.nav.bookings": "My Bookings",
  "shell.nav.trip": "Trip",
  "shell.nav.help": "Help",
  "shell.quota": "Monthly quota",
  "shell.health.checking": "API checking",
  "shell.health.healthy": "API healthy",
  "shell.health.degraded": "API degraded",
  "shell.health.down": "API down",
  "shell.health.unknown": "API unknown",
  "shell.health.lastChecked": "last checked",
  "shell.env": resolveAuthoritativeEnterpriseShellEnv("en"),
  "shell.env.production": "production",
  "shell.env.staging": "staging",
  "shell.env.preview": "preview",
  "shell.env.sandbox": "sandbox",
  "shell.env.dev": "development",
  "shell.env.mock": "mock data",
  "shell.env.unknown": "unknown",
  "app.environment.production": "production",
  "app.environment.staging": "staging",
  "app.environment.preview": "preview",
  "app.environment.sandbox": "sandbox",
  "app.environment.dev": "development",
  "app.environment.mock": "mock data",
  "app.environment.unknown": "unknown",
  "shell.language.switch": "Switch language",
  "shell.language.en": "English",
  "shell.language.zh": "繁體中文",
  "shell.language.icon": "文/A",
  "shell.supportNotifications": "Support notifications",
  "shell.footer.product": "Enterprise dispatch portal",
  "shell.footer.operatedBy": "Dispatch service operated by {operator}",
  "embed.caption": "For use inside the enterprise app",
  "embed.consentHelp":
    "Confirm access to passenger, trip and cost center information in your enterprise app, then reopen Dispatch.",
  "embed.readOnly": "This account cannot create bookings.",
  "embed.manual": "Enter manually",
  "embed.stale": "Unavailable. Choose another entry.",
  "embed.invalidDraft":
    "Check the required fields, directory choices, time and cost center, then try again.",
  "embed.missingDraft": "Start a new booking to review its details.",
  "embed.changed":
    "The cost or approval decision has changed. Review the new details before submitting.",
  "embed.date": "Pickup date (Taipei)",
  "embed.cancellationNote":
    "This preview does not show the cancellation deadline. It may have passed by the time you book. Check your booking details after submission. The system determines whether you can cancel and how your quota changes.",
  "embed.cancellationDeadline": "Cancellation deadline (Taipei time)",
  "embed.deadlineUnavailable": "Not provided",
  "embed.tripHelp":
    "Return to your enterprise app to contact support. Give them the booking ID shown above.",
  "embed.readback": "Booking status",
  "embed.retryAction": "Retry the same booking",
  "embed.retry":
    "Unable to confirm submission. Retry here to avoid creating a duplicate.",
  "shell.embed.title": "Enterprise Dispatch",
  "shell.embed.subtitle": "{tenant} · Enterprise App",
  "shell.embed.status": "embedded in {tenant} app",
  "shell.embed.unknownHost": "unknown-host",
  "shell.tenant.unknown": "Unknown organization",
  "shell.tenant.error": "Organization unavailable",
  "shell.user.unknown": "Unknown user",
  "shell.user.unauthenticated": "Not signed in",
  "shell.user.unauthenticatedSub": "Sign in required",
  "shell.user.error": "Identity unavailable",
  "shell.user.errorSub": "Please retry",
  "shell.role.unknown": "Role unavailable",
  "shell.role.tenant_admin": "Tenant admin",
  "shell.role.tenant_ops_admin": "Operations admin",
  "shell.role.tenant_finance_admin": "Finance admin",
  "shell.role.tenant_approver": "Approver",
  "shell.role.tenant_requester": "Requester",
  "shell.role.tenant_viewer": "Viewer",
  "shell.role.tenant_user": "Member",
  "shell.quota.usedOfLimit": "{used} / {limit} rides",
  "shell.quota.usedUnlimited": "{used} rides (no limit)",
  "shell.quota.bookingsCount": "{used} bookings",
  "shell.quota.unavailable": "Unavailable",
  "shell.quota.error": "Quota error",
  "home.greeting.tenantOnly": "{tenant}",
  "home.policy.quotaLimit":
    "Monthly quota: {used} of {limit} rides used ({period}).",
  "home.policy.quotaUnlimited":
    "Monthly usage: {used} rides recorded ({period}); no monthly ride cap is set.",
  "home.policy.quotaUnavailable":
    "Monthly quota details are currently unavailable from the tenant quota API.",
  "home.policy.costCenterRequired":
    "Every ride must be assigned to an active cost center.",
  "home.policy.costCenterWarnings":
    "{count} cost center(s) currently have quota warnings.",
  "home.policy.enforcement.warn_only": "Over-limit policy: warning only.",
  "home.policy.enforcement.require_approval":
    "Over-limit policy: manager approval required.",
  "home.policy.enforcement.hard_block":
    "Over-limit policy: bookings blocked when limit is reached.",
  "home.policy.supportEmail": "Tenant billing & support contact: {email}",
  "home.policy.supportUnavailable":
    "Contact your organization's dispatch administrator or open Help.",
  "home.title": "Hi, {name}, where are you headed?",
  "home.subtitle":
    "{tenant} · Create enterprise dispatch requests for yourself or coworkers, with cost-center routing and approval when over limit.",
  "home.cta.create": "Create booking",
  "home.kpi.quota": "Monthly quota",
  "home.kpi.approval": "Approval status",
  "home.kpi.approvalValue": "1 pending",
  "home.kpi.approvalSub": "EB-6ND812 · waiting for manager approval",
  "home.kpi.trips": "Trips this month",
  "home.kpi.tripsValue": "23 rides",
  "home.kpi.tripsSub": "Product",
  "home.kpi.quotaSub": "Bookings · {period}",
  "home.kpi.approvalSub2": "Pending approval",
  "home.kpi.tripsSub2": "Completed",
  "home.activeTrip.title": "Active trip",
  "home.activeTrip.cta": "View current trip",
  "home.activeTrip.passenger": "Passenger",
  "home.activeTrip.bookedBy": "Booked by",
  "home.activeTrip.route": "Trip",
  "home.activeTrip.eta": "ETA",
  "home.activeTrip.etaUnavailable": "ETA not available",
  "home.quickCreate.title": "Quick create",
  "home.quickCreate.badge": "self-service",
  "home.quickCreate.self": "Book for myself",
  "home.quickCreate.delegate": "Book for coworker / guest",
  "home.quickCreate.help": "View policy and support",
  "home.upcoming.title": "Upcoming bookings",
  "home.upcoming.count": "{count} items",
  "home.upcoming.self": "Self booking",
  "home.upcoming.detail": "View details",
  "home.upcoming.empty": "There are no upcoming bookings yet.",
  "home.draft.title": "Next booking draft",
  "home.draft.policy": "Policy notes",
  "bookings.title": "My bookings",
  "bookings.subtitle":
    "History view and booking entry for the self-service shell, not a dispatch console.",
  "bookings.create": "Create booking",
  "bookings.banner.title": "Cost ownership and approval first",
  "bookings.banner.body":
    "After submission, status may first show accepted or pending approval. Available actions still follow backend availableActions.",
  "bookings.card.passengerBooker": "Passenger / Booker",
  "bookings.card.costCenter": "Cost center",
  "bookings.card.route": "Trip",
  "bookings.card.time": "Time",
  "bookings.card.detail": "View details",
  "bookings.policy.title": "Before creating a booking",
  "bookingLifecycle.gateway.body":
    "The system is showing the API response rather than a design sample. Review the explicit status and next step.",
  "bookingLifecycle.gateway.action": "View how to proceed",
  "bookingLifecycle.status.active": "Active",
  "bookingLifecycle.status.completed": "Completed",
  "bookingLifecycle.status.cancelled": "Cancelled",
  "bookingLifecycle.gateway.quota-blocked": "Quota or policy restriction",
  "bookingLifecycle.gateway.no-supply": "Dispatch unavailable",
  "bookingLifecycle.gateway.degraded": "Service temporarily unavailable",
  "bookingLifecycle.detail.cancel": "Cancel booking",
  "bookingLifecycle.detail.cancelling": "Cancelling…",
  "bookingLifecycle.detail.onsiteContact": "On-site contact",
  "bookingLifecycle.history.loading": "Loading bookings...",
  "bookingLifecycle.history.signInRequired":
    "Sign in with an active enterprise account to view your bookings.",
  "bookingLifecycle.history.signInUnavailable":
    "The sign-in service is temporarily unavailable. Please try again later.",
  "bookingLifecycle.history.empty": "There are no bookings yet.",
  "bookingLifecycle.history.sub":
    "Find your bookings by passenger, status, and reservation date. Browse all matching results across pages.",
  "bookingLifecycle.history.searchPlaceholder":
    "Search passenger name, phone, or email",
  "bookingLifecycle.history.statusLabel": "Status:",
  "bookingLifecycle.history.statusAll": "All statuses",
  "bookingLifecycle.history.statusActive": "Active",
  "bookingLifecycle.history.statusCompleted": "Completed",
  "bookingLifecycle.history.statusCancelled": "Cancelled",
  "bookingLifecycle.history.clearFilters": "Clear filters",
  "bookingLifecycle.history.dateRangeError":
    "End date must be on or after the start date.",
  "bookingLifecycle.history.filteredEmpty.title":
    "No bookings match these filters",
  "bookingLifecycle.history.filteredEmpty.body":
    "No booking matches the passenger, status, or date range you specified.",
  "bookingLifecycle.history.resultCount": "{count} of {total} bookings match",
  "bookingLifecycle.history.resultCountAll": "{total} bookings",
  "bookingLifecycle.history.retry": "Reload",
  "bookingLifecycle.history.dateFrom": "Reservation start date",
  "bookingLifecycle.history.dateTo": "Reservation end date",
  "bookingLifecycle.history.pageRange": "Showing {range}, {pages} pages",
  "bookingLifecycle.history.pageSizeLabel": "Items per page:",
  "bookingLifecycle.history.pageSizeAria": "Items per page",
  "bookingLifecycle.history.pageSizeOption": "{size} items",
  "bookingLifecycle.history.previousPage": "Previous page",
  "bookingLifecycle.history.nextPage": "Next page",
  "bookingLifecycle.detail.loading": "Loading booking details...",
  "bookingLifecycle.detail.enterpriseTag": "· Enterprise dispatch",
  "bookingLifecycle.detail.edit": "Edit",
  "bookingLifecycle.detail.notFound.title": "Booking not found",
  "bookingLifecycle.detail.notFound.body":
    "This booking may have been removed, or the link is incorrect. Go back to your bookings to find it.",
  "bookingLifecycle.detail.notFound.cta": "Back to my bookings",
  "bookingLifecycle.detail.tripTitle": "Trip",
  "bookingLifecycle.detail.contactTitle": "Responsibilities and contact",
  "new.title": "Create booking",
  "new.subtitle":
    "Confirm passenger, cost center, and enterprise context before moving to the review page.",
  "new.review": "Go to review",
  "new.banner.title": "Enterprise semantics first",
  "new.banner.body":
    "Confirm passenger, bookedBy, cost center, quota, and approval posture first. Airport fields appear only when the scenario needs them.",
  "new.card.booking": "Booking details",
  "new.field.passenger": "Passenger",
  "new.field.bookedBy": "Booked by",
  "new.field.pickup": "Pickup",
  "new.field.dropoff": "Drop-off",
  "new.field.window": "Reservation window",
  "new.field.time": "Time",
  "new.field.costCenter": "Cost center",
  "new.field.airport": "Airport context",
  "new.field.contact": "Onsite contact",
  "new.card.policy": "Policy preview",
  "new.card.policyBadge": "approval",
  "new.policy.approval": "Approval result",
  "new.policy.quotaImpact": "Quota impact",
  "new.policy.vehicle": "Vehicle",
  "new.card.saved": "Frequent options",
  "new.saved.passengers": "Passenger shortcuts",
  "new.saved.addresses": "Frequent addresses",
  "new.saved.costCenters": "Cost centers",
  "new.directoryUnavailable":
    "Saved passengers, addresses and cost centers are unavailable. Check your enterprise session and refresh.",
  "new.card.next": "Next steps",
  "new.next.review": "Continue to review",
  "new.next.back": "Back to my bookings",
  "review.title": "Confirm authority",
  "review.subtitle":
    "Final check of passenger, bookedBy, cost center, quota impact, and approval posture before submission.",
  "review.banner.title": "This booking needs approval",
  "review.banner.body":
    "After submission it may first show accepted + pending. Do not read accepted on screen as dispatch confirmed.",
  "review.card.summary": "Booking summary",
  "review.card.badge": "review",
  "review.luggage.count": "{count}",
  "review.summary.pickupDropoff": "Pickup / Drop-off",
  "review.summary.time": "Time",
  "review.summary.costCenter": "Cost center",
  "review.summary.contact": "Onsite contact",
  "review.card.approval": "Approval and quota",
  "review.approval.posture": "Approval posture",
  "review.approval.quotaImpact": "Quota impact",
  "review.approval.notes": "Notes",
  "review.card.checklist": "Pre-submit checklist",
  "review.card.submit": "Submit booking command",
  "review.submit": "Submit booking",
  "review.submit.policyBlocked": "Booking blocked by policy or quota",
  "review.submit.submitting": "Submitting to backend",
  "review.submit.failed": "Submission failed",
  "review.back": "Back to edit",
  "submitted.title": "Accepted",
  "submitted.subtitle":
    "The create command has been accepted. Approval and dispatch fulfillment are next.",
  "submitted.badge": "accepted + pending",
  "submitted.banner.title": "Do not submit again",
  "submitted.banner.body":
    "This screen means the command is already in backend flow. Immediate dispatch confirmation still depends on approval and supply state.",
  "submitted.card.summary": "Submission summary",
  "submitted.summary.bookingId": "Backend booking ID",
  "submitted.summary.orderId": "Owned order ID",
  "submitted.summary.status": "Backend status",
  "submitted.summary.source": "Service type",
  "submitted.summary.backendProof": "Backend write confirmed",
  "submitted.service.business_dispatch": "Business dispatch",
  "submitted.service.credit_card_airport_transfer":
    "Cardholder airport transfer",
  "submitted.service.enterprise_dispatch": "Enterprise Dispatch",
  "submitted.service.insurance_replacement_vehicle":
    "Insurance replacement vehicle",
  "submitted.service.travel_agency_transfer": "Travel agency transfer",
  "submitted.status.active": "Active booking",
  "submitted.status.unconfirmed": "Booking unconfirmed",
  "submitted.status.missingId":
    "No booking ID was provided. Check My bookings for your request.",
  "submitted.status.readUnavailable":
    "Booking details are temporarily unavailable. Refresh to check the latest status.",
  "submitted.approval.not_required": "No approval required",
  "submitted.approval.pending": "Awaiting approval",
  "submitted.approval.approved": "Approved",
  "submitted.approval.rejected": "Approval rejected",
  "submitted.notes.placardInstruction": "Hold a sign reading “{placard}”",
  "submitted.approval.blocked": "Blocked by approval policy",
  "submitted.approval.cancelled_by_re_evaluation":
    "Approval cancelled after reevaluation",
  "submitted.summary.estimatedResult":
    "Wait for manager approval before booking detail is created",
  "submitted.pending": "View pending approval state",
  "submitted.bookings": "Go to my bookings",
  "trip.title": "Current trip",
  "trip.subtitle":
    "Fastest path back to current ride status. ETA is always an estimate.",
  "trip.pickup": "Pickup",
  "trip.dropoff": "Drop-off",
  "trip.time": "Time",
  "trip.costCenter": "Cost ownership",
  "trip.contactDriver": "Contact driver",
  "trip.contactLoading": "Getting current driver contact…",
  "trip.contactReady": "Calling through the current driver's masked number.",
  "trip.contactExpired":
    "The contact option expired. Try again for the current driver.",
  "trip.contactNoDriver":
    "There is no current driver contact for this trip. Refresh or contact support.",
  "trip.contactDenied":
    "You do not have access to this trip's driver contact. Sign in again or contact support.",
  "trip.contactMissing": "This booking is no longer available.",
  "trip.contactError": "Driver contact could not be loaded. Please try again.",
  "trip.contactProviderUnavailable":
    "Masked driver calling is unavailable. You can contact support.",
  "trip.contactProviderError":
    "Driver calling is temporarily unavailable. You can try again or contact support.",
  "trip.contactTerminal": "Driver contact is unavailable after the trip ends.",

  "trip.contactSupport": "Enterprise support",
  "trip.detail": "Booking details",
  "trip.driverContactUnavailable": "Driver contact isn't available yet",
  "trip.etaUnavailable": "ETA not available",
  "trip.empty.title": "No active trip right now",
  "trip.empty.body":
    "Assigned or in-progress bookings will appear here once dispatch starts.",
  "trip.empty.cta": "View my bookings",
  "status.order.created": "Created",
  "status.order.recording_pending": "Recording pending",
  "status.order.ready_for_dispatch": "Ready for dispatch",
  "status.order.preassigned": "Preassigned",
  "status.order.assigned": "Assigned",
  "status.order.driver_accepted": "Driver accepted",
  "status.order.enroute_pickup": "Heading to pickup",
  "status.order.arrived_pickup": "Driver arrived",
  "status.order.on_trip": "On trip",
  "status.order.proof_pending": "Completing trip",
  "status.order.completed": "Completed",
  "status.order.cancelled": "Cancelled",
  "status.order.redispatch_required": "Redispatch required",
  "status.order.dispatch_failed": "Dispatch failed",
  "status.order.dispatch_timeout": "Dispatch timeout",
  "status.order.no_supply": "No available vehicle",
  "status.order.delayed_queue": "Delayed queue",
  "status.order.exception_hold": "Exception hold",
  "help.title": "Help and support",
  "help.subtitle": "Enterprise ride policy, FAQ, and support contacts.",
  "help.banner.title": "accepted + pending is a normal flow",
  "help.banner.body":
    "The system may first reply accepted, then update once confirmation or approval completes. No need to submit again.",
  "help.policy.title": "Common policies",
  "help.contact.title": "Support contacts",
  "help.contact.phone": "Enterprise support",
  "help.contact.email": "Support email",
  "help.contact.escalation": "Escalation handling",
  "help.contact.escalationValue":
    "Cost-center correction, expense issues, manual support",
  "help.contact.channel": "Channel scope",
  "help.contact.channelValue":
    "This shell is for employee / admin self-service booking only and does not expose back-office governance modules.",
  "help.faq.title": "FAQ",
  "detail.title": "Booking details · {id}",
  "detail.subtitle":
    "The detail page follows availableActions and read-side projection. It does not infer authority from status text.",
  "detail.card.trip": "Trip and authority",
  "detail.bookedBy": "Booked by",
  "detail.pickupDropoff": "Pickup / Drop-off",
  "detail.time": "Time",
  "detail.costCenter": "Cost center",
  "detail.vehicle": "Vehicle",
  "detail.approval": "Approval",
  "detail.airport": "Airport context",
  "detail.card.actions": "Available actions",
  "detail.card.progress": "Progress rail",
  "detail.back": "Back to list",
  "detail.receipt": "View receipt",
  "detail.tripOutcome": "View trip outcome",
  "receipt.title": "Trip receipt · {id}",
  "receipt.subtitle":
    "Receipts are shown only for supported channels and supported states.",
  "receipt.card.summary": "Receipt summary",
  "receipt.passenger": "Passenger",
  "receipt.costCenter": "Cost center",
  "receipt.fare": "Fare",
  "receipt.expenseNote":
    "Trip receipt for expense records. For tax documentation, follow your enterprise expense process.",
  "receipt.readUnavailable":
    "The receipt service is temporarily unavailable. Try again later.",
  "receipt.route": "Trip",
  "receipt.banner.title": "This trip does not have a downloadable receipt yet",
  "receipt.banner.body":
    "Settlement may still be pending, or this channel may not provide a separate receipt. Use the enterprise expense flow or support instead.",
  "receipt.back": "Back to booking details",
  "state.supportTemplate": "support-safe template",
  "state.supportTemplateBody":
    "Every gate state should provide the reason, impact, next step, and enterprise support guidance.",
  "state.details": "Status details",
  "state.embedStatus": "Identity handoff state",
  "state.embedBanner": "embed identity",
  "state.embedBannerBody":
    "Embedded mode keeps the same booking semantics, but the host app owns session handoff and admin navigation stays hidden.",
  "state.next": "Next steps",
  "bookingFlow.title": "Web booking flow",
  "bookingFlow.subtitle": "fixture flow: home → new → review → submitted",
  "bookingFlow.badge": "enterprise_dispatch",
  "bookingFlow.home": "Home",
  "bookingFlow.new": "Create booking",
  "bookingFlow.review": "Review and submit",
  "bookingFlow.submitted": "Submission result",
  "gate.authRequired.title": "Sign-in required again",
  "gate.authRequired.subtitle":
    "No enterprise sign-in session is currently available, so employee booking data cannot be shown.",
  "gate.authRequired.detail.reason": "Reason",
  "gate.authRequired.detail.reasonValue":
    "Enterprise SSO session is missing or expired",
  "gate.authRequired.detail.impact": "Impact",
  "gate.authRequired.detail.impactValue":
    "Bookings, quota, and cost-center data cannot be viewed",
  "gate.authRequired.detail.next": "Next step",
  "gate.authRequired.detail.nextValue":
    "Return to the enterprise entry point and sign in again",
  "gate.authRequired.action.primary": "Sign in again",
  "gate.authRequired.action.secondary": "View support",
  "gate.suspended.title": "Access is not available right now",
  "gate.suspended.subtitle":
    "This account or tenant setting cannot create enterprise dispatch bookings right now.",
  "gate.suspended.detail.reasonValue":
    "Tenant permissions or employee eligibility are not enabled",
  "gate.suspended.detail.impactValue":
    "New bookings and sensitive authority data are unavailable",
  "gate.suspended.detail.nextValue":
    "Contact the enterprise administrator or support to confirm access",
  "gate.suspended.action.primary": "Contact enterprise support",
  "gate.suspended.action.secondary": "Return home",
  "gate.approvalPending.title": "Request submitted, waiting for approval",
  "gate.approvalPending.subtitle":
    "The booking command was accepted, but cost-center or manager approval is still pending.",
  "gate.approvalPending.detail.status": "Status",
  "gate.approvalPending.detail.statusValue": "accepted + pending",
  "gate.approvalPending.detail.authority": "Authority",
  "gate.approvalPending.detail.authorityValue":
    "Cost-center and approval outcomes remain source-of-truth in the backend",
  "gate.approvalPending.detail.reasonValue":
    "Booking accepted + pending cost-center or manager approval",
  "gate.approvalPending.detail.impactValue":
    "Dispatch is not finalized until the backend approval result resolves",
  "gate.approvalPending.detail.nextValue":
    "You can review booking details now without submitting again",
  "gate.approvalPending.action.primary": "View my bookings",
  "gate.approvalPending.action.secondary": "Go to help",
  "gate.approvalRejected.title": "Approval rejected",
  "gate.approvalRejected.subtitle":
    "This enterprise dispatch request did not receive the required cost-center or manager approval.",
  "gate.approvalRejected.detail.reasonValue":
    "Approval result rejected the request or policy does not allow it",
  "gate.approvalRejected.detail.impactValue":
    "This booking cannot proceed to dispatch",
  "gate.approvalRejected.detail.nextValue":
    "Adjust the trip or choose a different cost center before resubmitting",
  "gate.approvalRejected.action.primary": "Create a new booking",
  "gate.approvalRejected.action.secondary": "View support",
  "gate.quotaBlocked.title": "Quota or policy restriction",
  "gate.quotaBlocked.subtitle":
    "Quota, policy rules, or cost-center status do not allow a new booking right now.",
  "gate.quotaBlocked.detail.reasonValue":
    "Quota summary or policy preview is blocked",
  "gate.quotaBlocked.detail.impactValue":
    "The create command cannot be submitted",
  "gate.quotaBlocked.detail.nextValue":
    "Change the cost center, adjust the booking, or ask an admin to resolve it",
  "gate.quotaBlocked.action.primary": "Back to create booking",
  "gate.quotaBlocked.action.secondary": "View policy help",
  "gate.noSupply.title": "No dispatch available right now",
  "gate.noSupply.subtitle":
    "The system accepted the request, but no fleet supply is available for this time or area.",
  "gate.noSupply.detail.statusValue":
    "request accepted, no fulfillment available",
  "gate.noSupply.detail.reasonValue":
    "Request accepted, but no fulfillment is available right now",
  "gate.noSupply.detail.impactValue": "Immediate fulfillment is not guaranteed",
  "gate.noSupply.detail.nextValue":
    "Keep the record and let support help arrange the follow-up",
  "gate.noSupply.action.primary": "View current bookings",
  "gate.noSupply.action.secondary": "Contact support",
  "gate.degraded.title": "Service is temporarily degraded",
  "gate.degraded.subtitle":
    "Some real-time data or booking commands may currently update more slowly.",
  "gate.degraded.detail.impactValue":
    "ETA, quota, or approval information may sync later than usual",
  "gate.degraded.detail.reasonValue":
    "Real-time data or booking command processing is delayed",
  "gate.degraded.detail.recommendation": "Recommendation",
  "gate.degraded.detail.recommendationValue":
    "Avoid submitting the same booking command twice",
  "gate.degraded.detail.nextValue":
    "If the status remains stale, contact support for help",
  "gate.degraded.action.primary": "View my bookings",
  "gate.degraded.action.secondary": "View help",
  "embed.handoffOk.title": "Enterprise app identity handoff received",
  "embed.handoffOk.subtitle":
    "The host app passed a tenant-scoped session, so self-service booking can start directly.",
  "embed.handoffOk.detail.source": "Source",
  "embed.handoffOk.detail.sourceValue": "enterprise app webview",
  "embed.handoffOk.detail.session": "Session",
  "embed.handoffOk.detail.sessionValue": "tenant-scoped handoff accepted",
  "embed.handoffOk.detail.restriction": "Restriction",
  "embed.handoffOk.detail.restrictionValue":
    "Admin or ops navigation is not shown",
  "embed.handoffOk.action.primary": "Start booking",
  "embed.handoffOk.action.secondary": "Back to enterprise web",
  "embed.reauthRequired.title": "Reverification required",
  "embed.reauthRequired.subtitle":
    "The embedded token has expired. Return to the enterprise app to establish a new session.",
  "embed.reauthRequired.detail.reasonValue": "host token expired or stale",
  "embed.reauthRequired.detail.impactValue":
    "Tenant booking data cannot be loaded",
  "embed.reauthRequired.detail.nextValue":
    "Go back to the host app, sign in again, then reopen this flow",
  "embed.reauthRequired.action.primary": "Return to enterprise app",
  "embed.reauthRequired.action.secondary": "Use the enterprise web flow",
  "embed.unsupportedHost.title": "This launch source is not supported",
  "embed.unsupportedHost.subtitle":
    "The detected host app or domain is not on the allowlist.",
  "embed.unsupportedHost.detail.reasonValue":
    "wrong realm or unsupported host container",
  "embed.unsupportedHost.detail.impactValue":
    "Data is not loaded to avoid mixing identities",
  "embed.unsupportedHost.detail.nextValue":
    "Open from the official enterprise app or enterprise web entry point",
  "embed.unsupportedHost.action.primary": "Go to enterprise web",
  "embed.unsupportedHost.action.secondary": "View support",
  "embed.consentRequired.title": "Confirm enterprise consent scope",
  "embed.consentRequired.subtitle":
    "This embedded launch needs confirmation for cost-center or tenant data access scope first.",
  "embed.consentRequired.detail.scope": "Scope",
  "embed.consentRequired.detail.scopeValue":
    "passenger, cost center, booking history",
  "embed.consentRequired.detail.purpose": "Purpose",
  "embed.consentRequired.detail.purposeValue":
    "Used only for the enterprise dispatch shell",
  "embed.consentRequired.detail.nextValue":
    "Confirm to continue creating or reviewing bookings",
  "embed.consentRequired.action.primary": "Agree and continue",
  "embed.consentRequired.action.secondary": "Use the enterprise web flow",
  "embed.fallbackToWeb.title": "Switch to enterprise web to complete this task",
  "embed.fallbackToWeb.subtitle":
    "The embed session is incomplete. Switch to the web flow to finish booking or lookup.",
  "embed.fallbackToWeb.detail.reasonValue": "identity handoff incomplete",
  "embed.fallbackToWeb.detail.priority": "Priority",
  "embed.fallbackToWeb.detail.priorityValue":
    "Keep enterprise identity and approval semantics aligned",
  "embed.fallbackToWeb.detail.nextValue":
    "Continue the booking flow after switching to the web version",
  "embed.fallbackToWeb.action.primary": "Go to enterprise web",
  "embed.fallbackToWeb.action.secondary": "Return to host app",
  "fixture.user.role": "Administrative Assistant",
  "fixture.user.department": "Operations Support",
  "fixture.tenant.department": "Product",
  "fixture.passenger.guestSato": "Guest · Sato Kenji",
  "fixture.costCenter.prd01": "Product general travel",
  "fixture.costCenter.prd07": "Product guest reception",
  "fixture.costCenter.ops03": "Operations support admin",
  "fixture.place.taipeiHq": "Taipei HQ",
  "fixture.place.taipeiHqFull":
    "Taipei HQ · No. 19, Songgao Rd., Xinyi Dist., Taipei",
  "fixture.place.nangangRdc": "Nangang R&D Center",
  "fixture.place.nangangRdcFull":
    "Nangang R&D Center · No. 19-2, Sanchong Rd., Nangang Dist., Taipei",
  "fixture.place.songshanT1Full":
    "Taipei Songshan Airport T1 · No. 340-10, Dunhua N. Rd., Songshan Dist., Taipei",
  "fixture.place.taoyuanT1Arrival": "Taoyuan Airport T1 · Arrivals Hall",
  "fixture.place.taoyuanT2": "Taoyuan Airport T2",
  "fixture.place.taoyuanT2Full":
    "Taoyuan Airport T2 · No. 9, Hangzhan S. Rd., Dayuan Dist., Taoyuan",
  "fixture.place.grandHyatt": "Grand Hyatt Taipei",
  "fixture.place.grandHyattFull":
    "Grand Hyatt Taipei · No. 2, Songshou Rd., Xinyi Dist., Taipei",
  "fixture.place.hsinchuPark": "Hsinchu Science Park",
  "fixture.contact.zhou": "Zhou Min · #1180",
  "fixture.contact.lin2204": "Lin Guanting · #2204",
  "fixture.contact.chen": "Chen Siyu · #2231",
  "fixture.contact.huang": "Huang Borui · #3310",
  "fixture.contact.lin1180": "Lin Yijun · #1180",
  "fixture.bookingDraft.approval": "Over NT$ 1,500, manager approval required",
  "fixture.bookingDraft.quotaImpact":
    "Estimated usage NT$ 1,980 and 1 ride quota",
  "fixture.bookingDraft.vehicle": "Business sedan",
  "fixture.bookingDraft.notes":
    "External guest reception. Please hold a sign at arrivals.",
  "fixture.policy.1":
    "Trips over NT$ 1,500 require department manager approval.",
  "fixture.policy.2": "Every ride must be assigned to a valid cost center.",
  "fixture.policy.3":
    "Cancellation within 1 hour of ride time counts toward quota.",
  "fixture.reviewChecklist.1":
    "Passenger and booker are different, with onsite contact and cost ownership shown separately.",
  "fixture.reviewChecklist.2":
    "Cost center and quota impact are confirmed; submission may first enter accepted + pending.",
  "fixture.reviewChecklist.3":
    "If manager approval is not complete yet, booking detail uses availableActions to control next steps.",
  "fixture.tripProgress.1": "Booking created",
  "fixture.tripProgress.2": "Manager approved",
  "fixture.tripProgress.3": "Vehicle assigned",
  "fixture.tripProgress.4": "Driver heading to pickup",
  "fixture.tripProgress.5": "Trip completed",
  "fixture.supportFaq.1.q":
    "Why do I see pending approval right after submission?",
  "fixture.supportFaq.1.a":
    "Enterprise dispatch follows a command pattern: the system first accepts the request, then waits for approval or fulfillment.",
  "fixture.supportFaq.2.q": "Can I reassign the driver directly in this shell?",
  "fixture.supportFaq.2.a":
    "No. This shell only shows booking and trip status; it does not make dispatch decisions.",
  "fixture.supportFaq.3.q": "How should I handle a trip without a receipt?",
  "fixture.supportFaq.3.a":
    "If this channel does not provide a receipt, use enterprise reimbursement or support instead.",
  "fixture.bookingState.assigned": "Assigned",
  "fixture.bookingState.approval": "Pending approval",
  "fixture.bookingState.reserved": "Accepted",
  "fixture.bookingState.enroute": "Heading to pickup",
  "fixture.bookingState.completed": "Completed",
  "fixture.bookingState.cancelled": "Cancelled",
  "fixture.bookingState.nosupply": "No supply",
  "fixture.action.view": "View details",
  "fixture.action.cancel": "Cancel booking",
  "fixture.action.contact_support": "Contact support",
  "fixture.action.view_receipt": "View receipt",
  "fixture.action.track_trip": "Track trip",
  "fixture.vehicle.business": "Business sedan",
  "fixture.vehicle.standard": "Standard sedan",
  "state.supportLine": "Need help? Enterprise support {phone} · 24h",
  "embed.handoffOk.hero": "Signed in via the enterprise app",
  "embed.handoffOk.posture": "handoff_ok · auto-filled",
  "embed.handoffOk.cardTitle": "Identity carried in by the enterprise app",
  "embed.handoffOk.tokenSignature": "Tenant signature valid",
  "embed.handoffOk.tokenEmployee": "Employee identity resolved",
  "embed.handoffOk.tokenScope": "Tenant scope",
  "embed.handoffOk.dept": "Department",
  "embed.handoffOk.deptValue": "Product · #2204",
  "embed.handoffOk.banner":
    "No re-login · skips the standalone sign-in and goes straight to booking. This embedded page never asks for management credentials.",
  "embed.reauthRequired.hero": "Sign-in session timed out",
  "embed.reauthRequired.cardTitle": "Connection status",
  "embed.reauthRequired.tokenSession": "Enterprise session expired",
  "embed.reauthRequired.tokenToken": "Hand-off token stale",
  "embed.reauthRequired.banner":
    "To protect the enterprise account, return to the enterprise app to re-verify. This page never asks for an account or password.",
  "embed.unsupportedHost.hero": "Can't open in this environment",
  "embed.unsupportedHost.reasonTitle": "Reason",
  "embed.unsupportedHost.reasonBody":
    "This feature can only be opened inside an authorized enterprise app. The current source is not an authorized tenant environment, so loading was blocked for security.",
  "embed.unsupportedHost.detectTitle": "Detection",
  "embed.unsupportedHost.tokenOrigin": "Origin host not authorized",
  "embed.unsupportedHost.tokenRealm": "Tenant realm mismatch",
  "embed.unsupportedHost.unauthorized": "unauthorized",
  "embed.unsupportedHost.note":
    "Please open the Enterprise Dispatch entry inside the enterprise app, or go to the internal website.",
  "embed.consentRequired.heading": "Authorize Enterprise Dispatch",
  "embed.consentRequired.sub":
    "First use · please confirm the scopes below · consent_required",
  "embed.consentRequired.scope1Title": "Read employee identity and department",
  "embed.consentRequired.scope1Body":
    "Resolve the hand-off token to create bookings",
  "embed.consentRequired.scope2Title": "Share dispatch-required trip info",
  "embed.consentRequired.scope2Body":
    "Share the trip information needed for dispatch with DRTS",
  "embed.consentRequired.scope3Title": "Charge to cost center",
  "embed.consentRequired.scope3Body":
    "Trip cost is recorded to the chosen cost center and reconciled monthly",
  "embed.consentRequired.banner":
    "Never reads your account or password · identity is carried in securely by the enterprise app. You can revoke access anytime in the enterprise app settings.",
  "embed.fallbackToWeb.hero": "Enterprise app handoff unavailable",
  "embed.fallbackToWeb.nextTitle": "Next",
  "embed.fallbackToWeb.nextBody":
    "This page did not obtain a valid enterprise embedded identity. Use the internal website version and sign in with enterprise SSO to continue creating bookings.",
  "embed.fallbackToWeb.siteRow": "Internal website",
  "embed.fallbackToWeb.loginRow": "Sign-in method",
  "embed.fallbackToWeb.loginValue": "Enterprise SSO",
  "embed.fallbackToWeb.secRow": "Security",
  "embed.fallbackToWeb.secValue": "Do not enter credentials on this page",
  "party.passenger": "Passenger",
  "party.self": "Self booking",
  "party.delegate": "Booked by {name} · passenger ≠ requester",
  "home.greeting.line": "{tenant} · {dept}",
  "home.activeTrip.sub": "Jump back to your current ride",
  "home.activeTrip.etaSuffix": "min to pickup",
  "home.upcoming.sub": "{count} · incl. pending approval",
  "home.upcoming.all": "All bookings",
  "home.upcoming.delegateShort": "{name} booked",
  "home.quickCreate.airport": "Airport transfer",
  "home.policy.title": "Policy reminder",
  "home.cta.backHome": "Back to home",
  "new.step.fill": "Fill in",
  "new.step.confirm": "Confirm",
  "new.step.submit": "Submit",
  "new.passenger.self": "Book for myself",
  "new.passenger.other": "Book for others",
  "new.passenger.choose": "Choose passenger",
  "new.passenger.chooseHint":
    "Search a coworker in the directory, or enter a guest name",
  "new.airport.optional": "Optional",
  "new.airport.hint": "Only for airport transfers",
  "new.airport.direction": "Direction",
  "new.airport.outbound": "Departure",
  "new.airport.inbound": "Arrival",
  "new.airport.terminal": "Terminal",
  "new.airport.flight": "Flight no.",
  "new.airport.luggage": "Luggage",
  "new.field.notes": "Notes",
  "new.costCenter.hint":
    "Primary enterprise field · drives cost ownership and approval",
  "new.next.cancel": "Cancel",
  "new.check.title": "Live check",
  "new.check.valid": "Valid",
  "new.check.pending": "Required",
  "new.check.exempt": "No approval",
  "new.check.quota": "Available amount",
  "new.check.quotaBlocked": "Booking blocked by quota",
  "new.check.fare": "Estimated fare",
  "new.check.fareValue": "≈ NT$ 1,180",
  "new.check.impact": "Quota impact",
  "new.check.impactValue": "Reserves 1 ride this trip",
  "review.quota.currentBalance": "Available balance ({period}) · {amount}",
  "review.quota.noAmountLimit": "No monetary limit",
  "review.quota.unavailable": "Cost center balance is unavailable",
  "review.preview.fareUnavailable": "Fare estimate unavailable",
  "review.preview.quotaUnavailable": "Quota impact unavailable",
  "review.preview.approvalUnavailable": "Approval preview unavailable",
  "review.preview.loading": "Checking quote and policy…",
  "review.submit.invalidTime":
    "The pickup time is no longer valid. Go back to change it.",
  "review.preview.edit": "Rechecked when you save changes",
  "review.preview.quotaImpact":
    "{period} after this trip · {amount} · Rides left: {rides}",
  "review.preview.noRideLimit": "No limit",
  "review.preview.decision.allow": "No approval required",
  "review.preview.decision.warn": "Allowed with a policy warning",
  "review.preview.decision.require_approval": "Approval required",
  "review.preview.decision.block": "Blocked by policy",
  "review.preview.decision.manual_review": "Manual review required",
  "review.costCenter.noActiveMatch": "No active cost center matches this code",
  "review.costCenter.legacy": "Manually entered",
  "review.costCenter.unverified": "Cost center could not be verified",
  "review.approval.needs": "Manager approval needed",
  "review.approval.quotaImpactValue": "Reserves 1 ride · 24 / 40 this month",
  "review.summary.placard": "Placard",
  "review.policy.cancel":
    "Free to cancel over 1h before; within 1h counts as 1 ride.",
  "review.policy.command":
    "Submit is a dispatch command; the system may reply 'accepted, awaiting confirmation', not instant.",
  "submitted.refresh": "Refresh",
  "detail.card.driver": "Driver / vehicle",
  "detail.card.cost": "Cost & approval",
  "detail.action.edit": "Edit",
  "detail.action.cancel": "Cancel booking",
  "detail.action.receipt": "Get receipt",
  "detail.action.track": "Track trip",
  "detail.actions.note":
    "Action availability follows backend availableActions, not status text.",
  "detail.approval.approved": "Approved",
  "detail.timeline.created": "Booking created",
  "detail.timeline.createdBody":
    "Booked by 周敏 (admin secretary) · passenger Sato Kenji",
  "detail.timeline.approved": "Approval granted",
  "detail.timeline.approvedBody":
    "Approved by 高志遠 (Product manager) · client hosting",
  "detail.timeline.accepted": "Command accepted",
  "detail.timeline.assigned": "Vehicle assigned",
  "detail.timeline.assignedBody": "Business sedan · driver 張家豪 · ARJ-7720",
  "detail.timeline.enroute": "Driver en route to pickup",
  "detail.timeline.enrouteBody": "Approx. 12 min after arrival",
  "bookings.filter.all": "All",
  "bookings.filter.mine": "Booked for me",
  "bookings.filter.byme": "Booked by me",
  "bookings.search": "Search passenger / ID",
  "bookings.col.id": "ID",
  "bookings.col.passenger": "Passenger / booked by",
  "bookings.col.route": "Trip",
  "bookings.col.time": "Time",
  "bookings.col.costCenter": "Cost center",
  "bookings.col.state": "Status",
  "trip.stage.assigned": "Assigned",
  "trip.stage.enroute": "To pickup",
  "trip.stage.arrived": "Arrived",
  "trip.stage.inprogress": "In progress",
  "trip.stage.completed": "Done",
  "trip.etaArrival": "min · estimated arrival",
  "trip.etaUnit": "min · estimated",
  "trip.etaNote":
    "Arrival time is a system estimate and may change with traffic · this surface does not reassign.",
  "receipt.completed": "Trip completed",
  "receipt.completedAt": "Completed at",
  "receipt.incomplete": "Trip has not been completed",
  "receipt.proofPending": "Awaiting trip proof",
  "receipt.unavailable.cancelled": "Cancelled trips do not have a receipt.",
  "receipt.unavailable.enterpriseDispatchCancelled":
    "Trip cancelled through Enterprise Dispatch. Cancelled trips do not have a receipt.",
  "receipt.unavailable.approvalRejected":
    "Approval rejected. Cancelled trips do not have a receipt.",
  "receipt.unavailable.noSupplyCancelled":
    "No available vehicles. Cancelled trips do not have a receipt.",
  "receipt.unavailable.incomplete":
    "A receipt can only be issued after the trip is complete.",
  "receipt.unavailable.proofPending":
    "A receipt is unavailable until the required trip proof is recorded.",
  "receipt.backHistory": "Back to history",
  "receipt.download": "Download receipt PDF",
  "help.contact.call": "Call support",
  "help.contact.online": "Online support",
  "help.policy.approval": "Approval threshold NT$ 1,500",
  "help.policy.costCenter": "Cost center required",
  "help.policy.cancel": "Cancellation window 1 hour",
  "help.policy.quota": "Monthly quota 40 rides / department",
  "fixture.vehicle.van": "6-seater",

  // ── password login (PWD-LOGIN-009) ──
  "login.title": "Enterprise Dispatch Sign-In",
  "login.subtitle":
    "Sign in with your organization's managed identity, or with an email and password if your account has one.",
  "login.error.stateMismatch":
    "This sign-in does not match the one you started. Please sign in again.",
  "login.error.stateExpired":
    "The sign-in expired or its state was lost. Please sign in again.",
  "login.error.cancelled":
    "Google sign-in was cancelled. Sign in again to continue.",
  "login.error.unavailable":
    "The sign-in service is temporarily unavailable. Please try again later.",
  "login.error.exchangeDenied":
    "Google sign-in could not be completed. Check that you are using the Google account that was invited, then try again. If your invitation link has expired or was already used, ask your administrator to send a new one.",
  "login.error.default": "Sign-in failed. Please try again.",
  "login.password.divider": "Or sign in with email and password",
  "login.password.emailLabel": "Email",
  "login.password.passwordLabel": "Password",
  "login.password.signIn": "Sign in",
  "login.password.signInWithGoogle": "Sign in with Google / OIDC",
  "login.password.forgotPassword": "Forgot your password?",
  "login.password.verificationToggleShow": "I have a verification code",
  "login.password.verificationToggleHide": "Hide verification code",
  "login.password.useAuthenticatorCode": "Authenticator app code",
  "login.password.useRecoveryCode": "Use a recovery code",
  "login.password.totpCodeLabel": "Authenticator code",
  "login.password.totpCodeHint":
    "Enter the 6-digit code from your authenticator app.",
  "login.password.recoveryCodeLabel": "Recovery code",
  "login.password.recoveryCodeHint":
    "Enter one of the one-time recovery codes you saved during setup.",
  "login.password.busy": "Signing in...",
  "login.password.genericError":
    "The email or password is incorrect, or the account is not available. If your account uses two-factor authentication, enter your code above and try again.",

  // ── account form errors, by server error code ──
  "accountError.operationFailed":
    "The request could not be completed. Please try again later.",
  "accountError.passwordPolicyViolation":
    "This password does not meet the requirements. Use the minimum length shown below the field (128 characters at most) and avoid common or previously leaked passwords.",
  "accountError.resetLinkInvalid":
    "This reset link is invalid or has expired. Request a new one from the forgot-password page.",
  "accountError.invitationDenied":
    "This invitation cannot be accepted. It may have been used, expired or withdrawn. Ask the administrator who invited you to send a new one.",
  "accountError.passwordLoginUnavailable":
    "Password sign-in and setup are currently unavailable. Please try again later.",
  "accountError.totpConfirmationFailed":
    "The verification code was not accepted. Enter the code your authenticator app shows now. If it still fails, start the setup again.",
  "accountError.totpNotConfirmed":
    "Two-factor authentication is not set up on this account yet. Finish the setup first.",
  "accountError.mfaRequired":
    "This action needs a recent sign-in with two-factor authentication. Sign out, sign in again with your verification code, then retry.",

  "passwordSetup.newPasswordLabel": "New password",
  "passwordSetup.confirmPasswordLabel": "Confirm new password",
  "passwordSetup.passwordHint":
    "Use at least 15 characters, or at least 8 if two-factor authentication is enabled on this account.",
  "passwordSetup.save": "Save password",
  "passwordSetup.mismatch": "The two passwords you entered do not match.",
  "passwordSetup.saved":
    "Your password has been saved. All existing sessions on this account have been signed out.",
  "passwordSetup.backToLogin": "Back to sign-in",

  "forgotPassword.title": "Forgot your password",
  "forgotPassword.description":
    "Enter the email address on your account. If it has a password set, we will send a reset link.",
  "forgotPassword.requestReset": "Send reset link",
  "forgotPassword.accepted":
    "If an account with a password exists for that email, a reset link has been sent. Check your inbox.",

  "resetPassword.title": "Reset your password",
  "resetPassword.description":
    "Choose a new password. Signing in again will require it; all other sessions on this account will be signed out.",
  "resetPassword.invalidLink":
    "This reset link is missing a token. Request a new one from the forgot-password page.",

  // ── TOTP two-factor setup (PWD-LOGIN-009) ──
  "totp.enrollTitle": "Set up two-factor authentication",
  "totp.enrollDescription":
    "Add an authenticator app (such as Google Authenticator or Authy) for an extra sign-in step.",
  "totp.start": "Start setup",
  "totp.manualSecretLabel": "Manual setup key",
  "totp.manualSecretHint":
    "If you cannot scan a code, enter this key manually as a text/time-based (TOTP) account in your authenticator app.",
  "totp.otpauthUriLabel": "Setup link",
  "totp.otpauthUriHint":
    "Some authenticator apps can add this account directly if you open or paste this link on the same device.",
  "totp.confirmCodeLabel": "Enter the 6-digit code from your app",
  "totp.confirm": "Confirm and enable",
  "totp.recoveryCodesTitle": "Save your recovery codes",
  "totp.recoveryCodesNotice":
    "These one-time recovery codes are shown only once. Save them somewhere safe; each can be used once if you lose access to your authenticator app.",
  "totp.copy": "Copy codes",
  "totp.copied": "Codes copied to clipboard.",
  "totp.copyFailed":
    "Could not copy automatically. Please select and copy the codes manually.",
  "totp.download": "Download codes",
  "totp.dismiss": "I have saved these codes",

  // ── account security (PWD-LOGIN-009) ──
  "accountSecurity.title": "Account security",
  "accountSecurity.totpSectionTitle": "Two-factor authentication",
  "accountSecurity.totpCta": "Set up two-factor authentication",
  "accountSecurity.passwordSectionTitle": "Password",
  "accountSecurity.passwordSectionBody":
    "To change your password, request a reset link by email on the forgot-password page.",
  "accountSecurity.passwordCta": "Request a password reset email",
  "accountSecurity.sessionsTitle": "Signed-in devices",
  "accountSecurity.sessionsEmpty": "No active sessions were found.",
  "accountSecurity.currentSessionBadge": "This device",
  "accountSecurity.sessionRealmLabel": "Access",
  "accountSecurity.sessionAuthTimeLabel": "Signed in at",
  "accountSecurity.sessionMethodsLabel": "Sign-in method",
  "accountSecurity.revokeSession": "Sign out this device",
  "accountSecurity.revokeAllSessions": "Sign out of all devices",
  "accountSecurity.sessionRevoked": "That device has been signed out.",
} as const;

export type TranslationKey = keyof typeof en;

const zh: Record<TranslationKey, string> = {
  "app.title": "企業派車",
  "app.description": "企業員工自助派車前台。",
  "common.self": "本人",
  "common.bookedByDelegate": "{name} 代訂",
  "common.etaEstimate": "{minutes} 分鐘 · 估計",
  "common.etaArrival": "分鐘 · 估計抵達",
  "common.support24h": "{phone} · 24h",
  "common.notReady": "待結算",
  "common.generalDispatch": "一般企業派車",
  "common.steps.next": "下一步",
  "card.sub.enterprisePolicy": "企業政策",
  "card.sub.passenger": "乘客",
  "card.sub.pickupDropoff": "上車 · 下車",
  "card.sub.pickupDropoffWindow": "上車 · 下車 · 時段",
  "card.sub.costCenter": "成本中心",
  "card.sub.costVehicleNotes": "成本中心 · 車型 · 備註",
  "card.sub.helperReads": "輔助讀取",
  "card.sub.costApproval": "費用 · 審批",
  "card.sub.costOwnershipApproval": "費用歸屬 · 審批",
  "card.sub.passengerVsBookedBy": "乘客 vs 下單人",
  "card.sub.trip": "行程",
  "card.sub.timelineCrossActor": "跨角色時間線",
  "card.sub.assigned": "已指派",
  "card.sub.availableActions": "可用操作",
  "card.sub.handoffToken": "已簽署交接權杖",
  "shell.tenantSubtitle": "企業派車",
  "shell.operator": "智慧運輸科技 DRTS",
  "shell.nav.home": "首頁",
  "shell.nav.bookings": "我的預約",
  "shell.nav.trip": "行程",
  "shell.nav.help": "說明",
  "shell.quota": "本月額度",
  "shell.health.checking": "API 檢查中",
  "shell.health.healthy": "API 正常",
  "shell.health.degraded": "API 降級",
  "shell.health.down": "API 中斷",
  "shell.health.unknown": "API 未知",
  "shell.health.lastChecked": "最近檢查",
  "shell.env": resolveAuthoritativeEnterpriseShellEnv("zh"),
  "shell.env.production": "正式環境",
  "shell.env.staging": "預發環境",
  "shell.env.preview": "預覽環境",
  "shell.env.sandbox": "沙盒環境",
  "shell.env.dev": "開發環境",
  "shell.env.mock": "模擬資料",
  "shell.env.unknown": "未知環境",
  "app.environment.production": "正式環境",
  "app.environment.staging": "預發環境",
  "app.environment.preview": "預覽環境",
  "app.environment.sandbox": "沙盒環境",
  "app.environment.dev": "開發環境",
  "app.environment.mock": "模擬資料",
  "app.environment.unknown": "未知環境",
  "shell.language.switch": "切換語言",
  "shell.language.en": "English",
  "shell.language.zh": "繁體中文",
  "shell.language.icon": "文/A",
  "shell.supportNotifications": "支援通知",
  "shell.footer.product": "企業派車前台",
  "shell.footer.operatedBy": "接送服務由 {operator} 營運",
  "embed.caption": "可內嵌於企業 App",
  "embed.consentHelp":
    "請回到企業 App 確認乘客、行程與成本中心的授權範圍，再重新開啟派車。",
  "embed.readOnly": "此帳戶沒有建立預約的權限。",
  "embed.manual": "手動輸入",
  "embed.stale": "此項目已失效，請重新選擇",
  "embed.invalidDraft":
    "請確認必填欄位、名冊與地址、預約時間及成本中心，再試一次。",
  "embed.missingDraft": "請先建立預約，再確認內容。",
  "embed.changed": "費用或審批條件有變動，請重新確認後再送出。",
  "embed.date": "用車日期（台北時間）",
  "embed.cancellationNote":
    "預覽未提供取消期限，送出時可能已超過期限。送出後請查看預約詳情。能否取消及額度變動以系統處理結果為準。",
  "embed.cancellationDeadline": "取消期限（台北時間）",
  "embed.deadlineUnavailable": "未提供",
  "embed.tripHelp": "請回到企業 App 聯絡客服，並提供上方的預約編號。",
  "embed.readback": "預約狀態",
  "embed.retryAction": "重試原預約",
  "embed.retry": "目前無法確認送單結果。請在此頁重試，避免重複預約。",
  "shell.embed.title": "企業派車",
  "shell.embed.subtitle": "{tenant} · 企業 App",
  "shell.embed.status": "· 內嵌於 {tenant} app",
  "shell.embed.unknownHost": "未知宿主",
  "shell.tenant.unknown": "未知企業",
  "shell.tenant.error": "企業資料讀取失敗",
  "shell.user.unknown": "未知使用者",
  "shell.user.unauthenticated": "未登入",
  "shell.user.unauthenticatedSub": "請先登入",
  "shell.user.error": "身分讀取失敗",
  "shell.user.errorSub": "請稍後重試",
  "shell.role.unknown": "未知角色",
  "shell.role.tenant_admin": "企業管理員",
  "shell.role.tenant_ops_admin": "營運管理員",
  "shell.role.tenant_finance_admin": "財務管理員",
  "shell.role.tenant_approver": "審批主管",
  "shell.role.tenant_requester": "派車申請人",
  "shell.role.tenant_viewer": "檢視人員",
  "shell.role.tenant_user": "企業成員",
  "shell.quota.usedOfLimit": "{used} / {limit} 趟",
  "shell.quota.usedUnlimited": "{used} 趟（不限）",
  "shell.quota.bookingsCount": "{used} 筆預約",
  "shell.quota.unavailable": "未提供",
  "shell.quota.error": "額度讀取失敗",
  "home.greeting.tenantOnly": "{tenant}",
  "home.policy.quotaLimit":
    "本月額度：已使用 {used} / {limit} 趟（{period}）。",
  "home.policy.quotaUnlimited":
    "本月用量：已記錄 {used} 趟（{period}），未設定月趟次上限。",
  "home.policy.quotaUnavailable": "目前無法從企業額度 API 取得本月額度設定。",
  "home.policy.costCenterRequired": "所有用車須指定有效的啟用中成本中心。",
  "home.policy.costCenterWarnings": "目前有 {count} 個成本中心達額度警示。",
  "home.policy.enforcement.warn_only": "超額規則：僅顯示警示。",
  "home.policy.enforcement.require_approval": "超額規則：需主管審批。",
  "home.policy.enforcement.hard_block": "超額規則：達上限時停止建立預約。",
  "home.policy.supportEmail": "企業聯絡信箱：{email}",
  "home.policy.supportUnavailable":
    "如需協助，請聯繫貴公司派車管理員或查看說明頁。",
  "home.title": "嗨，{name}，要去哪裡？",
  "home.subtitle":
    "{tenant} · 為自己或同事建立企業派車，費用走成本中心、超額需審批。",
  "home.cta.create": "建立預約",
  "home.kpi.quota": "本月額度",
  "home.kpi.approval": "審批狀態",
  "home.kpi.approvalValue": "1 件待審",
  "home.kpi.approvalSub": "EB-6ND812 · 等待主管核准",
  "home.kpi.trips": "本月已用車",
  "home.kpi.tripsValue": "23 趟",
  "home.kpi.tripsSub": "產品部",
  "home.kpi.quotaSub": "預約數 · {period}",
  "home.kpi.approvalSub2": "待審批",
  "home.kpi.tripsSub2": "已完成",
  "home.activeTrip.title": "進行中的行程",
  "home.activeTrip.cta": "查看目前行程",
  "home.activeTrip.passenger": "乘客",
  "home.activeTrip.bookedBy": "下單人",
  "home.activeTrip.route": "行程",
  "home.activeTrip.eta": "ETA",
  "home.activeTrip.etaUnavailable": "ETA 暫不提供",
  "home.quickCreate.title": "快速建立",
  "home.quickCreate.badge": "自助服務",
  "home.quickCreate.self": "為自己預約",
  "home.quickCreate.delegate": "為同事 / 訪客代訂",
  "home.quickCreate.help": "查看政策與支援",
  "home.upcoming.title": "即將到來的預約",
  "home.upcoming.count": "{count} 筆",
  "home.upcoming.self": "本人預約",
  "home.upcoming.detail": "查看詳情",
  "home.upcoming.empty": "目前沒有即將到來的預約。",
  "home.draft.title": "下一筆預約草稿",
  "home.draft.policy": "政策提醒",
  "bookings.title": "我的預約",
  "bookings.subtitle": "前台歷史檢視與建立入口；不是派遣看板。",
  "bookings.create": "建立預約",
  "bookings.banner.title": "費用歸屬與審批優先",
  "bookings.banner.body":
    "預約送出後，狀態可能先顯示已受理或待審批；可用操作仍以 backend availableActions 為準。",
  "bookings.card.passengerBooker": "乘客 / 下單人",
  "bookings.card.costCenter": "成本中心",
  "bookings.card.route": "行程",
  "bookings.card.time": "時間",
  "bookings.card.detail": "查看詳情",
  "bookings.policy.title": "建立預約前提醒",
  "bookingLifecycle.gateway.body":
    "系統未以設計樣本取代 API 回應；請查看明確狀態與下一步。",
  "bookingLifecycle.gateway.action": "查看處理方式",
  "bookingLifecycle.status.active": "進行中",
  "bookingLifecycle.status.completed": "已完成",
  "bookingLifecycle.status.cancelled": "已取消",
  "bookingLifecycle.gateway.quota-blocked": "額度或政策限制",
  "bookingLifecycle.gateway.no-supply": "目前無法派車",
  "bookingLifecycle.gateway.degraded": "服務暫時不穩定",
  "bookingLifecycle.detail.cancel": "取消預約",
  "bookingLifecycle.detail.cancelling": "取消中…",
  "bookingLifecycle.detail.onsiteContact": "現場聯絡",
  "bookingLifecycle.history.loading": "正在讀取預約…",
  "bookingLifecycle.history.signInRequired":
    "請使用有效的企業租戶帳號登入後查詢預約。",
  "bookingLifecycle.history.signInUnavailable":
    "登入服務暫時無法連線，請稍後重試。",
  "bookingLifecycle.history.empty": "目前沒有預約。",
  "bookingLifecycle.history.sub":
    "依乘客、狀態與預約日期查詢，分頁查看所有符合條件的預約。",
  "bookingLifecycle.history.searchPlaceholder": "搜尋乘客姓名、電話或 Email",
  "bookingLifecycle.history.statusLabel": "狀態：",
  "bookingLifecycle.history.statusAll": "全部狀態",
  "bookingLifecycle.history.statusActive": "進行中",
  "bookingLifecycle.history.statusCompleted": "已完成",
  "bookingLifecycle.history.statusCancelled": "已取消",
  "bookingLifecycle.history.clearFilters": "清除篩選",
  "bookingLifecycle.history.dateRangeError": "結束日期必須晚於或等於起始日期。",
  "bookingLifecycle.history.filteredEmpty.title": "找不到符合條件的預約",
  "bookingLifecycle.history.filteredEmpty.body":
    "沒有任何預約符合您指定的乘客、狀態或日期區間篩選條件。",
  "bookingLifecycle.history.resultCount": "符合條件 {count} / 共 {total} 筆",
  "bookingLifecycle.history.resultCountAll": "共 {total} 筆預約",
  "bookingLifecycle.history.retry": "重新載入",
  "bookingLifecycle.history.dateFrom": "預約起始日期",
  "bookingLifecycle.history.dateTo": "預約結束日期",
  "bookingLifecycle.history.pageRange": "顯示第 {range} 筆，共 {pages} 頁",
  "bookingLifecycle.history.pageSizeLabel": "每頁顯示：",
  "bookingLifecycle.history.pageSizeAria": "每頁顯示筆數",
  "bookingLifecycle.history.pageSizeOption": "{size} 筆",
  "bookingLifecycle.history.previousPage": "上一頁",
  "bookingLifecycle.history.nextPage": "下一頁",
  "bookingLifecycle.detail.loading": "正在讀取預約詳情…",
  "bookingLifecycle.detail.enterpriseTag": "· 企業派車",
  "bookingLifecycle.detail.edit": "修改",
  "bookingLifecycle.detail.notFound.title": "找不到這筆預約",
  "bookingLifecycle.detail.notFound.body":
    "此預約可能已被移除，或連結有誤。請回到我的預約重新查詢。",
  "bookingLifecycle.detail.notFound.cta": "回到我的預約",
  "bookingLifecycle.detail.tripTitle": "行程",
  "bookingLifecycle.detail.contactTitle": "權責與聯絡",
  "new.title": "建立預約",
  "new.subtitle": "先確認乘客、成本中心與企業情境，再進入 review page。",
  "new.review": "前往確認頁",
  "new.banner.title": "企業語意優先",
  "new.banner.body":
    "這裡先確認 passenger、bookedBy、cost center、quota 與 approval posture；機場欄位只在情境需要時出現。",
  "new.card.booking": "預約內容",
  "new.field.passenger": "乘客",
  "new.field.bookedBy": "下單人",
  "new.field.pickup": "上車地點",
  "new.field.dropoff": "下車地點",
  "new.field.window": "預約時段",
  "new.field.time": "時間",
  "new.field.costCenter": "成本中心",
  "new.field.airport": "機場情境",
  "new.field.contact": "現場聯絡",
  "new.card.policy": "政策預覽",
  "new.card.policyBadge": "approval",
  "new.policy.approval": "審批結果",
  "new.policy.quotaImpact": "額度影響",
  "new.policy.vehicle": "車型",
  "new.card.saved": "常用選項",
  "new.saved.passengers": "乘客捷徑",
  "new.saved.addresses": "常用地址",
  "new.saved.costCenters": "成本中心",
  "new.directoryUnavailable":
    "目前無法讀取已儲存的乘客、地址與成本中心，請確認企業登入狀態後重新整理。",
  "new.card.next": "下一步",
  "new.next.review": "繼續到 review",
  "new.next.back": "返回我的預約",
  "review.title": "確認權責",
  "review.subtitle":
    "提交前最後確認 passenger、bookedBy、cost center、quota impact 與 approval posture。",
  "review.banner.title": "這筆預約需要審批",
  "review.banner.body":
    "送出後可能先顯示 accepted + pending；不要把畫面上的已受理誤認成已完成派車。",
  "review.card.summary": "預約摘要",
  "review.card.badge": "覆核",
  "review.luggage.count": "{count} 件",
  "review.summary.pickupDropoff": "上車 / 下車",
  "review.summary.time": "時間",
  "review.summary.costCenter": "成本中心",
  "review.summary.contact": "現場聯絡",
  "review.card.approval": "審批與額度",
  "review.approval.posture": "審批 posture",
  "review.approval.quotaImpact": "額度影響",
  "review.approval.notes": "備註",
  "review.card.checklist": "送出前確認",
  "review.card.submit": "提交 booking command",
  "review.submit": "送出預約",
  "review.submit.policyBlocked": "政策或額度限制，無法送出預約",
  "review.submit.submitting": "送到後端中",
  "review.submit.failed": "送出失敗",
  "review.back": "返回編輯",
  "submitted.title": "已受理",
  "submitted.subtitle": "create command 已接受，接下來等待審批與派車結果。",
  "submitted.badge": "已接受 + 待處理",
  "submitted.banner.title": "不要重複送出",
  "submitted.banner.body":
    "這個畫面代表命令已進入後端流程，後續是否立即確認派車仍取決於審批與供應狀態。",
  "submitted.card.summary": "送出摘要",
  "submitted.summary.bookingId": "後端 booking ID",
  "submitted.summary.orderId": "Owned order ID",
  "submitted.summary.status": "後端狀態",
  "submitted.summary.source": "服務類型",
  "submitted.summary.backendProof": "後端寫入已確認",
  "submitted.service.business_dispatch": "商務派車",
  "submitted.service.credit_card_airport_transfer": "信用卡卡友機場接送",
  "submitted.service.enterprise_dispatch": "企業派車",
  "submitted.service.insurance_replacement_vehicle": "保險代步車",
  "submitted.service.travel_agency_transfer": "旅行社接送",
  "submitted.status.active": "有效預約",
  "submitted.status.unconfirmed": "預約尚未確認",
  "submitted.status.missingId": "未提供預約編號。請到我的預約查詢。",
  "submitted.status.readUnavailable":
    "暫時無法取得預約詳情。請重新整理以查看最新狀態。",
  "submitted.approval.not_required": "無須審批",
  "submitted.approval.pending": "待審批",
  "submitted.approval.approved": "已核准",
  "submitted.approval.rejected": "審批遭拒",
  "submitted.notes.placardInstruction": "需舉牌「{placard}」",
  "submitted.approval.blocked": "審批政策阻擋",
  "submitted.approval.cancelled_by_re_evaluation": "重新評估後取消審批",
  "submitted.summary.estimatedResult": "等待主管審批後建立 booking detail",
  "submitted.pending": "查看待審批狀態",
  "submitted.bookings": "前往我的預約",
  "trip.title": "目前行程",
  "trip.subtitle": "最快回到目前用車狀態，ETA 為估計值。",
  "trip.pickup": "上車",
  "trip.dropoff": "下車",
  "trip.time": "時間",
  "trip.costCenter": "費用歸屬",
  "trip.contactDriver": "聯絡司機",
  "trip.contactLoading": "正在取得目前司機的聯絡方式…",
  "trip.contactReady": "正在透過目前司機的遮罩號碼撥號。",
  "trip.contactExpired": "聯絡方式已到期，請重試以取得目前司機的聯絡方式。",
  "trip.contactNoDriver": "此行程尚無可聯絡的司機，請重新整理或聯絡客服。",
  "trip.contactDenied":
    "您無法使用此行程的司機聯絡功能，請重新登入或聯絡客服。",
  "trip.contactMissing": "此預約已不存在。",
  "trip.contactError": "無法取得司機聯絡方式，請稍後重試。",
  "trip.contactProviderUnavailable":
    "司機遮罩通話目前無法使用，您仍可聯絡客服。",
  "trip.contactProviderError": "司機通話暫時無法使用，請重試或聯絡客服。",
  "trip.contactTerminal": "行程結束後無法再聯絡司機。",

  "trip.contactSupport": "企業客服",
  "trip.detail": "預約詳情",
  "trip.driverContactUnavailable": "司機聯絡資訊暫不提供",
  "trip.etaUnavailable": "ETA 暫不提供",
  "trip.empty.title": "目前沒有進行中的行程",
  "trip.empty.body": "當預約進入派車或行程進行中，會顯示在這裡。",
  "trip.empty.cta": "查看我的預約",
  "status.order.created": "已建立",
  "status.order.recording_pending": "記錄處理中",
  "status.order.ready_for_dispatch": "待派車",
  "status.order.preassigned": "預先指派",
  "status.order.assigned": "已派車",
  "status.order.driver_accepted": "司機已接單",
  "status.order.enroute_pickup": "前往上車",
  "status.order.arrived_pickup": "司機已抵達",
  "status.order.on_trip": "行程中",
  "status.order.proof_pending": "行程結束處理中",
  "status.order.completed": "已完成",
  "status.order.cancelled": "已取消",
  "status.order.redispatch_required": "需重新派車",
  "status.order.dispatch_failed": "派車失敗",
  "status.order.dispatch_timeout": "派車逾時",
  "status.order.no_supply": "暫無可派車輛",
  "status.order.delayed_queue": "延後排隊中",
  "status.order.exception_hold": "異常暫停",
  "help.title": "說明與支援",
  "help.subtitle": "企業用車政策、常見問題與客服資訊。",
  "help.banner.title": "accepted + pending 為正常流程",
  "help.banner.body":
    "系統可能先回覆已受理，再於確認或審批完成後更新狀態；不需要重複送出。",
  "help.policy.title": "常見政策",
  "help.contact.title": "支援聯絡",
  "help.contact.phone": "企業客服",
  "help.contact.email": "支援信箱",
  "help.contact.escalation": "升級處理",
  "help.contact.escalationValue": "成本中心更正、報帳問題、人工支援",
  "help.contact.channel": "通道定位",
  "help.contact.channelValue":
    "本前台僅供員工 / 行政自助預約，不提供後台治理模組",
  "help.faq.title": "常見問題",
  "detail.title": "預約詳情 · {id}",
  "detail.subtitle":
    "詳情頁以 availableActions 與 read-side projection 為主，不從狀態文字推導權限。",
  "detail.card.trip": "行程與權責",
  "detail.bookedBy": "下單人",
  "detail.pickupDropoff": "上車 / 下車",
  "detail.time": "時間",
  "detail.costCenter": "成本中心",
  "detail.vehicle": "車型",
  "detail.approval": "審批",
  "detail.airport": "機場情境",
  "detail.card.actions": "可用操作",
  "detail.card.progress": "進度 rail",
  "detail.back": "返回列表",
  "detail.receipt": "查看收據",
  "detail.tripOutcome": "查看行程結果",
  "receipt.title": "行程收據 · {id}",
  "receipt.subtitle": "收據只在支援的渠道與狀態下顯示。",
  "receipt.card.summary": "收據摘要",
  "receipt.passenger": "乘客",
  "receipt.costCenter": "成本中心",
  "receipt.fare": "車資",
  "receipt.expenseNote":
    "乘車收據可供報支使用。如需稅務憑證，請依企業報支流程辦理。",
  "receipt.readUnavailable": "收據服務暫時無法使用，請稍後再試。",
  "receipt.route": "行程",
  "receipt.banner.title": "這筆行程目前沒有可下載收據",
  "receipt.banner.body":
    "可能尚未完成結算，或這個渠道不提供獨立 receipt。請改由企業報帳流程或客服支援處理。",
  "receipt.back": "返回預約詳情",
  "state.supportTemplate": "支援安全範本",
  "state.supportTemplateBody":
    "所有 gate state 都應提供原因、影響、下一步與企業支援資訊。",
  "state.details": "狀態詳情",
  "state.embedStatus": "身分交付狀態",
  "state.embedBanner": "embed identity",
  "state.embedBannerBody":
    "內嵌版沿用相同 booking 語意，但由 host app 負責 session hand-off，且不顯示後台導覽。",
  "state.next": "下一步",
  "bookingFlow.title": "網站版預約流程",
  "bookingFlow.subtitle": "範例流程：首頁 → 新建 → 確認 → 已送出",
  "bookingFlow.badge": "enterprise_dispatch",
  "bookingFlow.home": "首頁",
  "bookingFlow.new": "建立預約",
  "bookingFlow.review": "確認送出",
  "bookingFlow.submitted": "提交結果",
  "gate.authRequired.title": "需要重新登入",
  "gate.authRequired.subtitle":
    "目前沒有可用的企業登入 session，無法顯示員工預約資料。",
  "gate.authRequired.detail.reason": "原因",
  "gate.authRequired.detail.reasonValue": "企業 SSO session 遺失或已逾時",
  "gate.authRequired.detail.impact": "影響",
  "gate.authRequired.detail.impactValue":
    "不能查看 booking、quota 與成本中心資料",
  "gate.authRequired.detail.next": "下一步",
  "gate.authRequired.detail.nextValue": "回到企業入口重新登入後再繼續",
  "gate.authRequired.action.primary": "重新登入",
  "gate.authRequired.action.secondary": "查看支援",
  "gate.suspended.title": "目前沒有使用權限",
  "gate.suspended.subtitle": "這個帳號或租戶設定暫時不能建立企業派車。",
  "gate.suspended.detail.reasonValue": "租戶權限或員工資格未開通",
  "gate.suspended.detail.impactValue": "不能建立新預約或查看敏感權責資料",
  "gate.suspended.detail.nextValue": "聯絡企業管理員或客服確認權限",
  "gate.suspended.action.primary": "聯絡企業客服",
  "gate.suspended.action.secondary": "返回首頁",
  "gate.approvalPending.title": "申請已送出，等待審批",
  "gate.approvalPending.subtitle":
    "預約命令已被接受，但仍要等成本中心或主管核准。",
  "gate.approvalPending.detail.status": "狀態",
  "gate.approvalPending.detail.statusValue": "已接受 + 待處理",
  "gate.approvalPending.detail.authority": "責任",
  "gate.approvalPending.detail.authorityValue":
    "成本中心與審批結果以 backend 為準",
  "gate.approvalPending.detail.reasonValue":
    "預約已接受 + 待處理，仍在等待成本中心或主管審批",
  "gate.approvalPending.detail.impactValue":
    "審批結果回寫前，尚不會進入最終派車",
  "gate.approvalPending.detail.nextValue": "可先查看預約詳情，無需重複送出",
  "gate.approvalPending.action.primary": "查看我的預約",
  "gate.approvalPending.action.secondary": "前往說明",
  "gate.approvalRejected.title": "審批未通過",
  "gate.approvalRejected.subtitle":
    "這筆企業派車未獲得必要的成本中心或主管同意。",
  "gate.approvalRejected.detail.reasonValue": "審批結果拒絕或政策不允許",
  "gate.approvalRejected.detail.impactValue": "本次預約不能繼續派車",
  "gate.approvalRejected.detail.nextValue":
    "調整行程內容或改用其他成本中心後重送",
  "gate.approvalRejected.action.primary": "重新建立預約",
  "gate.approvalRejected.action.secondary": "查看支援",
  "gate.quotaBlocked.title": "額度或政策限制",
  "gate.quotaBlocked.subtitle":
    "目前額度、政策規則或成本中心狀態不允許建立新單。",
  "gate.quotaBlocked.detail.reasonValue":
    "quota summary 或 policy preview 顯示 blocked",
  "gate.quotaBlocked.detail.impactValue": "不能提交 create command",
  "gate.quotaBlocked.detail.nextValue":
    "更換成本中心、調整預約條件或請管理方處理",
  "gate.quotaBlocked.action.primary": "回到建立預約",
  "gate.quotaBlocked.action.secondary": "查看政策說明",
  "gate.noSupply.title": "目前無法派車",
  "gate.noSupply.subtitle":
    "系統已接受需求，但在這個時段或區域沒有可供應車隊。",
  "gate.noSupply.detail.statusValue": "請求已接受，目前無可用供給",
  "gate.noSupply.detail.reasonValue": "需求已接受，但目前沒有可用車隊供給",
  "gate.noSupply.detail.impactValue": "不保證可即時補派",
  "gate.noSupply.detail.nextValue": "保留紀錄並由客服協助後續安排",
  "gate.noSupply.action.primary": "查看目前預約",
  "gate.noSupply.action.secondary": "聯絡客服",
  "gate.degraded.title": "服務暫時降級",
  "gate.degraded.subtitle": "部分即時資料或預約命令目前可能延遲更新。",
  "gate.degraded.detail.impactValue": "ETA、quota 或審批資訊可能晚於平常同步",
  "gate.degraded.detail.reasonValue": "即時資料或預約命令處理目前延遲",
  "gate.degraded.detail.recommendation": "建議",
  "gate.degraded.detail.recommendationValue":
    "避免重複送出相同 booking command",
  "gate.degraded.detail.nextValue": "若狀態持續未更新，請聯絡客服協助",
  "gate.degraded.action.primary": "查看我的預約",
  "gate.degraded.action.secondary": "查看說明",
  "embed.handoffOk.title": "已接收企業 App 身分交付",
  "embed.handoffOk.subtitle":
    "host app 已帶入 tenant-scoped session，可直接進入自助預約流程。",
  "embed.handoffOk.detail.source": "來源",
  "embed.handoffOk.detail.sourceValue": "enterprise app webview",
  "embed.handoffOk.detail.session": "session",
  "embed.handoffOk.detail.sessionValue": "已接受租戶範圍交接",
  "embed.handoffOk.detail.restriction": "限制",
  "embed.handoffOk.detail.restrictionValue": "不顯示 admin 或 ops 導覽",
  "embed.handoffOk.action.primary": "開始預約用車",
  "embed.handoffOk.action.secondary": "回到企業網站版",
  "embed.reauthRequired.title": "需要重新驗證",
  "embed.reauthRequired.subtitle":
    "內嵌 token 已逾時，必須回到企業 App 重新建立 session。",
  "embed.reauthRequired.detail.reasonValue": "宿主權杖已過期或失效",
  "embed.reauthRequired.detail.impactValue": "不能讀取 tenant booking data",
  "embed.reauthRequired.detail.nextValue": "回到 host app 重新登入後再開啟",
  "embed.reauthRequired.action.primary": "返回企業 App",
  "embed.reauthRequired.action.secondary": "改走企業網站版",
  "embed.unsupportedHost.title": "這個開啟來源不受支援",
  "embed.unsupportedHost.subtitle": "偵測到的 host app 或網域不在允許清單內。",
  "embed.unsupportedHost.detail.reasonValue": "錯誤的 realm 或不支援的宿主容器",
  "embed.unsupportedHost.detail.impactValue":
    "為避免錯誤身份混用，系統不載入資料",
  "embed.unsupportedHost.detail.nextValue":
    "請從企業正式 App 或企業網站入口開啟",
  "embed.unsupportedHost.action.primary": "前往企業網站版",
  "embed.unsupportedHost.action.secondary": "查看支援",
  "embed.consentRequired.title": "需要確認企業授權範圍",
  "embed.consentRequired.subtitle":
    "這次內嵌啟動需要先確認成本中心或租戶資料使用範圍。",
  "embed.consentRequired.detail.scope": "範圍",
  "embed.consentRequired.detail.scopeValue": "乘客、成本中心、訂單紀錄",
  "embed.consentRequired.detail.purpose": "目的",
  "embed.consentRequired.detail.purposeValue": "僅供企業派車前台使用",
  "embed.consentRequired.detail.nextValue": "確認後繼續建立或查詢預約",
  "embed.consentRequired.action.primary": "同意並繼續",
  "embed.consentRequired.action.secondary": "改走企業網站版",
  "embed.fallbackToWeb.title": "改走企業網站版完成操作",
  "embed.fallbackToWeb.subtitle":
    "目前 embed session 不完整，建議切回網站版以完成預約或查詢。",
  "embed.fallbackToWeb.detail.reasonValue": "身分交接未完成",
  "embed.fallbackToWeb.detail.priority": "優先",
  "embed.fallbackToWeb.detail.priorityValue": "保持企業身份與審批語意一致",
  "embed.fallbackToWeb.detail.nextValue": "切換到網站版後再繼續 booking flow",
  "embed.fallbackToWeb.action.primary": "前往企業網站版",
  "embed.fallbackToWeb.action.secondary": "返回 host app",
  "fixture.user.role": "行政祕書",
  "fixture.user.department": "營運支援",
  "fixture.tenant.department": "產品部",
  "fixture.passenger.guestSato": "訪客 · Sato Kenji",
  "fixture.costCenter.prd01": "產品部一般差旅",
  "fixture.costCenter.prd07": "產品部客戶接待",
  "fixture.costCenter.ops03": "營運支援行政",
  "fixture.place.taipeiHq": "台北總部",
  "fixture.place.taipeiHqFull": "台北總部 · 台北市信義區松高路 19 號",
  "fixture.place.nangangRdc": "南港研發中心",
  "fixture.place.nangangRdcFull": "南港研發中心 · 台北市南港區三重路 19-2 號",
  "fixture.place.songshanT1Full":
    "臺北松山機場 T1 · 台北市松山區敦化北路 340-10 號",
  "fixture.place.taoyuanT1Arrival": "桃園機場 T1 · 入境大廳",
  "fixture.place.taoyuanT2": "桃園機場 T2",
  "fixture.place.taoyuanT2Full": "桃園機場 T2 · 桃園市大園區航站南路 9 號",
  "fixture.place.grandHyatt": "君悅酒店",
  "fixture.place.grandHyattFull": "君悅酒店 · 台北市信義區松壽路 2 號",
  "fixture.place.hsinchuPark": "新竹科學園區",
  "fixture.contact.zhou": "周敏 · #1180",
  "fixture.contact.lin2204": "林冠廷 · #2204",
  "fixture.contact.chen": "陳思妤 · #2231",
  "fixture.contact.huang": "黃柏睿 · #3310",
  "fixture.contact.lin1180": "林宜君 · #1180",
  "fixture.bookingDraft.approval": "超過 NT$ 1,500，需主管審批",
  "fixture.bookingDraft.quotaImpact": "預估佔用 NT$ 1,980 與 1 趟額度",
  "fixture.bookingDraft.vehicle": "商務車",
  "fixture.bookingDraft.notes": "外賓接待，需於接機大廳舉牌。",
  "fixture.policy.1": "單趟超過 NT$ 1,500 需部門主管審批。",
  "fixture.policy.2": "所有用車須指定有效成本中心。",
  "fixture.policy.3": "用車前 1 小時內取消計入額度。",
  "fixture.reviewChecklist.1":
    "乘客與下單人不同，現場聯絡與費用歸屬已分開顯示。",
  "fixture.reviewChecklist.2":
    "成本中心與 quota impact 已確認，提交後可能先進入 accepted + pending。",
  "fixture.reviewChecklist.3":
    "若主管審批尚未完成，booking detail 會以 availableActions 控制下一步。",
  "fixture.tripProgress.1": "預約已建立",
  "fixture.tripProgress.2": "主管已核准",
  "fixture.tripProgress.3": "已派車",
  "fixture.tripProgress.4": "司機前往上車點",
  "fixture.tripProgress.5": "行程完成",
  "fixture.supportFaq.1.q": "為什麼送出後會先看到待審批？",
  "fixture.supportFaq.1.a":
    "企業派車採 command pattern，系統先接受請求，再等待審批或派車結果。",
  "fixture.supportFaq.2.q": "可以在前台直接改派司機嗎？",
  "fixture.supportFaq.2.a":
    "不行。前台只顯示 booking / trip 狀態，不做 dispatch 決策。",
  "fixture.supportFaq.3.q": "沒有收據的行程要怎麼處理？",
  "fixture.supportFaq.3.a":
    "若這個渠道未提供 receipt，請改由企業報帳或客服支援處理。",
  "fixture.bookingState.assigned": "已派車",
  "fixture.bookingState.approval": "待審批",
  "fixture.bookingState.reserved": "已受理",
  "fixture.bookingState.enroute": "前往上車",
  "fixture.bookingState.completed": "已完成",
  "fixture.bookingState.cancelled": "已取消",
  "fixture.bookingState.nosupply": "無法派車",
  "fixture.action.view": "查看詳情",
  "fixture.action.cancel": "取消預約",
  "fixture.action.contact_support": "聯絡客服",
  "fixture.action.view_receipt": "查看收據",
  "fixture.action.track_trip": "追蹤行程",
  "fixture.vehicle.business": "商務車",
  "fixture.vehicle.standard": "一般轎車",
  "state.supportLine": "需要協助？企業客服 {phone} · 24h",
  "embed.handoffOk.hero": "已透過企業 App 登入",
  "embed.handoffOk.posture": "handoff_ok · 自動帶入",
  "embed.handoffOk.cardTitle": "身分由企業 App 帶入",
  "embed.handoffOk.tokenSignature": "企業簽章有效",
  "embed.handoffOk.tokenEmployee": "員工身分已解析",
  "embed.handoffOk.tokenScope": "租戶 scope",
  "embed.handoffOk.dept": "部門",
  "embed.handoffOk.deptValue": "產品部 · #2204",
  "embed.handoffOk.banner":
    "免再登入 · 略過獨立登入，直接進入預約流程。內嵌頁不會要求輸入管理型憑證。",
  "embed.reauthRequired.hero": "登入狀態已逾時",
  "embed.reauthRequired.cardTitle": "連線狀態",
  "embed.reauthRequired.tokenSession": "企業工作階段已過期",
  "embed.reauthRequired.tokenToken": "交付權杖逾時",
  "embed.reauthRequired.banner":
    "為保護企業帳戶安全，請回到企業 App 重新驗證身分。此頁不會要求輸入帳號或密碼。",
  "embed.unsupportedHost.hero": "無法在此環境開啟",
  "embed.unsupportedHost.reasonTitle": "原因",
  "embed.unsupportedHost.reasonBody":
    "此功能僅能於授權的企業 App 內開啟。目前來源並非已授權的租戶環境，基於安全考量已封鎖載入。",
  "embed.unsupportedHost.detectTitle": "偵測結果",
  "embed.unsupportedHost.tokenOrigin": "來源主機未授權",
  "embed.unsupportedHost.tokenRealm": "租戶 realm 不符",
  "embed.unsupportedHost.unauthorized": "未授權",
  "embed.unsupportedHost.note":
    "請改由 鴻碩科技 企業 App 內的「企業派車」入口開啟，或前往內部網站。",
  "embed.consentRequired.heading": "授權使用企業派車",
  "embed.consentRequired.sub":
    "首次使用 · 請確認以下授權範圍 · consent_required",
  "embed.consentRequired.scope1Title": "讀取員工身分與部門",
  "embed.consentRequired.scope1Body": "解析交付權杖以建立預約",
  "embed.consentRequired.scope2Title": "共享派車必要資訊",
  "embed.consentRequired.scope2Body": "與 DRTS 共享派車所需的行程資訊",
  "embed.consentRequired.scope3Title": "記入成本中心",
  "embed.consentRequired.scope3Body": "用車費用記入所選成本中心並月結對帳",
  "embed.consentRequired.banner":
    "不會讀取帳號或密碼 · 身分由企業 App 安全帶入。可於企業 App 設定隨時撤回授權。",
  "embed.fallbackToWeb.hero": "未取得企業 App 身分交接",
  "embed.fallbackToWeb.nextTitle": "接下來",
  "embed.fallbackToWeb.nextBody":
    "此頁未取得有效的企業內嵌身分。您可改用企業內部網站版，以企業 SSO 登入後繼續建立預約。",
  "embed.fallbackToWeb.siteRow": "內部網站",
  "embed.fallbackToWeb.loginRow": "登入方式",
  "embed.fallbackToWeb.loginValue": "企業 SSO",
  "embed.fallbackToWeb.secRow": "安全性",
  "embed.fallbackToWeb.secValue": "不在此頁輸入憑證",
  "party.passenger": "乘客",
  "party.self": "本人預約",
  "party.delegate": "由 {name} 代訂 · 乘客非下單人",
  "home.greeting.line": "{tenant} · {dept}",
  "home.activeTrip.sub": "最快回到目前用車狀態",
  "home.activeTrip.etaSuffix": "分鐘後抵達上車點",
  "home.upcoming.sub": "{count} 筆 · 含待審批",
  "home.upcoming.all": "全部預約",
  "home.upcoming.delegateShort": "{name} 代訂",
  "home.quickCreate.airport": "機場接送",
  "home.policy.title": "政策提醒",
  "home.cta.backHome": "返回首頁",
  "new.step.fill": "填寫資訊",
  "new.step.confirm": "確認權責",
  "new.step.submit": "送出",
  "new.passenger.self": "為自己預約",
  "new.passenger.other": "為他人代訂",
  "new.passenger.choose": "選擇乘客",
  "new.passenger.chooseHint": "可從通訊錄搜尋同事，或輸入外賓姓名",
  "new.airport.optional": "選填",
  "new.airport.hint": "僅機場接送情境需要",
  "new.airport.direction": "方向",
  "new.airport.outbound": "出境",
  "new.airport.inbound": "入境",
  "new.airport.terminal": "航廈",
  "new.airport.flight": "航班編號",
  "new.airport.luggage": "行李件數",
  "new.field.notes": "備註 notes",
  "new.costCenter.hint": "企業用車主要欄位 · 將決定費用歸屬與審批",
  "new.next.cancel": "取消",
  "new.check.title": "即時檢核",
  "new.check.valid": "有效",
  "new.check.pending": "待填",
  "new.check.exempt": "免審批",
  "new.check.quota": "可用額度",
  "new.check.quotaBlocked": "額度限制，無法預約",
  "new.check.fare": "預估車資",
  "new.check.fareValue": "約 NT$ 1,180",
  "new.check.impact": "額度影響",
  "new.check.impactValue": "本趟預扣 1 趟",
  "review.quota.currentBalance": "可用額度（{period}）· {amount}",
  "review.quota.noAmountLimit": "無金額上限",
  "review.quota.unavailable": "暫時無法取得成本中心額度",
  "review.preview.fareUnavailable": "暫時無法取得預估車資",
  "review.preview.quotaUnavailable": "暫時無法試算額度影響",
  "review.preview.approvalUnavailable": "暫時無法預覽審批結果",
  "review.preview.loading": "正在查詢報價與政策…",
  "review.submit.invalidTime": "預約用車時間已無效，請返回修改。",
  "review.preview.edit": "儲存變更時重新檢查",
  "review.preview.quotaImpact":
    "{period} 本趟後剩餘 · {amount} · 可用趟次：{rides}",
  "review.preview.noRideLimit": "不限",
  "review.preview.decision.allow": "無須審批",
  "review.preview.decision.warn": "可送出，有政策提醒",
  "review.preview.decision.require_approval": "需要審批",
  "review.preview.decision.block": "政策阻擋",
  "review.preview.decision.manual_review": "需要人工審核",
  "review.costCenter.noActiveMatch": "找不到符合此代碼的啟用成本中心",
  "review.costCenter.legacy": "手動輸入",
  "review.costCenter.unverified": "無法確認成本中心",
  "review.approval.needs": "需主管審批",
  "review.approval.quotaImpactValue": "本趟預扣 1 趟 · 本月 24 / 40",
  "review.summary.placard": "舉牌",
  "review.policy.cancel":
    "用車前 1 小時以上取消免計額度；1 小時內取消計 1 趟。",
  "review.policy.command":
    "送出為派車指令，系統可能回覆「已受理、等待確認」，非即時完成。",
  "submitted.refresh": "重新整理",
  "detail.card.driver": "司機 / 車輛",
  "detail.card.cost": "費用與權責",
  "detail.action.edit": "修改",
  "detail.action.cancel": "取消預約",
  "detail.action.receipt": "取得收據",
  "detail.action.track": "追蹤行程",
  "detail.actions.note":
    "操作可用性以後端 availableActions 為準，不以狀態文字推導權限。",
  "detail.approval.approved": "已核准",
  "detail.timeline.created": "建立預約",
  "detail.timeline.createdBody": "由 周敏（行政祕書）代訂 · 乘客 Sato Kenji",
  "detail.timeline.approved": "審批通過",
  "detail.timeline.approvedBody": "高志遠（產品部主管）核准 · 客戶接待用車",
  "detail.timeline.accepted": "指令受理 accepted",
  "detail.timeline.assigned": "已派車",
  "detail.timeline.assignedBody": "指派 商務車 · 司機 張家豪 · ARJ-7720",
  "detail.timeline.enroute": "司機前往上車點",
  "detail.timeline.enrouteBody": "預計入境後 12 分鐘抵達",
  "bookings.filter.all": "全部",
  "bookings.filter.mine": "我預約的",
  "bookings.filter.byme": "我代訂的",
  "bookings.search": "搜尋乘客 / 編號",
  "bookings.col.id": "編號",
  "bookings.col.passenger": "乘客 / 下單",
  "bookings.col.route": "行程",
  "bookings.col.time": "時間",
  "bookings.col.costCenter": "成本中心",
  "bookings.col.state": "狀態",
  "trip.stage.assigned": "已派車",
  "trip.stage.enroute": "前往上車",
  "trip.stage.arrived": "抵達上車",
  "trip.stage.inprogress": "行程中",
  "trip.stage.completed": "完成",
  "trip.etaArrival": "分鐘 · 估計抵達",
  "trip.etaUnit": "分鐘 · 估計",
  "trip.etaNote": "抵達時間為系統估計，可能因路況變動 · 此通道不負責改派",
  "receipt.completed": "行程已完成",
  "receipt.completedAt": "完成時間",
  "receipt.incomplete": "行程尚未完成",
  "receipt.proofPending": "等待行程憑證",
  "receipt.unavailable.cancelled": "已取消的行程不提供收據。",
  "receipt.unavailable.enterpriseDispatchCancelled":
    "行程已透過企業派車取消。已取消的行程不提供收據。",
  "receipt.unavailable.approvalRejected": "審批遭拒。已取消的行程不提供收據。",
  "receipt.unavailable.noSupplyCancelled":
    "無可用車輛。已取消的行程不提供收據。",
  "receipt.unavailable.incomplete": "行程完成後才能開立收據。",
  "receipt.unavailable.proofPending": "須補齊所需的行程憑證，才能開立收據。",
  "receipt.backHistory": "返回歷史",
  "receipt.download": "下載收據 PDF",
  "help.contact.call": "撥打客服",
  "help.contact.online": "線上客服",
  "help.policy.approval": "審批門檻 NT$ 1,500",
  "help.policy.costCenter": "成本中心為必填",
  "help.policy.cancel": "取消窗口 1 小時",
  "help.policy.quota": "月額度 40 趟 / 部門",
  "fixture.vehicle.van": "七人座",

  // ── password login (PWD-LOGIN-009) ──
  "login.title": "企業派車登入",
  "login.subtitle":
    "使用貴組織的受控身分登入；若此帳號已設定密碼，也可以用電子郵件與密碼登入。",
  "login.error.stateMismatch": "登入狀態不符，請重新登入。",
  "login.error.stateExpired": "登入已逾時或登入狀態已遺失，請重新登入。",
  "login.error.cancelled": "您已取消 Google 登入。如要繼續，請重新登入。",
  "login.error.unavailable": "登入服務暫時無法使用，請稍後再試。",
  "login.error.exchangeDenied":
    "無法完成 Google 登入。請確認使用的是受邀的 Google 帳號後再試一次；若邀請連結已失效或已使用過，請聯絡管理員重新寄送邀請。",
  "login.error.default": "登入失敗，請重新嘗試。",
  "login.password.divider": "或使用電子郵件與密碼登入",
  "login.password.emailLabel": "電子郵件",
  "login.password.passwordLabel": "密碼",
  "login.password.signIn": "登入",
  "login.password.signInWithGoogle": "使用 Google / OIDC 登入",
  "login.password.forgotPassword": "忘記密碼？",
  "login.password.verificationToggleShow": "我有驗證碼",
  "login.password.verificationToggleHide": "隱藏驗證碼欄位",
  "login.password.useAuthenticatorCode": "驗證器 App 驗證碼",
  "login.password.useRecoveryCode": "使用復原碼",
  "login.password.totpCodeLabel": "驗證器驗證碼",
  "login.password.totpCodeHint": "請輸入驗證器 App 顯示的 6 位數驗證碼。",
  "login.password.recoveryCodeLabel": "復原碼",
  "login.password.recoveryCodeHint":
    "請輸入您設定時保存的其中一組一次性復原碼。",
  "login.password.busy": "登入中…",
  "login.password.genericError":
    "電子郵件或密碼不正確，或此帳號目前無法使用。若此帳號已啟用兩步驟驗證，請在上方輸入驗證碼後再試一次。",

  // ── account form errors, by server error code ──
  "accountError.operationFailed": "操作失敗，請稍後再試。",
  "accountError.passwordPolicyViolation":
    "密碼不符合規則。請使用欄位下方說明的最短長度（最多 128 個字元），並避免常見或曾外洩的密碼。",
  "accountError.resetLinkInvalid":
    "此重設連結無效或已過期，請從忘記密碼頁重新申請。",
  "accountError.invitationDenied":
    "無法接受此邀請，邀請可能已使用、已過期或已撤回。請聯絡邀請您的管理者重新寄送。",
  "accountError.passwordLoginUnavailable":
    "密碼登入與設定目前無法使用，請稍後再試。",
  "accountError.totpConfirmationFailed":
    "驗證碼未通過。請輸入驗證器 App 目前顯示的驗證碼；若仍失敗，請重新開始設定。",
  "accountError.totpNotConfirmed":
    "此帳號尚未完成兩步驟驗證設定，請先完成設定。",
  "accountError.mfaRequired":
    "此操作需要近期以兩步驟驗證登入。請先登出，再以驗證碼重新登入後重試。",

  "passwordSetup.newPasswordLabel": "新密碼",
  "passwordSetup.confirmPasswordLabel": "確認新密碼",
  "passwordSetup.passwordHint":
    "至少 15 個字元；若此帳號已啟用兩步驟驗證，則至少 8 個字元即可。",
  "passwordSetup.save": "儲存密碼",
  "passwordSetup.mismatch": "您輸入的兩次密碼不一致。",
  "passwordSetup.saved": "密碼已儲存。此帳號所有既有登入 session 均已登出。",
  "passwordSetup.backToLogin": "回到登入頁",

  "forgotPassword.title": "忘記密碼",
  "forgotPassword.description":
    "請輸入您帳號的電子郵件。若該帳號已設定密碼，我們會寄送重設連結。",
  "forgotPassword.requestReset": "寄送重設連結",
  "forgotPassword.accepted":
    "若該電子郵件對應的帳號已設定密碼，重設連結已寄出，請查看您的收件匣。",

  "resetPassword.title": "重設密碼",
  "resetPassword.description":
    "請設定新密碼。重設後需以新密碼重新登入；此帳號其他所有 session 將被登出。",
  "resetPassword.invalidLink":
    "此重設連結缺少驗證用的 token，請從忘記密碼頁重新申請。",

  // ── TOTP two-factor setup (PWD-LOGIN-009) ──
  "totp.enrollTitle": "設定兩步驟驗證",
  "totp.enrollDescription":
    "加入驗證器 App（例如 Google Authenticator 或 Authy），為登入加上一道額外驗證。",
  "totp.start": "開始設定",
  "totp.manualSecretLabel": "手動設定金鑰",
  "totp.manualSecretHint":
    "若無法掃描，可在驗證器 App 中以文字／時間制（TOTP）帳號手動輸入此金鑰。",
  "totp.otpauthUriLabel": "設定連結",
  "totp.otpauthUriHint":
    "部分驗證器 App 若在同一裝置開啟或貼上此連結，可直接新增此帳號。",
  "totp.confirmCodeLabel": "請輸入 App 顯示的 6 位數驗證碼",
  "totp.confirm": "確認並啟用",
  "totp.recoveryCodesTitle": "請保存您的復原碼",
  "totp.recoveryCodesNotice":
    "這些一次性復原碼只會顯示這一次，請妥善保存；若您之後無法使用驗證器 App，可各使用一次登入。",
  "totp.copy": "複製復原碼",
  "totp.copied": "已複製到剪貼簿。",
  "totp.copyFailed": "無法自動複製，請手動選取並複製復原碼。",
  "totp.download": "下載復原碼",
  "totp.dismiss": "我已保存這些復原碼",

  // ── account security (PWD-LOGIN-009) ──
  "accountSecurity.title": "帳號安全",
  "accountSecurity.totpSectionTitle": "兩步驟驗證",
  "accountSecurity.totpCta": "設定兩步驟驗證",
  "accountSecurity.passwordSectionTitle": "密碼",
  "accountSecurity.passwordSectionBody":
    "若要變更密碼，請至忘記密碼頁申請以電子郵件寄送重設連結。",
  "accountSecurity.passwordCta": "申請密碼重設信",
  "accountSecurity.sessionsTitle": "已登入裝置",
  "accountSecurity.sessionsEmpty": "目前沒有找到任何有效 session。",
  "accountSecurity.currentSessionBadge": "此裝置",
  "accountSecurity.sessionRealmLabel": "存取範圍",
  "accountSecurity.sessionAuthTimeLabel": "登入時間",
  "accountSecurity.sessionMethodsLabel": "登入方式",
  "accountSecurity.revokeSession": "登出此裝置",
  "accountSecurity.revokeAllSessions": "登出所有裝置",
  "accountSecurity.sessionRevoked": "該裝置已登出。",
};

export const translations: Record<Locale, Record<TranslationKey, string>> = {
  en,
  zh,
};

export function t(
  key: TranslationKey,
  params?: Params,
  locale: Locale = "zh",
): string {
  if (key === "shell.env") {
    return resolveAuthoritativeEnterpriseShellEnv(locale);
  }
  const template = translations[locale][key] ?? translations.zh[key] ?? key;
  if (!params) {
    return template;
  }

  return template.replace(/\{(\w+)\}/g, (_, token: string) => {
    const value = params[token];
    return value === undefined ? `{${token}}` : String(value);
  });
}

const LOGIN_ERROR_KEYS: Record<string, TranslationKey> = {
  AUTH_STATE_MISMATCH: "login.error.stateMismatch",
  AUTH_STATE_EXPIRED: "login.error.stateExpired",
  AUTH_LOGIN_CANCELLED: "login.error.cancelled",
  AUTH_CALLBACK_UNAVAILABLE: "login.error.unavailable",
  AUTH_SESSION_EXCHANGE_DENIED: "login.error.exchangeDenied",
};

/** The text for `?error=` on /login and /auth-required. The value comes from
 * the URL, so it is only ever looked up here and never shown. */
export function loginErrorMessage(
  error: string | string[] | undefined,
  locale: Locale = "zh",
): string | null {
  const code = Array.isArray(error) ? error[0] : error;
  if (!code) return null;
  const key = Object.hasOwn(LOGIN_ERROR_KEYS, code)
    ? LOGIN_ERROR_KEYS[code]
    : undefined;
  return t(key ?? "login.error.default", undefined, locale);
}

const KNOWN_TENANT_ROLE_KEYS: Record<string, TranslationKey> = {
  tenant_admin: "shell.role.tenant_admin",
  tenant_ops_admin: "shell.role.tenant_ops_admin",
  tenant_finance_admin: "shell.role.tenant_finance_admin",
  tenant_approver: "shell.role.tenant_approver",
  tenant_requester: "shell.role.tenant_requester",
  tenant_viewer: "shell.role.tenant_viewer",
  tenant_user: "shell.role.tenant_user",
};

export function formatEnterpriseRoleLabel(
  roleCode: string | null | undefined,
  locale: Locale = "zh",
): string | null {
  const normalized = roleCode?.trim();
  if (!normalized) {
    return null;
  }
  const key = KNOWN_TENANT_ROLE_KEYS[normalized.toLowerCase()];
  return key ? t(key, undefined, locale) : normalized;
}

export function resolveEnterpriseTenantMark(
  tenantLabel: string | null | undefined,
  fallback = "?",
): string {
  const normalized = tenantLabel?.trim();
  if (!normalized) {
    return fallback;
  }
  const firstChar = Array.from(normalized)[0];
  return firstChar ? firstChar.toUpperCase() : fallback;
}

export function formatEnterpriseQuotaDisplay(
  quota:
    | {
        status: "ready" | "unavailable" | "error";
        usedRides: number | null;
        limitRides: number | null;
        source?: "tenant_quota" | "dashboard_summary" | "none";
      }
    | null
    | undefined,
  locale: Locale = "zh",
): string {
  if (!quota || quota.status === "unavailable") {
    return t("shell.quota.unavailable", undefined, locale);
  }
  if (quota.status === "error") {
    return t("shell.quota.error", undefined, locale);
  }
  if (typeof quota.usedRides === "number") {
    if (typeof quota.limitRides === "number") {
      return t(
        "shell.quota.usedOfLimit",
        { used: quota.usedRides, limit: quota.limitRides },
        locale,
      );
    }
    if (quota.source === "dashboard_summary") {
      return t("shell.quota.bookingsCount", { used: quota.usedRides }, locale);
    }
    return t("shell.quota.usedUnlimited", { used: quota.usedRides }, locale);
  }
  return t("shell.quota.unavailable", undefined, locale);
}
