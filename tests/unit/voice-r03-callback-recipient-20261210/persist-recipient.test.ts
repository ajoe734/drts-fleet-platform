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

// Exercise the ledger and SAVEPOINT through one SQL transport. The hosted
// gateway cases independently exercise consent, transaction rollback and replay.
it.each([null, "prior-A"])(
  "appends explicit B in the outer transaction with prior consent %s",
  async (consentRef) => {
    vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "v1");
    vi.stubEnv(
      "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
      randomBytes(32).toString("base64"),
    );
    const { db, repo, contacts, tasks, revisions } = callbackTransport();
    const voiceSessionId = randomUUID();
    const confirmationId = randomUUID();
    const initial = await contacts.initializeContacts({
      voiceSessionId,
      callerPhone: "0900000111",
      consentRef,
    });
    const expectedVersion =
      await contacts.getCallbackContactVersion(voiceSessionId);
    expect(expectedVersion).toBe(initial.latestRevisionNumber);
    const tx = await db.connect();
    const sql = vi.spyOn(tx, "query");
    const connect = vi.spyOn(db, "connect");
    const phone = "0912000222";
    const binding = await contacts.bindConfirmedCallbackRecipient(
      voiceSessionId,
      expectedVersion!,
      phone,
      confirmationId,
      tx as never,
    );
    expect(binding).toEqual({
      contactRevisionNumber: initial.latestRevisionNumber + 1,
      consentRef: confirmationId,
    });
    expect(revisions.at(-1)).toMatchObject({
      role: "callbackRecipient",
      role_source: "explicit",
      consent_ref: confirmationId,
      replaced_revision: initial.revisions.find(
        (r) => r.role === "callbackRecipient",
      )!.revision,
    });
    expect(
      contacts.getEffectiveContacts(voiceSessionId).callbackRecipient.phone,
    ).toBe("0900000111");
    const service = new VoiceCallbackService(repo, db as never, contacts);
    const input = {
      voiceSessionId,
      ...binding,
      actionKey: randomUUID(),
      verifiedContactPhone: phone,
    };
    await expect(
      service.createCallbackDurable(
        { ...input, verifiedContactPhone: "0912999222" },
        tx as never,
      ),
    ).rejects.toMatchObject({ code: "CALLBACK_CONTACT_REVISION_CHANGED" });
    expect(tasks).toHaveLength(0);
    const { task } = await service.createCallbackDurable(input, tx as never);
    expect(task).toMatchObject({ contactPhone: phone, ...binding });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.contact_phone_encrypted).not.toContain(phone);
    expect(connect).not.toHaveBeenCalled();
    expect(sql.mock.calls.map(([query]) => query)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("INSERT INTO voice.contact_role_revision"),
        "SAVEPOINT voice_callback_create",
        "ROLLBACK TO SAVEPOINT voice_callback_create",
        "RELEASE SAVEPOINT voice_callback_create",
      ]),
    );
    await expect(
      contacts.bindConfirmedCallbackRecipient(
        voiceSessionId,
        expectedVersion!,
        phone,
        randomUUID(),
        tx as never,
      ),
    ).rejects.toMatchObject({ code: "CALLBACK_CONTACT_REVISION_CHANGED" });
    expect(revisions).toHaveLength(initial.latestRevisionNumber + 1);
  },
);
