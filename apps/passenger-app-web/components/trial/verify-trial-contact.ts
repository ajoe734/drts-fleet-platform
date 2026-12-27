import { PassengerApiError, PassengerClient } from "@drts/passenger-client";
import { passengerFetch } from "../../lib/runtime-fetch";
import { requestReviewContactSms } from "../review-demo/login-sms";

function waitForCooldown(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, 60_000);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** Only called after ConsentGate accepts the current synthetic trial login. */
export async function verifyTrialContact(phone: string, signal: AbortSignal) {
  if (!/^09000000\d{2}$/.test(phone)) throw new Error("invalid_trial_phone");
  const target = `+886${phone.slice(1)}`;
  // Keep the BFF session and cancel all contact requests together on exit.
  const client = new PassengerClient({
    baseUrl: "",
    fetchFn: (url, init) => passengerFetch(url, { ...init, signal }),
  });

  async function ready() {
    signal.throwIfAborted();
    const account = await client.getAccount();
    signal.throwIfAborted();
    if (account.verifiedPhone !== target)
      throw new Error("trial_session_changed");
    return (
      account.contactPhoneVerified === true && account.contactPhone === target
    );
  }

  if (await ready()) return;
  let sms;
  try {
    sms = await requestReviewContactSms(phone, signal);
  } catch (error) {
    if (!(error instanceof PassengerApiError && error.status === 429))
      throw error;
    // The login SMS shares this target's cooldown. Retry only once and only
    // after re-reading the account, which may have changed in another tab.
    signal.throwIfAborted();
    await waitForCooldown(signal);
    if (await ready()) return;
    sms = await requestReviewContactSms(phone, signal);
  }
  signal.throwIfAborted();
  if (!sms.success || !sms.challenge || !/^\d{6}$/.test(sms.code))
    throw new Error("trial_contact_sms_unavailable");
  const result = await client.login({
    target,
    provider: "phone",
    challenge: sms.challenge,
    code: sms.code,
  });
  if (result.result !== "verified_contact_phone" || !(await ready()))
    throw new Error("trial_contact_not_verified");
}
