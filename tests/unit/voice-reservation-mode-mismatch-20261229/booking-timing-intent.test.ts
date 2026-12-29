import { describe, expect, it } from "vitest";
import {
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
  type VoiceAgentToolCall,
} from "@drts/contracts";
import {
  BookingTimingIntentTracker,
  CLARIFICATION_ESCALATION_THRESHOLD,
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  TIMING_MODE_MISMATCH_ESCALATION_ACTION,
  hasFutureTimingClue,
  isExplicitImmediateUnlock,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import {
  buildMainDialogueSystemInstructions,
  formatTaipeiCurrentTimeContext,
} from "../../../apps/voice-media-worker/src/providers/native-voice/current-time-context";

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
  "不要預訂，現在就要",
  "不要預定，現在就要",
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

      // Unfinished neutral chunk and follow-up keep lock and count intact.
      tracker.recordChunk("對，", false);
      const third = tracker.checkToolCall(ON_DEMAND_CALL, "c3");
      expect(third?.outcome, sentence).toBe("needs_input");
      expect(third?.data.clarification_count, sentence).toBe(1);

      // Neutral follow-up never unlocks.
      tracker.recordUtterance("從台北車站上車");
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

  it("does not unlock on unfinished immediate chunks until finished=true (Finding 2)", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("明天");
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    tracker.recordChunk("現在", false);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    tracker.recordChunk("不行", true);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );

    // Controls: finished empty / punctuation tail finalizes pending "現在"
    const emptyTail = new BookingTimingIntentTracker();
    emptyTail.recordUtterance("明天");
    emptyTail.recordChunk("現在", false);
    expect(emptyTail.checkToolCall(ON_DEMAND_CALL, "e1")?.outcome).toBe(
      "needs_input",
    );
    emptyTail.recordChunk("", true);
    expect(emptyTail.checkToolCall(ON_DEMAND_CALL, "e2")).toBeNull();

    const punctTail = new BookingTimingIntentTracker();
    punctTail.recordUtterance("明天");
    punctTail.recordChunk("現在", false);
    expect(punctTail.checkToolCall(ON_DEMAND_CALL, "p1")?.outcome).toBe(
      "needs_input",
    );
    punctTail.recordChunk("。", true);
    expect(punctTail.checkToolCall(ON_DEMAND_CALL, "p2")).toBeNull();

    // Controls: completed single-chunk immediate & chunked sole exception
    for (const phrase of ["現在", "現在就要"]) {
      const done = new BookingTimingIntentTracker();
      done.recordUtterance("明天");
      done.recordChunk(phrase, true);
      expect(done.checkToolCall(ON_DEMAND_CALL, "d1"), phrase).toBeNull();
    }

    const exc = new BookingTimingIntentTracker();
    exc.recordUtterance("明天");
    exc.recordChunk("不要預約", false);
    expect(exc.checkToolCall(ON_DEMAND_CALL, "x1")?.outcome).toBe(
      "needs_input",
    );
    exc.recordChunk("，現在就要", true);
    expect(exc.checkToolCall(ON_DEMAND_CALL, "x2")).toBeNull();
  });

  it("orders decisive utterances by utteranceSeq when transcripts arrive out of order (Finding 3)", () => {
    // Forward stale immediate: u2="明天" arrives before u1="現在就要"
    const staleImmediate = new BookingTimingIntentTracker();
    staleImmediate.recordUtterance("明天", 2);
    staleImmediate.recordUtterance("現在就要", 1);
    expect(staleImmediate.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Reverse late older clue: u2="現在就要出發" arrives before u1="明天"
    const lateOlderClue = new BookingTimingIntentTracker();
    lateOlderClue.recordUtterance("現在就要出發", 2);
    lateOlderClue.recordUtterance("明天", 1);
    expect(lateOlderClue.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Newer clue after reverse unlock re-locks
    lateOlderClue.recordUtterance("改後天早上八點", 3);
    expect(lateOlderClue.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );

    // Neutral out-of-order: u2="從台北車站上車" arrives before u1="明天"
    const neutralOoo = new BookingTimingIntentTracker();
    neutralOoo.recordUtterance("從台北車站上車", 2);
    neutralOoo.recordUtterance("明天", 1);
    expect(neutralOoo.checkToolCall(ON_DEMAND_CALL, "c4")?.outcome).toBe(
      "needs_input",
    );
  });

  it("preserves punctuation-separated clue chunks and evaluates text beyond 500 chars (Finding 4)", () => {
    const timeSplit = new BookingTimingIntentTracker();
    timeSplit.recordChunk("6", false);
    timeSplit.recordChunk(":", false);
    timeSplit.recordChunk("30 am", true);
    expect(timeSplit.checkToolCall(ON_DEMAND_CALL, "t1")?.outcome).toBe(
      "needs_input",
    );

    const dateSplit = new BookingTimingIntentTracker();
    dateSplit.recordChunk("2026", false);
    dateSplit.recordChunk("-", false);
    dateSplit.recordChunk("12", false);
    dateSplit.recordChunk("-", false);
    dateSplit.recordChunk("30", true);
    expect(dateSplit.checkToolCall(ON_DEMAND_CALL, "d1")?.outcome).toBe(
      "needs_input",
    );

    for (const prefixLen of [499, 4500]) {
      const clueUtterance = new BookingTimingIntentTracker();
      clueUtterance.recordUtterance(`${"好".repeat(prefixLen)}明天`);
      expect(
        clueUtterance.checkToolCall(ON_DEMAND_CALL, `lu_${prefixLen}`)?.outcome,
        `recordUtterance prefix=${prefixLen}`,
      ).toBe("needs_input");

      const clueChunk = new BookingTimingIntentTracker();
      clueChunk.recordChunk(`${"好".repeat(prefixLen)}明天`, true);
      expect(
        clueChunk.checkToolCall(ON_DEMAND_CALL, `lc_${prefixLen}`)?.outcome,
        `recordChunk prefix=${prefixLen}`,
      ).toBe("needs_input");
    }

    for (const padLen of [500, 4500]) {
      const lateNeg = new BookingTimingIntentTracker();
      lateNeg.recordUtterance("明天");
      lateNeg.recordUtterance(`現在就要${"好".repeat(padLen)}不行`);
      expect(
        lateNeg.checkToolCall(ON_DEMAND_CALL, `ln_${padLen}`)?.outcome,
        `late negation pad=${padLen}`,
      ).toBe("needs_input");

      const lateUnlock = new BookingTimingIntentTracker();
      lateUnlock.recordUtterance("明天");
      lateUnlock.recordUtterance(`${"好".repeat(padLen)}現在就要`);
      expect(
        lateUnlock.checkToolCall(ON_DEMAND_CALL, `lk_${padLen}`),
        `late unlock pad=${padLen}`,
      ).toBeNull();
    }

    const clueThenLongUnlock = new BookingTimingIntentTracker();
    clueThenLongUnlock.recordUtterance(`明天${"好".repeat(4500)}現在就要`);
    expect(
      clueThenLongUnlock.checkToolCall(ON_DEMAND_CALL, "c_long_clue")?.outcome,
    ).toBe("needs_input");

    const excLongUnlock = new BookingTimingIntentTracker();
    excLongUnlock.recordUtterance("明天");
    excLongUnlock.recordUtterance(`不要預約${"好".repeat(4500)}現在就要`);
    expect(
      excLongUnlock.checkToolCall(ON_DEMAND_CALL, "c_long_exc"),
    ).toBeNull();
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

  it("merges same-sequence content_index parts and recomputes R1-R3 regardless of part arrival order (Codex Finding 2)", () => {
    // Split clues on same seq=1 (0->1 and 1->0)
    for (const [label, parts] of [
      [
        "明天 0->1",
        [
          [0, "明"],
          [1, "天"],
        ],
      ],
      [
        "明天 1->0",
        [
          [1, "天"],
          [0, "明"],
        ],
      ],
      [
        "預約 0->1",
        [
          [0, "預"],
          [1, "約"],
        ],
      ],
    ] as const) {
      const tracker = new BookingTimingIntentTracker();
      for (const [idx, text] of parts) {
        tracker.recordUtterance(text, 1, idx);
      }
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome, label).toBe(
        "needs_input",
      );
    }

    // Split negated immediate on same seq=2 after u1="明天" (0->1 and 1->0)
    for (const [label, parts] of [
      [
        "不是要你+馬上派車 0->1",
        [
          [0, "不是要你"],
          [1, "馬上派車"],
        ],
      ],
      [
        "不是要你+馬上派車 1->0",
        [
          [1, "馬上派車"],
          [0, "不是要你"],
        ],
      ],
      [
        "現在+不行 0->1",
        [
          [0, "現在"],
          [1, "不行"],
        ],
      ],
      [
        "現在+不行 1->0",
        [
          [1, "不行"],
          [0, "現在"],
        ],
      ],
    ] as const) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("明天", 1, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.noteModelAudio();
      for (const [idx, text] of parts) {
        tracker.recordUtterance(text, 2, idx);
      }
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome, label).toBe(
        "needs_input",
      );
    }

    // Split explicit immediate unlock on same seq=2 after u1="明天" (0->1 and 1->0)
    for (const [label, parts] of [
      [
        "現+在就要 0->1",
        [
          [0, "現"],
          [1, "在就要"],
        ],
      ],
      [
        "現+在就要 1->0",
        [
          [1, "在就要"],
          [0, "現"],
        ],
      ],
      [
        "不要+預約，現在就要 0->1",
        [
          [0, "不要"],
          [1, "預約，現在就要"],
        ],
      ],
      [
        "不要+預約，現在就要 1->0",
        [
          [1, "預約，現在就要"],
          [0, "不要"],
        ],
      ],
    ] as const) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("明天", 1, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.noteModelAudio();
      for (const [idx, text] of parts) {
        tracker.recordUtterance(text, 2, idx);
      }
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2"), label).toBeNull();
    }

    // Non-exception control: 不要 + 預訂，現在就要 stays locked
    const nonException = new BookingTimingIntentTracker();
    nonException.recordUtterance("明天", 1, 0);
    nonException.recordUtterance("不要", 2, 0);
    nonException.recordUtterance("預訂，現在就要", 2, 1);
    expect(nonException.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    // Cross-utterance controls (different seq)
    const crossClue = new BookingTimingIntentTracker();
    crossClue.recordUtterance("明", 1, 0);
    crossClue.recordUtterance("天", 2, 0);
    expect(crossClue.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    const crossUnlock = new BookingTimingIntentTracker();
    crossUnlock.recordUtterance("明天", 1, 0);
    crossUnlock.recordUtterance("不是要你", 2, 0);
    crossUnlock.recordUtterance("馬上派車", 3, 0);
    expect(crossUnlock.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
  });

  it("orders out-of-order decisive utterances beyond 50 utterances (Codex Finding 1)", () => {
    const fwd = new BookingTimingIntentTracker();
    fwd.recordUtterance("明天", 51, 0);
    fwd.recordUtterance("現在就要", 1, 0);
    expect(fwd.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    const rev = new BookingTimingIntentTracker();
    rev.recordUtterance("現在就要出發", 51, 0);
    rev.recordUtterance("明天", 1, 0);
    expect(rev.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
  });

  it("blocks unlock while content_index has a gap and recomputes when complete (Codex Finding 1)", () => {
    // Missing index 0: (1,"馬上派車") must NOT unlock before (0,"不是要你") arrives
    const missingZero = new BookingTimingIntentTracker();
    missingZero.recordUtterance("明天", 1, 0);
    expect(missingZero.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    missingZero.noteModelAudio();
    missingZero.recordUtterance("馬上派車", 2, 1);
    expect(missingZero.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    missingZero.recordUtterance("不是要你", 2, 0);
    expect(missingZero.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    missingZero.recordUtterance("現在就要", 3, 0);
    expect(missingZero.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Missing middle index 1: (0,"我") + (2,"現在派車") must NOT unlock before (1,"不要你")
    const missingMiddle = new BookingTimingIntentTracker();
    missingMiddle.recordUtterance("明天", 1, 0);
    expect(missingMiddle.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    missingMiddle.noteModelAudio();
    missingMiddle.recordUtterance("我", 2, 0);
    missingMiddle.recordUtterance("現在派車", 2, 2);
    expect(missingMiddle.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    missingMiddle.recordUtterance("不要你", 2, 1);
    expect(missingMiddle.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    missingMiddle.recordUtterance("現在就要", 3, 0);
    expect(missingMiddle.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Incomplete clue locks immediately even with missing index 0
    const partialClue = new BookingTimingIntentTracker();
    partialClue.recordUtterance("明天", 1, 1);
    expect(partialClue.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Incomplete exception unlock stays locked until index 0 arrives, then unlocks
    const partialExc = new BookingTimingIntentTracker();
    partialExc.recordUtterance("明天", 1, 0);
    expect(partialExc.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    partialExc.noteModelAudio();
    partialExc.recordUtterance("預約，現在就要", 2, 1);
    expect(partialExc.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    partialExc.recordUtterance("不要", 2, 0);
    expect(partialExc.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();

    // Adjacent arrived clue with missing index 0 still locks immediately
    const adjacentClue = new BookingTimingIntentTracker();
    adjacentClue.recordUtterance("明", 1, 1);
    adjacentClue.recordUtterance("天", 1, 2);
    expect(adjacentClue.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Non-adjacent fragments do not fuse across missing middle index 1
    const nonAdjacent = new BookingTimingIntentTracker();
    nonAdjacent.recordUtterance("明", 1, 0);
    nonAdjacent.recordUtterance("天", 1, 2);
    expect(nonAdjacent.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Complete single-part "現在" after clue still unlocks
    const singleNow = new BookingTimingIntentTracker();
    singleNow.recordUtterance("明天", 1, 0);
    expect(singleNow.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    singleNow.noteModelAudio();
    singleNow.recordUtterance("現在", 2, 0);
    expect(singleNow.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Middle gap positive: (0,"我") + (2,"馬上出發") stays locked until (1,"真的") arrives
    const middlePositive = new BookingTimingIntentTracker();
    middlePositive.recordUtterance("明天", 1, 0);
    expect(middlePositive.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    middlePositive.noteModelAudio();
    middlePositive.recordUtterance("我", 2, 0);
    middlePositive.recordUtterance("馬上出發", 2, 2);
    expect(middlePositive.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    middlePositive.recordUtterance("真的", 2, 1);
    expect(middlePositive.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();
  });

  it("reorders decisive utterances via updateUtteranceOrders and clears custom order on reset (Codex 60f5ce8c82 Finding 2)", () => {
    const tracker = new BookingTimingIntentTracker();
    // Arrival seq assigned u2=1 ("明天"), u1=2 ("現在就要") -> unlocked initially
    tracker.recordUtterance("明天", 1, 0);
    tracker.recordUtterance("現在就要", 2, 0);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c0")).toBeNull();

    // Correcting order flips lock state immediately (u1->1, u2->2)
    tracker.updateUtteranceOrders([
      [2, 1],
      [1, 2],
    ]);
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Late sole clue still locks
    const sole = new BookingTimingIntentTracker();
    sole.recordUtterance("從台北車站上車", 1, 0);
    sole.recordUtterance("明天", 2, 0);
    sole.updateUtteranceOrders([
      [2, 1],
      [1, 2],
    ]);
    expect(sole.checkToolCall(ON_DEMAND_CALL, "c_sole")?.outcome).toBe(
      "needs_input",
    );

    // Higher-order unlock clears (including untagged utterance colliding check)
    tracker.updateUtteranceOrders([[1, 10]]);
    tracker.recordUtterance("現在就要");
    expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Reset clears custom order
    const resetTracker = new BookingTimingIntentTracker();
    resetTracker.recordUtterance("明天", 1, 0);
    resetTracker.recordUtterance("現在就要", 2, 0);
    resetTracker.updateUtteranceOrders([
      [2, 1],
      [1, 2],
    ]);
    expect(resetTracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    resetTracker.reset();
    resetTracker.recordUtterance("明天", 1, 0);
    resetTracker.recordUtterance("現在就要", 2, 0);
    expect(resetTracker.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();
  });

  it("keeps clarification when same-epoch utterance position is unknown and respects epochs (Codex 300ecb987f Finding 1)", () => {
    // Unpositioned clue in same epoch keeps lock even if unlock has a higher rank
    const unposClue = new BookingTimingIntentTracker();
    unposClue.recordUtterance("現在就要", 1, 0, { epoch: 1, positioned: true });
    unposClue.recordUtterance("明天", 2, 0, { epoch: 1, positioned: false });
    unposClue.updateUtteranceOrders([[1, 1]], 1);
    expect(unposClue.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    // Adding an unrelated timed utterance u3 must NOT let u1 jump past unpositioned u2
    unposClue.updateUtteranceOrders(
      [
        [3, 1],
        [1, 2],
      ],
      1,
    );
    expect(unposClue.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    // Once u2 is positioned newer than u1, still locked
    unposClue.updateUtteranceOrders(
      [
        [3, 1],
        [1, 2],
        [2, 3],
      ],
      1,
    );
    expect(unposClue.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    // Once u2 is positioned older than u1, unlocked
    unposClue.updateUtteranceOrders(
      [
        [2, 1],
        [3, 2],
        [1, 3],
      ],
      1,
    );
    expect(unposClue.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Unpositioned unlock in same epoch does not unlock positioned clue until proven newer
    const unposUnlock = new BookingTimingIntentTracker();
    unposUnlock.recordUtterance("明天", 1, 0, { epoch: 1, positioned: true });
    unposUnlock.updateUtteranceOrders([[1, 1]], 1);
    unposUnlock.recordUtterance("現在就要", 2, 0, {
      epoch: 1,
      positioned: false,
    });
    expect(unposUnlock.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    unposUnlock.updateUtteranceOrders(
      [
        [2, 1],
        [1, 2],
      ],
      1,
    );
    expect(unposUnlock.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    unposUnlock.updateUtteranceOrders(
      [
        [1, 1],
        [2, 2],
      ],
      1,
    );
    expect(unposUnlock.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();

    // Newer epoch unlocks prior-epoch unpositioned clue
    const nextEpoch = new BookingTimingIntentTracker();
    nextEpoch.recordUtterance("明天", 1, 0, { epoch: 1, positioned: false });
    expect(nextEpoch.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    nextEpoch.recordUtterance("現在就要", 2, 0, { epoch: 2, positioned: true });
    nextEpoch.updateUtteranceOrders([[2, 1]], 2);
    expect(nextEpoch.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Reset clears epoch and unpositioned tracking
    nextEpoch.reset();
    nextEpoch.recordUtterance("明天", 1, 0);
    nextEpoch.recordUtterance("現在就要", 2, 0);
    expect(nextEpoch.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();
  });

  it("blocks unlock on failed content_index parts until completed and clears on reset (Codex 300ecb987f Finding 2)", () => {
    // Failed before completed -> blocked; completed "不行" -> stays blocked
    const failFirst = new BookingTimingIntentTracker();
    failFirst.recordUtterance("明天", 1, 0);
    expect(failFirst.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    failFirst.noteModelAudio();
    failFirst.recordUtterancePartFailure(2, 1);
    failFirst.recordUtterance("現在", 2, 0);
    expect(failFirst.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    failFirst.recordUtterance("不行", 2, 1);
    expect(failFirst.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );

    // Completed before failed -> blocked; completed "就要" -> unlocks
    const completeFirst = new BookingTimingIntentTracker();
    completeFirst.recordUtterance("明天", 1, 0);
    expect(completeFirst.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    completeFirst.noteModelAudio();
    completeFirst.recordUtterance("現在", 2, 0);
    completeFirst.recordUtterancePartFailure(2, 1);
    expect(completeFirst.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    completeFirst.recordUtterance("就要", 2, 1);
    expect(completeFirst.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();

    // No-clue failure does not intervene
    const noClue = new BookingTimingIntentTracker();
    noClue.recordUtterancePartFailure(1, 0);
    expect(noClue.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Failure on another seq does not block complete unlock
    const otherSeq = new BookingTimingIntentTracker();
    otherSeq.recordUtterance("明天", 1, 0);
    otherSeq.recordUtterancePartFailure(2, 1);
    otherSeq.recordUtterance("現在就要", 3, 0);
    expect(otherSeq.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Arrived clue + failed tail still locks immediately
    const clueFail = new BookingTimingIntentTracker();
    clueFail.recordUtterance("明天", 1, 0);
    clueFail.recordUtterancePartFailure(1, 1);
    expect(clueFail.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Late failed event for an already-completed part index is ignored
    const alreadyDone = new BookingTimingIntentTracker();
    alreadyDone.recordUtterance("明天", 1, 0);
    alreadyDone.recordUtterance("現在就要", 2, 0);
    alreadyDone.recordUtterancePartFailure(2, 0);
    expect(alreadyDone.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Reset clears failed parts
    const resetTracker = new BookingTimingIntentTracker();
    resetTracker.recordUtterance("明天", 1, 0);
    resetTracker.recordUtterance("現在", 2, 0);
    resetTracker.recordUtterancePartFailure(2, 1);
    expect(resetTracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    resetTracker.reset();
    resetTracker.recordUtterance("明天", 1, 0);
    resetTracker.recordUtterance("現在", 2, 0);
    expect(resetTracker.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
  });

  it("retains clues and negations across conflicting same-index redeliveries (Codex f36587593a Finding 1)", () => {
    // Primary overwrite variants: neutral, empty string, immediate
    for (const [label, second] of [
      ["neutral", "從台北車站上車"],
      ["empty", ""],
      ["immediate", "現在就要"],
    ] as const) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("明天", 1, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.recordUtterance(second, 1, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.recordUtterance("現在就要", 2, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c4"), label).toBeNull();
    }

    // Both completed before c1
    const bothBefore = new BookingTimingIntentTracker();
    bothBefore.recordUtterance("明天", 1, 0);
    bothBefore.recordUtterance("從台北車站上車", 1, 0);
    expect(bothBefore.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(bothBefore.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    bothBefore.recordUtterance("現在就要", 2, 0);
    expect(bothBefore.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Split clue overwrite (replace part 1 or part 0 with "好")
    for (const [label, idx] of [
      ["overwrite part 1", 1],
      ["overwrite part 0", 0],
    ] as const) {
      const split = new BookingTimingIntentTracker();
      split.recordUtterance("明", 1, 0);
      split.recordUtterance("天", 1, 1);
      split.recordUtterance("好", 1, idx);
      expect(split.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      expect(split.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      split.recordUtterance("現在就要", 2, 0);
      expect(split.checkToolCall(ON_DEMAND_CALL, "c4"), label).toBeNull();
    }

    // Reverse late single-index clue
    for (const [label, first] of [
      ["neutral then clue", "從台北車站上車"],
      ["immediate then clue", "現在就要"],
    ] as const) {
      const revClue = new BookingTimingIntentTracker();
      revClue.recordUtterance(first, 1, 0);
      revClue.recordUtterance("明天", 1, 0);
      expect(revClue.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      expect(revClue.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      revClue.recordUtterance("現在就要", 2, 0);
      expect(revClue.checkToolCall(ON_DEMAND_CALL, "c4"), label).toBeNull();
    }

    // Reverse late split clue
    const revSplitClue = new BookingTimingIntentTracker();
    revSplitClue.recordUtterance("明", 1, 0);
    revSplitClue.recordUtterance("好", 1, 1);
    expect(revSplitClue.checkToolCall(ON_DEMAND_CALL, "c0")).toBeNull();
    revSplitClue.recordUtterance("天", 1, 1);
    expect(revSplitClue.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    revSplitClue.recordUtterance("現在就要", 2, 0);
    expect(revSplitClue.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Gap control: (0,"明") + (2,"天") + (0,"好") must NOT fuse across missing index 1
    const gapCtrl = new BookingTimingIntentTracker();
    gapCtrl.recordUtterance("明", 1, 0);
    gapCtrl.recordUtterance("天", 1, 2);
    gapCtrl.recordUtterance("好", 1, 0);
    expect(gapCtrl.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Post-clue negation overwrite on u2
    const negOverwrite = new BookingTimingIntentTracker();
    negOverwrite.recordUtterance("明天", 1, 0);
    expect(negOverwrite.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    negOverwrite.recordUtterance("不是要你馬上派車", 2, 0);
    negOverwrite.recordUtterance("馬上派車", 2, 0);
    expect(negOverwrite.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    expect(negOverwrite.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    negOverwrite.recordUtterance("現在就要", 3, 0);
    expect(negOverwrite.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Reverse negation on u2: immediate then negated immediate
    const negRev = new BookingTimingIntentTracker();
    negRev.recordUtterance("明天", 1, 0);
    negRev.recordUtterance("馬上派車", 2, 0);
    expect(negRev.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();
    negRev.recordUtterance("不是要你馬上派車", 2, 0);
    expect(negRev.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    negRev.recordUtterance("現在就要", 3, 0);
    expect(negRev.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Split negation overwrite on u2
    const splitNeg = new BookingTimingIntentTracker();
    splitNeg.recordUtterance("明天", 1, 0);
    splitNeg.recordUtterance("不是要你", 2, 0);
    splitNeg.recordUtterance("馬上派車", 2, 1);
    splitNeg.recordUtterance("好", 2, 0);
    expect(splitNeg.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    expect(splitNeg.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    splitNeg.recordUtterance("現在就要", 3, 0);
    expect(splitNeg.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Controls: identical content redeliveries stay idempotent (clue locks, unlock still unlocks)
    const dupUnlock = new BookingTimingIntentTracker();
    dupUnlock.recordUtterance("明天", 1, 0);
    dupUnlock.recordUtterance("明天", 1, 0);
    expect(dupUnlock.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    dupUnlock.recordUtterance("現在就要", 2, 0);
    dupUnlock.recordUtterance("現在就要", 2, 0);
    expect(dupUnlock.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    const dupExc = new BookingTimingIntentTracker();
    dupExc.recordUtterance("明天", 1, 0);
    dupExc.recordUtterance("不要預約，現在就要", 2, 0);
    dupExc.recordUtterance("不要預約，現在就要", 2, 0);
    expect(dupExc.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Reverse non-conflicting exception unlock must still work
    const revExc = new BookingTimingIntentTracker();
    revExc.recordUtterance("明天", 1, 0);
    revExc.recordUtterance("預約，現在就要", 2, 1);
    expect(revExc.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    revExc.recordUtterance("不要", 2, 0);
    expect(revExc.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // No-clue conflicting neutral does not intervene
    const neutralConflict = new BookingTimingIntentTracker();
    neutralConflict.recordUtterance("從台北車站上車", 1, 0);
    neutralConflict.recordUtterance("到松山機場", 1, 0);
    expect(neutralConflict.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Reset clears variant and observed-clue state
    const resetConflict = new BookingTimingIntentTracker();
    resetConflict.recordUtterance("明天", 1, 0);
    resetConflict.recordUtterance("從台北車站上車", 1, 0);
    expect(resetConflict.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    resetConflict.reset();
    resetConflict.recordUtterance("從台北車站上車", 1, 0);
    expect(resetConflict.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
  });

  it("compares speech timing on shared basis via updateUtteranceTiming (Codex f36587593a Finding 2)", () => {
    // stop(u1,1000) vs start(u2,900)+stop(u2,2000): forward stays blocked, reverse unlocks
    const fwd = new BookingTimingIntentTracker();
    fwd.recordUtterance("明天", 2, 0, {
      epoch: 1,
      speechTiming: {
        audioStartMs: 900,
        audioEndMs: 2000,
        startOrder: 1,
        stopOrder: 2,
      },
    });
    fwd.recordUtterance("現在就要", 1, 0, {
      epoch: 1,
      speechTiming: { audioEndMs: 1000, stopOrder: 1 },
    });
    expect(fwd.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    fwd.updateUtteranceTiming(
      1,
      { audioStartMs: 0, audioEndMs: 1000, startOrder: 2, stopOrder: 1 },
      1,
    );
    expect(fwd.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    const rev = new BookingTimingIntentTracker();
    rev.recordUtterance("明天", 1, 0, {
      epoch: 1,
      speechTiming: { audioEndMs: 1000, stopOrder: 1 },
    });
    rev.recordUtterance("現在就要", 2, 0, {
      epoch: 1,
      speechTiming: {
        audioStartMs: 900,
        audioEndMs: 2000,
        startOrder: 1,
        stopOrder: 2,
      },
    });
    expect(rev.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Contradictory nested overlap (u1=0..2000, u2=900..1500) stays uncertain in both directions
    const nestedFwd = new BookingTimingIntentTracker();
    nestedFwd.recordUtterance("明天", 2, 0, {
      epoch: 1,
      speechTiming: {
        audioStartMs: 900,
        audioEndMs: 1500,
        startOrder: 2,
        stopOrder: 1,
      },
    });
    nestedFwd.recordUtterance("現在就要", 1, 0, {
      epoch: 1,
      speechTiming: {
        audioStartMs: 0,
        audioEndMs: 2000,
        startOrder: 1,
        stopOrder: 2,
      },
    });
    expect(nestedFwd.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    const nestedRev = new BookingTimingIntentTracker();
    nestedRev.recordUtterance("明天", 1, 0, {
      epoch: 1,
      speechTiming: {
        audioStartMs: 0,
        audioEndMs: 2000,
        startOrder: 1,
        stopOrder: 2,
      },
    });
    nestedRev.recordUtterance("現在就要", 2, 0, {
      epoch: 1,
      speechTiming: {
        audioStartMs: 900,
        audioEndMs: 1500,
        startOrder: 2,
        stopOrder: 1,
      },
    });
    expect(nestedRev.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Equal audioStartMs=0 without shared stopOrder stays uncertain (never uses startOrder as tie-breaker)
    const eqStartNoStop = new BookingTimingIntentTracker();
    eqStartNoStop.recordUtterance("明天", 1, 0, {
      epoch: 1,
      speechTiming: { audioStartMs: 0, startOrder: 1 },
    });
    eqStartNoStop.recordUtterance("現在就要", 2, 0, {
      epoch: 1,
      speechTiming: { audioStartMs: 0, startOrder: 2 },
    });
    expect(eqStartNoStop.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Cross-epoch unlock still clears prior-epoch uncertain clue
    eqStartNoStop.recordUtterance("現在就要", 3, 0, {
      epoch: 2,
      speechTiming: {
        audioStartMs: 0,
        audioEndMs: 1000,
        startOrder: 1,
        stopOrder: 1,
      },
    });
    expect(eqStartNoStop.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Reset clears utteranceTiming
    const resetTiming = new BookingTimingIntentTracker();
    resetTiming.recordUtterance("明天", 1, 0, {
      epoch: 1,
      speechTiming: { audioStartMs: 0, startOrder: 1 },
    });
    resetTiming.recordUtterance("現在就要", 2, 0, {
      epoch: 1,
      speechTiming: { audioStartMs: 0, startOrder: 2 },
    });
    expect(resetTiming.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    resetTiming.reset();
    resetTiming.recordUtterance("明天", 1, 0);
    resetTiming.recordUtterance("現在就要", 2, 0);
    expect(resetTiming.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
  });

  it("retains observed clues across subsequent split parts and finished chunks without R3 unlock (Codex cd321196d8 Finding 1)", () => {
    // OpenAI: tr(u1,"in 15 min",0) -> c1 -> tr(u1,"u",1) -> c2 -> tr(u1,"tes",2) -> c3 -> u2 "現在就要" -> c4
    const seqSplit = new BookingTimingIntentTracker();
    seqSplit.recordUtterance("in 15 min", 1, 0);
    expect(seqSplit.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    seqSplit.recordUtterance("u", 1, 1);
    expect(seqSplit.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    seqSplit.recordUtterance("tes", 1, 2);
    expect(seqSplit.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    seqSplit.recordUtterance("現在就要", 2, 0);
    expect(seqSplit.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Split "ut" + "es", without and with model audio between calls
    for (const withAudio of [false, true]) {
      const utSplit = new BookingTimingIntentTracker();
      utSplit.recordUtterance("in 15 min", 1, 0);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome,
        `ut+es audio=${withAudio}`,
      ).toBe("needs_input");
      if (withAudio) utSplit.noteModelAudio();
      utSplit.recordUtterance("ut", 1, 1);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome,
        `ut+es audio=${withAudio}`,
      ).toBe("needs_input");
      if (withAudio) utSplit.noteModelAudio();
      utSplit.recordUtterance("es", 1, 2);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome,
        `ut+es audio=${withAudio}`,
      ).toBe("needs_input");
      utSplit.recordUtterance("現在就要", 2, 0);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c4"),
        `ut+es audio=${withAudio}`,
      ).toBeNull();
    }

    // Two parts arrive before three consecutive blocked calls, then tail arrives
    const twoFirst = new BookingTimingIntentTracker();
    twoFirst.recordUtterance("in 15 min", 1, 0);
    twoFirst.recordUtterance("u", 1, 1);
    expect(twoFirst.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(twoFirst.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    expect(twoFirst.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    twoFirst.recordUtterance("tes", 1, 2);
    expect(twoFirst.checkToolCall(ON_DEMAND_CALL, "c4")?.outcome).toBe(
      "needs_input",
    );
    twoFirst.recordUtterance("現在就要", 2, 0);
    expect(twoFirst.checkToolCall(ON_DEMAND_CALL, "c5")).toBeNull();

    // Control: one-shot "in 15 min" + "utes"
    const oneShot = new BookingTimingIntentTracker();
    oneShot.recordUtterance("in 15 min", 1, 0);
    expect(oneShot.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    oneShot.recordUtterance("utes", 1, 1);
    expect(oneShot.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    oneShot.recordUtterance("現在就要", 2, 0);
    expect(oneShot.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();

    // Same-utterance non-exception clue + immediate tail & gap-prefixed arrival
    const clueAndImmediate = new BookingTimingIntentTracker();
    clueAndImmediate.recordUtterance("in 15 min", 1, 0);
    clueAndImmediate.recordUtterance("u 現在就要", 1, 1);
    expect(clueAndImmediate.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    const gapPrefixed = new BookingTimingIntentTracker();
    gapPrefixed.recordUtterance("in 15 min", 1, 1);
    gapPrefixed.recordUtterance("u", 1, 2);
    gapPrefixed.recordUtterance("現在就要 ", 1, 0);
    expect(gapPrefixed.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Exhaustive 3-part split monotonicity across CLUE_SENTENCES
    for (const sentence of CLUE_SENTENCES) {
      const chars = Array.from(sentence);
      if (chars.length < 3) continue;
      for (let i = 1; i < chars.length - 1; i += 1) {
        for (let j = i + 1; j < chars.length; j += 1) {
          const p0 = chars.slice(0, i).join("");
          const p1 = chars.slice(i, j).join("");
          const p2 = chars.slice(j).join("");

          const oai = new BookingTimingIntentTracker();
          oai.recordUtterance(p0, 1, 0);
          let oaiLocked = oai.getSnapshot().needsClarification;
          oai.recordUtterance(p1, 1, 1);
          if (oaiLocked) {
            expect(
              oai.getSnapshot().needsClarification,
              `oai 3-part ${JSON.stringify([p0, p1, p2])} after p1`,
            ).toBe(true);
          }
          oaiLocked = oaiLocked || oai.getSnapshot().needsClarification;
          oai.recordUtterance(p2, 1, 2);
          if (oaiLocked) {
            expect(
              oai.getSnapshot().needsClarification,
              `oai 3-part ${JSON.stringify([p0, p1, p2])} after p2`,
            ).toBe(true);
          }

          const gem = new BookingTimingIntentTracker();
          gem.recordChunk(p0, false);
          let gemLocked = gem.getSnapshot().needsClarification;
          gem.recordChunk(p1, false);
          if (gemLocked) {
            expect(
              gem.getSnapshot().needsClarification,
              `gem 3-part ${JSON.stringify([p0, p1, p2])} after p1`,
            ).toBe(true);
          }
          gemLocked = gemLocked || gem.getSnapshot().needsClarification;
          gem.recordChunk(p2, true);
          if (gemLocked) {
            expect(
              gem.getSnapshot().needsClarification,
              `gem 3-part ${JSON.stringify([p0, p1, p2])} after p2`,
            ).toBe(true);
          }

          const gemTrunc = new BookingTimingIntentTracker();
          gemTrunc.recordChunk(p0, false);
          const lockedAt0 = gemTrunc.getSnapshot().needsClarification;
          gemTrunc.recordChunk(p1, false);
          const lockedBy1 =
            lockedAt0 || gemTrunc.getSnapshot().needsClarification;
          gemTrunc.recordChunk("", true);
          if (lockedBy1) {
            expect(
              gemTrunc.getSnapshot().needsClarification,
              `gem truncated ${JSON.stringify([p0, p1])} after empty finish`,
            ).toBe(true);
          }
        }
      }
    }

    // Gemini truncated finish and direct finish on intermediate chunk
    const gemTruncRepro = new BookingTimingIntentTracker();
    gemTruncRepro.recordChunk("in 15 min", false);
    expect(gemTruncRepro.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    gemTruncRepro.recordChunk("u", false);
    gemTruncRepro.recordChunk("", true);
    expect(gemTruncRepro.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    gemTruncRepro.recordChunk("好", true);
    expect(gemTruncRepro.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    gemTruncRepro.recordChunk("現在就要", true);
    expect(gemTruncRepro.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    const gemDirectFinish = new BookingTimingIntentTracker();
    gemDirectFinish.recordChunk("in 15 min", false);
    gemDirectFinish.recordChunk("u", true);
    expect(gemDirectFinish.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    const gemDirectImmediate = new BookingTimingIntentTracker();
    gemDirectImmediate.recordChunk("in 15 min", false);
    gemDirectImmediate.recordChunk("u 現在就要", true);
    expect(
      gemDirectImmediate.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome,
    ).toBe("needs_input");

    // Controls: OpenAI 不要 + 預約，現在就要 forward/reverse (fresh and post-clue)
    for (const withPriorClue of [false, true]) {
      for (const order of [
        [
          [0, "不要"],
          [1, "預約，現在就要"],
        ],
        [
          [1, "預約，現在就要"],
          [0, "不要"],
        ],
      ] as const) {
        const exc = new BookingTimingIntentTracker();
        const targetSeq = withPriorClue ? 2 : 1;
        if (withPriorClue) {
          exc.recordUtterance("明天", 1, 0);
          expect(exc.checkToolCall(ON_DEMAND_CALL, "c0")?.outcome).toBe(
            "needs_input",
          );
        }
        for (const [idx, text] of order) {
          exc.recordUtterance(text, targetSeq, idx);
        }
        expect(
          exc.checkToolCall(ON_DEMAND_CALL, "c1"),
          `prior=${withPriorClue} order=${JSON.stringify(order)}`,
        ).toBeNull();
      }
    }

    // Controls: Gemini exception and incomplete exception
    const gemExc1 = new BookingTimingIntentTracker();
    gemExc1.recordChunk("不要", false);
    gemExc1.recordChunk("預約，現在就要", true);
    expect(gemExc1.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    const gemExc2 = new BookingTimingIntentTracker();
    gemExc2.recordChunk("不要預約", false);
    expect(gemExc2.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    gemExc2.recordChunk("，現在就要", true);
    expect(gemExc2.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    const gemExcOnly = new BookingTimingIntentTracker();
    gemExcOnly.recordChunk("不要預約", false);
    gemExcOnly.recordChunk("", true);
    expect(gemExcOnly.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Control: no-clue neutral does not intervene
    const noClue = new BookingTimingIntentTracker();
    noClue.recordUtterance("從台北車站上車", 1, 0);
    noClue.recordUtterance("到松山機場", 1, 1);
    expect(noClue.checkToolCall(ON_DEMAND_CALL, "c1")).toBeNull();

    // Reset clears observed effective clue state
    const resetObserved = new BookingTimingIntentTracker();
    resetObserved.recordUtterance("in 15 min", 1, 0);
    resetObserved.recordUtterance("u", 1, 1);
    expect(resetObserved.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    resetObserved.recordChunk("in 15 min", false);
    resetObserved.reset();
    resetObserved.recordUtterance("從台北車站上車", 1, 0);
    expect(resetObserved.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
    resetObserved.recordChunk("現在就要", true);
    expect(resetObserved.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();
  });

  it("allows equivalent complete immediate unlock variants on same content_index while preserving conflict guards (Codex cd321196d8 Finding 2)", () => {
    // Primary repro: u1 POI clue -> c1 -> u2 "現在就要" + "現在就要 " -> c2, c3 allowed
    const primary = new BookingTimingIntentTracker();
    primary.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    expect(primary.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    primary.recordUtterance("現在就要", 2, 0);
    primary.recordUtterance("現在就要 ", 2, 0);
    expect(primary.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
    expect(primary.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();

    // Second variant delivered after c2 must not re-lock c3
    const afterC2 = new BookingTimingIntentTracker();
    afterC2.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    expect(afterC2.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    afterC2.recordUtterance("現在就要", 2, 0);
    expect(afterC2.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();
    afterC2.recordUtterance("現在就要 ", 2, 0);
    expect(afterC2.checkToolCall(ON_DEMAND_CALL, "c3")).toBeNull();

    // Equivalent unlock variant pairs (order, punctuation, whitespace, simplified/traditional, sole exception)
    for (const [v1, v2] of [
      ["現在就要 ", "現在就要"],
      ["現在就要", "現在就要。"],
      ["現在", "現在。"],
      ["現在。", "現在"],
      ["現在就要", "现在就要"],
      ["不要預約，現在就要", "不要預約，現在就要 "],
      ["不要預約，現在就要", "不要預約，現在就要。"],
    ] as const) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("我在七點半便利商店要叫車", 1, 0);
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome,
        `${JSON.stringify(v1)} + ${JSON.stringify(v2)}`,
      ).toBe("needs_input");
      tracker.recordUtterance(v1, 2, 0);
      tracker.recordUtterance(v2, 2, 0);
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c2"),
        `${JSON.stringify(v1)} + ${JSON.stringify(v2)} c2`,
      ).toBeNull();
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c3"),
        `${JSON.stringify(v1)} + ${JSON.stringify(v2)} c3`,
      ).toBeNull();
    }

    // Split sole exception with equivalent variant on index 1
    const splitExc = new BookingTimingIntentTracker();
    splitExc.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    expect(splitExc.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    splitExc.recordUtterance("不要", 2, 0);
    splitExc.recordUtterance("預約，現在就要", 2, 1);
    splitExc.recordUtterance("預約，現在就要 ", 2, 1);
    expect(splitExc.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Existing booking inquiry recovery without re-lock or escalation
    const inquiry = new BookingTimingIntentTracker();
    inquiry.recordUtterance("我想查我明天的預約單", 1, 0);
    expect(inquiry.checkToolCall(ON_DEMAND_CALL, "c1")?.data).toMatchObject({
      clarification_count: 1,
    });
    inquiry.noteModelAudio();
    inquiry.recordUtterance("現在就要", 2, 0);
    inquiry.recordUtterance("現在就要 ", 2, 0);
    expect(inquiry.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Negative controls: negation, future clue, neutral/empty, gap, failed part
    for (const [v1, v2] of [
      ["現在就要", "現在不行"],
      ["不是要你馬上派車", "馬上派車"],
      ["現在就要", "明天"],
      ["不要預約，現在就要", "不要預訂，現在就要"],
      ["現在就要", "好"],
      ["現在就要", ""],
    ] as const) {
      const blocked = new BookingTimingIntentTracker();
      blocked.recordUtterance("我在七點半便利商店要叫車", 1, 0);
      blocked.recordUtterance(v1, 2, 0);
      blocked.recordUtterance(v2, 2, 0);
      expect(
        blocked.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome,
        `must block ${JSON.stringify(v1)} + ${JSON.stringify(v2)}`,
      ).toBe("needs_input");
    }

    const gapVariant = new BookingTimingIntentTracker();
    gapVariant.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    gapVariant.recordUtterance("現在就要", 2, 1);
    gapVariant.recordUtterance("現在就要 ", 2, 1);
    expect(gapVariant.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    const failedVariant = new BookingTimingIntentTracker();
    failedVariant.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    failedVariant.recordUtterance("現在就要", 2, 0);
    failedVariant.recordUtterance("現在就要 ", 2, 0);
    failedVariant.recordUtterancePartFailure(2, 1);
    expect(failedVariant.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    // Cross-part whitespace/punctuation clues preserved
    const inSpace = new BookingTimingIntentTracker();
    inSpace.recordUtterance("in", 1, 0);
    inSpace.recordUtterance(" ", 1, 1);
    inSpace.recordUtterance("15 minutes", 1, 2);
    expect(inSpace.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    const timeColon = new BookingTimingIntentTracker();
    timeColon.recordUtterance("6", 1, 0);
    timeColon.recordUtterance(":", 1, 1);
    timeColon.recordUtterance("30 am", 1, 2);
    expect(timeColon.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
  });

  it("retains clues and contiguous prefixes across out-of-order content_index arrivals (Codex 6147594364 Finding 1)", () => {
    // Group 1 (fresh call, reverse arrival): (1,"u") -> (0,"in 15 min") -> c1, c2 -> (2,"tes") -> c3 -> u2 "現在就要" -> c4
    const g1Primary = new BookingTimingIntentTracker();
    g1Primary.recordUtterance("u", 1, 1);
    g1Primary.recordUtterance("in 15 min", 1, 0);
    expect(g1Primary.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(g1Primary.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    g1Primary.recordUtterance("tes", 1, 2);
    expect(g1Primary.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    g1Primary.recordUtterance("現在就要", 2, 0);
    expect(g1Primary.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Group 1 variants: "ut" + "es", with and without model audio between c1 and c2
    for (const withAudio of [false, true]) {
      const utSplit = new BookingTimingIntentTracker();
      utSplit.recordUtterance("ut", 1, 1);
      utSplit.recordUtterance("in 15 min", 1, 0);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome,
        `g1 ut+es audio=${withAudio} c1`,
      ).toBe("needs_input");
      if (withAudio) utSplit.noteModelAudio();
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome,
        `g1 ut+es audio=${withAudio} c2`,
      ).toBe("needs_input");
      utSplit.recordUtterance("es", 1, 2);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome,
        `g1 ut+es audio=${withAudio} c3`,
      ).toBe("needs_input");
      utSplit.recordUtterance("現在就要", 2, 0);
      expect(
        utSplit.checkToolCall(ON_DEMAND_CALL, "c4"),
        `g1 ut+es audio=${withAudio} c4`,
      ).toBeNull();
    }

    // Group 1 4-part contiguous prefix where NO single part matches hasFutureTimingClue
    const g1Prefix4 = new BookingTimingIntentTracker();
    g1Prefix4.recordUtterance("u", 1, 2);
    g1Prefix4.recordUtterance("15 min", 1, 1);
    g1Prefix4.recordUtterance("in ", 1, 0);
    expect(g1Prefix4.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(g1Prefix4.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    g1Prefix4.recordUtterance("tes", 1, 3);
    expect(g1Prefix4.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    g1Prefix4.recordUtterance("現在就要", 2, 0);
    expect(g1Prefix4.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Group 1 controls: forward 0->1 and all-3-before-c1
    const g1Forward = new BookingTimingIntentTracker();
    g1Forward.recordUtterance("in 15 min", 1, 0);
    g1Forward.recordUtterance("u", 1, 1);
    expect(g1Forward.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(g1Forward.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    g1Forward.recordUtterance("tes", 1, 2);
    expect(g1Forward.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    g1Forward.recordUtterance("現在就要", 2, 0);
    expect(g1Forward.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    const g1AllBefore = new BookingTimingIntentTracker();
    g1AllBefore.recordUtterance("u", 1, 1);
    g1AllBefore.recordUtterance("in 15 min", 1, 0);
    g1AllBefore.recordUtterance("tes", 1, 2);
    expect(g1AllBefore.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(g1AllBefore.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );
    expect(g1AllBefore.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome).toBe(
      "needs_input",
    );
    g1AllBefore.recordUtterance("現在就要", 2, 0);
    expect(g1AllBefore.checkToolCall(ON_DEMAND_CALL, "c4")).toBeNull();

    // Group 2 (already-locked call, reverse arrival must NOT unlock)
    for (const [label, parts] of [
      ["in-15-min", ["現在就要 in 15 min", "u", "tes"]],
      ["6-30-am", ["現在就要 6:30", "a", "m"]],
    ] as const) {
      const rev = new BookingTimingIntentTracker();
      rev.recordUtterance("明天", 1, 0);
      expect(rev.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      rev.noteModelAudio();
      rev.recordUtterance(parts[1], 2, 1);
      rev.recordUtterance(parts[0], 2, 0);
      expect(rev.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      rev.recordUtterance(parts[2], 2, 2);
      expect(rev.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome, label).toBe(
        "needs_input",
      );
      rev.recordUtterance("現在就要", 3, 0);
      expect(rev.checkToolCall(ON_DEMAND_CALL, "c4"), label).toBeNull();

      // Forward 0->1 control
      const fwd = new BookingTimingIntentTracker();
      fwd.recordUtterance("明天", 1, 0);
      expect(fwd.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      fwd.noteModelAudio();
      fwd.recordUtterance(parts[0], 2, 0);
      fwd.recordUtterance(parts[1], 2, 1);
      expect(fwd.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      fwd.recordUtterance(parts[2], 2, 2);
      expect(fwd.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome, label).toBe(
        "needs_input",
      );
      fwd.recordUtterance("現在就要", 3, 0);
      expect(fwd.checkToolCall(ON_DEMAND_CALL, "c4"), label).toBeNull();
    }

    // Group 2 4-part contiguous prefix variants
    for (const [label, parts] of [
      ["in-15-min-4part", ["現在就要 in ", "15 min", "u", "tes"]],
      ["6-30-am-4part", ["現在就要 6:", "30", "a", "m"]],
    ] as const) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("明天", 1, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.noteModelAudio();
      tracker.recordUtterance(parts[2], 2, 2);
      tracker.recordUtterance(parts[1], 2, 1);
      tracker.recordUtterance(parts[0], 2, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.recordUtterance(parts[3], 2, 3);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome, label).toBe(
        "needs_input",
      );
      tracker.recordUtterance("現在就要", 3, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c4"), label).toBeNull();
    }

    // Conflict + contiguous prefix variant
    const conflictPrefix = new BookingTimingIntentTracker();
    conflictPrefix.recordUtterance("明天", 1, 0);
    expect(conflictPrefix.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
    conflictPrefix.noteModelAudio();
    conflictPrefix.recordUtterance("u", 2, 2);
    conflictPrefix.recordUtterance("u ", 2, 2);
    conflictPrefix.recordUtterance("15 min", 2, 1);
    conflictPrefix.recordUtterance("現在就要 in ", 2, 0);
    expect(conflictPrefix.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    // Exhaustive 3-part 6-permutation check across CLUE_SENTENCES + 6:30am variants
    const perms = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ] as const;
    const hasReceivedPartOrPrefixClue = (
      received: ReadonlyMap<number, string>,
    ): boolean => {
      const sorted = [...received.entries()].sort((a, b) => a[0] - b[0]);
      for (const [, text] of sorted) {
        if (hasFutureTimingClue(text)) return true;
      }
      let runAcc = "";
      let prevIdx = -2;
      for (const [idx, text] of sorted) {
        if (idx === prevIdx + 1) {
          runAcc += text;
          if (hasFutureTimingClue(runAcc)) return true;
        } else {
          runAcc = text;
        }
        prevIdx = idx;
      }
      return false;
    };

    const exhaustiveSentences = [
      ...CLUE_SENTENCES,
      "6:30am",
      "現在就要 6:30am",
    ];
    for (const sentence of exhaustiveSentences) {
      const chars = Array.from(sentence);
      if (chars.length < 3) continue;
      for (let i = 1; i < chars.length - 1; i += 1) {
        for (let j = i + 1; j < chars.length; j += 1) {
          const parts = [
            chars.slice(0, i).join(""),
            chars.slice(i, j).join(""),
            chars.slice(j).join(""),
          ] as const;
          for (const perm of perms) {
            const tracker = new BookingTimingIntentTracker();
            const received = new Map<number, string>();
            let locked = false;
            for (const idx of perm) {
              tracker.recordUtterance(parts[idx]!, 1, idx);
              received.set(idx, parts[idx]!);
              const nowLocked = tracker.getSnapshot().needsClarification;
              if (locked) {
                expect(
                  nowLocked,
                  `monotonicity ${JSON.stringify(parts)} perm=${JSON.stringify(perm)} at=${idx}`,
                ).toBe(true);
              }
              if (hasReceivedPartOrPrefixClue(received)) {
                expect(
                  nowLocked,
                  `part/prefix clue ${JSON.stringify(parts)} perm=${JSON.stringify(perm)} at=${idx}`,
                ).toBe(true);
              }
              locked = locked || nowLocked;
            }
            expect(
              tracker.getSnapshot().needsClarification,
              `final ${JSON.stringify(parts)} perm=${JSON.stringify(perm)}`,
            ).toBe(true);
          }
        }
      }
    }

    // Exception 3-part 6-permutation controls (fresh and post-clue)
    const exceptionSplits: ReadonlyArray<readonly [string, string, string]> = [
      ["不要", "預約", "，現在就要"],
      ["不要", "預", "約，現在就要"],
      ["現在就要，", "不要", "預約"],
      ["不用", "預約", "，馬上派車"],
      ["不是", "預約", "，現在就要出發"],
    ];
    for (const parts of exceptionSplits) {
      for (const withPriorClue of [false, true]) {
        for (const perm of perms) {
          const tracker = new BookingTimingIntentTracker();
          const targetSeq = withPriorClue ? 2 : 1;
          if (withPriorClue) {
            tracker.recordUtterance("明天", 1, 0);
            expect(tracker.checkToolCall(ON_DEMAND_CALL, "c0")?.outcome).toBe(
              "needs_input",
            );
          }
          for (const idx of perm) {
            tracker.recordUtterance(parts[idx]!, targetSeq, idx);
          }
          expect(
            tracker.checkToolCall(ON_DEMAND_CALL, "c1"),
            `exception ${JSON.stringify(parts)} prior=${withPriorClue} perm=${JSON.stringify(perm)}`,
          ).toBeNull();
        }
      }
    }

    // Non-clue 3-part 6-permutation controls: must never lock
    const nonClueChars = Array.from("從台北車站到松山機場");
    for (let i = 1; i < nonClueChars.length - 1; i += 1) {
      for (let j = i + 1; j < nonClueChars.length; j += 1) {
        const parts = [
          nonClueChars.slice(0, i).join(""),
          nonClueChars.slice(i, j).join(""),
          nonClueChars.slice(j).join(""),
        ] as const;
        for (const perm of perms) {
          const tracker = new BookingTimingIntentTracker();
          for (const idx of perm) {
            tracker.recordUtterance(parts[idx]!, 1, idx);
            expect(
              tracker.getSnapshot().needsClarification,
              `non-clue ${JSON.stringify(parts)} perm=${JSON.stringify(perm)} at=${idx}`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it("handles >256 multi-part variant combinations for both clue lock (F) and equivalent unlock (A) (Codex b497c718 Findings 1 & 2)", () => {
    const F = [
      ["請十 ", "分", "鐘", "後", "來", "接", "我"],
      ["請十 ", "分 ", "钟", "后", "来", "接 ", "我。"],
      ["請十 ", " 分", "鐘 ", "後 ", "來 ", "接 ", "我。"],
      ["請十", "分", "鐘", "後", "來", "接", "我"],
    ] as const;
    const A = [
      ["不要", "預", "約", "，", "現在就", "要"],
      ["不要 ", "预", "约", ",", "现在就", "要。"],
      ["不要\u3000", "預", "約 ", "， ", "現在就", "要 "],
    ] as const;

    // Finding 1: exact F forward, reverse column order, with/without model audio
    for (const reverseCols of [false, true]) {
      for (const withAudio of [false, true]) {
        const tracker = new BookingTimingIntentTracker();
        for (const row of F) {
          const indices = reverseCols
            ? [...row.keys()].reverse()
            : [...row.keys()];
          for (const idx of indices) {
            tracker.recordUtterance(row[idx]!, 1, idx);
          }
        }
        expect(
          tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome,
          `F rev=${reverseCols} audio=${withAudio} c1`,
        ).toBe("needs_input");
        if (withAudio) tracker.noteModelAudio();
        expect(
          tracker.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome,
          `F rev=${reverseCols} audio=${withAudio} c2`,
        ).toBe("needs_input");
        tracker.recordUtterance("好", 2, 0);
        expect(
          tracker.checkToolCall(ON_DEMAND_CALL, "c3")?.outcome,
          `F rev=${reverseCols} audio=${withAudio} c3`,
        ).toBe("needs_input");
        tracker.recordUtterance("現在就要", 3, 0);
        expect(
          tracker.checkToolCall(ON_DEMAND_CALL, "c4"),
          `F rev=${reverseCols} audio=${withAudio} c4`,
        ).toBeNull();
      }
    }

    // Finding 1 controls: last row only, last row first, F[2][4] -> "來"
    const fControls: Array<{
      label: string;
      rows: readonly (readonly string[])[];
    }> = [
      { label: "last-row-only", rows: [F[3]] },
      { label: "last-row-first", rows: [F[3], F[0], F[1], F[2]] },
      {
        label: "row2-col4-no-space",
        rows: [
          F[0],
          F[1],
          ["請十 ", " 分", "鐘 ", "後 ", "來", "接 ", "我。"],
          F[3],
        ],
      },
    ];
    for (const ctrl of fControls) {
      const tracker = new BookingTimingIntentTracker();
      for (const row of ctrl.rows) {
        row.forEach((part, idx) => tracker.recordUtterance(part, 1, idx));
      }
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome,
        ctrl.label,
      ).toBe("needs_input");
      tracker.recordUtterance("現在就要", 2, 0);
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c2"),
        ctrl.label,
      ).toBeNull();
    }

    // Finding 1 stress: >256 canonical combinations without barriers before final 4-part clue
    const clueStress = new BookingTimingIntentTracker();
    const stressBase = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    for (let i = 0; i < stressBase.length; i += 1) {
      clueStress.recordUtterance(`${stressBase[i]}x`, 1, i);
      clueStress.recordUtterance(`${stressBase[i]}y`, 1, i);
    }
    expect(clueStress.getSnapshot().needsClarification).toBe(false);
    clueStress.recordUtterance("請十", 1, 0);
    clueStress.recordUtterance("分", 1, 1);
    clueStress.recordUtterance("鐘", 1, 2);
    clueStress.recordUtterance("後", 1, 3);
    expect(clueStress.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    // Finding 2: exact A after POI clue and after existing-booking inquiry (including mid-stream c2)
    for (const u1 of ["我在七點半便利商店要叫車", "我想查我明天的預約單"]) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(u1, 1, 0);
      expect(tracker.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome, u1).toBe(
        "needs_input",
      );
      tracker.noteModelAudio();
      A[0].forEach((part, idx) => tracker.recordUtterance(part, 2, idx));
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c2"),
        `${u1} after A[0]`,
      ).toBeNull();
      A[1].forEach((part, idx) => tracker.recordUtterance(part, 2, idx));
      A[2].forEach((part, idx) => tracker.recordUtterance(part, 2, idx));
      tracker.noteModelAudio();
      expect(
        tracker.checkToolCall(ON_DEMAND_CALL, "c3"),
        `${u1} after all A`,
      ).toBeNull();
    }

    // Finding 2 control: A[2][5] -> "要"
    const aCtrl = new BookingTimingIntentTracker();
    aCtrl.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    for (const row of [
      A[0],
      A[1],
      ["不要\u3000", "預", "約 ", "， ", "現在就", "要"],
    ]) {
      row.forEach((part, idx) => aCtrl.recordUtterance(part, 2, idx));
    }
    expect(aCtrl.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Finding 2 stress: 9 parts x 2 distinct canonical variants = 512 combinations of equivalent unlocks
    const unlockStress = new BookingTimingIntentTracker();
    unlockStress.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    const unlockParts: ReadonlyArray<readonly [string, string]> = [
      ["不要預約", "不用預約"],
      ["，現在就要", "，馬上派車"],
      ["，立刻", "，立即"],
      ["，即時", "，盡快"],
      ["，就是現在", "，現在出發"],
      ["，馬上", "，現在叫車"],
      ["，現在來", "，現在走"],
      ["，現在就", "，現在要"],
      ["，快", "，好"],
    ];
    for (let i = 0; i < unlockParts.length; i += 1) {
      unlockStress.recordUtterance(unlockParts[i]![0], 2, i);
      unlockStress.recordUtterance(unlockParts[i]![1], 2, i);
    }
    expect(unlockStress.checkToolCall(ON_DEMAND_CALL, "c2")).toBeNull();

    // Finding 2 negative controls: negation, future clue, neutral/empty, gap, failed part
    for (const [badIdx, badVariant] of [
      [5, "現在不行"],
      [5, "明天"],
      [4, "好"],
      [4, ""],
    ] as const) {
      const blocked = new BookingTimingIntentTracker();
      blocked.recordUtterance("我在七點半便利商店要叫車", 1, 0);
      for (const row of A) {
        row.forEach((part, idx) => blocked.recordUtterance(part, 2, idx));
      }
      blocked.recordUtterance(badVariant, 2, badIdx);
      expect(
        blocked.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome,
        `conflict=${badIdx}:${JSON.stringify(badVariant)}`,
      ).toBe("needs_input");
    }

    const gapUnlock = new BookingTimingIntentTracker();
    gapUnlock.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    A[0].forEach((part, idx) => gapUnlock.recordUtterance(part, 2, idx + 1));
    expect(gapUnlock.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    const failedUnlock = new BookingTimingIntentTracker();
    failedUnlock.recordUtterance("我在七點半便利商店要叫車", 1, 0);
    A[0].forEach((part, idx) => failedUnlock.recordUtterance(part, 2, idx));
    failedUnlock.recordUtterancePartFailure(2, A[0].length);
    expect(failedUnlock.checkToolCall(ON_DEMAND_CALL, "c2")?.outcome).toBe(
      "needs_input",
    );

    // Cross-part space/colon clues remain locked
    const crossSpace = new BookingTimingIntentTracker();
    crossSpace.recordUtterance("in", 1, 0);
    crossSpace.recordUtterance(" ", 1, 1);
    crossSpace.recordUtterance("15 minutes", 1, 2);
    expect(crossSpace.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );

    const crossColon = new BookingTimingIntentTracker();
    crossColon.recordUtterance("6", 1, 0);
    crossColon.recordUtterance(":", 1, 1);
    crossColon.recordUtterance("30 am", 1, 2);
    expect(crossColon.checkToolCall(ON_DEMAND_CALL, "c1")?.outcome).toBe(
      "needs_input",
    );
  });

  it("keeps formatTaipeiCurrentTimeContext at two lines while preserving booking-mode rules (Codex b497c718 Finding 3)", () => {
    for (const iso of ["2026-12-31T15:59:59Z", "2026-12-31T16:00:00Z"]) {
      const now = new Date(iso);
      const formatted = formatTaipeiCurrentTimeContext(now);
      const lines = formatted.split("\n");
      expect(lines, iso).toHaveLength(2);
      expect(lines[0], iso).toMatch(/^目前時間（Asia\/Taipei，\+08:00）：/u);
      expect(formatted, iso).toContain(
        "叫車模式規則：來電者提到未來日期、未來時刻或「預約」時，prepare_booking 的 timing 必須使用 scheduled 並帶上正確的 pickup_at 與 time_zone（Asia/Taipei）；來電者表明「現在」「馬上」出發時才使用 on_demand；若不清楚是即時出發還是預約時間，必須先向來電者問清楚，不得直接以 on_demand 準備提案。",
      );
      const full = buildMainDialogueSystemInstructions(() => now);
      const fullLines = full.split("\n");
      const suffix = fullLines.splice(-2).join("\n");
      expect(suffix, iso).toBe(formatted);
      expect(fullLines.join("\n"), iso).toBe(
        VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n"),
      );
    }
  });
});
