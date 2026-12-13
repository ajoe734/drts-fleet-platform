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
- The standalone cardholder layout and insurance/travel reference states are
  under `/<entrySlug>/program/site`. The standalone cardholder layout currently
  lacks a booking submit action and the insurance/travel reference states do
  not create bookings. Banking-app embed identity states are under
  `/<entrySlug>/program/embed`. Strict environments require an issuer-signed
  session for BFF ingress. Pilot and production cutover are tracked separately.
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
