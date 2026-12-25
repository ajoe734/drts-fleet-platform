import "./api-boundary.mjs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { observeHandoffFailures } from "./handoff-observation.mjs";

const require = createRequire(import.meta.url);
// Observe the original filter at the exception boundary before Nest binds it.
const { SnakeCaseExceptionFilter } = require(
  "../../../../../apps/api/dist/common/snake-case.exception-filter.js",
);
observeHandoffFailures(SnakeCaseExceptionFilter.prototype, (failure) =>
  process.send?.({ handoff_failure: failure }),
);

// When the isolated API uses the in-memory review-demo SMS inbox, forward the
// OTP over private IPC without mocking or altering sendOtp(). Never log it.
if (process.env.PAX_REVIEW_DEMO_ENABLED === "true") {
  const { ReviewSmsPort } = require(
    "../../../../../apps/api/dist/modules/passenger-app/review-demo/review-sms.port.js",
  );
  const originalSendOtp = ReviewSmsPort.prototype.sendOtp;
  ReviewSmsPort.prototype.sendOtp = async function (...args) {
    const result = await originalSendOtp.apply(this, args);
    const [target, code] = args;
    if (
      result?.status === "sent" &&
      typeof target === "string" &&
      typeof code === "string" &&
      /^\d{6}$/.test(code)
    ) {
      const target_sha256 = createHash("sha256").update(target).digest("hex");
      process.send?.({ otp_inbox: { target_sha256, code } });
    }
    return result;
  };
}
