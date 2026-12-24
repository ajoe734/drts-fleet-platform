// Everything the model stand-in can say, and how the caller has to answer.
export const speech = {
  pickup: { text: "請問您的上車地點是哪裡？", answer: "pickup" },
  dropoff: { text: "請問您要到哪裡下車？", answer: "dropoff" },
  again: { text: "請問剛才的內容您同意嗎？" },
  booked: { text: "已經幫您叫車，謝謝您。" },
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
export const identityPort = 18090;
export const identityOrigin = `http://127.0.0.1:${identityPort}`;
