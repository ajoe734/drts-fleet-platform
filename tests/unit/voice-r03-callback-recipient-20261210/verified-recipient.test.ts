import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createCallbackFixture } from "./callback-fixture";

// Exercise the same caller before and after F08 with only SQL and external
// SMS/media transports replaced. See the PG suite for transaction rollback.
it.each([
  ["first callback", false, false],
  ["previous consent on a different number with the same mask", true, false],
  ["contact changed after readback", false, true],
] as const)(
  "uses the verified recipient for %s",
  async (_, priorConsent, drift) => {
    const voiceSessionId = randomUUID();
    const h = await createCallbackFixture({
      callId: randomUUID(),
      claims: {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 300,
        servicePrincipalId: "voice-worker",
        voiceSessionId,
        resourceScopeId: randomUUID(),
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute"],
      },
    });
    const phoneB = "0912345678";
    const phoneA = "0912999678";
    const changeRecipient = () =>
      h.contacts.updateContactRole({
        voiceSessionId,
        role: "callbackRecipient",
        phone: phoneA,
        consentRef: "prior-A",
        reason: "caller selected another number",
        invalidateConfirmation: false,
      });
    if (priorConsent) await changeRecipient();
    const before = await h.contacts.getEffectiveContactsDurable(voiceSessionId);
    expect(before?.callbackRecipientConsentRef).toBe(
      priorConsent ? "prior-A" : null,
    );
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: await h.verify(phoneB),
        callback_window: "今天稍後",
        pending_goal: "請專員回撥",
      },
    });
    expect(prep.outcome).toBe("ok");
    const proposalRef = String(prep.data.proposal_ref);
    expect(h.getProposal(proposalRef)?.authoritative_readback).toContain(
      "0912***678",
    );
    const confirm = await h.present(proposalRef);
    if (drift) {
      await changeRecipient();
      expect(await confirm()).toMatchObject({
        outcome: "rejected",
        error_code: "IDENTITY_REQUIRED",
      });
      expect(h.tasks).toHaveLength(0);
      return;
    }
    const result = await confirm();
    expect(result, result.error_code).toMatchObject({
      outcome: "ok",
      data: { effect: "schedule_callback" },
    });
    expect(h.tasks).toHaveLength(1);
    const task = await h.callbacks.getTaskForRead(
      String(result.data.callback_ref),
    );
    expect(task?.contactPhone).toBe(phoneB);
    expect(task?.contactRevisionNumber).toBe(before!.totalRevisions + 1);
    expect(task?.consentRef).toBe(h.getConfirmations()[0]!.confirmationId);
    expect(await confirm()).toMatchObject({
      outcome: "ok",
      data: { callback_ref: result.data.callback_ref, idempotent_replay: true },
    });
    expect(h.tasks).toHaveLength(1);
    expect(h.revisions).toHaveLength(before!.totalRevisions + 1);
  },
);
