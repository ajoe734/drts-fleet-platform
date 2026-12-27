import { expect, test } from "vitest";
import { VoiceHandoffQueueService } from "../../../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import type { VoiceSessionRecord } from "../../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceHandoffService } from "../../../../../apps/api/src/modules/voice-booking/voice-handoff.service";

// The smallest form of what the isolated seat call asks the real API and database
// in api-seat.mjs (`callEnded`): the formal service decides, and only its session
// table is held in memory here.

const SESSION = "session-1";
const HANDOFF = "handoff-1";
const HUMAN_LEASE = 2;

/** A caller whom the operator has, up to the Worker's media ACK. */
async function bridged() {
  let session = {
    voiceSessionId: SESSION,
    callId: "call-1",
    resourceScopeId: "scope-1",
    dialogState: "human_controlled",
    mediaState: "active",
    controlOwner: "human",
    conversationMode: "connecting",
    leaseEpoch: HUMAN_LEASE,
    sessionVersion: 4,
  } as unknown as VoiceSessionRecord;
  const sessions = {
    findSessionById: async (id: string) =>
      id === session.voiceSessionId ? { ...session } : null,
    casUpdateSessionControl: async (
      id: string,
      version: number,
      patch: Partial<VoiceSessionRecord>,
    ) => {
      if (id !== session.voiceSessionId || version !== session.sessionVersion)
        return null;
      session = { ...session, ...patch, sessionVersion: version + 1 };
      return { ...session };
    },
  };
  const queue = new VoiceHandoffQueueService();
  await queue.enqueue({
    handoffId: HANDOFF,
    voiceSessionId: SESSION,
    callId: "call-1",
    resourceScopeId: "scope-1",
    reason: "caller_request",
  });
  const item = (patch: object) =>
    queue.mutateItemWith(HANDOFF, async (current) => ({
      result: undefined,
      next: { ...current, ...patch },
    }));
  await item({
    status: "connected",
    handoffStatus: "connected",
    assignedAgentId: "operator-1",
    bridgeAttempts: 1,
    reboundLeaseEpoch: 1,
  });
  const service = new VoiceHandoffService(
    sessions as never,
    {} as never,
    {} as never,
    queue,
  );
  return {
    acknowledge: () =>
      service.recordMediaActivationAck({
        voiceSessionId: SESSION,
        handoffRef: HANDOFF,
        expectedLeaseEpoch: HUMAN_LEASE,
        mediaAckVersion: 1,
      }),
    item,
    end(patch: Partial<VoiceSessionRecord>) {
      session = {
        ...session,
        ...patch,
        sessionVersion: session.sessionVersion + 1,
      };
    },
    state: async () => ({ session, item: await queue.getHandoffItem(HANDOFF) }),
  };
}

test("the media ACK connects the operator while the call is on", async () => {
  const call = await bridged();
  await call.acknowledge();
  const { session, item } = await call.state();
  expect(session).toMatchObject({
    dialogState: "human_controlled",
    conversationMode: "human",
    leaseEpoch: HUMAN_LEASE,
  });
  expect(item).toMatchObject({ status: "connected", mediaAckVersion: 1 });
  expect(item?.mediaAckAt).toBeTruthy();
});

// The caller's hangup keeps the owner and the lease, so neither shows that the
// operator's call is over.
const closed = {
  dialogState: "closed",
  mediaState: "ended",
} as Partial<VoiceSessionRecord>;
test.each([
  ["closed", closed],
  ["without media", { mediaState: closed.mediaState }],
])(
  "a media ACK that comes late cannot reopen a call that is %s",
  async (_, end) => {
    for (const acknowledgedBefore of [true, false]) {
      const call = await bridged();
      if (acknowledgedBefore) await call.acknowledge();
      call.end(end as Partial<VoiceSessionRecord>);
      await call.item({
        status: "caller_dropped",
        handoffStatus: "recovering",
      });
      const before = await call.state();

      await expect(call.acknowledge()).rejects.toMatchObject({
        code: "VOICE_SESSION_NOT_OWNER",
        status: 409,
      });
      expect(await call.state()).toEqual(before);
    }
  },
);
