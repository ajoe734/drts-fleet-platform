// Installed over database.ts. When the harness rejects a booking it read back,
// keep the reason and the synthetic database. Paid receipts never carry either.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as real from "./database.real.ts";
import { bookingFolder } from "./walkthrough/shared.mjs";

export * from "./database.real.ts";
export async function offered(run, ...rest) {
  try {
    return await real.offered(run, ...rest);
  } catch (error) {
    writeFileSync(
      `${bookingFolder}/refused.json`,
      JSON.stringify({ reason: error.message, rest }),
    );
    execFileSync("pg_dump", [
      "--format=custom",
      `--file=${bookingFolder}/database.dump`,
      run.connectionString,
    ]);
    throw error;
  }
}
