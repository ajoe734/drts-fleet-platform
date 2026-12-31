// Turns the receipt of a paid run into the script of its model: the same order
// of events, the same tool choices and the same intervals. A receipt never
// holds what was said, so the script only knows what each question led to.
import { DEV4_CASES, cases } from "../policy.mjs";

// What the provider heard is recorded as a number of characters only. These
// are the ways a text of that length can differ from the caller's own words.
const words = "好，照這樣。";
const texts = {
  // Nothing but the words. The worker ignores spaces and punctuation.
  words,
  // A non-speech tag beside the right words.
  tag: `<noise> ${words}`,
  // The right audio written in another language.
  language: "हाँ, ऐसे ही है।",
};
export function heardText(kind, chars) {
  if (!Object.hasOwn(texts, kind)) throw Error("unknown_transcript");
  return [...texts[kind].padEnd(chars + texts[kind].length)]
    .slice(0, chars)
    .join("");
}

/** What the model of one recorded call did, in order. `after` is what it was
 * waiting for, `wait` the recorded time in ms from there, and `gap` the time
 * since its previous event, which bounds an action whose cause has no time. */
export function scriptFrom(call) {
  const { diagnostics, tools, turns, answers } = call;
  const dialogue = tools[0]?.sessionIdHash;
  const own = tools.filter((row) => row.sessionIdHash === dialogue);
  const started = own.filter(({ kind }) => kind === "tool_call");
  const finished = new Map(
    own
      .filter(({ kind }) => kind === "tool_output")
      .map((row) => [row.toolCallIdHash, row.atMs]),
  );
  const details = diagnostics.tool_calls.filter(
    ({ role }) => role === "dialogue",
  );
  if (details.length !== started.length) throw Error("receipt_incomplete");
  // Only an accepted location call names its stop. A malformed one was the
  // first try of the next accepted call in the same mode.
  const located = diagnostics.location_calls.filter(
    ({ tool }) => tool === "resolve_location",
  );
  let next = 0;
  const calls = details.map((detail, i) => {
    const at = started[i].atMs;
    if (detail.tool !== started[i].toolName) throw Error("receipt_incomplete");
    const row = {
      tool: detail.tool,
      keys: detail.fields.map(({ key }) => key),
      at,
      done: finished.get(started[i].toolCallIdHash) ?? null,
    };
    if (detail.decision) row.decision = detail.decision;
    if (detail.tool === "resolve_location") {
      row.mode = detail.mode;
      row.field = located
        .slice(next)
        .find(({ mode }) => mode === detail.mode)?.field;
      if (detail.accepted) row.state = located[next++].resolution_state;
    }
    return row;
  });
  const prompts = [...(answers?.prompts ?? [])];
  const answered = answers?.answers ?? [];
  const steps = [];
  const events = diagnostics.readback.turns;
  // The caller answered a question that was still being spoken if no speech
  // had ended since its previous turn.
  const spoken = turns.map(({ after_response: count }, i) => {
    const since = turns[i - 1]?.after_response ?? 0;
    const ended = events.slice(since, count).some(({ ms, output }, k) => {
      const start = events[since + k - 1]?.ms ?? 0;
      return output && !calls.some(({ at }) => at > start && at <= ms);
    });
    return i > 0 && !ended && events[count]?.output ? count + 1 : count;
  });
  let previous = { at: 0, end: 0 };
  let answerIndex = 0;
  for (const [i, turn] of events.entries()) {
    const said = turns[spoken.indexOf(i)];
    const own = calls.filter(({ at }) => at > previous.end && at <= turn.ms);
    if (own.length > 1) throw Error("receipt_incomplete");
    const step = own[0]
      ? { kind: "call", ...own[0] }
      : { kind: turn.output ? "say" : "cut", at: turn.ms };
    step.end = turn.ms;
    if (turn.interrupted) step.interrupted = true;
    const prompt = prompts[0]?.ms <= turn.ms ? prompts.shift() : undefined;
    if (said) {
      step.after = step.kind === "cut" ? "onset" : "caller";
      if (["confirm", "reject"].includes(said.branch)) {
        step.after = "answer";
        step.wait = step.at - answered[answerIndex++].start_ms;
      }
    } else if (prompt && !(turn.interrupted && step.kind === "say")) {
      step.after = "prompt";
      step.wait = step.at - prompt.ms;
    } else if (previous.after === "onset") step.after = "caller";
    else if (previous.kind === "call" && previous.done !== null) {
      step.after = "tool";
      step.wait = Math.max(0, step.at - previous.done);
    } else step.after = "previous";
    // The provider stopped this speech itself when the prompt arrived.
    if (prompt && step.after !== "prompt" && step.interrupted)
      step.until = "prompt";
    step.gap = step.at - previous.at;
    steps.push(step);
    previous = step;
  }
  // A question is known only by the answer it got, and by how much of it the
  // caller had received by then.
  let packets = 0;
  for (const [i, { after_rx_packets: heard, branch }] of turns.entries()) {
    const question = steps
      .slice(0, spoken[i])
      .findLast(({ kind }) => kind === "say");
    if (question && !["confirm", "reject"].includes(branch)) {
      question.question = branch;
      question.packets = heard - packets;
    }
    packets = heard;
  }
  // The call ended while the model was still speaking.
  const rest = call.rx.packets - packets;
  if (previous.kind === "call" && previous.done !== null && rest > 0)
    steps.push({ kind: "say", after: "tool", unfinished: true, packets: rest });
  // Only the intervals matter to a replay, never the recorded times.
  for (const step of steps)
    for (const time of ["at", "done", "end"]) delete step[time];
  return {
    steps,
    judgments: (diagnostics.judgments ?? []).map((row) => ({
      heard: row.transcriptions.map(({ ms, chars, finished: last }) => ({
        wait: ms - row.audio_end_ms,
        chars,
        finished: last,
      })),
      call: row.calls[0]
        ? {
            wait: row.calls[0].ms - row.audio_end_ms,
            decision: row.calls[0].decision,
          }
        : null,
    })),
  };
}

export const scriptsFrom = (receipt) => {
  const order = receipt.calls.map(({ scenario }) => scenario).join();
  if (order !== cases.join() && order !== DEV4_CASES.join())
    throw Error("receipt_incomplete");
  return receipt.calls.map(scriptFrom);
};
