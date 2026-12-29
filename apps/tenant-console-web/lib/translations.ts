export type Locale = "en" | "zh";

/**
 * Compatibility label for callers without the server-provided environment.
 * Translation catalogs never read deployment/build variables. The server
 * layout supplies normalized DRTS_ENV to the shell for its explicit label.
 */
export function resolveAuthoritativeShellEnv(locale: Locale = "zh"): string {
  return locale === "zh" ? "未知環境" : "unknown";
}

const en = {
  "billing.generate.title": "Generate invoice",
  "billing.generate.description":
    "Select a closed billing period for eligible completed trips in your tenant.",
  "billing.generate.periodHelp":
    "Enter Asia/Taipei time (UTC+08:00). The period must end before now; it may include trips completed earlier today. Existing billing permissions and invoice rules apply.",
  "billing.generate.start": "Period start (Taipei time)",
  "billing.generate.end": "Period end (Taipei time)",
  "billing.generate.submit": "Generate invoice",
  "billing.generate.pending": "Generating…",
  "billing.generate.required":
    "Enter a valid start and end date and time in Taipei time.",
  "billing.generate.failed":
    "The invoice could not be confirmed. Check the invoice register before submitting again.",
  "billing.generate.unconfirmed":
    "The server did not return an invoice ID. Open the invoice register to check the result before submitting again.",
  "billing.generate.created": "Invoice created. Opening its recorded details.",
  "billing.generate.open": "Open generated invoice",
  "billing.generate.unavailable":
    "Invoice generation is currently unavailable. Refresh this page.",
  "billing.generate.boundary":
    "This creates your tenant's billing record. It does not issue an external tax invoice or establish passenger payment.",

  "platformNotice.section": "Platform notices",
  "platformNotice.read": "Read",
  "platformNotice.markRead": "Mark as read",
  "platformNotice.readNotAcknowledged": "Read was not acknowledged",
  "passengers.form.reason": "Reason",
  "passengers.form.save": "Save",
  "passengers.form.saving": "Saving…",
  "passengers.form.cancel": "Cancel",
  "passengers.form.close": "Close",
  "passengers.form.confirm.deactivate":
    "Deactivate this passenger? Existing bookings and passenger history will remain available.",
  "passengers.form.confirm.reactivate":
    "Reactivate this passenger so they can be selected for new bookings.",
  "passengers.form.unavailable":
    "This action is currently unavailable. Refresh the directory to check the latest passenger status.",
  "passengers.form.notFound":
    "This passenger is no longer available. Refresh the directory and select a passenger again.",
  "passengers.form.nameRequired": "Enter the passenger name.",
  "passengers.form.reasonRequired": "Enter a reason for this change.",
  "passengers.form.failed":
    "Unable to save the passenger. Your entries have been kept; please try again.",
  "passengers.form.success.create": "Passenger created.",
  "passengers.form.success.edit": "Passenger updated.",
  "passengers.form.success.deactivate":
    "Passenger deactivated. Existing bookings and history are retained.",
  "passengers.form.success.reactivate": "Passenger reactivated.",
  "invoices.mail.title": "Invoice email",
  "invoices.mail.recipient":
    "Send to the billing contact saved for this tenant. Retries keep the original recipient.",
  "invoices.mail.loading": "Loading delivery status…",
  "invoices.mail.error":
    "Unable to complete the request. Check your billing contact, permissions or mail availability, then refresh.",
  "invoices.mail.send": "Send invoice email",
  "invoices.mail.retry": "Retry pending delivery",
  "invoices.mail.refresh": "Refresh status",
  "invoices.mail.readOnly": "Billing write permission is required to send.",
  "invoices.mail.acceptedAt": "Provider accepted at",
  "invoices.mail.nextAttempt": "Next eligible attempt",
  "invoices.mail.status.not_requested": "Not requested",
  "invoices.mail.status.queued": "Queued / in progress",
  "invoices.mail.status.sent":
    "Accepted by mail provider; mailbox receipt is not confirmed",
  "invoices.mail.status.failed": "Delivery attempt failed",
  "invoices.mail.outcome.started": "In progress",
  "invoices.mail.outcome.sent": "Provider accepted",
  "invoices.mail.outcome.failed": "Failed",
  "invoices.mail.outcome.uncertain": "Outcome unknown",
  "invoices.mail.resend": "Send another copy",
  "invoices.mail.confirm":
    "Send a new copy to the current billing contact? The previous delivery and attempts remain recorded.",
  "invoices.mail.history": "Recent delivery history",
  "invoices.mail.uncertain":
    "The result is unknown. Retry the same request to check or continue it without creating another delivery.",
  "app.title": "Tenant Console",
  "app.description": "Tenant administration workspace for DRTS Phase 1.",
  "shell.breadcrumb.home": "Home",
  "shell.search": "Search bookings, passengers, statements, reports...",
  "shell.brand.sub": "TENANT CONSOLE",
  "shell.context": "Tenant workspace",
  "shell.env": resolveAuthoritativeShellEnv("en"),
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
  "shell.identity.actor": "—",
  "shell.language.en": "English",
  "shell.language.zh": "繁體中文",
  "shell.language.switch": "Switch language",
  "shell.language.icon": "A/文",
  "shell.health.notChecked": "not checked",
  "shell.health.checking": "API checking",
  "shell.health.healthy": "API healthy",
  "shell.health.degraded": "API degraded",
  "shell.health.down": "API down",
  "shell.health.unknown": "unknown",
  "shell.health.lastChecked": "last checked",
  "status.order.dispatch_timeout": "Dispatch timeout",
  "status.order.dispatch_failed": "Dispatch failed",
  "status.order.exception_hold": "Exception hold",
  "status.order.no_supply": "No available vehicle",
  "status.order.redispatch_required": "Redispatch required",
  "shell.nav.aria": "Tenant Console navigation",
  "shell.nav.workspace": "Workspace",
  "shell.nav.directory": "Directory",
  "shell.nav.access": "Access",
  "shell.nav.notifications": "Notifications & SLA",
  "shell.nav.finance": "Finance & governance",
  "shell.nav.integration": "Integration",
  "shell.nav.system": "System",

  "nav.home": "Home",
  "nav.bookings": "Bookings",
  "nav.newBooking": "New booking",
  "nav.passengers": "Passengers",
  "nav.addresses": "Address book",
  "nav.costCenters": "Cost centers",
  "nav.rules": "Approval & quota",
  "nav.users": "People & roles",
  "nav.sessions": "Sessions",
  "sessions.header.title": "Tenant sessions",
  "sessions.header.subtitle":
    "Review active tenant sessions and revoke access immediately when required. Tokens and credentials are never displayed.",
  "sessions.empty": "No tenant sessions are currently available.",
  "sessions.noAction": "No action",
  "sessions.error.loadFailed": "Unable to load tenant sessions.",
  "sessions.table.subject": "Subject",
  "sessions.table.authMethod": "Auth method",
  "sessions.table.status": "Status",
  "sessions.table.lastSeen": "Last seen",
  "sessions.table.expires": "Expires",
  "sessions.table.action": "Action",
  "sessions.action.revoke": "Revoke",
  "sessions.action.reasonPlaceholder": "Reason",
  "sessions.action.reasonAriaLabel": "Reason for revoking {subject}",
  "sessions.status.active": "active",
  "sessions.status.revoked": "revoked",
  "sessions.status.expired": "expired",
  "sessions.status.compromised": "compromised",
  "nav.notifications": "Notifications",
  "nav.sla": "SLA",
  "nav.billing": "Billing overview",
  "nav.invoices": "Invoices",
  "nav.reports": "Reports",
  "nav.apiKeys": "API keys",
  "nav.webhooks": "Webhooks",
  "nav.integrationGovernance": "Integration governance",
  "nav.featureFlags": "Feature flags",
  "nav.settings": "Tenant settings",
  "nav.audit": "Audit",

  "dashboard.hero.eyebrow": "Workspace",
  "dashboard.hero.title":
    "Tenant operations, billing, and readiness in one workspace",
  "dashboard.hero.description":
    "The home route now matches the handoff packet: KPI cards, active-booking queue, finance snapshot, statement visibility, and integration reminders from backend-owned read models.",
  "dashboard.kpi.inProgress": "In progress",
  "dashboard.home.greeting": "Hello, {name}",
  "dashboard.home.subtitle": "{date} · {count} rides this month",
  "dashboard.action.help": "Help center",
  "dashboard.action.createBooking": "Create booking",
  "dashboard.section.reminders": "Reminders",
  "dashboard.col.pickup": "Pickup",
  "dashboard.kpi.todayCompleted": "Completed today",
  "dashboard.kpi.mtdUsage": "Month-to-date usage",
  "dashboard.kpi.currentInvoice": "Current invoice",
  "dashboard.section.activeBookings": "Active bookings",
  "dashboard.section.activeBookingsSub":
    "Current fulfillment queue, not a launcher-only summary.",
  "dashboard.section.finance": "Finance snapshot",
  "dashboard.section.financeSub":
    "Invoice, statement, and notification posture stay visible on the home lane.",
  "dashboard.section.integration": "Integration reminders",
  "dashboard.section.integrationSub":
    "Checklist and governance signals stay backend-owned.",
  "dashboard.col.booking": "Booking",
  "dashboard.col.passenger": "Passenger",
  "dashboard.col.window": "Window",
  "dashboard.col.status": "Status",
  "dashboard.col.amount": "Amount",
  "dashboard.col.period": "Period",
  "dashboard.col.driver": "Driver",
  "dashboard.empty.activeBookings":
    "No active bookings are currently in progress.",
  "dashboard.empty.statements":
    "No tenant-visible statements are available in the current snapshot.",
  "dashboard.link.openBookings": "Open bookings",
  "dashboard.link.newBooking": "Create booking",
  "dashboard.link.openBilling": "Open billing overview",
  "dashboard.link.openGovernance": "Open integration governance",

  "bookingList.format.minutes": "{count}m",
  "bookingList.format.unknown": "Unknown",
  "bookingList.format.minutesAgo": "{value} ago",
  "bookingList.format.hoursAgo": "{count}h ago",
  "bookingList.format.daysAgo": "{count}d ago",
  "bookingList.format.ended": "closed",
  "bookingList.format.remainingMinutes": "{value} left",
  "bookingList.format.remainingHoursMinutes": "{hours}h {minutes}m left",
  "bookingList.actionDisabled.editWindowPassed": "Edit window has closed",
  "bookingList.actionDisabled.cancelWindowPassed": "Cancel window has closed",
  "bookingList.actionDisabled.workflowLocked":
    "The workflow no longer accepts tenant changes",
  "bookingList.actionDisabled.default": "Unavailable",
  "bookingList.action.openDetail": "Open detail",
  "bookingList.action.update": "Edit",
  "bookingList.action.cancel": "Cancel",
  "bookingList.action.create": "Create booking",
  "bookingList.action.openOpsApproval": "Ops approval",
  "bookingList.action.openOpsDispatch": "Ops dispatch",
  "bookingList.action.openIntegrationGovernance": "Integration readiness",
  "bookingList.action.resetFilters": "Reset filters",
  "bookingList.crossApp.approval": "Open ops approval queue",
  "bookingList.crossApp.dispatch": "Open ops dispatch queue",
  "bookingList.sla.risk": "SLA risk",
  "bookingList.sla.riskDetail":
    "Redispatch is required to protect this reservation window.",
  "bookingList.sla.watch": "SLA watch",
  "bookingList.sla.watchDetail": "Pickup window opens in {value}.",
  "bookingList.sla.none": "No SLA warning is currently published.",
  "bookingList.subtype.creditCardAirport": "Airport transfer",
  "bookingList.subtype.enterprise": "Enterprise dispatch",
  "bookingList.serviceBucket.businessDispatch": "Business dispatch",
  "bookingList.serviceBucket.standardTaxi": "Standard taxi",
  "bookingList.serviceBucket.avPilot": "Autonomous vehicle pilot",
  "bookingList.approvalState.not_required": "not required",
  "bookingList.approvalState.pending": "pending",
  "bookingList.approvalState.approved": "approved",
  "bookingList.approvalState.rejected": "rejected",
  "bookingList.approvalState.blocked": "blocked by policy",
  "bookingList.approvalState.cancelled_by_re_evaluation":
    "cancelled on re-evaluation",
  "bookingList.source.forwarded": "Forwarded authority",
  "bookingList.source.external": "Externally fulfilled",
  "bookingList.source.owned": "DRTS operated",
  "bookingList.value.noCostCenter": "No cost center",
  "bookingList.empty.notProvisioned.title":
    "Tenant setup is not provisioned yet",
  "bookingList.empty.notProvisioned.description":
    "Bookings stay unavailable until tenant governance and downstream integration setup are complete for this workspace.",
  "bookingList.empty.permissionDenied.title":
    "You do not have permission to view bookings",
  "bookingList.empty.permissionDenied.description":
    "The tenant actor can enter the interface, but this role context is not authorized to access the booking ledger.",
  "bookingList.empty.externalUnavailable.title":
    "Booking data is temporarily unavailable",
  "bookingList.empty.externalUnavailable.description":
    "An upstream dependency did not respond in time. Refresh this page, and escalate through ops if the delay continues.",
  "bookingList.empty.fetchFailed.title": "Booking list failed to load",
  "bookingList.empty.fetchFailed.description":
    "The page could not obtain a valid tenant booking snapshot. Refresh, then check service health if it continues.",
  "bookingList.empty.filteredEmpty.title":
    "No bookings match the current filters",
  "bookingList.empty.filteredEmpty.description":
    "Try widening the reservation date range, clearing status chips, or returning to all service buckets.",
  "bookingList.empty.noData.title":
    "This tenant does not have any bookings yet",
  "bookingList.empty.noData.description":
    "This looks like a new tenant workspace. Create the first booking or wait for upstream import to populate the ledger.",
  "bookingList.error.unknown": "Unknown booking error.",
  "bookingList.window.to": "to {value}",
  "bookingList.pill.age": "Age {value}",
  "bookingList.pill.updated": "Updated {value}",
  "bookingList.pill.editable": "Editable {value}",
  "bookingList.pill.approval": "approval {state}",
  "bookingList.tab.all": "All",
  "bookingList.tab.live": "In progress",
  "bookingList.tab.reserve": "Reserved",
  "bookingList.tab.approval": "Pending approval",
  "bookingList.tab.done": "Completed",
  "bookingList.tab.cancel": "Cancelled",
  "bookingList.status.created": "Created",
  "bookingList.status.recording_pending": "Recording pending",
  "bookingList.status.ready_for_dispatch": "Ready for dispatch",
  "bookingList.status.preassigned": "Preassigned",
  "bookingList.status.assigned": "Assigned",
  "bookingList.status.driver_accepted": "Driver accepted",
  "bookingList.status.enroute_pickup": "Heading to pickup",
  "bookingList.status.arrived_pickup": "Driver arrived",
  "bookingList.status.on_trip": "On trip",
  "bookingList.status.proof_pending": "Completing trip",
  "bookingList.status.completed": "Completed",
  "bookingList.status.cancelled": "Cancelled",
  "bookingList.status.redispatch_required": "Redispatch required",
  "bookingList.status.dispatch_failed": "Dispatch failed",
  "bookingList.status.dispatch_timeout": "Dispatch timeout",
  "bookingList.status.no_supply": "No available vehicle",
  "bookingList.status.delayed_queue": "Delayed queue",
  "bookingList.status.exception_hold": "Exception hold",
  "bookingList.column.booking": "Booking",
  "bookingList.column.type": "Type",
  "bookingList.column.route": "Pickup -> drop-off",
  "bookingList.column.window": "Window",
  "bookingList.column.passenger": "Passenger",
  "bookingList.column.status": "Status",
  "bookingList.header.title": "Bookings",
  "bookingList.header.subtitle":
    "All bookings this month · in-progress and completed included",
  "bookingList.header.filter": "Filter",
  "bookingList.header.export": "Export",
  "bookingList.header.exportDisabled": "Export is not available yet",
  "bookingList.banner.degraded": "Tenant booking snapshot is degraded",
  "bookingList.filter.title": "Filters",
  "bookingList.filter.subtitle":
    "Search by booking, order, or passenger, then narrow by status, service bucket, and reservation date range.",
  "bookingList.filter.search": "Search",
  "bookingList.filter.searchPlaceholder": "Booking, order, passenger",
  "bookingList.filter.serviceBucket": "Service bucket",
  "bookingList.filter.allBuckets": "All buckets",
  "bookingList.filter.from": "From",
  "bookingList.filter.to": "To",
  "bookingList.filter.pageSize": "Page size",
  "bookingList.filter.apply": "Apply filters",
  "bookingList.filter.reset": "Reset",
  "bookingList.table.title": "Bookings · {shown} shown / {total} matched",
  "bookingList.table.subtitle":
    "Page {page} of {totalPages} · snapshot {snapshot}",
  "bookingList.footer.apiPage":
    "API page {page} · snapshot size {pageSize} · total {total}",
  "bookingList.pagination.previous": "Previous page",
  "bookingList.pagination.next": "Next page",

  "bookingDetail.tab.overview": "Overview",
  "bookingDetail.tab.timeline": "Timeline",
  "bookingDetail.tab.billing": "Billing",
  "bookingDetail.tab.audit": "Audit links",
  "bookingDetail.section.trip": "Trip summary",
  "bookingDetail.section.tripSub":
    "Service, passenger, route, cost center, and editability remain together.",
  "bookingDetail.section.timeline": "Cross-actor timeline",
  "bookingDetail.section.timelineSub":
    "Tenant, ops, platform, and system actions remain visible on the same screen.",
  "bookingDetail.section.billing": "Billing and statements",
  "bookingDetail.section.billingSub":
    "Related invoices and tenant-visible statements render without inventing settlement truth.",
  "bookingDetail.section.audit": "Deep links and audit scope",
  "bookingDetail.section.auditSub":
    "Open the tenant audit subset or rule lane when follow-up is needed.",
  "bookingDetail.empty.relatedInvoices":
    "No related invoices were returned for this booking.",
  "bookingDetail.empty.relatedStatements":
    "No tenant statements reference this booking period yet.",
  "bookingDetail.label.relatedInvoices": "Related invoices",
  "bookingDetail.label.relatedStatements": "Tenant-visible statements",
  "bookingDetail.label.readOnlyReason": "Read-only reason",
  "bookingDetail.label.editableUntil": "Editable until",
  "bookingDetail.label.approval": "Approval posture",
  "bookingDetail.hero.eyebrow": "Booking detail",
  "bookingDetail.hero.unavailableTitle": "{bookingId} unavailable",
  "bookingDetail.hero.unavailableDescription":
    "This tenant detail route implements the shared EmptyReason states so each empty, missing, or unavailable case stays explicit.",
  "bookingDetail.hero.description":
    "The booking detail follows the Tenant Console canvas: editability, approval state, driver assignment, audit subset, refresh tier, and action descriptors stay together on one tenant-owned screen.",
  "bookingDetail.loading.title": "Loading tenant booking detail",
  "bookingDetail.loading.description":
    "The detail route is hydrating the T5 tenant snapshot, action descriptors, and audit content.",
  "bookingDetail.loading.refreshTitle": "Preparing booking detail",
  "bookingDetail.loading.refreshDescription":
    "Loading the current booking snapshot and refresh metadata.",
  "bookingDetail.loading.statusTitle": "Resolving editability",
  "bookingDetail.loading.statusDescription":
    "Fetching action descriptors, the edit deadline, and approval state before the screen becomes interactive.",
  "bookingDetail.empty.noData.title": "No booking data exists yet",
  "bookingDetail.empty.noData.body":
    "This tenant has booking access, but no booking record exists in the current workspace snapshot.",
  "bookingDetail.empty.noData.cta": "Create a booking",
  "bookingDetail.empty.notProvisioned.title":
    "Booking module is not provisioned",
  "bookingDetail.empty.notProvisioned.body":
    "Tenant setup is incomplete, so booking detail cannot be hydrated until provisioning finishes.",
  "bookingDetail.empty.notProvisioned.cta": "Open settings",
  "bookingDetail.empty.fetchFailed.title":
    "The booking snapshot could not be loaded",
  "bookingDetail.empty.fetchFailed.body":
    "The backend request failed before a usable read model was returned. Retry or inspect the audit lane for the last successful mutation.",
  "bookingDetail.empty.fetchFailed.cta": "Back to bookings",
  "bookingDetail.empty.permissionDenied.title":
    "This actor cannot read the booking detail",
  "bookingDetail.empty.permissionDenied.body":
    "The booking exists, but the current tenant actor does not have read scope for this record.",
  "bookingDetail.empty.permissionDenied.cta": "Back to bookings",
  "bookingDetail.empty.externalUnavailable.title":
    "The linked external system is unavailable",
  "bookingDetail.empty.externalUnavailable.body":
    "Tenant truth is still readable, but one or more external dispatch details cannot be refreshed right now.",
  "bookingDetail.empty.externalUnavailable.cta": "Open audit",
  "bookingDetail.empty.filteredEmpty.title":
    "This deep link no longer matches the current filters",
  "bookingDetail.empty.filteredEmpty.body":
    "The booking detail route is valid, but the surrounding filtered context no longer contains the record you expected.",
  "bookingDetail.empty.filteredEmpty.cta": "Reset booking filters",
  "bookingDetail.empty.driverNotEligible.title":
    "The assigned driver is no longer eligible",
  "bookingDetail.empty.driverNotEligible.body":
    "The booking still exists, but the current driver eligibility state prevents showing a complete live assignment snapshot.",
  "bookingDetail.empty.driverNotEligible.cta": "Open audit",
  "bookingDetail.empty.restoreLive": "Restore live detail",
  "bookingDetail.empty.reason": "EmptyReason",
  "bookingDetail.command.acceptedTitle":
    "Command accepted · awaiting external confirmation · {actionId}",
  "bookingDetail.command.acceptedHelp":
    "Audit link {auditId} is already assigned. Keep this detail open or refresh after the next T5 cycle if the status has not advanced.",
  "bookingDetail.command.defaultMessage":
    "The tenant command was accepted and is waiting on external dispatch confirmation.",
  "bookingDetail.refresh.kicker": "Refresh tier",
  "bookingDetail.refresh.title": "Tenant booking detail updates on T5",
  "bookingDetail.refresh.description":
    "This is a tenant-slow detail screen: automatic updates are intentionally slower, manual review remains available, and stale state must be explicit.",
  "bookingDetail.refresh.t5": "T5 slow",
  "bookingDetail.refresh.fresh": "fresh snapshot",
  "bookingDetail.refresh.generatedAt": "Generated at",
  "bookingDetail.refresh.lastBookingUpdate": "Last booking update",
  "bookingDetail.refresh.source": "Source",
  "bookingDetail.refresh.manual": "Manual refresh",
  "bookingDetail.refresh.sourceLive": "live tenant API",
  "bookingDetail.refresh.manualHelp":
    "Browser refresh, notification reopen, or command receipt refresh",
  "bookingDetail.status.kicker": "Status",
  "bookingDetail.status.title": "Editability and approval posture",
  "bookingDetail.status.description":
    "Per Q-TEN05, editability is determined by action descriptors plus the published edit deadline, not guessed from the status label alone.",
  "bookingDetail.status.editable": "Editable",
  "bookingDetail.status.readOnly": "Read only",
  "bookingDetail.status.bookingStatus": "Booking {status}",
  "bookingDetail.status.approvalPendingTitle": "Approval required",
  "bookingDetail.status.approvalPendingHelp":
    "This booking should not be treated as editable just because it is not terminal. Wait for approval or use the rules lane.",
  "bookingDetail.trip.workflowAria": "Booking workflow status",
  "bookingDetail.trip.kicker": "Trip context",
  "bookingDetail.field.bookingId": "Booking ID",
  "bookingDetail.field.orderId": "Order ID",
  "bookingDetail.field.passenger": "Passenger",
  "bookingDetail.field.phone": "Phone",
  "bookingDetail.field.pickup": "Pickup",
  "bookingDetail.field.dropoff": "Drop-off",
  "bookingDetail.field.windowStart": "Window start",
  "bookingDetail.field.windowEnd": "Window end",
  "bookingDetail.field.bookedBy": "Booked by",
  "bookingDetail.field.onsiteContact": "Onsite contact",
  "bookingDetail.field.costCenter": "Cost center",
  "bookingDetail.field.vehiclePreference": "Vehicle preference",
  "bookingDetail.field.flightTerminal": "Flight / terminal",
  "bookingDetail.field.notes": "Notes",
  "bookingDetail.field.quoteFare": "Quoted fare",
  "bookingDetail.field.fareSource": "Fare source",
  "bookingDetail.field.pricingVersion": "Pricing version",
  "bookingDetail.field.manualOverride": "Manual override",
  "bookingDetail.field.approval": "Approval",
  "bookingDetail.field.benefitReference": "Benefit reference",
  "bookingDetail.field.assignmentStatus": "Assignment status",
  "bookingDetail.field.eta": "ETA",
  "bookingDetail.field.orderStatus": "Order status",
  "bookingDetail.field.escalation": "Escalation",
  "bookingDetail.field.commandReceipt": "Command receipt",
  "bookingDetail.value.tenantIntake": "Tenant intake",
  "bookingDetail.value.notPublished": "Not published",
  "bookingDetail.value.noFlight": "No flight",
  "bookingDetail.value.noTerminal": "No terminal",
  "bookingDetail.value.noNotes": "No notes",
  "bookingDetail.value.none": "None",
  "bookingDetail.value.pendingTimestamp": "Pending timestamp",
  "bookingDetail.value.activeAssignment": "Active driver assignment",
  "bookingDetail.value.noActiveAssignment": "No active assignment published",
  "bookingDetail.value.liveEtaPending":
    "Live ETA pending from dispatch read model",
  "bookingDetail.value.notActive": "Not active",
  "bookingDetail.value.opsDeepLinkAvailable": "Ops console deep link available",
  "bookingDetail.value.tenantOwner":
    "Tenant detail remains the primary owner view",
  "bookingDetail.value.noPendingReceipt": "No pending receipt",
  "bookingDetail.link.openPassenger": "Open passenger directory reference",
  "bookingDetail.link.openPickup": "Open pickup address reference",
  "bookingDetail.link.openDropoff": "Open drop-off address reference",
  "bookingDetail.link.openCostCenter": "Open cost center governance",
  "bookingDetail.link.returnContext": "Return to booking list context",
  "bookingDetail.lifecycle.kicker": "Lifecycle",
  "bookingDetail.finance.kicker": "Finance",
  "bookingDetail.assignment.kicker": "Assignment",
  "bookingDetail.assignment.title": "Driver / vehicle assignment",
  "bookingDetail.assignment.description":
    "When dispatch has attached a fulfillment leg, tenant users can see assignment posture without receiving dispatch control.",
  "bookingDetail.actions.kicker": "Actions",
  "bookingDetail.actions.title": "Available actions",
  "bookingDetail.actions.description":
    "The command panel renders enabled, disabled, and hidden states from this booking's action descriptors.",
  "bookingDetail.deepLinks.kicker": "Deep links",
  "bookingDetail.deepLinks.auditSubsetLabel": "View audit subset",
  "bookingDetail.deepLinks.auditReceiptNote":
    "Open the action receipt audit trail directly when a command has already been accepted.",
  "bookingDetail.deepLinks.auditRealmNote":
    "Tenant audit includes actor realm chips for tenant, ops, platform, and system actions.",
  "bookingDetail.deepLinks.rulesLabel": "Open approval rules",
  "bookingDetail.deepLinks.rulesNote":
    "Use the tenant rules lane to inspect the approval logic that currently applies to this booking.",
  "bookingDetail.deepLinks.opsLabel": "Open ops console detail",
  "bookingDetail.deepLinks.opsNote":
    "Forwarded-authority bookings escalate to the ops app in a new tab when dispatch recovery is needed.",
  "bookingDetail.deepLinks.crossAppNote":
    "Cross-app routes open in a new tab when authority belongs to ops or another deployment.",
  "bookingDetail.boundary.title": "Permission boundary",
  "bookingDetail.event.created": "Booking created",
  "bookingDetail.event.createdDetail": "Reservation window {start} to {end}.",
  "bookingDetail.event.approval": "Approval workflow",
  "bookingDetail.event.approvalDetail":
    "Approval state is {state}. Related request count: {count}.",
  "bookingDetail.event.driverAssigned": "Driver assignment active",
  "bookingDetail.event.driverAssignedDetail":
    "The booking is currently attached to an active fulfillment leg. Live ETA is not published by the current read model.",
  "bookingDetail.event.cancelled": "Booking cancelled",
  "bookingDetail.event.cancelledDetail":
    "Tenant cancellation completed. Audit retains the reason and actor attribution.",
  "bookingDetail.event.completed": "Trip completed",
  "bookingDetail.event.completedDetail":
    "Fulfillment completed. Billing and audit remain accessible from tenant-owned routes.",
  "bookingDetail.event.snapshotUpdated": "Workflow snapshot updated",
  "bookingDetail.event.snapshotUpdatedDetail":
    "Current order status is {status}.",
  "bookingDetail.readOnly.pastEditableUntil":
    "The tenant edit window has closed, so this detail is read-only for update commands.",
  "bookingDetail.readOnly.bookingTerminal":
    "The trip has ended. Tenant users can view content and audit, but cannot change the booking.",
  "bookingDetail.readOnly.onTripLocked":
    "The driver workflow is already active. Follow-up should use cancellation policy or ops escalation instead of live editing.",
  "bookingDetail.readOnly.approvalPending":
    "This booking must wait for approval before the next update command can be accepted.",
  "bookingDetail.readOnly.default":
    "This booking currently has no tenant update command available.",
  "bookingDetail.editWindow.noDeadlineEditable":
    "The backend currently exposes no edit deadline for this booking.",
  "bookingDetail.editWindow.noDeadlineReadOnly":
    "The booking is read-only even though no edit deadline was published.",
  "bookingDetail.editWindow.open":
    "The tenant edit window remains open until {time}{relative}.",
  "bookingDetail.editWindow.closed":
    "The tenant edit window closed at {time}{relative}.",
  "bookingDetail.approval.notRequired":
    "This booking currently has no active approval gate.",
  "bookingDetail.approval.pending":
    "Approval is required before dispatch continues.",
  "bookingDetail.approval.approved":
    "The approval gate passed and the booking can continue.",
  "bookingDetail.approval.rejected":
    "Approval was rejected. Review rules before resubmitting.",
  "bookingDetail.approval.blocked":
    "A policy block currently prevents the booking from proceeding.",
  "bookingDetail.approval.cancelledByReevaluation":
    "A prior approval request was invalidated by a later booking change.",
  "bookingDetail.source.forwarded.badge": "Forwarded authority",
  "bookingDetail.source.forwarded.detail":
    "This booking is mirrored from an external-platform authority lane. Tenant-visible status remains readable here without exposing driver assignment or adapter internals.",
  "bookingDetail.source.forwarded.boundary":
    "Tenant routes show the canonical booking and order record only. Adapter-native states remain on the ops and driver authority lanes.",
  "bookingDetail.source.external.badge": "Externally fulfilled",
  "bookingDetail.source.external.detail":
    "This booking uses a partner or external fulfillment path. Tenant-facing status stays visible here without exposing adapter internals.",
  "bookingDetail.source.external.boundary":
    "Tenant routes keep the canonical booking record visible, while partner-side routing, sponsorship, and dispatch coordination stay outside this surface.",
  "bookingDetail.source.owned.badge": "DRTS operated",
  "bookingDetail.source.owned.detail":
    "This booking stays on the DRTS-operated dispatch path for routing, execution, and customer updates.",
  "bookingDetail.source.owned.boundary":
    "Tenant routes and DRTS operations share the same owned booking lifecycle, so published status changes can be acted on through tenant-safe commands when policy allows.",

  "bookingCommand.reason.pastEditableUntil":
    "The tenant edit window has closed.",
  "bookingCommand.reason.pastCancelableUntil":
    "The tenant cancel window has closed.",
  "bookingCommand.reason.bookingTerminal":
    "Completed or cancelled bookings are read-only.",
  "bookingCommand.reason.onTripLocked":
    "On-trip bookings cannot be changed from the tenant surface.",
  "bookingCommand.reason.approvalPending":
    "This booking must wait for approval before it can be changed again.",
  "bookingCommand.reason.approvalNotRetryable":
    "This detail page has no retryable approval step.",
  "bookingCommand.reason.backend": "Backend reason: {code}",
  "bookingCommand.error.unknownUpdate": "Unknown update failure.",
  "bookingCommand.error.unknownCancel": "Unknown cancel failure.",
  "bookingCommand.receipt.updateCompleted":
    "Update completed at {time} · audit visible from the tenant audit lane.",
  "bookingCommand.receipt.cancelCompleted":
    "Cancellation completed at {time} · audit visible from the tenant audit lane.",
  "bookingCommand.panel.title": "Allowed tenant actions",
  "bookingCommand.panel.description":
    "Every CTA on this panel is driven by the booking action descriptors. Disabled actions stay visible with a reason instead of disappearing.",
  "bookingCommand.action.update": "Update booking",
  "bookingCommand.action.cancel": "Cancel booking",
  "bookingCommand.action.resubmitApproval": "Resubmit approval",
  "bookingCommand.action.viewAudit": "View audit",
  "bookingCommand.note.editableUntil": "Editable until {value}{relative}.",
  "bookingCommand.note.cancelableUntil": "Cancelable until {value}.",
  "bookingCommand.modal.close": "Close",
  "bookingCommand.field.pickupAddress": "Pickup address",
  "bookingCommand.field.dropoffAddress": "Dropoff address",
  "bookingCommand.field.notes": "Notes",
  "bookingCommand.field.costCenter": "Cost center",
  "bookingCommand.field.vehiclePreference": "Vehicle preference",
  "bookingCommand.field.cancelReason": "Cancel reason",
  "bookingCommand.submit.saving": "Saving...",
  "bookingCommand.submit.save": "Save changes",
  "bookingCommand.submit.cancelling": "Cancelling...",
  "bookingCommand.submit.confirmCancel": "Confirm cancel",

  // ── costCenters (i18n-fullsweep 20260614) ──
  "costCenters.value.empty": "—",
  "costCenters.value.unlimited": "∞",
  "costCenters.header.title": "Cost centers",
  "costCenters.header.subtitle":
    "Departments, monthly quota, and default approval rules (Q-TEN11)",
  "costCenters.refresh.polling": "Auto-polling every 30 seconds",
  "costCenters.refresh.requestedAt":
    "Auto-polling every 30 seconds · last request {requestedAt}",
  "costCenters.approval.subtype.airport": "Airport",
  "costCenters.approval.subtype.overnight": "Overnight",
  "costCenters.approval.inherit.label": "Tenant rules apply",
  "costCenters.approval.inherit.meta":
    "This cost center has no code-targeted rule.",
  "costCenters.approval.missingMeta":
    "No approval rule summary is currently available.",
  "costCenters.approval.ruleCount": "{count} rules",
  "costCenters.approval.subtypeMeta": "{subtypes} require approval",
  "costCenters.approval.amountMeta": "> NT$ {amount} requires approval",
  "costCenters.approval.warnMeta":
    "Over-quota generates a warning but does not block creation.",
  "costCenters.approval.blockMeta": "Over-quota directly blocks creation.",
  "costCenters.approval.ownerMeta": "Uses the cost_center_owner approver.",
  "costCenters.approval.fallbackMeta":
    "Review the matched conditions in /rules.",
  "costCenters.report.available.label": "Ready for cost center slicing",
  "costCenters.report.available.meta":
    "Create a new report in /reports with cost center scope.",
  "costCenters.report.jobCount": "{count} report jobs",
  "costCenters.report.jobCountToken": "report jobs",
  "costCenters.report.latestMeta": "{jobType} · latest {updatedAt}",
  "costCenters.report.historyMeta":
    "Historical jobs already reference this cost center.",
  "costCenters.quota.bookingCount": "{count} trips / month",
  "costCenters.quota.meta.pending": "Quota slice has not synced yet",
  "costCenters.quota.meta.inherited": "Inherited from tenant quota rules",
  "costCenters.quota.meta.amount": "{currency} {amount}",
  "costCenters.quota.meta.override": "Direct cost center override",
  "costCenters.usage.label": "{count} trips",
  "costCenters.usage.meta.pending": "Quota usage data has not synced yet",
  "costCenters.usage.meta.remainingBookings": "{count} trips left · {percent}%",
  "costCenters.usage.meta.remainingAmount": "{currency} {amount} remaining",
  "costCenters.usage.meta.inherited": "Inherited from tenant monthly quota",
  "costCenters.usage.meta.noLimit": "This cost center has no hard limit",
  "costCenters.action.create": "Create",
  "costCenters.action.update": "Update",
  "costCenters.action.disable": "Disable",
  "costCenters.action.reactivate": "Reactivate",
  "costCenters.action.refresh": "Refresh",
  "costCenters.action.clearFilters": "Clear filters",
  "costCenters.action.cancel": "Cancel",
  "costCenters.action.confirmDisable": "Confirm disable",
  "costCenters.action.saveUpdate": "Save changes",
  "costCenters.action.createCenter": "Create cost center",
  "costCenters.action.disableReasonRequired": "A disable reason is required",
  "costCenters.action.unavailable": "Currently unavailable",
  "costCenters.risk.low": "Low-risk action",
  "costCenters.risk.medium": "Medium-risk action",
  "costCenters.risk.high": "High-risk action",
  "costCenters.state.active": "Active",
  "costCenters.state.disabled": "Disabled",
  "costCenters.state.activeMeta":
    "Available for new bookings and quota attribution.",
  "costCenters.state.disabledMeta":
    "Historical attribution remains visible after disablement.",
  "costCenters.empty.notProvisioned.title":
    "Governance module is not provisioned",
  "costCenters.empty.notProvisioned.body":
    "Tenant setup for cost center governance is incomplete. Create the first cost center before stabilizing quota and approval linkage.",
  "costCenters.empty.fetchFailed.title": "Cost center directory failed to load",
  "costCenters.empty.fetchFailed.body":
    "The page did not receive a complete directory. Refresh this route, then inspect /audit for recent governance writes and API errors if the issue persists.",
  "costCenters.empty.permissionDenied.title":
    "This actor cannot manage cost center governance",
  "costCenters.empty.permissionDenied.body":
    "The current actor lacks writable governance capability, so tenant cost center data stays hidden.",
  "costCenters.empty.externalUnavailable.title":
    "External dependency is temporarily unavailable",
  "costCenters.empty.externalUnavailable.body":
    "Downstream data used for quota or report slicing is unstable. Refresh now, or return later to review attribution and quota posture.",
  "costCenters.empty.filteredEmpty.title":
    "No cost centers match the current filters",
  "costCenters.empty.filteredEmpty.body":
    "Clear the search text, widen the owner filter, or show disabled rows to restore the full directory.",
  "costCenters.empty.noData.title": "No cost centers exist yet",
  "costCenters.empty.noData.body":
    "This is the no_data state. Create the first cost center, then manage quota and approval linkage in /rules and report attribution in /reports.",
  "costCenters.emptyReason.notProvisioned": "Not provisioned",
  "costCenters.emptyReason.fetchFailed": "Fetch failed",
  "costCenters.emptyReason.permissionDenied": "Permission denied",
  "costCenters.emptyReason.externalUnavailable": "External unavailable",
  "costCenters.emptyReason.filteredEmpty": "Filtered empty",
  "costCenters.emptyReason.noData": "No data",
  "costCenters.empty.createFirst": "Create the first cost center",
  "costCenters.table.code": "Code",
  "costCenters.table.name": "Name",
  "costCenters.table.state": "State",
  "costCenters.table.owner": "Owner",
  "costCenters.table.quota": "Quota",
  "costCenters.table.usage": "Usage",
  "costCenters.table.approvalReports": "Approval / reports",
  "costCenters.table.actions": "Actions",
  "costCenters.table.descriptionMissing": "No description provided",
  "costCenters.owner.unassigned": "Unassigned",
  "costCenters.owner.assignable": "Can be reassigned to a tenant user",
  "costCenters.banner.partialLoad.title":
    "Some governance slices did not load completely",
  "costCenters.banner.refresh.title":
    "T5 refresh tier: directory, quota, rules, and reports poll every 30 seconds",
  "costCenters.banner.refresh.body":
    "{refreshMeta} · latest quota update {latestQuotaAt} · owners link to /users, approval rules link to /rules, and report attribution links to /reports.",
  "costCenters.kpi.total.label": "Cost centers",
  "costCenters.kpi.total.meta": "Total rows in the current tenant directory",
  "costCenters.kpi.active.label": "Active",
  "costCenters.kpi.active.meta":
    "Disabled rows stay available through a dedicated filter",
  "costCenters.kpi.overQuota.label": "Over quota",
  "costCenters.kpi.overQuota.meta":
    "Rows over quota are highlighted with danger posture",
  "costCenters.kpi.reports.label": "Attributed reports",
  "costCenters.kpi.reports.meta":
    "Report jobs currently scoped to a cost center filter",
  "costCenters.filter.search": "Search",
  "costCenters.filter.searchPlaceholder": "Search code, name, or owner",
  "costCenters.filter.owner": "Owner",
  "costCenters.filter.ownerAll": "All owners",
  "costCenters.filter.showDisabled": "Show disabled cost centers",
  "costCenters.filter.emptyPreview": "Empty state preview:",
  "costCenters.filter.emptyPreviewAuto": "auto",
  "costCenters.editor.title": "Editor",
  "costCenters.editor.idleBody":
    "Choose create, update, disable, or reactivate. Every CTA on this page is driven by availableActions instead of hardcoded buttons outside the table.",
  "costCenters.form.disableReason": "Disable reason",
  "costCenters.form.disableReasonPlaceholder":
    "Example: merged into a new department cost center or retired legacy code",
  "costCenters.form.disableNote":
    "High-risk actions require a reason. Disabled rows remain visible and can be reviewed through the disabled filter.",
  "costCenters.form.code": "Code",
  "costCenters.form.codePlaceholder": "CC-FIN-04",
  "costCenters.form.name": "Name",
  "costCenters.form.namePlaceholder": "Finance",
  "costCenters.form.description": "Description",
  "costCenters.form.descriptionPlaceholder":
    "Describe the travel and usage scenarios attributed to this cost center",
  "costCenters.form.ownerUser": "Tenant owner user",
  "costCenters.form.activeRow": "Active directory row",
  "costCenters.form.upsertNote":
    "Medium-risk actions publish the upsert command immediately.",
  "costCenters.links.title": "Cross-app deep links",
  "costCenters.links.users":
    "Trace owner tenant users, role assignment, and cost center ownership.",
  "costCenters.links.rules":
    "Review code-targeted rules, owner-based approvers, and precedence.",
  "costCenters.links.reports":
    "Inspect report jobs that use this cost center for period or scope attribution.",
  "costCenters.links.audit":
    "Verify the governance trail for upsert_cost_center and disable_cost_center.",
  "costCenters.coverage.title": "Coverage follow-up",
  "costCenters.coverage.summary": "{count} unresolved legacy values",
  "costCenters.coverage.unavailable": "Coverage report is not available yet",
  "costCenters.coverage.meta":
    "resolved {resolved} / total {total} · generated {generatedAt}",
  "costCenters.coverage.help":
    "This slice helps determine whether to create a new cost center or extend the existing directory.",
  "costCenters.coverage.samplesTitle": "Unresolved samples",
  "costCenters.coverage.sampleOccurrences": " · {count} records",
  "costCenters.coverage.sampleSuggestion": " · suggested {suggestion}",
  "costCenters.visibility.title": "Disabled visibility",
  "costCenters.visibility.summary": "{count} disabled rows",
  "costCenters.visibility.meta":
    "The handoff packet requires disabled cost centers to remain visible through a dedicated filter instead of disappearing from the directory.",
  "costCenters.error.unknown": "Unknown cost center error.",
  "costCenters.error.costCenterDirectory": "Cost center directory: {message}",
  "costCenters.error.approvalRules": "Approval rules: {message}",
  "costCenters.error.tenantUsers": "Tenant users: {message}",
  "costCenters.error.coverageReport": "Coverage report: {message}",
  "costCenters.error.reportJobs": "Report jobs: {message}",
  "costCenters.error.quota": "{code} quota: {message}",
  "costCenters.flash.validation.codeRequired": "Cost center code is required.",
  "costCenters.flash.validation.nameRequired": "Cost center name is required.",
  "costCenters.flash.validation.selectDisable":
    "Select a cost center to disable first.",
  "costCenters.flash.validation.reasonRequired":
    "A disable reason is required to disable a cost center.",
  "costCenters.flash.create.title": "Cost center created",
  "costCenters.flash.update.title": "Cost center updated",
  "costCenters.flash.reactivate.title": "Cost center reactivated",
  "costCenters.flash.upsert.description":
    "{code} · {name} has been synced to the tenant cost center directory.",
  "costCenters.flash.upsert.failureTitle": "Cost center could not be saved",
  "costCenters.flash.upsert.failureDescription":
    "Unable to save the tenant cost center.",
  "costCenters.flash.disable.title": "Cost center disabled",
  "costCenters.flash.disable.description":
    "{code} is now disabled and will no longer be accepted for new bookings.",
  "costCenters.flash.disable.failureTitle": "Cost center could not be disabled",
  "costCenters.flash.disable.failureDescription":
    "Unable to disable the tenant cost center.",

  "integrationGovernance.error.unknown": "Unknown integration readiness error.",
  "integrationGovernance.subsystem.apiKeys.label": "API keys",
  "integrationGovernance.subsystem.apiKeys.fallback":
    "Active keys, expiring keys, and missing scope coverage.",
  "integrationGovernance.subsystem.webhooks.label": "Webhooks",
  "integrationGovernance.subsystem.webhooks.fallback":
    "Endpoint count, delivery failure rate, and engine availability.",
  "integrationGovernance.subsystem.notifications.label": "Notification routes",
  "integrationGovernance.subsystem.notifications.fallback":
    "Configured channels across inbox, email, and webhook.",
  "integrationGovernance.subsystem.sla.label": "SLA profile",
  "integrationGovernance.subsystem.sla.fallback":
    "Wait, arrival, and completion thresholds are evaluated.",
  "integrationGovernance.subsystem.reports.label": "Report availability",
  "integrationGovernance.subsystem.reports.fallback":
    "Runnable jobs and report artifact availability.",
  "integrationGovernance.subsystem.modules.label": "Module enablement",
  "integrationGovernance.subsystem.modules.fallback":
    "Tenant-facing module posture and visibility state.",
  "integrationGovernance.subsystem.partnerEntries.label": "Partner entries",
  "integrationGovernance.subsystem.partnerEntries.fallback":
    "Partner-linked ingress posture when entries exist.",
  "integrationGovernance.subsystem.partnerEntries.emptyBody":
    "This tenant has no partner entry yet, so the lane stays distinct.",
  "integrationGovernance.missing.notProvisioned":
    "This subsystem has not been provisioned for the tenant yet.",
  "integrationGovernance.missing.payload":
    "The aggregated payload did not return this subsystem. Verify upstream readiness evidence.",
  "integrationGovernance.empty.noData.title": "No readiness data yet",
  "integrationGovernance.empty.noData.body":
    "The tenant route is live, but no aggregated readiness snapshot has been published yet.",
  "integrationGovernance.empty.noData.action": "Start with API keys",
  "integrationGovernance.empty.notProvisioned.title":
    "First-time setup required",
  "integrationGovernance.empty.notProvisioned.body":
    "The tenant exists but one or more integration lanes still require first-time provisioning.",
  "integrationGovernance.empty.notProvisioned.action": "Set up webhook",
  "integrationGovernance.empty.fetchFailed.title": "Snapshot fetch failed",
  "integrationGovernance.empty.fetchFailed.body":
    "The aggregated readiness endpoint did not return a usable payload for this request.",
  "integrationGovernance.empty.fetchFailed.action": "Retry snapshot",
  "integrationGovernance.empty.permissionDenied.title":
    "Access is read-restricted",
  "integrationGovernance.empty.permissionDenied.body":
    "The current actor can land on the route shell but cannot read the readiness summary.",
  "integrationGovernance.empty.permissionDenied.action": "Review tenant roles",
  "integrationGovernance.empty.externalUnavailable.title":
    "External dependency unavailable",
  "integrationGovernance.empty.externalUnavailable.body":
    "One or more upstream integrations that feed the aggregated view are degraded or offline.",
  "integrationGovernance.empty.externalUnavailable.action":
    "Inspect delivery posture",
  "integrationGovernance.empty.filteredEmpty.title":
    "Current filter returns nothing",
  "integrationGovernance.empty.filteredEmpty.body":
    "The route is healthy, but the current filter leaves no subsystem cards in the result set.",
  "integrationGovernance.empty.filteredEmpty.action": "Clear filters",
  "integrationGovernance.empty.driverNotEligible.title":
    "Driver-only empty reason",
  "integrationGovernance.empty.driverNotEligible.body":
    "This global empty reason should never be used to drive tenant integration governance.",
  "integrationGovernance.empty.driverNotEligible.action": "Back to readiness",
  "integrationGovernance.status.ready": "ready",
  "integrationGovernance.status.partial": "partial",
  "integrationGovernance.status.blocked": "blocked",
  "integrationGovernance.status.notProvisioned": "not provisioned",
  "integrationGovernance.status.unknown": "status {status}",
  "integrationGovernance.action.issueApiKey": "Issue API key",
  "integrationGovernance.action.createWebhook": "Set up webhook",
  "integrationGovernance.action.updateNotifications": "Configure notifications",
  "integrationGovernance.action.updateSla": "Configure SLA",
  "integrationGovernance.action.createReport": "Create report job",
  "integrationGovernance.action.unknown": "action {action}",
  "integrationGovernance.action.unavailable": "Unavailable: {reason}",
  "integrationGovernance.emptyReason.noData": "no data",
  "integrationGovernance.emptyReason.notProvisioned": "not provisioned",
  "integrationGovernance.emptyReason.fetchFailed": "fetch failed",
  "integrationGovernance.emptyReason.permissionDenied": "permission denied",
  "integrationGovernance.emptyReason.externalUnavailable":
    "external unavailable",
  "integrationGovernance.emptyReason.filteredEmpty": "filtered empty",
  "integrationGovernance.emptyReason.driverNotEligible": "driver not eligible",
  "integrationGovernance.emptyReason.unknown": "reason {reason}",
  "integrationGovernance.state.ready.label": "Fully ready",
  "integrationGovernance.state.ready.body":
    "All seven integration lanes report green from the aggregated snapshot.",
  "integrationGovernance.state.firstSetup.label": "First-time setup",
  "integrationGovernance.state.firstSetup.body":
    "The tenant exists, but every tracked lane still requires first-time setup.",
  "integrationGovernance.state.partial.label": "Partially ready",
  "integrationGovernance.state.partial.body":
    "Some subsystem lanes remain yellow or red, so follow-up actions stay visible.",
  "integrationGovernance.crossApp.tenantGovernance":
    "Open tenant governance in Platform Admin",
  "integrationGovernance.crossApp.webhookAudit":
    "Open webhook-linked audit lane in Ops Console",
  "integrationGovernance.crossApp.partnerOwnership":
    "Inspect partner entry ownership in Platform Admin",
  "integrationGovernance.crossApp.configure":
    "Configure {envVar} to activate this deep link.",
  "integrationGovernance.preview.current": "Current variant",
  "integrationGovernance.preview.preview": "Preview this empty state",
  "integrationGovernance.tile.notProvisionedHint":
    "Distinct from `no_data`: this lane is intentionally present but not provisioned yet.",
  "integrationGovernance.tile.partnerHint":
    "Partner-linked investigations remain cross-app and hand off to Platform Admin.",
  "integrationGovernance.tile.openModule": "Open module",
  "integrationGovernance.tile.inspect": "Inspect ->",
  "integrationGovernance.header.title": "Integration readiness",
  "integrationGovernance.header.subtitle":
    "aggregated readiness · from GET /api/tenant/integration-governance/readiness (Q-TEN10 · single aggregated endpoint, not 6+ queries)",
  "integrationGovernance.header.t5": "T5 slow",
  "integrationGovernance.header.readyCount": "{ready} of {total} ready",
  "integrationGovernance.header.noSnapshot": "No snapshot",
  "integrationGovernance.banner.title":
    "This page fetches data through 1 aggregated endpoint · not 6+ parallel queries",
  "integrationGovernance.banner.body":
    "UI must not orchestrate unrelated queries. Actionable CTAs come from backend action descriptors, and refresh tier stays tenant slow (T5).",
  "integrationGovernance.empty.returnLive": "Return to live snapshot",
  "integrationGovernance.coverage.title": "EmptyReason coverage",
  "integrationGovernance.coverage.body":
    "Reviewers can preview all six tenant-relevant empty states from this route with ?emptyReason=<reason>.",
  "integrationGovernance.coverage.supported":
    "supported · no_data / not_provisioned / fetch_failed / permission_denied / external_unavailable / filtered_empty",
  "integrationGovernance.refreshTier.title": "Refresh tier",
  "integrationGovernance.refreshTier.emptyBody":
    "This screen remains on T5 tenant-slow cadence even when the current route is rendering an empty variant.",
  "integrationGovernance.refreshTier.snapshotBody":
    "Packet §5.16 puts this route on T5. The page keeps that cadence explicit instead of pretending the summary is real-time.",
  "integrationGovernance.refreshTier.cadence": "cadence · T5 / tenant slow",
  "integrationGovernance.refreshTier.computedAt": "computedAt · {value}",
  "integrationGovernance.board.title": "Aggregated readiness board",
  "integrationGovernance.board.body":
    "Seven subsystem lanes render from one readiness payload. Drill targets stay module-specific, and quick CTAs only appear when backend returns an action descriptor.",
  "integrationGovernance.board.subsystemLanes": "7 subsystem lanes",
  "integrationGovernance.board.snapshot": "snapshot {value}",
  "integrationGovernance.board.noFollowup": "No follow-up action",
  "integrationGovernance.crossApp.title": "Cross-app drill targets",
  "integrationGovernance.crossApp.body":
    "When the next investigation step belongs to another app, the route deep-links out in a new tab instead of inventing a local mirror.",
  "integrationGovernance.qa.title": "QA variants",
  "integrationGovernance.qa.body":
    "This route still exposes the six tenant-relevant `EmptyReason` previews for review coverage.",
  "integrationGovernance.action.noData": "No data",
  "integrationGovernance.refreshControl.snapshotPending":
    "No snapshot available yet",
  "integrationGovernance.refreshControl.cadence": "T5 slow · 30s",
  "integrationGovernance.refreshControl.snapshot": "Snapshot {value}",
  "integrationGovernance.refreshControl.refreshing": "Refreshing...",
  "integrationGovernance.refreshControl.refresh": "Refresh now",

  "users.error.unknown": "Unknown user management error.",
  "users.action.invite": "Invite",
  "users.action.resendInvite": "Resend invite",
  "users.action.updateRole": "Update role",
  "users.action.suspend": "Suspend",
  "users.action.refresh": "Refresh",
  "users.action.unknown": "action {action}",
  "users.action.requiresReasonTitle": "{action} · reason required",
  "users.role.tenantAdmin": "tenant_admin",
  "users.role.operator": "operator",
  "users.role.finance": "finance",
  "users.role.viewer": "viewer",
  "users.status.active": "active",
  "users.status.pendingInvite": "pending_invite",
  "users.status.suspended": "suspended",
  "users.empty.notProvisioned.title": "User management is not provisioned yet",
  "users.empty.notProvisioned.body":
    "The tenant role catalog is not ready, so users cannot be created or assigned yet. Complete tenant access provisioning first.",
  "users.empty.fetchFailed.title": "Failed to load user data",
  "users.empty.fetchFailed.body":
    "The backend snapshot did not return successfully. Refresh first, then continue through audit or support flow if the issue persists.",
  "users.empty.permissionDenied.title":
    "This identity cannot view /users right now",
  "users.empty.permissionDenied.body":
    "This route is tc_admin only. If that is unexpected, review the cross-app audit and platform-admin role assignment.",
  "users.empty.externalUnavailable.title":
    "An external identity dependency is temporarily unavailable",
  "users.empty.externalUnavailable.body":
    "Tenant roster readability depends on an external identity or session dependency. Review recent role changes in audit first.",
  "users.empty.filteredEmpty.title": "No users match the current filters",
  "users.empty.filteredEmpty.body":
    "The current role or status filters did not match any members. Relax the filters to return to the full roster.",
  "users.empty.noData.title":
    "This tenant does not have additional members yet",
  "users.empty.noData.body":
    "Only the tenant admin remains, or the roster has not been created yet. Use the invite flow to add the first operator, finance, or viewer user.",
  "users.empty.refreshAction": "Refresh",
  "users.failure.source.users": "users",
  "users.failure.source.roles": "roles",
  "users.failure.reason.notProvisioned": "not provisioned",
  "users.failure.reason.fetchFailed": "fetch failed",
  "users.failure.reason.permissionDenied": "permission denied",
  "users.failure.reason.externalUnavailable": "external unavailable",
  "users.failure.reason.filteredEmpty": "filtered empty",
  "users.failure.reason.noData": "no data",
  "users.identity.unknownActor": "unknown",
  "users.identity.realmTenant": "tenant",
  "users.identity.actorChip": "{actor} / {realm} / {tenantId} / production",
  "users.identity.summaryUnavailable": "Identity unavailable",
  "users.identity.summary": "{actor} · {authMode} · roles={roles}",
  "users.header.title": "Users",
  "users.header.subtitle":
    "tc_admin only · tenant_admin / operator / finance / viewer",
  "users.banner.snapshot.title": "Snapshot {value}",
  "users.banner.snapshot.body":
    "Refresh tier T5 · {tier} · cadence {seconds}s · {summary}",
  "users.banner.identityFailed.title": "Failed to load identity context",
  "users.banner.identityFailed.body":
    "IdentityContext is unavailable, so this page derives tenant scope from the tenant users snapshot instead. {message}",
  "users.banner.degraded.title": "This page is in a degraded state",
  "users.strip.entry.label": "Route / entry",
  "users.strip.entry.value": "Sidebar · tenant access management",
  "users.strip.entry.body":
    "Entry comes from the sidebar or an action-receipt deep link.",
  "users.strip.identity.label": "Header identity",
  "users.strip.roster.label": "Roster snapshot",
  "users.strip.roster.latestUpdate": "Latest roster update {value}",
  "users.strip.audit.label": "Cross-app audit",
  "users.strip.audit.value": "Tenant same-tab · ops/platform new-tab",
  "users.strip.audit.body":
    "Cross-app access traces stay explicit so tenant admins can follow platform-owned changes without losing the current roster view.",
  "users.count.users": "{count} users",
  "users.count.active": "{count} active",
  "users.count.pendingInvite": "{count} pending_invite",
  "users.count.suspended": "{count} suspended",
  "users.filters.title": "Filters",
  "users.filters.subtitle": "role + status",
  "users.filters.role.label": "Role",
  "users.filters.role.hint":
    "Per packet §5.7, this route must support role-based roster views.",
  "users.filters.role.all": "all roles",
  "users.filters.status.label": "Status",
  "users.filters.status.hint":
    "active, invited, and suspended must remain distinguishable.",
  "users.filters.status.all": "all states",
  "users.metrics.title": "Permissions / refresh",
  "users.metrics.subtitle": "tc_admin guardrails + T5 snapshot freshness",
  "users.metrics.visibleRows": "visible rows",
  "users.metrics.assignableRoles": "assignable roles",
  "users.meta.primaryPersona": "Primary persona",
  "users.meta.primaryPersonaValue": "tc_admin only",
  "users.meta.entryExit": "Entry / exit",
  "users.meta.entryExitValue": "sidebar → /users · audit deep links only",
  "users.meta.mustSupportActions": "Must-support actions",
  "users.meta.refreshTier": "Refresh tier",
  "users.meta.snapshotGenerated": "Snapshot generated",
  "users.meta.freshnessSource": "Freshness / source",
  "users.meta.staleAfter": "Stale after",
  "users.meta.tenantAudit": "Tenant audit",
  "users.tableCard.title": "Tenant roster",
  "users.tableCard.subtitle":
    "User ID · display name · email · role · status · invited at · last login · updated",
  "users.table.name": "Name",
  "users.table.email": "Email",
  "users.table.role": "Role",
  "users.table.status": "Status",
  "users.table.invitedAt": "Invited at",
  "users.table.lastLogin": "Last login",
  "users.table.updated": "Updated",
  "users.table.actions": "Actions",
  "users.roles.title": "Role catalog",
  "users.roles.subtitle": "The backend remains the owner of the role catalog",
  "users.roles.assignable": "assignable",
  "users.roles.systemManaged": "system-managed only",
  "users.roles.empty":
    "No role catalog data is available right now. This area waits for the backend role catalog contract instead of deriving a local empty reason.",
  "users.crossApp.title": "Cross-app audit",
  "users.crossApp.subtitle":
    "Ops or platform actions affecting tenant access open in a new tab",
  "users.crossApp.linksLabel": "Cross-app deep links",
  "users.crossApp.newTab": "new tab",
  "users.crossApp.auditTitle": "Tenant Console audit",
  "users.crossApp.auditBody":
    "same-tab filtered view for tenant-owned user actions",
  "users.contract.title": "Action contract",
  "users.contract.subtitle":
    "availableActions determines each CTA; UI does not infer permission from roles",
  "users.contract.inviteUser": "Invite user",
  "users.contract.updateRole": "Update role",
  "users.contract.suspend": "Suspend",
  "users.contract.resendInvitation": "Resend invitation",
  "users.contract.runtimePrimary": "runtime-driven primary CTA",
  "users.contract.notReturned": "not returned in current snapshot",
  "users.contract.rowLevel": "row-level runtime action",
  "users.contract.highRisk": "high-risk row action",
  "users.contract.invitedRows": "invited rows expose a resend affordance",
  "users.contract.disabled": "disabled · {reason}",
  "users.refresh.summaryMissing": "The backend did not return refreshMetadata",
  "users.refresh.summary": "{freshness} · {source} · stale after {staleAfter}",
  "users.refresh.freshness.fresh": "fresh",
  "users.refresh.freshness.stale": "stale",
  "users.refresh.freshness.degraded": "degraded",
  "users.refresh.freshness.unknown": "unknown",
  "users.value.runtimeUnavailable": "runtime_unavailable",
  "users.value.none": "none",
  "users.mutation.validation.emailRequired": "Email address is required.",
  "users.mutation.validation.emailInvalid": "Enter a valid email address.",
  "users.mutation.validation.displayNameRequired": "Display name is required.",
  "users.mutation.validation.roleRequired": "Select a tenant role.",
  "users.mutation.validation.userRequired": "Target user is required.",
  "users.mutation.success.invite": "Invitation sent to {email}.",
  "users.mutation.success.updateRole":
    "Role updated to {roleCode}. Active sessions for this user have been revoked.",
  "users.mutation.success.suspend":
    "User {email} has been suspended and active sessions were revoked.",
  "users.mutation.success.resendInvite":
    "Replacement invitation issued and queued for delivery.",
  "users.mutation.error.duplicateInvite":
    "A tenant user with this email already exists. Use Resend invite for pending invitations or update their existing account.",
  "users.mutation.error.lastAdminRequired":
    "Cannot demote or suspend the last active tenant administrator. Assign another active tenant admin first.",
  "users.mutation.error.selfRoleChangeDenied":
    "You cannot change your own role or account status. Ask another tenant administrator to perform this change.",
  "users.mutation.error.selfElevationForbidden":
    "Self-elevation of roles is not permitted.",
  "users.mutation.error.stepUpRequired":
    "Recent step-up authentication is required before performing this privileged user action.",
  "users.mutation.error.permissionDenied":
    "You do not have permission to manage tenant users.",
  "users.mutation.error.authRequired":
    "Your session is no longer authenticated. Sign in again and retry.",
  "users.mutation.error.invitationNotPending":
    "Only users with a pending invitation can receive a resent invitation.",
  "users.mutation.error.identityAuthorityUnavailable":
    "Invitation delivery is temporarily unavailable because the identity authority could not be reached.",
  "users.mutation.error.userNotFound":
    "The selected user was not found in this tenant.",
  "users.mutation.error.roleUnsupported":
    "The selected role is not supported or assignable for this tenant.",
  "users.mutation.error.validationFailed":
    "Check the submitted user fields and try again.",
  "users.mutation.error.validationDetail":
    "Invalid user management input: {detail}",
  "users.mutation.error.actionFailedDetail": "{action} failed: {detail}",
  "users.mutation.error.generic":
    "Unable to complete the user management action. Please try again.",
  "users.modal.submitting": "Submitting…",
  "users.modal.submit.invite": "Send invite",
  "users.modal.submit.updateRole": "Save role",
  "users.modal.submit.suspend": "Confirm suspend",
  "users.modal.submit.resendInvite": "Resend invitation",
  "users.modal.close": "Close",
  "users.modal.cancel": "Cancel",
  "users.modal.guard.lastAdmin":
    "This account is currently the only active tenant administrator. Demoting or suspending it will be rejected by backend guardrails.",
  "users.modal.guard.selfChange":
    "This is your own account. Changing your own role or account status is blocked by backend guardrails.",
  "users.modal.field.email": "Work email",
  "users.modal.field.emailPlaceholder": "member@company.com",
  "users.modal.field.displayName": "Display name",
  "users.modal.field.displayNamePlaceholder": "Full name",
  "users.modal.field.role": "Role",
  "users.modal.field.newRole": "New role",
  "users.modal.confirm.updateRole":
    "Changing a user's role revokes their active sessions so the new permissions take effect immediately.",
  "users.modal.confirm.suspend":
    "Suspend {name} ({email})? Active sessions will be revoked immediately and any pending invitation will be cancelled.",
  "users.modal.confirm.resendInvite":
    "Issue a new invitation for {email}? Any previous pending invitation link will be invalidated.",
  "users.modal.invitationDeliveryMeta":
    "Delivery: {status} · Expires: {expiresAt}",

  "newBooking.program.creditCard": "Credit-card airport transfer",
  "newBooking.program.enterprise": "Enterprise dispatch",
  "newBooking.programSection.title": "Program-specific fields",
  "newBooking.programSection.creditCardSub":
    "Card / insurance programs need benefit linkage and airport-trip metadata.",
  "newBooking.programSection.enterpriseSub":
    "Enterprise dispatch keeps cost center, approval, and onsite handoff fields primary.",
  "newBooking.programField.benefitReference": "Benefit reference",
  "newBooking.programField.direction": "Airport direction",
  "newBooking.programField.flightNo": "Flight number",
  "newBooking.programField.terminal": "Terminal",
  "newBooking.programField.luggageCount": "Luggage count",
  "newBooking.programField.vehiclePreference": "Vehicle preference",
  "newBooking.programField.costCenter": "Cost center",
  "newBooking.programField.bookedByName": "Booked by name",
  "newBooking.programField.bookedByEmail": "Booked by email",
  "newBooking.programField.onsiteContact": "Onsite contact",
  "newBooking.programField.onsitePhone": "Onsite phone",
  "newBooking.programHint.creditCard":
    "Use this mode when the booking must retain issuer / sponsor references for downstream finance and audit.",
  "newBooking.programHint.enterprise":
    "Use this mode when the booking must carry tenant cost-center and approval metadata through billing and reporting.",
  "newBooking.validation.reservationWindowStartRequired":
    "Reservation window start is required.",
  "newBooking.validation.reservationWindowEndRequired":
    "Reservation window end is required.",
  "newBooking.validation.passengerNameRequired": "Passenger name is required.",
  "newBooking.validation.passengerPhoneRequired":
    "Passenger phone is required.",
  "newBooking.validation.pickupAddressRequired": "Pickup address is required.",
  "newBooking.validation.dropoffAddressRequired":
    "Drop-off address is required.",
  "newBooking.validation.costCenterRequired": "Cost center is required.",
  "newBooking.validation.reservationWindowInvalid":
    "Reservation window start and end must be valid date-time values.",
  "newBooking.validation.reservationWindowOrder":
    "Reservation window end must be after the reservation window start.",
  "newBooking.validation.directionRequired":
    "Choose pickup or dropoff for airport transfer bookings.",
  "newBooking.validation.flightNoRequired":
    "Flight number is required for airport pickup bookings.",
  "newBooking.validation.bookedByPairRequired":
    "Provide both booked-by name and email, or leave both blank.",
  "newBooking.validation.onsiteContactPairRequired":
    "Provide both onsite contact name and phone, or leave both blank.",
  "newBooking.validation.estimatedAmountInvalid":
    "Estimated spend must be a valid non-negative amount.",
  "newBooking.validation.luggageCountInvalid":
    "Luggage count must be a whole number of 0 or more.",
  "newBooking.validation.pickupLatInvalid":
    "Pickup latitude must be a valid number when provided.",
  "newBooking.validation.pickupLngInvalid":
    "Pickup longitude must be a valid number when provided.",
  "newBooking.validation.dropoffLatInvalid":
    "Drop-off latitude must be a valid number when provided.",
  "newBooking.validation.dropoffLngInvalid":
    "Drop-off longitude must be a valid number when provided.",
  "newBooking.action.unavailable": "Currently unavailable",
  "newBooking.action.refreshNow": "Refresh now",
  "newBooking.action.clearShortcuts": "Clear shortcut context",
  "newBooking.action.openCostCenters": "Open cost centers",
  "newBooking.action.openPassengers": "Open passengers",
  "newBooking.action.backBookings": "Back to bookings",
  "newBooking.action.backList": "Back to booking list",
  "newBooking.action.refresh": "Refresh",
  "newBooking.action.reloading": "Reloading...",
  "newBooking.action.cancel": "Cancel",
  "newBooking.action.submitCommand": "Submit command",
  "newBooking.action.noDraft": "No draft action",
  "newBooking.option.manualPassenger": "Manual passenger",
  "newBooking.option.manualPickup": "Manual pickup",
  "newBooking.option.manualDropoff": "Manual drop-off",
  "newBooking.option.notSet": "Not set",
  "newBooking.option.pickup": "Pickup",
  "newBooking.option.dropoff": "Drop-off",
  "newBooking.option.scheduled": "Scheduled",
  "newBooking.option.immediate": "Immediate",
  "newBooking.option.selectCostCenter": "Select cost center",
  "newBooking.format.currencyMissing": "Not provided",
  "newBooking.format.percentMissing": "N/A",
  "newBooking.format.datetimeUnknown": "Unknown",
  "newBooking.format.ageUnknown": "Time unknown",
  "newBooking.format.justNow": "just now",
  "newBooking.format.secondsAgo": "{count}s ago",
  "newBooking.format.minutesAgo": "{count}m ago",
  "newBooking.format.hoursAgo": "{count}h ago",
  "newBooking.direction.pickup": "Pickup",
  "newBooking.direction.dropoff": "Drop-off",
  "newBooking.direction.unset": "Not set",
  "newBooking.decision.allow": "Allowed",
  "newBooking.decision.requireApproval": "Approval required",
  "newBooking.decision.block": "Blocked",
  "newBooking.decision.warn": "Warning",
  "newBooking.decision.manualReview": "Manual review",
  "newBooking.impact.tenant": "Tenant",
  "newBooking.impact.costCenter": "Cost center",
  "newBooking.impact.costCenterCode": "Cost center {code}",
  "newBooking.refreshTier.manual": "Manual",
  "newBooking.refreshTier.urgent": "Urgent",
  "newBooking.refreshTier.fast": "Fast",
  "newBooking.refreshTier.dispatch": "Dispatch",
  "newBooking.refreshTier.medium": "Medium",
  "newBooking.refreshTier.mediumSlow": "Medium-slow",
  "newBooking.refreshTier.slow": "Slow",
  "newBooking.error.policyPreviewUnknown": "Unknown policy preview error.",
  "newBooking.error.policyPreviewHttp":
    "Policy preview failed (HTTP {status}).",
  "newBooking.error.submitBlocked":
    "This booking is currently blocked by tenant approval or quota policy.",
  "newBooking.error.createHttp": "Booking creation failed (HTTP {status}).",
  "newBooking.error.createUnknown": "Unknown booking creation error.",
  "newBooking.error.unknown": "Unknown error",
  "newBooking.header.title": "Create booking",
  "newBooking.header.subtitle":
    "Booked by self or proxy · scheduled / immediate · synchronized command mode (Q-TEN04)",
  "newBooking.meta.command": "Command",
  "newBooking.meta.commandEndpoint":
    "POST /api/tenant/bookings/commands/create",
  "newBooking.meta.updateTier": "Refresh tier",
  "newBooking.meta.directoryCoverage": "Directory coverage",
  "newBooking.meta.requiredActions": "Required actions",
  "newBooking.meta.passengers": "Passengers {count}",
  "newBooking.meta.addresses": "Addresses {count}",
  "newBooking.meta.costCenters": "Cost centers {count}",
  "newBooking.meta.noDraft": "Drafts not supported yet",
  "newBooking.prefill.source": "Shortcut prefill from tenant directory",
  "newBooking.prefill.passenger": "Passenger · {name}",
  "newBooking.prefill.pickup": "Pickup · {name}",
  "newBooking.prefill.dropoff": "Drop-off · {name}",
  "newBooking.prefill.appliedTitle": "Directory shortcut prefill applied",
  "newBooking.health.degradedTitle":
    "Some booking creation dependencies are degraded",
  "newBooking.freshness.degradedTitle": "Directory snapshot is degraded",
  "newBooking.freshness.staleTitle": "Directory snapshot needs refresh",
  "newBooking.freshness.body":
    "Snapshot created {age} · {timestamp} · refresh tier {tier}",
  "newBooking.info.estimateTitle": "Estimate is preview-only",
  "newBooking.info.estimateBody":
    "Fare, quota impact, and approval posture can be previewed here, but standard pricing remains backend-owned.",
  "newBooking.card.trip.title": "Trip",
  "newBooking.card.trip.subtitle":
    "Service type, passenger, reservation window, and address-book shortcuts stay in one form.",
  "newBooking.card.pickupDropoff.title": "Pickup / drop-off",
  "newBooking.card.pickupDropoff.subtitle":
    "Start from the address book, then adjust directly when needed without opening another geocoding flow.",
  "newBooking.serviceability.blockedTitle": "Outside the service area",
  "newBooking.serviceability.providerOutageBlocked":
    "Address provider is down. Submission blocked.",
  "newBooking.serviceability.providerOutageBody":
    "Cannot resolve addresses and endpoints. Please try again later.",
  "newBooking.serviceability.coordinatesRequired": "Coordinates required",
  "newBooking.serviceability.blockedBody":
    "The selected pickup or drop-off is not serviceable. Adjust the pins to a covered location before submitting. The backend enforces this check independently.",
  "newBooking.card.approval.title": "References and approval",
  "newBooking.card.approval.subtitle":
    "Cost center, finance fields, and proxy metadata travel with the command.",
  "newBooking.card.directory.title": "Directory content",
  "newBooking.card.directory.subtitle":
    "These are the in-app entry / exit points required by the handoff packet.",
  "newBooking.card.policy.title": "Policy evaluation",
  "newBooking.card.policy.subtitle":
    "Approval posture and quota impact come directly from the backend preview.",
  "newBooking.card.quota.title": "Quota impact",
  "newBooking.card.quota.subtitle":
    "Keep backend preview vocabulary instead of replacing it with local estimates.",
  "newBooking.card.submit.title": "Submit command",
  "newBooking.card.submit.subtitle":
    "Blocked outcomes stop at the client; approval-required bookings can still submit, with workflow owned by the backend.",
  "newBooking.field.serviceSubtype": "Service subtype",
  "newBooking.field.timingMode": "Timing mode",
  "newBooking.field.reservationStart": "Reservation start",
  "newBooking.field.reservationEnd": "Reservation end",
  "newBooking.field.passenger": "Passenger",
  "newBooking.field.passengerName": "Passenger name",
  "newBooking.field.passengerPhone": "Passenger phone",
  "newBooking.field.savedPickup": "Saved pickup",
  "newBooking.field.savedDropoff": "Saved drop-off",
  "newBooking.field.pickupAddress": "Pickup address",
  "newBooking.field.dropoffAddress": "Drop-off address",
  "newBooking.field.pickupLat": "Pickup latitude",
  "newBooking.field.pickupLng": "Pickup longitude",
  "newBooking.field.dropoffLat": "Drop-off latitude",
  "newBooking.field.dropoffLng": "Drop-off longitude",
  "newBooking.field.estimatedSpend": "Estimated spend ({currency})",
  "newBooking.field.notes": "Notes",
  "newBooking.hint.passengerSelect":
    "Choose a directory passenger for proxy booking, or keep manual entry.",
  "newBooking.hint.phoneFromDirectory":
    "Passenger phone comes from the selected directory record.",
  "newBooking.hint.phoneMissing":
    "This passenger record has no phone, so fill it in here.",
  "newBooking.hint.phoneManual":
    "Manual passenger entry needs a direct contact phone.",
  "newBooking.check.signoffRequired": "Signoff required",
  "newBooking.check.expenseProofRequired": "Expense proof required",
  "newBooking.kpi.directoryBacked": "Directory-backed",
  "newBooking.kpi.savedPickupDropoff": "Saved pickup/drop-off",
  "newBooking.kpi.canonicalSelector": "Canonical selector",
  "newBooking.empty.noData.title": "No creation shortcuts are available",
  "newBooking.empty.noData.body":
    "The passenger and address directories have no usable data yet. Complete the tenant directories first, then return to create a booking.",
  "newBooking.empty.notProvisioned.title": "Cost centers are not provisioned",
  "newBooking.empty.notProvisioned.body":
    "This route requires the standard cost-center directory before booking creation commands can be submitted.",
  "newBooking.empty.fetchFailed.title":
    "Required booking creation data failed to load",
  "newBooking.empty.fetchFailed.body":
    "At least one required directory source failed. Refresh first, then submit once the data recovers.",
  "newBooking.empty.permissionDenied.title":
    "This actor cannot create bookings",
  "newBooking.empty.permissionDenied.body":
    "The backend denied booking creation for the current actor. Confirm permissions with the tenant administrator.",
  "newBooking.empty.externalUnavailable.title":
    "An external dependency is temporarily unavailable",
  "newBooking.empty.externalUnavailable.body":
    "A required upstream service for booking commands is unhealthy. Retry after the dependency recovers.",
  "newBooking.empty.filteredEmpty.title": "The prefill shortcut is stale",
  "newBooking.empty.filteredEmpty.body":
    "The passenger or address prefill link has expired. Clear shortcut context and start again from a clean form.",
  "newBooking.empty.driverNotEligible.title":
    "Driver eligibility does not apply here",
  "newBooking.empty.driverNotEligible.body":
    "Tenant booking creation does not use driver eligibility state.",
  "newBooking.empty.reason": "EmptyReason",
  "newBooking.empty.messageCode": "messageCode: {code}",
  "newBooking.banner.passengerEmptyTitle": "Passenger directory is empty",
  "newBooking.banner.passengerEmptyBody":
    "Manual passenger entry still works, but `/passengers` is the shortcut entry required by the packet.",
  "newBooking.banner.addressEmptyTitle": "Address book is empty",
  "newBooking.banner.addressEmptyBody":
    "Manual address entry still works, but `/addresses` is the standard shortcut source for this route.",
  "newBooking.policy.refreshing": "Refreshing",
  "newBooking.policy.autoPreview": "Auto preview",
  "newBooking.policy.service": "Service",
  "newBooking.policy.direction": "Direction",
  "newBooking.policy.passengerRole": "Passenger role",
  "newBooking.policy.estimatedSpend": "Estimated spend",
  "newBooking.policy.notPublished": "Not published",
  "newBooking.policy.failedTitle": "Policy preview failed",
  "newBooking.policy.mode": "Mode: {value}",
  "newBooking.policy.timeout": "Timeout: {value}h",
  "newBooking.policy.fallback": "Fallback: {value}",
  "newBooking.policy.approver": "Approver {index}",
  "newBooking.quota.period": "Period: {value}",
  "newBooking.quota.trigger": "Trigger: {value}",
  "newBooking.quota.value": "Before {before} / {limit} · after {after}",
  "newBooking.quota.hint": "{dimension} · {percent} remaining · {triggered}",
  "newBooking.quota.waitingTitle":
    "Preview is waiting for complete booking context",
  "newBooking.quota.waitingBody":
    "Select a cost center and complete the core fields before quota impact can be calculated.",
  "newBooking.submit.openingDetail": "Opening detail...",
  "newBooking.submit.resource": "Resource: {type} · {id}",
  "newBooking.submit.viewAudit": "View audit trail",
  "newBooking.submit.failedTitle": "Booking creation failed",
  "newBooking.submit.fixHighlightedTitle": "Fix the highlighted fields first",
  "newBooking.submit.submitting": "Submitting...",
  "newBooking.submit.forApproval": "Submit for approval",
  "newBooking.submit.create": "Create booking",

  "refreshControl.fresh": "Fresh snapshot",
  "refreshControl.stale": "Stale snapshot",
  "refreshControl.degraded": "Degraded data",
  "refreshControl.unknown": "Unknown freshness",
  "refreshControl.refreshing": "Refreshing",
  "refreshControl.refresh": "Refresh",

  "partner.shell.navAria": "Partner navigation",
  "partner.shell.badge": "Partner mode",
  "partner.shell.entrySlug": "Entry slug",
  "partner.shell.program": "program",
  "partner.shell.bank": "bank",
  "partner.shell.eligibility.none":
    "No eligibility check required for this entry.",
  "partner.shell.eligibility.bankCard":
    "Inline card verification required before booking.",
  "partner.shell.eligibility.reference":
    "Reference token verification required before booking.",
  "partner.shell.identity": "Identity",
  "partner.shell.actor": "Actor",
  "partner.shell.authMode": "Auth mode",
  "partner.shell.sessionValidUntil": "Session valid until",
  "partner.shell.signingOut": "Signing out...",
  "partner.shell.signOut": "Sign out partner",
  "partner.shell.topbarEyebrow": "Constrained partner shell",
  "partner.shell.workspaceTitle": "Partner workspace",
  "partner.shell.workspaceDescription":
    "Partner workspace exposes only entry-scoped eligibility and booking creation.",
  "partner.shell.authority": "Authority: `/api/tenant/*`",
  "partner.shell.noTenantAdminNav": "No tenant-admin nav exposed",
  "partner.public.title": "Partner sign-in",
  "partner.public.description":
    "Repo-local partner booking entry. Submit your entry slug and partner API key to start a backend-issued bootstrap session.",
  "partner.public.footer":
    "Partner mode is constrained: it never exposes tenant-admin governance, users, audit, API keys, webhooks, or settings.",
  "partner.nav.start.label": "Start",
  "partner.nav.start.note":
    "Entry summary, allowed actions, and partner-safe boundaries.",
  "partner.nav.eligibility.label": "Eligibility",
  "partner.nav.eligibility.note":
    "Verify rider eligibility for this entry before booking creation.",
  "partner.nav.bookingNew.label": "New booking",
  "partner.nav.bookingNew.note":
    "Create a partner-tagged booking using verified eligibility.",
  "partner.login.formAria": "Partner sign-in",
  "partner.login.entrySlug": "Entry slug",
  "partner.login.apiKey": "Partner API key",
  "partner.login.entrySlugPlaceholder": "e.g. acme-airport-vip",
  "partner.login.apiKeyPlaceholder": "Provided by platform admin",
  "partner.login.errorFailed": "Partner sign-in failed (HTTP {status}).",
  "partner.login.errorUnknown": "Unknown sign-in failure.",
  "partner.login.submitting": "Starting partner session...",
  "partner.login.submit": "Start partner session",
  "partner.login.callout.title":
    "Partner credentials are issued by platform admin",
  "partner.login.callout.description":
    "Each entry has a slug and one or more API keys. Treat the API key as a shared secret; rotate it in platform-admin if it leaks.",
  "partner.login.callout.entrySlug":
    "Entry slug is the public identifier the partner uses to reach this booking surface.",
  "partner.login.callout.apiKey":
    "API key is the bootstrap secret. Backend verifies it and issues a bearer token scoped to entry, eligibility, and booking-create only.",
  "partner.login.callout.boundary":
    "Partner mode never inherits tenant-admin authority. Users, audit, integrations, and settings are not available in this surface.",
  "partner.login.backHome": "Back to tenant-admin home",
  "partner.start.hero.eyebrow": "Partner workspace",
  "partner.start.hero.title": "{name} is signed in.",
  "partner.start.hero.description":
    "Partner mode only exposes eligibility verification and partner-tagged booking creation. Tenant governance is intentionally hidden from this interface.",
  "partner.start.entry.kicker": "Entry",
  "partner.start.entry.title": "Entry registration snapshot",
  "partner.start.entry.description":
    "Backend-issued entry record. Partner mode reads this record but never edits it.",
  "partner.start.field.displayName": "Display name",
  "partner.start.field.slug": "Slug",
  "partner.start.field.partnerCode": "Partner code",
  "partner.start.field.program": "Program",
  "partner.start.field.bank": "Bank",
  "partner.start.field.subtype": "Service subtype",
  "partner.start.field.authMode": "Auth mode",
  "partner.start.field.status": "Status",
  "partner.start.eligibility.kicker": "Eligibility",
  "partner.start.eligibility.requiredTitle":
    "Eligibility verification required",
  "partner.start.eligibility.notRequiredTitle":
    "Eligibility check not required",
  "partner.start.eligibility.requiredDescription":
    "Run the eligibility check first; only an `eligible` decision unlocks partner booking creation.",
  "partner.start.eligibility.notRequiredDescription":
    "This entry is configured with `eligibility_mode = none`. Booking creation is allowed without an eligibility verification.",
  "partner.start.eligibility.mode": "Eligibility mode",
  "partner.start.eligibility.open": "Open eligibility verification",
  "partner.start.eligibility.skip": "Skip to booking creation",
  "partner.start.booking.kicker": "Booking",
  "partner.start.booking.title": "Partner-tagged booking creation",
  "partner.start.booking.description":
    "Bookings created here are stamped with `partnerEntrySlug`; verified bookings are also stamped with `eligibilityVerificationId` so downstream audit and billing retain the partner source.",
  "partner.start.booking.subtypeFixed":
    "Service subtype is fixed by the entry record.",
  "partner.start.booking.backendOwnsFare":
    "Fare authority stays backend-owned; partner mode does not set fares.",
  "partner.start.booking.negativeStops":
    "Negative paths (denied, ineligible, or degraded) stop before create.",
  "partner.start.booking.open": "Open booking create",
  "partner.start.boundary.kicker": "Boundary",
  "partner.start.boundary.title": "What partner mode cannot access",
  "partner.start.boundary.description":
    "The shell has no navigation for these pages; the route boundary remains visible and explicit.",
  "partner.start.boundary.users": "No tenant users or role assignment.",
  "partner.start.boundary.admin":
    "No API keys, webhooks, audit log, or settings.",
  "partner.start.boundary.billing":
    "No tenant billing or integration readiness.",
  "partner.start.boundary.ops":
    "No fulfillment override or dispatch authority.",
  "partner.start.inactive.title": "Entry status flagged",
  "partner.start.inactive.description":
    'Entry status is "{status}". Booking creation will fail until platform admin reactivates the entry.',
  "partner.eligibility.hero.eyebrow": "Eligibility",
  "partner.eligibility.hero.title":
    "Verify rider eligibility for this partner entry.",
  "partner.eligibility.hero.description":
    "The verification record returned here is the authority gate for partner booking creation. Only an `eligible` decision unlocks booking.",
  "partner.eligibility.none.title": "No eligibility check required",
  "partner.eligibility.none.description":
    "This entry is configured with `eligibility_mode = none`. Booking creation accepts the partner caller without verification.",
  "partner.eligibility.inline.title": "Inline card verification",
  "partner.eligibility.inline.description":
    "Card last 4 and cardholder name are required. The backend hashes the reference; raw card data is never persisted on this surface.",
  "partner.eligibility.reference.title": "Reference-token verification",
  "partner.eligibility.reference.description":
    "Reference token and benefit reference are required. Optional flight number helps the issuer reference lookup pattern.",
  "partner.eligibility.negative.title": "Negative paths are explicit",
  "partner.eligibility.negative.description":
    "Verification records may resolve as `eligible`, `ineligible`, or `manual_review`. The two negative outcomes never silently enter booking creation.",
  "partner.eligibility.negative.eligible":
    "eligible: booking create unlocks with the verification id stamped on the booking.",
  "partner.eligibility.negative.ineligible":
    "ineligible: booking is denied; the partner sees the issuer reason code and may not retry without changing inputs.",
  "partner.eligibility.negative.manualReview":
    "manual_review: booking is held in degraded mode; ops review is required before the rider can travel under benefit.",
  "partner.eligibility.formAria": "Partner eligibility verification",
  "partner.eligibility.form.cardLast4": "Card last 4",
  "partner.eligibility.form.cardholderName": "Cardholder name",
  "partner.eligibility.form.referenceToken": "Reference token",
  "partner.eligibility.form.benefitReference": "Benefit reference",
  "partner.eligibility.form.flightNoOptional": "Flight number (optional)",
  "partner.eligibility.form.errorFailed":
    "Verification failed (HTTP {status}).",
  "partner.eligibility.form.errorUnknown": "Unknown verification failure.",
  "partner.eligibility.form.submitting": "Verifying eligibility...",
  "partner.eligibility.form.submit": "Verify eligibility",
  "partner.eligibility.status.eligible.heading": "Eligibility approved",
  "partner.eligibility.status.eligible.guidance":
    "Booking creation is unlocked. The verification id will be stamped on the booking automatically.",
  "partner.eligibility.status.ineligible.heading": "Eligibility denied",
  "partner.eligibility.status.ineligible.guidance":
    "Booking creation stays blocked. Ask the rider to provide a valid reference or contact partner support.",
  "partner.eligibility.status.manualReview.heading": "Manual review required",
  "partner.eligibility.status.manualReview.guidance":
    "Booking creation stays blocked until ops resolves the manual review queue item for this verification.",
  "partner.eligibility.result.verificationId": "Verification id",
  "partner.eligibility.result.decisionSource": "Decision source",
  "partner.eligibility.result.reasonCode": "Reason code",
  "partner.eligibility.result.adapter": "Adapter",
  "partner.eligibility.result.attempts": "Attempts",
  "partner.eligibility.result.verifiedAt": "Verified at",
  "partner.eligibility.result.continue": "Continue to booking create",
  "partner.bookingNew.hero.eyebrow": "New booking",
  "partner.bookingNew.hero.title": "Create a partner-tagged booking.",
  "partner.bookingNew.hero.description":
    "Enter pickup, dropoff, reservation window, passenger contact, and optional notes. Backend stamps `partnerEntrySlug`; verified bookings also receive `eligibilityVerificationId`.",
  "partner.bookingNew.blocked.title": "Booking creation blocked",
  "partner.bookingNew.blocked.description":
    'Entry status is "{status}". Contact platform admin before creating partner bookings.',
  "partner.bookingNew.requiresEligibility.title": "Eligibility required",
  "partner.bookingNew.requiresEligibility.description":
    "This entry requires an eligibility verification id before booking creation. Run eligibility verification first, then continue.",
  "partner.bookingNew.service.kicker": "Service",
  "partner.bookingNew.service.title": "Subtype fixed by entry: {subtype}",
  "partner.bookingNew.service.description":
    "The service subtype is owned by partner entry registration and cannot be edited here. Fare authority is backend-only.",
  "partner.bookingNew.negative.title": "Negative paths do not enter create",
  "partner.bookingNew.negative.description":
    "If backend rejects the booking with `partner_entry_inactive`, `eligibility_required`, `eligibility_ineligible`, or `eligibility_manual_review`, the interface returns the rejection reason and never falls back to the tenant-admin path.",
  "partner.bookingForm.aria": "Partner booking create",
  "partner.bookingForm.errorFailed": "Booking create failed (HTTP {status}).",
  "partner.bookingForm.errorUnknown": "Unknown booking failure.",
  "partner.bookingForm.section.pickup": "Pickup",
  "partner.bookingForm.section.dropoff": "Dropoff",
  "partner.bookingForm.section.reservation": "Reservation window",
  "partner.bookingForm.section.passenger": "Passenger",
  "partner.bookingForm.section.optional": "Optional context",
  "partner.bookingForm.section.eligibility": "Eligibility binding",
  "partner.bookingForm.pickupAddress": "Pickup address",
  "partner.bookingForm.pickupLat": "Pickup latitude",
  "partner.bookingForm.pickupLng": "Pickup longitude",
  "partner.bookingForm.dropoffAddress": "Dropoff address",
  "partner.bookingForm.dropoffLat": "Dropoff latitude",
  "partner.bookingForm.dropoffLng": "Dropoff longitude",
  "partner.bookingForm.windowStart": "Window start",
  "partner.bookingForm.windowEnd": "Window end",
  "partner.bookingForm.passengerName": "Passenger name",
  "partner.bookingForm.passengerPhone": "Passenger phone",
  "partner.bookingForm.benefitReference": "Benefit reference",
  "partner.bookingForm.flightNo": "Flight number",
  "partner.bookingForm.terminal": "Terminal",
  "partner.bookingForm.notes": "Notes",
  "partner.bookingForm.eligibilityRequired":
    "Eligibility verification id (required)",
  "partner.bookingForm.eligibilityOptional":
    "Eligibility verification id (optional)",
  "partner.bookingForm.creating": "Creating booking...",
  "partner.bookingForm.create": "Create booking",
  "partner.bookingConfirm.hero.eyebrow": "Booking confirmed",
  "partner.bookingConfirm.hero.title": "Booking {bookingId} created.",
  "partner.bookingConfirm.hero.description":
    "The partner caller can use this confirmation as the acceptance proof. Changes in this interface only happen through tenant-allowed commands.",
  "partner.bookingConfirm.identity.kicker": "Identity",
  "partner.bookingConfirm.identity.title": "Partner source recorded",
  "partner.bookingConfirm.identity.description":
    "This booking now carries partner source. Downstream audit, billing, and reporting retain the entry slug.",
  "partner.bookingConfirm.field.bookingId": "Booking id",
  "partner.bookingConfirm.field.orderId": "Order id",
  "partner.bookingConfirm.field.status": "Booking status",
  "partner.bookingConfirm.field.subtype": "Service subtype",
  "partner.bookingConfirm.field.window": "Reservation window",
  "partner.bookingConfirm.field.pickup": "Pickup",
  "partner.bookingConfirm.field.dropoff": "Dropoff",
  "partner.bookingConfirm.field.passenger": "Passenger",
  "partner.bookingConfirm.subtypeMismatch": "subtype mismatch",
  "partner.bookingConfirm.callout.title":
    "What partner mode can and cannot do next",
  "partner.bookingConfirm.callout.description":
    "The partner interface stops at booking creation. Update and cancel commands belong to tenant admin or ops authority.",
  "partner.bookingConfirm.callout.showConfirmation":
    "The partner may show this confirmation to the rider.",
  "partner.bookingConfirm.callout.noEdit":
    "The partner cannot edit, cancel, or override bookings from this interface.",
  "partner.bookingConfirm.callout.contact":
    "For changes, contact tenant admin or ops with the booking id.",
  "partner.bookingConfirm.createAnother": "Create another booking",
  "partner.bookingConfirm.backWorkspace": "Back to partner workspace",

  "billing.title": "Billing overview",
  "billing.subtitle":
    "Billing profile, current usage, invoices, and statements",
  "billing.section.profile": "Billing profile",
  "billing.section.invoices": "Recent invoices",
  "billing.section.statements": "Tenant-visible statements",
  "billing.section.statementsSub":
    "Statements render from `/api/tenant/statements` and stay read-only.",
  "billing.empty.statements": "No statements are available for this period.",
  "billing.col.statement": "Statement",
  "billing.col.gross": "Gross",
  "billing.col.serviceFee": "Service fee",
  "billing.col.subsidy": "Subsidy",
  "billing.col.net": "Net",
  "billing.col.payoutStatus": "Payout",

  // ── settings (i18n-fullsweep 20260614) ──
  "settings.value.notSet": "Not set",
  "settings.value.unassigned": "Unassigned",
  "settings.value.unlimited": "Unlimited",
  "settings.value.unknownError": "Unknown error",
  "settings.error.moduleLoadFailed": "{module}: Could not load current data.",
  "settings.runtime.legacy": "Legacy",
  "settings.consent.notConfigured": "Not configured",
  "settings.quota.perMonthTrips": "{count} trips / month",
  "settings.quota.perMonthAmount": "{currency} {amount} / month",
  "settings.quota.tripsRemaining": "{count} trips left",
  "settings.quota.amountRemaining": "{currency} {amount} left",
  "settings.policy.apiKeyLifetime": "{days} days (max {max} days)",
  "settings.policy.webhookRetry": "{count} retries",
  "settings.tooltip.refreshRuntime": "Refetch the current settings snapshot.",
  "settings.tooltip.moduleRoutePending":
    "This module is still handled by the settings posture; no standalone route yet.",
  "settings.tooltip.routePending":
    "This module route is not live yet; in-app navigation is unavailable.",
  "settings.tooltip.unresolved":
    "The backend provided this action descriptor, but settings has not defined a canonical destination.",
  "settings.emptyReason.noData.title": "No tenant overrides",
  "settings.emptyReason.noData.body":
    "When a new tenant has not created custom notification or governance overrides, this is a valid empty state.",
  "settings.emptyReason.notProvisioned.title": "Module not provisioned",
  "settings.emptyReason.notProvisioned.body":
    "For example, the webhook engine or a dedicated notification channel has not been provisioned for this tenant yet.",
  "settings.emptyReason.fetchFailed.title": "Fetch failed",
  "settings.emptyReason.fetchFailed.body":
    "The backend could not return the current filtered result and must show the failure reason instead of pretending there is no data.",
  "settings.emptyReason.permissionDenied.title": "Permission denied",
  "settings.emptyReason.permissionDenied.body":
    "The current actor only has a restricted posture and cannot operate this settings surface or data subset.",
  "settings.emptyReason.externalUnavailable.title":
    "External dependency degraded",
  "settings.emptyReason.externalUnavailable.body":
    "When the upstream identity, notification, or third-party delivery provider is faulty, keep the degraded explanation and a trace entry point.",
  "settings.emptyReason.filteredEmpty.title": "Empty after filtering",
  "settings.emptyReason.filteredEmpty.body":
    "The current filter is too narrow, so the result is empty; this differs from truly having no data.",
  "settings.emptyReason.unsupported.title": "Unsupported empty state",
  "settings.emptyReason.unsupported.body":
    "Tenant settings only supports the 6 EmptyReason values defined by the packet; any other value is treated as a contract mismatch.",
  "settings.tag.identity": "Tenant identity",
  "settings.tag.billing": "Billing settings",
  "settings.tag.notifications": "Notification subscriptions",
  "settings.tag.sla": "SLA thresholds",
  "settings.tag.governance": "Integration governance",
  "settings.tag.quota": "Tenant quota",
  "settings.tag.users": "Tenant people",
  "settings.tag.audit": "Tenant audit",
  "settings.surface.billingData": "Billing data",
  "settings.surface.notificationPrefs": "Notification preferences",
  "settings.surface.sla": "SLA settings",
  "settings.surface.apiKeys": "API keys",
  "settings.surface.webhooks": "Webhook",
  "settings.surface.people": "People & roles",
  "settings.notifications.lastUpdated": "Last updated {time}",
  "settings.notifications.baselineShown":
    "Tenant subscriptions not overridden yet; showing governance baseline {time}",
  "settings.notifications.noEvents": "No notification events configured yet",
  "settings.runtime.refreshTier": "Refresh tier",
  "settings.sitemap.general.title": "General",
  "settings.sitemap.general.detail":
    "Tenant code, billing data, identity, and default posture stay in this page overview; until the billing detail route lands, this page summary carries it.",
  "settings.sitemap.notifications.title": "Notifications & SLA",
  "settings.sitemap.notifications.detail":
    "The notification event matrix and SLA thresholds are separate module routes; this page only shows posture.",
  "settings.sitemap.integration.title": "Integration defaults",
  "settings.sitemap.integration.detail":
    "API key / webhook governance stays in the tenant app; feature rollout and platform-owned changes are explained via cross-app trace.",
  "settings.sitemap.people.title": "People, privacy, cross-app",
  "settings.sitemap.people.detail":
    "Permissions, privacy consent, and platform-owned settings changes are linked via cross-app audit trace.",
  "settings.sitemap.featureVisibility.title": "Feature visibility",
  "settings.sitemap.featureVisibility.detail":
    "Feature visibility is a read-scoped, platform-owned surface; settings only keeps the governance context and a new-tab trace.",
  "settings.deepLink.platformAudit.title": "Platform audit",
  "settings.deepLink.platformAudit.detail":
    "When a platform admin changes feature rollout, billing governance, or a rollout gate, trace back to the platform-owned audit.",
  "settings.deepLink.platformAudit.label": "Open platform-admin /audit",
  "settings.deepLink.opsComplaints.title": "Ops complaints / incidents",
  "settings.deepLink.opsComplaints.detail":
    "If a settings change affects live bookings or webhook delivery, cross-app to ops-console to track incidents and manual handling.",
  "settings.deepLink.opsComplaints.label": "Open ops-console /complaints",
  "settings.deepLink.rolloutTrace.title": "Platform rollout trace",
  "settings.deepLink.rolloutTrace.detail":
    "Feature visibility is a platform-owned surface; this page only keeps posture—to trace tenant overrides or rollout gates, view it in platform-admin.",
  "settings.deepLink.rolloutTrace.label": "Open platform-admin feature trace",
  "settings.header.title": "Tenant settings",
  "settings.header.subtitle":
    "General · Notification defaults · Privacy · Integration defaults",
  "settings.tab.general": "General",
  "settings.tab.notifications": "Notifications",
  "settings.tab.privacy": "Privacy",
  "settings.tab.integration": "Integration",
  "settings.banner.degraded.title":
    "Some settings module snapshots are not fresh",
  "settings.banner.noActions.title":
    "The current actor has no backend actions available",
  "settings.banner.noActions.body":
    "Settings CTAs come directly from each module/list envelope's availableActions; if the backend provides none, the screen conservatively shows read-only.",
  "settings.banner.legacy.title": "Some modules are still legacy payloads",
  "settings.banner.legacy.body":
    "Missing UiRefreshMetadata / ui-runtime envelope: {modules}",
  "settings.banner.errors.title": "Some settings data could not be loaded",
  "settings.refresh.label": "Refresh snapshot",
  "settings.refresh.refreshing": "Refreshing...",
  "settings.field.tenantCode": "Tenant code · tenant_code",
  "settings.field.displayName": "Display name · display_name",
  "settings.field.taxId": "Tax ID · tax_id",
  "settings.field.billingContact": "Billing contact",
  "settings.field.defaultLocale": "Default locale · default_locale",
  "settings.field.timezone": "Default timezone · timezone",
  "settings.status.cardTitle": "Current status",
  "settings.status.enabledModules": "Enabled modules",
  "settings.status.quota": "Quota",
  "settings.status.webhookSignature": "Webhook signature",
  "settings.status.privacy": "Privacy",
  "settings.status.privacyValue": "Phone masking · relayed transfer",
  "settings.status.consentVersion": "Consent version",
  "settings.dl.authMode": "Auth mode",
  "settings.dl.roleSummary": "Role summary",
  "settings.dl.billingEmail": "Billing email",
  "settings.dl.billingAddress": "Billing address",
  "settings.dl.billingSnapshot": "Billing snapshot",
  "settings.actions.cardTitle": "Available actions & posture",
  "settings.actions.cardSubtitle":
    "All header CTAs and the module shortcuts below come from runtime `availableActions`.",
  "settings.sitemapCard.title": "Settings sitemap",
  "settings.sitemapCard.subtitle":
    "`/settings` keeps the overview; modules that have not landed fall back to this page posture or a cross-app trace.",
  "settings.notifCard.subtitle": "Event code · route · status",
  "settings.notifCard.empty": "No event notifications subscribed yet",
  "settings.slaCard.title": "SLA & integration posture",
  "settings.slaCard.subtitle":
    "Wait / arrival / completion thresholds · monthly quota posture · governance defaults",
  "settings.kpi.wait": "Wait",
  "settings.kpi.waitSub": "Wait threshold",
  "settings.kpi.arrival": "Arrival",
  "settings.kpi.arrivalSub": "Arrival threshold",
  "settings.kpi.completion": "Completion",
  "settings.kpi.completionSub": "Completion threshold",
  "settings.kpi.remainingQuota": "Remaining quota",
  "settings.sla.apiKeyLifetimeLabel": "API key lifetime",
  "settings.sla.webhookRetryLabel": "Webhook retry",
  "settings.sla.webhookBaselineLabel": "Webhook baseline",
  "settings.sla.webhookBaselineValue": "{count} items",
  "settings.sla.enforcementLabel": "Enforcement mode",
  "settings.sla.confirmedTripsLabel": "Confirmed trips",
  "settings.sla.updatedLabel": "Updated",
  "settings.deepLinkCard.title": "Cross-app deep links",
  "settings.deepLinkCard.subtitle":
    "Platform-owned / ops-owned traces always open in a new tab; settings keeps the owner-app pointer.",
  "settings.capabilityCard.title": "Capabilities & integration readiness",
  "settings.capabilityCard.subtitle":
    "Tenant-available settings surfaces · webhook baseline · onboarding checklist",
  "settings.capability.surfacesLabel": "Available settings surfaces",
  "settings.capability.tenantStateLabel": "Tenant state",
  "settings.capability.noPosture": "No posture items to disclose right now",
  "settings.capability.webhookBaselineLabel": "Webhook baseline events",
  "settings.capability.noBaseline": "No event baseline published yet",
  "settings.checklist.bannerTitle":
    "Integration readiness still has open items",
  "settings.checklist.bannerBody":
    "{count} checks still need confirmation; keep the pre-cutover capability framing.",
  "settings.checklist.empty": "No additional pre-cutover checks right now",
  "settings.emptyStateCard.title": "Runtime empty states",
  "settings.emptyStateCard.subtitle":
    "Each module's returned `emptyState` maps directly to the screen, no longer using query params or local mock data to demo.",
  "settings.emptyStateCard.none":
    "No module returned an `emptyState`; this page keeps the normal snapshot posture.",
  "settings.notifTable.event": "Event",
  "settings.notifTable.channel": "Channel",
  "settings.notifTable.status": "Status",
  "settings.notifTable.updated": "Updated",
  "settings.notifTable.enabled": "On",
  "settings.notifTable.disabled": "Off",

  // ── webhooks (i18n-fullsweep 20260614) ──
  "webhooks.error.unknown": "Unknown error",
  "webhooks.health.disabledAfterFailureCluster":
    "disabled after failure cluster",
  "webhooks.health.manuallyPaused": "manually paused",
  "webhooks.health.awaitingTestTraffic": "awaiting verification traffic",
  "webhooks.health.failedOfDeliveries":
    "{failures} failed / {deliveries} deliveries",
  "webhooks.health.deliveriesHealthy": "{deliveries} deliveries · healthy",
  "webhooks.health.healthy": "healthy",
  "webhooks.lastActivity.delivered": "Delivered {time}",
  "webhooks.lastActivity.attempt": "Attempt {time}",
  "webhooks.lastActivity.disabled": "Disabled {time}",
  "webhooks.delivery.failed": "failed",
  "webhooks.delivery.timeout": "timeout",
  "webhooks.empty.notProvisioned.title": "Webhook engine not yet provisioned",
  "webhooks.empty.notProvisioned.body":
    "This tenant currently has no delivery engine enabled. Per Q-TEN08, the page does not backfill any fake delivery log; complete platform-side provisioning first, then create an endpoint.",
  "webhooks.empty.permissionDenied.title":
    "Current identity has no webhook permission",
  "webhooks.empty.permissionDenied.body":
    "The backend refused to return this section's data. Switch to an identity with `tc_admin` or `tc_integration_mgr` permission, or ask a platform/tenant admin for help.",
  "webhooks.empty.externalUnavailable.title":
    "Delivery engine temporarily unavailable",
  "webhooks.empty.externalUnavailable.body":
    "The backend or external destination is temporarily unavailable, so webhook visibility data cannot be retrieved. Keep the current query and manually refresh to retry later.",
  "webhooks.empty.fetchFailed.title": "Data fetch failed",
  "webhooks.empty.fetchFailed.body":
    "Check API availability and the current environment headers. This is not an empty state but a read model read failure.",
  "webhooks.empty.filteredEmpty.title": "No results under the current filter",
  "webhooks.empty.filteredEmpty.body":
    "The data source is still available, but the current `status` or endpoint filter matched nothing. Clear the filter to return to the full view.",
  "webhooks.empty.noData.title": "No endpoint created yet",
  "webhooks.empty.noData.body":
    "There is currently no webhook endpoint, so there will be no delivery log. Create the first endpoint and the system will begin generating real delivery visibility.",
  "webhooks.action.payloadSchema": "payload schema",
  "webhooks.action.create": "Add endpoint",
  "webhooks.action.update": "Update",
  "webhooks.action.disable": "Disable",
  "webhooks.action.delete": "Delete",
  "webhooks.action.rotateSecret": "rotate secret",
  "webhooks.action.viewDeliveryLog": "delivery log",
  "webhooks.action.retryFailed": "retry failed",
  "webhooks.action.sendTest": "send test",
  "webhooks.action.disabled": "Disabled",
  "webhooks.success.testSubmitted":
    "Test webhook delivery queued successfully.",
  "webhooks.tabLabel.replay": "Replay",
  "webhooks.tabLabel.deliveries": "Deliveries",
  "webhooks.tabLabel.endpoints": "Endpoints",
  "webhooks.event.label": "Events",
  "webhooks.event.baselineLabel": "Baseline events",
  "webhooks.event.baselineHint":
    "Baseline webhook events provided by the governance package. Multiple can be selected.",
  "webhooks.error.atLeastOneEvent": "Please select at least one event.",
  "webhooks.error.urlAndSecretRequired": "Webhook URL and secret are required.",
  "webhooks.success.endpointCreated":
    "Endpoint created, status is test_pending.",
  "webhooks.error.missingWebhookId": "Missing webhookId.",
  "webhooks.error.endpointNotFound":
    "Could not find the current webhook endpoint.",
  "webhooks.error.urlStatusEventRequired":
    "URL, status and at least one event are required.",
  "webhooks.error.disableActionUnavailable":
    "This endpoint currently has no disableWebhookEndpoint action, so it cannot be disabled through the update flow.",
  "webhooks.error.disableReasonRequired":
    "A reason is required when disabling an endpoint.",
  "webhooks.error.disableFlowOnlyDisable":
    "The disable flow only allows running disableWebhookEndpoint; please save URL / events changes first, then disable the endpoint separately.",
  "webhooks.success.endpointUpdated": "Endpoint updated.",
  "webhooks.error.deleteReasonRequired":
    "A reason is required when deleting an endpoint.",
  "webhooks.success.endpointDeleted": "Endpoint deleted.",
  "webhooks.error.webhookIdAndSecretRequired":
    "webhookId and the new secret are required.",
  "webhooks.success.secretRotated":
    "Secret rotated. Per governance rules, the endpoint re-enters test_pending, and the full value is shown only on this screen.",
  "webhooks.error.missingWebhookOrDelivery": "Missing webhookId or deliveryId.",
  "webhooks.success.retrySubmitted": "Failed delivery retry submitted.",
  "webhooks.success.receiptClosed":
    "Secret receipt closed. The main list reverts to masked preview.",
  "webhooks.form.createTitle": "Create endpoint",
  "webhooks.form.updateTitle": "Update endpoint",
  "webhooks.form.createSubtitle":
    "Create / update is a medium action; a new endpoint always enters test_pending.",
  "webhooks.form.updateSubtitle":
    "Disable / delete are high-risk operations. The UI forces a reason before submitting to the existing backend contract.",
  "webhooks.form.urlLabel": "Webhook URL",
  "webhooks.form.urlPlaceholder": "https://partner.example.com/drts/webhooks",
  "webhooks.form.secretLabel": "Initial secret",
  "webhooks.form.secretHint":
    "The secret is stored back to the read model as a masked preview.",
  "webhooks.form.secretPlaceholder": "whsec_...",
  "webhooks.form.statusLabel": "Status",
  "webhooks.form.statusHintWithAction":
    "Changing URL / events / active state triggers the validation flow.",
  "webhooks.form.statusHintNoAction":
    "Changing URL / events / active state triggers validation; the disabled state can only be entered after the backend publishes the disableWebhookEndpoint action.",
  "webhooks.form.extraEventsLabel": "Extra events",
  "webhooks.form.extraEventsPlaceholder": "Comma-separated extra events",
  "webhooks.form.eventsPlaceholder": "booking.created, invoice.ready",
  "webhooks.form.disableReasonLabel": "Disable reason",
  "webhooks.form.disableReasonHintEnabled":
    "Required when status is changed to disabled; matches the packet's high-risk reason gate.",
  "webhooks.form.disableUnavailableHint":
    "Disable action unavailable: {reason}",
  "webhooks.form.disableReasonPlaceholder":
    "Receiver maintenance window, repeated failures, security freeze, etc.",
  "webhooks.form.disableLabel": "Disable",
  "webhooks.form.disableUnavailableAlreadyDisabled":
    "High-risk disable is not currently published by endpoint.availableActions[]. The reason gate stays closed. This endpoint is already disabled, and can only return to active/test_pending before waiting for the backend to republish the disable action.",
  "webhooks.form.disableUnavailableReason":
    "High-risk disable is not currently published by endpoint.availableActions[]. The reason gate stays closed. Disabled reason: {reason}.",
  "webhooks.form.disableUnavailableValue":
    "Disable action unavailable on this endpoint",
  "webhooks.form.submitCreate": "Create endpoint",
  "webhooks.form.submitUpdate": "Save changes",
  "webhooks.form.cancel": "Cancel",
  "webhooks.form.highRiskTitle": "High-risk actions",
  "webhooks.form.highRiskBody":
    "Delete and disable are high actions per the packet; delete requires a reason before submit, and disable can only be submitted via the fields above when `disableWebhookEndpoint` has been published.",
  "webhooks.form.deleteReasonPlaceholder":
    "Decommissioned integration, duplicate endpoint, security incident, etc.",
  "webhooks.form.submitDelete": "Delete endpoint",
  "webhooks.form.deleteWithheld":
    "Delete CTA withheld until endpoint.availableActions[] publishes deleteWebhookEndpoint.",
  "webhooks.form.rotateWithheld":
    "Rotate CTA withheld until endpoint.availableActions[] publishes rotateWebhookSecret.",
  "webhooks.rotate.title": "Rotate webhook secret",
  "webhooks.rotate.subtitle":
    "High-risk action. Per the packet, the endpoint must be re-verified after secret rotation.",
  "webhooks.rotate.endpointLabel": "Endpoint",
  "webhooks.rotate.currentPreviewLabel": "Current preview",
  "webhooks.rotate.newSecretLabel": "New secret",
  "webhooks.rotate.newSecretHint":
    "The rotate command still requires a new secret; after submit the UI immediately enters the plaintext-once receipt, offering copy / download, then returns to masked preview.",
  "webhooks.rotate.newSecretPlaceholder": "whsec_new...",
  "webhooks.rotate.reasonLabel": "Rotation reason",
  "webhooks.rotate.reasonHint":
    "After submit it immediately enters the plaintext-once receipt, offering copy / download; the main list afterwards keeps only the masked preview.",
  "webhooks.rotate.reasonPlaceholder":
    "Receiver key leak, planned credential rotation, etc.",
  "webhooks.rotate.submit": "Rotate secret",
  "webhooks.col.url": "URL",
  "webhooks.col.events": "Events",
  "webhooks.col.status": "Status",
  "webhooks.col.secret": "Secret",
  "webhooks.col.health": "Health",
  "webhooks.col.recent": "Recent",
  "webhooks.col.actions": "Actions",
  "webhooks.col.dlv": "DLV",
  "webhooks.col.wh": "WH",
  "webhooks.col.code": "Code",
  "webhooks.col.tries": "Tries",
  "webhooks.col.time": "Time",
  "webhooks.globalError.identity": "Identity: {error}",
  "webhooks.globalError.governance": "Governance: {error}",
  "webhooks.globalError.readiness": "readiness: {error}",
  "webhooks.globalError.notifications": "Notifications: {error}",
  "webhooks.page.title": "Webhook",
  "webhooks.page.subtitle":
    "Endpoints · event subscriptions · delivery records · retry policy — whether the backend engine is enabled directly determines the screen (Q-TEN08)",
  "webhooks.card.refreshTitle": "Refresh tier",
  "webhooks.card.refreshSubtitle":
    "`/webhooks` is T5 Tenant slow. The frontend only offers manual refresh; data freshness follows the backend contract.",
  "webhooks.refreshNow": "Refresh now",
  "webhooks.metric.refreshTier": "Refresh tier",
  "webhooks.metric.refreshTierLabel": "T5 Tenant slow · 30s",
  "webhooks.metric.snapshot": "Snapshot",
  "webhooks.metric.snapshotHint": "governance.generatedAt / page load",
  "webhooks.metric.scope": "Scope",
  "webhooks.metric.scopeSingle": "single endpoint",
  "webhooks.metric.scopeTenantWide": "tenant-wide",
  "webhooks.metric.scopeAllEndpoints": "All endpoints + delivery visibility",
  "webhooks.metric.readiness": "Readiness",
  "webhooks.readiness.unavailable":
    "Integration readiness summary is not currently available.",
  "webhooks.readiness.noDetail":
    "No additional detail reported for this subsystem.",
  "webhooks.card.policyTitle": "Governance policy",
  "webhooks.card.policySubtitle":
    "Retry / verification policy comes from the governance package.",
  "webhooks.policy.testEvent": "Test event",
  "webhooks.policy.retryPolicy": "Retry policy",
  "webhooks.policy.retryAttempts": "{count} attempts",
  "webhooks.policy.failureNotification": "Failure notification",
  "webhooks.card.payloadTitle": "Payload schema",
  "webhooks.card.payloadSubtitle":
    "Header CTA target. Visibility still comes from governance.availableActions[].",
  "webhooks.payload.baselineEvents": "baseline events",
  "webhooks.payload.noBaseline":
    "The governance package has not yet provided a baseline event schema.",
  "webhooks.payload.note":
    "Endpoint create / update must reuse this event schema; the UI does not invent extra payload types.",
  "webhooks.banner.successTitle": "Operation complete",
  "webhooks.banner.errorTitle": "Operation failed",
  "webhooks.banner.receiptExpiredTitle": "Rotate secret receipt expired",
  "webhooks.banner.receiptExpiredBody":
    "The full secret is shown only once. If you have left the receipt flow, the main list keeps only the masked preview. Re-run rotate secret when a new value is needed.",
  "webhooks.card.receiptTitle": "Rotate secret receipt",
  "webhooks.card.receiptSubtitle":
    "One-time plaintext display for the webhook secret rotation. After this step the read model returns to masked preview.",
  "webhooks.receipt.title":
    "The full webhook secret is shown only on this screen",
  "webhooks.receipt.subtitle": "One-time plaintext · webhook secret rotation",
  "webhooks.receipt.body":
    "Copy or download the new secret first, then complete the downstream receiver update. After you leave, the main list keeps only the masked preview.",
  "webhooks.banner.partialReadModelsTitle":
    "Some supporting read models could not load",
  "webhooks.banner.readinessTitle": "Webhook readiness: {status}",
  "webhooks.banner.readinessBody":
    "Backend integration readiness reports this subsystem as not fully ready.",
  "webhooks.banner.createBlockedTitle": "Create flow unavailable",
  "webhooks.banner.createBlockedBodyReason":
    "The page did not receive an executable createWebhookEndpoint action. Disabled reason: {reason}.",
  "webhooks.banner.createBlockedBodyNoFallback":
    "The page did not receive an executable createWebhookEndpoint action. The UI will not add a fallback create CTA.",
  "webhooks.banner.editBlockedTitle": "Edit flow unavailable",
  "webhooks.banner.editBlockedBody":
    "This endpoint has not published the updateWebhookEndpoint action, so the UI will not open the edit form directly.",
  "webhooks.banner.rotateBlockedTitle": "Rotate flow unavailable",
  "webhooks.banner.rotateBlockedBody":
    "This endpoint has not published the rotateWebhookSecret action, so the UI will not open the rotate form directly.",
  "webhooks.card.engineTitle": "Webhook engine",
  "webhooks.card.engineSubtitle":
    "Page-level empty state per Q-TEN08. When the real engine is not yet provisioned, the route must not imply fake endpoint or delivery data.",
  "webhooks.engine.openGovernance": "Open integration governance",
  "webhooks.engine.notificationRouting": "Notification routing",
  "webhooks.engine.note":
    "Cross-app operational triage remains available below, but the primary page surface stays empty until provisioning is complete.",
  "webhooks.card.endpointStatusTitle": "Endpoint status",
  "webhooks.status.active": "Active",
  "webhooks.status.testPending": "Test pending",
  "webhooks.status.failureCluster": "Failure cluster",
  "webhooks.card.deliveryHealthTitle": "Delivery health",
  "webhooks.card.deliveryHealthSubtitleSelected": "Current endpoint view",
  "webhooks.card.deliveryHealthSubtitleTenant": "Tenant-wide delivery snapshot",
  "webhooks.status.delivered": "Delivered",
  "webhooks.status.queued": "Queued",
  "webhooks.status.failed": "Failed",
  "webhooks.card.replayStatusTitle": "Replay status",
  "webhooks.card.replayStatusSubtitle":
    "Retries remain contract-driven. The UI only presents status and does not fabricate a replay engine.",
  "webhooks.replay.retryableFailed": "retryable failed",
  "webhooks.replay.queuedRetries": "queued retries",
  "webhooks.card.endpointListTitle": "Endpoints · {count} entries",
  "webhooks.card.endpointListSubtitle":
    "availableActions are rendered as visible CTAs: enable, disable with reason, never hidden.",
  "webhooks.filter.clear": "Clear filter",
  "webhooks.filter.status.all": "All",
  "webhooks.filter.status.active": "Active",
  "webhooks.filter.status.testPending": "Test pending",
  "webhooks.filter.status.disabled": "Disabled",
  "webhooks.card.selectedEndpointTitle": "Selected endpoint",
  "webhooks.card.actionMatrixTitle": "Action matrix",
  "webhooks.card.selectedEndpointSubtitle":
    "Per-endpoint actions and contract notes",
  "webhooks.card.actionMatrixSubtitle":
    "Pick an endpoint to inspect delivery scope or update actions.",
  "webhooks.endpoint.noActionsPublished":
    "Backend has not published `availableActions[]` on this endpoint; the UI no longer derives a fallback CTA.",
  "webhooks.endpoint.lifecycleNote":
    "The endpoint layer keeps lifecycle actions; delivery-specific `retry failed` appears below in delivery rows / selected delivery detail per `delivery.availableActions`.",
  "webhooks.endpoint.selectTitle": "Select an endpoint",
  "webhooks.endpoint.selectBody":
    "Pick `delivery log` / `Update` / `rotate secret` from the left list to enter the per-endpoint flow.",
  "webhooks.endpoint.bullet1":
    "Create / update is backed by a real backend route.",
  "webhooks.endpoint.bullet2":
    "Rotate secret directly calls `/api/tenant/webhooks/:id/rotate-secret`.",
  "webhooks.endpoint.bullet3":
    "Delivery rows directly reflect the enabled/disabled state of `retryFailedDelivery`, and submit a manual retry directly when enabled.",
  "webhooks.endpoint.noPublishedActions": "No published endpoint actions.",
  "webhooks.endpoint.noSupportedActions":
    "No supported endpoint actions published for this surface.",
  "webhooks.delivery.noPublishedActions": "No published delivery actions.",
  "webhooks.delivery.noSupportedActions":
    "No supported delivery actions published for this surface.",
  "webhooks.card.deliveryLogTitle": "Delivery log",
  "webhooks.card.recentDeliveriesTitle": "Deliveries in last 24h",
  "webhooks.card.deliveryLogSubtitleSelected":
    "{url} · real engine records only",
  "webhooks.card.deliveryLogSubtitleTenant":
    "Tenant-wide delivery stream · no mock replay rows",
  "webhooks.delivery.clearEndpointScope": "Clear endpoint scope",
  "webhooks.card.selectedDeliveryTitle": "Selected delivery",
  "webhooks.card.replaySignalsTitle": "Replay / signals",
  "webhooks.card.selectedDeliverySubtitle":
    "Per-delivery actions come from delivery.availableActions[].",
  "webhooks.card.replaySignalsSubtitle":
    "Entry/exit per packet: notification deep link + integration governance + audit.",
  "webhooks.delivery.deliveryLabel": "Delivery",
  "webhooks.delivery.endpointLabel": "Endpoint",
  "webhooks.delivery.signatureLabel": "Signature",
  "webhooks.delivery.attemptLabel": "Attempt",
  "webhooks.delivery.clearDeliveryScope": "Clear delivery scope",
  "webhooks.delivery.retryNote":
    "The retry CTA follows the delivery read model's `availableActions`; when enabled it calls `/api/tenant/webhooks/:webhookId/deliveries/:deliveryId/retry`.",
  "webhooks.delivery.noFallbackReplay":
    "This delivery has not published `availableActions[]`, so no fallback replay CTA is shown.",
  "webhooks.feed.title": "Notification feed",
  "webhooks.feed.empty":
    "The notification feed currently has no webhook / delivery related items.",
  "webhooks.feed.openPreferences": "Open notification preferences",
  "webhooks.replay.notesTitle": "Replay notes",
  "webhooks.replay.notesBody1":
    "This page's replay only runs the retry posture that the backend has published. If `retryFailedDelivery` is not yet enabled, the screen keeps the disabled reason rather than adding an unauthorized replay CTA.",
  "webhooks.replay.notesBody2":
    "For cross-system troubleshooting, use the deep links at the bottom of the page to go to ops triage, governance or audit.",
  "webhooks.deepLinks.title": "Cross-app deep links",
  "webhooks.deepLinks.subtitle":
    "Entry paths required by the packet: notifications, integration readiness, audit and ops triage.",
  "webhooks.deepLinks.notificationPreferences": "Notification preferences",
  "webhooks.deepLinks.integrationGovernance": "Integration governance",
  "webhooks.deepLinks.tenantAudit": "Tenant audit trail",
  "webhooks.deepLinks.opsTriageLabel": "Open ops triage",
  "webhooks.deepLinks.opsTriageDescription":
    "Cross-app deep link for operational triage when delivery failures need downstream intervention.",
  "webhooks.deepLinks.platformAuditLabel": "View platform audit",
  "webhooks.deepLinks.platformAuditDescription":
    "Cross-app audit trail for secret rotation, endpoint lifecycle, and integration governance events.",
  "webhooks.deepLinks.missingBaseUrl":
    "Missing base URL env; configure `NEXT_PUBLIC_OPS_CONSOLE_URL` / `NEXT_PUBLIC_PLATFORM_ADMIN_URL` to activate new-tab navigation.",
  "webhooks.secretCard.endpoint": "Endpoint",
  "webhooks.secretCard.maskedPreview": "Masked preview",
  "webhooks.secretCard.secretVersion": "Secret version",
  "webhooks.secretCard.rotatedAt": "Rotated at",
  "webhooks.secretCard.copied": "Copied",
  "webhooks.secretCard.copy": "Copy secret",
  "webhooks.secretCard.download": "Download .txt",
  "webhooks.secretCard.stored": "I stored this secret in a secure location",
  "webhooks.secretCard.done": "Done",
  "webhooks.secretCard.receiptHeader": "DRTS tenant webhook secret receipt",
  "webhooks.secretCard.receiptEndpoint": "Endpoint: {url}",
  "webhooks.secretCard.receiptVersion": "Secret version: v{version}",
  "webhooks.secretCard.receiptRotatedAt": "Rotated at: {time}",

  // ── apiKeys (i18n-fullsweep 20260614) ──
  "apiKeys.page.title": "API keys",
  "apiKeys.page.subtitle":
    "Live / sandbox · scope · last seen · revocation cannot be undone",
  "apiKeys.page.docs": "API docs",
  "apiKeys.page.refresh": "Refresh T5",
  "apiKeys.page.issue": "Issue API key",
  "apiKeys.tab.list": "List",
  "apiKeys.tab.editor": "Issue / rotate",
  "apiKeys.tab.governance": "Governance",
  "apiKeys.banner.plaintextOnce.title": "Q-TEN09: plaintext appears only once",
  "apiKeys.banner.plaintextOnce.body":
    "After issue and rotate succeed, the full key is revealed only once in this window. After dismissal, only the key prefix and masked suffix remain. Rotate again if the secret is lost.",
  "apiKeys.banner.refresh.title":
    "T5 refresh tier · polls every 30 seconds{recommendation}",
  "apiKeys.banner.refresh.recommendation": "refresh now recommended",
  "apiKeys.banner.refresh.body":
    "Snapshot created at {timestamp} ({relative}). The page refreshes automatically while visible, and you can also refresh manually for the latest state.",
  "apiKeys.time.unknown": "time unknown",
  "apiKeys.error.bannerTitle": "Some API key data could not be loaded",
  "apiKeys.error.apiKeysLoadFailed":
    "The tenant API key inventory could not be loaded.",
  "apiKeys.error.governanceLoadFailed":
    "The integration governance policy could not be loaded.",
  "apiKeys.error.identityLoadFailed":
    "The tenant identity context could not be loaded.",
  "apiKeys.kpi.active.label": "Active",
  "apiKeys.kpi.active.sub": "usable",
  "apiKeys.kpi.expiring.label": "Expiring",
  "apiKeys.kpi.expiring.sub": "within 7 days",
  "apiKeys.kpi.revoked.label": "Revoked",
  "apiKeys.kpi.revoked.sub": "audit visible",
  "apiKeys.kpi.refreshTier.label": "Refresh tier",
  "apiKeys.kpi.refreshTier.value": "T5",
  "apiKeys.kpi.refreshTier.sub": "30 second target",
  "apiKeys.risk.high": "High",
  "apiKeys.risk.medium": "Medium",
  "apiKeys.risk.low": "Low",
  "apiKeys.state.active": "active",
  "apiKeys.state.expiring": "expiring",
  "apiKeys.state.expired": "expired",
  "apiKeys.state.revoked": "revoked",
  "apiKeys.action.issue": "Issue API key",
  "apiKeys.action.rotate": "Rotate API key",
  "apiKeys.action.revoke": "Revoke API key",
  "apiKeys.action.issueDescription":
    "Q-TEN09 plaintext-once modal; scope and expiry are constrained by governance policy.",
  "apiKeys.action.rotateDescription":
    "Invalidate the previous credential immediately and issue a new plaintext value shown only once.",
  "apiKeys.action.revokeDescription":
    "High-risk action. A revocation reason must be recorded before submission.",
  "apiKeys.action.available": "Available now.",
  "apiKeys.action.disabledReason.label": "Disabled reason",
  "apiKeys.action.disabledReason.identity_unavailable":
    "Identity context unavailable",
  "apiKeys.action.disabledReason.permission_denied": "Permission denied",
  "apiKeys.action.disabledReason.governance_unavailable":
    "Governance policy unavailable",
  "apiKeys.action.disabledReason.not_provisioned": "Not provisioned",
  "apiKeys.action.disabledReason.no_data": "No API keys available",
  "apiKeys.action.disabledReason.unknown": "Action unavailable",
  "apiKeys.empty.filtered.title": "No keys match the current filters",
  "apiKeys.empty.filtered.body":
    "Clear the search term or switch to another state filter. Revoked and expired keys remain available for audit review.",
  "apiKeys.empty.filtered.badge": "Filtered",
  "apiKeys.empty.fetchFailed.title":
    "The API key list is temporarily unavailable",
  "apiKeys.empty.fetchFailed.body":
    "The page did not receive the key inventory. Refresh first, then check the tenant API and audit log if the failure continues.",
  "apiKeys.empty.fetchFailed.badge": "Fetch failed",
  "apiKeys.empty.permissionDenied.title":
    "This identity cannot manage API keys",
  "apiKeys.empty.permissionDenied.body":
    "The current tenant session is not `tc_admin` or `tc_integration_mgr`. Other modules remain visible, but issue, rotate, and revoke stay disabled.",
  "apiKeys.empty.permissionDenied.badge": "Access",
  "apiKeys.empty.externalUnavailable.title":
    "The governance policy is temporarily unavailable",
  "apiKeys.empty.externalUnavailable.body":
    "The integration governance package did not load, so the scope catalog and expiry policy cannot be evaluated safely.",
  "apiKeys.empty.externalUnavailable.badge": "Degraded",
  "apiKeys.empty.notProvisioned.title":
    "This tenant has not completed API key onboarding",
  "apiKeys.empty.notProvisioned.body":
    "No keys exist yet, and the governance summary still shows API key readiness as incomplete. Finish the first integration credential and dependent module setup first.",
  "apiKeys.empty.notProvisioned.badge": "Setup",
  "apiKeys.empty.noData.title": "No tenant API keys exist yet",
  "apiKeys.empty.noData.body":
    "The list stays empty until the first credential is issued. After issue, only the key prefix and masked suffix remain available.",
  "apiKeys.empty.noData.badge": "Empty",
  "apiKeys.empty.action.clearFilters": "Clear filters",
  "apiKeys.empty.action.refresh": "Refresh",
  "apiKeys.empty.action.checkAccess": "Check roles and tenant access",
  "apiKeys.empty.action.integrationGovernance": "Open /integration-governance",
  "apiKeys.empty.action.webhooks": "Open /webhooks",
  "apiKeys.empty.action.audit": "View audit log",
  "apiKeys.editor.issueTitle": "Issue API key",
  "apiKeys.editor.rotateTitle": "Rotate {keyName}",
  "apiKeys.editor.subtitle":
    "Available actions come from `availableActions`; high-risk behavior is no longer hardcoded from role names.",
  "apiKeys.editor.collapse": "Collapse",
  "apiKeys.editor.openForm": "Open form",
  "apiKeys.editor.name": "Name",
  "apiKeys.editor.namePlaceholder": "Operations reporting integration",
  "apiKeys.editor.expiresAt": "Expires at",
  "apiKeys.editor.expiresAtHint":
    "ISO 8601 with timezone; leave blank to use the default {days}-day policy.",
  "apiKeys.editor.expiresAtFallbackHint": "For example 2026-08-09T01:52:30Z",
  "apiKeys.editor.expiresAtPlaceholder": "2026-08-09T01:52:30Z",
  "apiKeys.editor.scope": "Scope",
  "apiKeys.editor.scopeHint":
    "Select at least one published scope. Rotation keeps the existing scope set by default, but you can adjust it before submitting.",
  "apiKeys.editor.scopeUnavailable":
    "The governance policy did not load or does not publish allowed scopes yet, so submission is unavailable.",
  "apiKeys.editor.policySummary":
    "Default {defaultDays} days · max {maxDays} days · revoke effect {revokeEffect}",
  "apiKeys.editor.policyUnavailable": "Governance policy unavailable",
  "apiKeys.editor.submitting": "Submitting...",
  "apiKeys.editor.confirmRotate": "Confirm rotation",
  "apiKeys.editor.confirmIssue": "Issue API key",
  "apiKeys.editor.closedHint":
    "Open the issue / rotate form from the header CTA or a table row action.",
  "apiKeys.availableActions.title": "Available actions",
  "apiKeys.availableActions.subtitle":
    "Risk level and disabled reasons map directly from `availableActions`; empty and permission-denied states no longer pretend the actions exist.",
  "apiKeys.filters.title": "List filters",
  "apiKeys.filters.subtitle":
    "Search key name, ID, and scope while keeping revoked and expired views available for audit tracking.",
  "apiKeys.filters.search": "Search",
  "apiKeys.filters.searchPlaceholder": "Search key name, ID, scope",
  "apiKeys.filters.state": "State",
  "apiKeys.filterState.all": "All",
  "apiKeys.filterState.active": "Active",
  "apiKeys.filterState.expiring": "Expiring",
  "apiKeys.filterState.expired": "Expired",
  "apiKeys.filterState.revoked": "Revoked",
  "apiKeys.governance.title": "Governance package",
  "apiKeys.governance.subtitle":
    "Published policy snapshot for this tenant integration surface.",
  "apiKeys.governance.identity": "Identity",
  "apiKeys.governance.generatedAt": "Generated at",
  "apiKeys.governance.defaultLifetime": "Default lifetime",
  "apiKeys.governance.maxLifetime": "Maximum lifetime",
  "apiKeys.governance.expiryMode": "Expiry mode",
  "apiKeys.governance.breakGlass": "Break-glass exception",
  "apiKeys.governance.days": "{count} days",
  "apiKeys.governance.expiryRequired": "Required",
  "apiKeys.governance.expiryOptional": "Optional",
  "apiKeys.governance.breakGlassApproval": "Platform approval required",
  "apiKeys.governance.breakGlassUnavailable": "Unpublished",
  "apiKeys.governance.allowedScopes": "Allowed scopes",
  "apiKeys.governance.compatibilityAliases": "Compatibility aliases",
  "apiKeys.governance.onboardingChecklist": "Onboarding checklist",
  "apiKeys.governance.unavailable":
    "Integration governance could not be loaded for this tenant.",
  "apiKeys.deepLinks.title": "Deep links",
  "apiKeys.deepLinks.subtitle":
    "Follow the packet from the API key surface into governance, notifications, SLA, reports, and audit modules.",
  "apiKeys.deepLinks.governance.title": "Integration governance",
  "apiKeys.deepLinks.governance.body":
    "Compare aggregated readiness, published scopes, and the onboarding checklist.",
  "apiKeys.deepLinks.governance.path": "/integration-governance",
  "apiKeys.deepLinks.webhooks.title": "Webhook management",
  "apiKeys.deepLinks.webhooks.body":
    "Check whether the webhook receiver associated with this key is ready.",
  "apiKeys.deepLinks.webhooks.path": "/webhooks",
  "apiKeys.deepLinks.notifications.title": "Notification preferences",
  "apiKeys.deepLinks.notifications.body":
    "Verify delivery-failure and onboarding notifications are enabled.",
  "apiKeys.deepLinks.notifications.path": "/notifications",
  "apiKeys.deepLinks.sla.title": "SLA settings",
  "apiKeys.deepLinks.sla.body":
    "Review notification points and tenant response windows for integration incidents.",
  "apiKeys.deepLinks.sla.path": "/sla",
  "apiKeys.deepLinks.reports.title": "Reports workspace",
  "apiKeys.deepLinks.reports.body":
    "Check whether report jobs tied to the API key are ready to run and download.",
  "apiKeys.deepLinks.reports.path": "/reports",
  "apiKeys.deepLinks.audit.title": "Audit log",
  "apiKeys.deepLinks.audit.body":
    "After issue, rotate, or revoke, return to the audit lane to trace the action.",
  "apiKeys.deepLinks.audit.path": "/audit",
  "apiKeys.table.title": "API key inventory",
  "apiKeys.table.column.name": "Name",
  "apiKeys.table.column.prefix": "Prefix",
  "apiKeys.table.column.mask": "Mask",
  "apiKeys.table.column.scope": "Scope",
  "apiKeys.table.column.lastUsed": "Last used",
  "apiKeys.table.column.expiresAt": "Expires",
  "apiKeys.table.column.revokedAt": "Revoked",
  "apiKeys.table.column.state": "State",
  "apiKeys.table.action.rotate": "Rotate",
  "apiKeys.table.action.revoke": "Revoke",
  "apiKeys.table.notAvailable": "—",
  "apiKeys.table.revokedAt": "Revoked {timestamp}",
  "apiKeys.secretModal.issueTitle": "New API key issued",
  "apiKeys.secretModal.rotateTitle": "New API key rotated",
  "apiKeys.secretModal.subtitle":
    "The full plaintext appears only this once. After dismissal, use the masked suffix and audit trail for tracking.",
  "apiKeys.secretModal.badge": "Show once",
  "apiKeys.secretModal.copy": "Copy plaintext",
  "apiKeys.secretModal.copied": "Copied",
  "apiKeys.secretModal.download": "Download .txt",
  "apiKeys.secretModal.audit": "Open /audit",
  "apiKeys.secretModal.confirmation":
    "I have stored this API key securely and understand that after closing, only the masked suffix remains visible. If the secret is lost, I must issue or rotate again.",
  "apiKeys.secretModal.footerNamed": "{keyName} · {status}",
  "apiKeys.secretModal.footerFallback":
    "Store this key securely outside the UI before closing.",
  "apiKeys.secretModal.statusIssued": "issued",
  "apiKeys.secretModal.statusRotated": "rotated",
  "apiKeys.secretModal.close": "I have stored it, close",
  "apiKeys.revokeModal.title": "Revoke API key",
  "apiKeys.revokeModal.subtitle":
    "High-risk action. After revocation, this key cannot authenticate again, and a reason is required first.",
  "apiKeys.revokeModal.keyName": "Key name",
  "apiKeys.revokeModal.id": "ID",
  "apiKeys.revokeModal.mask": "Mask",
  "apiKeys.revokeModal.lastUsed": "Last used",
  "apiKeys.revokeModal.reason": "Revocation reason",
  "apiKeys.revokeModal.reasonHint":
    "For example credential leakage, integration sunset, or reduced scope.",
  "apiKeys.revokeModal.cancel": "Cancel",
  "apiKeys.revokeModal.confirm": "Confirm revocation",
  "apiKeys.download.filenameFallback": "tenant-api-key",
  "apiKeys.download.issuedAtLabel": "Issued at",
  "apiKeys.flash.issueSuccess.title": "API key issued",
  "apiKeys.flash.issueSuccess.description":
    "{keyName} is now active. Save the plaintext value now because subsequent fetches only show the masked suffix.",
  "apiKeys.flash.rotateSuccess.title": "API key rotated",
  "apiKeys.flash.rotateSuccess.description":
    "{keyName} has a new plaintext value. The previously active credential is invalidated immediately.",
  "apiKeys.flash.revokeSuccess.title": "API key revoked",
  "apiKeys.flash.revokeSuccess.description":
    "{keyName} is now revoked and cannot authenticate again.",
  "apiKeys.flash.issueError.title": "API key could not be issued",
  "apiKeys.flash.rotateError.title": "API key could not be rotated",
  "apiKeys.flash.revokeError.title": "API key could not be revoked",
  "apiKeys.flash.issueError.description.generic":
    "The API key could not be issued. Check the form and retry.",
  "apiKeys.flash.rotateError.description.generic":
    "The API key could not be rotated. Check the form and retry.",
  "apiKeys.flash.revokeError.description.generic":
    "The API key could not be revoked. Check the form and retry.",
  "apiKeys.flash.error.scopeRequired":
    "Select at least one published API key scope.",
  "apiKeys.flash.error.scopeUnsupported": "Unsupported API key scope: {scope}",
  "apiKeys.flash.error.expiryTimezoneRequired":
    "Expiry must include an explicit timezone offset or Z suffix.",
  "apiKeys.flash.error.expiryInvalid":
    "Expiry must be a valid ISO 8601 timestamp.",
  "apiKeys.flash.error.keyNameRequired": "API key label is required.",
  "apiKeys.flash.error.apiKeySelectionRequired":
    "An API key selection is required for this action.",
  "apiKeys.flash.error.revocationReasonRequired":
    "A revocation reason is required.",

  // ── costCenters (i18n-fullsweep 20260614) ──

  // ── reports (i18n-fullsweep 20260614) ──
  "reports.title": "Reports",
  "reports.subtitle":
    "Monthly usage · Cost-center split · SLA summary · Short-lived signed files",
  "reports.action.refresh": "Refresh",
  "reports.action.createJob": "Create job",
  "reports.type.trip_summary": "Trip summary",
  "reports.type.monthly_trip_report": "Monthly usage",
  "reports.type.revenue_summary": "Cost-center split",
  "reports.type.incident_register": "Incident register",
  "reports.type.operational_overview": "Operations overview",
  "reports.status.all": "All statuses",
  "reports.status.queued": "Queued",
  "reports.status.running": "Running",
  "reports.status.completed": "Completed",
  "reports.status.failed": "Failed",
  "reports.status.expired": "Expired",
  "reports.param.period": "Period {value}",
  "reports.param.costCenter": "Cost center {value}",
  "reports.param.passenger": "Passenger {value}",
  "reports.param.passengerId": "Passenger ID {value}",
  "reports.param.tenant": "Tenant {value}",
  "reports.param.defaultScope": "Default tenant scope",
  "reports.empty.not_provisioned.title":
    "Reporting is not provisioned for this tenant",
  "reports.empty.not_provisioned.description":
    "The route can open, but the backend has not yet provisioned reporting for this tenant. Use the cross-app governance links to confirm entitlements, file signing, and report readiness.",
  "reports.empty.fetch_failed.title": "Unable to load report jobs",
  "reports.empty.fetch_failed.description":
    "The page frame is available, but the report job list failed to load. Refresh once the dependent service recovers.",
  "reports.empty.permission_denied.title":
    "This identity cannot operate tenant reports",
  "reports.empty.permission_denied.description":
    "Reports stay in navigation, but the current identity is not permitted to list or create report jobs for this tenant.",
  "reports.empty.external_unavailable.title":
    "Report dependency is temporarily unavailable",
  "reports.empty.external_unavailable.description":
    "The backend reporting service is currently degraded. Wait for the dependency to recover, then manually refresh the job list.",
  "reports.empty.filtered_empty.title": "No jobs match the current filters",
  "reports.empty.filtered_empty.description":
    "This tenant has report history, but the current type, status, or period filter found no match. Clear the filters to see the full queue.",
  "reports.empty.no_data.title": "No report jobs created yet",
  "reports.empty.no_data.description":
    "You can create the first tenant report job from this page. The backend owns the job lifecycle and provides a short-lived signed download URL once the file is ready.",
  "reports.artifact.signed": "Signed file",
  "reports.artifact.expired": "File expired",
  "reports.artifact.notReady": "Not ready",
  "reports.statusReason.failed":
    "The backend recorded this job as failed; you can rerun it with the same parameters.",
  "reports.statusReason.expired":
    "The signed URL has expired; create a new job to produce a fresh file.",
  "reports.crossApp.opsReporting":
    "Open ops-console reporting to trace filing / revenue",
  "reports.crossApp.platformAudit":
    "Open platform-admin audit to govern produced files",
  "reports.flash.actionFailed.title": "Report action failed",
  "reports.flash.unknownError": "Unknown reporting error.",
  "reports.flash.refreshSent.title": "Report list refresh submitted",
  "reports.flash.refreshSent.description":
    "This route is a T6 manual update; the page reloads the latest report job snapshot.",
  "reports.flash.jobQueued.title": "Report job queued",
  "reports.flash.jobQueued.description":
    "Job {jobId} has been accepted. Refresh or wait for the backend to produce the signed file.",
  "reports.flash.rerunQueued.title": "Failed report re-queued",
  "reports.flash.rerunQueued.description":
    "Replacement job {jobId} was accepted with the original type and scope.",
  "reports.confirm.rerun": "Rerun report job {jobId} with the same parameters?",
  "reports.col.job": "Job",
  "reports.col.type": "Type",
  "reports.col.parameters": "Parameters",
  "reports.col.status": "Status",
  "reports.col.created": "Created",
  "reports.col.completed": "Completed",
  "reports.col.format": "Format",
  "reports.col.expires": "Expires",
  "reports.col.file": "File",
  "reports.col.actions": "Actions",
  "reports.rowAction.download": "Download",
  "reports.rowAction.rerun": "Rerun",
  "reports.errorsBanner.title": "Report data could not be fully loaded",
  "reports.errorsBanner.body":
    "The route is still usable, but one or more report data sources failed.",
  "reports.errorsBanner.count": "{count} issues",
  "reports.t6.title": "Update tier T6: manual",
  "reports.t6.body":
    "This route does not auto-poll. Snapshot loaded at {time}; update tier stays {tier}.",
  "reports.tier.manual": "manual",
  "reports.crossAppBanner.title": "Cross-app report tracing stays explicit",
  "reports.crossAppBanner.body":
    "Tenant reports can connect to operational reporting or platform governance; per Q-X03, cross-app deep links open in a new tab.",
  "reports.crossAppBanner.openOps": "Open Ops reporting",
  "reports.crossAppBanner.openPlatformAudit": "Open platform audit",
  "reports.crossAppBanner.tenantAudit": "Tenant audit",
  "reports.kpi.jobs": "Jobs",
  "reports.kpi.jobsSub": "Report job history",
  "reports.kpi.active": "Queued / running",
  "reports.kpi.activeSub": "Backend is producing files",
  "reports.kpi.ready": "Ready",
  "reports.kpi.readySub": "Signed download still valid",
  "reports.kpi.failedExpired": "Failed / expired",
  "reports.kpi.failedExpiredSub": "Needs rerun or regeneration",
  "reports.queue.title": "Report queue",
  "reports.queue.subtitle":
    "Type, status, period, file TTL, and manual retry all follow the contract.",
  "reports.filter.type": "Type filter",
  "reports.filter.status": "Status filter",
  "reports.filter.period": "Period filter",
  "reports.filter.periodHint": "Matches the period embedded in job parameters.",
  "reports.filter.allTypes": "All types",
  "reports.filter.clear": "Clear filters",
  "reports.create.title": "Create report job",
  "reports.create.subtitle":
    "Type, period, and scope parameters are sent straight to the backend queue.",
  "reports.create.jobType": "Job type",
  "reports.create.format": "Format",
  "reports.create.period": "Period",
  "reports.create.periodHint": "Monthly reports usually use YYYY-MM.",
  "reports.create.costCenter": "Cost center",
  "reports.create.costCenterHint":
    "Optional scope refinement, e.g. CC-FIN-001.",
  "reports.create.tripMonthHint":
    "Use YYYY-MM in Taipei time. Trips without a reservation use the order creation date.",
  "reports.create.passengerId": "Passenger ID",
  "reports.create.passengerIdHint":
    "Optional. Enter the ID from this tenant’s passenger directory.",
  "reports.create.passenger": "Passenger",
  "reports.create.passengerHint":
    "Optional passenger drill-down for scoped export.",
  "reports.create.submit": "Queue report",
  "reports.create.submitting": "Submitting...",
  "reports.create.refreshList": "Refresh list",
  "reports.override.title": "Status overrides",
  "reports.override.subtitle":
    "Manual QA shortcuts for the six shared EmptyReason variants.",
  "reports.override.liveData": "Live data",
  "reports.deepLinks.title": "Cross-app deep links",
  "reports.deepLinks.subtitle":
    "Reports can route to file download, tenant audit, or external operational follow-up.",
  "reports.deepLinks.auditReceipt":
    "View the audit receipt for tenant-side report actions",
  "reports.deepLinks.open": "Open",
  "reports.deepLinks.originUnavailable":
    "This deployment has no origin configured for that app, so the deep link cannot be opened.",

  // ── rules (i18n-fullsweep 20260614) ──
  "rules.header.eyebrow": "Approval & quota",
  "rules.header.title": "Approval rules and quota policy",
  "rules.header.subtitle":
    "Centralize tenant approval logic, dry-run evaluations, and monthly quota enforcement.",
  "rules.meta.rules": "Rules",
  "rules.meta.active": "Active",
  "rules.meta.pendingApprovals": "Pending approvals",
  "rules.page.error.loadRules": "Unable to load tenant approval rules.",
  "rules.page.error.loadQuotaSummary": "Unable to load tenant quota summary.",
  "rules.page.error.loadApprovalRequests":
    "Unable to load pending approval requests.",
  "rules.page.error.loadLedgerEntries":
    "Unable to load tenant quota ledger entries.",
  "rules.error.partialLoadTitle": "Some rules data could not be loaded",
  "rules.error.partialLoadDescription":
    "The page still renders available rule and quota data. Review the errors below before making changes.",
  "rules.banner.refreshTitle": "Read model refresh",
  "rules.banner.refreshDescription":
    "Refresh tier: {refreshTier}. Snapshot generated at {generatedAt}.",
  "rules.banner.contractTitle": "Rules contract",
  "rules.banner.contractDescription":
    "This lane writes tenant approval rules, approver plans, and quota policy through contract-backed commands only.",
  "rules.banner.linksTitle": "Cross-lane links",
  "rules.banner.linksDescription":
    "Use cost centers, users, and audit to validate who can approve and how quota changes propagate downstream.",
  "rules.kpi.rules": "Rules in scope",
  "rules.kpi.rulesDetail": "Total approval rules loaded for this tenant.",
  "rules.kpi.remainingQuota": "Remaining quota",
  "rules.kpi.remainingQuotaDetail":
    "Percent remaining in the current monthly quota window.",
  "rules.kpi.pending": "Pending approvals",
  "rules.kpi.pendingDetail":
    "Approval requests currently waiting on approvers.",
  "rules.kpi.ledger": "Ledger entries",
  "rules.kpi.ledgerDetail":
    "Recent quota ledger activity rendered from the backend read model.",
  "rules.list.title": "Rule precedence",
  "rules.list.subtitle":
    "Priority order, match conditions, approval action, and effective window.",
  "rules.list.summary": "{count} rules loaded in priority order.",
  "rules.list.column.priority": "Priority",
  "rules.list.column.rule": "Rule",
  "rules.list.column.conditions": "Conditions",
  "rules.list.column.action": "Action",
  "rules.list.column.approvers": "Approvers",
  "rules.list.column.status": "Status",
  "rules.list.column.updatedAt": "Updated",
  "rules.list.column.focus": "Focus",
  "rules.list.window.until": "Effective until {value}",
  "rules.list.window.from": "Effective from {value}",
  "rules.list.window.none": "No effective window override.",
  "rules.list.timeout.override": "{hours}h override",
  "rules.list.timeout.default": "Use default approval timeout.",
  "rules.editor.title": "Rule editor",
  "rules.editor.subtitle":
    "Create, edit, reorder, or disable approval rules without leaving the tenant lane.",
  "rules.editor.summaryEditing": "Editing {name}.",
  "rules.editor.summaryCreating": "Creating a new rule. Actions are {state}.",
  "rules.form.ruleName": "Rule name",
  "rules.form.ruleNamePlaceholder":
    "High-value airport trip requires finance approval",
  "rules.form.priority": "Priority",
  "rules.form.priorityHint":
    "Use increments of {step} so future inserts do not require a full reorder.",
  "rules.form.action": "Rule action",
  "rules.form.active": "Active flag",
  "rules.form.activeEnabled": "Rule is active and can match new evaluations.",
  "rules.form.activePaused": "Rule is paused and kept only for reference.",
  "rules.form.description": "Description",
  "rules.form.descriptionPlaceholder":
    "Explain the business intent for this rule and who owns future updates.",
  "rules.form.effectiveFrom": "Effective from",
  "rules.form.effectiveFromPlaceholder": "2026-06-01T00:00:00+08:00",
  "rules.form.effectiveUntil": "Effective until",
  "rules.form.effectiveUntilPlaceholder": "2026-06-30T23:59:59+08:00",
  "rules.form.disabledReason": "Disabled reason",
  "rules.form.disabledReasonPlaceholder":
    "Replaced by Q3 travel policy after finance sign-off",
  "rules.form.timeoutHoursOverride": "Approval timeout override (hours)",
  "rules.form.timeoutHoursOverridePlaceholder": "24",
  "rules.conditions.title": "Conditions",
  "rules.conditions.hint":
    "Each condition is evaluated against the booking and quota snapshot before rule action is applied.",
  "rules.conditions.field": "Condition {index}",
  "rules.conditions.operator": "Operator",
  "rules.conditions.valueKind": "Value type",
  "rules.conditions.value": "Value",
  "rules.conditions.placeholder.list": "vip, airport, night_shift",
  "rules.conditions.placeholder.boolean": "true or false",
  "rules.conditions.placeholder.default": "Enter a comparison value",
  "rules.approvalPlan.title": "Approval plan",
  "rules.approvalPlan.hint":
    "Require approval rules must declare who approves, how the chain executes, and what happens on timeout.",
  "rules.approvalPlan.mode": "Approval mode",
  "rules.approvalPlan.fallbackPolicy": "Fallback policy",
  "rules.approvalPlan.approver": "Approver {index}",
  "rules.approvalPlan.userId": "User id",
  "rules.approvalPlan.userIdPlaceholder": "tenant-demo-admin",
  "rules.approvalPlan.roleCode": "Role code",
  "rules.approvalPlan.roleCodePlaceholder": "tenant_finance_admin",
  "rules.approvalPlan.costCenter": "Cost center",
  "rules.approvalPlan.costCenterPlaceholder": "CC-FIN",
  "rules.approvalPlan.displayName": "Display name",
  "rules.approvalPlan.displayNamePlaceholder":
    "Optional friendly label for the approver card",
  "rules.dryRun.title": "Dry-run evaluation",
  "rules.dryRun.subtitle":
    "Preview how the current rules and quota policy evaluate a booking snapshot.",
  "rules.dryRun.summary":
    "Run the same approval evaluation flow the backend uses before a booking enters approval.",
  "rules.dryRun.reservationWindowStart": "Reservation window start",
  "rules.dryRun.reservationWindowStartExample": "2026-06-01T09:30:00+08:00",
  "rules.dryRun.reservationWindowStartPlaceholder": "2026-06-01T09:30:00+08:00",
  "rules.dryRun.amountMinor": "Amount minor",
  "rules.dryRun.amountMinorExample": "180000",
  "rules.dryRun.amountMinorPlaceholder": "180000",
  "rules.dryRun.currency": "Currency",
  "rules.dryRun.currencyPlaceholder": "TWD",
  "rules.dryRun.costCenter": "Cost center",
  "rules.dryRun.costCenterPlaceholder": "CC-FIN",
  "rules.dryRun.passengerRole": "Passenger role",
  "rules.dryRun.passengerRoleExample": "employee",
  "rules.dryRun.passengerRolePlaceholder": "employee",
  "rules.dryRun.passengerId": "Passenger id",
  "rules.dryRun.passengerIdExample": "passenger-demo-001",
  "rules.dryRun.passengerIdPlaceholder": "passenger-demo-001",
  "rules.dryRun.dispatchSubtype": "Dispatch subtype",
  "rules.dryRun.dispatchSubtypeExample": "enterprise_dispatch",
  "rules.dryRun.dispatchSubtypePlaceholder": "enterprise_dispatch",
  "rules.dryRun.vehiclePreference": "Vehicle preference",
  "rules.dryRun.vehiclePreferenceExample": "standard_taxi",
  "rules.dryRun.vehiclePreferencePlaceholder": "standard_taxi",
  "rules.dryRun.direction": "Direction",
  "rules.dryRun.directionExample": "pickup",
  "rules.dryRun.directionPlaceholder": "pickup",
  "rules.dryRun.flightNoPresent": "Flight number present",
  "rules.dryRun.flightNo": "Flight number",
  "rules.dryRun.flightNoPlaceholder": "CI201",
  "rules.evaluation.decision": "Decision",
  "rules.evaluation.matchedRules": "Matched rules",
  "rules.evaluation.approvalRequired": "Approval required",
  "rules.evaluation.blocked": "Blocked",
  "rules.evaluation.warnings": "Warnings",
  "rules.evaluation.evaluatedAt": "Evaluated at",
  "rules.evaluation.matchedTitle": "Matched rules",
  "rules.evaluation.matchedSubtitle":
    "These rules matched the input snapshot in precedence order.",
  "rules.evaluation.priority": "Priority {value}",
  "rules.evaluation.emptyMatchedTitle": "No rules matched",
  "rules.evaluation.emptyMatchedDescription":
    "This input would fall through to quota policy and default approval behavior.",
  "rules.evaluation.planTitle": "Evaluation plan",
  "rules.evaluation.planSubtitle":
    "Quota impact, approval chain, timeout, and fallback policy.",
  "rules.evaluation.quotaImpact": "{scope} {dimension}: trigger {trigger}",
  "rules.evaluation.timeout": "Timeout",
  "rules.evaluation.noApprovalPlan":
    "This evaluation did not produce an approval plan.",
  "rules.emptyPreview.title": "Empty-state preview",
  "rules.emptyPreview.subtitle":
    "Use these links to inspect each empty-state contract without mutating data.",
  "rules.quota.title": "Quota policy",
  "rules.quota.subtitle":
    "Monthly tenant quota limit, remaining balance, and enforcement mode.",
  "rules.quota.period": "Period",
  "rules.quota.bookingCountLimit": "Booking count limit",
  "rules.quota.amountMinorLimit": "Amount minor limit",
  "rules.quota.enforcementMode": "Enforcement mode",
  "rules.quota.remainingCount": "Remaining bookings",
  "rules.quota.remainingAmount": "Remaining amount minor",
  "rules.quota.remainingPercent": "Remaining percent",
  "rules.quota.refreshedAt": "Refreshed at",
  "rules.quota.bookingCountLimitInput": "Booking count limit",
  "rules.quota.bookingCountLimitPlaceholder": "12",
  "rules.quota.amountMinorLimitInput": "Amount minor limit",
  "rules.quota.amountMinorLimitPlaceholder": "500000",
  "rules.quota.currencyPlaceholder": "TWD",
  "rules.quota.emptyTitle": "Quota summary unavailable",
  "rules.quota.emptyDescription":
    "Quota summary has not been provisioned or could not be loaded for this tenant.",
  "rules.pendingQueue.title": "Pending approval queue",
  "rules.pendingQueue.subtitle":
    "Recent approval requests that are still waiting on tenant approvers.",
  "rules.pendingQueue.ruleDue": "{count} rules matched. Timeout at {dueAt}.",
  "rules.pendingQueue.emptyTitle": "No pending approvals",
  "rules.pendingQueue.emptyDescription":
    "There are no approval requests waiting on approvers right now.",
  "rules.ledger.title": "Quota ledger",
  "rules.ledger.subtitle":
    "Recent quota reserve, release, consume, and adjustment entries.",
  "rules.ledger.column.booking": "Booking",
  "rules.ledger.column.dimension": "Dimension",
  "rules.ledger.column.type": "Type",
  "rules.ledger.column.amount": "Amount",
  "rules.ledger.column.createdAt": "Created",
  "rules.ledger.emptyTitle": "No ledger entries",
  "rules.ledger.emptyDescription":
    "Quota ledger activity will appear here after evaluations reserve or consume quota.",
  "rules.link.costCenters": "Open cost centers",
  "rules.link.users": "Open users",
  "rules.link.auditTrail": "Open audit trail",
  "rules.empty.noData.title": "No approval rules yet",
  "rules.empty.noData.description":
    "Create the first rule or quota policy to start gating bookings in the tenant lane.",
  "rules.empty.notProvisioned.title": "Rules workspace is not provisioned",
  "rules.empty.notProvisioned.description":
    "Tenant governance has not provisioned approval rules and quota policy for this workspace yet.",
  "rules.empty.fetchFailed.title": "Rules data failed to load",
  "rules.empty.fetchFailed.description":
    "The backend read model could not be loaded. Retry after upstream services recover.",
  "rules.empty.permissionDenied.title": "Access denied",
  "rules.empty.permissionDenied.description":
    "Your current role cannot inspect or change approval rules for this tenant.",
  "rules.empty.externalUnavailable.title": "Dependent service unavailable",
  "rules.empty.externalUnavailable.description":
    "A downstream dependency required for approval rules is currently unavailable.",
  "rules.empty.filteredEmpty.title": "No rules match the current filter",
  "rules.empty.filteredEmpty.description":
    "Adjust the current filter or empty-state preview to inspect other scenarios.",
  "rules.state.active": "Active",
  "rules.state.paused": "Paused",
  "rules.state.enabled": "enabled",
  "rules.state.disabled": "disabled",
  "rules.action.newRule": "New rule",
  "rules.action.dryRun": "Dry run",
  "rules.action.edit": "Edit",
  "rules.action.selected": "Selected",
  "rules.action.remove": "Remove",
  "rules.action.addCondition": "Add condition",
  "rules.action.addApprover": "Add approver",
  "rules.action.saveRule": "Save rule",
  "rules.action.createRule": "Create rule",
  "rules.action.moveEarlier": "Move earlier",
  "rules.action.moveLater": "Move later",
  "rules.action.disableSelected": "Disable selected",
  "rules.action.evaluateRules": "Evaluate rules",
  "rules.action.openBooking": "Open booking",
  "rules.action.saveQuotaPolicy": "Save quota policy",
  "rules.action.error.integerRequired": "{field} must be an integer.",
  "rules.action.error.timestampTimezoneRequired":
    "{field} must include an explicit timezone offset.",
  "rules.action.error.timestampInvalid": "{field} is not a valid timestamp.",
  "rules.action.error.requiredField": "{field} is required.",
  "rules.action.error.jsonInvalid": "{field} must be valid JSON.",
  "rules.action.error.unsupportedApprovalAction":
    "Unsupported rule action: {value}.",
  "rules.action.error.unsupportedApprovalMode":
    "Unsupported approval mode: {value}.",
  "rules.action.error.unsupportedConditionField":
    "Unsupported condition field: {value}.",
  "rules.action.error.unsupportedConditionOperator":
    "Unsupported condition operator: {value}.",
  "rules.action.error.unsupportedApproverKind":
    "Unsupported approver kind: {value}.",
  "rules.action.error.unsupportedFallbackPolicy":
    "Unsupported fallback policy: {value}.",
  "rules.action.error.unsupportedQuotaEnforcementMode":
    "Unsupported quota enforcement mode: {value}.",
  "rules.action.error.conditionValueRequired":
    "Each condition must include a comparison value.",
  "rules.action.error.conditionNumberInvalid":
    "Condition value must be numeric: {value}.",
  "rules.action.error.conditionBooleanInvalid":
    "Boolean conditions accept only true or false.",
  "rules.action.error.conditionRequired": "At least one condition is required.",
  "rules.action.error.ruleNameRequired": "Rule name is required.",
  "rules.action.error.priorityRequired": "Priority is required.",
  "rules.action.error.ruleActionRequired": "Rule action is required.",
  "rules.action.error.approverRequired":
    "Require approval rules must include at least one approver.",
  "rules.action.error.ruleSaveTitle": "Could not save rule",
  "rules.action.error.ruleSaveDescription":
    "Review the rule payload and try again.",
  "rules.action.error.ruleSelectionRequired":
    "Select a rule before disabling it.",
  "rules.action.error.disabledReasonRequired":
    "Provide a disabled reason before pausing a rule.",
  "rules.action.error.ruleDisableTitle": "Could not disable rule",
  "rules.action.error.ruleDisableDescription":
    "Review the selected rule and disabled reason, then retry.",
  "rules.action.error.orderedRuleIdsRequired": "Ordered rule ids are required.",
  "rules.action.error.ruleOrderUpdateTitle": "Could not reorder rules",
  "rules.action.error.ruleOrderUpdateDescription":
    "Retry after refreshing the current rule list.",
  "rules.action.error.quotaCurrencyRequired": "Currency is required.",
  "rules.action.error.quotaEnforcementModeRequired":
    "Quota enforcement mode is required.",
  "rules.action.error.quotaPolicyUpdateTitle": "Could not save quota policy",
  "rules.action.error.quotaPolicyUpdateDescription":
    "Review the quota values and enforcement mode, then retry.",
  "rules.action.error.dryRunStartRequired":
    "Reservation window start is required for dry-run evaluation.",
  "rules.action.error.dryRunTitle": "Could not evaluate rules",
  "rules.action.error.dryRunDescription":
    "Review the dry-run snapshot fields and try again.",
  "rules.action.success.ruleUpdatedTitle": "Rule updated",
  "rules.action.success.ruleCreatedTitle": "Rule created",
  "rules.action.success.ruleSavedDescription":
    "{ruleName} has been saved and the rules lane will refresh.",
  "rules.action.success.ruleDisabledTitle": "Rule disabled",
  "rules.action.success.ruleDisabledDescription":
    "{ruleName} has been disabled and removed from active evaluations.",
  "rules.action.success.ruleOrderUpdatedTitle": "Rule order updated",
  "rules.action.success.ruleOrderUpdatedDescription":
    "The new rule precedence has been saved.",
  "rules.action.success.quotaPolicyUpdatedTitle": "Quota policy updated",
  "rules.action.success.quotaPolicyUpdatedDescription":
    "Monthly quota policy has been saved.",
  "rules.action.success.dryRunCompletedTitle": "Dry-run evaluation completed",
  "rules.action.success.dryRunCompletedDescription":
    "Decision: {decision}. Review matched rules and quota impact below.",
  "rules.value.noApprovalChain": "No approval chain",
  "rules.value.unlimited": "Unlimited",
  "rules.value.unknown": "Unknown",
  "rules.value.true": "True",
  "rules.value.false": "False",
  "rules.value.yes": "Yes",
  "rules.value.no": "No",
  "rules.value.none": "None",
  "rules.value.joinPlus": "+",
  "rules.condition.summary": "{field} {operator} {value}",
  "rules.condition.and": "and",
  "rules.approver.kindWithValue": "{kind}: {value}",
  "rules.enum.action.allow": "Allow",
  "rules.enum.action.warn": "Warn",
  "rules.enum.action.flag_manual_review": "Flag manual review",
  "rules.enum.action.require_approval": "Require approval",
  "rules.enum.action.block": "Block",
  "rules.enum.approvalMode.any_of": "Any approver can approve",
  "rules.enum.approvalMode.all_of_parallel": "All approvers in parallel",
  "rules.enum.approvalMode.ordered_chain": "Ordered chain",
  "rules.enum.conditionField.booking.amount_minor": "Booking amount minor",
  "rules.enum.conditionField.booking.business_dispatch_subtype":
    "Dispatch subtype",
  "rules.enum.conditionField.booking.vehicle_preference": "Vehicle preference",
  "rules.enum.conditionField.booking.direction": "Direction",
  "rules.enum.conditionField.booking.flight_no_present":
    "Flight number present",
  "rules.enum.conditionField.booking.reservation_window_start":
    "Reservation window start",
  "rules.enum.conditionField.booking.passenger.role": "Passenger role",
  "rules.enum.conditionField.booking.passenger.id": "Passenger id",
  "rules.enum.conditionField.cost_center.code": "Cost center code",
  "rules.enum.conditionField.cost_center.monthly_quota_remaining_amount_minor":
    "Cost center remaining amount minor",
  "rules.enum.conditionField.cost_center.monthly_quota_remaining_percent":
    "Cost center remaining percent",
  "rules.enum.conditionField.tenant.monthly_quota_remaining_amount_minor":
    "Tenant remaining amount minor",
  "rules.enum.conditionField.tenant.monthly_quota_remaining_percent":
    "Tenant remaining percent",
  "rules.enum.operator.eq": "=",
  "rules.enum.operator.neq": "!=",
  "rules.enum.operator.gt": ">",
  "rules.enum.operator.gte": ">=",
  "rules.enum.operator.lt": "<",
  "rules.enum.operator.lte": "<=",
  "rules.enum.operator.in": "in",
  "rules.enum.operator.not_in": "not in",
  "rules.enum.operator.exists": "exists",
  "rules.enum.operator.equals": "=",
  "rules.enum.operator.not_equals": "!=",
  "rules.enum.operator.greater_than": ">",
  "rules.enum.operator.greater_than_or_equal": ">=",
  "rules.enum.operator.less_than": "<",
  "rules.enum.operator.less_than_or_equal": "<=",
  "rules.enum.valueKind.text": "Text",
  "rules.enum.valueKind.number": "Number",
  "rules.enum.valueKind.boolean": "Boolean",
  "rules.enum.valueKind.list": "List",
  "rules.enum.principalKind.tenant_user": "Tenant user",
  "rules.enum.principalKind.tenant_role": "Tenant role",
  "rules.enum.principalKind.cost_center_owner": "Cost center owner",
  "rules.enum.principalKind.tenant_finance_admin": "Tenant finance admin",
  "rules.enum.principalKind.tenant_admin": "Tenant admin",
  "rules.enum.principalKind.user": "User",
  "rules.enum.principalKind.role": "Role",
  "rules.enum.fallbackPolicy.auto_reject": "Auto reject",
  "rules.enum.fallbackPolicy.escalate_to_tenant_admin":
    "Escalate to tenant admin",
  "rules.enum.fallbackPolicy.manual_ops_review": "Manual ops review",
  "rules.enum.decision.allow": "Allow",
  "rules.enum.decision.warn": "Warn",
  "rules.enum.decision.require_approval": "Require approval",
  "rules.enum.decision.block": "Block",
  "rules.enum.decision.manual_review": "Manual review",
  "rules.enum.decision.unknown": "Unknown",
  "rules.enum.emptyReason.no_data": "No data",
  "rules.enum.emptyReason.not_provisioned": "Not provisioned",
  "rules.enum.emptyReason.fetch_failed": "Fetch failed",
  "rules.enum.emptyReason.permission_denied": "Permission denied",
  "rules.enum.emptyReason.external_unavailable": "External unavailable",
  "rules.enum.emptyReason.filtered_empty": "Filtered empty",
  "rules.enum.enforcementMode.warn_only": "Warn only",
  "rules.enum.enforcementMode.require_approval": "Require approval",
  "rules.enum.enforcementMode.hard_block": "Hard block",
  "rules.enum.ledgerDimension.booking_count": "Booking count",
  "rules.enum.ledgerDimension.amount_minor": "Amount minor",
  "rules.enum.ledgerEntryType.reserve": "Reserve",
  "rules.enum.ledgerEntryType.release": "Release",
  "rules.enum.ledgerEntryType.consume": "Consume",
  "rules.enum.ledgerEntryType.adjust": "Adjust",
  "rules.enum.quotaTrigger.none": "No trigger",
  "rules.enum.quotaTrigger.warn": "Warn",
  "rules.enum.quotaTrigger.approval": "Require approval",
  "rules.enum.quotaTrigger.block": "Block",
  "rules.enum.requestStatus.pending": "Pending",
  "rules.enum.requestStatus.approved": "Approved",
  "rules.enum.requestStatus.rejected": "Rejected",
  "rules.enum.requestStatus.cancelled_by_re_evaluation":
    "Cancelled by re-evaluation",
  "rules.enum.requestStatus.timeout_escalated": "Timeout escalated",

  // ── sla (i18n-fullsweep 20260614) ──
  "sla.error.requestFailedTitle": "Failed to request SLA profile",
  "sla.error.unknown": "Unknown error",
  "sla.empty.noData.title": "No SLA data yet",
  "sla.empty.noData.body":
    "This tenant has not written any SLA thresholds yet. Create the initial wait, arrival, and completion minute thresholds first.",
  "sla.empty.notProvisioned.title": "SLA profile is not provisioned",
  "sla.empty.notProvisioned.body":
    "This tenant does not have an SLA profile yet. After the initial setup, integration governance will mark SLA as ready.",
  "sla.empty.fetchFailed.title": "Failed to load SLA profile",
  "sla.empty.fetchFailed.body":
    "The SLA profile is currently unavailable. If refresh still fails, inspect the audit or integration governance lane for the request trail.",
  "sla.empty.permissionDenied.title": "No permission to change SLA",
  "sla.empty.permissionDenied.body":
    "Only tenant admins can maintain the SLA profile. If you are in a read-only role, contact a tenant administrator to update it.",
  "sla.empty.externalUnavailable.title":
    "SLA dependency is temporarily unavailable",
  "sla.empty.externalUnavailable.body":
    "The SLA profile is currently unavailable because an external compute or sync dependency is affected. Retry later and watch platform notices.",
  "sla.empty.filteredEmpty.title": "No results match the current filters",
  "sla.empty.filteredEmpty.body":
    "No SLA profile is available for the current view conditions. Clear the external filters or reopen this page from integration readiness.",
  "sla.empty.messageCode": "messageCode",
  "sla.empty.recommendedAction": "recommended action",
  "sla.empty.transportTone": "transport_error",
  "sla.empty.transportTitle": "SLA view is temporarily unavailable",
  "sla.empty.transportBody":
    "This is a transport or request failure, not one of the six EmptyReason states in Q-X15. Refresh the page or trace it from integration governance and audit.",
  "sla.empty.transportError": "error",
  "sla.action.missingData": "No data",
  "sla.action.update": "Save settings",
  "sla.action.recalculate": "Recalculate existing bookings",
  "sla.action.available": "{action} is available now",
  "sla.action.unavailable": "{action} is currently unavailable: {reason}",
  "sla.summary.updatedAt": "updatedAt",
  "sla.summary.updatedBy": "updatedBy",
  "sla.summary.profileState": "profile state",
  "sla.summary.profileConfigured": "configured",
  "sla.summary.recalculationState": "recalculation state",
  "sla.summary.lastRecalculation": "last recalculation",
  "sla.summary.idle": "idle",
  "sla.summary.refreshTier": "refresh tier",
  "sla.refresh.urgent": "Live push with 5s fallback polling",
  "sla.refresh.fast": "3s auto refresh",
  "sla.refresh.dispatch": "5s auto refresh",
  "sla.refresh.medium": "15s auto refresh",
  "sla.refresh.mediumSlow": "30s auto refresh",
  "sla.refresh.slow": "30s auto refresh",
  "sla.refresh.manual": "Manual refresh",
  "sla.validation.required": "{field} cannot be blank.",
  "sla.validation.integer":
    "{field} must be an integer number of minutes greater than or equal to 0.",
  "sla.modal.update.title": "Confirm SLA profile update",
  "sla.modal.update.body":
    "Threshold changes affect new bookings and SLA events computed afterward. After confirmation, the change is written to the audit trail.",
  "sla.modal.update.confirm": "Confirm save",
  "sla.modal.recalculate.title": "Confirm recalculation of existing bookings",
  "sla.modal.recalculate.body":
    "This action sends an SLA recalculation request for existing bookings. The receipt returns accepted or completed status and can be traced in audit.",
  "sla.modal.recalculate.confirm": "Confirm recalculation",
  "sla.modal.default.title": "Confirm action",
  "sla.modal.default.body": "This action leaves an audit trail.",
  "sla.modal.default.confirm": "Confirm",
  "sla.recalculation.queued": "queued",
  "sla.recalculation.completed": "completed",
  "sla.recalculation.failed": "failed",
  "sla.recalculation.history": "history",
  "sla.error.reasonRequiredUpdate":
    "A change reason is required before updating the SLA profile.",
  "sla.error.reasonRequiredRecalculate":
    "An operation reason is required before recalculating existing bookings.",
  "sla.error.updateFailed": "SLA update failed.",
  "sla.error.recalculateFailed": "SLA recalculation request failed.",
  "sla.header.title": "SLA Profile",
  "sla.header.subtitle":
    "wait, arrival, and completion thresholds in minutes (Q-TEN07)",
  "sla.header.refresh": "Refresh",
  "sla.header.refreshTier": "refresh tier",
  "sla.header.freshness": "freshness",
  "sla.banner.actionError": "Action failed",
  "sla.receipt.title": "Action receipt",
  "sla.receipt.statusTitle": "status: {status}",
  "sla.receipt.status": "status",
  "sla.receipt.action": "action",
  "sla.receipt.actionId": "actionId",
  "sla.receipt.auditId": "auditId",
  "sla.receipt.resource": "resource",
  "sla.receipt.viewAudit": "View audit",
  "sla.receipt.auditMissing":
    "This receipt does not include a usable audit deep link. auditId: {auditId}",
  "sla.banner.recalculationQueuedTitle":
    "Existing-booking SLA recalculation is queued",
  "sla.banner.recalculationHistoryTitle":
    "Most recent existing-booking recalculation request",
  "sla.banner.recalculationQueuedBody":
    "This recalculation request has been accepted. auditId={auditId}. Existing bookings retain their creation-time snapshot until background recalculation finishes.",
  "sla.banner.recalculationHistoryBody":
    "The most recent recalculation request was sent at {time}. Existing bookings retain their creation-time snapshot until that recalculation applies the new SLA profile.",
  "sla.banner.refreshTitle": "Refresh cadence: {code} / {label}",
  "sla.banner.refreshBody":
    "source={source} | generatedAt={generatedAt} | staleAfterMs={staleAfterMs}{nextResync}",
  "sla.banner.refreshNextResync": " | next resync {time}",
  "sla.banner.unsupportedEmptyTitle": "Unsupported empty state reason",
  "sla.banner.unsupportedEmptyBody":
    "The backend returned driver_not_eligible for a tenant SLA route. This page only accepts the six tenant-console empty reasons from Q-X15 and Q-TEN02.",
  "sla.card.thresholds.title":
    "Current thresholds: waitThresholdMin / arrivalThresholdMin / completionThresholdMin",
  "sla.card.thresholds.bannerTitle": "Change impact: Q-TEN07",
  "sla.card.thresholds.bannerBody":
    "Threshold changes affect new bookings and newly computed SLA events. Existing bookings keep the SLA profile snapshot taken at creation unless an admin explicitly recalculates them.",
  "sla.field.wait.label": "waitThresholdMin / wait threshold",
  "sla.field.wait.hint": "Mark a wait violation after this many minutes.",
  "sla.field.arrival.label": "arrivalThresholdMin / arrival threshold",
  "sla.field.arrival.hint": "Maximum gap between ETA and actual arrival.",
  "sla.field.completion.label": "completionThresholdMin / completion threshold",
  "sla.field.completion.hint":
    "Maximum gap between estimated and actual travel time.",
  "sla.field.unit": "unit",
  "sla.field.minutes": "minutes",
  "sla.field.placeholder": "minutes",
  "sla.footer.actionsAvailable":
    "CTA visibility is driven by availableActions. Higher-risk actions collect a reason in the confirmation dialog, then refresh this page and related deep links.",
  "sla.footer.noActions":
    "The API did not return any actionable SLA operations at the moment.",
  "sla.footer.nextAction": "emptyState.nextAction",
  "sla.button.recalculateDisabled": "Recalculate existing bookings: {reason}",
  "sla.button.updateDisabled": "Save settings: {reason}",
  "sla.card.attainment.title": "Impact: prior-month SLA attainment",
  "sla.card.attainment.body":
    "The design keeps the SLA attainment slot on the right card. The current contract only returns profile, refresh, and recalculation metadata, so this area shows returned fields only and does not estimate attainment.",
  "sla.card.attainment.provenance": "provenance",
  "sla.card.attainment.recalculationState": "recalculation state",
  "sla.card.attainment.crossAppLinks": "cross-app links",
  "sla.card.followUp.title": "Deep links and follow-up",
  "sla.card.followUp.body":
    "All deep links below use the SLA view resourceLinks metadata directly. The client does not compose extra routes.",
  "sla.modal.risk": "{risk} risk",
  "sla.modal.reasonLabel": "Operation reason",
  "sla.modal.reasonHint":
    "This field is required and is written to the audit trail after submission.",
  "sla.modal.reasonPlaceholder":
    "Explain the reason for this threshold change or recalculation.",
  "sla.modal.cancel": "Cancel",

  // ── audit (i18n-fullsweep 20260614) ──
  "audit.actor.tenant": "tenant",
  "audit.actor.ops": "ops",
  "audit.actor.platform": "platform",
  "audit.actor.partner": "partner",
  "audit.actor.system": "system",
  "audit.actor.masked": "masked",
  "audit.actor.systemName": "system",
  "audit.link.bookings": "View tenant bookings",
  "audit.link.invoices": "View invoices",
  "audit.link.costCenters": "View cost centers",
  "audit.link.users": "View users and roles",
  "audit.link.passengers": "View passenger directory",
  "audit.link.addresses": "View address context in Tenant Console",
  "audit.link.rules": "View approval rules and requests",
  "audit.link.costCenterQuota": "View cost centers and quotas",
  "audit.link.settings": "View tenant settings",
  "audit.link.apiKeys": "View API keys",
  "audit.link.webhooks": "View Webhook status",
  "audit.link.partner": "View Partner Booking settings",
  "audit.link.reportJob": "View report job details",
  "audit.link.tenantConsole": "View in Tenant Console",
  "audit.link.opsConsole": "Open in Ops Console",
  "audit.link.platformAdminOpen": "Open in Platform Admin",
  "audit.link.platformAdminAudit": "View audit in Platform Admin",
  "audit.detail.expand": "Expand",
  "audit.detail.audit": "audit",
  "audit.detail.old": "old",
  "audit.detail.new": "new",
  "audit.detail.link": "link",
  "audit.detail.noResource": "No navigable resource details",
  "audit.pageAction.filter.label": "Filter",
  "audit.pageAction.filter.helper":
    "Narrow results by actor, module, action, and time range.",
  "audit.pageAction.refresh.label": "Refresh",
  "audit.pageAction.refresh.helper": "T6 manual tier without auto polling.",
  "audit.pageAction.export.label": "Export",
  "audit.pageAction.export.helper":
    "Export the current filtered result set for the signed artifact workflow.",
  "audit.pageAction.default.helper":
    "Visibility and disabled state are controlled by availableActions.",
  "audit.empty.notProvisioned.title": "Tenant audit view is not provisioned",
  "audit.empty.notProvisioned.body":
    "This tenant's evidence lane is not fully provisioned yet. Tenant admins and finance users will see the append-only audit ledger after governance setup completes.",
  "audit.empty.permissionDenied.title":
    "The current identity does not have audit read access",
  "audit.empty.permissionDenied.body":
    "This page is only available to roles with tenant-scoped audit visibility. If this is unexpected, have a tenant admin verify role and scope settings.",
  "audit.empty.externalUnavailable.title":
    "External evidence sources are temporarily unavailable",
  "audit.empty.externalUnavailable.body":
    "The current channel could not fetch complete cross-actor evidence. This state does not pretend to be empty data; refresh manually after the upstream recovers.",
  "audit.empty.fetchFailed.title": "Failed to load audit data",
  "audit.empty.fetchFailed.body":
    "The backend response failed, and the page does not fill the gap with mock data. Retry later or verify the API and auth bootstrap.",
  "audit.empty.filteredEmpty.title": "No records match the current filters",
  "audit.empty.filteredEmpty.body":
    "Cross-actor audit still exists, but this actor, module, action, and time combination has no matching rows. Clear the filters to return to the full tenant scope.",
  "audit.empty.noData.title": "No audit records yet",
  "audit.empty.noData.body":
    "This tenant has not produced visible state-changing evidence yet. After the first tenant, ops, platform, or system action lands, the append-only ledger appears here.",
  "audit.col.at": "Time",
  "audit.col.actor": "Actor",
  "audit.col.module": "Module",
  "audit.col.action": "Action",
  "audit.col.resource": "Resource",
  "audit.col.request": "Request",
  "audit.col.detail": "Detail",
  "audit.header.title": "Audit: cross-actor",
  "audit.header.subtitle":
    "Immutable, retained for 7 years, including all actor-realm actions on tenant resources (Q-TEN13)",
  "audit.header.export": "Export (signed artifact)",
  "audit.meta.refresh": "T6 manual refresh",
  "audit.meta.visible": "visible {count}",
  "audit.meta.scope": "tenant scope {count}",
  "audit.meta.snapshot": "snapshot {time}",
  "audit.meta.source": "source {source}",
  "audit.meta.manual": "manual",
  "audit.meta.live": "live",
  "audit.banner.visibility.title": "Cross-actor visibility: Q-TEN13",
  "audit.banner.visibility.body":
    "This tenant can see (a) actions by its own users on its own resources, (b) ops actions on booking and complaint resources, (c) platform admin actions that affect tenant settings, and (d) system actions on tenant resources. Sensitive fields are masked by policy.",
  "audit.banner.receiptHitTitle": "Receipt deep link: {auditId}",
  "audit.banner.receiptMissTitle": "Receipt deep link did not match",
  "audit.banner.receiptHitBody":
    "This page accepted the action receipt auditId and focused the ledger on that record.",
  "audit.banner.receiptMissBody":
    "No record with this auditId exists in the current tenant scope. It may belong to another tenant, still be syncing, or the receipt may point to the wrong record.",
  "audit.filters.title": "Filters",
  "audit.filters.subtitle":
    "Investigate tenant-owned evidence by actor, module, action, and time range.",
  "audit.filters.disabled": "disabled",
  "audit.filters.actorLabel": "Actor realm",
  "audit.filters.actorAll": "All actor realms",
  "audit.filters.moduleLabel": "Module",
  "audit.filters.moduleAll": "All modules",
  "audit.filters.actionLabel": "Action",
  "audit.filters.actionAll": "All actions",
  "audit.filters.fromLabel": "From",
  "audit.filters.toLabel": "To",
  "audit.filters.auditIdLabel": "Audit receipt",
  "audit.filters.auditIdHint": "Supports action receipt deep links.",
  "audit.filters.auditIdPlaceholder": "audit_...",
  "audit.filters.apply": "Apply filters",
  "audit.filters.refresh": "Manual refresh",
  "audit.filters.export": "Export filtered results",
  "audit.filters.clear": "Clear filters",
  "audit.filters.loadErrorPrefix": "Audit API read failed",
  "audit.filters.footnote":
    "Tenant-owned resources stay in this app. Ops- and platform-owned evidence opens through deep links in new tabs. The manual tier does not auto poll.",
  "audit.ledger.title": "Append-only ledger",
  "audit.ledger.subtitle":
    "Sorted by time first, correlated request first, with per-record expand and cross-app deep links preserved.",
  "audit.csv.createdAt": "createdAt",
  "audit.csv.auditId": "auditId",
  "audit.csv.actorRealm": "actorRealm",
  "audit.csv.actorType": "actorType",
  "audit.csv.actorId": "actorId",
  "audit.csv.moduleName": "moduleName",
  "audit.csv.actionName": "actionName",
  "audit.csv.resourceType": "resourceType",
  "audit.csv.resourceId": "resourceId",
  "audit.csv.requestId": "requestId",

  // ── invoices (i18n-fullsweep 20260614) ──

  "invoices.title": "Invoices",
  "invoices.subtitle":
    "Invoice history, filters, and backend-published actions",
  "invoices.pageLead":
    "Status and CTAs come from the backend read model. This screen only renders availableActions, EmptyReason, refresh tier, and cross-app deep links without inventing role permissions in the client.",
  "invoices.meta.source": "source {value}",
  "invoices.meta.sourceLive": "live",
  "invoices.meta.sourceCache": "cache",
  "invoices.meta.sourceSandbox": "sandbox",
  "invoices.meta.sourceStatic": "static",
  "invoices.meta.sourceUnknown": "unknown",
  "invoices.meta.visible": "{count} visible",
  "invoices.meta.total": "{count} total",
  "invoices.meta.overdue": "{count} overdue",
  "invoices.meta.expiredArtifacts": "{count} expired artifacts",
  "invoices.summary.visible.label": "Visible invoices",
  "invoices.summary.visible.caption":
    "Current register slice after status, period, and id filters",
  "invoices.summary.overdue.label": "Overdue",
  "invoices.summary.overdue.caption":
    "Urgent states remain distinct from regular issued invoices",
  "invoices.summary.expired.label": "Expired artifacts",
  "invoices.summary.expired.caption":
    "Signed download links may expire while invoice metadata remains",
  "invoices.summary.amount.label": "Visible amount",
  "invoices.summary.amount.caption":
    "Finance users can validate the current slice before opening detail",
  "invoices.error.unknown": "Unknown tenant invoice error.",
  "invoices.error.requestFailed": "Request failed.",
  "invoices.error.billingProfile": "Billing profile: {message}",
  "invoices.error.register": "Invoice register: {message}",
  "invoices.error.degradedTitle": "Invoice read model is degraded",
  "invoices.refresh.staleAfterSeconds": "{count}s",
  "invoices.refresh.staleAfterMinutes": "{count}m",
  "invoices.refresh.staleAfterSuffix": " · stale after {value}",
  "invoices.refresh.badge":
    "{packetTier} · {runtimeTier} · {cadenceLabel}{staleAfter}",
  "invoices.refresh.state.fresh": "Fresh",
  "invoices.refresh.state.stale": "Stale",
  "invoices.refresh.state.degraded": "Degraded",
  "invoices.refresh.state.unknown": "Unknown",
  "invoices.banner.freshnessTitle": "Snapshot freshness warning",
  "invoices.banner.freshnessBody":
    "The current content was generated at {generatedAt}. The refresh tier is {packetTier} / {runtimeTier}{staleAfter}. When data is not fresh, the page must state that clearly instead of pretending it is real time.",
  "invoices.section.list": "Invoice register",
  "invoices.section.listSub":
    "Status, period, and invoice id filters keep overdue and artifact-expired states visible",
  "invoices.filter.search": "Search by invoice id",
  "invoices.filter.searchPlaceholder": "inv_2026_05_001",
  "invoices.filter.status": "Status",
  "invoices.filter.period": "Period",
  "invoices.filter.allPeriods": "All periods",
  "invoices.filter.apply": "Apply filters",
  "invoices.filter.clear": "Clear",
  "invoices.table.invoice": "Invoice",
  "invoices.table.period": "Period",
  "invoices.table.amount": "Amount",
  "invoices.table.status": "Status",
  "invoices.table.due": "Due",
  "invoices.table.issued": "Issued",
  "invoices.table.artifact": "Artifact",
  "invoices.table.actions": "Actions",
  "invoices.artifact.missing": "Missing",
  "invoices.artifact.expired": "Expired",
  "invoices.artifact.ready": "Ready",
  "invoices.artifact.none": "No artifact URL",
  "invoices.artifact.expiresAt": "expiresAt {value}",
  "invoices.empty.notProvisioned.title": "Billing setup is not complete",
  "invoices.empty.notProvisioned.body":
    "The tenant billing profile is not ready yet. Complete the invoice title, tax record, and monthly settlement setup before returning to invoices.",
  "invoices.empty.fetchFailed.title": "Invoice snapshot failed to load",
  "invoices.empty.fetchFailed.body":
    "No trustworthy invoice register was returned for this load. The page keeps context and asks the user to retry instead of implying there is no data.",
  "invoices.empty.permissionDenied.title":
    "This role cannot view invoices right now",
  "invoices.empty.permissionDenied.body":
    "This is not empty data. The backend denied access to tenant invoices for the current role, so role or permission settings need review.",
  "invoices.empty.externalUnavailable.title":
    "External artifact services are temporarily unavailable",
  "invoices.empty.externalUnavailable.body":
    "The invoices route still exists, but signed downloads or related external dependencies cannot return complete results right now.",
  "invoices.empty.filteredEmpty.title": "No invoices match the current filters",
  "invoices.empty.filteredEmpty.body":
    "Keep the status, period, and invoice id search context visible, and provide a clear recovery path so a failed search is not mistaken for missing tenant invoices.",
  "invoices.empty.noData.title": "This tenant does not have invoices yet",
  "invoices.empty.noData.body":
    "The system read succeeded, but no invoice records exist in the tenant scope yet. Users can still return to billing overview or audit to confirm the monthly settlement state.",
  "invoices.empty.messageCode": "messageCode: {value}",
  "invoices.empty.nextAction": "nextAction: {value}",
  "invoices.action.openBillingSetup": "Open billing setup",
  "invoices.action.refreshSnapshot": "Refresh snapshot",
  "invoices.action.reviewAccess": "Review role access",
  "invoices.action.openPlatformAudit": "Open platform audit",
  "invoices.action.clearFilters": "Clear filters",
  "invoices.action.openBilling": "Open billing overview",
  "invoices.action.downloadArtifact": "Download signed artifact",
  "invoices.action.viewDetail": "View detail",
  "invoices.action.platformAudit": "Platform audit",
  "invoices.action.unavailableGeneric": "Unavailable action",
  "invoices.action.disabled": "{label} disabled",
  "invoices.action.unavailable": "{label} unavailable",
  "invoices.action.expired": "{label} expired",
  "invoices.section.selected": "Selected invoice",
  "invoices.section.selectedSub":
    "Until the drawer or dedicated route is split out, keep the required packet detail on the right",
  "invoices.selected.overdue": "Overdue invoice",
  "invoices.selected.overdueBody":
    "This invoice has passed the default payment window and must be called out separately from normal issued status.",
  "invoices.selected.artifactExpired": "Artifact expired",
  "invoices.selected.artifactExpiredBody":
    "The signed download link has expired, but the invoice metadata and governance path still need to remain visible.",
  "invoices.selected.billingTitle": "Billing title",
  "invoices.selected.amount": "Amount",
  "invoices.selected.period": "Period",
  "invoices.selected.periodValue": "{start} to {end}",
  "invoices.selected.issuedAt": "Issued on",
  "invoices.selected.dueDate": "Due date",
  "invoices.selected.artifactUrl": "Artifact URL",
  "invoices.selected.expiresAt": "expiresAt",
  "invoices.selected.availableActions": "Available actions",
  "invoices.selected.picker": "Invoice selector",
  "invoices.selected.viewDetail": "View detail",
  "invoices.section.crossApp": "Cross-app context",
  "invoices.section.crossAppSub": "Deep links and detail ownership",
  "invoices.selected.deepLinks": "Deep links",
  "invoices.selected.lines": "Line items",
  "invoices.selected.line.orderId": "orderId: {value}",
  "invoices.section.context": "Invoice context",
  "invoices.section.contextSub":
    "Select an invoice to inspect details, artifact state, and deep links",
  "invoices.section.contextBody":
    "Invoice detail appears on the right. When the page is in an empty state, the right column stays empty instead of pretending detail data exists.",
  "invoices.status.all": "All",
  "invoices.status.draft": "Draft",
  "invoices.status.issued": "Issued",
  "invoices.status.paid": "Paid",
  "invoices.status.overdue": "Overdue",
  "invoices.status.unknown": "Unknown",
  "invoices.reason.notProvisioned": "Not provisioned",
  "invoices.reason.fetchFailed": "Fetch failed",
  "invoices.reason.permissionDenied": "Permission denied",
  "invoices.reason.externalUnavailable": "External unavailable",
  "invoices.reason.filteredEmpty": "Filtered empty",
  "invoices.reason.noData": "No data",

  // ── billing (i18n-fullsweep 20260614) ──

  "billing.form.email": "Billing email",
  "billing.form.save": "Save billing profile",
  "billing.form.saving": "Saving…",
  "billing.form.reset": "Reset changes",
  "billing.form.required": "Enter the invoice title and billing email.",
  "billing.form.saved": "Billing profile saved.",
  "billing.form.failed":
    "Unable to save the billing profile. Your entries have been kept; please try again.",
  "billing.form.unavailable":
    "Billing profile editing is currently unavailable.",
  "billing.form.open": "Open billing profile",
  "billing.action.editProfile": "Edit billing profile",
  "billing.action.openInvoices": "Open invoices",
  "billing.action.refresh": "Refresh",
  "billing.refresh.title": "Refresh tier T5 · tenant slow (30s)",
  "billing.refresh.body":
    "This page refreshes on the tenant slow cadence of {seconds} seconds (tier: {tier}). Snapshot loaded at {generatedAt}.",
  "billing.error.profile": "Unable to load tenant billing profile.",
  "billing.error.invoices": "Unable to load tenant invoices.",
  "billing.error.statements": "Unable to load tenant statements.",
  "billing.error.quota": "Unable to load tenant quota summary.",
  "billing.error.loadTitle": "Billing data could not be loaded completely",
  "billing.empty.notProvisioned.title": "Billing overview",
  "billing.empty.notProvisioned.body":
    "This tenant does not have billing records, current-period usage, or invoice data yet. Complete billing setup, then return for the current snapshot.",
  "billing.empty.fetchFailed.title": "Billing data failed to load",
  "billing.empty.fetchFailed.body":
    "The route remains available, but the billing profile request failed. Retry after the backend dependency recovers.",
  "billing.empty.permissionDenied.title":
    "This role cannot view billing right now",
  "billing.empty.permissionDenied.body":
    "The page is reachable, but the current actor lacks tenant billing access (tc_admin or tc_finance is required).",
  "billing.empty.externalUnavailable.title":
    "Downstream billing services are temporarily unavailable",
  "billing.empty.externalUnavailable.body":
    "Some upstream sources for usage and invoices are not responding or returned stale data, so the current-period numbers may be incomplete.",
  "billing.empty.filteredEmpty.title": "The current filters have no data",
  "billing.empty.filteredEmpty.body":
    "Billing data exists, but the current filter selection has no matching results. Clear the filters or choose another period.",
  "billing.empty.noData.title": "No billing activity this period",
  "billing.empty.noData.body":
    "The billing profile exists, but there are no invoices or usage records yet for the current period. The data will appear here as soon as activity is posted.",
  "billing.kpi.accrued": "Accrued this period",
  "billing.kpi.projected": "Projected close (run-rate)",
  "billing.kpi.projectedSub": "{periodKey} monthly close · linear projection",
  "billing.kpi.projectedEmpty": "No current period",
  "billing.kpi.tripCount": "Trips this period",
  "billing.kpi.averageTicket": "Average ticket",
  "billing.quota.share": "{percent}% of {count} quota",
  "billing.quota.unset": "Trip quota is not configured",
  "billing.section.profileEmpty":
    "The billing profile is not created yet. Invoice title, tax id, and contact details appear here after setup is complete.",
  "billing.empty.invoices": "No invoices are available right now.",
  "billing.profile.invoiceTitle": "Invoice title",
  "billing.profile.taxId": "Tax id",
  "billing.profile.contact": "Billing contact",
  "billing.profile.address": "Billing address",
  "billing.profile.settlementMethod": "Settlement method",
  "billing.profile.settlementMethodValue": "Monthly invoice",
  "billing.profile.updatedAt": "Last updated",
  "billing.col.invoice": "Invoice",
  "billing.col.period": "Period",
  "billing.col.amount": "Amount",
  "billing.col.status": "Status",
  "billing.col.due": "Due",
  "billing.status.draft": "Draft",
  "billing.status.issued": "Issued",
  "billing.status.paid": "Paid",
  "billing.status.pending": "Pending",
  "billing.status.unknown": "Unknown",

  // ── passengers (i18n-fullsweep 20260614) ──
  "passengers.tab.all": "All",
  "passengers.tab.employee": "Employees",
  "passengers.tab.visitor": "Visitors",
  "passengers.tab.disabled": "Deactivated",
  "passengers.header.title": "Passenger directory",
  "passengers.header.subtitle":
    "Employees, visitors, activation state, consent version, and soft deactivation.",
  "passengers.action.apply": "Apply",
  "passengers.action.clear": "Clear",
  "passengers.action.create": "Create",
  "passengers.action.edit": "Edit",
  "passengers.action.deactivate": "Soft deactivate",
  "passengers.action.reactivate": "Reactivate",
  "passengers.action.refresh": "Refresh",
  "passengers.action.view": "View",
  "passengers.action.requiresReason": "{label} · reason required",
  "passengers.action.highRisk": "{label} · high risk",
  "passengers.banner.errors.title": "Some passenger data could not be loaded",
  "passengers.banner.duplicate.title": "Duplicate names detected",
  "passengers.banner.duplicate.body":
    "Duplicate-name warnings are attached to passenger rows. Prefer employee number or mobile number to distinguish matching names.",
  "passengers.kpi.total.label": "Passengers",
  "passengers.kpi.total.sub": "{active} active / {inactive} inactive",
  "passengers.kpi.employee.label": "Employees",
  "passengers.kpi.employee.sub": "{visitor} visitors",
  "passengers.kpi.refresh.label": "Refresh",
  "passengers.kpi.refresh.sub": "{tier} · {summary}",
  "passengers.kpi.selected.label": "Selected",
  "passengers.kpi.selected.ready": "Ready",
  "passengers.kpi.selected.none": "None",
  "passengers.kpi.selected.pickRow": "Pick a row",
  "passengers.filters.title": "Directory filters",
  "passengers.filters.subtitle":
    "Filter by activation state or department, then search by name, employee number, or mobile.",
  "passengers.filters.search": "Search",
  "passengers.filters.searchPlaceholder": "Name / employee number / mobile",
  "passengers.filters.department": "Department",
  "passengers.filters.departmentAll": "All departments",
  "passengers.filters.state": "State",
  "passengers.filters.stateAll": "All states",
  "passengers.filters.stateActive": "Active only",
  "passengers.filters.stateInactive": "Deactivated only",
  "passengers.filters.stateValue.all": "all",
  "passengers.filters.stateValue.active": "active only",
  "passengers.filters.stateValue.inactive": "deactivated only",
  "passengers.filters.refreshTier": "Refresh tier",
  "passengers.list.title": "Passenger roster",
  "passengers.list.subtitle": "{count} visible rows · state {state}",
  "passengers.column.name": "Name",
  "passengers.column.employeeNo": "Employee no.",
  "passengers.column.department": "Department",
  "passengers.column.mobile": "Mobile",
  "passengers.column.email": "Email",
  "passengers.column.state": "State",
  "passengers.column.updatedAt": "Updated",
  "passengers.column.actions": "Actions",
  "passengers.detail.title": "Passenger detail",
  "passengers.detail.subtitleSelected": "{name} · {state}",
  "passengers.detail.subtitleEmpty":
    "Select a row to inspect actions, deep links, and quality warnings.",
  "passengers.detail.passengerId": "Passenger ID",
  "passengers.detail.employeeNo": "Employee no.",
  "passengers.detail.department": "Department",
  "passengers.detail.mobile": "Mobile",
  "passengers.detail.email": "Email",
  "passengers.detail.editableUntil": "Editable until",
  "passengers.detail.consentVersion": "Consent version",
  "passengers.detail.readOnlyReason": "Read-only reason",
  "passengers.detail.updatedAt": "Updated at",
  "passengers.detail.availableActions": "Available actions",
  "passengers.detail.actionsHelp":
    "Create or update passenger details here. Unavailable actions display the reason supplied by the service.",
  "passengers.detail.softDeactivateHelp":
    "Q-TEN06: passenger deactivation is soft-only. Existing bookings retain their snapshot; inactive records disappear from pickers but stay visible in historical detail.",
  "passengers.detail.deepLinks": "Deep links",
  "passengers.detail.deepLinksHelp":
    "Cross-app deep links follow Q-X03 and open in a new tab when the target lives in Ops Console or Platform Admin.",
  "passengers.detail.qualityIssues": "Quality issues",
  "passengers.detail.noQualityIssues": "No current data-quality warning.",
  "passengers.detail.noSelection":
    "No passenger row is currently available. New tenants usually map to `no_data`; filtered views usually map to `filtered_empty`.",
  "passengers.empty.noData.title": "No passenger data yet",
  "passengers.empty.noData.body":
    "This tenant has not created a reusable passenger roster yet. Once created, new bookings can prefill passenger details directly.",
  "passengers.empty.notProvisioned.title":
    "The passenger directory is not provisioned",
  "passengers.empty.notProvisioned.body":
    "Tenant directory maintenance is not fully deployed or initialized yet, so roster creation is unavailable.",
  "passengers.empty.notProvisioned.cta": "Open settings",
  "passengers.empty.fetchFailed.title": "Passenger data failed to load",
  "passengers.empty.fetchFailed.body":
    "The page loaded, but the passenger directory could not be retrieved this time. Refresh later or check API status.",
  "passengers.empty.permissionDenied.title":
    "This role cannot manage passengers",
  "passengers.empty.permissionDenied.body":
    "The current account does not have passenger directory access. The CTA stays visible, but it renders with a disabled reason.",
  "passengers.empty.externalUnavailable.title":
    "A dependency is temporarily unavailable",
  "passengers.empty.externalUnavailable.body":
    "An external integration that the tenant directory depends on is unavailable, so the passenger directory cannot be returned.",
  "passengers.empty.filteredEmpty.title":
    "No results match the current filters",
  "passengers.empty.filteredEmpty.body":
    "Widen the keyword or department filters, or switch the active/deactivated filter to return to the full passenger directory.",
  "passengers.empty.filteredEmpty.cta": "Clear filters",
  "passengers.empty.reasonBadge": "Empty reason: {reason}",
  "passengers.disabledReason.alreadyDeactivated": "Already deactivated",
  "passengers.disabledReason.requiresTenantAdmin":
    "Only a tenant admin can do this",
  "passengers.disabledReason.readOnlyMode":
    "This resource is currently read-only",
  "passengers.disabledReason.notWiredYet":
    "The backend mutation flow is not wired yet",
  "passengers.disabledReason.default": "Currently unavailable",
  "passengers.disabledReason.code": "Unavailable: {code}",
  "passengers.kind.employee": "Employee",
  "passengers.kind.visitor": "Visitor",
  "passengers.state.active": "Active",
  "passengers.state.deactivated": "Deactivated",
  "passengers.refresh.summary": "{freshness} · {time} · {source}",
  "passengers.refresh.summaryFallback":
    "30s tenant slow tier · fallback {time}",
  "passengers.refresh.tier.fallback": "T5 · 30s fallback",
  "passengers.refresh.tier.live": "T5 · live snapshot",
  "passengers.refresh.tier.cache": "T5 · cached snapshot",
  "passengers.refresh.tier.sandbox": "T5 · sandbox snapshot",
  "passengers.refresh.tier.static": "T5 · static snapshot",
  "passengers.refresh.freshness.fresh": "fresh",
  "passengers.refresh.freshness.stale": "stale",
  "passengers.refresh.freshness.degraded": "degraded",
  "passengers.refresh.freshness.unknown": "unknown",
  "passengers.refresh.freshness.fallback": "fallback",
  "passengers.refresh.source.live": "live",
  "passengers.refresh.source.cache": "cache",
  "passengers.refresh.source.sandbox": "sandbox",
  "passengers.refresh.source.static": "static",
  "passengers.refresh.banner.stale.title":
    "The passenger directory snapshot is past its freshness window",
  "passengers.refresh.banner.stale.body":
    "The page is showing the {source} snapshot generated at {time}. Refresh to pull the latest T5 read model.",
  "passengers.refresh.banner.degraded.title":
    "The passenger directory is in degraded refresh mode",
  "passengers.refresh.banner.degraded.body":
    "The data source reported degraded freshness. This list is using a {source} snapshot, so avoid time-sensitive decisions from this page.",
  "passengers.refresh.banner.unknown.title":
    "The passenger directory refresh state is unknown",
  "passengers.refresh.banner.unknown.body":
    "The backend did not provide enough freshness metadata, so the page keeps the T5 tier and manual refresh path available.",
  "passengers.deepLink.newBooking": "Open new booking",
  "passengers.deepLink.audit": "Open tenant audit",
  "passengers.deepLink.refresh": "Refresh directory",
  "passengers.deepLink.crossApp": "{label} · {app}",
  "passengers.targetApp.opsConsole": "Ops Console",
  "passengers.targetApp.platformAdmin": "Platform Admin",
  "passengers.targetApp.tenantConsole": "Tenant Console",
  "passengers.quality.duplicateEmployeeNo": "Duplicate employee number",
  "passengers.quality.missingContact": "Missing contact",
  "passengers.quality.missingEmployeeNo": "Missing employee number",
  "passengers.duplicateName": "Duplicate name",
  "passengers.value.empty": "—",
  "passengers.error.unknown": "Unknown error",
  "passengers.error.directory": "Passenger directory: {message}",

  // ── addresses (i18n-fullsweep 20260614) ──
  "addresses.header.title": "Address book",
  "addresses.header.subtitle":
    "Reusable places, tags, activation state, and soft deactivation only (Q-TEN06).",
  "addresses.action.apply": "Apply",
  "addresses.action.back": "Back",
  "addresses.action.cancel": "Cancel",
  "addresses.action.clear": "Clear",
  "addresses.action.confirmReactivate": "Confirm reactivation",
  "addresses.action.confirmSoftDeactivate": "Confirm soft deactivation",
  "addresses.action.create": "Create address",
  "addresses.action.createAddress": "Create address",
  "addresses.action.export": "Export",
  "addresses.action.exportView": "Export view",
  "addresses.action.reactivate": "Reactivate",
  "addresses.action.saveUpdate": "Save updates",
  "addresses.action.softDeactivate": "Soft deactivate",
  "addresses.action.update": "Edit",
  "addresses.actionTooltip.requiresReason":
    "A reason is required for this high-risk action",
  "addresses.actionTooltip.unavailable": "Action unavailable",
  "addresses.actionTooltip.code": "Unavailable: {code}",
  "addresses.banner.refresh.title": "Data freshness is not fresh",
  "addresses.banner.refresh.body":
    "generatedAt={generatedAt} · staleAfterMs={staleAfterMs}",
  "addresses.banner.errors.title":
    "Some read models could not be loaded successfully",
  "addresses.column.name": "Name",
  "addresses.column.address": "Address",
  "addresses.column.tags": "Tags",
  "addresses.column.owner": "Owner",
  "addresses.column.coordinates": "Latitude / longitude",
  "addresses.column.state": "State",
  "addresses.column.quality": "Quality",
  "addresses.column.actions": "Actions",
  "addresses.kpi.active.label": "ACTIVE",
  "addresses.kpi.active.sub":
    "The booking picker shows active addresses by default.",
  "addresses.kpi.inactive.label": "INACTIVE",
  "addresses.kpi.inactive.sub":
    "Inactive records remain for history, but cannot act as default available addresses.",
  "addresses.kpi.geocoded.label": "GEOCODED",
  "addresses.kpi.geocoded.sub":
    "Missing coordinates raise a quality issue so booking creation does not guess location data.",
  "addresses.kpi.export.label": "EXPORT VIEW",
  "addresses.kpi.export.sub":
    "The export view in spec §9.6.4 outputs masked addresses.",
  "addresses.filters.search": "Search",
  "addresses.filters.searchPlaceholder": "Name / address / tag",
  "addresses.filters.tag": "Tag",
  "addresses.filters.tagAll": "All tags",
  "addresses.filters.owner": "Owner",
  "addresses.filters.ownerAll": "All owners",
  "addresses.filters.state": "State",
  "addresses.filters.stateActive": "Active only",
  "addresses.filters.stateAll": "Active + inactive",
  "addresses.filters.stateInactive": "Inactive only",
  "addresses.compose.createTitle": "Create address",
  "addresses.compose.editTitle": "Edit address",
  "addresses.compose.subtitle":
    "`availableActions` controls whether the compose panel is in create, update, or lifecycle review mode.",
  "addresses.contractCoverage.title": "Contract coverage",
  "addresses.contractCoverage.body":
    "This route wires `availableActions`, `UiRefreshMetadata`, `CrossAppResourceLink`, and every shared `EmptyReason` variant without falling back to the old portal CRUD shell.",
  "addresses.form.addressName": "Address name",
  "addresses.form.addressNamePlaceholder": "Acme HQ",
  "addresses.form.addressText": "Address text",
  "addresses.form.addressTextPlaceholder":
    "No. 1, Shifu Rd., Xinyi Dist., Taipei City",
  "addresses.form.lat": "Latitude",
  "addresses.form.lng": "Longitude",
  "addresses.form.tags": "Tags",
  "addresses.form.tagsPlaceholder": "office, vip, warehouse",
  "addresses.form.ownerPassenger": "Owning passenger",
  "addresses.form.activeFlag": "Active",
  "addresses.form.sensitiveFlag": "Sensitive / masked",
  "addresses.detail.title": "Selected address",
  "addresses.detail.subtitle":
    "The sidebar shows cross-app links, masked export views, and lifecycle action context.",
  "addresses.detail.address": "Address",
  "addresses.detail.owner": "Owner",
  "addresses.detail.coordinates": "Coordinates",
  "addresses.detail.updatedAt": "Updated at",
  "addresses.detail.emptySelection":
    "Select an address to show detail, cross-app links, and lifecycle actions here.",
  "addresses.lifecycle.banner.deactivateTitle": "High-risk lifecycle action",
  "addresses.lifecycle.banner.deactivateBody":
    "Soft deactivation keeps historical bookings intact while removing the address from default pickers.",
  "addresses.lifecycle.banner.reactivateTitle": "Lifecycle reactivation",
  "addresses.lifecycle.banner.reactivateBody":
    "Reactivation returns this address to active pickers without creating a new resource.",
  "addresses.lifecycle.reason": "Reason",
  "addresses.lifecycle.reasonHint":
    "Even though the current API only exposes `upsertAddress(activeFlag)`, the UI still collects a reason per Q-TEN06.",
  "addresses.lifecycle.reasonPlaceholder":
    "Describe why this address should be deactivated.",
  "addresses.empty.noData.title": "The address book has no reusable places yet",
  "addresses.empty.noData.message":
    "After you create the first address, booking creation can reuse pickup and drop-off locations directly.",
  "addresses.empty.notProvisioned.title":
    "The address module is not provisioned",
  "addresses.empty.notProvisioned.message":
    "This tenant has not enabled the address directory or export capability yet. An administrator must finish setup first.",
  "addresses.empty.fetchFailed.title": "Address data failed to load",
  "addresses.empty.fetchFailed.message":
    "The backend did not return a usable list. Check API health and request errors first.",
  "addresses.empty.permissionDenied.title":
    "This role cannot view the address book",
  "addresses.empty.permissionDenied.message":
    "This empty state must remain distinct from simple no-data states so permission issues are not mistaken for an empty directory.",
  "addresses.empty.externalUnavailable.title":
    "An external dependency is temporarily unavailable",
  "addresses.empty.externalUnavailable.message":
    "For example, geocode or export providers may be degraded. The page can still render, but some functions should be retried later.",
  "addresses.empty.driverNotEligible.title":
    "The driver-only state does not apply on this page",
  "addresses.empty.driverNotEligible.message":
    "This enum still needs its own treatment so the shared `EmptyReason` contract stays complete.",
  "addresses.empty.filteredEmpty.title": "No results match the current filters",
  "addresses.empty.filteredEmpty.message":
    "Widen the tag, owner, or keyword filters, or switch to include inactive records.",
  "addresses.empty.reasonBadge": "Empty reason · {reason}",
  "addresses.owner.shared": "Shared",
  "addresses.quality.ready": "Ready",
  "addresses.quality.duplicate": "Duplicate",
  "addresses.quality.needsGeocode": "Needs geocode",
  "addresses.refresh.generated": "generated {time}",
  "addresses.refresh.source": "source {source}",
  "addresses.refresh.sourceValue.live": "live",
  "addresses.refresh.sourceValue.cache": "cache",
  "addresses.refresh.sourceValue.sandbox": "sandbox",
  "addresses.refresh.sourceValue.static": "static",
  "addresses.refresh.freshness.fresh": "fresh",
  "addresses.refresh.freshness.stale": "stale",
  "addresses.refresh.freshness.degraded": "degraded",
  "addresses.refresh.freshness.unknown": "unknown",
  "addresses.crossApp.newBooking":
    "Open `/bookings/new` with this address prefilled",
  "addresses.crossApp.audit": "Open this address in the audit trail",
  "addresses.openMode.same_tab": "Same tab",
  "addresses.openMode.new_tab": "New tab",
  "addresses.state.active": "Active",
  "addresses.state.deactivated": "Deactivated",
  "addresses.value.empty": "—",
  "addresses.value.masked": "Masked",
  "addresses.error.unknown": "Unknown error",
  "addresses.error.addressList": "Address list: {message}",
  "addresses.error.passengerDirectory": "Passenger directory: {message}",
  "addresses.error.exportView": "Export view: {message}",

  // ── users (i18n-fullsweep 20260614) ──

  // ── integrationGovernance (i18n-fullsweep 20260614) ──

  // ── notifications (i18n-fullsweep 20260614) ──
  "notifications.common.none": "—",
  "notifications.header.title": "Notification preferences",
  "notifications.header.subtitle":
    "{code} · {note} · event × channel matrix · spec §9.6.6",
  "notifications.header.schema": "Webhook payload schema",
  "notifications.header.save": "Save settings",
  "notifications.banner.partialFailure.title":
    "Some notification data could not be loaded",
  "notifications.banner.webhookNotProvisioned.title":
    "Webhook channel is not provisioned",
  "notifications.banner.webhookNotProvisioned.body":
    "No webhook endpoint is configured yet. This channel remains `not_provisioned` until a webhook is added in `/webhooks`.",
  "notifications.kpi.events.label": "Events",
  "notifications.kpi.events.sub": "Event types",
  "notifications.kpi.subscriptions.label": "Subscriptions",
  "notifications.kpi.subscriptions.custom": "{count} overrides",
  "notifications.kpi.subscriptions.baseline": "Governance baseline only",
  "notifications.kpi.webhooks.label": "Webhooks",
  "notifications.kpi.webhooks.active": "active endpoints",
  "notifications.kpi.webhooks.notProvisioned": "Not provisioned",
  "notifications.kpi.updated.label": "Last updated",
  "notifications.state.customConfiguration": "Custom configuration",
  "notifications.state.allDefaults": "All defaults",
  "notifications.matrix.title": "Event × channel",
  "notifications.matrix.subtitle":
    "Each event can be delivered through {count} channels independently · {risk} ({pattern})",
  "notifications.matrix.note.custom":
    "{count} tenant overrides applied · last updated {updatedAt}",
  "notifications.matrix.note.baseline":
    "No tenant override yet · showing governance baseline snapshot from {generatedAt}",
  "notifications.matrix.empty": "No event routing is available to display.",
  "notifications.summary.title": "Status summary",
  "notifications.summary.subtitle": "State variants are detected automatically",
  "notifications.summary.variant": "Variant",
  "notifications.summary.refreshTier": "Refresh tier",
  "notifications.summary.specRef": "Spec ref",
  "notifications.summary.specRefValue": "§9.6.6 (Q-TEN02)",
  "notifications.summary.risk": "Risk",
  "notifications.summary.action": "Action",
  "notifications.summary.actionEnabled": "update_subscription",
  "notifications.summary.actionDisabled": "disabled ({code})",
  "notifications.summary.blocked": "blocked",
  "notifications.summary.emailSubscriptions": "Email subscriptions",
  "notifications.summary.webhookSubscriptions": "Webhook subscriptions",
  "notifications.summary.opsConsoleSubscriptions":
    "Tenant Console subscriptions",
  "notifications.summary.currentState": "Current state: {state}",
  "notifications.emptyCatalog.title": "EmptyReason catalog",
  "notifications.emptyCatalog.subtitle":
    "Six EmptyReason variants rendered with the shared Q-X15 treatment",
  "notifications.emptyCatalog.active": "active",
  "notifications.crossApp.title": "Cross-app links",
  "notifications.crossApp.subtitle":
    "Q-X03 / Q-TEN10 / Q-TEN08 deep links related to notification preferences",
  "notifications.crossApp.integrationGovernance.label":
    "Integration governance",
  "notifications.crossApp.integrationGovernance.hint":
    "Return to `/integration-governance` to inspect overall readiness",
  "notifications.crossApp.webhooks.label": "Webhook endpoints",
  "notifications.crossApp.webhooks.hint":
    "Open `/webhooks` to provision the webhook channel",
  "notifications.crossApp.webhookDeliveries.label": "Webhook delivery details",
  "notifications.crossApp.webhookDeliveries.hint":
    "Inspect failed webhook deliveries in platform admin (Q-X03)",
  "notifications.crossApp.newTab": "new tab",
  "notifications.crossApp.inApp": "in app",
  "notifications.channel.email": "EMAIL",
  "notifications.channel.webhook": "WEBHOOK",
  "notifications.channel.ops_console": "TENANT CONSOLE",
  "notifications.channel.notProvisioned": "not_provisioned",
  "notifications.toggle.on": "on",
  "notifications.toggle.off": "off",
  "notifications.table.column.eventType": "Event type",
  "notifications.refreshTier.slow.label": "Tenant slow",
  "notifications.refreshTier.slow.note": "30s polling",
  "notifications.risk.medium.label": "Medium",
  "notifications.risk.medium.pattern": "modal confirm + receipt",
  "notifications.error.preferences": "Notification preferences: {message}",
  "notifications.error.governance": "Governance baseline: {message}",
  "notifications.error.webhooks": "Webhook endpoints: {message}",
  "notifications.activeState.fetchFailed":
    "Notification preferences failed to load. The existing governance baseline is shown for reference.",
  "notifications.activeState.notProvisioned":
    "Notification routing is not configured for this tenant yet. Finish baseline setup first.",
  "notifications.activeState.noData":
    "No event is subscribed yet, so every channel remains off by default.",
  "notifications.event.bookingCreated.description":
    "Published immediately after a new booking is created.",
  "notifications.event.bookingCreated.audience":
    "tenant admin / integration manager",
  "notifications.event.bookingConfirmed.description":
    "Published after a driver accepts or the booking becomes executable.",
  "notifications.event.bookingConfirmed.audience": "dispatcher / requester",
  "notifications.event.bookingCancelled.description":
    "Published when the booking is cancelled by tenant, ops, or driver.",
  "notifications.event.bookingCancelled.audience":
    "requester / approver / admin",
  "notifications.event.bookingApprovalRequired.description":
    "Published when an approval rule requires tenant sign-off.",
  "notifications.event.bookingApprovalRequired.audience":
    "approver / tenant admin",
  "notifications.event.bookingApprovalApproved.description":
    "Published after approval clears and dispatch can continue.",
  "notifications.event.bookingApprovalApproved.audience":
    "requester / dispatcher / tenant admin",
  "notifications.event.bookingApprovalRejected.description":
    "Published after approval is rejected and the booking needs revision.",
  "notifications.event.bookingApprovalRejected.audience":
    "requester / approver / tenant admin",
  "notifications.event.invoiceReady.description":
    "Published after the monthly invoice is generated for download and reconciliation.",
  "notifications.event.invoiceReady.audience": "billing contact / tenant admin",
  "notifications.event.webhookDeliveryFailed.description":
    "Published when a webhook endpoint fails repeatedly and needs follow-up.",
  "notifications.event.webhookDeliveryFailed.audience":
    "integration manager / ops escalation",
  "notifications.event.quotaThresholdWarning.description":
    "Published when monthly quota usage approaches the limit.",
  "notifications.event.quotaThresholdWarning.audience":
    "quota owner / tenant admin",
  "notifications.empty.noData.title": "No notification preference data",
  "notifications.empty.noData.body":
    "This tenant has no custom matrix yet and falls back to the governance baseline.",
  "notifications.empty.notProvisioned.title":
    "Channels are not fully provisioned",
  "notifications.empty.notProvisioned.body":
    "At least one notification channel is not provisioned. The column stays visible but cannot be changed.",
  "notifications.empty.notProvisioned.cta": "Open webhooks",
  "notifications.empty.fetchFailed.title":
    "Notification preferences could not be loaded",
  "notifications.empty.fetchFailed.body":
    "The API read failed. Refresh later or inspect the audit and ops lanes for follow-up.",
  "notifications.empty.permissionDenied.title": "This role is view only",
  "notifications.empty.permissionDenied.body":
    "You can inspect notification posture, but you cannot update the tenant notification matrix.",
  "notifications.empty.externalUnavailable.title":
    "External channels are temporarily unavailable",
  "notifications.empty.externalUnavailable.body":
    "External delivery is degraded. In-tenant visibility remains readable, but cross-system routing needs ops follow-up.",
  "notifications.empty.filteredEmpty.title": "No results after filtering",
  "notifications.empty.filteredEmpty.body":
    "The current channel and event filters do not match anything. Clear the filters and try again.",
  "notifications.emptyReason.no_data.label": "No data",
  "notifications.emptyReason.no_data.pill": "NO DATA",
  "notifications.emptyReason.no_data.hint":
    "The feature is ready, but there is no data to display yet.",
  "notifications.emptyReason.not_provisioned.label": "Not provisioned",
  "notifications.emptyReason.not_provisioned.pill": "NOT PROVISIONED",
  "notifications.emptyReason.not_provisioned.hint":
    "This feature or channel is not enabled for the tenant yet and needs baseline setup first.",
  "notifications.emptyReason.fetch_failed.label": "Fetch failed",
  "notifications.emptyReason.fetch_failed.pill": "FETCH FAILED",
  "notifications.emptyReason.fetch_failed.hint":
    "The backend read failed. Retry later or inspect connectivity.",
  "notifications.emptyReason.permission_denied.label": "Permission denied",
  "notifications.emptyReason.permission_denied.pill": "PERMISSION DENIED",
  "notifications.emptyReason.permission_denied.hint":
    "The current role cannot inspect this data. Contact a tenant admin.",
  "notifications.emptyReason.external_unavailable.label":
    "External unavailable",
  "notifications.emptyReason.external_unavailable.pill": "EXTERNAL UNAVAILABLE",
  "notifications.emptyReason.external_unavailable.hint":
    "A dependent external service is temporarily unavailable and should recover automatically.",
  "notifications.emptyReason.driver_not_eligible.label": "Driver not eligible",
  "notifications.emptyReason.driver_not_eligible.pill": "DRIVER NOT ELIGIBLE",
  "notifications.emptyReason.driver_not_eligible.hint":
    "The driver cannot receive dispatch right now. This state is driver-app only.",
  "notifications.emptyReason.filtered_empty.label": "Filtered empty",
  "notifications.emptyReason.filtered_empty.pill": "FILTERED EMPTY",
  "notifications.emptyReason.filtered_empty.hint":
    "No data matches the current filters. Adjust the filters to continue.",
  "notifications.form.saving": "Saving...",
  "notifications.form.save": "Save settings",
  "notifications.form.readOnly": "Read only",
  "notifications.form.column.eventType": "Event type",
  "notifications.form.column.when": "When",
  "notifications.form.channelToggleAria": "{eventType} {channel}",
  "notifications.form.submitDisabled": "update_subscription disabled: {code}",
  "notifications.form.submitEnabled":
    "`availableActions.update_subscription` drives the submit CTA.",

  // ── featureFlags (i18n-fullsweep 20260614) ──
  "featureFlags.header.title": "Feature flags · read-only",
  "featureFlags.header.subtitle":
    "Tenant-visible flags · full governance lives in Platform Admin · GET /api/tenant/feature-flags",
  "featureFlags.header.governanceAction": "Governance settings ↗",
  "featureFlags.link.platformAdminHistory":
    "View {flagKey} change history in Platform Admin",
  "featureFlags.link.platformAdminGovernance": "Open feature flag governance",
  "featureFlags.banner.refresh.title": "Refresh tier T5: tenant slow (30s)",
  "featureFlags.banner.refresh.body":
    "This page refreshes on the 30-second tenant-slow cadence ({refreshTier}). Snapshot loaded at {generatedAt}.",
  "featureFlags.banner.readOnly.title": "Read-only view · per Q-X16",
  "featureFlags.banner.readOnly.body":
    "This is the tenant-scoped read-only mirror of platform feature flag governance. Available actions stay limited to search and change-history review; any toggle or rollout change happens in Platform Admin.",
  "featureFlags.banner.error.title":
    "Some feature flag data could not be loaded",
  "featureFlags.kpi.flags.label": "Flags",
  "featureFlags.kpi.flags.total": "{total} total",
  "featureFlags.kpi.flags.visible": "tenant visible",
  "featureFlags.kpi.overrides.label": "Overrides",
  "featureFlags.kpi.overrides.sub": "tenant_override",
  "featureFlags.kpi.enabled.label": "Enabled",
  "featureFlags.kpi.enabled.sub": "current value on",
  "featureFlags.kpi.rollingOut.label": "Rolling out",
  "featureFlags.kpi.rollingOut.sub": "partial rollout",
  "featureFlags.search.placeholder": "Search by key…",
  "featureFlags.search.aria": "Search feature flags by key",
  "featureFlags.search.submit": "Search",
  "featureFlags.filter.scope.all": "All",
  "featureFlags.filter.scope.tenantOverride": "Tenant override",
  "featureFlags.filter.scope.globalDefault": "Platform default",
  "featureFlags.table.column.key": "KEY",
  "featureFlags.table.column.current": "CURRENT",
  "featureFlags.table.column.scope": "SCOPE",
  "featureFlags.table.column.updatedBy": "LAST CHANGED BY",
  "featureFlags.table.column.updatedAt": "AT",
  "featureFlags.table.column.history": "HISTORY",
  "featureFlags.table.historyLink": "History ↗",
  "featureFlags.current.enabled": "enabled",
  "featureFlags.current.disabled": "disabled",
  "featureFlags.current.rollingOut": "rolling out",
  "featureFlags.refreshTier.slow": "tenant slow",
  "featureFlags.emptyReason.noData": "No data",
  "featureFlags.emptyReason.notProvisioned": "Not provisioned",
  "featureFlags.emptyReason.fetchFailed": "Fetch failed",
  "featureFlags.emptyReason.permissionDenied": "Permission denied",
  "featureFlags.emptyReason.externalUnavailable": "External unavailable",
  "featureFlags.emptyReason.filteredEmpty": "No filter matches",
  "featureFlags.emptyReason.driverNotEligible": "Driver not eligible",
  "featureFlags.scope.tenantOverride": "tenant_override",
  "featureFlags.scope.globalDefault": "global_default",
  "featureFlags.value.empty": "—",
  "featureFlags.error.loadFailed": "Feature flag list failed to load",
  "featureFlags.empty.notProvisioned.title":
    "No feature flags are provisioned for this tenant yet",
  "featureFlags.empty.notProvisioned.body":
    "Platform governance has not synchronized any flags into this tenant realm yet. Full governance stays in Platform Admin, and provisioned flags will appear here automatically in this read-only view.",
  "featureFlags.empty.fetchFailed.title": "Feature flag list failed to load",
  "featureFlags.empty.fetchFailed.body":
    "The route is still available, but GET /api/tenant/feature-flags failed on this read. Refresh again after the backend dependency recovers.",
  "featureFlags.empty.permissionDenied.title":
    "This role cannot view feature flags",
  "featureFlags.empty.permissionDenied.body":
    "The page is visible, but the current tenant role does not have permission to read feature visibility. Switch to an account with view access.",
  "featureFlags.empty.externalUnavailable.title":
    "The upstream feature flag service is temporarily unavailable",
  "featureFlags.empty.externalUnavailable.body":
    "This read is degraded because one or more upstream governance services are unavailable or returned stale data.",
  "featureFlags.empty.filteredEmpty.title":
    "No flags match the current filters",
  "featureFlags.empty.filteredEmpty.body":
    "This tenant has visible feature flags, but the current search string or scope filter did not match any row. Clear filters or switch scopes.",
  "featureFlags.empty.noData.title": "No visible feature flags right now",
  "featureFlags.empty.noData.body":
    "There is currently no visible feature flag data for this tenant realm.",

  // ── home (i18n-fullsweep 20260614) ──

  // ── home dashboard (i18n-fullsweep 20260614 finish) ──
  "dashboard.error.unknown": "Unknown error",
  "dashboard.errorLabel.identity": "Identity",
  "dashboard.errorLabel.flags": "Feature flags",
  "dashboard.errorLabel.bookings": "Bookings",
  "dashboard.errorLabel.invoices": "Invoices",
  "dashboard.errorLabel.statements": "Statements",
  "dashboard.errorLabel.notifications": "Notifications",
  "dashboard.errorLabel.governance": "Integration readiness",
  "dashboard.kpi.attentionBookingsActive":
    "{count} booking(s) need tracking in dispatch or proof status.",
  "dashboard.kpi.invoiceFilesVisible":
    "{count} invoice artifact(s) are visible under tenant billing authority.",
  "dashboard.empty.invoices":
    "No invoice artifacts are available for this tenant context.",
  "dashboard.kpi.recentReminders":
    "The home surface shows {count} recent reminder(s).",
  "dashboard.empty.notificationsSnapshot":
    "The current snapshot returned no tenant notifications.",
  "dashboard.kpi.pendingChecklist":
    "{count} pending integration checklist item(s).",
  "dashboard.empty.checklist": "No pending onboarding checklist items.",
  "dashboard.empty.integrationChecklist":
    "API key and webhook onboarding has no pending checklist items right now.",
  "dashboard.link.viewApiKeys": "View API keys",
  "dashboard.link.viewWebhooks": "View webhooks",
  "dashboard.section.identity": "Identity",
  "dashboard.section.identityTitle": "Tenant authorization context",
  "dashboard.section.identitySub":
    "The dashboard reads tenant identity directly from the backend, so actor and realm follow the authorization source.",
  "dashboard.identity.tenant": "Tenant",
  "dashboard.identity.authMode": "Auth mode",
  "dashboard.value.noData": "No data",
  "dashboard.section.notifications": "Notifications",
  "dashboard.section.notificationsTitle": "Recent reminders",
  "dashboard.section.notificationsSub":
    "Platform and tenant notifications stay on the workspace home so you can review without leaving.",
  "dashboard.empty.notifications": "No tenant notifications to show right now.",
  "dashboard.callout.enabledModules": "Enabled module snapshot",
  "dashboard.callout.flagsEnabled":
    "{count} feature flag(s) currently resolve enabled for this tenant context.",
  "dashboard.callout.flagsUnavailable":
    "Feature flag details are unavailable, or no tenant-specific module flags are enabled.",
  "dashboard.callout.partialDataSub":
    "Some dashboard sections fell back because the current authorization source did not answer all reads.",

  // ── av fallback (phase2 20260626) ──
  "avFallback.list.title": "Bookings · AV fulfillment tracking",
  "avFallback.list.subtitle":
    "Planned vs actual fulfillment · fallback stage · tenant-safe service status",
  "avFallback.list.banner":
    "This list tracks autonomous fulfillment and human fallback on the same booking. No replacement booking is created and fallback surcharge stays disabled.",
  "avFallback.list.degraded.title":
    "Some AV fulfillment rows could not be loaded",
  "avFallback.list.degraded.body":
    "The booking list loaded, but one or more sandbox fulfillment projections were unavailable. Refresh and verify tenant booking health if the gap persists.",
  "avFallback.list.empty.title": "No AV fulfillment bookings are visible",
  "avFallback.list.empty.body":
    "The tenant booking snapshot did not return any currently visible autonomous or human-fallback fulfillment rows.",
  "avFallback.action.allBookings": "All bookings",
  "avFallback.action.detail": "Detail",
  "bookingList.header.avFulfillment": "AV fulfillment",
  "avFallback.column.booking": "Booking",
  "avFallback.column.passenger": "Passenger",
  "avFallback.column.route": "Route",
  "avFallback.column.planned": "Planned",
  "avFallback.column.actual": "Actual",
  "avFallback.column.stage": "Fallback stage",
  "avFallback.column.eta": "ETA",
  "avFallback.column.surcharge": "Surcharge",
  "avFallback.mode.plannedAv": "AV",
  "avFallback.mode.av": "AV",
  "avFallback.mode.human": "Human",
  "avFallback.stage.vehicle_change_in_progress": "Vehicle change in progress",
  "avFallback.stage.human_fallback_assigned": "Human driver assigned",
  "avFallback.stage.service_continuing": "Service continuing",
  "avFallback.stageHelp.vehicle_change_in_progress":
    "A replacement vehicle is being arranged so the original booking can continue.",
  "avFallback.stageHelp.human_fallback_assigned":
    "A human driver has been assigned on the existing booking chain.",
  "avFallback.stageHelp.service_continuing":
    "The trip is continuing on the same booking with the updated fulfillment mode and ETA.",
  "avFallback.value.etaMinutes": "{count}m",
  "avFallback.value.etaPending": "ETA pending",
  "avFallback.message.note":
    "Copy is rendered from the backend message code for the tenant surface.",
  "avFallback.detail.title": "AV -> human fallback",
  "avFallback.detail.subtitle":
    "Same booking chain · updated ETA · billing and SLA treatment",
  "avFallback.detail.passenger": "Passenger",
  "avFallback.detail.plannedActualTitle": "Planned vs actual fulfillment",
  "avFallback.detail.plannedActualSub":
    "Tenant-visible fulfillment mode and updated ETA only",
  "avFallback.detail.plannedLabel": "Planned",
  "avFallback.detail.actualLabel": "Actual",
  "avFallback.detail.scheduledPickup": "Scheduled pickup {value}",
  "avFallback.detail.updatedEta": "Updated ETA {value}",
  "avFallback.detail.stageTitle": "Fallback stage",
  "avFallback.detail.stageSub":
    "Same booking, reassigned fulfillment, no internal ROC reason codes",
  "avFallback.detail.messageTitle": "Tenant notification copy",
  "avFallback.detail.messageSub":
    "Rendered from tenant-safe backend message code",
  "avFallback.detail.billingTitle": "Billing and SLA treatment",
  "avFallback.detail.billingSub":
    "Customer charge and SLA stay on the original booking chain",
  "avFallback.detail.disclosureTitle": "Disclosure scope",
  "avFallback.detail.disclosureSub":
    "What the tenant surface may and may not show",
  "avFallback.detail.disclosureBody":
    "Tenants may see planned and actual fulfillment mode, fallback stage, ETA updates, billing treatment, and SLA treatment. Internal AV reason codes, raw events, evidence artifacts, and ROC notes stay hidden.",
  "avFallback.billing.charge": "Trip charge",
  "avFallback.billing.originalFare": "Original fare remains",
  "avFallback.billing.surcharge": "Fallback surcharge",
  "avFallback.billing.surchargeDisclosed": "Disclosed",
  "avFallback.billing.dimension": "Billing dimension",
  "avFallback.billing.dimensionValue": "Same booking chain",
  "avFallback.billing.sla": "SLA treatment",
  "avFallback.billing.rebooking": "Rebooking",
  "avFallback.billing.noneBoolean": "No · false",
  "avFallback.billing.sameBooking": "No · same booking",
  "avFallback.billing.slaUpdatedEta":
    "On-time performance uses the updated ETA",
  "avFallback.billing.note":
    "Billing differentiates AV and human fallback fulfillment internally, but the tenant is not charged extra and SLA uses the revised ETA.",
  "avFallback.billing.noSurcharge": "No",
  "avFallback.billing.noSurchargeLong": "No surcharge · no extra charge",
  "tenantMessageCode.sandbox_fulfillment.tesla_av_active":
    "This booking is currently assigned to autonomous-vehicle fulfillment. Use the latest published ETA shown on this booking.",
  "tenantMessageCode.sandbox_fulfillment.human_fallback_active":
    "This booking was reassigned to a human driver to maintain service continuity. The original booking stays active and the fare remains unchanged.",
  "tenantMessageCode.sandbox_fulfillment.service_continues_with_human_driver":
    "This trip is continuing with a human driver for service continuity. The booking remains unchanged and the latest ETA on this page is authoritative.",
  "tenantMessageCode.sandbox_fulfillment.mixed_fulfillment_active":
    "This booking moved from autonomous to human fulfillment on the same trip chain. Use the updated ETA and billing treatment shown here.",
  "tenantMessageCode.sandbox_fulfillment.status_update_available":
    "A service status update is available for this booking. Use the latest fulfillment status and ETA shown here.",
  "tenantMessageCode.sandbox_fulfillment.trip_completed":
    "This trip completed on the original booking chain. Billing and reporting stay attached to the same booking.",
  "tenantMessageCode.sandbox_fulfillment.trip_cancelled":
    "This trip was cancelled. Booking, billing, and audit attribution remain attached to the original booking record.",
  "tenantMessageCode.sandbox_fulfillment.default":
    "Service status was updated for this booking. Use the tenant-safe fulfillment and ETA details shown on this page.",

  // ── login page ──
  "login.realm.tenant": "TENANT REALM",
  "login.title": "Tenant Console Sign-In",
  "login.subtitle":
    "Sign in with your organization's managed OIDC identity to access tenant operations, billing, and fulfillment controls.",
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
  "login.tenantIdLabel": "Tenant ID / Hint (Optional)",
  "login.tenantIdPlaceholder": "e.g. tenant-acme-001",
  "login.submit": "Sign in with OIDC",
  "login.securityNote":
    "Managed HttpOnly session cookies and same-origin CSRF protection are enforced. Browser clients never receive readable bearer tokens.",

  // ── password login (PWD-LOGIN-009) ──
  "login.password.divider": "Or sign in with email and password",
  "login.password.emailLabel": "Email",
  "login.password.passwordLabel": "Password",
  "login.password.signIn": "Sign in",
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

  // ── set/reset password (PWD-LOGIN-009) ──
  "passwordSetup.newPasswordLabel": "New password",
  "passwordSetup.confirmPasswordLabel": "Confirm new password",
  "passwordSetup.passwordHint":
    "Use at least 15 characters, or at least 8 if two-factor authentication is enabled on this account.",
  "passwordSetup.save": "Save password",
  "passwordSetup.mismatch": "The two passwords you entered do not match.",
  "passwordSetup.saved":
    "Your password has been saved. All existing sessions on this account have been signed out.",
  "passwordSetup.backToLogin": "Back to sign-in",

  "invite.title": "Activate your tenant account",
  "invite.description":
    "Choose how you want to sign in: continue with your organization's Google/OIDC identity, or set a password for this account.",
  "invite.googleCta": "Continue with Google / OIDC",
  "invite.passwordSectionTitle": "Or set a password",
  "invite.invalidLink":
    "This invitation link is missing or invalid. Ask your administrator to resend the invitation.",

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

  // ── formatters (i18n-fullsweep 20260614 finish) ──
  "formatters.notAvailable": "Not available",

  // ── approval-requests detail (TENANT-NAV-MODULE-GATING-AND-APPROVAL-DETAIL-20261209) ──
  "approvalRequestDetail.header.title": "Approval request {id}",
  "approvalRequestDetail.header.subtitle":
    "Status, approvers, decision history, and available actions from the tenant approval-request API.",
  "approvalRequestDetail.error.title": "Could not load this approval request",
  "approvalRequestDetail.error.body":
    "The tenant approval-request API returned an error. Try again later.",
  "approvalRequestDetail.timeout.breached": "Timeout breached",
  "approvalRequestDetail.summary.title": "Summary",
  "approvalRequestDetail.summary.booking": "Booking",
  "approvalRequestDetail.summary.order": "Order",
  "approvalRequestDetail.summary.created": "Created",
  "approvalRequestDetail.summary.timeout": "Timeout at",
  "approvalRequestDetail.summary.escalatedAt": "Escalated at",
  "approvalRequestDetail.summary.resolved": "Resolved at",
  "approvalRequestDetail.summary.escalationTarget": "Escalation target",
  "approvalRequestDetail.summary.ruleIds": "Matched rule IDs",
  "approvalRequestDetail.approvers.title": "Approvers",
  "approvalRequestDetail.approvers.resolved": "resolved",
  "approvalRequestDetail.approvers.empty": "No approvers are assigned.",
  "approvalRequestDetail.decisions.title": "Decision history",
  "approvalRequestDetail.decisions.empty": "No decisions recorded yet.",
  "approvalRequestDetail.actions.title": "Actions",
  "approvalRequestDetail.actions.none":
    "No actions are available while the request is {status}.",
  "approvalRequestDetail.action.approve": "Approve",
  "approvalRequestDetail.action.reject": "Reject",
  "approvalRequestDetail.action.escalate": "Escalate",
  "approvalRequestDetail.action.unsupported": "Unsupported action: {action}",
  "approvalRequestDetail.action.highRisk": "This action is high risk",
  "approvalRequestDetail.action.reasonRequiredHint":
    "A reason note is required and is recorded on the audit trail.",
  "approvalRequestDetail.action.optionalNote": "Optional note",
  "approvalRequestDetail.action.optionalNoteHint":
    "The reason note is optional and is recorded on the audit trail.",
  "approvalRequestDetail.action.reasonLabel": "Reason note",
  "approvalRequestDetail.action.cancel": "Cancel",
  "approvalRequestDetail.action.working": "Working…",
  "approvalRequestDetail.action.confirm": "Confirm",
  "approvalRequestDetail.action.failed": "Action failed: {message}",
} as const;

const zh: Record<keyof typeof en, string> = {
  "billing.generate.title": "產生帳單",
  "billing.generate.description":
    "選擇已關閉的帳務期間，依本租戶符合條件的已完程紀錄產生帳單。",
  "billing.generate.periodHelp":
    "請輸入台北時間 Asia/Taipei（UTC+08:00），期間結束時間須早於現在，可包含今天稍早已完程的紀錄。仍適用既有帳務權限與產生規則。",
  "billing.generate.start": "期間開始（台北時間）",
  "billing.generate.end": "期間結束（台北時間）",
  "billing.generate.submit": "產生帳單",
  "billing.generate.pending": "產生中…",
  "billing.generate.required": "請填寫有效的台北時間期間開始與結束日期時間。",
  "billing.generate.failed":
    "未能確認帳單結果，請先查看帳單清單再決定是否重新提交。",
  "billing.generate.unconfirmed":
    "伺服器未回傳帳單編號，請先開啟帳單清單確認結果，再決定是否重新提交。",
  "billing.generate.created": "帳單已產生，正在開啟已記錄的明細。",
  "billing.generate.open": "查看新產生的帳單",
  "billing.generate.unavailable": "目前無法產生帳單，請重新整理此頁。",
  "billing.generate.boundary":
    "此為本租戶內部帳務紀錄，不代表外部稅務開票或乘客扣款。",

  "platformNotice.section": "平台公告",
  "platformNotice.read": "已讀",
  "platformNotice.markRead": "標示已讀",
  "platformNotice.readNotAcknowledged": "讀取未獲確認",
  "passengers.form.reason": "原因",
  "passengers.form.save": "儲存",
  "passengers.form.saving": "儲存中…",
  "passengers.form.cancel": "取消",
  "passengers.form.close": "關閉",
  "passengers.form.confirm.deactivate":
    "確定停用這位乘客？既有預約與乘客歷史資料會保留。",
  "passengers.form.confirm.reactivate":
    "重新啟用這位乘客，讓建立預約時可以再次選取。",
  "passengers.form.unavailable":
    "目前無法執行此操作，請重新整理清單確認乘客最新狀態。",
  "passengers.form.notFound": "找不到這位乘客，請重新整理清單並再次選取。",
  "passengers.form.nameRequired": "請填寫乘客姓名。",
  "passengers.form.reasonRequired": "請填寫這次變更的原因。",
  "passengers.form.failed": "無法儲存乘客資料。已保留填寫內容，請稍後重試。",
  "passengers.form.success.create": "已新增乘客。",
  "passengers.form.success.edit": "已更新乘客資料。",
  "passengers.form.success.deactivate":
    "已停用乘客，既有預約與歷史資料已保留。",
  "passengers.form.success.reactivate": "已重新啟用乘客。",
  "invoices.mail.title": "帳單寄信",
  "invoices.mail.recipient":
    "寄送至此租戶已儲存的帳務聯絡信箱。重試沿用首次收件人。",
  "invoices.mail.loading": "正在讀取寄送狀態…",
  "invoices.mail.error":
    "無法完成請求，請確認帳務信箱、權限或郵件服務狀態後重新整理。",
  "invoices.mail.send": "寄送帳單信件",
  "invoices.mail.retry": "重試待寄信件",
  "invoices.mail.refresh": "更新寄送狀態",
  "invoices.mail.readOnly": "需帳務寫入權限才能寄送。",
  "invoices.mail.acceptedAt": "供應商接受時間",
  "invoices.mail.nextAttempt": "下次可重試時間",
  "invoices.mail.status.not_requested": "尚未要求寄送",
  "invoices.mail.status.queued": "排程中／寄送中",
  "invoices.mail.status.sent": "郵件供應商已接受，尚未確認收件匣收件",
  "invoices.mail.status.failed": "寄送嘗試失敗",
  "invoices.mail.outcome.started": "寄送中",
  "invoices.mail.outcome.sent": "供應商已接受",
  "invoices.mail.outcome.failed": "失敗",
  "invoices.mail.outcome.uncertain": "結果未確認",
  "invoices.mail.resend": "再寄一份",
  "invoices.mail.confirm":
    "確定要寄送新的一份至目前帳務信箱？先前寄送與嘗試紀錄會保留。",
  "invoices.mail.history": "近期寄送紀錄",
  "invoices.mail.uncertain":
    "目前無法確認結果。請重試同一請求以查詢或繼續寄送，不會另建寄送紀錄。",
  "app.title": "租戶後台",
  "app.description": "DRTS Phase 1 租戶管理工作台。",
  "shell.breadcrumb.home": "首頁",
  "shell.search": "搜尋叫車、乘客、對帳單、報表…",
  "shell.brand.sub": "租戶後台",
  "shell.context": "租戶工作台",
  "shell.env": resolveAuthoritativeShellEnv("zh"),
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
  "shell.identity.actor": "—",
  "shell.language.en": "English",
  "shell.language.zh": "繁體中文",
  "shell.language.switch": "切換語系",
  "shell.language.icon": "文/A",
  "shell.health.notChecked": "尚未檢查",
  "shell.health.checking": "API 檢查中",
  "shell.health.healthy": "API 正常",
  "shell.health.degraded": "API 降級",
  "shell.health.down": "API 中斷",
  "shell.health.unknown": "API 未知",
  "shell.health.lastChecked": "最近檢查",
  "status.order.dispatch_timeout": "派車逾時",
  "status.order.dispatch_failed": "派車失敗",
  "status.order.exception_hold": "異常暫留",
  "status.order.no_supply": "無可用運能",
  "status.order.redispatch_required": "需重新派車",
  "shell.nav.aria": "租戶後台導覽",
  "shell.nav.workspace": "工作面",
  "shell.nav.directory": "資料維護",
  "shell.nav.access": "帳號與權限",
  "shell.nav.notifications": "通知與 SLA",
  "shell.nav.finance": "帳務與治理",
  "shell.nav.integration": "整合",
  "shell.nav.system": "系統",

  "nav.home": "首頁",
  "nav.bookings": "訂單",
  "nav.newBooking": "新增訂單",
  "nav.passengers": "乘客",
  "nav.addresses": "地址簿",
  "nav.costCenters": "成本中心",
  "nav.rules": "審批與配額",
  "nav.users": "人員與角色",
  "nav.sessions": "工作階段",
  "sessions.header.title": "租戶工作階段",
  "sessions.header.subtitle":
    "檢視租戶工作階段，必要時立即撤銷存取權限。系統不會顯示 token 或 credential。",
  "sessions.empty": "目前沒有可用的租戶工作階段。",
  "sessions.noAction": "無可用操作",
  "sessions.error.loadFailed": "無法載入租戶工作階段。",
  "sessions.table.subject": "主體",
  "sessions.table.authMethod": "驗證方式",
  "sessions.table.status": "狀態",
  "sessions.table.lastSeen": "最後活動時間",
  "sessions.table.expires": "到期時間",
  "sessions.table.action": "操作",
  "sessions.action.revoke": "撤銷",
  "sessions.action.reasonPlaceholder": "原因",
  "sessions.action.reasonAriaLabel": "撤銷 {subject} 的原因",
  "sessions.status.active": "使用中",
  "sessions.status.revoked": "已撤銷",
  "sessions.status.expired": "已過期",
  "sessions.status.compromised": "已被入侵",
  "nav.notifications": "通知",
  "nav.sla": "SLA",
  "nav.billing": "帳務概覽",
  "nav.invoices": "發票",
  "nav.reports": "報表",
  "nav.apiKeys": "API 金鑰",
  "nav.webhooks": "Webhook",
  "nav.integrationGovernance": "整合就緒度",
  "nav.featureFlags": "功能旗標",
  "nav.settings": "租戶設定",
  "nav.audit": "稽核",

  "dashboard.hero.eyebrow": "工作面",
  "dashboard.hero.title": "把租戶營運、帳務與整合狀態收斂到同一個工作面",
  "dashboard.hero.description":
    "首頁現在對齊 handoff packet：KPI 卡片、進行中訂單、帳務快照、statement 可見性，以及來自後端讀模型的整合提醒。",
  "dashboard.kpi.inProgress": "進行中",
  "dashboard.home.greeting": "您好，{name}",
  "dashboard.home.subtitle": "{date} · 本月 {count} 趟",
  "dashboard.action.help": "幫助中心",
  "dashboard.action.createBooking": "建立叫車",
  "dashboard.section.reminders": "提醒",
  "dashboard.col.pickup": "上車",
  "dashboard.kpi.todayCompleted": "今日完成",
  "dashboard.kpi.mtdUsage": "本月用量",
  "dashboard.kpi.currentInvoice": "當期帳單",
  "dashboard.section.activeBookings": "進行中訂單",
  "dashboard.section.activeBookingsSub":
    "這裡是執行中的履約佇列，不是只有入口卡片。",
  "dashboard.section.finance": "財務快照",
  "dashboard.section.financeSub":
    "發票、statement 與通知狀態留在首頁即可看到。",
  "dashboard.section.integration": "整合提醒",
  "dashboard.section.integrationSub":
    "checklist 與 readiness 狀態都保持後端權威。",
  "dashboard.col.booking": "訂單",
  "dashboard.col.passenger": "乘客",
  "dashboard.col.window": "時窗",
  "dashboard.col.status": "狀態",
  "dashboard.col.amount": "金額",
  "dashboard.col.period": "期別",
  "dashboard.col.driver": "司機",
  "dashboard.empty.activeBookings": "目前沒有進行中的訂單。",
  "dashboard.empty.statements": "目前快照沒有 tenant 可見的 statements。",
  "dashboard.link.openBookings": "查看訂單",
  "dashboard.link.newBooking": "建立叫車",
  "dashboard.link.openBilling": "前往帳務概覽",
  "dashboard.link.openGovernance": "前往整合就緒度",

  "bookingList.format.minutes": "{count} 分鐘",
  "bookingList.format.unknown": "未知",
  "bookingList.format.minutesAgo": "{value}前",
  "bookingList.format.hoursAgo": "{count} 小時前",
  "bookingList.format.daysAgo": "{count} 天前",
  "bookingList.format.ended": "已截止",
  "bookingList.format.remainingMinutes": "剩 {value}",
  "bookingList.format.remainingHoursMinutes": "剩 {hours} 小時 {minutes} 分鐘",
  "bookingList.actionDisabled.editWindowPassed": "編輯時窗已截止",
  "bookingList.actionDisabled.cancelWindowPassed": "取消時窗已截止",
  "bookingList.actionDisabled.workflowLocked": "工作流程不再接受租戶變更",
  "bookingList.actionDisabled.default": "無法操作",
  "bookingList.action.openDetail": "開啟明細",
  "bookingList.action.update": "編輯",
  "bookingList.action.cancel": "取消",
  "bookingList.action.create": "建立叫車",
  "bookingList.action.openOpsApproval": "營運審批",
  "bookingList.action.openOpsDispatch": "營運派遣",
  "bookingList.action.openIntegrationGovernance": "整合就緒度",
  "bookingList.action.resetFilters": "清除篩選",
  "bookingList.crossApp.approval": "開啟營運審批佇列",
  "bookingList.crossApp.dispatch": "開啟營運派遣佇列",
  "bookingList.sla.risk": "SLA 風險",
  "bookingList.sla.riskDetail": "需要重新派遣以保護此預約時窗。",
  "bookingList.sla.watch": "SLA 監控",
  "bookingList.sla.watchDetail": "上車時窗將在 {value}後開始。",
  "bookingList.sla.none": "目前沒有發布 SLA 警告。",
  "bookingList.subtype.creditCardAirport": "機場接送",
  "bookingList.subtype.enterprise": "企業派車",
  "bookingList.serviceBucket.businessDispatch": "商務派車",
  "bookingList.serviceBucket.standardTaxi": "一般計程車",
  "bookingList.serviceBucket.avPilot": "自駕車試營運",
  "bookingList.approvalState.not_required": "免審批",
  "bookingList.approvalState.pending": "待審批",
  "bookingList.approvalState.approved": "已核准",
  "bookingList.approvalState.rejected": "已拒絕",
  "bookingList.approvalState.blocked": "政策封鎖",
  "bookingList.approvalState.cancelled_by_re_evaluation": "重新評估後取消",
  "bookingList.source.forwarded": "轉派權威來源",
  "bookingList.source.external": "外部履約",
  "bookingList.source.owned": "DRTS 營運",
  "bookingList.value.noCostCenter": "無成本中心",
  "bookingList.empty.notProvisioned.title": "租戶設定尚未完成 provision",
  "bookingList.empty.notProvisioned.description":
    "在租戶治理與下游整合完成此工作區設定前，訂單將維持無法存取。",
  "bookingList.empty.permissionDenied.title": "你沒有檢視訂單的權限",
  "bookingList.empty.permissionDenied.description":
    "目前的租戶 actor 可進入介面，但此角色情境未獲授權存取訂單帳冊。",
  "bookingList.empty.externalUnavailable.title": "訂單資料暫時無法取得",
  "bookingList.empty.externalUnavailable.description":
    "上游依賴未及時回應。請重新整理本頁，若延遲持續請透過 ops 升級處理。",
  "bookingList.empty.fetchFailed.title": "訂單清單載入失敗",
  "bookingList.empty.fetchFailed.description":
    "頁面無法取得有效的租戶訂單快照。請重新整理，若持續失敗請檢查服務健康狀態。",
  "bookingList.empty.filteredEmpty.title": "沒有符合篩選條件的訂單",
  "bookingList.empty.filteredEmpty.description":
    "請嘗試放寬預約日期區間、清除狀態標籤，或回到所有服務類別。",
  "bookingList.empty.noData.title": "此租戶目前還沒有任何訂單",
  "bookingList.empty.noData.description":
    "這看起來是全新的租戶工作區。建立第一筆訂單，或等待上游訂單匯入填入此帳冊。",
  "bookingList.error.unknown": "未知的訂單錯誤。",
  "bookingList.window.to": "到 {value}",
  "bookingList.pill.age": "建立 {value}",
  "bookingList.pill.updated": "更新 {value}",
  "bookingList.pill.editable": "可編輯 {value}",
  "bookingList.pill.approval": "審批 {state}",
  "bookingList.tab.all": "全部",
  "bookingList.tab.live": "進行中",
  "bookingList.tab.reserve": "預約",
  "bookingList.tab.approval": "待審批",
  "bookingList.tab.done": "已完成",
  "bookingList.tab.cancel": "已取消",
  "bookingList.status.created": "已建立",
  "bookingList.status.recording_pending": "記錄處理中",
  "bookingList.status.ready_for_dispatch": "待派車",
  "bookingList.status.preassigned": "預先指派",
  "bookingList.status.assigned": "已派車",
  "bookingList.status.driver_accepted": "司機已接單",
  "bookingList.status.enroute_pickup": "前往上車",
  "bookingList.status.arrived_pickup": "司機已抵達",
  "bookingList.status.on_trip": "行程中",
  "bookingList.status.proof_pending": "行程結束處理中",
  "bookingList.status.completed": "已完成",
  "bookingList.status.cancelled": "已取消",
  "bookingList.status.redispatch_required": "需重新派車",
  "bookingList.status.dispatch_failed": "派車失敗",
  "bookingList.status.dispatch_timeout": "派車逾時",
  "bookingList.status.no_supply": "暫無可派車輛",
  "bookingList.status.delayed_queue": "延後排隊中",
  "bookingList.status.exception_hold": "異常暫停",
  "bookingList.column.booking": "訂單",
  "bookingList.column.type": "類型",
  "bookingList.column.route": "上車 → 下車",
  "bookingList.column.window": "時窗",
  "bookingList.column.passenger": "乘客",
  "bookingList.column.status": "狀態",
  "bookingList.header.title": "訂單",
  "bookingList.header.subtitle": "本月所有預約 · 含進行中與已完成",
  "bookingList.header.filter": "篩選",
  "bookingList.header.export": "匯出",
  "bookingList.header.exportDisabled": "匯出尚未開放",
  "bookingList.banner.degraded": "租戶訂單快照降級",
  "bookingList.filter.title": "篩選",
  "bookingList.filter.subtitle":
    "依訂單、單號或乘客搜尋，再以狀態、服務類別與預約日期區間縮小範圍。",
  "bookingList.filter.search": "搜尋",
  "bookingList.filter.searchPlaceholder": "訂單、單號、乘客",
  "bookingList.filter.serviceBucket": "服務類別",
  "bookingList.filter.allBuckets": "所有類別",
  "bookingList.filter.from": "起日",
  "bookingList.filter.to": "迄日",
  "bookingList.filter.pageSize": "每頁筆數",
  "bookingList.filter.apply": "套用篩選",
  "bookingList.filter.reset": "重設",
  "bookingList.table.title": "訂單 · 顯示 {shown} / 符合 {total}",
  "bookingList.table.subtitle": "第 {page} / {totalPages} 頁 · 快照 {snapshot}",
  "bookingList.footer.apiPage":
    "API 第 {page} 頁 · 快照筆數 {pageSize} · 總數 {total}",
  "bookingList.pagination.previous": "上一頁",
  "bookingList.pagination.next": "下一頁",

  "bookingDetail.tab.overview": "總覽",
  "bookingDetail.tab.timeline": "活動",
  "bookingDetail.tab.billing": "帳務",
  "bookingDetail.tab.audit": "稽核連結",
  "bookingDetail.section.trip": "行程摘要",
  "bookingDetail.section.tripSub":
    "服務類型、乘客、路線、成本中心與可編輯性放在同一區。",
  "bookingDetail.section.timeline": "跨 actor 時間線",
  "bookingDetail.section.timelineSub":
    "同一頁看 tenant、ops、platform 與 system 的事件。",
  "bookingDetail.section.billing": "帳務與 statements",
  "bookingDetail.section.billingSub":
    "相關 invoice 與 tenant 可見 statement 同頁呈現，不在 client 假算結算真相。",
  "bookingDetail.section.audit": "深連結與稽核範圍",
  "bookingDetail.section.auditSub":
    "需要追查時可直接跳 audit subset 或 approval rules。",
  "bookingDetail.empty.relatedInvoices": "這筆訂單目前沒有對應的發票資料。",
  "bookingDetail.empty.relatedStatements":
    "這筆訂單所在期別目前沒有對應的 tenant statements。",
  "bookingDetail.label.relatedInvoices": "相關發票",
  "bookingDetail.label.relatedStatements": "租戶可見 statements",
  "bookingDetail.label.readOnlyReason": "唯讀原因",
  "bookingDetail.label.editableUntil": "可編輯截止",
  "bookingDetail.label.approval": "審批狀態",
  "bookingDetail.hero.eyebrow": "訂單明細",
  "bookingDetail.hero.unavailableTitle": "{bookingId} 無法使用",
  "bookingDetail.hero.unavailableDescription":
    "租戶明細路由實作共用 EmptyReason 狀態，讓每種空、未就緒或不可用情況都維持明確。",
  "bookingDetail.hero.description":
    "訂單明細遵循 Tenant Console canvas：可編輯截止、審批狀態、司機指派、audit 子集、更新層級與動作描述子，都集中在同一個租戶擁有的畫面。",
  "bookingDetail.loading.title": "載入租戶訂單明細",
  "bookingDetail.loading.description":
    "明細路由正在水合 T5 租戶快照、動作描述子與 audit 內容。",
  "bookingDetail.loading.refreshTitle": "準備訂單明細",
  "bookingDetail.loading.refreshDescription":
    "載入目前訂單快照與更新中繼資料。",
  "bookingDetail.loading.statusTitle": "解析可編輯性",
  "bookingDetail.loading.statusDescription":
    "在畫面可互動前，取得動作描述子、可編輯截止時間與審批狀態。",
  "bookingDetail.empty.noData.title": "尚無訂單資料",
  "bookingDetail.empty.noData.body":
    "此租戶具備叫車存取權，但目前 workspace snapshot 尚無訂單紀錄。",
  "bookingDetail.empty.noData.cta": "建立叫車",
  "bookingDetail.empty.notProvisioned.title": "叫車模組尚未佈建",
  "bookingDetail.empty.notProvisioned.body":
    "租戶設定尚未完成；佈建完成前無法載入訂單明細。",
  "bookingDetail.empty.notProvisioned.cta": "開啟設定",
  "bookingDetail.empty.fetchFailed.title": "訂單快照無法載入",
  "bookingDetail.empty.fetchFailed.body":
    "後端請求在回傳可用讀模型前失敗。請重試，或到 audit lane 檢查最後成功的 mutation。",
  "bookingDetail.empty.fetchFailed.cta": "回到訂單",
  "bookingDetail.empty.permissionDenied.title": "目前身分無法讀取訂單明細",
  "bookingDetail.empty.permissionDenied.body":
    "訂單存在，但目前租戶 actor 沒有此紀錄的讀取範圍。",
  "bookingDetail.empty.permissionDenied.cta": "回到訂單",
  "bookingDetail.empty.externalUnavailable.title": "連結的外部系統不可用",
  "bookingDetail.empty.externalUnavailable.body":
    "租戶事實仍可讀取，但一個或多個外部派遣細節暫時無法刷新。",
  "bookingDetail.empty.externalUnavailable.cta": "開啟稽核",
  "bookingDetail.empty.filteredEmpty.title": "此深連結不再符合目前篩選",
  "bookingDetail.empty.filteredEmpty.body":
    "訂單明細路由有效，但周邊篩選脈絡已不包含預期的紀錄。",
  "bookingDetail.empty.filteredEmpty.cta": "重設訂單篩選",
  "bookingDetail.empty.driverNotEligible.title": "已指派司機不再符合資格",
  "bookingDetail.empty.driverNotEligible.body":
    "訂單仍存在，但目前司機資格狀態使畫面無法顯示完整即時指派快照。",
  "bookingDetail.empty.driverNotEligible.cta": "開啟稽核",
  "bookingDetail.empty.restoreLive": "還原 live 明細",
  "bookingDetail.empty.reason": "空狀態原因",
  "bookingDetail.command.acceptedTitle":
    "Command 已接受 · 等待外部確認 · {actionId}",
  "bookingDetail.command.acceptedHelp":
    "Audit link {auditId} 已指派。若狀態尚未推進，請保留此明細或在下一個 T5 cycle 後刷新。",
  "bookingDetail.command.defaultMessage":
    "租戶命令已接受，正在等待外部派遣確認。",
  "bookingDetail.refresh.kicker": "更新層級",
  "bookingDetail.refresh.title": "租戶訂單明細以 T5 更新",
  "bookingDetail.refresh.description":
    "此畫面是租戶慢速明細介面：自動更新較慢，仍可手動檢視，過期狀態必須明確標示。",
  "bookingDetail.refresh.t5": "T5 慢速",
  "bookingDetail.refresh.fresh": "最新快照",
  "bookingDetail.refresh.generatedAt": "產生時間",
  "bookingDetail.refresh.lastBookingUpdate": "最後訂單更新",
  "bookingDetail.refresh.source": "來源",
  "bookingDetail.refresh.manual": "手動更新",
  "bookingDetail.refresh.sourceLive": "即時租戶 API",
  "bookingDetail.refresh.manualHelp":
    "瀏覽器刷新、通知重新開啟，或 command receipt refresh",
  "bookingDetail.status.kicker": "狀態",
  "bookingDetail.status.title": "可編輯性與審批狀態",
  "bookingDetail.status.description":
    "依 Q-TEN05，可編輯性由動作描述子加上已發布的可編輯截止時間決定，而非僅憑狀態標籤推測。",
  "bookingDetail.status.editable": "可編輯",
  "bookingDetail.status.readOnly": "唯讀",
  "bookingDetail.status.bookingStatus": "訂單 {status}",
  "bookingDetail.status.approvalPendingTitle": "需審批狀態",
  "bookingDetail.status.approvalPendingHelp":
    "此訂單不能只因為尚未 terminal 就被視為可編輯。請等待審批，或使用 rules lane。",
  "bookingDetail.trip.workflowAria": "訂單工作流程狀態",
  "bookingDetail.trip.kicker": "行程脈絡",
  "bookingDetail.field.bookingId": "訂單 ID",
  "bookingDetail.field.orderId": "單號 ID",
  "bookingDetail.field.passenger": "乘客",
  "bookingDetail.field.phone": "電話",
  "bookingDetail.field.pickup": "上車",
  "bookingDetail.field.dropoff": "下車",
  "bookingDetail.field.windowStart": "時窗開始",
  "bookingDetail.field.windowEnd": "時窗結束",
  "bookingDetail.field.bookedBy": "預約人",
  "bookingDetail.field.onsiteContact": "現場聯絡人",
  "bookingDetail.field.costCenter": "成本中心",
  "bookingDetail.field.vehiclePreference": "車輛偏好",
  "bookingDetail.field.flightTerminal": "航班／航廈",
  "bookingDetail.field.notes": "備註",
  "bookingDetail.field.quoteFare": "報價車資",
  "bookingDetail.field.fareSource": "車資來源",
  "bookingDetail.field.pricingVersion": "定價版本",
  "bookingDetail.field.manualOverride": "手動覆寫",
  "bookingDetail.field.approval": "審批",
  "bookingDetail.field.benefitReference": "福利參照",
  "bookingDetail.field.assignmentStatus": "指派狀態",
  "bookingDetail.field.eta": "ETA",
  "bookingDetail.field.orderStatus": "訂單狀態",
  "bookingDetail.field.escalation": "升級",
  "bookingDetail.field.commandReceipt": "命令回執",
  "bookingDetail.value.tenantIntake": "租戶受理",
  "bookingDetail.value.notPublished": "未發布",
  "bookingDetail.value.noFlight": "無航班",
  "bookingDetail.value.noTerminal": "無航廈",
  "bookingDetail.value.noNotes": "無備註",
  "bookingDetail.value.none": "無",
  "bookingDetail.value.pendingTimestamp": "等待時間戳",
  "bookingDetail.value.activeAssignment": "司機指派中",
  "bookingDetail.value.noActiveAssignment": "尚未發布有效指派",
  "bookingDetail.value.liveEtaPending": "等待派遣讀模型提供即時 ETA",
  "bookingDetail.value.notActive": "未啟用",
  "bookingDetail.value.opsDeepLinkAvailable": "可開啟 Ops console 深連結",
  "bookingDetail.value.tenantOwner": "租戶明細仍是主要 owner view",
  "bookingDetail.value.noPendingReceipt": "無待處理回執",
  "bookingDetail.link.openPassenger": "開啟乘客目錄參照",
  "bookingDetail.link.openPickup": "開啟上車地址參照",
  "bookingDetail.link.openDropoff": "開啟下車地址參照",
  "bookingDetail.link.openCostCenter": "開啟成本中心治理",
  "bookingDetail.link.returnContext": "回到訂單清單脈絡",
  "bookingDetail.lifecycle.kicker": "生命週期",
  "bookingDetail.finance.kicker": "財務",
  "bookingDetail.assignment.kicker": "指派",
  "bookingDetail.assignment.title": "司機／車輛指派",
  "bookingDetail.assignment.description":
    "若派遣已附上履約段，租戶使用者可看到指派狀態，但不會取得派遣控制權。",
  "bookingDetail.actions.kicker": "操作",
  "bookingDetail.actions.title": "可用操作",
  "bookingDetail.actions.description":
    "命令面板依此訂單的動作描述子集合，呈現啟用、停用與隱藏狀態。",
  "bookingDetail.deepLinks.kicker": "深連結",
  "bookingDetail.deepLinks.auditSubsetLabel": "檢視 audit 子集",
  "bookingDetail.deepLinks.auditReceiptNote":
    "當 command 已接受時，可直接開啟 action receipt audit trail。",
  "bookingDetail.deepLinks.auditRealmNote":
    "Tenant audit 會保留 tenant、ops、platform 與 system 的 actor realm chips。",
  "bookingDetail.deepLinks.rulesLabel": "開啟審批規則",
  "bookingDetail.deepLinks.rulesNote":
    "使用 tenant rules lane 檢查目前套用到此訂單的審批邏輯。",
  "bookingDetail.deepLinks.opsLabel": "開啟 ops console 明細",
  "bookingDetail.deepLinks.opsNote":
    "Forwarded-authority 訂單需要派遣復原時，會在新分頁升級到 ops app。",
  "bookingDetail.deepLinks.crossAppNote":
    "當權限屬於 ops 或另一個部署時，跨 app 路由會在新分頁開啟。",
  "bookingDetail.boundary.title": "權限邊界",
  "bookingDetail.event.created": "訂單已建立",
  "bookingDetail.event.createdDetail": "預約時窗 {start} 至 {end}。",
  "bookingDetail.event.approval": "審批流程",
  "bookingDetail.event.approvalDetail":
    "審批狀態為 {state}。相關請求數：{count}。",
  "bookingDetail.event.driverAssigned": "司機指派中",
  "bookingDetail.event.driverAssignedDetail":
    "此訂單目前已附上有效履約段。目前讀模型尚未發布即時 ETA。",
  "bookingDetail.event.cancelled": "訂單已取消",
  "bookingDetail.event.cancelledDetail":
    "租戶取消已完成。Audit 會保留原因與 actor attribution。",
  "bookingDetail.event.completed": "行程已完成",
  "bookingDetail.event.completedDetail":
    "履約已完成。帳務與 audit 仍可從租戶擁有的路由存取。",
  "bookingDetail.event.snapshotUpdated": "工作流程快照已更新",
  "bookingDetail.event.snapshotUpdatedDetail": "目前訂單狀態為 {status}。",
  "bookingDetail.readOnly.pastEditableUntil":
    "租戶編輯時窗已關閉，因此此明細對更新命令為唯讀。",
  "bookingDetail.readOnly.bookingTerminal":
    "行程已結束。租戶使用者可檢視內容與 audit，但無法再變更訂單。",
  "bookingDetail.readOnly.onTripLocked":
    "司機工作流程已在進行中。後續應透過取消政策或 ops 升級處理，而非即時編輯。",
  "bookingDetail.readOnly.approvalPending":
    "此訂單需待審批結果，才能接受下一個更新命令。",
  "bookingDetail.readOnly.default": "此訂單目前沒有可用的租戶更新命令。",
  "bookingDetail.editWindow.noDeadlineEditable":
    "後端目前未提供此訂單的編輯截止時間。",
  "bookingDetail.editWindow.noDeadlineReadOnly":
    "即使後端未發布編輯截止時間，此訂單仍為唯讀。",
  "bookingDetail.editWindow.open": "租戶編輯時窗開放至 {time}{relative}。",
  "bookingDetail.editWindow.closed": "租戶編輯時窗已於 {time}{relative} 關閉。",
  "bookingDetail.approval.notRequired": "此訂單目前沒有啟用的審批關卡。",
  "bookingDetail.approval.pending": "派遣繼續前需要審批。",
  "bookingDetail.approval.approved": "審批關卡已通過，訂單可繼續。",
  "bookingDetail.approval.rejected": "審批已被拒絕。重新提交前請檢視規則。",
  "bookingDetail.approval.blocked": "政策封鎖目前阻止此訂單繼續進行。",
  "bookingDetail.approval.cancelledByReevaluation":
    "先前審批請求已因後續訂單變更而失效。",
  "bookingDetail.source.forwarded.badge": "轉派授權",
  "bookingDetail.source.forwarded.detail":
    "此訂單鏡像自外部平台權限 lane。租戶可見狀態仍可在此讀取，但不暴露司機指派或 adapter 內部狀態。",
  "bookingDetail.source.forwarded.boundary":
    "租戶路由只顯示 canonical booking 與 order record；adapter-native 狀態留在 ops 與 driver authority lanes。",
  "bookingDetail.source.external.badge": "外部履約",
  "bookingDetail.source.external.detail":
    "此訂單使用合作夥伴或外部履約路徑。租戶端狀態在此可見，但不暴露 adapter internals。",
  "bookingDetail.source.external.boundary":
    "租戶路由保留 canonical booking record；partner-side routing、sponsorship 與派遣協調留在此 surface 之外。",
  "bookingDetail.source.owned.badge": "DRTS 營運",
  "bookingDetail.source.owned.detail":
    "此訂單留在 DRTS-operated dispatch path，處理路由、履約與客戶更新。",
  "bookingDetail.source.owned.boundary":
    "租戶路由與 DRTS operations 共用同一個 owned booking lifecycle，因此政策允許時，可透過 tenant-safe commands 處理已發布狀態變更。",

  "bookingCommand.reason.pastEditableUntil": "租戶編輯時窗已關閉。",
  "bookingCommand.reason.pastCancelableUntil": "租戶取消時窗已關閉。",
  "bookingCommand.reason.bookingTerminal": "已完成或已取消的訂單為唯讀。",
  "bookingCommand.reason.onTripLocked": "行程中的訂單無法從租戶端變更。",
  "bookingCommand.reason.approvalPending": "此訂單需待審批結果才能再次變更。",
  "bookingCommand.reason.approvalNotRetryable":
    "此明細頁沒有可重試的審批流程步驟。",
  "bookingCommand.reason.backend": "後端原因：{code}",
  "bookingCommand.error.unknownUpdate": "未知的更新失敗。",
  "bookingCommand.error.unknownCancel": "未知的取消失敗。",
  "bookingCommand.receipt.updateCompleted":
    "更新已於 {time} 完成 · 可從租戶稽核路徑查看 audit。",
  "bookingCommand.receipt.cancelCompleted":
    "取消已於 {time} 完成 · 可從租戶稽核路徑查看 audit。",
  "bookingCommand.panel.title": "允許的租戶操作",
  "bookingCommand.panel.description":
    "此面板上的每個 CTA 都由訂單動作描述子驅動；停用動作會保留並顯示原因，而不是直接消失。",
  "bookingCommand.action.update": "更新訂單",
  "bookingCommand.action.cancel": "取消訂單",
  "bookingCommand.action.resubmitApproval": "重新送審",
  "bookingCommand.action.viewAudit": "查看稽核",
  "bookingCommand.note.editableUntil": "可編輯至 {value}{relative}。",
  "bookingCommand.note.cancelableUntil": "可取消至 {value}。",
  "bookingCommand.modal.close": "關閉",
  "bookingCommand.field.pickupAddress": "上車地址",
  "bookingCommand.field.dropoffAddress": "下車地址",
  "bookingCommand.field.notes": "備註",
  "bookingCommand.field.costCenter": "成本中心",
  "bookingCommand.field.vehiclePreference": "車輛偏好",
  "bookingCommand.field.cancelReason": "取消原因",
  "bookingCommand.submit.saving": "儲存中...",
  "bookingCommand.submit.save": "儲存變更",
  "bookingCommand.submit.cancelling": "取消中...",
  "bookingCommand.submit.confirmCancel": "確認取消",

  // ── costCenters (i18n-fullsweep 20260614) ──
  "costCenters.value.empty": "—",
  "costCenters.value.unlimited": "∞",
  "costCenters.header.title": "成本中心",
  "costCenters.header.subtitle": "部門、月配額與預設審批規則（Q-TEN11）",
  "costCenters.refresh.polling": "每 30 秒自動輪詢一次",
  "costCenters.refresh.requestedAt":
    "每 30 秒自動輪詢一次 · 最近請求 {requestedAt}",
  "costCenters.approval.subtype.airport": "機場",
  "costCenters.approval.subtype.overnight": "跨夜",
  "costCenters.approval.inherit.label": "沿用租戶規則",
  "costCenters.approval.inherit.meta":
    "此成本中心沒有明確的 code-targeted rule。",
  "costCenters.approval.missingMeta": "目前沒有可用的審批規則摘要。",
  "costCenters.approval.ruleCount": "{count} 條規則",
  "costCenters.approval.subtypeMeta": "{subtypes} 需要審批",
  "costCenters.approval.amountMeta": "> NT$ {amount} 需要審批",
  "costCenters.approval.warnMeta": "超額會警示，但不阻擋建立。",
  "costCenters.approval.blockMeta": "超額會直接阻擋建立。",
  "costCenters.approval.ownerMeta": "使用 cost_center_owner approver。",
  "costCenters.approval.fallbackMeta": "請到 /rules 查看命中的條件。",
  "costCenters.report.available.label": "可做成本中心切片",
  "costCenters.report.available.meta": "到 /reports 以成本中心範圍建立新報表。",
  "costCenters.report.jobCount": "{count} 份報表作業",
  "costCenters.report.jobCountToken": "報表作業",
  "costCenters.report.latestMeta": "{jobType} · 最新 {updatedAt}",
  "costCenters.report.historyMeta": "已有歷史作業引用此成本中心。",
  "costCenters.quota.bookingCount": "{count} 趟 / 月",
  "costCenters.quota.meta.pending": "配額切片尚未同步",
  "costCenters.quota.meta.inherited": "沿用租戶配額規則",
  "costCenters.quota.meta.amount": "{currency} {amount}",
  "costCenters.quota.meta.override": "成本中心直接覆寫",
  "costCenters.usage.label": "{count} 趟",
  "costCenters.usage.meta.pending": "配額使用資料尚未同步",
  "costCenters.usage.meta.remainingBookings": "{count} 趟剩餘 · {percent}%",
  "costCenters.usage.meta.remainingAmount": "{currency} {amount} 剩餘",
  "costCenters.usage.meta.inherited": "沿用租戶月配額",
  "costCenters.usage.meta.noLimit": "此成本中心沒有硬性上限",
  "costCenters.action.create": "新增",
  "costCenters.action.update": "更新",
  "costCenters.action.disable": "停用",
  "costCenters.action.reactivate": "重新啟用",
  "costCenters.action.refresh": "重新整理",
  "costCenters.action.clearFilters": "清空篩選",
  "costCenters.action.cancel": "取消",
  "costCenters.action.confirmDisable": "確認停用",
  "costCenters.action.saveUpdate": "儲存更新",
  "costCenters.action.createCenter": "建立成本中心",
  "costCenters.action.disableReasonRequired": "需要填寫停用原因",
  "costCenters.action.unavailable": "目前無法執行",
  "costCenters.risk.low": "低風險操作",
  "costCenters.risk.medium": "中風險操作",
  "costCenters.risk.high": "高風險操作",
  "costCenters.state.active": "啟用",
  "costCenters.state.disabled": "停用",
  "costCenters.state.activeMeta": "可用於新建立訂單與配額歸因。",
  "costCenters.state.disabledMeta": "停用後仍保留歷史歸因可見性。",
  "costCenters.empty.notProvisioned.title": "治理模組尚未開通",
  "costCenters.empty.notProvisioned.body":
    "租戶尚未完成成本中心治理初始設定。先建立第一個成本中心，再穩定配額與審批連結。",
  "costCenters.empty.fetchFailed.title": "成本中心目錄載入失敗",
  "costCenters.empty.fetchFailed.body":
    "頁面沒有拿到完整目錄。請重新整理；若持續失敗，再到 /audit 檢查最近的治理寫入與 API 錯誤。",
  "costCenters.empty.permissionDenied.title": "目前身分無法管理成本中心治理",
  "costCenters.empty.permissionDenied.body":
    "目前 actor 沒有可寫入的治理能力，因此不顯示租戶成本中心資料。",
  "costCenters.empty.externalUnavailable.title": "外部依賴暫時不可用",
  "costCenters.empty.externalUnavailable.body":
    "用於配額或報表切片的下游資料目前不穩定。可以先重整，或稍後再回來查看歸因與配額姿態。",
  "costCenters.empty.filteredEmpty.title": "目前篩選條件沒有命中任何成本中心",
  "costCenters.empty.filteredEmpty.body":
    "清空搜尋文字、放寬負責人篩選，或顯示停用列即可回到完整目錄。",
  "costCenters.empty.noData.title": "尚未建立任何成本中心",
  "costCenters.empty.noData.body":
    "這是 no_data 狀態。先建立第一個成本中心，再到 /rules 處理配額與審批連結，並到 /reports 查看報表歸因。",
  "costCenters.emptyReason.notProvisioned": "尚未開通",
  "costCenters.emptyReason.fetchFailed": "載入失敗",
  "costCenters.emptyReason.permissionDenied": "權限不足",
  "costCenters.emptyReason.externalUnavailable": "外部不可用",
  "costCenters.emptyReason.filteredEmpty": "篩選結果為空",
  "costCenters.emptyReason.noData": "無資料",
  "costCenters.empty.createFirst": "建立第一個成本中心",
  "costCenters.table.code": "代碼",
  "costCenters.table.name": "名稱",
  "costCenters.table.state": "狀態",
  "costCenters.table.owner": "負責人",
  "costCenters.table.quota": "配額",
  "costCenters.table.usage": "使用",
  "costCenters.table.approvalReports": "審批 / 報表",
  "costCenters.table.actions": "操作",
  "costCenters.table.descriptionMissing": "未填描述",
  "costCenters.owner.unassigned": "未指定",
  "costCenters.owner.assignable": "可改派租戶使用者",
  "costCenters.banner.partialLoad.title": "部分治理切片未完整載入",
  "costCenters.banner.refresh.title":
    "T5 更新層級：成本中心目錄、配額、規則與報表每 30 秒輪詢",
  "costCenters.banner.refresh.body":
    "{refreshMeta} · 最新配額更新 {latestQuotaAt} · 負責人連到 /users，審批規則連到 /rules，報表歸因連到 /reports。",
  "costCenters.kpi.total.label": "成本中心",
  "costCenters.kpi.total.meta": "目前租戶目錄總數",
  "costCenters.kpi.active.label": "啟用",
  "costCenters.kpi.active.meta": "停用列可透過獨立篩選顯示",
  "costCenters.kpi.overQuota.label": "超過配額",
  "costCenters.kpi.overQuota.meta": "超額列會以危險姿態標記",
  "costCenters.kpi.reports.label": "歸屬報表",
  "costCenters.kpi.reports.meta": "目前命中成本中心篩選的報表作業",
  "costCenters.filter.search": "搜尋",
  "costCenters.filter.searchPlaceholder": "搜尋代碼、名稱或負責人",
  "costCenters.filter.owner": "負責人",
  "costCenters.filter.ownerAll": "全部負責人",
  "costCenters.filter.showDisabled": "顯示停用成本中心",
  "costCenters.filter.emptyPreview": "空狀態原因預覽：",
  "costCenters.filter.emptyPreviewAuto": "auto",
  "costCenters.editor.title": "編輯器",
  "costCenters.editor.idleBody":
    "選擇新增、更新、停用或重新啟用。本頁所有 CTA 都由 availableActions 驅動，而不是在表格外硬寫按鈕。",
  "costCenters.form.disableReason": "停用原因",
  "costCenters.form.disableReasonPlaceholder":
    "例如：合併至新部門成本中心，或停用舊代碼",
  "costCenters.form.disableNote":
    "高風險操作需要原因。停用列仍會保留可見，並可透過停用篩選查看。",
  "costCenters.form.code": "代碼",
  "costCenters.form.codePlaceholder": "CC-FIN-04",
  "costCenters.form.name": "名稱",
  "costCenters.form.namePlaceholder": "財務處",
  "costCenters.form.description": "說明",
  "costCenters.form.descriptionPlaceholder":
    "描述此成本中心主要歸屬的差旅與使用情境",
  "costCenters.form.ownerUser": "負責租戶使用者",
  "costCenters.form.activeRow": "啟用目錄列",
  "costCenters.form.upsertNote": "中風險操作會直接發布 upsert command。",
  "costCenters.links.title": "跨應用深層連結",
  "costCenters.links.users":
    "追查負責租戶使用者、角色指派與成本中心 ownership。",
  "costCenters.links.rules":
    "查看 code-targeted rule、owner-based approver 與 precedence。",
  "costCenters.links.reports":
    "追查哪些報表作業使用此成本中心做期間或範圍歸因。",
  "costCenters.links.audit":
    "驗證 upsert_cost_center 與 disable_cost_center 的治理軌跡。",
  "costCenters.coverage.title": "涵蓋後續",
  "costCenters.coverage.summary": "{count} 個未解決的 legacy 值",
  "costCenters.coverage.unavailable": "尚未取得 coverage report",
  "costCenters.coverage.meta":
    "已解析 {resolved} / 共 {total} · 產生於 {generatedAt}",
  "costCenters.coverage.help":
    "這個切片用來判斷該建立新成本中心，還是擴充既有目錄。",
  "costCenters.coverage.samplesTitle": "未解決樣本",
  "costCenters.coverage.sampleOccurrences": " · {count} 筆",
  "costCenters.coverage.sampleSuggestion": " · 建議 {suggestion}",
  "costCenters.visibility.title": "停用可見性",
  "costCenters.visibility.summary": "{count} 個停用列",
  "costCenters.visibility.meta":
    "handoff packet 要求停用成本中心保留可見，並透過獨立篩選存取，而不是直接從目錄消失。",
  "costCenters.error.unknown": "未知的成本中心錯誤。",
  "costCenters.error.costCenterDirectory": "成本中心目錄：{message}",
  "costCenters.error.approvalRules": "審批規則：{message}",
  "costCenters.error.tenantUsers": "租戶使用者：{message}",
  "costCenters.error.coverageReport": "涵蓋率報告：{message}",
  "costCenters.error.reportJobs": "報表作業：{message}",
  "costCenters.error.quota": "{code} 配額：{message}",
  "costCenters.flash.validation.codeRequired": "成本中心代碼不可為空。",
  "costCenters.flash.validation.nameRequired": "成本中心名稱不可為空。",
  "costCenters.flash.validation.selectDisable": "請先選擇要停用的成本中心。",
  "costCenters.flash.validation.reasonRequired": "停用成本中心需要填寫原因。",
  "costCenters.flash.create.title": "已建立成本中心",
  "costCenters.flash.update.title": "已更新成本中心",
  "costCenters.flash.reactivate.title": "已重新啟用成本中心",
  "costCenters.flash.upsert.description":
    "{code} · {name} 已同步到租戶成本中心目錄。",
  "costCenters.flash.upsert.failureTitle": "無法儲存成本中心",
  "costCenters.flash.upsert.failureDescription": "無法儲存租戶成本中心。",
  "costCenters.flash.disable.title": "已停用成本中心",
  "costCenters.flash.disable.description":
    "{code} 已停用，後續新訂單不再接受此成本中心。",
  "costCenters.flash.disable.failureTitle": "無法停用成本中心",
  "costCenters.flash.disable.failureDescription": "無法停用租戶成本中心。",

  "integrationGovernance.error.unknown": "未知的整合就緒度錯誤。",
  "integrationGovernance.subsystem.apiKeys.label": "API 金鑰",
  "integrationGovernance.subsystem.apiKeys.fallback":
    "啟用金鑰、即將到期金鑰與缺少的 scope 覆蓋。",
  "integrationGovernance.subsystem.webhooks.label": "Webhook",
  "integrationGovernance.subsystem.webhooks.fallback":
    "Endpoint 數量、投遞失敗率與引擎可用性。",
  "integrationGovernance.subsystem.notifications.label": "通知路由",
  "integrationGovernance.subsystem.notifications.fallback":
    "Inbox、email 與 webhook 的已設定通道。",
  "integrationGovernance.subsystem.sla.label": "SLA 設定檔",
  "integrationGovernance.subsystem.sla.fallback":
    "等待、抵達與完成門檻會一起評估。",
  "integrationGovernance.subsystem.reports.label": "報表可用性",
  "integrationGovernance.subsystem.reports.fallback":
    "可執行工作與報表產物可用性。",
  "integrationGovernance.subsystem.modules.label": "模組啟用",
  "integrationGovernance.subsystem.modules.fallback":
    "租戶可見模組姿態與顯示狀態。",
  "integrationGovernance.subsystem.partnerEntries.label": "合作夥伴 entries",
  "integrationGovernance.subsystem.partnerEntries.fallback":
    "存在 entries 時的合作夥伴入口姿態。",
  "integrationGovernance.subsystem.partnerEntries.emptyBody":
    "此租戶尚未建立 partner entry，因此此 lane 會保持獨立狀態。",
  "integrationGovernance.missing.notProvisioned":
    "此子系統尚未為租戶 provision。",
  "integrationGovernance.missing.payload":
    "聚合 payload 未回傳此子系統。請確認上游 readiness evidence。",
  "integrationGovernance.empty.noData.title": "尚無就緒度資料",
  "integrationGovernance.empty.noData.body":
    "租戶路由已上線，但尚未發布聚合 readiness snapshot。",
  "integrationGovernance.empty.noData.action": "先建立 API 金鑰",
  "integrationGovernance.empty.notProvisioned.title": "需要首次設定",
  "integrationGovernance.empty.notProvisioned.body":
    "租戶已存在，但一個或多個整合 lane 仍需要首次 provision。",
  "integrationGovernance.empty.notProvisioned.action": "設定 Webhook",
  "integrationGovernance.empty.fetchFailed.title": "Snapshot 讀取失敗",
  "integrationGovernance.empty.fetchFailed.body":
    "聚合 readiness endpoint 這次未回傳可用 payload。",
  "integrationGovernance.empty.fetchFailed.action": "重新讀取 snapshot",
  "integrationGovernance.empty.permissionDenied.title": "讀取權限受限",
  "integrationGovernance.empty.permissionDenied.body":
    "目前 actor 可以進入 route shell，但無法讀取 readiness summary。",
  "integrationGovernance.empty.permissionDenied.action": "檢查租戶角色",
  "integrationGovernance.empty.externalUnavailable.title": "外部依賴不可用",
  "integrationGovernance.empty.externalUnavailable.body":
    "一個或多個提供聚合視圖的上游整合正在降級或離線。",
  "integrationGovernance.empty.externalUnavailable.action": "檢查投遞姿態",
  "integrationGovernance.empty.filteredEmpty.title": "目前篩選無結果",
  "integrationGovernance.empty.filteredEmpty.body":
    "路由本身正常，但目前篩選條件讓結果沒有任何 subsystem card。",
  "integrationGovernance.empty.filteredEmpty.action": "清除篩選",
  "integrationGovernance.empty.driverNotEligible.title":
    "僅司機適用的空狀態原因",
  "integrationGovernance.empty.driverNotEligible.body":
    "此全域 empty reason 不應用來驅動租戶整合治理。",
  "integrationGovernance.empty.driverNotEligible.action": "回就緒度",
  "integrationGovernance.status.ready": "就緒",
  "integrationGovernance.status.partial": "部分就緒",
  "integrationGovernance.status.blocked": "封鎖",
  "integrationGovernance.status.notProvisioned": "尚未 provision",
  "integrationGovernance.status.unknown": "狀態 {status}",
  "integrationGovernance.action.issueApiKey": "核發 API 金鑰",
  "integrationGovernance.action.createWebhook": "設定 Webhook",
  "integrationGovernance.action.updateNotifications": "設定通知",
  "integrationGovernance.action.updateSla": "設定 SLA",
  "integrationGovernance.action.createReport": "建立報表工作",
  "integrationGovernance.action.unknown": "動作 {action}",
  "integrationGovernance.action.unavailable": "不可用：{reason}",
  "integrationGovernance.emptyReason.noData": "無資料",
  "integrationGovernance.emptyReason.notProvisioned": "尚未開通",
  "integrationGovernance.emptyReason.fetchFailed": "讀取失敗",
  "integrationGovernance.emptyReason.permissionDenied": "權限不足",
  "integrationGovernance.emptyReason.externalUnavailable": "外部依賴不可用",
  "integrationGovernance.emptyReason.filteredEmpty": "篩選為空",
  "integrationGovernance.emptyReason.driverNotEligible": "司機不符資格",
  "integrationGovernance.emptyReason.unknown": "原因 {reason}",
  "integrationGovernance.state.ready.label": "完全就緒",
  "integrationGovernance.state.ready.body":
    "七個整合 lane 都由聚合 snapshot 回報為綠燈。",
  "integrationGovernance.state.firstSetup.label": "首次設定",
  "integrationGovernance.state.firstSetup.body":
    "租戶已存在，但每個追蹤 lane 仍需要首次設定。",
  "integrationGovernance.state.partial.label": "部分就緒",
  "integrationGovernance.state.partial.body":
    "部分 subsystem lane 仍是黃燈或紅燈，因此 follow-up action 會保留可見。",
  "integrationGovernance.crossApp.tenantGovernance":
    "在 Platform Admin 開啟租戶治理",
  "integrationGovernance.crossApp.webhookAudit":
    "在 Ops Console 開啟 webhook-linked audit lane",
  "integrationGovernance.crossApp.partnerOwnership":
    "在 Platform Admin 檢查 partner entry ownership",
  "integrationGovernance.crossApp.configure": "設定 {envVar} 以啟用此深連結。",
  "integrationGovernance.preview.current": "目前變體",
  "integrationGovernance.preview.preview": "預覽此 empty state",
  "integrationGovernance.tile.notProvisionedHint":
    "與 `no_data` 不同：此 lane 是刻意存在，但尚未 provision。",
  "integrationGovernance.tile.partnerHint":
    "Partner-linked 調查維持跨 app，並交接到 Platform Admin。",
  "integrationGovernance.tile.openModule": "開啟模組",
  "integrationGovernance.tile.inspect": "檢查 ->",
  "integrationGovernance.header.title": "整合就緒度",
  "integrationGovernance.header.subtitle":
    "aggregated readiness · 來自 GET /api/tenant/integration-governance/readiness (Q-TEN10 · 單一聚合 endpoint，非 6+ 個查詢)",
  "integrationGovernance.header.t5": "T5 慢速",
  "integrationGovernance.header.readyCount": "{ready} / {total} 就緒",
  "integrationGovernance.header.noSnapshot": "尚無 snapshot",
  "integrationGovernance.banner.title":
    "本頁透過 1 個 aggregated endpoint 拉資料 · 不是 6+ 個並行查詢",
  "integrationGovernance.banner.body":
    "UI 不應 orchestrate 多個無關 query。可操作 CTA 來自 backend 回傳的 action descriptor，refresh tier 固定為 tenant slow (T5)。",
  "integrationGovernance.empty.returnLive": "回到 live snapshot",
  "integrationGovernance.coverage.title": "EmptyReason 覆蓋",
  "integrationGovernance.coverage.body":
    "Reviewer 可透過 ?emptyReason=<reason> 從此路由預覽六種 tenant-relevant empty state。",
  "integrationGovernance.coverage.supported":
    "supported · no_data / not_provisioned / fetch_failed / permission_denied / external_unavailable / filtered_empty",
  "integrationGovernance.refreshTier.title": "刷新層級",
  "integrationGovernance.refreshTier.emptyBody":
    "即使目前路由正在渲染 empty variant，此畫面仍維持 T5 tenant-slow cadence。",
  "integrationGovernance.refreshTier.snapshotBody":
    "Packet §5.16 將此路由放在 T5。頁面明確呈現 cadence，而不是假裝 summary 是 real-time。",
  "integrationGovernance.refreshTier.cadence": "節奏 · T5 / 租戶慢速",
  "integrationGovernance.refreshTier.computedAt": "computedAt · {value}",
  "integrationGovernance.board.title": "聚合就緒度看板",
  "integrationGovernance.board.body":
    "七個 subsystem lane 由單一 readiness payload 渲染。Drill target 維持模組專屬，quick CTA 只在後端回傳 action descriptor 時出現。",
  "integrationGovernance.board.subsystemLanes": "7 個 subsystem lane",
  "integrationGovernance.board.snapshot": "snapshot {value}",
  "integrationGovernance.board.noFollowup": "無 follow-up action",
  "integrationGovernance.crossApp.title": "跨 app drill targets",
  "integrationGovernance.crossApp.body":
    "當下一步調查屬於其他 app，路由會以新分頁 deep-link 出去，而不是在本地假做 mirror。",
  "integrationGovernance.qa.title": "QA 變體",
  "integrationGovernance.qa.body":
    "此路由仍暴露六種 tenant-relevant `EmptyReason` preview，供 review coverage 使用。",
  "integrationGovernance.action.noData": "無資料",
  "integrationGovernance.refreshControl.snapshotPending": "尚未取得快照",
  "integrationGovernance.refreshControl.cadence": "T5 slow · 30 秒",
  "integrationGovernance.refreshControl.snapshot": "快照 {value}",
  "integrationGovernance.refreshControl.refreshing": "更新中...",
  "integrationGovernance.refreshControl.refresh": "立即刷新",

  "users.error.unknown": "未知的使用者管理錯誤。",
  "users.action.invite": "邀請",
  "users.action.resendInvite": "重送邀請",
  "users.action.updateRole": "更新角色",
  "users.action.suspend": "停用",
  "users.action.refresh": "重新整理",
  "users.action.unknown": "動作 {action}",
  "users.action.requiresReasonTitle": "{action} · 需要原因",
  "users.role.tenantAdmin": "tenant_admin",
  "users.role.operator": "operator",
  "users.role.finance": "finance",
  "users.role.viewer": "viewer",
  "users.status.active": "啟用中",
  "users.status.pendingInvite": "待接受邀請",
  "users.status.suspended": "已停用",
  "users.empty.notProvisioned.title": "尚未開通使用者管理",
  "users.empty.notProvisioned.body":
    "租戶角色目錄尚未準備完成，暫時無法建立或指派使用者。請先完成租戶存取開通。",
  "users.empty.fetchFailed.title": "使用者資料讀取失敗",
  "users.empty.fetchFailed.body":
    "後端快照未成功返回。請先重新整理；若持續失敗，再走稽核或支援流程。",
  "users.empty.permissionDenied.title": "目前身分無法檢視 /users",
  "users.empty.permissionDenied.body":
    "此路由僅開放 tc_admin。若這與預期不符，請檢查跨 app 稽核與 platform-admin 角色指派。",
  "users.empty.externalUnavailable.title": "外部身分依賴暫時不可用",
  "users.empty.externalUnavailable.body":
    "租戶名冊讀取受外部身分或 session 依賴影響。可先到稽核查看近期角色變更。",
  "users.empty.filteredEmpty.title": "目前篩選沒有任何成員",
  "users.empty.filteredEmpty.body":
    "目前角色或狀態篩選沒有命中任何成員。放寬條件後可回到完整名冊。",
  "users.empty.noData.title": "此租戶尚未有其他成員",
  "users.empty.noData.body":
    "目前只剩租戶管理員，或整份名冊尚未建立。可從邀請流程加入第一位 operator、finance 或 viewer。",
  "users.empty.refreshAction": "重新整理",
  "users.failure.source.users": "使用者",
  "users.failure.source.roles": "角色",
  "users.failure.reason.notProvisioned": "尚未開通",
  "users.failure.reason.fetchFailed": "讀取失敗",
  "users.failure.reason.permissionDenied": "權限不足",
  "users.failure.reason.externalUnavailable": "外部依賴不可用",
  "users.failure.reason.filteredEmpty": "篩選為空",
  "users.failure.reason.noData": "尚無資料",
  "users.identity.unknownActor": "未知",
  "users.identity.realmTenant": "租戶",
  "users.identity.actorChip": "{actor} / {realm} / {tenantId} / production",
  "users.identity.summaryUnavailable": "身分資訊不可用",
  "users.identity.summary": "{actor} · {authMode} · 角色={roles}",
  "users.header.title": "使用者",
  "users.header.subtitle":
    "僅 tc_admin 可操作 · tenant_admin / operator / finance / viewer",
  "users.banner.snapshot.title": "快照 {value}",
  "users.banner.snapshot.body":
    "刷新層級 T5 · {tier} · 頻率 {seconds}s · {summary}",
  "users.banner.identityFailed.title": "身分上下文讀取失敗",
  "users.banner.identityFailed.body":
    "IdentityContext 無法讀取，因此此頁改以租戶使用者快照推導租戶範圍。{message}",
  "users.banner.degraded.title": "此頁目前處於降級狀態",
  "users.strip.entry.label": "路由／入口",
  "users.strip.entry.value": "側邊欄 · 租戶存取管理",
  "users.strip.entry.body": "入口來自側邊欄或 action receipt 深連結。",
  "users.strip.identity.label": "標頭身分",
  "users.strip.roster.label": "名冊快照",
  "users.strip.roster.latestUpdate": "最近名冊更新 {value}",
  "users.strip.audit.label": "跨 app 稽核",
  "users.strip.audit.value": "租戶同分頁 · ops/platform 新分頁",
  "users.strip.audit.body":
    "跨 app 存取軌跡保持明確，讓租戶管理員追蹤平台側變更時不會失去目前名冊脈絡。",
  "users.count.users": "{count} 位使用者",
  "users.count.active": "{count} 位啟用中",
  "users.count.pendingInvite": "{count} 位待接受邀請",
  "users.count.suspended": "{count} 位已停用",
  "users.filters.title": "篩選",
  "users.filters.subtitle": "角色 + 狀態",
  "users.filters.role.label": "角色",
  "users.filters.role.hint": "依 packet §5.7，此路由必須支援按角色檢視名冊。",
  "users.filters.role.all": "全部角色",
  "users.filters.status.label": "狀態",
  "users.filters.status.hint": "active、invited、suspended 都必須可分辨。",
  "users.filters.status.all": "全部狀態",
  "users.metrics.title": "權限／更新",
  "users.metrics.subtitle": "tc_admin 防護 + T5 快照鮮度",
  "users.metrics.visibleRows": "可見列數",
  "users.metrics.assignableRoles": "可指派角色",
  "users.meta.primaryPersona": "主要角色",
  "users.meta.primaryPersonaValue": "僅 tc_admin",
  "users.meta.entryExit": "進入／離開",
  "users.meta.entryExitValue": "側邊欄 → /users · 僅稽核深連結",
  "users.meta.mustSupportActions": "必須支援的動作",
  "users.meta.refreshTier": "刷新層級",
  "users.meta.snapshotGenerated": "快照產生時間",
  "users.meta.freshnessSource": "鮮度／來源",
  "users.meta.staleAfter": "過期時間",
  "users.meta.tenantAudit": "租戶稽核",
  "users.tableCard.title": "租戶名冊",
  "users.tableCard.subtitle":
    "使用者 ID · 顯示名稱 · 電子郵件 · 角色 · 狀態 · 邀請時間 · 最後登入 · 更新",
  "users.table.name": "姓名",
  "users.table.email": "電子郵件",
  "users.table.role": "角色",
  "users.table.status": "狀態",
  "users.table.invitedAt": "邀請時間",
  "users.table.lastLogin": "最後登入",
  "users.table.updated": "更新",
  "users.table.actions": "操作",
  "users.roles.title": "角色目錄",
  "users.roles.subtitle": "角色目錄仍由後端擁有",
  "users.roles.assignable": "可指派",
  "users.roles.systemManaged": "僅系統管理",
  "users.roles.empty":
    "目前沒有角色目錄資料。此區等待後端角色目錄契約，而不再本地推導 empty reason。",
  "users.crossApp.title": "跨應用稽核",
  "users.crossApp.subtitle": "影響租戶存取的 ops 或平台操作會在新分頁開啟",
  "users.crossApp.linksLabel": "跨應用深連結",
  "users.crossApp.newTab": "新分頁",
  "users.crossApp.auditTitle": "Tenant Console 稽核",
  "users.crossApp.auditBody": "租戶擁有之使用者操作的同分頁篩選檢視",
  "users.contract.title": "操作契約",
  "users.contract.subtitle":
    "每個 CTA 都由 availableActions 決定；UI 不從角色推斷權限",
  "users.contract.inviteUser": "邀請使用者",
  "users.contract.updateRole": "更新角色",
  "users.contract.suspend": "停用",
  "users.contract.resendInvitation": "重送邀請",
  "users.contract.runtimePrimary": "由 runtime 決定的主要 CTA",
  "users.contract.notReturned": "目前快照未返回",
  "users.contract.rowLevel": "列層級 runtime 動作",
  "users.contract.highRisk": "高風險列動作",
  "users.contract.invitedRows": "受邀列會暴露重送邀請 affordance",
  "users.contract.disabled": "已停用 · {reason}",
  "users.refresh.summaryMissing": "後端未返回 refreshMetadata",
  "users.refresh.summary": "{freshness} · {source} · {staleAfter} 後過期",
  "users.refresh.freshness.fresh": "最新",
  "users.refresh.freshness.stale": "過期",
  "users.refresh.freshness.degraded": "降級",
  "users.refresh.freshness.unknown": "未知",
  "users.value.runtimeUnavailable": "runtime_unavailable",
  "users.value.none": "無",
  "users.mutation.validation.emailRequired": "請填寫電子郵件地址。",
  "users.mutation.validation.emailInvalid": "請輸入有效的電子郵件地址。",
  "users.mutation.validation.displayNameRequired": "請填寫顯示名稱。",
  "users.mutation.validation.roleRequired": "請選擇租戶角色。",
  "users.mutation.validation.userRequired": "缺少目標使用者。",
  "users.mutation.success.invite": "已發送邀請給 {email}。",
  "users.mutation.success.updateRole":
    "角色已更新為 {roleCode}，該使用者的既有連線已撤銷。",
  "users.mutation.success.suspend": "已停用使用者 {email} 並撤銷其既有連線。",
  "users.mutation.success.resendInvite": "已重新產生邀請並排入寄送。",
  "users.mutation.error.duplicateInvite":
    "此電子郵件已存在於本租戶中。若尚未接受邀請請改用「重送邀請」，或直接管理既有帳號。",
  "users.mutation.error.lastAdminRequired":
    "無法降級或停用最後一位啟用中的租戶管理員。請先指派另一位啟用中的租戶管理員。",
  "users.mutation.error.selfRoleChangeDenied":
    "無法變更自己的角色或帳號狀態，請由另一位租戶管理員執行此操作。",
  "users.mutation.error.selfElevationForbidden": "不允許自行提升角色權限。",
  "users.mutation.error.stepUpRequired":
    "此高權限使用者操作需要完成最新的二次驗證（Step-up）。",
  "users.mutation.error.permissionDenied": "您沒有管理租戶使用者的權限。",
  "users.mutation.error.authRequired": "登入工作階段已失效，請重新登入後再試。",
  "users.mutation.error.invitationNotPending":
    "僅限待接受邀請狀態的使用者才能重送邀請。",
  "users.mutation.error.identityAuthorityUnavailable":
    "身分驗證服務暫時無法連線，目前無法寄送邀請。",
  "users.mutation.error.userNotFound": "找不到指定的租戶使用者。",
  "users.mutation.error.roleUnsupported":
    "所選角色不受支援或不可指派給本租戶。",
  "users.mutation.error.validationFailed": "請確認輸入的使用者欄位後再試。",
  "users.mutation.error.validationDetail": "使用者管理輸入無效：{detail}",
  "users.mutation.error.actionFailedDetail": "{action}失敗：{detail}",
  "users.mutation.error.generic": "無法完成使用者管理操作，請稍後再試。",
  "users.modal.submitting": "送出中…",
  "users.modal.submit.invite": "發送邀請",
  "users.modal.submit.updateRole": "儲存角色",
  "users.modal.submit.suspend": "確認停用",
  "users.modal.submit.resendInvite": "確認重送邀請",
  "users.modal.close": "關閉",
  "users.modal.cancel": "取消",
  "users.modal.guard.lastAdmin":
    "此帳號是目前唯一啟用中的租戶管理員，後端防呆機制會拒絕降級或停用。",
  "users.modal.guard.selfChange":
    "此為您目前的登入帳號，後端防呆機制禁止變更自己的角色或狀態。",
  "users.modal.field.email": "公司電子郵件",
  "users.modal.field.emailPlaceholder": "member@company.com",
  "users.modal.field.displayName": "顯示名稱",
  "users.modal.field.displayNamePlaceholder": "請輸入姓名",
  "users.modal.field.role": "角色",
  "users.modal.field.newRole": "新角色",
  "users.modal.confirm.updateRole":
    "變更角色會立即撤銷該使用者的作用中工作階段，讓新權限生效。",
  "users.modal.confirm.suspend":
    "確定要停用 {name}（{email}）嗎？此動作會立即撤銷所有作用中工作階段並取消待接受邀請。",
  "users.modal.confirm.resendInvite":
    "確定要重新發送邀請給 {email} 嗎？先前的邀請連結將會失效。",
  "users.modal.invitationDeliveryMeta":
    "投遞狀態：{status} · 到期時間：{expiresAt}",

  "newBooking.program.creditCard": "信用卡／保險機場接送",
  "newBooking.program.enterprise": "企業派車",
  "newBooking.programSection.title": "方案專屬欄位",
  "newBooking.programSection.creditCardSub":
    "卡友／保險方案需要 benefit linkage 與機場旅程欄位。",
  "newBooking.programSection.enterpriseSub":
    "企業派車以成本中心、審批與現場交接欄位為主。",
  "newBooking.programField.benefitReference": "方案參考碼",
  "newBooking.programField.direction": "機場方向",
  "newBooking.programField.flightNo": "航班號碼",
  "newBooking.programField.terminal": "航廈",
  "newBooking.programField.luggageCount": "行李件數",
  "newBooking.programField.vehiclePreference": "車型偏好",
  "newBooking.programField.costCenter": "成本中心",
  "newBooking.programField.bookedByName": "代訂人姓名",
  "newBooking.programField.bookedByEmail": "代訂人 Email",
  "newBooking.programField.onsiteContact": "現場聯絡人",
  "newBooking.programField.onsitePhone": "現場電話",
  "newBooking.programHint.creditCard":
    "當訂單需要保留 issuer / sponsor 參考以供後續財務與 audit 追蹤時，請使用這個模式。",
  "newBooking.programHint.enterprise":
    "當訂單需要把成本中心與審批 metadata 帶入 billing / reporting 時，請使用這個模式。",
  "newBooking.validation.reservationWindowStartRequired":
    "請填寫預約時窗開始時間。",
  "newBooking.validation.reservationWindowEndRequired":
    "請填寫預約時窗結束時間。",
  "newBooking.validation.passengerNameRequired": "請填寫乘客姓名。",
  "newBooking.validation.passengerPhoneRequired": "請填寫乘客電話。",
  "newBooking.validation.pickupAddressRequired": "請填寫上車地址。",
  "newBooking.validation.dropoffAddressRequired": "請填寫下車地址。",
  "newBooking.validation.costCenterRequired": "請選擇成本中心。",
  "newBooking.validation.reservationWindowInvalid":
    "預約時窗開始與結束必須是有效日期時間。",
  "newBooking.validation.reservationWindowOrder":
    "預約時窗結束必須晚於開始時間。",
  "newBooking.validation.directionRequired": "機場接送訂單請選擇接機或送機。",
  "newBooking.validation.flightNoRequired": "機場接機訂單需要填寫航班號碼。",
  "newBooking.validation.bookedByPairRequired":
    "代訂人姓名與 Email 需同時填寫，或兩者都留空。",
  "newBooking.validation.onsiteContactPairRequired":
    "現場聯絡人與電話需同時填寫，或兩者都留空。",
  "newBooking.validation.estimatedAmountInvalid":
    "預估支出必須是有效且不小於 0 的金額。",
  "newBooking.validation.luggageCountInvalid": "行李件數必須是 0 以上的整數。",
  "newBooking.validation.pickupLatInvalid":
    "上車緯度若有填寫，必須是有效數字。",
  "newBooking.validation.pickupLngInvalid":
    "上車經度若有填寫，必須是有效數字。",
  "newBooking.validation.dropoffLatInvalid":
    "下車緯度若有填寫，必須是有效數字。",
  "newBooking.validation.dropoffLngInvalid":
    "下車經度若有填寫，必須是有效數字。",
  "newBooking.action.unavailable": "目前無法操作",
  "newBooking.action.refreshNow": "立即更新",
  "newBooking.action.clearShortcuts": "清除快捷內容",
  "newBooking.action.openCostCenters": "開啟成本中心",
  "newBooking.action.openPassengers": "開啟乘客",
  "newBooking.action.backBookings": "回到訂單清單",
  "newBooking.action.backList": "返回訂單列表",
  "newBooking.action.refresh": "刷新",
  "newBooking.action.reloading": "重新載入中...",
  "newBooking.action.cancel": "取消",
  "newBooking.action.submitCommand": "送出命令",
  "newBooking.action.noDraft": "暫不支援草稿",
  "newBooking.option.manualPassenger": "手動輸入乘客",
  "newBooking.option.manualPickup": "手動上車點",
  "newBooking.option.manualDropoff": "手動下車點",
  "newBooking.option.notSet": "未設定",
  "newBooking.option.pickup": "上車",
  "newBooking.option.dropoff": "下車",
  "newBooking.option.scheduled": "預約",
  "newBooking.option.immediate": "即時",
  "newBooking.option.selectCostCenter": "選擇成本中心",
  "newBooking.format.currencyMissing": "未提供",
  "newBooking.format.percentMissing": "不適用",
  "newBooking.format.datetimeUnknown": "未知",
  "newBooking.format.ageUnknown": "時間未知",
  "newBooking.format.justNow": "剛剛",
  "newBooking.format.secondsAgo": "{count} 秒前",
  "newBooking.format.minutesAgo": "{count} 分鐘前",
  "newBooking.format.hoursAgo": "{count} 小時前",
  "newBooking.direction.pickup": "上車",
  "newBooking.direction.dropoff": "下車",
  "newBooking.direction.unset": "未設定",
  "newBooking.decision.allow": "允許",
  "newBooking.decision.requireApproval": "需審批",
  "newBooking.decision.block": "已封鎖",
  "newBooking.decision.warn": "警告",
  "newBooking.decision.manualReview": "人工複核",
  "newBooking.impact.tenant": "租戶",
  "newBooking.impact.costCenter": "成本中心",
  "newBooking.impact.costCenterCode": "成本中心 {code}",
  "newBooking.refreshTier.manual": "手動",
  "newBooking.refreshTier.urgent": "緊急",
  "newBooking.refreshTier.fast": "快速",
  "newBooking.refreshTier.dispatch": "派遣",
  "newBooking.refreshTier.medium": "中等",
  "newBooking.refreshTier.mediumSlow": "中慢",
  "newBooking.refreshTier.slow": "慢速",
  "newBooking.error.policyPreviewUnknown": "未知政策預覽錯誤。",
  "newBooking.error.policyPreviewHttp": "政策預覽失敗 (HTTP {status})。",
  "newBooking.error.submitBlocked": "此叫車目前被租戶審批或額度政策阻擋。",
  "newBooking.error.createHttp": "建立叫車失敗 (HTTP {status})。",
  "newBooking.error.createUnknown": "未知叫車建立錯誤。",
  "newBooking.error.unknown": "未知錯誤",
  "newBooking.header.title": "建立叫車",
  "newBooking.header.subtitle":
    "代訂或本人 · 預約 / 即時 · 同步 command 模式 (Q-TEN04)",
  "newBooking.meta.command": "命令",
  "newBooking.meta.commandEndpoint":
    "POST /api/tenant/bookings/commands/create",
  "newBooking.meta.updateTier": "更新層級",
  "newBooking.meta.directoryCoverage": "目錄覆蓋",
  "newBooking.meta.requiredActions": "必備操作",
  "newBooking.meta.passengers": "乘客 {count}",
  "newBooking.meta.addresses": "地址 {count}",
  "newBooking.meta.costCenters": "成本中心 {count}",
  "newBooking.meta.noDraft": "暫不支援草稿",
  "newBooking.prefill.source": "來自租戶目錄的捷徑預填",
  "newBooking.prefill.passenger": "乘客 · {name}",
  "newBooking.prefill.pickup": "上車 · {name}",
  "newBooking.prefill.dropoff": "下車 · {name}",
  "newBooking.prefill.appliedTitle": "已套用目錄捷徑預填",
  "newBooking.health.degradedTitle": "部分建立訂單依賴目前降級",
  "newBooking.freshness.degradedTitle": "目錄快照目前降級",
  "newBooking.freshness.staleTitle": "目錄快照需要更新",
  "newBooking.freshness.body":
    "快照建立於 {age} · {timestamp} · 更新層級 {tier}",
  "newBooking.info.estimateTitle": "估算只用於預覽",
  "newBooking.info.estimateBody":
    "費用、額度影響與審批姿態可先預覽，但標準報價仍由後端擁有。",
  "newBooking.card.trip.title": "行程",
  "newBooking.card.trip.subtitle":
    "服務類型、乘客、預約時間與地址簿捷徑都在同一張表單完成。",
  "newBooking.card.pickupDropoff.title": "上車／下車",
  "newBooking.card.pickupDropoff.subtitle":
    "先選地址簿，再視需要直接微調，不另外開 geocoding flow。",
  "newBooking.serviceability.blockedTitle": "超出服務範圍",
  "newBooking.serviceability.providerOutageBlocked": "地址服務中斷。無法送出。",
  "newBooking.serviceability.providerOutageBody":
    "無法解析地址與落點。請稍後再試。",
  "newBooking.serviceability.coordinatesRequired": "必須提供座標",
  "newBooking.serviceability.blockedBody":
    "所選上車或下車點不在可服務範圍內。送出前請將地圖 pin 調整到涵蓋範圍內。後端會獨立再驗證此限制。",
  "newBooking.card.approval.title": "關聯與審批",
  "newBooking.card.approval.subtitle":
    "成本中心、財務欄位與代訂 metadata 都隨命令一起送出。",
  "newBooking.card.directory.title": "目錄內容",
  "newBooking.card.directory.subtitle":
    "這些是 handoff packet 指定的 in-app entry / exit points。",
  "newBooking.card.policy.title": "政策評估",
  "newBooking.card.policy.subtitle": "審批姿態與額度影響都直接來自後端預覽。",
  "newBooking.card.quota.title": "配額影響",
  "newBooking.card.quota.subtitle": "沿用後端預覽語彙，不用本地預估字典取代。",
  "newBooking.card.submit.title": "送出 command",
  "newBooking.card.submit.subtitle":
    "blocked outcome 在 client 端直接阻擋；approval-required 仍可送出，但 workflow 由後端擁有。",
  "newBooking.field.serviceSubtype": "服務子類型",
  "newBooking.field.timingMode": "時間模式",
  "newBooking.field.reservationStart": "預約開始",
  "newBooking.field.reservationEnd": "預約結束",
  "newBooking.field.passenger": "乘客",
  "newBooking.field.passengerName": "乘客姓名",
  "newBooking.field.passengerPhone": "乘客電話",
  "newBooking.field.savedPickup": "已存上車點",
  "newBooking.field.savedDropoff": "已存下車點",
  "newBooking.field.pickupAddress": "上車地址",
  "newBooking.field.dropoffAddress": "下車地址",
  "newBooking.field.pickupLat": "上車緯度",
  "newBooking.field.pickupLng": "上車經度",
  "newBooking.field.dropoffLat": "下車緯度",
  "newBooking.field.dropoffLng": "下車經度",
  "newBooking.field.estimatedSpend": "預估支出 ({currency})",
  "newBooking.field.notes": "備註",
  "newBooking.hint.passengerSelect": "為代客叫車選擇目錄乘客，或維持手動輸入。",
  "newBooking.hint.phoneFromDirectory": "乘客電話來自選取的目錄紀錄。",
  "newBooking.hint.phoneMissing": "這位乘客檔案沒有電話，請在此補上。",
  "newBooking.hint.phoneManual": "手動輸入乘客時需要直接聯絡電話。",
  "newBooking.check.signoffRequired": "需要簽核",
  "newBooking.check.expenseProofRequired": "需要費用佐證",
  "newBooking.kpi.directoryBacked": "目錄支援",
  "newBooking.kpi.savedPickupDropoff": "已存上下車點",
  "newBooking.kpi.canonicalSelector": "標準選擇器",
  "newBooking.empty.noData.title": "目前沒有可用的建立捷徑",
  "newBooking.empty.noData.body":
    "乘客與地址目錄都還沒有可用資料。先補齊租戶目錄，再回來建立訂單。",
  "newBooking.empty.notProvisioned.title": "成本中心尚未佈建",
  "newBooking.empty.notProvisioned.body":
    "這個路由需要標準成本中心目錄，否則叫車建立命令不能送出。",
  "newBooking.empty.fetchFailed.title": "建立訂單所需資料載入失敗",
  "newBooking.empty.fetchFailed.body":
    "至少一個必要目錄來源讀取失敗。請先刷新，確認資料恢復後再送出。",
  "newBooking.empty.permissionDenied.title": "目前身分沒有建立訂單權限",
  "newBooking.empty.permissionDenied.body":
    "後端拒絕目前身分的叫車建立權限。請與租戶管理員確認權限。",
  "newBooking.empty.externalUnavailable.title": "外部依賴暫時不可用",
  "newBooking.empty.externalUnavailable.body":
    "叫車命令依賴的上游服務暫時異常。等依賴恢復後刷新再重試。",
  "newBooking.empty.filteredEmpty.title": "預填捷徑已失效",
  "newBooking.empty.filteredEmpty.body":
    "乘客或地址的預填連結已經過期。清除捷徑脈絡後，從乾淨表單重新開始。",
  "newBooking.empty.driverNotEligible.title": "駕駛資格狀態不適用這個頁面",
  "newBooking.empty.driverNotEligible.body":
    "租戶叫車建立路由不使用駕駛資格狀態。",
  "newBooking.empty.reason": "空狀態原因",
  "newBooking.empty.messageCode": "messageCode: {code}",
  "newBooking.banner.passengerEmptyTitle": "乘客目錄為空",
  "newBooking.banner.passengerEmptyBody":
    "仍可手動輸入乘客，但 `/passengers` 才是 packet 指定的捷徑入口。",
  "newBooking.banner.addressEmptyTitle": "地址簿為空",
  "newBooking.banner.addressEmptyBody":
    "仍可手動輸入地址，但 `/addresses` 才是這個路由的標準捷徑來源。",
  "newBooking.policy.refreshing": "刷新中",
  "newBooking.policy.autoPreview": "自動預覽",
  "newBooking.policy.service": "服務",
  "newBooking.policy.direction": "方向",
  "newBooking.policy.passengerRole": "乘客角色",
  "newBooking.policy.estimatedSpend": "預估花費",
  "newBooking.policy.notPublished": "未發布",
  "newBooking.policy.failedTitle": "政策預覽失敗",
  "newBooking.policy.mode": "模式：{value}",
  "newBooking.policy.timeout": "逾時：{value} 小時",
  "newBooking.policy.fallback": "備援策略：{value}",
  "newBooking.policy.approver": "審批人 {index}",
  "newBooking.quota.period": "期別：{value}",
  "newBooking.quota.trigger": "觸發：{value}",
  "newBooking.quota.value": "使用前 {before} / {limit} · 使用後 {after}",
  "newBooking.quota.hint": "{dimension} · 剩餘 {percent} · {triggered}",
  "newBooking.quota.waitingTitle": "預覽等待完整叫車脈絡",
  "newBooking.quota.waitingBody":
    "先選成本中心並補齊核心欄位，才能計算配額影響。",
  "newBooking.submit.openingDetail": "開啟明細中...",
  "newBooking.submit.resource": "資源：{type} · {id}",
  "newBooking.submit.viewAudit": "查看稽核軌跡",
  "newBooking.submit.failedTitle": "建立訂單失敗",
  "newBooking.submit.fixHighlightedTitle": "請先處理高亮欄位",
  "newBooking.submit.submitting": "送出中...",
  "newBooking.submit.forApproval": "送出審批",
  "newBooking.submit.create": "建立叫車",

  "refreshControl.fresh": "最新快照",
  "refreshControl.stale": "過期快照",
  "refreshControl.degraded": "降級資料",
  "refreshControl.unknown": "鮮度未知",
  "refreshControl.refreshing": "刷新中",
  "refreshControl.refresh": "刷新",

  "partner.shell.navAria": "合作夥伴導覽",
  "partner.shell.badge": "合作夥伴模式",
  "partner.shell.entrySlug": "入口 Slug",
  "partner.shell.program": "方案",
  "partner.shell.bank": "銀行",
  "partner.shell.eligibility.none": "此 entry 不需要資格檢查。",
  "partner.shell.eligibility.bankCard": "建立訂單前需要完成卡片內嵌驗證。",
  "partner.shell.eligibility.reference": "建立訂單前需要完成參照 token 驗證。",
  "partner.shell.identity": "身分",
  "partner.shell.actor": "操作者",
  "partner.shell.authMode": "授權模式",
  "partner.shell.sessionValidUntil": "Session 有效至",
  "partner.shell.signingOut": "登出中...",
  "partner.shell.signOut": "登出合作夥伴",
  "partner.shell.topbarEyebrow": "受限合作夥伴外殼",
  "partner.shell.workspaceTitle": "合作夥伴工作區",
  "partner.shell.workspaceDescription":
    "合作夥伴工作區只開放 entry 範圍內的資格驗證與建立訂單。",
  "partner.shell.authority": "權限來源：`/api/tenant/*`",
  "partner.shell.noTenantAdminNav": "未暴露租戶管理導覽",
  "partner.public.title": "合作夥伴登入",
  "partner.public.description":
    "Repo-local 合作夥伴叫車入口。提交 entry slug 與合作夥伴 API 金鑰後，後端會核發 bootstrap session。",
  "partner.public.footer":
    "合作夥伴模式是受限介面：不暴露租戶治理、使用者、稽核、API 金鑰、Webhook 或設定。",
  "partner.nav.start.label": "開始",
  "partner.nav.start.note": "Entry 摘要、允許動作與合作夥伴安全邊界。",
  "partner.nav.eligibility.label": "資格",
  "partner.nav.eligibility.note": "建立訂單前，先驗證此 entry 的乘客資格。",
  "partner.nav.bookingNew.label": "新增訂單",
  "partner.nav.bookingNew.note": "使用已驗證資格建立合作夥伴標記訂單。",
  "partner.login.formAria": "合作夥伴登入",
  "partner.login.entrySlug": "入口 Slug",
  "partner.login.apiKey": "合作夥伴 API 金鑰",
  "partner.login.entrySlugPlaceholder": "例如 acme-airport-vip",
  "partner.login.apiKeyPlaceholder": "由平台管理員提供",
  "partner.login.errorFailed": "合作夥伴登入失敗（HTTP {status}）。",
  "partner.login.errorUnknown": "未知的登入失敗。",
  "partner.login.submitting": "正在建立合作夥伴 session...",
  "partner.login.submit": "開始合作夥伴 session",
  "partner.login.callout.title": "合作夥伴憑證由平台管理員核發",
  "partner.login.callout.description":
    "每個 entry 都有一個 slug 與一個以上的 API 金鑰。請將 API 金鑰視為共用密鑰；若外洩請透過 platform-admin 輪替。",
  "partner.login.callout.entrySlug":
    "Entry slug 是合作夥伴進入此叫車介面的公開識別碼。",
  "partner.login.callout.apiKey":
    "API key 是 bootstrap secret。後端驗證後會核發 bearer token，權限只限 entry、資格驗證與建立訂單。",
  "partner.login.callout.boundary":
    "合作夥伴模式不會繼承租戶管理權限；此介面沒有使用者、稽核、整合或設定存取。",
  "partner.login.backHome": "回租戶管理首頁",
  "partner.start.hero.eyebrow": "合作夥伴工作區",
  "partner.start.hero.title": "{name} 已登入。",
  "partner.start.hero.description":
    "合作夥伴模式僅開放資格驗證與合作夥伴標記訂單建立。租戶治理刻意不出現在此介面。",
  "partner.start.entry.kicker": "入口",
  "partner.start.entry.title": "Entry 註冊快照",
  "partner.start.entry.description":
    "後端核發的 entry 紀錄。合作夥伴模式只讀取，不會編輯。",
  "partner.start.field.displayName": "顯示名稱",
  "partner.start.field.slug": "Slug",
  "partner.start.field.partnerCode": "合作夥伴代碼",
  "partner.start.field.program": "方案",
  "partner.start.field.bank": "銀行",
  "partner.start.field.subtype": "服務子類型",
  "partner.start.field.authMode": "授權模式",
  "partner.start.field.status": "狀態",
  "partner.start.eligibility.kicker": "資格",
  "partner.start.eligibility.requiredTitle": "需要資格驗證",
  "partner.start.eligibility.notRequiredTitle": "不需要資格檢查",
  "partner.start.eligibility.requiredDescription":
    "請先執行資格驗證；只有 `eligible` 判定會解鎖合作夥伴建立訂單。",
  "partner.start.eligibility.notRequiredDescription":
    "此 entry 設定為 `eligibility_mode = none`。建立訂單時不需要 eligibility verification。",
  "partner.start.eligibility.mode": "資格模式",
  "partner.start.eligibility.open": "開啟資格驗證",
  "partner.start.eligibility.skip": "略過並建立訂單",
  "partner.start.booking.kicker": "訂單",
  "partner.start.booking.title": "合作夥伴標記訂單建立",
  "partner.start.booking.description":
    "從此介面建立的訂單會標記 `partnerEntrySlug`；通過驗證時也會標記 `eligibilityVerificationId`，讓下游稽核與帳務保留合作夥伴來源。",
  "partner.start.booking.subtypeFixed": "服務子類型由 entry 紀錄固定。",
  "partner.start.booking.backendOwnsFare":
    "報價權限由後端擁有；合作夥伴模式不設定車資。",
  "partner.start.booking.negativeStops":
    "負向路徑（拒絕、不符合資格或降級）都會在建立前停止。",
  "partner.start.booking.open": "開啟建立訂單",
  "partner.start.boundary.kicker": "邊界",
  "partner.start.boundary.title": "合作夥伴模式不能存取什麼",
  "partner.start.boundary.description":
    "外殼沒有這些頁面的導覽項目；路由邊界會清楚呈現。",
  "partner.start.boundary.users": "無租戶使用者或角色指派。",
  "partner.start.boundary.admin": "無 API 金鑰、Webhook、稽核紀錄或設定。",
  "partner.start.boundary.billing": "無租戶帳務或整合就緒度。",
  "partner.start.boundary.ops": "無履約覆寫或派遣權限。",
  "partner.start.inactive.title": "Entry 狀態已標記",
  "partner.start.inactive.description":
    "Entry 狀態為「{status}」。在 platform admin 重新啟用前，建立訂單會失敗。",
  "partner.eligibility.hero.eyebrow": "資格",
  "partner.eligibility.hero.title": "驗證此合作夥伴 entry 的乘客資格。",
  "partner.eligibility.hero.description":
    "這裡回傳的驗證紀錄是合作夥伴建立訂單的權威關卡。只有 `eligible` 判定才會解鎖訂單。",
  "partner.eligibility.none.title": "不需資格檢查",
  "partner.eligibility.none.description":
    "此 entry 設定為 `eligibility_mode = none`。建立訂單時會直接接受合作夥伴來電者，無需驗證。",
  "partner.eligibility.inline.title": "卡片內嵌驗證",
  "partner.eligibility.inline.description":
    "需要卡號末四碼與持卡人姓名。後端會雜湊參照資料；此介面不會保存原始卡片資料。",
  "partner.eligibility.reference.title": "參照 token 驗證",
  "partner.eligibility.reference.description":
    "需要 reference token 與福利參照。選填航班編號可協助 issuer 參照查找。",
  "partner.eligibility.negative.title": "負向路徑是明確的",
  "partner.eligibility.negative.description":
    "驗證紀錄可能判定為 `eligible`、`ineligible` 或 `manual_review`。兩種負向結果都不會默默進入建立訂單。",
  "partner.eligibility.negative.eligible":
    "eligible：解鎖建立訂單，並將 verification id 標記到訂單。",
  "partner.eligibility.negative.ineligible":
    "ineligible：拒絕建立訂單；合作夥伴會看到 issuer reason code，且必須更換輸入後才能重試。",
  "partner.eligibility.negative.manualReview":
    "manual_review：訂單會停留在降級模式；乘客使用權益前需要 ops 審核。",
  "partner.eligibility.formAria": "合作夥伴資格驗證",
  "partner.eligibility.form.cardLast4": "卡號末四碼",
  "partner.eligibility.form.cardholderName": "持卡人姓名",
  "partner.eligibility.form.referenceToken": "參照 token",
  "partner.eligibility.form.benefitReference": "福利參照",
  "partner.eligibility.form.flightNoOptional": "航班編號（選填）",
  "partner.eligibility.form.errorFailed": "資格驗證失敗（HTTP {status}）。",
  "partner.eligibility.form.errorUnknown": "未知的資格驗證失敗。",
  "partner.eligibility.form.submitting": "資格驗證中...",
  "partner.eligibility.form.submit": "驗證資格",
  "partner.eligibility.status.eligible.heading": "資格已通過",
  "partner.eligibility.status.eligible.guidance":
    "已解鎖建立訂單。verification id 會自動標記到訂單。",
  "partner.eligibility.status.ineligible.heading": "資格未通過",
  "partner.eligibility.status.ineligible.guidance":
    "建立訂單仍會封鎖。請乘客提供有效參照，或聯絡合作夥伴支援。",
  "partner.eligibility.status.manualReview.heading": "需要人工審核",
  "partner.eligibility.status.manualReview.guidance":
    "建立訂單仍會封鎖，直到 ops 處理此驗證的人工審核項目。",
  "partner.eligibility.result.verificationId": "驗證 id",
  "partner.eligibility.result.decisionSource": "判定來源",
  "partner.eligibility.result.reasonCode": "原因代碼",
  "partner.eligibility.result.adapter": "轉接器",
  "partner.eligibility.result.attempts": "嘗試次數",
  "partner.eligibility.result.verifiedAt": "驗證時間",
  "partner.eligibility.result.continue": "繼續建立訂單",
  "partner.bookingNew.hero.eyebrow": "新增訂單",
  "partner.bookingNew.hero.title": "建立合作夥伴標記訂單。",
  "partner.bookingNew.hero.description":
    "需要填寫上車、下車、預約時窗、乘客聯絡方式與選填備註。後端會自動標記 `partnerEntrySlug`；通過驗證時也會標記 `eligibilityVerificationId`。",
  "partner.bookingNew.blocked.title": "建立訂單已封鎖",
  "partner.bookingNew.blocked.description":
    "Entry 狀態為「{status}」。建立合作夥伴訂單前，請先聯絡 platform admin。",
  "partner.bookingNew.requiresEligibility.title": "需要資格驗證",
  "partner.bookingNew.requiresEligibility.description":
    "此 entry 在建立訂單前需要 eligibility verification id。請先執行資格驗證再繼續。",
  "partner.bookingNew.service.kicker": "服務",
  "partner.bookingNew.service.title": "Entry 固定服務子類型：{subtype}",
  "partner.bookingNew.service.description":
    "服務子類型由合作夥伴 entry 註冊擁有，無法從此介面編輯。報價權限僅由後端管理。",
  "partner.bookingNew.negative.title": "負向路徑不會進入建立",
  "partner.bookingNew.negative.description":
    "若後端以 `partner_entry_inactive`、`eligibility_required`、`eligibility_ineligible` 或 `eligibility_manual_review` 拒絕訂單，介面會回傳拒絕原因，且不會默默回退到租戶管理路徑。",
  "partner.bookingForm.aria": "合作夥伴建立訂單",
  "partner.bookingForm.errorFailed": "建立訂單失敗（HTTP {status}）。",
  "partner.bookingForm.errorUnknown": "未知的建立訂單失敗。",
  "partner.bookingForm.section.pickup": "上車",
  "partner.bookingForm.section.dropoff": "下車",
  "partner.bookingForm.section.reservation": "預約時窗",
  "partner.bookingForm.section.passenger": "乘客",
  "partner.bookingForm.section.optional": "選填資訊",
  "partner.bookingForm.section.eligibility": "資格綁定",
  "partner.bookingForm.pickupAddress": "上車地址",
  "partner.bookingForm.pickupLat": "上車緯度",
  "partner.bookingForm.pickupLng": "上車經度",
  "partner.bookingForm.dropoffAddress": "下車地址",
  "partner.bookingForm.dropoffLat": "下車緯度",
  "partner.bookingForm.dropoffLng": "下車經度",
  "partner.bookingForm.windowStart": "時窗開始",
  "partner.bookingForm.windowEnd": "時窗結束",
  "partner.bookingForm.passengerName": "乘客姓名",
  "partner.bookingForm.passengerPhone": "乘客電話",
  "partner.bookingForm.benefitReference": "福利參照",
  "partner.bookingForm.flightNo": "航班編號",
  "partner.bookingForm.terminal": "航廈",
  "partner.bookingForm.notes": "備註",
  "partner.bookingForm.eligibilityRequired":
    "Eligibility verification id（必填）",
  "partner.bookingForm.eligibilityOptional":
    "Eligibility verification id（選填）",
  "partner.bookingForm.creating": "建立訂單中...",
  "partner.bookingForm.create": "建立訂單",
  "partner.bookingConfirm.hero.eyebrow": "訂單已確認",
  "partner.bookingConfirm.hero.title": "Booking {bookingId} 已建立。",
  "partner.bookingConfirm.hero.description":
    "合作夥伴來電者可用此確認作為受理證明。此介面的變更僅透過租戶允許的命令執行。",
  "partner.bookingConfirm.identity.kicker": "身分",
  "partner.bookingConfirm.identity.title": "已記錄合作夥伴來源",
  "partner.bookingConfirm.identity.description":
    "此訂單現已帶有合作夥伴來源。下游稽核、帳務與報表都會保留 entry slug。",
  "partner.bookingConfirm.field.bookingId": "訂單 id",
  "partner.bookingConfirm.field.orderId": "單號 id",
  "partner.bookingConfirm.field.status": "訂單狀態",
  "partner.bookingConfirm.field.subtype": "服務子類型",
  "partner.bookingConfirm.field.window": "預約時窗",
  "partner.bookingConfirm.field.pickup": "上車",
  "partner.bookingConfirm.field.dropoff": "下車",
  "partner.bookingConfirm.field.passenger": "乘客",
  "partner.bookingConfirm.subtypeMismatch": "服務子類型不一致",
  "partner.bookingConfirm.callout.title": "合作夥伴模式接下來能與不能做什麼",
  "partner.bookingConfirm.callout.description":
    "合作夥伴介面止於建立訂單。更新與取消命令屬於租戶管理或 ops 權限。",
  "partner.bookingConfirm.callout.showConfirmation":
    "合作夥伴可向乘客出示此確認。",
  "partner.bookingConfirm.callout.noEdit":
    "合作夥伴無法從此介面編輯、取消或覆寫訂單。",
  "partner.bookingConfirm.callout.contact":
    "如需變更，請持訂單 id 聯絡租戶管理員或 ops。",
  "partner.bookingConfirm.createAnother": "再建立一筆訂單",
  "partner.bookingConfirm.backWorkspace": "回合作夥伴工作區",

  "billing.title": "帳務概覽",
  "billing.subtitle": "計費檔案、當期用量、發票與對帳單",
  "billing.section.profile": "帳務設定檔",
  "billing.section.invoices": "近期發票",
  "billing.section.statements": "租戶可見對帳單",
  "billing.section.statementsSub":
    "由 `/api/tenant/statements` 讀取，畫面僅做只讀呈現。",
  "billing.empty.statements": "這個期別目前沒有對帳單。",
  "billing.col.statement": "對帳單",
  "billing.col.gross": "毛額",
  "billing.col.serviceFee": "服務費",
  "billing.col.subsidy": "補貼",
  "billing.col.net": "淨額",
  "billing.col.payoutStatus": "撥付狀態",

  // ── settings (i18n-fullsweep 20260614) ──
  "settings.value.notSet": "未設定",
  "settings.value.unassigned": "未指派",
  "settings.value.unlimited": "無上限",
  "settings.value.unknownError": "未知錯誤",
  "settings.error.moduleLoadFailed": "{module}：目前無法載入資料。",
  "settings.runtime.legacy": "舊版",
  "settings.consent.notConfigured": "尚未設定",
  "settings.quota.perMonthTrips": "{count} 趟 / 月",
  "settings.quota.perMonthAmount": "{currency} {amount} / 月",
  "settings.quota.tripsRemaining": "{count} 趟剩餘",
  "settings.quota.amountRemaining": "{currency} {amount} 剩餘",
  "settings.policy.apiKeyLifetime": "{days} 天 (最長 {max} 天)",
  "settings.policy.webhookRetry": "{count} 次重送",
  "settings.tooltip.refreshRuntime": "重新抓取目前 settings snapshot。",
  "settings.tooltip.moduleRoutePending":
    "此 module 仍由 settings posture 承接；尚未提供獨立 route。",
  "settings.tooltip.routePending":
    "此 module route 尚未落地；目前不提供站內跳轉。",
  "settings.tooltip.unresolved":
    "後端已提供此 action descriptor，但 settings 尚未定義 canonical 導向。",
  "settings.emptyReason.noData.title": "尚無租戶覆寫",
  "settings.emptyReason.noData.body":
    "新租戶尚未建立自訂通知與治理覆寫時，這是合法空狀態。",
  "settings.emptyReason.notProvisioned.title": "模組未開通",
  "settings.emptyReason.notProvisioned.body":
    "例如 webhook engine 或專屬通知 channel 尚未為此 tenant provision。",
  "settings.emptyReason.fetchFailed.title": "讀取失敗",
  "settings.emptyReason.fetchFailed.body":
    "後端無法提供目前篩選結果，必須顯示失敗原因，而不是假裝沒有資料。",
  "settings.emptyReason.permissionDenied.title": "權限不足",
  "settings.emptyReason.permissionDenied.body":
    "當前 actor 只有受限 posture，不能操作這個設定面或資料子集。",
  "settings.emptyReason.externalUnavailable.title": "外部依賴降級",
  "settings.emptyReason.externalUnavailable.body":
    "上游身分、通知或第三方 delivery 供應商異常時，要保留降級說明與 trace 入口。",
  "settings.emptyReason.filteredEmpty.title": "篩選後無結果",
  "settings.emptyReason.filteredEmpty.body":
    "目前篩選條件過窄，因此結果為空；這與真正沒有資料不同。",
  "settings.emptyReason.unsupported.title": "不支援的空狀態",
  "settings.emptyReason.unsupported.body":
    "tenant settings 僅支援 packet 定義的 6 種 EmptyReason；其餘值視為 contract mismatch。",
  "settings.tag.identity": "租戶身分",
  "settings.tag.billing": "計費設定",
  "settings.tag.notifications": "通知訂閱",
  "settings.tag.sla": "SLA 門檻",
  "settings.tag.governance": "整合治理",
  "settings.tag.quota": "租戶配額",
  "settings.tag.users": "租戶人員",
  "settings.tag.audit": "租戶稽核",
  "settings.surface.billingData": "計費資料",
  "settings.surface.notificationPrefs": "通知偏好",
  "settings.surface.sla": "SLA 設定",
  "settings.surface.apiKeys": "API 金鑰",
  "settings.surface.webhooks": "Webhook",
  "settings.surface.people": "人員與角色",
  "settings.notifications.lastUpdated": "最後更新 {time}",
  "settings.notifications.baselineShown":
    "尚未覆寫租戶訂閱，顯示治理基線 {time}",
  "settings.notifications.noEvents": "尚未設定任何通知事件",
  "settings.runtime.refreshTier": "更新層級",
  "settings.sitemap.general.title": "一般資料",
  "settings.sitemap.general.detail":
    "租戶代碼、計費資料、身分與預設 posture 留在此頁總覽；計費細節 route 尚未落地前，以本頁摘要承接。",
  "settings.sitemap.notifications.title": "通知與 SLA",
  "settings.sitemap.notifications.detail":
    "通知事件矩陣與 SLA 門檻屬獨立 module route；此頁只顯示 posture。",
  "settings.sitemap.integration.title": "整合預設",
  "settings.sitemap.integration.detail":
    "API key / webhook 治理留在 tenant app；feature rollout 與 platform-owned 變更從 cross-app trace 解釋。",
  "settings.sitemap.people.title": "人員、隱私、跨 app",
  "settings.sitemap.people.detail":
    "權限、隱私同意與 platform-owned 設定變更用 cross-app audit trace 串起來。",
  "settings.sitemap.featureVisibility.title": "功能可見性",
  "settings.sitemap.featureVisibility.detail":
    "feature visibility 是 read-scoped、platform-owned surface；settings 只保留治理脈絡與 new-tab trace。",
  "settings.deepLink.platformAudit.title": "平台稽核",
  "settings.deepLink.platformAudit.detail":
    "平台管理員變更 feature rollout、billing governance 或 rollout gate 時，trace 回 platform-owned audit。",
  "settings.deepLink.platformAudit.label": "前往 platform-admin /audit",
  "settings.deepLink.opsComplaints.title": "營運客訴/事件",
  "settings.deepLink.opsComplaints.detail":
    "若設定變更影響現場訂單或 webhook 投遞，cross-app 到 ops-console 追事故與人工處置。",
  "settings.deepLink.opsComplaints.label": "前往 ops-console /complaints",
  "settings.deepLink.rolloutTrace.title": "平台 rollout trace",
  "settings.deepLink.rolloutTrace.detail":
    "功能可見性是 platform-owned surface；本頁只保留 posture，若需追 tenant override 或 rollout gate，從 platform-admin 查看。",
  "settings.deepLink.rolloutTrace.label": "前往 platform-admin feature trace",
  "settings.header.title": "租戶設定",
  "settings.header.subtitle": "一般 · 通知預設 · 隱私 · 整合預設",
  "settings.tab.general": "一般",
  "settings.tab.notifications": "通知",
  "settings.tab.privacy": "隱私",
  "settings.tab.integration": "整合",
  "settings.banner.degraded.title": "部分 settings module snapshot 不是 fresh",
  "settings.banner.noActions.title": "目前 actor 沒有 backend 可用動作",
  "settings.banner.noActions.body":
    "settings CTA 直接取自各 module/list envelope 的 availableActions；若後端未提供，畫面會保守顯示 read-only。",
  "settings.banner.legacy.title": "部分 module 仍是 legacy payload",
  "settings.banner.legacy.body":
    "缺少 UiRefreshMetadata / ui-runtime envelope：{modules}",
  "settings.banner.errors.title": "部分設定資料無法載入",
  "settings.refresh.label": "更新快照",
  "settings.refresh.refreshing": "重新整理中…",
  "settings.field.tenantCode": "租戶代碼 · tenant_code",
  "settings.field.displayName": "顯示名稱 · display_name",
  "settings.field.taxId": "統一編號 · tax_id",
  "settings.field.billingContact": "計費聯絡人",
  "settings.field.defaultLocale": "預設語系 · default_locale",
  "settings.field.timezone": "預設時區 · timezone",
  "settings.status.cardTitle": "當期狀態",
  "settings.status.enabledModules": "啟用模組",
  "settings.status.quota": "配額",
  "settings.status.webhookSignature": "webhook 簽章",
  "settings.status.privacy": "隱私",
  "settings.status.privacyValue": "電話遮罩 · 中介轉接",
  "settings.status.consentVersion": "同意書版本",
  "settings.dl.authMode": "驗證模式",
  "settings.dl.roleSummary": "角色摘要",
  "settings.dl.billingEmail": "計費信箱",
  "settings.dl.billingAddress": "計費地址",
  "settings.dl.billingSnapshot": "計費快照",
  "settings.actions.cardTitle": "可用動作與 posture",
  "settings.actions.cardSubtitle":
    "header CTA 與下列模組捷徑全部取自 runtime `availableActions`。",
  "settings.sitemapCard.title": "設定 sitemap",
  "settings.sitemapCard.subtitle":
    "`/settings` 保留總覽；未落地 module 先回到本頁 posture 或 cross-app trace。",
  "settings.notifCard.subtitle": "事件代碼 · 路由 · 狀態",
  "settings.notifCard.empty": "尚未訂閱任何事件通知",
  "settings.slaCard.title": "SLA 與整合姿態",
  "settings.slaCard.subtitle": "等待 / 抵達 / 完成門檻 · 月配額姿態 · 治理預設",
  "settings.kpi.wait": "等候",
  "settings.kpi.waitSub": "等候門檻",
  "settings.kpi.arrival": "抵達",
  "settings.kpi.arrivalSub": "抵達門檻",
  "settings.kpi.completion": "完成",
  "settings.kpi.completionSub": "完成門檻",
  "settings.kpi.remainingQuota": "剩餘配額",
  "settings.sla.apiKeyLifetimeLabel": "API key 壽命",
  "settings.sla.webhookRetryLabel": "webhook 重送",
  "settings.sla.webhookBaselineLabel": "Webhook 基線",
  "settings.sla.webhookBaselineValue": "{count} 項",
  "settings.sla.enforcementLabel": "強制模式",
  "settings.sla.confirmedTripsLabel": "已確認趟次",
  "settings.sla.updatedLabel": "更新時間",
  "settings.deepLinkCard.title": "跨應用深層連結",
  "settings.deepLinkCard.subtitle":
    "platform-owned / ops-owned trace 一律 new tab；settings 保留 owner app 指向。",
  "settings.capabilityCard.title": "能力與整合準備",
  "settings.capabilityCard.subtitle":
    "租戶可用設定面 · webhook 基線 · onboarding checklist",
  "settings.capability.surfacesLabel": "可用設定面",
  "settings.capability.tenantStateLabel": "租戶狀態",
  "settings.capability.noPosture": "目前沒有可揭露的 posture 項目",
  "settings.capability.webhookBaselineLabel": "Webhook 基線事件",
  "settings.capability.noBaseline": "尚未發佈事件基線",
  "settings.checklist.bannerTitle": "整合準備仍有待辦",
  "settings.checklist.bannerBody":
    "{count} 項檢查仍需確認，保留 cutover 前的 capability framing。",
  "settings.checklist.empty": "目前沒有額外切換前檢查項目",
  "settings.emptyStateCard.title": "執行期空狀態",
  "settings.emptyStateCard.subtitle":
    "各 module 回傳的 `emptyState` 直接映射到畫面，不再用 query param 或本地假資料示範。",
  "settings.emptyStateCard.none":
    "目前沒有 module 回傳 `emptyState`；此頁維持正常 snapshot posture。",
  "settings.notifTable.event": "事件",
  "settings.notifTable.channel": "通道",
  "settings.notifTable.status": "狀態",
  "settings.notifTable.updated": "更新",
  "settings.notifTable.enabled": "啟用",
  "settings.notifTable.disabled": "停用",

  // ── webhooks (i18n-fullsweep 20260614) ──
  "webhooks.error.unknown": "未知錯誤",
  "webhooks.health.disabledAfterFailureCluster": "因失敗叢集而停用",
  "webhooks.health.manuallyPaused": "手動暫停",
  "webhooks.health.awaitingTestTraffic": "等待驗證流量",
  "webhooks.health.failedOfDeliveries":
    "{failures} 筆失敗 / {deliveries} 筆投遞",
  "webhooks.health.deliveriesHealthy": "{deliveries} 筆投遞 · 健康",
  "webhooks.health.healthy": "健康",
  "webhooks.lastActivity.delivered": "已投遞 {time}",
  "webhooks.lastActivity.attempt": "嘗試 {time}",
  "webhooks.lastActivity.disabled": "已停用 {time}",
  "webhooks.delivery.failed": "失敗",
  "webhooks.delivery.timeout": "timeout",
  "webhooks.empty.notProvisioned.title": "Webhook engine 尚未開通",
  "webhooks.empty.notProvisioned.body":
    "此租戶目前沒有啟用 delivery engine。依 Q-TEN08，畫面不會回填任何假 delivery log；請先完成平台側開通，再建立 endpoint。",
  "webhooks.empty.permissionDenied.title": "目前身分沒有 webhook 權限",
  "webhooks.empty.permissionDenied.body":
    "後端拒絕回傳此區塊資料。請改用具 `tc_admin` 或 `tc_integration_mgr` 權限的身分，或請平台/租戶管理員協助。",
  "webhooks.empty.externalUnavailable.title": "Delivery engine 暫時不可用",
  "webhooks.empty.externalUnavailable.body":
    "後端或外部目的端暫時不可用，因此無法取得 webhook 可視資料。保留目前查詢條件，稍後手動 refresh 再試。",
  "webhooks.empty.fetchFailed.title": "資料抓取失敗",
  "webhooks.empty.fetchFailed.body":
    "請檢查 API 可用性與目前環境 headers。這不是無資料狀態，而是 read model 讀取失敗。",
  "webhooks.empty.filteredEmpty.title": "目前篩選條件下沒有結果",
  "webhooks.empty.filteredEmpty.body":
    "資料源仍可用，但現有 `status` 或 endpoint 篩選沒有命中任何項目。清除篩選即可回到完整檢視。",
  "webhooks.empty.noData.title": "尚未建立任何 endpoint",
  "webhooks.empty.noData.body":
    "目前沒有 webhook endpoint，因此也不會有 delivery log。先建立第一個 endpoint，系統才會開始產生真實 delivery visibility。",
  "webhooks.action.payloadSchema": "Payload 結構描述",
  "webhooks.action.create": "新增端點",
  "webhooks.action.update": "更新",
  "webhooks.action.disable": "停用",
  "webhooks.action.delete": "刪除",
  "webhooks.action.rotateSecret": "輪替密鑰",
  "webhooks.action.viewDeliveryLog": "檢視投遞紀錄",
  "webhooks.action.retryFailed": "重試失敗投遞",
  "webhooks.action.sendTest": "發送測試事件",
  "webhooks.action.disabled": "已停用",
  "webhooks.success.testSubmitted": "測試 Webhook 已成功排入發送佇列。",
  "webhooks.tabLabel.replay": "重播",
  "webhooks.tabLabel.deliveries": "投遞",
  "webhooks.tabLabel.endpoints": "端點",
  "webhooks.event.label": "事件",
  "webhooks.event.baselineLabel": "基準事件",
  "webhooks.event.baselineHint":
    "治理套件提供的 baseline webhook events。可同時勾選多個。",
  "webhooks.error.atLeastOneEvent": "請至少選擇一個 event。",
  "webhooks.error.urlAndSecretRequired": "Webhook URL 與 secret 為必填。",
  "webhooks.success.endpointCreated": "Endpoint 已建立，狀態為 test_pending。",
  "webhooks.error.missingWebhookId": "缺少 webhookId。",
  "webhooks.error.endpointNotFound": "找不到目前的 webhook endpoint。",
  "webhooks.error.urlStatusEventRequired":
    "URL、status 與至少一個 event 為必填。",
  "webhooks.error.disableActionUnavailable":
    "此 endpoint 目前沒有 disableWebhookEndpoint action，不能透過 update flow 停用。",
  "webhooks.error.disableReasonRequired": "停用 endpoint 時必須填寫 reason。",
  "webhooks.error.disableFlowOnlyDisable":
    "停用 flow 只允許執行 disableWebhookEndpoint；請先儲存 URL / events 變更，再單獨停用 endpoint。",
  "webhooks.success.endpointUpdated": "Endpoint 已更新。",
  "webhooks.error.deleteReasonRequired": "刪除 endpoint 時必須填寫 reason。",
  "webhooks.success.endpointDeleted": "Endpoint 已刪除。",
  "webhooks.error.webhookIdAndSecretRequired": "webhookId 與新 secret 為必填。",
  "webhooks.success.secretRotated":
    "Secret 已旋轉。依治理規則，endpoint 會重新進入 test_pending，完整值只在本次畫面顯示。",
  "webhooks.error.missingWebhookOrDelivery": "缺少 webhookId 或 deliveryId。",
  "webhooks.success.retrySubmitted": "Failed delivery retry 已送出。",
  "webhooks.success.receiptClosed":
    "Secret receipt 已關閉。主列表恢復為 masked preview。",
  "webhooks.form.createTitle": "建立 endpoint",
  "webhooks.form.updateTitle": "更新 endpoint",
  "webhooks.form.createSubtitle":
    "Create / update 屬於 medium action；新 endpoint 一律進入 test_pending。",
  "webhooks.form.updateSubtitle":
    "Disable / delete 是 high-risk 操作。UI 會強制填寫 reason 後才送出既有 backend contract。",
  "webhooks.form.urlLabel": "Webhook 網址",
  "webhooks.form.urlPlaceholder": "https://partner.example.com/drts/webhooks",
  "webhooks.form.secretLabel": "初始密鑰",
  "webhooks.form.secretHint": "Secret 會以 masked preview 存回 read model。",
  "webhooks.form.secretPlaceholder": "whsec_...",
  "webhooks.form.statusLabel": "狀態",
  "webhooks.form.statusHintWithAction":
    "變更 URL / events / active state 都會觸發 validation 流程。",
  "webhooks.form.statusHintNoAction":
    "變更 URL / events / active state 會觸發 validation；disable 狀態需由 backend 發布 disableWebhookEndpoint action 後才可進入。",
  "webhooks.form.extraEventsLabel": "額外事件",
  "webhooks.form.extraEventsPlaceholder": "以逗號分隔的額外事件",
  "webhooks.form.eventsPlaceholder": "booking.created, invoice.ready",
  "webhooks.form.disableReasonLabel": "停用原因",
  "webhooks.form.disableReasonHintEnabled":
    "當 status 改為 disabled 時必填；符合 packet 的 high-risk reason gate。",
  "webhooks.form.disableUnavailableHint": "Disable action 不可用：{reason}",
  "webhooks.form.disableReasonPlaceholder":
    "接收端維護時段、連續失敗、安全凍結等",
  "webhooks.form.disableLabel": "停用",
  "webhooks.form.disableUnavailableAlreadyDisabled":
    "High-risk disable 目前未由 endpoint.availableActions[] 發布。Reason gate 保持關閉。 此 endpoint 已是 disabled，只能先回到 active/test_pending 後再等待 backend 重新發布 disable action。",
  "webhooks.form.disableUnavailableReason":
    "High-risk disable 目前未由 endpoint.availableActions[] 發布。Reason gate 保持關閉。 Disabled reason: {reason}.",
  "webhooks.form.disableUnavailableValue":
    "此 endpoint 無法使用 disable action",
  "webhooks.form.submitCreate": "建立 endpoint",
  "webhooks.form.submitUpdate": "儲存變更",
  "webhooks.form.cancel": "取消",
  "webhooks.form.highRiskTitle": "High-risk 操作",
  "webhooks.form.highRiskBody":
    "Delete 與 disable 依 packet 屬 high action；delete 送出前必須填 reason，disable 只有在 `disableWebhookEndpoint` 已發布時才可透過上方欄位提交。",
  "webhooks.form.deleteReasonPlaceholder": "已下線的整合、重複端點、安全事件等",
  "webhooks.form.submitDelete": "刪除 endpoint",
  "webhooks.form.deleteWithheld":
    "Delete CTA 將保留，直到 endpoint.availableActions[] 發布 deleteWebhookEndpoint。",
  "webhooks.form.rotateWithheld":
    "Rotate CTA 將保留，直到 endpoint.availableActions[] 發布 rotateWebhookSecret。",
  "webhooks.rotate.title": "輪替 Webhook 密鑰",
  "webhooks.rotate.subtitle":
    "High-risk action。依 packet，secret rotation 後 endpoint 需要重新驗證。",
  "webhooks.rotate.endpointLabel": "端點",
  "webhooks.rotate.currentPreviewLabel": "目前預覽",
  "webhooks.rotate.newSecretLabel": "新密鑰",
  "webhooks.rotate.newSecretHint":
    "目前 rotate command 仍需提交新的 secret；送出後 UI 會立刻進入 plaintext-once receipt，提供 copy / download，再回到 masked preview。",
  "webhooks.rotate.newSecretPlaceholder": "whsec_new...",
  "webhooks.rotate.reasonLabel": "輪替原因",
  "webhooks.rotate.reasonHint":
    "送出後會立即進入 plaintext-once receipt，提供 copy / download；主列表之後只保留 masked preview。",
  "webhooks.rotate.reasonPlaceholder": "接收端金鑰外洩、計畫性憑證輪替等",
  "webhooks.rotate.submit": "旋轉 secret",
  "webhooks.col.url": "URL",
  "webhooks.col.events": "事件",
  "webhooks.col.status": "狀態",
  "webhooks.col.secret": "密鑰",
  "webhooks.col.health": "健康",
  "webhooks.col.recent": "最近",
  "webhooks.col.actions": "操作",
  "webhooks.col.dlv": "DLV",
  "webhooks.col.wh": "WH",
  "webhooks.col.code": "代碼",
  "webhooks.col.tries": "次數",
  "webhooks.col.time": "時間",
  "webhooks.globalError.identity": "身分: {error}",
  "webhooks.globalError.governance": "治理: {error}",
  "webhooks.globalError.readiness": "就緒度：{error}",
  "webhooks.globalError.notifications": "通知: {error}",
  "webhooks.page.title": "Webhook",
  "webhooks.page.subtitle":
    "端點 · 事件訂閱 · 投遞紀錄 · 重試政策 — 後端 engine 是否啟用直接決定畫面 (Q-TEN08)",
  "webhooks.card.refreshTitle": "更新層級",
  "webhooks.card.refreshSubtitle":
    "`/webhooks` 屬 T5 Tenant slow。前端只提供手動 refresh；資料新鮮度以 backend contract 為準。",
  "webhooks.refreshNow": "立即重新整理",
  "webhooks.metric.refreshTier": "更新層級",
  "webhooks.metric.refreshTierLabel": "T5 Tenant slow · 30s",
  "webhooks.metric.snapshot": "快照",
  "webhooks.metric.snapshotHint": "governance.generatedAt / page load",
  "webhooks.metric.scope": "範圍",
  "webhooks.metric.scopeSingle": "單一 endpoint",
  "webhooks.metric.scopeTenantWide": "租戶範圍",
  "webhooks.metric.scopeAllEndpoints": "所有 endpoint + delivery 可視性",
  "webhooks.metric.readiness": "就緒度",
  "webhooks.readiness.unavailable": "目前無法取得整合就緒度摘要。",
  "webhooks.readiness.noDetail": "此子系統目前沒有其他詳細說明。",
  "webhooks.card.policyTitle": "治理政策",
  "webhooks.card.policySubtitle": "重試／驗證政策來自治理套件。",
  "webhooks.policy.testEvent": "測試事件",
  "webhooks.policy.retryPolicy": "重試策略",
  "webhooks.policy.retryAttempts": "{count} 次嘗試",
  "webhooks.policy.failureNotification": "失敗通知",
  "webhooks.card.payloadTitle": "Payload 結構描述",
  "webhooks.card.payloadSubtitle":
    "標頭 CTA 目標。可見性仍來自 governance.availableActions[]。",
  "webhooks.payload.baselineEvents": "基準事件",
  "webhooks.payload.noBaseline":
    "Governance package 尚未提供 baseline event schema。",
  "webhooks.payload.note":
    "Endpoint create / update 必須沿用這組 event schema；UI 不自行發明 額外 payload 類型。",
  "webhooks.banner.successTitle": "操作完成",
  "webhooks.banner.errorTitle": "操作失敗",
  "webhooks.banner.receiptExpiredTitle": "Rotate secret receipt 已失效",
  "webhooks.banner.receiptExpiredBody":
    "完整 secret 只會顯示一次。若你已離開 receipt 流程，主列表只保留 masked preview。需要新值時請重新執行 rotate secret。",
  "webhooks.card.receiptTitle": "輪替密鑰回執",
  "webhooks.card.receiptSubtitle":
    "Webhook 密鑰輪替的一次性明文顯示。此步驟後讀取模型會回到遮罩預覽。",
  "webhooks.receipt.title": "完整 webhook secret 只在本次畫面顯示",
  "webhooks.receipt.subtitle": "一次性明文 · webhook 密鑰輪替",
  "webhooks.receipt.body":
    "請先複製或下載新的 secret，再完成後續 receiver 更新。離開後主列表只保留 masked preview。",
  "webhooks.banner.partialReadModelsTitle":
    "部分 supporting read models 無法載入",
  "webhooks.banner.readinessTitle": "Webhook 就緒度：{status}",
  "webhooks.banner.readinessBody":
    "Backend 整合就緒度回報此子系統尚未完全就緒。",
  "webhooks.banner.createBlockedTitle": "建立流程無法使用",
  "webhooks.banner.createBlockedBodyReason":
    "頁面沒有收到可執行的 createWebhookEndpoint action。 Disabled reason: {reason}.",
  "webhooks.banner.createBlockedBodyNoFallback":
    "頁面沒有收到可執行的 createWebhookEndpoint action。 UI 不會補上 fallback create CTA。",
  "webhooks.banner.editBlockedTitle": "編輯流程無法使用",
  "webhooks.banner.editBlockedBody":
    "此 endpoint 未發布 updateWebhookEndpoint action，因此 UI 不會直接開啟編輯表單。",
  "webhooks.banner.rotateBlockedTitle": "輪替流程無法使用",
  "webhooks.banner.rotateBlockedBody":
    "此 endpoint 未發布 rotateWebhookSecret action，因此 UI 不會直接開啟 rotate 表單。",
  "webhooks.card.engineTitle": "Webhook 引擎",
  "webhooks.card.engineSubtitle":
    "依 Q-TEN08 的頁面層空狀態。當真實引擎尚未 provision 時，路由不得暗示有假的端點或投遞資料。",
  "webhooks.engine.openGovernance": "開啟整合治理",
  "webhooks.engine.notificationRouting": "通知路由",
  "webhooks.engine.note":
    "頁面底部仍提供跨應用維運分流，但在開通完成前，主頁面會維持空白。",
  "webhooks.card.endpointStatusTitle": "端點狀態",
  "webhooks.status.active": "啟用中",
  "webhooks.status.testPending": "待測試",
  "webhooks.status.failureCluster": "失敗群集",
  "webhooks.card.deliveryHealthTitle": "投遞健康",
  "webhooks.card.deliveryHealthSubtitleSelected": "目前 endpoint 檢視",
  "webhooks.card.deliveryHealthSubtitleTenant": "租戶範圍 delivery 快照",
  "webhooks.status.delivered": "已投遞",
  "webhooks.status.queued": "排隊中",
  "webhooks.status.failed": "失敗",
  "webhooks.card.replayStatusTitle": "重播狀態",
  "webhooks.card.replayStatusSubtitle":
    "重試仍以契約驅動。UI 只呈現狀態，不會自行假造重播引擎。",
  "webhooks.replay.retryableFailed": "可重試失敗",
  "webhooks.replay.queuedRetries": "已排程重試",
  "webhooks.card.endpointListTitle": "端點 · {count} entries",
  "webhooks.card.endpointListSubtitle":
    "availableActions 以可見 CTA 呈現：啟用、附原因停用，絕不隱藏。",
  "webhooks.filter.clear": "清除篩選",
  "webhooks.filter.status.all": "全部",
  "webhooks.filter.status.active": "啟用中",
  "webhooks.filter.status.testPending": "待測試",
  "webhooks.filter.status.disabled": "已停用",
  "webhooks.card.selectedEndpointTitle": "已選 endpoint",
  "webhooks.card.actionMatrixTitle": "Action 矩陣",
  "webhooks.card.selectedEndpointSubtitle":
    "各 endpoint 的 actions 與 contract 註記",
  "webhooks.card.actionMatrixSubtitle":
    "選擇一個 endpoint 以檢視 delivery scope 或 update actions。",
  "webhooks.endpoint.noActionsPublished":
    "Backend 尚未在此 endpoint publish `availableActions[]`； UI 不再推導 fallback CTA。",
  "webhooks.endpoint.lifecycleNote":
    "Endpoint 層保留 lifecycle actions；delivery-specific `retry failed` 會在下方 delivery rows / selected delivery detail 依 `delivery.availableActions` 顯示。",
  "webhooks.endpoint.selectTitle": "選擇一個端點",
  "webhooks.endpoint.selectBody":
    "從左側列表點選 `delivery log` / `更新` / `rotate secret` 即可進入 per-endpoint flow。",
  "webhooks.endpoint.bullet1": "Create / update 由真實 backend route 支援。",
  "webhooks.endpoint.bullet2":
    "Rotate secret 直接呼叫 `/api/tenant/webhooks/:id/rotate-secret`。",
  "webhooks.endpoint.bullet3":
    "Delivery row 會直接反映 `retryFailedDelivery` 的 enabled/disabled 狀態，並在 enabled 時直接提交 manual retry。",
  "webhooks.endpoint.noPublishedActions": "沒有已發布的 endpoint actions。",
  "webhooks.endpoint.noSupportedActions":
    "此介面沒有發布支援的 endpoint actions。",
  "webhooks.delivery.noPublishedActions": "沒有已發布的 delivery actions。",
  "webhooks.delivery.noSupportedActions":
    "此介面沒有發布支援的 delivery actions。",
  "webhooks.card.deliveryLogTitle": "投遞紀錄",
  "webhooks.card.recentDeliveriesTitle": "近 24h 投遞",
  "webhooks.card.deliveryLogSubtitleSelected": "{url} · 僅真實 engine 紀錄",
  "webhooks.card.deliveryLogSubtitleTenant":
    "租戶範圍 delivery stream · 無 mock replay 列",
  "webhooks.delivery.clearEndpointScope": "清除 endpoint 範圍",
  "webhooks.card.selectedDeliveryTitle": "已選 delivery",
  "webhooks.card.replaySignalsTitle": "Replay / 訊號",
  "webhooks.card.selectedDeliverySubtitle":
    "各 delivery 的 actions 來自 delivery.availableActions[]。",
  "webhooks.card.replaySignalsSubtitle":
    "依 packet 的進出點：notification deep link + 整合治理 + 稽核。",
  "webhooks.delivery.deliveryLabel": "投遞",
  "webhooks.delivery.endpointLabel": "端點",
  "webhooks.delivery.signatureLabel": "簽章",
  "webhooks.delivery.attemptLabel": "嘗試",
  "webhooks.delivery.clearDeliveryScope": "清除 delivery 範圍",
  "webhooks.delivery.retryNote":
    "Retry CTA 直接跟著 delivery read model 的 `availableActions`；enabled 時會呼叫 `/api/tenant/webhooks/:webhookId/deliveries/:deliveryId/retry`。",
  "webhooks.delivery.noFallbackReplay":
    "這筆 delivery 尚未發布 `availableActions[]`，因此不顯示 fallback replay CTA。",
  "webhooks.feed.title": "通知動態",
  "webhooks.feed.empty":
    "目前 notification feed 沒有 webhook / delivery 相關項目。",
  "webhooks.feed.openPreferences": "開啟通知偏好設定",
  "webhooks.replay.notesTitle": "Replay 註記",
  "webhooks.replay.notesBody1":
    "本頁的 replay 只執行 backend 已公開的 retry posture。若 `retryFailedDelivery` 尚未啟用，畫面會保留 disabled reason，而不會補出未授權的 replay CTA。",
  "webhooks.replay.notesBody2":
    "需要跨系統排查時，請使用頁面底部的 deep links 前往 ops triage、governance 或 audit。",
  "webhooks.deepLinks.title": "跨應用深層連結",
  "webhooks.deepLinks.subtitle":
    "packet 要求的進入路徑：通知、整合就緒度、audit 與 ops 分流。",
  "webhooks.deepLinks.notificationPreferences": "通知偏好設定",
  "webhooks.deepLinks.integrationGovernance": "整合治理",
  "webhooks.deepLinks.tenantAudit": "租戶稽核軌跡",
  "webhooks.deepLinks.opsTriageLabel": "開啟維運分流",
  "webhooks.deepLinks.opsTriageDescription":
    "當 delivery 失敗需要下游介入時，前往維運分流的跨應用 deep link。",
  "webhooks.deepLinks.platformAuditLabel": "檢視平台稽核",
  "webhooks.deepLinks.platformAuditDescription":
    "secret 輪替、endpoint 生命週期與整合治理事件的跨應用稽核軌跡。",
  "webhooks.deepLinks.missingBaseUrl":
    "缺少 base URL 環境變數；請設定 `NEXT_PUBLIC_OPS_CONSOLE_URL` / `NEXT_PUBLIC_PLATFORM_ADMIN_URL` 以啟用開新分頁導覽。",
  "webhooks.secretCard.endpoint": "端點",
  "webhooks.secretCard.maskedPreview": "遮罩預覽",
  "webhooks.secretCard.secretVersion": "密鑰版本",
  "webhooks.secretCard.rotatedAt": "輪替時間",
  "webhooks.secretCard.copied": "已複製",
  "webhooks.secretCard.copy": "複製 secret",
  "webhooks.secretCard.download": "下載 .txt",
  "webhooks.secretCard.stored": "我已將此 secret 儲存在安全位置",
  "webhooks.secretCard.done": "完成",
  "webhooks.secretCard.receiptHeader": "DRTS 租戶 webhook secret 收據",
  "webhooks.secretCard.receiptEndpoint": "端點：{url}",
  "webhooks.secretCard.receiptVersion": "Secret 版本：v{version}",
  "webhooks.secretCard.receiptRotatedAt": "輪替時間：{time}",

  // ── apiKeys (i18n-fullsweep 20260614) ──
  "apiKeys.page.title": "API 金鑰",
  "apiKeys.page.subtitle":
    "Live / sandbox · scope · 最近使用 · 撤銷後永久不可復原",
  "apiKeys.page.docs": "API 文件",
  "apiKeys.page.refresh": "刷新 T5",
  "apiKeys.page.issue": "建立金鑰",
  "apiKeys.tab.list": "清單",
  "apiKeys.tab.editor": "建立／輪替",
  "apiKeys.tab.governance": "治理",
  "apiKeys.banner.plaintextOnce.title": "Q-TEN09：完整明文只顯示一次",
  "apiKeys.banner.plaintextOnce.body":
    "建立與輪替成功後，都只會在這個視窗內揭露一次完整 key。關閉後僅保留 key prefix 與 masked suffix，遺失請重新輪替。",
  "apiKeys.banner.refresh.title":
    "T5 更新層級 · 每 30 秒輪詢一次{recommendation}",
  "apiKeys.banner.refresh.recommendation": "建議立即刷新",
  "apiKeys.banner.refresh.body":
    "目前快照建立於 {timestamp}（{relative}）。頁面可見時會自動刷新；你也可以手動刷新以取得最新狀態。",
  "apiKeys.time.unknown": "時間未知",
  "apiKeys.error.bannerTitle": "部分 API 金鑰資料無法載入",
  "apiKeys.error.apiKeysLoadFailed": "租戶 API 金鑰清單無法載入。",
  "apiKeys.error.governanceLoadFailed": "整合治理策略無法載入。",
  "apiKeys.error.identityLoadFailed": "租戶身分內容無法載入。",
  "apiKeys.kpi.active.label": "啟用",
  "apiKeys.kpi.active.sub": "可使用",
  "apiKeys.kpi.expiring.label": "即將到期",
  "apiKeys.kpi.expiring.sub": "7 天內",
  "apiKeys.kpi.revoked.label": "已撤銷",
  "apiKeys.kpi.revoked.sub": "稽核可見",
  "apiKeys.kpi.refreshTier.label": "更新層級",
  "apiKeys.kpi.refreshTier.value": "T5",
  "apiKeys.kpi.refreshTier.sub": "30 秒目標",
  "apiKeys.risk.high": "高",
  "apiKeys.risk.medium": "中",
  "apiKeys.risk.low": "低",
  "apiKeys.state.active": "啟用",
  "apiKeys.state.expiring": "即將到期",
  "apiKeys.state.expired": "已過期",
  "apiKeys.state.revoked": "已撤銷",
  "apiKeys.action.issue": "建立金鑰",
  "apiKeys.action.rotate": "輪替金鑰",
  "apiKeys.action.revoke": "撤銷金鑰",
  "apiKeys.action.issueDescription":
    "Q-TEN09 plaintext-once modal；scope 與到期時間由治理策略限制。",
  "apiKeys.action.rotateDescription":
    "立即使舊憑證失效，並重新發出只顯示一次的新明文。",
  "apiKeys.action.revokeDescription":
    "高風險操作，必須先記錄撤銷原因後才可送出。",
  "apiKeys.action.available": "目前可執行。",
  "apiKeys.action.disabledReason.label": "停用原因",
  "apiKeys.action.disabledReason.identity_unavailable": "身分內容不可用",
  "apiKeys.action.disabledReason.permission_denied": "權限不足",
  "apiKeys.action.disabledReason.governance_unavailable": "治理策略不可用",
  "apiKeys.action.disabledReason.not_provisioned": "尚未完成開通",
  "apiKeys.action.disabledReason.no_data": "目前沒有 API 金鑰",
  "apiKeys.action.disabledReason.unknown": "操作暫時不可用",
  "apiKeys.empty.filtered.title": "目前篩選條件沒有符合的金鑰",
  "apiKeys.empty.filtered.body":
    "請清除搜尋字詞或切回其他狀態篩選。已撤銷與已過期的金鑰仍會保留在清單中供稽核檢視。",
  "apiKeys.empty.filtered.badge": "已篩選",
  "apiKeys.empty.fetchFailed.title": "API 金鑰清單暫時無法讀取",
  "apiKeys.empty.fetchFailed.body":
    "畫面沒有收到 key inventory。請先重新整理，若持續失敗再檢查租戶 API 與稽核紀錄。",
  "apiKeys.empty.fetchFailed.badge": "讀取失敗",
  "apiKeys.empty.permissionDenied.title": "目前身分沒有管理 API 金鑰的權限",
  "apiKeys.empty.permissionDenied.body":
    "此租戶會話不是 `tc_admin` 或 `tc_integration_mgr`。你仍可透過其他模組追蹤整合狀態，但建立、輪替、撤銷都會保持停用。",
  "apiKeys.empty.permissionDenied.badge": "權限",
  "apiKeys.empty.externalUnavailable.title": "治理策略暫時不可用",
  "apiKeys.empty.externalUnavailable.body":
    "Integration governance package 沒有成功載入，因此無法安全判斷 scope catalogue 與期限策略。",
  "apiKeys.empty.externalUnavailable.badge": "降級",
  "apiKeys.empty.notProvisioned.title": "此租戶尚未完成 API 金鑰 onboarding",
  "apiKeys.empty.notProvisioned.body":
    "目前沒有既有金鑰，而且治理摘要仍顯示 API 金鑰 readiness 未完成。請先完成第一組整合憑證與相依模組設定。",
  "apiKeys.empty.notProvisioned.badge": "設定",
  "apiKeys.empty.noData.title": "目前沒有任何租戶 API 金鑰",
  "apiKeys.empty.noData.body":
    "清單保持空白直到第一組憑證發出。建立後只會在當下顯示完整明文，後續僅保留 key prefix 與 masked suffix。",
  "apiKeys.empty.noData.badge": "無資料",
  "apiKeys.empty.action.clearFilters": "清除篩選",
  "apiKeys.empty.action.refresh": "重新整理",
  "apiKeys.empty.action.checkAccess": "檢查角色與租戶權限",
  "apiKeys.empty.action.integrationGovernance": "前往 /integration-governance",
  "apiKeys.empty.action.webhooks": "前往 /webhooks",
  "apiKeys.empty.action.audit": "查看稽核紀錄",
  "apiKeys.editor.issueTitle": "建立 API 金鑰",
  "apiKeys.editor.rotateTitle": "輪替 {keyName}",
  "apiKeys.editor.subtitle":
    "可用操作由 `availableActions` 決定；高風險動作不再依角色名稱硬編碼。",
  "apiKeys.editor.collapse": "收合",
  "apiKeys.editor.openForm": "開啟表單",
  "apiKeys.editor.name": "名稱",
  "apiKeys.editor.namePlaceholder": "營運報表整合",
  "apiKeys.editor.expiresAt": "到期時間",
  "apiKeys.editor.expiresAtHint":
    "ISO 8601 含時區；留空則遵循預設 {days} 天政策。",
  "apiKeys.editor.expiresAtFallbackHint": "例如 2026-08-09T01:52:30Z",
  "apiKeys.editor.expiresAtPlaceholder": "2026-08-09T01:52:30Z",
  "apiKeys.editor.scope": "範圍",
  "apiKeys.editor.scopeHint":
    "至少選擇一個已發布 scope。輪替預設沿用原 scope，但可在送出前微調。",
  "apiKeys.editor.scopeUnavailable":
    "治理策略尚未載入或尚未發布允許 scope，暫時無法送出。",
  "apiKeys.editor.policySummary":
    "預設 {defaultDays} 天 · 最長 {maxDays} 天 · 撤銷效果 {revokeEffect}",
  "apiKeys.editor.policyUnavailable": "治理策略不可用",
  "apiKeys.editor.submitting": "送出中...",
  "apiKeys.editor.confirmRotate": "確認輪替",
  "apiKeys.editor.confirmIssue": "建立金鑰",
  "apiKeys.editor.closedHint": "可從上方 CTA 或清單列操作開啟建立／輪替表單。",
  "apiKeys.availableActions.title": "可用操作",
  "apiKeys.availableActions.subtitle":
    "風險層級與停用原因直接映射 `availableActions`；空清單與無權限時不再假裝可操作。",
  "apiKeys.filters.title": "清單篩選",
  "apiKeys.filters.subtitle":
    "搜尋 key 名稱、ID 與 scope，並保留已撤銷／已過期視圖供稽核追蹤。",
  "apiKeys.filters.search": "搜尋",
  "apiKeys.filters.searchPlaceholder": "搜尋 key name、ID、scope",
  "apiKeys.filters.state": "狀態",
  "apiKeys.filterState.all": "全部",
  "apiKeys.filterState.active": "啟用",
  "apiKeys.filterState.expiring": "即將到期",
  "apiKeys.filterState.expired": "已過期",
  "apiKeys.filterState.revoked": "已撤銷",
  "apiKeys.governance.title": "治理套件",
  "apiKeys.governance.subtitle": "此租戶整合介面的已發布政策快照。",
  "apiKeys.governance.identity": "身分",
  "apiKeys.governance.generatedAt": "產生時間",
  "apiKeys.governance.defaultLifetime": "預設效期",
  "apiKeys.governance.maxLifetime": "最長效期",
  "apiKeys.governance.expiryMode": "到期設定",
  "apiKeys.governance.breakGlass": "緊急例外",
  "apiKeys.governance.days": "{count} 天",
  "apiKeys.governance.expiryRequired": "必填",
  "apiKeys.governance.expiryOptional": "選填",
  "apiKeys.governance.breakGlassApproval": "需平台核准",
  "apiKeys.governance.breakGlassUnavailable": "未發布",
  "apiKeys.governance.allowedScopes": "允許範圍",
  "apiKeys.governance.compatibilityAliases": "相容別名",
  "apiKeys.governance.onboardingChecklist": "導入檢查清單",
  "apiKeys.governance.unavailable":
    "此租戶的 integration governance 無法載入。",
  "apiKeys.deepLinks.title": "深層連結",
  "apiKeys.deepLinks.subtitle":
    "依 packet 從 API 金鑰畫面連到治理、通知、SLA、報表與稽核模組。",
  "apiKeys.deepLinks.governance.title": "整合就緒度",
  "apiKeys.deepLinks.governance.body":
    "對照 aggregated readiness、published scope 與 onboarding checklist。",
  "apiKeys.deepLinks.governance.path": "/integration-governance",
  "apiKeys.deepLinks.webhooks.title": "Webhook 管理",
  "apiKeys.deepLinks.webhooks.body":
    "檢查這組金鑰對應的 webhook receiver 是否已就緒。",
  "apiKeys.deepLinks.webhooks.path": "/webhooks",
  "apiKeys.deepLinks.notifications.title": "通知偏好",
  "apiKeys.deepLinks.notifications.body":
    "確認 delivery failure 與 onboarding 通知是否已開通。",
  "apiKeys.deepLinks.notifications.path": "/notifications",
  "apiKeys.deepLinks.sla.title": "SLA 設定",
  "apiKeys.deepLinks.sla.body": "檢視整合異常的通知節點與租戶回應時限。",
  "apiKeys.deepLinks.sla.path": "/sla",
  "apiKeys.deepLinks.reports.title": "報表工作台",
  "apiKeys.deepLinks.reports.body":
    "檢查 API 金鑰對應的報表工作是否已具備可執行與可下載的就緒度。",
  "apiKeys.deepLinks.reports.path": "/reports",
  "apiKeys.deepLinks.audit.title": "稽核紀錄",
  "apiKeys.deepLinks.audit.body":
    "Issue / rotate / revoke 後可回到 audit lane 追蹤動作。",
  "apiKeys.deepLinks.audit.path": "/audit",
  "apiKeys.table.title": "API 金鑰清單",
  "apiKeys.table.column.name": "名稱",
  "apiKeys.table.column.prefix": "前綴",
  "apiKeys.table.column.mask": "遮罩",
  "apiKeys.table.column.scope": "範圍",
  "apiKeys.table.column.lastUsed": "最近使用",
  "apiKeys.table.column.expiresAt": "到期",
  "apiKeys.table.column.revokedAt": "撤銷",
  "apiKeys.table.column.state": "狀態",
  "apiKeys.table.action.rotate": "輪替",
  "apiKeys.table.action.revoke": "撤銷",
  "apiKeys.table.notAvailable": "—",
  "apiKeys.table.revokedAt": "已撤銷 {timestamp}",
  "apiKeys.secretModal.issueTitle": "新的金鑰已建立",
  "apiKeys.secretModal.rotateTitle": "新的金鑰已輪替",
  "apiKeys.secretModal.subtitle":
    "完整 plaintext 只會顯示這一次。關閉後請改用 masked suffix 與 audit trail 追蹤。",
  "apiKeys.secretModal.badge": "只顯示一次",
  "apiKeys.secretModal.copy": "複製明文",
  "apiKeys.secretModal.copied": "已複製",
  "apiKeys.secretModal.download": "下載 .txt",
  "apiKeys.secretModal.audit": "前往 /audit",
  "apiKeys.secretModal.confirmation":
    "我已安全保存這組 API key，了解關閉後只能再看到 masked suffix；若遺失必須重新建立或輪替。",
  "apiKeys.secretModal.footerNamed": "{keyName} · {status}",
  "apiKeys.secretModal.footerFallback": "關閉前請在 UI 以外安全保存此 key。",
  "apiKeys.secretModal.statusIssued": "已建立",
  "apiKeys.secretModal.statusRotated": "已輪替",
  "apiKeys.secretModal.close": "我已保存，關閉視窗",
  "apiKeys.revokeModal.title": "撤銷 API 金鑰",
  "apiKeys.revokeModal.subtitle":
    "高風險操作。撤銷後此 key 不可再次用於認證，且必須先填寫原因。",
  "apiKeys.revokeModal.keyName": "Key 名稱",
  "apiKeys.revokeModal.id": "ID",
  "apiKeys.revokeModal.mask": "遮罩",
  "apiKeys.revokeModal.lastUsed": "最近使用",
  "apiKeys.revokeModal.reason": "撤銷原因",
  "apiKeys.revokeModal.reasonHint": "例如憑證外洩、整合下線、scope 縮減。",
  "apiKeys.revokeModal.cancel": "取消",
  "apiKeys.revokeModal.confirm": "確認撤銷",
  "apiKeys.download.filenameFallback": "tenant-api-key",
  "apiKeys.download.issuedAtLabel": "建立時間",
  "apiKeys.flash.issueSuccess.title": "API 金鑰已建立",
  "apiKeys.flash.issueSuccess.description":
    "{keyName} 已啟用。請立刻保存完整明文，因為後續讀取只會顯示 masked suffix。",
  "apiKeys.flash.rotateSuccess.title": "API 金鑰已輪替",
  "apiKeys.flash.rotateSuccess.description":
    "{keyName} 已產生新的明文值，原本啟用中的憑證會立即失效。",
  "apiKeys.flash.revokeSuccess.title": "API 金鑰已撤銷",
  "apiKeys.flash.revokeSuccess.description":
    "{keyName} 已撤銷，不能再用於驗證。",
  "apiKeys.flash.issueError.title": "無法建立 API 金鑰",
  "apiKeys.flash.rotateError.title": "無法輪替 API 金鑰",
  "apiKeys.flash.revokeError.title": "無法撤銷 API 金鑰",
  "apiKeys.flash.issueError.description.generic":
    "目前無法建立 API 金鑰。請檢查表單內容後重試。",
  "apiKeys.flash.rotateError.description.generic":
    "目前無法輪替 API 金鑰。請檢查表單內容後重試。",
  "apiKeys.flash.revokeError.description.generic":
    "目前無法撤銷 API 金鑰。請檢查表單內容後重試。",
  "apiKeys.flash.error.scopeRequired": "至少選擇一個已發布的 API 金鑰 scope。",
  "apiKeys.flash.error.scopeUnsupported": "不支援的 API 金鑰 scope：{scope}",
  "apiKeys.flash.error.expiryTimezoneRequired":
    "到期時間必須包含明確時區偏移或 Z 後綴。",
  "apiKeys.flash.error.expiryInvalid":
    "到期時間必須是有效的 ISO 8601 timestamp。",
  "apiKeys.flash.error.keyNameRequired": "API 金鑰名稱為必填。",
  "apiKeys.flash.error.apiKeySelectionRequired":
    "此操作必須先選擇一組 API 金鑰。",
  "apiKeys.flash.error.revocationReasonRequired": "撤銷原因為必填。",

  // ── costCenters (i18n-fullsweep 20260614) ──

  // ── reports (i18n-fullsweep 20260614) ──
  "reports.title": "報表",
  "reports.subtitle": "月用量 · 成本中心拆分 · SLA 摘要 · 短效簽名檔案",
  "reports.action.refresh": "重新整理",
  "reports.action.createJob": "建立工作",
  "reports.type.trip_summary": "行程摘要",
  "reports.type.monthly_trip_report": "月用量",
  "reports.type.revenue_summary": "成本中心拆分",
  "reports.type.incident_register": "事件登錄",
  "reports.type.operational_overview": "維運總覽",
  "reports.status.all": "所有狀態",
  "reports.status.queued": "排隊中",
  "reports.status.running": "執行中",
  "reports.status.completed": "完成",
  "reports.status.failed": "失敗",
  "reports.status.expired": "已過期",
  "reports.param.period": "期別 {value}",
  "reports.param.costCenter": "成本中心 {value}",
  "reports.param.passenger": "乘客 {value}",
  "reports.param.passengerId": "乘客主檔 ID {value}",
  "reports.param.tenant": "租戶 {value}",
  "reports.param.defaultScope": "預設租戶範圍",
  "reports.empty.not_provisioned.title": "此租戶尚未開通報表能力",
  "reports.empty.not_provisioned.description":
    "路由可以開啟，但後端尚未為此租戶開通報表能力。請透過跨應用治理連結確認權益、檔案簽章與報表就緒狀態。",
  "reports.empty.fetch_failed.title": "無法載入報表工作",
  "reports.empty.fetch_failed.description":
    "頁面框架可用，但報表工作清單讀取失敗。待相依服務恢復後，請重新整理一次。",
  "reports.empty.permission_denied.title": "目前身分無法操作租戶報表",
  "reports.empty.permission_denied.description":
    "報表仍保留在導覽中，但目前身分沒有列出或建立此租戶報表工作的權限。",
  "reports.empty.external_unavailable.title": "報表相依服務暫時不可用",
  "reports.empty.external_unavailable.description":
    "後端報表服務目前降級。請等待相依服務恢復後，再手動刷新工作清單。",
  "reports.empty.filtered_empty.title": "目前篩選沒有符合的工作",
  "reports.empty.filtered_empty.description":
    "此租戶有報表歷史，但目前類型、狀態或期別篩選沒有命中。清除篩選即可查看完整佇列。",
  "reports.empty.no_data.title": "尚未建立任何報表工作",
  "reports.empty.no_data.description":
    "你可以從此頁建立第一個租戶報表工作。後端會負責工作生命週期，並在檔案完成後提供短效簽名下載網址。",
  "reports.artifact.signed": "已簽名檔案",
  "reports.artifact.expired": "檔案已過期",
  "reports.artifact.notReady": "尚未就緒",
  "reports.statusReason.failed": "後端紀錄此工作失敗，可用相同參數重新執行。",
  "reports.statusReason.expired": "簽名網址已過期，請建立新工作產生新的檔案。",
  "reports.crossApp.opsReporting": "開啟 ops-console 報表以追溯申報／營收",
  "reports.crossApp.platformAudit": "開啟 platform-admin audit 以治理產出檔案",
  "reports.flash.actionFailed.title": "報表操作失敗",
  "reports.flash.unknownError": "未知報表錯誤。",
  "reports.flash.refreshSent.title": "已送出報表清單刷新",
  "reports.flash.refreshSent.description":
    "此路由屬於 T6 手動更新；頁面會重新載入最新的報表作業快照。",
  "reports.flash.jobQueued.title": "報表工作已排入佇列",
  "reports.flash.jobQueued.description":
    "工作 {jobId} 已受理。請刷新或等待後端產生簽名檔案。",
  "reports.flash.rerunQueued.title": "失敗報表已重新排入佇列",
  "reports.flash.rerunQueued.description":
    "替代工作 {jobId} 已用原本類型與範圍受理。",
  "reports.confirm.rerun": "要用相同參數重跑報表工作 {jobId} 嗎？",
  "reports.col.job": "工作",
  "reports.col.type": "類型",
  "reports.col.parameters": "參數",
  "reports.col.status": "狀態",
  "reports.col.created": "建立",
  "reports.col.completed": "完成",
  "reports.col.format": "格式",
  "reports.col.expires": "到期",
  "reports.col.file": "檔案",
  "reports.col.actions": "操作",
  "reports.rowAction.download": "下載",
  "reports.rowAction.rerun": "重跑",
  "reports.errorsBanner.title": "報表資料無法完整載入",
  "reports.errorsBanner.body": "路由仍可使用，但一個或多個報表讀取來源失敗。",
  "reports.errorsBanner.count": "{count} 個問題",
  "reports.t6.title": "更新層級 T6：手動",
  "reports.t6.body":
    "此路由不自動輪詢。快照載入於 {time}，更新層級維持 {tier}。",
  "reports.tier.manual": "手動",
  "reports.crossAppBanner.title": "跨應用報表追溯保持明確",
  "reports.crossAppBanner.body":
    "租戶報表可銜接營運報表或平台治理；依 Q-X03，跨應用深連結會在新分頁開啟。",
  "reports.crossAppBanner.openOps": "開啟 Ops 報表",
  "reports.crossAppBanner.openPlatformAudit": "開啟平台 audit",
  "reports.crossAppBanner.tenantAudit": "租戶 audit",
  "reports.kpi.jobs": "工作",
  "reports.kpi.jobsSub": "報表工作歷史",
  "reports.kpi.active": "排隊／執行中",
  "reports.kpi.activeSub": "後端正在產出檔案",
  "reports.kpi.ready": "就緒",
  "reports.kpi.readySub": "簽名下載仍有效",
  "reports.kpi.failedExpired": "失敗／過期",
  "reports.kpi.failedExpiredSub": "需要重跑或重新產檔",
  "reports.queue.title": "報表佇列",
  "reports.queue.subtitle":
    "類型、狀態、期別、檔案 TTL 與手動重試都以契約為依據。",
  "reports.filter.type": "類型篩選",
  "reports.filter.status": "狀態篩選",
  "reports.filter.period": "期別篩選",
  "reports.filter.periodHint": "對應工作參數中內嵌的期別。",
  "reports.filter.allTypes": "所有類型",
  "reports.filter.clear": "清除篩選",
  "reports.create.title": "建立報表工作",
  "reports.create.subtitle": "類型、期別與範圍參數直接送入後端佇列。",
  "reports.create.jobType": "工作類型",
  "reports.create.format": "格式",
  "reports.create.period": "期別",
  "reports.create.periodHint": "月報通常使用 YYYY-MM。",
  "reports.create.costCenter": "成本中心",
  "reports.create.costCenterHint": "選填的範圍細化，例如 CC-FIN-001。",
  "reports.create.tripMonthHint":
    "請填 YYYY-MM，以台北時間的預約月份為準。無預約時間時採訂單建立月份。",
  "reports.create.passengerId": "乘客主檔 ID",
  "reports.create.passengerIdHint": "選填，請輸入本企業乘客主檔中的 ID。",
  "reports.create.passenger": "乘客",
  "reports.create.passengerHint": "選填的乘客下鑽，用於範圍匯出。",
  "reports.create.submit": "排入報表佇列",
  "reports.create.submitting": "送出中...",
  "reports.create.refreshList": "重新整理清單",
  "reports.override.title": "狀態覆蓋",
  "reports.override.subtitle": "六種共用 EmptyReason 變體的手動 QA 捷徑。",
  "reports.override.liveData": "即時資料",
  "reports.deepLinks.title": "跨應用深層連結",
  "reports.deepLinks.subtitle":
    "報表可導向檔案下載、租戶 audit 或外部營運後續。",
  "reports.deepLinks.auditReceipt": "查看租戶端報表操作的 audit 收據",
  "reports.deepLinks.open": "開啟",
  "reports.deepLinks.originUnavailable":
    "此環境未設定該應用程式的位址，無法開啟跨站深連結。",

  // ── rules (i18n-fullsweep 20260614) ──
  "rules.header.eyebrow": "審批與額度",
  "rules.header.title": "審批規則與額度政策",
  "rules.header.subtitle":
    "把租戶審批邏輯、dry run 評估與每月額度 enforcement 集中在同一個工作面。",
  "rules.meta.rules": "規則",
  "rules.meta.active": "啟用中",
  "rules.meta.pendingApprovals": "待審批",
  "rules.page.error.loadRules": "無法載入租戶審批規則。",
  "rules.page.error.loadQuotaSummary": "無法載入租戶額度摘要。",
  "rules.page.error.loadApprovalRequests": "無法載入待審批請求。",
  "rules.page.error.loadLedgerEntries": "無法載入租戶額度 ledger 紀錄。",
  "rules.error.partialLoadTitle": "部分規則資料載入失敗",
  "rules.error.partialLoadDescription":
    "頁面仍會顯示目前可用的規則與額度資料。送出變更前請先檢查下列錯誤。",
  "rules.banner.refreshTitle": "讀模型刷新狀態",
  "rules.banner.refreshDescription":
    "刷新層級：{refreshTier}。快照產生時間：{generatedAt}。",
  "rules.banner.contractTitle": "規則 contract",
  "rules.banner.contractDescription":
    "此 lane 只會透過 contract-backed command 寫入租戶審批規則、審批鏈與額度政策。",
  "rules.banner.linksTitle": "跨 lane 連結",
  "rules.banner.linksDescription":
    "可搭配成本中心、使用者與稽核頁面，確認誰能審批，以及額度變更如何往下游傳遞。",
  "rules.kpi.rules": "規則數",
  "rules.kpi.rulesDetail": "此租戶目前載入的審批規則總數。",
  "rules.kpi.remainingQuota": "剩餘額度",
  "rules.kpi.remainingQuotaDetail": "目前月度額度視窗剩餘百分比。",
  "rules.kpi.pending": "待審批請求",
  "rules.kpi.pendingDetail": "目前仍在等待 approver 處理的審批請求。",
  "rules.kpi.ledger": "Ledger 筆數",
  "rules.kpi.ledgerDetail": "由後端讀模型提供的近期額度 ledger 活動。",
  "rules.list.title": "規則優先序",
  "rules.list.subtitle": "檢視優先序、比對條件、審批動作與生效視窗。",
  "rules.list.summary": "已依優先序載入 {count} 筆規則。",
  "rules.list.column.priority": "優先序",
  "rules.list.column.rule": "規則",
  "rules.list.column.conditions": "條件",
  "rules.list.column.action": "動作",
  "rules.list.column.approvers": "審批者",
  "rules.list.column.status": "狀態",
  "rules.list.column.updatedAt": "更新時間",
  "rules.list.column.focus": "聚焦",
  "rules.list.window.until": "生效至 {value}",
  "rules.list.window.from": "自 {value} 起生效",
  "rules.list.window.none": "未覆寫生效視窗。",
  "rules.list.timeout.override": "覆寫為 {hours} 小時",
  "rules.list.timeout.default": "沿用預設審批逾時。",
  "rules.editor.title": "規則編輯器",
  "rules.editor.subtitle":
    "直接在租戶 lane 建立、編輯、調整順序或停用審批規則。",
  "rules.editor.summaryEditing": "正在編輯 {name}。",
  "rules.editor.summaryCreating": "正在建立新規則。目前動作為 {state}。",
  "rules.form.ruleName": "規則名稱",
  "rules.form.ruleNamePlaceholder": "高金額機場行程需財務審批",
  "rules.form.priority": "優先序",
  "rules.form.priorityHint":
    "建議以 {step} 為級距，後續插入新規則時不必整批重排。",
  "rules.form.action": "規則動作",
  "rules.form.active": "啟用旗標",
  "rules.form.activeEnabled": "規則已啟用，會參與新的評估。",
  "rules.form.activePaused": "規則已暫停，目前僅保留作參考。",
  "rules.form.description": "說明",
  "rules.form.descriptionPlaceholder":
    "說明此規則的商業意圖，以及後續由誰維護。",
  "rules.form.effectiveFrom": "生效起始",
  "rules.form.effectiveFromPlaceholder": "2026-06-01T00:00:00+08:00",
  "rules.form.effectiveUntil": "生效截止",
  "rules.form.effectiveUntilPlaceholder": "2026-06-30T23:59:59+08:00",
  "rules.form.disabledReason": "停用原因",
  "rules.form.disabledReasonPlaceholder": "已改由第三季差旅政策接手",
  "rules.form.timeoutHoursOverride": "審批逾時覆寫（小時）",
  "rules.form.timeoutHoursOverridePlaceholder": "24",
  "rules.conditions.title": "條件",
  "rules.conditions.hint": "每個條件都會先對照訂單與額度快照，再套用規則動作。",
  "rules.conditions.field": "條件 {index}",
  "rules.conditions.operator": "運算子",
  "rules.conditions.valueKind": "值型別",
  "rules.conditions.value": "值",
  "rules.conditions.placeholder.list": "vip, airport, night_shift",
  "rules.conditions.placeholder.boolean": "true 或 false",
  "rules.conditions.placeholder.default": "輸入比較值",
  "rules.approvalPlan.title": "審批鏈",
  "rules.approvalPlan.hint":
    "凡是需要審批的規則，都必須宣告 approver、執行模式，以及逾時後的 fallback。",
  "rules.approvalPlan.mode": "審批模式",
  "rules.approvalPlan.fallbackPolicy": "Fallback 政策",
  "rules.approvalPlan.approver": "審批者 {index}",
  "rules.approvalPlan.userId": "使用者 id",
  "rules.approvalPlan.userIdPlaceholder": "tenant-demo-admin",
  "rules.approvalPlan.roleCode": "角色代碼",
  "rules.approvalPlan.roleCodePlaceholder": "tenant_finance_admin",
  "rules.approvalPlan.costCenter": "成本中心",
  "rules.approvalPlan.costCenterPlaceholder": "CC-FIN",
  "rules.approvalPlan.displayName": "顯示名稱",
  "rules.approvalPlan.displayNamePlaceholder": "此 approver 的友善標籤（選填）",
  "rules.dryRun.title": "Dry run 評估",
  "rules.dryRun.subtitle": "預覽目前規則與額度政策會如何評估一筆訂單快照。",
  "rules.dryRun.summary":
    "這裡會執行與後端一致的審批評估流程，再決定訂單是否需要進入審批。",
  "rules.dryRun.reservationWindowStart": "預約時窗起點",
  "rules.dryRun.reservationWindowStartExample": "2026-06-01T09:30:00+08:00",
  "rules.dryRun.reservationWindowStartPlaceholder": "2026-06-01T09:30:00+08:00",
  "rules.dryRun.amountMinor": "金額 minor",
  "rules.dryRun.amountMinorExample": "180000",
  "rules.dryRun.amountMinorPlaceholder": "180000",
  "rules.dryRun.currency": "幣別",
  "rules.dryRun.currencyPlaceholder": "TWD",
  "rules.dryRun.costCenter": "成本中心",
  "rules.dryRun.costCenterPlaceholder": "CC-FIN",
  "rules.dryRun.passengerRole": "乘客角色",
  "rules.dryRun.passengerRoleExample": "employee",
  "rules.dryRun.passengerRolePlaceholder": "employee",
  "rules.dryRun.passengerId": "乘客 id",
  "rules.dryRun.passengerIdExample": "passenger-demo-001",
  "rules.dryRun.passengerIdPlaceholder": "passenger-demo-001",
  "rules.dryRun.dispatchSubtype": "派車子類型",
  "rules.dryRun.dispatchSubtypeExample": "enterprise_dispatch",
  "rules.dryRun.dispatchSubtypePlaceholder": "enterprise_dispatch",
  "rules.dryRun.vehiclePreference": "車種偏好",
  "rules.dryRun.vehiclePreferenceExample": "standard_taxi",
  "rules.dryRun.vehiclePreferencePlaceholder": "standard_taxi",
  "rules.dryRun.direction": "方向",
  "rules.dryRun.directionExample": "pickup",
  "rules.dryRun.directionPlaceholder": "pickup",
  "rules.dryRun.flightNoPresent": "是否有航班編號",
  "rules.dryRun.flightNo": "航班編號",
  "rules.dryRun.flightNoPlaceholder": "CI201",
  "rules.evaluation.decision": "決策",
  "rules.evaluation.matchedRules": "命中規則",
  "rules.evaluation.approvalRequired": "是否需要審批",
  "rules.evaluation.blocked": "是否阻擋",
  "rules.evaluation.warnings": "警示",
  "rules.evaluation.evaluatedAt": "評估時間",
  "rules.evaluation.matchedTitle": "命中的規則",
  "rules.evaluation.matchedSubtitle": "以下規則依優先序命中此輸入快照。",
  "rules.evaluation.priority": "優先序 {value}",
  "rules.evaluation.emptyMatchedTitle": "沒有命中任何規則",
  "rules.evaluation.emptyMatchedDescription":
    "此輸入會直接落到額度政策與預設審批行為。",
  "rules.evaluation.planTitle": "評估結果",
  "rules.evaluation.planSubtitle":
    "檢視額度影響、審批鏈、逾時與 fallback 政策。",
  "rules.evaluation.quotaImpact": "{scope} {dimension}：觸發 {trigger}",
  "rules.evaluation.timeout": "逾時",
  "rules.evaluation.noApprovalPlan": "此次評估沒有產生審批鏈。",
  "rules.emptyPreview.title": "空狀態預覽",
  "rules.emptyPreview.subtitle":
    "用這些連結檢查每一種空狀態 contract，不會改動資料。",
  "rules.quota.title": "額度政策",
  "rules.quota.subtitle": "每月租戶額度上限、剩餘量與 enforcement 模式。",
  "rules.quota.period": "期別",
  "rules.quota.bookingCountLimit": "訂單數上限",
  "rules.quota.amountMinorLimit": "金額 minor 上限",
  "rules.quota.enforcementMode": "Enforcement 模式",
  "rules.quota.remainingCount": "剩餘訂單數",
  "rules.quota.remainingAmount": "剩餘金額 minor",
  "rules.quota.remainingPercent": "剩餘百分比",
  "rules.quota.refreshedAt": "刷新時間",
  "rules.quota.bookingCountLimitInput": "訂單數上限",
  "rules.quota.bookingCountLimitPlaceholder": "12",
  "rules.quota.amountMinorLimitInput": "金額 minor 上限",
  "rules.quota.amountMinorLimitPlaceholder": "500000",
  "rules.quota.currencyPlaceholder": "TWD",
  "rules.quota.emptyTitle": "目前沒有額度摘要",
  "rules.quota.emptyDescription":
    "此租戶尚未 provision 額度摘要，或目前無法從後端讀取。",
  "rules.pendingQueue.title": "待審批佇列",
  "rules.pendingQueue.subtitle": "近期仍在等待租戶 approver 處理的審批請求。",
  "rules.pendingQueue.ruleDue": "共命中 {count} 條規則。逾時時間：{dueAt}。",
  "rules.pendingQueue.emptyTitle": "目前沒有待審批請求",
  "rules.pendingQueue.emptyDescription":
    "目前沒有 approver 尚未處理的審批請求。",
  "rules.ledger.title": "額度 ledger",
  "rules.ledger.subtitle": "近期 reserve、release、consume 與 adjust 紀錄。",
  "rules.ledger.column.booking": "訂單",
  "rules.ledger.column.dimension": "維度",
  "rules.ledger.column.type": "類型",
  "rules.ledger.column.amount": "數值",
  "rules.ledger.column.createdAt": "建立時間",
  "rules.ledger.emptyTitle": "目前沒有 ledger 紀錄",
  "rules.ledger.emptyDescription":
    "當評估流程開始保留或消耗額度時，這裡會出現紀錄。",
  "rules.link.costCenters": "開啟成本中心",
  "rules.link.users": "開啟使用者",
  "rules.link.auditTrail": "開啟稽核軌跡",
  "rules.empty.noData.title": "目前還沒有審批規則",
  "rules.empty.noData.description":
    "建立第一條規則或額度政策後，租戶 lane 才會開始管控訂單。",
  "rules.empty.notProvisioned.title": "規則工作區尚未 provision",
  "rules.empty.notProvisioned.description":
    "租戶治理尚未為此工作區 provision 審批規則與額度政策。",
  "rules.empty.fetchFailed.title": "規則資料讀取失敗",
  "rules.empty.fetchFailed.description":
    "目前無法載入後端讀模型，請在上游服務恢復後重試。",
  "rules.empty.permissionDenied.title": "沒有存取權限",
  "rules.empty.permissionDenied.description":
    "你目前的角色無法檢視或修改此租戶的審批規則。",
  "rules.empty.externalUnavailable.title": "相依服務暫時無法使用",
  "rules.empty.externalUnavailable.description":
    "審批規則依賴的下游服務目前不可用。",
  "rules.empty.filteredEmpty.title": "目前篩選條件下沒有規則",
  "rules.empty.filteredEmpty.description":
    "請調整目前篩選或空狀態預覽，查看其他情境。",
  "rules.state.active": "啟用中",
  "rules.state.paused": "已暫停",
  "rules.state.enabled": "可用",
  "rules.state.disabled": "停用",
  "rules.action.newRule": "新增規則",
  "rules.action.dryRun": "Dry run",
  "rules.action.edit": "編輯",
  "rules.action.selected": "已選取",
  "rules.action.remove": "移除",
  "rules.action.addCondition": "新增條件",
  "rules.action.addApprover": "新增 approver",
  "rules.action.saveRule": "儲存規則",
  "rules.action.createRule": "建立規則",
  "rules.action.moveEarlier": "往前移",
  "rules.action.moveLater": "往後移",
  "rules.action.disableSelected": "停用選取規則",
  "rules.action.evaluateRules": "評估規則",
  "rules.action.openBooking": "開啟訂單",
  "rules.action.saveQuotaPolicy": "儲存額度政策",
  "rules.action.error.integerRequired": "{field} 必須是整數。",
  "rules.action.error.timestampTimezoneRequired":
    "{field} 必須包含明確時區 offset。",
  "rules.action.error.timestampInvalid": "{field} 不是有效時間戳。",
  "rules.action.error.requiredField": "{field} 為必填。",
  "rules.action.error.jsonInvalid": "{field} 必須是有效 JSON。",
  "rules.action.error.unsupportedApprovalAction": "不支援的規則動作：{value}。",
  "rules.action.error.unsupportedApprovalMode": "不支援的審批模式：{value}。",
  "rules.action.error.unsupportedConditionField": "不支援的條件欄位：{value}。",
  "rules.action.error.unsupportedConditionOperator":
    "不支援的條件運算子：{value}。",
  "rules.action.error.unsupportedApproverKind":
    "不支援的 approver 類型：{value}。",
  "rules.action.error.unsupportedFallbackPolicy":
    "不支援的 fallback 政策：{value}。",
  "rules.action.error.unsupportedQuotaEnforcementMode":
    "不支援的額度 enforcement 模式：{value}。",
  "rules.action.error.conditionValueRequired": "每個條件都必須提供比較值。",
  "rules.action.error.conditionNumberInvalid": "條件值必須是數字：{value}。",
  "rules.action.error.conditionBooleanInvalid":
    "布林條件只接受 true 或 false。",
  "rules.action.error.conditionRequired": "至少需要一個條件。",
  "rules.action.error.ruleNameRequired": "規則名稱為必填。",
  "rules.action.error.priorityRequired": "優先序為必填。",
  "rules.action.error.ruleActionRequired": "規則動作為必填。",
  "rules.action.error.approverRequired":
    "需要審批的規則至少要有一位 approver。",
  "rules.action.error.ruleSaveTitle": "無法儲存規則",
  "rules.action.error.ruleSaveDescription": "請檢查規則內容後再試一次。",
  "rules.action.error.ruleSelectionRequired": "停用前請先選取規則。",
  "rules.action.error.disabledReasonRequired": "暫停規則前請提供停用原因。",
  "rules.action.error.ruleDisableTitle": "無法停用規則",
  "rules.action.error.ruleDisableDescription":
    "請檢查選取的規則與停用原因後再試一次。",
  "rules.action.error.orderedRuleIdsRequired": "ordered rule ids 為必填。",
  "rules.action.error.ruleOrderUpdateTitle": "無法更新規則順序",
  "rules.action.error.ruleOrderUpdateDescription":
    "請刷新目前規則清單後再試一次。",
  "rules.action.error.quotaCurrencyRequired": "幣別為必填。",
  "rules.action.error.quotaEnforcementModeRequired":
    "額度 enforcement 模式為必填。",
  "rules.action.error.quotaPolicyUpdateTitle": "無法儲存額度政策",
  "rules.action.error.quotaPolicyUpdateDescription":
    "請檢查額度數值與 enforcement 模式後再試一次。",
  "rules.action.error.dryRunStartRequired":
    "dry run 評估必須提供預約時窗起點。",
  "rules.action.error.dryRunTitle": "無法評估規則",
  "rules.action.error.dryRunDescription": "請檢查 dry run 快照欄位後再試一次。",
  "rules.action.success.ruleUpdatedTitle": "規則已更新",
  "rules.action.success.ruleCreatedTitle": "規則已建立",
  "rules.action.success.ruleSavedDescription":
    "{ruleName} 已儲存，rules lane 會重新整理。",
  "rules.action.success.ruleDisabledTitle": "規則已停用",
  "rules.action.success.ruleDisabledDescription":
    "{ruleName} 已停用，不再參與新的評估。",
  "rules.action.success.ruleOrderUpdatedTitle": "規則順序已更新",
  "rules.action.success.ruleOrderUpdatedDescription": "新的規則優先序已儲存。",
  "rules.action.success.quotaPolicyUpdatedTitle": "額度政策已更新",
  "rules.action.success.quotaPolicyUpdatedDescription": "月度額度政策已儲存。",
  "rules.action.success.dryRunCompletedTitle": "Dry run 評估完成",
  "rules.action.success.dryRunCompletedDescription":
    "決策：{decision}。請檢查下方命中規則與額度影響。",
  "rules.value.noApprovalChain": "沒有審批鏈",
  "rules.value.unlimited": "無上限",
  "rules.value.unknown": "未知",
  "rules.value.true": "是",
  "rules.value.false": "否",
  "rules.value.yes": "是",
  "rules.value.no": "否",
  "rules.value.none": "無",
  "rules.value.joinPlus": "+",
  "rules.condition.summary": "{field} {operator} {value}",
  "rules.condition.and": "且",
  "rules.approver.kindWithValue": "{kind}：{value}",
  "rules.enum.action.allow": "放行",
  "rules.enum.action.warn": "警示",
  "rules.enum.action.flag_manual_review": "標記人工複核",
  "rules.enum.action.require_approval": "需要審批",
  "rules.enum.action.block": "阻擋",
  "rules.enum.approvalMode.any_of": "任一 approver 可核准",
  "rules.enum.approvalMode.all_of_parallel": "全部 approver 平行核准",
  "rules.enum.approvalMode.ordered_chain": "依序審批鏈",
  "rules.enum.conditionField.booking.amount_minor": "訂單金額 minor",
  "rules.enum.conditionField.booking.business_dispatch_subtype": "派車子類型",
  "rules.enum.conditionField.booking.vehicle_preference": "車種偏好",
  "rules.enum.conditionField.booking.direction": "方向",
  "rules.enum.conditionField.booking.flight_no_present": "是否有航班編號",
  "rules.enum.conditionField.booking.reservation_window_start": "預約時窗起點",
  "rules.enum.conditionField.booking.passenger.role": "乘客角色",
  "rules.enum.conditionField.booking.passenger.id": "乘客 id",
  "rules.enum.conditionField.cost_center.code": "成本中心代碼",
  "rules.enum.conditionField.cost_center.monthly_quota_remaining_amount_minor":
    "成本中心剩餘金額 minor",
  "rules.enum.conditionField.cost_center.monthly_quota_remaining_percent":
    "成本中心剩餘百分比",
  "rules.enum.conditionField.tenant.monthly_quota_remaining_amount_minor":
    "租戶剩餘金額 minor",
  "rules.enum.conditionField.tenant.monthly_quota_remaining_percent":
    "租戶剩餘百分比",
  "rules.enum.operator.eq": "=",
  "rules.enum.operator.neq": "!=",
  "rules.enum.operator.gt": ">",
  "rules.enum.operator.gte": ">=",
  "rules.enum.operator.lt": "<",
  "rules.enum.operator.lte": "<=",
  "rules.enum.operator.in": "包含於",
  "rules.enum.operator.not_in": "不包含於",
  "rules.enum.operator.exists": "存在",
  "rules.enum.operator.equals": "=",
  "rules.enum.operator.not_equals": "!=",
  "rules.enum.operator.greater_than": ">",
  "rules.enum.operator.greater_than_or_equal": ">=",
  "rules.enum.operator.less_than": "<",
  "rules.enum.operator.less_than_or_equal": "<=",
  "rules.enum.valueKind.text": "文字",
  "rules.enum.valueKind.number": "數字",
  "rules.enum.valueKind.boolean": "布林",
  "rules.enum.valueKind.list": "清單",
  "rules.enum.principalKind.tenant_user": "租戶使用者",
  "rules.enum.principalKind.tenant_role": "租戶角色",
  "rules.enum.principalKind.cost_center_owner": "成本中心負責人",
  "rules.enum.principalKind.tenant_finance_admin": "租戶財務管理員",
  "rules.enum.principalKind.tenant_admin": "租戶管理員",
  "rules.enum.principalKind.user": "使用者",
  "rules.enum.principalKind.role": "角色",
  "rules.enum.fallbackPolicy.auto_reject": "自動拒絕",
  "rules.enum.fallbackPolicy.escalate_to_tenant_admin": "升級到租戶管理員",
  "rules.enum.fallbackPolicy.manual_ops_review": "轉人工 ops 複核",
  "rules.enum.decision.allow": "放行",
  "rules.enum.decision.warn": "警示",
  "rules.enum.decision.require_approval": "需要審批",
  "rules.enum.decision.block": "阻擋",
  "rules.enum.decision.manual_review": "人工複核",
  "rules.enum.decision.unknown": "未知",
  "rules.enum.emptyReason.no_data": "沒有資料",
  "rules.enum.emptyReason.not_provisioned": "尚未 provision",
  "rules.enum.emptyReason.fetch_failed": "讀取失敗",
  "rules.enum.emptyReason.permission_denied": "權限不足",
  "rules.enum.emptyReason.external_unavailable": "外部服務不可用",
  "rules.enum.emptyReason.filtered_empty": "篩選後為空",
  "rules.enum.enforcementMode.warn_only": "僅警示",
  "rules.enum.enforcementMode.require_approval": "需要審批",
  "rules.enum.enforcementMode.hard_block": "直接阻擋",
  "rules.enum.ledgerDimension.booking_count": "訂單數",
  "rules.enum.ledgerDimension.amount_minor": "金額 minor",
  "rules.enum.ledgerEntryType.reserve": "保留",
  "rules.enum.ledgerEntryType.release": "釋放",
  "rules.enum.ledgerEntryType.consume": "消耗",
  "rules.enum.ledgerEntryType.adjust": "調整",
  "rules.enum.quotaTrigger.none": "未觸發",
  "rules.enum.quotaTrigger.warn": "警示",
  "rules.enum.quotaTrigger.approval": "需要審批",
  "rules.enum.quotaTrigger.block": "阻擋",
  "rules.enum.requestStatus.pending": "待審批",
  "rules.enum.requestStatus.approved": "已核准",
  "rules.enum.requestStatus.rejected": "已拒絕",
  "rules.enum.requestStatus.cancelled_by_re_evaluation": "重新評估後取消",
  "rules.enum.requestStatus.timeout_escalated": "逾時升級",

  // ── sla (i18n-fullsweep 20260614) ──
  "sla.error.requestFailedTitle": "SLA 設定檔請求失敗",
  "sla.error.unknown": "未知錯誤",
  "sla.empty.noData.title": "尚無 SLA 資料",
  "sla.empty.noData.body":
    "此租戶尚未寫入任何 SLA 門檻。請先建立等候、抵達與完成的分鐘門檻。",
  "sla.empty.notProvisioned.title": "SLA profile 尚未 provision",
  "sla.empty.notProvisioned.body":
    "此租戶還沒有 SLA profile。完成初始設定後，整合治理頁才會把 SLA 標為 ready。",
  "sla.empty.fetchFailed.title": "SLA profile 讀取失敗",
  "sla.empty.fetchFailed.body":
    "目前無法取得 SLA profile。重新整理後若仍失敗，請查看稽核或整合治理路徑追查請求。",
  "sla.empty.permissionDenied.title": "沒有權限變更 SLA",
  "sla.empty.permissionDenied.body":
    "只有 tenant admin 可維護 SLA profile。若你是唯讀角色，請聯絡租戶管理員代為更新。",
  "sla.empty.externalUnavailable.title": "SLA 依賴服務暫時不可用",
  "sla.empty.externalUnavailable.body":
    "SLA profile 目前受外部計算或同步服務影響而不可用。請稍後重試並留意平台公告。",
  "sla.empty.filteredEmpty.title": "目前篩選條件下沒有結果",
  "sla.empty.filteredEmpty.body":
    "目前檢視條件下沒有可顯示的 SLA profile。請清除外部篩選條件，或從整合就緒度重新進入本頁。",
  "sla.empty.messageCode": "messageCode",
  "sla.empty.recommendedAction": "建議動作",
  "sla.empty.transportTone": "transport_error",
  "sla.empty.transportTitle": "SLA 畫面暫時無法載入",
  "sla.empty.transportBody":
    "這是 transport 或 request failure，不屬於 Q-X15 的六種 EmptyReason。請重新整理，或改從整合就緒度與稽核追查。",
  "sla.empty.transportError": "錯誤",
  "sla.action.missingData": "無資料",
  "sla.action.update": "儲存設定",
  "sla.action.recalculate": "重算既有訂單",
  "sla.action.available": "{action} 可直接執行",
  "sla.action.unavailable": "{action} 目前不可執行：{reason}",
  "sla.summary.updatedAt": "更新時間",
  "sla.summary.updatedBy": "更新者",
  "sla.summary.profileState": "設定檔狀態",
  "sla.summary.profileConfigured": "configured",
  "sla.summary.recalculationState": "重算狀態",
  "sla.summary.lastRecalculation": "上次重算",
  "sla.summary.idle": "idle",
  "sla.summary.refreshTier": "刷新層級",
  "sla.refresh.urgent": "即時推播，5 秒後援輪詢",
  "sla.refresh.fast": "3 秒自動更新",
  "sla.refresh.dispatch": "5 秒自動更新",
  "sla.refresh.medium": "15 秒自動更新",
  "sla.refresh.mediumSlow": "30 秒自動更新",
  "sla.refresh.slow": "30 秒自動更新",
  "sla.refresh.manual": "手動更新",
  "sla.validation.required": "{field} 不能留白。",
  "sla.validation.integer": "{field} 必須是大於等於 0 的整數分鐘。",
  "sla.modal.update.title": "確認更新 SLA Profile",
  "sla.modal.update.body":
    "門檻變更會影響新建立的訂單，以及之後重新計算的 SLA event。確認後會寫入稽核軌跡。",
  "sla.modal.update.confirm": "確認儲存",
  "sla.modal.recalculate.title": "確認重算既有訂單",
  "sla.modal.recalculate.body":
    "此操作會對既有訂單送出 SLA 重算請求。receipt 會回傳 accepted 或 completed 狀態，並可在稽核追蹤。",
  "sla.modal.recalculate.confirm": "確認重算",
  "sla.modal.default.title": "確認操作",
  "sla.modal.default.body": "此操作會留下稽核軌跡。",
  "sla.modal.default.confirm": "確認",
  "sla.recalculation.queued": "排隊中",
  "sla.recalculation.completed": "completed",
  "sla.recalculation.failed": "失敗",
  "sla.recalculation.history": "歷史",
  "sla.error.reasonRequiredUpdate": "更新 SLA profile 前必須填寫變更原因。",
  "sla.error.reasonRequiredRecalculate": "重算既有訂單前必須填寫操作原因。",
  "sla.error.updateFailed": "SLA 更新失敗。",
  "sla.error.recalculateFailed": "SLA 重算請求失敗。",
  "sla.header.title": "SLA 設定檔",
  "sla.header.subtitle":
    "wait、arrival、completion 三個門檻，單位為分鐘 (Q-TEN07)",
  "sla.header.refresh": "重新整理",
  "sla.header.refreshTier": "刷新層級",
  "sla.header.freshness": "freshness",
  "sla.banner.actionError": "操作失敗",
  "sla.receipt.title": "操作回執",
  "sla.receipt.statusTitle": "狀態：{status}",
  "sla.receipt.status": "狀態",
  "sla.receipt.action": "action",
  "sla.receipt.actionId": "actionId",
  "sla.receipt.auditId": "auditId",
  "sla.receipt.resource": "resource",
  "sla.receipt.viewAudit": "查看稽核",
  "sla.receipt.auditMissing":
    "本次 receipt 未附可用的 audit deep link。auditId：{auditId}",
  "sla.banner.recalculationQueuedTitle": "既有訂單 SLA 重算已排入佇列",
  "sla.banner.recalculationHistoryTitle": "最近一次既有訂單重算請求",
  "sla.banner.recalculationQueuedBody":
    "本次重算請求已 accepted。auditId={auditId}。既有訂單在背景重算完成前，仍保留建立時的 snapshot。",
  "sla.banner.recalculationHistoryBody":
    "最近一次重算請求於 {time} 送出。既有訂單會保留建立時的 snapshot，直到該次重算將新的 SLA profile 套用完成。",
  "sla.banner.refreshTitle": "更新節奏：{code} / {label}",
  "sla.banner.refreshBody":
    "source={source} | generatedAt={generatedAt} | staleAfterMs={staleAfterMs}{nextResync}",
  "sla.banner.refreshNextResync": " | 下次同步 {time}",
  "sla.banner.unsupportedEmptyTitle": "不支援的空狀態原因",
  "sla.banner.unsupportedEmptyBody":
    "後端對 tenant SLA 路由回傳了 driver_not_eligible。此頁僅接受來自 Q-X15 與 Q-TEN02 的六種 tenant-console empty reason。",
  "sla.card.thresholds.title":
    "當前門檻：waitThresholdMin / arrivalThresholdMin / completionThresholdMin",
  "sla.card.thresholds.bannerTitle": "變更影響範圍：Q-TEN07",
  "sla.card.thresholds.bannerBody":
    "門檻變更會影響新建立的訂單與新計算的 SLA event。既有訂單會保留建立時的 SLA profile snapshot，除非管理員明確執行重算。",
  "sla.field.wait.label": "waitThresholdMin / 等候門檻",
  "sla.field.wait.hint": "超過此分鐘數後標記為 wait 違規。",
  "sla.field.arrival.label": "arrivalThresholdMin / 抵達門檻",
  "sla.field.arrival.hint": "ETA 與實際抵達時間的差異上限。",
  "sla.field.completion.label": "completionThresholdMin / 完成門檻",
  "sla.field.completion.hint": "預估與實際行車時間的差異上限。",
  "sla.field.unit": "單位",
  "sla.field.minutes": "分鐘",
  "sla.field.placeholder": "分鐘",
  "sla.footer.actionsAvailable":
    "CTA 顯示由 availableActions 決定。高風險動作會在確認視窗蒐集原因，送出後刷新本頁與相關 deep link。",
  "sla.footer.noActions": "目前 API 沒有回傳可操作的 SLA 動作。",
  "sla.footer.nextAction": "下一步",
  "sla.button.recalculateDisabled": "重算既有訂單：{reason}",
  "sla.button.updateDisabled": "儲存設定：{reason}",
  "sla.card.attainment.title": "效益：上月 SLA 達成率",
  "sla.card.attainment.body":
    "設計稿在右側卡片保留 SLA attainment 區塊。現有 contract 只回傳 profile、refresh 與 recalculation metadata，所以這裡只呈現已回傳欄位，不自行推估達成率。",
  "sla.card.attainment.provenance": "provenance",
  "sla.card.attainment.recalculationState": "重算狀態",
  "sla.card.attainment.crossAppLinks": "跨應用連結",
  "sla.card.followUp.title": "深連結與後續追蹤",
  "sla.card.followUp.body":
    "下列 deep links 全數直接使用 SLA view 的 resourceLinks metadata，前端不額外拼接 route。",
  "sla.modal.risk": "{risk} risk",
  "sla.modal.reasonLabel": "操作原因",
  "sla.modal.reasonHint": "此欄位為必填，提交後會寫入稽核軌跡。",
  "sla.modal.reasonPlaceholder": "請說明這次門檻變更或重算的原因。",
  "sla.modal.cancel": "取消",

  // ── audit (i18n-fullsweep 20260614) ──
  "audit.actor.tenant": "tenant",
  "audit.actor.ops": "ops",
  "audit.actor.platform": "platform",
  "audit.actor.partner": "partner",
  "audit.actor.system": "system",
  "audit.actor.masked": "masked",
  "audit.actor.systemName": "system",
  "audit.link.bookings": "查看租戶訂單",
  "audit.link.invoices": "查看發票",
  "audit.link.costCenters": "查看成本中心",
  "audit.link.users": "查看使用者與角色",
  "audit.link.passengers": "查看乘客名錄",
  "audit.link.addresses": "在 Tenant Console 檢視地址脈絡",
  "audit.link.rules": "查看審批規則與請求",
  "audit.link.costCenterQuota": "查看成本中心與額度",
  "audit.link.settings": "查看租戶設定",
  "audit.link.apiKeys": "查看 API 金鑰",
  "audit.link.webhooks": "查看 Webhook 狀態",
  "audit.link.partner": "查看 Partner Booking 設定",
  "audit.link.reportJob": "查看報表工作明細",
  "audit.link.tenantConsole": "在 Tenant Console 檢視",
  "audit.link.opsConsole": "在 Ops Console 開啟",
  "audit.link.platformAdminOpen": "在 Platform Admin 開啟",
  "audit.link.platformAdminAudit": "在 Platform Admin 檢視稽核",
  "audit.detail.expand": "展開",
  "audit.detail.audit": "audit",
  "audit.detail.old": "old",
  "audit.detail.new": "新增",
  "audit.detail.link": "link",
  "audit.detail.noResource": "無可導向的資源明細",
  "audit.pageAction.filter.label": "篩選",
  "audit.pageAction.filter.helper":
    "依 actor、module、action、時間範圍收斂結果。",
  "audit.pageAction.refresh.label": "重新整理",
  "audit.pageAction.refresh.helper": "T6 手動層級，不做自動輪詢。",
  "audit.pageAction.export.label": "匯出",
  "audit.pageAction.export.helper":
    "匯出目前的篩選結果，對應簽名 artifact workflow。",
  "audit.pageAction.default.helper":
    "是否顯示與禁用狀態由 availableActions 決定。",
  "audit.empty.notProvisioned.title": "租戶稽核檢視尚未啟用",
  "audit.empty.notProvisioned.body":
    "此租戶的 evidence lane 尚未完整 provision。治理設定完成後，tenant admin 與財務角色才會看到 append-only audit ledger。",
  "audit.empty.permissionDenied.title": "目前身分沒有 audit read 權限",
  "audit.empty.permissionDenied.body":
    "此頁只對具備 tenant-scoped audit visibility 的角色開放。若這不是預期行為，請由 tenant admin 檢查角色與範圍設定。",
  "audit.empty.externalUnavailable.title": "外部 evidence 來源暫時不可用",
  "audit.empty.externalUnavailable.body":
    "目前顯示通道未能取得完整 cross-actor evidence。這個狀態不會假裝成空資料；待上游恢復後請手動 refresh。",
  "audit.empty.fetchFailed.title": "稽核資料讀取失敗",
  "audit.empty.fetchFailed.body":
    "後端回應失敗，頁面不會用假資料填補。請稍後重試，或確認 API 與 auth bootstrap 是否正常。",
  "audit.empty.filteredEmpty.title": "目前篩選條件沒有命中紀錄",
  "audit.empty.filteredEmpty.body":
    "Cross-actor audit 仍存在，但此組 actor、module、action、時間條件下沒有相符列。清除篩選即可回到完整 tenant scope。",
  "audit.empty.noData.title": "目前沒有任何稽核紀錄",
  "audit.empty.noData.body":
    "此租戶尚未產生可見的 state-changing evidence。等第一筆 tenant、ops、platform 或 system 動作落地後，這裡會顯示 append-only ledger。",
  "audit.col.at": "時間",
  "audit.col.actor": "操作者",
  "audit.col.module": "模組",
  "audit.col.action": "動作",
  "audit.col.resource": "資源",
  "audit.col.request": "請求",
  "audit.col.detail": "明細",
  "audit.header.title": "稽核：cross-actor",
  "audit.header.subtitle":
    "不可變，保存 7 年，包含所有 actor realm 對 tenant 資源的動作 (Q-TEN13)",
  "audit.header.export": "匯出（簽名 artifact）",
  "audit.meta.refresh": "T6 手動刷新",
  "audit.meta.visible": "可見 {count}",
  "audit.meta.scope": "租戶範圍 {count}",
  "audit.meta.snapshot": "快照 {time}",
  "audit.meta.source": "來源 {source}",
  "audit.meta.manual": "手動",
  "audit.meta.live": "live",
  "audit.banner.visibility.title": "跨 actor 可見性：Q-TEN13",
  "audit.banner.visibility.body":
    "本租戶可看到：(a) 自家使用者對自家資源的動作；(b) ops 對 booking 與 complaint 資源的動作；(c) platform admin 影響租戶設定的動作；(d) system 對租戶資源的動作。敏感欄位由 policy 自動遮罩。",
  "audit.banner.receiptHitTitle": "回執深層連結：{auditId}",
  "audit.banner.receiptMissTitle": "Receipt deep link 未命中",
  "audit.banner.receiptHitBody":
    "此頁已接住 action receipt 的 auditId，並將 ledger 聚焦到該筆紀錄。",
  "audit.banner.receiptMissBody":
    "目前 tenant scope 內找不到這筆 auditId。可能屬於其他租戶、仍在同步，或 receipt 指向錯誤紀錄。",
  "audit.filters.title": "篩選",
  "audit.filters.subtitle":
    "依 actor、module、action、時間範圍調查 tenant-owned evidence。",
  "audit.filters.disabled": "disabled",
  "audit.filters.actorLabel": "操作者 realm",
  "audit.filters.actorAll": "所有 actor realm",
  "audit.filters.moduleLabel": "模組",
  "audit.filters.moduleAll": "所有模組",
  "audit.filters.actionLabel": "動作",
  "audit.filters.actionAll": "所有動作",
  "audit.filters.fromLabel": "起",
  "audit.filters.toLabel": "迄",
  "audit.filters.auditIdLabel": "稽核回執",
  "audit.filters.auditIdHint": "支援 action receipt deep link。",
  "audit.filters.auditIdPlaceholder": "audit_...",
  "audit.filters.apply": "套用篩選",
  "audit.filters.refresh": "手動刷新",
  "audit.filters.export": "匯出篩選結果",
  "audit.filters.clear": "清除條件",
  "audit.filters.loadErrorPrefix": "目前 audit API 讀取失敗",
  "audit.filters.footnote":
    "Tenant-owned resource 留在本 app；ops 與 platform-owned evidence 走 deep link 新分頁。manual tier 不會自動輪詢。",
  "audit.ledger.title": "僅可附加帳冊",
  "audit.ledger.subtitle":
    "時間優先、request-first correlation，並保留逐筆展開與跨 app deep link。",
  "audit.csv.createdAt": "建立時間",
  "audit.csv.auditId": "auditId",
  "audit.csv.actorRealm": "actor realm",
  "audit.csv.actorType": "actor type",
  "audit.csv.actorId": "actor id",
  "audit.csv.moduleName": "module",
  "audit.csv.actionName": "action",
  "audit.csv.resourceType": "resource type",
  "audit.csv.resourceId": "resource id",
  "audit.csv.requestId": "request id",

  // ── invoices (i18n-fullsweep 20260614) ──

  "invoices.title": "發票",
  "invoices.subtitle": "發票歷史、篩選條件與後端發布的操作",
  "invoices.pageLead":
    "狀態與 CTA 以 backend read model 為準。此頁僅呈現 availableActions、EmptyReason、refresh tier 與跨應用深層連結，不在 client 端自行推導角色權限。",
  "invoices.meta.source": "來源 {value}",
  "invoices.meta.sourceLive": "即時",
  "invoices.meta.sourceCache": "快取",
  "invoices.meta.sourceSandbox": "沙箱",
  "invoices.meta.sourceStatic": "靜態",
  "invoices.meta.sourceUnknown": "未知",
  "invoices.meta.visible": "{count} 筆可見",
  "invoices.meta.total": "共 {count} 筆",
  "invoices.meta.overdue": "{count} 筆逾期",
  "invoices.meta.expiredArtifacts": "{count} 筆檔案已過期",
  "invoices.summary.visible.label": "可見發票",
  "invoices.summary.visible.caption":
    "套用狀態、期別與 id 篩選後的當前清單切片",
  "invoices.summary.overdue.label": "逾期",
  "invoices.summary.overdue.caption": "緊急狀態需與一般已開立發票區分顯示",
  "invoices.summary.expired.label": "已過期檔案",
  "invoices.summary.expired.caption":
    "即使簽名下載連結過期，發票中繼資料仍需保留",
  "invoices.summary.amount.label": "可見金額",
  "invoices.summary.amount.caption": "財務使用者可先核對目前切片，再開啟明細",
  "invoices.error.unknown": "未知的租戶發票錯誤。",
  "invoices.error.requestFailed": "請求失敗。",
  "invoices.error.billingProfile": "帳務設定檔：{message}",
  "invoices.error.register": "發票清單：{message}",
  "invoices.error.degradedTitle": "發票讀取模型已降級",
  "invoices.refresh.staleAfterSeconds": "{count} 秒",
  "invoices.refresh.staleAfterMinutes": "{count} 分",
  "invoices.refresh.staleAfterSuffix": " · 過期視窗 {value}",
  "invoices.refresh.badge":
    "{packetTier} · {runtimeTier} · {cadenceLabel}{staleAfter}",
  "invoices.refresh.state.fresh": "最新",
  "invoices.refresh.state.stale": "過期",
  "invoices.refresh.state.degraded": "降級",
  "invoices.refresh.state.unknown": "未知",
  "invoices.banner.freshnessTitle": "快照新鮮度警告",
  "invoices.banner.freshnessBody":
    "目前內容產生於 {generatedAt}。refresh tier 為 {packetTier} / {runtimeTier}{staleAfter}。當資料不是 fresh 時，頁面必須明確提示，而不是假裝即時。",
  "invoices.section.list": "發票清單",
  "invoices.section.listSub":
    "狀態、期別與發票 id 篩選，並維持逾期與檔案過期狀態可見",
  "invoices.filter.search": "依發票 id 搜尋",
  "invoices.filter.searchPlaceholder": "inv_2026_05_001",
  "invoices.filter.status": "狀態",
  "invoices.filter.period": "期別",
  "invoices.filter.allPeriods": "全部期別",
  "invoices.filter.apply": "套用篩選",
  "invoices.filter.clear": "清除",
  "invoices.table.invoice": "發票",
  "invoices.table.period": "期別",
  "invoices.table.amount": "金額",
  "invoices.table.status": "狀態",
  "invoices.table.due": "到期",
  "invoices.table.issued": "開立",
  "invoices.table.artifact": "檔案",
  "invoices.table.actions": "操作",
  "invoices.artifact.missing": "檔案缺失",
  "invoices.artifact.expired": "檔案已過期",
  "invoices.artifact.ready": "檔案就緒",
  "invoices.artifact.none": "沒有檔案 URL",
  "invoices.artifact.expiresAt": "expiresAt {value}",
  "invoices.empty.notProvisioned.title": "尚未完成帳務設定",
  "invoices.empty.notProvisioned.body":
    "租戶帳務設定檔尚未就緒。請先補齊發票抬頭、稅籍與月結設定，再回到發票頁。",
  "invoices.empty.fetchFailed.title": "發票快照讀取失敗",
  "invoices.empty.fetchFailed.body":
    "本次載入沒有取得可信的發票清單。頁面會保留語境並要求使用者重試，而不是暗示目前沒有資料。",
  "invoices.empty.permissionDenied.title": "目前角色無法檢視發票",
  "invoices.empty.permissionDenied.body":
    "這不是空資料。後端拒絕目前角色查看租戶發票，需要回到角色或權限設定處理。",
  "invoices.empty.externalUnavailable.title": "外部檔案服務暫時不可用",
  "invoices.empty.externalUnavailable.body":
    "發票頁仍存在，但簽名下載或相關外部依賴暫時無法提供完整結果。",
  "invoices.empty.filteredEmpty.title": "目前篩選條件沒有符合的發票",
  "invoices.empty.filteredEmpty.body":
    "保留狀態、期別與發票 id 的查詢語境，並提供清楚的回復路徑，避免把搜尋失敗誤解為租戶沒有任何發票。",
  "invoices.empty.noData.title": "這個租戶目前還沒有發票",
  "invoices.empty.noData.body":
    "系統讀取正常，但目前租戶範圍內尚未產生任何發票紀錄。使用者仍可回到帳務概覽或稽核確認月結狀態。",
  "invoices.empty.messageCode": "messageCode：{value}",
  "invoices.empty.nextAction": "下一步：{value}",
  "invoices.action.openBillingSetup": "前往帳務設定",
  "invoices.action.refreshSnapshot": "重新整理快照",
  "invoices.action.reviewAccess": "檢查角色權限",
  "invoices.action.openPlatformAudit": "前往平台稽核",
  "invoices.action.clearFilters": "清除篩選",
  "invoices.action.openBilling": "前往帳務概覽",
  "invoices.action.downloadArtifact": "下載簽名檔",
  "invoices.action.viewDetail": "檢視詳情",
  "invoices.action.platformAudit": "平台稽核",
  "invoices.action.unavailableGeneric": "不可用操作",
  "invoices.action.disabled": "{label}已停用",
  "invoices.action.unavailable": "{label}不可用",
  "invoices.action.expired": "{label}已過期",
  "invoices.section.selected": "已選發票",
  "invoices.section.selectedSub":
    "在 drawer 或獨立路由拆出前，右側先保留 packet 要求的必要明細",
  "invoices.selected.overdue": "逾期發票",
  "invoices.selected.overdueBody":
    "已逾預設付款期限，必須與一般已開立狀態分開提示。",
  "invoices.selected.artifactExpired": "檔案已過期",
  "invoices.selected.artifactExpiredBody":
    "簽名下載連結已過期，但發票中繼資料與治理去向仍需保留。",
  "invoices.selected.billingTitle": "帳務抬頭",
  "invoices.selected.amount": "金額",
  "invoices.selected.period": "期別",
  "invoices.selected.periodValue": "{start} 到 {end}",
  "invoices.selected.issuedAt": "開立日",
  "invoices.selected.dueDate": "到期日",
  "invoices.selected.artifactUrl": "檔案 URL",
  "invoices.selected.expiresAt": "expiresAt",
  "invoices.selected.availableActions": "可用操作",
  "invoices.selected.picker": "發票選擇器",
  "invoices.selected.viewDetail": "檢視詳情",
  "invoices.section.crossApp": "跨應用上下文",
  "invoices.section.crossAppSub": "深層連結與明細歸屬",
  "invoices.selected.deepLinks": "深層連結",
  "invoices.selected.lines": "明細項目",
  "invoices.selected.line.orderId": "訂單編號：{value}",
  "invoices.section.context": "發票上下文",
  "invoices.section.contextSub": "選擇一筆發票以檢視明細、檔案狀態與深層連結",
  "invoices.section.contextBody":
    "發票詳情會顯示在右側。若目前是 empty state，右欄維持空白，不假裝已有明細資料。",
  "invoices.status.all": "全部",
  "invoices.status.draft": "草稿",
  "invoices.status.issued": "已開立",
  "invoices.status.paid": "已付款",
  "invoices.status.overdue": "逾期",
  "invoices.status.unknown": "未知",
  "invoices.reason.notProvisioned": "尚未設定",
  "invoices.reason.fetchFailed": "讀取失敗",
  "invoices.reason.permissionDenied": "權限不足",
  "invoices.reason.externalUnavailable": "外部服務不可用",
  "invoices.reason.filteredEmpty": "篩選結果為空",
  "invoices.reason.noData": "尚無資料",

  // ── billing (i18n-fullsweep 20260614) ──

  "billing.form.email": "帳務電子郵件",
  "billing.form.save": "儲存帳務資料",
  "billing.form.saving": "儲存中…",
  "billing.form.reset": "還原變更",
  "billing.form.required": "請填寫發票抬頭與帳務電子郵件。",
  "billing.form.saved": "已儲存帳務資料。",
  "billing.form.failed": "無法儲存帳務資料。已保留填寫內容，請稍後重試。",
  "billing.form.unavailable": "目前無法編輯帳務資料。",
  "billing.form.open": "開啟帳務資料",
  "billing.action.editProfile": "編輯帳務資料",
  "billing.action.openInvoices": "前往發票",
  "billing.action.refresh": "重新整理",
  "billing.refresh.title": "更新頻率 T5 · 租戶慢速（30 秒）",
  "billing.refresh.body":
    "此頁以 {seconds} 秒的租戶慢速節奏更新（tier: {tier}）。快照載入於 {generatedAt}。",
  "billing.error.profile": "租戶帳務設定檔讀取失敗。",
  "billing.error.invoices": "租戶發票讀取失敗。",
  "billing.error.statements": "租戶對帳單讀取失敗。",
  "billing.error.quota": "租戶額度摘要讀取失敗。",
  "billing.error.loadTitle": "帳務資料暫時無法完整載入",
  "billing.empty.notProvisioned.title": "帳務概覽",
  "billing.empty.notProvisioned.body":
    "此租戶尚未建立帳務檔案、當期用量或發票資料。請先完成帳務設定，再回到此頁查看當前快照。",
  "billing.empty.fetchFailed.title": "帳務資料載入失敗",
  "billing.empty.fetchFailed.body":
    "路由仍可使用，但帳務設定檔讀取失敗。請於後端相依服務恢復後重試。",
  "billing.empty.permissionDenied.title": "目前角色無法檢視帳務",
  "billing.empty.permissionDenied.body":
    "頁面可進入，但目前操作者沒有租戶帳務存取權限（需要 tc_admin 或 tc_finance）。",
  "billing.empty.externalUnavailable.title": "下游帳務服務暫時無法使用",
  "billing.empty.externalUnavailable.body":
    "用量與發票來源的部分上游服務目前無回應或回傳過期資料，因此當期數字可能不完整。",
  "billing.empty.filteredEmpty.title": "目前篩選條件沒有資料",
  "billing.empty.filteredEmpty.body":
    "帳務資料存在，但目前篩選沒有對應結果。請清除篩選或改選其他期別。",
  "billing.empty.noData.title": "本期尚無帳務活動",
  "billing.empty.noData.body":
    "帳務設定檔已建立，但本期尚未出現發票或用量紀錄。一旦有活動入帳，就會顯示於此。",
  "billing.kpi.accrued": "本期累計",
  "billing.kpi.projected": "預估結帳（run-rate）",
  "billing.kpi.projectedSub": "{periodKey} 月結 · 線性推估",
  "billing.kpi.projectedEmpty": "尚無當期",
  "billing.kpi.tripCount": "本期趟次",
  "billing.kpi.averageTicket": "平均單筆",
  "billing.quota.share": "{percent}% / {count} 配額",
  "billing.quota.unset": "未設定趟次配額",
  "billing.section.profileEmpty":
    "帳務設定檔尚未建立。完成設定後，發票抬頭、統一編號與聯絡資訊會顯示於此。",
  "billing.empty.invoices": "目前沒有可顯示的發票。",
  "billing.profile.invoiceTitle": "發票抬頭",
  "billing.profile.taxId": "統一編號",
  "billing.profile.contact": "計費聯絡人",
  "billing.profile.address": "帳單地址",
  "billing.profile.settlementMethod": "結算方式",
  "billing.profile.settlementMethodValue": "月結發票",
  "billing.profile.updatedAt": "最後更新",
  "billing.col.invoice": "發票",
  "billing.col.period": "期別",
  "billing.col.amount": "金額",
  "billing.col.status": "狀態",
  "billing.col.due": "到期",
  "billing.status.draft": "草稿",
  "billing.status.issued": "已開立",
  "billing.status.paid": "已付款",
  "billing.status.pending": "待處理",
  "billing.status.unknown": "未知",

  // ── passengers (i18n-fullsweep 20260614) ──
  "passengers.tab.all": "全部",
  "passengers.tab.employee": "員工",
  "passengers.tab.visitor": "訪客",
  "passengers.tab.disabled": "停用",
  "passengers.header.title": "乘客通訊錄",
  "passengers.header.subtitle": "員工、訪客、啟用狀態、同意書版本與軟停用。",
  "passengers.action.apply": "套用",
  "passengers.action.clear": "清除",
  "passengers.action.create": "新增",
  "passengers.action.edit": "編輯",
  "passengers.action.deactivate": "軟停用",
  "passengers.action.reactivate": "重新啟用",
  "passengers.action.refresh": "重新整理",
  "passengers.action.view": "檢視",
  "passengers.action.requiresReason": "{label} · 需要理由",
  "passengers.action.highRisk": "{label} · 高風險",
  "passengers.banner.errors.title": "部分乘客資料無法載入",
  "passengers.banner.duplicate.title": "偵測到重複姓名",
  "passengers.banner.duplicate.body":
    "乘客列已標示重複姓名警示。遇到同名時，請優先使用工號或手機區分。",
  "passengers.kpi.total.label": "乘客",
  "passengers.kpi.total.sub": "{active} 啟用 / {inactive} 停用",
  "passengers.kpi.employee.label": "員工",
  "passengers.kpi.employee.sub": "{visitor} 位訪客",
  "passengers.kpi.refresh.label": "重新整理",
  "passengers.kpi.refresh.sub": "{tier} · {summary}",
  "passengers.kpi.selected.label": "已選",
  "passengers.kpi.selected.ready": "就緒",
  "passengers.kpi.selected.none": "無",
  "passengers.kpi.selected.pickRow": "請先選一列",
  "passengers.filters.title": "目錄篩選",
  "passengers.filters.subtitle":
    "可依啟用狀態或部門篩選，再用姓名、工號或手機搜尋。",
  "passengers.filters.search": "搜尋",
  "passengers.filters.searchPlaceholder": "姓名 / 工號 / 手機",
  "passengers.filters.department": "部門",
  "passengers.filters.departmentAll": "全部部門",
  "passengers.filters.state": "狀態",
  "passengers.filters.stateAll": "全部狀態",
  "passengers.filters.stateActive": "僅啟用",
  "passengers.filters.stateInactive": "僅停用",
  "passengers.filters.stateValue.all": "全部",
  "passengers.filters.stateValue.active": "僅啟用",
  "passengers.filters.stateValue.inactive": "僅停用",
  "passengers.filters.refreshTier": "更新層級",
  "passengers.list.title": "乘客名冊",
  "passengers.list.subtitle": "{count} 筆可見資料 · {state}",
  "passengers.column.name": "姓名",
  "passengers.column.employeeNo": "員工編號",
  "passengers.column.department": "部門",
  "passengers.column.mobile": "手機",
  "passengers.column.email": "電子郵件",
  "passengers.column.state": "狀態",
  "passengers.column.updatedAt": "更新",
  "passengers.column.actions": "操作",
  "passengers.detail.title": "乘客明細",
  "passengers.detail.subtitleSelected": "{name} · {state}",
  "passengers.detail.subtitleEmpty": "選一列後即可檢視操作、深連結與品質警示。",
  "passengers.detail.passengerId": "乘客 ID",
  "passengers.detail.employeeNo": "工號",
  "passengers.detail.department": "部門",
  "passengers.detail.mobile": "手機",
  "passengers.detail.email": "電子郵件",
  "passengers.detail.editableUntil": "可編輯至",
  "passengers.detail.consentVersion": "同意書版本",
  "passengers.detail.readOnlyReason": "唯讀原因",
  "passengers.detail.updatedAt": "更新時間",
  "passengers.detail.availableActions": "可用操作",
  "passengers.detail.actionsHelp":
    "可在此新增或更新乘客資料；無法使用的操作會顯示服務提供的原因。",
  "passengers.detail.softDeactivateHelp":
    "Q-TEN06：乘客僅能軟停用。既有訂單保留當下快照；停用後會從選擇器移除，但仍保留在歷史明細中。",
  "passengers.detail.deepLinks": "深連結",
  "passengers.detail.deepLinksHelp":
    "跨 app 深連結遵循 Q-X03；目標若位於 Ops Console 或 Platform Admin，會以新分頁開啟。",
  "passengers.detail.qualityIssues": "品質問題",
  "passengers.detail.noQualityIssues": "目前沒有資料品質警示。",
  "passengers.detail.noSelection":
    "目前沒有可用乘客列。新租戶通常會對應 `no_data`；若套用篩選，通常會落在 `filtered_empty`。",
  "passengers.empty.noData.title": "目前還沒有乘客資料",
  "passengers.empty.noData.body":
    "此租戶尚未建立可重用的乘客名冊。建立後，新增訂單即可直接帶入乘客資料。",
  "passengers.empty.notProvisioned.title": "乘客目錄尚未啟用",
  "passengers.empty.notProvisioned.body":
    "租戶資料維護尚未完成部署或初始化，因此暫時無法建立名冊。",
  "passengers.empty.notProvisioned.cta": "前往設定",
  "passengers.empty.fetchFailed.title": "乘客資料讀取失敗",
  "passengers.empty.fetchFailed.body":
    "頁面已載入，但這次無法取回乘客目錄。請稍後重新整理，或先檢查 API 狀態。",
  "passengers.empty.permissionDenied.title": "目前角色無法管理乘客",
  "passengers.empty.permissionDenied.body":
    "這個帳號沒有乘客目錄存取權限。CTA 仍會顯示，但會附帶 disabled reason。",
  "passengers.empty.externalUnavailable.title": "相依服務暫時不可用",
  "passengers.empty.externalUnavailable.body":
    "租戶目錄依賴的外部整合目前不可用，因此無法回傳乘客目錄。",
  "passengers.empty.filteredEmpty.title": "目前篩選沒有結果",
  "passengers.empty.filteredEmpty.body":
    "可放寬關鍵字或部門條件，或切換啟用/停用篩選，以回到完整乘客目錄。",
  "passengers.empty.filteredEmpty.cta": "清除篩選",
  "passengers.empty.reasonBadge": "空狀態原因：{reason}",
  "passengers.disabledReason.alreadyDeactivated": "已是停用狀態",
  "passengers.disabledReason.requiresTenantAdmin": "僅 tenant admin 可執行",
  "passengers.disabledReason.readOnlyMode": "目前資源為唯讀",
  "passengers.disabledReason.notWiredYet": "後端 mutation flow 尚未接入",
  "passengers.disabledReason.default": "目前不可用",
  "passengers.disabledReason.code": "目前不可用：{code}",
  "passengers.kind.employee": "員工",
  "passengers.kind.visitor": "訪客",
  "passengers.state.active": "啟用",
  "passengers.state.deactivated": "停用",
  "passengers.refresh.summary": "{freshness} · {time} · {source}",
  "passengers.refresh.summaryFallback": "30 秒租戶慢速層級 · fallback {time}",
  "passengers.refresh.tier.fallback": "T5 · 30 秒 fallback",
  "passengers.refresh.tier.live": "T5 · 即時快照",
  "passengers.refresh.tier.cache": "T5 · 快取快照",
  "passengers.refresh.tier.sandbox": "T5 · sandbox 快照",
  "passengers.refresh.tier.static": "T5 · 靜態快照",
  "passengers.refresh.freshness.fresh": "fresh",
  "passengers.refresh.freshness.stale": "stale",
  "passengers.refresh.freshness.degraded": "降級",
  "passengers.refresh.freshness.unknown": "unknown",
  "passengers.refresh.freshness.fallback": "fallback",
  "passengers.refresh.source.live": "即時來源",
  "passengers.refresh.source.cache": "快取來源",
  "passengers.refresh.source.sandbox": "sandbox 來源",
  "passengers.refresh.source.static": "靜態來源",
  "passengers.refresh.banner.stale.title": "乘客目錄快照已超過新鮮期",
  "passengers.refresh.banner.stale.body":
    "目前顯示的是 {time} 產生的 {source} 快照。重新整理即可拉回最新的 T5 讀模型。",
  "passengers.refresh.banner.degraded.title": "乘客目錄目前處於降級更新狀態",
  "passengers.refresh.banner.degraded.body":
    "資料來源回報 degraded。列表目前使用 {source} 快照，請避免依賴此頁做時效敏感判斷。",
  "passengers.refresh.banner.unknown.title": "乘客目錄更新狀態未知",
  "passengers.refresh.banner.unknown.body":
    "後端未提供足夠的新鮮度資訊，因此頁面保留 T5 層級與手動重新整理路徑。",
  "passengers.deepLink.newBooking": "前往新增訂單",
  "passengers.deepLink.audit": "查看本租戶稽核",
  "passengers.deepLink.refresh": "重新整理目錄",
  "passengers.deepLink.crossApp": "{label} · {app}",
  "passengers.targetApp.opsConsole": "Ops Console",
  "passengers.targetApp.platformAdmin": "Platform Admin",
  "passengers.targetApp.tenantConsole": "Tenant Console",
  "passengers.quality.duplicateEmployeeNo": "工號重複",
  "passengers.quality.missingContact": "缺少聯絡資訊",
  "passengers.quality.missingEmployeeNo": "缺少工號",
  "passengers.duplicateName": "姓名重複",
  "passengers.value.empty": "—",
  "passengers.error.unknown": "未知錯誤",
  "passengers.error.directory": "乘客目錄：{message}",

  // ── addresses (i18n-fullsweep 20260614) ──
  "addresses.header.title": "地址簿",
  "addresses.header.subtitle":
    "常用地點、標籤、啟用狀態，且僅支援軟停用（Q-TEN06）。",
  "addresses.action.apply": "套用",
  "addresses.action.back": "返回",
  "addresses.action.cancel": "取消",
  "addresses.action.clear": "清除",
  "addresses.action.confirmReactivate": "確認重新啟用",
  "addresses.action.confirmSoftDeactivate": "確認軟停用",
  "addresses.action.create": "新增地址",
  "addresses.action.createAddress": "建立地址",
  "addresses.action.export": "匯出",
  "addresses.action.exportView": "匯出 view",
  "addresses.action.reactivate": "重新啟用",
  "addresses.action.saveUpdate": "儲存更新",
  "addresses.action.softDeactivate": "軟停用",
  "addresses.action.update": "編輯",
  "addresses.actionTooltip.requiresReason": "此高風險操作必須填寫原因",
  "addresses.actionTooltip.unavailable": "目前不可操作",
  "addresses.actionTooltip.code": "目前不可用：{code}",
  "addresses.banner.refresh.title": "資料新鮮度不是 fresh",
  "addresses.banner.refresh.body":
    "generatedAt={generatedAt} · staleAfterMs={staleAfterMs}",
  "addresses.banner.errors.title": "部分讀模型載入失敗",
  "addresses.column.name": "名稱",
  "addresses.column.address": "地址",
  "addresses.column.tags": "標籤",
  "addresses.column.owner": "負責人",
  "addresses.column.coordinates": "緯度／經度",
  "addresses.column.state": "狀態",
  "addresses.column.quality": "品質",
  "addresses.column.actions": "操作",
  "addresses.kpi.active.label": "啟用中",
  "addresses.kpi.active.sub": "訂單選擇器預設只顯示啟用中的地址。",
  "addresses.kpi.inactive.label": "未啟用",
  "addresses.kpi.inactive.sub":
    "停用資料仍保留歷史參照，但不可當作預設可用地址。",
  "addresses.kpi.geocoded.label": "已定位",
  "addresses.kpi.geocoded.sub":
    "缺少座標會標記品質問題，避免新增訂單時猜測地理位置。",
  "addresses.kpi.export.label": "匯出檢視",
  "addresses.kpi.export.sub": "spec §9.6.4 的 export view 會輸出遮罩地址。",
  "addresses.filters.search": "搜尋",
  "addresses.filters.searchPlaceholder": "名稱 / 地址 / 標籤",
  "addresses.filters.tag": "標籤",
  "addresses.filters.tagAll": "全部標籤",
  "addresses.filters.owner": "負責人",
  "addresses.filters.ownerAll": "全部負責人",
  "addresses.filters.state": "狀態",
  "addresses.filters.stateActive": "僅啟用",
  "addresses.filters.stateAll": "啟用 + 停用",
  "addresses.filters.stateInactive": "僅停用",
  "addresses.compose.createTitle": "新增地址",
  "addresses.compose.editTitle": "編輯地址",
  "addresses.compose.subtitle":
    "`availableActions` 會決定 compose panel 是建立、更新，還是 lifecycle review。",
  "addresses.contractCoverage.title": "契約涵蓋",
  "addresses.contractCoverage.body":
    "此路由已接上 `availableActions`、`UiRefreshMetadata`、`CrossAppResourceLink` 與所有共享 `EmptyReason` 變體，不再退回舊式 portal CRUD shell。",
  "addresses.form.addressName": "地址名稱",
  "addresses.form.addressNamePlaceholder": "Acme HQ",
  "addresses.form.addressText": "地址內容",
  "addresses.form.addressTextPlaceholder": "台北市信義區市府路 1 號",
  "addresses.form.lat": "緯度",
  "addresses.form.lng": "經度",
  "addresses.form.tags": "標籤",
  "addresses.form.tagsPlaceholder": "office, vip, warehouse",
  "addresses.form.ownerPassenger": "負責乘客",
  "addresses.form.activeFlag": "啟用",
  "addresses.form.sensitiveFlag": "敏感 / 遮罩",
  "addresses.detail.title": "已選地址",
  "addresses.detail.subtitle":
    "側欄會顯示 cross-app links、遮罩匯出視圖與 lifecycle action context。",
  "addresses.detail.address": "地址",
  "addresses.detail.owner": "負責人",
  "addresses.detail.coordinates": "座標",
  "addresses.detail.updatedAt": "更新時間",
  "addresses.detail.emptySelection":
    "選一筆地址後，這裡會顯示明細、跨 app 深連結與 lifecycle 操作。",
  "addresses.lifecycle.banner.deactivateTitle": "高風險 lifecycle 操作",
  "addresses.lifecycle.banner.deactivateBody":
    "軟停用會保留歷史訂單快照，但會把此地址從預設選擇器移除。",
  "addresses.lifecycle.banner.reactivateTitle": "Lifecycle 重新啟用",
  "addresses.lifecycle.banner.reactivateBody":
    "重新啟用會把此地址放回啟用中的選擇器，不會建立新資源。",
  "addresses.lifecycle.reason": "原因",
  "addresses.lifecycle.reasonHint":
    "即使目前 API 只提供 `upsertAddress(activeFlag)`，UI 仍依 Q-TEN06 收集原因。",
  "addresses.lifecycle.reasonPlaceholder": "說明此地址為何應停用。",
  "addresses.empty.noData.title": "地址簿尚未建立任何常用地點",
  "addresses.empty.noData.message":
    "建立第一筆地址後，新增訂單即可直接重用上車與下車地點。",
  "addresses.empty.notProvisioned.title": "地址模組尚未啟用",
  "addresses.empty.notProvisioned.message":
    "此租戶尚未啟用地址目錄或匯出能力，需由管理員先完成設定。",
  "addresses.empty.fetchFailed.title": "地址資料讀取失敗",
  "addresses.empty.fetchFailed.message":
    "後端沒有回傳可用列表，請先查看 API health 與 request error。",
  "addresses.empty.permissionDenied.title": "目前角色無法查看地址簿",
  "addresses.empty.permissionDenied.message":
    "此空狀態需與單純沒資料區分，避免把權限問題誤判成空目錄。",
  "addresses.empty.externalUnavailable.title": "外部依賴暫時不可用",
  "addresses.empty.externalUnavailable.message":
    "例如 geocode 或 export provider 降級時，頁面仍可瀏覽，但部分功能需稍後再試。",
  "addresses.empty.driverNotEligible.title": "Driver-only 狀態不適用於此頁",
  "addresses.empty.driverNotEligible.message":
    "這個 enum 仍需獨立處理，以滿足共享 `EmptyReason` 契約。",
  "addresses.empty.filteredEmpty.title": "目前篩選條件沒有符合結果",
  "addresses.empty.filteredEmpty.message":
    "可放寬標籤、負責人或關鍵字條件，或改成包含停用資料。",
  "addresses.empty.reasonBadge": "空狀態原因 · {reason}",
  "addresses.owner.shared": "共享",
  "addresses.quality.ready": "就緒",
  "addresses.quality.duplicate": "重複",
  "addresses.quality.needsGeocode": "需要 geocode",
  "addresses.refresh.generated": "產生時間 {time}",
  "addresses.refresh.source": "來源 {source}",
  "addresses.refresh.sourceValue.live": "即時來源",
  "addresses.refresh.sourceValue.cache": "快取來源",
  "addresses.refresh.sourceValue.sandbox": "sandbox 來源",
  "addresses.refresh.sourceValue.static": "靜態來源",
  "addresses.refresh.freshness.fresh": "fresh",
  "addresses.refresh.freshness.stale": "stale",
  "addresses.refresh.freshness.degraded": "降級",
  "addresses.refresh.freshness.unknown": "unknown",
  "addresses.crossApp.newBooking": "前往 `/bookings/new` 並預填此地址",
  "addresses.crossApp.audit": "查看此地址的稽核軌跡",
  "addresses.openMode.same_tab": "同分頁",
  "addresses.openMode.new_tab": "新分頁",
  "addresses.state.active": "啟用",
  "addresses.state.deactivated": "停用",
  "addresses.value.empty": "—",
  "addresses.value.masked": "已遮罩",
  "addresses.error.unknown": "未知錯誤",
  "addresses.error.addressList": "地址列表：{message}",
  "addresses.error.passengerDirectory": "乘客目錄：{message}",
  "addresses.error.exportView": "匯出 view：{message}",

  // ── users (i18n-fullsweep 20260614) ──

  // ── integrationGovernance (i18n-fullsweep 20260614) ──

  // ── notifications (i18n-fullsweep 20260614) ──
  "notifications.common.none": "—",
  "notifications.header.title": "通知偏好",
  "notifications.header.subtitle":
    "{code} · {note} · 事件 × 通道矩陣 · spec §9.6.6",
  "notifications.header.schema": "Webhook payload schema",
  "notifications.header.save": "儲存設定",
  "notifications.banner.partialFailure.title": "部分通知資料無法載入",
  "notifications.banner.webhookNotProvisioned.title": "Webhook 通道尚未設定",
  "notifications.banner.webhookNotProvisioned.body":
    "目前沒有任何 webhook endpoint。新增 `/webhooks` 設定前，這個通道會維持 `not_provisioned`。",
  "notifications.kpi.events.label": "事件",
  "notifications.kpi.events.sub": "事件類型",
  "notifications.kpi.subscriptions.label": "訂閱",
  "notifications.kpi.subscriptions.custom": "{count} 項覆寫",
  "notifications.kpi.subscriptions.baseline": "目前僅套用治理基線",
  "notifications.kpi.webhooks.label": "Webhook",
  "notifications.kpi.webhooks.active": "個 active 端點",
  "notifications.kpi.webhooks.notProvisioned": "尚未設定",
  "notifications.kpi.updated.label": "最後更新",
  "notifications.state.customConfiguration": "自訂設定",
  "notifications.state.allDefaults": "全部預設",
  "notifications.matrix.title": "事件 × 通道",
  "notifications.matrix.subtitle":
    "每個事件都可獨立決定是否透過 {count} 個通道送出 · {risk}（{pattern}）",
  "notifications.matrix.note.custom":
    "已套用 {count} 個租戶覆寫 · 最後更新 {updatedAt}",
  "notifications.matrix.note.baseline":
    "尚未建立租戶覆寫 · 顯示治理基線快照 {generatedAt}",
  "notifications.matrix.empty": "目前沒有可顯示的事件路由。",
  "notifications.summary.title": "狀態概要",
  "notifications.summary.subtitle": "自動偵測 State variant",
  "notifications.summary.variant": "變體",
  "notifications.summary.refreshTier": "刷新層級",
  "notifications.summary.specRef": "規格參照",
  "notifications.summary.specRefValue": "§9.6.6（Q-TEN02）",
  "notifications.summary.risk": "風險",
  "notifications.summary.action": "動作",
  "notifications.summary.actionEnabled": "update_subscription",
  "notifications.summary.actionDisabled": "已停用（{code}）",
  "notifications.summary.blocked": "blocked",
  "notifications.summary.emailSubscriptions": "Email 訂閱",
  "notifications.summary.webhookSubscriptions": "Webhook 訂閱",
  "notifications.summary.opsConsoleSubscriptions": "Tenant Console 訂閱",
  "notifications.summary.currentState": "目前狀態：{state}",
  "notifications.emptyCatalog.title": "EmptyReason 對照",
  "notifications.emptyCatalog.subtitle":
    "六種 EmptyReason 視覺差異 · 統一套用 Q-X15 規則",
  "notifications.emptyCatalog.active": "啟用中",
  "notifications.crossApp.title": "跨應用導向",
  "notifications.crossApp.subtitle":
    "Q-X03 / Q-TEN10 / Q-TEN08 · 通知偏好的相關深連結",
  "notifications.crossApp.integrationGovernance.label": "整合就緒度",
  "notifications.crossApp.integrationGovernance.hint":
    "回到 `/integration-governance` 檢視整體 readiness",
  "notifications.crossApp.webhooks.label": "Webhook 端點",
  "notifications.crossApp.webhooks.hint": "前往 `/webhooks` 啟用 webhook 通道",
  "notifications.crossApp.webhookDeliveries.label": "Webhook 投遞詳細",
  "notifications.crossApp.webhookDeliveries.hint":
    "前往 platform admin 追查 webhook 投遞失敗（Q-X03）",
  "notifications.crossApp.newTab": "新分頁",
  "notifications.crossApp.inApp": "應用內",
  "notifications.channel.email": "電子郵件",
  "notifications.channel.webhook": "WEBHOOK",
  "notifications.channel.ops_console": "TENANT CONSOLE",
  "notifications.channel.notProvisioned": "not_provisioned",
  "notifications.toggle.on": "on",
  "notifications.toggle.off": "off",
  "notifications.table.column.eventType": "事件類型",
  "notifications.refreshTier.slow.label": "租戶慢速",
  "notifications.refreshTier.slow.note": "30s 輪詢",
  "notifications.risk.medium.label": "中",
  "notifications.risk.medium.pattern": "彈窗確認 + 回執",
  "notifications.error.preferences": "通知偏好：{message}",
  "notifications.error.governance": "治理基線：{message}",
  "notifications.error.webhooks": "Webhook 端點：{message}",
  "notifications.activeState.fetchFailed":
    "通知偏好讀取失敗，目前顯示既有治理基線供參考。",
  "notifications.activeState.notProvisioned":
    "此租戶尚未完成通知路由設定，請先完成基線設定。",
  "notifications.activeState.noData":
    "目前尚未訂閱任何事件，所以所有通道都維持預設關閉。",
  "notifications.event.bookingCreated.description": "新訂單建立後立即發出。",
  "notifications.event.bookingCreated.audience":
    "tenant admin / integration manager",
  "notifications.event.bookingConfirmed.description":
    "司機接單或 booking 轉成可執行狀態後發出。",
  "notifications.event.bookingConfirmed.audience": "dispatcher / requester",
  "notifications.event.bookingCancelled.description":
    "訂單取消，包含 tenant / ops / driver 來源。",
  "notifications.event.bookingCancelled.audience":
    "requester / approver / admin",
  "notifications.event.bookingApprovalRequired.description":
    "命中 approval rule，需要 tenant 主管簽核。",
  "notifications.event.bookingApprovalRequired.audience":
    "approver / tenant admin",
  "notifications.event.bookingApprovalApproved.description":
    "簽核通過後發出，訂單可繼續派遣。",
  "notifications.event.bookingApprovalApproved.audience":
    "requester / dispatcher / tenant admin",
  "notifications.event.bookingApprovalRejected.description":
    "簽核退回後發出，訂單需要重新調整。",
  "notifications.event.bookingApprovalRejected.audience":
    "requester / approver / tenant admin",
  "notifications.event.invoiceReady.description":
    "月結 invoice 產生完成，可供下載與對帳。",
  "notifications.event.invoiceReady.audience": "billing contact / tenant admin",
  "notifications.event.webhookDeliveryFailed.description":
    "某個 webhook endpoint 連續失敗，需要追查 delivery。",
  "notifications.event.webhookDeliveryFailed.audience":
    "integration manager / ops escalation",
  "notifications.event.quotaThresholdWarning.description":
    "月配額使用量接近上限，需提早調整策略。",
  "notifications.event.quotaThresholdWarning.audience":
    "quota owner / tenant admin",
  "notifications.empty.noData.title": "尚無通知偏好資料",
  "notifications.empty.noData.body":
    "此租戶目前沒有任何自訂矩陣，會回退到治理基線。",
  "notifications.empty.notProvisioned.title": "通道尚未設定完成",
  "notifications.empty.notProvisioned.body":
    "至少一個通知通道尚未 provision。欄位仍會顯示，但暫時不能調整。",
  "notifications.empty.notProvisioned.cta": "前往 Webhook",
  "notifications.empty.fetchFailed.title": "通知偏好無法載入",
  "notifications.empty.fetchFailed.body":
    "API 讀取失敗，請稍後重整，或改由稽核與營運端追查。",
  "notifications.empty.permissionDenied.title": "目前角色僅可檢視",
  "notifications.empty.permissionDenied.body":
    "你可以查看通知姿態，但沒有更新租戶通知矩陣的權限。",
  "notifications.empty.externalUnavailable.title": "外部通道暫時不可用",
  "notifications.empty.externalUnavailable.body":
    "外部 delivery 路徑降級中；租戶內通知仍可讀，但跨系統路由需要營運追查。",
  "notifications.empty.filteredEmpty.title": "篩選後沒有結果",
  "notifications.empty.filteredEmpty.body":
    "目前的 channel / event 篩選沒有符合項目，請清除條件後再試。",
  "notifications.emptyReason.no_data.label": "尚無資料",
  "notifications.emptyReason.no_data.pill": "無資料",
  "notifications.emptyReason.no_data.hint":
    "功能已就緒，目前沒有可顯示的資料。",
  "notifications.emptyReason.not_provisioned.label": "尚未設定",
  "notifications.emptyReason.not_provisioned.pill": "未佈建",
  "notifications.emptyReason.not_provisioned.hint":
    "此功能或通道尚未為租戶啟用，需要先完成基線設定。",
  "notifications.emptyReason.fetch_failed.label": "讀取失敗",
  "notifications.emptyReason.fetch_failed.pill": "讀取失敗",
  "notifications.emptyReason.fetch_failed.hint":
    "後端讀取發生錯誤，請稍後重試或檢查連線。",
  "notifications.emptyReason.permission_denied.label": "權限不足",
  "notifications.emptyReason.permission_denied.pill": "權限不足",
  "notifications.emptyReason.permission_denied.hint":
    "目前角色無法檢視此資料，請洽 tenant admin。",
  "notifications.emptyReason.external_unavailable.label": "外部服務異常",
  "notifications.emptyReason.external_unavailable.pill": "外部不可用",
  "notifications.emptyReason.external_unavailable.hint":
    "相依的外部服務暫時無法使用，稍後會自動恢復。",
  "notifications.emptyReason.driver_not_eligible.label": "司機未符資格",
  "notifications.emptyReason.driver_not_eligible.pill": "司機不適用",
  "notifications.emptyReason.driver_not_eligible.hint":
    "司機目前無法接收派遣（driver app 專用狀態）。",
  "notifications.emptyReason.filtered_empty.label": "篩選後為空",
  "notifications.emptyReason.filtered_empty.pill": "篩選後為空",
  "notifications.emptyReason.filtered_empty.hint":
    "目前篩選條件下沒有符合的資料，調整條件即可。",
  "notifications.form.saving": "儲存中…",
  "notifications.form.save": "儲存設定",
  "notifications.form.readOnly": "唯讀",
  "notifications.form.column.eventType": "事件類型",
  "notifications.form.column.when": "時機",
  "notifications.form.channelToggleAria": "{eventType} {channel}",
  "notifications.form.submitDisabled": "update_subscription disabled: {code}",
  "notifications.form.submitEnabled":
    "`availableActions.update_subscription` 會決定送出按鈕狀態。",

  // ── featureFlags (i18n-fullsweep 20260614) ──
  "featureFlags.header.title": "功能旗標 · 唯讀",
  "featureFlags.header.subtitle":
    "本租戶可見的功能旗標 · 完整治理在 Platform Admin · GET /api/tenant/feature-flags",
  "featureFlags.header.governanceAction": "治理設定 ↗",
  "featureFlags.link.platformAdminHistory":
    "在 Platform Admin 查看 {flagKey} 變更紀錄",
  "featureFlags.link.platformAdminGovernance": "前往功能旗標治理",
  "featureFlags.banner.refresh.title": "重新整理層級 T5：tenant slow（30 秒）",
  "featureFlags.banner.refresh.body":
    "此頁採 30 秒 tenant-slow 週期更新（{refreshTier}）。快照載入時間 {generatedAt}。",
  "featureFlags.banner.readOnly.title": "唯讀視圖 · 依 Q-X16",
  "featureFlags.banner.readOnly.body":
    "這是平台功能旗標治理在本租戶領域的唯讀鏡像。可用動作只有搜尋與檢視變更紀錄；任何開關或推行變更都在 Platform Admin 進行。",
  "featureFlags.banner.error.title": "部分功能旗標資料無法載入",
  "featureFlags.kpi.flags.label": "旗標",
  "featureFlags.kpi.flags.total": "{total} 總數",
  "featureFlags.kpi.flags.visible": "租戶可見",
  "featureFlags.kpi.overrides.label": "覆寫",
  "featureFlags.kpi.overrides.sub": "租戶覆寫",
  "featureFlags.kpi.enabled.label": "啟用",
  "featureFlags.kpi.enabled.sub": "目前值為開啟",
  "featureFlags.kpi.rollingOut.label": "推行中",
  "featureFlags.kpi.rollingOut.sub": "部分推行",
  "featureFlags.search.placeholder": "以 key 搜尋…",
  "featureFlags.search.aria": "以 key 搜尋功能旗標",
  "featureFlags.search.submit": "搜尋",
  "featureFlags.filter.scope.all": "全部",
  "featureFlags.filter.scope.tenantOverride": "租戶覆寫",
  "featureFlags.filter.scope.globalDefault": "平台預設",
  "featureFlags.table.column.key": "鍵",
  "featureFlags.table.column.current": "目前",
  "featureFlags.table.column.scope": "範圍",
  "featureFlags.table.column.updatedBy": "最後變更者",
  "featureFlags.table.column.updatedAt": "時間",
  "featureFlags.table.column.history": "歷史",
  "featureFlags.table.historyLink": "紀錄 ↗",
  "featureFlags.current.enabled": "已啟用",
  "featureFlags.current.disabled": "已停用",
  "featureFlags.current.rollingOut": "推行中",
  "featureFlags.refreshTier.slow": "租戶慢速",
  "featureFlags.emptyReason.noData": "無資料",
  "featureFlags.emptyReason.notProvisioned": "尚未佈建",
  "featureFlags.emptyReason.fetchFailed": "讀取失敗",
  "featureFlags.emptyReason.permissionDenied": "權限不足",
  "featureFlags.emptyReason.externalUnavailable": "上游不可用",
  "featureFlags.emptyReason.filteredEmpty": "篩選無結果",
  "featureFlags.emptyReason.driverNotEligible": "司機不符資格",
  "featureFlags.scope.tenantOverride": "租戶覆寫",
  "featureFlags.scope.globalDefault": "平台預設",
  "featureFlags.value.empty": "—",
  "featureFlags.error.loadFailed": "功能旗標清單載入失敗",
  "featureFlags.empty.notProvisioned.title": "本租戶尚未佈建任何功能旗標",
  "featureFlags.empty.notProvisioned.body":
    "平台治理尚未把任何 flag 同步到這個租戶領域。完整治理仍在 Platform Admin，佈建後會自動出現於此唯讀視圖。",
  "featureFlags.empty.fetchFailed.title": "功能旗標清單載入失敗",
  "featureFlags.empty.fetchFailed.body":
    "路由仍可用，但 GET /api/tenant/feature-flags 這次讀取失敗。待後端相依恢復後重新整理即可。",
  "featureFlags.empty.permissionDenied.title": "目前角色無法檢視功能旗標",
  "featureFlags.empty.permissionDenied.body":
    "頁面可見，但目前的租戶角色沒有讀取功能旗標可見性的權限。請改用具備檢視權限的帳號。",
  "featureFlags.empty.externalUnavailable.title":
    "上游功能旗標服務暫時無法使用",
  "featureFlags.empty.externalUnavailable.body":
    "讀取被降級，因為一個或多個上游平台治理服務目前不可用或回傳過期資料。",
  "featureFlags.empty.filteredEmpty.title": "沒有符合目前篩選的旗標",
  "featureFlags.empty.filteredEmpty.body":
    "本租戶有可見的功能旗標，但目前的搜尋字串或範圍篩選沒有命中任何一筆。清除篩選或改選其他範圍。",
  "featureFlags.empty.noData.title": "目前沒有可見的功能旗標",
  "featureFlags.empty.noData.body":
    "這個租戶領域目前沒有任何 flag 對應的可見資料。",

  // ── home (i18n-fullsweep 20260614) ──

  // ── home dashboard (i18n-fullsweep 20260614 finish) ──
  "dashboard.error.unknown": "未知錯誤",
  "dashboard.errorLabel.identity": "身分",
  "dashboard.errorLabel.flags": "功能旗標",
  "dashboard.errorLabel.bookings": "訂單",
  "dashboard.errorLabel.invoices": "發票",
  "dashboard.errorLabel.statements": "對帳單",
  "dashboard.errorLabel.notifications": "通知",
  "dashboard.errorLabel.governance": "整合就緒度",
  "dashboard.kpi.attentionBookingsActive":
    "有 {count} 筆訂單需要在 dispatch 或 proof 狀態追蹤處理。",
  "dashboard.kpi.invoiceFilesVisible": "租戶帳務授權可見 {count} 份發票檔案。",
  "dashboard.empty.invoices": "此租戶情境目前沒有可用的發票檔案。",
  "dashboard.kpi.recentReminders": "首頁顯示了 {count} 則近期提醒。",
  "dashboard.empty.notificationsSnapshot": "目前快照沒有回傳任何租戶通知。",
  "dashboard.kpi.pendingChecklist": "有 {count} 項待辦的整合檢查清單。",
  "dashboard.empty.checklist": "沒有待辦的導入檢查清單項目。",
  "dashboard.empty.integrationChecklist":
    "API 金鑰與 Webhook 導入目前沒有任何待辦的檢查清單項目。",
  "dashboard.link.viewApiKeys": "查看 API 金鑰",
  "dashboard.link.viewWebhooks": "查看 Webhook",
  "dashboard.section.identity": "身分",
  "dashboard.section.identityTitle": "租戶授權上下文",
  "dashboard.section.identitySub":
    "儀表板直接從後端讀取租戶身分，因此 actor 與 realm 都以授權來源為準。",
  "dashboard.identity.tenant": "租戶",
  "dashboard.identity.authMode": "授權模式",
  "dashboard.value.noData": "無資料",
  "dashboard.section.notifications": "通知",
  "dashboard.section.notificationsTitle": "近期提醒",
  "dashboard.section.notificationsSub":
    "平台與租戶通知都會留在工作面首頁，無需離開即可查看。",
  "dashboard.empty.notifications": "目前沒有可顯示的租戶通知。",
  "dashboard.callout.enabledModules": "已啟用模組快照",
  "dashboard.callout.flagsEnabled":
    "目前有 {count} 個功能旗標在此租戶情境啟用。",
  "dashboard.callout.flagsUnavailable":
    "功能旗標明細目前無法取得，或沒有任何租戶專屬模組旗標啟用。",
  "dashboard.callout.partialDataSub":
    "部分儀表板區塊已回退，因為目前的授權來源未回應所有讀取。",

  // ── av fallback (phase2 20260626) ──
  "avFallback.list.title": "訂單 · AV 履約追蹤",
  "avFallback.list.subtitle": "計畫 vs 實際履約 · 轉派階段 · 租戶可見服務狀態",
  "avFallback.list.banner":
    "此清單顯示自駕履約與人駕 fallback，仍維持同一筆 booking。系統不會另開新 booking，fallback 也不會加收費用。",
  "avFallback.list.degraded.title": "部分 AV 履約資料未成功載入",
  "avFallback.list.degraded.body":
    "訂單清單已載入，但一筆或多筆 sandbox fulfillment projection 暫時不可用。若持續發生，請重新整理並檢查租戶 booking API 健康狀態。",
  "avFallback.list.empty.title": "目前沒有可見的 AV 履約訂單",
  "avFallback.list.empty.body":
    "目前的租戶 booking 快照沒有回傳任何可見的自駕或人駕 fallback 履約列。",
  "avFallback.action.allBookings": "全部訂單",
  "avFallback.action.detail": "詳情",
  "bookingList.header.avFulfillment": "AV 履約",
  "avFallback.column.booking": "訂單",
  "avFallback.column.passenger": "乘客",
  "avFallback.column.route": "路線",
  "avFallback.column.planned": "計畫",
  "avFallback.column.actual": "實際",
  "avFallback.column.stage": "轉派階段",
  "avFallback.column.eta": "ETA",
  "avFallback.column.surcharge": "加收",
  "avFallback.mode.plannedAv": "AV",
  "avFallback.mode.av": "AV",
  "avFallback.mode.human": "人駕",
  "avFallback.stage.vehicle_change_in_progress": "重新安排車輛",
  "avFallback.stage.human_fallback_assigned": "人駕已指派",
  "avFallback.stage.service_continuing": "行程繼續",
  "avFallback.stageHelp.vehicle_change_in_progress":
    "系統正在安排替代車輛，原預約與 booking 鏈維持不變。",
  "avFallback.stageHelp.human_fallback_assigned":
    "已在既有 booking 鏈上改派人駕，乘客服務不中斷。",
  "avFallback.stageHelp.service_continuing":
    "行程已在同一筆 booking 上繼續，請以更新後的履約模式與 ETA 為準。",
  "avFallback.value.etaMinutes": "{count} 分",
  "avFallback.value.etaPending": "ETA 待更新",
  "avFallback.message.note":
    "文案由後端 messageCode 渲染，且僅顯示租戶可見內容。",
  "avFallback.detail.title": "AV -> 人駕 fallback",
  "avFallback.detail.subtitle": "同一 booking 鏈 · 更新 ETA · 計費與 SLA 處理",
  "avFallback.detail.passenger": "乘客",
  "avFallback.detail.plannedActualTitle": "計畫 vs 實際履約",
  "avFallback.detail.plannedActualSub": "僅顯示租戶可見的履約模式與更新後 ETA",
  "avFallback.detail.plannedLabel": "計畫",
  "avFallback.detail.actualLabel": "實際",
  "avFallback.detail.scheduledPickup": "原預約上車時間 {value}",
  "avFallback.detail.updatedEta": "更新後 ETA {value}",
  "avFallback.detail.stageTitle": "轉派進度",
  "avFallback.detail.stageSub": "同一 booking 改派履約，不顯示 ROC 內部原因碼",
  "avFallback.detail.messageTitle": "租戶通知文案",
  "avFallback.detail.messageSub": "由租戶安全的 backend messageCode 渲染",
  "avFallback.detail.billingTitle": "計費與 SLA 處理",
  "avFallback.detail.billingSub": "對租戶的費用與 SLA 仍維持在原 booking 鏈上",
  "avFallback.detail.disclosureTitle": "揭露範圍",
  "avFallback.detail.disclosureSub": "租戶畫面可見與不可見的資訊邊界",
  "avFallback.detail.disclosureBody":
    "租戶可見：計畫/實際履約模式、fallback 階段、ETA 更新、計費處理與 SLA 處理。AV 內部原因碼、raw event、證據檔案與 ROC notes 仍維持隱藏。",
  "avFallback.billing.charge": "本趟費用",
  "avFallback.billing.originalFare": "維持原價",
  "avFallback.billing.surcharge": "fallback 加收",
  "avFallback.billing.surchargeDisclosed": "已揭露",
  "avFallback.billing.dimension": "計費維度",
  "avFallback.billing.dimensionValue": "同一 booking 鏈",
  "avFallback.billing.sla": "SLA 處理",
  "avFallback.billing.rebooking": "重新下單",
  "avFallback.billing.noneBoolean": "否 · false",
  "avFallback.billing.sameBooking": "無 · 同一訂單",
  "avFallback.billing.slaUpdatedEta": "準點與否以更新後 ETA 為準",
  "avFallback.billing.note":
    "AV 與人駕 fallback 的內部計費維度會分開處理，但租戶端不加收費用，SLA 也以 revised ETA 評估。",
  "avFallback.billing.noSurcharge": "否",
  "avFallback.billing.noSurchargeLong": "無加收 · no surcharge",
  "tenantMessageCode.sandbox_fulfillment.tesla_av_active":
    "本趟目前仍由自駕車履約。請以本頁顯示的最新 ETA 與服務狀態為準。",
  "tenantMessageCode.sandbox_fulfillment.human_fallback_active":
    "本趟已改派人駕以維持服務連續性。原 booking 繼續有效，租戶費用維持不變。",
  "tenantMessageCode.sandbox_fulfillment.service_continues_with_human_driver":
    "本趟已由人駕接續履約以維持服務連續性。原 booking 不變，請以本頁最新 ETA 為準。",
  "tenantMessageCode.sandbox_fulfillment.mixed_fulfillment_active":
    "本趟已在同一筆 booking 上從自駕轉為人駕履約。請以本頁更新後的 ETA 與計費處理為準。",
  "tenantMessageCode.sandbox_fulfillment.status_update_available":
    "此 booking 有新的服務狀態更新。請以本頁顯示的最新履約狀態與 ETA 為準。",
  "tenantMessageCode.sandbox_fulfillment.trip_completed":
    "本趟已完成，計費與報表歸屬仍維持在原 booking 鏈上。",
  "tenantMessageCode.sandbox_fulfillment.trip_cancelled":
    "本趟已取消，booking、計費與稽核歸屬仍維持在原始訂單紀錄上。",
  "tenantMessageCode.sandbox_fulfillment.default":
    "此 booking 的服務狀態已更新。請以本頁顯示的租戶可見履約資訊與 ETA 為準。",

  // ── login page ──
  "login.realm.tenant": "租戶領域",
  "login.title": "租戶後台登入",
  "login.subtitle":
    "使用貴組織的受控 OIDC 身分登入，以存取租戶營運、帳單與履約控制。",
  "login.error.stateMismatch": "登入狀態不符，請重新登入。",
  "login.error.stateExpired": "登入已逾時或登入狀態已遺失，請重新登入。",
  "login.error.cancelled": "您已取消 Google 登入。如要繼續，請重新登入。",
  "login.error.unavailable": "登入服務暫時無法使用，請稍後再試。",
  "login.error.exchangeDenied":
    "無法完成 Google 登入。請確認使用的是受邀的 Google 帳號後再試一次；若邀請連結已失效或已使用過，請聯絡管理員重新寄送邀請。",
  "login.error.default": "登入失敗，請重新嘗試。",
  "login.tenantIdLabel": "租戶 ID / 提示（選填）",
  "login.tenantIdPlaceholder": "例如 tenant-acme-001",
  "login.submit": "透過 OIDC 登入",
  "login.securityNote":
    "強制使用受控 HttpOnly session cookie 與同源 CSRF 保護。瀏覽器端永不接收可讀的 Bearer Token。",

  // ── password login (PWD-LOGIN-009) ──
  "login.password.divider": "或使用電子郵件與密碼登入",
  "login.password.emailLabel": "電子郵件",
  "login.password.passwordLabel": "密碼",
  "login.password.signIn": "登入",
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

  // ── set/reset password (PWD-LOGIN-009) ──
  "passwordSetup.newPasswordLabel": "新密碼",
  "passwordSetup.confirmPasswordLabel": "確認新密碼",
  "passwordSetup.passwordHint":
    "至少 15 個字元；若此帳號已啟用兩步驟驗證，則至少 8 個字元即可。",
  "passwordSetup.save": "儲存密碼",
  "passwordSetup.mismatch": "您輸入的兩次密碼不一致。",
  "passwordSetup.saved": "密碼已儲存。此帳號所有既有登入 session 均已登出。",
  "passwordSetup.backToLogin": "回到登入頁",

  "invite.title": "啟用您的租戶帳號",
  "invite.description":
    "請選擇登入方式：繼續使用貴組織的 Google / OIDC 身分，或為此帳號設定密碼。",
  "invite.googleCta": "使用 Google / OIDC 繼續",
  "invite.passwordSectionTitle": "或設定密碼",
  "invite.invalidLink":
    "此邀請連結缺少必要資訊或已失效，請請管理員重新發送邀請。",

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

  // ── formatters (i18n-fullsweep 20260614 finish) ──
  "formatters.notAvailable": "無資料",

  // ── approval-requests detail (TENANT-NAV-MODULE-GATING-AND-APPROVAL-DETAIL-20261209) ──
  "approvalRequestDetail.header.title": "簽核單 {id}",
  "approvalRequestDetail.header.subtitle":
    "狀態、簽核人、決議紀錄與租戶 approval-request API 提供的可用動作。",
  "approvalRequestDetail.error.title": "無法載入此簽核單",
  "approvalRequestDetail.error.body":
    "租戶 approval-request API 回應錯誤，請稍後再試。",
  "approvalRequestDetail.timeout.breached": "已逾時",
  "approvalRequestDetail.summary.title": "摘要",
  "approvalRequestDetail.summary.booking": "訂單（Booking）",
  "approvalRequestDetail.summary.order": "訂單（Order）",
  "approvalRequestDetail.summary.created": "建立時間",
  "approvalRequestDetail.summary.timeout": "逾時時間",
  "approvalRequestDetail.summary.escalatedAt": "升級時間",
  "approvalRequestDetail.summary.resolved": "結案時間",
  "approvalRequestDetail.summary.escalationTarget": "升級對象",
  "approvalRequestDetail.summary.ruleIds": "命中規則 ID",
  "approvalRequestDetail.approvers.title": "簽核人",
  "approvalRequestDetail.approvers.resolved": "已解析",
  "approvalRequestDetail.approvers.empty": "尚未指派簽核人。",
  "approvalRequestDetail.decisions.title": "決議紀錄",
  "approvalRequestDetail.decisions.empty": "尚無決議紀錄。",
  "approvalRequestDetail.actions.title": "可用動作",
  "approvalRequestDetail.actions.none":
    "此簽核單目前狀態為 {status}，沒有可用動作。",
  "approvalRequestDetail.action.approve": "核准",
  "approvalRequestDetail.action.reject": "拒絕",
  "approvalRequestDetail.action.escalate": "升級",
  "approvalRequestDetail.action.unsupported": "不支援的動作：{action}",
  "approvalRequestDetail.action.highRisk": "此動作風險等級較高",
  "approvalRequestDetail.action.reasonRequiredHint":
    "必須填寫原因說明，將記錄於稽核紀錄。",
  "approvalRequestDetail.action.optionalNote": "選填備註",
  "approvalRequestDetail.action.optionalNoteHint":
    "原因說明為選填，仍會記錄於稽核紀錄。",
  "approvalRequestDetail.action.reasonLabel": "原因說明",
  "approvalRequestDetail.action.cancel": "取消",
  "approvalRequestDetail.action.working": "處理中…",
  "approvalRequestDetail.action.confirm": "確認",
  "approvalRequestDetail.action.failed": "動作失敗：{message}",
};

export const translations = { en, zh } as const;
export type TranslationKey = keyof typeof en;

export function t(
  key: TranslationKey | string,
  locale: Locale = "zh",
  params?: Record<string, string | number>,
): string {
  if (key === "shell.env") {
    return resolveAuthoritativeShellEnv(locale);
  }
  const scoped = translations[locale] as Record<string, string>;
  const fallback = en as Record<string, string>;
  const template = scoped[key] ?? fallback[key] ?? key;
  if (!params) {
    return template;
  }

  return Object.entries(params).reduce((result, [name, value]) => {
    return result.replaceAll(`{${name}}`, String(value));
  }, template);
}
