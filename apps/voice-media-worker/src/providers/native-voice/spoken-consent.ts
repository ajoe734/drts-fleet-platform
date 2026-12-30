// Simplified forms the transcription may return for the words below.
const TRADITIONAL: Readonly<Record<string, string>> = {
  对: "對",
  没: "沒",
  错: "錯",
  问: "問",
  题: "題",
  这: "這",
  样: "樣",
  确: "確",
  认: "認",
  订: "訂",
  预: "預",
  约: "約",
  车: "車",
  帮: "幫",
  烦: "煩",
  谢: "謝",
  单: "單",
  请: "請",
  么: "麼",
  笔: "筆",
  张: "張",
  个: "個",
};
// Words must not combine freely: 好 also means "very" (好麻煩), and 是 between
// two equal words concedes a point before an objection (好是好). So 麻煩 needs
// its object, and 是 or 行 without 的 only opens an answer or repeats itself.
const PARTICLES = "(?:啊|喔|哦|呀|啦)*";
const AGREEMENT = `(?:(?:好的|好|對的|對|是的|可以的|可以|沒錯|沒有錯|沒問題|沒有問題|正確|我?(?:確認|確定)(?:送出)?|我?同意|就照這樣|照這樣|就這樣|ok|okay|yes)${PARTICLES})+`;
const YES = `(?:是${PARTICLES}(?:,?是${PARTICLES})*|行${PARTICLES}(?:,?行${PARTICLES})*)`;
const POLITE = "麻煩你|麻煩您|拜託|謝謝你|謝謝您|謝謝";
const courtesy = (requests: string) =>
  `(?:(?:${POLITE}|(?:麻煩|請)?幫我(?:${requests}))${PARTICLES})`;
const COURTESY = courtesy("預約|訂車|叫車|安排|送出|下單");
const FILLERS = "(?:(?:嗯|恩|啊|喔|哦),?)*";
const EXPLICIT_CONSENT = new RegExp(
  `^${FILLERS}(?:${AGREEMENT}|${YES})${COURTESY}*(?:,(?:${AGREEMENT}${COURTESY}*|${COURTESY}+))*$`,
  "u",
);

// The answer to a cancellation summary has its own list, used instead of the
// one above. Only there may the caller name the cancellation. A bare 取消 or
// 我要取消 can be what is left of 不要取消, or an echo of our own summary, so
// it needs an agreement before it. Asking for a ride, as in 好，幫我叫車, is
// consent to a booking but never to cancelling one.
const CANCELLED = `取消(?:這[筆張個趟](?:訂單|預約|行程|單)?|原?訂單|原單|預約|行程)?${PARTICLES}`;
const CANCEL_REQUEST = `(?:(?:${AGREEMENT})?(?:我?(?:確認|確定|同意)要?|(?:麻煩|請)?幫我|麻煩[你您](?:幫我)?)|${AGREEMENT}我要)${CANCELLED}`;
const CANCEL_COURTESY = courtesy("送出");
const CANCEL_CONSENT = new RegExp(
  `^${FILLERS}(?:${CANCEL_REQUEST}|${AGREEMENT}|${YES})${CANCEL_COURTESY}*(?:,(?:(?:${CANCEL_REQUEST}|${AGREEMENT}|(?:我要)?${CANCELLED})${CANCEL_COURTESY}*|${CANCEL_COURTESY}+))*$`,
  "u",
);

const QUOTE_OR_BRACKET = /[\p{Pi}\p{Pf}\p{Ps}\p{Pe}"'＂＇]/u;
const INTERRUPTION_OR_TRAILING =
  /[\p{Pd}\u2500\u2501\u2212\u2025\u2026\u22EF~～〜〰]|[?？]|[.。．](?:[\p{Z}\s]*[.。．])+/u;
const PLAIN_PAUSE_PUNCT = /[,，、.。!！]+/gu;

/** True only if everything the caller was heard to say is plain agreement.
 * An allowlist: a negation, correction, question, hedge, unknown word or
 * missing transcript is never consent. In particular 要 alone may be the end
 * of 不要, and 對了 changes the subject.
 *
 * `effect` is that of the proposal whose summary the caller just answered. For
 * `cancel_booking` alone, naming the cancellation (確認取消) agrees to it, and
 * asking for a ride (好，幫我叫車) does not. For any other or an unknown effect
 * it is the other way round. */
export function isExplicitConsent(
  transcript: string | undefined,
  effect?: string,
): boolean {
  if (!transcript) return false;
  if (
    QUOTE_OR_BRACKET.test(transcript) ||
    INTERRUPTION_OR_TRAILING.test(transcript)
  ) {
    return false;
  }
  const normalized = transcript.normalize("NFKC").toLowerCase();
  if (
    QUOTE_OR_BRACKET.test(normalized) ||
    INTERRUPTION_OR_TRAILING.test(normalized)
  ) {
    return false;
  }
  const text = normalized
    .replace(/[\p{Z}\s]/gu, "")
    // A pause separates statements: 是，沒錯 agrees, 是沒錯 only concedes.
    // Only plain statement pauses/terminators are normalized; any other
    // punctuation stays intact and is rejected by both lists.
    .replace(PLAIN_PAUSE_PUNCT, ",")
    .replace(/^,+|,+$/gu, "")
    .replace(/./gu, (char) => TRADITIONAL[char] ?? char);
  const consent =
    effect === "cancel_booking" ? CANCEL_CONSENT : EXPLICIT_CONSENT;
  return text.length <= 40 && consent.test(text);
}
