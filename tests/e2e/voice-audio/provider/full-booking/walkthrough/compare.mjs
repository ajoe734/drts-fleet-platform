// Did a replay end where the recorded calls ended, for the same reason?
// Usage: compare.mjs RECORDED.json[.gz] REPLAYED.json
// Prints every difference in what happened, then the largest shift of any
// interval between two model events. Exits 1 on a difference.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const read = (path) => {
  const bytes = readFileSync(path);
  const text = String(path.endsWith(".gz") ? gunzipSync(bytes) : bytes);
  // A walk that failed adds a line with the exit stage.
  return JSON.parse(
    text.replace(/\n\{"sim_channel":"full_booking_exit".*/u, ""),
  );
};
const [recorded, replayed] = process.argv.slice(2).map(read);

function outcome(call) {
  const { diagnostics: d, answers, final_session: last } = call;
  return {
    stage: call.stage,
    stall: call.stall_code ?? null,
    turns: call.turns.map(({ branch }) => branch),
    tools: d.tool_calls.map((row) =>
      [
        row.role,
        row.tool,
        row.mode,
        row.accepted ? "accepted" : "malformed",
        row.response,
        row.decision,
      ].join(" "),
    ),
    locations: d.location_calls.map((row) =>
      [row.tool, row.field, row.mode, row.resolution_state].join(" "),
    ),
    readbacks: d.readback.attempts.map((row) => [row.completed, row.abort]),
    judgments: (d.judgments ?? []).map((row) => [
      row.calls.map(({ decision }) => decision).join(),
      row.transcriptions.map(({ chars }) => chars).join(),
      row.lowered,
    ]),
    decisions: (d.decisions ?? []).map((row) => [
      row.role,
      row.decision,
      row.outcome,
    ]),
    prompts: (answers?.prompts ?? []).map(({ kind }) => kind),
    handoffs: (d.handoff_requests ?? []).map(({ by }) => by),
    decision: call.decision?.role ?? null,
    final: last && [last.decision, last.confirmation, last.dialog],
    counts: Object.entries(call.counts).sort(),
  };
}
const intervals = ({ diagnostics }) => {
  const ends = diagnostics.readback.turns.map(({ ms }) => ms);
  return ends.slice(1).map((ms, i) => ms - ends[i]);
};

let differences = 0;
for (const [i, call] of recorded.calls.entries()) {
  const other = replayed.calls[i];
  console.log(`== ${call.scenario}`);
  if (!other) {
    console.log("  not replayed");
    differences++;
    continue;
  }
  const [was, now] = [call, other].map(outcome);
  for (const key of Object.keys(was)) {
    const [a, b] = [was[key], now[key]].map((value) => JSON.stringify(value));
    if (a === b) {
      console.log(`  same ${key}`);
      continue;
    }
    differences++;
    console.log(`  DIFF ${key}\n    recorded ${a}\n    replayed ${b}`);
  }
  const [a, b] = [call, other].map(intervals);
  const shifts = a.slice(0, b.length).map((ms, k) => Math.abs(ms - b[k]));
  console.log(
    `  ${shifts.length} intervals, largest shift ${Math.max(0, ...shifts)} ms, ` +
      `median ${[...shifts].sort((x, y) => x - y)[shifts.length >> 1] ?? 0} ms`,
  );
}
process.exit(differences ? 1 : 0);
