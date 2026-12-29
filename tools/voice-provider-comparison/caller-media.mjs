import { SILENCE_FRAME } from "./audio-pack.mjs";

// One writer for the lifetime of one ExternalMedia socket. The PBX's own
// byte-paced queue is authoritative for playback, including FLUSH_MEDIA.
export function startCallerMedia(
  core,
  connectionId,
  { quietMs, signal, intervalMs = 20 },
) {
  const ws = core.mediaSockets.get(connectionId);
  if (!ws || ws.closed) throw new Error("media_ws_not_connected");
  const isQuiet = () => core.isPlaybackQuiet(connectionId, quietMs);
  let turn = null;
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    ws.off("close", stop);
    signal?.removeEventListener("abort", stop);
    turn?.resolve(false);
    turn = null;
  }

  function tick() {
    if (ws.closed || signal?.aborted) return stop();
    // Keep checking during the pack's leading silence in case a follow-up
    // question starts just after the readback acknowledgement.
    if (!turn || (!turn.started && !isQuiet())) {
      ws.sendBinary(SILENCE_FRAME);
      return;
    }
    const current = turn;
    const frame = current.frames[current.index++];
    if (!current.started && !frame.equals(SILENCE_FRAME)) {
      current.started = true;
      current.onSpeechStart?.();
    }
    ws.sendBinary(frame);
    if (current.index === current.frames.length) {
      turn = null;
      current.resolve(true);
    }
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  ws.once("close", stop);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return {
    connectionId,
    isQuiet,
    stop,
    get stopped() {
      return stopped;
    },
    speak(frames, onSpeechStart) {
      if (stopped) return Promise.resolve(false);
      if (turn) throw new Error("caller_utterance_overlap");
      return new Promise((resolve) => {
        turn = { frames, index: 0, started: false, onSpeechStart, resolve };
      });
    },
  };
}
