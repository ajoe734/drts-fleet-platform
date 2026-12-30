import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answer,
  decisions,
  fakeApi,
  PROPOSAL,
  startCall,
  useVoiceTimers,
  type Api,
  type ApiCall,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { openAiAnswer, startOpenAiCall, type Decision } from "./openai-call";

/** Formal bridge, route, provider session and executor. `present` plays the
 * summary of a proposal, `reply` answers it once: the model judges it as
 * `decision`, and the separate transcription hears `text`. */
const providers = {
  openai_realtime(api: Api) {
    const call = startOpenAiCall(api);
    return {
      present: () => call.present(),
      reply: (decision: Decision, text: string) =>
        openAiAnswer(call, decision, text).then(() => undefined),
      close: () => call.close(),
    };
  },
  gemini_live(api: Api) {
    const call = startCall(api);
    return {
      present: (ref = PROPOSAL) => call.present(ref),
      reply: (decision: Decision, text: string, ref = PROPOSAL) =>
        answer(call, decision, text, ref).then(() => undefined),
      close: () => call.close(),
    };
  },
};
/** Consent to a booking. After a cancellation summary it asks for a ride. */
const RIDE_REQUESTS = [
  "好，幫我叫車",
  "好，麻煩幫我訂車",
  "好，幫我預約",
  "好的，请帮我下单",
];
const attested = (calls: readonly ApiCall[]) =>
  calls.filter(({ context }) => context.confirmationUtterance);

/** The API with what `present_confirmation` reports about each proposal. */
function apiPresenting(data: (ref: string) => Record<string, unknown>) {
  return fakeApi(({ toolCall }, result) =>
    toolCall.name === "present_confirmation"
      ? Promise.resolve({
          ...result,
          data: { ...result.data, ...data(toolCall.args.proposal_ref) },
        })
      : undefined,
  );
}

let close: (() => void) | undefined;
beforeEach(() => void useVoiceTimers());
afterEach(() => {
  close?.();
  close = undefined;
  vi.useRealTimers();
});

describe.each(Object.keys(providers) as (keyof typeof providers)[])(
  "naming the cancellation over %s",
  (name) => {
    const start = async (data: Record<string, unknown>) => {
      const { api, calls } = apiPresenting(() => data);
      const call = providers[name](api);
      close = call.close;
      await call.present();
      return { call, calls };
    };

    it.each([
      "好的沒問題，確認取消。",
      "好的没问题，确认取消。",
      "確認取消",
      "确定取消",
      "帮我取消",
      "好",
      "可以，麻煩您，謝謝",
    ])("confirms a cancellation exactly once for %s", async (text) => {
      const { call, calls } = await start({ effect: "cancel_booking" });
      await call.reply("confirm", text);
      expect(decisions(calls)).toEqual(["confirm"]);
      expect(attested(calls)).toHaveLength(1);
      expect(attested(calls)[0]!.toolCall).toMatchObject({
        name: "respond_to_confirmation",
        args: { proposal_ref: PROPOSAL, decision: "confirm" },
      });
    });

    it.each(
      ["create_booking", "change_booking", undefined].flatMap((effect) =>
        ["取消", "確認取消", "确认取消", "不要訂，取消", "幫我取消"].map(
          (text) => [effect, text] as const,
        ),
      ),
    )("never confirms %s for %s", async (effect, text) => {
      const { call, calls } = await start(effect ? { effect } : {});
      await call.reply("confirm", text);
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(attested(calls)).toEqual([]);
    });

    it.each([
      "取消",
      "不要取消",
      "確認不取消",
      "確認取消嗎？",
      ...RIDE_REQUESTS,
      "確認取消，幫我叫車",
    ])("never cancels for %s", async (text) => {
      const { call, calls } = await start({ effect: "cancel_booking" });
      await call.reply("confirm", text);
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(attested(calls)).toEqual([]);
    });

    it.each(
      ["create_booking", "change_booking", undefined].flatMap((effect) =>
        RIDE_REQUESTS.map((text) => [effect, text] as const),
      ),
    )("still confirms %s for %s", async (effect, text) => {
      const { call, calls } = await start(effect ? { effect } : {});
      await call.reply("confirm", text);
      expect(decisions(calls)).toEqual(["confirm"]);
      expect(attested(calls)).toHaveLength(1);
    });

    it.each(["reject", "correct", "unclear"] as const)(
      "never raises %s because the cancellation was named",
      async (decision) => {
        const { call, calls } = await start({ effect: "cancel_booking" });
        await call.reply(decision, "確認取消");
        expect(decisions(calls)).toEqual([decision]);
        expect(attested(calls)).toEqual([]);
      },
    );

    it.each([
      ["of another proposal", { proposal_ref: "prop_other" }],
      ["that names no proposal", { proposal_ref: undefined }],
    ])("does not take the effect from a reply %s", async (_name, data) => {
      const { call, calls } = await start({
        effect: "cancel_booking",
        ...data,
      });
      await call.reply("confirm", "確認取消");
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(attested(calls)).toEqual([]);
    });
  },
);

describe("two proposals in one call", () => {
  const CANCEL = "prop_cancel";
  const CREATE = "prop_create";
  const start = () => {
    const { api, calls } = apiPresenting((ref) => ({
      effect: ref === CANCEL ? "cancel_booking" : "create_booking",
      confirmation_id: `conf_${ref}`,
    }));
    const call = providers.gemini_live(api);
    close = call.close;
    return { call, calls };
  };

  it("does not carry the cancellation over to the next booking", async () => {
    const { call, calls } = start();
    await call.present(CANCEL);
    await call.reply("confirm", "確認取消", CANCEL);
    await call.present(CREATE);
    await call.reply("confirm", "確認取消", CREATE);
    expect(decisions(calls)).toEqual(["confirm", "unclear"]);
    expect(attested(calls)).toHaveLength(1);
  });

  it("accepts it once the caller hears a cancellation instead", async () => {
    const { call, calls } = start();
    await call.present(CREATE);
    await call.reply("reject", "不要", CREATE);
    await call.present(CANCEL);
    await call.reply("confirm", "確認取消", CANCEL);
    expect(decisions(calls)).toEqual(["reject", "confirm"]);
    expect(attested(calls)).toHaveLength(1);
  });

  it("does not lend the cancellation to a proposal the model names", async () => {
    const { call, calls } = start();
    await call.present(CANCEL);
    await call.reply("confirm", "確認取消", CREATE);
    expect(decisions(calls)).toEqual(["unclear"]);
    expect(attested(calls)).toEqual([]);
  });
});
