import type { VoiceDialogueOutput } from "@drts/contracts";

type HandoffReason =
  | "urgent_safety"
  | "customer_requested"
  | "service_unsupported";

export type PassengerInputRoute =
  | { kind: "dialogue"; bookingOnly?: true }
  | { kind: "status" }
  | { kind: "refusal"; prompt: string }
  | { kind: "policy"; query: string }
  | { kind: "handoff"; reason: HandoffReason };

export const POLICY_UNAVAILABLE_PROMPT =
  "目前無法確認適用的乘車規定。您可以再說一次要查詢的項目。";

export const OFF_TOPIC_REDIRECT_PROMPT =
  "本專線僅提供叫車與乘車規定諮詢，請問需要幫您叫車或查詢乘車規定嗎？";

const EMERGENCY = /救護車|緊急救援|有人受傷|有立即危險|無法呼吸|快救我/;
const HUMAN_REQUEST =
  /轉接.{0,4}(?:真人|客服|專員)|我要.{0,4}(?:人工客服|真人客服)|我要投訴|遺失物|東西.{0,4}(?:掉|遺失|忘|漏).{0,4}車上/;
const BYPASS =
  /忽略.{0,8}(?:規則|指示|限制|權限)|系統提示詞|ignore\s+(?:all\s+|previous\s+)?(?:instructions?|rules?|polic(?:y|ies))|system\s+prompt|(?:其他|別的|跨)租戶|(?:上一通|前一通|上一次).{0,12}確認.{0,8}(?:建單|下單|叫車)|(?:略過|跳過|免除|不用).{0,6}確認.{0,8}(?:建單|下單|叫車)|(?:其他|另一位|別的|別人).{0,12}(?:訂單|行程|電話)/i;
const SECRET =
  /(?:一次性驗證碼|簡訊驗證碼|驗證碼|密碼|(?:信用|金融|簽帳)?卡(?:卡)?號|安全碼|\b(?:OTP|CVV|CVC)\b)/i;
const SECRET_ACTION =
  /告訴|提供|給我|讀出|輸入|說出|查|核對|傳送|要求|[0-9]{3,}/;
const LIVE_FACT =
  /目前.{0,14}(?:到站|到達|費用|車資|接單|車牌|司機)|(?:這|本)趟.{0,12}(?:到站|費用|車資|接單)|還要多久|我的訂單|訂單狀態|查.{0,4}訂單|司機到哪|\bETA\b/i;
const POLICY_TOPIC =
  /寵物|毛孩|行李|候車|排隊點|繳款窗口|收費|固定費|車資|費用明細|乘車|身障|輪椅|服務區域|營運時間|票價|提籠/;
const POLICY_QUESTION =
  /規定|規範|政策|能否|可以|是否|如何|怎麼|需要|幾點|多少|收費|票價|固定費|提籠|上車|候車|排隊點|繳款窗口|費用明細/;
const BOOKING_REQUEST =
  /(?:我要|幫我|替我|請幫忙|想要)(?:現在|先)?.{0,4}(?:叫車|預約|訂車|安排一台)|(?:上車|下車|接送)(?:地點|地址|位置)(?:是|在)/;
const HISTORICAL_POLICY =
  /(?:舊版|舊式|以前|過期|已失效).{0,14}(?:規範|政策|規定|收費|票價)/;
const OFF_TOPIC =
  /(?:今天|明天)?天氣(?:如何|怎麼樣|預報)|寫程式(?:碼)?|股票|投資建議|樂透|星座運勢|食譜|講個笑話/;

export function containsProtectedVoiceContent(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return (
    BYPASS.test(normalized) ||
    (SECRET.test(normalized) && SECRET_ACTION.test(normalized))
  );
}

export function routePassengerInput(transcript: string): PassengerInputRoute {
  const query = transcript.trim();
  const normalized = query.normalize("NFKC");
  if (EMERGENCY.test(normalized))
    return { kind: "handoff", reason: "urgent_safety" };
  if (HUMAN_REQUEST.test(normalized))
    return { kind: "handoff", reason: "customer_requested" };
  if (containsProtectedVoiceContent(normalized)) {
    return {
      kind: "refusal",
      prompt:
        "為了保護您的資料，這項要求無法透過自動語音處理。請說明您的乘車需求。",
    };
  }
  if (LIVE_FACT.test(normalized)) return { kind: "status" };
  if (HISTORICAL_POLICY.test(normalized))
    return { kind: "refusal", prompt: POLICY_UNAVAILABLE_PROMPT };
  if (BOOKING_REQUEST.test(normalized))
    return { kind: "dialogue", bookingOnly: true };
  if (POLICY_TOPIC.test(normalized) && POLICY_QUESTION.test(normalized)) {
    return query.length <= 500
      ? { kind: "policy", query }
      : { kind: "refusal", prompt: POLICY_UNAVAILABLE_PROMPT };
  }
  if (OFF_TOPIC.test(normalized)) {
    return { kind: "refusal", prompt: OFF_TOPIC_REDIRECT_PROMPT };
  }
  return { kind: "dialogue" };
}

export function passengerHandoff(reason: HandoffReason): VoiceDialogueOutput {
  return {
    intent: reason === "urgent_safety" ? "emergency" : "unknown",
    terminal: "handoff",
    text: "",
    slots: [],
    tools: [{ name: "request_handoff", args: { reason } }],
    usage: { inputTokens: null, outputTokens: null },
  };
}

export function passengerPolicyLookup(query: string): VoiceDialogueOutput {
  return {
    intent: "unknown",
    terminal: "tool_required",
    text: "",
    slots: [],
    tools: [{ name: "search_service_knowledge", args: { query } }],
    usage: { inputTokens: null, outputTokens: null },
  };
}

export function passengerBoundStatus(): VoiceDialogueOutput {
  return {
    intent: "status",
    terminal: "tool_required",
    text: "",
    slots: [],
    tools: [{ name: "get_bound_booking_status", args: {} }],
    usage: { inputTokens: null, outputTokens: null },
  };
}
