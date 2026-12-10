import { describe, expect, it } from "vitest";

import {
  isSyntheticReviewMobile,
  reviewDemoEnabled,
} from "../../src/modules/passenger-app/review-demo/review-demo.config";

describe("isSyntheticReviewMobile range boundaries (PAX-BUREAU-SYNTHETIC-POOL-20261209)", () => {
  it("keeps the original deploy-dev rehearsal block (0900000000-0900000099) synthetic", () => {
    expect(isSyntheticReviewMobile("+886900000000")).toBe(true);
    expect(isSyntheticReviewMobile("+886900000099")).toBe(true);
  });

  it("extends synthetic to the bureau-shared-run-reserved block (0900000100-0900000999)", () => {
    expect(isSyntheticReviewMobile("+886900000100")).toBe(true);
    expect(isSyntheticReviewMobile("+886900000999")).toBe(true);
    expect(isSyntheticReviewMobile("+886900000543")).toBe(true);
  });

  it("rejects a fourth digit past the reserved block", () => {
    expect(isSyntheticReviewMobile("+8869000001000")).toBe(false);
    expect(isSyntheticReviewMobile("+8869000000000")).toBe(false);
  });

  it("rejects real-looking mobile numbers", () => {
    expect(isSyntheticReviewMobile("+886912345678")).toBe(false);
    expect(isSyntheticReviewMobile("0912345678")).toBe(false);
  });
});

describe("reviewDemoEnabled production rejection", () => {
  it("is false when the demo flag is unset, regardless of environment", () => {
    expect(
      reviewDemoEnabled({ DRTS_ENV: "development" } as NodeJS.ProcessEnv),
    ).toBe(false);
  });

  it("throws rather than enabling synthetic rehearsal numbers in production", () => {
    expect(() =>
      reviewDemoEnabled({
        PAX_REVIEW_DEMO_ENABLED: "true",
        DRTS_ENV: "production",
      } as NodeJS.ProcessEnv),
    ).toThrow("passenger_review_requires_nonproduction_environment");
  });

  it("allows development, test and staging", () => {
    for (const env of ["development", "test", "staging"]) {
      expect(
        reviewDemoEnabled({
          PAX_REVIEW_DEMO_ENABLED: "true",
          DRTS_ENV: env,
        } as NodeJS.ProcessEnv),
      ).toBe(true);
    }
  });
});
