import { BureauReviewContent } from "./bureau-review-content";

// Read-only reference entry for the New Taipei transport bureau, served from
// the same passenger-app-web Cloud Run service as the real product. This
// page renders no booking form, no OTP login and no actionable controls of
// its own — the actual乘客 login/booking/trip journey lives at /login and
// /review on this same origin, and this page just explains and links to
// them. It never links to /review-driver or /api/review-driver-api/*: those
// stay off this origin's public entry by design (see
// operations/deployment/passenger-bureau-entry/setup-passenger-public-entry.sh
// and docs/03-runbooks/passenger-bureau-browser-entry-20261018.md).
//
// Public development mode uses this origin and the original Passenger login.
// The optional custom-host/private-IAP mode is retained for existing callers.
export function BureauReviewPage() {
  const passengerOnly = process.env.PAX_PUBLIC_PASSENGER_ONLY === "true";
  const publicEntryHost = process.env.PAX_BUREAU_ENTRY_HOST?.trim();
  const entryBase = passengerOnly
    ? ""
    : publicEntryHost
      ? `https://${publicEntryHost}`
      : null;

  return (
    <BureauReviewContent passengerOnly={passengerOnly} entryBase={entryBase} />
  );
}
