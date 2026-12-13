import { describe, expect, it } from "vitest";
import { needsContactPhoneVerification } from "../../e2e/pax-review-shared-order/rehearsal-passenger";

const TARGET = "+886900000012";

describe("needsContactPhoneVerification", () => {
  it("requires verification when the account has never verified a contact phone", () => {
    expect(needsContactPhoneVerification(null, TARGET)).toBe(true);
    expect(needsContactPhoneVerification(undefined, TARGET)).toBe(true);
    expect(
      needsContactPhoneVerification(
        { contactPhoneVerified: false, contactPhone: null },
        TARGET,
      ),
    ).toBe(true);
  });

  it("requires verification when verified for a different phone", () => {
    expect(
      needsContactPhoneVerification(
        { contactPhoneVerified: true, contactPhone: "+886900000099" },
        TARGET,
      ),
    ).toBe(true);
  });

  it("is a no-op once this exact phone is already verified", () => {
    expect(
      needsContactPhoneVerification(
        { contactPhoneVerified: true, contactPhone: TARGET },
        TARGET,
      ),
    ).toBe(false);
  });
});
