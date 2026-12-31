// Installed over database.ts. When the harness rejects a booking it read back,
// or its recording never settles, keep the reason and the synthetic database.
// Paid receipts never carry either.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as real from "./database.real.ts";
import { bookingFolder } from "./walkthrough/shared.mjs";

export * from "./database.real.ts";
const keep = (run, name) =>
  execFileSync("pg_dump", [
    "--format=custom",
    `--file=${bookingFolder}/${name}.dump`,
    run.connectionString,
  ]);
const captureRefusal = (fn) => async (run, ...rest) => {
  try {
    return await fn(run, ...rest);
  } catch (error) {
    writeFileSync(
      `${bookingFolder}/refused.json`,
      JSON.stringify({ reason: error.message, rest }),
    );
    keep(run, "refused");
    throw error;
  }
};
export const offered = captureRefusal(real.offered);
export const readScheduledBooking = captureRefusal(real.readScheduledBooking);
export const readChangedBooking = captureRefusal(real.readChangedBooking);
export const readCancelledBooking = captureRefusal(real.readCancelledBooking);
// The harness checks effects once at B02 start (line 731, before any order
// exists) and once at the end of every call (line 977). B03 and C01-B04 share
// the same `run` and skip the initial check, so dump every call after the first
// sighting of a `run`.
const seenRuns = new Set();
let dumpIndex = 0;
export async function effects(run) {
  const counts = await real.effects(run);
  if (seenRuns.has(run)) {
    dumpIndex += 1;
    keep(run, `call-${dumpIndex}`);
  } else {
    seenRuns.add(run);
  }
  return counts;
}
