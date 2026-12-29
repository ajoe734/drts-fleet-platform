// Parent and worker are on the same Linux host. Export only offsets from
// the parent's monotonic clock at worker launch, never the absolute epoch.
export function readbackClock(origin = process.hrtime.bigint()) {
  const start = BigInt(origin);
  return () => Number((process.hrtime.bigint() - start) / 1_000_000n);
}

// No serialization or IPC in a media callback. Coalesce bursts, including
// backpressure, into one outstanding write and a single dirty bit. The
// final request takes priority over a pending periodic update.
export function publishReadback(
  channel,
  readback,
  intervalMs = 1000,
  { beforeFinal } = {},
) {
  let timer, scheduled;
  let dirty = false,
    writing = false,
    final = false,
    flushed = false;
  function stop() {
    clearInterval(timer);
    clearImmediate(scheduled);
    channel.off("message", request);
    channel.off("disconnect", stop);
    readback.onChange = undefined;
  }
  function schedule() {
    if (!channel.connected || scheduled || writing) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      if (!channel.connected) return;
      dirty = false;
      writing = true;
      const terminal = final;
      const send = (usageFlushed) => {
        if (!channel.connected) {
          writing = false;
          if (terminal) stop();
          return;
        }
        const sent = () => {
          writing = false;
          if (terminal) stop();
          else if (dirty) schedule();
        };
        try {
          readback.stats.snapshot_ms = readback.now();
          channel.send(
            terminal
              ? {
                  readback_stats: readback.stats,
                  ...(beforeFinal ? { usage_flushed: usageFlushed === true } : {}),
                }
              : { readback_snapshot: readback.stats },
            sent,
          );
        } catch {
          sent();
        }
      };
      if (terminal && !flushed && beforeFinal) {
        flushed = true;
        Promise.resolve()
          .then(() => beforeFinal())
          .then(send, () => send(false));
        return;
      }
      send();
    });
  }
  function changed() {
    if (!timer) timer = setInterval(changed, intervalMs).unref();
    dirty = true;
    schedule();
  }
  function request(message) {
    if (message !== "readback_stats") return;
    final = true;
    dirty = true;
    schedule();
  }
  channel.on("message", request);
  channel.once("disconnect", stop);
  readback.onChange = changed;
  return stop;
}
