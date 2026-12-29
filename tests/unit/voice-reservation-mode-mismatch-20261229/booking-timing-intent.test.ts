import { describe, expect, it } from "vitest";
import type { VoiceAgentToolCall } from "@drts/contracts";
import {
  BookingTimingIntentTracker,
  CLARIFICATION_ESCALATION_THRESHOLD,
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  TIMING_MODE_MISMATCH_ESCALATION_ACTION,
  hasFutureTimingClue,
  isExplicitImmediateUnlock,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";

const ON_DEMAND_CALL: VoiceAgentToolCall = {
  name: "prepare_booking",
  args: {
    pickup_location_ref: "loc_pickup_verified",
    dropoff_location_ref: "loc_dropoff_verified",
    timing: { mode: "on_demand" },
    passenger_count: 1,
  },
};

const SCHEDULED_CALL: VoiceAgentToolCall = {
  name: "prepare_booking",
  args: {
    pickup_location_ref: "loc_pickup_verified",
    dropoff_location_ref: "loc_dropoff_verified",
    timing: {
      mode: "scheduled",
      pickup_at: "2026-12-30T06:30:00+08:00",
      time_zone: "Asia/Taipei",
    },
    passenger_count: 1,
  },
};

const CHANGE_CALL: VoiceAgentToolCall = {
  name: "prepare_booking_change",
  args: {
    booking_ref: "bkg_1",
    changes: { timing: { mode: "on_demand" } },
  },
};

const CANCEL_CALL: VoiceAgentToolCall = {
  name: "prepare_booking_cancellation",
  args: {
    booking_ref: "bkg_1",
    reason: "行程取消",
  },
};

const HANDOFF_CALL: VoiceAgentToolCall = {
  name: "request_handoff",
  args: {
    initiated_by: "customer_request",
    reason_summary: "timing_clarification_unresolved",
    customer_goal: "確認出發時間",
  },
};

const LIST_CALL: VoiceAgentToolCall = {
  name: "list_bookings",
  args: {},
};

const CLUE_SENTENCES = [
  // R1 fixed-list & core reservation phrases
  "我要預約明天早上六點半的一般計程車",
  "幫我預訂一台車",
  "明天",
  "後天早上出發",
  "下星期一早上八點",
  "12月30日要搭車",
  "2026-12-30 06:30",
  "6:30 am",
  "幾分鐘後來接我",
  "幾小時後來接我",
  "幾個鐘頭後出發",
  "今晚八點叫車",
  "早上八點",
  "明天早上",
  "in 15 minutes",
  "in an hour",
  "in 3 days",
  "in a week",
  "我要预约明天早上六点半",
  "半个钟头后来接我",
  // Round 1 reopen sentences
  "請問可以幫我預約明天早上六點半的車嗎",
  "我要預約明天早上六點半，不要馬上出發",
  "不是明天是後天早上六點半",
  "請十分鐘後來接我",
  // Round 2 reopen sentences
  "我要預約明天早上六點半，不是要馬上出發",
  "明天早上六點半，不要現在馬上出發",
  "請問可以預約司機明天早上六點半來接我嗎",
  "請三天後來接我",
  "半個鐘頭後來接我",
  // Round 3 reopen sentences
  "我要預約明天早上六點半從我現在的位置上車",
  "我要預約明天早上六點半，不是要你馬上派車",
  "我要預約明天早上六點半，不是七點半",
  "不是預約明天是後天早上六點半",
  "幫我看看能不能預約明天早上六點半",
  "我想預約明天早上六點半的車請問在哪裡等",
  "再等十分鐘來接我",
  "晚點再來接我",
  "晚一點再來接我",
  "稍後再來接我",
  // Deliberate conservative false positives (R1: no POI / existing-booking analysis)
  "我想查我明天的預約單",
  "我在七點半便利商店要叫車",
  "我在七點半星光小築要叫車",
  "不要預約",
  "不要預約明天早上六點半",
] as const;

const NON_CLUE_NEUTRAL_PHRASES = [
  "從台北車站到松山機場",
  "我已經等了十分鐘",
  "請司機快一點",
  "我在信義路四段100號",
  "從我現在的位置上車",
  "對",
  "好",
  "",
  "   ",
  "...",
] as const;

const EXPLICIT_IMMEDIATE_UNLOCKS = [
  "現在就",
  "現在就要",
  "現在要",
  "現在出發",
  "現在叫車",
  "現在派車",
  "現在來",
  "現在走",
  "現在就要出發",
  "就是現在",
  "馬上",
  "立刻",
  "立即",
  "即時",
  "盡快",
  "尽快",
  "现在就要",
  "马上",
  "現在",
  "現在。",
  // Sole R3 negation exception: 不要/不用/不是預約 + explicit immediate
  "不要預約，現在就要",
  "不用預約，馬上派車",
  "不是預約，現在就要出發",
] as const;

const NON_UNLOCK_FOLLOWUPS = [
  "從我現在的位置上車",
  "不是要你馬上派車",
  "我不要你現在派車",
  "現在不行",
  "不是現在",
  "不要現在",
  "別馬上",
  "沒要現在",
  "勿現在",
  "非即時",
  "不要預約",
  "不要預約，不是現在",
  "不要預約，現在不行",
  "不要預約明天早上六點半，現在就要",
  "明天不要預約，現在就要",
  "不是預約明天是後天早上六點半",
  "馬上幫我預約明天早上六點半",
  "現在就要，我在七點半星光小築",
  "現在就要，我在七點半便利商店",
  "對",
  "好",
  "從台北車站上車",
  "的一般計程車",
  "才要出發",
  "",
  "   ",
  "，。",
] as const;

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: R1-R4 pure helpers", () => {
  it("detects every R1 clue and Round 1-3 counterexample sentence", () => {
    for (const sentence of CLUE_SENTENCES) {
      expect(hasFutureTimingClue(sentence), sentence).toBe(true);
    }
  });

  it("does not trigger on neutral phrases without future clues", () => {
    for (const phrase of NON_CLUE_NEUTRAL_PHRASES) {
      expect(hasFutureTimingClue(phrase), phrase).toBe(false);
    }
  });

  it("allows every R3 explicit immediate unlock and the sole negated-reservation exception", () => {
    for (const phrase of EXPLICIT_IMMEDIATE_UNLOCKS) {
      expect(isExplicitImmediateUnlock(phrase), phrase).toBe(true);
    }
  });

  it("rejects negated, location, neutral, and clue-bearing non-unlock phrases", () => {
    for (const phrase of NON_UNLOCK_FOLLOWUPS) {
      expect(isExplicitImmediateUnlock(phrase), phrase).toBe(false);
    }
  });
});

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: BookingTimingIntentTracker (R1-R4)", () => {
  it("does not intervene when no clue has appeared", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("從台北車站到松山機場");
    expect(tracker.getSnapshot()).toEqual({
      needsClarification: false,
      clarificationCount: 0,
      escalationRequired: false,
    });
    expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL)).toBe(false);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();
  });

  it("locks on every clue sentence and blocks retries, reconnects, and neutral follow-ups", () => {
    for (const sentence of CLUE_SENTENCES) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(sentence);
      expect(tracker.wouldBlockToolCall(ON_DEMAND_CALL), sentence).toBe(true);

      const first = tracker.checkToolCall(ON_DEMAND_CALL, "c1");
      expect(first, sentence).toMatchObject({
        tool: "prepare_booking",
        outcome: "needs_input",
        retryable: true,
        data: {
          clarification_required: true,
          reason: "timing_mode_mismatch",
          requested_mode: "on_demand",
          expected_mode: "scheduled",
          clarification_count: 1,
          escalation_recommended: false,
          action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
        },
      });

      // Consecutive retry without model audio stays blocked and does not increment count.
      const second = tracker.checkToolCall(ON_DEMAND_CALL, "c2");
      expect(second?.data.clarification_count, sentence).toBe(1);

      // Connection reset keeps lock and count.
      tracker.noteConnectionReset();
      const third = tracker.checkToolCall(ON_DEMAND_CALL, "c3");
      expect(third?.outcome, sentence).toBe("needs_input");
      expect(third?.data.clarification_count, sentence).toBe(1);

      // Neutral follow-up never unlocks.
      tracker.recordUtterance("對，從台北車站上車");
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c4")?.outcome).toBe(
        "needs_input",
      );
    }
  });

  it("recomputes explicit immediate unlock over the full accumulated utterance", () => {
    // Chunk 1 "現在" alone would unlock, but chunk 2 "不行" must restore the lock.
    const negated = new BookingTimingIntentTracker();
    negated.recordUtterance("明天早上六點半");
    negated.recordChunk("現在", false);
    negated.recordChunk("不行", true);
    expect(negated.checkToolCall(ON_DEMAND_CALL, "c_neg")?.outcome).toBe(
      "needs_input",
    );

    // Chunked "我不要你" + "現在派車" stays locked.
    const pronounNegated = new BookingTimingIntentTracker();
    pronounNegated.recordUtterance("我要預約明天早上六點半");
    pronounNegated.recordChunk("我不要你", false);
    pronounNegated.recordChunk("現在派車", true);
    expect(pronounNegated.checkToolCall(ON_DEMAND_CALL, "c_pro")?.outcome).toBe(
      "needs_input",
    );

    // Chunked "不要" + "預約，現在就要" unlocks via the sole exception.
    const exception = new BookingTimingIntentTracker();
    exception.recordUtterance("明天早上六點半");
    exception.recordChunk("不要", false);
    exception.recordChunk("預約，現在就要", true);
    expect(exception.checkToolCall(ON_DEMAND_CALL, "c_exc")).toBeNull();

    // Chunked "馬上" + "預約明天早上六點半" locks on the full utterance.
    const immediateThenClue = new BookingTimingIntentTracker();
    immediateThenClue.recordChunk("馬上", false);
    immediateThenClue.recordChunk("預約明天早上六點半", true);
    expect(
      immediateThenClue.checkToolCall(ON_DEMAND_CALL, "c_clue")?.outcome,
    ).toBe("needs_input");

    // Fresh call: "不要預約" + "，現在就要" allows.
    const freshException = new BookingTimingIntentTracker();
    freshException.recordChunk("不要預約", false);
    freshException.recordChunk("，現在就要", true);
    expect(freshException.checkToolCall(ON_DEMAND_CALL, "c_fresh")).toBeNull();
  });

  it("re-locks when a new clue appears after unlocking", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("明天早上六點半");
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    tracker.recordUtterance("現在就要出發");
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    tracker.recordUtterance("算了，改後天早上八點");
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
  });

  it("counts R4 clarifications only after model audio and escalates on the 3rd turn without unlocking", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("我要預約明天早上六點半");

    // Clarification 1 (+ consecutive retry without model audio)
    const r1 = tracker.checkToolCall(ON_DEMAND_CALL, "c1");
    expect(r1?.data).toMatchObject({
      clarification_count: 1,
      escalation_recommended: false,
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    });
    const r1Retry = tracker.checkToolCall(ON_DEMAND_CALL, "c1b");
    expect(r1Retry?.data).toMatchObject({
      clarification_count: 1,
      escalation_recommended: false,
    });

    // Clarification 2 after model audio
    tracker.noteModelAudio();
    const r2 = tracker.checkToolCall(ON_DEMAND_CALL, "c2");
    expect(r2?.data).toMatchObject({
      clarification_count: 2,
      escalation_recommended: false,
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    });

    // Clarification 3 after model audio -> escalation guidance
    tracker.noteModelAudio();
    const r3 = tracker.checkToolCall(ON_DEMAND_CALL, "c3");
    expect(r3).toMatchObject({
      tool: "prepare_booking",
      outcome: "needs_input",
      retryable: true,
      suggested_next_actions: ["prepare_booking", "request_handoff"],
      data: {
        clarification_count: CLARIFICATION_ESCALATION_THRESHOLD,
        escalation_recommended: true,
        action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
      },
    });
    expect(tracker.getSnapshot().escalationRequired).toBe(true);

    // Retry without audio keeps count=3 and escalated
    const r3Retry = tracker.checkToolCall(ON_DEMAND_CALL, "c3b");
    expect(r3Retry?.data).toMatchObject({
      clarification_count: 3,
      escalation_recommended: true,
    });

    // 4th turn after model audio keeps blocking and remains escalated
    tracker.noteModelAudio();
    const r4 = tracker.checkToolCall(ON_DEMAND_CALL, "c4");
    expect(r4?.data).toMatchObject({
      clarification_count: 4,
      escalation_recommended: true,
      action_required: TIMING_MODE_MISMATCH_ESCALATION_ACTION,
    });

    // Explicit immediate still unlocks even after escalation
    tracker.recordUtterance("現在就要");
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c5")).toBeNull();
  });

  it("never blocks scheduled, change, cancel, handoff, or read tools and does not clear lock", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("我要預約明天早上六點半");

    for (const allowed of [
      SCHEDULED_CALL,
      CHANGE_CALL,
      CANCEL_CALL,
      HANDOFF_CALL,
      LIST_CALL,
    ]) {
      expect(tracker.wouldBlockToolCall(allowed), allowed.name).toBe(false);
      expect(tracker.checkToolCall(allowed, `c_${allowed.name}`)).toBeNull();
    }

    // Lock remains active until explicit immediate unlock.
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c_after")?.outcome).toBe(
      "needs_input",
    );
  });

  it("keeps snapshots and responses strictly non-PII and clears everything on reset", () => {
    const secretPhone = "0912345678";
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance(`電話 ${secretPhone} 我要預約明天早上六點半`);
    const snapshot = JSON.stringify(tracker.getSnapshot());
    const resp = JSON.stringify(tracker.checkToolCall(ON_DEMAND_CALL, "c1"));
    expect(snapshot).not.toContain(secretPhone);
    expect(snapshot).not.toContain("明天早上六點半");
    expect(resp).not.toContain(secretPhone);
    expect(resp).not.toContain("明天早上六點半");

    tracker.reset();
    expect(tracker.getSnapshot()).toEqual({
      needsClarification: false,
      clarificationCount: 0,
      escalationRequired: false,
    });
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
  });
});
