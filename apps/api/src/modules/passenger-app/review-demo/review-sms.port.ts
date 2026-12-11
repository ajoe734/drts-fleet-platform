import { Injectable } from "@nestjs/common";
import { createSmsPortFromEnv, type SmsPort } from "../otp/sms.port";
import { isSyntheticReviewMobile } from "./review-demo.config";

/** Simulated SMS inbox. Keeps synthetic review numbers (+886900000[0-9]{3},
 * covering both the deploy-dev rehearsal and bureau-reserved blocks) inside
 * the in-memory inbox while delegating real phone numbers to Twilio when
 * configured.
 */
@Injectable()
export class ReviewSmsPort implements SmsPort {
  private readonly inbox = new Map<
    string,
    { code: string; expiresAt: string }
  >();

  availability() {
    return "available" as const;
  }

  async sendOtp(target: string, code: string, expiresAt: string) {
    if (!isSyntheticReviewMobile(target)) {
      const realSms = createSmsPortFromEnv(process.env);
      if (realSms.availability() === "available") {
        return realSms.sendOtp(target, code, expiresAt);
      }
      return { status: "failed" as const };
    }
    for (const [key, entry] of this.inbox)
      if (Date.parse(entry.expiresAt) <= Date.now()) this.inbox.delete(key);
    this.inbox.set(target, { code, expiresAt });
    return { status: "sent" as const };
  }

  collect(target: string) {
    const entry = this.inbox.get(target);
    this.inbox.delete(target);
    if (!entry || Date.parse(entry.expiresAt) <= Date.now())
      throw new Error("review_sms_not_delivered");
    return entry.code;
  }
}
