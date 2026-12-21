# `@drts/partner-booking-web`

White-label partner booking surface for DRTS Phase 1. Each tenant (e.g.
ACME Elite Demo) is reached through the `[tenantSlug]` route segment so a
single deployable can serve any number of partner brands.

## Status

The shared-dev workflow (`.github/workflows/deploy-dev.yml`) builds and deploys
`drts-dev-partner-booking-web` to Cloud Run and checks the eligibility route for
the persisted entry named by `DEV_PARTNER_BOOKING_ENTRY_SLUG`. Unauthenticated
Cloud Run access defaults to disabled. Use the service URL from the authorized
deployment run. See `docs/03-runbooks/smarttransport-tw-custom-domains.md` for
configuration, smoke evidence, and custom domain status.

This app carries the PBK-UI-003 ACME reference funnel baseline and the 2026-06
credit-card airport transfer release extension:

- Brand layering now resolves through
  `packages/ui-tokens/src/brands.ts` with shared ACME / CONTOSO / FABRIKAM /
  NORTHWIND credit-card airport-transfer issuer templates plus TAILSPIN insurance,
  ADVENTURE travel, and WINGTIP concierge reference templates.
- `/<entrySlug>/eligibility` and `/<entrySlug>/book` use the existing Partner
  eligibility and booking APIs. The booking form handles active card airport,
  insurance replacement vehicle, and travel agency entries subject to their
  configured eligibility, authentication, and product gates. `confirmed`,
  `trips`, and `receipt` use persisted records.
- `/<entrySlug>/program/site` uses the active registry entry, a verified
  passenger session and the shared booking form. The banking-app embed
  at `/<entrySlug>/program/embed` retains its separate entry flow.
- Authority-safe negative paths are implemented as direct gate routes in
  **PBK-UI-004**.
- The cutover policy between this app and the legacy
  `tenant-console-web/app/partner/` route is recorded in
  `docs/01-decisions/SD-DP-20260512-006-partner-booking-app-cutover-topology.md`
  (`PBK-UI-005`).

## Routing rules (white-label invariant)

- The root path `/` is **not** a product surface. It is a developer-facing
  index that lists known brand slugs to make tenant entry obvious during
  bring-up.
- Every functional surface lives under `/[tenantSlug]/...`. The dynamic
  segment is required — there is no "default tenant" in this app.
- The tenant root, `eligibility`, and `help` sit in `(public)/`. The home and
  help page content uses the persisted entry name and configured program or
  support contacts. The public home directs passengers to their original
  partner link for trip history. `book`, `confirmed`, `trips`, and `receipt`
  sit in `(authenticated)/` and use the Partner booking data plane.
- `app/[tenantSlug]/layout.tsx` resolves entry branding via
  `lib/api-client.ts`. The header and metadata use the active entry for the
  requested slug. Theme tokens supply colors. The public pages and eligibility
  gates omit reference cards, sample balances and template hotlines.
- Home and help return 404 for unknown or revoked entries and send inactive
  entries to the inactive gate. They show a temporary unavailability notice
  if the registry is unreachable, the slug differs or both names are blank.
  Help shows an explicit message when neither contact is published.

## Standalone booking

Open the website through the partner's signed link. A sign-in action exchanges
`issuerSession` once at `POST /api/partner/ingress/handoff` and redirects to a
clean URL. The access token stays in the existing Secure, HttpOnly cookie scoped
to that entry. Subsequent actions resolve the actor with `GET /api/auth/session`
and check the current tenant, partner, entry and program. An unsigned visitor
needs to return to the partner to sign in. A failed new sign-in cannot continue
as the previous passenger. The site accepts no identity or eligibility decision
from query parameters or booking fields.

| Active program                  | Website eligibility                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `credit_card_airport_transfer`  | A configured inline last-four or reference lookup must return an eligible decision, program, benefit and issuer authorization. |
| `insurance_replacement_vehicle` | A configured reference lookup or an explicit `none` mode precedes the claim and replacement period form.                       |
| `travel_agency_transfer`        | The same reference or explicit `none` rules precede the group, roster and guide form.                                          |

The site requires the partner ingress configuration. Unsupported subtypes,
missing contracts for required checks, and inactive entries cannot book.
`POST /api/partner/eligibility/verify` supplies the decision. The server binds
the approved ID to the form. Expired, pending, rejected or mismatched results
cannot create a booking. The current issuer contract supplies no authoritative
holder, phone number or remaining balance. Passenger contact and flight fields
start empty. The site's booking flow never uses request metadata as issuer data.

`POST /api/partner/bookings` rechecks eligibility. The form shows confirmation
only after reading the matching booking and order. Retrying an unchanged
submission reuses the same idempotency key. Legacy site step URLs reopen the
gated flow or show general guidance. A direct success URL cannot establish a
booking.

Strict environments still return manual review when an issuer integration is
missing. Unit tests use synthetic HTTP responses. Live issuer sandbox, hosted
browser and external program validation remain separate. The existing non-card
form uses its configured map provider and exposes an optional simulated tour
plan. These inputs do not verify real locations, traveller rosters or benefits.

## Dev / Build / Lint / Typecheck

```bash
pnpm --filter @drts/partner-booking-web build
pnpm --filter @drts/partner-booking-web typecheck
pnpm --filter @drts/partner-booking-web lint
pnpm --filter @drts/partner-booking-web test
```

The development VM is limited to repository checks. Use the existing hosted
CI workflows for browser and runtime verification.

### Why port 3007 instead of 3006?

The original PBK-UI-001 brief suggested port 3006 ("non-conflicting,
suggested 3006"). `apps/concierge-portal-web` has since taken 3006, so this
app uses **3007** to honor the actual non-conflicting principle. If a later
task reorganizes the port map, update both `package.json` and the
`Dockerfile` `EXPOSE`/`PORT` together.

## Storybook

Storybook is wired centrally in `packages/ui-web` (see SBK-UI-001). The
`Partner Booking/ACME Funnel` stories compare the built white-label screens
against the matching `Partner Booking.html#PB_*` artboard anchors:

- `PB_Landing`
- `PB_Eligibility`
- `PB_Book`
- `PB_Confirmed`
- `PB_Trips`
- `PB_Receipt`
- `PB_Help`
