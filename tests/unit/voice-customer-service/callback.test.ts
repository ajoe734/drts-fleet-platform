import { randomUUID } from "node:crypto";
import type { VoiceCapabilityTokenClaims } from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import { captureR03CallerEvidence } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";

const SID = "vs-cb-1";
const SCOPE_ID = "scope-taxi-1";

function makeClaims(
  voiceSessionId = SID,
  leaseEpoch = 1,
): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    servicePrincipalId: "test-worker",
    voiceSessionId,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch,
    scopes: ["session_execute", "handoff_request", "order_read_bound"],
  };
}

describe("VCS-CALLBACK-001 VoiceDomainToolPorts callback window parsing", () => {
  it.each([
    {
      label: "explicit start..end range into UTC scheduledAt/dueAt",
      callbackWindow: "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
      expectedScheduledAt: "2026-12-09T02:00:00.000Z",
      expectedDueAt: "2026-12-09T03:00:00.000Z",
    },
    {
      label: "single timestamp into scheduledAt with 30-minute default due window",
      callbackWindow: "2026-12-09T10:00:00+08:00",
      expectedScheduledAt: "2026-12-09T02:00:00.000Z",
      expectedDueAt: "2026-12-09T02:30:00.000Z",
    },
    {
      label: "unparseable natural language honestly reports null rather than fabricating a time",
      callbackWindow: "今天下午三點後",
      expectedScheduledAt: null,
      expectedDueAt: null,
    },
    {
      label: "inverted range rejects rather than silently swapping",
      callbackWindow: "2026-12-09T11:00:00+08:00..2026-12-09T10:00:00+08:00",
      expectedScheduledAt: null,
      expectedDueAt: null,
    },
  ])("parses $label", async ({
    callbackWindow,
    expectedScheduledAt,
    expectedDueAt,
  }) => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: `call-cb-win-${randomUUID().slice(0, 6)}`,
    });
    const spy = vi.spyOn(h.callbacks, "createCallbackDurable");
    const contactRef = await h.verify("0912345678");
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: callbackWindow,
        pending_goal: "確認行程",
      },
    });
    expect(prep.outcome).toBe("ok");
    const confirm = await h.present(String(prep.data.proposal_ref));
    const committed = await confirm();
    expect(committed.outcome).toBe("ok");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toMatchObject({
      scheduledAt: expectedScheduledAt,
      dueAt: expectedDueAt,
    });
  });
});

describe("VCS-CALLBACK-001 VoiceDomainToolPorts prepare_callback (sealed, durable contact binding)", () => {
  it("rejects IDENTITY_REQUIRED when contact_ref has no verified callback_contact grant", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-unverified",
    });
    const res = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: "cb_unknown",
        callback_window: "今天下午",
        pending_goal: "改約預約單",
      },
    });
    expect(res.outcome).toBe("rejected");
    expect(res.error_code).toBe("IDENTITY_REQUIRED");
  });

  it("rejects IDENTITY_REQUIRED when the grant exists but no durable contact revision is effective yet", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-no-rev",
    });
    const contactRef = await h.verify("0912345678");
    vi.spyOn(h.contacts, "getCallbackContactVersion").mockResolvedValueOnce(
      null,
    );
    const res = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "今天下午",
        pending_goal: "改約預約單",
      },
    });
    expect(res.outcome).toBe("rejected");
    expect(res.error_code).toBe("IDENTITY_REQUIRED");
  });

  it("seals the current durable contact revision, verification event, and parsed window into the proposal payload", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-seal",
    });
    const contactRef = await h.verify("0912345678");
    const handoffRef = await h.requestHandoff();
    const res = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window:
          "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
        pending_goal: "確認機場接送",
        replace_handoff_ref: handoffRef,
      },
    });
    expect(res.outcome).toBe("ok");
    expect(res.data.effect).toBe("schedule_callback");
    expect(String(res.data.authoritative_readback)).toContain("0912***678");
    expect(String(res.data.authoritative_readback)).toContain(
      "並取消目前專員排隊等候",
    );
    const proposal = h.getProposal(String(res.data.proposal_ref));
    expect(proposal?.resource_refs).toEqual([handoffRef]);
    expect(proposal?.payload).toMatchObject({
      contactRef,
      verificationEventRef: expect.any(String),
      contactVersion: expect.any(Number),
      maskedDestination: "0912***678",
      callbackWindow:
        "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
      replaceHandoffRef: handoffRef,
    });
  });
});

describe("VCS-CALLBACK-001 VoiceDomainToolPorts schedule_callback effect: atomic transaction & fail-closed race safety", () => {
  it("rejects before creating anything when the stored proposal payload no longer matches its sealed hash", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-hash",
    });
    const contactRef = await h.verify("0912345678");
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "確認派車",
      },
    });
    const propRef = String(prep.data.proposal_ref);
    const confirm = await h.present(propRef);
    const stored = h.getProposal(propRef)!;
    (stored.payload as Record<string, unknown>).pendingGoal = "tampered-goal";

    const res = await confirm();
    expect(res.outcome).toBe("rejected");
    expect(res.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(h.tasks).toHaveLength(0);
  });

  it("rejects without touching the handoff when the sealed payload lost its contact revision", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-lost-rev",
    });
    const contactRef = await h.verify("0912345678");
    const handoffRef = await h.requestHandoff();
    const cancelSpy = vi.spyOn(h.handoffService, "cancelHandoff");
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "確認派車",
        replace_handoff_ref: handoffRef,
      },
    });
    const propRef = String(prep.data.proposal_ref);
    const confirm = await h.present(propRef);
    const stored = h.getProposal(propRef)!;
    delete (stored.payload as Record<string, unknown>).contactVersion;

    const res = await confirm();
    expect(res.outcome).toBe("rejected");
    expect(res.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(h.tasks).toHaveLength(0);
  });

  it("persists the callback durably and never calls handoff cancellation when there is nothing to replace", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-no-replace",
    });
    const contactRef = await h.verify("0912345678");
    const cancelSpy = vi.spyOn(h.handoffService, "cancelHandoff");
    const cbSpy = vi.spyOn(h.callbacks, "createCallbackDurable");
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "確認預約",
      },
    });
    const confirm = await h.present(String(prep.data.proposal_ref));
    const res = await confirm();
    expect(res.outcome).toBe("ok");
    expect(res.data).toMatchObject({
      effect: "schedule_callback",
      replaced_handoff_ref: null,
      receipt_status: "succeeded",
    });
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(cbSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduledAt: "2026-12-09T02:00:00.000Z",
        dueAt: "2026-12-09T02:30:00.000Z",
      }),
      expect.anything(),
    );
    expect(h.tasks).toHaveLength(1);
  });

  it("rolls back the transaction when callback creation itself fails (race safety: nothing committed)", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-rollback",
    });
    const contactRef = await h.verify("0912345678");
    const handoffRef = await h.requestHandoff();
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "改約時間",
        replace_handoff_ref: handoffRef,
      },
    });
    const confirm = await h.present(String(prep.data.proposal_ref));
    const sqlLog: string[] = [];
    const origQuery = h.db.query.bind(h.db);
    h.db.query = async (sql, args) => {
      sqlLog.push(sql);
      return origQuery(sql, args);
    };
    vi.spyOn(h.callbacks, "createCallbackDurable").mockRejectedValueOnce(
      new Error("transient DB outage"),
    );

    await expect(confirm()).rejects.toThrow("transient DB outage");
    expect(sqlLog.some((s) => s.startsWith("ROLLBACK"))).toBe(true);
    expect(sqlLog.some((s) => s.startsWith("COMMIT"))).toBe(false);
    expect(h.tasks).toHaveLength(0);
  });

  it("fails closed with CAPABILITY_UNAVAILABLE when replace_handoff_ref is set but handoffService is not wired", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-no-handoff-svc",
    });
    const contactRef = await h.verify("0912345678");
    const handoffRef = await h.requestHandoff();
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "改約時間",
        replace_handoff_ref: handoffRef,
      },
    });
    const propRef = String(prep.data.proposal_ref);
    const presentRes = await h.execute({
      name: "present_confirmation",
      args: { proposal_ref: propRef },
    });
    expect(presentRes.outcome).toBe("ok");
    const confirmationId = String(presentRes.data.confirmation_id);
    const answer = await captureR03CallerEvidence(
      SID,
      confirmationId,
      (meta) =>
        h.confirmationService.markProposalReadbackCompleted({
          voiceSessionId: SID,
          confirmationId,
          ...meta,
        }),
    );
    const portsWithoutHandoffSvc = new VoiceDomainToolPorts(
      new VoiceHandoffToolPorts(h.repository, h.handoffService),
      undefined,
      undefined,
      {
        sessions: h.sessions,
        sessionRepository: h.sessionRepository,
        repository: h.repository,
        contacts: h.contacts,
        confirmation: h.confirmationService,
        drafts: {} as never,
        credential: "test",
      },
      undefined,
      undefined,
      { callbacks: h.callbacks },
    );
    const res = await portsWithoutHandoffSvc.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: propRef, decision: "confirm" },
      },
      h.ctx("exec-no-ho-svc", answer),
    );
    expect(res.outcome).toBe("rejected");
    expect(res.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(h.tasks).toHaveLength(0);
  });
});

describe("VCS-CALLBACK-001 end-to-end replacement race against the real VCS-HANDOFF-001 queue", () => {
  it("fails closed with TOO_LATE_CONNECTING and creates zero callbacks after a genuine takeover race", async () => {
    const h = await createCallbackFixture({
      claims: makeClaims(SID),
      callId: "call-cb-race-e2e",
    });
    const handoffRef = await h.requestHandoff();
    const contactRef = await h.verify("0912345678");
    const prep = await h.execute({
      name: "prepare_callback",
      args: {
        contact_ref: contactRef,
        callback_window: "2026-12-09T10:00:00+08:00",
        pending_goal: "乘客改約專員回撥",
        replace_handoff_ref: handoffRef,
      },
    });
    expect(prep.outcome).toBe("ok");
    const confirm = await h.present(String(prep.data.proposal_ref));

    // Genuine operator takeover begins before confirmation commits -> leaseEpoch rebinds to 2.
    await h.handoffService.beginTakeover({
      voiceSessionId: SID,
      handoffRef,
      agentId: "agent-lin",
      expectedLeaseEpoch: 1,
    });

    // Confirmation fails closed inside the single DB transaction without creating an orphaned callback.
    const commitRes = await confirm();
    expect(commitRes.outcome).toBe("rejected");
    expect(commitRes.error_code).toBe("TOO_LATE_CONNECTING");
    expect(h.tasks).toHaveLength(0);

    // Public handoff status remains "connecting" (never rolled back or cancelled).
    const statusRes = await h.execute({
      name: "get_handoff_status",
      args: { handoff_ref: handoffRef },
    });
    expect(statusRes.outcome).toBe("ok");
    expect(statusRes.data.status).toBe("connecting");
  });
});
