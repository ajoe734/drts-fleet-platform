// Fixed prompts that ask the model to speak now. They never carry an event
// payload, caller text or a proposal identifier.
const PROMPTS: Readonly<Record<string, string>> = {
  confirmation_answer_discarded:
    "[CONFIRMATION_ANSWER_DISCARDED] 沒有取得可用的答覆，不代表同意、拒絕或更正。請立即用語音只問一個問題：是否同意剛才覆誦的內容。不得改問是否取消、更改或其他事項，也不要重述摘要。不要呼叫 respond_to_confirmation。",
  confirmation_answer_retry_limit:
    "[CONFIRMATION_ANSWER_RETRY_LIMIT] 仍未取得可用的答覆，不代表同意、拒絕或更正。請呼叫 present_confirmation 由系統重新覆誦，或開口詢問來電者是否要轉真人。",
  confirmation_handoff_requested:
    "[CONFIRMATION_HANDOFF_REQUESTED] 多次無法取得明確答覆，系統已登記轉接真人。這筆需求尚未確認，不要說已完成。請立即用語音告知來電者正在等候真人協助。不要再呼叫 request_handoff 或 respond_to_confirmation。",
  confirmation_handoff_unavailable:
    "[CONFIRMATION_HANDOFF_UNAVAILABLE] 多次無法取得明確答覆，目前也無法轉接真人。這筆需求尚未確認，不要說已完成或已排隊。請立即用語音告知來電者，並詢問是否改約專人回電或稍後再撥。不要呼叫 respond_to_confirmation。",
};

/** Undefined for every other application event. */
export function spokenEventPrompt(eventType: string): string | undefined {
  return Object.hasOwn(PROMPTS, eventType) ? PROMPTS[eventType] : undefined;
}
