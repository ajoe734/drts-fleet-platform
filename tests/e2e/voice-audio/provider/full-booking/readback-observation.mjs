import { readbackClock } from "./readback-ipc.mjs";

// Installed only in the single-call worker child. The worker emits this event
// after the playback boundary and the API acknowledgement. Caller-side drain
// and RTP evidence remain independent. Keep no arguments, audio or error text.
function emptyStats() {
  return {
    completed: 0,
    snapshot_ms: null,
    playback_ms: null,
    respond_ms: null,
    inbound: 0,
    inbound_errors: {
      TypeError: 0,
      RangeError: 0,
      SyntaxError: 0,
      ReferenceError: 0,
      Error: 0,
      other: 0,
    },
    checks: { true: 0, false: 0, undefined: 0 },
    check_errors: 0,
    voiced: 0,
    first_non_false_voiced: null,
    first_non_false_inbound: null,
    max_check_ms: 0,
    isolate: { true: 0, false: 0 },
    begin_available: 0,
    begin_calls: 0,
    begin_errors: 0,
    request_calls: 0,
    request_errors: 0,
    disposals: 0,
    disposal_ms: [],
    dialogue: {
      sent_audio: 0,
      interrupted: 0,
      turn_complete: 0,
      tool_call: 0,
      go_away: 0,
      audio: 0,
      close_code: null,
    },
  };
}

// Only this fixed numeric schema can cross from worker IPC into a receipt.
export function validReadbackStats(stats) {
  function matches(value, shape) {
    if (shape === null && value === null) return true;
    if (Array.isArray(shape))
      return (
        Array.isArray(value) &&
        value.length <= 10 &&
        value.every((n) => matches(n, 0))
      );
    if (shape && typeof shape === "object") {
      return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === Object.keys(shape).length &&
        Object.keys(shape).every(
          (k) => Object.hasOwn(value, k) && matches(value[k], shape[k]),
        )
      );
    }
    return Number.isSafeInteger(value) && value >= 0;
  }
  return matches(stats, emptyStats());
}

export function observeReadback({
  route,
  echo,
  gemini,
  now = readbackClock(),
}) {
  let completedAt;
  const stats = emptyStats();
  stats.begin_available = Number(
    typeof gemini.beginConfirmationInput === "function",
  );
  const active = () => completedAt !== undefined;
  const observation = {
    active,
    stats,
    now,
    respond(at) {
      if (stats.respond_ms === null || at < stats.respond_ms) {
        stats.respond_ms = at;
        observation.onChange?.();
      }
    },
    restore: () => restore.reverse().forEach((undo) => undo()),
  };
  const restore = [];
  function wrap(proto, key, observe) {
    const original = proto[key];
    if (typeof original !== "function") throw Error("readback_observer_target");
    proto[key] = function (...args) {
      return observe.call(this, original, args);
    };
    restore.push(() => {
      proto[key] = original;
    });
  }

  wrap(gemini, "appendApplicationEvent", function (original, args) {
    if (args[0]?.event_type === "confirmation_readback_completed") {
      completedAt ??= performance.now();
      stats.completed++;
      stats.playback_ms ??= now();
      observation.onChange?.();
    }
    return original.apply(this, args);
  });
  wrap(route, "handleInboundAudio", function (original, args) {
    if (!active()) return original.apply(this, args);
    stats.inbound++;
    try {
      return original.apply(this, args);
    } catch (error) {
      // User-defined names and messages can contain data. Use fixed codes.
      const code =
        error instanceof TypeError
          ? "TypeError"
          : error instanceof RangeError
            ? "RangeError"
            : error instanceof SyntaxError
              ? "SyntaxError"
              : error instanceof ReferenceError
                ? "ReferenceError"
                : error instanceof Error
                  ? "Error"
                  : "other";
      const errors = stats.inbound_errors;
      errors[code]++;
      observation.onChange?.();
      throw error;
    }
  });
  wrap(echo, "checkAnswerPacket", function (original, args) {
    if (!active()) return original.apply(this, args);
    const started = performance.now();
    try {
      const result = original.apply(this, args);
      stats.checks[
        result === true ? "true" : result === false ? "false" : "undefined"
      ]++;
      if (args[1] === true) {
        stats.voiced++;
        if (result !== false && stats.first_non_false_voiced === null) {
          stats.first_non_false_voiced = stats.voiced;
          stats.first_non_false_inbound = stats.inbound;
          observation.onChange?.();
        }
      }
      return result;
    } catch (error) {
      stats.check_errors++;
      observation.onChange?.();
      throw error;
    } finally {
      stats.max_check_ms = Math.max(
        stats.max_check_ms,
        Math.ceil(performance.now() - started),
      );
    }
  });
  wrap(echo, "canIsolateAnswer", function (original, args) {
    const result = original.apply(this, args);
    if (active()) {
      stats.isolate[result === true ? "true" : "false"]++;
      observation.onChange?.();
    }
    return result;
  });
  wrap(echo, "dispose", function (original, args) {
    if (active()) {
      stats.disposals++;
      observation.onChange?.();
      if (stats.disposal_ms.length < 10)
        stats.disposal_ms.push(Math.round(performance.now() - completedAt));
    }
    return original.apply(this, args);
  });
  for (const [key, name] of [
    ["beginConfirmationInput", "begin"],
    ["requestConfirmationDecision", "request"],
  ]) {
    // Gemini currently omits the optional begin method. Never supply one.
    if (name === "begin" && !stats.begin_available) continue;
    wrap(gemini, key, function (original, args) {
      if (!active()) return original.apply(this, args);
      stats[name + "_calls"]++;
      observation.onChange?.();
      try {
        return original.apply(this, args);
      } catch (error) {
        stats[name + "_errors"]++;
        throw error;
      }
    });
  }
  return observation;
}
