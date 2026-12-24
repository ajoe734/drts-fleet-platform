// Everything the model stand-in can say, and how the caller has to answer.
export const speech = {
  pickup: { text: "請問您的上車地點是哪裡？", answer: "pickup" },
  dropoff: { text: "請問您要到哪裡下車？", answer: "dropoff" },
  again: { text: "請問剛才的內容您同意嗎？" },
  booked: { text: "已經幫您叫車，謝謝您。" },
  declined: { text: "好的，這次先不幫您叫車。" },
  waiting: { text: "請稍候。" },
};
export const speechFolder = "/tmp/walkthrough/speech";
export const eventsFile = "/tmp/walkthrough/gemini.jsonl";
export const bookingFolder = "/tmp/walkthrough";
export const preciseTimesFile = "/tmp/walkthrough/precise-times";
export const recordingFile = "/tmp/walkthrough/recording.jsonl";
export const dispatchFile = "/tmp/walkthrough/dispatch.jsonl";
export const identityPort = 18090;
export const identityOrigin = `http://127.0.0.1:${identityPort}`;
