import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";

// Replace only SMS delivery and the external provider's challenge check.
// The domain ports must seal and retrieve the challenge, issue the scoped
// grant and record the verified destination before a proposal can be made.
export function callbackOtpProvider() {
  const issued = new Map<string, string>();
  return {
    providers() {
      return { providers: ["phone"] as const };
    },
    async request({ target }: { target: string }) {
      // Match the 43-char base64url shape deliverVoiceIdentityOtp validates.
      const challenge = randomUUID().replace(/-/g, "").padEnd(43, "0");
      issued.set(challenge, target);
      return { success: true, challenge };
    },
    async verify({
      challenge,
      target,
      code,
    }: {
      challenge: string;
      target: string;
      code: string;
    }) {
      if (issued.get(challenge) !== target || code !== "246810")
        throw new Error("Invalid callback OTP");
      issued.delete(challenge);
      return { ok: true };
    },
  };
}

export async function verifyCallbackContact(
  execute: (call: VoiceAgentToolCall) => Promise<VoiceToolExecutionResult>,
  phone = "0912345678",
) {
  const challenge = await execute({
    name: "begin_identity_verification",
    args: {
      purpose: "callback_contact",
      method: "sms_otp",
      target: { kind: "claimed_contact", phone },
    },
  });
  expect(challenge).toMatchObject({
    outcome: "ok",
    data: { challenge_ref: expect.any(String) },
  });
  const grant = await execute({
    name: "complete_identity_verification",
    args: {
      challenge_ref: String(challenge.data.challenge_ref),
      code: "246810",
    },
  });
  expect(grant).toMatchObject({
    outcome: "ok",
    data: {
      contact_ref: expect.any(String),
      purpose: "callback_contact",
      actor_role: "callback_recipient",
      account_verified: false,
    },
  });
  return String(grant.data.contact_ref);
}
