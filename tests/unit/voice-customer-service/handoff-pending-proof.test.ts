import { describe, expect, it, vi } from "vitest";

import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import type { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

const voiceSessionId = "00000000-0000-4000-8000-000000000001";

describe("waiting handoff confirmation fencing", () => {
  it("leaves the confirmation and queue untouched when the session CAS loses", async () => {
    const session = {
      voice_session_id: voiceSessionId,
      control_owner: "ai",
      dialog_state: "committing",
      lease_epoch: 1,
      session_version: 7,
      created_at: "2026-12-12T00:00:00Z",
      updated_at: "2026-12-12T00:00:00Z",
    };
    // The initial read succeeds. Only the CAS sees the concurrently advanced
    // version. The stub implements the DB boundary for the real repository.
    const read = vi.fn(async (sql: string) => {
      if (sql.includes("SELECT * FROM voice.session")) {
        return { rows: [session] };
      }
      return { rows: [] };
    });
    const query = vi.fn<(sql: string) => Promise<{ rows: unknown[] }>>(
      async () => ({ rows: [] }),
    );
    const release = vi.fn();
    const repository = new VoiceSessionRepository({
      isEnabled: () => true,
      query: read,
      connect: async () => ({ query, release }),
    } as unknown as DatabaseService);
    const queue = new VoiceHandoffQueueService();
    const service = new VoiceHandoffService(
      repository,
      {} as VoiceSessionService,
      {} as VoiceBookingRepository,
      queue,
    );

    await expect(
      service.enqueueWaitingHandoff({
        voiceSessionId,
        expectedLeaseEpoch: 1,
        initiatedBy: "customer_request",
        customerGoal: "詢問建單進度",
        reasonSummary: "要求真人協助",
      }),
    ).rejects.toMatchObject({ code: "VOICE_DRAFT_STALE" });

    expect(read.mock.calls.map(([sql]) => sql)).toEqual([
      expect.stringMatching(/SELECT \* FROM voice.session/),
    ]);
    expect(query.mock.calls.map(([sql]) => sql.trim())).toEqual([
      "BEGIN",
      expect.stringMatching(/^UPDATE voice.session SET/),
      "COMMIT",
    ]);
    expect(release).toHaveBeenCalledOnce();
    expect(await queue.findActiveForSession(voiceSessionId)).toBeNull();
  });
  it("rolls back the session CAS and does not enqueue if ticket invalidation fails", async () => {
    const session = {
      voice_session_id: voiceSessionId,
      control_owner: "ai",
      dialog_state: "committing",
      lease_epoch: 1,
      session_version: 7,
      created_at: "2026-12-12T00:00:00Z",
      updated_at: "2026-12-12T00:00:00Z",
    };
    const events: string[] = [];
    const repository = new VoiceSessionRepository({
      isEnabled: () => true,
      query: async (sql: string) => {
        if (!sql.includes("SELECT * FROM voice.session"))
          throw new Error("write escaped transaction");
        return { rows: [session] };
      },
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes("UPDATE voice.session")) {
            events.push("session CAS");
            return {
              rows: [
                {
                  ...session,
                  session_version: 8,
                  dialog_state: "handoff_wait",
                },
              ],
            };
          }
          if (sql.includes("voice.booking_command_proof")) {
            events.push("proof");
            return { rows: [] };
          }
          if (sql.includes("UPDATE voice.confirmation")) {
            events.push("invalidate");
            throw new Error("injected invalidation failure");
          }
          events.push(sql.trim());
          return { rows: [] };
        },
        release: () => events.push("release"),
      }),
    } as unknown as DatabaseService);
    const queue = new VoiceHandoffQueueService();
    const service = new VoiceHandoffService(
      repository,
      {} as VoiceSessionService,
      {} as VoiceBookingRepository,
      queue,
    );
    await expect(
      service.enqueueWaitingHandoff({
        voiceSessionId,
        expectedLeaseEpoch: 1,
        initiatedBy: "customer_request",
        customerGoal: "查詢已受理的叫車",
        reasonSummary: "要求真人協助",
      }),
    ).rejects.toThrow("injected invalidation failure");
    expect(events).toEqual([
      "BEGIN",
      "session CAS",
      "proof",
      "invalidate",
      "ROLLBACK",
      "release",
    ]);
    expect(await queue.findActiveForSession(voiceSessionId)).toBeNull();
  });
});
