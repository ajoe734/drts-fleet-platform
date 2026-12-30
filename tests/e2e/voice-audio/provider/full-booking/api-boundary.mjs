import { geocode } from "./maps.mjs";

// Installed before Nest loads the Google adapter. There are no Maps keys
// and no external application requests except Google public signing keys.
// The API also asks its own worker to finish and to read back a recording.
const recordingCalls = new Set([
  "/recording/finalize",
  "/recording/checkpoints/read",
]);
const points = JSON.parse(process.env.SYNTHETIC_STOPS);
const upstream = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (
    url.origin === "https://maps.googleapis.com" &&
    url.pathname === "/maps/api/geocode/json"
  ) {
    return Response.json(geocode(url.searchParams, points));
  }
  if (
    url.href === "https://www.googleapis.com/oauth2/v3/certs" ||
    (url.origin === process.env.VOICE_MEDIA_WORKER_BASE_URL &&
      recordingCalls.has(url.pathname))
  )
    return upstream(input, { ...init, redirect: "error" });
  throw Error("unexpected_api_egress");
};
