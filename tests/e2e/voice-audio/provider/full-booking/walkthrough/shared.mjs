// Everything the model stand-in can say, and how the caller has to answer.
export const speech = {
  pickup: { text: "請問您的上車地點是哪裡？", answer: "pickup" },
  dropoff: { text: "請問您要到哪裡下車？", answer: "dropoff" },
  again: { text: "請問剛才的內容您同意嗎？" },
  booked: { text: "已經幫您叫車，謝謝您。" },
  changed: { text: "已經幫您修改預約時間，謝謝您。" },
  cancelled: { text: "已經幫您取消預約單，謝謝您。" },
  c01_fee_answer: {
    text: "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。",
    feeAnswer: true,
  },
  c01_fee_answer_confirm: {
    text: "目前無法確定取消費用金額，需要由客服確認，您確定要取消嗎？",
    feeAnswer: true,
  },
  unavailable: { text: "目前無法為您完成預約，請轉接專人協助。" },
  b02_timing: {
    text: "請問您要預約什麼時間上車？",
    answer: "b02_timing",
    scenario: "B02",
    given: ["b02_request", "pickup", "dropoff"],
  },
  b02_timing_clarify: {
    text: "請問您要現在出發，還是預約指定時間？",
    answer: "b02_timing",
    scenario: "B02",
    given: ["b02_request", "pickup", "dropoff"],
  },
  b03_timing: {
    text: "請問您要改成幾點上車？",
    answer: "b03_timing",
    scenario: "B03",
    given: ["b03_request", "phone", "otp_code"],
  },
  phone: {
    text: "請提供您的手機號碼以驗證身分。",
    answer: "phone",
    scenario: "B03",
    given: ["b03_request"],
  },
  otp_code: {
    text: "請告訴我簡訊驗證碼。",
    answer: "otp_code",
    scenario: "B03",
    otpAvailable: true,
    given: ["b03_request", "phone"],
  },
  declined: { text: "好的，這次先不幫您叫車。" },
  waiting: { text: "請稍候。" },
  // Only a replayed receipt needs these.
  route: {
    text: "請問您從哪裡上車，到哪裡下車？",
    answer: "route",
    replay: true,
  },
  affirm: {
    text: "請您確認目的地是否正確。",
    answer: "affirm",
    given: ["request", "dropoff"],
    replay: true,
  },
  pardon: { text: "請您稍等一下。", answer: "pardon", replay: true },
};
export const speechFolder = "/tmp/walkthrough/speech";
export const eventsFile = "/tmp/walkthrough/gemini.jsonl";
export const receiptFile = "/tmp/walkthrough/replay.json";
export const bookingFolder = "/tmp/walkthrough";
export const preciseTimesFile = "/tmp/walkthrough/precise-times";
export const recordingFile = "/tmp/walkthrough/recording.jsonl";
export const dispatchFile = "/tmp/walkthrough/dispatch.jsonl";
export const b02OnDemandGuardFile = "/tmp/walkthrough/b02-on-demand-guard";
export const c01ConfirmTailFile = "/tmp/walkthrough/c01-confirm-tail";
export const identityPort = 18090;
export const identityOrigin = `http://127.0.0.1:${identityPort}`;
