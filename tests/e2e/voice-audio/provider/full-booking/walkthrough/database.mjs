// Installed over database.ts. When the harness rejects a booking it read back,
// keep the reason and the synthetic database. Paid receipts never carry either.
// The recorder stand-in's own work is named, as D1's booking probe does. Any
// other recording work before the hangup still fails the readback.
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import * as real from "./database.real.ts";
import { bookingFolder, recorderFile } from "./walkthrough/shared.mjs";

export * from "./database.real.ts";
export async function offered(run, ...rest) {
  try {
    const { rows } = existsSync(recorderFile)
      ? await run.database.query(
          "SELECT work_id FROM voice.work_item WHERE work_type = 'finalize_recording'",
        )
      : { rows: [] };
    return await real.offered(run, ...rest, rows[0]?.work_id);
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
