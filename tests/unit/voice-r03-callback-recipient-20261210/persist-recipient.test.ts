import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { VoiceCallbackController } from "../../../apps/api/src/modules/voice-booking/voice-callback.controller";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { callbackTransport } from "../audit-voice-application-regression-20261018/callback-transport";

afterEach(() => vi.unstubAllEnvs());

// Supplemental guard on the second caller of persistCallback. Only the SQL
// transport is in memory. The PG suite covers the voice confirmation transaction.
it("rejects a different dialable phone even with the current revision and consent", async () => {
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "v1");
  vi.stubEnv(
    "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
    randomBytes(32).toString("base64"),
  );
  const { db, repo, contacts, tasks } = callbackTransport();
  const voiceSessionId = randomUUID();
  await contacts.initializeContacts({
    voiceSessionId,
    callerPhone: "0900000111",
  });
  const { newRevision } = await contacts.updateContactRole({
    voiceSessionId,
    role: "callbackRecipient",
    phone: "0912000222",
    consentRef: "consent-B",
    reason: "selected callback number",
  });
  const controller = new VoiceCallbackController(
    new VoiceCallbackService(repo, db as never, contacts),
    repo,
  );
  const binding = {
    contactRevisionNumber: newRevision.revision,
    consentRef: newRevision.consentRef,
  };
  // The old domain caller passed the dialable number in this legacy field.
  // Both numbers have the same mask. Compare the full number at persistence.
  await expect(
    controller.create(
      voiceSessionId,
      {
        ...binding,
        contactPhoneEncrypted: "0912999222",
      },
      "wrong-recipient",
    ),
  ).rejects.toMatchObject({
    code: "CALLBACK_CONTACT_REVISION_CHANGED",
  });
  expect(tasks).toHaveLength(0);
  await controller.create(
    voiceSessionId,
    {
      ...binding,
      contactPhoneEncrypted: newRevision.phone,
    },
    "confirmed-recipient",
  );
  expect(tasks).toHaveLength(1);
});
