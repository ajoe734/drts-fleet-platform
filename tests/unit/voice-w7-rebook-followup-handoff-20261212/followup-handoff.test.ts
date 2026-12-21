import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import {
  VoiceSessionRepository,
  type SessionControlPatch,
} from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import {
  readRebookFollowupOnReconnect,
  syncRebookFollowupAfterCreation,
} from "../../../apps/api/src/modules/voice-booking/rebooking/followup-transaction";
import {
  context,
  fixture,
  receipt,
  recovery,
  restartFixture,
  verified,
} from "../voice-w7-rebook-followup-transaction-20261212/fixture";

type Fixture = ReturnType<typeof fixture>;
type Context = Parameters<typeof syncRebookFollowupAfterCreation>[1];

// claimControlOwner supplies the new owner and lease. Substitute only the
// session store's versioned write and read against the same committed row.
async function transfer(f: Fixture, owner: "human" | "ai") {
  const { session } = f.state;
  const { voiceSessionId, sessionVersion, leaseEpoch } = session;
  const store = new VoiceSessionRepository(f.db);
  Object.assign(store, {
    async findSessionById(id: string) {
      return id === session.voiceSessionId ? { ...session } : null;
    },
    async casUpdateSessionControl(
      id: string,
      version: number,
      patch: SessionControlPatch,
    ) {
      if (id !== session.voiceSessionId || version !== session.sessionVersion)
        return null;
      Object.assign(session, patch, { sessionVersion: version + 1 });
      return { ...session };
    },
  });
  await new VoiceSessionService(store).claimControlOwner(
    voiceSessionId,
    sessionVersion,
    leaseEpoch,
    owner,
  );
  expect(session).toMatchObject({
    controlOwner: owner,
    leaseEpoch: leaseEpoch + 1,
    sessionVersion: sessionVersion + 1,
  });
}

const noIntake = { formalCaseAccepted: false, caseIntakeStatus: "not_created" };
const unconfirmed = "是否已登記後續追蹤仍待確認。";
const opened = "已登記後續追蹤。";
const pair = [
  [context.voiceSessionId, verified.cancellation.operationRef],
  [context.voiceSessionId, verified.creation.operationRef],
];

describe("VA-B11 rebook follow-up across ownership changes and restart", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    {
      interruption: "rollback",
      creation: receipt("creation", "failed"),
      message: "新訂單建立失敗。",
    },
    {
      interruption: "lost commit acknowledgement",
      creation: receipt("creation", "failed"),
      message: "新訂單建立失敗。",
    },
    // A draft with no durable command projects to null in mapOperationReceiptRow.
    {
      interruption: "lost reply",
      creation: null,
      message: "新訂單的建立結果待確認。",
    },
  ])(
    "recovers after $interruption without replaying either command",
    async ({ interruption, creation, message }) => {
      // Actual effect boundaries used by executeConfirmedProposalEffect. The
      // original commands and later successful retry are external to tracking.
      const cancel = vi.spyOn(
        OwnedMobilityService.prototype,
        "cancelOwnedOrder",
      );
      const create = vi.spyOn(
        OwnedMobilityService.prototype,
        "createVoiceOrder",
      );
      let f = fixture();
      f.receipts.creation = creation;
      const original = structuredClone(f.receipts);

      async function run(
        entry: "sync" | "read",
        active: Context,
        count: number,
      ) {
        const before = structuredClone(f.state);
        const start = f.log.length;
        f.hooks.receiptRead.mockClear();
        const result = await (
          entry === "sync"
            ? syncRebookFollowupAfterCreation
            : readRebookFollowupOnReconnect
        )(f.repo, active, verified);
        const log = f.log.slice(start);
        expect(cancel).toHaveBeenCalledTimes(0);
        expect(create).toHaveBeenCalledTimes(0);
        expect(f.receipts).toEqual(before.receipts);
        expect(f.state.session).toEqual(before.session);
        expect(f.events).toHaveLength(count);
        expect(f.events.slice(0, before.events.length)).toEqual(before.events);
        expect(result.progress).toMatchObject(noIntake);
        if (entry === "read") {
          expect(log).not.toContain("append");
          expect(f.state).toEqual(before);
          expect(result.progress.eventAction).toBe("none");
        }
        if (result.progress.kind === "undetermined") {
          expect(f.hooks.receiptRead).not.toHaveBeenCalled();
          expect(log).not.toContain("read");
          expect(log).not.toContain("append");
        } else {
          expect(f.hooks.receiptRead.mock.calls).toEqual(
            log.includes("ROLLBACK") ? [...pair, ...pair] : pair,
          );
          if (entry === "read") expect(log).toEqual(recovery);
          if (result.progress.eventAction === "reused")
            expect(log).not.toContain("append");
        }
        return result;
      }

      async function fenced(stale: Context, count: number) {
        for (const entry of ["sync", "read"] as const) {
          const { progress, response } = await run(entry, stale, count);
          expect(progress).toEqual({
            ...noIntake,
            kind: "undetermined",
            reason: "unverified_attempt",
            followupKey: null,
            needsFollowup: null,
            eventAction: "none",
            cancellation: null,
            creation: null,
            pendingEvent: null,
            resolvedEvent: null,
          });
          expect(response).toEqual({
            cancellation: "原訂單的取消結果待確認。",
            creation: "新訂單的建立結果待確認。",
            followup: "後續追蹤狀態待確認。",
            message:
              "原訂單的取消結果待確認。新訂單的建立結果待確認。後續追蹤狀態待確認。",
          });
        }
      }

      const rolledBack = interruption === "rollback";
      const initialCount = rolledBack ? 0 : 1;
      if (rolledBack)
        f.hooks.beforeCommit.mockRejectedValueOnce(new Error("commit failed"));
      if (interruption === "lost commit acknowledgement")
        f.hooks.afterCommit.mockRejectedValueOnce(new Error("connection lost"));
      const callback = run("sync", context, initialCount);
      if (interruption === "lost reply") {
        // Fail delivery after the transaction returns. The test observes the
        // result, but the next process receives only the committed rows.
        const delivery = callback.then(() => {
          expect(f.log).toEqual([
            "BEGIN",
            "read",
            "append",
            "COMMIT",
            "release",
          ]);
          throw new Error("reply interrupted");
        });
        await expect(delivery).rejects.toThrow("reply interrupted");
      } else {
        await callback;
        expect(f.log).toEqual([
          "BEGIN",
          "read",
          "append",
          "COMMIT",
          "ROLLBACK",
          "release",
          ...recovery,
        ]);
      }
      const first = await callback;
      expect(first.progress.followupKey).toMatch(
        /^rebook_followup_[a-f0-9]{64}$/,
      );
      const followupKey = first.progress.followupKey;
      const pending = {
        ...original,
        kind: "pending",
        needsFollowup: true,
        followupKey,
        resolvedEvent: null,
        pendingEvent: f.events[0] ?? null,
      };
      expect(first.progress).toMatchObject({
        ...pending,
        eventAction: interruption === "lost reply" ? "recorded" : "none",
      });
      expect(first.response.message).toBe(
        "原訂單已取消。" + message + (rolledBack ? unconfirmed : opened),
      );

      await transfer(f, "human");
      await fenced(context, initialCount);
      const restarted = restartFixture(f);
      expect(restarted.repo).not.toBe(f.repo);
      expect(restarted.state).toEqual(f.state);
      f = restarted;
      // The tool gateway requires AI control. Isolate the owner mismatch
      // even when the stale AI worker knows both updated counters.
      const human = { ...f.state.session };
      await fenced(
        {
          ...context,
          leaseEpoch: human.leaseEpoch,
          sessionVersion: human.sessionVersion,
        },
        initialCount,
      );
      await transfer(f, "ai");
      const current = {
        ...context,
        leaseEpoch: f.state.session.leaseEpoch,
        sessionVersion: f.state.session.sessionVersion,
        executionRef: "exec-renewed",
      };
      const staleLease = { ...current, leaseEpoch: context.leaseEpoch };
      const staleVersion = { ...current, sessionVersion: human.sessionVersion };
      await fenced(staleLease, initialCount);
      // When opening committed, force recovery from the persisted pair.
      // A rollback must instead be recoverable from the live operations.
      f.hooks.hideReceipts = !rolledBack;
      const recovered = await run("read", current, initialCount);
      f.hooks.hideReceipts = false;
      expect(recovered.progress).toMatchObject(pending);
      expect(recovered.response).toEqual(first.response);
      await fenced(staleVersion, initialCount);

      const replay = await run("sync", current, 1);
      const opening = f.events[0]!;
      expect(opening).toMatchObject({
        eventType: "rebook_followup_pending",
        causationRef: rolledBack ? current.executionRef : context.executionRef,
        operationRef: verified.creation.operationRef,
        publicProjection: {
          ...original,
          ...noIntake,
          followupKey,
          followupStatus: "pending",
        },
      });
      expect(replay.progress).toMatchObject({
        ...pending,
        pendingEvent: opening,
        eventAction: rolledBack ? "recorded" : "reused",
      });
      expect(replay.response.message).toBe("原訂單已取消。" + message + opened);

      // The first durable command can replace an intent-only failure at
      // version 1. Confirmation also advances the current session version.
      f.receipts.creation = {
        ...receipt("creation", "succeeded"),
        actionKey: "brand-1:call-1:create-1:create_owned_order",
      };
      const successful = structuredClone(f.receipts);
      f.state.session.sessionVersion++;
      const retry = {
        ...current,
        sessionVersion: f.state.session.sessionVersion,
        executionRef: "exec-retry",
      };
      await fenced(current, 1);
      await fenced({ ...retry, leaseEpoch: context.leaseEpoch }, 1);
      const latest = {
        ...successful,
        kind: "resolved",
        needsFollowup: false,
        followupKey,
        pendingEvent: opening,
      };
      const interim = await run("read", retry, 1);
      expect(interim.progress).toMatchObject({
        ...latest,
        resolvedEvent: null,
      });
      expect(interim.response.message).toBe(
        "原訂單已取消。新訂單已建立。已有追蹤紀錄，是否完成追蹤仍待確認。",
      );
      const resolved = await run("sync", retry, 2);
      const closing = f.events[1]!;
      expect(closing).toMatchObject({
        eventType: "rebook_followup_resolved",
        operationRef: verified.creation.operationRef,
        causationRef: opening.eventRef,
        publicProjection: {
          ...successful,
          ...noIntake,
          followupKey,
          followupStatus: "resolved",
          resolvedFromEventRef: opening.eventRef,
        },
      });
      expect(closing.eventRef).not.toBe(opening.eventRef);
      const final = { ...latest, resolvedEvent: closing };
      expect(resolved.progress).toMatchObject({
        ...final,
        eventAction: "recorded",
      });
      expect(resolved.response.message).toBe(
        "原訂單已取消。新訂單已建立。後續追蹤已完成。",
      );
      f = restartFixture(f);
      await fenced(context, 2);
      await fenced(current, 2);
      f.hooks.hideReceipts = true;
      for (const entry of ["read", "sync", "sync", "read"] as const) {
        const duplicate = await run(entry, retry, 2);
        expect(duplicate.progress).toMatchObject({
          ...final,
          eventAction: entry === "sync" ? "reused" : "none",
        });
        expect(duplicate.response).toEqual(resolved.response);
      }
    },
  );
});
