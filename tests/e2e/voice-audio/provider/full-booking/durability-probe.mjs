// How often does the Worker keep a recording that is stored right after the
// call ended? The Worker's own S3 client, store and recorder run unchanged.
// Only the bucket is a stand-in, with S3's whole-second Last-Modified.
// No process, provider or call. Prints one line for each delay.
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import config from "../../../../../apps/voice-media-worker/src/recording/s3-object-store-client.config.ts";
import client from "../../../../../apps/voice-media-worker/src/recording/s3-object-store-client.ts";
import stores from "../../../../../apps/voice-media-worker/src/recording/object-store-recorder.ts";
import recorders from "../../../../../apps/voice-media-worker/src/recording/sealed-recorder.ts";
import { startObjectStore } from "./object-store.mjs";

const bucket = await startObjectStore();
const store = new stores.ObjectStoreRecorderObjectStore(
  new client.S3ObjectStoreClient(
    config.resolveVoiceRecordingS3StorageConfig(bucket.environment),
  ),
);
const recorder = new recorders.SealedRecorder(
  {
    authorize: async () => ({
      source: "recording_fork",
      channels: ["inbound"],
    }),
  },
  store,
);
const attempts = 40;
async function attempt(delay, index) {
  // Spread the call ends over the second.
  await pause(index * 25 + 1);
  const end = Date.now();
  await pause(delay);
  try {
    await recorder.seal("credential", {
      brandId: "brand",
      callId: "call",
      recordingId: randomUUID(),
      legId: "leg",
      channel: "inbound",
      startMs: 0,
      endMs: 20,
      utcStart: new Date(end - 20).toISOString(),
      utcEnd: new Date(end).toISOString(),
      bytes: Buffer.alloc(320),
    });
    return "kept";
  } catch (error) {
    return error.message;
  }
}
// One delay after another, so that requests do not queue for a socket.
for (const delay of [0, 100, 250, 500, 1000]) {
  const results = await Promise.all(
    Array.from({ length: attempts }, (_, i) => attempt(delay, i)),
  );
  const counts = {};
  for (const result of results) counts[result] = (counts[result] ?? 0) + 1;
  console.log(JSON.stringify({ stored_after_ms: delay, attempts, counts }));
}
await bucket.close();
