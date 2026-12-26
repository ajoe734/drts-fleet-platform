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
export async function offered(run, ...rest) {
  try {
    return await real.offered(run, ...rest);
  } catch (error) {
    writeFileSync(
      `${bookingFolder}/refused.json`,
      JSON.stringify({ reason: error.message, rest }),
    );
    keep(run, "refused");
    throw error;
  }
}
// The harness counts the effects of a call at its start and at its very end.
const calls = [];
export async function effects(run) {
  const counts = await real.effects(run);
  if (calls.includes(run)) keep(run, `call-${calls.length}`);
  else calls.push(run);
  return counts;
}
