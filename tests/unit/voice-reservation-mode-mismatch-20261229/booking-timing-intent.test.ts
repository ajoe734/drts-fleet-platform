import { describe, expect, it } from "vitest";
import {
  VOICE_AGENT_TOOL_REGISTRY,
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
  parseVoiceProviderToolCall,
  voiceToolExecutionResultSchema,
  type VoiceAgentToolCall,
} from "../../../packages/contracts/src/voice-agent-tools";
import {
  buildMainDialogueSystemInstructions,
  formatTaipeiCurrentTimeContext,
} from "../../../apps/voice-media-worker/src/providers/native-voice/current-time-context";
import {
  BookingTimingIntentTracker,
  TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
  classifyCallerTimingUtterance,
} from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import { isExplicitConsent } from "../../../apps/voice-media-worker/src/providers/native-voice/spoken-consent";

const FIXED_NOW = new Date("2026-12-29T05:00:00Z"); // 2026-12-29 13:00 +08:00

const onDemandBookingCall: VoiceAgentToolCall = {
  name: "prepare_booking",
  args: {
    pickup_location_ref: "loc_pickup_1",
    dropoff_location_ref: "loc_dropoff_1",
    timing: { mode: "on_demand" },
    passenger_count: 1,
  },
};

const scheduledBookingCall: VoiceAgentToolCall = {
  name: "prepare_booking",
  args: {
    pickup_location_ref: "loc_pickup_1",
    dropoff_location_ref: "loc_dropoff_1",
    timing: {
      mode: "scheduled",
      pickup_at: "2026-12-30T06:30:00+08:00",
      time_zone: "Asia/Taipei",
    },
    passenger_count: 1,
  },
};

const changeToOnDemandCall: VoiceAgentToolCall = {
  name: "prepare_booking_change",
  args: {
    booking_ref: "bkg_existing_1",
    changes: {
      timing: { mode: "on_demand" },
    },
  },
};

const cancelBookingCall: VoiceAgentToolCall = {
  name: "prepare_booking_cancellation",
  args: {
    booking_ref: "bkg_existing_1",
    reason: "行程取消",
  },
};

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: tool descriptions and main dialogue instructions", () => {
  it("documents scheduled, on_demand, and ask-when-unclear rules without using test script lines as examples", () => {
    const prepareDesc = VOICE_AGENT_TOOL_REGISTRY.prepare_booking.description;
    const timingSchema = VOICE_AGENT_TOOL_REGISTRY.prepare_booking
      .parametersJsonSchema.properties as {
      timing: {
        description?: string;
        properties: { mode: { description?: string } };
      };
    };
    const timingDesc = timingSchema.timing.description ?? "";
    const modeDesc = timingSchema.timing.properties.mode.description ?? "";
    const baseline = VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n");
    const timeContext = formatTaipeiCurrentTimeContext(FIXED_NOW);
    const fullInstructions = buildMainDialogueSystemInstructions(
      () => FIXED_NOW,
    );

    for (const text of [prepareDesc, timingDesc, modeDesc]) {
      expect(text).toContain("mode=scheduled");
      expect(text).toContain("pickup_at");
      expect(text).toContain("time_zone");
      expect(text).toContain("mode=on_demand");
      expect(text).toContain("預約");
      expect(text).toContain("現在");
      expect(text).toContain("馬上");
      expect(text).toMatch(/ask the caller/i);
    }

    for (const text of [baseline, timeContext, fullInstructions]) {
      expect(text).toContain("prepare_booking");
      expect(text).toContain("scheduled");
      expect(text).toContain("pickup_at");
      expect(text).toContain("on_demand");
      expect(text).toContain("預約");
      expect(text).toContain("現在");
      expect(text).toContain("馬上");
      expect(text).toContain("問清楚");
    }

    // Must preserve exact composition contract expected by existing clock tests.
    expect(fullInstructions).toBe(
      [...VOICE_BASELINE_SYSTEM_INSTRUCTIONS, timeContext].join("\n"),
    );

    // Must NEVER embed test dialogue lines as examples.
    const forbiddenTestPhrases = [
      "我要預約明天早上六點半",
      "明天早上六點半",
      "一般計程車",
    ];
    for (const phrase of forbiddenTestPhrases) {
      for (const text of [
        prepareDesc,
        timingDesc,
        modeDesc,
        fullInstructions,
      ]) {
        expect(text).not.toContain(phrase);
      }
    }
  });

  it("includes timing-mode selection guidance in parseVoiceProviderToolCall feedback", () => {
    const invalid = parseVoiceProviderToolCall("prepare_booking", {
      pickup_location_ref: "loc_pickup_1",
      dropoff_location_ref: "loc_dropoff_1",
      timing: { mode: "scheduled" },
      passenger_count: 1,
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.feedback.error_message).toContain("mode=scheduled");
      expect(invalid.feedback.error_message).toContain("mode=on_demand");
      expect(invalid.feedback.error_message).not.toContain("明天早上六點半");
    }
  });
});

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229: BookingTimingIntentTracker & classifier", () => {
  it("blocks prepare_booking(on_demand) after the exact run-36 reservation utterance and returns a schema-valid clarification", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("我要預約明天早上六點半的一般計程車");

    const result = tracker.checkToolCall(onDemandBookingCall, "call_run36_1");
    expect(result).not.toBeNull();
    const parsed = voiceToolExecutionResultSchema.parse(result);
    expect(parsed.tool).toBe("prepare_booking");
    expect(parsed.outcome).toBe("needs_input");
    expect(parsed.retryable).toBe(true);
    expect(parsed.correlation_ref).toBe("call_run36_1");
    expect(parsed.data).toEqual({
      clarification_required: true,
      reason: "timing_mode_mismatch",
      requested_mode: "on_demand",
      expected_mode: "scheduled",
      action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
    });
    expect(parsed.error_message).toMatch(/do not retry/i);

    // scheduled calls are always allowed and clear awaitingClarification.
    expect(
      tracker.checkToolCall(scheduledBookingCall, "call_run36_sched"),
    ).toBeNull();
    expect(tracker.getSnapshot().awaitingClarification).toBe(false);
  });

  it("detects simplified Chinese, future dates without 預約, clock times, location-now+reservation, and streaming chunks", () => {
    const scheduledCases = [
      "我要预约明天早上六点半的车",
      "後天早上八點從北車去機場",
      "今晚8:30從信義區出發",
      "下午一點半幫我叫車",
      "凌晨一點要搭車去桃園機場",
      "我現在在台北車站，我要預約明天早上七點",
      "明天早上七點半便利商店上車",
    ];
    for (const utterance of scheduledCases) {
      expect(classifyCallerTimingUtterance(utterance), utterance).toBe(
        "scheduled",
      );
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(utterance);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_sched")?.outcome,
        utterance,
      ).toBe("needs_input");
    }

    // Streaming chunks delivered without finished=true still catch mismatch.
    const streamTracker = new BookingTimingIntentTracker();
    streamTracker.recordChunk("我要預約", false);
    streamTracker.recordChunk("明天早上六點半", false);
    expect(
      streamTracker.checkToolCall(onDemandBookingCall, "call_stream")?.outcome,
    ).toBe("needs_input");
  });

  it("allows counter-example 1: immediate departure requests", () => {
    const immediateCases = [
      "我現在就要車",
      "馬上幫我出發",
      "立刻派車到台北車站",
      "我要即時叫車",
      "現在",
      "馬上",
    ];
    for (const utterance of immediateCases) {
      expect(classifyCallerTimingUtterance(utterance), utterance).not.toBe(
        "scheduled",
      );
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(utterance);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_now"),
        utterance,
      ).toBeNull();
    }
  });

  it("allows counter-example 2: negated reservation followed by immediate request", () => {
    const cases = [
      "不要預約，現在就要",
      "不用預約，馬上出發",
      "不要明天，現在就要車",
    ];
    for (const utterance of cases) {
      expect(classifyCallerTimingUtterance(utterance), utterance).toBe(
        "immediate",
      );
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(utterance);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_neg"),
        utterance,
      ).toBeNull();
    }
  });

  it("allows counter-example 3: caller asks for tomorrow first, then corrects to now (multi-turn and single-turn)", () => {
    // Multi-turn correction
    const multi = new BookingTimingIntentTracker();
    multi.recordUtterance("我要預約明天早上六點半");
    multi.recordUtterance("不好意思，改現在就要出發");
    expect(
      multi.checkToolCall(onDemandBookingCall, "call_corr_multi"),
    ).toBeNull();

    // Single-turn correction
    const single = new BookingTimingIntentTracker();
    single.recordUtterance("我要預約明天，不對，改成現在就要");
    expect(
      single.checkToolCall(onDemandBookingCall, "call_corr_single"),
    ).toBeNull();
  });

  it("allows counter-example 4: inquiries about existing reservations (including streaming split)", () => {
    const inquiries = [
      "我想查我明天的預約單",
      "請問我預約的那一趟司機到了沒",
      "我有一筆預約單想問車牌號碼",
      "幫我看一下剛才預約的時間",
    ];
    for (const utterance of inquiries) {
      expect(classifyCallerTimingUtterance(utterance), utterance).toBe(
        "existing_booking_reference",
      );
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(utterance);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_inq"),
        utterance,
      ).toBeNull();
    }

    // Streaming split: first chunk looks scheduled, second chunk reveals existing-booking inquiry.
    const split = new BookingTimingIntentTracker();
    split.recordChunk("明天早上", false);
    split.recordChunk("的預約單幫我查一下", true);
    expect(split.getSnapshot().intent).toBe("unknown");
    expect(split.getSnapshot().awaitingClarification).toBe(false);
    expect(
      split.checkToolCall(onDemandBookingCall, "call_split_inq"),
    ).toBeNull();
  });

  it("allows counter-example 5: change and cancellation flows are never blocked", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance("我要預約明天早上六點半的一般計程車");

    expect(tracker.checkToolCall(changeToOnDemandCall, "call_chg")).toBeNull();
    expect(tracker.checkToolCall(cancelBookingCall, "call_cancel")).toBeNull();
  });

  it("blocks repeated on_demand retries until a genuine new caller utterance arrives (run-36 678ms fix)", () => {
    // (i) Consecutive retries at 42,040ms, 42,718ms (+678ms), and a 3rd retry with NO new speech
    const explicit = new BookingTimingIntentTracker();
    explicit.recordUtterance("我要預約明天早上六點半的一般計程車");
    const r1 = explicit.checkToolCall(onDemandBookingCall, "call_42040ms");
    const r2 = explicit.checkToolCall(onDemandBookingCall, "call_42718ms");
    const r3 = explicit.checkToolCall(onDemandBookingCall, "call_43000ms");
    expect(r1?.outcome).toBe("needs_input");
    expect(r2?.outcome).toBe("needs_input");
    expect(r3?.outcome).toBe("needs_input");
    expect(r2?.data).toEqual(r1?.data);
    expect(r3?.data).toEqual(r1?.data);
    expect(explicit.getSnapshot()).toMatchObject({
      intent: "scheduled",
      awaitingClarification: true,
      clarificationCount: 3,
    });

    // Only after the caller explicitly replies "現在就要" does on_demand unlock.
    explicit.recordUtterance("對，現在就要");
    expect(explicit.checkToolCall(onDemandBookingCall, "call_c2")).toBeNull();

    // (ii) Ambiguous brief reply after clarification unlocks once (readback + consent govern).
    const brief = new BookingTimingIntentTracker();
    brief.recordUtterance("我要預約明天早上六點半的一般計程車");
    expect(brief.checkToolCall(onDemandBookingCall, "call_b1")?.outcome).toBe(
      "needs_input",
    );
    expect(
      brief.checkToolCall(onDemandBookingCall, "call_b1_dup")?.outcome,
    ).toBe("needs_input");
    brief.recordUtterance("對");
    expect(brief.checkToolCall(onDemandBookingCall, "call_b2")).toBeNull();

    // (iii) Brand-new reservation utterance re-locks and blocks consecutive on_demand calls.
    brief.recordUtterance("改預約後天下午三點");
    expect(brief.checkToolCall(onDemandBookingCall, "call_b3")?.outcome).toBe(
      "needs_input",
    );
    expect(brief.checkToolCall(onDemandBookingCall, "call_b4")?.outcome).toBe(
      "needs_input",
    );
    expect(brief.checkToolCall(scheduledBookingCall, "call_b5")).toBeNull();
  });

  it("ignores late tail chunks, exact replays, and empty/punctuation-only transcripts while awaiting clarification", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.recordChunk("我要預約明天早上六點半", false);
    expect(
      tracker.checkToolCall(onDemandBookingCall, "call_tail_1")?.outcome,
    ).toBe("needs_input");

    // Late tail of the SAME unfinished pre-clarification utterance must NOT unlock.
    tracker.recordChunk("的一般計程車", true);
    expect(
      tracker.checkToolCall(onDemandBookingCall, "call_tail_2")?.outcome,
    ).toBe("needs_input");

    // Exact replay of the full pre-clarification utterance must NOT unlock.
    tracker.recordUtterance("我要預約明天早上六點半的一般計程車");
    expect(
      tracker.checkToolCall(onDemandBookingCall, "call_replay")?.outcome,
    ).toBe("needs_input");

    // Empty / whitespace / punctuation-only chunks must NOT unlock.
    tracker.recordChunk("", true);
    tracker.recordChunk("   ", true);
    tracker.recordChunk("。。。！？", true);
    expect(
      tracker.checkToolCall(onDemandBookingCall, "call_empty")?.outcome,
    ).toBe("needs_input");

    // Late tail without finished=true on chunk 1 stays blocked even if chunks arrive separately.
    const noFinish = new BookingTimingIntentTracker();
    noFinish.recordChunk("我要預約明天早上六點半", false);
    expect(
      noFinish.checkToolCall(onDemandBookingCall, "call_nf1")?.outcome,
    ).toBe("needs_input");
    noFinish.recordChunk("的一般計程車", true);
    expect(
      noFinish.checkToolCall(onDemandBookingCall, "call_nf2")?.outcome,
    ).toBe("needs_input");
    expect(
      noFinish.checkToolCall(onDemandBookingCall, "call_nf3")?.outcome,
    ).toBe("needs_input");

    // With external speech boundaries enabled, late tails arriving during the same
    // speechTurnSeq (even after finished=true) stay blocked, while a genuine new
    // caller utterance (start + stop) unlocks when no transcript arrives and
    // re-blocks if the new utterance reiterates a reservation.
    const ext = new BookingTimingIntentTracker();
    ext.enableExternalSpeechBoundaries();
    ext.noteSpeechStarted();
    ext.recordChunk("我要預約明天早上六點半", false);
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_1")?.outcome).toBe(
      "needs_input",
    );
    // Same utterance stops after mid-utterance clarification -> must NOT prematurely unlock.
    ext.noteSpeechStopped();
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_2")?.outcome).toBe(
      "needs_input",
    );
    // Late tail arriving after finished=true with no new speechTurnSeq -> still blocked.
    ext.recordChunk("的一般計程車", true);
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_3")?.outcome).toBe(
      "needs_input",
    );
    // Provider interruption while external speech boundaries are enabled cannot unlock.
    ext.noteProviderInterrupted();
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_4")?.outcome).toBe(
      "needs_input",
    );
    // Genuine new caller turn without transcript unlocks after speech ends.
    ext.noteSpeechStarted();
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_5")?.outcome).toBe(
      "needs_input",
    );
    ext.noteSpeechStopped();
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_6")).toBeNull();
    // Genuine new caller turn reiterating reservation re-blocks on_demand.
    ext.noteSpeechStarted();
    ext.recordChunk("還是要預約明天早上七點", true);
    ext.noteSpeechStopped();
    expect(ext.checkToolCall(onDemandBookingCall, "call_ext_7")?.outcome).toBe(
      "needs_input",
    );
  });

  it("preserves earlier scheduled intent when a newer neutral OpenAI item transcript arrives first (Finding 2)", () => {
    // u1 scheduled transcript arrives AFTER u2 neutral location transcript.
    const tracker = new BookingTimingIntentTracker();
    tracker.noteSpeechStarted("u1");
    tracker.noteSpeechStopped("u1");
    tracker.noteSpeechStarted("u2");
    tracker.noteSpeechStopped("u2");
    tracker.recordUtterance("從台北車站上車", "u2");
    tracker.recordUtterance("我要預約明天早上六點半的一般計程車", "u1");
    expect(tracker.checkToolCall(onDemandBookingCall, "c1")?.outcome).toBe(
      "needs_input",
    );
    expect(tracker.checkToolCall(onDemandBookingCall, "c2")?.outcome).toBe(
      "needs_input",
    );

    // Reverse: newer explicit immediate u2 beats delayed u1 reservation transcript.
    const immediateWins = new BookingTimingIntentTracker();
    immediateWins.noteSpeechStarted("u1");
    immediateWins.noteSpeechStopped("u1");
    immediateWins.noteSpeechStarted("u2");
    immediateWins.noteSpeechStopped("u2");
    immediateWins.recordUtterance("不要預約，現在就要", "u2");
    immediateWins.recordUtterance("我要預約明天早上六點半", "u1");
    expect(immediateWins.checkToolCall(onDemandBookingCall, "c3")).toBeNull();

    // Post-clarification u2 (scheduled, delayed) + u3 (neutral) -> u2 still blocks on_demand.
    const post = new BookingTimingIntentTracker();
    post.noteSpeechStarted("u1");
    post.noteSpeechStopped("u1");
    post.recordUtterance("我要預約明天早上六點半", "u1");
    expect(post.checkToolCall(onDemandBookingCall, "p1")?.outcome).toBe(
      "needs_input",
    );
    post.noteSpeechStarted("u2");
    post.noteSpeechStopped("u2");
    post.noteSpeechStarted("u3");
    post.noteSpeechStopped("u3");
    post.recordUtterance("從台北車站上車", "u3");
    post.recordUtterance("改預約後天下午三點", "u2");
    expect(post.checkToolCall(onDemandBookingCall, "p2")?.outcome).toBe(
      "needs_input",
    );

    // Pre-clarification u0 (neutral or immediate) arriving after clarification of u1 never unlocks.
    for (const lateText of ["你好", "現在就要"]) {
      const pre = new BookingTimingIntentTracker();
      pre.noteSpeechStarted("u0");
      pre.noteSpeechStopped("u0");
      pre.noteSpeechStarted("u1");
      pre.noteSpeechStopped("u1");
      pre.recordUtterance("我要預約明天早上六點半", "u1");
      expect(pre.checkToolCall(onDemandBookingCall, "pre1")?.outcome).toBe(
        "needs_input",
      );
      pre.recordUtterance(lateText, "u0");
      expect(
        pre.checkToolCall(onDemandBookingCall, "pre2")?.outcome,
        lateText,
      ).toBe("needs_input");
    }
  });

  it("classifies polite reservations, negated immediate, contrastive future times, and relative offsets as scheduled (Finding 3)", () => {
    const scheduledCases = [
      "請問可以幫我預約明天早上六點半的車嗎",
      "我要預約明天早上六點半，不要馬上出發",
      "不是明天是後天早上六點半",
      "請十分鐘後來接我",
      "幫我確認一下明天早上六點半可以預約嗎",
      "不是預約明天是預約後天早上六點半",
      "不是六點半是七點半",
      "過十分鐘來接我",
      "10分鐘後來接我",
      "五分鐘後出發",
      "十五分鐘後來接我",
      "半小時後出發",
      "兩小時後出發",
      "一個半小時後來接我",
      "in 10 minutes",
    ];
    for (const phrase of scheduledCases) {
      expect(classifyCallerTimingUtterance(phrase), phrase).toBe("scheduled");
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(phrase);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "c_f3")?.outcome,
        phrase,
      ).toBe("needs_input");
    }

    // Negated reservation without affirmative future time / existing-booking inquiries stay preserved.
    expect(classifyCallerTimingUtterance("不要預約明天早上六點半")).toBe(
      "negated_reservation",
    );
    expect(classifyCallerTimingUtterance("不是明天也不是後天")).toBe(
      "negated_reservation",
    );
    expect(classifyCallerTimingUtterance("不要預約，現在就要")).toBe(
      "immediate",
    );
    expect(classifyCallerTimingUtterance("不要預約現在就要")).toBe("immediate");
    expect(classifyCallerTimingUtterance("確認一下我的預約單")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("請問我之前的預約司機來了嗎")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("改預約後天下午三點")).toBe(
      "scheduled",
    );
  });

  it("lets immediate replies containing unlisted store names proceed while blocking genuine future switches (Finding 4)", () => {
    for (const reply of [
      "現在就要，我在七點半星光小築",
      "現在就要，我在七點半星光小築要叫車",
      "現在就要我在七點半星光小築",
      "不要預約，我在七點半星光小築",
      "現在就要，不好意思我在七點半星光小築",
    ]) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("我在七點半星光小築要叫車");
      expect(
        tracker.checkToolCall(onDemandBookingCall, "poi_f4_1")?.outcome,
        reply,
      ).toBe("needs_input");
      tracker.recordUtterance(reply);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "poi_f4_2"),
        reply,
      ).toBeNull();
    }

    for (const futureSwitch of [
      "現在就要，不對，改成明天早上七點半",
      "現在就要，算了改七點半",
      "現在就要，七點半再出發",
      "現在就要，晚上七點半",
    ]) {
      expect(classifyCallerTimingUtterance(futureSwitch), futureSwitch).toBe(
        "scheduled",
      );
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(futureSwitch);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "poi_f4_block")?.outcome,
        futureSwitch,
      ).toBe("needs_input");
    }
  });

  it("fences out-of-order OpenAI item_ids, replays, and missing post-clarification transcripts", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.noteSpeechStarted("item_0");
    tracker.noteSpeechStopped("item_0");

    tracker.noteSpeechStarted("item_1");
    tracker.noteSpeechStopped("item_1");
    tracker.recordUtterance("我要預約明天早上六點半", "item_1");
    expect(tracker.checkToolCall(onDemandBookingCall, "call_o1")?.outcome).toBe(
      "needs_input",
    );

    // Late neutral transcript from earlier item_0 must NOT overwrite or unlock.
    tracker.recordUtterance("你好我想叫車", "item_0");
    expect(tracker.checkToolCall(onDemandBookingCall, "call_o2")?.outcome).toBe(
      "needs_input",
    );

    // Replayed item_1 transcript must NOT unlock.
    tracker.recordUtterance("我要預約明天早上六點半", "item_1");
    expect(tracker.checkToolCall(onDemandBookingCall, "call_o3")?.outcome).toBe(
      "needs_input",
    );

    // Genuine new caller turn item_2 finishes speech, but its transcript never arrives -> do not stall.
    tracker.noteSpeechStarted("item_2");
    expect(tracker.checkToolCall(onDemandBookingCall, "call_o4")?.outcome).toBe(
      "needs_input",
    );
    tracker.noteSpeechStopped("item_2");
    expect(tracker.checkToolCall(onDemandBookingCall, "call_o5")).toBeNull();
  });

  it("reduces POI/store-name false positives and unlocks unlisted store names in at most one clarification", () => {
    const knownPoiCases = ["我在七點半便利商店要叫車", "我在三點水餐廳要叫車"];
    for (const phrase of knownPoiCases) {
      expect(classifyCallerTimingUtterance(phrase), phrase).toBe("neutral");
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(phrase);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_poi"),
        phrase,
      ).toBeNull();
    }

    // Unlisted store name triggers at most one clarification and unlocks immediately on caller reply.
    for (const reply of ["對", "現在就要", "那是店名"]) {
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance("我在七點半星光小築要叫車");
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_unlisted_1")?.outcome,
        reply,
      ).toBe("needs_input");
      tracker.recordUtterance(reply);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_unlisted_2"),
        reply,
      ).toBeNull();
    }
  });

  it("preserves clarification lock across noteConnectionReset and clears all state on reset", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.noteSpeechStarted("item_conn1");
    tracker.noteSpeechStopped("item_conn1");
    tracker.recordUtterance("我要預約明天早上六點半", "item_conn1");
    expect(tracker.checkToolCall(onDemandBookingCall, "call_r1")?.outcome).toBe(
      "needs_input",
    );

    tracker.noteConnectionReset();
    expect(tracker.checkToolCall(onDemandBookingCall, "call_r2")?.outcome).toBe(
      "needs_input",
    );

    tracker.reset();
    expect(tracker.getSnapshot()).toEqual({
      intent: "unknown",
      awaitingClarification: false,
      clarificationCount: 0,
      utteranceSeq: 0,
      clarifiedAtUtteranceSeq: 0,
    });
    expect(tracker.checkToolCall(onDemandBookingCall, "call_r3")).toBeNull();
  });

  it("does not block when transcript is missing or delayed", () => {
    const tracker = new BookingTimingIntentTracker();
    expect(tracker.getSnapshot().intent).toBe("unknown");
    expect(
      tracker.checkToolCall(onDemandBookingCall, "call_missing"),
    ).toBeNull();
  });

  it("avoids false positives on non-time 一點 phrases", () => {
    const neutralPhrases = [
      "請司機快一點",
      "上車地點在台北車站",
      "有點趕",
      "差一點遲到",
    ];
    for (const phrase of neutralPhrases) {
      expect(classifyCallerTimingUtterance(phrase), phrase).toBe("neutral");
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(phrase);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "call_neutral"),
        phrase,
      ).toBeNull();
    }
  });

  it("preserves isExplicitConsent behavior unchanged", () => {
    expect(isExplicitConsent(undefined)).toBe(false);
    expect(isExplicitConsent("")).toBe(false);
    expect(isExplicitConsent("好")).toBe(true);
    expect(isExplicitConsent("不要")).toBe(false);
    expect(isExplicitConsent("我要預約明天早上六點半")).toBe(false);
  });

  it("never exposes raw transcripts, hashes, or phone numbers in tracker snapshots or clarification responses", () => {
    const tracker = new BookingTimingIntentTracker();
    const secretPhone = "0912345678";
    const secretAddress = "台北市信義區市府路1號";
    tracker.recordUtterance(
      `我電話是 ${secretPhone}，從 ${secretAddress} 預約明天早上七點半`,
    );

    const snapshot = tracker.getSnapshot();
    const snapshotJson = JSON.stringify(snapshot);
    const resultJson = JSON.stringify(
      tracker.checkToolCall(onDemandBookingCall, "call_pii_1"),
    );

    expect(Object.keys(snapshot).sort()).toEqual([
      "awaitingClarification",
      "clarificationCount",
      "clarifiedAtUtteranceSeq",
      "intent",
      "utteranceSeq",
    ]);

    for (const payload of [snapshotJson, resultJson]) {
      expect(payload).not.toContain(secretPhone);
      expect(payload).not.toContain(secretAddress);
      expect(payload).not.toContain("明天早上七點半");
    }
  });

  it("classifies negated immediate, 預約司機, and relative day/week/鐘頭 offsets as scheduled while preserving counter-examples (41f424b717)", () => {
    const scheduledCases = [
      "不是現在",
      "不要現在",
      "不用現在",
      "現在不要",
      "現在先不要",
      "不是即時",
      "not now",
      "not right now",
      "我要預約明天早上六點半，不是要馬上出發",
      "明天早上六點半，不要現在馬上出發",
      "請問可以預約司機明天早上六點半來接我嗎",
      "請三天後來接我",
      "3天後出發",
      "兩週後來接我",
      "半個鐘頭後來接我",
      "半个钟头后来接我",
      "兩個鐘頭後出發",
      "in 3 days",
      "in a week",
    ];
    for (const phrase of scheduledCases) {
      expect(classifyCallerTimingUtterance(phrase), phrase).toBe("scheduled");
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(phrase);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "c_41f_sched")?.outcome,
        phrase,
      ).toBe("needs_input");
    }

    expect(classifyCallerTimingUtterance("現在就要")).toBe("immediate");
    expect(classifyCallerTimingUtterance("不要預約，現在就要")).toBe(
      "immediate",
    );
    expect(classifyCallerTimingUtterance("不要預約現在就要")).toBe("immediate");
    expect(classifyCallerTimingUtterance("不好意思現在就要")).toBe("immediate");
    expect(classifyCallerTimingUtterance("對")).toBe("neutral");
    expect(classifyCallerTimingUtterance("我現在在台北車站")).toBe("neutral");
    expect(classifyCallerTimingUtterance("我現在不在家")).toBe("neutral");
    expect(classifyCallerTimingUtterance("請問我預約的司機到了嗎")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("請問我預約的司機在哪")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("請問我之前的預約司機來了嗎")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("我想查我明天的預約單")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("取消三天後的預約")).toBe(
      "existing_booking_reference",
    );
    expect(classifyCallerTimingUtterance("不要預約明天早上六點半")).toBe(
      "negated_reservation",
    );
    expect(classifyCallerTimingUtterance("不是明天也不是後天")).toBe(
      "negated_reservation",
    );
  });

  it("gates late neutral transcripts via inbound audio turns and preserves pre-clarification attribution across interruption and reset (41f424b717)", () => {
    // Pre-clarification u2 late neutral transcript stays blocked until inbound turn 3.
    const inbound = new BookingTimingIntentTracker();
    inbound.noteInboundAudioSpeechStarted();
    inbound.recordChunk("我要預約明天早上六點半的一般計程車", true);
    inbound.noteInboundAudioSpeechStarted();
    expect(inbound.checkToolCall(onDemandBookingCall, "i1")?.outcome).toBe(
      "needs_input",
    );
    inbound.recordChunk("從台北車站上車", true);
    expect(inbound.checkToolCall(onDemandBookingCall, "i2")?.outcome).toBe(
      "needs_input",
    );
    // Inbound turn 3 without transcript still stays blocked (split ruling: no auto-unlock without transcript).
    inbound.noteInboundAudioSpeechStarted();
    expect(inbound.checkToolCall(onDemandBookingCall, "i3")?.outcome).toBe(
      "needs_input",
    );
    // Once turn 3 delivers a transcript, it unlocks.
    inbound.recordChunk("對", true);
    expect(inbound.checkToolCall(onDemandBookingCall, "i4")).toBeNull();

    // noteProviderInterrupted() does not clear pre-clarification fragment attribution even without external speech boundaries.
    const interrupted = new BookingTimingIntentTracker();
    interrupted.recordChunk("我要預約明天早上六點半", false);
    expect(interrupted.checkToolCall(onDemandBookingCall, "p1")?.outcome).toBe(
      "needs_input",
    );
    interrupted.noteProviderInterrupted();
    interrupted.recordChunk("的一般計程車", true);
    expect(interrupted.checkToolCall(onDemandBookingCall, "p2")?.outcome).toBe(
      "needs_input",
    );
    expect(interrupted.checkToolCall(onDemandBookingCall, "p3")?.outcome).toBe(
      "needs_input",
    );

    // noteConnectionReset() preserves unfinished pre-clarification fragment attribution across reconnect.
    const reset = new BookingTimingIntentTracker();
    reset.recordChunk("我要預約明天早上六點半", false);
    expect(reset.checkToolCall(onDemandBookingCall, "r1")?.outcome).toBe(
      "needs_input",
    );
    reset.noteConnectionReset();
    reset.recordChunk("的一般計程車", true);
    expect(reset.checkToolCall(onDemandBookingCall, "r2")?.outcome).toBe(
      "needs_input",
    );
    expect(reset.checkToolCall(onDemandBookingCall, "r3")?.outcome).toBe(
      "needs_input",
    );
  });

  it("retains repeated reservation prefix across chunking boundaries while keeping exact replays blocked (88150c936a Finding 1)", () => {
    // Full reservation prefix repeated as unfinished first chunk of u2 + neutral tail.
    const reiterated = new BookingTimingIntentTracker();
    reiterated.noteInboundAudioSpeechStarted();
    reiterated.recordChunk("我要預約明天早上六點半", true);
    expect(
      reiterated.checkToolCall(onDemandBookingCall, "r1_c1")?.outcome,
    ).toBe("needs_input");
    reiterated.noteInboundAudioSpeechStarted();
    reiterated.recordChunk("我要預約明天早上六點半", false);
    reiterated.recordChunk("的一般計程車", true);
    expect(
      reiterated.checkToolCall(onDemandBookingCall, "r1_c2")?.outcome,
    ).toBe("needs_input");
    expect(
      reiterated.checkToolCall(onDemandBookingCall, "r1_c3")?.outcome,
    ).toBe("needs_input");

    // Shortened form: u1 "明天" -> u2 "明天" + "才要出發".
    const shortened = new BookingTimingIntentTracker();
    shortened.noteInboundAudioSpeechStarted();
    shortened.recordChunk("明天", true);
    expect(shortened.checkToolCall(onDemandBookingCall, "s1_c1")?.outcome).toBe(
      "needs_input",
    );
    shortened.noteInboundAudioSpeechStarted();
    shortened.recordChunk("明天", false);
    shortened.recordChunk("才要出發", true);
    expect(shortened.checkToolCall(onDemandBookingCall, "s1_c2")?.outcome).toBe(
      "needs_input",
    );
    expect(shortened.checkToolCall(onDemandBookingCall, "s1_c3")?.outcome).toBe(
      "needs_input",
    );

    // Control: exact replay without new audio stays blocked.
    const replay = new BookingTimingIntentTracker();
    replay.recordChunk("我要預約明天早上六點半", true);
    expect(replay.checkToolCall(onDemandBookingCall, "rep_c1")?.outcome).toBe(
      "needs_input",
    );
    replay.recordChunk("我要預約明天早上六點半", true);
    expect(replay.checkToolCall(onDemandBookingCall, "rep_c2")?.outcome).toBe(
      "needs_input",
    );

    // Control: repeated prefix followed by explicit switch to immediate unlocks.
    const switchNow = new BookingTimingIntentTracker();
    switchNow.noteInboundAudioSpeechStarted();
    switchNow.recordChunk("我要預約明天早上六點半", true);
    expect(switchNow.checkToolCall(onDemandBookingCall, "sw_c1")?.outcome).toBe(
      "needs_input",
    );
    switchNow.noteInboundAudioSpeechStarted();
    switchNow.recordChunk("我要預約明天早上六點半", false);
    switchNow.recordChunk("，算了改現在就要", true);
    expect(switchNow.checkToolCall(onDemandBookingCall, "sw_c2")).toBeNull();

    // Control: genuine new reply "對" and "現在就要" unlock.
    for (const reply of ["對", "現在就要"]) {
      const ok = new BookingTimingIntentTracker();
      ok.noteInboundAudioSpeechStarted();
      ok.recordChunk("我要預約明天早上六點半", true);
      expect(
        ok.checkToolCall(onDemandBookingCall, "ok_c1")?.outcome,
        reply,
      ).toBe("needs_input");
      ok.noteInboundAudioSpeechStarted();
      ok.recordChunk(reply, true);
      expect(ok.checkToolCall(onDemandBookingCall, "ok_c2"), reply).toBeNull();
    }
  });

  it("attributes inbound audio candidates started before clarification to the pre-clarification turn (88150c936a Finding 2)", () => {
    const tracker = new BookingTimingIntentTracker();
    tracker.noteInboundAudioSpeechStarted();
    tracker.recordChunk("我要預約明天早上六點半的一般計程車", true);
    // Candidate begins BEFORE clarification c1, confirmed AFTER c1.
    tracker.noteInboundAudioSpeechCandidate();
    expect(tracker.checkToolCall(onDemandBookingCall, "cand_c1")?.outcome).toBe(
      "needs_input",
    );
    tracker.noteInboundAudioSpeechStarted();
    tracker.recordChunk("從台北車站上車", true);
    expect(tracker.checkToolCall(onDemandBookingCall, "cand_c2")?.outcome).toBe(
      "needs_input",
    );
    expect(tracker.checkToolCall(onDemandBookingCall, "cand_c3")?.outcome).toBe(
      "needs_input",
    );

    // Subsequent genuine turn 3 unlocks.
    tracker.noteInboundAudioSpeechCandidate();
    tracker.noteInboundAudioSpeechStarted();
    tracker.recordChunk("對", true);
    expect(tracker.checkToolCall(onDemandBookingCall, "cand_c4")).toBeNull();

    // Control: candidate cancelled by silence before confirmation, then fresh candidate + speech starts -> unlocks.
    const cancelled = new BookingTimingIntentTracker();
    cancelled.noteInboundAudioSpeechStarted();
    cancelled.recordChunk("我要預約明天早上六點半的一般計程車", true);
    cancelled.noteInboundAudioSpeechCandidate();
    expect(
      cancelled.checkToolCall(onDemandBookingCall, "can_c1")?.outcome,
    ).toBe("needs_input");
    cancelled.noteInboundAudioSpeechCandidateCancelled();
    cancelled.noteInboundAudioSpeechCandidate();
    cancelled.noteInboundAudioSpeechStarted();
    cancelled.recordChunk("從台北車站上車", true);
    expect(cancelled.checkToolCall(onDemandBookingCall, "can_c2")).toBeNull();

    // Control: short noise after c1 does not unlock late pre-clarification neutral transcript.
    const noise = new BookingTimingIntentTracker();
    noise.noteInboundAudioSpeechStarted();
    noise.recordChunk("我要預約明天早上六點半的一般計程車", true);
    noise.noteInboundAudioSpeechStarted();
    expect(noise.checkToolCall(onDemandBookingCall, "noi_c1")?.outcome).toBe(
      "needs_input",
    );
    noise.noteInboundAudioSpeechCandidate();
    noise.noteInboundAudioSpeechCandidateCancelled();
    noise.recordChunk("從台北車站上車", true);
    expect(noise.checkToolCall(onDemandBookingCall, "noi_c2")?.outcome).toBe(
      "needs_input",
    );
    // Genuine turn 3 "對" unlocks.
    noise.noteInboundAudioSpeechCandidate();
    noise.noteInboundAudioSpeechStarted();
    noise.recordChunk("對", true);
    expect(noise.checkToolCall(onDemandBookingCall, "noi_c3")).toBeNull();
  });

  it("treats current-location phrases as neutral instead of immediate departure (88150c936a Finding 3)", () => {
    for (const neutralPhrase of [
      "從我現在的位置上車",
      "從我現在的地址上車",
      "從我現在的地點上車",
      "現在上車地點在台北車站",
      "上車地點不是我現在的位置",
    ]) {
      expect(classifyCallerTimingUtterance(neutralPhrase), neutralPhrase).toBe(
        "neutral",
      );
    }

    const combined = "我要預約明天早上六點半從我現在的位置上車";
    expect(classifyCallerTimingUtterance(combined)).toBe("scheduled");
    const tracker = new BookingTimingIntentTracker();
    tracker.recordUtterance(combined);
    expect(tracker.checkToolCall(onDemandBookingCall, "loc_c1")?.outcome).toBe(
      "needs_input",
    );
    expect(tracker.checkToolCall(onDemandBookingCall, "loc_c2")?.outcome).toBe(
      "needs_input",
    );
    expect(tracker.checkToolCall(onDemandBookingCall, "loc_c3")?.outcome).toBe(
      "needs_input",
    );

    // OpenAI out-of-order: u2 neutral location arrives before delayed u1 reservation.
    const ooo = new BookingTimingIntentTracker();
    ooo.noteSpeechStarted("u1");
    ooo.noteSpeechStopped("u1");
    ooo.noteSpeechStarted("u2");
    ooo.noteSpeechStopped("u2");
    ooo.recordUtterance("從我現在的位置上車", "u2");
    ooo.recordUtterance("我要預約明天早上六點半的一般計程車", "u1");
    expect(ooo.checkToolCall(onDemandBookingCall, "ooo_c1")?.outcome).toBe(
      "needs_input",
    );
    expect(ooo.checkToolCall(onDemandBookingCall, "ooo_c2")?.outcome).toBe(
      "needs_input",
    );
    expect(ooo.checkToolCall(onDemandBookingCall, "ooo_c3")?.outcome).toBe(
      "needs_input",
    );

    // Counter-examples: genuine immediate departure cues remain immediate.
    for (const immediatePhrase of [
      "現在",
      "現在的",
      "現在就要",
      "現在上車",
      "不要預約，現在就要",
    ]) {
      expect(
        classifyCallerTimingUtterance(immediatePhrase),
        immediatePhrase,
      ).toBe("immediate");
    }
  });

  it("handles negated-immediate with pronouns, contrastive times, inquiry narrowing, and deferred departure (88150c936a Finding 4)", () => {
    const scheduledCases = [
      "我要預約明天早上六點半，不是要你馬上派車",
      "我要預約明天早上六點半，不是七點半",
      "我要預約明天早上六點半，不是預約七點半",
      "不是預約明天是後天早上六點半",
      "不是預約明天，是後天早上六點半",
      "不是七點半，是六點半",
      "我不要你現在派車",
      "現在不行",
      "我現在不行",
      "現在不方便",
      "幫我看看能不能預約明天早上六點半",
      "幫我查一下明天早上六點半能不能預約",
      "我想預約明天早上六點半的車請問在哪裡等",
      "我想預約明天早上六點半的車在哪裡等",
      "再等十分鐘來接我",
      "晚點再來接我",
      "晚一點再來接我",
      "稍後再來接我",
      "再等十分钟来接我",
      "我不要你现在派车",
    ];
    for (const phrase of scheduledCases) {
      expect(classifyCallerTimingUtterance(phrase), phrase).toBe("scheduled");
      const tracker = new BookingTimingIntentTracker();
      tracker.recordUtterance(phrase);
      expect(
        tracker.checkToolCall(onDemandBookingCall, "f4_c1")?.outcome,
        phrase,
      ).toBe("needs_input");
      expect(
        tracker.checkToolCall(onDemandBookingCall, "f4_c2")?.outcome,
        phrase,
      ).toBe("needs_input");
      expect(
        tracker.checkToolCall(onDemandBookingCall, "f4_c3")?.outcome,
        phrase,
      ).toBe("needs_input");
    }

    // Counter-examples preserved.
    for (const negated of [
      "不要預約明天早上六點半",
      "不是明天也不是後天",
      "我要預約明天早上六點半，不要預約了",
    ]) {
      expect(classifyCallerTimingUtterance(negated), negated).toBe(
        "negated_reservation",
      );
    }
    expect(classifyCallerTimingUtterance("不要預約，現在就要")).toBe(
      "immediate",
    );
    for (const inquiry of [
      "我想查我明天的預約單",
      "請問我預約的那一趟司機到了沒",
      "請問我預約的司機到了嗎",
      "請問我預約的司機在哪",
      "請問我預約的車在哪",
      "幫我看一下剛才預約的時間",
      "取消三天後的預約",
    ]) {
      expect(classifyCallerTimingUtterance(inquiry), inquiry).toBe(
        "existing_booking_reference",
      );
    }
    for (const neutral of [
      "我已經等了十分鐘",
      "等一下",
      "請司機快一點",
      "我現在不在家",
    ]) {
      expect(classifyCallerTimingUtterance(neutral), neutral).toBe("neutral");
    }
  });
});
