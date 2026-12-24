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
  // VOICE-SILENT-CALL-GUARD-20261224. The model never reads the summary itself:
  // only a summary the system played in full can be confirmed.
  confirmation_readback_retrying:
    "[CONFIRMATION_READBACK_RETRYING] 確認內容還沒有播放完成，系統會再播放一次。這是系統提醒，不代表同意、拒絕或更正。請立即用語音只請來電者稍候。不要自行唸出或重述確認內容，不要提問，也不要呼叫任何工具。",
  confirmation_readback_handoff_requested:
    "[CONFIRMATION_READBACK_HANDOFF_REQUESTED] 系統無法播放確認內容，已登記轉接真人。這筆需求尚未確認，不要說已完成。請立即用語音說明確認內容無法播放，正在等候真人協助。不要自行唸出或重述確認內容，也不要詢問是否同意。不要呼叫 request_handoff、present_confirmation 或 respond_to_confirmation。",
  confirmation_readback_handoff_unavailable:
    "[CONFIRMATION_READBACK_HANDOFF_UNAVAILABLE] 系統無法播放確認內容，目前也無法轉接真人。這筆需求尚未確認，不要說已完成或已排隊。請立即用語音說明確認內容無法播放，並詢問是否改約專人回電或稍後再撥。不要自行唸出或重述確認內容，也不要詢問是否同意。不要呼叫 respond_to_confirmation。",
  call_silent:
    "[CALL_SILENT] 線路已安靜一段時間。這是系統提醒，不是來電者的答覆，不代表同意、拒絕或更正。請立即用語音依目前進度回應或詢問來電者。不要自行唸出或重述確認內容。不要呼叫 respond_to_confirmation。",
  call_handoff_requested:
    "[CALL_HANDOFF_REQUESTED] 系統已登記轉接真人。這是系統提醒，不代表同意、拒絕或更正。請立即用語音告知來電者正在等候真人協助。不要再呼叫 request_handoff 或 respond_to_confirmation。",
  call_handoff_unavailable:
    "[CALL_HANDOFF_UNAVAILABLE] 目前無法轉接真人，不要說已排隊。這是系統提醒，不代表同意、拒絕或更正。請立即用語音告知來電者，並詢問是否改約專人回電或稍後再撥。不要呼叫 respond_to_confirmation。",
  connection_restored:
    "[CONNECTION_RESTORED] 連線剛才中斷，這段時間來電者說的話沒有收到，不代表同意、拒絕或更正。請立即用語音簡短說明，並依已還原的進度請來電者重說或繼續。先前的確認已經失效，不要呼叫 respond_to_confirmation。",
};

/** Undefined for every other application event. */
export function spokenEventPrompt(eventType: string): string | undefined {
  return Object.hasOwn(PROMPTS, eventType) ? PROMPTS[eventType] : undefined;
}
