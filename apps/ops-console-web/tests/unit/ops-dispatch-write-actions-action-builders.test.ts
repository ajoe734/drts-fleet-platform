import { describe, expect, it } from "vitest";
import { isForbiddenStatutoryOverrideAction } from "../../lib/queue-semantics";

// OPS-DISPATCH-BOARD-WRITE-ACTIONS-20261209 review finding F4(b)/(c): both
// `resolveOwnedBoardWriteActions` (app/dispatch/page.tsx) and
// `synthesizeOwnedActions` (app/dispatch/[dispatchId]/page.tsx) gate
// exception-hold override actions on this shared `isForbiddenStatutoryOverrideAction`
// contract when an order is in the doc08 §7.3 multi-taxi statutory-refusal
// state. Both call sites were fixed to check it consistently; this locks the
// shared primitive they both depend on so a regression here cannot silently
// reopen the board/detail parity gap.
//
// Note: the integration itself (constructing a statutory-refusal
// OwnedOrderRecord and calling the two page-module functions end-to-end)
// could not be exercised directly from this test file. Both page modules are
// reached only through `@/...` imports that this repo's root
// `vitest.config.ts` resolves to `apps/tenant-console-web` (see the
// `fleetSourceResolver` plugin's own comment, which only special-cases
// `apps/fleet-partner-portal-web`); importing either page module here fails
// with "Cannot find package '@/components/...'" for reasons unrelated to the
// OPS-DISPATCH-BOARD-WRITE-ACTIONS-20261209 fix. That shared test-infra gap
// is outside this task's write_scopes.

describe("OPS-DISPATCH-BOARD-WRITE-ACTIONS-20261209 isForbiddenStatutoryOverrideAction contract", () => {
  it("does not forbid resolve_hold, redispatch, or cancel", () => {
    expect(isForbiddenStatutoryOverrideAction("resolve_hold")).toBe(false);
    expect(isForbiddenStatutoryOverrideAction("redispatch")).toBe(false);
    expect(isForbiddenStatutoryOverrideAction("cancel")).toBe(false);
  });

  it("forbids every exception-override and manual-fare-override action name", () => {
    expect(isForbiddenStatutoryOverrideAction("request_exception_override")).toBe(
      true,
    );
    expect(isForbiddenStatutoryOverrideAction("approve_exception_override")).toBe(
      true,
    );
    expect(isForbiddenStatutoryOverrideAction("reject_exception_override")).toBe(
      true,
    );
    expect(isForbiddenStatutoryOverrideAction("fare_override")).toBe(true);
    expect(isForbiddenStatutoryOverrideAction("manual_fare_override")).toBe(
      true,
    );
  });
});
