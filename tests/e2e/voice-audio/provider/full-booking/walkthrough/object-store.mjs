// Installed over object-store.mjs. By default nothing changes. With
// WALKTHROUGH_PRECISE_TIMES=1 the bucket reports milliseconds, which S3 does
// not. Such a run only shows what comes after the Worker's own time check.
import { existsSync } from "node:fs";
import { startObjectStore as start } from "./object-store.real.mjs";
import { preciseTimesFile } from "./walkthrough/shared.mjs";

const precise = (at) => {
  const time = new Date(at);
  const ms = String(time.getUTCMilliseconds()).padStart(3, "0");
  return time.toUTCString().replace(" GMT", `.${ms} GMT`);
};
export const startObjectStore = (options) =>
  start({
    ...options,
    ...(existsSync(preciseTimesFile) && { lastModified: precise }),
  });
