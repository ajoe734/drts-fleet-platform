import { describe, expect, it } from "vitest";
import { isExplicitConsent } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";

const EFFECTS = [
  undefined,
  "create_booking",
  "change_booking",
  "cancel_booking",
  "schedule_callback",
] as const;
const judge = (text: string | undefined) =>
  Object.fromEntries(
    EFFECTS.map((effect) => [
      effect ?? "unknown",
      isExplicitConsent(text, effect),
    ]),
  );
const all = (value: boolean) =>
  Object.fromEntries(EFFECTS.map((effect) => [effect ?? "unknown", value]));

describe("only plain agreement counts as consent", () => {
  it.each([
    "好",
    "好。",
    "好，照這樣",
    "好,照这样。",
    "對，沒錯",
    "对,没错",
    "是的",
    "沒問題",
    "没问题，谢谢",
    "可以，麻煩你",
    "嗯，好的",
    "確認",
    "好，我確認送出。",
    "我確認。",
    "好。沒問題。",
    "好，我確認",
    "我確認",
    "我確定",
    "我同意",
    "確認送出",
    "好，确认送出",
    "好好好",
    "OK",
    " 好 的 ",
    "好的好的",
    "好啊，就這樣",
    "是，沒錯",
    "是，是的",
    "是啊",
    "可以，麻煩您，謝謝",
    "好，幫我送出",
  ])("accepts %s", (text) => {
    expect(isExplicitConsent(text)).toBe(true);
    expect(judge(text)).toEqual(all(true));
  });

  it.each([
    // refusals
    ["不要"],
    ["不要，先不用"],
    ["不用"],
    ["先不要"],
    ["先不用了，謝謝"],
    ["不是"],
    ["不好"],
    ["不可以"],
    ["不確認"],
    ["我不確認"],
    ["我不確定"],
    ["我不要"],
    ["不同意"],
    ["我不同意"],
    ["不要送出"],
    ["送出"],
    ["我送出"],
    ["幫我確認"],
    ["確認是確認"],
    ["我確認一下"],
    ["我再確認一下"],
    ["我確認…"],
    ["我確認。。。"],
    ["我確認 . . ."],
    ["我確認送出。。。"],
    ["我確認送出 . . ."],
    ["我確認 。 。 。"],
    ["我確認.."],
    ["我確認。。"],
    ["我確認. 。"],
    ["好 . . ."],
    ["好。。。"],
    // interrupted, quoted, bracketed, or non-pause punctuation (R5)
    ["我確認——"],
    ["我確認送出——"],
    ["我確認—"],
    ["我確認–"],
    ["我確認-"],
    ["我確認──"],
    ["我確認～"],
    ["我確認~"],
    ["我確認⋯"],
    ["我確認‥"],
    ["「我確認送出」"],
    ["『我確認送出』"],
    ["“我確認送出”"],
    ['"我確認送出"'],
    ["'我確認送出'"],
    ["‘我確認送出’"],
    ["（我確認送出）"],
    ["(我確認送出)"],
    ["【我確認送出】"],
    ["《我確認送出》"],
    ["我確認：好"],
    ["我確認；"],
    ["我確認/"],
    ["我確認送出．．"],
    ["我確認嗎？"],
    ["確認送出嗎？"],
    ["我確定嗎"],
    ["我確認，但是改成明天"],
    ["取消"],
    ["算了"],
    ["沒有"],
    ["别"],
    // corrections
    ["不對"],
    ["不對，是下午三點"],
    ["好，但是改成明天"],
    ["對，可是地址錯了"],
    ["對了，我想改時間"],
    ["對了"],
    // agreement which is taken back or only partly heard
    ["好，不要"],
    ["好像不對"],
    ["好像"],
    ["要"],
    ["用"],
    ["嗯"],
    ["喂"],
    ["等一下"],
    // 好 as "very", and a point conceded before an objection
    ["好麻煩"],
    ["好麻煩啊"],
    ["好 麻 煩 喔"],
    ["好，麻煩"],
    ["好的，好麻煩"],
    ["好是好"],
    ["好，是好"],
    ["好是，好"],
    ["可以是可以"],
    ["可以是可以啦"],
    ["對是對"],
    ["对是对"],
    ["沒錯是沒錯"],
    ["是沒錯"],
    ["是可以"],
    ["ok是ok"],
    ["行是行"],
    ["行行好"],
    ["好…"],
    ["好..."],
    ["好，嗯"],
    ["沒有，錯"],
    ["啊".repeat(39)],
    // questions and conditions
    ["可以嗎"],
    ["好嗎？"],
    ["好？"],
    ["是不是"],
    ["對不對"],
    ["可以便宜一點嗎"],
    ["如果有車就好"],
    // nothing usable
    [undefined],
    [""],
    ["。"],
    ["好".repeat(41)],
  ])("never accepts %s", (text) => {
    expect(isExplicitConsent(text)).toBe(false);
    expect(judge(text)).toEqual(all(false));
  });
});

describe("asking for a ride", () => {
  it.each([
    // Reported by the review of 092204b67d, in both scripts
    "好，幫我叫車",
    "好，麻煩幫我訂車",
    "好，幫我預約",
    "好的，请帮我下单",
    "好，帮我叫车",
    "好，麻烦帮我订车",
    "好，帮我预约",
    "好的，請幫我下單",
    // the same request in other places
    "好，麻煩幫我叫車",
    "好，幫我安排",
    "好幫我叫車",
    "是，幫我訂車",
    "行，請幫我叫車喔",
    "可以，謝謝，幫我預約",
    "好，幫我送出，幫我叫車",
    "好，幫我叫車，謝謝",
    "好，幫我叫車，好",
  ])("%s agrees to a booking and never to a cancellation", (text) => {
    expect(isExplicitConsent(text)).toBe(true);
    expect(judge(text)).toEqual({ ...all(true), cancel_booking: false });
  });
});

describe("naming the cancellation", () => {
  it.each([
    // Required by VOICE-CONSENT-CANCEL-PHRASE-20261229, in both scripts
    "好的沒問題，確認取消。",
    "好的没问题，确认取消。",
    "確認取消",
    "确认取消",
    "確定取消",
    "确定取消",
    "幫我取消",
    "帮我取消",
    // as a provider writes it down
    "好的沒問題確認取消",
    " 确认 取消 。",
    "嗯，確認取消！",
    // other explicit wordings
    "我確認取消",
    "我確定要取消",
    "同意取消",
    "請幫我取消",
    "麻烦帮我取消，谢谢",
    "麻煩您取消",
    "可以，幫我取消。",
    "是，確定取消",
    "是的，确定取消这笔订单",
    "確認取消這張單",
    "幫我取消訂單，謝謝你",
    "好，取消",
    "對，取消。",
    "对，我要取消",
    "對，取消原單",
    "對我要取消這個預約喔",
    "好，幫我取消預約",
    "確認取消，幫我送出",
  ])("%s agrees to a cancellation and to nothing else", (text) =>
    expect(judge(text)).toEqual({ ...all(false), cancel_booking: true }),
  );

  it.each([
    // may be the end of 不要取消, or an echo of our own summary
    "取消",
    "取消訂單",
    "要取消",
    "我要取消",
    "是否取消訂單",
    "請確認取消",
    "只取消原單",
    // refusals
    "不要訂，取消",
    "不要订，取消",
    "不要取消",
    "不要，取消",
    "先不要取消",
    "别取消",
    "不用取消了",
    "不用了，幫我取消",
    "不確認取消",
    "我不確定要取消",
    "不同意取消",
    "不要幫我取消",
    "确认不取消",
    "確定不要取消",
    "好，不取消",
    "好，不要取消",
    "好，要取消",
    "沒有，取消",
    "確認取消，不要",
    "確認取消，不對",
    "確認保留",
    // taking the cancellation itself back
    "取消取消",
    "確認取消取消",
    "幫我取消這個取消",
    "取消確認",
    // questions, conditions and corrections
    "確認取消嗎",
    "確認取消？",
    "幫我取消要收多少錢",
    "確認取消，要錢嗎",
    "確認取消，但是不要收費",
    "如果免費就確認取消",
    "確認取消明天那張",
    "確認取消，改成明天",
    "對了，取消",
    // interrupted, quoted, or conceded
    "確認取消…",
    "確認取消——",
    "「確認取消」",
    "確認取消是確認取消",
    "是確認取消",
    "好麻煩，取消",
    "麻煩取消",
    "我幫你取消",
    // asks for something else as well
    "確認取消，幫我叫車",
    "確認取消，確認送出，幫我訂車",
    "好，幫我叫車，確認取消",
    "好，取消，幫我預約",
    "幫我取消，幫我訂車",
    "确认取消，请帮我下单",
    "確認取消，幫我安排",
  ])("%s agrees to nothing", (text) => expect(judge(text)).toEqual(all(false)));

  it("needs exactly the cancellation effect", () => {
    for (const effect of [
      "",
      "cancel",
      "CANCEL_BOOKING",
      "cancel_booking ",
      "cancel_handoff",
      "create_customer_case",
      "append_customer_case",
      "execute_policy_refund",
      "submit_refund_review",
    ])
      expect(isExplicitConsent("確認取消", effect), effect).toBe(false);
  });

  it("answers at once for text that almost fits", () => {
    const started = performance.now();
    for (const text of [
      `${"確認".repeat(19)}取`,
      `${"好的".repeat(19)}吧`,
      `${"好,取消,".repeat(9)}不`,
      `${"確認取消,".repeat(7)}不要`,
      `${"麻煩你".repeat(12)}取`,
      `好${",謝謝".repeat(12)}吧`,
      `${"嗯".repeat(38)}不`,
      `確認取消${"啊".repeat(35)}吧`,
      `${"是啊,".repeat(12)}吧`,
      `好${"幫我送出".repeat(9)}吧`,
    ])
      expect(isExplicitConsent(text, "cancel_booking"), text).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
