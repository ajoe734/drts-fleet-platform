import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("ua_caller.py", import.meta.url));

/**
 * Runs ua_caller.py as the `ua` of createCallSource and hands each of its
 * frames to `onFrame`, with times on the run clock.
 *
 * @param directory Private directory for the audio the caller heard.
 * @param assetRoot File URL of the corpus the clips are read from.
 */
export function createUaCaller({
  directory,
  playbackAssets,
  assetRoot,
  clock,
  onFrame,
  python = "python3",
}) {
  const clips = new Map(
    playbackAssets.map(({ transcoded }) => [transcoded.sha256, transcoded]),
  );
  const exited = Promise.withResolvers();
  let child;
  let stderr = "";

  function clip(sha256) {
    const { location } = clips.get(sha256) ?? {};
    if (!location) throw new Error("The clip is not in the validated corpus");
    return { path: fileURLToPath(new URL(location, assetRoot)), sha256 };
  }
  function command(message) {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  return {
    dial(callId) {
      child = spawn(python, ["-B", SCRIPT, directory, callId], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.on("error", () => {}); // The exit below reports a lost UA.
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let observed;
        try {
          observed = JSON.parse(line);
        } catch {
          return onFrame({ type: "malformed" });
        }
        const { at_us: atUs, call_id: callId, ...frame } = observed;
        onFrame({ ...frame, callId, atMs: clock.fromMonotonicUs(atUs) });
      });
      child.on("error", (error) => {
        onFrame({ type: "closed" });
        exited.resolve({ code: null, stderr: error.message });
      });
      child.on("close", (code) => {
        onFrame({ type: "closed" });
        exited.resolve({ code, stderr });
      });
    },
    play: ({ transcoded_sha256, overlays }) =>
      command({
        type: "play",
        ...clip(transcoded_sha256),
        overlays: overlays.map((item) => clip(item.transcoded_sha256)),
      }),
    hangup: () => command({ type: "hangup" }),
    exited: exited.promise,
  };
}
