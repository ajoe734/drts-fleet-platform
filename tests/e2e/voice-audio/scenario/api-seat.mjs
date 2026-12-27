import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

function within(promise, ms, what) {
  const { promise: late, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error(`No ${what}`)), ms).unref();
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** @param directory Where the seat keeps what it heard. Without it, nothing. */
export function startSeat(clock, directory) {
  const script = fileURLToPath(new URL("seat_ua.py", import.meta.url));
  const child = spawn(
    "python3",
    ["-B", script, ...(directory ? [directory] : [])],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const frames = [];
  const waiting = new Set();
  const seen = (type, nth = 1) =>
    frames.filter((frame) => frame.type === type).length >= nth;
  const exited = new Promise((resolve) =>
    // PJLIB also logs there while it starts, so keep it for a failure only.
    child.on("close", (code) =>
      resolve({ code, ...(code !== 0 && { stderr }) }),
    ),
  );
  createInterface({ input: child.stdout }).on("line", (text) => {
    const { at_us: atUs, started_us: startedUs, ...frame } = JSON.parse(text);
    frames.push({
      ...frame,
      ...(startedUs && { startedAtMs: clock.fromMonotonicUs(startedUs) }),
      atMs: clock.fromMonotonicUs(atUs),
    });
    for (const { type, nth, resolve } of waiting)
      if (seen(type, nth)) resolve();
  });
  return {
    frames,
    seen,
    /** @param nth The same frame of the seat's second call is the second one. */
    async until(type, ms = 10_000, nth = 1) {
      if (seen(type, nth)) return;
      const { promise, resolve } = Promise.withResolvers();
      waiting.add({ type, nth, resolve });
      await within(promise, ms, `"${type}" from the seat UA`);
    },
    /** @param tone `{ hz, ms }` to say as soon as the call has audio. */
    answer: (tone) =>
      child.stdin.write(tone ? `answer ${tone.hz} ${tone.ms}\n` : "answer\n"),
    play: ({ hz, ms }) => child.stdin.write(`play ${hz} ${ms}\n`),
    hangup: () => child.stdin.write("hangup\n"),
    close() {
      child.stdin.end();
      return within(exited, 10_000, "exit of the seat UA");
    },
  };
}
