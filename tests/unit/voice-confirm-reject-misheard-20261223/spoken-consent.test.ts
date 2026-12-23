import { describe, expect, it } from "vitest";
import { isExplicitConsent } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";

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
    "好好好",
    "OK",
    "好，幫我叫車",
    " 好 的 ",
  ])("accepts %s", (text) => expect(isExplicitConsent(text)).toBe(true));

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
  ])("never accepts %s", (text) => expect(isExplicitConsent(text)).toBe(false));
});
