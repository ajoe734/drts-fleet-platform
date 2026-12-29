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
};
// Words must not combine freely: 好 also means "very" (好麻煩), and 是 between
// two equal words concedes a point before an objection (好是好). So 麻煩 needs
// its object, and 是 or 行 without 的 only opens an answer or repeats itself.
const PARTICLES = "(?:啊|喔|哦|呀|啦)*";
const AGREEMENT = `(?:(?:好的|好|對的|對|是的|可以的|可以|沒錯|沒有錯|沒問題|沒有問題|正確|我?(?:確認|確定)(?:送出)?|我?同意|就照這樣|照這樣|就這樣|ok|okay|yes)${PARTICLES})+`;
const YES = `(?:是${PARTICLES}(?:,?是${PARTICLES})*|行${PARTICLES}(?:,?行${PARTICLES})*)`;
const COURTESY = `(?:(?:麻煩你|麻煩您|拜託|謝謝你|謝謝您|謝謝|(?:麻煩|請)?幫我(?:預約|訂車|叫車|安排|送出|下單))${PARTICLES})`;
const EXPLICIT_CONSENT = new RegExp(
  `^(?:(?:嗯|恩|啊|喔|哦),?)*(?:${AGREEMENT}|${YES})${COURTESY}*(?:,(?:${AGREEMENT}${COURTESY}*|${COURTESY}+))*$`,
  "u",
);

const QUOTE_OR_BRACKET = /[\p{Pi}\p{Pf}\p{Ps}\p{Pe}"'＂＇]/u;
const INTERRUPTION_OR_TRAILING =
  /[\p{Pd}\u2500\u2501\u2212\u2025\u2026\u22EF~～〜〰]|[?？]|[.。．](?:[\p{Z}\s]*[.。．])+/u;
const PLAIN_PAUSE_PUNCT = /[,，、.。!！]+/gu;

/** True only if everything the caller was heard to say is plain agreement.
 * An allowlist: a negation, correction, question, hedge, unknown word or
 * missing transcript is never consent. In particular 要 alone may be the end
 * of 不要, and 對了 changes the subject. */
export function isExplicitConsent(transcript: string | undefined): boolean {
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
    // punctuation stays intact and is rejected by EXPLICIT_CONSENT.
    .replace(PLAIN_PAUSE_PUNCT, ",")
    .replace(/^,+|,+$/gu, "")
    .replace(/./gu, (char) => TRADITIONAL[char] ?? char);
  return text.length <= 40 && EXPLICIT_CONSENT.test(text);
}
