# DRTS App Entry-URL Index (dev)

_Last verified & reconciled: 2026-08-17, against Stage 1 functional release candidate PR [#1451](https://github.com/ajoe734/drts-fleet-platform/pull/1451) (merge SHA `4012b10c0cd4990bd238eaed6ddc23252bc0c8d4`)._

_Deployment configuration update: 2026-10-10, PAX-WEB-DEPLOY-20261009.
The 2026-08-17 endpoint observations below remain historical; they do not
describe the replacement shared dev project or verify the new passenger App._

Authoritative source of truth for **which app serves which surface, at which dev URL, for which role, with which supported operations, and under which deployment / external gate conditions**.

> **Active Inventory & Deployment Status**:
>
> - **Configuration target:** `deploy-dev` adds the new `passenger-app-web` for **12 active services** (11 web + 1 API): `api, platform-admin-web, ops-console-web, fleet-partner-portal-web, tenant-console-web, bank-console-web, enterprise-dispatch-web, channel-partner-portal-web, referral-embed-web, passenger-app-web, agency-portal-web, partner-booking-web`. The retired `passenger-web` remains excluded.
> - **Shared dev target:** Live `DEV_GCP_*` variables are authoritative. Read-only verification on 2026-10-10 returned `drts-dev-devcc-20260825 / us-central1`. Deployment uses the immutable publish workflow; no VM hosting.
> - **Passenger delivery status:** New workflow/image/domain configuration is in preparation; no deployment run, live HTTP, DNS/TLS, provider login or payment acceptance is claimed. Service URL comes from the authorized deploy run's `status.url`, never an old project's suffix.
> - **Historical baseline (2026-08-17):** The previous nine surfaces had CI Run 31997773400 / PR #1451 merge `4012b10c`, hermetic E2E (22/22), route suites (39/39) and browser journeys (7/7). The old project required billing enablement, and the nine URLs then returned `503`; paused Partner Booking and retired Concierge returned `404`. These results do not cover the new passenger surface.

---

## 1. Active Operator & Surface Matrix

| App / Surface                    | Target Dev URL                                                                                                                                         |          Live HTTP Status (2026-08-17)           | Role(s)                                                 | Supported Operations & Workflows                                                                                                                                                                                                                                                                                                              | Known External Gates & Out-of-Scope Boundaries                                                                                                                                                                                         |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------: | :------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`api`**                        | https://drts-dev-api-4t7rg6fmeq-uc.a.run.app                                                                                                           |              `503` (Deploy Blocked)              | System / BFF / Background Workers                       | Control-plane API (`/api/health` target). Core business domain state machines, dispatch algorithms, driver heartbeat ingestion, supply review, billing calculations, append-only security/audit logging.                                                                                                                                      | External GCP project billing enablement; Real bank issuer API credentials; Grab order forwarding; Live CTI telephony integration.                                                                                                      |
| **`platform-admin-web`**         | https://drts-dev-platform-admin-web-4t7rg6fmeq-uc.a.run.app                                                                                            |              `503` (Deploy Blocked)              | `platform_admin`                                        | 車隊與平台管理 (indigo). Supply review queue (`/supply-review`), diff inspection, request revisions, approve/reject supply submissions, canonical registry provisioning, third-party referral governance (`/partners`, `/partners/[entrySlug]`, `/partners/[entrySlug]/rates`, `/partners/referral`), rate rule admin, tenant administration. | External GCP project billing enablement; Two-person break-glass rule campaigns (Stage 1.5); Automated commercial contract e-signing.                                                                                                   |
| **`ops-console-web`**            | https://drts-dev-ops-console-web-4t7rg6fmeq-uc.a.run.app                                                                                               |              `503` (Deploy Blocked)              | `ops_dispatcher`, `ops_manager`, `complaint_specialist` | 營運管理 (coral). Live dispatch board, manual dispatch assignment and override, incident tracking and SOS receipt resolution (`/incidents`), vehicle maintenance management, driver live status tracking.                                                                                                                                     | External GCP project billing enablement; Real-world GPS cellular hardware telematics (simulated via heartbeat ingest); Live CTI telephony integration.                                                                                 |
| **`tenant-console-web`**         | https://drts-dev-tenant-console-web-4t7rg6fmeq-uc.a.run.app                                                                                            |              `503` (Deploy Blocked)              | `tenant_admin`, `tenant_booking_manager`                | Enterprise dispatch **admin** back office. Corporate employee booking management, cost-center quota configuration, booking audit trail, cross-app dispatch detail intent link, tenant user role assignments.                                                                                                                                  | External GCP project billing enablement; Corporate SSO/SAML IDP integration (dev uses mock OIDC/BFF session); ERP accounting sync.                                                                                                     |
| **`enterprise-dispatch-web`**    | https://drts-dev-enterprise-dispatch-web-4t7rg6fmeq-uc.a.run.app                                                                                       |              `503` (Deploy Blocked)              | Corporate Commuter / `employee`, `tenant_admin`         | Enterprise dispatch employee **front** (S1 standalone + S2 in-app embed `/embed/*`). Semantic booking request form (`/bookings/new`), passenger/address/cost-center selection, quota/policy preview, booking list (`/bookings`), booking detail & edit, cancellation.                                                                         | External GCP project billing enablement; Internal enterprise intranet portal iframe embedding; Production corporate LDAP/AD directory sync.                                                                                            |
| **`fleet-partner-portal-web`**   | https://drts-dev-fleet-partner-portal-web-4t7rg6fmeq-uc.a.run.app                                                                                      |              `503` (Deploy Blocked)              | `fleet_partner` (scoped to `fleet-demo-001`)            | 車行管理 (emerald). Fleet dashboard, driver & vehicle supply onboarding (`/supply`), document upload intent/confirmation/deletion, supply submission/withdrawal/resubmission, driver fee plan & trips summary, statement viewing/download/confirm/dispute.                                                                                    | External GCP project billing enablement; Live bank payout clearinghouse; Automated DMV / regulatory driver license verification API.                                                                                                   |
| **`referral-embed-web`**         | https://drts-dev-referral-embed-web-4t7rg6fmeq-uc.a.run.app/embed/yuhe-residence<br>_(Custom: `https://refer.smarttransport.tw/embed/yuhe-residence`)_ |              `503` (Deploy Blocked)              | Community Resident / Referral Passenger                 | Embedded ride-hailing front. Formal 御和物業 partner entry (`/embed/yuhe-residence`), origin/destination input, vehicle type selection, fare calculation, booking creation, active trip status tracking & resume, trip cancellation, 5-star rating submission, ride receipt viewing.                                                          | External GCP project billing enablement; Third-party property management mobile app native webview container (`app.yuhe-living.com.tw`); Credit card payment gateway tokenization.                                                     |
| **`channel-partner-portal-web`** | https://drts-channel-partner-portal-web-4t7rg6fmeq-uc.a.run.app<br>_(Custom: `https://channel.smarttransport.tw`)_                                     |              `503` (Deploy Blocked)              | `channel_partner` (scoped to formal `yuhe-residence`)   | Channel-partner self-service back office. Partner dashboard (`/dashboard`), referral ride volume & commission usage analytics (`/usage`), settlement statement downloads (`/statements` in CSV only — PDF rendering is not implemented in the API; see `CHANNEL-PORTAL-STATEMENT-PDF-AND-ENTRY-PREVIEW-20261209`), channel entry configuration preview (`/entry-preview`, read-only).                                                                                                     | External GCP project billing enablement; Live tax invoice filing / Taiwan GUI issuance; Bank wire clearing system.                                                                                                                     |
| **`bank-console-web`**           | https://drts-dev-bank-console-web-4t7rg6fmeq-uc.a.run.app                                                                                              |              `503` (Deploy Blocked)              | `bank_program_admin`, `bank_auditor`                    | Line A — 信用卡卡友機場接送 Issuing-bank back office. Program dashboard, scoped booking transaction list and detail, program quota & usage metrics, contract terms view, authenticated monthly settlement statement downloads (`/statements`), masked audit log.                                                                              | External GCP project billing enablement; Core banking ledger API; Issuer-owned cardholder privilege validation / KYC engine.                                                                                                           |
| **`passenger-app-web`**          | `https://ride.smarttransport.tw`<br>Cloud Run: `drts-dev-passenger-app-web` → live `status.url` from deployment                                        | Pending (new surface; no 2026-08-17 observation) | `passenger` / `first_party_passenger`                   | First-party passenger mobile web. Deploy smoke checks home `/` and login `/login`; public fare page `/fares` is supplied by PAX-WEB-BOOKING-UI and added to smoke by PAX-QA after merge. BFF `/api/passenger-app/*`, account `/account`; further flows are delivered by the PAX UI tasks.                                                     | Same-SHA review/CI; immutable publish deployment; DNS/TLS; provider account/secret bundles; SMS and PSP adapters. Private IAM by default, with explicit `DEV_PASSENGER_APP_ALLOW_UNAUTHENTICATED` opt-in for passenger browser access. |

| **`agency-portal-web`** | `drts-dev-agency-portal-web` → actual deployment `status.url` | Pending immutable deployment evidence | `agency_user` | Existing separate agency login/invitation/read-only portal. | Existing OIDC/invitation configuration; no current live URL asserted. |
| **`partner-booking-web`** | `drts-dev-partner-booking-web` → actual deployment `status.url` | Pending immutable deployment evidence | Normal partner ingress/session | Configured persisted entry eligibility form; create/completion separately accepted. | `DEV_PARTNER_BOOKING_ENTRY_SLUG`, normal credential/WIF/API transport; explicit browser exposure opt-in. |

The new passenger domain requires **`ride CNAME ghs.googlehosted.com.`** in the
`smarttransport.tw` DNS zone. User-managed provider callbacks are exactly
`https://ride.smarttransport.tw/auth/callback/google`,
`https://ride.smarttransport.tw/auth/callback/facebook` and
`https://ride.smarttransport.tw/auth/callback/line`. Cloud Run callbacks use the
new service's actual URL plus those same paths; the first rollout needs a repeat
of its immutable publish reference to populate the API allowlist after the
service exists. See the [custom-domain runbook](../03-runbooks/smarttransport-tw-custom-domains.md#41-oauth-callback-交付)
for DNS fields, secret bundles, the existing-mapping refusal contract and pending
external acceptance. Configuration completeness does not prove login or payment availability.

---

## 2. Native Mobile Surface

| App              | Surface Type                               | Role     | Notes & Verification Evidence                                                                                                                                                                                                                                                                                                                       |
| :--------------- | :----------------------------------------- | :------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`driver-app`** | Native Expo / React Native (Android & iOS) | `driver` | Internal test build runner. Auth/device binding, task inbox, accept, depart, arrive, start, complete with photo proof, offline heartbeat batch replay, and SOS emergency reporting. Replayed against candidate SHA (`docs/04-uat/s1f-drv-001-android-driver-journey-replay-evidence.md`). No public app store distribution requirement for Stage 1. |

---

## 3. Partner Booking — shared-dev activation

`partner-booking-web` uses `drts-dev-partner-booking-web`, container port `3007`.
The active configuration now targets **12 Cloud Run services (11 web + API)**;
the old endpoint observations above remain historical. No live Partner URL is
asserted here. Main obtains the actual `status.url` from the authorized immutable
`deploy-dev.yml` run, then delivers `<actual-origin>/<persisted-entrySlug>/eligibility`.
`DEV_PARTNER_BOOKING_ENTRY_SLUG` is required before deployment and refers to an
existing active durable entry/credential configured through the normal Admin/Partner
lifecycle. It is not a demo seed or a new authentication mechanism.

Exposure follows `DEV_PARTNER_BOOKING_ALLOW_UNAUTHENTICATED` (default `false`,
operator explicit `true` for ordinary browser reviewers); API and other surfaces
keep their current policy. Same-SHA HTTP plus authority-backed form proves entry
availability only. Normal `partnerUserRef`, eligibility, true create/readback,
Ops/Driver completion and receipt/invoice need their separate functional evidence.
External issuer/roster/maps/GPS/physical vehicle demonstrations may be labeled SIM;
internal order/session/eligibility/lifecycle records must stay real.

The historical paused cleanup helper is disconnected from active deployment.
Optional DNS/custom-domain maintenance is intentionally unchanged: no
`book.smarttransport.tw` activation or production rail support is claimed.

---

## 4. Retired & Decommissioned Surfaces (HTTP 404 Enforced)

| App                                |          Status          | Historical Role & Decommission Details                                                                                                      |
| :--------------------------------- | :----------------------: | :------------------------------------------------------------------------------------------------------------------------------------------ |
| **`concierge-portal-web`**         |   **RETIRED** (`404`)    | **Decommissioned.** Removed from `deploy-dev.yml`, domain mappings, smoke suites, and active inventories. Returns HTTP 404.                 |
| **`passenger-web`**                |   **RETIRED** (`404`)    | **Retired 2026-06-16.** Removed from `deploy-dev`; embed ride-hailing surface migrated to `referral-embed-web`. Old routes return HTTP 404. |
| **`tenant-commute-hub` (Lovable)** |       **RETIRED**        | **Retired.** Superseded by `enterprise-dispatch-web`.                                                                                       |
| **`tenant-portal-web`**            | **NOT DEPLOYED** (`404`) | Historical early scaffold; superseded by `tenant-console-web`.                                                                              |
| **`assisted-entry-web`**           |         **STUB**         | Stub / naming bridge only; not an active deployment target.                                                                                 |

---

## 5. Architectural & Governance References

- **Functional Completeness Baseline:** [`docs/02-architecture/stage1-dev-functional-completeness-gap-20260808.md`](stage1-dev-functional-completeness-gap-20260808.md)
- **Execution Runbook:** [`docs/03-runbooks/stage1-dev-functional-completion-execution-tasks-20260808.md`](../03-runbooks/stage1-dev-functional-completion-execution-tasks-20260808.md)
- **Operational Acceptance Evidence:** [`docs/04-uat/s1f-rel-001-release-candidate-evidence.md`](../04-uat/s1f-rel-001-release-candidate-evidence.md)
- **Canonical Document Map:** [`CANONICAL_DOCUMENT_MAP.md`](../../CANONICAL_DOCUMENT_MAP.md)
