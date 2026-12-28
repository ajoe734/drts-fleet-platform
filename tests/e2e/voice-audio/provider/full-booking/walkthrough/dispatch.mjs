// What stops a booked order from being dispatched, by fixed codes only.
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dispatchFile } from "./shared.mjs";

const { OwnedAutonomousDispatchExecutorService: Executor } = createRequire(
  import.meta.url,
)(
  "../../../../../../apps/api/dist/modules/owned-mobility/owned-autonomous-dispatch-executor.service.js",
);
const note = (entry) =>
  appendFileSync(
    dispatchFile,
    JSON.stringify({ at: Date.now(), ...entry }) + "\n",
  );

export function observeDispatch() {
  const request = Executor.prototype.requestDispatch;
  Executor.prototype.requestDispatch = async function (...args) {
    try {
      const result = await request.apply(this, args);
      note({ dispatch: result.status });
      return result;
    } catch (error) {
      const details = error.getResponse?.().error?.details ?? {};
      note({
        dispatch: error.code ?? error.name,
        gates: details.gateTypes ?? details.gate_types,
      });
      throw error;
    }
  };
}
